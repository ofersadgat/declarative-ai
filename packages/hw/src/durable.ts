/**
 * Durable runs — the stores a host can choose from, and the fold that turns what they hold back into
 * a machine `WorkflowEngine.loadRun` continues (Identity and Resume §04, SPEC §10.3).
 *
 * A run is durable when two things survive the process: the JOURNAL (every `EngineEvent`, through
 * {@link Persistence}) and the RECORDS (every dispatched call, through exec's `RecordStore`, written by
 * `withRecord`). The journal carries the tree, the inputs, the transitions and the values the engine
 * ran itself; the records carry what each executor answered. Neither alone is enough, and together they
 * are complete — {@link foldRun} joins them.
 *
 * Offered here, for a host to pick:
 *
 *  - {@link FileJournal} and {@link FileRecordStore}: one JSON-lines file each, appended as the run goes,
 *    so a killed process leaves everything up to its last line. For a host that keeps a run in a folder.
 *  - {@link MemoryRecordStore}: the same store in memory, beside hw's `InMemoryPersistence` — embedding
 *    and tests.
 *  - {@link recordedExecutors}: the prompt executor and the call dispatcher, both under `withRecord`, so
 *    every operation a run makes — a state's prompt, a state's function, a call in an expression — lands
 *    in the store. Without it a function op's value is nowhere a resume can read it.
 *  - {@link foldRun}: the journal and the records → `{ loaded, heap, answers }`, which is everything
 *    `loadRun` and `EngineConfig.answers` take.
 *
 * A host with a database writes its own `Persistence` and `RecordStore` and still folds with
 * {@link foldRun}: the fold reads events and records, not files.
 *
 * ## What the fold decides (the revival rules)
 *
 * The journal is folded by DURABLE INSTANCE ID, so a resumed run that journals into the same stream
 * merges into the tree it continued rather than starting a second one.
 *
 *  - An instance with no `instance.terminated` is LIVE: the process stopped under it.
 *  - An instance that ended in a non-success — canceled, error, timeout — that its parent never ADVANCED
 *    past (no transition taken, no new child entered after the end) is live again: nothing handled the
 *    failure, so it is work interrupted, and the resume re-enters it. `skipped` is never revived: a
 *    person stepped past it, which is an answer.
 *  - A child that finished successfully after its parent's last advancement is UNANSWERED: the round
 *    that would have read it never ran, and the loaded parent owes it one.
 *  - A DIRECTED transition (`by`) reopens the path up to the root until its target is entered.
 *  - Only COMPLETED records answer. A record still open, or failed, is a site (its sequence is burned
 *    and re-used, so the store reopens the same row) but not an answer: the call is made again.
 *  - A DEFERRED call (`call.waiting`) is never an answer: what a person said is not a cache hit.
 *  - When the journal holds several runs — the stream a host kept across restarts of an ended run — the
 *    newest parentless tree is the machine, and the older ones are history.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  createOperationExecutor,
  hashOperation,
  scopedOperationId,
  withRecord,
  type CapabilityRegistry,
  type ExecServices,
  type Executor,
  type Failure,
  type RecordPartial,
  type RecordRef,
  type RecordStore,
  type RecordStub,
  type ResolvedValue,
  type StoredRecord,
} from "@declarative-ai/exec";
import type { JsonValue } from "@declarative-ai/json";
import type { CallResult } from "./engine.js";
import type { DirectedDescent } from "./directed.js";
import type { WorkflowBundle } from "./format.js";
import type { LoadedInstance, LoadedOperation, ScriptCallRecord } from "./load.js";
import type { EngineEvent, InstanceAddress, Persistence, WorkflowMetrics } from "./ports.js";
import { heapImageOf, type HeapImage } from "./vars.js";

// --- Storing values as JSON lines ---------------------------------------------------------------

/**
 * JSON with bytes. A resolved value may hold a `Uint8Array` (a blob), which `JSON.stringify` would turn
 * into an object of numbered keys; it is written `{"$bytes": base64}` and read back as bytes.
 */
