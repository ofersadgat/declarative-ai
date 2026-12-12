/**
 * `.tsx` workflow scripts (SCRIPTS.md §19): JSX, drawn from the run.
 *
 * What is under test is what a `.tsx` script's JSX IS to a run. A component the script declares is
 * the window's — frozen with the script, never run in the engine, and refused any call of the run's.
 * `renderUI(<…/>)` draws an element where it is called, at once: the element is a description the
 * engine evaluates in the script's scope, journals, and evaluates AGAIN whenever a variable it read
 * changes — so it may make no call either. A function prop the script declares is a HANDLER: it runs
 * in the engine, in the scope it closes over, entered by a rule on the script's root when the
 * component calls it — one segment when it makes no call, a machine whose calls are journaled (and
 * resumed) when it does. `untilClosed()` keeps a script that only draws and reacts alive until the
 * person closes the drawing.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { hostFunction, MapSessionStore, withRecord, withSessionPosition, type ExecServices, type FunctionInputs, type InlineFamily, type JsonValue, type ResolvedValue, type Signature } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { canvasStates, canvasScriptCompiler, type JsonCanvas } from "../src/canvas.js";
import { WorkflowEngine } from "../src/engine.js";
import type { StateDef } from "../src/format.js";
import { InteractionHub, type HubDrawing } from "../src/interaction.js";
import type { LoadedInstance, LoadedOperation } from "../src/load.js";
import { loadBundle, loadBundleFromDir } from "../src/loader.js";
import { InMemoryPersistence, type EngineEvent, type WorkflowMetrics } from "../src/ports.js";
import { compileScript, segmentPath } from "../src/scriptCompile.js";
import { drawingsOf, jsx, UI_HANDLER_EVENT, type UiElement } from "../src/uiElement.js";
import { heapImageOf } from "../src/vars.js";
import { FakePromptExecutor, newRegistry, ok, promptOf } from "./fakes.js";

const ROOT = "/wf";

type Model = (prompt: string) => JsonValue | Promise<JsonValue>;

const ON_USER_EVENT_SIGNATURE = {
  input: { type: { kind: "text", index: 0 }, options: { kind: "json", index: 1, optional: true } },
  output: { name: "value", kind: "json" },
} as const;

/**
 * The user's events as a host delivers them: a listening `on_user_event` waits on `type:handler`, and
 * an event nobody is listening for yet is QUEUED — a handler still running when the person clicks
 * again is not armed, and the click waits for it.
 */
class UserEvents {
  private readonly waiting = new Map<string, Array<(value: JsonValue) => void>>();
  private readonly queued = new Map<string, JsonValue[]>();
  wait(key: string, signal?: AbortSignal): Promise<{ value: ResolvedValue } | { error: string }> {
    const queue = this.queued.get(key);
    if (queue !== undefined && queue.length > 0) return Promise.resolve({ value: queue.shift() as ResolvedValue });
    return new Promise((resolve) => {
      const list = this.waiting.get(key) ?? [];
      const settle = (value: JsonValue): void => resolve({ value: value as ResolvedValue });
      list.push(settle);
      this.waiting.set(key, list);
      signal?.addEventListener("abort", () => {
        const at = list.indexOf(settle);
        if (at >= 0) list.splice(at, 1);
        resolve({ error: "canceled" });
      });
    });
  }
  send(key: string, value: JsonValue): void {
    const list = this.waiting.get(key) ?? [];
    const settle = list.shift();
    if (settle !== undefined) settle(value);
    else this.queued.set(key, [...(this.queued.get(key) ?? []), value]);
  }
}

async function compiled(source: string, file = `${ROOT}/s.tsx`) {
  const vfs = { read: (p: string) => (p === file ? source : undefined), list: () => [] };
  return { compiled: await compileScript({ file, stateId: "s", vfs, requirePath: [ROOT] }), vfs };
}

