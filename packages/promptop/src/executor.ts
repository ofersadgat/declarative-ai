/**
 * The PROMPT `Executor` (DESIGN §4.1) — the MINIMAL core: lower a `PromptOp` to an
 * `LlmCallDefinition`, run it, map the result onto `Outcome`, and nothing else.
 *
 * Cross-cutting concerns — retry, rate limiting, deadline fail-fast, sessions, budget, memoization —
 * are NOT here; they are composable `ExecutorWrapper`s stacked around this core. Keeping the unit small
 * is the point: it delivers exactly its value and lets the wrappers deliver theirs.
 *
 * On the layering: conceptually it is `llm ← promptop ← exec`, but in DEPENDENCY terms `promptop`
 * depends on `exec`, because this class IMPLEMENTS the `Executor` interface `exec` defines. Both
 * readings hold — `exec` owns the generic machinery (low), `promptop` owns the LLM-specific
 * implementation (high). Nothing in `exec` knows `PromptOp` exists.
 *
 * It is also the BASE of the family that answers a `PromptOp`: `AgentExecutor` (DESIGN §4.4) is this
 * class with a different `invoke`. That is why `run` below is split into `protected` phases rather
 * than written as one method — the phases are exactly where the family differs, and there is only one.
 */
import type {
  Capabilities,
  ExecHandle,
  ExecResult,
  ExecServices,
  Executor,
  InlineFamily,
  MetricsAlgebra,
  Operation,
  PromptOp,
  ResolvedSession,
  ResolvedValue,
  Tool,
} from "@declarative-ai/exec";
import { emptyEvents, finishedHandle, isOk, systemClock } from "@declarative-ai/exec";
import {
  createModelRouter,
  executeLlmCall,
  emptyLlmMetrics, mergeLlmMetrics, entriesOfMessages, providerOf,
  DEFAULT_MODELS,
  ModelInfo,
  wantsPicture,
  type CallDeps,
  type FileKeeper,
  type LlmCallResult,
  type LlmMetrics,
  type LlmOutput,
  type LlmCallDefinition,
  type LlmCallEnvironment,
  type ModelMessage,
  type ModelRouter,
  type RawMessage,
  type ToolExecutor,
} from "@declarative-ai/llm";
import { seesPictures } from "@declarative-ai/llm/names";
import { lowerPromptOp, type LoweringOptions } from "./lowering.js";
import { fileOf, picturesOf, referenceTo } from "./pictures.js";

/** The failures a cut can cause: a transport cut short, a deadline, a cancel — what a cancel relabels `interrupted`. */
const CUT_SHAPED: ReadonlySet<string> = new Set(["network-retriable", "api-retriable", "deadline", "canceled", "interrupted"]);

// `modelRouter` is llm's seam, so llm's own type is what names it — and this is the package that can
// (§1.2). `exec` therefore never declares an opaque `ModelHandle` it cannot describe.
declare module "@declarative-ai/exec" {
  interface ExecServices {
    /** Provider routing for prompt ops: a route-prefixed model id → a provider model handle. */
    modelRouter?: ModelRouter;
  }
}

/**
 * Execute ONE `PromptOp` at the llm layer — lowering + `executeLlmCall`, returning the FULL
 * `LlmCallResult` (value, `thinking`, `finishReason`, metrics). This is the op-level call for a
 * consumer that PERSISTS what the model produced (an `OperationRecord`'s `R` is the payload, so the
 * projection would lose exactly what it stores); the {@link PromptExecutor} below is the same
 * pipeline behind the `Executor` seam, PROJECTING the payload down to the op's output value for the
 * execution stack. Lowering faults resolve as a `permanent` failure — the seam never throws.
 */
export async function executePromptOp(
  op: PromptOp<InlineFamily>,
  env: CallDeps,
  options: LoweringOptions & { runner?: CallRunner } = {},
): Promise<LlmCallResult> {
  let def: LlmCallDefinition;
  try {
    def = lowerPromptOp(op, options);
  } catch (e) {
    return {
      error: { classification: "permanent", reason: e instanceof Error ? e.message : String(e) },
      value: { finishReason: "error" },
      metrics: { durationMs: 0, costUsd: 0, costSource: "unknown" },
    };
  }
  return (options.runner ?? defaultRunner)(def, env, def.timeoutMs);
}

/** The runtime environment this executor builds, re-exported so a custom {@link CallRunner} can name
 *  what it receives. */
export type { CallDeps, LlmCallResult, LlmCallDefinition };

/** The injectable call seam: one structured call, declaration + environment → a never-throwing
 *  `LlmCallResult`. It makes the mapping/cancel control flow testable with no provider. */
export type CallRunner = (def: LlmCallDefinition, env: CallDeps, timeoutMs?: number) => Promise<LlmCallResult>;

const defaultRunner: CallRunner = (def, env, timeoutMs) => executeLlmCall(def, env, timeoutMs);

