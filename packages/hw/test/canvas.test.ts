/**
 * A JSON Canvas file as a state (SPEC §5.5), `{ "$var" }` arguments (SPEC §8.3), and the
 * `render_canvas` contract (SPEC §8.4).
 *
 * What is under test is what a canvas IS to a run. Its nodes with a role — of any type — are variables
 * whose defaults the file holds and whose values the run holds; its workflow nodes are children, wired
 * by its edges into inputs, between each other, and assigned back to variables; `input` and `output`
 * give it a signature, so it can be called and runs what its outputs need; `workflow` makes it the UI
 * of a workflow, each role bound to the workflow's name of its kind. Opened by a person, it runs
 * nothing by itself and draws itself with `render_canvas`, handed its variables' values by name.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { hostFunction, type ExecServices, type FunctionInputs, type InlineFamily, type ResolvedValue, type Signature } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import {
  CANVAS_CLOSE_EVENT,
  CANVAS_FILE_SCHEMA,
  CANVAS_RUN_EVENT,
  CANVAS_VAR,
  canvasStates,
  canvasVariableNodes,
  inlineWorkflowOf,
  mediaTypeOf,
  RENDER_CANVAS,
  RENDER_CANVAS_SIGNATURE,
  type JsonCanvas,
} from "../src/canvas.js";
import { WorkflowEngine } from "../src/engine.js";
import type { StateDef, WorkflowBundle } from "../src/format.js";
import { InteractionHub, type HubDrawing } from "../src/interaction.js";
import type { LoadedInstance } from "../src/load.js";
import { loadBundle, loadBundleFromDir, snapshotHash, WorkflowLoadError } from "../src/loader.js";
import { InMemoryPersistence, type EngineEvent, type WorkflowMetrics } from "../src/ports.js";
import { validateBundle } from "../src/validate.js";
import { heapImageOf } from "../src/vars.js";
import { newRegistry } from "./fakes.js";

const ON_USER_EVENT_SIGNATURE = {
  input: { type: { kind: "text", index: 0 }, options: { kind: "json", index: 1, optional: true } },
  output: { name: "value", kind: "json" },
} as const;

const UPPER_SIGNATURE = {
  input: { s: { kind: "json", index: 0, schema: { type: "string" } } },
  output: { name: "result", kind: "json", schema: { type: "string" } },
} as const;

/** A person's events, by `<type>:<node>` — what a canvas's run rules listen for. */
class UserEvents {
  private readonly waiting = new Map<string, Array<(value: ResolvedValue) => void>>();
  wait(key: string, signal?: AbortSignal): Promise<{ value: ResolvedValue } | { error: string }> {
    return new Promise((resolve) => {
      const list = this.waiting.get(key) ?? [];
      list.push((value) => resolve({ value }));
      this.waiting.set(key, list);
      signal?.addEventListener("abort", () => resolve({ error: "canceled" }));
    });
  }
  send(key: string): void {
    for (const settle of this.waiting.get(key) ?? []) settle(true);
    this.waiting.delete(key);
  }
  listening(key: string): boolean {
    return (this.waiting.get(key)?.length ?? 0) > 0;
  }
}

/** The host around a canvas run: `on_user_event` (listening), `render_canvas` drawn through a hub, and `upper`. */
function host(options: { onDrawing?: (d: HubDrawing) => void } = {}) {
  const users = new UserEvents();
  const registry = newRegistry();
  registry.functions.set(
    "on_user_event",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs, ctx: { abortSignal?: AbortSignal }) => {
        const opts = (inputs.options ?? {}) as { node?: string };
        return users.wait(`${String(inputs.type)}:${opts.node ?? ""}`, ctx.abortSignal) as never;
      },
      { interactive: false, readOnly: true, memoizable: false, deferred: true, listens: true },
      { signature: ON_USER_EVENT_SIGNATURE as unknown as Signature<InlineFamily> },
    ),
  );
  const calls: string[] = [];
  registry.functions.set(
    "upper",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs) => {
        calls.push(String(inputs.s));
        return { value: { result: String(inputs.s).toUpperCase() } as ResolvedValue };
      },
      { interactive: false, readOnly: true, memoizable: false },
      { signature: UPPER_SIGNATURE as unknown as Signature<InlineFamily> },
    ),
  );
  let engineRef: WorkflowEngine | undefined;
  const source = { varsOf: (id: string) => engineRef?.varsOf(id), vars: (a: string) => engineRef?.vars(a) };
  const hub = new InteractionHub({ ...(options.onDrawing !== undefined ? { onDrawing: options.onDrawing } : {}), nextDrawingId: () => "d1" });
  hub.draw(registry, RENDER_CANVAS, undefined, source);
  const load = (files: Record<string, unknown>, root: string, open = false) => loadBundle(files, root, { functions: registry.functions, ...(open ? { openCanvas: true } : {}) });
  const start = (files: Record<string, unknown>, root: string, open = true) => startWith(load(files, root, open));
  const startWith = (bundle: WorkflowBundle) => {
    const persistence = new InMemoryPersistence();
    const engine = new WorkflowEngine({
      bundle,
      registry,
      validator: new SchemaValidator(),
      persistence,
      onEvent: (event) => hub.observe(event),
    });
    engineRef = engine;
    const events = (): EngineEvent[] => persistence.events.map(({ event }) => event);
    const ofType = <T extends EngineEvent["type"]>(type: T): Array<Extract<EngineEvent, { type: T }>> =>
      events().filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);
    return { engine, bundle, events, ofType };
  };
  return { users, registry, hub, calls, load, start, startWith, run:(node: string) => users.send(`${CANVAS_RUN_EVENT}:${node}`) };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const fence = (lang: string, body: unknown): string => "```" + lang + "\n" + (typeof body === "string" ? body : JSON.stringify(body, null, 2)) + "\n```";

const at = { x: 0, y: 0, width: 200, height: 100 };

/** An inline node that upper-cases its `text` input into `result`. */
const SHOUT = {
  inputs: { text: { schema: { type: "string" } } },
  outputs: { result: { schema: { type: "string" } } },
  operation: { kind: "function", function: "upper", args: { s: { $binding: ".inputs.text" } } },
};

/** idea → shout → out: a variable text node into an inline node, whose output is assigned to another. */
function board(extra: Partial<JsonCanvas> = {}): JsonCanvas {
  return {
    nodes: [
      { id: "idea", type: "text", name: "idea", role: "variable", text: "a canvas", ...at },
      { id: "shout", type: "text", text: fence("hw", SHOUT), ...at, x: 300 },
      { id: "out", type: "text", name: "out", role: "variable", text: "", ...at, x: 600 },
      { id: "note", type: "text", text: "a note — drawn only", ...at, x: 900 },
      { id: "g", type: "group", label: "layout only", x: -50, y: -50, width: 2000, height: 400 },
      ...(extra.nodes ?? []),
    ],
    edges: [
      { id: "e1", fromNode: "idea", toNode: "shout" },
      { id: "e2", fromNode: "shout", toNode: "out" },
      { id: "drawn", fromNode: "idea", toNode: "out" },
      { id: "to-note", fromNode: "note", toNode: "shout" },
      ...(extra.edges ?? []),
    ],
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "nodes" && k !== "edges")),
  };
}

const textOf = (doc: unknown, id: string): unknown => (doc as JsonCanvas).nodes!.find((n) => n.id === id)!["text"];

/** Start a run that keeps listening; the function returned ends it. */
function begin(engine: WorkflowEngine, inputs: Record<string, ResolvedValue> = {}): () => Promise<void> {
  const controller = new AbortController();
  const run = engine.run({ inputs, abortSignal: controller.signal });
  return async () => {
    controller.abort();
    await run.catch(() => undefined);
  };
}

/** A stopped run as a host loads it from its journal (SPEC §10.3): every instance entered, live unless it ended, with its operation's answer. */
function loadedTree(events: readonly EngineEvent[], answers: Record<string, ResolvedValue> = {}): LoadedInstance {
  type Node = LoadedInstance & { children: LoadedInstance[] };
  const nodes = new Map<string, Node>();
  let root: Node | undefined;
  for (const event of events) {
    if (event.type === "instance.entered") {
      const node: Node = { id: event.instanceId, stateId: event.stateId, inputs: event.inputs, live: true, children: [], ...(event.childKey !== undefined ? { childKey: event.childKey } : {}) };
      const parent = event.parentInstanceId !== undefined ? nodes.get(event.parentInstanceId) : undefined;
      if (parent === undefined) root = node;
      else parent.children.push(node);
      nodes.set(node.id, node);
    } else if (event.type === "operation.completed") {
      const node = nodes.get(event.instanceId)!;
      node.operation = { value: answers[node.stateId] ?? ((event.value ?? null) as ResolvedValue) };
    } else if (event.type === "instance.terminated") {
      const node = nodes.get(event.instanceId);
      if (node !== undefined) Object.assign(node, { live: false, outcome: event.outcome });
    }
  }
  return root!;
}

