/**
 * The engine's outward-facing ports (DESIGN §7). Apps supply implementations:
 * JaiRA provides durable persistence and renderer-backed interactive `functions`;
 * findmyprompt provides the bundled in-memory persistence and scripted functions.
 * Interactive/host behavior now lives in the `CapabilityRegistry<WorkflowMetrics>` (`registry.functions`,
 * @declarative-ai/exec); the engine only ever talks to these interfaces.
 */
import type { BudgetMetrics, ExecMetrics, Failure, JsonValue, ResolvedValue } from "@declarative-ai/exec";

/**
 * What a workflow run accounts for: execution timing and counts, PLUS spend.
 *
 * hw reads money — it rolls a subtree's cost into the parent's run record — so it constrains its `M`
 * to say so, rather than exec inventing a cost field for everyone. An executor whose metrics carry no
 * cost cannot be run by this engine, and that is a compile error rather than a silent zero.
 */
export type WorkflowMetrics = ExecMetrics & BudgetMetrics;

/**
 * How well a cost figure is known — `mergeLlmMetrics`'s ranking, restated here for the same reason
 * `durationMs` is: hw does not import the llm layer, and the two records are kept compatible by hand.
 */
const COST_SOURCE_RANK: Record<WorkflowMetrics["costSource"], number> = { provider: 2, table: 1, unknown: 0 };

/** How two workflow measurements combine: durations and spend add, the start is the first observation. */
export function mergeWorkflowMetrics(a: WorkflowMetrics, b: WorkflowMetrics): WorkflowMetrics {
  return {
    durationMs: a.durationMs + b.durationMs,
    startMs: a.startMs ?? b.startMs,
    childLlmCalls: (a.childLlmCalls ?? 0) + (b.childLlmCalls ?? 0),
    costUsd: a.costUsd + b.costUsd,
    // The BETTER-KNOWN source, not the right-hand one. Taking `b` blindly meant any zero-cost step
    // merged after a real call downgraded that call's provenance to whatever the step happened to
    // claim — a provider-authoritative figure reported as a guess, and the roll-up saying so. It also
    // makes `empty()` below a true identity: `unknown` ranks lowest, so folding it in changes nothing.
    costSource: COST_SOURCE_RANK[a.costSource] >= COST_SOURCE_RANK[b.costSource] ? a.costSource : b.costSource,
    childCostUsd: (a.childCostUsd ?? 0) + (b.childCostUsd ?? 0),
  };
}

/** The neutral {@link WorkflowMetrics}: no time, no spend, and no claim about where a price came from. */
export function emptyWorkflowMetrics(): WorkflowMetrics {
  return { durationMs: 0, costUsd: 0, costSource: "unknown" };
}
import type { TerminationOutcome } from "./format.js";
import type { JsonSchema } from "@declarative-ai/exec";
import type { HeapObjects, HeapValue, VarRead, VarWrite } from "./vars.js";
import type { DirectedDescent, TransitionAsker } from "./directed.js";

/** An artifact value flowing through workflow inputs/outputs (SPEC §4.6). For
 *  llm-backed states the content travels inline; process units use paths.
 *
 *  A type ALIAS rather than an interface, deliberately: an artifact ref is one of the values that
 *  flows through a state's inputs/outputs, and only an alias gets the implicit index signature that
 *  makes it a `ResolvedValue` without a cast. */
export type ArtifactRef = {
  artifact: true;
  name: string;
  format?: string;
  content?: string;
  path?: string;
  /** SHA-256 of what is at `path`, in hex. */
  hash?: string;
};

export function isArtifactRef(v: unknown): v is ArtifactRef {
  return typeof v === "object" && v !== null && (v as { artifact?: unknown }).artifact === true;
}

/** Engine events — the run-record stream (SPEC §10.2). Consumed live by the
 *  executor/UI and persisted by the `Persistence` port. */
export type OperationKind = "prompt" | "function";

