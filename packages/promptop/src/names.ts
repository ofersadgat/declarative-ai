/**
 * Names, applied to a call before anything else sees it: `model: "opus_deep/checker"` becomes one model and
 * the settings over it. What a name comes to is `@declarative-ai/llm/names`, pure; this asks it.
 *
 * It goes OUTSIDE the router, the repair loop and the answer memo. So a route is chosen by the model a name
 * came to; a repair turn is the same call, on the same model, whatever has changed since; and an answer is
 * remembered under what was really asked, so a changed alias is a new question.
 *
 * What the call states itself is laid over what its names say, field by field.
 */
import { canceledFailure, finishedHandle, permanentFailure, wrapHandle, type Capabilities, type ExecMetrics, type ExecResult, type ExecServices, type Executor, type InlineFamily, type JsonValue, type Operation, type PromptOp, type ResolvedValue } from "@declarative-ai/exec";
import { countedMentions, LAST_PICTURE, readDefault, resolveNames, type CallSet, type CallType, type Facts, type Names, type Resolved } from "@declarative-ai/llm/names";
import { askingPicture, isPicture, keptOf, picturesOf, typeAsked, withPictures } from "./pictures.js";
import { answerOf, askOf, type WorkflowAsk, type WorkflowPort } from "./workflowCall.js";

export interface NamesOptions {
  /** Every name there is, read at each call: settings change while an app runs. */
  names: () => Names;
  /** What is known as this call goes. `ctx` is absent when the call is only being asked about. */
  facts?: (op: PromptOp<InlineFamily>, ctx?: ExecServices) => Facts;
  /** What a call that names nothing asks, when there is no family called after its type. */
  fallback?: string;
  /** What a call is asked with where neither it nor its names say: an alias's word for the steps of the workflow it runs. */
  unsaid?: () => CallSet | undefined;
  /** A call that names nothing goes on as it is, whatever the families say: there is one place it can go. */
  pinned?: boolean;
  /**
   * Hold a call to the permission set and the tools its names say. Only the host knows what they are. With
   * none given, a call whose names say either is refused: it would otherwise run with more than was asked.
   */
  bound?: (op: PromptOp<InlineFamily>, bounds: { permissions?: string; tools?: JsonValue }, ctx?: ExecServices) => PromptOp<InlineFamily> | { refused: string };
  /**
   * Whether this call carries a message somebody typed. Then the @s that count are read, those it starts with are taken off it, and a
   * message template wraps it only when one of them brings it: the names a conversation stands on were
   * named for an earlier message, whose template was that message's. What the names say first is said after
   * what the call says, which is the conversation's own.
   */
  typed?: (op: PromptOp<InlineFamily>, ctx?: ExecServices) => boolean;
  /** A message's own words, apart from the files that go with it, for a template that places both. */
  filesOf?: (message: string) => { text: string; files: string };
  /** The pictures that go with a message somebody typed. */
  messagePictures?: (op: PromptOp<InlineFamily>, ctx?: ExecServices) => readonly unknown[];
  /** Reads an input's default that is an expression, over the conversation this call is in. Without one, or outside a conversation, it finds nothing. */
  evaluate?: (expression: string, op: PromptOp<InlineFamily>, ctx?: ExecServices) => unknown;
  /** Runs the workflow a call's names come to. Without one, such a call is refused. */
  workflows?: WorkflowPort;
  /** Only a workflow is acted on: a call whose names come to a model goes on as it was written. For a scripted run, which answers every model alike. */
  workflowsOnly?: boolean;
  /** Told what a call's names came to, as it starts. */
  onResolved?: (resolved: Resolved, op: PromptOp<InlineFamily>, ctx: ExecServices) => void;
}

/** In a call's config: its message already has its template around it. Read and taken off here. */
export const WRAPPED_KEY = "messageWrapped";

