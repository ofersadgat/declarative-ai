/**
 * Durable runs: a run journaled to files and recorded call by call, stopped, and continued from what
 * the files hold. The assertion that matters is which calls happen on the second run — a resume that
 * re-makes a call the first run already made has not resumed anything.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostFunction, type ExecResult, type ExecServices, type HostCapabilities, type RecordStore, type ResolvedValue } from "@declarative-ai/exec";
import type { JsonValue } from "@declarative-ai/json";
import { SchemaValidator } from "@declarative-ai/validate";
import { newRegistry, ok } from "./fakes.js";
import { WorkflowEngine, type CallResult } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import type { StateDef } from "../src/format.js";
import { FileJournal, FileRecordStore, foldRun, MemoryRecordStore, recordedExecutors } from "../src/durable.js";
import { InMemoryPersistence, type EngineEvent, type Persistence, type WorkflowMetrics } from "../src/ports.js";

const HOST: HostCapabilities = { interactive: false, readOnly: true, memoizable: false };

const leaf = (name: string, answer: JsonValue): StateDef => ({
  label: name,
  outputs: { answer: { schema: {} } },
  operation: { kind: "function", function: "tally", args: { name, answer } },
});

/** Root → `a` then `b`, the root's outputs reading both. */
const FLAT: Record<string, StateDef> = {
  root: {
    label: "Root",
    outputs: {
      first: { schema: {}, binding: ".children.a.output.answer" },
      second: { schema: {}, binding: ".children.b.output.answer" },
    },
    children: { a: { state: "root/a" }, b: { state: "root/b" } },
    sequence: ["a", "b"],
  },
  "root/a": leaf("a", "from a"),
  "root/b": leaf("b", "from b"),
};

const bundle = loadBundle(FLAT, "root");

/**
 * An engine whose `tally` records that it was asked. With `hang`, asking for that name never answers
 * until the run is aborted — a call in flight when the process stops — and `onHang` fires as it starts.
 */
function engineOf(options: { persistence: Persistence; records: RecordStore; dispatched: string[]; hang?: string; onHang?: () => void; answers?: (id: string) => CallResult | undefined }): WorkflowEngine {
  const registry = newRegistry();
  registry.functions.set(
    "tally",
    hostFunction(async (inputs: Record<string, unknown>, ctx: ExecServices) => {
      const { name, answer } = inputs as { name: string; answer: JsonValue };
      options.dispatched.push(name);
      if (name === options.hang) {
        options.onHang?.();
        await new Promise((_resolve, reject) => ctx.abortSignal?.addEventListener("abort", () => reject(new Error("stopped"))));
      }
      return ok({ answer }) as ExecResult<ResolvedValue, WorkflowMetrics>;
    }, HOST),
  );
  return new WorkflowEngine({
    bundle,
    registry,
    validator: new SchemaValidator(),
    persistence: options.persistence,
    ...recordedExecutors({ records: options.records, registry }),
    ...(options.answers !== undefined ? { answers: options.answers } : {}),
  });
}

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("a durable run", () => {
  it("continues from its files after it was stopped mid-call, making only the call it was in", async () => {
    dir = mkdtempSync(join(tmpdir(), "hw-durable-"));
    const journalPath = join(dir, "run.jsonl");
    const recordsPath = join(dir, "records.jsonl");

    const first: string[] = [];
    const controller = new AbortController();
    const stopped = await engineOf({
      persistence: new FileJournal(journalPath),
      records: new FileRecordStore(recordsPath),
      dispatched: first,
      hang: "b",
      onHang: () => queueMicrotask(() => controller.abort()),
    }).run({ inputs: {}, abortSignal: controller.signal });
    expect(stopped.outcome).toBe("canceled");
    expect(first).toEqual(["a", "b"]);

    // A new process: everything comes from the files.
    const load = foldRun({ journal: FileJournal.read(journalPath), records: new FileRecordStore(recordsPath).records(), bundle });
    expect(load.live).toBe(true);
    expect(load.unreadable).toEqual([]);
    expect(load.frontier.map((entry) => entry.stateId)).toEqual(["root/b"]);

    const second: string[] = [];
    const resumed = await engineOf({
      persistence: new FileJournal(journalPath),
      records: new FileRecordStore(recordsPath),
      dispatched: second,
      answers: load.answers,
    }).loadRun(load.loaded!, { inputs: {}, heap: load.heap });
    expect(resumed.outcome).toBe("success");
    expect(second).toEqual(["b"]);
    expect(resumed.outputs).toEqual({ first: "from a", second: "from b" });

    // Folded again, the run has ended: nothing is left to resume.
    const after = foldRun({ journal: FileJournal.read(journalPath), records: new FileRecordStore(recordsPath).records(), bundle });
    expect(after.live).toBe(false);
  });

  it("re-dispatches a call the process died in into the record it left open", async () => {
    // A process that DIES writes nothing after the moment it died: no cancellation, no settle.
    const journal = new InMemoryPersistence();
    const records = new MemoryRecordStore();
    let alive = true;
    const gatedJournal: Persistence = { record: (event: EngineEvent, at: number) => void (alive && journal.record(event, at)) };
    const gatedRecords: RecordStore = {
      append: (stub) => (alive ? records.append(stub) : { id: stub.id }),
      finish: (ref, settled) => void (alive && records.finish(ref, settled)),
    };
    const controller = new AbortController();
    await engineOf({
      persistence: gatedJournal,
      records: gatedRecords,
      dispatched: [],
      hang: "b",
      onHang: () => {
        alive = false;
        queueMicrotask(() => controller.abort());
      },
    }).run({ inputs: {}, abortSignal: controller.signal });
    const open = records.records().filter((record) => record.result === undefined);
    expect(open).toHaveLength(1);

    const load = foldRun({ journal: journal.events, records: records.records(), bundle });
    expect(load.frontier).toEqual([expect.objectContaining({ stateId: "root/b", stopped: "mid-operation", cause: "interrupted" })]);

    const second: string[] = [];
    const resumed = await engineOf({ persistence: journal, records, dispatched: second, answers: load.answers }).loadRun(load.loaded!, { inputs: {}, heap: load.heap });
    expect(resumed.outcome).toBe("success");
    expect(second).toEqual(["b"]);
    // The same ask, made again from the same site: the same id, so the same row — not a second one.
    expect(records.get(open[0]!.id)?.result).toEqual({ value: { answer: "from b" } });
    expect(records.records()).toHaveLength(2);
  });

  it("folds a run that ended to nothing left to do", async () => {
    const journal = new InMemoryPersistence();
    const records = new MemoryRecordStore();
    const done = await engineOf({ persistence: journal, records, dispatched: [] }).run({ inputs: {} });
    expect(done.outcome).toBe("success");
    const load = foldRun({ journal: journal.events, records: records.records(), bundle });
    expect(load.live).toBe(false);
    expect(load.frontier).toEqual([]);
  });

  it("folds nothing journaled to no machine", () => {
    const load = foldRun({ journal: [], records: [], bundle });
    expect(load.loaded).toBeUndefined();
    expect(load.live).toBe(false);
  });
});
