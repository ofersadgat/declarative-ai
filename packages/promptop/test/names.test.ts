/** `withNames`: a call's names applied before routing, repair and the memo see it. */
import { describe, expect, it } from "vitest";
import { withMemoize, withRetry, type ExecResult, type ExecServices, type Executor, type InlineFamily, type JsonValue, type PromptOp, type ResolvedValue } from "@declarative-ai/exec";
import { parseNames, type Facts, type Names, type Resolved } from "@declarative-ai/llm/names";
import { applyNames, withNames, wrapMessage, WRAPPED_KEY, type NamesOptions } from "../src/names.js";
import { promptOp } from "./fakes.js";

const NAMES = (): Names => ({
  ...parseNames({
    aliases: {
      deep: { from: "claude-opus-5-6", set: { reasoning: { effort: "high" }, maxOutputTokens: 9000 } },
      checker: { from: { type: "text" }, set: { system: "You check claims.", prompt: "Check this: {{text}}" } },
      held: { from: "deep", set: { permissions: "read-only" } },
      drawn: { from: { workflow: "docs/illustrate" }, type: "text" },
    },
    families: { fast: { type: "text", lines: [{ when: { gpu: "free" }, then: "local/qwen" }, { then: "claude-haiku-4-5" }] } },
  }),
  permissionSets: ["read-only"],
  routes: ["local"],
});

const call = (config: Record<string, JsonValue>, over: Partial<PromptOp<InlineFamily>> = {}): PromptOp<InlineFamily> => ({ ...promptOp({ system: undefined, ...over }), config });
const applied = (config: Record<string, JsonValue>, options: Partial<NamesOptions> = {}, over: Partial<PromptOp<InlineFamily>> = {}) => {
  const out = applyNames(call(config, over), { names: NAMES, ...options });
  if ("refused" in out) throw new Error(out.refused);
  return out.op;
};

describe("a call's names, applied", () => {
  it("bring their settings, under what the call states itself", () => {
    expect(applied({ model: "deep", maxOutputTokens: 100 }).config).toEqual({ model: "claude-opus-5-6", reasoning: { effort: "high" }, maxOutputTokens: 100 });
  });
  it("put the instructions and the template in, unless the call has its own", () => {
    expect(applied({ model: "deep/checker" })).toMatchObject({ system: "You check claims.", user: "Check this: What is 2+2?" });
    expect(applied({ model: "deep/checker" }, {}, { system: "Mine." }).system).toBe("Mine.");
  });
  it("wrap a message once", () => {
    const op = applied({ model: "deep/checker", [WRAPPED_KEY]: true });
    expect(op).toMatchObject({ system: "You check claims.", user: "What is 2+2?" });
    expect(op.config).not.toHaveProperty(WRAPPED_KEY);
    expect(applied({ [WRAPPED_KEY]: true }).config).toEqual({});
  });
  it("read a frozen workflow's configRef, under its model", () => {
    expect(applied({ configRef: "deep" }).config).toMatchObject({ model: "claude-opus-5-6", maxOutputTokens: 9000 });
    expect(applied({ configRef: "deep", model: "gpt-5.5" }).config).toEqual({ model: "gpt-5.5", reasoning: { effort: "high" }, maxOutputTokens: 9000 });
  });
  it("leave a call that names nothing as it is where there is one place it can go", () => {
    const text = () => ({ families: { text: { type: "text" as const, lines: [{ then: "claude-opus-5-6" }] } } });
    expect(applied({ temperature: 1 }, { names: text, pinned: true }).config).toEqual({ temperature: 1 });
    expect(applied({ temperature: 1 }, { names: text }).config).toMatchObject({ model: "claude-opus-5-6" });
  });
  it("come before what is for a call that says nothing", () => {
    const unsaid = () => ({ reasoning: { effort: "low" }, maxOutputTokens: 50, temperature: 0.5, system: "Be brief." });
    expect(applied({ model: "deep", temperature: 1 }, { unsaid })).toMatchObject({ system: "Be brief.", config: { reasoning: { effort: "high" }, maxOutputTokens: 9000, temperature: 1 } });
    expect(applied({ model: "gpt-5.5" }, { unsaid }, { system: "Mine." })).toMatchObject({ system: "Mine.", config: { model: "gpt-5.5", reasoning: { effort: "low" }, temperature: 0.5 } });
  });
  it("leave a call that names nothing to whoever fills it in, or to the fallback", () => {
    expect(applied({ temperature: 1 }).config).toEqual({ temperature: 1 });
    expect(applied({ temperature: 1 }, { fallback: "deep" }).config).toMatchObject({ model: "claude-opus-5-6", temperature: 1 });
  });
  it("try a model named outright, and refuse one a line chose that can't answer", () => {
    const facts = (): Facts => ({ canAnswer: () => ({ available: false, why: "signed out" }) });
    expect(applied({ model: "deep" }, { facts }).config).toMatchObject({ model: "claude-opus-5-6" });
    expect(() => applied({ model: "fast" }, { facts })).toThrow("line 2 of 'fast' chose claude-haiku-4-5, and claude-haiku-4-5 can't answer here: signed out");
  });
  it("never run with more than was asked", () => {
    expect(() => applied({ model: "held" })).toThrow("'held' says what a model may do, which can't be held to here");
    expect(applied({ model: "held" }, { bound: (op, bounds) => ({ ...op, config: { ...(op.config as object), providerOptions: bounds } as JsonValue }) }).config).toMatchObject({ providerOptions: { permissions: "read-only" } });
    expect(() => applied({ model: "held" }, { bound: () => ({ refused: "no" }) })).toThrow("no");
  });
  it("refuse a workflow where a model is asked for", () => expect(() => applied({ model: "drawn" })).toThrow("'drawn' is the workflow 'docs/illustrate', and a model is asked for here"));
  it("put text in a template as it is", () => {
    expect(wrapMessage("A {{ text }} B", "$& $1")).toBe("A $& $1 B");
    expect(wrapMessage("Check:", "this")).toBe("Check:\n\nthis");
  });
});