export interface PromptExecutorOptions extends LoweringOptions {
  /** Explicit router; else the typed `ctx.modelRouter`; else a lazy env-key router. */
  router?: ModelRouter;
  /** The call seam; defaults to the real `executeLlmCall` pipeline. */
  runner?: CallRunner;
  /**
   * How big a conversation this model can hold, by id — defaults to the shipped catalog.
   *
   * Injected rather than looked up inline so a host with its own catalog (JaiRA loads rows into a
   * table and lets a project add to them) answers for its own models, and so a test can state a small
   * limit instead of building a 343-row catalog to reach one.
   *
   * `undefined` for a model means "not known", and an unknown limit never refuses a call.
   */
  contextLengthFor?: (model: string) => number | undefined;
}

/**
 * Characters per token, as a rough divisor. Real tokenizers vary by model and by content — prose runs
 * nearer 4, code and JSON nearer 3 — so this is an order-of-magnitude estimate, used only against the
 * margin below.
 */
const CHARS_PER_TOKEN = 4;

/**
 * How far past a model's stated context a call must be before it is refused unsent.
 *
 * Above 1 on purpose. The estimate is crude, and refusing a call that would have worked is worse than
 * the opaque provider error this replaces — so the guard fires only on the obviously impossible, and
 * anything near the line is still sent for the provider to judge.
 */
const OVERFLOW_MARGIN = 1.25;

/** The shipped catalog — 313 of its 343 rows state a context length. */
const CATALOG = new ModelInfo(DEFAULT_MODELS);

/** The catalog's answer for a model id; a host with its own rows overrides it. */
function defaultContextLength(model: string): number | undefined {
  return CATALOG.lookup(model as never)?.contextLength;
}

const CAPABILITIES: Capabilities = {
  structuredOutput: true,
  sessionResume: false,

  sessionFork: false,
  streaming: true,
  interactive: false,
  readOnly: true,
  mutatesWorkspace: false,
  policyEnforcement: "none",
  memoizable: true,
  runtime: "edge-safe",
};

/**
 * The turns a lowered call sends, as messages — its `messages` preamble, or its `prompt` read as the
 * single user turn the lowering would have made of it.
 *
 * This is the request half of a session delta. The response half comes back on the output, because
 * only the provider knows what it actually appended.
 */
function requestTurns(def: LlmCallDefinition): ModelMessage[] {
  if (def.messages !== undefined) return [...def.messages];
  const prompt = def.prompt;
  if (prompt === undefined) return [];
  return typeof prompt === "string" ? [{ role: "user", content: prompt }] : [...prompt];
}

/**
 * THE PROJECTION (DESIGN §3.1): an `LlmOutput` narrowed to the op's output-PARAMETER value.
 *
 * It exists so everything above the executor speaks one vocabulary regardless of op kind — a state's
 * `outputs.answer` is the answer, not an envelope, and hw never learns what `thinking` is.
 *
 * Exported because WHERE it happens matters. Applied to the whole result, it destroys the payload that
 * a session needs to record, and the layer that wanted it then has to smuggle it back down through a
 * side channel. Applied by whichever layer is the last to need the payload, it narrows only the value
 * slot — which is what `withSession` does, projecting on its way out over a record-mode core.
 *
 * A generated FILE lands in a `blob`-kind output parameter — that is §7.1's "a produced artifact is an
 * output parameter, not a parallel channel". A json/text parameter ignores it.
 */
export function projectLlmOutput(op: PromptOp<InlineFamily>, output: LlmOutput | undefined): ResolvedValue | undefined {
  if (op.output.kind === "blob") {
    const kept = output?.kept?.[0];
    if (kept !== undefined) return referenceTo(kept);
    const file = output?.files?.[0];
    if (file !== undefined) return file.bytes as ResolvedValue;
  }
  return output?.value as ResolvedValue | undefined;
}

/** Adapt core {@link Tool}s (`run(input, ctx)`) into llm {@link ToolExecutor}s (`(input, options)`),
 *  closing over the call ctx. The tool's `run` IS its `execute`; of the SDK's per-call `options` only
 *  the call's id is kept, as `ctx.toolCallId` (see {@link ExecServices.toolCallId}).
 *
 *  A call the permission gate refused comes back as a `PermissionDenied` value (`{denied, tool,
 *  reason}`); it is THROWN here, so the model reads the refusal's sentence as the tool's error — what
 *  every agent route hands it (the bridge's `deniedResult`) — rather than as a result that worked. */
function adaptTools(tools: Record<string, Tool> | undefined, ctx: ExecServices): Record<string, ToolExecutor> | undefined {
  if (!tools) return undefined;
  const entries = Object.entries(tools);
  if (entries.length === 0) return undefined;
  const out: Record<string, ToolExecutor> = {};
  for (const [name, tool] of entries) {
    out[name] = async (input, options) => {
      const value = await tool.run(input, typeof options?.toolCallId === "string" ? { ...ctx, toolCallId: options.toolCallId } : ctx);
      const refused = refusalOf(value);
      if (refused !== undefined) throw new Error(refused);
      return value;
    };
  }
  return out;
}