// --- reading --------------------------------------------------------------------------------------------

describe("reading a canvas", () => {
  it("finds an inline workflow only in a text node that is one hw block", () => {
    expect(inlineWorkflowOf(fence("hw-yaml", "a: 1"))).toEqual({ lang: "hw-yaml", source: "a: 1" });
    expect(inlineWorkflowOf(fence("ts", "x"))).toBeUndefined();
    expect(inlineWorkflowOf(`intro\n${fence("hw", "{}")}`)).toBeUndefined();
    expect(inlineWorkflowOf(`${fence("hw", "{}")}\n${fence("hw", "{}")}`)).toBeUndefined();
  });

  it("reads flat keys: a variable per node with a role, a child per workflow node, every other edge drawn only", () => {
    const states = canvasStates(board(), "board", { mode: "opened" });
    expect(Object.keys(states).sort()).toEqual(["board", "board/shout"]);
    const def = states["board"]!;
    expect(def.vars![CANVAS_VAR]).toMatchObject({ fileValue: true });
    expect(def.vars!["idea"]).toEqual({ schema: { type: "string" }, default: "a canvas", fileValue: true });
    expect(def.vars!["out"]).toEqual({ schema: { type: "string" }, default: "", fileValue: true });
    // A node with no role is not a variable, and a group with no role is layout.
    expect(Object.keys(def.vars!).sort()).toEqual(["canvas", "idea", "out"]);
    expect(def.operation).toEqual({
      kind: "function",
      function: RENDER_CANVAS,
      args: { canvas: { $var: "canvas" }, variables: { idea: { owner: "canvas", schema: { type: "string" } }, out: { owner: "canvas", schema: { type: "string" } } } },
    });
    expect(def.sequence).toEqual([]);
    expect(def.children).toEqual({ shout: { state: "board/shout", encloses: true, async: true, inputs: { text: ".vars.idea" }, assigns: [{ output: "result", var: "out" }] } });
    expect(def.transitions).toEqual([
      { name: "run shout", when: "on_user_event('canvas.run', { node: 'shout' })", to: "shout" },
      { name: "close", when: "on_user_event('canvas.close')", to: "terminate.success" },
    ]);
    expect(states["board/shout"]).toEqual(SHOUT);
  });

  it("reads only the flat keys: an older hw or inklings wrapper is an unknown key, and binds nothing", () => {
    const old = {
      inklings: { label: "Oldest", workflow: "w.json" },
      hw: { label: "Old", inputs: { idea: {} }, outputs: { out: {} } },
      nodes: [
        { id: "idea", type: "text", text: "a canvas", ...at, hw: { name: "idea", role: "input" } },
        { id: "n", type: "text", text: "7", ...at, inklings: { name: "older" } },
        { id: "shout", type: "text", text: fence("hw", SHOUT), ...at },
      ],
      edges: [{ id: "e1", fromNode: "shout", toNode: "idea", hw: { from: "result", to: "text" } }],
    } as unknown as JsonCanvas;
    const states = canvasStates(old, "b");
    const def = states["b"]!;
    expect(def).not.toHaveProperty("label");
    expect(def).not.toHaveProperty("inputs");
    expect(def).not.toHaveProperty("outputs");
    // No node has a role, so none is a variable, and the edge joins a note: it is drawn only.
    expect(Object.keys(def.vars!)).toEqual([CANVAS_VAR]);
    expect(def.children).toEqual({ shout: { state: "b/shout", encloses: true } });
  });

  it("ignores keys and node types it does not know", () => {
    const doc = board({ nodes: [{ id: "x", type: "sticker", name: "ignored", role: "variable", ...at } as never], edges: [{ id: "to-x", fromNode: "idea", toNode: "x" }] });
    (doc as Record<string, unknown>)["zoomLevel"] = 3;
    (doc.nodes![0] as Record<string, unknown>)["flex"] = { grow: 1 };
    const states = canvasStates(doc, "b");
    expect(Object.keys(states["b"]!.vars!).sort()).toEqual(["canvas", "idea", "out"]);
  });

  it("types each variable by its node: text, text parsed by its schema, file, link, group", () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "t", type: "text", name: "words", role: "variable", text: "plain", ...at },
        { id: "n", type: "text", name: "count", role: "variable", text: "42", schema: { type: "integer" }, ...at },
        { id: "o", type: "text", name: "opts", role: "variable", text: '{ "a": [1, 2] }', schema: { type: "object" }, ...at },
        { id: "e", type: "text", name: "unset", role: "variable", text: "  ", schema: { type: "number" }, ...at },
        { id: "f", type: "file", name: "spec", role: "variable", file: "docs/spec.md", subpath: "#Goals", ...at },
        { id: "w", type: "file", name: "flow", role: "variable", file: "flows/w.json", ...at },
        { id: "l", type: "link", name: "home", role: "variable", url: "https://example.com", ...at },
        // A group's value is the object of the variables inside it — nested groups nest.
        { id: "g", type: "group", name: "form", role: "variable", x: 5000, y: 0, width: 1000, height: 1000 },
        { id: "g1", type: "text", name: "title", role: "variable", text: "T", x: 5010, y: 10, width: 100, height: 50 },
        { id: "gi", type: "group", name: "meta", role: "variable", x: 5100, y: 100, width: 500, height: 500 },
        { id: "g2", type: "text", name: "pages", role: "variable", text: "3", schema: { type: "integer" }, x: 5110, y: 110, width: 50, height: 50 },
      ],
    };
    const vars = canvasStates(doc, "b").b!.vars!;
    expect(vars["words"]).toMatchObject({ schema: { type: "string" }, default: "plain" });
    expect(vars["count"]).toMatchObject({ schema: { type: "integer" }, default: 42 });
    expect(vars["opts"]).toMatchObject({ default: { a: [1, 2] } });
    expect(vars["unset"]).toEqual({ schema: { type: "number" } });
    expect(vars["spec"]).toMatchObject({ schema: CANVAS_FILE_SCHEMA, default: { path: "docs/spec.md", subpath: "#Goals", mediaType: "text/markdown" } });
    // A file node with a role is a value even when the file is a workflow.
    expect(vars["flow"]).toMatchObject({ default: { path: "flows/w.json", mediaType: "application/json" } });
    expect(vars["home"]).toMatchObject({ schema: { type: "string" }, default: "https://example.com" });
    expect(vars["form"]).toMatchObject({
      schema: { type: "object", properties: { title: { type: "string" }, meta: { type: "object", properties: { pages: { type: "integer" } } } } },
      default: { title: "T", meta: { pages: 3 } },
    });
    // Members are fields of the group, not variables of their own.
    expect(vars).not.toHaveProperty("title");
    expect(vars).not.toHaveProperty("pages");
    expect(canvasVariableNodes(doc).find((v) => v.node === "g2")).toEqual({ node: "g2", path: ["form", "meta", "pages"] });
    expect(mediaTypeOf("a/b.PNG")).toBe("image/png");
    expect(() => canvasStates({ nodes: [{ id: "n", type: "text", name: "n", role: "variable", text: "{", schema: { type: "object" }, ...at }] }, "b")).toThrow(/does not parse/);
    expect(() => canvasStates({ nodes: [{ id: "n", type: "text", name: "not a name", role: "variable", text: "", ...at }] }, "b")).toThrow(/not a variable name/);
    expect(() => canvasStates({ nodes: [{ id: "n", type: "text", role: "constant" as never, text: "", ...at }] }, "b")).toThrow(/node 'n': role must be "input", "output" or "variable"/);
  });

  it("makes a node a variable by its role alone: a name without one means nothing to hw", () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "labelled", type: "text", name: "labelled", text: "a note with a name", ...at },
        { id: "box", type: "group", name: "box", x: 5000, y: 0, width: 1000, height: 1000 },
        { id: "inside", type: "text", name: "inside", text: "not a field", x: 5010, y: 10, width: 100, height: 50 },
        { id: "ref", type: "file", name: "ref", file: "pics/a.png", ...at },
        { id: "home", type: "link", name: "home", url: "https://example.com", ...at },
      ],
    };
    const def = canvasStates(doc, "b", { mode: "opened" }).b!;
    expect(Object.keys(def.vars!)).toEqual([CANVAS_VAR]);
    expect((def.operation as { args: { variables: unknown } }).args.variables).toEqual({});
    expect(canvasVariableNodes(doc)).toEqual([]);
    // In a group with a role, only members with a role are fields.
    const grouped: JsonCanvas = { nodes: [{ ...doc.nodes![1]!, role: "variable" }, doc.nodes![2]!, { id: "field", type: "text", role: "variable", text: "F", x: 5200, y: 10, width: 100, height: 50 }] };
    expect(canvasStates(grouped, "b").b!.vars!["box"]).toMatchObject({ schema: { type: "object", properties: { field: { type: "string" } } }, default: { field: "F" } });
  });

  it("names a variable by its name, else by its id — and refuses a role with neither, naming the node", () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "by_id", type: "text", role: "variable", text: "named by its id", ...at },
        { id: "n-1", type: "text", role: "input", name: "named", text: "named by its name", ...at },
      ],
    };
    const def = canvasStates(doc, "b").b!;
    expect(def.vars!["by_id"]).toMatchObject({ default: "named by its id" });
    expect(def.inputs).toEqual({ named: { schema: { type: "string" }, default: "named by its name", fileValue: true } });
    expect(canvasVariableNodes(doc)).toEqual([
      { node: "by_id", path: ["by_id"] },
      { node: "n-1", path: ["named"] },
    ]);
    expect(() => canvasStates({ nodes: [{ id: "n-2", type: "text", role: "output", text: "", ...at }] }, "b")).toThrow(/node 'n-2' has role 'output' but no name, and its id is not an identifier/);
    expect(() => canvasStates({ nodes: [{ id: "7a6f0c", type: "link", role: "variable", url: "https://example.com", ...at }] }, "b")).toThrow(/node '7a6f0c'.*give it a name/);
  });

  it("reads a file node naming a workflow, and a text node holding one, as variables with a role — and runs them without", () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "flow", type: "file", role: "variable", file: "tools/shout.json", ...at },
        { id: "source", type: "text", role: "variable", text: fence("hw", SHOUT), ...at },
        { id: "tool", type: "file", name: "ignored", file: "tools/shout.json", ...at },
        { id: "inline", type: "text", name: "ignored_too", text: fence("hw", SHOUT), ...at },
      ],
    };
    const states = canvasStates(doc, "b", { stateOf: (ref) => (ref === "tools/shout" ? (SHOUT as unknown as StateDef) : undefined) });
    const def = states["b"]!;
    expect(def.vars!["flow"]).toMatchObject({ schema: CANVAS_FILE_SCHEMA, default: { path: "tools/shout.json", mediaType: "application/json" } });
    expect(def.vars!["source"]).toMatchObject({ schema: { type: "string" }, default: fence("hw", SHOUT) });
    expect(Object.keys(def.children!).sort()).toEqual(["inline", "tool"]);
    expect(def.children!["tool"]).toMatchObject({ state: "tools/shout" });
    expect(Object.keys(states).sort()).toEqual(["b", "b/inline"]);
  });

  it("infers a port from the only one on that side, or the one named like the variable — and refuses an ambiguous edge, naming it", () => {
    const TWO = {
      inputs: { text: { schema: { type: "string" } }, idea: { schema: { type: "string" } } },
      outputs: { result: { schema: { type: "string" } }, out: { schema: { type: "string" } } },
      operation: { kind: "function", function: "upper", args: { s: { $binding: ".inputs.text" } } },
    };
    const named: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "x", ...at },
        { id: "w", type: "text", text: fence("hw", TWO), ...at, inputs: { text: "'t'" } },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [
        { id: "in", fromNode: "idea", toNode: "w" },
        { id: "outward", fromNode: "w", toNode: "out" },
      ],
    };
    expect(canvasStates(named, "b").b!.children!["w"]).toMatchObject({ inputs: { idea: ".vars.idea", text: "'t'" }, assigns: [{ output: "out", var: "out" }] });
    const ambiguous: JsonCanvas = { ...named, nodes: [{ ...named.nodes![0]!, id: "topic", name: "topic" }, named.nodes![1]!, named.nodes![2]!], edges: [{ id: "unclear", fromNode: "topic", toNode: "w" }] };
    expect(() => canvasStates(ambiguous, "b")).toThrow(/edge 'unclear'.*more than one input.*toPort/);
    // A file node whose workflow is not loaded beside the canvas: its ports cannot be read, so must be written.
    const blind: JsonCanvas = { nodes: [named.nodes![0]!, { id: "f", type: "file", file: "elsewhere.json", ...at }], edges: [{ id: "blind", fromNode: "idea", toNode: "f" }] };
    expect(() => canvasStates(blind, "b")).toThrow(/edge 'blind'.*cannot be read off the node/);
    expect(canvasStates({ ...blind, edges: [{ id: "blind", fromNode: "idea", toNode: "f", toPort: "text" }] }, "b").b!.children!["f"]).toMatchObject({ state: "elsewhere", inputs: { text: ".vars.idea" } });
    expect(() => canvasStates(board({ edges: [{ id: "twice", fromNode: "out", toNode: "shout" }] }), "b")).toThrow(/already wired by edge 'e1'/);
  });

  it("refuses an edge whose ends' types do not fit, and a workflow output into a text variable without a schema", () => {
    const NUMBERED = { ...SHOUT, inputs: { n: { schema: { type: "integer" } } }, outputs: { result: { schema: { type: "object" } } } };
    const wrongIn: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "x", ...at },
        { id: "w", type: "text", text: fence("hw", NUMBERED), ...at },
      ],
      edges: [{ id: "typed", fromNode: "idea", toNode: "w" }],
    };
    expect(() => canvasStates(wrongIn, "b")).toThrow(/edge 'typed'.*'idea' does not fit input 'n'/);
    const wrongOut: JsonCanvas = {
      nodes: [
        { id: "w", type: "text", text: fence("hw", { ...NUMBERED, inputs: {} }), ...at },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [{ id: "stringify", fromNode: "w", toNode: "out" }],
    };
    expect(() => canvasStates(wrongOut, "b")).toThrow(/edge 'stringify'.*does not fit the variable 'out'/);
    // Given a schema that takes it, the same edge binds.
    const typed = { ...wrongOut, nodes: [wrongOut.nodes![0]!, { ...wrongOut.nodes![1]!, schema: { type: "object" } }] };
    expect(canvasStates(typed, "b").b!.children!["w"]!.assigns).toEqual([{ output: "result", var: "out" }]);
  });

  it("refuses an hw-ts or hw-tsx node with no compiler", () => {
    const tsx = { nodes: [{ id: "t", type: "text", text: fence("hw-tsx", "x"), ...at }] } as JsonCanvas;
    expect(() => canvasStates(tsx, "c")).toThrow(/an hw-tsx node needs a script compiler/);
    const ts = { nodes: [{ id: "t", type: "text", text: fence("hw-ts", "x"), ...at }] } as JsonCanvas;
    expect(() => canvasStates(ts, "c")).toThrow(/needs a script compiler/);
    expect(canvasStates(ts, "c", { compileScript: ({ stateId }) => ({ [stateId]: SHOUT as never }) })["c/t"]).toEqual(SHOUT);
  });

  it("loads as a state whose id is its path without the suffix, read as called unless opened", () => {
    const { load } = host();
    const called = load({ "boards/plan.canvas": board() }, "boards/plan");
    expect(Object.keys(called.states).sort()).toEqual(["boards/plan", "boards/plan/shout"]);
    expect(called.states["boards/plan"]!.operation).toBeUndefined();
    const opened = load({ "boards/plan.canvas": board() }, "boards/plan", true);
    expect(opened.states["boards/plan"]!.operation).toBeDefined();
  });

  it("leaves layout and the file's values out of the snapshot hash", () => {
    const { load } = host();
    const hashOf = (doc: JsonCanvas) => snapshotHash(load({ "b.canvas": doc }, "b", true));
    const moved = board();
    moved.nodes = moved.nodes!.map((n) => ({ ...n, x: n.x + 40, color: "3", ...(n.id === "idea" ? { text: "rewritten" } : {}) }));
    expect(hashOf(moved)).toBe(hashOf(board()));
    // What the canvas DOES is in it: a binding changed is a different run.
    const rewired = board();
    rewired.edges = rewired.edges!.filter((e) => e.id !== "e2");
    expect(hashOf(rewired)).not.toBe(hashOf(board()));
  });
});