export type EngineEvent =
  | {
      type: "instance.entered";
      instanceId: string;
      stateId: string;
      childKey?: string;
      parentInstanceId?: string;
      /**
       * Which ELEMENT this instance is, when the mount fans out (`each: true` on one of its wires):
       * the row-major position across every `each` axis, 0-based. Absent for an ordinary entry.
       *
       * Carried on the event because a reader of the journal cannot otherwise tell a fan-out's third
       * element from a loop's third pass — both are the third entry under one key in one parent — and
       * the two mean opposite things: a pass SUPERSEDES the one before it, an element sits beside it.
       */
      element?: number;
      /**
       * The script call site that entered this instance, when a compiled script CALLED it rather than
       * a transition or the spine entering it (SCRIPTS.md §10). A reader building a loaded run leaves
       * such an instance out of its parent's children: the call is replayed from its
       * `script.call.settled` row when it finished, and made again when it had not.
       */
      calledAt?: string;
      inputs: Record<string, ResolvedValue>;
    }
  /**
   * A child that could not be ENTERED, because its input wiring did not resolve.
   *
   * There is no `instanceId` — nothing became an instance, which is the whole event. So the MOUNT is
   * the only address it has: `stateId` names the state definition, and one definition is mounted under
   * several keys in several parents (`explore` sits under all six phases of the feature workflow).
   * Without the parent and the key, a reader is told a block happened somewhere and not where.
   */
  | { type: "instance.blocked"; stateId: string; childKey: string; parentInstanceId: string; reason: string }
  /**
   * `index` on every `operation.*` event names which call of an operation LIST it is about (SPEC
   * §7.1d) — absent for a single operation, so a journal reader tells the two shapes apart by it.
   */
  | { type: "operation.started"; instanceId: string; stateId: string; op: OperationKind; index?: number }
  /**
   * The record for this call EXISTS — emitted from the record layer's own callback, at the moment
   * the row is written and its position claimed, before the provider call is made. That order is
   * the invariant: this event can never name a row that was not written, and a crash between the
   * insert and the call leaves an open row for the recovery sweep rather than an event pointing at
   * nothing. Not emitted when the position claim is refused — no row exists, and the typed
   * `positionTaken` failure already carries the fork signal.
   */
  | {
      type: "operation.dispatched";
      instanceId: string;
      stateId: string;
      op: OperationKind;
      index?: number;
      operationId: string;
      /** The call's site, when a script's code made it (`<content hash>#<k>`) — what its `script.call.settled` names. */
      site?: string;
    }
  /**
   * `operationId` is the SCOPED id — the op's content hash folded with the dispatch site
   * `(instanceId, sequence)`, exactly the id `withRecord` keys the record by (`scopedOperationId`),
   * so a journal row and its operation record share a key that cannot collide: the site never
   * repeats, a loop's next iteration is a new instance, and a guard's third round computes the same
   * id as its first. Both layers compute it independently from the same parts; no id is ever handed
   * across a boundary to be agreed on. Absent on `operation.started` deliberately (it fires before
   * input resolution, so the dispatched op — the thing the hash is OF — does not exist yet), and on
   * a `failed` that never reached dispatch.
   */
  | {
      type: "operation.completed";
      instanceId: string;
      stateId: string;
      op: OperationKind;
      index?: number;
      operationId?: string;
      metrics?: WorkflowMetrics;
      /**
       * The value, for an operation the ENGINE ran itself and no executor recorded — a compiled script's
       * code (`$script`, SCRIPTS.md §6.2), whose value is the continuation the states after it read. A
       * host that loads a run from its records has nowhere else to read it from.
       */
      value?: JsonValue;
      /**
       * The variables a code SEGMENT wrote (SPEC §4.8), journaled with its completion and not before —
       * so a segment a crash interrupted left no writes, and simply runs again.
       */
      writes?: VarWrite[];
      /** The variables the operation read — its bindings and its code — by key and version (SPEC §4.8). */
      reads?: VarRead[];
    }
  /**
   * `metrics` is present exactly when the operation actually RAN — a post-dispatch failure, where
   * the call was made and the money was spent. A pre-dispatch failure (unresolvable inputs, no
   * executor wired) carries none, because nothing ran to measure.
   *
   * It closes two gaps, both silent. A failed call's SPEND was invisible: an agent that burned a
   * dollar and then failed its output schema reported nothing, so every roll-up under-counted. And
   * `metrics.sessionRef` is the journal's join to the conversation a call ran in — carried on
   * completion since the beginning and dropped here — so a failed call's transcript sat in the
   * record store with nothing in the journal pointing at it.
   */
  | {
      type: "operation.failed";
      instanceId: string;
      stateId: string;
      op: OperationKind;
      index?: number;
      operationId?: string;
      failure: Failure;
      metrics?: WorkflowMetrics;
      /**
       * What a code segment that THREW had written before it did (SPEC §4.8). JavaScript does not undo
       * an assignment when the code after it throws, so neither does the engine: the writes stand, and
       * are journaled here, with the failure, as a completed segment's are with its completion.
       */
      writes?: VarWrite[];
      reads?: VarRead[];
    }
  /**
   * A DEFERRED call was started and the round moved on without it — the state is now waiting on
   * something outside the run (`HostCapabilities.deferred`).
   *
   * Recorded because a wait is otherwise invisible in the journal: the last thing written is the
   * operation that completed, and a run parked on a person reads exactly like one that hung. The
   * pair also gives a reader the DURATION of the wait, which is the number anybody asking "why did
   * this take a day" wants.
   */
  | { type: "call.waiting"; instanceId: string; stateId: string; call: string; operationId: string }
  | {
      type: "call.settled";
      instanceId: string;
      stateId: string;
      call: string;
      operationId: string;
      /** `error` covers a cancelled wait too — a failure is data, and this says which kind arrived. */
      outcome: "value" | "error";
    }
  /**
   * A COMPUTED FIELD settled (SPEC §5.3) — `title`, a bound `config.model`, any value position the
   * author wrote a binding in. Between `instance.entered` and this the field is PENDING, which a
   * board renders as it sees fit; after it the value is what the instance runs with.
   *
   * Carries the VALUE, because this is the journal's copy of it: a resumed run reads its settled
   * fields back from here rather than recomputing them, which is what "evaluated once" means across
   * a restart — and what keeps a title from being paid for twice and coming back different. A field
   * that FAILED and stood a `failureValue` in says so with `fallback`, and its `error` beside it.
   */
  | {
      type: "value.settled";
      instanceId: string;
      stateId: string;
      /** The field's authored path — `title`, `operation.config.model`, `environment.tools`. */
      field: string;
      outcome: "value" | "error";
      value?: ResolvedValue;
      error?: string;
      /** The value is the binding's `failureValue`, standing in for one it could not compute. */
      fallback?: boolean;
      /** The variables the binding read, by key and version (SPEC §4.8). */
      reads?: VarRead[];
    }
  /**
   * A variable was DECLARED (SPEC §4.8), at its instance's entry: `key` is `name#<instance address>`,
   * `scope` the heap id of the scope object that owns it. `objects` holds the scope's record and every
   * heap object the initial value holds — absent for a root variable a `VarStore` keeps, whose value
   * the journal does not.
   */
  | {
      type: "var.declared";
      instanceId: string;
      stateId: string;
      key: string;
      scope: string;
      name: string;
      schema?: JsonSchema;
      const?: true;
      initial?: HeapValue;
      version: number;
      objects?: HeapObjects;
    }
  /**
   * A write from OUTSIDE a segment — a host's (`by`: its own tag, `ui` or `external`), or one the
   * engine made between segments. `objects` holds only the heap objects that changed.
   */
  | { type: "var.written"; instanceId: string; stateId: string; key: string; version: number; objects?: HeapObjects; by: string }
  /**
   * A variable CHANGED — every write emits one, after it is journaled. `by` is the instance address
   * of the segment that wrote it, or the host's own tag. What `on_event('var.changed', { var })` wakes on.
   */
  | { type: "var.changed"; instanceId: string; stateId: string; key: string; version: number; by: string }
  /** The whole heap, periodically, so a restore need not replay every write since the run began. */
  | { type: "heap.snapshot"; objects: HeapObjects; scopes: HeapObjects; versions: Record<string, number> }
  /**
   * A `.tsx` script DREW an element (SCRIPTS.md §19): `renderUI(<…/>)`. `instanceId` is the instance
   * whose scope the element reads (the script's root); `source` the state whose code holds the
   * element's function, by which a loaded run evaluates it again; `captured` what it closed over that
   * is no variable; `element` the description as drawn; `reads` the variables it read, by key and
   * version — what redraws it. `vars` binds each `$var` prop's name to its declaration. `restored`
   * marks the drawing a loaded run made again from the journal (`loadRun`'s `drawings`).
   */
  | {
      type: "ui.drawn";
      instanceId: string;
      stateId: string;
      drawingId: string;
      elementId: string;
      source: { stateId: string; index?: number };
      captured?: Record<string, JsonValue>;
      element: JsonValue;
      reads: Array<{ key: string; version: number }>;
      vars?: Record<string, { key: string; version: number; address: string; instanceId: string }>;
      present?: Record<string, JsonValue>;
      restored?: true;
    }
  /** A variable a drawing read CHANGED, and the element was evaluated again: its new description. */
  | {
      type: "ui.redrawn";
      instanceId: string;
      stateId: string;
      drawingId: string;
      element: JsonValue;
      reads: Array<{ key: string; version: number }>;
      vars?: Record<string, { key: string; version: number; address: string; instanceId: string }>;
    }
  /** The person closed a drawing (`WorkflowEngine.closeDrawing`) — what `untilClosed()` waits for. */
  | { type: "ui.closed"; instanceId: string; stateId: string; drawingId: string }
  /**
   * A HOSTED fan-out's elements became runs of their own (§6.3) — the host's record of what it made,
   * written under the mount BEFORE the runs exist, so that a split copy cut at the mount carries it
   * too and every run in the batch holds the same list. `runs` is every element of the batch, the
   * one this run keeps included (a split keeps one, a task mount keeps none), each with the id of
   * the run it became; a reader that is one of those runs finds itself in the list by that id.
   */
  | {
      type: "fanout.made";
      instanceId: string;
      stateId: string;
      childKey: string;
      occurrence: number;
      kind: "task" | "split";
      runs: Array<{ element: number; id?: string; runId: string; title: string }>;
    }
  /**
   * `index` counts every transition; `iteration` counts only the backward ones — the passes.
   *
   * `by` is WHO ASKED, and is present exactly when the transition was DIRECTED (SPEC §3.3): injected
   * by the host on somebody's behalf rather than taken because a rule fired. A directed transition
   * onto an instance that had already terminated REOPENS it — the row is the reopening, and a reader
   * folding the journal treats the instance as live again from here. `skip` says the running child
   * was interrupted rather than waited for; `inputs` are what the asker handed the target (artifact
   * content elided), kept so a run that died between this row and the target's entry can still make
   * the entry it owes (`LoadedInstance.directed`).
   *
   * `descent` is present on a directed step whose target is not the end of the move: the rest of the
   * way down (`DirectedTransition.path`) beneath `to`, and what the last state on it is handed
   * (artifact content elided). The target is entered with nothing but a standing rule's wiring and
   * takes the next step as soon as it is entered; a run that died between the two is loaded with the
   * step still owed (`LoadedInstance.descent`).
   *
   * `name` is the fired rule's own `name` (`TransitionDecl.name`), when it has one — which line of
   * the list this was, in the words the author gave it.
   */
  | {
      type: "transition.taken";
      instanceId: string;
      stateId: string;
      to: string;
      name?: string;
      index: number;
      iteration: number;
      by?: TransitionAsker;
      skip?: boolean;
      inputs?: Record<string, ResolvedValue>;
      descent?: DirectedDescent;
    }
  /**
   * A compiled script's CALL settled (SCRIPTS.md §11) — an `llm()`, an `agent()`, or a recorded
   * `now()`/`random()`. `site` is the call's content key with its ordinal (`<hash>#<k>`): the k-th
   * identical call this instance's code made. A loaded instance is handed these back
   * (`LoadedInstance.scriptCalls`, in journal order) and a replayed call with a settled site returns
   * the recorded answer instead of asking again.
   */
  | {
      type: "script.call.settled";
      instanceId: string;
      stateId: string;
      site: string;
      label?: string;
      /** The phase the call was grouped under — Claude's `opts.phase`, or the current `phase()`. */
      phase?: string;
      /** How the call is drawn — `renderUI`'s config, where the call is not a state of its own. */
      present?: Record<string, JsonValue>;
      outcome: "value" | "error";
      value?: ResolvedValue;
      failure?: Failure;
      /**
       * A failed `llm({ withSession: true })`: where its conversation ended (`<session>@<seq>`) — the
       * record it wrote — handed to the `catch` as the error's `session` (SCRIPTS.md §9), and back the
       * same on a replay.
       */
      session?: string;
      costUsd?: number;
    }
  /** A script's `log()` (SCRIPTS.md §13). `site` is `log#<k>`, so a replay writes it once. */
  | { type: "script.log"; instanceId: string; stateId: string; site: string; message: string }
  /**
   * A newer version was taken (JaiRA decision 0029 §3): of a state a script calls, at the call; or of
   * the run's ROOT, `at` the child it was about to enter — the root mounts it as `$version` and ends with
   * it. Its states joined the run's bundle as `version`. `snapshot` is the host's name for that version,
   * so a replay can lay it back into the bundle before anything is re-attached.
   */
  | { type: "version.adopted"; instanceId: string; stateId: string; version: string; snapshot?: string; at?: string; from?: string }
  /** A newer version that was NOT taken, and why — the call ran the version it was already running. */
  | { type: "version.declined"; instanceId: string; stateId: string; version: string; reason: string }
  /**
   * A script's `phase()` where it does not cut a state — a `"state"`-mode script's display group
   * (SCRIPTS.md §3). `site` is `phase#<k>`.
   */
  | { type: "script.phase"; instanceId: string; stateId: string; site: string; title: string }
  | { type: "child.superseded"; instanceId: string; stateId: string; childKey: string }
  | { type: "instance.terminated"; instanceId: string; stateId: string; outcome: TerminationOutcome; failure?: Failure };

