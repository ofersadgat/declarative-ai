import { describe, expect, it } from "vitest";
import { newCapabilityRegistry } from "@declarative-ai/exec";
import { INTERACTIVE, InteractionHub, type HubRequest, type WorkflowMetrics } from "../src/index.js";

/** A hub with one interactive function registered, and the call it parked. */
async function parked(hub: InteractionHub, inputs: Record<string, unknown> = { prompt: "?" }) {
  const registry = newCapabilityRegistry<WorkflowMetrics>();
  hub.register(registry, "choose_option", "t-1");
  const entry = registry.functions.get("choose_option")!;
  if (entry.kind !== "host") throw new Error("a gate registers as a host function");
  const promise = entry.impl(inputs as never, {} as never);
  await Promise.resolve();
  return { entry, promise, requestId: hub.list()[0]!.requestId };
}

describe("the interaction hub", () => {
  it("registers an interactive, never-memoized host function", async () => {
    const hub = new InteractionHub();
    const { entry } = await parked(hub);
    expect(entry.kind === "host" && entry.capabilities).toMatchObject(INTERACTIVE);
  });

  it("parks a call, tells the host, and settles it with the answer submitted", async () => {
    const requested: HubRequest[] = [];
    const resolved: string[] = [];
    const hub = new InteractionHub({ onRequest: (r) => requested.push(r), onResolved: (id, fate) => resolved.push(`${id}:${fate}`), nextId: () => "r1" });
    const { promise, requestId } = await parked(hub, { prompt: "which?" });
    expect(requested).toEqual([{ requestId: "r1", component: "choose_option", inputs: { prompt: "which?" }, taskId: "t-1" }]);
    expect(hub.submit(requestId, { choice: "a" })).toBe(true);
    expect(await promise).toEqual({ value: { choice: "a" } });
    expect(resolved).toEqual(["r1:settled"]);
    expect(hub.submit(requestId, {})).toBe(false);
  });

  it("answers from a seeded value without parking, once", async () => {
    const requested: HubRequest[] = [];
    const hub = new InteractionHub({ onRequest: (r) => requested.push(r) });
    hub.seed("t-1", "choose_option", { choice: "b" });
    const registry = newCapabilityRegistry<WorkflowMetrics>();
    hub.register(registry, "choose_option", "t-1");
    const entry = registry.functions.get("choose_option")!;
    if (entry.kind !== "host") throw new Error("host");
    expect(await entry.impl({} as never, {} as never)).toEqual({ value: { choice: "b" } });
    expect(requested).toEqual([]);
    void entry.impl({} as never, {} as never);
    await Promise.resolve();
    expect(requested).toHaveLength(1);
  });

  it("tells the host an abandoned call from a decided one", async () => {
    const resolved: string[] = [];
    const hub = new InteractionHub({ onResolved: (id, fate) => resolved.push(fate) });
    const first = await parked(hub);
    expect(hub.reject(first.requestId, "no")).toBe(true);
    expect(await first.promise).toMatchObject({ error: expect.anything() });
    const second = await parked(hub);
    hub.rejectAll("quitting");
    await second.promise;
    expect(resolved).toEqual(["settled", "abandoned"]);
  });
});
