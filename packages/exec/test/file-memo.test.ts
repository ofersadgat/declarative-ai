import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoCache, withFileMemo } from "../src/file-memo.js";
import type { ExecEvent, ExecResult, ExecServices, Executor, InlineFamily, Operation, ResolvedValue } from "../src/index.js";
import { EXEC_METRICS_ALGEBRA, RUNTIME_CAPABILITIES, compose, withoutSession } from "../src/index.js";

const CAPS = { ...RUNTIME_CAPABILITIES, memoizable: true, runtime: "edge-safe" as const };
const op = (user = "hi"): Operation<InlineFamily> => ({ kind: "prompt", user, config: { model: "m" }, input: {}, output: { name: "output", kind: "json" } });
const emptyStream = (): AsyncIterable<ExecEvent> => ({
  // eslint-disable-next-line require-yield
  async *[Symbol.asyncIterator]() {},
});

/** A model that answers with how many times it was asked, and remembers the sessions it was handed. */
function counting(): { core: Executor; calls: number; sessions: unknown[] } {
  const state = { calls: 0, sessions: [] as unknown[] };
  const core: Executor = {
    capabilities: CAPS,
    metrics: EXEC_METRICS_ALGEBRA,
    start(_op, ctx) {
      state.calls++;
      state.sessions.push(ctx.session);
      const result: ExecResult<ResolvedValue> = { value: { answer: state.calls }, metrics: { durationMs: 5 } };
      return { events: emptyStream(), result: Promise.resolve(result), cancel: async () => {} };
    },
  };
  return {
    core,
    get calls() {
      return state.calls;
    },
    get sessions() {
      return state.sessions;
    },
  };
}

const at = (id: string): ExecServices => ({ session: { id } as ExecServices["session"] });
const run = async (exec: Executor, ctx: ExecServices, user?: string) => (await exec.start(op(user), ctx).result) as ExecResult<ResolvedValue>;

describe("withoutSession", () => {
  it("hands the executor everything but the session", async () => {
    const model = counting();
    await run(withoutSession(model.core), at("s1"));
    expect(model.sessions).toEqual([undefined]);
  });
});

describe("withFileMemo", () => {
  it("answers the same question once, across processes, whatever session the engine opened", async () => {
    const directory = mkdtempSync(join(tmpdir(), "file-memo-"));
    const model = counting();
    const first = compose(model.core).with(withFileMemo({ directory, namespace: "a-host" }));
    expect(await run(first, at("run-1"))).toMatchObject({ value: { answer: 1 } });
    // Another process: a new stack over the same folder, and a new session id.
    const second = compose(model.core).with(withFileMemo({ directory, namespace: "a-host" }));
    expect(await run(second, at("run-2"))).toMatchObject({ value: { answer: 1 }, metrics: { durationMs: 0 } });
    expect(model.calls).toBe(1);
    expect(await run(second, at("run-2"), "another question")).toMatchObject({ value: { answer: 2 } });
    expect(readdirSync(directory).filter((f) => f.endsWith(".json"))).toHaveLength(2);
  });

  it("keeps two namespaces' answers apart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "file-memo-"));
    const model = counting();
    await run(compose(model.core).with(withFileMemo({ directory, namespace: "one" })), at("x"));
    await run(compose(model.core).with(withFileMemo({ directory, namespace: "two" })), at("x"));
    expect(model.calls).toBe(2);
  });
});

describe("FileMemoCache", () => {
  it("misses a key it never kept, and writes whole files only", () => {
    const directory = mkdtempSync(join(tmpdir(), "file-memo-"));
    const cache = new FileMemoCache(directory);
    expect(cache.get("k")).toBeUndefined();
    cache.set("k", { value: 1, metrics: { durationMs: 1 } });
    expect(cache.get("k")).toEqual({ value: 1, metrics: { durationMs: 1 } });
    expect(readdirSync(directory).some((f) => f.endsWith(".tmp"))).toBe(false);
  });
});
