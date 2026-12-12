/**
 * A compiled script's variables live in its states' scopes (SCRIPTS.md §8): what lives across a cut is
 * declared on the state it belongs to, and every state — a fan-out's elements included — reads and
 * assigns it there. Pinned here: a run STOPPED anywhere and loaded from its journal (SCRIPTS.md §11,
 * SPEC §10.3) sees its variables as they were — the heap the journal folds to, not a re-run's.
 */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { MapSessionStore, withRecord, withSessionPosition, type JsonValue, type ResolvedValue } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { compileScript } from "../src/scriptCompile.js";
import type { StateDef } from "../src/format.js";
import type { LoadedInstance, LoadedOperation } from "../src/load.js";
import { InMemoryPersistence, type EngineEvent } from "../src/ports.js";
import { heapImageOf } from "../src/vars.js";
import { FakePromptExecutor, newRegistry, ok, promptOf } from "./fakes.js";

const ROOT = "/wf";

type Model = (prompt: string) => JsonValue;

async function engineFor(source: string, model: Model) {
  const file = `${ROOT}/s.ts`;
  const vfs = { read: (p: string) => (p === file ? source : undefined), list: () => [] };
  const compiled = await compileScript({ file, stateId: "s", vfs, requirePath: [ROOT] });
  const fake = new FakePromptExecutor((call) => ok(model(promptOf(call))));
  const sessions = new MapSessionStore();
  const persistence = new InMemoryPersistence();
  const engine = new WorkflowEngine({
    bundle: loadBundle(compiled.documents as Record<string, StateDef>, "s"),
    registry: newRegistry(),
    prompt: withSessionPosition({ sessions }, withRecord({ records: sessions as never }, fake as never)) as never,
    sessions,
    validator: new SchemaValidator(),
    persistence,
    scripts: { vfs, requirePath: [ROOT] },
  } as never);
  return { engine, calls: () => fake.calls.map((c) => promptOf(c)), events: () => persistence.events.map(({ event }) => event) };
}

/**
 * The run as a host loads it from its journal, stopped after `events` (SPEC §10.3): every instance
 * entered, live unless it terminated, with what its operations completed, where its rules stood, and
 * which finished children it had not yet answered. A call's answer is the model's — a host reads it
 * from its record store; here the model is a function of the prompt the call state was handed.
 */
function loadedFrom(events: readonly EngineEvent[], model: Model): LoadedInstance {
  type Node = LoadedInstance & { children: LoadedInstance[]; ops: LoadedOperation[]; single?: LoadedOperation; unansweredSet: Set<string> };
  const nodes = new Map<string, Node>();
  const occurrences = new Map<string, number>();
  let root: Node | undefined;
  for (const event of events) {
    if (event.type === "instance.entered") {
      if (event.calledAt !== undefined) continue;
      const node: Node = { id: event.instanceId, stateId: event.stateId, inputs: event.inputs, live: true, children: [], ops: [], unansweredSet: new Set() };
      if (event.childKey !== undefined) node.childKey = event.childKey;
      if (event.element !== undefined) node.element = event.element;
      const parent = event.parentInstanceId !== undefined ? nodes.get(event.parentInstanceId) : undefined;
      if (parent === undefined) root = node;
      else {
        // A fan-out's elements share one entry; a loop's pass supersedes the one before it.
        const slot = `${parent.id}\u0000${event.childKey}`;
        const fresh = event.element === undefined || event.element === 0;
        const occurrence = (occurrences.get(slot) ?? -1) + (fresh ? 1 : 0);
        occurrences.set(slot, occurrence);
        node.occurrence = occurrence;
        if (fresh) parent.children = parent.children.filter((c) => c.childKey !== event.childKey);
        parent.children.push(node);
        // Entering a child advances the parent past whatever it had finished.
        parent.unansweredSet.clear();
      }
      nodes.set(node.id, node);
    } else if (event.type === "operation.completed") {
      const node = nodes.get(event.instanceId)!;
      const value = (event.value ?? (event.op === "prompt" ? model(String((node.inputs._call as { prompt: string }).prompt)) : null)) as ResolvedValue;
      const record: LoadedOperation = { value, ...(event.metrics !== undefined ? { metrics: event.metrics } : {}) };
      if (event.index !== undefined) node.ops[event.index] = record;
      else node.single = record;
    } else if (event.type === "transition.taken") {
      const node = nodes.get(event.instanceId)!;
      node.index = event.index;
      node.iteration = event.iteration;
      node.unansweredSet.clear();
    } else if (event.type === "instance.terminated") {
      const node = nodes.get(event.instanceId);
      if (node === undefined) continue;
      node.live = false;
      node.outcome = event.outcome;
      if (event.failure !== undefined) node.failure = event.failure;
      const parent = [...nodes.values()].find((n) => n.children.includes(node));
      if (parent !== undefined && node.childKey !== undefined) parent.unansweredSet.add(node.childKey);
    }
  }
  const finish = (node: Node): LoadedInstance => {
    const { ops, single, unansweredSet, children, ...rest } = node;
    const out: LoadedInstance = { ...rest, children: children.map((c) => finish(c as Node)) };
    if (ops.length > 0) out.operation = ops;
    else if (single !== undefined) out.operation = single;
    if (unansweredSet.size > 0) out.unanswered = [...unansweredSet];
    return out;
  };
  return finish(root!);
}