/** The sentence of a refused call's `PermissionDenied` value, or `undefined` for any other value. */
function refusalOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as { denied?: unknown; reason?: unknown };
  return v.denied === true && typeof v.reason === "string" ? v.reason : undefined;
}

/**
 * The PROMPT `Executor` — and the base of the executor family that answers a `PromptOp`.
 *
 * `run` is split into `protected` phases rather than written as one method, because the phases are
 * where the family actually differs. A delegated agent lowers the SAME `LlmCallDefinition` (a
 * serializable description of one call: system, turns, model, tools, a step budget — which is
 * precisely what a coding-agent CLI is configured with) and resolves its session the SAME way; it
 * differs only in {@link PromptExecutor.invoke}, where the call is made. Naming the seams is what
 * lets that be a subclass rather than a second copy of the whole pipeline — and the copy is not
 * hypothetical, it is what `agents-api` used to be.
 *
 * The phases, in order: {@link lower} → {@link applySession} → {@link invoke} → {@link project}.
 * Each is behaviour-identical to the single method it came out of.
 */
export class PromptExecutor<Out = ResolvedValue> implements Executor<ExecServices, LlmMetrics, Operation<InlineFamily>, Out> {
  /** The hierarchy's serializable discriminant — see `FunctionExecutor.kind` in `exec`. Typed as
   *  `string` rather than as its own literal so a subclass can narrow it to its own name. */
  static readonly kind: string = "prompt";

  readonly capabilities: Capabilities = CAPABILITIES;
  /** How two of THIS executor's measurements combine — tokens and money add, the start is the first
   *  observation. exec calls this to fold retry attempts without knowing what a token is. */
  readonly metrics: MetricsAlgebra<LlmMetrics> = { merge: mergeLlmMetrics, empty: emptyLlmMetrics };

  private envRouter: ModelRouter | undefined;

  constructor(protected readonly options: PromptExecutorOptions = {}) {}

  start(op: Operation<InlineFamily>, ctx: ExecServices): ExecHandle<Out, LlmMetrics> {
    if (op.kind !== "prompt") {
      return finishedHandle<Out, LlmMetrics>({
        error: { classification: "permanent", reason: `the prompt executor was handed a ${op.kind} operation` },
        metrics: { durationMs: 0, costUsd: 0, costSource: "unknown" },
      });
    }
    const internal = new AbortController();
    let cancelRequested = false;
    // The body speaks `ResolvedValue` throughout; record mode changes WHAT the value is at the one
    // projection site, and the class's `Out` parameter is the type-level record of that choice.
    const result = this.run(op, ctx, internal.signal, () => cancelRequested) as Promise<ExecResult<Out, LlmMetrics>>;
    return {
      events: emptyEvents(),
      result,
      cancel: async () => {
        cancelRequested = true;
        internal.abort();
        await result;
      },
    };
  }

  protected resolveRouter(ctx: ExecServices): ModelRouter | undefined {
    if (this.options.router) return this.options.router;
    if (ctx.modelRouter) return ctx.modelRouter;
    // A custom runner needs no router at all — never force env keys on it.
    if (this.options.runner) return undefined;
    this.envRouter ??= createModelRouter();
    return this.envRouter;
  }

  /**
   * Does a missing router make this call impossible?
   *
   * True for the provider path with no custom runner: there is nothing to send the call to. A
   * subclass whose {@link invoke} reaches somewhere else entirely — a subprocess, an SDK — answers
   * false, which is how it opts out of the provider requirement without pretending to have a router.
   */
  protected requiresRouter(): boolean {
    return this.options.runner === undefined;
  }

  /**
   * The turns a lowered call sends. Overridable so a transport that speaks a different message shape
   * can say what its delta is.
   */
  protected requestTurns(definition: LlmCallDefinition): ModelMessage[] {
    return requestTurns(definition);
  }

  /**
   * Whether this transport is given pictures and gives them. An agent is not: it reads the files its message
   * names, with its own tools, and answers in text.
   */
  protected handlesPictures(): boolean {
    return true;
  }

  /** Adapt the resolved `Tool`s into the executable form this transport hands to its call. */
  protected adaptTools(tools: Record<string, Tool> | undefined, ctx: ExecServices): Record<string, ToolExecutor> | undefined {
    return adaptTools(tools, ctx);
  }