/** A run of a `.tsx` script with a hub drawing it, the user's events, and a model. */
async function runner(source: string, model: Model, functions: Record<string, (inputs: Record<string, unknown>) => JsonValue> = {}) {
  const { compiled: script, vfs } = await compiled(source);
  const users = new UserEvents();
  const registry = newRegistry();
  registry.functions.set(
    "on_user_event",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs, ctx: { abortSignal?: AbortSignal }) => {
        const opts = (inputs.options ?? {}) as { handler?: string };
        return users.wait(`${String(inputs.type)}:${opts.handler ?? ""}`, ctx.abortSignal) as never;
      },
      { interactive: false, readOnly: true, memoizable: false, deferred: true, listens: true },
      { signature: ON_USER_EVENT_SIGNATURE as unknown as Signature<InlineFamily> },
    ),
  );
  for (const [name, fn] of Object.entries(functions)) {
    registry.functions.set(name, hostFunction(async (inputs: Record<string, unknown>) => ok(fn(inputs)) as never, { interactive: true, readOnly: true, memoizable: false }));
  }
  const fake = new FakePromptExecutor(async (call) => ok(await model(promptOf(call))));
  const sessions = new MapSessionStore();
  const persistence = new InMemoryPersistence();
  const drawn: HubDrawing[] = [];
  let engine!: WorkflowEngine;
  const hub = new InteractionHub({
    source: { varsOf: (id) => engine.varsOf(id), vars: (a) => engine.vars(a), closeDrawing: (id) => engine.closeDrawing(id) },
    onUserEvent: (type, payload) => users.send(`${type}:${(payload as { handler: string }).handler}`, payload),
    onDrawing: (d) => drawn.push(JSON.parse(JSON.stringify(d)) as HubDrawing),
  });
  engine = new WorkflowEngine({
    bundle: loadBundle(script.documents as Record<string, StateDef>, "s", { functions: registry.functions }),
    registry,
    prompt: withSessionPosition({ sessions }, withRecord({ records: sessions as never }, fake as never)) as never,
    sessions,
    validator: new SchemaValidator(),
    persistence,
    scripts: { vfs, requirePath: [ROOT] },
    onEvent: (e: EngineEvent) => hub.observe(e),
  } as never);
  const events = (): EngineEvent[] => persistence.events.map(({ event }) => event);
  return { engine, hub, drawn, script, calls: () => fake.calls.map((c) => promptOf(c)), events };
}

/** Wait until `test` holds — the run is asynchronous, and a drawing appears when its segment runs. */
async function until(test: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 2500; Date.now() < deadline; ) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const of = <T extends EngineEvent["type"]>(events: readonly EngineEvent[], type: T): Array<Extract<EngineEvent, { type: T }>> =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

