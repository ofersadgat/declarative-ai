/** A run stopped partway and loaded again, for the tests of what survives a stop. */
import type { JsonValue, ResolvedValue } from "@declarative-ai/exec";
import type { LoadedInstance, LoadedOperation } from "../src/load.js";
import type { EngineEvent } from "../src/ports.js";

export type Model = (prompt: string) => JsonValue;

/**
 * The run as a host loads it from its journal, stopped after `events` (SPEC §10.3): every instance
 * entered, live unless it terminated, with what its operations completed, where its rules stood, and
 * which finished children it had not yet answered. A call's answer is the model's — a host reads it
 * from its record store; here the model is a function of the prompt the call state was handed.
 */
export function loadedFrom(events: readonly EngineEvent[], model: Model): LoadedInstance {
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