// --- running, opened --------------------------------------------------------------------------------------

describe("an opened canvas", () => {
  it("runs nothing by itself, and draws itself with render_canvas, handed its variables' values by name", async () => {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    const { engine } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    expect(h.calls).toEqual([]);
    expect(h.users.listening(`${CANVAS_RUN_EVENT}:shout`)).toBe(true);
    expect(drawn[0]).toMatchObject({ component: RENDER_CANVAS, live: true, address: "/", vars: { canvas: { name: "canvas", address: "/" } } });
    expect(textOf(drawn[0]!.props["canvas"], "idea")).toBe("a canvas");
    expect(drawn[0]!.props["variables"]).toEqual({
      idea: { value: "a canvas", owner: "canvas", schema: { type: "string" } },
      out: { value: "", owner: "canvas", schema: { type: "string" } },
    });
    await stop();
  });

  it("holds its values in the run: a variable starts from its node's default, and writing it never touches the document", async () => {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    const { engine, ofType } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    const vars = engine.vars("/")!;
    expect(vars.read("idea")).toBe("a canvas");
    expect(await h.hub.assignVariable("d1", "idea", "edited")).toMatchObject({ key: "idea#/" });
    expect(vars.read("idea")).toBe("edited");
    expect(textOf(vars.read("canvas"), "idea")).toBe("a canvas");
    expect(vars.binding("canvas")!.version).toBe(0);
    expect(ofType("var.written").map((e) => [e.key, e.by])).toEqual([["idea#/", "ui"]]);
    expect((drawn.at(-1)!.props["variables"] as Record<string, { value: unknown }>)["idea"]!.value).toBe("edited");
    expect(await h.hub.assignVariable("d1", "idea", 5)).toEqual({ error: expect.stringMatching(/schema/) });
    expect(await h.hub.assignVariable("d1", "ghost", 5)).toEqual({ error: expect.stringMatching(/not a variable this canvas shows/) });
    // Editing the document is one assign of the whole `canvas`; it moves no variable.
    const doc = structuredClone(vars.read("canvas")) as JsonCanvas;
    doc.nodes!.find((n) => n.id === "idea")!["text"] = "a new default";
    await h.hub.assign("d1", "canvas", doc);
    expect(vars.read("idea")).toBe("edited");
    await stop();
  });

  it("runs a node when a person asks, its input bound by an edge, its output assigned to a variable", async () => {
    const h = host();
    const { engine, ofType } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    h.run("shout");
    await settled();
    expect(h.calls).toEqual(["a canvas"]);
    expect(engine.vars("/")!.read("out")).toBe("A CANVAS");
    expect(textOf(engine.vars("/")!.read("canvas"), "out")).toBe("");
    expect(ofType("var.written").find((e) => e.key === "out#/")?.by).toBe("shout");
    await engine.vars("/")!.write("idea", "again", "ui");
    h.run("shout");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("AGAIN");
    await stop();
  });

  it("assigns a node's output to a variable inside a group — the group's field", async () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "in a group", ...at },
        { id: "shout", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "g", type: "group", name: "result", role: "variable", x: 1000, y: 0, width: 600, height: 400 },
        { id: "loud", type: "text", name: "loud", role: "variable", text: "", x: 1010, y: 10, width: 100, height: 50 },
        { id: "kept", type: "text", name: "kept", role: "variable", text: "untouched", x: 1200, y: 10, width: 100, height: 50 },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "shout" },
        { id: "e2", fromNode: "shout", toNode: "loud", fromPort: "result" },
      ],
    };
    expect(canvasStates(doc, "b").b!.children!["shout"]!.assigns).toEqual([{ output: "result", var: "result", path: ["loud"] }]);
    const h = host();
    const { engine } = h.start({ "b.canvas": doc }, "b");
    const stop = begin(engine);
    await settled();
    h.run("shout");
    await settled();
    expect(engine.vars("/")!.read("result")).toEqual({ loud: "IN A GROUP", kept: "untouched" });
    await stop();
  });

  it("lets an inline node read the canvas's variables itself, and binds an input no edge wires through `inputs`", async () => {
    const reads = { ...SHOUT, inputs: {}, operation: { ...SHOUT.operation, args: { s: { $binding: ".vars.idea" } } } };
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "scoped", ...at },
        { id: "reader", type: "text", text: fence("hw", reads), ...at },
        { id: "unwired", type: "text", text: fence("hw", SHOUT), ...at, inputs: { text: ".vars.idea" } },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "reader", toNode: "out" },
        { id: "e2", fromNode: "unwired", toNode: "out" },
      ],
    };
    const h = host();
    const { engine } = h.start({ "b.canvas": doc }, "b");
    const stop = begin(engine);
    await settled();
    h.run("reader");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("SCOPED");
    await engine.vars("/")!.write("idea", "bound", "ui");
    h.run("unwired");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("BOUND");
    await stop();
  });

  it("mounts a file node as a state from elsewhere — reading its ports for the edges, reached only through its inputs", async () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "outside", ...at },
        { id: "tool", type: "file", file: "tools/shout.json", ...at },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "tool" },
        { id: "e2", fromNode: "tool", toNode: "out" },
      ],
    };
    const h = host();
    const { engine } = h.start({ "b.canvas": doc, "tools/shout.json": SHOUT }, "b");
    const stop = begin(engine);
    await settled();
    h.run("tool");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("OUTSIDE");
    await stop();
    const reads = { ...SHOUT, operation: { ...SHOUT.operation, args: { s: { $binding: ".vars.idea" } } } };
    expect(() => h.load({ "b.canvas": doc, "tools/shout.json": reads }, "b", true)).toThrow(/idea/);
  });

  it("assigns a node's output to its variable as soon as the output resolves, while the node still runs — and once", async () => {
    /** Its output is bound to its input, so it resolves at once; it ends only when told. */
    const ECHO = {
      inputs: { text: { schema: { type: "string" } } },
      outputs: { result: { schema: { type: "string" }, binding: ".inputs.text" } },
      sequence: [],
      transitions: [{ when: "on_user_event('done')", to: "terminate.success" }],
    };
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "early", ...at },
        { id: "echo", type: "text", text: fence("hw", ECHO), ...at },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "echo" },
        { id: "e2", fromNode: "echo", toNode: "out", fromPort: "result" },
      ],
    };
    const h = host();
    const { engine, ofType } = h.start({ "b.canvas": doc }, "b");
    const stop = begin(engine);
    await settled();
    h.run("echo");
    await settled();
    expect(h.users.listening("done:")).toBe(true);
    expect(engine.vars("/")!.read("out")).toBe("early");
    h.users.send("done:");
    await settled();
    expect(ofType("instance.terminated").some((e) => e.stateId === "b/echo" && e.outcome === "success")).toBe(true);
    // The success wrote nothing more: the value was already there.
    expect(ofType("var.written").filter((e) => e.key === "out#/").map((e) => e.by)).toEqual(["echo"]);
    await stop();
  });

  it("refuses to run a node whose wired producer has never finished, naming it", async () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", name: "idea", role: "variable", text: "two steps", ...at },
        { id: "first", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "second", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "out", type: "text", name: "out", role: "variable", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "first" },
        { id: "e2", fromNode: "first", toNode: "second" },
        { id: "e3", fromNode: "second", toNode: "out" },
      ],
    };
    const h = host();
    const { engine, ofType } = h.start({ "b.canvas": doc }, "b");
    const stop = begin(engine);
    await settled();
    h.run("second");
    await settled();
    expect(h.calls).toEqual([]);
    expect(ofType("instance.blocked").map((e) => [e.childKey, e.reason])).toEqual([["second", expect.stringMatching(/'first'.*has never finished/)]]);
    h.run("first");
    await settled();
    h.run("second");
    await settled();
    expect(h.calls).toEqual(["two steps", "TWO STEPS"]);
    expect(engine.vars("/")!.read("out")).toBe("TWO STEPS");
    await stop();
  });

  it("journals its values, and a resumed run has them back — not the defaults", async () => {
    const h = host();
    const first = h.start({ "b.canvas": board() }, "b");
    const stop = begin(first.engine);
    await settled();
    await first.engine.vars("/")!.write("idea", "kept by the run", "ui");
    const events = first.events();
    const rootId = (events[0] as { instanceId: string }).instanceId;
    await stop();
    expect(events.some((e) => e.type === "var.written" && e.key === "idea#/")).toBe(true);
    const loaded: LoadedInstance = { id: rootId, stateId: "b", inputs: {}, live: true, cursor: 0, children: [], operation: { value: null } };
    const again = h.start({ "b.canvas": board() }, "b");
    const controller = new AbortController();
    const resumed = again.engine.loadRun(loaded, { inputs: {}, heap: heapImageOf(events), abortSignal: controller.signal } as never);
    await settled();
    expect(again.engine.vars("/")!.read("idea")).toBe("kept by the run");
    expect(again.ofType("var.declared")).toEqual([]);
    controller.abort();
    await resumed.catch(() => undefined);
  });
});

