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
import { finishedHandle, permanentFailure, wrapHandle, type ExecMetrics, type ExecServices, type Executor, type InlineFamily, type JsonValue, type Operation, type PromptOp } from "@declarative-ai/exec";
import { readMentions, resolveNames, type CallSet, type Facts, type Names, type Resolved } from "@declarative-ai/llm/names";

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
   * Whether this call carries a message somebody typed. Then the @s it starts with are taken off it, and a
   * message template wraps it only when one of them brings it: the names a conversation stands on were
   * named for an earlier message, whose template was that message's. What the names say first is said after
   * what the call says, which is the conversation's own.
   */
  typed?: (op: PromptOp<InlineFamily>, ctx?: ExecServices) => boolean;
  /** A message's own words, apart from the files that go with it, for a template that places both. */
  filesOf?: (message: string) => { text: string; files: string };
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

/** One call with its names applied, or why it can't run. `resolved` is absent when nothing was named. */
export function applyNames(op: PromptOp<InlineFamily>, options: NamesOptions, ctx?: ExecServices): { op: PromptOp<InlineFamily>; resolved?: Resolved; asked?: string } | { refused: string } {
  const { model, configRef, [WRAPPED_KEY]: wrapped, ...own } = isObject(op.config) ? op.config : {};
  const names = options.names();
  const typed = options.typed?.(op, ctx) === true && typeof op.user === "string" ? readMentions(op.user, names) : undefined;
  if (typed !== undefined && typed.rest !== op.user) op = { ...op, user: typed.rest };
  const under = named(configRef);
  const hasDefault = options.pinned !== true && Object.hasOwn(names.families ?? {}, "text");
  const written = named(model) ?? (under === undefined && !hasDefault ? options.fallback : undefined);
  if (written === undefined && under === undefined && !hasDefault) return wrapped === undefined ? { op } : { op: { ...op, config: own } };

  const facts = options.facts?.(op, ctx) ?? {};
  const resolved = resolveNames(written, names, {
    type: "text",
    facts,
    ...(under !== undefined ? { over: { model: under } } : {}),
    // A model someone named outright is tried: its own error says more than the last check of its route does.
    check: "chosen",
  });
  if ("refused" in resolved) return { refused: resolved.refused };
  const asked = [under, written].filter((name) => name !== undefined).join("/") || "text";
  if (resolved.model === undefined) return { refused: `'${asked}' is the workflow '${resolved.workflow?.name}', and a model is asked for here` };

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
  return { op: call, resolved, asked };
}

/** The message template a stack of names says, if it says one. */
function said(pieces: Parameters<typeof resolveNames>[0], names: Names, facts: Facts): unknown {
  const out = resolveNames(pieces, names, { facts, check: "none", bare: true });
  return "refused" in out ? undefined : out.set["prompt"];
}

const quoted = (names: readonly (string | undefined)[]): string => [...new Set(names.filter((name) => name !== undefined))].map((name) => `'${name}'`).join(" and ");

/** Put names in front of a prompt executor, and of everything wrapped around it. See the module comment. */
export function withNames<M extends ExecMetrics = ExecMetrics>(options: NamesOptions, inner: Executor<ExecServices, M>): Executor<ExecServices, M> {
  const perOp = inner.capabilitiesFor;
  return {
    capabilities: inner.capabilities,
    metrics: inner.metrics,
    ...(perOp !== undefined
      ? {
          capabilitiesFor: (op: Operation<InlineFamily>) => {
            const applied = op.kind === "prompt" ? applyNames(op, options) : { op };
            return perOp.call(inner, "op" in applied ? applied.op : op);
          },
        }
      : {}),
    start: (op: Operation<InlineFamily>, ctx: ExecServices) => {
      if (op.kind !== "prompt") return inner.start(op, ctx);
      const applied = applyNames(op, options, ctx);
      if ("refused" in applied) return finishedHandle(permanentFailure<M>(applied.refused));
      const { resolved, asked } = applied;
      if (resolved === undefined) return inner.start(applied.op, ctx);
      options.onResolved?.(resolved, applied.op, ctx);
      // A model named outright explains itself: the record keeps how only where there is something to say.
      if (ctx.returnRecord !== true || (resolved.picks.length === 0 && resolved.from["model"] === asked)) return inner.start(applied.op, ctx);
      return wrapHandle<M>(async (ctl) => {
        const result = await ctl.started(inner.start(applied.op, ctx)).result;
        const record = (result as { record?: unknown }).record;
        return isObject(record) ? ({ ...result, record: { ...record, named: { asked, from: resolved.from, picks: resolved.picks } } } as unknown as typeof result) : result;
      });
    },
  };
}
