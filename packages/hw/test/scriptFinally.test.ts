/**
 * `finally` around a cut (SCRIPTS.md §7), and steps named by their labels.
 *
 * A `finally` compiled to states has to do what JavaScript's does, so each shape here runs twice: with
 * the script's code as ONE state (`compile: "state"`), where Node runs the `try` itself, and with a
 * state per call, where the compiler's does. Whatever Node does is what is expected.
 */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { MapSessionStore, withRecord, withSessionPosition, type JsonValue } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { validateBundle } from "../src/validate.js";
import { compileScript, type CompiledScript } from "../src/scriptCompile.js";
import type { StateDef } from "../src/format.js";
import { InMemoryPersistence, type EngineEvent } from "../src/ports.js";
import { heapImageOf } from "../src/vars.js";
import { loadedFrom } from "./loadedFrom.js";
import { FakePromptExecutor, newRegistry, ok, promptOf } from "./fakes.js";

const ROOT = "/wf";
type Mode = "state" | "phases" | "calls";

const compiles = new Map<string, Promise<CompiledScript>>();
const compile = (source: string): Promise<CompiledScript> => {
  const file = `${ROOT}/s.ts`;
  const made = compiles.get(source) ?? compileScript({ file, stateId: "s", vfs: { read: (p: string) => (p === file ? source : undefined), list: () => [] }, requirePath: [ROOT] });
  compiles.set(source, made);
  return made;
};

/** `llm("fail …")` fails; any other prompt answers itself, upper-cased. */
const answer = (prompt: string) => (prompt.startsWith("fail") ? ({ error: { classification: "permanent", reason: `no: ${prompt}` } } as never) : ok(prompt.toUpperCase()));

async function engineFor(source: string, onCall: (prompt: string) => unknown = () => undefined) {
  const file = `${ROOT}/s.ts`;
  const vfs = { read: (p: string) => (p === file ? source : undefined), list: () => [] };
  const compiled = await compile(source);
  const bundle = loadBundle(compiled.documents as Record<string, StateDef>, "s");
  const report = validateBundle(bundle, {} as never) as { errors: Array<{ stateId: string; path: string; message: string }> };
  expect(report.errors).toEqual([]);
  const fake = new FakePromptExecutor((call) => (onCall(promptOf(call)), answer(promptOf(call))));
  const sessions = new MapSessionStore();
  const persistence = new InMemoryPersistence();
  const engine = new WorkflowEngine({
    bundle,
    registry: newRegistry(),
    prompt: withSessionPosition({ sessions }, withRecord({ records: sessions as never }, fake as never)) as never,
    sessions,
    validator: new SchemaValidator(),
    persistence,
    scripts: { vfs, requirePath: [ROOT] },
  } as never);
  return { engine, compiled, calls: () => fake.calls.map((c) => promptOf(c)), events: () => persistence.events.map(({ event }) => event) };
}

const scriptOf = (body: string, mode: Mode): string => `export const meta = { name: "s", compile: "${mode}" };
export default async function s(n: number): Promise<any> {
  const at: string[] = [];
${body}
}`;

async function outcomeOf(body: string, mode: Mode, n: number) {
  const { engine, calls } = await engineFor(scriptOf(body, mode));
  const result = await engine.run({ inputs: { n } });
  // Where in the script it failed is said by both; which copy of the script's line, by neither.
  return { outcome: result.outcome, outputs: result.outputs, reason: (result as { failure?: { reason?: string } }).failure?.reason, calls: calls() };
}