/**
 * Durable run recording (SPEC §10.2/§10.3). The engine calls `record` at every step;
 * implementations persist (JaiRA: SQLite) or buffer (in-memory). v1 executes runs
 * in-process; cross-restart resume is built by consumers on top of this record
 * stream plus the snapshot hash — see {@link ReplaySource}, which is the other half of that
 * sentence: this port writes the stream, that one reads it back.
 */
export interface Persistence {
  record(event: EngineEvent, atMs: number): void;
}

/** One step of an instance's address: which declared child, and which entry under it. */
export interface InstanceAddressStep {
  childKey: string;
  /** 0-based, in entry order — a loop's second iteration is occurrence 1. */
  occurrence: number;
  /**
   * The element position under a mount that FANS OUT — one entry of the mount is one occurrence, and
   * its elements share that occurrence and differ here. Absent for an ordinary entry, and absent is
   * not 0: an ordinary child and the first element of a fan-out are different addresses.
   */
  element?: number;
}

/**
 * Where an instance sits in the tree, root-first. The empty address IS the root.
 *
 * Deliberately neither the instance id nor the operation's content hash. Ids are minted fresh
 * (UUIDv7) as the engine walks and are then DURABLE — a loaded run keeps them — but a definition's
 * position is the one name that means the same thing in two runs of one pinned definition, which
 * is what a projection folding runs together compares by.
 */
export type InstanceAddress = readonly InstanceAddressStep[];

/** The bundled in-memory persistence — embedding & tests. */
export class InMemoryPersistence implements Persistence {
  readonly events: Array<{ event: EngineEvent; atMs: number }> = [];
  record(event: EngineEvent, atMs: number): void {
    this.events.push({ event, atMs });
  }
}

// Operation dispatch goes through the typed `CapabilityRegistry<WorkflowMetrics>` (@declarative-ai/exec) BY OP KIND
// (API.md, "Operation dispatch & ports"): a `PromptOp` runs through `registry.prompt` (the llm leaf runner), a `FunctionOp`
// through `registry.functions` — including sub-workflows, composite units, and delegated agent adapters,
// which are registered async functions like any other (§3.1). `registry.skills` maps a skill name to its
// prompt template; `registry.tools` maps a logical tool name to its executable.
