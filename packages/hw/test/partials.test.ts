/**
 * A prompt's answer as it is written (`onPartial`): every `output_partial` piece its executor reports
 * reaches the host, tagged with the instance writing it, and none of it is journaled.
 */
import { describe, expect, it } from "vitest";
import type { ExecEvent, ExecHandle, ExecServices, InlineFamily, Operation, ResolvedValue } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { FakePromptExecutor, newRegistry, ok } from "./fakes.js";
import { WorkflowEngine, type OperationPartial } from "../src/engine.js";
import { loadBundle } from "../src/loader.js";
import { InMemoryPersistence, type WorkflowMetrics } from "../src/ports.js";

/** A prompt executor that writes its answer in pieces before it lands. */
class WritingExecutor extends FakePromptExecutor {
  constructor(private readonly pieces: string[]) {
    super(() => ok({ reply: pieces.join("") }));
  }
  override start(operation: Operation<InlineFamily>, ctx: ExecServices): ExecHandle<ResolvedValue, WorkflowMetrics> {
    const handle = super.start(operation, ctx);
    const pieces = this.pieces;
    async function* events(): AsyncGenerator<ExecEvent> {
      yield { type: "progress", message: "starting" };
      for (const text of pieces) yield { type: "output_partial", text };
      yield { type: "thinking_partial", text: "not the answer" };
    }
    return { ...handle, events: events() };
  }
}

describe("a prompt's answer as it is written", () => {
  it("reaches onPartial piece by piece, and stays out of the journal", async () => {
    const partials: OperationPartial[] = [];
    const persistence = new InMemoryPersistence();
    const engine = new WorkflowEngine({
      bundle: loadBundle({ ask: { label: "Ask", outputs: { reply: { schema: { type: "string" } } }, operation: { kind: "prompt", prompt: "Say hello." } } }, "ask"),
      registry: newRegistry(),
      prompt: new WritingExecutor(["Hel", "lo", "!"]),
      validator: new SchemaValidator(),
      persistence,
      onPartial: (partial) => partials.push(partial),
    });
    const result = await engine.run({ inputs: {} });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ reply: "Hello!" });
    expect(partials.map((partial) => partial.text)).toEqual(["Hel", "lo", "!"]);
    expect(new Set(partials.map((partial) => partial.stateId))).toEqual(new Set(["ask"]));
    expect(JSON.stringify(persistence.events)).not.toContain("Hel");
  });
});