function encode(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner instanceof Uint8Array ? { $bytes: Buffer.from(inner).toString("base64") } : inner,
  );
}

function decode(line: string): unknown {
  return JSON.parse(line, (_key, inner: unknown) => {
    if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) {
      const bytes = (inner as { $bytes?: unknown }).$bytes;
      if (typeof bytes === "string" && Object.keys(inner).length === 1) return new Uint8Array(Buffer.from(bytes, "base64"));
    }
    return inner;
  });
}

/** Every complete line of a JSON-lines file. A line a crash cut short is the last one, and is dropped. */
function readLines(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const out: unknown[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(decode(line));
    } catch {
      // A torn write: the process died inside this line. Nothing after it was written either.
    }
  }
  return out;
}

function appendLine(path: string, value: unknown): void {
  appendFileSync(path, `${encode(value)}\n`);
}

// --- The journal ---------------------------------------------------------------------------------

/** One journaled event, as {@link Persistence.record} was handed it. */
export interface JournalEntry {
  event: EngineEvent;
  atMs: number;
}

/**
 * The journal as a JSON-lines file: one `{ atMs, event }` per line, appended synchronously as the
 * engine records it, so the file is never behind the run by more than the line being written.
 */
export class FileJournal implements Persistence {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  record(event: EngineEvent, atMs: number): void {
    appendLine(this.path, { atMs, event });
  }

  /** What the file holds, in the order it was written. */
  entries(): JournalEntry[] {
    return FileJournal.read(this.path);
  }

  /** What the file at `path` holds — empty when there is none. */
  static read(path: string): JournalEntry[] {
    return readLines(path).filter(
      (line): line is JournalEntry => line !== null && typeof line === "object" && typeof (line as { event?: { type?: unknown } }).event?.type === "string",
    );
  }
}

// --- The record stores ---------------------------------------------------------------------------

/**
 * Records kept in a map by id — the semantics both stores share.
 *
 * Appending an id that is already held REOPENS its row: the id is scoped to one dispatch site, so the
 * same id again is the same ask made again — a resumed run re-dispatching a call that never settled —
 * and the row it finds is the row it left. Session positions are not this store's: a host that places
 * calls in conversations composes a `SessionStore` beside it.
 */
export class MemoryRecordStore implements RecordStore {
  protected readonly rows = new Map<string, StoredRecord>();

  append(stub: RecordStub): RecordRef {
    this.rows.set(stub.id, { ...stub });
    return { id: stub.id };
  }

  update(ref: RecordRef, partial: RecordPartial): void {
    const row = this.rows.get(ref.id);
    if (row === undefined) return;
    row.result = { error: { classification: "interrupted", reason: "the call had not finished" } as Failure, value: partial.value as ResolvedValue };
  }

  finish(ref: RecordRef, settled: Pick<StoredRecord, "result" | "metrics" | "sessionOutcome">): void {
    const row = this.rows.get(ref.id);
    if (row === undefined) return;
    Object.assign(row, settled);
  }

  /** Every record, in the order first appended. */
  records(): StoredRecord[] {
    return [...this.rows.values()];
  }

  get(id: string): StoredRecord | undefined {
    return this.rows.get(id);
  }
}

/** One line of a {@link FileRecordStore}: the lifecycle moment, and what it said. */
type RecordLine =
  | { kind: "append"; stub: RecordStub }
  | { kind: "update"; id: string; partial: RecordPartial }
  | { kind: "finish"; id: string; settled: Pick<StoredRecord, "result" | "metrics" | "sessionOutcome"> };

/**
 * The record store as a JSON-lines file: each `append`, `update` and `finish` is a line, and reading it
 * back replays them. A call the process died in has its `append` and no `finish` — an open row, which
 * the fold reads as a site to re-dispatch into rather than an answer.
 */