/** An executor that keeps each call it is given, and answers as told. */
function leaf(answer: (n: number) => ExecResult<ResolvedValue> = () => ({ value: "ok", metrics: { durationMs: 0 } }) as ExecResult<ResolvedValue>) {
  const seen: Array<Record<string, unknown>> = [];
  const executor = {
    capabilities: { memoizable: true },
    metrics: { merge: (a: unknown) => a },
    start: (op: { config: Record<string, unknown> }) => {
      seen.push(op.config);
      return { events: (async function* () {})(), result: Promise.resolve(answer(seen.length)), cancel: async () => undefined };
    },
  } as unknown as Executor;
  return { seen, executor };
}

describe("outside the repair loop and the memo", () => {
  it("keeps a repair turn on the model its message went to", async () => {
    let gpu: "free" | "busy" = "free";
    const { seen, executor } = leaf((n) => {
      gpu = "busy";
      return (n === 1 ? { error: { classification: "api-retriable", reason: "not JSON" }, metrics: { durationMs: 0 } } : { value: "ok", metrics: { durationMs: 0 } }) as ExecResult<ResolvedValue>;
    });
    const resolved: Resolved[] = [];
    const named = withNames({ names: NAMES, facts: () => ({ gpu }), onResolved: (one) => resolved.push(one) }, withRetry({ validation: { turns: 1, feedback: true } }, executor));
    await named.start(call({ model: "fast" }), {} as ExecServices).result;
    expect(seen.map((config) => config["model"])).toEqual(["local/qwen", "local/qwen"]);
    await named.start(call({ model: "fast" }), {} as ExecServices).result;
    expect(seen[2]!["model"]).toBe("claude-haiku-4-5");
    expect(resolved.map((one) => one.picks[0]!.line)).toEqual([[1], [2]]);
  });

  it("keeps how a name came to its model on the record, and only there", async () => {
    const { executor } = leaf(() => ({ value: "ok", record: { value: "ok", model: "m" }, metrics: { durationMs: 0 } }) as ExecResult<ResolvedValue>);
    const named = withNames({ names: NAMES, facts: () => ({ gpu: "busy" }) }, executor);
    const record = async (model: string, returnRecord: boolean) => ((await named.start(call({ model }), { returnRecord } as ExecServices).result) as { record?: unknown }).record;
    expect(await record("fast", true)).toMatchObject({ model: "m", named: { asked: "fast", from: { model: "claude-haiku-4-5" }, picks: [{ family: "fast", line: [2], passed: [{ line: [1], why: "the graphics card is busy" }] }] } });
    expect(await record("deep/checker", true)).toMatchObject({ named: { asked: "deep/checker", from: { model: "deep", system: "checker" } } });
    expect(await record("gpt-5.5", true)).not.toHaveProperty("named");
    expect(await record("fast", false)).not.toHaveProperty("named");
  });

  it("asks again when an alias has changed, and not when it hasn't", async () => {
    const kept = new Map<string, unknown>();
    const cache = { get: async (key: string) => kept.get(key), set: async (key: string, value: unknown) => void kept.set(key, value), put: async (key: string, value: unknown) => void kept.set(key, value) };
    let effort = "high";
    const { seen, executor } = leaf();
    const named = withNames({ names: () => parseNames({ aliases: { deep: { from: "claude-opus-5-6", set: { reasoning: { effort } } } } }), }, withMemoize({ cache: cache as never, namespace: "t" }, executor));
    const ask = async () => named.start(call({ model: "deep" }), {} as ExecServices).result;
    await ask();
    await ask();
    expect(seen).toHaveLength(1);
    effort = "low";
    await ask();
    expect(seen).toHaveLength(2);
  });
});

describe("a message somebody typed", () => {
  const typed = { typed: () => true };
  it("is asked without its @s, and wrapped only by a template one of them brings", () => {
    expect(applied({ model: "deep/checker" }, typed, { user: "@deep/checker is it?" }).user).toBe("Check this: is it?");
    expect(applied({ model: "deep/checker" }, typed, { user: "@checker, @deep: is it?" }).user).toBe("Check this: is it?");
    expect(applied({ model: "deep/checker" }, typed, { user: "@deep is it?" }).user).toBe("is it?");
    expect(applied({ model: "deep/checker" }, typed, { user: "and @checker?" }).user).toBe("and @checker?");
    expect(applied({ temperature: 1 }, typed, { user: "@deep is it?" }).user).toBe("is it?");
  });
  it("is left alone when its @ is no name here", () => {
    expect(applied({ model: "deep/checker" }, typed, { user: "@src/a.ts is it?" }).user).toBe("@src/a.ts is it?");
  });
  it("hears what the names say first after what the conversation says", () => {
    expect(applied({ model: "deep/checker" }, typed, { system: "Mine.", user: "x" }).system).toBe("Mine.\n\nYou check claims.");
  });
  it("puts its files where the template says, or after it", () => {
    expect(wrapMessage("Of {{files}}: {{text}}", "is it?", "a.ts")).toBe("Of a.ts: is it?");
    expect(wrapMessage("Look: {{text}}", "is it?", "a.ts")).toBe("Look: is it?\n\na.ts");
    const filesOf = (message: string) => ({ text: message.split("|")[0]!, files: message.split("|")[1] ?? "" });
    expect(applied({ model: "deep/checker" }, { ...typed, filesOf }, { user: "@checker is it?|a.ts" }).user).toBe("Check this: is it?\n\na.ts");
  });
});
