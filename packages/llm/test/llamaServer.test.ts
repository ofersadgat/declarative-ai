import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeLlmCall } from "../src/call.js";
import { sumUsage } from "../src/llamaServer.js";
import { createModelRouter, isLlamaServer, type LocalServerConfig } from "../src/router.js";
import { LLAMACPP_GRAMMAR, LOCAL_JSON_OBJECT, profileForModelId } from "../src/schema/profiles.js";
import { errorOf, outputOf } from "./fakes.js";

/**
 * A structured call on a `local` route served by `llama-server`, against a stub that answers as
 * llama-server does — including its refusal of `response_format` beside tools:
 *
 *     HTTP 400: Cannot use response_format or json_schema with tools.
 *
 * (llama.cpp `tools/server/server-common.cpp`, whenever `tools` is non-empty and `tool_choice` is not
 * `"none"`). Seen from JaiRA: every prompt state is granted `show_artifact`, so EVERY structured state
 * on a `local/<alias>` route failed this way. Driven over real HTTP because what is under test is the
 * request the openai-compatible provider actually puts on the wire.
 */

const chunk = (payload: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "qwen", ...payload })}\n\n`;

/** What the stub streams back for one request. */
type Reply = { content: string } | { call: { name: string; args: Record<string, unknown> } };

let server: Server;
let baseURL: string;
const bodies: Record<string, unknown>[] = [];
let replies: Reply[] = [];

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => {
      // The readiness probe of a managed route (GET /v1/models): answered, so the route adopts us.
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen", object: "model" }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(parts).toString() || "{}") as Record<string, unknown>;
      bodies.push(body);
      const tools = body["tools"] as unknown[] | undefined;
      if (tools !== undefined && tools.length > 0 && body["tool_choice"] !== "none" && body["response_format"] !== undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 400, message: "Cannot use response_format or json_schema with tools.", type: "invalid_request_error" } }));
        return;
      }
      const reply = replies.shift() ?? { content: "" };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }));
      if ("content" in reply) {
        res.write(chunk({ choices: [{ index: 0, delta: { content: reply.content }, finish_reason: null }] }));
      } else {
        const call = { index: 0, id: `call_${bodies.length}`, type: "function", function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) } };
        res.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] }));
      }
      res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "content" in reply ? "stop" : "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const answerSchema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
const artifactTool = {
  name: "show_artifact",
  description: "Show a page",
  inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
};

/** A route to the stub as a MANAGED llama-server is configured: it answers, so nothing is spawned. */
const llamaRouter = (over: Partial<LocalServerConfig> = {}) =>
  createModelRouter({
    skipDispatcher: true,
    local: {
      baseURL,
      serve: {
        command: "C:\\Users\\x\\.unsloth\\llama.cpp\\build\\bin\\Release\\llama-server.exe",
        spawn: () => {
          throw new Error("must not spawn: the stub answers");
        },
      },
      ...over,
    },
  });

const toolNames = (body: Record<string, unknown>): string[] =>
  ((body["tools"] as { function: { name: string } }[] | undefined) ?? []).map((t) => t.function.name);

describe("isLlamaServer", () => {
  it("knows a managed llama-server by its executable's name, on any platform", () => {
    expect(isLlamaServer({ baseURL, serve: { command: "C:\\llama.cpp\\build\\bin\\Release\\llama-server.exe" } })).toBe(true);
    expect(isLlamaServer({ baseURL, serve: { command: "/usr/local/bin/llama-server" } })).toBe(true);
    expect(isLlamaServer({ baseURL, serve: { command: "LLAMA-SERVER.EXE" } })).toBe(true);
    expect(isLlamaServer({ baseURL, serve: { command: "ollama", args: ["serve"] } })).toBe(false);
    expect(isLlamaServer({ baseURL, serve: { command: "/opt/llama-server-wrapper.sh" } })).toBe(false);
  });

  it("does not guess at an attached server, and believes one that is named", () => {
    expect(isLlamaServer({ baseURL })).toBe(false);
    expect(isLlamaServer({ baseURL, server: "llama-server" })).toBe(true);
  });

  it("is what the router reports as the transport, for local models only", () => {
    expect(llamaRouter().transportOf?.("local/qwen")).toEqual({ jsonSchema: true });
    expect(llamaRouter().transportOf?.("anthropic/claude-haiku-4-5")).toBeUndefined();
    expect(createModelRouter({ skipDispatcher: true, local: { baseURL } }).transportOf?.("local/qwen")).toBeUndefined();
    // A person who said the server takes no json_schema is believed over the program's name.
    expect(llamaRouter({ supportsStructuredOutputs: false }).transportOf?.("local/qwen")).toEqual({ jsonSchema: false });
  });

  it("adapts a llama-server model to llama.cpp's grammar dialect, and an unknown server to json_object", () => {
    expect(profileForModelId("local/qwen", { jsonSchema: true })).toBe(LLAMACPP_GRAMMAR);
    expect(profileForModelId("local/qwen", { jsonSchema: false })).toBe(LOCAL_JSON_OBJECT);
    expect(profileForModelId("local/qwen")).toBe(LOCAL_JSON_OBJECT);
  });
});

describe("a structured call on a llama-server route", () => {
  it("with NO tools sends the schema as json_schema — the shape llama-server compiles into a grammar", async () => {
    bodies.length = 0;
    replies = [{ content: '{"answer":"Paris"}' }];
    const out = await executeLlmCall({ model: "local/qwen", prompt: "Capital of France?", schema: answerSchema as never }, { modelRouter: llamaRouter() });
    expect(errorOf(out)).toBeUndefined();
    expect(outputOf(out)?.value).toEqual({ answer: "Paris" });
    expect(bodies).toHaveLength(1);
    const format = bodies[0]!["response_format"] as { type: string; json_schema: { schema: unknown } };
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.schema).toMatchObject({ type: "object", properties: { answer: { type: "string" } } });
    expect(bodies[0]!["tools"]).toBeUndefined();
    // The schema is on the wire, so the prompt is not made to describe it.
    expect(JSON.stringify(bodies[0]!["messages"])).not.toMatch(/conforming to this JSON Schema/);
  });

  it("with tools never sends a response_format beside a tool the model may call", async () => {
    bodies.length = 0;
    replies = [{ content: "The capital of France is Paris." }, { content: '{"answer":"Paris"}' }];
    const out = await executeLlmCall(
      { model: "local/qwen", prompt: "Capital of France?", schema: answerSchema as never, tools: [artifactTool] },
      { modelRouter: llamaRouter(), toolExecutors: { show_artifact: () => "shown" } },
    );
    expect(errorOf(out)).toBeUndefined();
    expect(outputOf(out)?.value).toEqual({ answer: "Paris" });
    // Asked freely first — the tools, no format — and, as that called no tool, asked again for the
    // answer: the format, the tools still listed, none to be called.
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!["response_format"]).toBeUndefined();
    expect(toolNames(bodies[0]!)).toEqual(["show_artifact"]);
    expect(bodies[0]!["tool_choice"]).not.toBe("none");
    expect((bodies[1]!["response_format"] as { type: string }).type).toBe("json_schema");
    expect(bodies[1]!["tool_choice"]).toBe("none");
    expect(toolNames(bodies[1]!)).toEqual(["show_artifact"]);
    // The same conversation both times: the prose of the first part is set aside, not sent back.
    expect(bodies[1]!["messages"]).toEqual(bodies[0]!["messages"]);
  });

  it("runs the tools a step calls, and asks for the answer only once the model stops calling them", async () => {
    bodies.length = 0;
    replies = [{ call: { name: "show_artifact", args: { file_path: "a.html" } } }, { content: "Shown. Paris." }, { content: '{"answer":"Paris"}' }];
    const shown: unknown[] = [];
    const out = await executeLlmCall(
      { model: "local/qwen", prompt: "Draw it, then answer.", schema: answerSchema as never, tools: [artifactTool] },
      { modelRouter: llamaRouter(), toolExecutors: { show_artifact: (input) => (shown.push(input), "shown") } },
    );
    expect(errorOf(out)).toBeUndefined();
    expect(shown).toEqual([{ file_path: "a.html" }]);
    expect(outputOf(out)?.value).toEqual({ answer: "Paris" });
    expect(bodies.map((b) => [b["response_format"] !== undefined, b["tool_choice"] ?? null])).toEqual([
      [false, "auto"],
      [false, "auto"],
      [true, "none"],
    ]);
    // The answer request carries the tool call and its result: the step is asked in the conversation it is in.
    expect(JSON.stringify(bodies[2]!["messages"])).toContain("shown");
  });

  it("reports what both parts of a step consumed", async () => {
    bodies.length = 0;
    replies = [{ content: "Paris." }, { content: '{"answer":"Paris"}' }];
    const out = await executeLlmCall(
      { model: "local/qwen", prompt: "Capital of France?", schema: answerSchema as never, tools: [artifactTool] },
      { modelRouter: llamaRouter(), toolExecutors: { show_artifact: () => "shown" } },
    );
    // Each request reports 5 in / 3 out; both were spent.
    expect(out.metrics.inputTokens).toBe(10);
    expect(out.metrics.outputTokens).toBe(6);
  });

  it("leaves a step whose tool_choice is already `none` as it was — llama-server takes that pair", async () => {
    bodies.length = 0;
    replies = [{ content: '{"answer":"Paris"}' }];
    const out = await executeLlmCall(
      { model: "local/qwen", prompt: "Capital of France?", schema: answerSchema as never, tools: [artifactTool], toolChoice: "none" },
      { modelRouter: llamaRouter(), toolExecutors: { show_artifact: () => "shown" } },
    );
    expect(errorOf(out)).toBeUndefined();
    expect(bodies).toHaveLength(1);
    expect((bodies[0]!["response_format"] as { type: string }).type).toBe("json_schema");
  });

  it("leaves a TEXT call with tools as it was: one request, no format", async () => {
    bodies.length = 0;
    replies = [{ content: "Paris." }];
    const out = await executeLlmCall(
      { model: "local/qwen", prompt: "Capital of France?", tools: [artifactTool] },
      { modelRouter: llamaRouter(), toolExecutors: { show_artifact: () => "shown" } },
    );
    expect(outputOf(out)?.value).toBe("Paris.");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!["response_format"]).toBeUndefined();
  });

  it("leaves an unknown attached server as it was: json_object beside its tools, in one request", async () => {
    bodies.length = 0;
    replies = [{ content: '{"answer":"Paris"}' }];
    const router = createModelRouter({ skipDispatcher: true, local: { baseURL } });
    await executeLlmCall(
      { model: "local/qwen", prompt: "Capital of France?", schema: answerSchema as never, tools: [artifactTool] },
      { modelRouter: router, toolExecutors: { show_artifact: () => "shown" } },
    );
    // The stub refuses the pair, as llama-server would — which is why a server has to be KNOWN to be
    // llama-server before its requests change shape; other servers take it.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!["response_format"]).toEqual({ type: "json_object" });
    expect(toolNames(bodies[0]!)).toEqual(["show_artifact"]);
  });
});

describe("sumUsage", () => {
  it("adds what both parts report, and keeps unknown as unknown", () => {
    const a = { inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 3, text: 3, reasoning: undefined } };
    const b = { inputTokens: { total: 7, noCache: 2, cacheRead: 5, cacheWrite: undefined }, outputTokens: { total: 4, text: 4, reasoning: undefined } };
    expect(sumUsage(a, b)).toEqual({
      inputTokens: { total: 12, noCache: 7, cacheRead: 5, cacheWrite: undefined },
      outputTokens: { total: 7, text: 7, reasoning: undefined },
    });
  });
});