export class FileRecordStore extends MemoryRecordStore {
  constructor(readonly path: string) {
    super();
    mkdirSync(dirname(path), { recursive: true });
    for (const line of readLines(path) as RecordLine[]) {
      if (line?.kind === "append") super.append(line.stub);
      else if (line?.kind === "update") super.update({ id: line.id }, line.partial);
      else if (line?.kind === "finish") super.finish({ id: line.id }, line.settled);
    }
  }

  override append(stub: RecordStub): RecordRef {
    appendLine(this.path, { kind: "append", stub } satisfies RecordLine);
    return super.append(stub);
  }

  override update(ref: RecordRef, partial: RecordPartial): void {
    appendLine(this.path, { kind: "update", id: ref.id, partial } satisfies RecordLine);
    super.update(ref, partial);
  }

  override finish(ref: RecordRef, settled: Pick<StoredRecord, "result" | "metrics" | "sessionOutcome">): void {
    appendLine(this.path, { kind: "finish", id: ref.id, settled } satisfies RecordLine);
    super.finish(ref, settled);
  }
}

// --- Recording every call ------------------------------------------------------------------------

/**
 * The prompt executor and the call dispatcher, both recorded — what `EngineConfig.prompt` and
 * `EngineConfig.operations` take.
 *
 * A state's prompt op reaches `prompt`; a state's function op and every call in an expression reach
 * `operations`. Recording only the first leaves a function's answer nowhere a resume can read it, so a
 * resumed run would call it again. The dispatcher is built over the RAW prompt executor, so a prompt
 * made as a call is recorded once rather than twice.
 */
export function recordedExecutors(options: {
  records: RecordStore;
  registry: CapabilityRegistry<WorkflowMetrics>;
  prompt?: Executor<ExecServices, WorkflowMetrics>;
}): { prompt?: Executor<ExecServices, WorkflowMetrics>; operations: Executor<ExecServices, WorkflowMetrics> } {
  const record = (inner: Executor<ExecServices, WorkflowMetrics>): Executor<ExecServices, WorkflowMetrics> =>
    withRecord({ records: options.records }, inner) as Executor<ExecServices, WorkflowMetrics>;
  const operations = record(
    createOperationExecutor<WorkflowMetrics>({
      functions: options.registry.functions,
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    }),
  );
  return { ...(options.prompt !== undefined ? { prompt: record(options.prompt) } : {}), operations };
}

// --- The fold ------------------------------------------------------------------------------------

/** A live leaf of the folded machine: where the continuing run picks up. */
export interface RunFrontierEntry {
  address: InstanceAddress;
  stateId: string;
  instanceId: string;
  /** `mid-operation`: a call was dispatched and never settled, so resuming makes it again. */
  stopped: "mid-operation" | "between-children";
  /** `failed`: it ended in an error nothing handled, and resuming is a retry. */
  cause: "interrupted" | "failed";
}

/** What a stopped run folds to — everything `loadRun` and `EngineConfig.answers` take. */
export interface RunLoad {
  /** The machine to hand `loadRun`. Absent when nothing was journaled. */
  loaded?: LoadedInstance;
  /** Whether the machine is still to run: its root has not ended in success. */
  live: boolean;
  /** The variables' heap as the journal last recorded it — `loadRun`'s `heap`. */
  heap: HeapImage;
  /** Recorded call answers by scoped operation id — `EngineConfig.answers`. */
  answers: (scopedId: string) => CallResult | undefined;
  frontier: readonly RunFrontierEntry[];
  /**
   * Operations the machine needs and cannot read back — a completed event whose record is missing or
   * holds no value. Resuming would make those calls again; non-empty means the caller should say so,
   * or refuse when a call has side effects.
   */
  unreadable: readonly { stateId: string; reason: string }[];
}

export interface FoldRunOptions {
  /** The journal, in the order it was written. */
  journal: Iterable<EngineEvent | JournalEntry>;
  /** Every record the run's calls wrote. */
  records: Iterable<StoredRecord>;
  /** The bundle the run runs — the sequence cursor is a position in a state's declared `sequence`. */
  bundle: WorkflowBundle;
}

