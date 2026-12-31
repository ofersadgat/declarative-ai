/** `sleep()` (SCRIPTS.md §17): a wait whose END is recorded as it begins, so a stop does not lengthen it. */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { hostFunction, MapSessionStore, withRecord, withSessionPosition } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { compileScript } from "../src/scriptCompile.js";
import { durationMs, MAX_TIMER_MS, momentMs, waitUntil } from "../src/duration.js";
import type { StateDef } from "../src/format.js";
import type { LoadedInstance } from "../src/load.js";
import { InMemoryPersistence, type EngineEvent } from "../src/ports.js";
import { FakePromptExecutor, newRegistry, ok, promptOf } from "./fakes.js";

const ROOT = "/wf";
const vfsOf = (source: string) => ({ read: (p: string) => (p === `${ROOT}/s.ts` ? source : undefined), list: () => [] });
const compile = (source: string) => compileScript({ file: `${ROOT}/s.ts`, stateId: "s", vfs: vfsOf(source), requirePath: [ROOT] });

async function engineFor(source: string, options: { now?: () => number; sleep?: (until: string, signal?: AbortSignal) => Promise<void> } = {}) {
  const compiled = await compile(source);
  const registry = newRegistry();
  const slept = options.sleep;
  if (slept !== undefined) {
    registry.functions.set("sleep", hostFunction(async (i: Record<string, unknown>, ctx?: { abortSignal?: AbortSignal }) => (await slept(String(i["until"]), ctx?.abortSignal), ok(null)) as never, { interactive: false, readOnly: true, memoizable: false }));
  }
  const fake = new FakePromptExecutor((call) => ok(promptOf(call).toUpperCase()));
  const sessions = new MapSessionStore();
  const persistence = new InMemoryPersistence();
  const engine = new WorkflowEngine({
    bundle: loadBundle(compiled.documents as Record<string, StateDef>, "s"),
    registry,
    prompt: withSessionPosition({ sessions }, withRecord({ records: sessions as never }, fake as never)) as never,
    sessions,
    validator: new SchemaValidator(),
    persistence,
    ...(options.now !== undefined ? { clock: { now: options.now } } : {}),
    scripts: { vfs: vfsOf(source), requirePath: [ROOT] },
  } as never);
  return { engine, compiled, calls: () => fake.calls.map((c) => promptOf(c)), events: (): EngineEvent[] => persistence.events.map(({ event }) => event) };
}

const NAP = `export default async function s() { await sleep("2 days"); return await llm("up"); }`;