  /**
   * PHASE 1 — the op becomes a call declaration.
   *
   * ONE tool source for BOTH halves of the declaration/environment split. Reading `ctx.tools` for the
   * executors while the lowering read `ctx.tools ?? this.options.tools` for the DECLARATIONS meant a
   * construction-time `createPromptExecutor({ tools })` told the model a tool existed and then supplied
   * nothing that could run it — `call.ts`'s `executable` check goes false, `stopWhen` is never set, and
   * the tool LOOP silently degrades to a single turn that returns an unexecuted tool call.
   * `PromptExecutorOptions extends LoweringOptions`, so that is a documented public path.
   *
   * Throws on a malformed config; the caller turns that into a `permanent` refusal, honoring the
   * never-throws contract at the seam.
   */
  protected lower(op: PromptOp<InlineFamily>, tools: Record<string, Tool> | undefined): LlmCallDefinition {
    return lowerPromptOp(op, { ...this.options, tools });
  }

  /**
   * PHASE 2 — THE SESSION, resolved to a position and reserved by the wrapper (DESIGN.md §1.6).
   *
   * This is the executor's half of the split: the wrapper decided WHETHER this appends or forks;
   * shaping the request for that decision is the executor's business, and it is deliberately not
   * something a rewritten op config could express.
   *
   * The strategy branches on ONE declared fact — `capabilities.sessionResume` — rather than on which
   * class is running, which is what makes this method shared rather than duplicated:
   *
   *  - **No native resume ⇒ REPLAY.** The Messages API and everything reached through the AI SDK are
   *    stateless, so history goes on the wire every call and a fork costs nothing but a different key
   *    on the way out.
   *  - **Native resume ⇒ HANDLE.** The remote already holds the conversation, so zero prior messages
   *    are read and the provider handle is threaded instead. Reading and resending them would pay for
   *    the whole transcript on every turn to tell the agent what it already knows.
   *
   * The handle is threaded only on an APPEND. A fork must never inherit its parent's handle unless
   * the transport declares native fork, or two branches write into one remote session.
   */
  protected async applySession(
    definition: LlmCallDefinition,
    ctx: ExecServices,
  ): Promise<{ definition: LlmCallDefinition; sent: ModelMessage[] }> {
    const session = ctx.session as ResolvedSession<ModelMessage> | undefined;
    if (session === undefined) return { definition, sent: [] };

    // Whatever the lowering produced IS the request beyond the stream: the wrapper no longer
    // injects history into the config, so nothing here is already in `prior`.
    const sent = this.requestTurns(definition);
    // Can this transport BRANCH a conversation server-side? Read off its own declared capabilities, so
    // there is one answer and it is the one the engine also reads.
    const nativeFork = this.capabilities.sessionFork;
    // The FORK-WITHOUT-A-FORK-PRIMITIVE case (SESSIONS.md §6, "Strategies") folded into the general
    // rule: replay when the remote holds nothing for us (no native resume at all), or when it holds a
    // conversation we are not allowed to branch. `messages()` is a LAZY accessor and this is the only
    // path that pays for it — the cheap paths read zero messages.
    /**
     * A branch this adapter can make SERVER-SIDE: the parent handle goes on the wire and the provider
     * copies the conversation itself, so nothing is replayed and nothing is re-sent.
     *
     * This is the free move the store used to make unreachable by withholding the handle on a fork.
     * `forkFrom` is a distinct field precisely so only an adapter that declares it can branch acts on
     * it — everything else falls through to replay below, which is what codex does.
     */
    // A cut BEHIND the remote's tip is a narrower ask than a plain copy, and a separate capability:
    // an adapter that can only copy where the conversation now stands must replay instead, or the
    // branch comes back holding turns it never had.
    const cutting = session.forkFrom?.at !== undefined;
    const forkMatchesProvider = session.forkFrom?.provider === providerOf(definition.model);
    const forking =
      this.capabilities.sessionResume && nativeFork && session.forkFrom !== undefined && forkMatchesProvider && (!cutting || this.capabilities.sessionForkAt === true);
    const replaying = !this.capabilities.sessionResume || (session.mode === "fork" && !nativeFork);
    /**
     * The second way a prefix has to go on the wire: this transport COULD resume, but there is no
     * handle for this position.
     *
     * A handle names a conversation at the point it has reached, so the store withholds one for a
     * position the conversation has moved past and for a branch that has written nothing of its own.
     * Both are real conversations with real prefixes, and neither `replaying` nor the handle below
     * would carry them — the call would reach the model with its prompt and no history at all,
     * silently, which is the worst of the three ways to be wrong about a conversation.
     *
     * Reading `prior` is the expensive step, so it is paid for only when there is no handle, and only
     * replaced when the conversation actually HAS a prefix: a genuinely new conversation keeps the
     * cheap `prompt` shape it has always had.
     */
    // A handle owned by a DIFFERENT provider is no handle at all (SESSIONS.md: a session is locked
    // to the provider it was used with). A re-routed state — a model routing change, a workflow
    // edit — would otherwise thread the previous provider's opaque id into a transport that either
    // errors on it or silently resumes something else. Foreign ⇒ the prefix goes on the wire
    // instead, exactly as a position with no handle does. Compared by route prefix, the same
    // spelling the settle stores (`providerOf(output.model)`).
    const foreign = session.provider !== undefined && session.provider !== providerOf(definition.model);
    const unhandled = !replaying && !forking && (session.providerSessionId === undefined || foreign);

    if (replaying || unhandled) {
      // Resolved from `id` through the store when the accessor is missing: non-enumerable properties
      // do not survive a spread or a structured clone, and `{ ...session, fork: true }` is a thing
      // people write. Losing the accessor must cost a store read, never correctness.
      const prior = await priorMessages(session);
      if (replaying || prior.length > 0) {
        const replayed: LlmCallDefinition = { ...definition, messages: [...prior, ...sent] };
        delete (replayed as { prompt?: unknown }).prompt; // the SDK rejects both
        definition = replayed;
      }
    }
    // The handle is threaded ONLY where it is safe to: an append always, a fork solely when this
    // transport can branch server-side. A fork that carried its parent's handle would put two branches
    // into one remote session — silent and unrecoverable, which is why the `mode` test is kept as the
    // belt to `MapSessionStore`'s braces (it already withholds the handle on a fork).
    //
    // For a transport with no native resume this reduces to "append only", which is exactly the rule
    // the provider path had before the two were one method: `nativeFork` is false there, so the
    // disjunction collapses.
    if (forking) {
      // The handle to COPY, not to append to. The adapter tells them apart by comparing what it was
      // given against `session.forkFrom`, so "resume" and "fork from" never rest on one field.
      definition = { ...definition, providerSessionId: session.forkFrom!.handle };
    } else if (session.providerSessionId !== undefined && !foreign && (session.mode !== "fork" || nativeFork)) {
      definition = { ...definition, providerSessionId: session.providerSessionId };
    }
    return { definition, sent };
  }