interface FoldNode {
  id: string;
  stateId: string;
  parentId?: string;
  directed?: { to: string; inputs?: Record<string, JsonValue>; descent?: DirectedDescent };
  descent?: DirectedDescent;
  childKey?: string;
  calledAt?: string;
  scriptCalls: ScriptCallRecord[];
  element?: number;
  inputs: Record<string, ResolvedValue>;
  children: FoldNode[];
  terminated?: { outcome: string; failure?: Failure; at: number };
  index: number;
  iteration: number;
  /** The journal position of this instance's last advancement: a transition, or a new child entered. */
  advancedAt: number;
  superseded: boolean;
  opStarted: boolean;
  opSettled: boolean;
  opCompleted?: OpCompletion;
  /** An operation LIST's completed calls, by index (SPEC §7.1d). */
  callsCompleted: Array<OpCompletion | undefined>;
  opInterrupted: boolean;
  fields: Map<string, ResolvedValue>;
}

interface OpCompletion {
  operationId?: string;
  op: "prompt" | "function";
  metrics?: WorkflowMetrics;
  /** The value the journal carries, for an operation the engine ran itself (a script's code). */
  value?: JsonValue;
}

/**
 * Fold a stopped run's journal and records into the machine that continues it.
 *
 * Pure: it reads what it is handed and writes nothing. See the module header for the rules.
 */