const SHAPES: Record<string, string> = {
  "runs after a try that ends": `
  try { at.push(await llm("one")); } finally { at.push("f"); }
  return at;`,
  "runs a call of its own": `
  try { at.push(await llm("one")); } finally { at.push(await llm("clean up")); }
  return at;`,
  "runs when a call fails, and the failure goes on": `
  try { await llm("fail " + n); } finally { await llm("clean up"); }
  return at;`,
  "runs when a call fails with nothing to call in it": `
  try { await llm("fail " + n); } finally { at.push("f"); }
  return at;`,
  "runs when the code throws, and an outer catch gets the error": `
  try {
    try { at.push(await llm("one")); throw Object.assign(new RangeError("too far"), { code: 7 }); } finally { at.push(await llm("clean up")); }
  } catch (e: any) { at.push(e.name + ":" + e.message + ":" + e.code); }
  return at;`,
  "throws the very error again when nothing cuts it": `
  class Odd extends Error { extra = { deep: [1] }; }
  try {
    try { at.push(await llm("one")); throw new Odd("odd"); } finally { at.push("f"); }
  } catch (e: any) { at.push(String(e instanceof Odd) + JSON.stringify(e.extra)); }
  return at;`,
  "throws a value that is no error": `
  try {
    try { await llm("one"); throw { why: ["x"] }; } finally { await llm("clean up"); }
  } catch (e: any) { at.push(JSON.stringify(e)); }
  return at;`,
  "with a catch, runs after it": `
  try { await llm("fail"); } catch (e: any) { at.push(e.message); at.push(await llm("handled")); } finally { at.push(await llm("clean up")); }
  return at;`,
  "runs when the catch throws": `
  try {
    try { await llm("fail"); } catch (e: any) { throw new Error("again: " + e.message); } finally { at.push(await llm("clean up")); }
  } catch (e: any) { at.push(e.message); }
  return at;`,
  "a return waits for it": `
  try { const r = await llm("one"); if (n > 1) return [r, n]; at.push("fell"); } finally { at.push(await llm("clean up " + n)); }
  return at;`,
  "a return keeps the value it had": `
  let v = "before";
  try { await llm("one"); return v; } finally { v = await llm("after"); }`,
  "its own return wins": `
  try { await llm("fail"); } finally { await llm("clean up"); return "mine"; }`,
  "break and continue go through it": `
  for (const x of ["a", "b", "c", "d"]) {
    try {
      const r = await llm(x);
      if (r === "B") continue;
      if (r === "C") break;
      at.push(r);
    } finally { at.push(await llm("f" + x)); }
    at.push("end " + x);
  }
  return at;`,
  "a labelled jump goes through every one between": `
  outer: for (const x of ["a", "b"]) {
    for (const y of ["1", "2", "3"]) {
      try {
        try { const r = await llm(x + y); if (y === "2") { if (x === "a") continue outer; break outer; } at.push(r); }
        finally { at.push("in " + (await llm("i" + x + y))); }
      } finally { at.push("out"); }
    }
  }
  return at;`,
  "a return goes through every one around it": `
  try {
    try { await llm("one"); return at; } finally { at.push(await llm("inner")); }
  } finally { at.push(await llm("outer")); }`,
  "a break of a loop inside the try stays inside": `
  try {
    for (const x of ["a", "b"]) { const r = await llm(x); if (r === "A") break; at.push(r); }
    at.push("after loop");
  } finally { at.push(await llm("f")); }
  return at;`,
  "its own break drops what was thrown": `
  for (const x of ["a", "b"]) {
    try { await llm("fail " + x); } finally { at.push(await llm("f" + x)); break; }
  }
  return at;`,
  "in a helper that is inlined": `
  const guarded = async (x: string): Promise<string> => {
    try { if (x === "skip") return "skipped"; return await llm(x); } finally { at.push(await llm("f " + x)); }
  };
  at.push(await guarded("skip")); at.push(await guarded("go"));
  return at;`,
  "in every element of a fan-out": `
  const all = await parallel(["a", "fail", "c"].map((x) => async () => {
    try { return await llm(x); } finally { await llm("f " + x); }
  }));
  return all;`,
  "a switch is left through it": `
  switch (await llm("one")) {
    case "ONE": try { await llm("two"); break; } finally { at.push(await llm("f")); }
    default: at.push("default");
  }
  return at;`,
  "a call only in the finally": `
  try { if (n === 2) throw new Error("two"); at.push("ok"); } catch { at.push("caught"); } finally { at.push(await llm("f")); }
  return at;`,
};

