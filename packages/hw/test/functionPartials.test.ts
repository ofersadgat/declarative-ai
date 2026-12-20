// Partial values from any function: a host function hands over what it has so far through `partial`,
// and the engine passes each to `onFunctionPartial`, from a state's own function operation and from a
// script's call alike. Never journaled: the run records only what the function returned.

import { describe, expect, it } from "vitest";
import { hostFunction, MapSessionStore, type ExecServices, type FunctionInputs, type JsonValue } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine, type FunctionPartial } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { compileScript } from "../src/scriptCompile.js";
import type { StateDef } from "../src/format.js";
import { InMemoryPersistence } from "../src/ports.js";
import { FakePromptExecutor, newRegistry, ok } from "./fakes.js";

const ROOT = "/wf";

/** Three previews, then the answer: what an image model that shows its steps does. */
const previews = hostFunction(
  async (inputs: FunctionInputs, ctx: ExecServices) => {
    const steps = Number(inputs["steps"] ?? 3);
    for (let n = 1; n <= steps; n++) ctx.partial?.({ step: n, of: steps } as JsonValue);
    return ok({ done: steps });
  },
  { interactive: false, readOnly: true, memoizable: false },
);

async function run(states: Record<string, StateDef>, root: string, onFunctionPartial?: (partial: FunctionPartial) => void, files: Record<string, string> = {}) {
  const registry = newRegistry();
  registry.functions.set("previews", previews as never);
  const persistence = new InMemoryPersistence();
  const vfs = { read: (p: string) => files[p], list: () => [] };
  const engine = new WorkflowEngine({
    bundle: loadBundle(states, root),
    registry,
    prompt: new FakePromptExecutor(() => ok("unused")) as never,
    sessions: new MapSessionStore(),
    validator: new SchemaValidator(),
    persistence,
    scripts: { vfs, requirePath: [ROOT] },
    ...(onFunctionPartial !== undefined ? { onFunctionPartial } : {}),
  } as never);
  const result = await engine.run({ inputs: {} });
  return { result, events: persistence.events.map(({ event }) => event) };
}

describe("partial values from a function", () => {
  it("passes each to onFunctionPartial from a script's call, and records only the answer", async () => {
    const file = `${ROOT}/s.ts`;
    const source = `import { previews } from "$REGISTRY";
export default async function s(): Promise<number> { const made = await previews({ steps: 3 }); return made.done; }`;
    const compiled = await compileScript({ file, stateId: "s", vfs: { read: (p: string) => (p === file ? source : undefined), list: () => [] }, requirePath: [ROOT] });
    const seen: FunctionPartial[] = [];
    const { result, events } = await run(compiled.documents as Record<string, StateDef>, "s", (partial) => seen.push(partial), { [file]: source });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ result: 3 });
    expect(seen.map(({ function: name, value }) => ({ name, value }))).toEqual([1, 2, 3].map((step) => ({ name: "previews", value: { step, of: 3 } })));
    expect(seen.every((each) => each.instanceId.length > 0 && each.stateId.length > 0)).toBe(true);
    // Nothing of them in the journal.
    expect(JSON.stringify(events)).not.toContain('"of":3');
  });

  it("passes each from a state's own function operation", async () => {
    const states: Record<string, StateDef> = {
      p: { inputs: {}, operation: { function: "previews", args: { steps: 2 } }, outputs: { done: { from: ".operation.done" } } } as unknown as StateDef,
    };
    const seen: JsonValue[] = [];
    const { result } = await run(states, "p", (partial) => seen.push(partial.value));
    expect(result.outcome).toBe("success");
    expect(seen).toEqual([
      { step: 1, of: 2 },
      { step: 2, of: 2 },
    ]);
  });

  it("changes nothing where nobody listens, and a listener that throws doesn't stop the run", async () => {
    const file = `${ROOT}/s.ts`;
    const source = `import { previews } from "$REGISTRY";
export default async function s(): Promise<number> { return (await previews({ steps: 2 })).done; }`;
    const compiled = await compileScript({ file, stateId: "s", vfs: { read: (p: string) => (p === file ? source : undefined), list: () => [] }, requirePath: [ROOT] });
    const quiet = await run(compiled.documents as Record<string, StateDef>, "s", undefined, { [file]: source });
    expect(quiet.result.outputs).toEqual({ result: 2 });
    const throwing = await run(compiled.documents as Record<string, StateDef>, "s", () => {
      throw new Error("a broken listener");
    }, { [file]: source });
    expect(throwing.result.outputs).toEqual({ result: 2 });
  });
});
