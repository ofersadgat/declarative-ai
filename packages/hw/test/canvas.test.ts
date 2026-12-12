/**
 * A JSON Canvas file as a state (SPEC §5.5), `{ "$var" }` arguments (SPEC §8.3), and the
 * `render_canvas` contract (SPEC §8.4).
 *
 * What is under test is what a canvas IS to a run: its text nodes are variables that are parts of its
 * one `canvas` variable (stored once, in the file); its workflow nodes are children a person runs one
 * at a time, wired by its edges; and the drawing of it — or of any UI function handed variables — is
 * bound to those variables while the instance declaring them lives.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { hostFunction, type ExecServices, type FunctionInputs, type InlineFamily, type ResolvedValue, type Signature } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import {
  CANVAS_RUN_EVENT,
  CANVAS_VAR,
  canvasStates,
  canvasVarStore,
  inlineWorkflowOf,
  RENDER_CANVAS,
  RENDER_CANVAS_SIGNATURE,
  type JsonCanvas,
  type VfsWriter,
} from "../src/canvas.js";
import { WorkflowEngine } from "../src/engine.js";
import { InteractionHub, type HubDrawing } from "../src/interaction.js";
import { loadBundle, loadBundleFromDir, snapshotHash, WorkflowLoadError } from "../src/loader.js";
import { InMemoryPersistence, type EngineEvent, type WorkflowMetrics } from "../src/ports.js";
import type { VarStore } from "../src/vars.js";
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
  const hub = new InteractionHub({ ...(options.onDrawing !== undefined ? { onDrawing: options.onDrawing } : {}), nextDrawingId: () => "d1" });
  hub.draw(registry, RENDER_CANVAS, undefined, { varsOf: (id) => engineRef?.varsOf(id), vars: (a) => engineRef?.vars(a) });
  const start = (files: Record<string, unknown>, root: string, store?: VarStore) => {
    const bundle = loadBundle(files, root, { functions: registry.functions });
    const persistence = new InMemoryPersistence();
    const engine = new WorkflowEngine({
      bundle,
      registry,
      validator: new SchemaValidator(),
      persistence,
      onEvent: (event) => hub.observe(event),
      vars: store !== undefined ? { store } : {},
    });
    engineRef = engine;
    const events = (): EngineEvent[] => persistence.events.map(({ event }) => event);
    const ofType = <T extends EngineEvent["type"]>(type: T): Array<Extract<EngineEvent, { type: T }>> =>
      events().filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);
    return { engine, bundle, events, ofType };
  };
  return { users, registry, hub, calls, start, run: (node: string) => users.send(`${CANVAS_RUN_EVENT}:${node}`) };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 15; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const fence = (lang: string, body: unknown): string => "```" + lang + "\n" + (typeof body === "string" ? body : JSON.stringify(body, null, 2)) + "\n```";

const at = { x: 0, y: 0, width: 200, height: 100 };

/** An inline node that upper-cases its `text` input into `result`. */
const SHOUT = {
  inputs: { text: { schema: { type: "string" } } },
  outputs: { result: { schema: { type: "string" } } },
  operation: { kind: "function", function: "upper", args: { s: { $binding: ".inputs.text" } } },
};

/** idea → shout → out: a text node into an inline node, whose output is assigned to another text node. */
function board(extra: Partial<JsonCanvas> = {}): JsonCanvas {
  return {
    nodes: [
      { id: "idea", type: "text", text: "a canvas", ...at },
      { id: "shout", type: "text", text: fence("hw", SHOUT), ...at, x: 300 },
      { id: "out", type: "text", text: "", ...at, x: 600 },
      { id: "g", type: "group", label: "layout only", ...at },
      ...(extra.nodes ?? []),
    ],
    edges: [
      { id: "e1", fromNode: "idea", toNode: "shout", hw: { to: "text" } },
      { id: "e2", fromNode: "shout", toNode: "out", hw: { from: "result" } },
      { id: "drawn", fromNode: "idea", toNode: "out" },
      ...(extra.edges ?? []),
    ],
    ...(extra.hw !== undefined ? { hw: extra.hw } : {}),
  };
}

const textOf = (doc: unknown, id: string): unknown => (doc as JsonCanvas).nodes!.find((n) => n.id === id)!["text"];

