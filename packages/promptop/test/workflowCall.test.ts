/** A prompt call whose name comes to a workflow: what it is started with, and its outputs as the one answer. */
import { describe, expect, it } from "vitest";
import type { ExecResult, ExecServices, Executor, InlineFamily, JsonValue, PromptOp, ResolvedValue } from "@declarative-ai/exec";
import { parseNames, type Names, type WorkflowSignature } from "@declarative-ai/llm/names";
import { SchemaValidator } from "@declarative-ai/validate";
import { withNames, type NamesOptions } from "../src/names.js";
import type { WorkflowAsk, WorkflowEnd, WorkflowPort } from "../src/workflowCall.js";
import { promptOp } from "./fakes.js";

const text = { type: "string" };
const SIGNATURES: Record<string, WorkflowSignature> = {
  "release/notes": { inputs: { request: { schema: text, required: true }, audience: { schema: { enum: ["users", "developers"] }, required: true } }, outputs: { notes: { schema: text }, version: { schema: { type: "number" } } } },
  "release/summary": { inputs: { request: { schema: text, required: true } }, outputs: { summary: { schema: text } } },
};
const NAMES = (): Names => ({
  ...parseNames({
    aliases: {
      notes: { from: { workflow: "release/notes" }, type: "text", inputs: { request: { from: "text" }, audience: { value: "users" } }, output: ".outputs.notes", set: { temperature: 0.5, maxOutputTokens: 900 } },
      held: { from: { type: "text" }, set: { permissions: "read-only" } },
      plain: { from: "claude-opus-5-6", set: { temperature: 0.1 } },
    },
    families: { writer: { type: "text", lines: [{ then: "notes" }] } },
  }),
  permissionSets: ["read-only"],
  workflows: Object.keys(SIGNATURES),
});

const sent: PromptOp<InlineFamily>[] = [];
const inner: Executor = {
  capabilities: { readOnly: true, memoizable: true } as Executor["capabilities"],
  metrics: undefined as never,
  start: (op) => {
    sent.push(op as PromptOp<InlineFamily>);
    return { events: (async function* () {})(), result: Promise.resolve({ value: "a model's", metrics: { durationMs: 1 } } as ExecResult<ResolvedValue>), cancel: async () => undefined };
  },
};

const TEXT = { name: "output", kind: "text" as const };
async function ask(model: string, outputs: WorkflowEnd | ((ask: WorkflowAsk, signal: AbortSignal) => Promise<WorkflowEnd>), over: { op?: Partial<PromptOp<InlineFamily>>; config?: Record<string, JsonValue>; names?: Partial<NamesOptions>; ctx?: ExecServices } = {}) {
  const asks: WorkflowAsk[] = [];
  const port: WorkflowPort = {
    signatureOf: (name) => SIGNATURES[name],
    run: async (one, _ctx, signal) => {
      asks.push(one);
      return typeof outputs === "function" ? outputs(one, signal) : outputs;
    },
  };
  sent.length = 0;
  const op: PromptOp<InlineFamily> = { ...promptOp({ system: undefined, user: "The phone view.", output: TEXT, ...over.op }), config: { model, ...over.config } };
  const executor = withNames({ names: NAMES, workflows: port, ...over.names }, inner);
  const result = (await executor.start(op, { validator: new SchemaValidator(), ...over.ctx }).result) as ExecResult<ResolvedValue> & { record?: unknown; session?: unknown };
  return { result, ask: asks[0], capabilities: executor.capabilitiesFor?.(op) };
}