  /**
   * Refuse a call whose conversation cannot fit the model, BEFORE spending it.
   *
   * The provider's own answer is `Prompt is too long` with nothing about which conversation, how far
   * over, or what to do — and it arrives after the request has been built and sent. This says which
   * model, what it holds, and roughly what was assembled, which is the difference between a run that
   * reports a problem and one that reports a rejection.
   *
   * DELIBERATELY approximate, and deliberately generous. There is no tokenizer here, so this counts
   * characters and divides — an estimate that runs low for code and JSON and high for prose. It is a
   * guard against the obviously-impossible, not a budget: it refuses only past a margin over the
   * stated limit, so a call anywhere near the line is still sent and the provider decides. Erring the
   * other way would refuse calls that would have worked, which is worse than the error it replaces.
   *
   * An unknown model, or one whose row carries no `contextLength`, never refuses anything.
   */
  private contextOverflow(definition: LlmCallDefinition): string | undefined {
    const model = definition.model;
    if (typeof model !== "string") return undefined;
    const limit = (this.options.contextLengthFor ?? defaultContextLength)(model);
    if (limit === undefined) return undefined;
    const text =
      definition.messages !== undefined
        ? JSON.stringify(definition.messages)
        : typeof definition.prompt === "string"
          ? definition.prompt
          : JSON.stringify(definition.prompt ?? "");
    const estimate = Math.round(text.length / CHARS_PER_TOKEN);
    if (estimate <= limit * OVERFLOW_MARGIN) return undefined;
    return (
      `the conversation does not fit ${model}: about ${estimate.toLocaleString()} tokens assembled against a ` +
      `${limit.toLocaleString()}-token context. It needs compacting, a shorter seed, or a model with more room — ` +
      `sending it would spend the call to be told the same thing less usefully.`
    );
  }

  /**
   * PHASE 3 — THE CALL. The one line the family disagrees about.
   *
   * Everything above and below this is shared: the same op became the same declaration under the
   * same session. A subclass overrides only this to reach a subprocess or an SDK instead of a
   * provider endpoint, and inherits the rest unchanged.
   */
  protected async invoke(definition: LlmCallDefinition, env: CallDeps, ctx: ExecServices): Promise<LlmCallResult> {
    // No per-call timeout ARGUMENT. A window reaches the call as cancellation now — `withDeadline`
    // and `hw` fold `AbortSignal.timeout(...)` into `ctx.abortSignal`, which `env.abortSignal` already
    // carries — so passing a number as well would be a second spelling of the same bound. The llm
    // layer keeps its own `def.timeoutMs ?? DEFAULT_TIMEOUT_MS` floor, so a call is still never
    // unbounded.
    return (this.options.runner ?? defaultRunner)(definition, env);
  }