describe("reading a canvas", () => {
  it("finds an inline workflow only in a text node that is one hw block", () => {
    expect(inlineWorkflowOf(fence("hw-yaml", "a: 1"))).toEqual({ lang: "hw-yaml", source: "a: 1" });
    expect(inlineWorkflowOf(fence("ts", "x"))).toBeUndefined();
    expect(inlineWorkflowOf(`intro\n${fence("hw", "{}")}`)).toBeUndefined();
    expect(inlineWorkflowOf(`${fence("hw", "{}")}\n${fence("hw", "{}")}`)).toBeUndefined();
  });

  it("is a state that declares `canvas`, a view per text node, a child per workflow node, and draws itself", () => {
    const states = canvasStates(board(), "board");
    expect(Object.keys(states).sort()).toEqual(["board", "board/shout"]);
    const def = states["board"]!;
    expect(def.vars![CANVAS_VAR]).toMatchObject({ fileValue: true });
    expect(def.vars!["idea"]).toEqual({ schema: { type: "string" }, view: { of: "canvas", path: ["nodes", { id: "idea" }, "text"] } });
    expect(def.vars!["out"]).toBeDefined();
    expect(def.vars!["shout"]).toBeUndefined();
    expect(def.operation).toEqual({ kind: "function", function: RENDER_CANVAS, args: { canvas: { $var: "canvas" } } });
    expect(def.sequence).toEqual([]);
    expect(def.children).toEqual({ shout: { state: "./shout", async: true, inputs: { text: ".vars.idea" }, assigns: [{ output: "result", var: "out", text: true }] } });
    expect(def.transitions).toEqual([{ name: "run shout", when: "on_user_event('canvas.run', { node: 'shout' })", to: "shout" }]);
    expect(states["board/shout"]).toEqual(SHOUT);
  });

  it("reads the file's own hw: label, description, inputs, outputs and vars — and nothing else", () => {
    const states = canvasStates(board({ hw: { label: "Board", vars: { count: { default: 0 } } } }), "board");
    expect(states["board"]).toMatchObject({ label: "Board", vars: { count: { default: 0 } } });
    expect(() => canvasStates(board({ hw: { sequence: ["x"] } as never }), "board")).toThrow(/hw\.sequence/);
    expect(() => canvasStates(board({ hw: { vars: { idea: {} } } }), "board")).toThrow(/already has a variable 'idea'/);
  });

  it("refuses an hw-ts or hw-tsx node with no compiler", () => {
    const tsx = { nodes: [{ id: "t", type: "text", text: fence("hw-tsx", "x"), ...at }] } as JsonCanvas;
    expect(() => canvasStates(tsx, "c")).toThrow(/an hw-tsx node needs a script compiler/);
    const ts = { nodes: [{ id: "t", type: "text", text: fence("hw-ts", "x"), ...at }] } as JsonCanvas;
    expect(() => canvasStates(ts, "c")).toThrow(/needs a script compiler/);
    expect(canvasStates(ts, "c", { compileScript: ({ stateId }) => ({ [stateId]: SHOUT as never }) })["c/t"]).toEqual(SHOUT);
  });

  it("refuses an edge binding what it cannot, and an input wired twice", () => {
    const twice = board({ edges: [{ id: "e3", fromNode: "out", toNode: "shout", hw: { to: "text" } }] });
    expect(() => canvasStates(twice, "board")).toThrow(/already wired by edge 'e1'/);
    const between = board({ edges: [{ id: "e3", fromNode: "idea", toNode: "out", hw: { to: "x" } }] });
    expect(() => canvasStates(between, "board")).toThrow(/does not join/);
  });

  it("loads as a state whose id is its path without the suffix", () => {
    const { registry } = host();
    const bundle = loadBundle({ "boards/plan.canvas": board() }, "boards/plan", { functions: registry.functions });
    expect(Object.keys(bundle.states).sort()).toEqual(["boards/plan", "boards/plan/shout"]);
  });

  it("leaves layout and the text itself out of the snapshot hash", () => {
    const { registry } = host();
    const hashOf = (doc: JsonCanvas) => snapshotHash(loadBundle({ "b.canvas": doc }, "b", { functions: registry.functions }));
    const moved = board();
    moved.nodes = moved.nodes!.map((n) => ({ ...n, x: n.x + 40, color: "3", ...(n.id === "idea" ? { text: "rewritten" } : {}) }));
    expect(hashOf(moved)).toBe(hashOf(board()));
    // What the canvas DOES is in it: a binding changed is a different run.
    const rewired = board();
    rewired.edges = rewired.edges!.filter((e) => e.id !== "e2");
    expect(hashOf(rewired)).not.toBe(hashOf(board()));
  });
});