export function foldRun(options: FoldRunOptions): RunLoad {
  const events: EngineEvent[] = [];
  for (const entry of options.journal) events.push("event" in entry && typeof (entry as JournalEntry).atMs === "number" ? (entry as JournalEntry).event : (entry as EngineEvent));
  const heap = heapImageOf(events);
  const none: RunLoad = { live: false, heap, answers: () => undefined, frontier: [], unreadable: [] };

  // --- the journal, folded by durable instance id ---
  const nodes = new Map<string, FoldNode>();
  let lastRootId: string | undefined;
  const deferred = new Set<string>();
  events.forEach((event, at) => {
    switch (event.type) {
      case "instance.entered": {
        const existing = nodes.get(event.instanceId);
        if (existing !== undefined) {
          // A revived instance re-entered: live again. Not an advancement of its parent.
          delete existing.terminated;
          break;
        }
        const node: FoldNode = {
          id: event.instanceId,
          stateId: event.stateId,
          ...(event.parentInstanceId !== undefined ? { parentId: event.parentInstanceId } : {}),
          ...(event.childKey !== undefined ? { childKey: event.childKey } : {}),
          ...(event.calledAt !== undefined ? { calledAt: event.calledAt } : {}),
          ...(event.element !== undefined ? { element: event.element } : {}),
          inputs: event.inputs ?? {},
          children: [],
          scriptCalls: [],
          index: 0,
          iteration: 0,
          advancedAt: 0,
          superseded: false,
          opStarted: false,
          opSettled: false,
          callsCompleted: [],
          opInterrupted: false,
          fields: new Map(),
        };
        nodes.set(node.id, node);
        const parent = event.parentInstanceId === undefined ? undefined : nodes.get(event.parentInstanceId);
        if (parent === undefined) {
          if (event.parentInstanceId === undefined) lastRootId = node.id;
          break;
        }
        parent.children.push(node);
        // A new child is the parent acting; a state a script CALLED is the code waiting on a call.
        if (node.calledAt === undefined) parent.advancedAt = at;
        const owed = parent.directed;
        if (owed !== undefined && owed.to === event.childKey) {
          if (owed.descent !== undefined) node.descent = owed.descent;
          delete parent.directed;
        }
        break;
      }
      case "instance.terminated": {
        const node = nodes.get(event.instanceId);
        if (node !== undefined) node.terminated = { outcome: event.outcome, ...(event.failure !== undefined ? { failure: event.failure } : {}), at };
        break;
      }
      case "transition.taken": {
        const node = nodes.get(event.instanceId);
        if (node === undefined) break;
        node.index = event.index;
        node.iteration = event.iteration;
        node.advancedAt = at;
        if (event.by !== undefined) {
          node.directed = {
            to: event.to,
            ...(event.inputs !== undefined ? { inputs: event.inputs as Record<string, JsonValue> } : {}),
            ...(event.descent !== undefined ? { descent: event.descent } : {}),
          };
          delete node.descent;
          for (let up: FoldNode | undefined = node; up !== undefined; up = up.parentId === undefined ? undefined : nodes.get(up.parentId)) delete up.terminated;
        }
        break;
      }
      case "child.superseded": {
        const target = nodes
          .get(event.instanceId)
          ?.children.filter((child) => child.childKey === event.childKey && !child.superseded)
          .at(-1);
        if (target !== undefined) target.superseded = true;
        break;
      }
      case "operation.started": {
        const node = nodes.get(event.instanceId);
        if (node !== undefined) {
          node.opStarted = true;
          node.opSettled = false;
        }
        break;
      }
      case "operation.completed": {
        const node = nodes.get(event.instanceId);
        if (node === undefined) break;
        node.opSettled = true;
        node.opInterrupted = false;
        const completion: OpCompletion = {
          ...(event.operationId !== undefined ? { operationId: event.operationId } : {}),
          op: event.op,
          ...(event.metrics !== undefined ? { metrics: event.metrics } : {}),
          ...(event.value !== undefined ? { value: event.value } : {}),
        };
        if (event.index !== undefined) node.callsCompleted[event.index] = completion;
        else node.opCompleted = completion;
        break;
      }
      case "operation.failed": {
        const node = nodes.get(event.instanceId);
        if (node === undefined) break;
        node.opSettled = true;
        if (event.index !== undefined) node.callsCompleted[event.index] = undefined;
        else delete node.opCompleted;
        node.opInterrupted = event.failure.classification === "interrupted";
        break;
      }
      case "call.waiting":
        deferred.add(event.operationId);
        break;
      case "script.call.settled":
        nodes.get(event.instanceId)?.scriptCalls.push({
          site: event.site,
          ...(event.outcome === "value" ? { value: event.value as ResolvedValue } : {}),
          ...(event.failure !== undefined ? { failure: event.failure } : {}),
          ...(event.session !== undefined ? { session: event.session } : {}),
          ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
        });
        break;
      case "script.log":
      case "script.phase":
        nodes.get(event.instanceId)?.scriptCalls.push({ site: event.site });
        break;
      case "value.settled": {
        const node = nodes.get(event.instanceId);
        if (node === undefined) break;
        if (event.value === undefined) node.fields.delete(event.field);
        else node.fields.set(event.field, event.value);
        break;
      }
      default:
        break;
    }
  });
  const root = lastRootId !== undefined ? nodes.get(lastRootId) : undefined;
  if (root === undefined) return none;

  // --- the records: call sites, call answers, operation values ---
  const byId = new Map<string, StoredRecord>();
  const answers = new Map<string, CallResult>();
  const sites = new Map<string, Array<readonly [string, number]>>();
  const nextSite = new Map<string, number>();
  for (const record of options.records) {
    byId.set(record.id, record);
    const scope = record.scope;
    if (scope === undefined || scope.sequence < 1) continue;
    // Every dispatched sequence is burned, loaded or not: a fresh site must land above it.
    nextSite.set(scope.instanceId, Math.max(nextSite.get(scope.instanceId) ?? 1, scope.sequence + 1));
    let key: string;
    try {
      key = hashOperation(record.source);
    } catch {
      continue;
    }
    // A deferred call's answer is what someone outside the run said, not a value to replay.
    if (deferred.has(key)) continue;
    const value = record.result !== undefined && !("error" in record.result) ? recordValue(record) : undefined;
    const completed = record.result !== undefined && !("error" in record.result);
    // A completed record with no value is not a site: reusing its sequence would recompute its id,
    // find no answer, and dispatch into a row that already settled.
    if (completed && value === undefined) continue;
    const list = sites.get(scope.instanceId);
    if (list === undefined) sites.set(scope.instanceId, [[key, scope.sequence]]);
    else list.push([key, scope.sequence]);
    if (value !== undefined) answers.set(scopedOperationId(key, scope), { value: value as ResolvedValue });
  }

  // --- the machine, top-down ---
  const unreadable: Array<{ stateId: string; reason: string }> = [];
  const frontier: RunFrontierEntry[] = [];

  const completionOf = (node: FoldNode, completion: OpCompletion, required: boolean): LoadedOperation | undefined => {
    const miss = (reason: string): undefined => {
      if (required) unreadable.push({ stateId: node.stateId, reason });
      return undefined;
    };
    const record = completion.operationId !== undefined ? byId.get(completion.operationId) : undefined;
    if (record === undefined && completion.value !== undefined) {
      return { value: completion.value as ResolvedValue, ...(completion.metrics !== undefined ? { metrics: completion.metrics } : {}) };
    }
    if (completion.operationId === undefined) return miss("its completion names no record");
    if (record === undefined) return miss("no record for this operation");
    if (record.result === undefined || "error" in record.result) return miss("its record did not complete");
    const value = recordValue(record);
    if (value === undefined) return miss("its record holds no value");
    const sessionRef = completion.metrics?.sessionRef;
    return {
      value: value as ResolvedValue,
      ...(completion.metrics !== undefined ? { metrics: completion.metrics } : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
    };
  };

  const operationOf = (node: FoldNode, required: boolean): LoadedInstance["operation"] => {
    if (node.callsCompleted.length > 0) {
      // A list loads as its completed PREFIX: the engine resumes at the first call without one.
      const prefix: LoadedOperation[] = [];
      for (const completion of node.callsCompleted) {
        const read = completion === undefined ? undefined : completionOf(node, completion, required);
        if (read === undefined) break;
        prefix.push(read);
      }
      return prefix.length > 0 ? prefix : undefined;
    }
    return node.opCompleted === undefined ? undefined : completionOf(node, node.opCompleted, required);
  };

  const emit = (node: FoldNode, live: boolean, occurrence: number, prefix: InstanceAddress): LoadedInstance => {
    const address: InstanceAddress =
      node.childKey === undefined ? prefix : [...prefix, { childKey: node.childKey, occurrence, ...(node.element !== undefined ? { element: node.element } : {}) }];
    const children: LoadedInstance[] = [];
    const unanswered: Array<{ key: string; at: number }> = [];
    const seen = new Map<string, number>();
    let anyChildLive = false;
    for (const child of node.children) {
      const key = child.childKey ?? "";
      const childOccurrence = occurrenceOf(seen, key, child.element);
      if (child.superseded) continue;
      const childLive =
        live &&
        (child.terminated === undefined ||
          (child.terminated.outcome !== "success" && child.terminated.outcome !== "skipped" && child.terminated.at > node.advancedAt));
      if (childLive) anyChildLive = true;
      else if (live && child.calledAt === undefined && child.terminated?.outcome === "success" && child.terminated.at > node.advancedAt) {
        unanswered.push({ key, at: child.terminated.at });
      }
      children.push(emit(child, childLive, childOccurrence, address));
    }
    const hasOp = node.opStarted || node.opCompleted !== undefined || node.callsCompleted.length > 0;
    // Required for a live instance (re-making a completed call is the double-apply this prevents) and
    // for successful history (its outputs are recomputed from the value); a failed one runs again.
    const operation = hasOp ? operationOf(node, live || node.terminated?.outcome === "success") : undefined;
    if (live && !anyChildLive) {
      frontier.push({
        address,
        stateId: node.stateId,
        instanceId: node.id,
        stopped: node.opStarted && (!node.opSettled || node.opInterrupted) ? "mid-operation" : "between-children",
        cause: node.terminated !== undefined && (node.terminated.outcome === "error" || node.terminated.outcome === "timeout") ? "failed" : "interrupted",
      });
    }
    const nodeSites = sites.get(node.id);
    const nodeNextSite = nextSite.get(node.id);
    const cursor = cursorOf(node, options.bundle);
    return {
      id: node.id,
      stateId: node.stateId,
      ...(node.childKey !== undefined ? { childKey: node.childKey } : {}),
      occurrence,
      ...(node.element !== undefined ? { element: node.element } : {}),
      ...(node.calledAt !== undefined ? { calledAt: node.calledAt } : {}),
      inputs: node.inputs,
      index: node.index,
      iteration: node.iteration,
      ...(cursor !== undefined ? { cursor } : {}),
      live,
      ...(node.terminated !== undefined && !live
        ? {
            outcome: node.terminated.outcome as NonNullable<LoadedInstance["outcome"]>,
            ...(node.terminated.failure !== undefined ? { failure: node.terminated.failure } : {}),
          }
        : {}),
      ...(operation !== undefined ? { operation } : {}),
      ...(live && unanswered.length > 0 ? { unanswered: [...new Set(unanswered.sort((a, b) => a.at - b.at).map((entry) => entry.key))] } : {}),
      ...(nodeSites !== undefined ? { sites: nodeSites } : {}),
      ...(nodeNextSite !== undefined ? { nextSite: nodeNextSite } : {}),
      ...(live && node.directed !== undefined ? { directed: node.directed as NonNullable<LoadedInstance["directed"]> } : {}),
      ...(live && node.descent !== undefined && node.descent.path.length > 0 ? { descent: node.descent } : {}),
      ...(node.fields.size > 0 ? { fields: Object.fromEntries(node.fields) } : {}),
      ...(node.scriptCalls.length > 0 ? { scriptCalls: node.scriptCalls } : {}),
      ...(children.length > 0 ? { children } : {}),
    };
  };

  const live = root.terminated === undefined || root.terminated.outcome !== "success";
  const loaded = emit(root, live, 0, []);
  return { loaded, live, heap, answers: (scopedId) => answers.get(scopedId), frontier, unreadable };
}

/**
 * The index of the last ENTERED sequence member — where the walk stands. The journal says which child
 * entered; only the definition knows where that key sits in the sequence.
 */
function cursorOf(node: FoldNode, bundle: WorkflowBundle): number | undefined {
  const sequence = bundle.states[node.stateId]?.sequence;
  if (sequence === undefined || sequence.length === 0) return undefined;
  for (let i = node.children.length - 1; i >= 0; i--) {
    const key = node.children[i]?.childKey;
    if (key === undefined) continue;
    const at = sequence.indexOf(key);
    if (at >= 0) return at;
  }
  return undefined;
}

/**
 * The value out of a record — the payload `withRecord` stored, which for a PROMPT op is the whole
 * `LlmOutput` (messages, reasoning, tools) rather than the value the op declared. Told apart by the op
 * kind AND `finishReason`, the payload's one required field: a scripted prompt executor stores the bare
 * value, and a function may return anything.
 */
function recordValue(record: StoredRecord): unknown {
  const result = record.result;
  if (result === undefined || "error" in result) return undefined;
  const value = result.value as unknown;
  if (value === undefined) return undefined;
  const isLlmPayload =
    record.source.kind === "prompt" &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { finishReason?: unknown }).finishReason === "string";
  return isLlmPayload ? (value as { value?: unknown }).value : value;
}

/**
 * The occurrence of the next entry under `key`, counting it. A fan-out's elements are ONE entry: the
 * first element takes a fresh occurrence and the rest share it.
 */
export function occurrenceOf(seen: Map<string, number>, key: string, element: number | undefined): number {
  if (element !== undefined && element > 0) return Math.max(0, (seen.get(key) ?? 1) - 1);
  const occurrence = seen.get(key) ?? 0;
  seen.set(key, occurrence + 1);
  return occurrence;
}