  /**
   * PHASE 4 — THE PROJECTION (DESIGN §3.1). An `LlmOutput` — output value, thinking, tool calls,
   * finish reason — is what the PROVIDER produced. What an EXECUTION returns is the value of the op's
   * output parameter, and nothing else. So this is the boundary where the model payload stops:
   * everything past here sees a `ResolvedValue`, which is why `exec` and `hw` no longer name
   * `thinking` at all.
   */
  protected project(op: PromptOp<InlineFamily>, output: LlmOutput | undefined): ResolvedValue | undefined {
    return projectLlmOutput(op, output);
  }

  private async run(
    op: PromptOp<InlineFamily>,
    ctx: ExecServices,
    signal: AbortSignal,
    wasCanceled: () => boolean,
  ): Promise<ExecResult<ResolvedValue, LlmMetrics>> {
    const startMs = (ctx.clock ?? systemClock).now();
    /** A refusal made BEFORE any provider call. `costUsd: 0` is a real claim here — nothing was sent,
     *  so nothing was billed — which is why this is NOT the shape used when a call may have happened. */
    const refuse = (reason: string): ExecResult<ResolvedValue, LlmMetrics> => ({
      error: { classification: "permanent", reason },
      metrics: { startMs, durationMs: 0, costUsd: 0, costSource: "table" },
    });

    /**
     * A failure where a call MAY have been made and billed but its metrics were lost — a runner that
     * threw instead of resolving. A FAILED CALL STILL COSTS MONEY: a truncated generation bills the
     * tokens it emitted, a 5xx after the model started bills, and a validation failure is a call the
     * provider completed and charged for. So `costUsd: 0` here is not "free", it is "unmeasured", and
     * `costSource: "unknown"` is what says so — a budget settling this reserve is under-charging and
     * the provenance flag is the only signal it has.
     */
    const lostMetrics = (reason: string): ExecResult<ResolvedValue, LlmMetrics> => ({
      error: { classification: "permanent", reason },
      metrics: { startMs, durationMs: (ctx.clock ?? systemClock).now() - startMs, costUsd: 0, costSource: "unknown" },
    });

    // The LOUD-FAILURE check that used to stand here — refusing a `ctx.deadline` this bare core cannot
    // honour — is gone because the misconfiguration it caught is now unrepresentable. A window is a
    // construction option of `withDeadline` and no longer a field on `ExecServices`, so "set a
    // deadline without composing the wrapper" does not typecheck. A compile error beats a runtime
    // refusal, and neither beats a shape that cannot express the mistake.

    const tools = ctx.tools ?? this.options.tools;

    let definition: LlmCallDefinition;
    try {
      definition = this.lower(op, tools);
    } catch (e) {
      return refuse(`invalid llm config: ${(e as Error).message}`);
    }
    if (definition.sessionId !== undefined || definition.providerSessionId !== undefined) {
      return refuse(
        "the declaration carries sessionId/providerSessionId, but no session layer consumed it — compose withSession(...) around the core (the wrapper resolves and strips the session fields)",
      );
    }

    const picture = wantsPicture(definition);
    if (picture && !this.handlesPictures()) return refuse(`${definition.model} answers in text, and a picture is asked for here`);
    const given = this.handlesPictures() ? picturesOf(op) : [];
    if (given.length > 0) {
      if (!picture && seesPictures({ modalities: ModelInfo.instance.modalities(definition.model) }) === false) return refuse(`${definition.model} can't see pictures, and ${given.length === 1 ? "one was" : `${given.length} were`} sent with this`);
      try {
        definition = { ...definition, attachments: [...(definition.attachments ?? []), ...(await Promise.all(given.map((one) => fileOf(one, ctx))))] };
      } catch (e) {
        return refuse(`a picture sent with this could not be read: ${(e as Error).message}`);
      }
    }

    const session = ctx.session as ResolvedSession<ModelMessage> | undefined;
    /** The request turns this call ADDS beyond the stream it started from — its half of the delta. */
    let sent: ModelMessage[];
    // A picture is made from its own words: the conversation before them is neither sent nor measured.
    if (picture) sent = session === undefined ? [] : this.requestTurns(definition);
    else ({ definition, sent } = await this.applySession(definition, ctx));

    const overflow = this.contextOverflow(definition);
    if (overflow !== undefined) return refuse(overflow);

    const router = this.resolveRouter(ctx);
    // Only the DEFAULT provider path needs a router: a custom runner (a test fake, a recorded
    // transport) or a subclass reaching a subprocess resolves the call itself, so forcing env keys on
    // it would be gratuitous.
    if (!router && this.requiresRouter()) return refuse("no ModelRouter available (ctx.modelRouter or options.router)");

    // Combined abort: internal cancel + the caller's signal (the per-call timeout is applied in `llm`).
    const abortSignal = ctx.abortSignal ? AbortSignal.any([signal, ctx.abortSignal]) : signal;
    const env: LlmCallEnvironment & { modelRouter: ModelRouter } = {
      modelRouter: router as ModelRouter,
      validator: ctx.validator,
      abortSignal,
      toolExecutors: this.adaptTools(tools, ctx),
    };

    let call: LlmCallResult;
    try {
      call = await this.invoke(definition, env, ctx);
    } catch (err) {
      // A throw means we do not know what the provider saw, so nothing is reported: an invented delta
      // is worse than an absent one, because the mirror would then disagree with the remote silently.
      // The wrapper still releases its reservation.
      return lostMetrics(err instanceof Error ? err.message : String(err));
    }

    const made = call.value;
    if (made?.files !== undefined && made.files.length > 0 && ctx.files !== undefined) {
      try {
        call = { ...call, value: await kept(made, op, ctx.files) };
      } catch (e) {
        const { files: _lost, ...value } = made;
        call = { error: { classification: "permanent", reason: `it was made, and could not be kept: ${(e as Error).message}` }, value: { ...value, finishReason: "error" }, metrics: call.metrics };
      }
    }

    // NOTHING to report. The delta is already on `call.value` — an `LlmOutput` carrying `messages`
    // verbatim — and `withRecord` writes that payload into the record occupying this session position.
    // A session is the records sharing a `session.id`, so appending the turn and recording the call are
    // one write; there is no separate transcript to fold and no channel to fold it through.
    //
    // That covers the awkward cases without special-casing them. Repair turns are in the payload
    // because the provider genuinely produced them. A call that appended and THEN failed is recorded
    // too, because `withRecord` fills its stub either way — which matters, since those turns exist
    // remotely whether or not we kept them.
    //
    // What the executor DOES owe the delta is the request half: `sent` is prepended below so the
    // stored payload is the whole exchange rather than only what came back.
    if (session !== undefined && call.value !== undefined && sent.length > 0) {
      // Onto ENTRIES, which is where the conversation lives now — the payload holds one array and
      // the wire history is projected from it. Prepending to a `messages` field the call no longer
      // writes would store the request half where nothing reads it, and the stored exchange would be
      // the answer with no question in front of it.
      const asked = entriesOfMessages(sent as RawMessage[], { provider: providerOf(call.value.model), at: new Date().toISOString() });
      call = { ...call, value: { ...call.value, entries: [...asked, ...(call.value.entries ?? [])] } };
    }

    const output = call.value;
    // THE PAYLOAD, alongside the value — when the recorder asked for it.
    //
    // This replaced a `record` CONSTRUCTION option that swapped what the execution's value IS. That
    // could not be typed: `Out` is a static parameter, `AgentExecutor` drops it, and every agent class
    // therefore claimed to return a projection while returning a payload. Reported on its own channel
    // the value never changes, so there is no type to be wrong about — and the decision moves to the
    // layer that actually needs the payload, per call, instead of being fixed when the executor is built.
    const record = ctx.returnRecord === true ? { record: (output ?? { finishReason: "error" }) as unknown } : {};
    const value = this.project(op, output);

    const metrics: LlmMetrics = { ...call.metrics, startMs };
    // THE DELTA, on the declared channel — because in VALUE mode the payload does not survive this
    // line and the record would otherwise hold a position with no conversation in it.
    //
    // "The response IS the delta" (SESSIONS.md §7) holds only in RECORD mode, where the payload IS the
    // execution value and `withRecord` stores it whole. In value mode the projection above is the last
    // thing that sees `messages`, so a host composing `withRecord` around a value-mode core — which is
    // every host that uses exec's `withSessionPosition` rather than this package's `withSession` —
    // recorded the answer and lost the conversation. Silently: nothing failed, transcripts were just
    // always empty, and only a scripted fake (which reports here) ever produced one.
    //
    // Gated on `ctx.session` rather than on an option: a resolved position means a position layer is
    // composed, and a position layer is only ever composed with `withRecord` beneath it. So this is
    // exactly "somebody is recording", already known, needing no new seam. The cost when true is a
    // reference to an array that already exists.
    const reported = sessionOutcomeOfCall(ctx, output);

    // The turn was CUT, not completed. A steered `interrupt()` ends the call "successfully" with
    // `finishReason: "aborted"`, and settling that as an ordinary answer is how half a turn used to
    // read as a whole one — the record said `completed` about a call that never got to finish. The
    // signal exists right here at the transport and used to be erased on this line; carried as the
    // `interrupted` classification instead, the record can keep the partial AND say what it is.
    if (isOk(call) && output?.finishReason === "aborted") {
      return {
        error: { classification: "interrupted" as const, reason: "the turn was interrupted before it completed" },
        ...(value !== undefined ? { value } : {}),
        metrics,
        ...reported,
        ...record,
      };
    }
    if (isOk(call)) return { value: value as ResolvedValue, metrics, ...reported, ...record };

    // A cancel that raced the call re-classifies the provider's failure without discarding it — as
    // INTERRUPTED, not canceled: the call was RUNNING when it was cut, so its turns may already
    // exist remotely, which is exactly the promise `interrupted` makes and `canceled` does not.
    // A cancel that never reached dispatch still lands `canceled`, on the paths that never get here.
    // Only a failure the cut could have CAUSED is relabeled — a transport cut, a deadline, a cancel. A
    // permanent answer (a refused key, a 400, a validation error), an empty balance or a policy refusal
    // that happened to land while the signal fired — a sibling failing the run, say — is still what it
    // was: relabeled `interrupted`, a resume would re-dispatch a call certain to fail the same way.
    const canceled = wasCanceled() || ctx.abortSignal?.aborted === true;
    const causedByCut = CUT_SHAPED.has(call.error.classification);
    const error = canceled && causedByCut ? { ...call.error, classification: "interrupted" as const } : call.error;
    // Reported on failure TOO: turns the provider appended before it failed exist remotely whether or
    // not we kept them, and not recording them is divergence on the very next call.
    return { error, ...(value !== undefined ? { value } : {}), metrics, ...reported, ...record };
  }
}