// --- running, called --------------------------------------------------------------------------------------

describe("a called canvas", () => {
  /** topic → first → mid → second → answer, and a node no output needs. */
  const PIPELINE: JsonCanvas = {
    nodes: [
      { id: "topic", type: "text", name: "topic", role: "input", text: "the default", ...at },
      { id: "second", type: "text", text: fence("hw", SHOUT), ...at },
      { id: "first", type: "text", text: fence("hw", SHOUT), ...at },
      { id: "mid", type: "text", name: "mid", role: "variable", text: "", ...at },
      { id: "idle", type: "text", text: fence("hw", SHOUT), ...at, inputs: { text: "'never'" } },
      { id: "answer", type: "text", name: "answer", role: "output", text: "", ...at },
    ],
    edges: [
      { id: "e1", fromNode: "topic", toNode: "first" },
      { id: "e2", fromNode: "first", toNode: "mid" },
      { id: "e3", fromNode: "mid", toNode: "second" },
      { id: "e4", fromNode: "second", toNode: "answer" },
    ],
  };

  it("has the signature its roles give it", () => {
    const def = canvasStates(PIPELINE, "p").p!;
    expect(def.inputs).toEqual({ topic: { schema: { type: "string" }, default: "the default", fileValue: true } });
    expect(def.outputs).toEqual({ answer: { schema: { type: "string" }, binding: ".vars.answer" } });
    expect(def.vars!["topic"]).toEqual({ schema: { type: "string" }, default: ".inputs.topic" });
    expect(def.operation).toBeUndefined();
    expect(def.sequence).toEqual(["first", "second"]);
    expect(def.transitions).toEqual([]);
  });

  it("runs the nodes its outputs need, in order, and returns its outputs", async () => {
    const h = host();
    const { engine } = h.start({ "p.canvas": PIPELINE }, "p", false);
    const result = await engine.run({ inputs: { topic: "called" } });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ answer: "CALLED" });
    expect(h.calls).toEqual(["called", "CALLED"]);
  });

  it("is a child another workflow mounts, called with its inputs", async () => {
    const parent = { outputs: { got: { schema: { type: "string" }, binding: ".children.c.output.answer" } }, children: { c: { state: "p", inputs: { topic: "'from the parent'" } } } };
    const h = host();
    const { engine } = h.start({ "p.canvas": PIPELINE, "main.json": parent }, "main", false);
    const result = await engine.run({ inputs: {} });
    expect(result.outputs).toEqual({ got: "FROM THE PARENT" });
  });

  it("refuses nodes its outputs need that read from each other in a cycle", () => {
    const cyclic: JsonCanvas = {
      nodes: [
        { id: "a", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "b", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "answer", type: "text", name: "answer", role: "output", text: "", ...at },
      ],
      edges: [
        { id: "ab", fromNode: "a", toNode: "b" },
        { id: "ba", fromNode: "b", toNode: "a" },
        { id: "out", fromNode: "b", toNode: "answer" },
      ],
    };
    expect(() => canvasStates(cyclic, "c")).toThrow(/cycle: (a → b → a|b → a → b)/);
    // Opened, nothing runs by itself, and there is no order to find.
    expect(canvasStates(cyclic, "c", { mode: "opened" }).c!.sequence).toEqual([]);
  });
});