describe("sleep()", () => {
  it("is a step of its own, keyed `sleep`, that says how long", async () => {
    const { documents } = await compile(`export default async function s(n: number) { await sleep("2 days"); await sleep(n); await sleep({ until: "2027-01-01T09:00:00Z", label: "New Year" }); }`);
    expect(Object.fromEntries(Object.entries(documents).filter(([id]) => id !== "s").map(([id, d]) => [id, (d as { label?: string }).label]))).toEqual({ "s/sleep": "sleep 2 days", "s/sleep_2": "sleep", "s/new_year": "New Year" });
  });

  it("refuses, when compiling, what is no length of time — and, running, one it was handed", async () => {
    await expect(compile(`export default async function s() { await sleep("a while"); }`)).rejects.toThrow(/s\.ts:1:.*"a while" is not a length of time/);
    const { engine } = await engineFor(`export default async function s(t: string) { await sleep(t); }`);
    const result = await engine.run({ inputs: { t: "soon" } });
    expect(result.outcome).toBe("error");
    expect(JSON.stringify(result)).toContain("is not a length of time");
  });

  it("a script's own `sleep` is the script's", async () => {
    const { documents } = await compile(`const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));\nexport const go = 1;\nexport default async function s() { await sleep(1); return "x"; }`);
    expect(Object.keys(documents)).toEqual(["s"]);
  });

  it("is handed to the host's function as the moment it ends", async () => {
    const at: string[] = [];
    const { engine } = await engineFor(NAP, { now: () => Date.parse("2026-12-30T00:00:00Z"), sleep: async (until) => void at.push(until) });
    expect((await engine.run({ inputs: {} })).outputs).toEqual({ result: "UP" });
    expect(at).toEqual(["2027-01-01T00:00:00.000Z"]);
  });

  it("without one, the engine waits it out itself — and is over at once when it is stopped", async () => {
    const short = await engineFor(`export default async function s() { await sleep("40ms"); return await llm("up"); }`);
    const began = Date.now();
    expect((await short.engine.run({ inputs: {} })).outputs).toEqual({ result: "UP" });
    expect(Date.now() - began).toBeGreaterThanOrEqual(35);
    const stop = new AbortController();
    const long = await engineFor(NAP);
    const running = long.engine.run({ inputs: {}, abortSignal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    expect((await running).outcome).not.toBe("success");
    expect(long.calls()).toEqual([]);
  });

  it("taken up again, wakes when it was going to: the time it was stopped counts", async () => {
    let now = Date.parse("2026-12-30T00:00:00Z");
    const stop = new AbortController();
    const first = await engineFor(NAP, { now: () => now, sleep: (_until, signal) => new Promise((_, no) => signal?.addEventListener("abort", () => no(new Error("stopped")))) });
    const running = first.engine.run({ inputs: {}, abortSignal: stop.signal });
    await expect.poll(() => first.events().some((e) => e.type === "script.call.settled")).toBe(true);
    const kept = first.events();
    stop.abort();
    await running;
    // As a host loads it: the root's code done, the step live with the moment it recorded.
    const entered = kept.filter((e): e is Extract<EngineEvent, { type: "instance.entered" }> => e.type === "instance.entered");
    const settled = kept.find((e): e is Extract<EngineEvent, { type: "script.call.settled" }> => e.type === "script.call.settled")!;
    const done = kept.find((e): e is Extract<EngineEvent, { type: "operation.completed" }> => e.type === "operation.completed")!;
    const child: LoadedInstance = { id: entered[1]!.instanceId, stateId: entered[1]!.stateId, childKey: "sleep", inputs: entered[1]!.inputs, live: true, children: [], occurrence: 0, scriptCalls: [{ site: settled.site, value: settled.value }] } as never;
    const root: LoadedInstance = { id: entered[0]!.instanceId, stateId: "s", inputs: {}, live: true, children: [child], operation: { value: done.value } } as never;
    now = Date.parse("2027-02-01T00:00:00Z");
    const at: string[] = [];
    const second = await engineFor(NAP, { now: () => now, sleep: async (until) => void at.push(until) });
    expect((await second.engine.loadRun(root, { inputs: {} })).outputs).toEqual({ result: "UP" });
    expect(at).toEqual(["2027-01-01T00:00:00.000Z"]);
  });
});

describe("a length of time", () => {
  it("is read the way it is written", () => {
    expect(["90", "90s", "1.5h", "2 days", "1h 30m", "1h30m", "250ms", "1 Week", 5].map(durationMs)).toEqual([90_000, 90_000, 5_400_000, 172_800_000, 5_400_000, 5_400_000, 250, 604_800_000, 5000]);
    expect(["", "soon", "2 fortnights", "h", "-1s", "1h and 2m", -1, Number.NaN, null].map(durationMs)).toEqual(Array(9).fill(undefined));
    expect(momentMs("2027-01-01T00:00:00Z")).toBe(Date.parse("2027-01-01T00:00:00Z"));
    expect(momentMs("tomorrow")).toBeUndefined();
  });

  it("longer than a timer can be set for is waited out in several, not at once", async () => {
    let came: boolean | undefined;
    const stop = new AbortController();
    const wait = waitUntil(Date.now() + 40 * MAX_TIMER_MS, stop.signal).then((r) => (came = r));
    await new Promise((r) => setTimeout(r, 40));
    expect(came).toBeUndefined();
    stop.abort();
    await wait;
    expect(came).toBe(false);
  });
});