describe("running a canvas", () => {
  it("runs nothing by itself, and draws itself with render_canvas over its `canvas` variable", async () => {
    const drawn: HubDrawing[] = [];
    const h = host({ onDrawing: (d) => drawn.push(structuredClone(d)) });
    const { engine } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    expect(h.calls).toEqual([]);
    expect(h.users.listening(`${CANVAS_RUN_EVENT}:shout`)).toBe(true);
    expect(drawn[0]).toMatchObject({ component: RENDER_CANVAS, live: true, vars: { canvas: { name: "canvas", address: "/" } } });
    expect(textOf(drawn[0]!.props["canvas"], "idea")).toBe("a canvas");
    await stop();
  });

  it("makes each text node a variable that IS its text in the document", async () => {
    const h = host();
    const { engine } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    const vars = engine.vars("/")!;
    expect(vars.read("idea")).toBe("a canvas");
    expect(await vars.write("idea", "edited", "ui")).toMatchObject({ key: "idea#/" });
    expect(textOf(vars.read("canvas"), "idea")).toBe("edited");
    // Assigning the part changed the whole: both moved on.
    expect(vars.binding("canvas")!.version).toBeGreaterThan(0);
    const ideaVersion = vars.binding("idea")!.version;
    // ... and the other way: the document rewritten is the variable rewritten.
    const doc = structuredClone(vars.read("canvas")) as JsonCanvas;
    doc.nodes!.find((n) => n.id === "idea")!["text"] = "from the drawing";
    await vars.write("canvas", doc, "ui");
    expect(vars.read("idea")).toBe("from the drawing");
    expect(vars.binding("idea")!.version).toBeGreaterThan(ideaVersion);
    expect(await vars.write("idea", 5, "ui")).toEqual({ error: expect.stringMatching(/schema/) });
    await stop();
  });

  it("runs a node when a person asks, its input bound by an edge, its output assigned to a text node", async () => {
    const h = host();
    const { engine, ofType } = h.start({ "b.canvas": board() }, "b");
    const stop = begin(engine);
    await settled();
    h.run("shout");
    await settled();
    expect(h.calls).toEqual(["a canvas"]);
    expect(engine.vars("/")!.read("out")).toBe("A CANVAS");
    expect(textOf(engine.vars("/")!.read("canvas"), "out")).toBe("A CANVAS");
    expect(ofType("var.written").find((e) => e.key === "out#/")?.by).toBe("shout");
    // Still listening: a node can be run again, reading the variable as it is now.
    await engine.vars("/")!.write("idea", "again", "ui");
    h.run("shout");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("AGAIN");
    await stop();
  });

  it("lets an inline node read the canvas's variables itself, and binds an input no edge wires through hw.inputs", async () => {
    const reads = { ...SHOUT, inputs: {}, operation: { ...SHOUT.operation, args: { s: { $binding: ".vars.idea" } } } };
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", text: "scoped", ...at },
        { id: "reader", type: "text", text: fence("hw", reads), ...at },
        { id: "unwired", type: "text", text: fence("hw", SHOUT), ...at, hw: { inputs: { text: ".vars.idea" } } },
        { id: "out", type: "text", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "reader", toNode: "out", hw: { from: "result" } },
        { id: "e2", fromNode: "unwired", toNode: "out", hw: { from: "result" } },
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

  it("mounts a file node as a state from elsewhere — a new scope chain, reached only through its inputs", async () => {
    const shoutFile = { ...SHOUT };
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", text: "outside", ...at },
        { id: "tool", type: "file", file: "tools/shout.json", ...at },
        { id: "out", type: "text", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "tool", hw: { to: "text" } },
        { id: "e2", fromNode: "tool", toNode: "out", hw: { from: "result" } },
      ],
    };
    const h = host();
    const { engine } = h.start({ "b.canvas": doc, "tools/shout.json": shoutFile }, "b");
    const stop = begin(engine);
    await settled();
    h.run("tool");
    await settled();
    expect(engine.vars("/")!.read("out")).toBe("OUTSIDE");
    await stop();
    // The file's state does not see the canvas's variables: a read of one is a load error.
    const reads = { ...SHOUT, inputs: {}, operation: { ...SHOUT.operation, args: { s: { $binding: ".vars.idea" } } } };
    expect(() => loadBundle({ "b.canvas": doc, "tools/shout.json": reads }, "b", { functions: h.registry.functions })).toThrow(/idea/);
  });

  it("refuses to run a node whose wired producer has never finished, naming it", async () => {
    const doc: JsonCanvas = {
      nodes: [
        { id: "idea", type: "text", text: "two steps", ...at },
        { id: "first", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "second", type: "text", text: fence("hw", SHOUT), ...at },
        { id: "out", type: "text", text: "", ...at },
      ],
      edges: [
        { id: "e1", fromNode: "idea", toNode: "first", hw: { to: "text" } },
        { id: "e2", fromNode: "first", toNode: "second", hw: { from: "result", to: "text" } },
        { id: "e3", fromNode: "second", toNode: "out", hw: { from: "result" } },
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
    // Still listening, and once the producer has finished the node runs on its output.
    h.run("first");
    await settled();
    h.run("second");
    await settled();
    expect(h.calls).toEqual(["two steps", "TWO STEPS"]);
    expect(engine.vars("/")!.read("out")).toBe("TWO STEPS");
    await stop();
  });
});

describe("the canvas kept in its file", () => {
  function memoryFs(files: Record<string, string>): VfsWriter & { files: Record<string, string> } {
    return { files, read: (p) => files[p], write: (p, text) => void (files[p] = text) };
  }

  it("is the `canvas` variable's storage: written on every change, read back on the next run, its versions alone journaled", async () => {
    const fs = memoryFs({ "b.canvas": JSON.stringify(board()) });
    const store = canvasVarStore(fs, "b.canvas");
    expect(store.keeps!("canvas")).toBe(true);
    expect(store.keeps!("idea")).toBe(false);
    const h = host();
    const { engine, ofType } = h.start({ "b.canvas": board() }, "b", store);
    const stop = begin(engine);
    await settled();
    await engine.vars("/")!.write("idea", "kept in the file", "ui");
    expect(fs.files["b.canvas"]).toContain('\t"nodes": [');
    expect(textOf(JSON.parse(fs.files["b.canvas"]!), "idea")).toBe("kept in the file");
    const declared = ofType("var.declared").find((e) => e.key === "canvas#/")!;
    expect(declared).not.toHaveProperty("initial");
    expect(ofType("var.declared").find((e) => e.key === "idea#/")).not.toHaveProperty("initial");
    await stop();

    // A new run of the same canvas starts from the file, not from the document it was loaded with.
    const again = host();
    const second = again.start({ "b.canvas": board() }, "b", store);
    const stopSecond = begin(second.engine);
    await settled();
    expect(second.engine.vars("/")!.read("idea")).toBe("kept in the file");
    await stopSecond();
  });

  it("loads a canvas from a folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-canvas-"));
    try {
      writeFileSync(join(dir, "plan.canvas"), JSON.stringify(board()));
      const { registry } = host();
      const bundle = await loadBundleFromDir(dir, "plan", { functions: registry.functions });
      expect(Object.keys(bundle.states).sort()).toEqual(["plan", "plan/shout"]);
      expect(readFileSync(join(dir, "plan.canvas"), "utf8")).toContain("a canvas");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an inline script node", () => {
  it("compiles an hw-ts node as the script it is, when the canvas is loaded from a folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-canvas-ts-"));
    try {
      const source = `export default async function (text: string): Promise<{ result: string }> {\n  return { result: text + "!" };\n}`;
      const doc: JsonCanvas = {
        nodes: [
          { id: "idea", type: "text", text: "x", ...at },
          { id: "bang", type: "text", text: fence("hw-ts", source), ...at },
        ],
        edges: [{ id: "e", fromNode: "idea", toNode: "bang", hw: { to: "text" } }],
      };
      writeFileSync(join(dir, "b.canvas"), JSON.stringify(doc));
      const bundle = await loadBundleFromDir(dir, "b");
      expect(bundle.states["b/bang"]).toMatchObject({ inputs: { text: { schema: { type: "string" } } } });
      expect(bundle.states["b"]!.children!["bang"]).toMatchObject({ state: "b/bang", async: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("render_canvas", () => {
  it("takes the canvas as a variable, and returns nothing", () => {
    expect(RENDER_CANVAS).toBe("render_canvas");
    expect(Object.keys(RENDER_CANVAS_SIGNATURE.input)).toEqual(["canvas"]);
    expect(RENDER_CANVAS_SIGNATURE.output.schema).toEqual({ type: "null" });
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
    const { registry } = host();
    const bad = { ...NOTE, operation: { ...NOTE.operation, args: { text: { $var: "ghost" } } } };
    expect(() => loadBundle({ main: bad }, "main", { functions: registry.functions })).toThrow(WorkflowLoadError);
    expect(() => loadBundle({ main: bad }, "main", { functions: registry.functions })).toThrow(/ghost/);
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

/** Start a run that keeps listening; the function returned ends it. */
function begin(engine: WorkflowEngine): () => Promise<void> {
  const controller = new AbortController();
  const run = engine.run({ inputs: {}, abortSignal: controller.signal });
  return async () => {
    controller.abort();
    await run.catch(() => undefined);
  };
}