// --- backed by a workflow ---------------------------------------------------------------------------------

describe("a canvas that is the UI of a workflow", () => {
  /** A workflow with an input, a root variable, and an output it computes from them. */
  const W: StateDef = {
    inputs: { topic: { schema: { type: "string" }, default: "w's default" } },
    vars: { draft: { schema: { type: "string" }, default: "w's draft" } },
    outputs: { answer: { schema: { type: "string" }, binding: ".children.step.output.result" } },
    children: { step: { state: "./step", inputs: { text: ".inputs.topic" } } },
  } as unknown as StateDef;
  const files = (doc: JsonCanvas): Record<string, unknown> => ({ "w.json": W, "w/step.json": SHOUT, "b.canvas": doc });
  const READS_DRAFT = { ...SHOUT, inputs: {}, operation: { ...SHOUT.operation, args: { s: { $binding: ".vars.draft" } } } };
  const backed: JsonCanvas = {
    workflow: "w.json",
    nodes: [
      { id: "topic", type: "text", name: "topic", role: "input", text: "shown", ...at },
      { id: "draft", type: "text", name: "draft", role: "variable", text: "the node's own text", ...at },
      { id: "answer", type: "text", name: "answer", role: "output", text: "not yet", ...at },
      { id: "mine", type: "text", name: "mine", role: "variable", text: "the canvas's", ...at },
      { id: "reader", type: "text", text: fence("hw", READS_DRAFT), ...at },
    ],
    edges: [{ id: "e", fromNode: "reader", toNode: "mine" }],
  };

  it("mounts the workflow with its signature, the board attached in its root scope", () => {
    const states = canvasStates(backed, "b", { mode: "opened", stateOf: (ref) => (ref === "w" ? W : undefined) });
    expect(states["b"]).toEqual({
      inputs: { topic: { schema: { type: "string" }, optional: true } },
      outputs: { answer: { schema: { type: "string" }, binding: ".children.workflow.output.answer" } },
      children: {
        workflow: { state: "w", inputs: { topic: ".inputs.topic" }, attach: { state: "b/$canvas", inputs: { topic: ".inputs.topic" }, assigns: [{ output: "answer", var: "answer" }] } },
      },
      sequence: ["workflow"],
    });
    const board = states["b/$canvas"]!;
    // Bound to the workflow's variable: not declared again. Its input and output: read-only. The rest: the canvas's own.
    expect(Object.keys(board.vars!).sort()).toEqual(["answer", "canvas", "mine", "topic"]);
    expect(board.vars!["topic"]).toEqual({ schema: { type: "string" }, default: ".inputs.topic", const: true });
    const shown = (board.operation as { args: { variables: unknown } }).args.variables;
    expect(shown).toEqual({
      topic: { owner: "workflow", readOnly: true, schema: { type: "string" } },
      draft: { owner: "workflow", schema: { type: "string" } },
      answer: { owner: "workflow", readOnly: true, schema: { type: "string" } },
      mine: { owner: "canvas", schema: { type: "string" } },
    });
    expect(() => canvasStates(backed, "b")).toThrow(/'workflow': 'w.json' is not a workflow this canvas can read/);
  });

  it("binds each role to the workflow's name of its kind, and refuses an input or output the workflow does not have", () => {
    const stateOf = (ref: string) => (ref === "w" ? W : undefined);
    const shownBy = (doc: JsonCanvas) => (canvasStates(doc, "b", { mode: "opened", stateOf })["b/$canvas"]!.operation as { args: { variables: unknown } }).args.variables;
    const node = (id: string, role: "input" | "output" | "variable", extra: Record<string, unknown> = {}) => ({ id, type: "text" as const, role, text: "", ...at, ...extra });
    // `variable` binds a root variable when the workflow has one; else it is the canvas's own — even
    // named like the workflow's input or output, which only `input` and `output` bind.
    expect(shownBy({ workflow: "w.json", nodes: [node("draft", "variable"), node("topic", "variable"), node("answer", "variable"), node("own", "variable")] })).toEqual({
      draft: { owner: "workflow", schema: { type: "string" } },
      topic: { owner: "canvas", schema: { type: "string" } },
      answer: { owner: "canvas", schema: { type: "string" } },
      own: { owner: "canvas", schema: { type: "string" } },
    });
    // A name, not the id, is what binds.
    expect(shownBy({ workflow: "w.json", nodes: [node("n-1", "input", { name: "topic" }), node("n-2", "output", { name: "answer" })] })).toEqual({
      topic: { owner: "workflow", readOnly: true, schema: { type: "string" } },
      answer: { owner: "workflow", readOnly: true, schema: { type: "string" } },
    });
    expect(() => canvasStates({ workflow: "w.json", nodes: [node("draft", "input")] }, "b", { stateOf })).toThrow(/node 'draft' has role "input", and the workflow 'w.json' has no input 'draft' — its inputs: 'topic'/);
    expect(() => canvasStates({ workflow: "w.json", nodes: [node("topic", "output")] }, "b", { stateOf })).toThrow(/node 'topic' has role "output", and the workflow 'w.json' has no output 'topic' — its outputs: 'answer'/);
    expect(() => canvasStates({ workflow: "w.json", nodes: [node("answer", "input")] }, "b", { stateOf })).toThrow(/no input 'answer'/);
    // An edge from a node into the workflow's input or output is refused, by its kind.
    const writes = { workflow: "w.json", nodes: [node("topic", "input"), { id: "shout", type: "text" as const, text: fence("hw", SHOUT), ...at }], edges: [{ id: "into", fromNode: "shout", toNode: "topic" }] };
    expect(() => canvasStates(writes, "b", { stateOf })).toThrow(/edge 'into': 'topic' is the workflow's input/);
  });

  it("refuses a node whose type does not fit the workflow name it binds to", () => {
    const wrong = { ...backed, nodes: [{ ...backed.nodes![1]!, schema: { type: "integer" }, text: "1" }] };
    expect(() => canvasStates(wrong, "b", { stateOf: () => W })).toThrow(/node 'draft' is bound to the workflow's var 'draft'/);
  });

  it("opened: its nodes read and write the workflow's root variables, and the workflow runs as it would", async () => {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    const { engine } = h.start(files(backed), "b");
    const stop = begin(engine, { topic: "given" });
    await settled();
    const canvas = drawn.find((d) => d.component === RENDER_CANVAS)!;
    expect(canvas.address).toBe("workflow/$attached");
    const views = canvas.props["variables"] as Record<string, { value: unknown; owner: string; readOnly?: boolean }>;
    // The workflow's own default, not the node's: the node shows the workflow's variable.
    expect(views["draft"]).toMatchObject({ value: "w's draft", owner: "workflow" });
    expect(views["topic"]).toMatchObject({ value: "given", owner: "workflow", readOnly: true });
    expect(views["mine"]).toMatchObject({ value: "the canvas's", owner: "canvas" });
    // A write of `draft` from the canvas is a write of the workflow's variable.
    expect(await h.hub.assignVariable("d1", "draft", "from the canvas")).toMatchObject({ key: "draft#workflow" });
    expect(engine.vars("workflow")!.read("draft")).toBe("from the canvas");
    expect(await h.hub.assignVariable("d1", "topic", "x")).toEqual({ error: expect.stringMatching(/does not assign/) });
    h.run("reader");
    await settled();
    expect(engine.vars("workflow/$attached")!.read("mine")).toBe("FROM THE CANVAS");
    expect(h.calls).toContain("given");
    await stop();
  });

  it("opened: an output node shows the workflow's output as soon as the workflow's own work is done, the canvas still open", async () => {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    const { engine, ofType } = h.start(files(backed), "b");
    const stop = begin(engine, { topic: "given" });
    await settled();
    // The workflow is still running — its board keeps it open — and its output has resolved.
    expect(ofType("instance.terminated").some((e) => e.stateId === "w")).toBe(false);
    expect(engine.vars("workflow/$attached")!.read("answer")).toBe("GIVEN");
    expect(ofType("var.written").filter((e) => e.key === "answer#workflow/$attached").map((e) => e.by)).toEqual(["workflow"]);
    const views = drawn.filter((d) => d.component === RENDER_CANVAS).at(-1)!.props["variables"] as Record<string, { value: unknown; readOnly?: boolean }>;
    expect(views["answer"]).toMatchObject({ value: "GIVEN", readOnly: true });
    // Still the workflow's, not a person's.
    expect(await h.hub.assignVariable("d1", "answer", "mine")).toEqual({ error: expect.stringMatching(/does not assign/) });
    await stop();
  });

  it("opened: an output node, the output bound to a root variable, follows the variable as it is set", async () => {
    const ECHOES: StateDef = {
      vars: { draft: { schema: { type: "string" } } },
      outputs: { echo: { schema: { type: "string" }, binding: ".vars.draft" } },
    } as unknown as StateDef;
    const doc: JsonCanvas = {
      workflow: "e.json",
      nodes: [
        { id: "draft", type: "text", name: "draft", role: "variable", text: "", ...at },
        { id: "echo", type: "text", name: "echo", role: "output", text: "not yet", ...at },
      ],
    };
    const h = host();
    const { engine, ofType } = h.start({ "e.json": ECHOES, "b.canvas": doc }, "b");
    const stop = begin(engine);
    await settled();
    const board = engine.vars("workflow/$attached")!;
    expect(board.read("echo")).toBe("not yet");
    await h.hub.assignVariable("d1", "draft", "first");
    await settled();
    expect(board.read("echo")).toBe("first");
    await h.hub.assignVariable("d1", "draft", "second");
    await settled();
    expect(board.read("echo")).toBe("second");
    expect(ofType("var.written").filter((e) => e.key === "echo#workflow/$attached").map((e) => e.by)).toEqual(["workflow", "workflow"]);
    await stop();
  });

  it("opened: runs until a person closes it, and the canvas state's outputs are what they are then", async () => {
    const ECHOES = { vars: { draft: { schema: { type: "string" } } }, outputs: { echo: { schema: { type: "string" }, binding: ".vars.draft" } } };
    const doc: JsonCanvas = { workflow: "e.json", nodes: [{ id: "draft", type: "text", name: "draft", role: "variable", text: "", ...at }] };
    const h = host();
    const { engine } = h.start({ "e.json": ECHOES, "b.canvas": doc }, "b");
    const run = engine.run({ inputs: {} });
    await settled();
    expect(h.users.listening(`${CANVAS_CLOSE_EVENT}:`)).toBe(true);
    await h.hub.assignVariable("d1", "draft", "at the close");
    h.users.send(`${CANVAS_CLOSE_EVENT}:`);
    const result = await run;
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ echo: "at the close" });
  });

  it("opened: a script's return value fills its output node, the canvas still open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-canvas-backed-"));
    try {
      writeFileSync(join(dir, "w.ts"), `export default async function (topic: string): Promise<{ answer: string }> {\n  return { answer: topic + "!" };\n}`);
      const doc: JsonCanvas = { workflow: "w.ts", nodes: [{ id: "answer", type: "text", name: "answer", role: "output", text: "not yet", ...at }] };
      writeFileSync(join(dir, "b.canvas"), JSON.stringify(doc));
      const h = host();
      const bundle = await loadBundleFromDir(dir, "b", { functions: h.registry.functions, openCanvas: true });
      const { engine, ofType } = h.startWith(bundle);
      const stop = begin(engine, { topic: "returned" });
      await settled();
      expect(ofType("instance.terminated").some((e) => e.stateId === "w")).toBe(false);
      expect(engine.vars("workflow/$attached")!.read("answer")).toBe("returned!");
      await stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opened: a resumed run keeps the outputs its nodes were handed, and writes them no second time", async () => {
    const h = host();
    const first = h.start(files(backed), "b");
    const stop = begin(first.engine, { topic: "kept" });
    await settled();
    expect(first.engine.vars("workflow/$attached")!.read("answer")).toBe("KEPT");
    const events = first.events();
    await stop();
    // A host reads a call's answer from its record store; here it is what `upper` answered.
    const loaded = loadedTree(events, { "w/step": { result: "KEPT" } });
    const again = h.start(files(backed), "b");
    const controller = new AbortController();
    const resumed = again.engine.loadRun(loaded, { inputs: { topic: "kept" }, heap: heapImageOf(events), abortSignal: controller.signal } as never);
    await settled();
    expect(again.engine.vars("workflow/$attached")!.read("answer")).toBe("KEPT");
    expect(again.ofType("var.written").filter((e) => e.key.startsWith("answer#"))).toEqual([]);
    expect(h.calls).toEqual(["kept"]);
    controller.abort();
    await resumed.catch(() => undefined);
  });

  it("called: is the workflow, with its signature — the board is a person's, and not run", async () => {
    const h = host();
    const { engine, bundle } = h.start(files(backed), "b", false);
    expect(Object.keys(bundle.states).filter((id) => id.startsWith("b"))).toEqual(["b"]);
    expect(bundle.states["b"]!.children!["workflow"]!.attach).toBeUndefined();
    const result = await engine.run({ inputs: { topic: "called" } });
    expect(result.outputs).toEqual({ answer: "CALLED" });
  });
});