/** The run as a host loads it from its journal, stopped after `events` — as scriptScopes.test.ts builds it. */
function loadedFrom(events: readonly EngineEvent[], model: (prompt: string) => JsonValue): LoadedInstance {
  type Node = LoadedInstance & { children: LoadedInstance[]; ops: LoadedOperation[]; single?: LoadedOperation; unansweredSet: Set<string> };
  const nodes = new Map<string, Node>();
  let root: Node | undefined;
  for (const event of events) {
    if (event.type === "instance.entered") {
      if (event.calledAt !== undefined) continue;
      const node: Node = { id: event.instanceId, stateId: event.stateId, inputs: event.inputs, live: true, children: [], ops: [], unansweredSet: new Set() };
      if (event.childKey !== undefined) node.childKey = event.childKey;
      const parent = event.parentInstanceId !== undefined ? nodes.get(event.parentInstanceId) : undefined;
      if (parent === undefined) root = node;
      else {
        parent.children = parent.children.filter((c) => c.childKey !== event.childKey);
        parent.children.push(node);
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

const rootElement = (drawing: { element?: JsonValue } | undefined): UiElement => drawing?.element as unknown as UiElement;

// --- compiling ----------------------------------------------------------------------------------------

describe("compiling a .tsx script (SCRIPTS.md §19)", () => {
  const SOURCE = `import { View } from "react-native";
function Notes({ notes, title }: { notes: string; title: string; onSave: (text: string) => void }) {
  return <View><b>{title}</b>{notes}</View>;
}
export default async function review(topic: string) {
  let notes = "";
  const d = renderUI(<Notes notes={notes} title={"About " + topic} onSave={async (text: string) => { notes = await llm<string>("improve " + text); }} />);
  await untilClosed(d);
  return notes;
}`;

  it("freezes its components as the window's module, never the engine's", async () => {
    const { compiled: script } = await compiled(SOURCE);
    expect(script.ui?.components).toEqual({ Notes: { props: { type: "object", properties: { notes: { type: "string" }, title: { type: "string" } }, required: ["notes", "title"] } } });
    expect(script.ui?.source).toContain(`import { View } from "react-native";`);
    expect(script.ui?.source).toContain("export function Notes(");
    expect(script.ui?.source).not.toContain("review");
    const root = script.documents["s"] as StateDef & { generated: { ui?: unknown } };
    expect(root.generated.ui).toEqual(script.ui);
    // In the engine a component is a NAME — the element the window draws — and react-native is not imported.
    const code = (root.operation as { script: { code: string } }).script.code;
    expect(code).toContain(`const Notes: any = "Notes";`);
    expect(code).toContain(`const View: any = "View";`);
    expect(code).not.toMatch(/from "react-native"/);
  });

  it("makes the element a function of the scope every segment carries, and the drawing call a render", async () => {
    const { compiled: script } = await compiled(SOURCE);
    const root = script.documents["s"]!;
    const code = (root.operation as { script: { code: string } }).script.code;
    expect(code).toContain("export function $element_e0($scope: any, $c: any): any {");
    expect(code).toContain(`notes={$rt.varProp("notes", $scope.notes)}`);
    expect(code).toContain(`title={"About " + $scope.topic}`);
    expect(code).toContain(`onSave={$rt.handlerRef("onsave", {})}`);
    expect(code).toContain(`$rt.draw($element_e0, "e0", {}, "s")`);
    // What the element reads lives in the root's scope, whatever its liveness.
    expect(Object.keys(root.vars ?? {}).sort()).toEqual(["notes", "topic"]);
    // The segment file of a .tsx script is itself .tsx: its code holds JSX.
    expect(segmentPath(`${ROOT}/s.tsx`, code)).toMatch(/\.segment\.tsx$/);
  });

  it("compiles a handler to a machine on the root, entered by the user event", async () => {
    const { compiled: script } = await compiled(SOURCE);
    const root = script.documents["s"]!;
    expect(root.children?.["handler_onsave"]).toEqual({ state: "s/handler_onsave", async: true });
    expect(root.transitions).toContainEqual({
      name: "handler onsave",
      when: `on_user_event('${UI_HANDLER_EVENT}', { handler: 'onsave' })`,
      to: "handler_onsave",
      inputs: { _args: ".event.args", _bound: ".event.bound" },
    });
    // Its llm() is a cut like any other: a call state of its own, inside the handler's machine.
    expect(Object.keys(script.documents).sort()).toEqual(["s", "s/call_0", "s/handler_onsave", "s/handler_onsave/call_1"]);
  });

  it("draws an app's component by its name — imported from a package, used only as a tag", async () => {
    const { compiled: script } = await compiled(`import { Row, Button } from "@app/ui";
function Label({ text }: { text: string }) { return <b>{text}</b>; }
export default async function f() {
  const d = renderUI(<Row gap={8}><Label text="hi" /><Button title="ok" /></Row>);
  await untilClosed(d);
}`);
    const code = (script.documents["s"]!.operation as { script: { code: string } }).script.code;
    expect(code).toContain(`const Row: any = "Row";`);
    expect(code).not.toContain("@app/ui");
    // The window resolves Row and Button by name; the components' module imports only what they use.
    expect(script.ui?.source).not.toContain("@app/ui");
  });

  it("is discovered as a script in a workflow folder — a UI function's .tsx beside it is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-tsx-"));
    try {
      mkdirSync(join(dir, "ui"));
      writeFileSync(join(dir, "s.tsx"), SOURCE);
      writeFileSync(join(dir, "ui", "Card.tsx"), `export function Card({ text }: { text: string }) { return <div>{text}</div>; }\n`);
      const bundle = await loadBundleFromDir(dir, "s");
      expect(bundle.states["s"]).toBeDefined();
      expect(bundle.states["s/handler_onsave"]).toBeDefined();
      expect(Object.keys(bundle.states).some((id) => id.includes("Card"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const refuses = async (source: string, why: RegExp): Promise<void> => {
    await expect(compiled(source)).rejects.toThrow(why);
  };

  it("refuses a component that makes a call of the run's", async () => {
    await refuses(`function P({ x }: { x: string }) { const a = llm("hi"); return <b>{x}</b>; }
export default async function f() { renderUI(<P x="y" />); await untilClosed(); }`, /the component 'P' calls 'llm'/);
    await refuses(`function P({ x }: { x: string }) { return <b>{x}{now()}</b>; }
export default async function f() { renderUI(<P x="y" />); await untilClosed(); }`, /the component 'P' calls 'now'/);
    await refuses(`function P({ x }: { x: string }) { void agent("go"); return <b>{x}</b>; }
export default async function f() { renderUI(<P x="y" />); await untilClosed(); }`, /the component 'P' calls 'agent'/);
    await refuses(`import { lookup } from "$REGISTRY";
function P({ x }: { x: string }) { return <b>{lookup({ x })}</b>; }
export default async function f() { renderUI(<P x="y" />); await untilClosed(); }`, /the component 'P' calls 'lookup'/);
  });

  it("refuses a component that reads the script's variables, or is declared inside its code", async () => {
    await refuses(`export default async function f() {
  let n = 1;
  renderUI(<b>{n}</b>);
  function Inner() { return <i>{n}</i>; }
  await untilClosed();
}`, /declare it at the top level/);
  });

  it("refuses an element expression that makes a call — it is evaluated again at every change", async () => {
    await refuses(`function P({ x }: { x: number }) { return <b>{x}</b>; }
export default async function f() { renderUI(<P x={random()} />); await untilClosed(); }`, /makes no call — 'random'/);
    await refuses(`function P({ x }: { x: string }) { return <b>{x}</b>; }
export default async function f() { renderUI(<P x={await llm("x")} />); await untilClosed(); }`, /makes no call — 'llm'/);
    await refuses(`function P({ x }: { x: string }) { return <b>{x}</b>; }
export default async function f() { renderUI(<P x={String(now())} />); await untilClosed(); }`, /makes no call — 'now'/);
  });

  it("refuses JSX that is no drawing, and a drawing made anywhere but the script's own code", async () => {
    await refuses(`export default async function f() { const el = <b>x</b>; renderUI(el); }`, /write it as renderUI's element/);
    await refuses(`export default async function f(xs: string[]) { xs.forEach((x) => renderUI(<b>{x}</b>)); await untilClosed(); }`, /draws from the script's own code/);
  });

  it("refuses a question's element that hands its component a function, or children", async () => {
    await refuses(`import { get_ui_submit_value } from "$REGISTRY";
function Ask({ q }: { q: string; onSubmit: (a: string) => void }) { return <b>{q}</b>; }
export default async function f() { return await get_ui_submit_value(<Ask q="x" onPick={() => 1} />); }`, /answers through its onSubmit/);
    await refuses(`import { get_ui_submit_value } from "$REGISTRY";
function Ask({ q }: { q: string; onSubmit: (a: string) => void }) { return <b>{q}</b>; }
export default async function f() { return await get_ui_submit_value(<Ask q="x"><i>more</i></Ask>); }`, /not as children/);
  });

  it("refuses JSX outside \"calls\" mode", async () => {
    await refuses(`export const meta = { compile: "phases" };
export default async function f() { renderUI(<b>x</b>); }`, /draws in "calls" mode only/);
  });
});

// --- the element runtime -----------------------------------------------------------------------------

describe("an element description", () => {
  it("names its component, and refuses a function prop the script did not declare", () => {
    expect(jsx("Panel", { a: 1, children: [jsx("b", { children: "x" })] })).toEqual({ $element: "Panel", props: { a: 1, children: [{ $element: "b", props: { children: "x" } }] } });
    expect(() => jsx("Panel", { onClick: () => 1 })).toThrow(/a function the script does not declare/);
  });
});

// --- running --------------------------------------------------------------------------------------------

describe("drawing from a run (SCRIPTS.md §19)", () => {
  it("draws where renderUI is called — at once, journaled — and lives until the person closes it", async () => {
    const r = await runner(
      `function Hello({ who }: { who: string }) { return <b>hello {who}</b>; }
export default async function f(who: string) {
  const d = renderUI(<Hello who={"dear " + who} />, { title: "Greeting" });
  await untilClosed(d);
  return "closed";
}`,
      () => "unused",
    );
    const running = r.engine.run({ inputs: { who: "Ann" } });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawn = of(r.events(), "ui.drawn");
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ elementId: "e0", element: { $element: "Hello", props: { who: "dear Ann" } }, present: { title: "Greeting" } });
    // Recorded at its site, so a replay of the segment draws nothing twice.
    expect(of(r.events(), "script.call.settled").some((e) => e.site.startsWith("ui.draw:e0") && e.value === drawn[0]!.drawingId)).toBe(true);
    // The run waits on the person; closing the drawing lets it end.
    await new Promise((res) => setTimeout(res, 20));
    expect(r.engine.openDrawings()).toHaveLength(1);
    expect(r.hub.close(drawn[0]!.drawingId)).toBe(true);
    const result = await running;
    expect(result.outcome).toBe("success");
    expect(of(r.events(), "ui.closed")).toEqual([expect.objectContaining({ drawingId: drawn[0]!.drawingId })]);
  });

  it("passes a renderUI config through untouched — a canvas slot among it (SPEC §8.4) — and the hub's drawing carries it, with the address that drew it", async () => {
    const r = await runner(
      `function Hello({ who }: { who: string }) { return <b>hello {who}</b>; }
export default async function f(who: string) {
  const d = renderUI(<Hello who={who} />, { slot: "review", title: "Greeting", anything: { kept: [1] } });
  await untilClosed(d);
  return "closed";
}`,
      () => "unused",
    );
    const running = r.engine.run({ inputs: { who: "Ann" } });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    expect(of(r.events(), "ui.drawn")[0]!.present).toEqual({ slot: "review", title: "Greeting", anything: { kept: [1] } });
    const drawing = r.hub.drawings()[0]!;
    expect(drawing.present).toEqual({ slot: "review", title: "Greeting", anything: { kept: [1] } });
    expect(drawing.address).toBe("/");
    r.hub.close(drawing.drawingId);
    expect((await running).outcome).toBe("success");
  });

  it("redraws with new props when a variable the element read changes", async () => {
    const r = await runner(
      `function Counter({ label }: { label: string }) { return <b>{label}</b>; }
export default async function f() {
  let n = 0;
  const d = renderUI(<Counter label={"n=" + n} />);
  n = await llm<number>("count");
  await untilClosed(d);
  return n;
}`,
      () => ({ value: 5 }),
    );
    const running = r.engine.run({ inputs: {} });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    const [redrawn] = of(r.events(), "ui.redrawn");
    expect(redrawn!.element).toEqual({ $element: "Counter", props: { label: "n=5" } });
    const kept = r.hub.drawings()[0]!;
    expect(rootElement(kept).props).toEqual({ label: "n=5" });
    r.hub.close(kept.drawingId);
    expect((await running).outputs).toEqual({ result: 5 });
  });

  it("passes a scoped variable as itself — the component assigns it through the drawing", async () => {
    const r = await runner(
      `function Editor({ text }: { text: string }) { return <textarea value={text} />; }
export default async function f() {
  let notes = "draft";
  const d = renderUI(<Editor text={notes} />);
  await untilClosed(d);
  return notes;
}`,
      () => "unused",
    );
    const running = r.engine.run({ inputs: {} });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawing = r.hub.drawings()[0]!;
    expect(rootElement(drawing).props).toEqual({ text: { $var: "notes", value: "draft" } });
    expect(Object.keys(drawing.vars)).toEqual(["notes"]);
    expect(await r.hub.assign(drawing.drawingId, "notes", "edited")).toMatchObject({ version: expect.any(Number) });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    expect(rootElement(r.hub.drawings()[0]).props).toEqual({ text: { $var: "notes", value: "edited" } });
    r.hub.close(drawing.drawingId);
    expect((await running).outputs).toEqual({ result: "edited" });
  });
});

describe("a handler (SCRIPTS.md §19)", () => {
  it("that makes no call runs as one segment, in the scope it closes over", async () => {
    const r = await runner(
      `function Counter({ n }: { n: number; onInc: (by: number) => void }) { return <b>{n}</b>; }
export default async function f() {
  let count = 0;
  const d = renderUI(<Counter n={count} onInc={(by: number) => { count = count + by; }} />);
  await untilClosed(d);
  return count;
}`,
      () => "unused",
    );
    const running = r.engine.run({ inputs: {} });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawing = r.hub.drawings()[0]!;
    expect(rootElement(drawing).props["onInc"]).toEqual({ $handler: "oninc" });
    expect(r.hub.handle(drawing.drawingId, "oninc", [2])).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    expect(rootElement(r.hub.drawings()[0]).props["n"]).toEqual({ $var: "count", value: 2 });
    expect(r.hub.handle(drawing.drawingId, "oninc", [3])).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 2, "the second redraw");
    // Each click: one instance of the handler, one segment, no call of its own.
    const handlers = of(r.events(), "instance.entered").filter((e) => e.stateId === "s/handler_oninc");
    expect(handlers).toHaveLength(2);
    for (const h of handlers) {
      expect(of(r.events(), "operation.completed").filter((e) => e.instanceId === h.instanceId)).toHaveLength(1);
      expect(of(r.events(), "instance.entered").filter((e) => e.parentInstanceId === h.instanceId)).toHaveLength(0);
    }
    // A handler the drawing does not name, and an argument with no wire form, are refused.
    expect(r.hub.handle(drawing.drawingId, "nope", [])).toMatchObject({ error: expect.stringMatching(/no handler 'nope'/) });
    expect(r.hub.handle(drawing.drawingId, "oninc", [() => 1])).toMatchObject({ error: expect.stringMatching(/no wire form/) });
    r.hub.close(drawing.drawingId);
    expect((await running).outputs).toEqual({ result: 5 });
  });

  it("that writes INSIDE a variable's object redraws: the compiler touched the object it wrote (SPEC §4.8)", async () => {
    const r = await runner(
      `function List({ items }: { items: string[]; onAdd: (text: string) => void }) { return <ul>{items.join(",")}</ul>; }
export default async function f() {
  const todo = { items: [] as string[], added: 0 };
  const d = renderUI(<List items={todo.items} onAdd={(text: string) => { todo.items.push(text); todo.added++; }} />);
  await untilClosed(d);
  return todo;
}`,
      () => "unused",
    );
    // The handler is compiled like the script: its writes touch the object written.
    expect([...Object.values(r.script.documents)].map((d) => JSON.stringify(d)).join("")).toMatch(/__wrote\(\(\$w\d+ = \$scope\.todo\.items\)\.push/);
    const running = r.engine.run({ inputs: {} });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawing = r.hub.drawings()[0]!;
    expect(r.hub.handle(drawing.drawingId, "onadd", ["milk"])).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    expect(rootElement(r.hub.drawings()[0]).props["items"]).toEqual(["milk"]);
    expect(r.hub.handle(drawing.drawingId, "onadd", ["eggs"])).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 2, "the second redraw");
    expect(rootElement(r.hub.drawings()[0]).props["items"]).toEqual(["milk", "eggs"]);
    r.hub.close(drawing.drawingId);
    expect((await running).outputs).toEqual({ items: ["milk", "eggs"], added: 2 });
  });

  it("hands back what it closed over that is no variable — an item of the list the element maps", async () => {
    const r = await runner(
      `function Row({ text }: { text: string; onRemove: () => void }) { return <li>{text}</li>; }
export default async function f() {
  let items = ["a", "b", "c"];
  const d = renderUI(<ul>{items.map((item) => <Row key={item} text={item} onRemove={() => { items = items.filter((x) => x !== item); }} />)}</ul>);
  await untilClosed(d);
  return items;
}`,
      () => "unused",
    );
    const running = r.engine.run({ inputs: {} });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawing = r.hub.drawings()[0]!;
    const rows = rootElement(drawing).props["children"] as UiElement[];
    expect(rows.map((row) => row.props["onRemove"])).toEqual([
      { $handler: "onremove", bound: { item: "a" } },
      { $handler: "onremove", bound: { item: "b" } },
      { $handler: "onremove", bound: { item: "c" } },
    ]);
    expect(r.hub.handle(drawing.drawingId, "onremove", [], { item: "b" })).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    expect((rootElement(r.hub.drawings()[0]).props["children"] as UiElement[]).map((row) => row.props["text"])).toEqual(["a", "c"]);
    r.hub.close(drawing.drawingId);
    expect((await running).outputs).toEqual({ result: ["a", "c"] });
  });

  const ASKING = `function Ask({ answer }: { answer: string; onAsk: (q: string) => void }) { return <b>{answer}</b>; }
export default async function f() {
  let answer = "";
  const d = renderUI(<Ask answer={answer} onAsk={async (q: string) => { answer = await llm<string>("ask " + q); }} />);
  await untilClosed(d);
  return answer;
}`;

  it("that makes a call is a machine: its call journaled, its assignment a redraw", async () => {
    const r = await runner(ASKING, (prompt) => `answer to ${prompt}`);
    const running = r.engine.run({ inputs: {} });
    await until(() => r.hub.drawings().length === 1, "the drawing");
    const drawing = r.hub.drawings()[0]!;
    expect(r.hub.handle(drawing.drawingId, "onask", ["why"])).toEqual({ ok: true });
    await until(() => of(r.events(), "ui.redrawn").length === 1, "the redraw");
    expect(r.calls()).toEqual(["ask why"]);
    expect(rootElement(r.hub.drawings()[0]).props["answer"]).toEqual({ $var: "answer", value: "answer to ask why" });
    const call = of(r.events(), "instance.entered").find((e) => e.stateId === "s/handler_onask/call_1");
    expect(call).toBeDefined();
    expect(of(r.events(), "operation.completed").some((e) => e.instanceId === call!.instanceId && e.op === "prompt")).toBe(true);
    r.hub.close(drawing.drawingId);
    expect((await running).outputs).toEqual({ result: "answer to ask why" });
  });

  it("that makes a call resumes after a crash: the drawing drawn again, the call asked once", async () => {
    // The first process asks the model and dies before it answers.
    let asked!: () => void;
    const askedYet = new Promise<void>((res) => (asked = res));
    const first = await runner(ASKING, async () => {
      asked();
      return new Promise<JsonValue>(() => {});
    });
    const abort = new AbortController();
    const running = first.engine.run({ inputs: {}, abortSignal: abort.signal });
    await until(() => first.hub.drawings().length === 1, "the drawing");
    const drawingId = first.hub.drawings()[0]!.drawingId;
    expect(first.hub.handle(drawingId, "onask", ["why"])).toEqual({ ok: true });
    await askedYet;
    const journal = [...first.events()];
    abort.abort();
    await running;

    // The second loads the run from what the first journaled.
    const model = (prompt: string): JsonValue => `answer to ${prompt}`;
    const second = await runner(ASKING, model);
    const drawings = drawingsOf(journal);
    expect(drawings.map((d) => d.drawingId)).toEqual([drawingId]);
    const resumed = second.engine.loadRun(loadedFrom(journal, model), { inputs: {}, heap: heapImageOf(journal), drawings });
    await until(() => of(second.events(), "ui.redrawn").length === 1, "the answer's redraw");
    expect(of(second.events(), "ui.drawn")).toEqual([expect.objectContaining({ drawingId, restored: true, element: { $element: "Ask", props: { answer: { $var: "answer", value: "" }, onAsk: { $handler: "onask" } } } })]);
    expect(second.calls()).toEqual(["ask why"]);
    expect(rootElement(second.hub.drawings()[0]).props["answer"]).toEqual({ $var: "answer", value: "answer to ask why" });
    expect(second.hub.close(drawingId)).toBe(true);
    const result = await resumed;
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ result: "answer to ask why" });
  });
});

describe("a question (SCRIPTS.md §19)", () => {
  it("asks get_ui_submit_value with the element's component and props — a call, evaluated once", async () => {
    const asked: unknown[] = [];
    const r = await runner(
      `import { get_ui_submit_value } from "$REGISTRY";
function Ask({ q }: { q: string; onSubmit: (answer: string) => void }) { return <b>{q}</b>; }
export default async function f(topic: string) {
  let q = "about " + topic;
  const answer = await get_ui_submit_value(<Ask q={q} />);
  q = "changed";
  return answer;
}`,
      () => "unused",
      { get_ui_submit_value: (inputs) => (asked.push(inputs), `yes: ${(inputs.props as { q: string }).q}`) },
    );
    const result = await r.engine.run({ inputs: { topic: "tides" } });
    expect(result.outputs).toEqual({ result: "yes: about tides" });
    expect(asked).toEqual([{ component: "Ask", props: { q: "about tides" } }]);
    // A question, not a drawing: nothing is drawn, and its answer is the call's, journaled at its state.
    expect(of(r.events(), "ui.drawn")).toEqual([]);
    expect(r.script.ui?.components).toHaveProperty("Ask");
  });
});

// --- canvas ---------------------------------------------------------------------------------------------

describe("an inline hw-tsx canvas node (SPEC §5.5)", () => {
  it("compiles as the .tsx script it is", async () => {
    const source = `function Shout({ text }: { text: string }) { return <b>{text}</b>; }
export default async function (text: string): Promise<{ result: string }> {
  const d = renderUI(<Shout text={text + "!"} />);
  await untilClosed(d);
  return { result: text + "!" };
}`;
    const doc: JsonCanvas = { nodes: [{ id: "shout", type: "text", text: "```hw-tsx\n" + source + "\n```", x: 0, y: 0, width: 200, height: 100 }] };
    const compileScript = await canvasScriptCompiler({ vfs: { read: () => undefined, list: () => [] }, requirePath: ["/c"] });
    const states = canvasStates(doc, "c", { compileScript, file: "/c/c.canvas" });
    const node = states["c/shout"] as StateDef & { generated: { ui?: { components: Record<string, unknown> } } };
    expect(node.generated.ui?.components).toHaveProperty("Shout");
    expect((node.operation as { script: { code: string; file: string } }).script.file).toBe("/c/c/shout.tsx");
    expect((node.operation as { script: { code: string } }).script.code).toContain(`$rt.draw($element_e0, "e0", {}, "c/shout")`);
  });
});