const SUMMING = `export default async function f(xs: string[]) {
  let total = 0;
  const seen = new Set<string>();
  const notes: string[] = [];
  const at = new Date(0);
  await parallel(xs.map((x) => async () => {
    const n = await llm<number>("count " + x);
    total += n;
    seen.add(x);
  }));
  notes.push("after fan-out " + total);
  const word = await llm<string>("name " + total);
  notes.push("named " + word);
  return { total, seen: [...seen].sort(), notes, word, at: at.toISOString() };
}`;

const model: Model = (prompt) => (prompt.startsWith("count ") ? { value: prompt.length - "count ".length } : `n${prompt.slice("name ".length)}`);

const WHOLE = { total: 6, seen: ["a", "bb", "ccc"], notes: ["after fan-out 6", "named n6"], word: "n6", at: new Date(0).toISOString() };

describe("a compiled script's variables across a stop (SCRIPTS.md §8, §11)", () => {
  it("runs whole: every element assigns the one total, the one Set", async () => {
    const first = await engineFor(SUMMING, model);
    const result = await first.engine.run({ inputs: { xs: ["a", "bb", "ccc"] } });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual(WHOLE);
    expect(first.calls().sort()).toEqual(["count a", "count bb", "count ccc", "name 6"]);
  });

  /** The first run, whole, and the stopped run it leaves when it is cut after `at`. */
  async function stoppedAt(at: (events: readonly EngineEvent[]) => number) {
    const first = await engineFor(SUMMING, model);
    await first.engine.run({ inputs: { xs: ["a", "bb", "ccc"] } });
    const events = first.events();
    const cut = at(events) + 1;
    expect(cut).toBeGreaterThan(0);
    const kept = events.slice(0, cut);
    const second = await engineFor(SUMMING, model);
    const resumed = await second.engine.loadRun(loadedFrom(kept, model), { inputs: {}, heap: heapImageOf(kept) });
    return { resumed, calls: second.calls(), events: second.events(), heap: heapImageOf(kept), kept };
  }
  const enteredAt = (events: readonly EngineEvent[], test: (stateId: string) => boolean) => events.findIndex((e) => e.type === "instance.entered" && test(e.stateId));

  it("stopped as the call after the fan-out was entered: the fan-out's sums and the Set are as it left them, and only that call is made again", async () => {
    const { resumed, calls, events } = await stoppedAt((events) => {
      // The call whose prompt is the name — the second call state of the root.
      const named = events.findIndex((e) => e.type === "instance.entered" && /^s\/call_\d+$/.test(e.stateId) && JSON.stringify(e.inputs).includes("name "));
      return named;
    });
    expect(resumed.outcome).toBe("success");
    expect(resumed.outputs).toEqual(WHOLE);
    expect(calls).toEqual(["name 6"]);
    // Nothing the stopped run declared is declared again: the loaded scopes are the journal's.
    expect(events.some((e) => e.type === "var.declared")).toBe(false);
  });

  it("stopped as the code after the fan-out was entered: it runs again from the variables the elements left, once", async () => {
    const { resumed, calls } = await stoppedAt((events) => enteredAt(events, (id) => /^s\/after_\d+$/.test(id)));
    expect(resumed.outcome).toBe("success");
    // `notes.push` ran in the stopped run too — but its write was never journaled, so it is not doubled.
    expect(resumed.outputs).toEqual(WHOLE);
    expect(calls).toEqual(["name 6"]);
  });

  it("stopped inside the fan-out: what the elements that ran had summed is kept, and nothing is summed twice", async () => {
    const { resumed, calls, heap } = await stoppedAt((events) =>
      // The first element's code after its call has completed — its `total += n` is journaled with it.
      events.findIndex((e) => e.type === "operation.completed" && e.index === 1 && /^s\/map_\d+\/call_\d+$/.test(e.stateId)),
    );
    // The journal holds that one element's write, and only it — though the other elements' code had
    // run by then too: each segment's writes are recorded as its code returns.
    const root = heap.objects["@/"] as { scope: { vars: Record<string, unknown> } };
    expect(root.scope.vars.total).toBe(1);
    expect(Object.values(heap.objects)).toContainEqual({ set: ["a"] });
    expect(resumed.outcome).toBe("success");
    // The other two elements' code runs again on the loaded total, and adds what it adds once.
    expect(resumed.outputs).toEqual(WHOLE);
    // Their calls had answered: nothing is asked again but the name.
    expect(calls).toEqual(["name 6"]);
  });
});