const isObject = (value: unknown): value is Record<string, JsonValue> => value !== null && typeof value === "object" && !Array.isArray(value);
const named = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** A message in its template: its words at `{{text}}` and its files at `{{files}}`, each after it when the template has no place for it. */
export function wrapMessage(template: string, text: string, files = ""): string {
  const places = { text: false, files: false };
  const filled = template.replace(/\{\{\s*(text|files)\s*\}\}/g, (_, name: "text" | "files") => {
    places[name] = true;
    return name === "text" ? text : files;
  });
  return [filled, ...(places.text ? [] : [text]), ...(places.files ? [] : [files])].filter((part) => part !== "").join("\n\n");
}

/** One call with its names applied: `resolved` is absent when nothing was named, and `ask` is there when a workflow answers it. */
export interface Applied {
  op: PromptOp<InlineFamily>;
  resolved?: Resolved;
  asked?: string;
  ask?: WorkflowAsk;
  /** A message asked for a picture where its call wants words: the answer is said in words. */
  inWords?: true;
}

/** One call with its names applied, or why it can't run. */
export function applyNames(op: PromptOp<InlineFamily>, options: NamesOptions, ctx?: ExecServices): Applied | { refused: string } {
  const written = op;
  const applied = namesOf(op, options, ctx);
  return options.workflowsOnly === true && ("refused" in applied || applied.ask === undefined) ? { op: written } : applied;
}

/** Types that come to one picture. What a call is given tells them apart, and a name that says which is heeded. */
const ONE_PICTURE: readonly (CallType | undefined)[] = ["image", "image_edit"];

function namesOf(op: PromptOp<InlineFamily>, options: NamesOptions, ctx?: ExecServices): Applied | { refused: string } {
  let { model, configRef, [WRAPPED_KEY]: wrapped, ...own } = isObject(op.config) ? op.config : {};
  const names = options.names();
  const facts = options.facts?.(op, ctx) ?? {};
  let inWords: { inWords: true } | undefined;
  const typed = options.typed?.(op, ctx) === true && typeof op.user === "string" ? countedMentions(op.user, names, options.filesOf?.(op.user).text.length) : undefined;
  if (typed !== undefined) {
    const sent = options.messagePictures?.(op, ctx) ?? [];
    if (typed.rest !== op.user) op = { ...op, user: typed.rest };
    op = withPictures(op, sent);
    const drawn = typed.mentions.filter((one) => "pieces" in one && ONE_PICTURE.includes(typeOf(one.pieces, names, facts)));
    if (drawn.length > 0) {
      if (typed.mentions.length > 1) return { refused: `'${drawn[0]!.written}' makes a picture, and is asked by itself: take the other names out` };
      // This message is the picture's, and no other: nothing the conversation is asked with is said to it.
      const { system: _conversation, ...rest } = op;
      op = askingPicture({ ...rest, config: {}, ...(options.filesOf !== undefined ? { user: options.filesOf(op.user).text } : {}) });
      [model, configRef, own, inWords] = [drawn[0]!.written, undefined, {}, { inWords: true }];
    }
  }
  const under = named(configRef);
  let type = typeAsked(op);
  const says = ONE_PICTURE.includes(type) ? typeOf(named(model) ?? under, names, facts) : undefined;
  if (says !== undefined && ONE_PICTURE.includes(says)) type = says;
  // What answers in text is no stand-in for what makes pictures: with no family for them, that is said.
  const hasDefault = options.pinned !== true && (type !== "text" || Object.hasOwn(names.families ?? {}, type));
  const written = named(model) ?? (under === undefined && !hasDefault ? options.fallback : undefined);
  if (written === undefined && under === undefined && !hasDefault) return wrapped === undefined ? { op } : { op: { ...op, config: own } };

  const resolved = resolveNames(written, names, {
    type,
    facts,
    ...(under !== undefined ? { over: { model: under } } : {}),
    // A model someone named outright is tried: its own error says more than the last check of its route does.
    check: "chosen",
  });
  if ("refused" in resolved) return { refused: resolved.refused };
  const asked = [under, written].filter((name) => name !== undefined).join("/") || type;
  const evaluate = (expression: string): unknown => options.evaluate?.(expression, op, ctx);
  if (resolved.model === undefined) {
    if (options.workflows === undefined) return { refused: `'${asked}' is the workflow '${resolved.workflow?.name}', and a model is asked for here` };
    const unsaid = options.unsaid?.();
    const ask = askOf(op, own, resolved, asked, { port: options.workflows, evaluate, ...(unsaid !== undefined ? { unsaid } : {}), ...(options.filesOf !== undefined ? { filesOf: options.filesOf } : {}) });
    return "refused" in ask ? ask : { op, resolved, asked, ask, ...inWords };
  }

  if (picturesOf(op).length === 0) {
    const found = [readDefault(resolved.picture?.default ?? (type === "image_edit" ? { $expr: LAST_PICTURE } : undefined), evaluate) ?? []].flat();
    const wrong = found.find((one) => !isPicture(one));
    if (wrong !== undefined) return { refused: `what '${resolved.picture?.from ?? asked}' starts from when nothing is sent is not a picture: ${JSON.stringify(wrong)}` };
    if (type === "image_edit" && found.length === 0) return { refused: `'${asked}' changes a picture, and there is none to change: send one with it` };
    op = withPictures(op, found);
  }

  const { system: unsaidSystem, ...unsaid } = (options.unsaid?.() ?? {}) as Record<string, JsonValue>;
  const { system = unsaidSystem, prompt, permissions, tools, ...set } = { ...unsaid, ...resolved.set } as Record<string, JsonValue>;
  let call: PromptOp<InlineFamily> = { ...op, config: { ...set, ...own, model: resolved.model } };
  if (typeof system === "string" && own["system"] === undefined) {
    if (call.system === undefined) call = { ...call, system };
    else if (typed !== undefined && typeof call.system === "string") call = { ...call, system: `${call.system}\n\n${system}` };
  }
  const brings = typed === undefined || typed.mentions.some((one) => "pieces" in one && said(one.pieces, names, facts) === prompt);
  if (wrapped !== true && brings && typeof prompt === "string" && typeof op.user === "string") {
    const { text, files } = options.filesOf?.(op.user) ?? { text: op.user, files: "" };
    call = { ...call, user: wrapMessage(prompt, text, files) };
  }
  if (permissions !== undefined || tools !== undefined) {
    if (options.bound === undefined) return { refused: `${quoted([resolved.from["permissions"], resolved.from["tools"]])} says what a model may do, which can't be held to here` };
    const bound = options.bound(call, { ...(typeof permissions === "string" ? { permissions } : {}), ...(tools !== undefined ? { tools } : {}) }, ctx);
    if ("refused" in bound) return bound;
    call = bound;
  }
  return { op: call, resolved, asked, ...inWords };
}