/** A call's output with its files put where `files` keeps them, and its turn saying so. */
async function kept(output: LlmOutput, op: PromptOp<InlineFamily>, files: FileKeeper): Promise<LlmOutput> {
  const { files: made, ...rest } = output;
  const model = output.model;
  const kept = await Promise.all(made!.map((file) => files.keep(file, { ...(model !== undefined ? { model } : {}), prompt: op.user })));
  const said = files.words?.(kept) ?? kept.map((file) => file.name).join("\n");
  const entries = output.entries ?? entriesOfMessages([{ role: "assistant", content: said } as RawMessage], { provider: providerOf(model), at: new Date().toISOString() });
  return { ...rest, kept, entries };
}

/**
 * The conversation at a position, for a transport that has to REPLAY it.
 *
 * `ResolvedSession.messages` is non-enumerable, so it does not survive an object spread, a structured
 * clone, or a JSON round-trip. This used to fall back to `ctx.sessions.messages(id)` when it went
 * missing — which meant every executor had to be handed the whole store for a case that should not
 * happen, and which silently replayed NOTHING when the store was absent too.
 *
 * REFUSING is the honest answer. A replay that quietly sends no history is a call the provider answers
 * from an empty conversation while the workflow believes it continued one — the exact silent-divergence
 * failure the session model exists to prevent. Losing the accessor must cost an error, not correctness.
 */