// --- members of a group with a role of their own -----------------------------------------------------------

describe("a member of a group variable with a role of its own", () => {
  /** A group's rectangle, and a member's inside it. */
  const box = (x: number) => ({ x, y: 0, width: 1000, height: 400 });
  const inside = (x: number, i: number) => ({ x: x + 10 + i * 200, y: 10, width: 100, height: 50 });

  /** form (variable) holds topic (input) and tone (variable); topic → shout → result.loud (output) and answer (output). */
  const WIRED: JsonCanvas = {
    nodes: [
      { id: "form", type: "group", role: "variable", ...box(0) },
      { id: "topic", type: "text", role: "input", text: "the default", ...inside(0, 0) },
      { id: "tone", type: "text", role: "variable", text: "calm", ...inside(0, 1) },
      { id: "shout", type: "text", text: fence("hw", SHOUT), x: 0, y: 1000, width: 100, height: 50 },
      { id: "result", type: "group", role: "variable", ...box(2000) },
      { id: "loud", type: "text", role: "output", text: "", ...inside(2000, 0) },
      { id: "kept", type: "text", role: "variable", text: "untouched", ...inside(2000, 1) },
    ],
    edges: [
      { id: "e1", fromNode: "topic", toNode: "shout" },
      { id: "e2", fromNode: "shout", toNode: "loud" },
    ],
  };

  it("wired: an input member is in the signature and fills its field of the group at entry", async () => {
    const def = canvasStates(WIRED, "w").w!;
    expect(def.inputs).toEqual({ topic: { schema: { type: "string" }, default: "the default", fileValue: true } });
    expect(def.vars!["form"]).toEqual({
      schema: { type: "object", properties: { topic: { type: "string" }, tone: { type: "string" } } },
      default: { topic: "the default", tone: "calm" },
      fileValue: true,
      boundFields: [{ path: ["topic"], binding: ".inputs.topic" }],
    });
    expect(def.children!["shout"]!.inputs).toEqual({ text: ".vars.form.topic" });
    const h = host();
    const { engine } = h.start({ "w.canvas": WIRED }, "w");
    const stop = begin(engine, { topic: "given" });
    await settled();
    expect(engine.vars("/")!.read("form")).toEqual({ topic: "given", tone: "calm" });
    await stop();
  });

  it("wired: an output member is in the signature, filled as soon as it has a value, its field of the group following", async () => {
    const def = canvasStates(WIRED, "w").w!;
    expect(def.outputs).toEqual({ loud: { schema: { type: "string" }, binding: ".vars.result.loud" } });
    expect(def.children!["shout"]!.assigns).toEqual([{ output: "result", var: "result", path: ["loud"] }]);
    // Called, the canvas runs what its member output needs.
    expect(def.sequence).toEqual(["shout"]);
    const called = host();
    const result = await called.start({ "w.canvas": WIRED }, "w", false).engine.run({ inputs: { topic: "called" } });
    expect(result.outputs).toEqual({ loud: "CALLED" });
    // Opened, the field follows the node's output while the node still runs.
    const ECHO = {
      inputs: { text: { schema: { type: "string" } } },
      outputs: { result: { schema: { type: "string" }, binding: ".inputs.text" } },
      sequence: [],
      transitions: [{ when: "on_user_event('done')", to: "terminate.success" }],
    };
    const live: JsonCanvas = { ...WIRED, nodes: WIRED.nodes!.map((n) => (n.id === "shout" ? { ...n, text: fence("hw", ECHO) } : n)) };
    const h = host();
    const { engine } = h.start({ "w.canvas": live }, "w");
    const stop = begin(engine, { topic: "early" });
    await settled();
    h.run("shout");
    await settled();
    expect(h.users.listening("done:")).toBe(true);
    expect(engine.vars("/")!.read("result")).toEqual({ loud: "early", kept: "untouched" });
    await stop();
  });

  it("refuses an output inside an input group, and an input inside an output group — two writers — naming the node", () => {
    const mixed = (group: "input" | "output", member: "input" | "output"): JsonCanvas => ({
      nodes: [
        { id: "g", type: "group", role: group, ...box(0) },
        { id: "mid", type: "group", role: "variable", x: 5, y: 5, width: 900, height: 300 },
        { id: "m", type: "text", role: member, text: "", ...inside(0, 0) },
      ],
    });
    expect(() => canvasStates(mixed("input", "output"), "c")).toThrow(/node 'm' has role "output" inside the group 'g', whose role is "input".*two writers/);
    expect(() => canvasStates(mixed("output", "input"), "c")).toThrow(/node 'm' has role "input" inside the group 'g', whose role is "output".*two writers/);
    // The same role is redundant, and allowed: both are in the signature, and the field is the group's.
    const inputs = canvasStates(mixed("input", "input"), "c").c!;
    expect(Object.keys(inputs.inputs!).sort()).toEqual(["g", "m"]);
    expect(inputs.vars!["g"]).toMatchObject({ default: ".inputs.g" });
    expect(inputs.vars!["g"]).not.toHaveProperty("boundFields");
    const outputs = canvasStates(mixed("output", "output"), "c").c!;
    expect(outputs.outputs).toMatchObject({ g: { binding: ".vars.g" }, m: { binding: ".vars.g.mid.m" } });
  });

  it("refuses two nodes giving one input or output its name, across groups and members, naming both", () => {
    const clash: JsonCanvas = {
      nodes: [
        { id: "top", type: "text", role: "input", name: "topic", text: "", x: 0, y: 2000, width: 10, height: 10 },
        { id: "g", type: "group", role: "variable", ...box(0) },
        { id: "m", type: "text", role: "input", name: "topic", text: "", ...inside(0, 0) },
      ],
    };
    expect(() => canvasStates(clash, "c")).toThrow(/nodes 'top' and 'm' are both the input 'topic'/);
    const outputs: JsonCanvas = {
      nodes: [
        { id: "a", type: "group", role: "variable", ...box(0) },
        { id: "a1", type: "text", role: "output", name: "done", text: "", ...inside(0, 0) },
        { id: "b", type: "group", role: "variable", ...box(2000) },
        { id: "b1", type: "text", role: "output", name: "done", text: "", ...inside(2000, 0) },
      ],
    };
    expect(() => canvasStates(outputs, "c")).toThrow(/nodes 'a1' and 'b1' are both the output 'done'/);
    // An input and an output may share a name, as any state's may.
    expect(() => canvasStates({ nodes: [outputs.nodes![0]!, { ...outputs.nodes![1]!, role: "input" }, outputs.nodes![2]!, outputs.nodes![3]!] }, "c")).not.toThrow();
  });

  describe("on a backed canvas", () => {
    /** A workflow with an input, a root variable, and an output it computes from the input. */
    const W: StateDef = {
      inputs: { topic: { schema: { type: "string" }, default: "w's default" } },
      vars: { draft: { schema: { type: "object" }, default: {} } },
      outputs: { answer: { schema: { type: "string" }, binding: ".children.step.output.result" } },
      children: { step: { state: "./step", inputs: { text: ".inputs.topic" } } },
    } as unknown as StateDef;
    const panel = (members: Array<{ id: string; role: "input" | "output" | "variable"; name?: string; text?: string }>, groupName = "panel"): JsonCanvas => ({
      workflow: "w.json",
      nodes: [{ id: "g", type: "group", role: "variable", name: groupName, ...box(0) }, ...members.map((m, i) => ({ type: "text" as const, text: "", ...m, ...inside(0, i) }))],
    });
    const PANEL = panel([
      { id: "topic", role: "input" },
      { id: "answer", role: "output", text: "not yet" },
      { id: "note", role: "variable", text: "mine" },
    ]);
    const stateOf = (ref: string) => (ref === "w" ? W : undefined);

    it("binds a member input and output to the workflow's of their names, read-only fields of a group of the canvas's own", () => {
      const states = canvasStates(PANEL, "b", { mode: "opened", stateOf });
      expect(states["b"]!.children!["workflow"]!.attach).toEqual({
        state: "b/$canvas",
        inputs: { topic: ".inputs.topic" },
        assigns: [{ output: "answer", var: "panel", path: ["answer"] }],
      });
      const board = states["b/$canvas"]!;
      expect(board.inputs).toEqual({ topic: { schema: { type: "string" }, optional: true } });
      expect(board.vars!["panel"]).toMatchObject({ boundFields: [{ path: ["topic"], binding: ".inputs.topic" }] });
      expect((board.operation as { args: { variables: Record<string, unknown> } }).args.variables["panel"]).toMatchObject({ owner: "canvas", readOnlyFields: [["topic"], ["answer"]] });
    });

    it("opened: fills the fields as the workflow has them, and refuses a person's change to them", async () => {
      const h = host();
      const { engine } = h.start({ "w.json": W, "w/step.json": SHOUT, "b.canvas": PANEL }, "b");
      const stop = begin(engine, { topic: "given" });
      await settled();
      const vars = engine.vars("workflow/$attached")!;
      expect(vars.read("panel")).toEqual({ topic: "given", answer: "GIVEN", note: "mine" });
      expect(await h.hub.assignVariable("d1", "panel", { topic: "changed", answer: "GIVEN", note: "mine" })).toEqual({ error: expect.stringMatching(/'panel.topic' is the workflow's input or output/) });
      expect(await h.hub.assignVariable("d1", "panel", { topic: "given", answer: "GIVEN", note: "edited" })).toMatchObject({ key: "panel#workflow/$attached" });
      expect(vars.read("panel")).toEqual({ topic: "given", answer: "GIVEN", note: "edited" });
      await stop();
    });

    it("refuses a member the workflow does not have of its kind, an input into the workflow's own variable, and an edge into such a field", () => {
      expect(() => canvasStates(panel([{ id: "answer", role: "input" }]), "b", { stateOf })).toThrow(/node 'answer' has role "input", and the workflow 'w.json' has no input 'answer'/);
      expect(() => canvasStates(panel([{ id: "topic", role: "output" }]), "b", { stateOf })).toThrow(/no output 'topic'/);
      expect(() => canvasStates(panel([{ id: "topic", role: "input" }], "draft"), "b", { stateOf })).toThrow(/node 'topic' has role "input" inside the group 'g', which is the workflow's variable 'draft'/);
      // An output into the workflow's own variable is handed to its field, as to any.
      expect(canvasStates(panel([{ id: "answer", role: "output" }], "draft"), "b", { mode: "opened", stateOf })["b"]!.children!["workflow"]!.attach!.assigns).toEqual([{ output: "answer", var: "draft", path: ["answer"] }]);
      const writes: JsonCanvas = { ...PANEL, nodes: [...PANEL.nodes!, { id: "shout", type: "text", text: fence("hw", SHOUT), x: 0, y: 2000, width: 10, height: 10 }], edges: [{ id: "into", fromNode: "shout", toNode: "topic" }] };
      expect(() => canvasStates(writes, "b", { stateOf })).toThrow(/edge 'into': 'panel.topic' is the workflow's input, which nothing on the canvas assigns/);
    });
  });
});

// --- drawings, slots, $var arguments ---------------------------------------------------------------------

describe("where a drawing goes (SPEC §8.4)", () => {
  it("keeps a state's drawing config — slot among it — as written", () => {
    const { load } = host();
    const bundle = load({ main: { present: { slot: "review", title: "T" }, outputs: { r: { schema: {}, binding: "'x'" } } } }, "main");
    expect(bundle.states["main"]!.present).toEqual({ slot: "review", title: "T" });
  });

  it("reads `slot` on any node as a key the board reads, binding nothing", () => {
    const doc = board({ nodes: [{ id: "panel", type: "text", text: "", slot: "review", ...at }] });
    const withSlot = canvasStates(doc, "b", { mode: "opened" }).b!;
    const without = canvasStates(board(), "b", { mode: "opened" }).b!;
    const sansDocument = (def: StateDef) => ({ ...def, vars: { ...def.vars, canvas: undefined } });
    expect(sansDocument(withSlot)).toEqual(sansDocument(without));
  });
});

describe("render_canvas", () => {
  it("takes the canvas as a variable and its variables by name, and returns nothing", () => {
    expect(RENDER_CANVAS).toBe("render_canvas");
    expect(Object.keys(RENDER_CANVAS_SIGNATURE.input)).toEqual(["canvas", "variables"]);
    expect(RENDER_CANVAS_SIGNATURE.output.schema).toEqual({ type: "null" });
  });
});

describe("validating assigns", () => {
  it("refuses an output assigned to a variable whose type it does not fit", () => {
    const { load } = host();
    const bundle = load(
      {
        main: { vars: { n: { schema: { type: "integer" }, default: 0 } }, children: { s: { state: "./s", inputs: { text: "'x'" }, assigns: [{ output: "result", var: "n" }] } } },
        "main/s": SHOUT,
      },
      "main",
    );
    const report = validateBundle(bundle);
    expect(report.errors.map((e) => e.message)).toEqual(expect.arrayContaining([expect.stringMatching(/output 'result' of 's' is assigned to 'n'/)]));
  });
});

describe("loading from a folder", () => {
  it("loads a canvas, and leaves its file as it was", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-canvas-"));
    try {
      writeFileSync(join(dir, "plan.canvas"), JSON.stringify(board()));
      const { registry } = host();
      const bundle = await loadBundleFromDir(dir, "plan", { functions: registry.functions });
      expect(Object.keys(bundle.states).sort()).toEqual(["plan", "plan/shout"]);
      expect(readFileSync(join(dir, "plan.canvas"), "utf8")).toBe(JSON.stringify(board()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles an hw-ts node as the script it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-canvas-ts-"));
    try {
      const source = `export default async function (text: string): Promise<{ result: string }> {\n  return { result: text + "!" };\n}`;
      const doc: JsonCanvas = {
        nodes: [
          { id: "idea", type: "text", name: "idea", role: "variable", text: "x", ...at },
          { id: "bang", type: "text", text: fence("hw-ts", source), ...at },
        ],
        edges: [{ id: "e", fromNode: "idea", toNode: "bang" }],
      };
      writeFileSync(join(dir, "b.canvas"), JSON.stringify(doc));
      const bundle = await loadBundleFromDir(dir, "b", { openCanvas: true });
      expect(bundle.states["b/bang"]).toMatchObject({ inputs: { text: { schema: { type: "string" } } } });
      expect(bundle.states["b"]!.children!["bang"]).toMatchObject({ state: "b/bang", async: true, encloses: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("$var arguments", () => {
  const NOTE_SIGNATURE = { input: { text: { kind: "json", index: 0, schema: { type: "string" } } }, output: { name: "output", kind: "json", schema: { type: "null" } } } as const;

  /** A state that declares `note`, draws `show_note({ text: { $var: "note" } })`, and waits for `done`. */
  const NOTE = {
    vars: { note: { schema: { type: "string" }, default: "hello" } },
    outputs: { note: { schema: {}, binding: ".vars.note" } },
    operation: { kind: "function", function: "show_note", args: { text: { $var: "note" } } },
    sequence: [],
    transitions: [{ when: "on_user_event('done')", to: "terminate.success" }],
  };

  function noteHost() {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    let engineRef: WorkflowEngine | undefined;
    h.hub.draw(h.registry, "show_note", undefined, { varsOf: (id) => engineRef?.varsOf(id), vars: (a) => engineRef?.vars(a) });
    const entry = h.registry.functions.get("show_note")!;
    if (entry.kind === "host") entry.signature = NOTE_SIGNATURE as unknown as Signature<InlineFamily>;
    const started = h.start({ main: NOTE }, "main");
    engineRef = started.engine;
    return { ...h, ...started, drawn };
  }

  it("refuses at load a variable nothing in scope declares", () => {
    const { load } = host();
    const bad = { ...NOTE, operation: { ...NOTE.operation, args: { text: { $var: "ghost" } } } };
    expect(() => load({ main: bad }, "main")).toThrow(WorkflowLoadError);
    expect(() => load({ main: bad }, "main")).toThrow(/ghost/);
  });

  it("passes the variable's current value as the prop, and draws again when it changes", async () => {
    const h = noteHost();
    const stop = begin(h.engine);
    await settled();
    expect(h.drawn).toHaveLength(1);
    expect(h.drawn[0]).toMatchObject({ component: "show_note", props: { text: "hello" }, live: true, vars: { text: { name: "note", key: "note#/" } } });
    expect(h.drawn[0]!.props).not.toHaveProperty("$vars");
    await h.engine.vars("/")!.write("note", "changed elsewhere", "someone");
    expect(h.drawn.at(-1)!.props).toEqual({ text: "changed elsewhere" });
    await stop();
  });

  it("assigns through the drawing, by the ui, and refuses a value the schema does not take", async () => {
    const h = noteHost();
    const stop = begin(h.engine);
    await settled();
    expect(await h.hub.assign("d1", "text", "from the window")).toMatchObject({ key: "note#/" });
    expect(h.engine.vars("/")!.read("note")).toBe("from the window");
    expect(h.ofType("var.written").map((e) => e.by)).toEqual(["ui"]);
    expect(h.drawn.at(-1)!.props).toEqual({ text: "from the window" });
    expect(await h.hub.assign("d1", "text", 42)).toEqual({ error: expect.stringMatching(/schema/) });
    expect(await h.hub.assign("d1", "other", "x")).toEqual({ error: expect.stringMatching(/not a variable/) });
    await stop();
  });

  it("stays bound while the declaring instance lives, and is read-only after", async () => {
    const h = noteHost();
    const run = h.engine.run({ inputs: {} });
    await settled();
    h.users.send("done:");
    expect((await run).outputs).toEqual({ note: "hello" });
    await settled();
    expect(h.drawn.at(-1)).toMatchObject({ live: false, props: { text: "hello" } });
    expect(await h.hub.assign("d1", "text", "too late")).toEqual({ error: expect.stringMatching(/read-only/) });
  });
});
