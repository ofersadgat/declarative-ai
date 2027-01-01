/** A picture through a workflow: made by one step, given to the next, and there again after the run was stopped. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecResult, ResolvedValue } from "@declarative-ai/exec";
import { FileJournal, FileRecordStore, foldRun, recordedExecutors } from "../src/durable.js";
import { WorkflowEngine } from "../src/engine.js";
import type { StateDef } from "../src/format.js";
import { loadBundle } from "../src/loader.js";
import type { WorkflowMetrics } from "../src/ports.js";
import { FakePromptExecutor, newRegistry } from "./fakes.js";

const PICTURE = { type: "string", contentMediaType: "image/png" };
const FOX = { artifact: true, name: "fox.png", format: "image/png", path: "/kept/fox.png", hash: "abc" };
const ok = (value: unknown): ExecResult<ResolvedValue, WorkflowMetrics> => ({ value: value as never, metrics: { durationMs: 1, costUsd: 0.04, costSource: "provider" } });

const STATES = {
  root: {
    label: "Root",
    outputs: { picture: { kind: "blob", schema: PICTURE, binding: ".children.draw.output.picture" }, words: { schema: {}, binding: ".children.say.output.words" } },
    children: { draw: { state: "root/draw" }, say: { state: "root/say", inputs: { picture: ".children.draw.output.picture" } } },
    sequence: ["draw", "say"],
  },
  "root/draw": { label: "Draw", outputs: { picture: { kind: "blob", schema: PICTURE } }, operation: { kind: "prompt", prompt: "a fox", model: "draw", aspectRatio: "16:9", output: { picture: { kind: "blob", schema: PICTURE } } } },
  "root/say": { label: "Say", inputs: { picture: { kind: "blob", schema: PICTURE } }, outputs: { words: { schema: { type: "string" } } }, operation: { kind: "prompt", prompt: "What is in {{.inputs.picture}}?", model: "say" } },
} as unknown as Record<string, StateDef>;

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("a picture through a workflow", () => {
  it("is asked for by a step that gives back nothing else, and says so nowhere but there", () => {
    const outputOf = (outputs: object, operation: object = {}): unknown => {
      const root = loadBundle({ root: { label: "Root", outputs, operation: { kind: "prompt", prompt: "a fox", ...operation } } } as unknown as Record<string, StateDef>, "root").states["root"]!;
      return (root.operation as { output: unknown }).output;
    };
    expect(outputOf({ picture: { schema: PICTURE } })).toEqual({ name: "picture", kind: "blob", schema: PICTURE });
    const words = { name: "output", kind: "json" };
    expect(outputOf({ picture: { schema: PICTURE }, words: { schema: { type: "string" } } })).toEqual(words);
    expect(outputOf({ drawing: { schema: { type: "string", contentMediaType: "image/svg+xml" } } })).toEqual(words);
  });

  it("is its reference everywhere, goes beside the words of the step given it, and is not made twice by a run taken up again", async () => {
    dir = mkdtempSync(join(tmpdir(), "hw-pictures-"));
    const journal = join(dir, "run.jsonl");
    const records = join(dir, "records.jsonl");
    const bundle = loadBundle(STATES, "root");
    const engine = (fake: FakePromptExecutor, more: object = {}) => {
      const registry = newRegistry();
      const store = new FileRecordStore(records);
      const executors = recordedExecutors({ records: store, registry, prompt: fake } as never);
      return new WorkflowEngine({ bundle, registry, persistence: new FileJournal(journal), ...executors, ...more });
    };
    const controller = new AbortController();
    const first = new FakePromptExecutor(({ name }) => {
      if (name === "draw") return ok(FOX);
      queueMicrotask(() => controller.abort());
      return new Promise(() => undefined);
    });
    expect((await engine(first).run({ inputs: {}, abortSignal: controller.signal })).outcome).toBe("canceled");
    expect(first.calls.map((call) => call.name)).toEqual(["draw", "say"]);
    expect(first.calls[0]!.op.config).toMatchObject({ aspectRatio: "16:9" });
    expect(first.calls[1]!.op).toMatchObject({ user: "What is in /kept/fox.png?", input: { picture: { schema: PICTURE, binding: { json: FOX } } } });

    const load = foldRun({ journal: FileJournal.read(journal), records: new FileRecordStore(records).records(), bundle });
    const second = new FakePromptExecutor(() => ok({ words: "a fox" }));
    const resumed = await engine(second, { answers: load.answers }).loadRun(load.loaded!, { inputs: {}, heap: load.heap });
    expect(second.calls.map((call) => call.name)).toEqual(["say"]);
    expect(second.calls[0]!.op.input).toMatchObject({ picture: { binding: { json: FOX } } });
    expect(resumed.outputs).toEqual({ picture: FOX, words: "a fox" });
    expect(readFileSync(journal, "utf8")).toContain("/kept/fox.png");
  });
});