describe("a call answered by a workflow", () => {
  it("gives it the call's words, and takes the output its alias says", async () => {
    const { result, ask: asked } = await ask("writer", { outputs: { notes: "Phones show.", version: 3 } });
    expect(asked).toEqual({ workflow: "release/notes", asked: "writer", message: "The phone view.", inputs: { request: "The phone view.", audience: "users" }, output: ".outputs.notes", steps: { temperature: 0.5, maxOutputTokens: 900 } });
    expect(result).toMatchObject({ value: "Phones show.", session: { messages: [{ role: "user", content: "The phone view." }, { role: "assistant", content: "Phones show." }] } });
    expect(sent).toHaveLength(0);
  });
  it("hands on what the call itself says, over its names, and not its tools", async () => {
    const { ask: asked } = await ask("notes", { outputs: { notes: "x" } }, { op: { system: "Be brief." }, config: { temperature: 1, maxSteps: 4 }, names: { unsaid: () => ({ seed: 7, temperature: 0 }) } });
    expect(asked!.steps).toEqual({ seed: 7, temperature: 1, maxOutputTokens: 900, system: "Be brief." });
  });
  it("named by its own id, is worked out from what it declares, and refused while it needs something", async () => {
    const { result } = await ask("release/summary", { outputs: { summary: "Short." } });
    expect(result).toMatchObject({ value: "Short." });
    expect((await ask("release/notes", { outputs: {} })).result).toMatchObject({ error: { classification: "permanent", reason: "'release/notes' is the workflow 'release/notes', which also needs 'audience': an alias of it can say what they are" } });
  });
  it("fits its one value, or all of its outputs, to the shape asked for", async () => {
    const shape = (properties: Record<string, JsonValue>) => ({ output: { name: "output", kind: "json" as const, schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } } });
    expect((await ask("release/summary", { outputs: { summary: "Short." } }, { op: shape({ summary: text }) })).result).toMatchObject({ value: { summary: "Short." } });
    expect((await ask("release/summary", { outputs: { summary: "Short." } }, { op: shape({ answer: text }) })).result).toMatchObject({ value: { answer: "Short." } });
    expect((await ask("notes", { outputs: { notes: "Long.", version: 3 } }, { op: shape({ answer: text }) })).result).toMatchObject({ value: { answer: "Long." } });
    const wrong = (await ask("notes", { outputs: { notes: "Long.", version: 3 } }, { op: shape({ count: { type: "number" }, answer: text }) })).result;
    expect((wrong as { error: { reason: string } }).error.reason).toContain("the workflow 'release/notes' gave an answer at .outputs.notes that does not fit what is asked for here");
  });
  it("says so when what it gave is no answer", async () => {
    const reason = async (outputs: Record<string, unknown>) => ((await ask("notes", { outputs })).result as { error: { reason: string } }).error.reason;
    expect(await reason({ version: 3 })).toBe("the workflow 'release/notes' gave no answer at .outputs.notes");
    expect(await reason({ notes: { a: 1 } })).toBe("the workflow 'release/notes' gave something at .outputs.notes that is not text");
  });
  it("fails as it failed, and stops as the call is stopped", async () => {
    expect((await ask("notes", { failure: { classification: "permanent", reason: "it broke" } })).result).toMatchObject({ error: { reason: "it broke" } });
    const stop = new AbortController();
    let heard = false;
    const run = ask("notes", (_ask, signal) => new Promise(() => signal.addEventListener("abort", () => (heard = true))), { ctx: { abortSignal: stop.signal } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    expect((await run).result).toMatchObject({ error: { classification: "canceled" } });
    expect(heard).toBe(true);
  });
  it("is never run with less than its names say may be done", async () => {
    expect((await ask("notes/read-only", { outputs: {} })).result).toMatchObject({ error: { reason: "'read-only' says what may be done, and release/notes is a workflow: its own steps say that" } });
  });
  it("promises nothing, and its record says how it came to answer", async () => {
    const { capabilities, result } = await ask("writer", { outputs: { notes: "x" } }, { ctx: { returnRecord: true } });
    expect(capabilities).toMatchObject({ readOnly: false, memoizable: false });
    expect(result.record).toMatchObject({ value: "x", named: { asked: "writer", workflow: "release/notes", picks: [{ family: "writer" }] } });
  });
  it("in a scripted run is run too, while a model's name is left as written", async () => {
    const names = { workflowsOnly: true };
    expect((await ask("writer", { outputs: { notes: "x" } }, { names })).result).toMatchObject({ value: "x" });
    await ask("plain", { outputs: {} }, { names });
    expect(sent[0]!.config).toEqual({ model: "plain" });
    await ask("nobody", { outputs: {} }, { names });
    expect(sent[0]!.config).toEqual({ model: "nobody" });
  });
});