/** What a stack of names gives back, as far as it says. */
function typeOf(written: string | Parameters<typeof resolveNames>[0], names: Names, facts: Facts): CallType | undefined {
  if (written === undefined) return undefined;
  const out = resolveNames(written, names, { facts, check: "none", bare: true });
  return "refused" in out ? undefined : out.type;
}

/** The message template a stack of names says, if it says one. */
function said(pieces: Parameters<typeof resolveNames>[0], names: Names, facts: Facts): unknown {
  const out = resolveNames(pieces, names, { facts, check: "none", bare: true });
  return "refused" in out ? undefined : out.set["prompt"];
}

const quoted = (names: readonly (string | undefined)[]): string => [...new Set(names.filter((name) => name !== undefined))].map((name) => `'${name}'`).join(" and ");

/** How a name came to what answered, for the call's record. */
const how = ({ resolved, asked }: { resolved: Resolved; asked: string }): JsonValue => ({ asked, from: resolved.from, picks: resolved.picks }) as unknown as JsonValue;

/** A call answered by the workflow its names came to. */
async function runFor<M extends ExecMetrics>(applied: Applied & { ask: WorkflowAsk }, port: WorkflowPort, ctx: ExecServices, signal: AbortSignal): Promise<ExecResult<ResolvedValue, M>> {
  const { op, ask, resolved, asked } = applied;
  const started = Date.now();
  const end = await port.run(ask, ctx, signal);
  const metrics = { durationMs: Date.now() - started } as M;
  if ("failure" in end) return { error: end.failure, metrics };
  const answer = await answerOf(op, ask, end.outputs, port, ctx);
  if ("refused" in answer) return permanentFailure<M>(answer.refused, metrics);
  const content = typeof answer.value === "string" ? answer.value : isPicture(answer.value) && !(answer.value instanceof Uint8Array) ? wordsOf(answer.value, ctx) : (JSON.stringify(answer.value) ?? "");
  return {
    value: answer.value,
    metrics,
    // The conversation goes on from this turn as from any other.
    session: { messages: [{ role: "user", content: ask.message }, { role: "assistant", content }] },
    ...(ctx.returnRecord === true ? { record: { value: answer.value, finishReason: "stop", named: { ...(how({ resolved: resolved!, asked: asked! }) as Record<string, JsonValue>), workflow: ask.workflow } } } : {}),
  } as unknown as ExecResult<ResolvedValue, M>;
}

