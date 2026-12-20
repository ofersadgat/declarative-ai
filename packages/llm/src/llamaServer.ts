/**
 * `llama-server`'s one refusal a structured call runs into, and the way round it.
 *
 * llama.cpp's server compiles a `response_format` (`json_schema` or `json_object`) into the decoder's
 * grammar, and it compiles the TOOLS a model may call into a grammar too — and it will not do both at
 * once. A request carrying tools the model may call (`tool_choice` anything but `"none"`) and a
 * `response_format` is refused outright:
 *
 *     HTTP 400: Cannot use response_format or json_schema with tools.
 *
 * (`tools/server/server-common.cpp`: "only a few models natively support response_format and tools,
 * but none have support yet"). The AI SDK sends the `response_format` of a structured call on EVERY step
 * of its tool loop, so on this server no step of a structured call that offers a tool could run — and
 * JaiRA offers `show_artifact` to every prompt state.
 *
 * What the server DOES take is either half on its own, and the pair when `tool_choice` is `"none"`. So a
 * step is asked in two parts, here at the transport, where the server's rule is known:
 *
 *  1. The step as the call shaped it, WITHOUT its `response_format`: the model may call its tools, as it
 *     would anywhere else. A step that calls one is the step's answer — the SDK runs the tools and asks
 *     the next step, which comes through here again.
 *  2. A step that calls none has finished: its prose is set aside and the step is asked again with
 *     `tool_choice: "none"` and its `response_format` — the same conversation, the tools still listed
 *     (they are in the history, and the prompt the server has cached stays the same), the answer now
 *     constrained by the schema's grammar. That is what the step returns.
 *
 * The cost is the final answer generated twice, once freely and once constrained. The alternatives
 * cost more: dropping the tools takes away what the caller granted; dropping the format leaves the
 * answer unconstrained text, which a small model rambles past (seen: a 0.6B Qwen3 wrote its JSON, then
 * 6,000 tokens of repetition until the context ran out); answering through a forced tool does not
 * help, because llama.cpp lets a model write any text before a required call, and that is where the
 * rambling happened. The usage of both parts is reported, summed, so the metrics say what was spent.
 *
 * A call with no tools, or whose `tool_choice` is already `"none"`, or that asks for no structured
 * answer, passes through untouched.
 */
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3Middleware,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";

/** Does this step carry both halves llama-server will not take together? */
function clashes(params: LanguageModelV3CallOptions): boolean {
  return params.responseFormat?.type === "json" && (params.tools?.length ?? 0) > 0 && params.toolChoice?.type !== "none";
}

/** The step's first part: as shaped, with no `response_format`. */
function freely(params: LanguageModelV3CallOptions): LanguageModelV3CallOptions {
  const { responseFormat: _format, ...rest } = params;
  return rest;
}

/** The step's second part: its `response_format`, with no tool to be called. */
function constrained(params: LanguageModelV3CallOptions): LanguageModelV3CallOptions {
  return { ...params, toolChoice: { type: "none" } };
}

const plus = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));

/** Two parts' usage as one: what the step consumed, both generations of it. */
export function sumUsage(a: LanguageModelV3Usage, b: LanguageModelV3Usage): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: plus(a.inputTokens.total, b.inputTokens.total),
      noCache: plus(a.inputTokens.noCache, b.inputTokens.noCache),
      cacheRead: plus(a.inputTokens.cacheRead, b.inputTokens.cacheRead),
      cacheWrite: plus(a.inputTokens.cacheWrite, b.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: plus(a.outputTokens.total, b.outputTokens.total),
      text: plus(a.outputTokens.text, b.outputTokens.text),
      reasoning: plus(a.outputTokens.reasoning, b.outputTokens.reasoning),
    },
    ...(b.raw !== undefined ? { raw: b.raw } : a.raw !== undefined ? { raw: a.raw } : {}),
  };
}

/** Did the model call a tool? Then the step's first part is its answer. */
const callsATool = (content: readonly LanguageModelV3Content[]): boolean => content.some((part) => part.type === "tool-call");

/** Read a stream to its end, keeping every part. */
async function drain(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

/** Parts already read, as a stream again. */
function replay(parts: readonly LanguageModelV3StreamPart[]): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

/** The second part's stream, its `finish` carrying the first part's usage as well. */
function withEarlierUsage(stream: ReadableStream<LanguageModelV3StreamPart>, earlier: LanguageModelV3Usage | undefined): ReadableStream<LanguageModelV3StreamPart> {
  if (earlier === undefined) return stream;
  return stream.pipeThrough(
    new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
      transform(part, controller) {
        controller.enqueue(part.type === "finish" ? { ...part, usage: sumUsage(earlier, part.usage) } : part);
      },
    }),
  );
}

/** The middleware: see the module header. */
export const llamaServerStructuredSteps: LanguageModelV3Middleware = {
  specificationVersion: "v3",
  wrapGenerate: async ({ doGenerate, params, model }) => {
    if (!clashes(params)) return doGenerate();
    const first = await model.doGenerate(freely(params));
    if (callsATool(first.content)) return first;
    const second = await model.doGenerate(constrained(params));
    return { ...second, usage: sumUsage(first.usage, second.usage) };
  },
  wrapStream: async ({ doStream, params, model }) => {
    if (!clashes(params)) return doStream();
    const first = await model.doStream(freely(params));
    // Read whole: whether the step called a tool is known only once it has finished. An error part is
    // the step's answer too — asking again would hide what went wrong.
    const parts = await drain(first.stream);
    if (parts.some((part) => part.type === "tool-call" || part.type === "error")) return { ...first, stream: replay(parts) };
    const finish = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "finish" }> => part.type === "finish");
    const second = await model.doStream(constrained(params));
    return { ...second, stream: withEarlierUsage(second.stream, finish?.usage) };
  },
};

/** A model on a `llama-server` route, its structured steps asked as that server takes them. */
export function forLlamaServer(model: LanguageModelV3): LanguageModelV3 {
  return wrapLanguageModel({ model, middleware: llamaServerStructuredSteps });
}