async function priorMessages(session: ResolvedSession<ModelMessage>): Promise<ModelMessage[]> {
  if (typeof session.messages !== "function") {
    throw new Error(
      `session ${session.id} arrived without its messages accessor — it is non-enumerable and does not survive a spread or a clone, so pass the resolved session through untouched rather than copying it`,
    );
  }
  return await session.messages();
}

/**
 * What a value-mode call added to its conversation, as a `SessionOutcome` — absent when it added
 * nothing, or when no conversation was in play.
 *
 * Absent rather than empty is load-bearing: `withRecord` passes a reported outcome to `records.close`,
 * and a store reads `messages` there to decide whether the stored payload IS the conversation. An empty
 * report would claim a call that produced nothing, which is a different fact from a call that reported
 * nothing — a lowering refusal, say, where no provider was ever reached.
 */
function sessionOutcomeOfCall(
  ctx: ExecServices,
  output: LlmOutput | undefined,
): { session?: { providerSessionId?: string; provider?: string } } {
  if (output === undefined) return {};
  const { providerSessionId } = output;
  // NO MESSAGES. A prompt call's payload IS the conversation — its `entries` carry the reasoning and
  // the tool trace as well as the turns — and `SessionOutcome.messages` exists for the other case,
  // "an executor whose payload is not already a conversation". Reporting a derived copy here made a
  // store choose between two versions of one thing, and it chose the poorer: a record-mode payload
  // was replaced by a flattening of itself.
  //
  // `ctx` stays in the signature because the caller passes it and the shape is the seam's, not this
  // function's to narrow.
  void ctx;
  if (providerSessionId === undefined) return {};
  // A handle is the one thing a caller cannot recover by any other means — minted remotely, never in
  // the projected value — so it is reported whether or not a local position was ever resolved. WITH
  // its provider: a bare handle is meaningless, and the store keeping "the conversation's current
  // handle" must keep the pair (Identity and Resume §03).
  return { session: { providerSessionId, provider: providerOf(output.model) } };
}

/** Convenience factory mirroring the class constructor — the BARE core (no wrappers). Compose the
 *  cross-cutting behaviors you want with `compose(core).with(withRateLimit(...)).with(withRetry(...))`. */
export function createPromptExecutor(options: PromptExecutorOptions = {}): Executor<ExecServices, LlmMetrics> {
  // `never` is assignable to BOTH overloads' Out; the constructed instance's true Out is the flag's.
  return new PromptExecutor(options) as PromptExecutor<never>;
}
