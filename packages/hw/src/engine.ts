/**
 * The hierarchical-workflow engine — SPEC §3 (semantics), §10 (lifecycle).
 *
 * One `WorkflowEngine` executes one workflow run in-process. The evaluation loop is a
 * faithful transcription of SPEC §3.3:
 *
 *   1. Entering a state creates a fresh instance; declared inputs are resolved and
 *      validated (failure blocks the state → error termination to the parent).
 *   2. The engine runs the highest-priority unrun operation: ui, agent, skill, then
 *      child states in sequence order.
 *   3. When an operation completes, transitions are evaluated in declared order; the
 *      first whose `when` is true is taken (PENDING-valued conditions are skipped).
 *   4. A taken transition enters a child or terminates the state.
 *   5. No match → next operation. Async children start without blocking (§10.4);
 *      their completion — like every child completion — triggers another evaluation
 *      round. A child whose input wiring evaluates to PENDING parks until the
 *      referenced outputs resolve (the dataflow join).
 *   6. No operations, no match: wait for running children; when none remain,
 *      terminate.success.
 *
 * Sequence resets (SPEC §3.3): a transition to a sequence member clears the recorded
 * results of that member and every later member (superseded — history is preserved in
 * the event record), cancels any of them still running, and default ordering resumes.
 * Entering a member MOVES THE CURSOR to it, and child selection is "first member at or
 * after the cursor with no live record" — so a transition is a jump in either direction:
 * backwards it re-runs the tail, forwards it leaves the members it skipped skipped.
 * The cursor then HOLDS on that member while it runs, unless the child is `async`;
 * one child at a time is the default, and concurrency is something an author asks for.
 *
 * Unhandled failures (SPEC §3.3): an unrecoverable operation failure terminates the
 * state with error; a child that terminated with error/timeout and is not handled by
 * any transition in the following evaluation round does the same.
 */
import {
  type CapabilityRegistry,
  type Failure,
  type ExecMetrics,
  type ExecServices,
  type Executor,
  type FunctionInputs,
  type FunctionRegistry,
  type SyncOutputValidator,
  type InlineFamily,
  type JsonSchema,
  type JsonValue,
  type FunctionOp,
  type NamedParameter,
  type Operation,
  type Parameter,
  type PromptOp,
  type RefKind,
  type RegisteredFunction,
  type SessionStore,
  type Ref,
  type ResolvedValue,
  type Tool,
  type Workspace,
  type Clock,
  type OperationScope,
  MapSessionStore,
  canonicalize,
  sha256Hex,
  createOperationExecutor,
  hashOperation,
  isOk,
  resolveCalls,
  scopedOperationId,
} from "@declarative-ai/exec";
import type { InstanceAddress, InstanceAddressStep, WorkflowMetrics } from "./ports.js";
import type { LoadedInstance, LoadedOperation } from "./load.js";
import {
  createToolGate,
  PermissionLedger,
  planExitTool,
  withPermission,
  type Approver,
  type AskUser,
  type PermissionBaseline,
  type PermissionMode,
  type ToolGate,
  type ExecPolicy,
  type ProfileRule,
  type SmartApprover,
} from "@declarative-ai/permissions";
import { SchemaValidator } from "@declarative-ai/validate";
import { isPending, parseExpression, PENDING } from "./expr.js";
import { lowerExpression } from "./lowerExpr.js";
import type {
  ChildAssign,
  ExecEnvironmentDecl,
  LoadedChild,
  LoadedState,
  LoadedTransition,
  SlotMeta,
  TerminationOutcome,
  WorkflowBundle,
} from "./format.js";
import { ATTACHED_CHILD, environmentOf, isOperationList, operationsOf } from "./format.js";
import { bindElement, bindInputs, higherOrderEdgesOf, higherOrderOf, isResolvedValue, isResolveError, resolveInputs, resolveOperationInputs, resolveRef, type ResolutionScope, type Resolved } from "./resolve.js";
import { isByteStream, materialize, MaterializeError } from "./materialize.js";
import {
  isSessionExpr,
  publishedSession,
  resolveSession,
  sessionFromExpr,
  type NormalizedSession,
  type PublishedSession,
  type SessionBinding,
  type SessionExpr,
} from "./session.js";
import { addressPath, keyOfScopedName, NAME_KEY, type ScopedName } from "./scope.js";
import { jsonProjection, VarSpace, varListenOf, varsView, ROOT_ADDRESS, type HeapImage, type HeapObjects, type VarRead, type VarScope, type VarStore, type VarWrite } from "./vars.js";
import { isEnclosedBy, sourceStateId } from "./loader.js";
import { freshWorkspaceKey, isFreshWorkspace, RUN_RESOURCE_KEY, type NormalizedWorkspace } from "./workspace.js";
import { operationListNode, type OperationListNode, type OperationNode, type StateOperationNode } from "./operationNode.js";
import { isFannedOut } from "./fanout.js";
import { isArtifactRef, type ArtifactRef, type EngineEvent, type OperationKind, type Persistence } from "./ports.js";
// Computed fields (SPEC §5.3): evaluated once at entry, written into a per-instance definition.
import { fieldDependencies, fieldsView, materializeFields } from "./fields.js";
import { bindIntoSlots } from "./loader.js";
import { childrenReadBy } from "./validate.js";
import { EVENT_NAMESPACE, hasDefault, literalPermissions, SCRIPT_CODE_INPUT, SCRIPT_CONTROL, SCRIPT_FILE_INPUT, SCRIPT_FUNCTION, SPAWN_DEFAULTS, type HostedEachKind, type LiteralPermissions, type LoadedField, type SpawnFields } from "./format.js";
import { waitUntil } from "./duration.js";
import { hasScriptContext, INPUT_FUNCTION, loadScriptContext, runWithScriptHost, SLEEP_FUNCTION, sleepUntil, type AgentOptions, type ElementFunction, type InputOptions, type LlmCall, type ScriptHost } from "./scriptHooks.js";
import { elementVars, isUiElement, isUiVarProp, type JournaledDrawing, type UiElement } from "./uiElement.js";
import { baseStateIdOf, versionedSource, versionedStateId, versionedStates, versionHashOf, versionOfStateId, VERSION_CHILD, withVersionMount, type OfferedVersion, type VersionSource } from "./versions.js";
import { agentCall, answerOf, lowerLlmCall, ScriptCallError, ScriptRunState, ScriptSegments, withSessionOf, type LoweredCall, type ScriptModuleOptions } from "./scriptRun.js";
import { desugarOperation } from "./loader.js";
import { isCallableKind, isCallableSchema } from "@declarative-ai/exec";
import { isOperationValue } from "./resolve.js";
import { uuidv7 } from "./ids.js";
import {
  descentOf,
  isSkipAbort,
  nextStepOf,
  SkipAbort,
  type DirectedDescent,
  type DirectedOutcome,
  type DirectedTarget,
  type DirectedTransition,
  type DirectedTransitions,
} from "./directed.js";

/**
 * A round that cannot finish yet: a transition guard is waiting on a deferred call.
 *
 * A sentinel rather than a string outcome so it cannot be confused with a state id or an outcome
 * name at any of the three places a transition result is read.
 */
const WAITING: unique symbol = Symbol("ai-exec/hw transition waiting");

/**
 * A guard that could not be evaluated at all — distinct from one that evaluated to false.
 *
 * A sentinel for the same reason {@link WAITING} is: the three existing answers are a state id, a
 * wait, and nothing-matched, and "the question is broken" is none of those.
 */
const GUARD_FAILED: unique symbol = Symbol("ai-exec/hw transition guard failed");

/**
 * The rule a round fired, with what only the firing knows: its own wiring, its name, and what its
 * guard's deferred calls answered — `event` (the first answer, which `.event` reads) and `read`
 * (every deferred result the guard read, which is what taking the rule CONSUMES).
 */
interface TakenRule {
  to: string;
  inputRefs?: Record<string, Ref<InlineFamily>>;
  name?: string;
  event?: ResolvedValue;
  read: readonly string[];
}

/**
 * What a call's memo remembers: the value it produced, or the failure it produced.
 *
 * Both are DATA (§5) and both are serializable, which is what lets a host back this with something
 * durable. `PENDING` is deliberately not here — it is a scheduling state, not an answer.
 */
/** {@link hashOperation}, total: undefined for an op that has no stable content identity (a live
 *  stream input) rather than the throw a memo wants. */
function tryHashOperation(op: Operation<InlineFamily>): string | undefined {
  try {
    return hashOperation(op);
  } catch {
    return undefined;
  }
}

/** The scoped id an event stamps — {@link scopedOperationId} over a hash that may be absent. An
 *  unhashable op folds the same `"unhashable"` sentinel the record layer's own fallback uses, so
 *  the event and the record row agree on the id even when the content has no identity: the scope
 *  is unique, and the join must survive a stream input. */
/**
 * The approver an operation of ONE instance is handed: the same one, with the asking instance on
 * every request it makes (`PermissionRequest.instanceId`).
 *
 * The approver is placed once per run on the caller's services, so without this a host holding a
 * parked request could not say whose it is — which is exactly what it needs when a directed skip
 * interrupts one agent and not its `async` sibling. The INNERMOST stamp stands: a sub-workflow's
 * engine wraps the approver its parent already wrapped, and the request is made by the deepest
 * instance, so a stamp already present is kept rather than overwritten on the way out.
 */
function approverOf(approve: Approver | undefined, instanceId: string): Approver | undefined {
  if (approve === undefined) return undefined;
  return (req) => approve(req.instanceId !== undefined ? req : { ...req, instanceId });
}

/** {@link approverOf} for the question channel (`UserQuestionRequest.instanceId`). */
function askerOf(askUser: AskUser | undefined, instanceId: string): AskUser | undefined {
  if (askUser === undefined) return undefined;
  return (req) => askUser(req.instanceId !== undefined ? req : { ...req, instanceId });
}

function tryScopedId(hash: string | undefined, scope: OperationScope): string {
  return scopedOperationId(hash ?? "unhashable", scope);
}


/**
 * The state's own operation, as a member of `Instance.justFinished`: its completion is answered in the
 * round it triggers, once, as a child's is — what a rule `after: "operation"` is eligible in (SPEC §3.3).
 * Not a child key: a key is a declared name, and no name starts with `$`.
 */
const OPERATION_DONE = "$operation";

/**
 * A state's own rules a round consults: all of them, except that a rule `after: "operation"` is eligible
 * only in the round that answers the operation's completion (SPEC §3.3) — once per completion, as a
 * child's mount rules are.
 */
function stateRulesFor(def: LoadedState, eligible: readonly string[]): readonly LoadedTransition[] {
  const rules = def.transitions ?? [];
  return eligible.includes(OPERATION_DONE) ? rules : rules.filter((t) => t.after !== "operation");
}

/**
 * Whether a loaded instance's completed operation was never answered: no transition taken since and no
 * child entered — the stopped run ended between the operation and its first round.
 */
function owesOperationRound(loaded: LoadedInstance): boolean {
  return (loaded.index ?? 0) === 0 && (loaded.children ?? []).length === 0;
}

/**
 * A compiled `input()`'s key — `input`, `input_2`, … in the order the code waits (`scriptCompile`). The
 * wait is the boundary every version of a conversation shares: it has done nothing until it is answered,
 * so a run waiting at one can always be stepped past and the wait asked again by a newer version.
 */
const INPUT_KEY = /^input(_\d+)?$/;

/**
 * Whether an instance OWNS the run: the root, or the version a root (or a version before it) handed the
 * run to — so a conversation improved twice takes the second improvement too, one level deeper.
 */
function ownsRun(instance: Instance): boolean {
  if (instance.parent === undefined) return true;
  return instance.childKey === VERSION_CHILD && instance.parent.handedOff === true && ownsRun(instance.parent);
}


/**
 * Why two versions of a boundary's state are NOT the same boundary, or `undefined` when they are: the
 * same inputs by name and by type — for a compiled script's state, the variables live at that point —
 * and, for a compiled call, the same call (its label).
 */
function sameBoundary(key: string, old: LoadedState | undefined, next: LoadedState | undefined): string | undefined {
  if (old === undefined || next === undefined) return "the state is missing";
  const a = old.inputs ?? {};
  const b = next.inputs ?? {};
  const names = (m: Record<string, unknown>) => Object.keys(m).sort().join(",");
  if (names(a) !== names(b)) return `the state takes other inputs (${names(a)} → ${names(b)})`;
  for (const name of Object.keys(a)) {
    if (JSON.stringify(a[name]?.schema ?? null) !== JSON.stringify(b[name]?.schema ?? null)) return `'${name}' has another type`;
  }
  // An `input()` IS its key — the wait, whatever it now asks; any other compiled call is told by what it calls.
  if ((old as { generated?: unknown }).generated !== undefined && !INPUT_KEY.test(key) && old.label !== next.label) return `it is another call ('${old.label}' → '${next.label}')`;
  return undefined;
}

/** Two records of one segment's writes as one: per key, the later version, and every object either carried. */
function mergeWrites(first: readonly VarWrite[], then: readonly VarWrite[]): VarWrite[] {
  if (first.length === 0) return [...then];
  const out = new Map<string, VarWrite>(first.map((w) => [w.key, w]));
  for (const w of then) {
    const before = out.get(w.key);
    const objects = before?.objects !== undefined || w.objects !== undefined ? { ...(before?.objects ?? {}), ...(w.objects ?? {}) } : undefined;
    out.set(w.key, { key: w.key, version: w.version, ...(objects !== undefined ? { objects } : {}) });
  }
  return [...out.values()];
}

/**
 * Whether a level of a newer version declares the variables the old one does — the same names, the
 * same types — so it can be handed the old one's values (SPEC §4.8). A compiled script keeps what lives
 * across a cut in its states' scopes (SCRIPTS.md §8), so this is half of "the whole state the rest of B
 * reads", the inputs being the other half.
 */
function sameVars(old: LoadedState, next: LoadedState): string | undefined {
  const a = old.vars ?? {};
  const b = next.vars ?? {};
  const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((name) => a[name] === undefined || b[name] === undefined || JSON.stringify(a[name]!.schema ?? null) !== JSON.stringify(b[name]!.schema ?? null))
    .sort();
  return differ.length > 0 ? differ.join(", ") : undefined;
}

/**
 * A child the old run had already entered at this level that the newer version's state there reads —
 * through anything but the wiring of `next`, the child about to be entered, whose inputs are handed over
 * resolved. A compiled script's states read nothing but their live variables, which the boundary hands
 * over whole, so only a level written by hand is asked.
 */
function readsWhatRan(next: LoadedState, old: { passes: ReadonlyArray<ReadonlyMap<string, unknown>> }, enters: string): string | undefined {
  if ((next as { generated?: unknown }).generated !== undefined) return undefined;
  const mounts = { ...(next.children ?? {}) };
  if (mounts[enters] !== undefined) mounts[enters] = { ...mounts[enters]!, inputs: undefined } as LoadedChild;
  const reads = childrenReadBy({ ...next, children: mounts });
  for (const pass of old.passes) for (const ran of pass.keys()) if (ran !== enters && reads.has(ran)) return ran;
  return undefined;
}

/** Whether a value can travel in the journal as it is — a script's continuation always can. */
function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object" || value instanceof Uint8Array) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.values(value as Record<string, unknown>).every((v) => v === undefined || isJsonValue(v));
}

/** A recorded `sessionRef` (`<session>@<seq>`) back as the published node a loaded op carries. */
function publishedOfRef(ref: string | undefined): PublishedSession | undefined {
  if (ref === undefined) return undefined;
  const at = ref.lastIndexOf("@");
  return publishedSession(ref, at > 0 ? ref.slice(0, at) : ref);
}

export type CallResult = { value: ResolvedValue } | { error: string; failure?: Failure };

/**
 * A piece of what a state's prompt is writing, as its executor reports it (`output_partial`) — the
 * answer on its way, for a host that shows it as it comes. `text` is the new piece, not the whole.
 */
export interface OperationPartial {
  instanceId: string;
  stateId: string;
  /** Which call of an operation LIST (SPEC §7.1d); absent for a single operation. */
  index?: number;
  text: string;
}

/**
 * A value a function has so far (`ExecServices.partial`): a preview, a first result of several. Whole
 * each time, never a piece; the run records only the value the function returns.
 */
export interface FunctionPartial {
  instanceId: string;
  stateId: string;
  /** The registered function's name. */
  function: string;
  value: JsonValue;
}

export interface EngineConfig {
  bundle: WorkflowBundle;
  /**
   * Newer versions of the states a script CALLS (JaiRA decision 0029 §3): asked at each such call,
   * with the running version's hash. An offered version whose inputs match the call's is entered in
   * place of the running one, under a versioned id, and journaled (`version.adopted`) — see
   * `versions.ts`. Absent ⇒ a run runs the versions it started with, throughout.
   */
  versions?: VersionSource;
  /** The typed capability registry: `functions` (host code, sub-workflows, and delegated agent
   *  adapters alike — ONE map of discriminated entries, DESIGN §5.1), `skills` (named prompt
   *  templates), `tools` (executables an agent may call mid-loop). */
  registry: CapabilityRegistry<WorkflowMetrics>;
  /** The `Executor` a `PromptOp` dispatches to (`@declarative-ai/promptop`). Absent ⇒ a prompt state
   *  fails with that reason. Typed as a plain `Executor`, so the engine never learns that a prompt op
   *  has an llm lowering — dispatch is by OP KIND and nothing more (§4.1). */
  prompt?: Executor<ExecServices, WorkflowMetrics>;
  /**
   * The executor a CALL dispatches through (EXPRESSIONS.md §3).
   *
   * Supplying one is how a call gets the wrapper stack — retry, rate limiting, budget, and a
   * content-addressed `withMemoize`. Without it the engine invokes the registry entry directly,
   * which runs the operation but skips every one of those.
   *
   * Separate from `prompt` because it dispatches BOTH kinds: a call's callee may be either, and the
   * point of the seam is that one composed stack covers both.
   */
  operations?: Executor<ExecServices, WorkflowMetrics>;
  /**
   * What was already paid for, by SCOPED id — the durable half of call answering (Identity and
   * Resume §04).
   *
   * A repeat is answered by identity: a guard re-evaluated on round three computes the same scoped
   * id as its first round (same instance, same site, same content), and this seam is where a LOADED
   * run finds the answer its stopped predecessor recorded. The engine keeps its own in-run map
   * beside it, so within one run a repeat costs nothing whether or not a host supplies this.
   *
   * Sync on purpose: it is read during binding resolution, which cannot suspend (`renderTemplate`
   * resolves inside a `String.replace` callback). Only COMPLETED calls should be answered — a
   * failed record is a retry, not an answer.
   */
  answers?: (scopedId: string) => CallResult | undefined;
  /** SYNC by requirement: slot validation runs mid-walk (`validateSlotValue`) and cannot suspend;
   *  hw schemas are inline documents, so a sync validator is the inline family's truth. */
  validator?: SyncOutputValidator;
  persistence?: Persistence;
  /** Forwarded to runtimes/functions (rate limiter, meter, ...) as their `services`. `validator`/session
   *  store are supplied by the engine. */
  services?: ExecServices;
  /**
   * The conversation store this run's transcripts live in.
   *
   * Config rather than a field on `services`, because it is the ENGINE's dependency and not an
   * executor's: the engine resolves each operation's position from it and hands the executor the
   * position. Nothing below needs the store — a host composing a session layer gives that layer its
   * own copy at construction, which is where the code that forks with it can see it.
   */
  sessions?: SessionStore;
  clock?: Clock;
  /**
   * Mints one instance id per instance entered — UUIDv7 over the engine clock by default.
   *
   * An instance id is DURABLE: minted once, never reused, and meaningless to parse — the id a
   * journal event carries is the id a later load points at, which a per-walk counter could never
   * be. Injectable for the same reason `clock` is: a test that asserts on event payloads needs
   * ids it can predict.
   */
  newInstanceId?: () => string;
  onEvent?: (event: EngineEvent) => void;
  /**
   * What each state's prompt writes, as it writes it ({@link OperationPartial}). A tap like `onEvent`,
   * and like it never allowed to change the run — but never journaled: the answer is recorded once, when
   * it lands, and a piece of it is only how it looked on the way. Absent, nothing reads the stream.
   */
  onPartial?: (partial: OperationPartial) => void;
  /**
   * What each function hands over while it runs ({@link FunctionPartial}), from a state's own function
   * operation or a script's call. A tap like `onPartial`: never journaled, never able to change the run.
   * Absent, nothing reads them (the handle's events are bounded, so none pile up).
   */
  onFunctionPartial?: (partial: FunctionPartial) => void;
  /** Tool-call permissions (DESIGN §5.1, "Permissions: two orthogonal axes"). `approve` collects a human decision on `ask`
   *  (the interactive gate); absent ⇒ a state's tools run UNGUARDED. `baseline` is the workflow-wide default
   *  policy; `process` is the host-owned overlay carrying `always` decisions across runs in one process;
   *  `smart` maps a tool name to its `smart`-mode policy (arg-inspecting; escalates to `ask` when uncertain). */
  permissions?: {
    approve?: Approver;
    baseline?: PermissionBaseline;
    process?: Map<string, PermissionMode>;
    smart?: Record<string, SmartApprover>;
    /** Custom profiles by name (DESIGN §5.1, "Permissions: two orthogonal axes") — a `runtime.permissions.profile`
     *  naming one of these gates tools by it instead of the built-in read-only/plan/full. A
     *  {@link ProfileTable} answers for tools the host never registered; a predicate cannot. */
    profiles?: Record<string, ProfileRule>;
    /** The host's own per-call narrowing — see `ExecPolicy.scopeOf`. */
    scopeOf?: ExecPolicy["scopeOf"];
    /** The words an agent reads for a refused call — see `ExecPolicy.refusal`. */
    refusal?: ExecPolicy["refusal"];
    /** The block a call is decided under, asked at each decision — see `ExecPolicy.permissionsOf`. */
    permissionsOf?: ExecPolicy["permissionsOf"];
  };
  /** Per-BUNDLE workspace resolver (DESIGN §5.1, NAMES.md §10): maps a resource key — the `workspace` an author
   *  named, as `name#<instance address>`, or the run's own — to the workspace its tools act within, so a subtree
   *  or a fan-out element can isolate (e.g. per-worktree). `declared` is the name and what `environment.names`
   *  configured it with; absent for the run's own bundle. Returns `undefined` ⇒ fall back to the single
   *  run-level `services.workspace`. Absent ⇒ always the run-level one. */
  workspaceFor?: (resourceKey: string, declared?: { name: string; configuration: JsonValue }) => Workspace | undefined;
  /**
   * How a compiled script's code runs (SCRIPTS.md §6.2, §9): where its imports resolve, whether an
   * imported file may run, and what "an agent" means for `agent()`. Absent ⇒ a script may import
   * nothing and `agent()` is `llm()` with Claude's `null` contract.
   */
  scripts?: ScriptModuleOptions;
  /**
   * Where a HOSTED fan-out's elements go (WORKFLOWS.md §6.3) — the seam `each: "task"` and
   * `each: "split"` hand their elements through. The engine resolves the elements exactly as it does
   * for an inline fan-out and then, instead of entering them, asks the host what became of them; the
   * answer settles the mount's record as an inline batch's gathered outputs would. Absent ⇒ a hosted
   * mount fails with that reason, since the engine has no run of its own to make.
   */
  fanOut?: FanOutHost;
  /**
   * Whether a child may be entered NOW — asked of the host at every entry, by the mounted state's id
   * (a variant id as the bundle holds it), and answered with the reason it may not, or `undefined`.
   *
   * A refused entry is a BLOCKED child: `instance.blocked` with the host's words, and the child's
   * record fails permanent, through the seam a wiring failure takes — so a rule on the mount that
   * names the failure may handle it, and with none the parent fails (SPEC §3.4). Nothing is resolved
   * or called for a refused child, and a fan-out is refused once, for the mount. Asked at the entry
   * and never cached, so a host's answer changing mid-run reaches the next entry. A run's ROOT is not
   * asked: whether a run may start at all is the host's to decide before it constructs one.
   */
  entryRefusal?: (stateId: string) => string | undefined;
  /**
   * The lists THIS run is split on, when it is a run a `"split"` made — see {@link SplitEntry}. A
   * mount whose `each: "split"` wire names one of these resolves the list to this run's element and
   * runs it INLINE: the run is already on the far side of that split, and a second one over the same
   * list would fan out over its siblings.
   */
  split?: readonly SplitEntry[];
  /**
   * The port DIRECTED transitions arrive through (SPEC §3.3, `directed.ts`). The engine attaches
   * itself for the length of the run; a move queued on the port before that — a finished run being
   * reopened to take one — is claimed by the instance it names as the load builds it.
   */
  directed?: DirectedTransitions;
  /**
   * VARIABLES (SPEC §4.8). `store` keeps the ROOT scope's variables somewhere of the host's own, in
   * place of the journal, which then records their keys and versions only.
   * `snapshotEvery` is how many journaled writes pass between two `heap.snapshot` records (default
   * 64; 0 never snapshots), so a restore need not fold every write since the run began.
   */
  vars?: {
    store?: VarStore;
    snapshotEvery?: number;
    /**
     * VERIFY write tracking (SPEC §4.8): after every record of a write, walk the whole heap as a
     * flush once did and throw a `WriteTrackingError` naming any write tracking missed. For tests —
     * it costs what tracking saves. Default: on when the environment says `HW_VERIFY_TRACKING=1`.
     */
    verifyTracking?: boolean;
  };
}

/**
 * One list a run is split on (§6.3): the wire's authored expression, and which element of it this
 * run is. Matched by expression TEXT because that is what two mounts naming the same list share —
 * the lowered wires are separate trees.
 */
export interface SplitEntry {
  expr: string;
  index: number;
}

/** What the host is handed for a hosted fan-out — see {@link EngineConfig.fanOut}. */
export interface FanOutRequest {
  kind: HostedEachKind;
  /** The instance that mounted the fan-out: its durable id and its state. */
  instanceId: string;
  stateId: string;
  /** The mount, and which entry of it — the address every mirrored `instance.entered` sits under. */
  key: string;
  occurrence: number;
  /** The mounted state — what each element is a run of. */
  state: string;
  /**
   * The elements, each with its inputs resolved, in element order. Empty when the mount is being
   * CONTINUED from a stopped run and the elements are the recorded ones in `loaded`.
   */
  elements: ReadonlyArray<{ inputs: Record<string, ResolvedValue> }>;
  /**
   * The elements a stopped run recorded under this mount, when the run is being continued — the
   * host's own mirrored rows, read back. The host answers from what it made for them, never by
   * making them again.
   */
  loaded?: readonly LoadedInstance[];
  /** Which element properties are its identity, title and dependencies, and how a split starts. */
  spawn: SpawnFields;
  /** The authored expression of each axis, by input — what a split run is split ON. */
  exprs: Readonly<Record<string, string>>;
  /** Whether the mount is `async` — the host runs the elements together, else one after another. */
  async: boolean;
  /** Fires when the mounting instance is aborted — the host stops waiting, and what it made is its own. */
  signal: AbortSignal;
}

/**
 * How a hosted fan-out ended — the mount's record. A `"task"` host gathers its elements' terminations
 * with {@link combineElements}; a `"split"` host that made a run of EVERY element answers success
 * with what it made, and this run ends after the mount.
 */
export interface FanOutEnded {
  outcome: TerminationOutcome;
  outputs?: Record<string, ResolvedValue>;
  failure?: Failure;
}

/**
 * The host kept ONE element for this run — a split's own element (§6.3). The run is then split on
 * the list at `index`, so every later mount over that list narrows to the element, and the element
 * runs HERE, inline, as element 0 of a one-element batch — exactly as it does in the runs the host
 * made of the others — and the sequence continues. Only a `"split"` host asked with fresh elements
 * may answer so: a `"task"` host, or one asked about recorded rows, is booked as a failed child.
 */
export interface FanOutContinued {
  outcome: "continue";
  index: number;
}

export type FanOutOutcome = FanOutEnded | FanOutContinued;

export type FanOutHost = (request: FanOutRequest) => Promise<FanOutOutcome>;

/** How one element ended — what a `"task"` host hands {@link combineElements} per element. */
export interface ElementTermination {
  outcome: TerminationOutcome;
  outputs?: Record<string, ResolvedValue>;
  failure?: Failure;
}

export interface WorkflowRunOptions {
  inputs: Record<string, ResolvedValue>;
  abortSignal?: AbortSignal;
  /**
   * The variables' heap as the stopped run's journal last recorded it (`heapImageOf`, SPEC §4.8) —
   * read by `loadRun` only. Each live instance the load rebuilds gets its scope's variables back
   * from it, under the same keys, with every object shared as it was.
   */
  heap?: HeapImage;
  /**
   * The drawings a stopped `.tsx` script had open (`drawingsOf` over its journal, SCRIPTS.md §19) —
   * read by `loadRun` only. Each is drawn again as its instance is rebuilt: its element evaluated
   * afresh over the restored variables, and journaled `ui.drawn` with `restored`.
   */
  drawings?: readonly JournaledDrawing[];
}

/**
 * A drawing a `.tsx` script made (SCRIPTS.md §19), kept while its instance lives and the person has
 * not closed it: what it was drawn from, and the variables it read — whose change redraws it.
 */
interface LiveDrawing {
  drawingId: string;
  owner: Instance;
  elementId: string;
  fn: ElementFunction;
  captured: Record<string, JsonValue>;
  element: JsonValue;
  reads: Map<string, number>;
  dirty: boolean;
  present?: Record<string, JsonValue>;
}

/**
 * A live instance's variables, as a host reads and writes them (SPEC §4.8) — `WorkflowEngine.vars`.
 *
 * `read` is the prototype lookup code in that instance would make, unrecorded. `write` assigns
 * where the name is declared, checked against its schema; it is processed BETWEEN segments — while
 * code is running anywhere in the run it waits — and journaled as `var.written` with `by`. A write
 * that cannot be made answers `{ error }` rather than throwing: a host's mistake is not the run's.
 */
export interface InstanceVars {
  readonly address: string;
  names(): string[];
  read(name: string): unknown;
  write(name: string, value: unknown, by?: string): Promise<{ key: string; version: number } | { error: string }>;
  /**
   * The declaration `name` resolves to from here — its key, its version now, and the instance that
   * DECLARED it (address and durable id) — or `undefined` when nothing in scope declares it. What a
   * UI host binds a drawing to (SPEC §8.3): the variable lives as long as that instance does.
   */
  binding(name: string): { key: string; version: number; address: string; instanceId: string } | undefined;
}

export interface WorkflowRunResult {
  outcome: TerminationOutcome;
  outputs?: Record<string, ResolvedValue>;
  failure?: Failure;
  artifacts: ArtifactRef[];
  metrics: { childLlmCalls: number; childCost: number; durationMs: number };
}

interface TerminationRecord {
  outcome: TerminationOutcome;
  outputs?: Record<string, ResolvedValue>;
  failure?: Failure;
  /** What the state's operation reported, carried up so a parent can read it (SPEC.md §6.1). */
  operation?: StateOperationNode;
}

/** What `.each` reads while ONE element of a fan-out is being wired (WORKFLOWS.md §6.2). */
interface EachContext {
  /** The element's number: its row-major position across every `each` axis, 0-based. */
  index: number;
  /** The element's position along each `each` wire, by the input that wire feeds. */
  axis: Record<string, number>;
}

/**
 * One element of a fan-out, before it runs: FRESH, with its inputs already resolved, or LOADED from a
 * stopped run's description — history to read back, or a live instance to continue.
 */
type FanOutElement =
  | { inputs: Record<string, ResolvedValue>; loaded?: undefined }
  | { inputs?: undefined; loaded: LoadedInstance };

/**
 * A stopped run's children, regrouped so a fan-out's elements arrive together.
 *
 * A description lists instances in entry order, one per INSTANCE — which for a fanned-out mount is
 * one per element, all under the same key and the same occurrence. The engine keeps one record per
 * key, so the elements are gathered back into the entry they were, and a re-entered fan-out (a loop
 * around it) is a new occurrence and therefore a new group.
 */
type LoadedChildGroup =
  | { key: string; single: LoadedInstance; elements?: undefined }
  | { key: string; single?: undefined; elements: LoadedInstance[] };

function groupLoadedChildren(children: readonly LoadedInstance[] | undefined): LoadedChildGroup[] {
  const out: LoadedChildGroup[] = [];
  for (const child of children ?? []) {
    // A state a script CALLED is no mount's record: the call re-attaches it (`Instance.called`).
    if (child.childKey === undefined || child.calledAt !== undefined) continue;
    if (child.element === undefined) {
      out.push({ key: child.childKey, single: child });
      continue;
    }
    const last = out[out.length - 1];
    if (
      last !== undefined &&
      last.elements !== undefined &&
      last.key === child.childKey &&
      (last.elements[0]?.occurrence ?? 0) === (child.occurrence ?? 0)
    ) {
      last.elements.push(child);
    } else {
      out.push({ key: child.childKey, elements: [child] });
    }
  }
  return out;
}

/**
 * Every coordinate tuple of a cartesian product, in row-major order: the FIRST axis is the outer
 * loop, so `.each.index` counts the way the wires were declared. An empty axis empties the product.
 */
function tuplesOf(axes: readonly (readonly unknown[])[]): number[][] {
  const count = axes.reduce((n, axis) => n * axis.length, 1);
  const out: number[][] = [];
  for (let k = 0; k < count; k++) {
    const coords: number[] = new Array<number>(axes.length);
    let rest = k;
    for (let a = axes.length - 1; a >= 0; a--) {
      const length = axes[a]!.length;
      coords[a] = rest % length;
      rest = Math.floor(rest / length);
    }
    out.push(coords);
  }
  return out;
}

/**
 * A fan-out's termination from its elements': every output an ARRAY in element order, and the first
 * element that ended badly naming the whole — with WHICH element, since "child 'component' failed"
 * is nothing anyone can act on when there were seven of them.
 */
export function combineElements(key: string, childDef: LoadedState | undefined, terms: readonly ElementTermination[]): ElementTermination {
  const bad = terms.findIndex((term) => term.outcome !== "success");
  if (bad >= 0) {
    const term = terms[bad]!;
    const reason = term.failure?.reason ?? `ended with ${term.outcome}`;
    return {
      outcome: term.outcome,
      failure: { ...(term.failure ?? { classification: "permanent" }), reason: `child '${key}' element ${bad}: ${reason}` },
    };
  }
  // Every output the child DECLARES is present, as an array, even where no element produced it (an
  // optional output nobody filled) — and above all when there were NO elements: `[]` is the value a
  // fan-out over nothing has, and a consumer reading it should find an empty list, not a hole.
  const names = new Set(Object.keys(childDef?.outputs ?? {}));
  for (const term of terms) for (const name of Object.keys(term.outputs ?? {})) names.add(name);
  const outputs: Record<string, ResolvedValue> = {};
  for (const name of names) outputs[name] = terms.map((term) => term.outputs?.[name] ?? null) as ResolvedValue;
  return { outcome: "success", outputs };
}

/**
 * How a batch settles its record. An inline batch gathers (§6.2). A SPLIT mount run inline is a run
 * on the far side of the split (§6.3) — the batch is its one element, and the mount reads as an
 * ordinary mount does: the element's own outputs, not one-element arrays of them. That is what lets
 * every later sibling read `.children.ux.output.patterns` as the value it was written to expect.
 */
function settleBatch(key: string, decl: LoadedChild, childDef: LoadedState | undefined, terms: readonly TerminationRecord[]): TerminationRecord {
  if (decl.eachKind === "split" && terms.length === 1) return terms[0]!;
  return combineElements(key, childDef, terms);
}

/** A settled child record as the termination it recorded — the shape an element's run returns. */
function termOf(record: ChildRecord): TerminationRecord {
  return {
    outcome: record.outcome ?? "error",
    ...(record.outputs !== undefined ? { outputs: record.outputs } : {}),
    ...(record.failure !== undefined ? { failure: record.failure } : {}),
    ...(record.operation !== undefined ? { operation: record.operation } : {}),
  };
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

interface ChildRecord {
  instanceId: string;
  status: "running" | "done";
  outcome?: TerminationOutcome;
  outputs?: Record<string, ResolvedValue>;
  /** The child's own operation node — what `children.<key>.operation.*` reads (SPEC.md §6.1). */
  operation?: StateOperationNode;
  /**
   * Why it ended, when it ended badly.
   *
   * Carried on the record rather than left in the termination alone because the parent reports an
   * unhandled child failure from HERE, and "terminated with error" on its own names the outcome
   * without naming the cause — which is the difference between a message someone can act on and one
   * they have to reproduce first.
   */
  failure?: Failure;
  /**
   * The inputs the child was ENTERED with — `children.<key>.inputs` (SPEC §6.1).
   *
   * Readable because a child that fails publishes no outputs, and a rule that recovers from the
   * failure often has to carry on from exactly what the child was given: a compiled script's
   * `catch` resumes with the variables as they stood before the call that failed (SCRIPTS.md §7).
   */
  inputs?: Record<string, ResolvedValue>;
  /**
   * A directed transition stepped past this child while it was running (SPEC §3.3). Set — and the
   * child's `instance.terminated` journaled — BEFORE its abort, so however the child's own run then
   * ends (an interrupted operation may well complete), the record reads `skipped`, the completion
   * answers nothing, and no round is owed for it.
   */
  skipped?: boolean;
  /**
   * What the mount's `assigns` last wrote, by target (`<var>.<path>`), as canonical JSON — so an
   * output followed as it resolves (SPEC §4.3) is written once per value, and the child's success
   * does not write again what it already holds.
   */
  followed?: Map<string, string>;
  abort: AbortController;
  promise: Promise<void>;
}

/** One state instance (SPEC §3.4) — results never leak across instances. */
interface Instance {
  id: string;
  stateId: string;
  def: LoadedState;
  /**
   * This root handed the run to a newer version of itself (decision 0029 §3): its `$version` child runs
   * from the boundary on, and the root ends with that child's outcome, never with a rule of its own.
   */
  handedOff?: true;
  /**
   * Its loop is WAITING on its children, with nothing of its own in hand — the one moment a newer
   * version can be mounted beside it from outside the loop (`takeNewerVersion`) without racing a round.
   */
  idle?: true;
  /** A switch to a newer version is being made from the wait (`takeNewerVersion`). */
  switching?: true;
  /** Mounting the newer version it handed the run to failed: it ends with this, from its loop. */
  switchFailure?: Failure;
  /** Its loop has ended: no switch is made under it from here. */
  versionClosed?: true;
  childKey?: string;
  parent?: Instance;
  inputs: Record<string, ResolvedValue>;
  /** Operation-produced outputs accumulated so far. */
  outputs: Record<string, ResolvedValue>;
  /**
   * The resource bundle this instance's subtree runs in — workspace, permission ledger, and the
   * scope a `"session"` approval covers (DESIGN §5.1).
   *
   * Carried on the INSTANCE rather than recomputed per operation because it is inherited: an
   * operation that declares no session runs in whatever bundle encloses it, all the way up to the
   * run's own. That inheritance is what keeps a worktree and its approvals alive across a retry or
   * a loop iteration, neither of which changes what the author DECLARED (DESIGN.md §5.1).
   */
  resourceKey: string;
  /**
   * What this instance's own operation reported — `operation.*` in an expression (SPEC.md §6.1).
   *
   * Accumulated on the instance rather than derived from the events journal, because an expression
   * cannot read a journal: that inaccessibility is the whole reason this namespace exists.
   */
  operation?: StateOperationNode;
  /**
   * Where this instance sits in the tree — the key a {@link ReplaySource} is asked with.
   *
   * Carried rather than computed on demand because it is only knowable on the way IN: an occurrence
   * counts entries under one key in one parent, so it has to be taken when the entry happens. After
   * the fact the parent's `children` map holds one record per key and the count is gone.
   */
  address: InstanceAddress;
  /**
   * How many times each child key has been entered under this instance, ever.
   *
   * Distinct from `children`, which holds the LIVE record per key: a sequence reset deletes the
   * entry there, and a loop's iterations would all read as occurrence 0. This one only counts up, so
   * two iterations of one child are two addresses.
   */
  entries: Map<string, number>;
  /**
   * The CALL SITES this instance has dispatched from, by content key — the sequence half of an
   * operation's scope (`ExecServices.scope`).
   *
   * Sequence 0 is reserved for the state's own operation; every call site gets a number of its own
   * on first sight. Keyed by the call's content hash so a re-evaluation at one site — a guard's
   * third round asking the same question — carries the same scope and therefore the same record id,
   * while a different ask never shares one. Per instance, so a loop's next iteration (a new
   * instance) shares nothing.
   */
  sites: Map<string, number>;
  /** The next call-site sequence number — 1-based, 0 being the state's own operation. */
  nextSite: number;
  /**
   * What a compiled script's code recorded before the run stopped (`LoadedInstance.scriptCalls`) —
   * the answers a re-run of its code is handed back instead of asking again (SCRIPTS.md §11).
   */
  scriptCalls?: readonly import("./load.js").ScriptCallRecord[];
  /**
   * The states this instance's script had CALLED when the run stopped, by call site
   * (`LoadedInstance.calledAt`): a re-run of the code reaching that site with no settled answer
   * re-attaches the instance — continuing a live one, reading a terminated one's end — rather than
   * calling the state again (SCRIPTS.md §11). Taken out as it is re-attached.
   */
  called?: Map<string, import("./load.js").LoadedInstance>;
  /**
   * Transitions this instance has taken — EVERY one, forward jumps and the exit included.
   *
   * What `run.iteration` used to count, and what an author almost never meant by it: a forward
   * `{ "when": …, "to": "draft" }` that skips a child spends one, so a `max_iterations` budget
   * written against the old spelling was short by however many jumps the spine happened to take.
   * Kept under the name that says what it is.
   */
  index: number;
  /**
   * PASSES: transitions backward into a sequence member at or before the one most recently
   * entered.
   *
   * The number a re-plan loop is actually written against, and the index into a child's history:
   * one pass is one row across every child, which holds only if the counter moves when the spine
   * goes back and stays put when it goes on.
   */
  iteration: number;
  /** Whether the state's operation has run (§7.1: a state has ONE operation — one call, or a list). */
  opRun: boolean;
  /**
   * How many calls of an operation LIST have completed (SPEC §7.1d) — where a run resumes. A list
   * runs from here, so a loaded instance whose journal recorded the first calls runs only the rest.
   * Always 0 for a single operation, which has nothing to resume inside.
   */
  callsDone: number;
  /**
   * Live child records by child key; `undefined`/absent = never ran or superseded.
   *
   * ALWAYS the last entry of {@link passes} — the two are one object, not two copies, so every
   * existing read and write through `children` lands on the current pass without knowing there are
   * others.
   */
  children: Map<string, ChildRecord>;
  /**
   * Every pass, oldest first — `.children.<key>` is the sequence of records this key held, one per
   * pass, and `[-1]` is the live one.
   *
   * A pass begins on a BACKWARD transition (see `Instance.iteration`) by copying the current map, so
   * a child the reset does not clear carries forward BY REFERENCE: index `i` means the same pass for
   * every key, which is what lets a guard compare a draft with the critique that judged it. Before
   * this, the sequence reset deleted the record outright and a loop's earlier passes were
   * unreachable — the wire was authorable and resolved to nothing, every time.
   */
  passes: Array<Map<string, ChildRecord>>;
  /**
   * How far along `sequence` the cursor has moved. A transition into a sequence member is a JUMP: it
   * sets the cursor there, so members BEFORE it stay skipped. Scanning from 0 for the first member
   * with no record instead — which is what this replaced — made a forward jump fall back and run
   * everything it had just jumped over, on the next round.
   */
  cursor: number;
  /**
   * The SYNC child the cursor is currently parked on. The cursor does not advance past it while it
   * runs — that is what `async` means, and the only thing it means.
   *
   * This used to be unset for sequence entries, so the loop entered the next member the instant the
   * previous one had a *record*: every plain child in a sequence ran concurrently, and `async: true`
   * changed nothing anywhere. Ordering came out right only when dataflow happened to park a consumer
   * on its producer.
   */
  heldFor?: string;
  /**
   * Why a transition GUARD refused, when one did.
   *
   * Carried on the instance because `firstMatchingTransition` answers in a vocabulary of outcomes
   * ("take this one", "wait", "nothing matched") that has nowhere to put a sentence.
   */
  guardFailure?: Failure;
  /** The child most recently ENTERED — what `run.cursor` reports to a guard. */
  entered?: string;
  /**
   * Children that finished since the last evaluation round — whose own `transitions` are eligible
   * THIS round and no other (`ChildDecl.transitions`).
   *
   * A list rather than a flag on the record, because eligibility is about the round and not about the
   * child: a record stays `done` forever, so reading the status instead would make an unconditional
   * child transition fire again on every later round, and a state with two such children could never
   * reach its second one.
   */
  justFinished: string[];
  /** Child keys whose error/timeout termination has not yet been handled by a transition. */
  unhandledFailures: Set<string>;
  /**
   * A hosted SPLIT under this instance settled, and its round has not yet answered (§6.3). If the
   * round takes no rule, the state ends successfully: the sequence continues in the runs the host
   * made, not here. A rule that fires clears it — the author said where to go instead.
   */
  endedBySplit?: boolean;
  abort: AbortController;
  timedOut: boolean;
  notify: Notifier;
  /**
   * The deferred calls this instance has demanded, by cache key — what a taken transition CONSUMES.
   *
   * See {@link WorkflowEngine.consumeDeferred}: an event is not a value, so the answer to "did the
   * user drag it" cannot outlive the round that acted on it.
   */
  deferredKeys: Set<string>;
  /**
   * The rule being TAKEN, while its own wiring resolves — what `.event` reads (`EVENT_NAMESPACE`).
   *
   * Set for exactly the span between a rule firing and the child it enters being wired, and cleared
   * after, so `.event` is in scope nowhere else (the validator refuses it everywhere else anyway).
   * `event` is the value the rule's first deferred call resolved to, absent when it read none.
   */
  firing?: { event?: ResolvedValue };
  /**
   * `notify.count` when the latest evaluation round STARTED. A wake signalled after it — a child
   * ending, a wait settling — while the round was still running had nobody waiting to hear it, and a
   * loop that then blocked would sit on news it had missed until something ELSE happened. The waits
   * a loop blocks in compare against this and go straight to the next round instead. Absent before
   * the first round.
   */
  roundMark?: number;
  /** Whether any evaluation round has run — see the final check in `evaluationLoop`. */
  evaluated?: boolean;
  /** What `attachedAssigns` last wrote into the attached child, by target — see `ChildRecord.followed`. */
  followedAttach?: Map<string, string>;
  /** Its outputs are being followed now (`followOutputs`); `followAgain` asks for one more pass after. */
  following?: boolean;
  followAgain?: boolean;
  /**
   * The instance's SETTLED computed fields (SPEC §5.3), by authored path — what `value.settled`
   * journaled, and what a loaded instance is handed back. `def` is the definition with these written
   * in; this is the record of which were.
   */
  fieldValues: Map<string, ResolvedValue>;
  /** Fields not yet settled — read as PENDING by an expression, so a dependent parks. */
  unsettledFields: Set<string>;
  /**
   * The DIRECTED transition this instance has been handed and not yet taken (SPEC §3.3) — held
   * while a sync child holds the cursor, unless it says `skip`. The latest one wins: a person who
   * moves a card twice means the second place.
   */
  directed?: DirectedTransition;
  /**
   * An entry a LOADED instance owes: its stopped run journaled a directed transition and died
   * before the target entered (`LoadedInstance.directed`). Made first, and not journaled again.
   */
  owedEntry?: { to: string; inputs?: Record<string, ResolvedValue>; descent?: DirectedDescent };
  /**
   * This instance's SCOPE OBJECT (SPEC §4.8): the variables its state declares, its prototype the
   * scope of the instance enclosing it in the same workflow. Made with the instance, before anything
   * in it resolves, so an input binding and a guard read the same chain the code does.
   */
  scope: VarScope;
  /**
   * The variables each call of the operation READ, by key and version, until its completion journals
   * them — keyed by the call's index (`-1` for a single operation).
   */
  callReads?: Map<number, Map<string, number>>;
}

/**
 * A DEFERRED call in flight — one whose registered function declared `deferred` and has not settled.
 *
 * The engine STARTS it and reads it later, rather than awaiting it inside the round that needed it.
 * That is the whole difference between the two kinds of embedded call, and it exists because a call
 * that waits on the world may never finish: awaiting one inside a round would hold the round open,
 * and a round holding open is a state that can neither report what it is waiting for nor be woken by
 * anything else that happens to it.
 *
 * Keyed by the same content hash its result will be cached under, so the second round to demand the
 * same call finds it in flight instead of starting a second one.
 */
/**
 * What resolution reports back when it asks for a call's result and there is none.
 *
 * `inFlight` distinguishes the two reasons a call has no result: it has not been started, or it has
 * been started and is waiting. The first is work to do; the second is what the round is waiting FOR.
 */
type CallDemand = (op: Operation<InlineFamily>, key: string, inFlight: boolean) => void;

interface DeferredCall {
  /** The instance whose binding demanded it — what gets woken when it settles, and what cancels it. */
  instance: Instance;
  /** The op as dispatched (arguments bound), for diagnostics and for {@link WorkflowEngine.waitingOn}. */
  op: Operation<InlineFamily>;
  /** Stop it. Settles the call with a `canceled` failure if it had not settled already. */
  cancel: () => Promise<void>;
  /** Resolves when the call has settled and its result is in the cache. Never rejects. */
  settled: Promise<void>;
  /**
   * A taken transition CONSUMED this wait while it was in flight (`consumeDeferred`): it is being
   * cancelled, and what it settles with is not an answer to anything. Without the mark the
   * cancellation's own failure landed in the results AFTER the consume had cleared them, and a
   * state that carried on — which a standing rule's always does — read its next round's guard
   * against "the call was canceled" instead of registering a fresh wait.
   */
  withdrawn?: boolean;
}

class Notifier {
  private waiters: Array<() => void> = [];
  private signals = 0;
  /**
   * How many times this has been signalled, ever. Not a latch — a signal with nobody waiting still
   * reaches nobody — but what lets a waiter ask "has anything happened since I last looked"
   * (`Instance.roundMark`), which is the question a latch would have answered.
   */
  get count(): number {
    return this.signals;
  }
  signal(): void {
    this.signals++;
    const w = this.waiters;
    this.waiters = [];
    for (const resolve of w) resolve();
  }
  wait(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

/**
 * A template hole: a dotted path (`{{.inputs.x}}`) reads this state's data, and a bare name is a
 * document on the search path — the expression grammar's two roots.
 */
const TEMPLATE_REF = /\{\{\s*(\.?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)\s*\}\}/g;


/** One conversation turn — a `ModelMessage`-compatible shape, so the built-in `conversationMode` transcript
 *  and the llm session path share ONE representation in a record's payload. */
type Turn = { role: "user" | "assistant"; content: string };


/**
 * The resource bundle an instance runs in — workspace, permission ledger, approval scope.
 *
 * Only a NAME names a bundle. A session REF arrived through data flow from an operation that may
 * live anywhere in the tree, so it says nothing about which workspace this state should act in; and
 * `null` / absent say nothing about resources at all. In every one of those cases the enclosing
 * instance's bundle is inherited, bottoming out at the run's own.
 *
 * This is what makes the bundle survive replay: a retry and a loop iteration are new instances, but
 * neither changes what the author DECLARED, so both land on the same key their predecessor did.
 */
/**
 * The engine's view of a finished call, for the `operation.*` namespace (SPEC.md §6.1).
 *
 * `usage` is passed through as the measurement record rather than re-shaped, so a metric an executor
 * starts reporting reaches expressions without a second mapping to keep in sync. `cost` is lifted out
 * of it because money is the field everyone asks for by name.
 *
 * `provider` and `attempts` are NOT here yet, deliberately. Neither reaches hw's seam today — they
 * are things the executor knows and does not report — so declaring them would give the lint a field
 * it could never resolve. They arrive with the executor-reported delta (DESIGN.md §1.6), and
 * {@link operationNodeSchema} gains them at the same time, so the type never promises more than the
 * engine fills.
 */
function operationNodeOf(
  outcome: TerminationOutcome,
  metrics: WorkflowMetrics | undefined,
  model: string | undefined,
  session?: PublishedSession,
  /** What the call RETURNED — see {@link operationOutputOf}. */
  returned?: ResolvedValue,
): OperationNode {
  // The END position, not the start: you append AT a position but do not know where the call
  // finished until the provider resolves, and "append after me" / "fork after me" both want the end.
  const output = operationOutputOf(returned, session);
  return {
    outcome,
    ...(metrics !== undefined ? { usage: metrics as unknown as Record<string, JsonValue>, cost: metrics.costUsd ?? 0 } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

/**
 * What `operation.output` holds: the value the call returned, with `session` alongside it.
 *
 * The value ITSELF, not a record built around it — an object return exposes its own properties, an
 * array return IS the array, a blob return is the bytes. This mirrors {@link outputSchemaOf}, and
 * the two have to agree or the type would promise a shape the engine never writes.
 *
 * `session` is attached where the container can hold a property, which is an object or an array —
 * both carry named properties in JS, and the array case is exactly why this is not a plain spread.
 * A scalar return cannot carry one; the author's value wins there rather than being wrapped to make
 * room for the engine's, since wrapping would break every binding that reads the value.
 *
 * Written UNDER a returned value of the same name, for the same reason.
 */
function operationOutputOf(value: ResolvedValue | undefined, session?: PublishedSession): JsonValue | undefined {
  const position = session === undefined ? undefined : ({ id: session.id, end: { id: session.end.id } } as JsonValue);
  if (value === undefined) return position === undefined ? undefined : ({ session: position } as JsonValue);
  if (position === undefined) return value as JsonValue;
  // Not a container — a string, a number, bytes, a live stream. Nothing to hang a property on.
  if (value === null || typeof value !== "object" || value instanceof Uint8Array || isByteStream(value)) {
    return value as JsonValue;
  }
  if (Array.isArray(value)) {
    // A copy, so the returned array is not mutated under whoever else is holding it.
    const withSession = [...value] as unknown as Record<string, JsonValue>;
    if (withSession["session"] === undefined) withSession["session"] = position;
    return withSession as unknown as JsonValue;
  }
  const record = value as Record<string, JsonValue>;
  return { ...(record["session"] === undefined ? { session: position } : {}), ...record } as JsonValue;
}

/** One pass's view of a child, as an expression reads it. `undefined` = it did not run in that pass. */
/**
 * `operation` as a LIST state's expressions read it (SPEC §6.1, §7.1d): call `i`'s authored fields
 * with its node laid over them at `[i]`, and the list-wide `output`, `outcome` and `cost` hung on the
 * array — nothing hung before any call has run, so `.operation.outcome` is `undefined` then.
 */
function operationListView(authored: readonly Record<string, unknown>[], nodes: OperationListNode | undefined): unknown {
  const view = authored.map((fields, i) => ({ ...fields, ...(nodes?.[i] ?? {}) })) as unknown as Record<string, unknown>;
  if (nodes !== undefined) {
    view["output"] = nodes.output;
    if (nodes.outcome !== undefined) view["outcome"] = nodes.outcome;
    if (nodes.cost !== undefined) view["cost"] = nodes.cost;
  }
  return view;
}

function passView(rec: ChildRecord | undefined): Record<string, unknown> | undefined {
  if (rec === undefined) return undefined;
  // IN FLIGHT is PENDING and not absence: a consumer of a running child WAITS, where a consumer of
  // one that never ran proceeds without it. Collapsing the two is what silently drops an optional
  // input instead of parking on it.
  if (rec.status === "running") return { output: PENDING, outcome: PENDING, operation: PENDING, inputs: rec.inputs ?? {} };
  return {
    output: rec.outputs ?? {},
    outcome: rec.outcome,
    operation: rec.operation ?? {},
    inputs: rec.inputs ?? {},
    ...(rec.failure !== undefined ? { failure: { classification: rec.failure.classification, reason: rec.failure.reason } } : {}),
  };
}

/**
 * A child key as an expression sees it: the array of its passes, which ALSO answers as its last one.
 *
 * `.children.critique[-2].output` reads the pass before this one; `.children.critique.output` reads
 * the current pass, because the live view's own properties are hung on the array. One value serves
 * both spellings, so neither the interpreter nor the producer resolver needs a rule about which is
 * meant — `memberOf` finds an own property, `at` indexes, and the array is the array either way.
 *
 * The same move `operationOutputOf` makes for a prompt op returning a list with `session` on it: a
 * JS array carries named properties, and using that is what keeps the two readings one object rather
 * than two that can drift.
 */
function passesOf(instance: Instance, key: string): unknown {
  const views = instance.passes.map((pass) => passView(pass.get(key)));
  const live = views[views.length - 1];
  const array = views as unknown as Record<string, unknown>;
  // `{}` for a key that has never run, matching what a never-entered child has always read as — so
  // `.children.k.outcome` is `undefined` rather than an error before `k` has been anywhere.
  for (const [name, value] of Object.entries(live ?? {})) array[name] = value;
  return array;
}

/** The model an operation resolved to — read off the config the call was actually made with. */
function modelOfOp(op: Operation<InlineFamily>): string | undefined {
  const config = (op as { config?: unknown }).config;
  if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
  const model = (config as { model?: unknown }).model;
  return typeof model === "string" ? model : undefined;
}

/**
 * This instance's address, counting the entry as it takes it.
 *
 * MUTATES the parent's tally, which is the only way an occurrence can be right: it means "how many
 * times this key had been entered before now", and only the moment of entry knows that. Reading it
 * back off `children` later would answer 0 every time, because a sequence reset deletes the record
 * a loop's previous iteration left there.
 */
function addressOf(parent: Instance | undefined, childKey: string | undefined): InstanceAddress {
  if (parent === undefined || childKey === undefined) return [];
  const occurrence = parent.entries.get(childKey) ?? 0;
  parent.entries.set(childKey, occurrence + 1);
  return [...parent.address, { childKey, occurrence }];
}

/**
 * The nearest ENCLOSING instance of one state, by the id it loads under (DESIGN.md §1.6).
 *
 * The seam a session scope resolves through, and the reason a loop needs no rule of its own: a scope
 * above the loop finds one instance on every pass, so the worktree and the permission ledger survive
 * the iterations, while a scope inside it finds a new instance each time. "Nearest" is what makes a
 * self-mounting subtree work — the enclosing frame, like a stack.
 *
 * Starts at `from` rather than at its parent, because a state may scope a name to ITSELF (which is
 * what a bare name does) and its own instance is then the anchor.
 */
function enclosingInstance(from: Instance | undefined, stateId: string): Instance | undefined {
  for (let at = from; at !== undefined; at = at.parent) {
    if (at.def.id === stateId) return at;
  }
  return undefined;
}

/**
 * The seam a scoped name's key resolves through (`keyOfScopedName`): the nearest enclosing instance
 * of `stateId`, spelled as the address path a key carries — see `addressPath` for why an address and
 * not an instance id.
 */
function anchorPathOf(from: Instance | undefined, stateId: string): string | undefined {
  const anchor = enclosingInstance(from, stateId);
  return anchor === undefined ? undefined : addressPath(anchor.address);
}

/**
 * The resource bundle a new instance runs in: workspace, permission ledger, `"session"` approval scope.
 *
 * Keyed on the WORKSPACE the state resolves in (`workspace.ts`) — the `(name, scope)` pair, never the
 * bare name, so two subtrees that each wrote `"main"` meaning different things do not share a
 * worktree. It used to be keyed on the SESSION's name, which made one declaration answer two
 * questions; a session now names a conversation and nothing else (NAMES.md §10).
 * `scopeWorkspace` rather than `environment.workspace` because the latter exists only on a state
 * that declares an operation, and naming a workspace on a composite ROOT is the ordinary way to give
 * a whole subtree one bundle.
 *
 * `null` is a FRESH one private to this instance — and so to the subtree under it, which inherits
 * it — whatever the chain named; ABSENT inherits the enclosing instance's. `named` records which
 * name a key came from, so the host can be handed the name's
 * configuration along with the key.
 */
function resourceKeyFor(def: LoadedState, parent: Instance | undefined, selfAddress: InstanceAddress, named: Map<string, ScopedName>): string {
  const declared = def.scopeWorkspace;
  if (declared === undefined) return parent?.resourceKey ?? RUN_RESOURCE_KEY;
  // `selfAddress` rather than a walk for the commonest case by far — a declaration scoped to the
  // state that wrote it. The instance does not exist yet at the point this is called, so its own
  // address is passed in; every other scope is an ANCESTOR and is found by walking.
  const anchorOf = (stateId: string): string | undefined => (stateId === def.id ? addressPath(selfAddress) : anchorPathOf(parent, stateId));
  // A `null` has no name, and is anchored like one all the same: the state that WROTE it, so the
  // subtree below shares the one fresh bundle rather than each state minting its own.
  if (isFreshWorkspace(declared)) return freshWorkspaceKey(anchorOf(declared.$in) ?? declared.$in);
  const key = keyOfScopedName(declared, anchorOf);
  named.set(key, declared);
  return key;
}

/** Where a call's `renderUI` config is kept between the call being made and it settling. */
interface PresentHolder {
  config?: Record<string, JsonValue>;
}

export class WorkflowEngine {
  /** The name each resource key came from — what `workspaceFor` is told beside the key. */
  private readonly workspaceNames = new Map<string, ScopedName>();
  /** Compiled scripts' code, prepared through the module loader (SCRIPTS.md §6.2). */
  private readonly segments: ScriptSegments;
  /** Choices that outlive the instance that made them, by what they are held for — see `choiceKey`. */
  private readonly sessionChoices = new Map<string, Promise<{ value: ResolvedValue } | { failure: Failure }>>();
  private readonly validator: SyncOutputValidator;
  private readonly clock: Clock;
  private readonly newInstanceId: () => string;
  /** A run-level configuration failure (e.g. a required `function` is not registered):
   *  aborts the whole run rather than looping as a state-level outcome a transition
   *  might keep re-entering. */
  private fatal?: Failure;
  private rootAbort?: AbortController;
  private readonly artifacts: ArtifactRef[] = [];
  /** RUN-SCOPED session store: states sharing a logical `sessionId` continue the same conversation when the
   *  llm executor is composed with `withSession` (opt-in; orthogonal to the built-in `conversationMode`
   *  preamble). Exposed to child executors via `ctx.sessions`; an app-provided store takes precedence. */
  private readonly sessionStore = new MapSessionStore();
  /** Synchronous mirror of every transcript this run has read or written, keyed by session id — the
   *  read side of `{ conversation }` bindings, which resolve synchronously. */
  private readonly transcripts = new Map<string, Turn[]>();
  /** RUN-SCOPED permission ledger (DESIGN §5.1, "Persistence granularity — a scope chain"): owns the session/run overlays and the
   *  authored baseline; the host-owned `process` overlay is injected so `always` decisions cross runs. */
  private readonly permissions: PermissionLedger;
  private childLlmCalls = 0;
  private childCost = 0;

  /**
   * Spend accumulated so far, readable MID-RUN.
   *
   * A run that crashes has usually already paid for the children it completed — a failed call still
   * costs money — so the caller needs the running total rather than a zero from a result it never got.
   */
  spentSoFar(): { childLlmCalls: number; childCost: number } {
    return { childLlmCalls: this.childLlmCalls, childCost: this.childCost };
  }

  /**
   * The lists this run is split on — {@link EngineConfig.split} as given, plus whatever a split
   * host KEPT for this run since (see {@link FanOutContinued}): the run that kept element 0 of a
   * list is split on it exactly as the runs made of the other elements are.
   */
  private readonly splits: SplitEntry[];

  constructor(private readonly config: EngineConfig) {
    this.varSpace = new VarSpace(
      { check: (schema, value) => this.checkVarValue(schema, value), assigned: (asking, _owner, key) => this.varAssigned(asking, key) },
      // A store keeps the root's variables, all of them.
      config.vars?.store !== undefined,
      { verify: config.vars?.verifyTracking ?? verifyTrackingFromEnv() },
    );
    if (config.versions !== undefined) {
      if (config.bundle.states[config.bundle.rootId] !== undefined) this.rootHash = versionOfStateId(config.bundle.rootId) ?? versionHashOf(config.bundle, config.bundle.rootId);
      for (const def of Object.values(config.bundle.states)) {
        for (const child of Object.values(def.children ?? {})) {
          if (child.called === true && !this.calledHashes.has(child.state)) this.calledHashes.set(child.state, versionHashOf(config.bundle, child.state));
        }
      }
    }
    this.segments = new ScriptSegments(config.scripts);
    this.validator = config.validator ?? new SchemaValidator();
    this.clock = config.clock ?? { now: () => Date.now() };
    this.splits = [...(config.split ?? [])];
    // Timestamped off `this.clock` rather than `Date.now()`, so an id's time half and the journal's
    // timestamps cannot disagree about when one entry happened under a virtual clock.
    this.newInstanceId = config.newInstanceId ?? (() => uuidv7(this.clock.now()));
    this.permissions = new PermissionLedger({
      // Falling back to the services seam for the same reason `resolveTools` does for the approver:
      // `createWorkflowExecutor` forwards the caller's compiled policy as `services.policy` and never
      // sets `permissions`, so without the fallback the production ledger resolved every mode against
      // an EMPTY baseline while the UI displayed the policy as in force.
      baseline: config.permissions?.baseline ?? config.services?.policy?.baseline,
      process: config.permissions?.process,
    });
  }

  async run(options: WorkflowRunOptions): Promise<WorkflowRunResult> {
    // The async context the script hooks find their caller through — loaded before anything runs,
    // so dispatching a call never waits on it (SCRIPTS.md §6).
    if (this.usesScripts()) await loadScriptContext();
    const start = this.clock.now();
    const rootDef = this.config.bundle.states[this.config.bundle.rootId];
    if (!rootDef) throw new Error(`root state '${this.config.bundle.rootId}' missing from bundle`);
    const abort = new AbortController();
    if (options.abortSignal) {
      if (options.abortSignal.aborted) abort.abort();
      else options.abortSignal.addEventListener("abort", () => abort.abort(), { once: true });
    }
    this.rootAbort = abort;
    const inputs = this.resolveRootInputs(rootDef, options.inputs);
    let record: TerminationRecord;
    this.attachDirected();
    try {
      if ("error" in inputs) {
        record = { outcome: "error", failure: { classification: "permanent", reason: inputs.error } };
      } else {
        record = await this.runInstance(this.config.bundle.rootId, rootDef, inputs.values, abort, undefined, undefined);
      }
    } finally {
      this.config.directed?.detach(this);
    }
    if (this.fatal) {
      record = { outcome: "error", failure: this.fatal };
    }
    return {
      outcome: record.outcome,
      outputs: record.outputs,
      failure: record.failure,
      artifacts: this.artifacts,
      metrics: { childLlmCalls: this.childLlmCalls, childCost: this.childCost, durationMs: this.clock.now() - start },
    };
  }

  /**
   * Continue a STOPPED run from its description — loading, not replaying (Identity and Resume §04).
   *
   * The description is the journal joined to the record store: the log carries the tree, the inputs
   * and the transitions; the records carry the outputs. The machine is CONSTRUCTED from it — every
   * instance keeps its recorded id, every terminated child becomes the record its parent reads, and
   * the evaluation loop is re-entered exactly where the instance's own fields say it stands. Only
   * the active leaves dispatch again: an instance whose operation never honestly settled re-issues
   * it, and because the id and the site are the recorded ones, the scoped record id recomputes
   * identically and the store REOPENS the cut record rather than inserting a second ask.
   *
   * What this is not: a re-walk. Nothing already journaled is journaled again — a loaded instance's
   * `instance.entered` is already in the journal the description was read from, so the continuing
   * run adds only what it newly enters and newly dispatches. (The live spine USED to re-state its
   * entry so a resume's own journal could stand alone, from when a resume was a separate run with a
   * separate journal; once a task became one journal, every reload of a waiting task appended
   * another "entered" per live instance to a log that already held it.) No
   * guard already paid for pays again (`EngineConfig.answers` serves repeats by scoped identity),
   * and the tree keeps the very ids the conversation records point at.
   */
  async loadRun(loaded: LoadedInstance, options: WorkflowRunOptions = { inputs: {} }): Promise<WorkflowRunResult> {
    if (this.usesScripts()) await loadScriptContext();
    const start = this.clock.now();
    const abort = new AbortController();
    if (options.abortSignal) {
      if (options.abortSignal.aborted) abort.abort();
      else options.abortSignal.addEventListener("abort", () => abort.abort(), { once: true });
    }
    this.rootAbort = abort;
    const rootDef = this.config.bundle.states[loaded.stateId];
    let record: TerminationRecord;
    if (!rootDef) {
      record = { outcome: "error", failure: { classification: "permanent", reason: `loaded root state '${loaded.stateId}' missing from bundle` } };
    } else {
      // Seed the transcript mirror before any output recomputes: `{ conversation }` bindings resolve
      // synchronously from it, and only the live prompt path writes it — a loaded state whose op
      // already completed never dispatches, so without this its `finish` (terminated history and the
      // live spine alike) would report a recorded success's conversation as not available.
      await this.seedTranscripts(loaded);
      if (options.heap !== undefined) this.varSpace.restore(options.heap);
      if (options.drawings !== undefined) this.pendingDrawings = [...options.drawings];
      this.attachDirected();
      try {
        record = await this.resumeInstance(loaded, rootDef, abort, undefined);
      } finally {
        this.config.directed?.detach(this);
      }
    }
    if (this.fatal) {
      record = { outcome: "error", failure: this.fatal };
    }
    return {
      outcome: record.outcome,
      outputs: record.outputs,
      failure: record.failure,
      artifacts: this.artifacts,
      metrics: { childLlmCalls: this.childLlmCalls, childCost: this.childCost, durationMs: this.clock.now() - start },
    };
  }

  // --- events ---------------------------------------------------------------

  private emit(event: EngineEvent): void {
    // A completion carries what its call read and what its segment wrote (SPEC §4.8) — attached
    // here, at the one place every completion passes, so no dispatch path can forget them.
    let wrote: { writes: VarWrite[]; by: string } | undefined;
    if (event.type === "operation.completed" || event.type === "operation.failed") {
      const records = this.takeCallVarRecords(event.instanceId, event.index);
      wrote = records.writes;
      if (records.reads !== undefined || (wrote !== undefined && wrote.writes.length > 0)) {
        event = { ...event, ...(records.reads !== undefined ? { reads: records.reads } : {}), ...(wrote !== undefined && wrote.writes.length > 0 ? { writes: wrote.writes } : {}) };
      }
    }
    this.journal(event);
    if (wrote !== undefined) {
      this.announce(wrote.writes, wrote.by);
      this.drainHostWrites();
    }
    // A drawing lives no longer than the instance whose scope it reads.
    if (event.type === "instance.terminated" && this.uiDrawings.size > 0) {
      for (const [id, drawing] of this.uiDrawings) if (drawing.owner.id === event.instanceId) this.uiDrawings.delete(id);
      this.wakeClosed();
    }
  }

  /**
   * Hand each piece of a prompt's answer to `onPartial` as it arrives. The stream is the handle's one
   * consumer's, and this is it; a listener that throws, or a stream that cannot be read, changes nothing.
   */
  private async tapPartials(handle: { events: AsyncIterable<{ type: string; text?: string }> }, instance: Instance, index: number | undefined): Promise<void> {
    try {
      for await (const event of handle.events) {
        if (event.type !== "output_partial" || typeof event.text !== "string" || event.text.length === 0) continue;
        try {
          this.config.onPartial?.({ instanceId: instance.id, stateId: instance.stateId, ...(index !== undefined ? { index } : {}), text: event.text });
        } catch {
          // An observer's bug is the observer's.
        }
      }
    } catch {
      // A stream already taken, or one that broke: the answer still lands through `result`.
    }
  }

  /**
   * Hand each value a function has so far to `onFunctionPartial` as it arrives — the handle's events'
   * one consumer, as `tapPartials` is a prompt's. A listener that throws changes nothing.
   */
  private async tapValues(handle: { events: AsyncIterable<{ type: string; value?: JsonValue }> }, instance: Instance, name: string): Promise<void> {
    try {
      for await (const event of handle.events) {
        if (event.type !== "value_partial" || event.value === undefined) continue;
        try {
          this.config.onFunctionPartial?.({ instanceId: instance.id, stateId: instance.stateId, function: name, value: event.value });
        } catch {
          // An observer's bug is the observer's.
        }
      }
    } catch {
      // A stream already taken, or one that broke: the answer still lands through `result`.
    }
  }

  /** Journal one event, then show it to the observer. */
  private journal(event: EngineEvent): void {
    // The JOURNAL is allowed to throw. It is the durable record, and a write that failed silently
    // would leave a replay missing an event it has no way to know it is missing — so the failure
    // travels, and `enterChild` turns it into a run failure with a reason rather than a stall.
    this.config.persistence?.record(event, this.clock.now());
    // An OBSERVER is not. `onEvent` is a tap for whoever is watching; a listener that throws is a
    // bug in the listener, and taking the run down with it would make watching a run change it.
    try {
      this.config.onEvent?.(event);
    } catch {
      // Nothing to report it with that is not itself an observer.
    }
  }

  // --- instance loop --------------------------------------------------------

  private async runInstance(
    stateId: string,
    def: LoadedState,
    inputs: Record<string, ResolvedValue>,
    abort: AbortController,
    childKey: string | undefined,
    parent: Instance | undefined,
    // Minted by the CALLER rather than here, because the caller needs it first: `enterChild` stamps
    // it on the child record before this promise is even constructed, which is what lets a child
    // that CRASHES be terminated under the id it was entered under instead of a sentinel.
    id: string = this.newInstanceId(),
    /**
     * The address step this instance is entered under, when the CALLER already took it — an element
     * of a fan-out (§6.2), whose occurrence was counted once for the whole entry rather than once per
     * element. Absent for an ordinary entry, which counts its own.
     */
    step?: InstanceAddressStep,
    /** The script call site entering this instance, when a compiled script called it (SCRIPTS.md §10). */
    calledAt?: string,
  ): Promise<TerminationRecord> {
    // Taken ONCE, before the literal: `addressOf` mutates the parent's entry tally, so asking for it
    // twice would count this entry twice and hand the second reader a different occurrence.
    const address = step === undefined ? addressOf(parent, childKey) : [...(parent?.address ?? []), step];
    const instance: Instance = {
      id,
      stateId,
      def,
      childKey,
      parent,
      inputs,
      outputs: {},
      // Resolved once, on entry, from the parent's bundle and this state's own declaration — so a
      // subtree that declares nothing shares its enclosing bundle rather than minting one per state.
      resourceKey: resourceKeyFor(def, parent, address, this.workspaceNames),
      // Taken on the way in, for the reason the field documents: an occurrence is a count of entries
      // and there is nothing left to count once the entry is over. A root has no child key and
      // therefore no step, so the run itself is the empty address.
      address,
      entries: new Map(),
      sites: new Map(),
      nextSite: 1,
      index: 0,
      iteration: 0,
      opRun: false,
      callsDone: 0,
      // One pass to start with, and `children` IS it — see the field docs. Assigned below, because
      // the two names have to reach the same Map object.
      children: undefined as unknown as Map<string, ChildRecord>,
      passes: [],
      cursor: 0,
      justFinished: [],
      unhandledFailures: new Set(),
      abort,
      timedOut: false,
      notify: new Notifier(),
      deferredKeys: new Set(),
      fieldValues: new Map(),
      unsettledFields: new Set(),
      scope: this.newScope(def, parent, address.at(-1), id, stateId, calledAt),
    };
    // Pass 0, with `children` and `passes[0]` the same Map — the invariant every read depends on.
    instance.children = new Map();
    instance.passes.push(instance.children);
    this.registerLive(instance);
    this.emit({
      type: "instance.entered",
      instanceId: instance.id,
      stateId,
      childKey,
      parentInstanceId: parent?.id,
      ...(step?.element !== undefined ? { element: step.element } : {}),
      ...(calledAt !== undefined ? { calledAt } : {}),
      inputs: shallowRedactArtifacts(inputs),
    });

    // An input authored with a BINDING (not just a static default, and not wired by the parent)
    // resolves here, once, against the state's own scope — the by-name fill and the parent wire only
    // populate FREE inputs. Without this a bound input, which validation type-checks and fan-out
    // counts as a real consumer, would read as `undefined` everywhere `{ input: … }`/`inputs.*` is used.
    // The VARIABLES (SPEC §4.8) are declared next: an initial value may read the inputs, and the
    // fields — which may read a variable — settle after.
    const inputFailure = this.resolveInputBindings(instance) ?? this.declareVars(instance);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The COMPUTED FIELDS (SPEC §5.3): the inputs have bound, and everything else the document
      // computes settles now, in dependency order, before the instance reads its own definition.
      const fieldFailure = inputFailure ?? (await this.evaluateFields(instance));
      // SPEC §5 limits.timeout (seconds) → terminate.timeout — off the MATERIALIZED definition, since
      // the limit itself may have been computed.
      timer = this.startTimer(instance);
      const attachFailure = fieldFailure ?? (await this.enterAttached(instance));
      const loopRecord = attachFailure !== undefined ? this.finish(instance, "error", attachFailure) : await this.evaluationLoop(instance);
      // Attached HERE, at the one place a record leaves this instance, rather than at each of the
      // dozen `{ outcome: … }` returns inside the loop — every one of which would otherwise have to
      // remember, and a forgotten one is a `children.<key>.operation` that is silently empty.
      const record: TerminationRecord = this.skippedOr(
        instance,
        instance.operation !== undefined ? { ...loopRecord, operation: instance.operation } : loopRecord,
      );
      this.emitTerminated(instance, record);
      return record;
    } finally {
      this.liveInstances.delete(instance.id);
      this.outputFollowers.delete(instance);
      this.varSpace.retire(instance.scope);
      if (timer !== undefined) clearTimeout(timer);
      await this.cancelRunningChildren(instance);
      // A wait outlives nothing. An instance that has terminated — succeeded, failed, been superseded
      // by a sequence reset — must not leave a registration standing, or a person is left looking at
      // a request for a run that no longer exists.
      await this.cancelDeferredCalls(instance);
    }
  }

  // --- loading (Identity and Resume §04) ------------------------------------

  /**
   * One loaded instance as a live `Instance` — the construction `loadRun` is made of.
   *
   * Everything the evaluation loop reads is on the instance, which is what makes loading possible
   * at all: reconstruct the fields and re-enter the loop. The recorded id, sites and entry counts
   * are kept verbatim, because they are what the record ids and addresses were computed from.
   */
  private buildLoadedInstance(loaded: LoadedInstance, def: LoadedState, abort: AbortController, parent: Instance | undefined): Instance {
    const sites = new Map<string, number>((loaded.sites ?? []).map(([key, seq]) => [key, seq]));
    let nextSite = Math.max(1, loaded.nextSite ?? 1);
    for (const seq of sites.values()) nextSite = Math.max(nextSite, seq + 1);
    const entries = new Map<string, number>();
    for (const child of loaded.children ?? []) {
      if (child.childKey === undefined) continue;
      entries.set(child.childKey, Math.max(entries.get(child.childKey) ?? 0, (child.occurrence ?? 0) + 1));
    }
    // `run.cursor` reports the child most recently ENTERED, and the description's children are in
    // entry order — so the last one IS it. Without this a loaded loop reads `run.cursor` as nothing
    // and a guard written against it never fires again.
    const entered = (loaded.children ?? []).filter((c) => c.calledAt === undefined).at(-1)?.childKey;
    // Rebuilt from the record rather than counted, because a loaded run is not being walked: the
    // occurrence was decided when the entry originally happened and is stored, not re-derivable.
    const loadedAddress: InstanceAddress =
      parent === undefined || loaded.childKey === undefined
        ? []
        : [...parent.address, { childKey: loaded.childKey, occurrence: loaded.occurrence ?? 0 }];
    const instance: Instance = {
      id: loaded.id,
      stateId: loaded.stateId,
      def,
      // A version that had handed the run to a newer one still has: it ends with that child.
      ...((parent === undefined || (loaded.childKey === VERSION_CHILD && parent.handedOff === true)) && (loaded.children ?? []).some((c) => c.childKey === VERSION_CHILD)
        ? { handedOff: true as const }
        : {}),
      childKey: loaded.childKey,
      parent,
      inputs: this.rehydrateArtifacts(loaded.inputs),
      outputs: {},
      resourceKey: resourceKeyFor(def, parent, loadedAddress, this.workspaceNames),
      address: loadedAddress,
      entries,
      sites,
      nextSite,
      index: loaded.index ?? 0,
      iteration: loaded.iteration ?? 0,
      opRun: false,
      callsDone: 0,
      children: undefined as unknown as Map<string, ChildRecord>,
      passes: [],
      cursor: loaded.cursor ?? 0,
      justFinished: [...(loaded.unanswered ?? [])],
      unhandledFailures: new Set(),
      abort,
      timedOut: false,
      notify: new Notifier(),
      deferredKeys: new Set(),
      fieldValues: new Map(),
      unsettledFields: new Set(),
      scope: this.newScope(
        def,
        parent,
        loaded.childKey === undefined || parent === undefined
          ? undefined
          : { childKey: loaded.childKey, occurrence: loaded.occurrence ?? 0, ...(loaded.element !== undefined ? { element: loaded.element } : {}) },
        loaded.id,
        loaded.stateId,
        loaded.calledAt,
      ),
    };
    instance.children = new Map();
    instance.passes.push(instance.children);
    if (entered !== undefined) instance.entered = entered;
    if (loaded.scriptCalls !== undefined) instance.scriptCalls = loaded.scriptCalls;
    for (const child of loaded.children ?? []) {
      if (child.calledAt !== undefined) (instance.called ??= new Map()).set(child.calledAt, child);
    }
    // The SETTLED fields the stopped run journaled (SPEC §5.3), written back verbatim: a loaded
    // instance does not pay for a title twice. A field the description lacks is evaluated by the
    // continuation (`resumeInstance`), which is the one case a run stopped mid-evaluation leaves.
    if (loaded.fields !== undefined) {
      const values = new Map<string, ResolvedValue>();
      for (const field of def.fields ?? []) {
        const value = loaded.fields[field.path];
        if (value === undefined) continue;
        values.set(field.path, value);
        instance.fieldValues.set(field.path, value);
      }
      const materialized = materializeFields(def, values, this.bindCallee(instance));
      if ("error" in materialized) {
        this.fatal ??= { classification: "permanent", reason: `loaded fields of '${loaded.stateId}' no longer fit its definition: ${materialized.error}` };
        this.rootAbort?.abort();
      } else {
        instance.def = materialized.def;
      }
      // A choice held for a SESSION is the session's, not this instance's: read it back so an
      // instance entered after the load joins the conversation on the model it was started with,
      // rather than choosing again (NAMES.md §6).
      for (const field of def.fields ?? []) {
        const key = values.has(field.path) ? this.choiceKey(instance, field) : undefined;
        if (key !== undefined && !this.sessionChoices.has(key)) this.sessionChoices.set(key, Promise.resolve({ value: values.get(field.path) as ResolvedValue }));
      }
    }
    // The COMPLETED operation, fed through exactly the path a live settle takes — the node, then
    // `acceptOpOutputs` — so a loaded state is indistinguishable downstream from one that ran. Spend
    // is deliberately NOT rolled up: the recorded metrics belong to the run that paid them.
    //
    // A LIST's record is the completed PREFIX of its calls (SPEC §7.1d): each call's node is rebuilt,
    // and the instance resumes at the first call with none — the whole list done means the operation
    // has run. There is nothing to pour into outputs: a list's outputs all bind.
    if (loaded.operation !== undefined && isOperationList(def.operation)) {
      const calls = def.operation;
      const recorded = (Array.isArray(loaded.operation) ? loaded.operation : [loaded.operation]).slice(0, calls.length);
      instance.operation = operationListNode(
        calls.map((call, i) => {
          const record = recorded[i];
          return record === undefined
            ? undefined
            : operationNodeOf("success", record.metrics, record.model ?? modelOfOp(call), publishedOfRef(record.sessionRef), record.value);
        }),
      );
      instance.callsDone = recorded.length;
      instance.opRun = recorded.length === calls.length;
      if (instance.opRun && owesOperationRound(loaded)) instance.justFinished.unshift(OPERATION_DONE);
    } else if (loaded.operation !== undefined && def.operation !== undefined && !isOperationList(def.operation)) {
      const record = loaded.operation as LoadedOperation;
      instance.opRun = true;
      if (owesOperationRound(loaded)) instance.justFinished.unshift(OPERATION_DONE);
      instance.operation = operationNodeOf("success", record.metrics, record.model ?? modelOfOp(def.operation), publishedOfRef(record.sessionRef), record.value);
      const failure = this.acceptOpOutputs(instance, def.operation.kind === "prompt" ? "prompt" : "function", record.value, def.operation.output.kind);
      // A recorded value failing this state's own contract should be unreachable — the definition
      // is pinned — which is exactly why it must be loud rather than smoothed into a re-dispatch.
      // Aborting too, as the other fatal site does: a load standing on a corrupt record must not
      // keep dispatching the states downstream of it.
      if (failure !== undefined) {
        this.fatal ??= { classification: "permanent", reason: `loaded operation of '${loaded.stateId}' no longer satisfies its outputs: ${failure.reason}` };
        this.rootAbort?.abort();
      }
    }
    return instance;
  }

  /**
   * A terminated instance of the stopped run, as the child record its parent reads.
   *
   * Outputs are RECOMPUTED, not loaded: a state's declared outputs are a pure function of its
   * recorded operation value, its children and the pinned definition, and the SAME path that
   * resolved them the first time — `finishSuccess`, so a call embedded in an output binding is
   * answered from its own record by scoped identity rather than resolving PENDING (only a site
   * with no record pays again, the cost the loaded-sites contract already names). Nothing is
   * journaled — this is history, not work.
   */
  private async loadTerminated(loaded: LoadedInstance, def: LoadedState, abort: AbortController, parent: Instance | undefined): Promise<ChildRecord> {
    const instance = this.buildLoadedInstance(loaded, def, abort, parent);
    for (const group of groupLoadedChildren(loaded.children)) {
      if (group.elements !== undefined) {
        const decl = instance.def.children?.[group.key];
        if (decl !== undefined) instance.children.set(group.key, await this.loadTerminatedFanOut(instance, group.key, decl, group.elements, abort));
        continue;
      }
      const child = group.single;
      const childDef = this.config.bundle.states[child.stateId];
      if (!childDef) continue;
      // A live child under a terminated parent cannot exist — termination cancels the subtree — so
      // whatever the description says, it is read as history here.
      instance.children.set(group.key, await this.loadTerminated(child, childDef, abort, instance));
    }
    const term: TerminationRecord =
      loaded.outcome === "success"
        ? await this.finishSuccess(instance)
        : { outcome: loaded.outcome ?? "error", ...(loaded.failure !== undefined ? { failure: loaded.failure } : {}) };
    return {
      instanceId: loaded.id,
      status: "done",
      outcome: term.outcome,
      inputs: loaded.inputs,
      ...(term.outputs !== undefined ? { outputs: term.outputs } : {}),
      ...(term.failure ?? loaded.failure ? { failure: term.failure ?? loaded.failure } : {}),
      ...(instance.operation !== undefined ? { operation: instance.operation } : {}),
      abort: new AbortController(),
      promise: Promise.resolve(),
    };
  }

  /**
   * Continue one LIVE instance — `runInstance`'s loaded twin.
   *
   * Nothing is journaled here: the instance keeps its recorded id and its `instance.entered` is the
   * one the description was built from, so emitting it again would be a second entry for a state
   * entered once (see `loadRun`). What the continuation DOES journal is what it newly does — a
   * cut operation dispatched again, a child entered for the first time. The loop is entered with an
   * evaluation owed exactly when the stopped run owed one: the operation had completed (or the
   * state has none) and no sync child holds the cursor — "guards run on load", which is what
   * re-parks a state on the deferred question it was waiting for.
   */
  private async resumeInstance(loaded: LoadedInstance, def: LoadedState, abort: AbortController, parent: Instance | undefined): Promise<TerminationRecord> {
    const instance = this.buildLoadedInstance(loaded, def, abort, parent);
    // Claimed BEFORE the children are looked at, because a skip decides which of them continue.
    this.registerLive(instance);
    if (loaded.directed !== undefined) instance.owedEntry = loaded.directed;
    // A step of a WAY DOWN this instance owes (`LoadedInstance.descent`): taken ahead of its spine, as
    // it would have been had the run not stopped between its entry and the step. A move the port
    // handed it since is the later word, and wins.
    if (loaded.descent !== undefined && loaded.descent.path.length > 0 && instance.directed === undefined) {
      const step = nextStepOf(instance.id, loaded.descent);
      if (instance.def.children?.[step.to] !== undefined) instance.directed = step;
    }
    // The variables the stopped run's journal recorded for this instance come back first; one it
    // never got as far as declaring is declared now, as an entry would have.
    const inputFailure = this.resolveInputBindings(instance) ?? this.declareVars(instance, this.varSpace.restoreScope(instance.scope, instance.def.vars ?? {}));
    // What a `.tsx` script had drawn from this instance's scope is drawn again (SCRIPTS.md §19).
    if (inputFailure === undefined) await this.restoreDrawings(instance);
    // A SKIP waiting for this instance (a stopped run reopened to take a move) steps past the
    // children it would have interrupted WITHOUT continuing them first: resuming a cut agent call
    // only to abort it would spawn the agent to kill it.
    const skipAtLoad = instance.directed?.skip === true ? instance.directed : undefined;
    const steppedOver = (key: string): boolean => {
      if (skipAtLoad === undefined) return false;
      const decl = instance.def.children?.[key];
      return (instance.def.sequence ?? []).includes(key) || (decl !== undefined && this.asyncOf(instance, decl) !== true);
    };

    for (const group of groupLoadedChildren(loaded.children)) {
      const key = group.key;
      // A fan-out's elements come back together, under the one record the engine keeps per key.
      if (group.elements !== undefined) {
        const decl = instance.def.children?.[key];
        if (decl !== undefined && group.elements.some((element) => element.live) && steppedOver(key) && this.hostedKindOf(decl, group.elements.length) === undefined) {
          for (const element of group.elements) {
            if (element.live) this.emit({ type: "instance.terminated", instanceId: element.id, stateId: element.stateId, outcome: "skipped" });
          }
          const history = group.elements.map((element) => (element.live ? { ...element, live: false, outcome: "skipped" as const } : element));
          const record = await this.loadTerminatedFanOut(instance, key, decl, history, abort);
          instance.children.set(key, { ...record, outcome: "skipped", outputs: undefined, failure: undefined });
          continue;
        }
        await this.resumeFanOut(instance, key, group.elements, abort);
        continue;
      }
      const child = group.single;
      const childDef = this.config.bundle.states[child.stateId];
      if (child.live && steppedOver(key)) {
        if (!childDef) continue;
        this.emit({ type: "instance.terminated", instanceId: child.id, stateId: child.stateId, outcome: "skipped" });
        instance.children.set(key, await this.loadTerminated({ ...child, live: false, outcome: "skipped" }, childDef, abort, instance));
        continue;
      }
      // A TERMINATED child a waiting move names — itself, or something under it — is REOPENED to
      // take it: continued exactly as a live one is, all the way down to the instance the move is
      // for. Its `transition.taken` row is what says so in the journal.
      if (!child.live && !this.awaitsDirected(child)) {
        if (!childDef) continue;
        instance.children.set(key, await this.loadTerminated(child, childDef, abort, instance));
        continue;
      }
      // A live child continues exactly the way `enterChild` starts one: its own abort wired to the
      // parent's, its record stamped before its promise exists, its crash a failure and never a stall.
      const childAbort = new AbortController();
      const onParentAbort = (): void => childAbort.abort(instance.abort.signal.reason);
      if (instance.abort.signal.aborted) childAbort.abort(instance.abort.signal.reason);
      else instance.abort.signal.addEventListener("abort", onParentAbort, { once: true });
      const record: ChildRecord = { instanceId: child.id, status: "running", inputs: child.inputs, abort: childAbort, promise: Promise.resolve() };
      this.runChild(instance, key, child.stateId, record, onParentAbort, async () => {
        if (!childDef) return { outcome: "error", failure: { classification: "permanent", reason: `unknown state '${child.stateId}'` } };
        const term = await this.resumeInstance(child, childDef, childAbort, instance);
        return this.materializeFanOut(instance, key, term);
      });
      // The cursor holds for a running SYNC child, exactly as it did when the child first entered.
      // `instance.entered` is NOT set here: `buildLoadedInstance` already read it off the last child
      // in entry order, which stays right when a terminated child entered after an async live one.
      const decl = instance.def.children?.[key];
      if (decl !== undefined && this.asyncOf(instance, decl) !== true) instance.heldFor = key;
    }
    // A finished child no round ever answered still owes an unhandled-failure mark when it ended badly.
    for (const key of instance.justFinished) {
      const rec = instance.children.get(key);
      if (rec !== undefined && (rec.outcome === "error" || rec.outcome === "timeout")) instance.unhandledFailures.add(key);
    }

    const initialEvaluation = (instance.opRun || def.operation === undefined) && instance.heldFor === undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Whatever fields the stopped run had not settled are settled now — the rest came back with
      // the description and were written in by `buildLoadedInstance`.
      const fieldFailure = inputFailure ?? (await this.evaluateFields(instance));
      timer = this.startTimer(instance);
      const attachFailure = fieldFailure ?? (await this.enterAttached(instance));
      const loopRecord = attachFailure !== undefined ? this.finish(instance, "error", attachFailure) : await this.evaluationLoop(instance, initialEvaluation);
      const record: TerminationRecord = this.skippedOr(
        instance,
        instance.operation !== undefined ? { ...loopRecord, operation: instance.operation } : loopRecord,
      );
      this.emitTerminated(instance, record);
      return record;
    } finally {
      this.liveInstances.delete(instance.id);
      this.outputFollowers.delete(instance);
      this.varSpace.retire(instance.scope);
      if (timer !== undefined) clearTimeout(timer);
      await this.cancelRunningChildren(instance);
      await this.cancelDeferredCalls(instance);
    }
  }

  private async evaluationLoop(instance: Instance, initialEvaluation = false): Promise<TerminationRecord> {
    try {
      return await this.evaluationRounds(instance, initialEvaluation);
    } finally {
      // No newer version is mounted under an instance that has ended (`takeNewerVersion`).
      instance.versionClosed = true;
    }
  }

  private async evaluationRounds(instance: Instance, initialEvaluation: boolean): Promise<TerminationRecord> {
    const def = instance.def;
    // SPEC §3.3: transitions are evaluated when an operation completes or a child
    // terminates — not on bare entry (the first operation runs first) and not when an
    // async child merely starts. One final evaluation runs before success-termination.
    //
    // A LOADED instance may start with an evaluation owed: its operation already completed, or its
    // guards were mid-question when the run stopped — "guards run on load" (Identity and Resume
    // §04), which is what re-parks a state on the deferred call it was waiting for.
    let evaluationDue = initialEvaluation;
    for (;;) {
      if (instance.timedOut) return this.finish(instance, "timeout");
      if (instance.abort.signal.aborted) return this.finish(instance, abortedOutcome(instance));

      // An entry a loaded instance OWES (`LoadedInstance.directed`): its stopped run journaled a
      // directed transition and died before the target entered. Made before anything else, and
      // not journaled again — the row is already in the journal this instance was loaded from.
      if (instance.owedEntry !== undefined) {
        const owed = instance.owedEntry;
        instance.owedEntry = undefined;
        const entered = await this.enterDirected(instance, owed.to, owed.inputs, owed.descent);
        if (typeof entered === "object") return this.finish(instance, "error", entered.failure);
        evaluationDue = false;
        continue;
      }

      // A root that HANDED the run to a newer version of itself ends with it, and takes no rule of its
      // own: its spine is the old version's, and the new one now owns where the run goes.
      if (instance.handedOff === true) {
        const handed = instance.children.get(VERSION_CHILD);
        if (handed !== undefined && handed.status === "done") {
          if (handed.outcome === "success") return { outcome: "success", outputs: handed.outputs ?? {} };
          return this.finish(instance, handed.outcome ?? "error", handed.failure ?? { classification: "permanent", reason: "the newer version it handed the run to failed" });
        }
        if (instance.switchFailure !== undefined) return this.finish(instance, "error", instance.switchFailure);
        if (handed !== undefined) {
          if (!(await this.waitForAnyChild(instance))) return this.finish(instance, "error", { classification: "permanent", reason: "the newer version it handed the run to is no longer running" });
          continue;
        }
        // Being entered from the wait (`takeNewerVersion`): whatever woke this — the wait it stepped
        // past, ending — is no round's to answer. It waits for the newer version to be there.
        await instance.notify.wait();
        continue;
      }

      // A DIRECTED transition (SPEC §3.3) is taken AHEAD of every rule: it is not a rule in the list
      // but a person's instruction to the run, and a held one that lost to the authored rule its
      // source's end happened to fire would be an instruction silently dropped.
      if (instance.directed !== undefined && this.directedReady(instance, instance.directed)) {
        if (instance.directed.by === "version") {
          const failure = this.takeCarriedVars(instance);
          if (failure !== undefined) return this.finish(instance, "error", failure);
        }
        const step = await this.takeDirected(instance, instance.directed);
        if (typeof step === "object") return this.finish(instance, "error", step.failure);
        instance.endedBySplit = false;
        evaluationDue = false;
        continue;
      }

      // WHICH children this round answers for, fixed BEFORE anything is awaited.
      //
      // A round runs its guards' calls and only then evaluates, so it spans an await — and a child
      // can finish inside that gap. Reading the set again at evaluation time would sweep that child
      // in without its guards ever having been prepared: its calls would be missing, its guard would
      // read PENDING, and the round would then mark it answered. Its completion would be silently
      // lost. So the round takes a SNAPSHOT, answers exactly that, and leaves a late arrival to the
      // next round, which is the guarantee: every completion is evaluated in the first round that
      // starts after it.
      let eligible: readonly string[] = [];

      // A guard may CALL an operation, and evaluation is synchronous — so its calls run here, exactly
      // as an operation's input calls run before `resolveInputs`. The memo means a guard re-evaluated
      // over many rounds pays for its call once.
      if (evaluationDue) {
        instance.roundMark = instance.notify.count;
        instance.evaluated = true;
        eligible = this.finishedInRunOrder(instance);
        const guardFailure = await this.runGuardCalls(instance, eligible);
        if (guardFailure !== undefined) return this.finish(instance, "error", guardFailure);
      }

      // (3)/(4) Transition evaluation, declared order, PENDING-skipping.
      if (evaluationDue) {
        evaluationDue = false;
        // Whatever the cursor was waiting on has resolved by the time an evaluation round runs; if
        // no transition handles it, the cursor is free to walk on from where it stopped.
        //
        // "Resolved" is checked rather than assumed: a round can also be woken by something that is
        // not a child ending — a standing rule's wait settling, a directed move arriving and being
        // held — and releasing the cursor then would start the next member ALONGSIDE the sync child
        // still running.
        if (!this.cursorHeld(instance)) instance.heldFor = undefined;
        const step = await this.takeTransition(instance, eligible);
        if (typeof step === "object") return this.finish(instance, "error", step.failure);
        // A rule that cannot be evaluated ends the state. Carrying on would let the next rule answer
        // a question this one was supposed to decide.
        if (step === "guard-failed") return this.finish(instance, "error", guardFailureOf(instance));
        if (step === "terminated-success") return await this.finishSuccess(instance);
        if (step === "terminated-error") return this.finish(instance, "error", errorOf(instance, "terminate.error"));
        if (step === "terminated-canceled") return this.finish(instance, "canceled");
        if (step === "terminated-timeout") return this.finish(instance, "timeout");
        if (step === "waiting") {
          // A failure no rule has answered is not held open by a rule that is still asking. The wait
          // belongs to a transition that would MOVE the run on, and only a TAKEN transition handles a
          // child's failure (SPEC §3.3). Letting the wait park the round showed a run as "waiting on
          // you" over a child that had already failed — and answering it walked the run forward past
          // the failure, with that child's outputs missing from everything downstream. The failure
          // wins here, and the offer is withdrawn with the state.
          if (instance.unhandledFailures.size > 0) {
            const key = [...instance.unhandledFailures][0]!;
            return this.finish(instance, "error", {
              classification: "permanent",
              reason: unhandledChildReason(key, instance.children.get(key)),
            });
          }
          // A guard asked for something and has not been answered. Nothing later in the list may run
          // ahead of that answer, so the round ends here and resumes — from the top of the same list,
          // with the same children still eligible — when the call settles or a child completes.
          this.followOutputsBeforeWait(instance);
          if (!(await this.waitForProgress(instance))) {
            return this.finish(instance, "error", {
              classification: "permanent",
              reason: "a transition is waiting on a call that is no longer running",
            });
          }
          evaluationDue = true;
          continue;
        }
        if (step === "entered" || step === "parked") {
          instance.endedBySplit = false;
          continue;
        }
        // A rule's entry was REFUSED (a canvas node whose producer never finished): nothing moved,
        // and the next round asks again.
        if (step === "refused") continue;
        // "none": fall through — but a child failure no transition handled is fatal (SPEC §3.3).
        if (instance.unhandledFailures.size > 0) {
          const key = [...instance.unhandledFailures][0]!;
          const rec = instance.children.get(key);
          return this.finish(instance, "error", {
            classification: "permanent",
            reason: unhandledChildReason(key, rec),
          });
        }
        // A hosted SPLIT settled and no rule answered it (§6.3): the rest of this sequence belongs to
        // the runs the host made, one per element, and this run's part is done.
        if (instance.endedBySplit === true) return await this.finishSuccess(instance);
      }

      // (2)/(5) The state's operation, then sequence children. A state has ONE operation (§7.1);
      // dispatch is by OP KIND — `PromptOp` → the prompt runner, `FunctionOp` → the function
      // registry (host code, sub-workflows, and delegated agents alike, §3.1).
      // A state whose operation never resolved (§5) is normally stopped by validation before a run
      // starts. If one reaches here anyway, fail loudly — an unbuilt operation looks exactly like a
      // pure composite, and silently doing nothing is the one outcome that must not happen.
      if (def.operationError !== undefined) {
        return this.finish(instance, "error", {
          classification: "permanent",
          reason: `state '${instance.stateId}' has no runnable operation: ${def.operationError}`,
        });
      }
      if (def.operation && !instance.opRun) {
        instance.opRun = true;
        const failure = await this.runOperation(instance);
        if (failure) return this.finish(instance, failureOutcome(instance), failure);
        if (!instance.justFinished.includes(OPERATION_DONE)) instance.justFinished.push(OPERATION_DONE);
        evaluationDue = true;
        continue;
      }

      // Next sequence child = first member AT OR AFTER the cursor with no live record (implements
      // the reset-and-resume cursor, see module header). The cursor bound is what makes a transition
      // into a later member a jump rather than a detour.
      //
      // The cursor HOLDS while the child it points at is a running SYNC child, so the rest of the
      // spine does not start alongside it. `async: true` is the opt-out and the only opt-out —
      // concurrency is a thing an author asks for, not the default a plain sequence falls into.
      const sequence = def.sequence ?? [];
      const held = instance.heldFor !== undefined;
      const nextKey = held ? undefined : sequence.slice(instance.cursor).find((k) => !instance.children.has(k));
      if (nextKey !== undefined) {
        const entered = await this.enterChild(instance, nextKey);
        if (typeof entered === "object") return this.finish(instance, "error", entered.failure);
        if (entered === "parked") {
          // Dataflow join (SPEC §10.4): wait for a resolution, or deadlock → error.
          if (await this.waitArmed(instance)) {
            evaluationDue = true; // a child completed → evaluation round first
            continue;
          }
          return this.finish(instance, "error", {
            classification: "permanent",
            reason: `child '${nextKey}' is parked on unresolvable inputs (dataflow deadlock)`,
          });
        }
        // An async child falls through without waiting and WITHOUT triggering evaluation
        // (SPEC §10.4), so the cursor moves straight to the next member; a sync child now holds the
        // cursor, and the next pass drops to the running-children branch below, whose wake sets
        // evaluationDue.
        continue;
      }

      // (6) Nothing left to run: wait for running children; when none remain, run one
      // final evaluation round, then terminate.success.
      //
      // The wait is ARMED (`waitArmed`): the state's own rules register their deferred calls first,
      // so an event a rule listens for wakes this wait while the children it started still run —
      // rather than being unheard until one of them finishes.
      //
      // Before any wait, its outputs that have resolved are handed to whoever follows them (SPEC §4.3):
      // a workflow whose own work is done while its attached canvas keeps it open has its outputs now.
      if (this.hasRunningChildren(instance)) {
        this.followOutputsBeforeWait(instance);
        await this.waitArmed(instance);
        evaluationDue = true;
        continue;
      }
      // A child that finished while an earlier round was in flight is still owed one. It gets a REAL
      // round — guard calls and all — rather than the bare check below, which resolves guards without
      // running anything and would park on a call this child's rule has not made yet.
      if (instance.justFinished.length > 0) {
        evaluationDue = true;
        continue;
      }
      // A state that never had a round — no operation, and nothing entered that finished — gets a
      // REAL one before it may end, for the same reason: the bare check runs no guard's calls, so a
      // rule waiting on one (`on_event(…)` on a state that exists only to wait) would read as a rule
      // that did not apply, and the state would succeed without ever having asked.
      if (instance.evaluated !== true) {
        evaluationDue = true;
        continue;
      }
      instance.roundMark = instance.notify.count;
      const final = await this.takeTransition(instance, this.finishedInRunOrder(instance));
      if (typeof final === "object") return this.finish(instance, "error", final.failure);
      if (final === "guard-failed") return this.finish(instance, "error", guardFailureOf(instance));
      if (final === "waiting") {
        // The state has nothing left to run and would terminate — except that a guard is waiting on
        // an answer, and a state that terminates while a person is being asked where it should go has
        // answered the question itself. So it waits here instead, which is what makes this a state
        // PAUSED on a decision rather than one that quietly succeeded.
        this.followOutputsBeforeWait(instance);
        if (await this.waitForProgress(instance)) {
          evaluationDue = true;
          continue;
        }
        return this.finish(instance, "error", {
          classification: "permanent",
          reason: "a transition is waiting on a call that is no longer running",
        });
      }
      if (final === "terminated-success") return await this.finishSuccess(instance);
      if (final === "terminated-error") return this.finish(instance, "error", errorOf(instance, "terminate.error"));
      if (final === "terminated-canceled") return this.finish(instance, "canceled");
      if (final === "terminated-timeout") return this.finish(instance, "timeout");
      if (final === "entered") {
        continue;
      }
      if (final === "refused") {
        evaluationDue = true;
        continue;
      }
      if (final === "parked") {
        // Nothing running, so pending references can never resolve.
        return this.finish(instance, "error", {
          classification: "permanent",
          reason: "transition target parked with no running children (dataflow deadlock)",
        });
      }
      if (instance.unhandledFailures.size > 0) {
        const key = [...instance.unhandledFailures][0]!;
        const rec = instance.children.get(key);
        return this.finish(instance, "error", {
          classification: "permanent",
          reason: unhandledChildReason(key, rec),
        });
      }
      return await this.finishSuccess(instance);
    }
  }

  /** Evaluate transitions once; take the first match (SPEC §3.3 step 3–4). */
  private async takeTransition(
    instance: Instance,
    /** The children this round answers for — snapshotted before the round awaited anything. */
    eligible: readonly string[],
  ): Promise<
    | "none"
    | "entered"
    | "parked"
    /** The rule that fired enters a mount whose `needs` are not met: blocked, and its answer spent. */
    | "refused"
    | "waiting"
    | "guard-failed"
    | "terminated-success"
    | "terminated-error"
    | "terminated-canceled"
    | "terminated-timeout"
    /** A call in this rule's wiring failed. THIS state's failure: it could not evaluate an argument,
     *  so the call it was making never happened. */
    | { failure: Failure }
  > {
    const taken = this.firstMatchingTransition(instance, eligible);
    // WAITING is not an answer, so the round consumes nothing: the children this round was to answer
    // for are still owed an answer, and they get it from the round that runs when the call settles.
    // Consuming here would lose their completions entirely, exactly as a park would.
    if (taken === WAITING) return "waiting";
    if (taken === GUARD_FAILED) return "guard-failed";
    // A child's list is eligible for the round its completion triggered and no other, so the round
    // consumes it — whether or not anything matched. Only the SNAPSHOT is consumed: a child that
    // finished while this round was awaiting its guard calls has not been answered by it, and wiping
    // the whole list would lose that completion entirely.
    const consumeEligibility = (): void => {
      const answered = new Set(eligible);
      instance.justFinished = instance.justFinished.filter((key) => !answered.has(key));
    };
    if (!taken) {
      consumeEligibility();
      return "none";
    }
    // A mount that NEEDS siblings finished (a canvas node's wired producers, SPEC §5.5) is refused
    // while one has never succeeded: blocked, naming it, and the answer that fired the rule spent —
    // the state carries on as though nothing had fired, rather than parking on inputs nobody will make.
    const unmet = instance.def.children?.[taken.to]?.needs?.find((key) => !instance.passes.some((pass) => pass.get(key)?.outcome === "success"));
    if (unmet !== undefined) {
      this.consumeDeferred(instance, taken.read);
      consumeEligibility();
      this.emit({
        type: "instance.blocked",
        stateId: instance.def.children![taken.to]!.state,
        childKey: taken.to,
        parentInstanceId: instance.id,
        reason: `'${taken.to}' cannot run: '${unmet}', whose output it reads, has never finished — run '${unmet}' first`,
      });
      return "refused";
    }
    // A PASS is a step BACKWARD, and the comparison is against the member most recently ENTERED
    // rather than against `cursor`: the cursor sits at 0 before anything has run, which would read
    // the very first entry into `sequence[0]` as a loop back onto itself.
    const isPass = this.isBackwardJump(instance, taken.to);
    // The rule's own wiring, resolved in the world its GUARD read — before the pass opens and
    // before the reset (see `resolveTransitionInputs`), and before ANY of this is spent or
    // journalled. A rule waiting on a value has not fired, so nothing here may act as though it had.
    // A transition's overrides are wiring too, and they resolve HERE rather than in `enterChild`, so
    // their calls are run here as well — same rule, same frame, same failure owner.
    //
    // `.event` is in scope for exactly this span — what the rule's deferred call answered — and
    // nowhere else (`Instance.firing`).
    instance.firing = taken.event !== undefined ? { event: taken.event } : {};
    let handed: Record<string, ResolvedValue> | typeof PENDING | undefined;
    try {
      if (taken.inputRefs !== undefined) {
        const handedFailure = await this.runEmbeddedOps(instance, this.wiresFor(taken.inputRefs, instance.def.children?.[taken.to]?.state));
        if (handedFailure !== undefined) return { failure: handedFailure };
      }
      handed = this.resolveTransitionInputs(instance, taken.inputRefs);
    } finally {
      instance.firing = undefined;
    }
    if (handed === PENDING) {
      if (!this.hasRunningChildren(instance)) consumeEligibility();
      return "parked";
    }
    instance.index++;
    if (isPass) instance.iteration++;
    this.consumeDeferred(instance, taken.read);
    this.emit({
      type: "transition.taken",
      instanceId: instance.id,
      stateId: instance.stateId,
      to: taken.to,
      ...(taken.name !== undefined ? { name: taken.name } : {}),
      index: instance.index,
      iteration: instance.iteration,
    });
    // A taken transition handles preceding child failures — and it could only be taken because its
    // guard names every one of them (`firstMatchingTransition`), so clearing the set is exact.
    instance.unhandledFailures.clear();
    if (taken.to.startsWith("terminate.")) {
      consumeEligibility();
      return `terminated-${taken.to.slice("terminate.".length) as Exclude<TerminationOutcome, "skipped">}` as const;
    }
    // The new pass opens BEFORE the entry, so the sequence reset inside `enterChild` clears members
    // out of the new map and leaves the old one whole. That is the whole mechanism: history survives
    // because the reset is no longer the only copy it could delete from.
    if (isPass) {
      instance.children = new Map(instance.children);
      instance.passes.push(instance.children);
    }
    const entered = await this.enterChild(instance, taken.to, handed);
    if (typeof entered === "object") return entered;
    if (entered === "parked") {
      instance.index--; // the entry did not actually happen
      if (isPass) {
        instance.iteration--;
        instance.passes.pop();
        instance.children = instance.passes[instance.passes.length - 1]!;
      }
      // A park is not an answer, so the eligibility survives — but only while something is still
      // running that could resolve what the target waits on. With nothing running it can never
      // resolve, and holding the eligibility open would spin the loop re-parking forever instead of
      // reporting the dataflow deadlock.
      if (!this.hasRunningChildren(instance)) consumeEligibility();
      return "parked";
    }
    consumeEligibility();
    return "entered";
  }

  // --- directed transitions (SPEC §3.3, `directed.ts`) -----------------------

  /** Live instances by durable id — what a directed transition is addressed to. */
  private readonly liveInstances = new Map<string, Instance>();
  /** The run's root instance, which a move naming no instance is for. */
  private rootInstance: Instance | undefined;
  /**
   * Moves handed over before the instance they name existed: queued on the port before this engine
   * attached. Each is claimed by its instance as the run builds it (`registerLive`) — which, for a
   * LOADED run, is also what reopens a terminated instance to take one (`awaitsDirected`).
   */
  private pendingDirected: DirectedTransition[] = [];
  /** Skipped children whose `instance.terminated` the PARENT already journaled, at the decision. */
  private readonly skipJournaled = new Set<string>();

  private attachDirected(): void {
    const port = this.config.directed;
    if (port !== undefined) this.pendingDirected.push(...port.attach(this));
  }

  /**
   * Hand this run a directed transition (SPEC §3.3) — the {@link DirectedTarget} half of the port.
   *
   * Only RECORDS the move and wakes the instance; the instance's own loop takes it, at the one place
   * a loop decides anything. The latest move wins: a second one replaces a held first.
   */
  direct(move: DirectedTransition): DirectedOutcome {
    const instance = move.instanceId === undefined ? this.rootInstance : this.liveInstances.get(move.instanceId);
    if (instance === undefined || !this.liveInstances.has(instance.id)) {
      return { status: "refused", reason: move.instanceId === undefined ? "the run has no live root instance" : `no live instance '${move.instanceId}'` };
    }
    if (instance.def.children?.[move.to] === undefined) {
      return { status: "refused", reason: `'${move.to}' is not a declared child of '${instance.stateId}'` };
    }
    const wrongTurn = this.pathRefusal(instance.def, move);
    if (wrongTurn !== undefined) return { status: "refused", reason: wrongTurn };
    instance.directed = move;
    const status = this.directedReady(instance, move) ? "taking" : "held";
    instance.notify.signal();
    return { status };
  }

  /**
   * Why a move's WAY DOWN cannot be walked, checked against the definition before anything is
   * taken: each step must be a declared child of the state the step before it mounts. A refusal
   * found halfway down, after the top of the move had been journaled, would leave the run standing
   * in a composite nobody asked for.
   */
  private pathRefusal(def: LoadedState, move: DirectedTransition): string | undefined {
    let state = this.config.bundle.states[def.children?.[move.to]?.state ?? ""];
    let above = move.to;
    for (const key of move.path ?? []) {
      const child = state?.children?.[key];
      if (state === undefined || child === undefined) return `'${key}' is not a declared child of '${above}' on the way down`;
      above = key;
      state = this.config.bundle.states[child.state];
    }
    return undefined;
  }

  /**
   * The next step of a WAY DOWN, waiting for the composite it is taken in to be entered — keyed by
   * that composite's parent and child key, because until it is entered it has no id to be named by.
   * Claimed by `registerLive`, which runs before the entry is journaled and before the composite's
   * loop starts, so the composite takes the step ahead of its own spine.
   */
  private readonly pendingDescents = new Map<string, DirectedDescent>();

  /**
   * What a newer version takes over of the variables (decision 0029 §3, SPEC §4.8): the scope of each
   * old composite on a switch's way down — the root's first — keyed by the `$version` mount.
   */
  private readonly versionCarry = new Map<string, { way: readonly string[]; scopes: readonly VarScope[] }>();

  private carryVars(root: Instance, way: readonly string[], scopes: readonly VarScope[]): void {
    this.versionCarry.set(WorkflowEngine.descentKey(root.id, VERSION_CHILD), { way, scopes });
  }

  /**
   * The newer version's composites on a switch's way down take over the old ones' variables as they
   * are — once, as the LAST of them takes its step to the boundary: after every operation on the way
   * has run, since a compiled script's composite runs its first lines again there (`let replies = []`,
   * into its own scope or the root's), and what they assign is not what the run had. Each value is
   * journaled as a write `by: "version"`.
   */
  private takeCarriedVars(instance: Instance): Failure | undefined {
    if (this.versionCarry.size === 0) return undefined;
    const levels: Instance[] = [];
    let at: Instance = instance;
    while (at.childKey !== VERSION_CHILD) {
      if (at.parent === undefined) return undefined;
      levels.unshift(at);
      at = at.parent;
    }
    levels.unshift(at);
    const key = WorkflowEngine.descentKey(at.parent!.id, VERSION_CHILD);
    const carry = this.versionCarry.get(key);
    if (carry === undefined || levels.length !== carry.scopes.length || levels.slice(1).some((level, i) => level.childKey !== carry.way[i])) return undefined;
    this.versionCarry.delete(key);
    for (const [i, level] of levels.entries()) {
      const old = carry.scopes[i]!;
      for (const [name, decl] of Object.entries(level.def.vars ?? {})) {
        if (!old.own.has(name) || !level.scope.own.has(name)) continue;
        const wrote = this.hostWrite(level.scope, name, old.target[name], "version");
        if ("error" in wrote) return { classification: "permanent", reason: `taking over the variable '${name}': ${wrote.error}` };
      }
    }
    return undefined;
  }

  private static descentKey(parentId: string, childKey: string): string {
    return `${parentId}\u0000${childKey}`;
  }

  /** An instance joins the run: addressable from here on, and handed any move that was waiting for it. */
  private registerLive(instance: Instance): void {
    this.liveInstances.set(instance.id, instance);
    if (this.followsOutputs(instance)) this.outputFollowers.add(instance);
    if (instance.parent === undefined) this.rootInstance = instance;
    if (instance.parent !== undefined && instance.childKey !== undefined && this.pendingDescents.size > 0) {
      const key = WorkflowEngine.descentKey(instance.parent.id, instance.childKey);
      const descent = this.pendingDescents.get(key);
      if (descent !== undefined) {
        this.pendingDescents.delete(key);
        const step = nextStepOf(instance.id, descent);
        if (instance.def.children?.[step.to] !== undefined) instance.directed = step;
      }
    }
    if (this.pendingDirected.length === 0) return;
    const mine = (move: DirectedTransition): boolean => (move.instanceId === undefined ? instance.parent === undefined : move.instanceId === instance.id);
    const claimed = this.pendingDirected.filter(mine);
    if (claimed.length === 0) return;
    this.pendingDirected = this.pendingDirected.filter((move) => !mine(move));
    const move = claimed[claimed.length - 1]!;
    // A move naming no child of this state is dropped here exactly as `direct` refuses it live; the
    // host that queued it is expected to have checked against the same definition.
    if (instance.def.children?.[move.to] !== undefined) instance.directed = move;
  }

  /** Whether a waiting move names this loaded instance or anything under it — the reopen test. */
  private awaitsDirected(loaded: LoadedInstance): boolean {
    if (this.pendingDirected.length === 0) return false;
    const named = (node: LoadedInstance): boolean =>
      this.pendingDirected.some((move) => move.instanceId === node.id) || (node.children ?? []).some(named);
    return named(loaded);
  }

  /** Whether a SYNC child holds the cursor right now — it names one, and that one is still running. */
  private cursorHeld(instance: Instance): boolean {
    return instance.heldFor !== undefined && instance.children.get(instance.heldFor)?.status === "running";
  }

  /**
   * Whether a handed move can be taken NOW. A state's own operation runs first — a move is between
   * children, and the operation is not one. Past that: a `skip` never waits, and anything else
   * waits for the sync child holding the cursor to end, which is what HELD means.
   */
  private directedReady(instance: Instance, move: DirectedTransition): boolean {
    if (instance.def.operation !== undefined && !instance.opRun) return false;
    return move.skip === true || !this.cursorHeld(instance);
  }

  /**
   * Take a directed transition: journal it, record what it steps over, interrupt, enter.
   *
   * IN THAT ORDER, and the order is the point. Everything that decides where the run goes — the
   * `skipped` marks, the `transition.taken` row, the rows for what was stepped over — happens
   * synchronously before any child is aborted, because an interrupted operation may COMPLETE rather
   * than fail, and a completion landing on an undecided parent is an ordinary evaluation round that
   * walks the run into the next member. By the time the abort is issued the child's record is
   * already `skipped`: its end is not a completion anyone answers.
   */
  private async takeDirected(instance: Instance, move: DirectedTransition): Promise<"entered" | { failure: Failure }> {
    instance.directed = undefined;
    const sequence = instance.def.sequence ?? [];
    const target = sequence.indexOf(move.to);

    // A STANDING rule to the same child states the wiring a generated move carries ("what this
    // target takes when a person sends the task there"); the asker's own inputs win per name. A
    // wire that has not resolved is left to the mount — a move does not park on a rule's wiring.
    let handed: Record<string, ResolvedValue> = {};
    const rule = (instance.def.transitions ?? []).find((t) => t.standing === true && t.to === move.to && t.whenError === undefined);
    if (rule?.inputRefs !== undefined) {
      const failure = await this.runEmbeddedOps(instance, this.wiresFor(rule.inputRefs, instance.def.children?.[move.to]?.state));
      if (failure !== undefined) return { failure };
      const resolved = this.resolveTransitionInputs(instance, rule.inputRefs);
      if (resolved !== PENDING && resolved !== undefined) handed = resolved;
    }
    // With a way down still to go, the asker's inputs are the TARGET's and travel with the descent:
    // the composite entered here is handed only what a standing rule wires into it.
    const descent = descentOf(move);
    const inputs = descent !== undefined ? { ...handed, ...(move.along?.[0] ?? {}) } : { ...handed, ...(move.inputs ?? {}) };

    // WHO is stepped over — fixed now, before anything is journaled or interrupted. A skip
    // interrupts the running children the spine put there (sequence members, and whichever child
    // holds the cursor); an author's async side-child outside the sequence is left to run. Going
    // FORWARD, every member between the cursor and the target that was never entered is stepped
    // over too — recorded, where an authored jump leaves them absent, because a person choosing to
    // pass a state is a fact about the run and not a hole in it.
    const isPass = this.isBackwardJump(instance, move.to);
    const interrupted: Array<[string, ChildRecord]> = [];
    if (move.skip === true) {
      for (const [key, rec] of instance.children) {
        if (rec.status === "running" && (sequence.includes(key) || key === instance.heldFor)) interrupted.push([key, rec]);
      }
    }
    const unentered: string[] = [];
    if (target >= 0 && !isPass) {
      for (let i = instance.cursor; i < target; i++) {
        const key = sequence[i]!;
        if (!instance.children.has(key)) unentered.push(key);
      }
    }

    instance.index++;
    if (isPass) instance.iteration++;
    // A taken transition cancels the waits it did not answer — a directed one included.
    this.consumeDeferred(instance);
    this.emit({
      type: "transition.taken",
      instanceId: instance.id,
      stateId: instance.stateId,
      to: move.to,
      index: instance.index,
      iteration: instance.iteration,
      by: move.by,
      ...(move.skip === true ? { skip: true } : {}),
      ...(Object.keys(inputs).length > 0 ? { inputs: shallowRedactArtifacts(inputs) } : {}),
      ...(descent !== undefined
        ? { descent: { ...descent, ...(descent.inputs !== undefined ? { inputs: shallowRedactArtifacts(descent.inputs) } : {}) } }
        : {}),
    });
    // The person's move answers for whatever had finished or failed and not been answered: they
    // said where the run goes, which is the decision a rule naming the failure would have made.
    instance.unhandledFailures.clear();
    instance.justFinished = [];

    for (const [key, rec] of interrupted) {
      rec.skipped = true;
      const decl = instance.def.children?.[key];
      // A fan-out's record is not itself an entered instance; its elements report their own ends.
      if (decl === undefined || (decl.each !== undefined && decl.each.length > 0)) continue;
      this.skipJournaled.add(rec.instanceId);
      this.emit({ type: "instance.terminated", instanceId: rec.instanceId, stateId: decl.state, outcome: "skipped" });
    }
    for (const key of unentered) {
      const decl = instance.def.children?.[key];
      if (decl === undefined) continue;
      const id = this.newInstanceId();
      // The entry is COUNTED: a skipped occurrence is an occurrence, so a later pass through this
      // member lands on the address after it and a loaded run counts the same way the journal does.
      addressOf(instance, key);
      this.emit({ type: "instance.entered", instanceId: id, stateId: decl.state, childKey: key, parentInstanceId: instance.id, inputs: {} });
      this.emit({ type: "instance.terminated", instanceId: id, stateId: decl.state, outcome: "skipped" });
      instance.children.set(key, { instanceId: id, status: "done", outcome: "skipped", abort: new AbortController(), promise: Promise.resolve() });
    }

    // NOW the interrupt — and the drain: the target does not start beside a call still winding down
    // in the workspace it is about to share.
    for (const [, rec] of interrupted) rec.abort.abort(new SkipAbort());
    await Promise.allSettled(interrupted.map(([, rec]) => rec.promise));
    if (!this.cursorHeld(instance)) instance.heldFor = undefined;

    // BACKWARD is the workflow's own machinery (decision: "the target is re-entered as the next
    // occurrence and the usual backward reset applies"): a new pass opens, and `enterChild` resets.
    if (isPass) {
      instance.children = new Map(instance.children);
      instance.passes.push(instance.children);
    }
    return this.enterDirected(instance, move.to, inputs, descent);
  }

  /**
   * Enter a directed transition's target, waiting out a PARK rather than rolling the move back: the
   * transition is already journaled and what it stepped over already recorded, so a target whose
   * wiring reads a still-running sibling is entered when that sibling resolves.
   *
   * With a `descent`, the target is one step of a way down: the next step waits for it to be entered
   * (`pendingDescents`) and is directed at it the moment it is.
   */
  private async enterDirected(
    instance: Instance,
    to: string,
    inputs: Record<string, ResolvedValue> | undefined,
    descent?: DirectedDescent,
  ): Promise<"entered" | { failure: Failure }> {
    const handed = inputs === undefined ? undefined : this.rehydrateArtifacts(inputs);
    const key = WorkflowEngine.descentKey(instance.id, to);
    if (descent !== undefined && descent.path.length > 0) this.pendingDescents.set(key, descent);
    try {
      for (;;) {
        if (instance.abort.signal.aborted) return "entered"; // the loop's next turn ends the instance
        const entered = await this.enterChild(instance, to, handed);
        if (typeof entered === "object") return entered;
        if (entered === "started") return "entered";
        if (!(await this.waitForAnyChild(instance))) {
          return { failure: { classification: "permanent", reason: `directed transition to '${to}' parked on inputs nothing running can resolve (dataflow deadlock)` } };
        }
      }
    } finally {
      // Claimed at the entry; anything left is a step whose composite was never entered.
      this.pendingDescents.delete(key);
    }
  }

  /** A record leaving an instance a directed transition stepped past is `skipped`, however its loop ended. */
  private skippedOr(instance: Instance, record: TerminationRecord): TerminationRecord {
    if (!instance.abort.signal.aborted || !isSkipAbort(instance.abort.signal.reason) || record.outcome === "skipped") return record;
    return { outcome: "skipped", ...(record.operation !== undefined ? { operation: record.operation } : {}) };
  }

  /** `instance.terminated` — once. A skipped child's was journaled by its parent, at the decision. */
  private emitTerminated(instance: Instance, record: TerminationRecord): void {
    if (this.skipJournaled.delete(instance.id)) return;
    this.emit({ type: "instance.terminated", instanceId: instance.id, stateId: instance.stateId, outcome: record.outcome, failure: record.failure });
  }

  /**
   * Whether `to` steps BACK into the sequence — the test that makes a transition a PASS.
   *
   * At or before the member most recently entered, so a child re-entering itself counts: `draft`
   * transitioning to `draft` is the loop everyone means by the word. `terminate.*` and a child
   * outside the sequence are neither forward nor back; they are not passes.
   *
   * Measured against `entered` rather than `cursor` because the cursor is 0 before any child has
   * run, which would read the first ordinary entry into `sequence[0]` as a loop.
   */
  private isBackwardJump(instance: Instance, to: string): boolean {
    const sequence = instance.def.sequence ?? [];
    const target = sequence.indexOf(to);
    if (target < 0 || instance.entered === undefined) return false;
    const from = sequence.indexOf(instance.entered);
    return from >= 0 && target <= from;
  }

  /**
   * The first transition that fires: each just-finished child's own list, then the state's (§3.3).
   *
   * Child lists come FIRST because they are the more specific statement — "when THIS child ends, go
   * there" against "when anything happens, consider this" — and a specific rule that a general one
   * could pre-empt is a rule the author cannot rely on.
   *
   * Two children finishing before the same round are walked in the order the state RUNS them: the
   * sequence, then any child the sequence omits, in declaration order. Nothing about async completion
   * order is stable enough to branch on, so the tie is broken by something an author wrote down.
   */
  private firstMatchingTransition(
    instance: Instance,
    eligible: readonly string[],
    // The RULE that fired travels with the answer, not just its target: a transition may carry its
    // own wiring for the child it enters, and which rule matched is the only thing that knows it.
  ): TakenRule | typeof WAITING | typeof GUARD_FAILED | undefined {
    // One flag, reset before each guard: whether resolving THIS guard reached a deferred call that is
    // still waiting. That is the difference between the two kinds of PENDING a guard can produce —
    // see the WAITING branch below. `stops` says whether that wait is a QUESTION (it stops the list)
    // rather than a LISTENING one (`HostCapabilities.listens`, which does not).
    let deferred = false;
    let stops = false;
    // The deferred results THIS guard read, in the order it read them: what the rule consumes if it
    // fires, and the first of which is `.event`.
    let read: Array<{ key: string; result: CallResult }> = [];
    // Whether a rule behind a LISTENING wait was evaluated — so a round nothing fired in still WAITS.
    let listening = false;
    const scope = this.scopeFor(
      instance,
      (op, _key, inFlight) => {
        if (!inFlight) return;
        deferred = true;
        if (!this.isListening(op)) stops = true;
      },
      undefined,
      (key, result) => {
        if (!read.some((r) => r.key === key)) read.push({ key, result });
      },
    );
    const takenOf = (t: LoadedTransition): TakenRule => {
      const first = read[0]?.result;
      return {
        to: t.to,
        ...(t.inputRefs !== undefined ? { inputRefs: t.inputRefs } : {}),
        ...(t.name !== undefined ? { name: t.name } : {}),
        ...(first !== undefined && "value" in first ? { event: first.value } : {}),
        read: read.map((r) => r.key),
      };
    };
    /**
     * A child's failure is answered only by a rule that NAMES its outcome (SPEC §3.3).
     *
     * While a child's `error`/`timeout` stands unhandled, a rule whose guard does not read
     * `.children.<key>.outcome` for every such child is not consulted at all — not evaluated, not
     * taken, whatever its condition would have said. This is what "explicitly handled" means: a
     * guard that happens to hold over a dead child (`isEmpty(.children.draft.output.questions)` is
     * true of a child that wrote nothing) is not a decision about the failure, and letting it fire
     * walked a run past a dead draft with that child's outputs missing from everything downstream.
     * An unconditional rule names nothing, so it sits out too. Nothing answering ⇒ the state ends
     * in error, in the caller's "none" branch.
     */
    const failed = instance.unhandledFailures;
    const answers = (t: LoadedTransition): boolean => failed.size === 0 || [...failed].every((key) => t.handles?.includes(key) === true);
    // A STANDING rule that has come true is HELD while a sync child holds the cursor (SPEC §3.3): the
    // move was asked for while its source was still running, and is taken when the source ends.
    const held = this.cursorHeld(instance);
    const firstOf = (
      transitions: readonly LoadedTransition[] | undefined,
      standing: boolean,
    ): TakenRule | typeof WAITING | typeof GUARD_FAILED | undefined => {
      for (const t of transitions ?? []) {
        if ((t.standing === true) !== standing) continue;
        // A guard that failed to lower never fires: validation blocks the run, and reading it as
        // unconditional would be the worst possible interpretation of a typo.
        if (t.whenError !== undefined) continue;
        if (!answers(t)) continue;
        // A standing rule with no guard offers nothing anyone could take up; validation refuses it,
        // and firing it on every round would be the worst reading of the omission.
        if (standing && t.whenRef === undefined) continue;
        // A rule whose async target is still running sits out until it has finished (`targetBusy`):
        // firing it would re-enter that child, and a re-entry aborts the record that is running.
        if (this.targetBusy(instance, t)) continue;
        read = [];
        if (t.whenRef === undefined) return takenOf(t);
        deferred = false;
        stops = false;
        const r = resolveRef(t.whenRef, scope);
        if (isPending(r)) {
          /**
           * PENDING ON A DEFERRED CALL STOPS THE LIST — it does not skip.
           *
           * Every other PENDING means "not yet, ask again next round", and skipping is right for it:
           * a guard reading a running child is a question about data, the next transition is a
           * different question, and the round can answer that one meanwhile.
           *
           * A guard waiting on a deferred call is not a question about data. It is a DECISION that
           * has been asked for and not yet made — a person has been shown a drop target, an event has
           * been subscribed to — and every transition after it is a rule about what to do given that
           * decision. Letting a later rule fire while the answer is outstanding would take a branch
           * the author wrote to be considered only if the wait came back false, and would leave a
           * request standing for a state that has already moved on.
           *
           * So the round returns here, the eligibility is NOT consumed (`takeTransition`), and the
           * same list is walked again from the top when the call settles.
           */
          //
          // A STANDING rule is the exception, and the whole of what `standing` means: its wait is an
          // offer beside the state's progress, so it stops nothing — the rules behind it, the
          // sequence and the state's own termination all carry on while it stands.
          //
          // A LISTENING wait is the other (`HostCapabilities.listens`): nothing is being decided, so
          // the rules behind it are evaluated too — but the state still waits on it, as it would on
          // any other, if nothing fires.
          if (deferred && !standing) {
            if (stops) return WAITING;
            listening = true;
          }
          continue; // skipped this round (SPEC §6/§10.4)
        }
        // A guard that REFUSED stops the state; it does not quietly fail to match.
        //
        // This used to be impossible, and the comment here said so: every operator's failure case was
        // "producer is missing X" — a malformed tree the loader cannot emit — and reading a missing
        // namespace or property yields `undefined` rather than refusing, so no guard could error on
        // DATA. Comparing against a non-finite number is the first that can (see `resolve.ts`), which
        // means there is now a fourth outcome and it needs somewhere to go.
        //
        // Skipping would reproduce in the engine exactly the bug the refusal exists to stop: a rule
        // that cannot be evaluated would read as a rule that did not apply, and the run would fall
        // through to whatever was written next as though the question had been answered.
        if (isResolveError(r)) {
          instance.guardFailure = r.failure ?? {
            classification: "permanent",
            reason: `a transition guard to '${t.to}' could not be evaluated: ${r.error}`,
          };
          return GUARD_FAILED;
        }
        if (isResolvedValue(r) && r.value) {
          if (standing && held) continue;
          return takenOf(t);
        }
      }
      return undefined;
    };
    // Every ordinary rule first, then every standing one — the order `orderedTransitions` states,
    // and the two must agree (see there).
    // The state's own list, less the rules that answer its operation when this round does not.
    const own = stateRulesFor(instance.def, eligible);
    for (const standing of [false, true]) {
      for (const key of eligible) {
        const taken = firstOf(instance.def.children?.[key]?.transitions, standing);
        if (taken) return taken;
      }
      const taken = firstOf(own, standing);
      if (taken) return taken;
    }
    return listening ? WAITING : undefined;
  }

  /**
   * Whether a STATE-LEVEL rule must sit out because the child it enters is still running.
   *
   * Entering a child whose record is running aborts that record and starts a fresh one (`enterChild`,
   * SPEC §3.4). For a rule that fires on something outside the run — an event arriving twice while
   * the chain the first one started is still at work — that would silently kill the first chain. So
   * a state-level rule whose target is ASYNC is not armed (its deferred call is not registered, and
   * it is not evaluated) while the target, or any child the target's own transitions lead on to — the
   * chain it starts — has a running record. It is re-armed in the first round after that chain ends;
   * an event that arrived meanwhile is the listener's to keep (the host queues it), so nothing is
   * lost and the chains run one after another, in order.
   *
   * Only the state's OWN rules, and only an async target: a child's list and a sync target keep the
   * re-entry semantics they always had.
   */
  private targetBusy(instance: Instance, t: LoadedTransition): boolean {
    if (!(instance.def.transitions ?? []).includes(t)) return false;
    const children = instance.def.children ?? {};
    const decl = children[t.to];
    if (decl === undefined || this.asyncOf(instance, decl) !== true) return false;
    const chain = new Set<string>([t.to]);
    for (const key of chain) {
      for (const next of children[key]?.transitions ?? []) if (children[next.to] !== undefined) chain.add(next.to);
    }
    for (const key of chain) if (instance.children.get(key)?.status === "running") return true;
    return false;
  }

  /** The children eligible this round, in the order the state runs them — see the caller. */
  private finishedInRunOrder(instance: Instance): string[] {
    if (instance.justFinished.length === 0) return [];
    const eligible = new Set(instance.justFinished);
    const order = [
      // The state's own operation runs before any child, and is answered first.
      OPERATION_DONE,
      ...(instance.def.sequence ?? []),
      // An authored `sequence` may omit children; they still run (by transition) and still finish.
      ...Object.keys(instance.def.children ?? {}).filter((k) => !(instance.def.sequence ?? []).includes(k)),
    ];
    return order.filter((key) => eligible.has(key));
  }


  /**
   * Enter a child, however control got here — the sequence cursor or a transition.
   *
   * A SYNC child holds the cursor until it resolves (SPEC §10.4); an `async` one does not, which is
   * the entire difference between the two and the only place the flag is read.
   */
  /**
   * The version a CALLED state is entered under (decision 0029 §3): the running one, unless the host
   * offers a newer one whose inputs are this call's — every input the call hands it is one it declares,
   * and every one it requires is handed. Then its states join the bundle under a versioned id, once per
   * run, journaled as `version.adopted`, and that id is entered. A version that does not fit is passed
   * over and journaled as such; the call runs the version it would have run.
   */
  /**
   * Hand the run to a newer version of its ROOT at a state boundary (decision 0029 §3): the root is about
   * to enter `key` with `inputs`, and the host offers a version whose root has that same child, whose
   * state takes the same inputs (the same names and types — for a compiled script's states, its live
   * variables — and the same call), and which takes this root's own inputs. Then the new version's
   * states join the run under a versioned id, the root mounts it as its `$version` child — entered with
   * the root's own inputs, its way down directed at `key` with `inputs` — and the root never takes a rule
   * of its own again: it ends with that child (`handedOff`). The old version's states, and what ran under
   * them, are untouched.
   *
   * `undefined` when there is no such version, and the root enters `key` as it would have.
   */
  private async handOffAt(
    root: Instance,
    /** The composites from just below the root down to the one entering `key` — empty at the root itself. */
    chain: readonly Instance[],
    key: string,
    decl: LoadedChild,
    inputs: Record<string, ResolvedValue>,
  ): Promise<"started" | "parked" | { failure: Failure } | undefined> {
    const found = await this.newerVersionAt(root, chain, key, decl);
    if (found === undefined) return undefined;
    const way = [...chain.map((c) => c.childKey!), key];
    if (chain.length === 0) {
      this.mountVersion(root, key, found);
      this.pendingDescents.set(WorkflowEngine.descentKey(root.id, VERSION_CHILD), { path: way, inputs, by: "version" });
      this.carryVars(root, way, [root.scope]);
      return this.enterChild(root, VERSION_CHILD, root.inputs);
    }
    // Below the root: the root is waiting on the branch this runs in, and the branch is stepped past as
    // a directed skip steps past a state — decided and journaled first, interrupted last — while the
    // newer version is entered beside it, its way down handing each composite what the old one had.
    const top = root.children.get(chain[0]!.childKey!);
    if (root.idle !== true || !this.quietAlong(root, chain) || top === undefined || top.instanceId !== chain[0]!.id) return undefined;
    this.mountVersion(root, way.join("/"), found);
    top.skipped = true;
    this.skipJournaled.add(top.instanceId);
    this.emit({ type: "instance.terminated", instanceId: top.instanceId, stateId: chain[0]!.stateId, outcome: "skipped" });
    this.pendingDescents.set(WorkflowEngine.descentKey(root.id, VERSION_CHILD), { path: way, inputs, along: chain.map((c) => c.inputs), by: "version" });
    this.carryVars(root, way, [root.scope, ...chain.map((c) => c.scope)]);
    const entered = await this.enterChild(root, VERSION_CHILD, root.inputs);
    top.abort.abort(new SkipAbort());
    if (typeof entered === "object") {
      root.switchFailure = entered.failure;
      root.notify.signal();
    }
    // This state is on the branch just stepped past: it ends, `skipped`, at its loop's next turn.
    return "started";
  }

  /**
   * Where `instance` stands in the run its OWNER holds: that owner, and the composites from just below it
   * down to `instance`. `undefined` off a single branch of the owner's — inside a called state (which
   * takes a newer version of its own) or one ELEMENT of a fan-out.
   */
  private branchOf(instance: Instance): { owner: Instance; chain: Instance[] } | undefined {
    const chain: Instance[] = [];
    let at = instance;
    while (!ownsRun(at)) {
      const parent = at.parent;
      if (parent === undefined || at.childKey === undefined || at.address[at.address.length - 1]?.element !== undefined) return undefined;
      const mount = parent.def.children?.[at.childKey];
      if (mount === undefined || mount.called === true || (mount.each?.length ?? 0) > 0) return undefined;
      chain.unshift(at);
      at = parent;
    }
    return { owner: at, chain };
  }

  /**
   * Whether nothing else of the run is in flight beside the branch (decision 0029 §3: "the switch waits
   * for a point where no other part of A is in flight"): the owner runs only the branch's first
   * composite, each composite only the next, and the last nothing at all.
   */
  private quietAlong(owner: Instance, chain: readonly Instance[]): boolean {
    const levels = [owner, ...chain];
    return levels.every((level, i) => {
      const running = [...level.children.values()].filter((rec) => rec.status === "running");
      const next = chain[i];
      return next === undefined ? running.length === 0 : running.length === 1 && running[0]!.instanceId === next.id;
    });
  }

  /**
   * Take a newer version of the run's root NOW, at the `input()` it waits at (decision 0029 §3) — the
   * {@link DirectedTarget} half of {@link DirectedTransitions.takeNewerVersion}.
   *
   * A conversation spends its life waiting for the next message, so a lesson nearly always lands while
   * it waits, past the boundary it waits at. The wait has done nothing — it is the one state that can be
   * stepped past at no cost — so the run that owns it is asked, at its loop's next turn, to do what it
   * would have done had the version been there when it entered the wait: hand the run to the newer
   * version with its way down at the same `input()`, which asks again. The host then answers that one.
   *
   * Resolves whether it switched: `false` when nothing is offered, what is offered does not share the
   * wait's boundary (`version.declined` says why), or the run is not waiting at an `input()`.
   */
  async takeNewerVersion(): Promise<boolean> {
    if (this.config.versions === undefined) return false;
    let owner = this.rootInstance;
    while (owner !== undefined && owner.handedOff === true) {
      const handed = owner.children.get(VERSION_CHILD);
      owner = handed !== undefined ? this.liveInstances.get(handed.instanceId) : undefined;
    }
    if (owner === undefined || owner.versionClosed === true || owner.switching === true || !this.liveInstances.has(owner.id)) return false;
    owner.switching = true;
    try {
      return await this.switchAtWait(owner);
    } finally {
      owner.switching = undefined;
    }
  }

  /**
   * The switch {@link takeNewerVersion} asks for — made beside the owner's loop, never inside it, because
   * a loop woken with nothing finished runs a round, and a round with nothing to answer re-reads the
   * state's own rules: a compiled script's would enter its first call again.
   *
   * Only while the loop is IDLE, waiting on its children, and the one thing running is an `input()` still
   * waiting for its answer, and a newer version shares that boundary. Then, in the order a directed skip
   * keeps — decided and journaled before anything is interrupted — the version is mounted and the root
   * handed off (its loop now waits for `$version` and answers no round of its own), the wait is recorded
   * `skipped`, the newer version is entered with its way down at the same `input()`, handed what this one
   * was, and only then is the old wait interrupted.
   */
  private async switchAtWait(root: Instance): Promise<boolean> {
    if (!ownsRun(root) || root.handedOff === true) return false;
    const waiting = (): { key: string; rec: ChildRecord; decl: LoadedChild; instance: Instance } | undefined => {
      if (root.idle !== true || root.versionClosed === true || root.handedOff === true) return undefined;
      const running = [...root.children].filter(([, rec]) => rec.status === "running");
      if (running.length !== 1) return undefined;
      const [key, rec] = running[0]!;
      const decl = root.def.children?.[key];
      const instance = this.liveInstances.get(rec.instanceId);
      if (!INPUT_KEY.test(key) || rec.skipped === true || decl === undefined || instance === undefined) return undefined;
      return { key, rec, decl, instance };
    };
    const at = waiting();
    if (at === undefined) return false;
    const found = await this.newerVersionAt(root, [], at.key, at.decl);
    // Answered, or moved on, while the version was looked up: the run takes it at its next boundary.
    if (found === undefined || waiting()?.rec !== at.rec) return false;
    this.mountVersion(root, at.key, found);
    at.rec.skipped = true;
    this.skipJournaled.add(at.rec.instanceId);
    this.emit({ type: "instance.terminated", instanceId: at.rec.instanceId, stateId: at.decl.state, outcome: "skipped" });
    this.pendingDescents.set(WorkflowEngine.descentKey(root.id, VERSION_CHILD), { path: [at.key], inputs: at.instance.inputs, by: "version" });
    this.carryVars(root, [at.key], [root.scope]);
    const entered = await this.enterChild(root, VERSION_CHILD, root.inputs);
    at.rec.abort.abort(new SkipAbort());
    if (typeof entered === "object") {
      root.switchFailure = entered.failure;
      root.notify.signal();
      return false;
    }
    return true;
  }

  /**
   * The newer version of the root a boundary can be handed to: the host offers one which has the same
   * way down — every composite of `chain` at the same key, each taking the inputs the old one was entered
   * with — to the same child, whose state takes the same inputs (the same names and types: for a
   * compiled script's states, its live variables; and the same call); which takes the root's own inputs;
   * and, where a level was written by hand, whose states read nothing that level had already run — a
   * child the old run entered is not in the new one ("the whole state the rest of B reads"). One that
   * does not fit is journaled as `version.declined`, once per version and boundary.
   */
  private async newerVersionAt(root: Instance, chain: readonly Instance[], key: string, decl: LoadedChild): Promise<{ offered: OfferedVersion; versioned: string } | undefined> {
    const base = baseStateIdOf(root.stateId);
    const current = versionOfStateId(root.stateId) ?? this.rootHash ?? versionHashOf(this.config.bundle, root.stateId);
    let offered;
    try {
      offered = await this.config.versions!(base, current);
    } catch {
      return undefined;
    }
    if (offered === undefined) return undefined;
    const newRoot = offered.bundle.states[base];
    if (newRoot === undefined) return undefined;
    const version = versionHashOf(offered.bundle, base);
    if (version === current) return undefined;
    const versioned = versionedStateId(base, version);
    const way = [...chain.map((c) => c.childKey!), key];
    const at = way.join("/");
    const problem = ((): string | undefined => {
      // The way down, level by level: the old instance there, and the new version's state.
      const levels: Array<{ old: Instance; next: LoadedState }> = [{ old: root, next: newRoot }];
      for (const [i, composite] of chain.entries()) {
        const mount = levels[i]!.next.children?.[composite.childKey!];
        const next = mount !== undefined ? offered.bundle.states[mount.state] : undefined;
        if (next === undefined) return `it has no '${way.slice(0, i + 1).join("/")}'`;
        levels.push({ old: composite, next });
      }
      const newDecl = levels[levels.length - 1]!.next.children?.[key];
      if (newDecl === undefined) return `it has no '${at}' to switch at`;
      const boundary = sameBoundary(key, this.config.bundle.states[decl.state], offered.bundle.states[newDecl.state]);
      if (boundary !== undefined) return boundary;
      for (const [i, level] of levels.entries()) {
        const declared = level.next.inputs ?? {};
        const extra = Object.keys(level.old.inputs).filter((n) => declared[n] === undefined);
        const missing = Object.entries(declared).filter(([n, p]) => p.optional !== true && p.binding === undefined && !(n in level.old.inputs)).map(([n]) => n);
        if (extra.length > 0 || missing.length > 0) return `${i === 0 ? "its" : `'${way.slice(0, i).join("/")}'`} inputs are not this run's (${[...extra, ...missing].join(", ")})`;
        const vars = sameVars(level.old.def, level.next);
        if (vars !== undefined) return `${i === 0 ? "its" : `'${way.slice(0, i).join("/")}'`} variables are not this run's (${vars})`;
        const read = readsWhatRan(level.next, level.old, way[i]!);
        if (read !== undefined) return `${i === 0 ? "it" : `'${way.slice(0, i).join("/")}'`} reads what '${read}' produced in this run, which a version starting at '${at}' would not have`;
      }
      return undefined;
    })();
    if (problem !== undefined) {
      if (!this.declinedVersions.has(`${versioned}\n${at}`)) {
        this.declinedVersions.add(`${versioned}\n${at}`);
        this.emit({ type: "version.declined", instanceId: root.id, stateId: base, version: versioned, reason: `not at '${at}': ${problem}` });
      }
      return undefined;
    }
    return { offered, versioned };
  }

  /**
   * The newer version's states join the run under its versioned id, once; the switch is journaled
   * (`version.adopted`, `at` the boundary, `from` the version handing off); and the root mounts it as its
   * `$version` child and is `handedOff` from here on.
   */
  private mountVersion(root: Instance, key: string, found: { offered: OfferedVersion; versioned: string }): void {
    const { offered, versioned } = found;
    const base = baseStateIdOf(root.stateId);
    if (!this.ownsStates) {
      const own = this.config.bundle.source;
      this.config.bundle = { ...this.config.bundle, states: { ...this.config.bundle.states }, ...(own !== undefined ? { source: { ...own } } : {}) };
      this.ownsStates = true;
    }
    if (!this.adoptedVersions.has(versioned)) {
      Object.assign(this.config.bundle.states, versionedStates(offered.bundle, base, versioned));
      if (this.config.bundle.source !== undefined) Object.assign(this.config.bundle.source, versionedSource(offered.bundle, base, versioned));
      this.adoptedVersions.add(versioned);
    }
    this.emit({
      type: "version.adopted",
      instanceId: root.id,
      stateId: base,
      version: versioned,
      at: key,
      // The version that handed off — the run's root, or a version that had taken the run before it.
      from: root.stateId,
      ...(offered.snapshot !== undefined ? { snapshot: offered.snapshot } : {}),
    });
    root.def = withVersionMount(root.def, root.stateId, versioned, this.config.bundle.states[versioned]);
    this.config.bundle.states[root.stateId] = root.def;
    root.handedOff = true;
  }

  /** Versions passed over at a boundary, each journaled once per boundary. */
  private readonly declinedVersions = new Set<string>();
  /** The root's version as the run started with it — hashed before anything ran. */
  private rootHash: string | undefined;

  /** The versions this run took (decision 0029 §3), each journaled once. */
  private readonly adoptedVersions = new Set<string>();
  /**
   * Each called state's version as the run STARTED with it — hashed before anything ran, since running
   * a state annotates its loaded form. Filled in the constructor when the host offers versions at all.
   */
  private readonly calledHashes = new Map<string, string>();
  private ownsStates = false;

  private async adoptVersion(instance: Instance, stateId: string, inputs: Record<string, ResolvedValue>): Promise<string> {
    const base = baseStateIdOf(stateId);
    const current = versionOfStateId(stateId) ?? this.calledHashes.get(stateId) ?? versionHashOf(this.config.bundle, stateId);
    let offered;
    try {
      offered = await this.config.versions!(base, current);
    } catch {
      return stateId;
    }
    if (offered === undefined || offered.bundle.states[base] === undefined) return stateId;
    const version = versionHashOf(offered.bundle, base);
    // What is offered is what is running — under its plain id or a versioned one, the same content.
    if (version === current) return stateId;
    const versioned = versionedStateId(base, version);
    if (!this.adoptedVersions.has(versioned)) {
      const declared = offered.bundle.states[base]!.inputs ?? {};
      const extra = Object.keys(inputs).filter((name) => declared[name] === undefined);
      const missing = Object.entries(declared)
        .filter(([name, p]) => p.optional !== true && p.binding === undefined && !(name in inputs))
        .map(([name]) => name);
      if (extra.length > 0 || missing.length > 0) {
        this.emit({
          type: "version.declined",
          instanceId: instance.id,
          stateId: base,
          version: versioned,
          reason: `its inputs are not this call's: ${[...extra.map((n) => `'${n}' is not one it takes`), ...missing.map((n) => `'${n}' is required and not handed`)].join("; ")}`,
        });
        return stateId;
      }
      // The run's OWN copy of the bundle's states from the first adoption on: the bundle a host passed
      // may be one it hands other runs too, and a version this run took must not appear in theirs.
      if (!this.ownsStates) {
        const own = this.config.bundle.source;
        this.config.bundle = { ...this.config.bundle, states: { ...this.config.bundle.states }, ...(own !== undefined ? { source: { ...own } } : {}) };
        this.ownsStates = true;
      }
      Object.assign(this.config.bundle.states, versionedStates(offered.bundle, base, versioned));
      if (this.config.bundle.source !== undefined) Object.assign(this.config.bundle.source, versionedSource(offered.bundle, base, versioned));
      this.adoptedVersions.add(versioned);
      this.emit({
        type: "version.adopted",
        instanceId: instance.id,
        stateId: base,
        version: versioned,
        ...(offered.snapshot !== undefined ? { snapshot: offered.snapshot } : {}),
      });
    }
    return versioned;
  }

  private async enterChild(
    instance: Instance,
    key: string,
    overrides?: Record<string, ResolvedValue>,
  ): Promise<"started" | "parked" | { failure: Failure }> {
    const decl = instance.def.children?.[key];
    if (!decl) throw new Error(`${instance.stateId}: transition/sequence names undeclared child '${key}'`);

    // Sequence reset (SPEC §3.3): entering a sequence member clears it and every
    // later member; children outside the sequence keep their results.
    const sequence = instance.def.sequence ?? [];
    const seqIndex = sequence.indexOf(key);
    if (seqIndex >= 0) {
      // The entry IS the cursor move — backwards it re-runs the tail, forwards it skips the head.
      instance.cursor = seqIndex;
      for (let i = seqIndex; i < sequence.length; i++) {
        const k = sequence[i]!;
        const rec = instance.children.get(k);
        if (rec) {
          if (rec.status === "running") rec.abort.abort();
          instance.children.delete(k);
          this.emit({ type: "child.superseded", instanceId: instance.id, stateId: instance.stateId, childKey: k });
        }
      }
    }

    // A child the host refuses is blocked before anything of it is resolved or called — see
    // `EngineConfig.entryRefusal`. After the reset, which the entry still is: the cursor moved.
    const refused = this.config.entryRefusal?.(decl.state);

    // A mount that FANS OUT (§6.2) is entered once per element, under one record — its own path,
    // after the reset both share, because "resolve, then enter" happens N times there.
    if (refused === undefined && decl.each !== undefined && decl.each.length > 0) return this.enterFanOut(instance, key, decl, overrides);

    // A mount's wiring may CALL — `renderTemplate($/prompts/turns/revise.md, {…})` — and a call is
    // the engine's to run, never resolution's. Run them here, AFTER the reset so they read the same
    // world `resolveChildInputs` will, and before it so the answers are already remembered when it
    // asks. Without this the binding lowered correctly, resolution asked for an answer nobody had
    // computed, and the child parked forever — reported as `parked on unresolvable inputs (dataflow
    // deadlock)`, which names neither the call nor the reason.
    //
    if (refused === undefined) {
      const wiringFailure = await this.runEmbeddedOps(instance, this.wiresFor(decl.inputs ?? {}, decl.state));
      if (wiringFailure !== undefined) return { failure: wiringFailure };
    }

    // The transition's own wiring, over the mount's, per NAME. Only a TAKEN transition supplies
    // any: the sequence cursor reaches a child by walking, which says nothing about why.
    const resolved = refused !== undefined ? { error: refused } : this.resolveChildInputs(instance, key, decl, overrides);
    if (resolved === PENDING) return "parked";

    const isAsync = this.asyncOf(instance, decl);
    if (typeof isAsync === "object") return { failure: isAsync.failure };
    instance.entered = key;
    if (!isAsync) instance.heldFor = key;

    // Re-entering a child (SPEC §3.4) creates a fresh instance; a stale running
    // instance under the same key is canceled and replaced.
    const prior = instance.children.get(key);
    if (prior?.status === "running") prior.abort.abort();

    // A state about to enter a child is at a STATE BOUNDARY (decision 0029 §3) — the root's, or one on a
    // quiet branch below it: when a newer version of the whole workflow has this child, on the same way
    // down, with the same inputs, the run is handed to it here.
    if (key !== VERSION_CHILD && this.config.versions !== undefined && "values" in resolved && resolved.values !== undefined) {
      const branch = this.branchOf(instance);
      if (branch !== undefined && branch.owner.handedOff !== true && this.quietAlong(branch.owner, branch.chain)) {
        const handed = await this.handOffAt(branch.owner, branch.chain, key, decl, resolved.values);
        if (handed !== undefined) return handed;
      }
    }

    // A state a script CALLS may have a newer version than the one this run started with: the call is
    // the boundary, and the new version takes it when its inputs are the call's (decision 0029 §3).
    const stateId =
      decl.called === true && this.config.versions !== undefined && "values" in resolved && resolved.values !== undefined
        ? await this.adoptVersion(instance, decl.state, resolved.values)
        : decl.state;
    const childDef = this.config.bundle.states[stateId];
    const childAbort = new AbortController();
    /**
     * Cancelling the parent cancels this child — and the wiring is UNHOOKED when the child ends.
     *
     * `{ once: true }` is not a cleanup. It unregisters when the listener FIRES, and on any run that
     * is not cancelled it never fires, so the listener and the `childAbort` it closes over are held
     * by the parent's signal for as long as the parent lives. One per child ENTRY, which for a
     * sequence is one per member and for a loop is one per iteration: a state looping thirty times
     * left thirty dead listeners on a signal that was never going to fire, and Node said so —
     * `MaxListenersExceededWarning: 11 abort listeners added to [AbortSignal]` — at which point the
     * warning is the only thing anyone sees, and it names a symptom rather than this line.
     *
     * The removal is hung off the child's own promise below rather than written into `run()`,
     * because `run()` has two endings — its normal path and the `catch` that turns a crash into a
     * failed child — and a cleanup that only covers one of them is the same bug with better odds.
     */
    const onParentAbort = (): void => childAbort.abort(instance.abort.signal.reason);
    if (instance.abort.signal.aborted) childAbort.abort(instance.abort.signal.reason);
    else instance.abort.signal.addEventListener("abort", onParentAbort, { once: true });

    const record: ChildRecord = {
      // Minted at ENTRY, before the child's promise exists: the crash handler below emits
      // `instance.terminated` from this record, and the id it names must be the id the child was
      // entered under — a child that crashes before assigning anything still has a name.
      instanceId: this.newInstanceId(),
      status: "running",
      ...("values" in resolved && resolved.values !== undefined ? { inputs: resolved.values } : {}),
      abort: childAbort,
      promise: Promise.resolve(),
    };

    this.runChild(instance, key, stateId, record, onParentAbort, async (): Promise<TerminationRecord> => {
      if (!childDef) return { outcome: "error", failure: { classification: "permanent", reason: `unknown state '${stateId}'` } };
      if ("error" in resolved && typeof resolved.error === "string") {
        // A WIRING failure — the caller could not produce an argument, so the callee never happened.
        //
        // The blame is the CALLER's and the message says so (`resolveChildInputs` writes it), but the
        // refusal is still surfaced through this seam rather than short-circuiting the state, because
        // a rule on the mount is allowed to take responsibility for it: an entry that cannot be made
        // is something a parent may handle and carry on from. Short-circuiting here would delete that
        // — and it is tested. Nothing becomes an INSTANCE either way, which is why `instance.blocked`
        // names the mount (parent + child key) and carries no instance id.
        //
        // One seam for both kinds. A required input nothing filled and a CALL that could not produce
        // a value are the same fault at different depths, and routing them differently is what made
        // one of them bypass every rule that could have handled it.
        this.emit({
          type: "instance.blocked",
          stateId: decl.state,
          childKey: key,
          parentInstanceId: instance.id,
          reason: resolved.error,
        });
        return { outcome: "error", failure: { classification: "permanent", reason: resolved.error } };
      }
      const term = await this.runInstance(stateId, childDef, resolved.values!, childAbort, key, instance, record.instanceId);
      // Fan-out (§7.3, rule 2) is decided at BIND time: if this producer's blob output feeds two
      // consumers, drain it ONCE here, at the producer's completion, so both siblings read the bytes
      // rather than racing to read one stream. A single-consumer output is left a live stream to pipe.
      return this.materializeFanOut(instance, key, term);
    });
    return "started";
  }

  /**
   * Run one child's body under its record — the ONE way a child runs, whether it is entered fresh
   * (`enterChild`) or continued on a resume (`resumeInstance`). Two copies of this had drifted: the
   * resume's crash handler failed a child a move had already stepped past, and its cleanup was not
   * chained onto the record's promise. `body` computes how the child ended; everything after is here.
   */
  private runChild(
    instance: Instance,
    key: string,
    stateId: string,
    record: ChildRecord,
    onParentAbort: () => void,
    body: () => Promise<TerminationRecord>,
  ): void {
    const run = async (): Promise<void> => {
      let term = await body();
      // Stepped past by a directed transition while it ran: whatever its own run came back with —
      // an interrupted call may well have COMPLETED — the record is `skipped`, as already journaled.
      if (record.skipped === true) term = { outcome: "skipped", ...(term.operation !== undefined ? { operation: term.operation } : {}) };
      record.status = "done";
      record.outcome = term.outcome;
      record.outputs = term.outputs;
      // Kept alongside the outcome so the parent can say WHY an unhandled failure ended the state.
      // Without it the report is "terminated with error", which names the outcome and loses the one
      // sentence that identifies the slot, the call, or the value actually responsible.
      record.failure = term.failure;
      // The child's operation node, so `children.<key>.operation.*` reads what its call reported —
      // including, for a prompt op, the conversation position it ended at (SPEC.md §6.1).
      record.operation = term.operation;
      // Only while this record is still the live one: a superseded child's completion is not an event
      // its own transitions get to answer, for the same reason its failure is not one the state has to
      // handle — the run has already moved past it. A SKIPPED one likewise: the move that stepped
      // past it has already answered for it.
      if (instance.children.get(key) === record && record.skipped !== true) {
        // Outputs the mount ASSIGNS to variables (a canvas edge into a variable node, SPEC §5.5) — written
        // before the parent's next round, so that round reads them.
        const unassigned = term.outcome === "success" ? await this.assignOutputs(instance, key, term.outputs ?? {}) : undefined;
        if (unassigned !== undefined) {
          term = { ...term, outcome: "error", failure: unassigned };
          record.outcome = "error";
          record.failure = unassigned;
        }
        if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
        if (term.outcome === "error" || term.outcome === "timeout") instance.unhandledFailures.add(key);
      }
      instance.notify.signal();
    };

    instance.children.set(key, record);
    // A THROW anywhere in the child's own execution is a run FAILURE, never a stall.
    //
    // `run()` is deliberately not awaited — that is what lets the parent carry on and a sibling run
    // alongside it — so an exception inside it had nowhere to go: the promise rejected, nothing held
    // a handler for it, and the parent went on waiting for a `notify` that only the normal path ever
    // signals. The run hung with the process idle, the heartbeat still ticking, and the rejection
    // printed to a console nobody was reading.
    //
    // Anything can raise in there: a host's journal callback, a memo key that cannot be canonicalized
    // because a bound argument is NaN, a bug in the engine itself. None of them is a reason to stop
    // answering, and every one of them is a reason to fail this child the way any other permanent
    // failure fails it — so a transition can handle it, and the run ends with a reason attached.
    record.promise = run().catch((e: unknown) => {
      const failure: Failure = {
        classification: "permanent",
        reason: `child '${key}' crashed: ${e instanceof Error ? e.message : String(e)}`,
      };
      record.status = "done";
      record.outcome = record.skipped === true ? "skipped" : "error";
      record.failure = record.skipped === true ? undefined : failure;
      // Defensively, because the callback that writes the journal is itself a candidate for having
      // been what threw: the record above is what the parent actually reads, so losing this event
      // costs the trail, not the outcome.
      try {
        if (record.skipped !== true) {
          this.emit({
            type: "instance.terminated",
            instanceId: record.instanceId,
            stateId,
            outcome: "error",
            failure,
          });
        }
      } catch {
        // Nothing left to report it with.
      }
      if (instance.children.get(key) === record && record.skipped !== true) {
        if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
        instance.unhandledFailures.add(key);
      }
      instance.notify.signal();
    });
    // The child is over, however it ended: the parent's signal has nothing left to tell it. Safe
    // because `childAbort` is only reached two ways — through this listener, and directly through
    // `record.abort` for a supersede — and the second does not go through the parent at all. See
    // {@link onParentAbort} for what holding it instead used to cost.
    record.promise = record.promise.finally(() => {
      instance.abort.signal.removeEventListener("abort", onParentAbort);
    });
  }

  // --- fan-out: one child, entered once per element (WORKFLOWS.md §6.2) -----

  /**
   * Enter a mount that FANS OUT: one instance per element of the cartesian product of its `each`
   * wires, gathered under ONE child record — so `children.<key>` reads a fan-out exactly as it reads
   * any child, one record per key, with each output an array in element order.
   *
   * Everything is RESOLVED before anything is ENTERED. The other wires are read once per element
   * with `.each` in scope, and any of them can park on a running sibling exactly as a single mount's
   * can; the honest answer is then the same "parked" a single mount gives, with nothing entered —
   * not two elements running and a third that never starts. Resolving up front is what makes that
   * answer available.
   */
  private async enterFanOut(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    overrides?: Record<string, ResolvedValue>,
  ): Promise<"started" | "parked" | { failure: Failure }> {
    const resolved = await this.resolveFanOut(instance, key, decl, overrides);
    if (resolved === "parked") return "parked";
    if ("failure" in resolved) return { failure: resolved.failure };
    if ("blocked" in resolved) return this.blockMount(instance, key, decl, resolved.blocked);

    const isAsync = this.asyncOf(instance, decl);
    if (typeof isAsync === "object") return { failure: isAsync.failure };
    instance.entered = key;
    if (!isAsync) instance.heldFor = key;
    const prior = instance.children.get(key);
    if (prior?.status === "running") prior.abort.abort();
    // ONE occurrence for the whole entry: the elements share it and differ by `element`, which is what
    // keeps a loop around a fan-out and a fan-out inside a loop from reading as the same thing.
    const occurrence = instance.entries.get(key) ?? 0;
    instance.entries.set(key, occurrence + 1);
    const hosted = this.hostedKindOf(decl, resolved.elements.length);
    instance.children.set(
      key,
      hosted !== undefined
        ? this.hostFanOut(instance, key, decl, hosted, occurrence, resolved.elements, undefined, isAsync)
        : this.runFanOut(instance, key, decl, occurrence, resolved.elements),
    );
    return "started";
  }

  /**
   * Which hosted kind a mount is, if the host is to be handed its elements (§6.3) — or `undefined`
   * for an inline batch, which is every `each: "inline"` mount, every `"split"` mount in a run that
   * is already on the far side of that split (see {@link splitIndexOf}), and every `"split"` over
   * exactly ONE element. A split over one element is no split: there is nothing to stand beside this
   * run, so the element runs here and the sequence continues, exactly as it does on the far side of
   * a real one — and the mount reads as an ordinary mount either way (`settleBatch`). The count is
   * the batch's: the elements resolved on entry, or the rows recorded when a stopped run is loaded.
   */
  private hostedKindOf(decl: LoadedChild, count: number): HostedEachKind | undefined {
    if (decl.eachKind === undefined) return undefined;
    if (decl.eachKind === "split" && (count === 1 || this.splitIndexOf(decl) !== undefined)) return undefined;
    return decl.eachKind;
  }

  /**
   * This run's element in the list a `"split"` mount fans out over, when the run was made by that
   * split — the entry in {@link splits} whose expression is the mount's axis. A split is on ONE list
   * (the loader refuses two axes), so the axis is the mount's only `each` wire.
   */
  private splitIndexOf(decl: LoadedChild): number | undefined {
    const axis = decl.each?.[0];
    const expr = axis !== undefined ? decl.eachExprs?.[axis] : undefined;
    if (expr === undefined) return undefined;
    return this.splits.find((entry) => entry.expr === expr)?.index;
  }

  /**
   * A hosted fan-out's record (§6.3): the host is asked what became of the elements, and its answer
   * settles the record exactly as an inline batch's gathered outputs do — same `justFinished`, same
   * unhandled-failure bookkeeping, same wake. Nothing is entered here: the elements are runs the
   * host makes, and the host mirrors their entry into this run's journal itself, which is what lets
   * a stopped run find them again under `loaded`.
   */
  private hostFanOut(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    kind: HostedEachKind,
    occurrence: number,
    elements: readonly FanOutElement[],
    loaded: readonly LoadedInstance[] | undefined,
    isAsync: boolean,
  ): ChildRecord {
    const recordAbort = new AbortController();
    const onParentAbort = (): void => recordAbort.abort(instance.abort.signal.reason);
    if (instance.abort.signal.aborted) recordAbort.abort(instance.abort.signal.reason);
    else instance.abort.signal.addEventListener("abort", onParentAbort, { once: true });
    const record: ChildRecord = { instanceId: this.newInstanceId(), status: "running", abort: recordAbort, promise: Promise.resolve() };

    const settle = (term: FanOutEnded): void => {
      record.status = "done";
      record.outcome = term.outcome;
      record.outputs = term.outputs;
      record.failure = term.failure;
      if (instance.children.get(key) === record) {
        if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
        if (term.outcome === "error" || term.outcome === "timeout") instance.unhandledFailures.add(key);
        if (kind === "split" && term.outcome === "success") instance.endedBySplit = true;
      }
      instance.notify.signal();
    };
    const run = async (): Promise<void> => {
      const host = this.config.fanOut;
      if (host === undefined) {
        settle({
          outcome: "error",
          failure: { classification: "permanent", reason: `child '${key}' is each: "${kind}", and this engine has no host to make a run of an element` },
        });
        return;
      }
      const answer = await host(this.fanOutRequest(instance, key, decl, kind, occurrence, elements, loaded, isAsync, recordAbort.signal));
      if (answer.outcome !== "continue") {
        settle(answer);
        return;
      }
      // The host kept an element for this run: the batch's own record takes this one's place under
      // the key and books the mount's end itself. This record only mirrors it for whoever still holds
      // it — unless the answer was refused before a batch was made, which is a host failure like any.
      const term = await this.continueFanOut(instance, key, decl, kind, occurrence, elements, loaded, answer.index, record);
      if (instance.children.get(key) === record) {
        settle(term);
        return;
      }
      record.status = "done";
      record.outcome = term.outcome;
      record.outputs = term.outputs;
      record.failure = term.failure;
    };
    // Started on a fresh tick, never synchronously: the caller registers this record under its key
    // AFTER this returns, and a settle before that — a missing host answers at once — would find no
    // record to book against and the failure would go unhandled, which here means unnoticed.
    record.promise = Promise.resolve()
      .then(run)
      .catch((e: unknown) => {
      settle({ outcome: "error", failure: { classification: "permanent", reason: `child '${key}' crashed: ${e instanceof Error ? e.message : String(e)}` } });
    });
    record.promise = record.promise.finally(() => {
      instance.abort.signal.removeEventListener("abort", onParentAbort);
    });
    return record;
  }

  /**
   * A split host kept element `index` for this run ({@link FanOutContinued}): the run is now split on
   * the list at that index, and the element runs here as an inline batch of one under the same key.
   * The batch's record REPLACES the one the host was answering for, so the parent's rules, the
   * mount's outputs and a later load all read the mount exactly as they read it in a split copy —
   * one element, entered as element 0, the state's own outputs.
   */
  private async continueFanOut(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    kind: HostedEachKind,
    occurrence: number,
    elements: readonly FanOutElement[],
    loaded: readonly LoadedInstance[] | undefined,
    index: number,
    outer: ChildRecord,
  ): Promise<FanOutEnded> {
    const element = elements[index];
    const refused =
      kind !== "split"
        ? `a "${kind}" mount has nothing to keep — this run waits for every element`
        : loaded !== undefined && loaded.length > 0
          ? "a recorded fan-out is continued from its rows, not kept"
          : element?.inputs === undefined
            ? `element ${index} is not in the batch of ${elements.length}`
            : undefined;
    if (refused !== undefined || element?.inputs === undefined) {
      return { outcome: "error", failure: { classification: "permanent", reason: `child '${key}': the host answered "continue" with element ${index}, but ${refused}` } };
    }
    const axis = decl.each?.[0];
    const expr = axis !== undefined ? decl.eachExprs?.[axis] : undefined;
    if (expr !== undefined && !this.splits.some((entry) => entry.expr === expr)) this.splits.push({ expr, index });
    const inner = this.runFanOut(instance, key, decl, occurrence, [{ inputs: element.inputs }]);
    if (instance.children.get(key) === outer) instance.children.set(key, inner);
    await inner.promise;
    return {
      outcome: inner.outcome ?? "error",
      ...(inner.outputs !== undefined ? { outputs: inner.outputs } : {}),
      ...(inner.failure !== undefined ? { failure: inner.failure } : {}),
    };
  }

  private fanOutRequest(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    kind: HostedEachKind,
    occurrence: number,
    elements: readonly FanOutElement[],
    loaded: readonly LoadedInstance[] | undefined,
    isAsync: boolean,
    signal: AbortSignal,
  ): FanOutRequest {
    return {
      kind,
      instanceId: instance.id,
      stateId: instance.stateId,
      key,
      occurrence,
      state: decl.state,
      elements: elements.flatMap((element) => (element.inputs !== undefined ? [{ inputs: element.inputs }] : [])),
      ...(loaded !== undefined ? { loaded } : {}),
      spawn: decl.spawn ?? SPAWN_DEFAULTS,
      exprs: decl.eachExprs ?? {},
      async: isAsync,
      signal,
    };
  }

  /**
   * A fan-out's elements, each with its inputs resolved — the axes first, then every other wire once
   * per element with `.each` in scope.
   *
   * A transition's override of an `each` input is the whole ARRAY: a rule that restates an axis
   * restates all of it, there being no element yet for it to restate one of. Its override of any
   * other input applies to every element, per name, as it would to a single mount.
   */
  private async resolveFanOut(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    overrides?: Record<string, ResolvedValue>,
  ): Promise<"parked" | { failure: Failure } | { blocked: string } | { elements: FanOutElement[] }> {
    const axisNames = decl.each ?? [];
    const wires = decl.inputs ?? {};
    const axisWires = Object.fromEntries(Object.entries(wires).filter(([name]) => axisNames.includes(name)));
    const axisFailure = await this.runEmbeddedOps(instance, this.wiresFor(axisWires, decl.state));
    if (axisFailure !== undefined) return { failure: axisFailure };

    const scope = this.scopeFor(instance);
    const axes: JsonValue[][] = [];
    for (const name of axisNames) {
      let value: unknown = overrides?.[name];
      if (value === undefined) {
        const wire = wires[name];
        if (wire === undefined) return { blocked: `${instance.stateId}: wiring child '${key}': input '${name}' is marked each but has no wire` };
        const r = resolveRef(wire, scope);
        if (isPending(r)) return "parked";
        if (isResolveError(r)) return { blocked: `${instance.stateId}: wiring child '${key}', input '${name}': ${r.error}` };
        value = r.value;
      }
      if (!Array.isArray(value)) {
        return {
          blocked: `${instance.stateId}: wiring child '${key}': input '${name}' is marked each, so it must be an array, and it resolved to ${describeValue(value)}`,
        };
      }
      axes.push(value as JsonValue[]);
    }

    const otherWires = this.wiresFor(Object.fromEntries(Object.entries(wires).filter(([name]) => !axisNames.includes(name))), decl.state);
    const otherOverrides = Object.fromEntries(Object.entries(overrides ?? {}).filter(([name]) => !axisNames.includes(name)));
    const elements: FanOutElement[] = [];
    for (const [index, coords] of tuplesOf(axes).entries()) {
      const each: EachContext = { index, axis: Object.fromEntries(axisNames.map((name, a) => [name, coords[a]!])) };
      const wiringFailure = await this.runEmbeddedOps(instance, otherWires, [], each);
      if (wiringFailure !== undefined) return { failure: wiringFailure };
      const bound = Object.fromEntries(axisNames.map((name, a) => [name, axes[a]![coords[a]!] as ResolvedValue]));
      const resolved = this.resolveChildInputs(instance, key, decl, { ...bound, ...otherOverrides }, each);
      if (resolved === PENDING) return "parked";
      if ("error" in resolved && typeof resolved.error === "string") return { blocked: resolved.error };
      elements.push({ inputs: resolved.values! });
    }
    // A run on the far side of a SPLIT over this list (§6.3) has ONE element of it: its own. The
    // batch narrows to that element before anything is entered or matched against a stopped run's
    // recorded elements, which is what keeps element 0 meaning the same thing on both sides of a
    // load. The index the run was split at is a fact about the parent's batch, not this one.
    const split = decl.eachKind === "split" ? this.splitIndexOf(decl) : undefined;
    if (split !== undefined) {
      const own = elements[split];
      if (own === undefined) {
        return { blocked: `${instance.stateId}: wiring child '${key}': this run is element ${split} of the list, which now has ${elements.length}` };
      }
      return { elements: [own] };
    }
    return { elements };
  }

  /**
   * Run a fan-out's elements under one child record — fresh elements dispatched, loaded ones
   * continued or read back — and settle the record with their outputs gathered.
   *
   * Sequential unless the mount is `async`, which is the one flag that already means "do not wait":
   * concurrency between the elements is the same thing as concurrency between this child and the
   * spine, so a second flag would be a second way to say it. In sequence, the first element that
   * ends badly ends the fan-out and the rest are never entered — which is what lets a rule on the
   * mount send the run back before every element has spent its work on a doomed batch.
   */
  private runFanOut(instance: Instance, key: string, decl: LoadedChild, occurrence: number, elements: readonly FanOutElement[]): ChildRecord {
    const childDef = this.config.bundle.states[decl.state];
    const recordAbort = new AbortController();
    const onParentAbort = (): void => recordAbort.abort(instance.abort.signal.reason);
    if (instance.abort.signal.aborted) recordAbort.abort(instance.abort.signal.reason);
    else instance.abort.signal.addEventListener("abort", onParentAbort, { once: true });
    const record: ChildRecord = { instanceId: this.newInstanceId(), status: "running", abort: recordAbort, promise: Promise.resolve() };

    const runElement = async (index: number, element: FanOutElement): Promise<TerminationRecord> => {
      if (!childDef) return { outcome: "error", failure: { classification: "permanent", reason: `unknown state '${decl.state}'` } };
      const elementAbort = new AbortController();
      const onRecordAbort = (): void => elementAbort.abort(recordAbort.signal.reason);
      if (recordAbort.signal.aborted) elementAbort.abort(recordAbort.signal.reason);
      else recordAbort.signal.addEventListener("abort", onRecordAbort, { once: true });
      try {
        let term: TerminationRecord;
        if (element.loaded !== undefined) {
          // A recorded element is read under the state ITS row names, as a single child is
          // (`loadTerminated`) — a host's stand-in for one element among run ones included.
          const elementDef = this.config.bundle.states[element.loaded.stateId] ?? childDef;
          term = element.loaded.live
            ? await this.resumeInstance(element.loaded, elementDef, elementAbort, instance)
            : termOf(await this.loadTerminated(element.loaded, elementDef, elementAbort, instance));
        } else {
          term = await this.runInstance(decl.state, childDef, element.inputs, elementAbort, key, instance, this.newInstanceId(), {
            childKey: key,
            occurrence,
            element: index,
          });
        }
        term = await this.materializeElement(instance, key, index, term);
        // A mount with a `failureValue` reads a failed element as that value and carries on (§6.2).
        if ("failureValue" in decl && (term.outcome === "error" || term.outcome === "timeout")) {
          const outputs: Record<string, ResolvedValue> = {};
          for (const name of Object.keys(childDef.outputs ?? {})) outputs[name] = decl.failureValue as ResolvedValue;
          term = { outcome: "success", outputs };
        }
        return term;
      } finally {
        recordAbort.signal.removeEventListener("abort", onRecordAbort);
      }
    };

    const run = async (): Promise<void> => {
      const terms: TerminationRecord[] = [];
      if (this.asyncOf(instance, decl) === true) {
        terms.push(...(await Promise.all(elements.map((element, index) => runElement(index, element)))));
      } else {
        for (const [index, element] of elements.entries()) {
          const term = await runElement(index, element);
          terms.push(term);
          if (term.outcome !== "success") break;
        }
      }
      const term: TerminationRecord = record.skipped === true ? { outcome: "skipped" } : settleBatch(key, decl, childDef, terms);
      record.status = "done";
      record.outcome = term.outcome;
      record.outputs = term.outputs;
      record.failure = term.failure;
      if (instance.children.get(key) === record && record.skipped !== true) {
        if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
        if (term.outcome === "error" || term.outcome === "timeout") instance.unhandledFailures.add(key);
      }
      instance.notify.signal();
    };
    // A throw is a failed child, never a stall — the same rule `enterChild` states, for the same
    // reason. No `instance.terminated` is emitted for the fan-out itself: nothing was entered under
    // the record's id, and every element that WAS entered has already reported its own end.
    record.promise = run().catch((e: unknown) => {
      record.status = "done";
      record.outcome = "error";
      record.failure = { classification: "permanent", reason: `child '${key}' crashed: ${e instanceof Error ? e.message : String(e)}` };
      if (instance.children.get(key) === record && record.skipped !== true) {
        if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
        instance.unhandledFailures.add(key);
      }
      instance.notify.signal();
    });
    record.promise = record.promise.finally(() => {
      instance.abort.signal.removeEventListener("abort", onParentAbort);
    });
    return record;
  }

  /**
   * An element's byte-stream outputs, drained. The fan-out's output is an ARRAY holding this value,
   * and an array of streams can be piped by nobody — the single-consumer stream §7.4 keeps live for
   * a lone child has no meaning once the value sits beside its siblings.
   */
  private async materializeElement(instance: Instance, key: string, index: number, term: TerminationRecord): Promise<TerminationRecord> {
    if (term.outcome !== "success" || term.outputs === undefined) return term;
    for (const [name, value] of Object.entries(term.outputs)) {
      if (!isByteStream(value)) continue;
      const label = `state '${instance.stateId}' child '${key}' element ${index} output '${name}'`;
      try {
        term.outputs[name] = await materialize(value, instance.abort.signal, label);
      } catch (e) {
        const reason = e instanceof MaterializeError ? e.message : `${label}: ${(e as Error).message}`;
        return { outcome: "error", failure: { classification: "permanent", reason } };
      }
    }
    return term;
  }

  /**
   * Refuse a mount whose wiring cannot be made — through the seam a single mount's refusal takes
   * (`instance.blocked`, then a failed record a rule on the mount may answer), so a fan-out that
   * cannot be wired is handled by exactly the rules that handle any other entry that cannot be.
   */
  private blockMount(instance: Instance, key: string, decl: LoadedChild, reason: string): "started" {
    this.emit({ type: "instance.blocked", stateId: decl.state, childKey: key, parentInstanceId: instance.id, reason });
    instance.entered = key;
    if (this.asyncOf(instance, decl) !== true) instance.heldFor = key;
    const prior = instance.children.get(key);
    if (prior?.status === "running") prior.abort.abort();
    const record: ChildRecord = {
      instanceId: this.newInstanceId(),
      status: "done",
      outcome: "error",
      failure: { classification: "permanent", reason },
      abort: new AbortController(),
      promise: Promise.resolve(),
    };
    instance.children.set(key, record);
    if (!instance.justFinished.includes(key)) instance.justFinished.push(key);
    instance.unhandledFailures.add(key);
    instance.notify.signal();
    return "started";
  }

  /**
   * A stopped run's fan-out, continued: the elements it recorded — history read back, a live one
   * resumed — and the elements it never reached, entered fresh.
   *
   * How many there SHOULD be is re-read from the axes, which resolve against the loaded siblings
   * exactly as they did the first time — when an element is live, and when the parent still owes the
   * batch its answer and every recorded element succeeded, so a batch recorded only in part runs the
   * rest (an element recorded past the list's end stays one of it). Where that read cannot be made —
   * an axis reading a sibling that is itself still live — the recorded elements are taken as the
   * whole. Each recorded element is read under the state its own row names. A fan-out every element
   * of which has terminated is HISTORY, built without touching `justFinished`: a completion the
   * parent answered before the stop must not be answered again on load, or the mount's rules fire a
   * second time for the same batch (`unanswered` seeds the round it still owes, as for any child).
   */
  private async resumeFanOut(instance: Instance, key: string, loaded: readonly LoadedInstance[], abort: AbortController): Promise<void> {
    const decl = instance.def.children?.[key];
    if (decl === undefined || this.config.bundle.states[decl.state] === undefined) return;
    const occurrence = loaded[0]?.occurrence ?? 0;
    // A HOSTED fan-out's recorded elements are the host's mirrored rows (§6.3), and what became of
    // them is the host's to say — asked again with the rows, never re-made from the list.
    const hosted = this.hostedKindOf(decl, loaded.length);
    if (hosted !== undefined) {
      const isAsync = this.asyncOf(instance, decl) === true;
      if (!isAsync) instance.heldFor = key;
      // The list, re-read, travels beside the rows: a sequential batch stopped after its second
      // element never made its third, and the host can only make it from the element itself. Where
      // the list cannot be re-read now, the rows are the whole batch.
      const resolved = await this.resolveFanOut(instance, key, decl);
      const fresh = typeof resolved === "object" && "elements" in resolved ? resolved.elements : [];
      instance.children.set(key, this.hostFanOut(instance, key, decl, hosted, occurrence, fresh, loaded, isAsync));
      return;
    }
    const byElement = new Map<number, LoadedInstance>(loaded.map((element) => [element.element ?? 0, element]));
    const anyLive = loaded.some((element) => element.live);
    // A batch the parent has not answered yet, every recorded element of which SUCCEEDED, may be
    // short of its list: a sequential run cut between two elements, or a host that recorded some
    // elements itself and left the rest to run (an element adopted from elsewhere). Its list is
    // re-read too. A batch the parent answered is history as recorded, and one an element ended
    // badly is the end the sequence stopped at — neither is re-read.
    const owed = instance.justFinished.includes(key) && loaded.every((element) => element.outcome === "success");
    const resolved = anyLive || owed || byElement.size === 0 ? await this.resolveFanOut(instance, key, decl) : undefined;
    const fresh = resolved !== undefined && typeof resolved === "object" && "elements" in resolved ? resolved.elements : undefined;
    // Never fewer than were recorded: an element recorded past the list's end is still one of the batch.
    const count = Math.max(fresh?.length ?? 0, Math.max(-1, ...byElement.keys()) + 1);

    const elements: FanOutElement[] = [];
    for (let index = 0; index < count; index++) {
      const element = byElement.get(index);
      if (element !== undefined) elements.push({ loaded: element });
      else if (fresh?.[index] !== undefined) elements.push({ inputs: fresh[index]!.inputs! });
      // An element neither recorded nor resolvable now: the batch cannot be rebuilt as it was, and
      // the key is left absent so the spine re-enters the mount and resolves it afresh.
      else return;
    }
    if (!anyLive && elements.every((element) => element.loaded !== undefined)) {
      instance.children.set(key, await this.loadTerminatedFanOut(instance, key, decl, loaded, abort));
      return;
    }
    if (this.asyncOf(instance, decl) !== true) instance.heldFor = key;
    instance.children.set(key, this.runFanOut(instance, key, decl, occurrence, elements));
  }

  /**
   * Whether a mount is `async` — the literal flag, or a COMPUTED one resolved in this state's scope
   * (SPEC §5.3) at the moment the flag is read.
   *
   * An error is the caller's to act on where the mount is being ENTERED (an unresolvable flag is a
   * mount that cannot be entered as written); the other readers are re-reading a flag already acted
   * on, and take the conservative answer — sync — rather than failing a step that is not an entry.
   */
  private asyncOf(instance: Instance, decl: LoadedChild): boolean | { failure: Failure } {
    if (decl.asyncRef === undefined) return decl.async === true;
    const r = resolveRef(decl.asyncRef, this.scopeFor(instance), "json");
    if (isPending(r)) return { failure: { classification: "permanent", reason: `child '${decl.state}': its async flag reads a value that has not resolved` } };
    if (isResolveError(r)) return { failure: { classification: "permanent", reason: `child '${decl.state}': async: ${r.error}` } };
    if (typeof r.value !== "boolean") {
      return { failure: { classification: "permanent", reason: `child '${decl.state}': async resolved to ${describeValue(r.value)}, not a boolean` } };
    }
    return r.value;
  }

  /** A terminated fan-out of a stopped run, as the one record its parent reads — history, not work. */
  private async loadTerminatedFanOut(
    instance: Instance,
    key: string,
    decl: LoadedChild,
    loaded: readonly LoadedInstance[],
    abort: AbortController,
  ): Promise<ChildRecord> {
    const childDef = this.config.bundle.states[decl.state];
    // A HOSTED fan-out's history is the host's (§6.3): its mirrored rows hold no operation and no
    // children, so reading them back as instances would recompute every output as nothing. The host
    // is asked, with the rows, and answers from the runs it made for them.
    const hosted = this.hostedKindOf(decl, loaded.length);
    if (hosted !== undefined) {
      const host = this.config.fanOut;
      const answer: FanOutOutcome =
        host === undefined
          ? { outcome: "error", failure: { classification: "permanent", reason: `child '${key}' is each: "${hosted}", and this engine has no host to answer for its elements` } }
          : await host(this.fanOutRequest(instance, key, decl, hosted, loaded[0]?.occurrence ?? 0, [], loaded, this.asyncOf(instance, decl) === true, abort.signal));
      // History is read, never kept: a host that answers "continue" for recorded rows is wrong.
      const term: FanOutEnded =
        answer.outcome === "continue"
          ? { outcome: "error", failure: { classification: "permanent", reason: `child '${key}': the host answered "continue" for a recorded fan-out, which is continued from its rows` } }
          : answer;
      if (hosted === "split" && term.outcome === "success") instance.endedBySplit = true;
      return {
        instanceId: this.newInstanceId(),
        status: "done",
        outcome: term.outcome,
        ...(term.outputs !== undefined ? { outputs: term.outputs } : {}),
        ...(term.failure !== undefined ? { failure: term.failure } : {}),
        abort: new AbortController(),
        promise: Promise.resolve(),
      };
    }
    const terms: TerminationRecord[] = [];
    if (childDef !== undefined) {
      for (const element of [...loaded].sort((a, b) => (a.element ?? 0) - (b.element ?? 0))) {
        // Under the state the element's row names, as a single child is read (`loadTerminated`):
        // a host may load one element of a batch under a stand-in of its own.
        const elementDef = this.config.bundle.states[element.stateId] ?? childDef;
        terms.push(termOf(await this.loadTerminated(element, elementDef, abort, instance)));
      }
    }
    const term = settleBatch(key, decl, childDef, terms);
    return {
      instanceId: this.newInstanceId(),
      status: "done",
      outcome: term.outcome,
      ...(term.outputs !== undefined ? { outputs: term.outputs } : {}),
      ...(term.failure !== undefined ? { failure: term.failure } : {}),
      abort: new AbortController(),
      promise: Promise.resolve(),
    };
  }

  /**
   * Wait for anything this instance is waiting ON — a child completing, or a deferred call settling.
   *
   * The two are one wait because they wake the same way (`notify`) and mean the same thing to the
   * loop: something has happened, run another evaluation round. Returns false when there is nothing
   * to wait for, which the caller must treat as a fault rather than as a wait of zero length —
   * looping on it would spin.
   */
  private async waitForProgress(instance: Instance): Promise<boolean> {
    // Both checks are synchronous and nothing is awaited between them and `wait()`, so a call that
    // settles "just now" cannot signal into the gap and be missed.
    if (!this.hasRunningChildren(instance) && this.deferredFor(instance).length === 0) return false;
    // …and a wake that landed while the round was still evaluating is not waited for again.
    if (this.missedWake(instance)) return true;
    await instance.notify.wait();
    return true;
  }

  /** Whether this instance was signalled after its latest round started (`Instance.roundMark`). */
  private missedWake(instance: Instance): boolean {
    return instance.roundMark !== undefined && instance.notify.count !== instance.roundMark;
  }

  /** Wait for any child completion signal. Returns false immediately when nothing is running. */
  private async waitForAnyChild(instance: Instance): Promise<boolean> {
    if (!this.hasRunningChildren(instance)) return false;
    const wait = instance.notify.wait();
    await wait;
    return true;
  }

  private hasRunningChildren(instance: Instance): boolean {
    for (const rec of instance.children.values()) if (rec.status === "running") return true;
    return false;
  }

  /**
   * Enter the children ATTACHED to this instance (`LoadedState.attached`, SPEC §5.5) — as it starts,
   * before its operation, so they run beside all of its work. Each is an async mount entered as any
   * is; it moves no cursor, and the instance ends when it and the rest of its work have — an opened
   * canvas is there until its drawing closes. One already there (a load that rebuilt it) is left.
   */
  private async enterAttached(instance: Instance): Promise<Failure | undefined> {
    for (const key of instance.def.attached ?? []) {
      if (instance.children.has(key)) continue;
      const entered = instance.entered;
      const held = instance.heldFor;
      const result = await this.enterChild(instance, key);
      instance.entered = entered;
      instance.heldFor = held;
      if (typeof result === "object") return result.failure;
    }
    return undefined;
  }

  private async cancelRunningChildren(instance: Instance): Promise<void> {
    const running: Promise<void>[] = [];
    for (const rec of instance.children.values()) {
      if (rec.status === "running") {
        rec.abort.abort();
        running.push(rec.promise);
      }
    }
    await Promise.allSettled(running);
  }

  // --- termination ----------------------------------------------------------

  /**
   * Terminate successfully, having first run any call embedded in an OUTPUT binding.
   *
   * A derived output resolves at termination (SPEC §3.7) and `finish` is synchronous, so a call in
   * one has to be run before it — the same "engine produces, resolution reads" division the
   * operation's own inputs follow, applied at the other place bindings resolve.
   */
  private async finishSuccess(instance: Instance): Promise<TerminationRecord> {
    const failure = await this.runEmbeddedOps(instance, instance.def.outputs ?? {});
    if (failure !== undefined) return { outcome: "error", failure };
    return this.finish(instance, "success");
  }

  private finish(instance: Instance, outcome: TerminationOutcome, failure?: Failure): TerminationRecord {
    if (outcome !== "success") {
      return { outcome, failure };
    }
    // Resolve declared outputs (SPEC §3.7: resolved when the state terminates). An output with a
    // BINDING is derived from it (what `from` used to express); one without is produced by the
    // operation and already accumulated.
    const scope = this.scopeFor(instance);
    const outputs: Record<string, ResolvedValue> = {};
    for (const [name, slot] of Object.entries(instance.def.outputs ?? {})) {
      const meta = instance.def.slotMeta?.[`outputs.${name}`];
      let value: ResolvedValue | undefined;
      // Why a bound output produced nothing, when resolution actually FAILED. Kept rather than
      // discarded: reporting "was not produced" for a binding that named a child which never ran
      // launders the real cause, and §7.3's rule is that a failure carries the underlying one. A
      // `default`/`optional` slot still absorbs it — the reason is only surfaced where the state
      // would otherwise fail anyway.
      let reason: string | undefined;
      if (slot.binding !== undefined) {
        const r = resolveRef(slot.binding, scope, slot.kind);
        // A canceled async child resolves to nothing rather than blocking termination.
        if (isPending(r)) value = undefined;
        else if (isResolveError(r)) reason = r.error;
        else value = r.value;
      } else {
        value = instance.outputs[name];
      }
      if (value === undefined) value = meta?.default;
      // A COMPUTED default (SPEC §5.3), resolved now — at termination, in this state's scope.
      if (value === undefined && meta?.defaultRef !== undefined) {
        const r = resolveRef(meta.defaultRef, scope, slot.kind);
        if (isResolveError(r)) reason ??= `default: ${r.error}`;
        else if (!isPending(r)) value = r.value;
      }
      if (value === undefined) {
        if (meta?.optional !== true) {
          return {
            outcome: "error",
            failure: {
              classification: "permanent",
              reason: reason !== undefined ? `output '${name}': ${reason}` : `required output '${name}' was not produced`,
            },
          };
        }
        continue;
      }
      // An artifact-typed output carries CONTENT; registering it is what turns that content into a
      // referenceable artifact. `acceptOpOutputs` did this on the way in, which only ever covered an
      // output the operation filled DIRECTLY — so an output that reaches the same value through a
      // binding got a raw string where a produced one got a ref. Now every output binds, so the
      // registration belongs here, where all of them pass.
      if (isArtifactSlot(slot) && typeof value === "string") {
        outputs[name] = this.registerArtifact(instance, name, slot, value);
        continue;
      }
      const err = this.validateSlotValue(name, slot, value);
      if (err) return { outcome: "error", failure: { classification: "permanent", reason: err } };
      outputs[name] = value;
    }
    return { outcome: "success", outputs };
  }

  // --- variables (SPEC §4.8) -------------------------------------------------

  /**
   * The run's VARIABLES: every scope object and every heap object a variable holds (`vars.ts`). One
   * per engine, because a run is one heap — a variable's object is shared by reference across every
   * instance that reaches it, for the length of the run.
   */
  private readonly varSpace: VarSpace;
  /** Code segments running now, anywhere in the run — a host's write waits for none to be. */
  private activeSegments = 0;
  /**
   * What each ended segment wrote, until its `operation.completed` (or `.failed`) journals it — by
   * `<instanceId>\0<call index>`. Journaled WITH the completion, never before, so a crash between the
   * two leaves no write of a segment that did not finish.
   */
  private readonly segmentStash = new Map<string, { writes: VarWrite[]; by: string }>();
  /** Host writes that arrived while code was running, applied in arrival order once none is. */
  private readonly pendingHostWrites: Array<() => void> = [];
  /** Set while a host's write is being applied: the keys it assigned. */
  private hostAssigning: Set<string> | undefined;
  /** Who waits on each variable's next change — `on_event('var.changed', { var })` calls, by key. */
  private readonly varWaiters = new Map<string, Set<(change: { key: string; version: number; by: string }) => void>>();

  // --- drawings: a `.tsx` script's `renderUI(<…/>)` (SCRIPTS.md §19) --------------------------------

  /** The drawings open now, by id. */
  private readonly uiDrawings = new Map<string, LiveDrawing>();
  /** Drawings a loaded run owes again — drawn as each owner is rebuilt (`WorkflowRunOptions.drawings`). */
  private pendingDrawings: JournaledDrawing[] = [];
  /** Whoever waits for a drawing to close — `untilClosed()`. Each checks for itself. */
  private readonly closeWaiters = new Set<() => void>();
  private redrawQueued = false;

  /**
   * The drawings open now (SCRIPTS.md §19): each one's id, the instance whose scope it reads, and its
   * element as last drawn. What a host shows a person who opens the run while it waits.
   */
  openDrawings(): Array<{ drawingId: string; instanceId: string; stateId: string; element: JsonValue }> {
    return [...this.uiDrawings.values()].map((d) => ({ drawingId: d.drawingId, instanceId: d.owner.id, stateId: d.owner.stateId, element: d.element }));
  }

  /**
   * The person CLOSED a drawing (SCRIPTS.md §19): it is journaled `ui.closed`, never redrawn again,
   * and an `untilClosed()` waiting for it — or for every drawing — goes on. `false` for a drawing
   * that is not open.
   */
  closeDrawing(drawingId: string): boolean {
    const drawing = this.uiDrawings.get(drawingId);
    if (drawing === undefined) return false;
    this.uiDrawings.delete(drawingId);
    this.emit({ type: "ui.closed", instanceId: drawing.owner.id, stateId: drawing.owner.stateId, drawingId });
    this.wakeClosed();
    return true;
  }

  private wakeClosed(): void {
    for (const wake of [...this.closeWaiters]) wake();
  }

  /** The instance whose scope an element reads: the nearest enclosing instance of the script's root state. */
  private drawingOwner(instance: Instance, scopeState: string): Instance {
    for (let at: Instance | undefined = instance; at !== undefined; at = at.parent) if (at.stateId === scopeState) return at;
    throw new Error(`renderUI(<…/>): no instance of '${scopeState}' encloses '${instance.stateId}' — an element reads the scope of the script that draws it`);
  }

  /**
   * Evaluate a drawing's element over its owner's scope, with what it reads recorded — and ONLY into
   * the drawing: a segment running beside it is not charged with reads it did not make.
   */
  private evaluateDrawing(drawing: Pick<LiveDrawing, "owner" | "fn" | "captured" | "elementId">): { element: JsonValue; reads: Map<string, number> } {
    const scope = drawing.owner.scope;
    const reads = new Map<string, number>();
    const outer = scope.recorder;
    scope.recorder = reads;
    let element: unknown;
    try {
      element = drawing.fn(scope.proxy as Record<string, unknown>, drawing.captured as Record<string, unknown>);
    } finally {
      scope.recorder = outer;
    }
    const json = jsonProjection(element);
    if (json === undefined) throw new Error(`the element '${drawing.elementId}' has no wire form — every prop it is drawn with must be JSON (a handler aside)`);
    return { element: json, reads };
  }

  /** The `$var` props of an element, bound: each name's declaration from the owner, at its version now. */
  private drawingVars(drawing: Pick<LiveDrawing, "owner" | "element">): Record<string, { key: string; version: number; address: string; instanceId: string }> | undefined {
    const out: Record<string, { key: string; version: number; address: string; instanceId: string }> = {};
    const vars = this.varsOf(drawing.owner.id);
    for (const name of elementVars(drawing.element)) {
      const found = vars?.binding(name);
      if (found !== undefined) out[name] = found;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** `renderUI(<…/>)`: draw an element now, from the instance making the call. */
  private drawElement(instance: Instance, fn: ElementFunction, elementId: string, captured: Record<string, unknown>, scopeState: string, config: Record<string, unknown> | undefined): string {
    const owner = this.drawingOwner(instance, scopeState);
    const capturedJson = jsonProjection(captured);
    if (capturedJson === undefined || capturedJson === null || typeof capturedJson !== "object" || Array.isArray(capturedJson)) {
      throw new Error(`the element '${elementId}' closes over a value with no wire form — what an element reads that is no variable is journaled with it, so it must be JSON`);
    }
    const present = config !== undefined ? (jsonProjection(config) as Record<string, JsonValue> | undefined) : undefined;
    const base = { owner, fn, captured: capturedJson as Record<string, JsonValue>, elementId };
    const { element, reads } = this.evaluateDrawing(base);
    const drawing: LiveDrawing = { ...base, drawingId: `drawing-${this.newInstanceId()}`, element, reads, dirty: false, ...(present !== undefined ? { present } : {}) };
    this.uiDrawings.set(drawing.drawingId, drawing);
    this.emitDrawn(drawing, false);
    return drawing.drawingId;
  }

  private emitDrawn(drawing: LiveDrawing, restored: boolean): void {
    const vars = this.drawingVars(drawing);
    this.emit({
      type: "ui.drawn",
      instanceId: drawing.owner.id,
      stateId: drawing.owner.stateId,
      drawingId: drawing.drawingId,
      elementId: drawing.elementId,
      source: { stateId: drawing.owner.stateId },
      ...(Object.keys(drawing.captured).length > 0 ? { captured: drawing.captured } : {}),
      element: drawing.element,
      reads: [...drawing.reads].map(([key, version]) => ({ key, version })),
      ...(vars !== undefined ? { vars } : {}),
      ...(drawing.present !== undefined ? { present: drawing.present } : {}),
      ...(restored ? { restored: true as const } : {}),
    });
  }

  /** Variables changed: every drawing that read one is evaluated again, once, after the writes settle. */
  private redrawReading(keys: readonly string[]): void {
    for (const drawing of this.uiDrawings.values()) if (keys.some((key) => drawing.reads.has(key))) drawing.dirty = true;
    if (this.redrawQueued || ![...this.uiDrawings.values()].some((d) => d.dirty)) return;
    this.redrawQueued = true;
    queueMicrotask(() => {
      this.redrawQueued = false;
      for (const drawing of [...this.uiDrawings.values()]) {
        if (!drawing.dirty || this.uiDrawings.get(drawing.drawingId) !== drawing) continue;
        drawing.dirty = false;
        let next: { element: JsonValue; reads: Map<string, number> };
        try {
          next = this.evaluateDrawing(drawing);
        } catch {
          // An element that cannot be drawn from what the variables became keeps its last drawing.
          continue;
        }
        drawing.reads = next.reads;
        if (JSON.stringify(next.element) === JSON.stringify(drawing.element)) continue;
        drawing.element = next.element;
        const vars = this.drawingVars(drawing);
        this.emit({
          type: "ui.redrawn",
          instanceId: drawing.owner.id,
          stateId: drawing.owner.stateId,
          drawingId: drawing.drawingId,
          element: drawing.element,
          reads: [...drawing.reads].map(([key, version]) => ({ key, version })),
          ...(vars !== undefined ? { vars } : {}),
        });
      }
    });
  }

  /**
   * Draw again what a stopped run had drawn from this instance's scope: the element's function read
   * off the state's own code — every segment of a `.tsx` script carries all of them — and evaluated
   * over the variables just restored.
   */
  private async restoreDrawings(instance: Instance): Promise<void> {
    if (this.pendingDrawings.length === 0) return;
    const mine = this.pendingDrawings.filter((d) => d.instanceId === instance.id);
    if (mine.length === 0) return;
    this.pendingDrawings = this.pendingDrawings.filter((d) => d.instanceId !== instance.id);
    const code = scriptCodeOf(this.config.bundle.states[mine[0]!.source.stateId] ?? instance.def);
    if (code === undefined) return;
    for (const journaled of mine) {
      try {
        const fn = await this.segments.loadElement(code.code, code.file, journaled.elementId);
        const base = { owner: instance, fn, captured: journaled.captured, elementId: journaled.elementId };
        const { element, reads } = this.evaluateDrawing(base);
        const drawing: LiveDrawing = { ...base, drawingId: journaled.drawingId, element, reads, dirty: false, ...(journaled.present !== undefined ? { present: journaled.present } : {}) };
        this.uiDrawings.set(drawing.drawingId, drawing);
        this.emitDrawn(drawing, true);
      } catch {
        // A drawing that cannot be made again is not open: nothing could redraw it, or close it.
      }
    }
  }

  /**
   * `untilClosed()`: settles once the drawing — or, named none, every drawing the run has open — is
   * closed, or no longer exists (its instance ended). Aborted with the instance waiting.
   */
  private waitClosed(instance: Instance, drawingId: string | undefined): Promise<void> {
    const open = (): boolean => (drawingId !== undefined ? this.uiDrawings.has(drawingId) : this.uiDrawings.size > 0);
    if (!open()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const signal = instance.abort.signal;
      const done = (): void => {
        this.closeWaiters.delete(check);
        signal.removeEventListener("abort", onAbort);
      };
      const check = (): void => {
        if (open()) return;
        done();
        resolve();
      };
      const onAbort = (): void => {
        done();
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      this.closeWaiters.add(check);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  private writesSinceSnapshot = 0;

  /**
   * A LIVE instance's variables, for the host (SPEC §4.8): by its address — an `InstanceAddress`, or
   * the path `addressPath` spells (`"/"` for the root, `"review/critique:1"`). `undefined` when no
   * live instance is at that address: a terminated instance's variables are history.
   */
  vars(address: InstanceAddress | string): InstanceVars | undefined {
    const path = typeof address === "string" ? address : addressPath(address);
    const instance = [...this.liveInstances.values()].find((at) => at.scope.address === path);
    if (instance === undefined) return undefined;
    const scope = instance.scope;
    return {
      address: path,
      names: () => scope.visible(),
      read: (name) => scope.peek(name),
      binding: (name) => {
        const found = scope.lookup(name);
        if (found === undefined) return undefined;
        return { key: found.decl.key, version: this.varSpace.versionOf(found.decl.key), address: found.scope.address, instanceId: found.scope.instanceId };
      },
      write: (name, value, by = "external") =>
        new Promise((resolve) => {
          const apply = (): void => {
            resolve(this.liveInstances.get(instance.id) === instance ? this.hostWrite(scope, name, value, by) : { error: `the instance at '${path}' has terminated` });
          };
          // BETWEEN segments: a write landing inside running code would be seen by half of it.
          if (this.codeInFlight()) this.pendingHostWrites.push(apply);
          else apply();
        }),
    };
  }

  /**
   * {@link vars} by the LIVE instance's durable id — what a host function is told it was called by
   * (`ExecServices.scope.instanceId`), so a UI host can bind a drawing's `$var` props (SPEC §8.3).
   */
  varsOf(instanceId: string): InstanceVars | undefined {
    const instance = this.liveInstances.get(instanceId);
    return instance === undefined ? undefined : this.vars(instance.scope.address);
  }

  /** Whether code is running, or a segment's writes are not journaled yet — either way, a host waits. */
  private codeInFlight(): boolean {
    return this.activeSegments > 0 || this.segmentStash.size > 0;
  }

  /** Apply the host writes that waited, once no code is in flight. */
  private drainHostWrites(): void {
    while (!this.codeInFlight() && this.pendingHostWrites.length > 0) this.pendingHostWrites.shift()!();
  }

  /**
   * A child SUCCEEDED, and its mount assigns outputs to variables (`LoadedChild.assigns`, SPEC §5.5):
   * each a write of the variable the name resolves to from the parent, with the child's address as
   * `by`, made between segments like any write from outside code — unless following the output as it
   * resolved (SPEC §4.3) already wrote this very value. A write that cannot be made is the child's
   * failure, named — the value it produced has nowhere to go.
   */
  private async assignOutputs(instance: Instance, key: string, outputs: Record<string, ResolvedValue>): Promise<Failure | undefined> {
    const assigns = instance.def.children?.[key]?.assigns;
    if (assigns === undefined || assigns.length === 0) return undefined;
    const by = addressPath([...instance.address, { childKey: key, occurrence: Math.max(0, (instance.entries.get(key) ?? 1) - 1) }]);
    const followed = instance.children.get(key)?.followed;
    for (const assign of assigns) {
      const output: unknown = outputs[assign.output];
      if (followed !== undefined && followed.get(assignTarget(assign)) === canonicalOrUndefined(output)) continue;
      const written = await this.writeAssigned(instance.scope, assign, output, by, false);
      if ("error" in written) return { classification: "permanent", reason: `output '${assign.output}' of '${key}' could not be assigned to '${[assign.var, ...(assign.path ?? [])].join(".")}': ${written.error}` };
    }
    return undefined;
  }

  /**
   * One output written to the variable an assign names, from `scope` — between segments, like any
   * write from outside code. A FIELD inside the variable (a canvas variable inside a group) is one
   * write of the variable: the object is copied with the field set, and the copy assigned.
   */
  private writeAssigned(scope: VarScope, assign: ChildAssign, output: unknown, by: string, overConst: boolean): Promise<{ key: string; version: number } | { error: string }> {
    return new Promise((resolve) => {
      const apply = (): void => {
        let value = output;
        if (assign.path !== undefined && assign.path.length > 0) {
          const set = (at: unknown, steps: readonly string[]): unknown => {
            const base = at !== null && typeof at === "object" && !Array.isArray(at) ? (at as Record<string, unknown>) : {};
            return { ...base, [steps[0]!]: steps.length === 1 ? output : set(base[steps[0]!], steps.slice(1)) };
          };
          try {
            value = set(scope.read(assign.var), assign.path);
          } catch (e) {
            resolve({ error: (e as Error).message });
            return;
          }
        }
        resolve(this.hostWrite(scope, assign.var, value, by, overConst));
      };
      if (this.codeInFlight()) this.pendingHostWrites.push(apply);
      else apply();
    });
  }

  // --- outputs that resolve before the state ends (SPEC §4.3) ------------------------------------------

  /**
   * The live instances whose outputs something takes AS THEY RESOLVE: their mount's `assigns` (a canvas
   * edge from a workflow node into a variable), or their attached child's (`attachedAssigns`, a backed
   * canvas's nodes named like the workflow's outputs).
   */
  private readonly outputFollowers = new Set<Instance>();
  private followQueued = false;

  /** Whether anything takes this instance's outputs as they resolve. */
  private followsOutputs(instance: Instance): boolean {
    if ((instance.def.attachedAssigns?.length ?? 0) > 0) return true;
    const key = instance.childKey;
    return key !== undefined && instance.parent !== undefined && (instance.parent.def.children?.[key]?.assigns?.length ?? 0) > 0;
  }

  /** Before an instance's loop waits: its outputs as they stand, handed on — never awaited by the loop. */
  private followOutputsBeforeWait(instance: Instance): void {
    if (this.outputFollowers.has(instance)) void this.followOutputs(instance);
  }

  /** After a write anywhere — which may move an output's binding — every followed instance is looked at again. */
  private queueOutputFollow(): void {
    if (this.outputFollowers.size === 0 || this.followQueued) return;
    this.followQueued = true;
    queueMicrotask(() => {
      this.followQueued = false;
      for (const instance of [...this.outputFollowers]) void this.followOutputs(instance);
    });
  }

  /** Hand on the outputs an instance has now — one pass at a time per instance, a request meanwhile making one more. */
  private async followOutputs(instance: Instance): Promise<void> {
    if (instance.following === true) {
      instance.followAgain = true;
      return;
    }
    instance.following = true;
    try {
      do {
        instance.followAgain = false;
        await this.followOnce(instance);
        // A request that came while this pass awaited a write asks for one more.
      } while ((instance.followAgain as boolean | undefined) === true && this.outputFollowers.has(instance));
    } catch {
      // Following is a courtesy to whoever shows the outputs; the state's own end still resolves them.
    } finally {
      instance.following = false;
    }
  }

  private async followOnce(instance: Instance): Promise<void> {
    if (!this.outputFollowers.has(instance)) return;
    const outputs = this.outputsSoFar(instance);
    if (Object.keys(outputs).length === 0) return;
    const by = addressPath(instance.address);
    // Its mount's assigns, into its parent's scope — while this instance is the mount's live record.
    const parent = instance.parent;
    const key = instance.childKey;
    const mountAssigns = parent !== undefined && key !== undefined ? parent.def.children?.[key]?.assigns : undefined;
    const record = parent !== undefined && key !== undefined ? parent.children.get(key) : undefined;
    if (mountAssigns !== undefined && record !== undefined && record.instanceId === instance.id && record.status === "running") {
      await this.assignFollowed(parent!.scope, mountAssigns, outputs, (record.followed ??= new Map()), by, false);
    }
    // Its attached child's, into the attached child's scope — a `const` there is written too.
    const attachedAssigns = instance.def.attachedAssigns;
    const attachedRecord = attachedAssigns !== undefined ? instance.children.get(ATTACHED_CHILD) : undefined;
    const attached = attachedRecord?.status === "running" ? this.liveInstances.get(attachedRecord.instanceId) : undefined;
    if (attachedAssigns !== undefined && attached !== undefined) {
      await this.assignFollowed(attached.scope, attachedAssigns, outputs, (instance.followedAttach ??= new Map()), by, true);
    }
  }

  /**
   * The outputs an instance HAS now (SPEC §4.3): each bound one whose binding resolves — not pending,
   * not an error — and each its operation has produced, that fits its slot. Never a default, which is
   * what a slot ends with only when nothing produced it; never an artifact, which is registered once,
   * at the end; never a binding that has to run a call first.
   */
  private outputsSoFar(instance: Instance): Record<string, ResolvedValue> {
    const outputs: Record<string, ResolvedValue> = {};
    let scope: ResolutionScope | undefined;
    for (const [name, slot] of Object.entries(instance.def.outputs ?? {})) {
      if (isArtifactSlot(slot)) continue;
      let value: ResolvedValue | undefined;
      if (slot.binding !== undefined) {
        scope ??= this.scopeFor(instance);
        let r: Resolved;
        try {
          r = resolveRef(slot.binding, scope, slot.kind);
        } catch {
          continue;
        }
        if (isPending(r) || isResolveError(r)) continue;
        value = r.value;
      } else {
        value = instance.outputs[name];
      }
      if (value === undefined || isByteStream(value) || this.validateSlotValue(name, slot, value)) continue;
      outputs[name] = value;
    }
    return outputs;
  }

  /** Write each assigned output whose value is not the one last written there — the target's own value counting, the first time. */
  private async assignFollowed(
    scope: VarScope,
    assigns: readonly ChildAssign[],
    outputs: Record<string, ResolvedValue>,
    followed: Map<string, string>,
    by: string,
    overConst: boolean,
  ): Promise<void> {
    for (const assign of assigns) {
      if (!(assign.output in outputs)) continue;
      const value = outputs[assign.output];
      const now = canonicalOrUndefined(value);
      if (now === undefined) continue;
      const target = assignTarget(assign);
      const last = followed.get(target);
      if (last === now || last === REFUSED + now) continue;
      // The first time, the target may hold it already — a resumed run's journaled value, or a default
      // that happens to match: nothing to write.
      if (last === undefined) {
        let held: unknown;
        try {
          held = (assign.path ?? []).reduce<unknown>((at, step) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[step] : undefined), scope.read(assign.var));
        } catch {
          held = undefined;
        }
        if (canonicalOrUndefined(held as ResolvedValue) === now) {
          followed.set(target, now);
          continue;
        }
      }
      // Tried once per value. One that cannot go is marked REFUSED, so it is not tried again mid-run —
      // and so the child's success, which compares against the value itself, tries it and says why.
      followed.set(target, now);
      const written = await this.writeAssigned(scope, assign, value, by, overConst);
      if ("error" in written && followed.get(target) === now) followed.set(target, REFUSED + now);
    }
  }

  /** One host write: assigned where the name is declared, journaled as `var.written`, announced. */
  private hostWrite(scope: VarScope, name: string, value: unknown, by: string, overConst = false): { key: string; version: number } | { error: string } {
    const assigned = new Set<string>();
    this.hostAssigning = assigned;
    let key: string;
    try {
      key = scope.assign(name, value, { overConst }).key;
    } catch (e) {
      return { error: (e as Error).message };
    } finally {
      this.hostAssigning = undefined;
    }
    this.journalWrites(this.collectWrites(assigned), by);
    return { key, version: this.varSpace.versionOf(key) };
  }

  /**
   * An instance's scope object, made with it. Its prototype is the scope of the instance enclosing it
   * IN THE SAME WORKFLOW — the parent, when this state's id is a path under the parent's and it was
   * not called (SPEC §4.8). Anything else starts a chain: a library state mounted from elsewhere, a
   * state a script called, a newer version of the root.
   */
  private newScope(def: LoadedState, parent: Instance | undefined, step: InstanceAddressStep | undefined, instanceId: string, stateId: string, calledAt?: string): VarScope {
    const address = parent === undefined || step === undefined ? ROOT_ADDRESS : parent.scope.address === ROOT_ADDRESS ? addressPath([step]) : `${parent.scope.address}/${addressPath([step])}`;
    const mount = step !== undefined ? parent?.def.children?.[step.childKey] : undefined;
    const called = calledAt !== undefined || mount?.called === true;
    // A mount may say it is part of the parent's definition whatever the ids say (`encloses`: a
    // canvas's inline nodes, the canvas a backing workflow carries — SPEC §5.5).
    const encloses = parent !== undefined && !called && (mount?.encloses === true || isEnclosedBy(sourceStateId(def.id), sourceStateId(parent.def.id)));
    return this.varSpace.scope(address, encloses ? parent.scope : undefined, instanceId, stateId);
  }

  /**
   * DECLARE the instance's variables (SPEC §4.8), in the order written: each initial value evaluated
   * in the state's own scope — so it may read the inputs and the variables above it — checked against
   * its schema, and journaled as `var.declared`. Names a load restored are skipped. A value that
   * cannot be made, or does not fit, is the instance's failure, as a computed default's is.
   */
  private declareVars(instance: Instance, restored: readonly string[] = []): Failure | undefined {
    const decls = instance.def.vars;
    if (decls === undefined) return undefined;
    const scope = instance.scope;
    for (const [name, decl] of Object.entries(decls)) {
      if (restored.includes(name) || scope.own.has(name)) continue;
      const external = this.varSpace.isExternal(scope);
      let value: unknown;
      const stored = external ? this.config.vars?.store?.read(name) : undefined;
      if (stored !== undefined) value = stored;
      else if (decl.init !== undefined) {
        const r = this.recordingReads(scope, new Map(), () => resolveRef(decl.init!, this.scopeFor(instance), "json"));
        if (isPending(r)) return { classification: "permanent", reason: `variable '${name}': its initial value reads a value that has not settled` };
        if (isResolveError(r)) return { classification: "permanent", reason: `variable '${name}': default: ${r.error}` };
        // A LITERAL default is the definition's own object: each declaration gets a copy, or every
        // instance — and the bundle — would share one heap object and see each other's mutations.
        value = "json" in decl.init && r.value !== null && typeof r.value === "object" ? structuredClone(r.value) : r.value;
      }
      let key: string;
      try {
        const options = { ...(decl.schema !== undefined ? { schema: decl.schema } : {}), const: decl.const === true };
        key = this.varSpace.declare(scope, name, options, value).key;
      } catch (e) {
        return { classification: "permanent", reason: (e as Error).message };
      }
      const [own, ...others] = this.collectWrites([], [key]);
      this.emit({
        type: "var.declared",
        instanceId: instance.id,
        stateId: instance.stateId,
        key,
        scope: scope.id,
        name,
        ...(decl.schema !== undefined ? { schema: decl.schema } : {}),
        ...(decl.const === true ? { const: true as const } : {}),
        ...(external ? {} : { initial: this.varSpace.encode(value) }),
        version: this.varSpace.versionOf(key),
        ...(own?.objects !== undefined ? { objects: own.objects } : {}),
      });
      if (others.length > 0) this.journalWrites(others, scope.address);
    }
    return undefined;
  }

  /** Why `value` does not fit `schema` — checked on its JSON reading; a value with none (a Map, a cycle) the schema cannot speak to. */
  private checkVarValue(schema: JsonSchema, value: unknown): string | undefined {
    const json = jsonProjection(value);
    if (json === undefined || Object.keys(schema).length === 0) return undefined;
    const res = this.validator.validateValue(schema, json);
    return res.ok ? undefined : `does not fit its schema: ${res.errors ?? "invalid"}`;
  }

  /** An assignment was made through `asking`'s scope object — whose write it is decides when it is journaled. */
  private varAssigned(asking: VarScope, key: string): void {
    if (this.hostAssigning !== undefined) this.hostAssigning.add(key);
    else if (asking.segment !== undefined) asking.segment.add(key);
    // Outside any segment — code that kept the scope past the segment it was handed to, a timer or a
    // callback — the write is journaled at once, as its own record.
    else this.journalWrites(this.collectWrites([key]), asking.address);
  }

  /**
   * What changed in the heap since the last journaled record, as one write per variable: the keys
   * `assigned` names, plus every key whose value reaches an object that changed — a mutation is a
   * write (its version moves on). Each changed object is carried ONCE, on the write of a variable that
   * reaches it (a scope's own record on one of its variables). `declared` keys are carried first and
   * not counted as written. A root variable a `VarStore` keeps is handed to the store here.
   */
  private collectWrites(assigned: Iterable<string>, declared: readonly string[] = []): VarWrite[] {
    const { objects, reach, reaching } = this.varSpace.flush();
    const wrote = new Set(assigned);
    const keys = new Set<string>([...declared, ...wrote]);
    // Every key that reaches a changed object — the heap keeps which, so none is walked to find out.
    for (const key of reaching) {
      if (keys.has(key) || this.varSpace.ownerOf(key) === undefined) continue;
      keys.add(key);
      this.varSpace.bump(key);
    }
    const order = [...keys];
    const carried = new Map<string, HeapObjects>();
    for (const [id, record] of objects) {
      const target =
        ("scope" in record ? order.find((key) => this.varSpace.ownerOf(key)?.scope.id === id) : order.find((key) => reach.get(key)?.has(id))) ?? order[0];
      if (target === undefined) continue;
      let bag = carried.get(target);
      if (bag === undefined) carried.set(target, (bag = {}));
      bag[id] = record;
    }
    const store = this.config.vars?.store;
    return order.map((key) => {
      const owner = this.varSpace.ownerOf(key);
      const version = this.varSpace.versionOf(key);
      if (store !== undefined && owner !== undefined && this.varSpace.isExternal(owner.scope) && !declared.includes(key)) {
        store.write(owner.name, owner.scope.target[owner.name], version);
      }
      const bag = carried.get(key);
      return { key, version, ...(bag !== undefined ? { objects: bag } : {}) };
    });
  }

  /** Writes made outside a segment, journaled as `var.written` each and announced. */
  private journalWrites(writes: readonly VarWrite[], by: string): void {
    for (const write of writes) {
      const owner = this.varSpace.ownerOf(write.key);
      this.emit({
        type: "var.written",
        instanceId: owner?.scope.instanceId ?? "",
        stateId: owner?.scope.stateId ?? "",
        key: write.key,
        version: write.version,
        ...(write.objects !== undefined ? { objects: write.objects } : {}),
        by,
      });
    }
    this.announce(writes, by);
  }

  /**
   * Tell the run a variable CHANGED — after its write is journaled: `var.changed` for each, every
   * `on_event('var.changed', …)` waiting on it woken, and a `heap.snapshot` when enough have passed.
   */
  private announce(writes: readonly VarWrite[], by: string): void {
    for (const write of writes) {
      const owner = this.varSpace.ownerOf(write.key);
      const change = { key: write.key, version: write.version, by };
      this.emit({ type: "var.changed", instanceId: owner?.scope.instanceId ?? "", stateId: owner?.scope.stateId ?? "", ...change });
      for (const wake of [...(this.varWaiters.get(write.key) ?? [])]) wake(change);
    }
    if (this.uiDrawings.size > 0) this.redrawReading(writes.map((w) => w.key));
    // A write may move an output's binding: whoever follows one sees it move (SPEC §4.3).
    this.queueOutputFollow();
    const every = this.config.vars?.snapshotEvery ?? 64;
    this.writesSinceSnapshot += writes.length;
    if (every > 0 && this.writesSinceSnapshot >= every) {
      this.writesSinceSnapshot = 0;
      this.emit({ type: "heap.snapshot", ...this.varSpace.snapshot() });
    }
  }

  /** Run `fn` with the reads made through `scope` recorded into `into` — and into whatever was recording already. */
  private recordingReads<T>(scope: VarScope, into: Map<string, number>, fn: () => T): T {
    const outer = scope.recorder;
    scope.recorder = into;
    try {
      return fn();
    } finally {
      scope.recorder = outer;
      if (outer !== undefined) for (const [key, version] of into) outer.set(key, version);
    }
  }

  /** The reads call `index` of the instance's operation has made so far — made on first ask. */
  private callReadsOf(instance: Instance, index: number | undefined): Map<string, number> {
    instance.callReads ??= new Map();
    let reads = instance.callReads.get(index ?? -1);
    if (reads === undefined) instance.callReads.set(index ?? -1, (reads = new Map()));
    return reads;
  }

  /**
   * Run one code SEGMENT (SPEC §4.8) — `fn` is handed nothing; the segment reaches the scope object
   * through the third argument the caller gives it. Its reads are recorded for its completion, its
   * assignments collected, and what it wrote — assigned or mutated — held until the completion
   * journals it. A segment that throws keeps what it wrote before it did, as JavaScript does.
   */
  private async runSegment<T>(instance: Instance, index: number | undefined, fn: () => Promise<T>, beforeRecord?: () => void): Promise<T> {
    const scope = instance.scope;
    const outerSegment = scope.segment;
    const assigned = new Set<string>();
    scope.segment = assigned;
    this.activeSegments++;
    // What the code wrote before its first `await` — all of it, for code that awaits nothing, as a
    // compiled script's code between two calls does — is recorded the moment it returns, before any
    // other segment can run: so the elements of a fan-out assigning one variable side by side are
    // each journaled with what they wrote, and a run stopped between their completions reloads each
    // element's write once (SCRIPTS.md §8). What it writes after an `await` is recorded at its end.
    let early: VarWrite[] = [];
    const recorded = (): Promise<T> => {
      const running = fn();
      beforeRecord?.();
      early = this.collectWrites(assigned);
      assigned.clear();
      return running;
    };
    try {
      return await this.recordingReadsAsync(scope, this.callReadsOf(instance, index), recorded);
    } finally {
      scope.segment = outerSegment;
      this.activeSegments--;
      beforeRecord?.();
      this.segmentStash.set(`${instance.id}\0${index ?? -1}`, { writes: mergeWrites(early, this.collectWrites(assigned)), by: scope.address });
    }
  }

  /**
   * What a segment's code may have written that no touch names (SPEC §4.8): what it handed to code
   * nobody tracks, and — when the code itself is not tracked (written by hand, or compiled before the
   * compiler tracked writes) — everything it was handed and every variable it read. Each is walked
   * in full at the segment's next record.
   */
  private untrackedRoots(instance: Instance, index: number | undefined, run: ScriptRunState, tracked: boolean, inputs: Record<string, unknown>): () => void {
    return () => {
      for (const obj of run.handed) this.varSpace.touchDeep(obj);
      if (tracked) return;
      const roots: unknown[] = Object.values(inputs);
      for (const key of instance.callReads?.get(index ?? -1)?.keys() ?? []) roots.push(this.valueOfKey(key));
      this.varSpace.touchDeepIn(roots);
    };
  }

  /** A variable's value by key. */
  private valueOfKey(key: string): unknown {
    const owner = this.varSpace.ownerOf(key);
    return owner === undefined ? undefined : owner.scope.target[owner.name];
  }

  private async recordingReadsAsync<T>(scope: VarScope, into: Map<string, number>, fn: () => Promise<T>): Promise<T> {
    const outer = scope.recorder;
    scope.recorder = into;
    try {
      return await fn();
    } finally {
      scope.recorder = outer;
      if (outer !== undefined) for (const [key, version] of into) outer.set(key, version);
    }
  }

  /**
   * A segment's writes whose completion will never be journaled — the instance was aborted under it.
   * They happened, so they are journaled now, on their own, rather than lost.
   */
  private journalStash(instance: Instance, index: number | undefined): void {
    const at = `${instance.id}\0${index ?? -1}`;
    const stash = this.segmentStash.get(at);
    if (stash === undefined) return;
    this.segmentStash.delete(at);
    this.journalWrites(stash.writes, stash.by);
    this.drainHostWrites();
  }

  /**
   * The variable reads and writes an operation's completion carries (SPEC §4.8) — taken off the
   * instance and the stash as the completion is journaled, so they are journaled exactly once.
   */
  private takeCallVarRecords(instanceId: string, index: number | undefined): { reads?: VarRead[]; writes?: { writes: VarWrite[]; by: string } } {
    const at = `${instanceId}\0${index ?? -1}`;
    const writes = this.segmentStash.get(at);
    this.segmentStash.delete(at);
    const instance = this.liveInstances.get(instanceId);
    const recorded = instance?.callReads?.get(index ?? -1);
    instance?.callReads?.delete(index ?? -1);
    const reads = recorded !== undefined && recorded.size > 0 ? [...recorded].map(([key, version]) => ({ key, version })) : undefined;
    return { ...(reads !== undefined ? { reads } : {}), ...(writes !== undefined ? { writes } : {}) };
  }

  /**
   * `on_event('var.changed', { var })` (SPEC §4.8), answered by the engine: the variable is the one
   * the name resolves to from this instance — the nearest declaration, as a read finds it — and the
   * call settles with `{ key, version, by }` at its next change.
   */
  private awaitVarChange(instance: Instance, name: string, onHandle: (handle: { cancel: () => Promise<void> }) => void): Promise<Resolved> {
    const found = instance.scope.lookup(name);
    if (found === undefined) return Promise.resolve({ error: `no variable '${name}' is in scope here` });
    const key = found.decl.key;
    return new Promise((resolve) => {
      let waiters = this.varWaiters.get(key);
      if (waiters === undefined) this.varWaiters.set(key, (waiters = new Set()));
      const done = (outcome: Resolved): void => {
        waiters.delete(wake);
        if (waiters.size === 0 && this.varWaiters.get(key) === waiters) this.varWaiters.delete(key);
        resolve(outcome);
      };
      const wake = (change: { key: string; version: number; by: string }): void => done({ value: change as unknown as ResolvedValue });
      waiters.add(wake);
      onHandle({ cancel: async () => done({ error: "canceled" }) });
    });
  }

  // --- expression context / resolution scope --------------------------------

  private exprContext(instance: Instance, each?: EachContext): Record<string, unknown> {
    const children: Record<string, unknown> = {};
    for (const key of Object.keys(instance.def.children ?? {})) {
      children[key] = passesOf(instance, key);
    }
    const artifacts: Record<string, unknown> = {};
    for (const a of this.artifacts) artifacts[a.name] = a;
    // The state's own FIELDS (SPEC §6.1) — `title`, `label`, `limits`, the authored half of
    // `operation`, `environment` — read off the definition this instance runs, PENDING where one has
    // not settled yet.
    const fields = fieldsView(instance.def, instance.unsettledFields);
    return {
      ...fields,
      inputs: instance.inputs,
      outputs: instance.outputs,
      // The state's own call as a value (SPEC.md §6.1): the authored fields, with the call's RESULT
      // node laid over them once it exists. `{}` for the result before it has run, so a guard reading
      // `operation.outcome` gets `undefined` rather than throwing — the same shape a never-entered
      // child gets. The two halves' keys do not overlap.
      // A LIST lays each call's node over that call's authored fields, and the array answers for the
      // list as a whole as well (SPEC §6.1, §7.1d).
      operation: Array.isArray(fields.operation)
        ? operationListView(fields.operation as Record<string, unknown>[], instance.operation as OperationListNode | undefined)
        : { ...(fields.operation as Record<string, unknown>), ...(instance.operation ?? {}) },
      children,
      // `run.cursor` is the child the cursor is ON: the one most recently ENTERED, not the one about
      // to be. Transitions are evaluated after an operation completes or a child terminates, so "we
      // are at x" means x has run — reporting the next member instead would make
      // `run.cursor === 'a'` true before `a` had done anything, and a guard on it would skip the
      // very child it named. Empty string before any child is entered, so a comparison is false
      // rather than an error.
      run: {
        index: instance.index,
        iteration: instance.iteration,
        cursor: instance.entered ?? "",
        position: instance.entered !== undefined ? (instance.def.sequence?.indexOf(instance.entered) ?? -1) : -1,
      },
      artifacts,
      // In scope ONLY while one element of a fan-out is being wired (§6.2): `.each.index` and
      // `.each.axis.<input>`. Absent everywhere else, so a read outside that wiring resolves to
      // nothing — and the validator has already refused it there.
      ...(each !== undefined ? { each } : {}),
      // In scope ONLY while a taken rule's own wiring resolves (`Instance.firing`): what the rule's
      // deferred call resolved to.
      ...(instance.firing !== undefined ? { [EVENT_NAMESPACE]: instance.firing.event } : {}),
      // The VARIABLES in scope (SPEC §4.8), each read through the instance's scope object — the
      // prototype lookup, recorded by key and version for whatever is resolving. A getter per name,
      // so a binding that reads one variable records one read — and a getter for the root, so a
      // resolution that never reads `.vars` builds nothing.
      get vars() {
        return varsView(instance.scope);
      },
    };
  }

  /** The run-scoped view binding resolution needs (§7.4) — this instance's data addresses. */
  private scopeFor(
    instance: Instance,
    demand?: CallDemand,
    each?: EachContext,
    /** Told of every DEFERRED result resolution reads, in the order it reads them — see `.event`. */
    observe?: (key: string, result: CallResult) => void,
  ): ResolutionScope {
    return {
      exprContext: this.exprContext(instance, each),
      // A lowered CALL reads its result here, exactly as a child read reads `childOutputs`:
      // resolution never runs anything, and `undefined` (not yet run) parks the consumer.
      operationResult: (op) => {
        const key = hashOperation(op);
        // The deferred half FIRST, and it is a different half on purpose — see `deferredResults`.
        const deferred = this.deferredResults.get(key);
        if (deferred !== undefined) observe?.(key, deferred);
        const hit = deferred ?? this.answerFor(instance, key);
        // A MISS IS THE DEMAND. Resolution asked for a call's result and there is none, so this is
        // where the engine learns which calls the expression it is resolving actually needs — and
        // learning it HERE rather than by walking the tree up front is what makes the demand
        // short-circuit correct: `.inputs.severity > 2 && waits()` never asks the resolver for the
        // right-hand side when the left is false, so the right-hand side never runs. A static walk
        // could not tell the difference, and paid for both.
        if (hit === undefined) demand?.(op, key, this.deferredCalls.has(key));
        return hit;
      },
      childOutputs: (key) => {
        const rec = instance.children.get(key);
        if (!rec) return undefined;
        // A child already run ⇒ REUSE its outputs; that reuse IS findmyprompt's memo semantics,
        // in memory. Still running ⇒ PENDING (the dataflow join parks on it).
        if (rec.status === "running") return PENDING;
        return asJsonRecord(rec.outputs ?? {});
      },
      scopeValue: (name) => {
        const v = instance.inputs[name];
        return v === undefined ? undefined : (v as JsonValue);
      },
      optionalInput: (name) => {
        if (instance.def.inputs?.[name] === undefined) return false;
        const meta = instance.def.slotMeta?.[`inputs.${name}`];
        return meta?.optional === true || meta?.default !== undefined || meta?.defaultRef !== undefined;
      },
      artifact: (name) => {
        const found = this.artifacts.find((a) => a.name === name);
        return found === undefined ? undefined : (found as unknown as JsonValue);
      },
      // A previous conversation read as DATA (§7.5): the whole transcript, or one message of it.
      // Served from the mirror the engine keeps as it reads/writes transcripts — binding resolution
      // is synchronous, and a session this run has not touched has nothing to read anyway.
      conversation: (session, message) => {
        const turns = this.transcripts.get(session);
        if (!turns) return undefined;
        if (message === undefined) return turns as unknown as JsonValue;
        const turn = turns[message];
        return turn === undefined ? undefined : (turn as unknown as JsonValue);
      },
      scopedName: (name, scope) => this.readName(instance, name, scope),
    };
  }

  /**
   * What a scoped name in a VALUE position reads as, for this instance (NAMES.md §3, §4).
   *
   * The configuration was settled at load and sits on the state that scopes the name; what only an
   * instance can add is WHICH one — the key, anchored at the nearest enclosing instance of that
   * state exactly as a session's is. It travels beside the configuration as `$key`, a `$`-key
   * because the state system put it there and it is visibly not the operation's payload: it is how
   * a function keeps "the same merge request on every pass" without the format knowing what a merge
   * request is.
   */
  private readName(instance: Instance, name: string, scope: string): Resolved {
    const config = this.config.bundle.states[scope]?.names?.[name];
    const key = keyOfScopedName({ $ref: name, $in: scope }, (stateId) => anchorPathOf(instance, stateId));
    const block = config !== null && typeof config === "object" && !Array.isArray(config) ? config : {};
    return { value: { ...block, [NAME_KEY]: key } as JsonValue };
  }

  /**
   * One expression source → its lowered producer tree, cached for the run.
   *
   * Guards and `{{…}}` template holes are the last two places an expression was still INTERPRETED at
   * run time, against a context, while every other expression in the system had become a tree
   * resolved against a scope (EXPRESSIONS.md §1). Two evaluators for one language is exactly the
   * drift that let the interpreter and its own type-checker disagree about prototype properties
   * (§12), so there is now one.
   *
   * Lowering is cached, as parsing was: a guard is re-evaluated every scheduling round.
   */
  private readonly lowered = new Map<string, Ref<InlineFamily>>();
  private exprRef(src: string): Ref<InlineFamily> {
    let ref = this.lowered.get(src);
    if (!ref) {
      ref = lowerExpression(parseExpression(src));
      this.lowered.set(src, ref);
    }
    return ref;
  }

  // --- input resolution -----------------------------------------------------

  private resolveRootInputs(
    def: LoadedState,
    provided: Record<string, ResolvedValue>,
  ): { values: Record<string, ResolvedValue> } | { error: string } {
    const values: Record<string, ResolvedValue> = {};
    for (const [name, slot] of Object.entries(def.inputs ?? {})) {
      const meta = def.slotMeta?.[`inputs.${name}`];
      let v = provided[name];
      if (v === undefined) v = meta?.default;
      if (v === undefined) {
        // A bound input, and one with a COMPUTED default, are filled after entry by
        // `resolveInputBindings` (they resolve against the instance's own scope); an optional input
        // may stay unset. None is "missing".
        if (slot.binding !== undefined || meta?.defaultRef !== undefined || meta?.optional === true) continue;
        return { error: `required input '${name}' missing` };
      }
      const err = this.validateSlotValue(name, slot, v);
      if (err) return { error: err };
      values[name] = v;
    }
    return { values };
  }

  /**
   * Resolve a child's declared inputs from the parent's wiring (§7.4). Every wire is a base
   * `Ref<InlineFamily>` after loading, so this is one uniform resolution — no expression/literal
   * branch. PENDING ⇒ parked (the dataflow join); `{error}` ⇒ blocked; else the resolved values.
   */
  /**
   * A taken rule's own wiring, resolved in the world its GUARD saw.
   *
   * Called before the pass opens and before the sequence reset, which is the whole point: a rule
   * reads one conversation. `when` asks whether the review said revise and `inputs` hands over what
   * the review found, and those are the same review — so `.children.review.output.findings` means
   * the pass that fired, exactly as the guard's `.children.review.output.verdict` did.
   *
   * Resolving it after the entry instead would have made the CURRENT pass mean the one being
   * abandoned in the guard and the one being started in the wiring, and an author would have had to
   * write `[-2]` in one half of an object whose other half says nothing of the kind.
   *
   * A PENDING here parks the transition, as a child input does: the rule is about a value that has
   * not settled, and taking the branch without it would enter the target with the input missing.
   */
  private resolveTransitionInputs(
    instance: Instance,
    refs: Record<string, Ref<InlineFamily>> | undefined,
  ): Record<string, ResolvedValue> | typeof PENDING | undefined {
    if (refs === undefined) return undefined;
    const scope = this.scopeFor(instance);
    const values: Record<string, ResolvedValue> = {};
    for (const [name, ref] of Object.entries(refs)) {
      const r = resolveRef(ref, scope);
      if (isPending(r)) return PENDING;
      // A resolve ERROR is left for the mount to report against the slot it belongs to: an override
      // that answers nothing falls back, and the child's own requirement is what says whether that
      // is a problem. Reporting here would name the rule for a fault in the value.
      if (isResolveError(r)) continue;
      if (r.value !== undefined) values[name] = r.value;
    }
    return values;
  }

  private resolveChildInputs(
    instance: Instance,
    /** The mount being wired — the address a failure is reported against, since the fault is the
     *  CALLER's and one state definition is mounted under several keys in several parents. */
    childKey: string,
    decl: LoadedChild,
    /**
     * A taken transition's own wiring, ALREADY RESOLVED, which wins per NAME.
     *
     * Values rather than refs because the two halves are resolved at different moments on purpose:
     * the rule's wiring reads the world its guard read, and the mount's reads the world the child
     * is entering. See `TransitionDecl.inputs` and the call site in `takeTransition`.
     */
    overrides?: Record<string, ResolvedValue>,
    /** The element being wired, when the mount fans out — what `.each` reads (§6.2). */
    each?: EachContext,
  ): typeof PENDING | { values?: Record<string, ResolvedValue>; error?: string } {
    const childDef = this.config.bundle.states[decl.state];
    if (!childDef) return { error: `unknown state '${decl.state}'` };
    const scope = this.scopeFor(instance, undefined, each);
    const values: Record<string, ResolvedValue> = {};
    for (const [name, slot] of Object.entries(childDef.inputs ?? {})) {
      const meta = childDef.slotMeta?.[`inputs.${name}`];
      // Per NAME, so a transition restates only what it changes and everything else still comes
      // from the mount — the child's other inputs do not become this transition's problem.
      const handed = overrides?.[name];
      const wire = decl.inputs?.[name];
      let v: ResolvedValue | undefined = handed;
      if (v === undefined && wire !== undefined) {
        // The child's slot kind travels: a callable slot takes an uncalled operation as its value.
        const r = resolveRef(wire, scope, slot.kind);
        if (isPending(r)) return PENDING;
        if (isResolveError(r)) return { error: `${instance.stateId}: wiring child '${childKey}', input '${name}': ${r.error}` };
        v = r.value;
      }
      if (v === undefined) v = meta?.default;
      if (v === undefined) {
        // A bound input, or one with a computed default, resolves after entry (`resolveInputBindings`);
        // an optional input may stay unset.
        if (slot.binding !== undefined || meta?.defaultRef !== undefined || meta?.optional === true) continue;
        return { error: `${instance.stateId}: wiring child '${childKey}': required input '${name}' missing` };
      }
      const err = this.validateSlotValue(name, slot, v, decl.state);
      if (err) return { error: err };
      values[name] = v;
    }
    return { values };
  }

  /**
   * Resolve any input slot that carries a BINDING into `instance.inputs`, so a producer-backed input
   * is not silently `undefined` (the by-name fill and the parent wire populate only FREE inputs).
   * Resolved against the instance's own scope at entry; a value already present — provided by the
   * parent's wire or a static default — wins (it is the more specific value), and a binding that is
   * PENDING or unresolvable at entry leaves the slot unset, the same graceful outcome as an unwired
   * optional input.
   */
  private resolveInputBindings(instance: Instance): Failure | undefined {
    const inputs = instance.def.inputs;
    if (inputs === undefined) return undefined;
    const scope = this.scopeFor(instance);
    for (const [name, slot] of Object.entries(inputs)) {
      if (instance.inputs[name] !== undefined) continue; // already wired or defaulted
      const binding = slot.binding;
      if (binding !== undefined) {
        const r = resolveRef(binding, scope, slot.kind);
        if (isResolvedValue(r)) instance.inputs[name] = r.value;
        continue;
      }
      // A COMPUTED default (SPEC §5.3): the slot's own fallback, resolved here in the declaring
      // state's scope — so it may read the inputs that WERE provided. Unlike a bound input's
      // graceful absence, a default that cannot be computed is an error: the author said what an
      // absent value should be, and the state cannot honestly run without it.
      const defaultRef = instance.def.slotMeta?.[`inputs.${name}`]?.defaultRef;
      if (defaultRef === undefined) continue;
      const r = resolveRef(defaultRef, scope, slot.kind);
      if (isPending(r)) return { classification: "permanent", reason: `input '${name}': its default reads a value that has not settled` };
      if (isResolveError(r)) return { classification: "permanent", reason: `input '${name}': default: ${r.error}` };
      const complaint = this.validateSlotValue(name, slot, r.value);
      if (complaint !== undefined) return { classification: "permanent", reason: `default: ${complaint}` };
      instance.inputs[name] = r.value;
    }
    return undefined;
  }

  // --- computed fields (SPEC §5.3) --------------------------------------------

  /** SPEC §5 `limits.timeout` (seconds) → `terminate.timeout`, off the instance's own definition. */
  private startTimer(instance: Instance): ReturnType<typeof setTimeout> | undefined {
    const timeout = instance.def.limits?.timeout;
    if (timeout === undefined) return undefined;
    return setTimeout(() => {
      instance.timedOut = true;
      instance.abort.abort();
      instance.notify.signal();
    }, timeout * 1000);
  }

  /**
   * Evaluate the instance's computed fields — ONCE, at entry, in dependency order — and give the
   * instance the definition it runs (SPEC §5.3).
   *
   * Every field is a node in a dependency graph: it reads inputs, and any other field by name, and
   * it is evaluated once everything it reads has settled. Whatever is ready runs together, started
   * in declaration order — the priority a cap on concurrent calls would honour — and each wave is
   * written into the definition before the next reads it, so `.operation.config.model` reading
   * `.title` sees the title. A cycle cannot reach here (the loader refuses one), so a wave with
   * nothing ready is reported rather than spun on.
   *
   * A field already settled — handed back with a loaded description — is left alone; that is what
   * "once" means across a restart.
   */
  private async evaluateFields(instance: Instance): Promise<Failure | undefined> {
    const fields = instance.def.fields ?? [];
    const pending = fields.filter((f) => !instance.fieldValues.has(f.path));
    if (pending.length === 0) return undefined;
    for (const f of pending) instance.unsettledFields.add(f.path);
    const deps = new Map(fields.map((f) => [f.path, fieldDependencies(f, fields)] as const));
    while (instance.unsettledFields.size > 0) {
      const ready = pending.filter(
        (f) => instance.unsettledFields.has(f.path) && (deps.get(f.path) ?? []).every((d) => !instance.unsettledFields.has(d)),
      );
      if (ready.length === 0) {
        return { classification: "permanent", reason: `fields form a cycle: ${[...instance.unsettledFields].join(", ")}` };
      }
      const outcomes = await Promise.all(ready.map(async (f) => [f, await this.evaluateField(instance, f)] as const));
      const values = new Map<string, ResolvedValue>();
      for (const [field, outcome] of outcomes) {
        if ("failure" in outcome) return outcome.failure;
        values.set(field.path, outcome.value);
        instance.fieldValues.set(field.path, outcome.value);
        instance.unsettledFields.delete(field.path);
      }
      const materialized = materializeFields(instance.def, values, this.bindCallee(instance));
      if ("error" in materialized) return { classification: "permanent", reason: materialized.error };
      instance.def = materialized.def;
    }
    return undefined;
  }

  /**
   * How a bound `function` field's callable becomes this instance's operation: the loader's own
   * slot binding, with its load-time error read as a run-time one.
   */
  private bindCallee(instance: Instance): (callee: Operation<InlineFamily>, authored: Record<string, Parameter<InlineFamily>>) => Record<string, Parameter<InlineFamily>> | { error: string } {
    return (callee, authored) => {
      if (callee.kind !== "function") return { error: "a bound callee must be a function" };
      try {
        return bindIntoSlots(callee.input, authored, undefined, {}, callee.functionRef, instance.stateId);
      } catch (e) {
        return { error: (e as Error).message };
      }
    };
  }

  /**
   * Evaluate ONE field: run the calls it demands, resolve it, check it against its type, journal it.
   *
   * A failure — a callee that errors, a value the type refuses, a read that never settles — is the
   * instance's, unless the binding declared a `failureValue`: then the failure is journaled with the
   * fallback beside it and the instance carries on (SPEC §5.3).
   */
  private async evaluateField(instance: Instance, field: LoadedField): Promise<{ value: ResolvedValue } | { failure: Failure }> {
    // WHEN a choice is made belongs to the position (NAMES.md §6). A field held for the SESSION is
    // computed by whichever instance reaches the conversation first; every later one takes that
    // answer — journaled under its own id too, so each instance's record is complete on its own and
    // a load needs no second place to look. A FAILED choice is not held: the next instance tries.
    const key = this.choiceKey(instance, field);
    if (key === undefined) return this.computeField(instance, field);
    const held = this.sessionChoices.get(key);
    if (held !== undefined) {
      const outcome = await held;
      if ("value" in outcome) {
        this.emit({ type: "value.settled", instanceId: instance.id, stateId: instance.stateId, field: field.path, outcome: "value", value: outcome.value });
        return outcome;
      }
    }
    const made = this.computeField(instance, field);
    this.sessionChoices.set(key, made);
    const outcome = await made;
    if ("failure" in outcome && this.sessionChoices.get(key) === made) this.sessionChoices.delete(key);
    return outcome;
  }

  /**
   * What a field's choice is HELD FOR, when that is more than the instance — the conversation it
   * joins. `undefined` for every ordinary field, and for one whose session cannot be said yet (a
   * `{ "$expr" }` over something unsettled): it is then chosen per instance, which is always safe.
   *
   * A fresh conversation's key is minted per instance, so "held for the session" and "held for the
   * instance" are the same thing there without a case for it.
   */
  private choiceKey(instance: Instance, field: LoadedField): string | undefined {
    if (field.lifetime !== "session") return undefined;
    // The model of call `i` of a LIST is held for THAT call's conversation (SPEC §7.1d).
    const call = /^operation\.(\d+)\./.exec(field.path);
    const session = this.callSession(instance, call !== null ? Number(call[1]) : undefined);
    if ("error" in session) return undefined;
    // A session joined BY REF (`{ id }`, a `$expr` over a published session) arrives as a POSITION,
    // `<conversation>@<seq>`, and the position moves with every call. The choice is the
    // conversation's, so the key is the conversation: otherwise each call that continued a session
    // by ref would pick again, which is exactly what "fixed when its session is created" rules out.
    const conversation = publishedOfRef(session.id)?.end.id ?? session.id;
    return `${conversation}\n${field.path}`;
  }

  private async computeField(instance: Instance, field: LoadedField): Promise<{ value: ResolvedValue } | { failure: Failure }> {
    const settled = (outcome: "value" | "error", value: ResolvedValue | undefined, error?: string, fallback?: boolean): void => {
      this.emit({
        type: "value.settled",
        instanceId: instance.id,
        stateId: instance.stateId,
        field: field.path,
        outcome,
        ...(value !== undefined ? { value } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(fallback ? { fallback } : {}),
        ...(reads.size > 0 ? { reads: [...reads].map(([key, version]) => ({ key, version })) } : {}),
      });
    };
    const reads = new Map<string, number>();
    const failed = (reason: string): { value: ResolvedValue } | { failure: Failure } => {
      if (field.failureValue !== undefined) {
        settled("error", field.failureValue, reason, true);
        return { value: field.failureValue };
      }
      settled("error", undefined, reason);
      return { failure: { classification: "permanent", reason: `field '${field.path}': ${reason}` } };
    };
    for (;;) {
      const demanded = await this.runDemanded(instance, field.ref, undefined, field.environment, field.kind);
      if ("failure" in demanded) return failed(demanded.failure.reason);
      const r = this.recordingReads(instance.scope, reads, () => resolveRef(field.ref, this.scopeFor(instance), field.kind));
      if (isPending(r)) {
        // Pending on a DEFERRED call — a decision outside the run — waits for it; pending on anything
        // else at entry is a read of something that will never settle here.
        if (demanded.waiting && (await this.waitForProgress(instance))) continue;
        return failed("reads a value that has not settled");
      }
      if (isResolveError(r)) return failed(r.error);
      const value = r.value;
      // A call's KNOB that resolved to nothing is unset (`writeField` leaves it out), not a value its
      // type must accept — a program hands a message's chosen model through, and a message may choose none.
      if (value === undefined && /(?:^|\.)config\.[A-Za-z_$][\w$]*$/.test(field.path)) {
        settled("value", undefined);
        return { value: undefined as unknown as ResolvedValue };
      }
      const complaint = this.checkFieldValue(field, value);
      if (complaint !== undefined) return failed(complaint);
      settled("value", value);
      return { value };
    }
  }

  /** A settled field against its own type (SPEC §5.3): a callable by shape, a value by schema. */
  private checkFieldValue(field: LoadedField, value: ResolvedValue): string | undefined {
    if (isCallableKind(field.kind)) {
      // A template string is a legitimate `prompt`; a NAME is a legitimate `function` (resolved at
      // dispatch, as a literal one is); an operation of the field's kind is what the type promises.
      if (typeof value === "string") return undefined;
      if (isOperationValue(value) && value.kind === field.kind) return undefined;
      return `resolved to ${value === null ? "null" : Array.isArray(value) ? "an array" : `a ${typeof value}`}, not a ${field.kind}`;
    }
    if (field.schema === undefined || isCallableSchema(field.schema)) return undefined;
    return this.validateSlotValue(field.path, { kind: field.kind ?? "json", schema: field.schema }, value);
  }

  /**
   * Run the calls a binding DEMANDS until it demands none — the resolution-driven loop a guard's
   * calls already run under, for a binding that is not a rule.
   *
   * The one way a binding's calls are run. A static walk (`embeddedOpsOf`) would see every call whose
   * callee is NAMED, but it sees them on both sides of every operator, so it runs the branch of a
   * `?:` that is not taken; and a call THROUGH A VALUE (`op.apply`, SPEC §6.2) names nothing until
   * the value resolves. Resolving finds exactly the calls evaluation reaches: the resolver reports
   * the operation it needs, this runs it, and resolution is tried again, because one answer can
   * unlock the next demand. `waiting` says a demanded call is a DEFERRED one still in flight, which
   * is the caller's to wait on.
   */
  private async runDemanded(
    instance: Instance,
    binding: Ref<InlineFamily>,
    each?: EachContext,
    /** The environment the demanded calls run under — a field's own layer, else the instance's. */
    env?: ExecEnvironmentDecl,
    /** The consuming slot's kind, so an uncalled operation feeding a callable slot is not run. */
    kind?: RefKind,
    /**
     * How a demanded call is made: `start` registers a DEFERRED callee as a wait (`startCall`), which
     * a field and a guard know how to hold for; `inline` awaits every callee where it is made.
     */
    dispatch: "start" | "inline" = "start",
  ): Promise<{ waiting: boolean } | { failure: Failure }> {
    const started = new Set<string>();
    for (;;) {
      const higherFailure = await this.runHigherOrder(instance, binding, each);
      if (higherFailure !== undefined) return { failure: higherFailure };
      const fresh = new Map<string, Operation<InlineFamily>>();
      let waiting = false;
      resolveRef(
        binding,
        this.scopeFor(
          instance,
          (op, key, inFlight) => {
            if (inFlight) waiting = true;
            else if (!started.has(key)) fresh.set(key, op);
          },
          each,
        ),
        kind,
      );
      if (fresh.size === 0) return { waiting };
      for (const key of fresh.keys()) started.add(key);
      const results = await Promise.all(
        [...fresh].map(
          async ([key, op]) =>
            [key, dispatch === "inline" ? await this.runEmbeddedOp(instance, op, undefined, key, env) : await this.startCall(instance, op, env)] as const,
        ),
      );
      for (const [key, outcome] of results) if (outcome !== PENDING) this.rememberAnswer(instance, key, outcome);
    }
  }

  /**
   * Validate a value against a declared slot's schema (tier-3 boundary validation, §4). An
   * ARTIFACT slot is checked structurally (an artifact ref, or inline string content); a slot with
   * no schema constrains nothing.
   */
  private validateSlotValue(name: string, slot: Parameter<InlineFamily>, value: ResolvedValue, statePrefix?: string): string | undefined {
    const label = statePrefix ? `${statePrefix}: '${name}'` : `'${name}'`;
    if (isArtifactSlot(slot)) {
      // BYTES are the canonical form of a blob leaf (§7) — the whole point of the kind. A STREAM over
      // those bytes is equally valid (§7.3): materialization is deferred, so the slot must let the live
      // stream through rather than reject it here and force an eager drain at every boundary. A ref and
      // inline string content are the other two accepted forms.
      if (value instanceof Uint8Array || isByteStream(value)) return undefined;
      if (!isArtifactRef(value) && typeof value !== "string") {
        return `${label} expects an artifact (bytes, a byte stream, an artifact ref, or inline string content)`;
      }
      // Inline string content IS a string, so it still answers to the rest of the schema. Bytes, a
      // stream and a ref have no string to measure, but a `minLength: 1` on an issue typed into a
      // form means an empty issue is refused here, not only by the form that typed it.
      if (typeof value === "string") {
        const schema = slot.schema;
        if (schema === undefined || Object.keys(schema).length === 0) return undefined;
        const res = this.validator.validateValue(schema, value);
        return res.ok ? undefined : `${label} failed validation: ${res.errors ?? "invalid"}`;
      }
      return undefined;
    }
    // NaN and the infinities are refused HERE, ahead of the schema and whether there is one.
    //
    // JSON Schema cannot do this: `typeof NaN === "number"`, so NaN satisfies `{"type":"number"}` and
    // travels as a well-typed value. It then survives every hop — one state's output is the next
    // one's input — until something needs its CANONICAL form, and canonical JSON (RFC 8785) has no
    // spelling for it. That throw lands wherever the value finally got hashed, naming a memo key
    // rather than the slot that produced a number nothing can represent.
    //
    // The journal makes it worse by hiding it: `JSON.stringify(NaN)` is `null`, so the recorded
    // event shows a plausible null and the trail says nothing happened.
    //
    // So: fail at the boundary the bad value CROSSES, and name the slot that produced it.
    const nonFinite = nonFiniteAt(value);
    if (nonFinite !== undefined) return `${label} is ${nonFinite.what}${nonFinite.path}, which is not a representable JSON number`;
    const schema = slot.schema;
    if (schema === undefined || Object.keys(schema).length === 0) return undefined; // unconstrained
    if (isArtifactRef(value)) return undefined; // an artifact carries its own identity, not the slot's shape
    const res = this.validator.validateValue(schema, value as JsonValue);
    if (res.ok) return undefined;
    // A file inside a value is its reference, where the schema says a string: a list of pictures is one of these.
    const named = withNamesForFiles(value);
    if (named !== value && this.validator.validateValue(schema, named as JsonValue).ok) return undefined;
    return `${label} failed validation: ${res.errors ?? "invalid"}`;
  }

  // --- operations -----------------------------------------------------------

  /**
   * Run the state's operation (§7.4): resolve its bindings against the run context, then dispatch
   * the RESOLVED op by kind — a `PromptOp` to `registry.prompt` (the llm leaf runner), a
   * `FunctionOp` to `registry.functions`. Sub-workflows, composite units, and delegated agent
   * runtimes are all FunctionOps; nothing about the op distinguishes them, only the resolved
   * registry entry's capabilities (§3.1). Conversation preambles, sessions, and permission gating
   * attach exactly where they did before — only the payload shape and wiring resolution changed.
   */
  private async runOperation(instance: Instance): Promise<Failure | undefined> {
    const op = instance.def.operation;
    if (op === undefined) return undefined;
    if (!isOperationList(op)) return this.runCall(instance, op, undefined);
    // A LIST runs its calls IN ORDER, from the first one without a result (SPEC §7.1d): a loaded
    // instance resumes past the calls its journal recorded. The first failure ends the list — the
    // calls after it never run — and a cut leaves the rest for the loop top, as a single call's does.
    for (let i = instance.callsDone; i < op.length; i++) {
      const failure = await this.runCall(instance, op[i]!, i);
      if (failure !== undefined) return failure;
      // A call a cut interrupted may still have COMPLETED — journaled as such — and then it is done.
      if ((instance.operation as OperationListNode | undefined)?.[i]?.outcome === "success") instance.callsDone = i + 1;
      if (instance.abort.signal.aborted || instance.timedOut) return undefined;
    }
    return undefined;
  }

  /**
   * Run ONE call of the state's operation — the operation itself, or call `index` of a list (SPEC
   * §7.1d), which runs in its own environment, at its own site, and publishes its node at its index.
   */
  private async runCall(instance: Instance, op: Operation<InlineFamily>, index: number | undefined): Promise<Failure | undefined> {
    const kind: OperationKind = op.kind === "prompt" ? "prompt" : "function";
    const at = index !== undefined ? { index } : {};
    this.emit({ type: "operation.started", instanceId: instance.id, stateId: instance.stateId, op: kind, ...at });
    // `operationId` and `metrics` both arrive from the dispatch paths, and for the same reason: they
    // exist only once the call was actually MADE. See the EngineEvent comment — a pre-dispatch
    // failure has no dispatched op to hash and nothing to measure, and saying so by omission is more
    // honest than reporting zeros for a call that never happened.
    const fail = (failure: Failure, operationId?: string, metrics?: WorkflowMetrics): Failure => {
      this.emit({
        type: "operation.failed",
        instanceId: instance.id,
        stateId: instance.stateId,
        op: kind,
        ...at,
        ...(operationId !== undefined ? { operationId } : {}),
        failure,
        ...(metrics !== undefined ? { metrics } : {}),
      });
      return failure;
    };

    // Resolve every BOUND input; FREE slots are filled by name from the state's own inputs (the
    // model's §3.8 rule). Bound values win, because a binding is what the author wrote on THIS
    // operation while the state's inputs are the general scope it draws from — the "explicit value
    // overrides a binding" rule applies one level up, where a parent wires into a child's inputs
    // (`resolveChildInputs`). A PENDING producer means the operation depends on an async child that
    // has not resolved: a blocked operation rather than a park, since a state's operation runs once.
    // Run any operation EMBEDDED in a binding first — a lowered call (EXPRESSIONS.md §3). Resolution
    // is synchronous and re-run every round, so it reads results rather than producing them; this is
    // the same division of labour a child already has, and the memo below is what stops a guard
    // paying for the same call twice.
    const embeddedFailure = await this.runEmbeddedOps(instance, op.input, op.spread);
    if (embeddedFailure !== undefined) return fail(embeddedFailure);
    const resolved = this.recordingReads(instance.scope, this.callReadsOf(instance, index), () => resolveOperationInputs(op, this.scopeFor(instance)));
    if (isPending(resolved)) {
      return fail({ classification: "permanent", reason: "operation inputs depend on a child that has not resolved" });
    }
    if ("error" in resolved) return fail({ classification: "permanent", reason: resolved.error });
    const opInputs: FunctionInputs = { ...instance.inputs, ...resolved.values };

    return op.kind === "prompt"
      ? this.runPromptOp(instance, op, opInputs, fail, index)
      : this.runFunctionOp(instance, op, opInputs, fail, index);
  }

  /**
   * The conversation call `index` of the state's operation joins — the one binding both a call and a
   * choice held for its session (`choiceKey`) resolve through, so the two cannot disagree.
   *
   * A single operation keeps the rules it always had. A call of a LIST runs in its own environment,
   * and one that declares no session shares the STATE's fresh conversation with the list's other
   * calls — call 1 continues where call 0 ended (SPEC §7.1d); only an explicit `null` gets one private
   * to that call.
   */
  private callSession(instance: Instance, index: number | undefined): SessionBinding | { error: string } {
    if (index === undefined) return this.sessionFor(instance);
    const env = environmentOf(instance.def, index) ?? {};
    return this.sessionFor(instance, env, env.session === null ? `${instance.id}#operation[${index}]` : instance.id);
  }

  /** The dispatch site of call `index`: the state's own site 0 for a single operation, `-index` on a list (SPEC §7.1d). */
  private callScope(instance: Instance, index: number | undefined): OperationScope {
    return index === undefined || index === 0 ? this.stateOpScope(instance) : { instanceId: instance.id, sequence: -index };
  }

  /**
   * Publish call `index`'s node — `operation.*` for a single operation, one position of the list's
   * node for a list, the rest of which it keeps (SPEC §6.1).
   */
  private settleNode(instance: Instance, index: number | undefined, node: OperationNode): void {
    if (index === undefined) {
      instance.operation = node;
      return;
    }
    const calls = operationsOf(instance.def);
    const previous = Array.isArray(instance.operation) ? (instance.operation as OperationListNode) : undefined;
    instance.operation = operationListNode(calls.map((_, i) => (i === index ? node : previous?.[i]?.outcome !== undefined ? previous[i] : undefined)));
  }

  /**
   * The transitions this round may evaluate, IN THE ORDER it will evaluate them — each eligible
   * child's own list, in the order the state runs its children, then the state's own.
   *
   * The same order `firstMatchingTransition` walks, and shared with it deliberately: the round PREPARES
   * guards in one pass and EVALUATES them in another, and two passes that disagreed about the order
   * would prepare a rule the evaluation never reaches.
   *
   * A CHILD's list is included only when that child is eligible this round, which is the same rule that
   * decides whether it is evaluated. A guard may embed a call, and preparing it runs that call — so
   * including every child's list unconditionally would dispatch the call behind "if the review found
   * nothing, summarize" before the review had run, and pay for an answer about data that did not exist
   * yet.
   */
  private orderedTransitions(instance: Instance, eligible: readonly string[]): LoadedTransition[] {
    const out: LoadedTransition[] = [];
    for (const key of eligible) out.push(...(instance.def.children?.[key]?.transitions ?? []));
    out.push(...stateRulesFor(instance.def, eligible));
    // STANDING rules go LAST, behind every ordinary rule of the round, wherever they were written
    // (SPEC §3.3): an offer that stands beside the workflow must never pre-empt a rule of it.
    return [...out.filter((t) => t.standing !== true), ...out.filter((t) => t.standing === true)];
  }

  /** The dispatcher built when the host supplies no {@link EngineConfig.operations}. */
  private ownOperations?: Executor<ExecServices, WorkflowMetrics>;
  /**
   * The executor an operation dispatches THROUGH — always, whether or not a host supplied one.
   *
   * Dispatch by op kind belongs in exactly one place, and `OperationExecutor` is that place
   * (`prompt` → the prompt executor, `function` → a registry lookup). Calling `runFunction` from
   * here instead put a second dispatch site in the engine and, worse, put it BELOW the seam a
   * wrapper composes at: retry, deadline and memoize stopped at the registry boundary and never
   * reached a function op at all. A host that wants those composes them around the dispatcher and
   * supplies the result; absent one the engine builds the plain dispatcher, so there is one code
   * path either way rather than a wrapped path and a raw one.
   *
   * The cast is the one `wiring.ts` already uses at this boundary: `OperationExecutor` is generic in
   * the base `ExecMetrics` while the engine works in `WorkflowMetrics`, which extends it.
   */
  private get operations(): Executor<ExecServices, WorkflowMetrics> {
    if (this.config.operations) return this.config.operations;
    this.ownOperations ??= createOperationExecutor({
      functions: this.config.registry.functions as unknown as FunctionRegistry<ExecServices, ExecMetrics>,
      ...(this.config.prompt !== undefined ? { prompt: this.config.prompt as unknown as Executor } : {}),
    }) as unknown as Executor<ExecServices, WorkflowMetrics>;
    return this.ownOperations;
  }

  /**
   * State operations with their callees already resolved, by the operation OBJECT.
   *
   * By object rather than by state id, because a state's operation is no longer one object per
   * state: a bound `function` or `prompt` (SPEC §7.1) gives each INSTANCE its own, and a cache keyed
   * on the id would hand the second instance the first one's callee. The static operation is still
   * one object shared by every instance of a state, so the hoist keeps its whole benefit there — and
   * a per-instance one is collected with the instance.
   */
  private readonly resolvedOps = new WeakMap<Operation<InlineFamily>, Operation<InlineFamily>>();
  /**
   * A state's operation with every name in it resolved against the registry — done ONCE per state
   * rather than on every dispatch.
   *
   * The executor can resolve a name itself and always will when nobody did it first, so this is purely
   * a hoist: the registry cannot change mid-run, and a state that runs many times (or an operation
   * whose bindings embed calls re-evaluated each round) would otherwise pay the same lookups over and
   * over.
   *
   * An unresolvable name falls back to the UNRESOLVED operation rather than failing here. Reporting it
   * is the validator's job — it already walks every binding a state carries, guards included — and
   * dispatch produces the run-fatal error with the message it always did. Turning a hoist into a new
   * failure point would make an optimization change behaviour.
   */
  private operationFor(_instance: Instance, op: Operation<InlineFamily>): Operation<InlineFamily> {
    const cached = this.resolvedOps.get(op);
    if (cached !== undefined) return cached;
    const out = resolveCalls(op, this.config.registry.functions);
    const resolved = "error" in out ? op : out.op;
    this.resolvedOps.set(op, resolved);
    return resolved;
  }

  /**
   * Deferred calls in flight, by the cache key their result will land under.
   *
   * Run-wide rather than per-instance because the memo is: two states waiting on the same event with
   * the same arguments are waiting on the same call, and starting it twice would register two
   * interests where the author wrote one.
   */
  private readonly deferredCalls = new Map<string, DeferredCall>();

  /**
   * What deferred calls RETURNED, held apart from the call memo — and dropped when a transition acts
   * on them.
   *
   * An event is not a memo. A call answer says "this is what this callee computes for these
   * arguments", which is stable for the life of a run and may be backed by something durable; "did
   * the user drag this card" is stable for exactly as long as nobody has acted on the answer.
   * Putting one in the other made a state that moved on a drag re-enter its target on every
   * following round — the guard kept reading the same `true` — and would have replayed a person's
   * decision into a resumed run.
   */
  private readonly deferredResults = new Map<string, CallResult>();

  /**
   * Answers to embedded operations, keyed by SCOPED id — this run's own half of what
   * {@link EngineConfig.answers} holds durably (Identity and Resume §04, "a repeat is answered by
   * identity").
   *
   * A call site's key is the resolved op's content hash, so a guard re-evaluated over many rounds
   * asks at the same site with the same content and computes the same scoped id — one execution,
   * however many rounds. The scope is what a LOADED run leans on: its instances keep their recorded
   * ids and sites, so the same id recomputes there and the host's `answers` seam serves what the
   * stopped run already paid for.
   */
  private readonly ownAnswers = new Map<string, CallResult>();

  /** The answer this instance's site already has for this content — in-run first, then the host's. */
  private answerFor(instance: Instance, key: string): CallResult | undefined {
    const sid = scopedOperationId(key, this.callSiteScope(instance, key));
    return this.ownAnswers.get(sid) ?? this.config.answers?.(sid);
  }

  private rememberAnswer(instance: Instance, key: string, outcome: CallResult): void {
    this.ownAnswers.set(scopedOperationId(key, this.callSiteScope(instance, key)), outcome);
  }

  /**
   * Run every operation embedded in these bindings, innermost first, recording each result.
   *
   * Deliberately NOT `runFunctionOp`: that one belongs to a state's own operation — it emits
   * `operation.started` against the instance, reads the environment off `instance.def`, and hands its
   * result to `acceptOpOutputs`, which writes the INSTANCE's outputs. A call has no state, no
   * declared environment of its own, and a result belonging to a binding. It borrows the enclosing
   * instance's environment (its session, tools and permissions are the ones in force where the call
   * is written) and returns its value to the binding, with no identity in the run record.
   */
  private async runEmbeddedOps(
    instance: Instance,
    input: Record<string, Parameter<InlineFamily>>,
    /** A spread's operand is an argument like any other, and may itself be a call (`f(...g())`). */
    spread: readonly Ref<InlineFamily>[] = [],
    /** The element being wired, when these are a fanned-out mount's wires (§6.2). */
    each?: EachContext,
  ): Promise<Failure | undefined> {
    const bindings: Array<{ binding: Ref<InlineFamily> | undefined; kind?: RefKind }> = [
      ...Object.values(input).map((p) => ({ binding: p.binding, kind: p.kind })),
      ...spread.map((binding) => ({ binding })),
    ];
    for (const { binding, kind } of bindings) {
      if (!binding) continue;
      // An UNCALLED operation feeding a CALLABLE slot is the slot's value, not a call to make (SPEC
      // §4.1). The static walk below would read it as a zero-argument call and run it — which for a
      // `function`-kind input meant paying for the function once to pass it and once to apply it.
      if (isCallableKind(kind) && "op" in binding && typeof binding.op !== "string" && binding.parameters === undefined && binding.op.spread === undefined) {
        continue;
      }
      // DEMAND-DRIVEN, exactly as a guard's calls are: resolving the binding reports each call whose
      // result is missing, those run, and it is resolved again. So a call runs only if evaluation
      // reaches it — the branch of a `?:` not taken, the right of a `&&` whose left is false, of a
      // `||` whose left is true, and the fallback of a `coalesce` whose first value is there, are
      // never run and never recorded.
      //
      // This used to be a static walk (`embeddedOpsOf`) that ran every NAMED call in the tree before
      // resolving any of it, whichever side of an operator it sat on — so `cond ? ask() : 'allow'`
      // asked every time. The walk is still the right answer for a CHECK (the validator wants every
      // call the binding could make); it was never the right answer for what to run.
      //
      // `inline`: a call here is awaited where it is made, as the walk awaited it, rather than
      // registered as a wait a guard would hold the round for — a wire, an output or an operation's
      // argument has no round to hold.
      const demanded = await this.runDemanded(instance, binding, each, undefined, kind, "inline");
      if ("failure" in demanded) return demanded.failure;
    }
    return undefined;
  }


  /**
   * A mount's wires as the SLOTS they fill — each wire under the child's declared kind for that
   * input — so running their calls knows which wire feeds a callable slot and must pass its
   * operation rather than run it. A child the bundle lacks, or an input it does not declare, gets
   * the data kind, which reads as it always did.
   */
  private wiresFor(wires: Record<string, Ref<InlineFamily>>, childStateId: string | undefined): Record<string, Parameter<InlineFamily>> {
    const declared = childStateId === undefined ? undefined : this.config.bundle.states[childStateId]?.inputs;
    const out: Record<string, Parameter<InlineFamily>> = {};
    for (const [name, binding] of Object.entries(wires)) out[name] = { kind: declared?.[name]?.kind ?? "json", binding };
    return out;
  }

  /**
   * Run the calls this round's guards actually NEED — demanded by resolution, in evaluation order,
   * and no further than the rule that decides the round.
   *
   * Two things this is not. It is not a WALK over every guard's binding tree: that ran both sides of
   * every operator, so `.inputs.severity > 2 && confirm()` asked for a confirmation at severity 1 —
   * for a computation a wasted call, and for a call that WAITS a request shown to somebody who should
   * never have seen it. Resolution drives it instead: resolving a guard reports each call whose result
   * is missing, those run, and the guard is resolved again, because a call's value can unlock the next
   * demand as `a() && b()` does.
   *
   * And it is not a pass over ALL the guards. Evaluation stops at the first rule that fires and at the
   * first rule that waits (`firstMatchingTransition`), so every rule behind those two is a rule about a
   * decision this round will not reach. Preparing one would start a wait for a move the engine could
   * not act on if somebody made it — two offers on a board for one decision, one of which does nothing.
   * So this walk stops exactly where the evaluation will:
   *
   *  - an UNCONDITIONAL rule fires ⇒ nothing behind it is prepared;
   *  - a rule whose guard is TRUE fires ⇒ likewise;
   *  - a rule waiting on a deferred call holds the round ⇒ likewise;
   *  - anything else (false, or pending on a running child) ⇒ carry on to the next rule.
   *
   * The cost is that two guards' calls no longer overlap, which is the honest arithmetic: the second
   * one's call is needed only if the first is false. Calls demanded by ONE guard still run together.
   */
  private async runGuardCalls(instance: Instance, eligible: readonly string[]): Promise<Failure | undefined> {
    /**
     * What this round has already run, so a call that answers `PENDING` for a reason of its own — a
     * document-level binding that has not resolved — is not demanded a second time.
     *
     * Termination normally comes from the result landing in the cache or the call registering as in
     * flight. A call that does neither would otherwise be re-demanded on every pass, and because
     * nothing in that loop awaits anything real it would starve the event loop rather than merely
     * spin: no timer would fire, and the run would hang with the process pinned.
     */
    const started = new Set<string>();
    const held = this.cursorHeld(instance);
    for (const transition of this.orderedTransitions(instance, eligible)) {
      // A guard that failed to lower never fires, so the evaluation skips it and so does this.
      if (transition.whenError !== undefined) continue;
      // A standing rule with no guard never fires (`firstMatchingTransition`), so it ends nothing here.
      if (transition.standing === true && transition.whenRef === undefined) continue;
      // A rule sitting out behind its running async target is not prepared either (`targetBusy`).
      if (this.targetBusy(instance, transition)) continue;
      // Unconditional: it fires, and nothing behind it will be asked anything.
      if (transition.whenRef === undefined) return undefined;
      const binding = transition.whenRef;

      for (;;) {
        const fresh = new Map<string, Operation<InlineFamily>>();
        let waiting = false;
        let stops = false;
        // HIGHER-ORDER stays eager (§3.5): its applications are demanded one element at a time —
        // `resolveRef` returns PENDING at the first element with no result — so a demand-driven pass
        // would run a `map` over twenty elements in twenty rounds instead of one.
        const higherFailure = await this.runHigherOrder(instance, binding);
        if (higherFailure !== undefined) return higherFailure;
        const resolved = resolveRef(binding, this.scopeFor(instance, (op, key, inFlight) => {
          if (inFlight) {
            waiting = true;
            if (!this.isListening(op)) stops = true;
          } else if (!started.has(key)) fresh.set(key, op);
        }));

        if (fresh.size === 0) {
          // Nothing left to run for this rule, so its answer is the round's answer about it — and the
          // two kinds of PENDING part company here exactly as they do in the evaluation. Pending on a
          // deferred call HOLDS the round; pending on a running child is skipped, and the next rule
          // gets its turn.
          if (isPending(resolved)) {
            // A STANDING rule's wait holds nothing, so the rules behind it are still prepared — and
            // neither does a LISTENING one (`HostCapabilities.listens`): every rule behind it is armed.
            if (waiting && stops && transition.standing !== true) return undefined;
            break;
          }
          // It fires — unless it is a standing rule held behind a running sync child.
          if (isResolvedValue(resolved) && resolved.value && !(transition.standing === true && held)) return undefined;
          break; // false, or an error — the next rule gets its turn
        }
        for (const key of fresh.keys()) started.add(key);
        const results = await Promise.all([...fresh].map(async ([key, op]) => [key, await this.startCall(instance, op)] as const));
        // A DEFERRED call answers PENDING here — it has been started, not finished — and there is
        // nothing to remember about a scheduling state.
        for (const [key, outcome] of results) if (outcome !== PENDING) this.rememberAnswer(instance, key, outcome);
      }
    }
    return undefined;
  }

  /**
   * ARM the state's own rules while it waits on its children — register the deferred calls their
   * guards wait on, and do nothing else (JaiRA decision 0010 §5.3).
   *
   * A round runs when a child finishes or a wait settles, and it is the round that registers a
   * guard's wait. So a state that entered an async child and had nothing else to do blocked with NO
   * wait registered: its rules were deaf until some child finished, and a second event arriving while
   * the chain the first one started was at work went unheard. This pass is what closes that gap. It
   * walks the state's own list as a round would (`orderedTransitions` with nothing eligible — a
   * child's list is only ever about its own completion) and STARTS the deferred calls a round would
   * start, stopping where a round would stop — at an unconditional rule, at one whose guard is
   * already true, at a question still waiting to be answered (a listening wait stops nothing).
   *
   * It fires nothing and it runs no computation: a guard that needs a call computed is a guard only a
   * real round may answer, so the walk ends there too. What it reports is whether a round is DUE
   * rather than a wait — a guard already true on an answer that has arrived.
   */
  private armGuards(instance: Instance, besideOnly = false): boolean {
    for (const transition of this.orderedTransitions(instance, [])) {
      if (transition.whenError !== undefined) continue;
      if (besideOnly) {
        const decl = instance.def.children?.[transition.to];
        if (decl === undefined || this.asyncOf(instance, decl) !== true || transition.whenRef === undefined || transition.standing === true) continue;
      }
      if (transition.standing === true && transition.whenRef === undefined) continue;
      if (this.targetBusy(instance, transition)) continue;
      // Unconditional: the next round takes it, and nothing behind it would be asked anything.
      if (transition.whenRef === undefined) return false;
      const started = new Set<string>();
      for (;;) {
        const fresh = new Map<string, Operation<InlineFamily>>();
        let computes = false;
        let waiting = false;
        let stops = false;
        let answered = false;
        const resolved = resolveRef(
          transition.whenRef,
          this.scopeFor(
            instance,
            (op, key, inFlight) => {
              if (inFlight) {
                waiting = true;
                if (!this.isListening(op)) stops = true;
              } else if (!this.isDeferred(op)) computes = true;
              else if (!started.has(key)) fresh.set(key, op);
            },
            undefined,
            () => {
              answered = true;
            },
          ),
        );
        // A computation this guard needs is a real round's to run: nothing behind it can be known.
        if (computes) return false;
        if (fresh.size === 0) {
          if (isPending(resolved)) {
            if (waiting && stops && transition.standing !== true) return false;
            break;
          }
          // Already TRUE: a round is due if what made it true is an answer that has arrived — and
          // otherwise the round the next child's end brings takes it, as it always would have.
          if (isResolvedValue(resolved) && resolved.value && !(transition.standing === true && this.cursorHeld(instance))) return answered;
          break;
        }
        for (const [key, op] of fresh) {
          started.add(key);
          this.startCall(instance, op).catch(() => undefined); // a failure to start is the next real round's to report
        }
      }
    }
    return false;
  }

  /**
   * Block until one of this instance's children finishes — with its own rules ARMED meanwhile.
   *
   * The waiter is registered BEFORE arming, so a wait that settles while the pass is still starting
   * calls (a listener that already holds an event answers at once) wakes it rather than signalling
   * into the gap — `Notifier` is not a latch. `false` when nothing is running, as `waitForAnyChild`.
   *
   * Armed only while the cursor is FREE — every running child async. A sync child holding the
   * cursor is the state being IN that child: its rules are about what happens when it ends, which is
   * the round its end brings, and a question put now could be answered, and acted on, halfway
   * through it.
   */
  private async waitArmed(instance: Instance): Promise<boolean> {
    if (!this.hasRunningChildren(instance)) return false;
    const wake = instance.notify.wait();
    // While a sync child holds the cursor, only the rules into an async child BESIDE it are armed: such
    // a rule enters its target alongside the running child, never instead of it — a `.tsx` script's
    // handler, entered while the script waits on a call (SCRIPTS.md §19).
    const armed = this.cursorHeld(instance) ? this.armGuards(instance, true) : this.armGuards(instance);
    if (armed || this.missedWake(instance)) return true;
    instance.idle = true;
    try {
      await wake;
    } finally {
      instance.idle = undefined;
    }
    return true;
  }

  /**
   * Run one demanded call: awaited here if it computes, started and left running if it waits.
   *
   * The fork is the registered function's own declaration (`HostCapabilities.deferred`) and not a
   * property of where the call appears, so one function behaves the same way in a guard, in an
   * input binding and as a state's whole operation.
   */
  private async startCall(instance: Instance, op: Operation<InlineFamily>, env?: ExecEnvironmentDecl): Promise<Resolved> {
    const key = hashOperation(op);
    if (!this.isDeferred(op)) return this.runEmbeddedOp(instance, op, undefined, key, env);
    const already = this.deferredCalls.get(key);
    if (already !== undefined) return PENDING;

    const callName = op.kind === "function" ? op.functionRef : "prompt";
    let cancel: () => Promise<void> = async () => {};
    const call: DeferredCall = { instance, op, cancel: () => cancel(), settled: Promise.resolve() };
    const settled = (async () => {
      const onHandle = (handle: { cancel: () => Promise<void> }): void => {
        cancel = () => handle.cancel();
      };
      const listen = varListenOf(op);
      const outcome = listen !== undefined ? await this.awaitVarChange(instance, listen.name, onHandle) : await this.runEmbeddedOp(instance, op, onHandle, key, env);
      // Only its OWN registration: a withdrawn call's key may already belong to the fresh wait the
      // next round registered.
      if (this.deferredCalls.get(key) === call) this.deferredCalls.delete(key);
      this.withdrawnCalls.delete(call);
      if (outcome !== PENDING && call.withdrawn !== true) this.deferredResults.set(key, outcome);
      this.emit({
        type: "call.settled",
        instanceId: instance.id,
        stateId: instance.stateId,
        call: callName,
        operationId: key,
        outcome: outcome !== PENDING && "error" in outcome ? "error" : "value",
      });
      // WAKE THE WAITER, exactly as a child completion does. Without this the loop would sit in
      // `waitForProgress` holding a result nobody had been told about.
      instance.notify.signal();
    })();
    call.settled = settled;
    this.deferredCalls.set(key, call);
    instance.deferredKeys.add(key);
    if (this.isListening(op)) this.listeningKeys.add(key);
    this.emit({ type: "call.waiting", instanceId: instance.id, stateId: instance.stateId, call: callName, operationId: key });
    return PENDING;
  }

  /** Whether a call WAITS rather than computes — its registry entry's own statement (§2). */
  private isDeferred(op: Operation<InlineFamily>): boolean {
    if (op.kind !== "function") return false;
    // A variable's change is the engine's to announce (SPEC §4.8), so waiting on one is deferred
    // whatever the host registered `on_event` as.
    if (varListenOf(op) !== undefined) return true;
    const entry = this.config.registry.functions.get(op.functionRef);
    // A `pure` entry is deterministic glue over its arguments (§2) and has nothing to wait on, which
    // is why the capability is not on its record to read.
    if (entry === undefined || entry.kind === "pure") return false;
    return entry.capabilities.deferred === true;
  }

  /** Whether a deferred call LISTENS rather than asks — `HostCapabilities.listens` (see there). */
  private isListening(op: Operation<InlineFamily>): boolean {
    if (!this.isDeferred(op) || op.kind !== "function") return false;
    if (varListenOf(op) !== undefined) return true;
    const entry = this.config.registry.functions.get(op.functionRef);
    return entry !== undefined && entry.kind !== "pure" && entry.capabilities.listens === true;
  }

  /**
   * The keys of every LISTENING deferred call this run has started — content hashes, so one key is
   * listening or not for the life of the run. Read by `consumeDeferred` after a call has settled and
   * left `deferredCalls`, when its op is no longer in hand.
   */
  private readonly listeningKeys = new Set<string>();

  /** The deferred calls this instance is waiting on, oldest first. */
  private deferredFor(instance: Instance): DeferredCall[] {
    return [...this.deferredCalls.values()].filter((c) => c.instance === instance);
  }

  /**
   * A taken transition CONSUMES the waits this instance was holding.
   *
   * Two things go, and both for the same reason — the state has acted, so the question it asked is
   * answered or moot:
   *
   *  - a settled result is FORGOTTEN, or the guard that read it would read the same `true` on every
   *    following round and re-take the same transition forever. The run loop is fast and the guard
   *    would never change its mind, so this is not a slow leak but a spin.
   *  - a call still IN FLIGHT is cancelled. It can only be one the round never reached — an earlier
   *    rule fired first — and an offer nobody withdrew would sit on a person's screen belonging to a
   *    state that has moved on.
   *
   * The next round re-demands whatever is still written down, which registers a FRESH wait. That is
   * what makes a rule like "let them drag it again" mean what it says rather than firing on the memory
   * of the last drag.
   */
  private consumeDeferred(
    instance: Instance,
    /**
     * The deferred results the TAKEN rule's guard read. A LISTENING call (`HostCapabilities.listens`)
     * is consumed only when it is among them: another rule firing answers nothing about it, so its
     * wait stays armed — and an answer it already has is taken by the next round rather than lost.
     */
    read: readonly string[] = [],
  ): void {
    for (const key of instance.deferredKeys) {
      if (this.listeningKeys.has(key) && !read.includes(key)) continue;
      instance.deferredKeys.delete(key);
      this.deferredResults.delete(key);
      // The SITE goes with the result. A site is reused so a re-evaluation finds the same record —
      // but a consumed wait's record is settled history, and a fresh wait re-dispatching under the
      // same scoped id is an identical ask a durable store rightly refuses ("already settled"). Asked
      // again after being answered IS a different ask; the fresh site is what makes that true in the
      // identity, not just in the prose above.
      instance.sites.delete(key);
      const inFlight = this.deferredCalls.get(key);
      // Not awaited: cancellation settles the call, and its settle handler tidies up after itself.
      // Blocking a transition on the teardown of a question nobody is answering would be the wait all
      // over again.
      if (inFlight?.instance === instance) {
        // Withdrawn NOW, not when the cancellation lands: the key is free for the fresh wait the
        // next round registers, and whatever this one settles with is discarded (`withdrawn`).
        inFlight.withdrawn = true;
        this.deferredCalls.delete(key);
        this.withdrawnCalls.add(inFlight);
        void inFlight.cancel();
      }
    }
  }

  /** Consumed waits still winding down — awaited with the rest when their instance terminates. */
  private readonly withdrawnCalls = new Set<DeferredCall>();

  /**
   * Stop every deferred call this instance started, and wait for them to settle.
   *
   * A state that has terminated is not waiting for anything any more, and a registration left behind
   * would keep a request on somebody's screen for a run that has ended.
   */
  private async cancelDeferredCalls(instance: Instance): Promise<void> {
    const waiting = [...this.deferredFor(instance), ...[...this.withdrawnCalls].filter((c) => c.instance === instance)];
    // Withdrawn NOW, as `consumeDeferred` withdraws a consumed wait. What a cancelled call settles with
    // is its cancellation, not an answer: recorded as a result, it sat in the run-wide
    // `deferredResults` under the call's key, and the next state to make the IDENTICAL call — a stage
    // after a stage, listening for the same events — read that cancellation as its own answer and
    // failed. And its key is free at once for the fresh wait that state registers.
    for (const call of waiting) {
      call.withdrawn = true;
      for (const [key, registered] of this.deferredCalls) if (registered === call) this.deferredCalls.delete(key);
    }
    await Promise.allSettled(waiting.map(async (c) => c.cancel()));
    await Promise.allSettled(waiting.map((c) => c.settled));
  }

  /**
   * Run the per-element applications a higher-order edge needs (§3.5).
   *
   * `Promise.all` over the elements: the expensive case is an LLM call each, and the executor stack
   * already owns rate limiting and budget, so throttling here would be a second, worse copy of it.
   * Each element is keyed and memoized independently, so a re-run pays only for elements whose values
   * changed — and an element's FAILURE is recorded as a result like any other, because a failure is
   * data (§5) and the consuming slot decides what it means.
   */
  private async runHigherOrder(instance: Instance, binding: Ref<InlineFamily>, each?: EachContext): Promise<Failure | undefined> {
    // Only the edges evaluation REACHES (`higherOrderEdgesOf` with a scope): a `map` in the branch of
    // a `?:` not taken, or past a `&&` already false, is not run. What is reachable can grow as this
    // runs — a `?:` whose test is itself a `map` picks its branch only once that `map` has answered —
    // so the walk is repeated until it finds nothing it has not already run.
    const ran = new Set<Ref<InlineFamily>>();
    for (;;) {
      const reached = higherOrderEdgesOf(binding, this.scopeFor(instance, undefined, each)).filter((node) => !ran.has(node));
      if (reached.length === 0) return undefined;
      for (const node of reached) ran.add(node);
      const failure = await this.runHigherOrderEdges(instance, reached, each);
      if (failure !== undefined) return failure;
    }
  }

  /** Run the per-element applications of these higher-order edges, in order. */
  private async runHigherOrderEdges(instance: Instance, edges: readonly Ref<InlineFamily>[], each?: EachContext): Promise<Failure | undefined> {
    for (const node of edges) {
      const higher = higherOrderOf(node);
      if (higher === undefined) continue;
      const source = resolveRef(higher.value, this.scopeFor(instance, undefined, each));
      if (isPending(source)) return { classification: "permanent", reason: `'${higher.name}' waits on a child that has not resolved` };
      if (isResolveError(source)) return { classification: "permanent", reason: `'${higher.name}': ${source.error}` };
      if (!Array.isArray(source.value)) return { classification: "permanent", reason: `'${higher.name}' expects an array` };

      // A FOLD runs in sequence: each step's argument is the previous step's result, so there is
      // nothing to parallelize and nothing to dedupe — the chain is the point.
      if (higher.name === "reduce") {
        const seedBinding = (node as { op: Operation<InlineFamily> }).op;
        const seedParam = seedBinding.kind === "function" ? seedBinding.input.initial?.binding : undefined;
        const seed = seedParam ? resolveRef(seedParam, this.scopeFor(instance)) : { value: null as ResolvedValue };
        if (isPending(seed)) return { classification: "permanent", reason: "'reduce' waits on a child that has not resolved" };
        if (isResolveError(seed)) return { classification: "permanent", reason: `'reduce': ${seed.error}` };
        let acc = seed.value as JsonValue;
        for (const element of source.value) {
          const bound = bindElement(higher.op, element as unknown as JsonValue, acc);
          const key = hashOperation(bound);
          let outcome = this.answerFor(instance, key);
          if (outcome === undefined) {
            const run = await this.runEmbeddedOp(instance, bound, undefined, key);
            if (run === PENDING) return { classification: "permanent", reason: "'reduce' step did not resolve" };
            this.rememberAnswer(instance, key, run);
            outcome = run;
          }
          // A failed step stops the fold — there is no accumulator to carry forward. The failure
          // stays recorded, so resolution reports it rather than re-running.
          if ("error" in outcome) break;
          acc = outcome.value as JsonValue;
        }
        continue;
      }

      // Deduped BY HASH, not just filtered against the cache: two equal elements produce the same
      // key and both miss while neither has run yet, so filtering alone would run the identical
      // application twice — the exact thing the memo exists to prevent.
      const pending = new Map<string, Operation<InlineFamily>>();
      for (const element of source.value) {
        const bound = bindElement(higher.op, element as unknown as JsonValue);
        const key = hashOperation(bound);
        if (this.answerFor(instance, key) === undefined) pending.set(key, bound);
      }
      const results = await Promise.all(
        [...pending].map(async ([key, bound]) => [key, await this.runEmbeddedOp(instance, bound, undefined, key)] as const),
      );
      for (const [key, outcome] of results) if (outcome !== PENDING) this.rememberAnswer(instance, key, outcome);
    }
    return undefined;
  }

  /**
   * Run ONE embedded operation and return what the binding should see.
   *
   * `onHandle` hands the live handle back before the call is awaited — the one thing a DEFERRED call
   * needs that an ordinary one does not, since the only way to stop a wait is to cancel the call that
   * is doing the waiting.
   */
  private async runEmbeddedOp(
    instance: Instance,
    op: Operation<InlineFamily>,
    onHandle?: (handle: { cancel: () => Promise<void> }) => void,
    /** The caller's content key for this call — what makes a re-evaluation share its site. */
    siteKey?: string,
    /**
     * The environment this call runs under, when the binding that made it wrote one (SPEC §4.2) —
     * a field's own layer, merged over the state's. Else the instance's.
     */
    environment?: ExecEnvironmentDecl,
    /** Told what the call cost — a script's `budget` counts it (SCRIPTS.md §6). */
    onMetrics?: (metrics: WorkflowMetrics) => void,
    /** A bundle of the call's own — `agent({ isolation: "worktree" })`. */
    resourceKeyOverride?: string,
  ): Promise<Resolved> {
    const env = environment ?? environmentOf(instance.def) ?? {};
    const resourceKey = resourceKeyOverride ?? this.bundleFor(instance, environment);
    // Its arguments are already bound into `op.input` as literals (`resolveEmbedded`), so this reads
    // them back out as values.
    const literal = resolveInputs(op.input, this.scopeFor(instance));
    if (isPending(literal)) return PENDING;
    if ("error" in literal) return { error: literal.error };

    // ONE dispatch, through the same executor a state's operation uses. This used to be three
    // branches — a composed stack when the host wired one, else a prompt path, else a registry call —
    // which is dispatch-by-op-kind written a second time, in the layer above the executor that exists
    // to do exactly that. Collapsing them also settles two ways the branches had drifted apart:
    //
    //  - TOOLS. The composed branch passed `delegates: false` unconditionally, so a delegated agent
    //    reached through a call got policy-gated tools where the same adapter reached as a state's
    //    operation got raw ones and enforced through its own callback. The entry's capabilities decide
    //    it here, as they do everywhere else.
    //  - FREE SLOTS. The registry branch merged `instance.inputs` into the callee's inputs; the
    //    composed branch passed the op's own bindings alone. The op's own bindings win, because the
    //    memo key is `hashOperation` of exactly that op — a merged input the key never saw could
    //    return a result computed under different values. A callee is its own operation with its own
    //    parameters, and a lowered call binds every one of them.
    //
    // The prompt callee keeps its OWN output contract and gets no conversation preamble and no
    // transcript append: a call is a COMPUTATION embedded in a binding, not a turn in the enclosing
    // state's conversation. It still runs under the session in force where it is written, so its tools
    // and permissions are the ones the author expects.
    const entry = op.kind === "function" ? this.config.registry.functions.get(op.functionRef) : undefined;
    if (op.kind === "function" && !entry) return { error: `no function '${op.functionRef}' is registered` };
    const delegates =
      op.kind === "prompt"
        ? this.delegatesPolicy(this.operations, op)
        : entry?.kind === "runtime" && entry.capabilities.policyEnforcement === "callback";
    const toolsOrFailure = this.resolveTools(env, resourceKey, delegates, instance.id);
    if ("failure" in toolsOrFailure) return { error: toolsOrFailure.failure.reason };
    const rendered = op.kind === "prompt" ? { ...op, user: this.renderTemplate(op.user, instance, literal.values) } : op;
    // A call gets a site of its own — sequence 0 is the state's operation, and a call written into a
    // binding or a guard is a different place in the instance, so the two never share an identity.
    const scope = this.callSiteScope(instance, siteKey);
    // A call joins no conversation — UNLESS the binding that made it wrote a `session` of its own
    // (SPEC §4.2): `null` gives the call a fresh one, keyed on the call site so it never shares the
    // instance's own fresh stream; a ref expression names a position to continue from.
    let session: SessionBinding | undefined;
    if (environment !== undefined && "session" in environment) {
      const resolved = this.sessionFor(instance, environment, `${instance.id}#${scope.sequence}`);
      if ("error" in resolved) return { error: resolved.error };
      session = resolved;
    }
    let outcome;
    try {
      const services = await this.servicesFor(resourceKey, instance, toolsOrFailure.tools, session, toolsOrFailure.gate, scope, op.kind, toolsOrFailure.authored, siteKey);
      const within = op.kind === "function" ? this.functionHost(instance, `${op.functionRef}@${scope.sequence}`) : <T,>(fn: () => T): T => fn();
      // A registered function is code nobody compiled: its arguments are walked while it runs (SPEC §4.8).
      const release = op.kind === "function" ? this.varSpace.hold(Object.values(literal.values)) : () => undefined;
      try {
        const handle = within(() => this.operations.start(rendered, services));
        if (op.kind === "function" && this.config.onFunctionPartial !== undefined) void this.tapValues(handle, instance, op.functionRef);
        onHandle?.(handle);
        outcome = await handle.result;
      } finally {
        release();
      }
    } catch (e) {
      return { error: `executor rejected: ${(e as Error).message}` };
    }
    onMetrics?.(outcome.metrics);
    this.childLlmCalls += (op.kind === "prompt" ? 1 : 0) + (outcome.metrics.childLlmCalls ?? 0);
    // `?? 0` for the same reason the state path needs it: the dispatcher frames every execution with
    // its own timing and always reports metrics, so an impl that costs nothing arrives without a
    // `costUsd` and adding `undefined` would make the run total NaN.
    this.childCost += outcome.metrics.costUsd ?? 0;
    // A failure travels as DATA (§5): the binding decides whether it flows or terminates.
    return isOk(outcome)
      ? { value: (outcome.value ?? null) as ResolvedValue }
      : { error: outcome.error.reason, failure: outcome.error };
  }

  /**
   * Run a compiled script's code — the `$script` operation (SCRIPTS.md §6.2).
   *
   * The code is the operation's own input, so it is part of the definition and hashed with it. It
   * runs from the entry the state was entered at, with the variables it was handed, inside an async
   * context holding this instance's {@link ScriptHost}: every `llm()` it makes is dispatched at a
   * site of its own and recorded, and a re-run after a restart is handed back what was recorded. What
   * it returns — the continuation — is the operation's value, which the state's outputs and its
   * mount's rules read like any other.
   */
  private async runScriptOp(
    instance: Instance,
    op: FunctionOp<InlineFamily>,
    opInputs: FunctionInputs,
    fail: (f: Failure, operationId?: string, metrics?: WorkflowMetrics) => Failure,
    index?: number,
  ): Promise<Failure | undefined> {
    const code = opInputs[SCRIPT_CODE_INPUT];
    const file = opInputs[SCRIPT_FILE_INPUT];
    if (typeof code !== "string" || typeof file !== "string") {
      return fail({ classification: "permanent", reason: "a script operation carries no code" });
    }
    const scope = this.callScope(instance, index);
    const operationId = tryScopedId(tryHashOperation(bindInputs(this.operationFor(instance, op), opInputs)), scope);
    const run = new ScriptRunState(instance.scriptCalls);
    const startMs = this.clock.now();
    const metrics = (): WorkflowMetrics => ({ durationMs: this.clock.now() - startMs, startMs, costUsd: run.spent, costSource: "unknown", childLlmCalls: run.calls });

    let value: unknown;
    try {
      await loadScriptContext();
      const segment = await this.segments.load(code, file);
      const vars: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(opInputs)) {
        if (key !== SCRIPT_CODE_INPUT && key !== SCRIPT_FILE_INPUT && key !== SCRIPT_CONTROL.entry) vars[key] = v;
      }
      // A state with several entries is told which; one with a single entry starts at it by default.
      const entry = typeof opInputs[SCRIPT_CONTROL.entry] === "number" ? (opInputs[SCRIPT_CONTROL.entry] as number) : undefined;
      // Code the compiler tracks writes in says so (`$tracksWrites`); any other is walked over what it read.
      const roots = this.untrackedRoots(instance, index, run, segment.tracksWrites === true, vars);
      value = await this.runSegment(instance, index, () => runWithScriptHost(this.scriptHost(instance, run), () => segment(vars, entry, instance.scope.proxy)), roots);
    } catch (e) {
      if (instance.abort.signal.aborted || instance.timedOut) {
        this.journalStash(instance, index);
        return undefined; // loop top handles
      }
      const failure = e instanceof ScriptCallError ? e.failure : { classification: "permanent" as const, reason: `the script threw: ${(e as Error)?.message ?? String(e)}` };
      // A failed `withSession` call's position rides where a prompt state's does (`usage.sessionRef`),
      // so a `catch` across the cut reads it the same way (SCRIPTS.md §9).
      const failedAt = e instanceof ScriptCallError ? e.session?.id : undefined;
      const settled = failedAt !== undefined ? { ...metrics(), sessionRef: failedAt } : metrics();
      this.settleNode(instance, index, operationNodeOf("error", settled, undefined, undefined, undefined));
      return fail(failure, operationId, settled);
    }
    const settled = metrics();
    this.settleNode(instance, index, operationNodeOf("success", settled, undefined, undefined, value as ResolvedValue));
    if (instance.abort.signal.aborted || instance.timedOut) {
      this.journalStash(instance, index);
      return undefined;
    }
    const failure = index === undefined ? this.acceptOpOutputs(instance, "function", value as ResolvedValue, op.output.kind) : undefined;
    if (failure) return fail(failure, operationId, settled);
    this.emit({
      type: "operation.completed",
      instanceId: instance.id,
      stateId: instance.stateId,
      op: "function",
      ...(index !== undefined ? { index } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
      metrics: settled,
      // No executor ran this, so no record holds it: the journal is where a loaded run reads it back.
      ...(isJsonValue(value) ? { value: value as JsonValue } : {}),
    });
    return undefined;
  }

  /**
   * The async context a FUNCTION call runs in: a script host for the calling instance, whose sites are
   * prefixed with the call's own — so a function module's `llm()` calls are recorded under the state
   * that called it, and two calls of one function keep their calls apart (SCRIPTS.md §11).
   */
  /**
   * Whether this engine can reach the script hooks at all: the host configured `scripts`, the bundle
   * holds a compiled script's code, or a registered function makes model calls of its own
   * (`callsModels`). Loading the hooks' async context is an import, which a run with none of these
   * does not wait on before it starts.
   */
  private usesScripts(): boolean {
    this.scriptsUsed ??=
      this.config.scripts !== undefined ||
      Object.values(this.config.bundle.states).some((def) => operationsOf(def).some((op) => op.kind === "function" && op.functionRef === SCRIPT_FUNCTION)) ||
      [...this.config.registry.functions.values()].some((entry) => entry.kind !== "pure" && entry.capabilities.callsModels === true);
    return this.scriptsUsed;
  }
  private scriptsUsed: boolean | undefined;

  private functionHost(instance: Instance, prefix: string): <T>(fn: () => T) => T {
    // Loaded by `run`/`loadRun`; a caller that dispatched without either has no scripts to serve.
    if (!hasScriptContext()) return (fn) => fn();
    const host = this.scriptHost(instance, new ScriptRunState(instance.scriptCalls, `${prefix}/`));
    return (fn) => runWithScriptHost(host, fn);
  }

  /** What a script's code reaches the engine through, for ONE instance (SCRIPTS.md §6). */
  private scriptHost(instance: Instance, run: ScriptRunState): ScriptHost {
    const total = instance.def.limits?.budget ?? null;
    const recordOnce = (kind: "log" | "phase", emit: (site: string) => void): void => {
      const site = run.site(kind);
      if (run.recordAt(site) === undefined) emit(site);
    };
    const recordedValue = (kind: "now" | "random" | "sleep", compute: () => number): number => {
      const site = run.site(kind);
      const recorded = run.recordAt(site);
      if (recorded !== undefined && typeof recorded.value === "number") return recorded.value;
      const value = compute();
      this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, outcome: "value", value });
      return value;
    };
    // A call's `renderUI` config, told after the call is made (`present`), recorded when it settles.
    const presented = new WeakMap<object, PresentHolder>();
    const held = (make: (holder: PresentHolder) => Promise<unknown>): Promise<unknown> => {
      const holder: PresentHolder = {};
      const made = make(holder);
      presented.set(made, holder);
      return made;
    };
    return {
      llm: (call, schema) => held((h) => this.scriptCall(instance, run, call, schema, h)),
      agent: (prompt, options, schema) => held((h) => this.scriptCall(instance, run, agentCall(prompt, options as AgentOptions, this.segments.agentDefaults), schema, h)),
      input: (options) => held((h) => this.scriptInput(instance, run, options, h)),
      // When it ends is recorded as it begins, as `now()` is — so a run taken up again wakes at the
      // moment it was going to, however long it was stopped.
      sleep: (options) => this.scriptSleep(instance, run, recordedValue("sleep", () => sleepUntil(options, this.clock.now())), options.label),
      workflow: (ref, args) => this.scriptWorkflow(instance, run, ref, args),
      call: (ref, args) => held((h) => this.scriptRegistryCall(instance, run, ref, args, h)),
      present: (target, config) => {
        const holder = target !== null && typeof target === "object" ? presented.get(target) : undefined;
        // A signal is no part of how a call is drawn, and the call is already made: it reaches nothing here.
        const { interrupt: _signal, ...drawn } = config as Record<string, JsonValue>;
        if (holder !== undefined) holder.config = drawn;
      },
      recorded: (name, fn) => this.scriptRecorded(instance, run, name, fn),
      // What the code handed to code nobody tracks: walked again at the segment's last record, since
      // that code may write it after it returns (an async function, after its first `await`).
      handed: (obj) => {
        run.handed.add(obj);
      },
      // `renderUI(<…/>)` (SCRIPTS.md §19): drawn at once — a render, not a call — and its id recorded,
      // so a replay of the segment draws nothing twice (a loaded run draws it again from the journal).
      draw: (fn, elementId, captured, scopeState, config) => {
        const site = run.site(`ui.draw:${elementId}`);
        const recorded = run.recordAt(site);
        if (recorded !== undefined && typeof recorded.value === "string") return recorded.value;
        const drawingId = this.drawElement(instance, fn, elementId, captured, scopeState, config as Record<string, unknown> | undefined);
        this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, outcome: "value", value: drawingId });
        return drawingId;
      },
      untilClosed: async (drawingId) => {
        const site = run.site("untilClosed");
        if (run.recordAt(site) !== undefined) return null;
        // Waiting on a person is no code running: a write from the window (a `$var` prop assigned)
        // lands while the script waits here, as it would while it waits on a call.
        this.activeSegments--;
        try {
          await this.waitClosed(instance, drawingId);
        } finally {
          this.activeSegments++;
        }
        this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, outcome: "value", value: null });
        return null;
      },
      phase: (title) => {
        run.phase = title;
        recordOnce("phase", (site) => this.emit({ type: "script.phase", instanceId: instance.id, stateId: instance.stateId, site, title }));
      },
      log: (message) => recordOnce("log", (site) => this.emit({ type: "script.log", instanceId: instance.id, stateId: instance.stateId, site, message })),
      now: () => recordedValue("now", () => this.clock.now()),
      random: () => recordedValue("random", () => Math.random()),
      // An interrupt id, recorded as `now()` is: a replay hands back the same one, so the calls a
      // resumed run registers under it are reached by the same signal as before.
      interruptSignal: () => {
        const site = run.site("interruptSignal");
        const recorded = run.recordAt(site);
        if (recorded !== undefined && typeof recorded.value === "string") return recorded.value;
        const value = `signal-${this.newInstanceId()}`;
        this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, outcome: "value", value });
        return value;
      },
      budget: {
        total,
        spent: () => run.spent,
        remaining: () => (total === null ? Number.POSITIVE_INFINITY : Math.max(0, total - run.spent)),
      },
    };
  }

  /**
   * One `llm()` call from a script (SCRIPTS.md §9, §11): lowered over the state's defaults, given a
   * site of its own, answered from the record when an earlier run of this code already made it, and
   * otherwise dispatched through the same path any embedded call takes — then journaled.
   */
  private async scriptCall(instance: Instance, run: ScriptRunState, call: LlmCall, schema: JsonSchema | undefined, holder?: PresentHolder): Promise<unknown> {
    return this.scriptDispatch(instance, run, lowerLlmCall(instance.stateId, instance.def.scriptDefaults, call, schema), holder);
  }

  /** One operation a script's code makes: sited, replayed from its record or dispatched, and journaled. */
  private async scriptDispatch(instance: Instance, run: ScriptRunState, lowered: LoweredCall, holder?: PresentHolder): Promise<unknown> {
    let key: string;
    try {
      key = hashOperation(lowered.op);
    } catch {
      key = `unhashable:${run.calls}`;
    }
    const site = run.site(key);
    const phase = lowered.phase ?? run.phase;
    const recorded = run.recordAt(site);
    let outcome: { value: unknown } | { failure: Failure };
    // A `withSession` call records the PAIR it handed the script, so a replay reads back the position —
    // and, failed, where its conversation ended, so a `catch` goes on after what it said.
    let paired = false;
    let failedAt: string | undefined;
    if (recorded !== undefined) {
      await run.release(site);
      run.spent += recorded.costUsd ?? 0;
      outcome = recorded.failure !== undefined ? { failure: recorded.failure } : { value: recorded.value };
      failedAt = recorded.session;
      paired = lowered.withSession === true;
    } else {
      if (run.calls >= this.segments.maxCalls) {
        throw new ScriptCallError({ classification: "permanent", reason: `the script made ${run.calls} calls — the limit is ${this.segments.maxCalls}` });
      }
      const total = instance.def.limits?.budget;
      if (total !== undefined && run.spent >= total) {
        throw new ScriptCallError({ classification: "permanent", reason: `the script's budget of $${total} is spent` });
      }
      run.calls++;
      let cost = 0;
      let sessionRef: string | undefined;
      const isolated = lowered.isolated ? `${instance.resourceKey}#isolated:${site}` : undefined;
      const answer = await this.runEmbeddedOp(instance, lowered.op, undefined, site, lowered.env, (m) => {
        cost = m.costUsd ?? 0;
        sessionRef = (m as { sessionRef?: string }).sessionRef;
      }, isolated);
      run.spent += cost;
      outcome = isPending(answer)
        ? { failure: { classification: "permanent", reason: "the call did not resolve" } }
        : "error" in answer
          ? { failure: answer.failure ?? { classification: "permanent", reason: answer.error } }
          : { value: lowered.withSession === true ? withSessionOf(lowered, answer.value, sessionRef) : answer.value };
      paired = lowered.withSession === true;
      if ("failure" in outcome && paired) failedAt = sessionRef;
      this.emit({
        type: "script.call.settled",
        instanceId: instance.id,
        stateId: instance.stateId,
        site,
        ...(lowered.label !== undefined ? { label: lowered.label } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(holder?.config !== undefined ? { present: holder.config } : {}),
        ...("failure" in outcome ? { outcome: "error" as const, failure: outcome.failure, ...(failedAt !== undefined ? { session: failedAt } : {}) } : { outcome: "value" as const, value: outcome.value as ResolvedValue }),
        costUsd: cost,
      });
    }
    if ("failure" in outcome) {
      if (lowered.hasFailureValue) return lowered.failureValue;
      throw new ScriptCallError(outcome.failure, failedAt);
    }
    return paired ? outcome.value : answerOf(lowered, outcome.value);
  }

  /**
   * One `input()` from a script (SCRIPTS.md §17): the host's registered `input` function, dispatched
   * and recorded like any call — so the run parks where the host's gate parks it, and a replay hands
   * back the message the person sent rather than asking them again.
   */
  private async scriptInput(instance: Instance, run: ScriptRunState, options: InputOptions, holder?: PresentHolder): Promise<unknown> {
    const { label, ...args } = options;
    const op = desugarOperation({ function: INPUT_FUNCTION, args: args as Record<string, JsonValue> }, instance.stateId);
    return this.scriptDispatch(instance, run, { op, env: { ...(environmentOf(instance.def) ?? {}) }, unwrap: false, hasFailureValue: false, isolated: false, label: typeof label === "string" ? label : "input()" }, holder);
  }

  /**
   * One `sleep()` from a script (SCRIPTS.md §17): the host's registered `sleep`, dispatched and recorded
   * like any call — or, where the host registered none, waited out here.
   */
  private async scriptSleep(instance: Instance, run: ScriptRunState, until: number, label: string | undefined): Promise<void> {
    const said = label ?? "sleep()";
    if (this.config.registry.functions.has(SLEEP_FUNCTION)) {
      const op = desugarOperation({ function: SLEEP_FUNCTION, args: { until: new Date(until).toISOString() } }, instance.stateId);
      await this.scriptDispatch(instance, run, { op, env: { ...(environmentOf(instance.def) ?? {}) }, unwrap: false, hasFailureValue: false, isolated: false, label: said });
      return;
    }
    const site = run.site("slept");
    if (run.recordAt(site) !== undefined) return run.release(site);
    // Nothing runs while it waits, as while it waits on a call: see `untilClosed`.
    this.activeSegments--;
    let came: boolean;
    try {
      came = await waitUntil(until, instance.abort.signal, () => this.clock.now());
    } finally {
      this.activeSegments++;
    }
    if (!came) throw new ScriptCallError({ classification: "canceled", reason: "the run was stopped while it slept" });
    this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, label: said, outcome: "value", value: null });
  }

  /**
   * A REGISTERED function a script imported from `$REGISTRY` (SCRIPTS.md §10): a function operation
   * with the call's one argument as its inputs by name, dispatched and recorded like any call.
   */
  private async scriptRegistryCall(instance: Instance, run: ScriptRunState, ref: string, args: readonly unknown[], holder?: PresentHolder): Promise<unknown> {
    // `get_ui_submit_value(<Ask … />)` (SCRIPTS.md §19): the element, evaluated where the question was
    // asked, is the component's name and its props — a variable passed as itself handed over as its value.
    const named = args.length === 1 && isUiElement(args[0]) ? questionOf(args[0]) : args[0];
    if (args.length > 1 || (named !== undefined && (named === null || typeof named !== "object" || Array.isArray(named)))) {
      throw new ScriptCallError({ classification: "permanent", reason: `'${ref}' takes its arguments by name — call it with one object` });
    }
    const op = desugarOperation({ function: ref, args: (named ?? {}) as Record<string, JsonValue> }, instance.stateId);
    return this.scriptDispatch(instance, run, { op, env: { ...(environmentOf(instance.def) ?? {}) }, unwrap: false, hasFailureValue: false, isolated: false, label: ref }, holder);
  }

  /**
   * Code a script imported `with { as: "operation" }` (SCRIPTS.md §10): run where it is called, and
   * RECORDED — so a re-run of the script's code reads the answer back rather than doing it again.
   */
  private async scriptRecorded(instance: Instance, run: ScriptRunState, name: string, fn: () => unknown): Promise<unknown> {
    const site = run.site(`recorded:${name}`);
    const recorded = run.recordAt(site);
    if (recorded !== undefined) {
      await run.release(site);
      if (recorded.failure !== undefined) throw new ScriptCallError(recorded.failure);
      return recorded.value;
    }
    try {
      const value = await fn();
      this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, label: name, outcome: "value", value: value as ResolvedValue });
      return value;
    } catch (e) {
      const failure: Failure = { classification: "permanent", reason: (e as Error)?.message ?? String(e) };
      this.emit({ type: "script.call.settled", instanceId: instance.id, stateId: instance.stateId, site, label: name, outcome: "error", failure });
      throw e;
    }
  }

  /**
   * A state CALLED from a script (SCRIPTS.md §10) — an imported state, or `workflow("…")`.
   *
   * It runs as a real instance under the calling one: journaled, on the board, resumable in its own
   * right. What differs from an entry the spine or a rule makes is who waits for it — the script
   * does, so its end triggers no round and moves no cursor, a failure is thrown into the script rather
   * than ending the state, and two calls to one state run side by side instead of one superseding the
   * other. Its answer is recorded at the call's site, so a re-run of the script's code is handed it back.
   */
  private async scriptWorkflow(instance: Instance, run: ScriptRunState, ref: unknown, args: unknown): Promise<unknown> {
    const stateId = typeof ref === "string" ? ref : undefined;
    const def = stateId !== undefined ? this.config.bundle.states[stateId] : undefined;
    if (stateId === undefined || def === undefined) {
      throw new ScriptCallError({ classification: "permanent", reason: `workflow(): no state '${String(ref)}' in this workflow — a script calls the states it imports or names with a literal` });
    }
    // Claude's `workflow(name, args)` hands the child ONE value; a state takes named inputs. A child
    // whose one input is `args` (a script whose body is its function) gets the value whole.
    const declared = Object.keys(def.inputs ?? {});
    const inputs: Record<string, ResolvedValue> =
      declared.length === 1 && declared[0] === "args"
        ? args === undefined ? {} : { args: args as ResolvedValue }
        : args === undefined || args === null ? {} : typeof args === "object" && !Array.isArray(args) ? (args as Record<string, ResolvedValue>) : (() => {
            throw new ScriptCallError({ classification: "permanent", reason: `'${stateId}' takes named inputs (${declared.join(", ")}) — call it with an object` });
          })();
    let key: string;
    try {
      key = `workflow:${stateId}:${sha256Hex(canonicalize(inputs as never))}`;
    } catch {
      key = `workflow:${stateId}:unhashable`;
    }
    const site = run.site(key);
    const recorded = run.recordAt(site);
    const whole = (def as { generated?: { whole?: string } }).generated?.whole;
    const answer = (outputs: Record<string, ResolvedValue> | undefined): unknown => (whole !== undefined ? outputs?.[whole] : outputs ?? {});
    if (recorded !== undefined) {
      await run.release(site);
      if (recorded.failure !== undefined) throw new ScriptCallError(recorded.failure);
      return recorded.value;
    }
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    instance.abort.signal.addEventListener("abort", cancel, { once: true });
    // The stopped run's instance for this call, when it had one and the answer never settled: a live
    // one CONTINUES, and a terminated one (the run stopped between its end and the answer's row) is
    // read — calling the state afresh would do its work twice.
    const attached = instance.called?.get(site);
    if (attached !== undefined) instance.called!.delete(site);
    let term: TerminationRecord;
    try {
      term =
        attached === undefined
          ? await this.runInstance(stateId, def, inputs, abort, stateId.split("/").pop(), instance, this.newInstanceId(), undefined, site)
          : attached.live
            ? await this.resumeInstance(attached, this.config.bundle.states[attached.stateId] ?? def, abort, instance)
            : await this.loadTerminated(attached, this.config.bundle.states[attached.stateId] ?? def, abort, instance).then((r) => ({
                outcome: r.outcome ?? "error",
                ...(r.outputs !== undefined ? { outputs: r.outputs } : {}),
                ...(r.failure !== undefined ? { failure: r.failure } : {}),
              }));
    } finally {
      instance.abort.signal.removeEventListener("abort", cancel);
    }
    const failure: Failure | undefined = term.outcome === "success" ? undefined : term.failure ?? { classification: "permanent", reason: `'${stateId}' ended ${term.outcome}` };
    const value = failure === undefined ? (answer(term.outputs) as ResolvedValue) : undefined;
    this.emit({
      type: "script.call.settled",
      instanceId: instance.id,
      stateId: instance.stateId,
      site,
      label: stateId,
      ...(failure !== undefined ? { outcome: "error" as const, failure } : { outcome: "value" as const, value: value as ResolvedValue }),
    });
    if (failure !== undefined) throw new ScriptCallError(failure);
    return value;
  }

  /** Dispatch a `FunctionOp` through the function registry (§7.4). */
  private async runFunctionOp(
    instance: Instance,
    op: FunctionOp<InlineFamily>,
    opInputs: FunctionInputs,
    fail: (f: Failure, operationId?: string, metrics?: WorkflowMetrics) => Failure,
    /** Which call of an operation LIST this is (SPEC §7.1d); absent for a single operation. */
    index?: number,
  ): Promise<Failure | undefined> {
    // A compiled script is the engine's own to run, never a registry entry (SCRIPTS.md §6.2).
    if (op.functionRef === SCRIPT_FUNCTION) return this.runScriptOp(instance, op, opInputs, fail, index);
    const entry: RegisteredFunction<ExecServices, WorkflowMetrics> | undefined = this.config.registry.functions.get(op.functionRef);
    if (!entry) {
      // Run-fatal, not a state outcome: a transition could otherwise keep re-entering the state (e.g.
      // §7.3's blocked → human_review) and loop forever.
      const failure = fail({
        classification: "permanent",
        reason: `state '${instance.stateId}' requires function '${op.functionRef}' but no such function is registered`,
      });
      this.fatal = failure;
      this.rootAbort?.abort();
      return failure;
    }

    // The execution ENVIRONMENT (session, tools, permissions) is a sibling of the op, never part of
    // it (§7.1). A delegated adapter enforces policy through its own callback, so its tools stay raw.
    const env = environmentOf(instance.def, index) ?? {};
    // The entry's capabilities are REQUIRED and total per variant (§2), so this reads a definite value
    // instead of falling through an `undefined` and silently defaulting the permission gate.
    const delegates = entry.kind === "runtime" && entry.capabilities.policyEnforcement === "callback";
    /**
     * The CONVERSATION a delegated agent runs in (DESIGN.md §1.6, SESSIONS.md §6).
     *
     * This used to be prompt-only, and the omission was silent in the worst way: an agent adapter
     * reads `ctx.session` to decide between resuming a handle and starting fresh, so with no request
     * stated here every delegated call started a NEW provider conversation while the workflow read as
     * though `session: "review"` had joined them up. Nothing failed; the agent just never remembered.
     *
     * `sessionResume` is the gate because it is the entry's own statement that it HAS a transcript
     * worth placing. A pure host function has none, and minting a conversation for one would put
     * empty records in the store for every helper call.
     */
    let session: SessionBinding | undefined;
    if (entry.kind === "runtime" && entry.capabilities.sessionResume) {
      const resolved = this.callSession(instance, index);
      // A `{ expr }` session that cannot be read is PERMANENT: retrying re-evaluates the same
      // expression against the same data and fails the same way.
      if ("error" in resolved) return fail({ classification: "permanent", reason: resolved.error });
      session = resolved;
    }
    // Tools, workspace and permissions key on the RESOURCE bundle, never on the conversation
    // position — a position moves on every call, and a `"session"`-scoped approval that moved with
    // it would cover exactly one operation (DESIGN.md §5.1). The two agree except when a session was
    // named by an EXPRESSION, where only the resolved binding knows the name it evaluated to.
    // A call of a LIST names its bundle through its own environment, as a binding's own call does.
    const resourceKey = session?.resourceKey ?? (index === undefined ? instance.resourceKey : this.bundleFor(instance, env));
    const toolsOrFailure = this.resolveTools(env, resourceKey, delegates, instance.id);
    if ("failure" in toolsOrFailure) return fail(toolsOrFailure.failure);

    const scope = this.callScope(instance, index);
    const services = await this.servicesFor(resourceKey, instance, toolsOrFailure.tools, session, toolsOrFailure.gate, scope, "function", toolsOrFailure.authored);
    // Errors are DATA (§4.2): the impl RESOLVES value-or-failure, so a 429 raised inside a registered
    // function keeps its classification instead of being reconstructed from `err.name` — which is what
    // made every non-`AbortError` permanently failed, retry machinery and all.
    //
    // `bindInputs` writes the resolved inputs onto the op first: the executor reads them off the op
    // and has no view of the instance they were resolved against.
    // Hashed HERE, over exactly the value the executor stack receives, and folded with the same
    // scope the record layer was handed — so the settled events and the record share a key
    // (`scopedOperationId`), each side computing it independently. An unhashable op (a live stream
    // input, which `hashOperation` refuses by design) folds the record layer's own sentinel instead.
    const dispatched = bindInputs(this.operationFor(instance, op), opInputs);
    const operationId = tryScopedId(tryHashOperation(dispatched), scope);
    // A function module may call the script hooks (SCRIPTS.md §11, `"function"` mode): it runs inside
    // a host for THIS instance, so an `llm()` it makes is dispatched and recorded here.
    // A registered function is code nobody compiled: what it is handed — its inputs, and the variables
    // they were read from — is walked at every record until it returns, and at the one after (SPEC §4.8).
    const release = this.varSpace.hold([...Object.values(opInputs), ...[...(instance.callReads?.get(index ?? -1)?.keys() ?? [])].map((key) => this.valueOfKey(key))]);
    let outcome: Awaited<ReturnType<Executor<ExecServices, WorkflowMetrics>["start"]>["result"]>;
    try {
      const handle = this.functionHost(instance, `${op.functionRef}@${scope.sequence}`)(() => this.operations.start(dispatched, services));
      if (this.config.onFunctionPartial !== undefined) void this.tapValues(handle, instance, op.functionRef);
      outcome = await handle.result;
    } finally {
      release();
    }
    // An impl that reports what it cost (a delegated agent bills inside its own loop) rolls up here,
    // exactly as a prompt op's outcome does — otherwise the spend of the most expensive thing in the
    // graph is the one thing the run's metrics never see. `childLlmCalls` counts LLM calls: a prompt op
    // IS one such call — hence the `1 +` on that path — but a function op is NOT. A pure helper or any
    // non-LLM function makes zero, so an ABSENT count means zero LLM calls, not one that went unreported.
    // (The field was `childCalls` when it came from findmyprompt, where a function only ever ran in
    // service of a call, so a missing count implied 1; here that assumption invents a call that never ran.)
    const metrics = outcome.metrics;
    if (metrics) {
      this.childLlmCalls += metrics.childLlmCalls ?? 0;
      // `?? 0` because the dispatcher ALWAYS reports metrics — it frames every execution with its own
      // `startMs`/`durationMs` — where the impl called directly reported none at all. An impl that
      // costs nothing therefore now arrives as timing without a `costUsd`, and adding `undefined`
      // would turn the run's rollup into NaN. `WorkflowMetrics` types the field as required, which is
      // true of a metrics record an impl BUILDS and not of one the dispatcher frames around it.
      this.childCost += metrics.costUsd ?? 0;
    }
    // The operation NODE carries no `session`, which is the same fact `operationNodeSchema` states in
    // the type: `operation.output.session` is prompt-only, so reaching for it on a `ui` gate is an
    // authoring error rather than a runtime undefined.
    //
    // Not the same claim as "a function op has no conversation" — a delegated agent plainly does, and
    // now runs in one (above). Publishing its END POSITION as a node output is a separate change: the
    // loader has no registry, so it cannot tell a delegated adapter from a host helper, and widening
    // the type for every function op would trade a load-time error for a value that is usually
    // undefined. Wiring one agent's conversation into a later state is done by NAME today.
    this.settleNode(
      instance,
      index,
      operationNodeOf(isOk(outcome) ? "success" : "error", metrics, modelOfOp(op), undefined, isOk(outcome) ? outcome.value : undefined),
    );
    if (instance.abort.signal.aborted || instance.timedOut) {
      // The CUT is visible now. This used to return with no event at all, so a stopped call's
      // journal ended at `operation.started` and a run parked on a person read exactly like one
      // that hung. The call settled — the executor classifies a cut as `interrupted` and keeps the
      // partial — so the journal says so, and the loop top still owns what happens to the instance.
      this.emitAbortedSettle(instance, "function", operationId, outcome, metrics, index);
      return undefined; // loop top handles
    }
    if (!isOk(outcome)) return fail(outcome.error, operationId, metrics);
    // The op's declared output KIND decides how its value is read — a `blob` output IS the value
    // (bytes), any other kind is a record of named outputs. Omitting it here left the blob branch
    // unreachable from the function path, so a function op producing a `Uint8Array` failed with "did
    // not produce required output" about the file it had just produced (§7.1). A LIST's result is
    // read through its outputs' bindings alone (§7.1d), so a call of one pours nothing.
    const failure = index === undefined ? this.acceptOpOutputs(instance, "function", outcome.value, op.output.kind) : undefined;
    if (failure) return fail(failure, operationId, metrics);
    this.emit({
      type: "operation.completed",
      instanceId: instance.id,
      stateId: instance.stateId,
      op: "function",
      ...(index !== undefined ? { index } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
      ...(metrics !== undefined ? { metrics } : {}),
    });
    return undefined;
  }

  /** Dispatch a `PromptOp` through the registered prompt runner (§6/§7.4). */
  private async runPromptOp(
    instance: Instance,
    op: PromptOp<InlineFamily>,
    opInputs: FunctionInputs,
    fail: (f: Failure, operationId?: string, metrics?: WorkflowMetrics) => Failure,
    /** Which call of an operation LIST this is (SPEC §7.1d); absent for a single operation. */
    index?: number,
  ): Promise<Failure | undefined> {
    const promptExecutor = this.config.prompt;
    if (!promptExecutor) {
      return fail({ classification: "permanent", reason: "this workflow contains a prompt state but no prompt executor is wired in (EngineConfig.prompt)" });
    }

    const env = environmentOf(instance.def, index) ?? {};
    // The two halves one `sessionId` used to be (DESIGN.md §1.6).
    //
    // `session.id` is the CONVERSATION — which transcript this call joins. A declared name joins that
    // stream; `null` and absent each start a fresh one. Absent no longer falls back to a shared
    // "default", because an implicit process-wide transcript is what drove unbounded context growth:
    // the SPEC §4.7 "threads across states" behaviour is now something an author asks for by naming a
    // session, not something every undeclared state opts into.
    //
    // `session.resourceKey` is the RESOURCE BUNDLE — workspace, permission ledger, approval scope. It
    // is inherited from the enclosing instance and does not move when the conversation does, which is
    // what keeps one worktree and one set of approvals across a retry, a loop iteration or a fork.
    const session = this.callSession(instance, index);
    // A `{ expr }` session that cannot be read is PERMANENT: retrying re-evaluates the same
    // expression against the same instance data and fails the same way.
    if ("error" in session) return fail({ classification: "permanent", reason: session.error });

    // The `user` slot holds the prompt text. A REUSABLE prompt is a reference to a file, resolved
    // at load time (REFERENCES.md §7.1), so by here there is only ever one kind of prompt — which is
    // what let `registry.skills` and its half-built resolution path be deleted outright.
    const rendered = this.renderTemplate(op.user, instance, opInputs);
    /**
     * Mirrored for `{ conversation }` bindings (§7.5), which resolve synchronously and cannot await —
     * and for nothing else. The prompt does NOT carry a rendering of the conversation any more.
     *
     * It used to, under `environment.conversation.mode`, and that mode was answering a question the
     * layer below already answers better: `applySession` resumes a provider session, branches one
     * server-side, or replays the turns as messages, choosing by the adapter's own capabilities. The
     * preamble was a second copy of whichever of those had already happened — and because it travelled
     * inside `op.user`, the session layer recorded it as the turn that was asked, so the NEXT preamble
     * rendered it back. One measured run went 8.4k → 403k → 1.13M → 2.55M characters over four passes
     * and died holding three passes of finished work.
     */
    await this.readTranscript(session.id);

    // Whether THIS call's tools stay raw is the answering executor's fact, not the op kind's. A prompt
    // op dispatches on its model prefix, and a `claude-cli/…` route is a delegated agent exactly as a
    // registered adapter is — it runs its own loop and authorizes through its native callback. This
    // used to be hard-coded `false`, which had two silent consequences on an agent-served prompt state:
    // the tools it was handed were permission-WRAPPED (a second gate under the callback that is the
    // gate), and — worse — the {@link ToolGate} was never published at all, so the state's authored
    // modes, its `permissions.profile` and the run's ledger were all invisible to the one enforcement
    // channel a delegated transport has. The agent ran under nothing but its own defaults.
    const toolsOrFailure = this.resolveTools(env, session.resourceKey, this.delegatesPolicy(promptExecutor, op), instance.id);
    if ("failure" in toolsOrFailure) return fail(toolsOrFailure.failure);
    const tools = toolsOrFailure.tools;

    // The op the runner receives is the authored one with its bindings RESOLVED: the rendered
    // prompt in `user`, and the state's produced outputs as the structured-output contract.
    //
    // A BLOB-kind op output is the exception (§7.1): the operation produces bytes, not a JSON record
    // of named outputs, so overwriting its schema with the object contract would ask a model for JSON
    // and then hand back a file. Its schema is left alone and the bytes fill the single produced slot.
    //
    // A call of a LIST is never handed the state's outputs as its contract: the state's outputs read
    // the list's result through their bindings, and each call says what it returns itself (§7.1d).
    const producedSlots = index === undefined ? this.producedOutputSlots(instance.def) : {};
    const produced = op.output.kind === "blob" ? undefined : buildOutputSchema(producedSlots, instance.def);
    const resolvedOp: PromptOp<InlineFamily> = {
      ...withPictures(instance.def, op, opInputs),
      user: rendered,
      output: { ...op.output, ...(produced !== undefined ? { schema: produced } : {}) },
    };

    // The per-call ENVIRONMENT the old `PromptOpEnvironment` carried — tools, the time budget,
    // cancellation — are `ExecServices` fields now, which is why that type could be deleted outright.
    // The gate rides along exactly as it does on the function path: inert for a composed transport,
    // and the ONLY carrier of authored modes and the session profile for a delegated one.
    const scope = this.callScope(instance, index);
    const services = await this.servicesFor(session.resourceKey, instance, tools, session, toolsOrFailure.gate, scope, "prompt", toolsOrFailure.authored);
    // An authored `limits.timeout` reaches the call as CANCELLATION. It used to be published as
    // `services.timeoutMs`, which only an executor that knew to read it honoured — and which the llm
    // layer turned straight back into `AbortSignal.timeout(...)` anyway. Folding it into the signal
    // bounds every executor, including ones that read nothing but `abortSignal`.
    if (instance.def.limits?.timeout !== undefined) {
      const bound = AbortSignal.timeout(instance.def.limits.timeout * 1000);
      services.abortSignal = services.abortSignal ? AbortSignal.any([services.abortSignal, bound]) : bound;
    }
    // Hashed over the op the executor stack receives and folded with the dispatch scope — the
    // settled events' join to its record, computed by each side independently.
    const operationId = tryScopedId(tryHashOperation(resolvedOp), scope);
    let outcome;
    try {
      const handle = promptExecutor.start(resolvedOp, services);
      if (this.config.onPartial !== undefined) void this.tapPartials(handle, instance, index);
      outcome = await handle.result;
    } catch (e) {
      // An executor must not reject for unit failures; a rejection is a bug — normalized here so the
      // workflow still degrades per SPEC §3.3.
      return fail({ classification: "permanent", reason: `prompt executor rejected: ${(e as Error).message}` }, operationId);
    }
    this.childLlmCalls += 1 + (outcome.metrics.childLlmCalls ?? 0);
    this.childCost += outcome.metrics.costUsd;
    // Recorded whether the call SUCCEEDED or not, and before the checks below can return: a failed
    // call is exactly when a guard most wants to read what it cost and where the conversation ended
    // up, and a node written only on the happy path would be missing then.
    const published = this.publish(services.session, session);
    this.settleNode(
      instance,
      index,
      operationNodeOf(isOk(outcome) ? "success" : "error", outcome.metrics, modelOfOp(resolvedOp), published, isOk(outcome) ? outcome.value : undefined),
    );
    if (instance.abort.signal.aborted || instance.timedOut) {
      // Same as the function path: the cut settles in the journal instead of vanishing after
      // `operation.started`, and the loop top still owns the instance's fate.
      this.emitAbortedSettle(instance, "prompt", operationId, outcome, outcome.metrics, index);
      return undefined; // loop top handles
    }

    // A FAILED call contributes nothing to the transcript. It ran before this check and a failure
    // carries no `value`, so the assistant turn was the literal string "null" — and under the default
    // `full_history` mode every later state in the session then read that back in its preamble.
    if (!isOk(outcome)) return fail(outcome.error, operationId, outcome.metrics);

    // Conversation artifact (SPEC §4.7): the exchange is already in the session, because the session
    // layer RECORDED the call — one write, not two. The engine used to synthesize a user turn and a
    // stringified assistant turn here, which threw away every tool call and reasoning part in between
    // and is exactly what the append-only model replaced. All that remains is re-reading, so a
    // `{ conversation }` binding in this state's outputs sees what the call just added.
    await this.refreshTranscript(published.id, session.id, published.end.id);

    const failure = index === undefined ? this.acceptOpOutputs(instance, "prompt", (outcome.value ?? null) as ResolvedValue, op.output.kind) : undefined;
    if (failure) return fail(failure, operationId, outcome.metrics);
    this.emit({
      type: "operation.completed",
      instanceId: instance.id,
      stateId: instance.stateId,
      op: "prompt",
      ...(index !== undefined ? { index } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
      metrics: outcome.metrics,
    });
    return undefined;
  }

  /**
   * Whether the executor that will answer this op enforces policy through its OWN callback — the
   * per-op question `capabilitiesFor` exists to answer.
   *
   * A function op's answer is on its registry entry; a PROMPT op's is on whichever route its model
   * prefix dispatches to, and only the executor tree knows that. One static record standing in for a
   * router whose routes disagree (a provider enforces nothing; a `claude-cli` route enforces by
   * callback) is exactly the degradation {@link Executor.capabilitiesFor} documents — so this reads
   * the per-op answer and falls back to the static record only where no per-op answer exists.
   */
  private delegatesPolicy(executor: Executor<ExecServices, WorkflowMetrics>, op: Operation<InlineFamily>): boolean {
    return (executor.capabilitiesFor?.(op) ?? executor.capabilities).policyEnforcement === "callback";
  }

  /**
   * Resolve the environment's declared tool NAMES through `registry.tools` into executables, and
   * apply the permission gate (DESIGN §5.1, "Enforcement").
   *
   * Two shapes, per the executing entry's `policyEnforcement`:
   *
   *  - COMPOSED (`config`/`none`): every tool is WRAPPED, so a call is authorized by profile × mode
   *    on its way through. The plan-exit gate is injected while the session is in `plan`.
   *  - DELEGATED (`callback`): the tools stay RAW — the adapter runs its own loop and authorizes
   *    through its native callback, and wrapping here as well would double-gate — and a {@link ToolGate}
   *    is published instead. The gate is what carries the authored modes across that boundary. Without
   *    it "raw" meant the state's own `permissions` block went NOWHERE: the adapter read the
   *    workflow-wide baseline only, so a per-tool `deny` or `smart` written on the state was
   *    configured, displayed, and ignored.
   */
  private resolveTools(
    env: ExecEnvironmentDecl,
    sessionId: string,
    delegatesPermissions: boolean,
    /** The instance whose operation this is — stamped on every request its approver sees (`approverOf`). */
    instanceId: string,
  ): { tools?: Record<string, Tool>; gate?: ToolGate; authored?: LiteralPermissions } | { failure: Failure } {
    const approve = approverOf(this.config.permissions?.approve, instanceId);
    /**
     * The GATE's escalation channel, falling back to the services seam.
     *
     * `createWorkflowExecutor` forwards the caller's ctx as `config.services` and never sets
     * `config.permissions` — so reading only `permissions.approve`, as this used to, meant the
     * PRODUCTION path never built a gate at all: a delegated adapter's callback fell through to the
     * bare approver, and every authored mode, `smart` rule and `permissions.profile` on that path
     * was configured, displayed, and ignored.
     *
     * The COMPOSED wrapping below still keys on `permissions.approve` alone, deliberately: a host
     * that publishes an approver on services but no engine-level permissions gets exactly the tool
     * behaviour it always had (raw, self-gating where the tool chooses to), while the gate — which
     * only a delegated adapter consults — now exists to carry the profile and the modes across.
     */
    const escalate = approve ?? approverOf(this.config.services?.approve, instanceId);
    // Seeded whichever way the policy is enforced. It used to happen on the wrapping path only, so a
    // DELEGATED state authoring `profile: "read-only"` ran under `full` — the ledger's default —
    // before any of the rest of this had a chance to matter.
    // LITERAL by the time anything runs: a bound profile (SPEC §5.3) was written in at entry.
    const permissions = literalPermissions(env);
    if (permissions?.profile) this.permissions.seedProfile(sessionId, permissions.profile);

    // An array by the time anything runs: a BOUND tool list (SPEC §5.3) was written in at entry.
    const named = Array.isArray(env.tools) ? env.tools : [];
    const tools: Record<string, Tool> = {};
    for (const name of named) {
      const tool = this.config.registry.tools.get(name);
      if (!tool) return { failure: { classification: "permanent", reason: `tool '${name}' is not registered` } };
      tools[name] = tool;
    }
    const some = Object.keys(tools).length > 0;
    // The block itself, beside whatever decides through it — see `ExecServices.authored`. Published
    // with or without an approver: an executor shaping its agent up front needs the statement even
    // where no gate is built.
    const stated = permissions !== undefined ? { authored: permissions } : {};
    if (!escalate) return some ? { tools, ...stated } : stated;

    /**
     * The gate, built for EVERY enforcement style rather than only the delegated one.
     *
     * A composed runtime never calls it — its tools are wrapped below and the wrapping is the gate —
     * so publishing it there is inert. What it is not is useless: `ToolGate.profile` is the only way
     * the session's profile reaches an adapter at all, and `codex exec` acts on the profile and on
     * nothing else. Withholding it from `config` adapters would keep the one transport that has no
     * per-tool gate from honouring the one thing it CAN honour.
     *
     * Built even with NO declared tools, because a delegated agent's own built-ins are the calls that
     * most need answering for — they are the ones we never registered and cannot wrap.
     */
    const smart = this.config.permissions?.smart ?? this.config.services?.policy?.smart;
    const customProfiles = this.config.permissions?.profiles ?? this.config.services?.policy?.profiles;
    // The host's own per-call narrowing (a path sandbox, a URL allow-list), read off the policy the
    // same way `smart` and `profiles` are. It composes as a narrowing inside `decideToolCall`, so a
    // policy that supplies none changes nothing.
    const scopeOf = this.config.permissions?.scopeOf ?? this.config.services?.policy?.scopeOf;
    // And what the agent is told when a call is refused, the same way: one refusal reads the same
    // through the gate and through a wrapped tool.
    const refusal = this.config.permissions?.refusal ?? this.config.services?.policy?.refusal;
    /**
     * The block a call is decided under, asked at EACH decision — the host's word on this operation
     * as it stands now (`ExecPolicy.permissionsOf`), else what the state declared. Read through by the
     * gate and by every wrapped tool below, so a host that changes a running state's permissions has
     * the very next call decided under them.
     */
    const permissionsOf = this.config.permissions?.permissionsOf ?? this.config.services?.policy?.permissionsOf;
    const blockNow = (): LiteralPermissions | undefined =>
      permissionsOf === undefined ? permissions : (permissionsOf({ sessionId, instanceId }, permissions) as LiteralPermissions | undefined);
    const registered = Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { readOnly: tool.readOnly }]));
    const gate = createToolGate(() => {
      const block = blockNow();
      return {
        ledger: this.permissions,
        sessionId,
        approve: escalate,
        tools: registered,
        ...(block !== undefined ? { authored: block } : {}),
        ...(smart !== undefined ? { smart } : {}),
        ...(customProfiles !== undefined ? { profiles: customProfiles } : {}),
        ...(scopeOf !== undefined ? { scopeOf } : {}),
        ...(refusal !== undefined ? { refusal } : {}),
      };
    });

    if (delegatesPermissions) return { ...(some ? { tools } : {}), gate, ...stated };
    // Composed, but the host wired no engine-level approver: the tools stay RAW — the documented
    // "without an approver, tools are handed over unguarded" rule, unchanged — and the gate still
    // travels for anything that reads only it.
    if (!approve) return { ...(some ? { tools } : {}), gate, ...stated };
    if (!some) return { gate, ...stated };
    // OWN entries only. These are authored/host-supplied maps keyed by TOOL NAME, so a tool called
    // `constructor` or `toString` used to resolve its permission mode — and its smart-approval rule
    // — to a prototype member, handing a FUNCTION to a permission decision. Far-fetched input, but
    // "does it fail open?" is not a question worth leaving open on this path.
    const authoredMode = (block: LiteralPermissions | undefined, name: string): PermissionMode | undefined =>
      (block?.tools !== undefined && Object.hasOwn(block.tools, name) ? block.tools[name] : undefined) ?? block?.default;
    const guarded: Record<string, Tool> = {};
    for (const [name, tool] of Object.entries(tools)) {
      guarded[name] = withPermission(tool, () => {
        const block = blockNow();
        return {
          ledger: this.permissions,
          sessionId,
          toolName: name,
          approve,
          authoredMode: authoredMode(block, name),
          smart: smart !== undefined && Object.hasOwn(smart, name) ? smart[name] : undefined,
          profiles: customProfiles,
          // The SAME narrowing the gate applies — a wrapped tool and a delegated one are two routes to
          // one decision, and binding only one would be a sandbox with a door in it.
          scopeOf,
          ...(refusal !== undefined ? { refusal } : {}),
          // This state's own authored block, so a host layering a floor under a per-state table can
          // see both at the moment of decision.
          ...(block !== undefined ? { authored: block } : {}),
        };
      });
    }
    if (this.permissions.resolveProfile(sessionId) === "plan") {
      guarded["exit_plan"] = planExitTool({ ledger: this.permissions, sessionId, approve });
    }
    return { tools: guarded, gate, ...stated };
  }

  /** The services one operation runs with: its resource bundle's workspace, its tools, its cancellation. */
  /**
   * The settle event for a call that was running when the run was cut — emitted only when the call
   * HONESTLY settled.
   *
   * A completed answer that raced the abort is still a completion, and an `interrupted` failure is
   * the transport saying the turn was cut with its partial kept — both are facts worth a journal
   * line, where the old path ended every cut call's trail at `operation.started`. A `canceled`
   * failure is different: it is the abort's own unwinding reported back, nothing about the call
   * settled, and staying silent keeps the "started and never settled" signature the frontier reads.
   */
  private emitAbortedSettle(
    instance: Instance,
    op: OperationKind,
    operationId: string | undefined,
    outcome: { value?: unknown; error?: Failure },
    metrics: WorkflowMetrics | undefined,
    /** Which call of an operation LIST settled (SPEC §7.1d); absent for a single operation. */
    index?: number,
  ): void {
    const at = index !== undefined ? { index } : {};
    if (isOk(outcome as never)) {
      this.emit({
        type: "operation.completed",
        instanceId: instance.id,
        stateId: instance.stateId,
        op,
        ...at,
        ...(operationId !== undefined ? { operationId } : {}),
        ...(metrics !== undefined ? { metrics } : {}),
      });
      return;
    }
    const failure = (outcome as { error: Failure }).error;
    if (failure.classification !== "interrupted") return;
    this.emit({
      type: "operation.failed",
      instanceId: instance.id,
      stateId: instance.stateId,
      op,
      ...at,
      ...(operationId !== undefined ? { operationId } : {}),
      failure,
      ...(metrics !== undefined ? { metrics } : {}),
    });
  }

  /** The scope of the state's own operation — site 0, by definition (one op per state, SPEC §7.1). */
  private stateOpScope(instance: Instance): OperationScope {
    return { instanceId: instance.id, sequence: 0 };
  }

  /**
   * The scope of a CALL made from inside this instance — a guard, an embedded op, a deferred wait.
   *
   * Keyed by the call's content hash, assigned on first sight: a re-evaluation at one site (a
   * guard's third round asking the same question) reuses its number and therefore its record
   * identity, while a different ask never shares one. An unkeyable call (a live stream input, which
   * `hashOperation` refuses) gets a fresh anonymous site — it names this dispatch and claims nothing
   * about content, which is exactly true of a stream.
   */
  private callSiteScope(instance: Instance, siteKey: string | undefined): OperationScope {
    if (siteKey === undefined) return { instanceId: instance.id, sequence: instance.nextSite++ };
    let sequence = instance.sites.get(siteKey);
    if (sequence === undefined) {
      sequence = instance.nextSite++;
      instance.sites.set(siteKey, sequence);
    }
    return { instanceId: instance.id, sequence };
  }

  private async servicesFor(
    resourceKey: string,
    instance: Instance,
    tools?: Record<string, Tool>,
    session?: SessionBinding,
    /** The delegated permission gate, when this call has one — see {@link resolveTools}. */
    gate?: ToolGate,
    /** The dispatch site this call is made from — with `opKind`, arms the record layer's seam. */
    scope?: OperationScope,
    opKind?: OperationKind,
    /** The operation's resolved permission block, when its environment carries one — see {@link resolveTools}. */
    authored?: LiteralPermissions,
    /** The call's site key — a script's `<content hash>#<k>` — named on its dispatch, so a reader can pair the two. */
    site?: string,
  ): Promise<ExecServices> {
    const services = this.childServices(instance.id);
    if (gate !== undefined) services.gate = gate;
    // Set or CLEARED, for the reason the dispatch scope below is: for a sub-workflow the copied
    // bundle IS the parent dispatch's ctx, and the parent's block is not this operation's statement.
    if (authored !== undefined) services.authored = authored;
    else delete services.authored;
    // The dispatch scope and its callback — set or CLEARED unconditionally, because `childServices`
    // copies the host-provided bundle, and for a sub-workflow that bundle IS the parent dispatch's
    // ctx: an inherited scope would stamp the parent's site onto every nested call.
    if (scope !== undefined && opKind !== undefined) {
      services.scope = scope;
      // hw's half of the dispatch seam: the record layer fires this AFTER the row is inserted and
      // BEFORE the provider call, so this event never names a row that was not written.
      // A call of an operation LIST dispatches at `-index` (`callScope`), which is how its row says
      // which call it was (SPEC §7.1d).
      const index = isOperationList(instance.def.operation) && scope.sequence <= 0 ? Math.abs(scope.sequence) : undefined;
      services.onDispatch = (dispatch): void =>
        this.emit({
          type: "operation.dispatched",
          instanceId: instance.id,
          stateId: instance.stateId,
          op: opKind,
          ...(index !== undefined ? { index } : {}),
          operationId: dispatch.id,
          ...(site !== undefined ? { site } : {}),
        });
    } else {
      delete services.scope;
      delete services.onDispatch;
    }
    // RESOLVED HERE, not stated as a request for a layer below to resolve.
    //
    // The engine used to publish `ctx.sessionRequest` — which conversation, and whether to branch —
    // and leave the lookup to a composed layer, on the principle that a requester must not claim to
    // know where a conversation currently sits. The principle holds; what changed is that resolving
    // IMMEDIATELY BEFORE dispatch is not claiming anything: nothing is stored, nothing is guessed, and
    // the answer is a frame old rather than a stack-depth old.
    //
    // What it buys is that the executor is handed a POSITION — a provider handle and an append/fork
    // decision, which are the only session facts a prompt call actually consumes — instead of a
    // request it has no use for. A services bundle should carry what the executor needs to make the
    // call, and `sessionRequest` never met that test.
    const sessions = this.sessions();
    if (session !== undefined && sessions !== undefined) {
      services.session = await sessions.resolve({
        ref: session.id,
        ...(session.fork ? { fork: true } : {}),
        // Stable across replays, so a re-run lands on the conversation it landed on before rather
        // than minting a second one beside it (DESIGN.md §5.1).
        seed: `${instance.stateId}:${session.id}`,
      });
    }
    // Per-BUNDLE workspace (DESIGN §5.1, "Sessions: the run-scoped resource bundle"): states sharing a
    // resource key share one; a fan-out can isolate each branch (e.g. its own worktree) via
    // `workspaceFor`. Falls back to the run-level `services.workspace` when the host provides none.
    //
    // Keyed on the resource bundle rather than the conversation, deliberately: a conversation position
    // changes on every call, so keying a workspace on it would hand each operation its own worktree —
    // which §5.1 rules out: forking branches the CONVERSATION, not the filesystem.
    //
    // The position PROVIDES (NAMES.md §4): the engine says which workspace — the key, and what the
    // author configured the name with (`names.impl: { "from": "main" }`) — and what a workspace IS
    // stays the host's. The run's own bundle has no name, and so nothing beside its key.
    const name = this.workspaceNames.get(resourceKey);
    const declared = name === undefined ? undefined : { name: name.$ref, configuration: (this.config.bundle.states[name.$in]?.names?.[name.$ref] ?? {}) as JsonValue };
    const workspace = this.config.workspaceFor?.(resourceKey, declared) ?? services.workspace;
    if (workspace !== services.workspace) services.workspace = workspace;
    if (tools !== undefined) services.tools = tools;
    // A registered async function's only channel to the caller is the ctx, so cancellation rides here.
    services.abortSignal = instance.abort.signal;
    return services;
  }

  /**
   * What one operation's `session` declaration resolves to for THIS instance (DESIGN.md §1.6).
   *
   * The four-way order in the document collapses to the three cases {@link resolveSession} handles,
   * because the environment merge has already run: an ancestor's `environment.session` arrives as
   * this operation's own `session`, and a nearer `null` has already beaten it.
   *
   * `positionOf` is the seam the instance-scoped invariant (DESIGN.md §1.6) lives behind. It answers
   * "where does THIS instance think that named stream currently is", and it must never become a
   * global name → head map: a restarted state has to re-resolve to the position it started from, so
   * that the append the failed attempt made turns the retry into a fork from the right place rather
   * than stacking it on top of the failure. Until positions exist (step 5), a name IS its own
   * position and every instance agrees — which is exactly today's behaviour, and the reason this step
   * can land before the store does.
   */
  private sessionFor(
    instance: Instance,
    /** A binding's own environment (SPEC §4.2), when a CALL asks — else the instance's. */
    environment?: ExecEnvironmentDecl,
    /** What a fresh conversation is keyed on: the instance, or one call site inside it. */
    freshKey: string = instance.id,
  ): SessionBinding | { error: string } {
    const env = environment ?? environmentOf(instance.def) ?? {};
    // NORMALIZED by the loader (`normalizeSession`), so a name arriving here already carries the
    // scope of the state that WROTE it — including one an ancestor's `environment` supplied, which
    // is the case the origin-time normalization exists for: after the merge a root's declaration and
    // a leaf's are the same value, and only the loader could still tell them apart.
    let declared = env.session as NormalizedSession | undefined;
    // The `{ $expr }` spelling is the only one evaluated rather than read, and it has to be, because
    // a ref is a RUN-TIME value: `children.plan.operation.output.session` does not exist until
    // `plan` has run, so a static field could never carry one. Evaluated against THIS instance, so
    // a re-entered or looped state re-reads the position its own attempt should continue from.
    if (isSessionExpr(declared)) {
      const written = declared as SessionExpr;
      const expr = written.$expr;
      const resolved = resolveRef(this.exprRef(expr), this.scopeFor(instance));
      // PENDING means the producing operation is still in flight. That is a wiring mistake rather
      // than something to wait on here: the consumer's own dataflow join is what parks on a running
      // producer, and by the time an operation is being dispatched its inputs have settled.
      if (isPending(resolved)) return { error: `session expression '${expr}' reads an operation that has not finished` };
      if (isResolveError(resolved)) return { error: `session expression '${expr}': ${resolved.error}` };
      const outcome = sessionFromExpr(written, resolved.value);
      if ("error" in outcome) return outcome;
      declared = outcome.session;
    }
    return resolveSession(declared, {
      instanceId: freshKey,
      inheritedResourceKey: this.bundleFor(instance, environment),
      positionOf: () => undefined,
      // The scope seam: a name is qualified by a state, and the state resolves to the nearest
      // ENCLOSING INSTANCE of it. Starting at `instance` rather than its parent because the
      // commonest scope by far is the writer itself, which for a bare name is this very state.
      anchorOf: (stateId) => anchorPathOf(instance, stateId),
    });
  }

  /**
   * The resource bundle one CALL runs in: the instance's, unless the binding that made the call wrote
   * a `workspace` of its own (SPEC §4.2) — a layer over the state's, like the rest of its environment.
   */
  private bundleFor(instance: Instance, environment?: ExecEnvironmentDecl): string {
    const declared = environment?.workspace as NormalizedWorkspace | undefined;
    if (declared === undefined) return instance.resourceKey;
    if (isFreshWorkspace(declared)) return freshWorkspaceKey(anchorPathOf(instance, declared.$in) ?? declared.$in);
    const key = keyOfScopedName(declared, (stateId) => anchorPathOf(instance, stateId));
    this.workspaceNames.set(key, declared);
    return key;
  }

  /**
   * What a finished call publishes as `operation.output.session` — see {@link PublishedSession}.
   *
   * Built from what the STORE resolved, never from the declaration: the declaration says which
   * conversation to join, and only the resolution knows where that landed — including when a taken
   * position turned the call into a fork, where the branch is the conversation a later state must
   * continue and the declared name would send it back to the trunk.
   *
   * The position published is the one AFTER this call's own, because a reader wanting "carry on from
   * here" must not land on the slot this turn occupies — continuing there would see it taken and fork,
   * turning every hand-off into a branch. Derived from `at` rather than by asking for the head, so it
   * is exact whether or not a session layer is composed to write the record.
   *
   * With no resolved session — a run whose store minted nothing for this call — both halves fall back
   * to the declared id, which is what this published before positions existed at all.
   *
   * And a store that cannot spell the position falls back to the conversation id, because THIS IS
   * BOOKKEEPING ABOUT A CALL THAT ALREADY RAN. A host supplies its own store, built against whatever
   * version of the contract it last compiled against, so `refAt` is a method that may simply not be
   * there — as it was not the day it was added, where the throw failed the run permanently at the end
   * of its first completed call and discarded the answer with it. An unpositioned id is a legitimate
   * ref rather than a fudge: every store must accept one as naming that conversation AT ITS HEAD,
   * which for a call that just settled is the slot after it — the same place, resolved later.
   */
  private publish(resolved: ExecServices["session"], declared: SessionBinding): PublishedSession {
    if (resolved === undefined) return publishedSession(declared.id, declared.id);
    try {
      return publishedSession(this.sessions().refAt({ id: resolved.at.id, seq: resolved.at.seq + 1 }), resolved.at.id);
    } catch {
      return publishedSession(resolved.at.id, resolved.at.id);
    }
  }

  /** The `ExecServices` operations run with: caller services + engine validator + the run's session
   *  store — the SAME store the built-in transcript uses, so `withSession` and the preamble share one
   *  source (states sharing a logical `sessionId` continue one conversation; an app store wins). */
  private childServices(instanceId: string): ExecServices {
    const askUser = askerOf(this.config.services?.askUser, instanceId);
    const services: ExecServices = {
      ...this.config.services,
      validator: this.validator,
      // A delegated adapter reads this to route its native permission callback through our approval
      // UI; the engine wraps a composed runtime's tools directly, so this is inert for a prompt op.
      // `approve` is `@declarative-ai/permissions`' seam on `ExecServices` — `exec` does not know it
      // exists (DESIGN §3.2). Both it and `askUser` name the asking instance on what they are handed
      // (`approverOf`), so a host can tell whose a parked request is.
      approve: approverOf(this.config.permissions?.approve ?? this.config.services?.approve, instanceId),
    };
    if (askUser !== undefined) services.askUser = askUser;
    return services;
  }

  /**
   * Merge an operation's structured result into the instance outputs (SPEC §3.3 step 3:
   * "its outputs are validated"). Provided fields are type-checked; artifact-typed
   * fields arrive as inline content and are registered as artifacts. Once the state's
   * operation has run, required produced fields must all be present.
   */
  private acceptOpOutputs(instance: Instance, op: OperationKind, value: ResolvedValue, outputKind?: RefKind): Failure | undefined {
    const produced = this.producedOutputSlots(instance.def);
    // Nothing to distribute. Every output binds — from `.operation.output`, a child, an expression —
    // so the call's result reaches them through the operation NODE rather than by being poured into
    // slots here. Returning early also keeps the blob rule below from firing on a state that
    // declares no produced slot at all, which is now every state.
    if (Object.keys(produced).length === 0) return undefined;

    // A BLOB-kind operation output is the WHOLE value, not a record of named outputs (§7.1) — the
    // bytes go straight into the state's single produced slot. Without this the `Uint8Array` fell
    // through the record path as an empty object and the state failed with "did not produce required
    // output", which is exactly what a generated file DID produce.
    //
    // A blob output that is a live STREAM is stored here AS a stream, deliberately NOT drained: one
    // downstream consumer can then pipe it un-materialized (§7.4). The drain, when required, happens
    // where it is DECIDED — a fan-out at the producer's completion, the run result at the executor
    // boundary, a memo key before hashing — never eagerly at every op that produces bytes.
    if (outputKind === "blob") {
      const names = Object.keys(produced);
      if (names.length !== 1) {
        return {
          classification: "permanent",
          reason: `state '${instance.stateId}' has a blob operation output, which fills exactly ONE produced output slot, but the state declares ${names.length}`,
        };
      }
      const name = names[0]!;
      const slot = produced[name]!;
      if (isArtifactSlot(slot) && typeof value === "string") {
        instance.outputs[name] = this.registerArtifact(instance, name, slot, value);
      } else {
        instance.outputs[name] = value;
      }
      return undefined;
    }

    // A whole-value stream is NOT a record of named outputs — the `getReader`-bearing object would
    // otherwise be walked as one (typeof "object", not array, not `Uint8Array`) and yield an empty
    // record. Guarded so a stream only ever reaches the blob branch above.
    const record: Record<string, ResolvedValue> =
      value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array) && !isByteStream(value)
        ? (value as Record<string, ResolvedValue>)
        : {};
    for (const [name, slot] of Object.entries(produced)) {
      let v: ResolvedValue | undefined = record[name];
      if (v === undefined) continue;
      if (isArtifactSlot(slot) && typeof v === "string") {
        v = this.registerArtifact(instance, name, slot, v);
      } else {
        const err = this.validateSlotValue(name, slot, v);
        if (err) return { classification: "api-retriable", reason: `operation output ${err}` };
      }
      instance.outputs[name] = v;
    }
    for (const name of Object.keys(produced)) {
      const meta = instance.def.slotMeta?.[`outputs.${name}`];
      if (meta?.optional !== true && !hasDefault(meta) && instance.outputs[name] === undefined) {
        return { classification: "api-retriable", reason: `${op} operation did not produce required output '${name}'` };
      }
    }
    return undefined;
  }

  /**
   * Drain the blob outputs of a just-completed child that this state FANS OUT (§7.3, rule 2). Runs in
   * the producer's completion path — the one async point where every consumer is still downstream — so a
   * single read serves them all. A drain failure fails the producer's delivery non-retriably: the
   * consumers depended on bytes that will never come, so surfacing it as the child's error termination is
   * the honest outcome (the parent's transitions then handle it like any child failure).
   */
  private async materializeFanOut(instance: Instance, key: string, term: TerminationRecord): Promise<TerminationRecord> {
    const fanOut = instance.def.fanOut;
    const outputs = term.outputs;
    if (fanOut === undefined || outputs === undefined || term.outcome !== "success") return term;
    for (const [name, value] of Object.entries(outputs)) {
      if (!isByteStream(value) || !isFannedOut(fanOut, key, name)) continue;
      try {
        outputs[name] = await materialize(value, instance.abort.signal, `state '${instance.stateId}' child '${key}' output '${name}'`);
      } catch (e) {
        const reason = e instanceof MaterializeError ? e.message : `state '${instance.stateId}' child '${key}' output '${name}': ${(e as Error).message}`;
        return { outcome: "error", failure: { classification: "permanent", reason } };
      }
    }
    return term;
  }

  /**
   * Put the CONTENT back on the artifact refs a loaded instance's inputs carry.
   *
   * A description's inputs come from the journal, and the journal elides artifact content on
   * purpose (`shallowRedactArtifacts` — a document in every `instance.entered` row is a journal
   * nobody can read). That is the right trade for a record and the wrong one for a run: a loaded
   * live state whose parent wired it a document then runs with `{artifact: true, name}` and nothing
   * behind it. Seen on a resumed review gate — the component was handed a reference to the very
   * document it exists to show, and drew the reference.
   *
   * The content is not lost. The history under a loaded parent is rebuilt through the same
   * termination path a live child takes, and a blob output re-registers its artifact here with the
   * content the record holds — so by the time a live sibling is built, the name resolves. This is
   * the same lookup `scope.artifact(name)` makes for the resolver, applied to the one place a
   * value arrives without going through it. A ref whose name nothing registered is left as it was:
   * the input then says truthfully what the journal said.
   */
  private rehydrateArtifacts(inputs: Record<string, ResolvedValue>): Record<string, ResolvedValue> {
    let changed = false;
    const out: Record<string, ResolvedValue> = {};
    for (const [name, value] of Object.entries(inputs)) {
      if (isArtifactRef(value) && value.content === undefined) {
        const registered = this.artifacts.find((a) => a.name === value.name);
        if (registered !== undefined) {
          out[name] = registered as unknown as ResolvedValue;
          changed = true;
          continue;
        }
      }
      out[name] = value;
    }
    return changed ? out : inputs;
  }

  /** Register inline artifact CONTENT as a session artifact and return the ref that stands for it. */
  private registerArtifact(instance: Instance, name: string, slot: Parameter<InlineFamily>, content: string): ArtifactRef {
    const format = artifactFormat(slot);
    const ref: ArtifactRef = {
      artifact: true,
      name: `${instance.stateId.replace(/\//g, ".")}#${instance.id}.${name}`,
      ...(format !== undefined ? { format } : {}),
      content,
    };
    this.artifacts.push(ref);
    return ref;
  }

  /** Output slots the OPERATION produces: everything not derived from a binding (§7.1 — what an
   *  output's `from` expression used to express is now that slot's binding). */
  private producedOutputSlots(def: LoadedState): Record<string, NamedParameter<InlineFamily>> {
    const out: Record<string, NamedParameter<InlineFamily>> = {};
    for (const [name, slot] of Object.entries(def.outputs ?? {})) {
      if (slot.binding === undefined) out[name] = slot;
    }
    return out;
  }

  // --- prompts & conversation -----------------------------------------------

  /**
   * `{{path.to.value}}` interpolation against the instance context. Artifact refs render as their
   * content; arrays/objects as JSON.
   *
   * `opInputs` is the operation's RESOLVED inputs (the state's inputs plus the op's own bound inputs).
   * They become the template's `{{.inputs.*}}` scope — authored render variables ride bound input slots
   * (loader §3.1), so a prompt sees exactly the inputs its operation resolved, nothing more.
   */
  private renderTemplate(template: string, instance: Instance, opInputs?: Record<string, ResolvedValue>): string {
    const base = this.exprContext(instance);
    const ctx = opInputs
      ? { ...base, inputs: { ...(base.inputs as Record<string, unknown>), ...opInputs } }
      : base;
    // The operation's own resolved inputs shadow the instance's for the duration of the render —
    // which is what makes `{{.inputs.style}}` reach a bound render variable rather than a state input.
    const scope: ResolutionScope = { ...this.scopeFor(instance), exprContext: ctx };
    return template.replace(TEMPLATE_REF, (_m, path: string) => {
      // Lowering happens OUTSIDE the catch: a hole that cannot be lowered is an authoring error
      // (a name that resolves nowhere), while a hole that lowers and
      // does not resolve is legitimately empty for this render. Swallowing both made the first look
      // like the second — an empty substitution where the prompt silently lost a variable.
      const ref = this.exprRef(path);
      let v: unknown;
      try {
        const r = resolveRef(ref, scope);
        if (!isResolvedValue(r)) return "";
        v = r.value;
      } catch {
        return "";
      }
      if (isPending(v) || v === undefined || v === null) return "";
      if (isArtifactRef(v)) return v.content ?? v.path ?? v.name;
      if (typeof v === "object") return JSON.stringify(v);
      return String(v);
    });
  }

  /**
   * The run's session store — the SINGLE transcript home, and the engine's own.
   *
   * It used to be republished on every child's `ExecServices` so a composed llm layer could find it.
   * It is not published any more: the engine RESOLVES positions itself (`servicesFor`) and hands each
   * executor the position, so nothing downstream needs the store. A host that composes a session layer
   * passes the store to that layer at construction, where the layer that forks with it can see it.
   */
  private sessions(): SessionStore {
    return this.config.sessions ?? this.sessionStore;
  }

  /**
   * Read a session's transcript, mirroring it for synchronous `{ conversation }` binding resolution
   * (§7.5 — a transcript is addressable DATA).
   *
   * Messages are DERIVED from the session's records — a session is not a separate store, it is the
   * records sharing a `session.id`. With no store wired, an empty transcript, which is what a session
   * nobody has written to looks like anyway.
   */
  private async readTranscript(sessionRef: string): Promise<Turn[]> {
    const messages = (await this.sessions().messages(sessionRef)) ?? [];
    const turns = messages as Turn[];
    this.transcripts.set(sessionRef, turns);
    return turns;
  }

  /**
   * Re-read a session after a call, so `{ conversation }` bindings see what it just added.
   *
   * The engine NO LONGER WRITES the transcript. It used to append its own turns, which was the second
   * of two mechanisms doing one job — and once a composed session layer records the call, both would
   * write, land on the same position, and the loser would fork. What the engine keeps is the read: it
   * mirrors the conversation for synchronous binding resolution (§7.5), because bindings resolve
   * without awaiting.
   *
   * A run with no session layer composed records nothing, and the transcript stays empty. That is
   * correct rather than a gap: without one there is no conversation.
   *
   * Mirrored under every ref that NAMES this conversation as it now stands — the position the call
   * ended at, the conversation unpositioned, and the ref the call was declared with. They are three
   * spellings of one content the moment a call returns, and an author holding any of them (a wired
   * `.operation.output.session`, its `.end`, or the name they wrote) reads the same transcript.
   * Mirroring only the declared one is what made `messages(.children.plan.operation.output.session)`
   * report the conversation as unavailable: the ref that flowed as data was never a key.
   */
  private async refreshTranscript(at: string, ...aliases: string[]): Promise<void> {
    const turns = await this.readTranscript(at);
    for (const alias of aliases) this.transcripts.set(alias, turns);
  }

  /**
   * Mirror every conversation a loaded tree's completed operations touched (Identity and Resume
   * §04). The mirror is otherwise written only when a prompt op RUNS — and a loaded op does not —
   * under the same spellings the live refresh uses: the position the call ended at, and the
   * conversation unpositioned. Pre-order over children in entry order, so the newest position
   * wins the unpositioned alias, exactly as last-write-wins does live.
   */
  private async seedTranscripts(loaded: LoadedInstance): Promise<void> {
    const records = loaded.operation === undefined ? [] : Array.isArray(loaded.operation) ? loaded.operation : [loaded.operation];
    for (const record of records as readonly LoadedOperation[]) {
      const published = publishedOfRef(record.sessionRef);
      if (published !== undefined) await this.refreshTranscript(published.id, published.end.id);
    }
    for (const child of loaded.children ?? []) await this.seedTranscripts(child);
  }
}

// --- helpers -----------------------------------------------------------------

/**
 * An ARTIFACT slot (SPEC §4.6) — a durable work product whose content travels inline for llm-backed
 * states. It is simply a `blob`-KIND slot now (DESIGN §3.7): the bespoke `x-artifact: true`
 * marker existed only because artifact slots had no kind, and `kindFor` derives `blob` from JSON
 * Schema's own `contentEncoding`/`contentMediaType` instead. The slot's `contentMediaType` IS the
 * artifact's content format.
 */
/**
 * Why an unhandled child failure ended the state, in one line.
 *
 * The outcome alone ("terminated with error") names WHAT happened and never why, so the cause had to
 * be reconstructed from the journal — or, for a child that crashed rather than failed, from a console.
 */
/** The reason a guard refused, with a fallback so the outcome is never a failure with no sentence. */
function guardFailureOf(instance: Instance): Failure {
  return instance.guardFailure ?? { classification: "permanent", reason: "a transition guard could not be evaluated" };
}

function unhandledChildReason(key: string, rec: ChildRecord | undefined): string {
  const outcome = rec?.outcome ?? "error";
  const cause = rec?.failure?.reason;
  return cause === undefined
    ? `child '${key}' terminated with ${outcome} and no transition handled it`
    : `child '${key}' terminated with ${outcome} and no transition handled it: ${cause}`;
}

/**
 * The first NaN or Infinity anywhere in a slot value, with the path that reaches it.
 *
 * Deep rather than top-level: a state's output is as often a record or a list of scores as a bare
 * number, and one unrepresentable member poisons the whole value the moment anything canonicalizes
 * it. Binary leaves are skipped — they are bytes, not numbers, and walking them would be pointless
 * work on the largest values in the system.
 */
function nonFiniteAt(
  value: unknown,
  path = "",
  /**
   * Cycle and depth protection, because this runs on EVERY slot value and a slot value is not
   * guaranteed to be JSON. A user `.ts` function's return enters the dataflow unconverted when its
   * schema needs no marshalling (`marshalOut`), so a circular object can reach here — and a check
   * added to stop a run hanging must not become the thing that exhausts the stack.
   */
  seen: Set<object> = new Set(),
  depth = 0,
): { what: string; path: string } | undefined {
  if (typeof value === "number") {
    if (Number.isFinite(value)) return undefined;
    const what = Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
    return { what, path: path === "" ? "" : ` at ${path}` };
  }
  if (value === null || typeof value !== "object") return undefined;
  if (value instanceof Uint8Array || isByteStream(value)) return undefined;
  // Past this, unrepresentable numbers are not what the value's problem is.
  if (depth > 200 || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const found = nonFiniteAt(value[i], `${path}[${i}]`, seen, depth + 1);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const found = nonFiniteAt(v, path === "" ? k : `${path}.${k}`, seen, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  } finally {
    seen.delete(value);
  }
}

/** Marks a followed value whose write was refused (`assignFollowed`) — no canonical JSON starts with it. */
const REFUSED = "\u0000refused:";

/** Where an assign writes — the variable, and the field inside it — as one key. */
function assignTarget(assign: ChildAssign): string {
  return [assign.var, ...(assign.path ?? [])].join(".");
}

/** A value as canonical JSON, to tell whether it changed — `undefined` for one that has no such form. */
function canonicalOrUndefined(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return canonicalize(value as never);
  } catch {
    return undefined;
  }
}

function isArtifactSlot(slot: Parameter<InlineFamily>): boolean {
  return slot.kind === "blob";
}

/** The declared content format of an artifact slot — its media type. */
function artifactFormat(slot: Parameter<InlineFamily>): string | undefined {
  const media = slot.schema?.contentMediaType;
  return typeof media === "string" ? media : typeof slot.schema?.format === "string" ? slot.schema.format : undefined;
}

/** JSON view of a resolved record — the resolution scope reads JSON, and engine-internal values are
 *  JSON by construction (they came from validated inputs, operation outputs, or literals). */
function asJsonRecord(values: Record<string, ResolvedValue>): Record<string, JsonValue> {
  return values as Record<string, JsonValue>;
}

/** How an ABORTED instance ended: `skipped` when a directed transition stepped past it (the reason
 *  its signal carries — see `SkipAbort`), `canceled` for every other abort. */
function abortedOutcome(instance: Instance): TerminationOutcome {
  return isSkipAbort(instance.abort.signal.reason) ? "skipped" : "canceled";
}

/** The state failed while flagged canceled/timed-out? Loop top decides; here we always report error. */
function failureOutcome(instance: Instance): TerminationOutcome {
  if (instance.timedOut) return "timeout";
  if (instance.abort.signal.aborted) return abortedOutcome(instance);
  return "error";
}

/** Failure payload for an author-directed `terminate.error` transition. */
function errorOf(instance: Instance, target: string): Failure {
  return { classification: "permanent", reason: `state '${instance.stateId}' transitioned to ${target}` };
}

/** The structured-output contract a prompt operation must satisfy: the state's produced output
 *  slots as one object schema. An artifact slot asks for its content as a string. */
function buildOutputSchema(slots: Record<string, NamedParameter<InlineFamily>>, def: LoadedState): JsonSchema | undefined {
  const names = Object.keys(slots);
  if (names.length === 0) return undefined;
  const properties: Record<string, JsonValue> = {};
  const required: string[] = [];
  for (const [name, slot] of Object.entries(slots)) {
    const meta = def.slotMeta?.[`outputs.${name}`];
    if (isArtifactSlot(slot)) {
      const format = artifactFormat(slot);
      properties[name] = { type: "string", description: `Artifact content${format !== undefined ? ` (${format})` : ""}.` };
    } else {
      const doc: Record<string, JsonValue> = { ...((slot.schema ?? {}) as Record<string, JsonValue>) };
      if (meta?.description !== undefined) doc.description = meta.description;
      properties[name] = doc;
    }
    // A default-backed output is optional in the structured-output contract: the engine backfills the
    // default when the model omits it (see `finish`, `acceptOpOutputs`), so requiring the model to
    // produce it would force a fabricated value and can trip strict schema validation. This matches
    // the `optional !== true && default === undefined` rule every other optionality check applies.
    if (meta?.optional !== true && !hasDefault(meta)) required.push(name);
  }
  return { type: "object", properties, required, additionalProperties: true };
}

/** A value with each file in it as its name, which is what a schema that asks for a file's text can read. Itself when it holds none. */
function withNamesForFiles(value: unknown): unknown {
  if (isArtifactRef(value)) return value.name;
  if (Array.isArray(value)) {
    const items = value.map(withNamesForFiles);
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (value === null || typeof value !== "object" || value instanceof Uint8Array || isByteStream(value)) return value;
  const entries = Object.entries(value).map(([key, one]) => [key, withNamesForFiles(one)] as const);
  return entries.some(([key, one]) => one !== (value as Record<string, unknown>)[key]) ? Object.fromEntries(entries) : value;
}

/**
 * A prompt with the PICTURES it is given written on it, each as its value: text inputs are in the prompt by
 * now, and a picture goes to the model beside the words.
 */
function withPictures(def: LoadedState, op: PromptOp<InlineFamily>, values: Record<string, ResolvedValue>): PromptOp<InlineFamily> {
  const isPicture = (slot: Parameter<InlineFamily> | undefined): boolean => {
    const schema = slot?.schema as { items?: { contentMediaType?: unknown }; contentMediaType?: unknown } | undefined;
    return [schema?.contentMediaType, schema?.items?.contentMediaType].some((type) => typeof type === "string" && type.startsWith("image/"));
  };
  const input: Record<string, Parameter<InlineFamily>> = { ...op.input };
  let any = false;
  for (const [name, value] of Object.entries(values)) {
    const slot = op.input[name] ?? def.inputs?.[name];
    if (slot === undefined || !isPicture(slot) || value === undefined || value === null) continue;
    input[name] = { kind: slot.kind, schema: slot.schema, binding: { json: value as JsonValue } } as Parameter<InlineFamily>;
    any = true;
  }
  return any ? { ...op, input } : op;
}

/** Keep event payloads readable: inline artifact contents are elided (or kept, for UI display). */
function shallowRedactArtifacts(values: Record<string, ResolvedValue>, keepContent = false): Record<string, ResolvedValue> {
  const out: Record<string, ResolvedValue> = {};
  for (const [k, v] of Object.entries(values)) {
    if (isArtifactRef(v) && !keepContent) {
      const { content: _inline, ...reference } = v;
      out[k] = reference;
    } else out[k] = v;
  }
  return out;
}

/** A question's element as `get_ui_submit_value` takes it: the component by name, and its props as values. */
function questionOf(element: UiElement): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(element.props)) props[name] = isUiVarProp(value) ? value.value : value;
  return { component: element.$element, props };
}

/** The code a compiled script's state runs, when it is one — what a loaded drawing's element is read from. */
function scriptCodeOf(def: LoadedState): { code: string; file: string } | undefined {
  for (const op of operationsOf(def)) {
    if (op.kind !== "function" || op.functionRef !== SCRIPT_FUNCTION) continue;
    const input = (op.input ?? {}) as Record<string, { binding?: { text?: unknown } }>;
    const code = input[SCRIPT_CODE_INPUT]?.binding?.text;
    const file = input[SCRIPT_FILE_INPUT]?.binding?.text;
    if (typeof code === "string" && typeof file === "string") return { code, file };
  }
  return undefined;
}

/** Whether the environment asks for write tracking to be VERIFIED — `HW_VERIFY_TRACKING=1` (SPEC §4.8). */
function verifyTrackingFromEnv(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.HW_VERIFY_TRACKING === "1" || env?.HW_VERIFY_TRACKING === "true";
}