/** `result` with its picture said in words, where words were wanted. */
function inWordsOf<M extends ExecMetrics>(result: ExecResult<ResolvedValue, M>, inWords: true | undefined, ctx: ExecServices): ExecResult<ResolvedValue, M> {
  const { value } = result as { value?: unknown };
  return inWords === true && isPicture(value) && !(value instanceof Uint8Array) ? ({ ...result, value: wordsOf(value, ctx) } as unknown as ExecResult<ResolvedValue, M>) : result;
}
const wordsOf = (picture: Parameters<typeof keptOf>[0], ctx: ExecServices): string => ctx.files?.words?.([keptOf(picture)]) ?? picture.path;

/** Put names in front of a prompt executor, and of everything wrapped around it. See the module comment. */
export function withNames<M extends ExecMetrics = ExecMetrics>(options: NamesOptions, inner: Executor<ExecServices, M>): Executor<ExecServices, M> {
  const perOp = inner.capabilitiesFor;
  const capable = (op: Operation<InlineFamily>): Capabilities => perOp?.call(inner, op) ?? inner.capabilities;
  return {
    capabilities: inner.capabilities,
    metrics: inner.metrics,
    ...(perOp !== undefined || options.workflows !== undefined
      ? {
          capabilitiesFor: (op: Operation<InlineFamily>) => {
            const applied = op.kind === "prompt" ? applyNames(op, options) : { op };
            // What a workflow does is its own steps' to say: nothing is promised for it here.
            if ("ask" in applied && applied.ask !== undefined) return { ...capable(op), readOnly: false, memoizable: false };
            return capable("op" in applied ? applied.op : op);
          },
        }
      : {}),
    start: (op: Operation<InlineFamily>, ctx: ExecServices) => {
      if (op.kind !== "prompt") return inner.start(op, ctx);
      const applied = applyNames(op, options, ctx);
      if ("refused" in applied) return finishedHandle(permanentFailure<M>(applied.refused));
      const { resolved, asked, ask, inWords } = applied;
      if (ask !== undefined) {
        options.onResolved?.(resolved!, applied.op, ctx);
        return wrapHandle<M>(
          async (ctl) => (ctl.canceled() ? canceledFailure<M>("canceled") : inWordsOf(await runFor<M>({ ...applied, ask }, options.workflows!, ctx, ctl.signal), inWords, ctx)),
          ctx.abortSignal !== undefined ? { signal: ctx.abortSignal } : {},
        );
      }
      if (resolved === undefined) return inner.start(applied.op, ctx);
      options.onResolved?.(resolved, applied.op, ctx);
      // A model named outright explains itself: the record keeps how only where there is something to say.
      const plain = ctx.returnRecord !== true || (resolved.picks.length === 0 && resolved.from["model"] === asked);
      if (plain && inWords !== true) return inner.start(applied.op, ctx);
      return wrapHandle<M>(async (ctl) => {
        const result = inWordsOf(await ctl.started(inner.start(applied.op, ctx)).result, inWords, ctx);
        if (plain) return result;
        const record = (result as { record?: unknown }).record;
        return isObject(record) ? ({ ...result, record: { ...record, named: how({ resolved, asked: asked! }) } } as unknown as typeof result) : result;
      });
    },
  };
}