describe("`finally` around a cut (SCRIPTS.md §7)", () => {
  for (const [name, body] of Object.entries(SHAPES)) {
    it(name, async () => {
      for (const n of [1, 2]) {
        const [node, states] = await Promise.all([outcomeOf(body, "state", n), outcomeOf(body, "calls", n)]);
        expect({ ...states, calls: [...states.calls].sort(), reason: undefined }).toEqual({ ...node, calls: [...node.calls].sort(), reason: undefined });
        // Both say what went wrong; the states' never says less.
        if (node.reason !== undefined) expect(states.reason).toContain(node.reason.replace(/^\S+:\d+: /, ""));
      }
    });
  }

  it("a return of nothing returns nothing, as it does with no `finally`", async () => {
    const [plain, through] = await Promise.all([outcomeOf(`  await llm("one"); return;`, "calls", 1), outcomeOf(`  try { await llm("one"); return; } finally { await llm("clean up"); }`, "calls", 1)]);
    expect(through).toEqual({ ...plain, calls: ["one", "clean up"] });
  });

  it("a run that is stopped in the try does not run it: it can be resumed there", async () => {
    const stop = new AbortController();
    const { engine, calls } = await engineFor(scriptOf(`  try { await llm("one"); await llm("stop here"); } finally { await llm("clean up"); }`, "calls"), (prompt) => prompt === "stop here" && stop.abort());
    const result = await engine.run({ inputs: { n: 1 }, abortSignal: stop.signal });
    expect(result.outcome).not.toBe("success");
    expect(calls()).toEqual(["one", "stop here"]);
  });

  it("around a phase(), with a state per phase", async () => {
    const body = `
  try { phase("Draft"); at.push(await llm("one")); if (n === 2) return at; phase("Check"); at.push(await llm("two")); }
  finally { phase("Clean"); at.push(await llm("clean up")); }
  at.push("end");
  return at;`;
    for (const n of [1, 2]) {
      const [node, phases, states] = await Promise.all((["state", "phases", "calls"] as const).map((mode) => outcomeOf(body, mode, n)));
      expect(phases).toEqual(node);
      expect(states).toEqual(node);
    }
  });

  it("says the line the error was thrown at, not the line it was thrown again", async () => {
    for (const cleanUp of [`await llm("clean up");`, `at.push("f");`]) {
      const { reason } = await outcomeOf(`  try {\n    await llm("one");\n    throw new Error("here");\n  } finally {\n    ${cleanUp}\n  }`, "calls", 1);
      expect(reason).toContain("/wf/s.ts:6: here");
    }
  });

  const RESUMED = scriptOf(`  try { at.push(await llm("one")); if (n === 1) return { at, how: "returned" }; await llm("fail"); }
  finally { at.push(await llm("clean")); at.push(await llm("up")); }`, "calls");

  it("stopped inside it and loaded again, goes on the way it was going", async () => {
    for (const n of [1, 2]) {
      const first = await engineFor(RESUMED);
      const whole = await first.engine.run({ inputs: { n } });
      const events = first.events();
      const last = events.findIndex((e) => e.type === "instance.entered" && JSON.stringify(e.inputs).includes(`"up"`));
      expect(last).toBeGreaterThan(0);
      const kept = events.slice(0, last + 1) as EngineEvent[];
      const second = await engineFor(RESUMED);
      const resumed = await second.engine.loadRun(loadedFrom(kept, (p) => p.toUpperCase() as JsonValue), { inputs: { n }, heap: heapImageOf(kept) });
      expect(second.calls()).toEqual(["up"]);
      expect(resumed.outcome).toBe(whole.outcome);
      expect(resumed.outputs).toEqual(whole.outputs);
      if (n === 1) expect(resumed.outputs).toEqual({ result: { at: ["ONE", "CLEAN", "UP"], how: "returned" } });
      else expect((resumed as { failure?: { reason?: string } }).failure?.reason).toContain("no: fail");
    }
  });
});

describe("a step named by its label (SCRIPTS.md §7)", () => {
  const keysOf = async (body: string): Promise<Record<string, string | undefined>> => {
    const { documents } = await compile(`export default async function s(xs: string[], name: string) {\n${body}\n}`);
    return Object.fromEntries(Object.entries(documents).filter(([id]) => id !== "s").map(([id, d]) => [id, (d as { label?: string }).label]));
  };

  it("is keyed by it, so a call written above changes no other step's key", async () => {
    expect(await keysOf(`await llm("a", { label: "Draft it" }); await agent("b", { label: "check" });`)).toEqual({ "s/draft_it": "Draft it", "s/check": "check" });
    expect(await keysOf(`await llm("new"); await llm("a", { label: "Draft it" }); await agent("b", { label: "check" });`)).toEqual({ "s/call_0": "llm: new", "s/draft_it": "Draft it", "s/check": "check" });
  });

  it("two steps of one name are numbered in the order written", async () => {
    expect(Object.keys(await keysOf(`await llm("a", { label: "draft" }); await llm({ prompt: "b", label: "draft" }); await llm("c", { label: "draft 2" });`))).toEqual(["s/draft", "s/draft_2", "s/draft_2_2"]);
  });

  it("takes no key the compiler makes itself, nor a phase's", async () => {
    expect(Object.keys(await keysOf(`await llm("a", { label: "input" }); await input({ label: "ask" }); await llm("b", { label: "call 7" }); await llm("c", { label: "2nd" });`))).toEqual(["s/step_input", "s/input", "s/step_call_7", "s/step_2nd"]);
    const phased = await keysOf(`await llm("a", { label: "draft" }); phase("Draft"); await llm("b", { label: "draft" });`);
    expect(Object.keys(phased).sort()).toEqual(["s/draft", "s/draft/draft", "s/draft_2"]);
  });

  it("written as a template, is named by its fixed text; all computed, warns and is named by its prompt", async () => {
    expect(await keysOf("await llm(\"a\", { label: `review: ${name}` });")).toEqual({ "s/review": "review: {name}" });
    const { documents, warnings } = await compile(`export default async function s(name: string) { await llm("a", { label: name }); }`);
    expect(Object.keys(documents).sort()).toEqual(["s", "s/call_0"]);
    expect(warnings.join("\n")).toMatch(/this label is computed/);
  });

  it("in letters no key is written in, keeps the label and a numbered key", async () => {
    expect(await keysOf(`await llm("a", { label: "草稿" });`)).toEqual({ "s/call_0": "草稿" });
  });

  it("runs", async () => {
    const { engine, events } = await engineFor(`export default async function s() { for (const x of ["a", "b"]) await llm(x, { label: "go" }); return await llm("c", { label: "go" }); }`);
    expect((await engine.run({ inputs: {} })).outputs).toEqual({ result: "C" });
    expect(events().flatMap((e) => (e.type === "instance.entered" ? [e.stateId] : []))).toEqual(["s", "s/go", "s/go", "s/go_2"]);
  });
});
