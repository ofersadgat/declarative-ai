/**
 * WRITE TRACKING (SPEC §4.8, SCRIPTS.md §8): a write inside a variable's object reaches the heap
 * because the code that made it says which OBJECT it wrote — the script compiler rewrites every write
 * it compiles to touch that object after it — and the heap serializes only what was touched, what was
 * assigned, and what became reachable. Code nobody compiled falls back to walking what it read.
 *
 * Every engine here VERIFIES (`./verifyTracking.js`): after each tracked flush it walks the whole heap
 * as a flush once did and throws on any write tracking missed — so a run that succeeds here is a run
 * whose every record and every `var.changed` tracking found by itself. A `.tsx` handler writing inside
 * a variable's object is pinned with the other handlers, in tsxScripts.test.ts.
 */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import * as ts from "typescript";
import { hostFunction, MapSessionStore, withRecord, withSessionPosition, type JsonValue, type ResolvedValue } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import type { StateDef } from "../src/format.js";
import type { LoadedInstance, LoadedOperation } from "../src/load.js";
import { loadBundle } from "../src/loader.js";
import { InMemoryPersistence, type EngineEvent } from "../src/ports.js";
import { compileScript, type CompiledScript } from "../src/scriptCompile.js";
import { heapImageOf, VarSpace, WriteTrackingError } from "../src/vars.js";
import { isForeignReceiver, isHeapObject, takeWriteTrackingMisses, touched } from "../src/writeTracking.js";
import { FakePromptExecutor, newRegistry, ok, promptOf } from "./fakes.js";

const ROOT = "/wf";

type Model = (prompt: string) => JsonValue;

async function compile(source: string, extra: Record<string, string> = {}): Promise<{ compiled: CompiledScript; vfs: { read: (p: string) => string | undefined; list: () => string[] } }> {
  const files: Record<string, string> = { [`${ROOT}/s.ts`]: source, ...extra };
  const vfs = { read: (p: string) => files[p], list: () => [] as string[] };
  return { compiled: await compileScript({ file: `${ROOT}/s.ts`, stateId: "s", vfs, requirePath: [ROOT] }), vfs };
}

/** Every segment module the script compiled to, by where it sits in the documents. */
function codeOf(compiled: CompiledScript): Map<string, string> {
  const out = new Map<string, string>();
  const find = (x: unknown, at: string): void => {
    if (x === null || typeof x !== "object") return;
    for (const [k, v] of Object.entries(x)) {
      if (k === "code" && typeof v === "string") out.set(at, v);
      else find(v, `${at}/${k}`);
    }
  };
  find(compiled.documents, "");
  return out;
}

const allCode = (compiled: CompiledScript): string => [...codeOf(compiled).values()].join("\n");

async function engineFor(source: string, model: Model, options: { extra?: Record<string, string>; functions?: Record<string, (inputs: Record<string, unknown>) => JsonValue> } = {}) {
  const { compiled, vfs } = await compile(source, options.extra);
  const fake = new FakePromptExecutor((call) => ok(model(promptOf(call))));
  const registry = newRegistry();
  for (const [name, fn] of Object.entries(options.functions ?? {})) {
    registry.functions.set(name, hostFunction(async (i: Record<string, unknown>) => ok(fn(i)) as never, { interactive: false, readOnly: true, memoizable: false }));
  }
  const sessions = new MapSessionStore();
  const persistence = new InMemoryPersistence();
  const engine = new WorkflowEngine({
    bundle: loadBundle(compiled.documents as Record<string, StateDef>, "s", { functions: registry.functions }),
    registry,
    prompt: withSessionPosition({ sessions }, withRecord({ records: sessions as never }, fake as never)) as never,
    sessions,
    validator: new SchemaValidator(),
    persistence,
    scripts: { vfs, requirePath: [ROOT] },
  } as never);
  const events = (): EngineEvent[] => persistence.events.map(({ event }) => event);
  return { engine, compiled, events, calls: () => fake.calls.map((c) => promptOf(c)) };
}

const echo: Model = (prompt) => prompt;

/** The `var.changed` events, as the variable's NAME and the version it reached — in journal order. */
function changes(events: readonly EngineEvent[]): Array<[string, number]> {
  return events.filter((e): e is Extract<EngineEvent, { type: "var.changed" }> => e.type === "var.changed").map((e) => [e.key.split("#")[0]!, e.version]);
}

/** How many times each variable was told it changed. */
function changedCount(events: readonly EngineEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name] of changes(events)) out[name] = (out[name] ?? 0) + 1;
  return out;
}

/** Run `source` and expect it to succeed, its every write found by tracking alone. */
async function runs(source: string, inputs: Record<string, JsonValue> = {}, options: Parameters<typeof engineFor>[2] & { model?: Model } = {}) {
  const r = await engineFor(source, options.model ?? echo, options);
  const result = await r.engine.run({ inputs });
  expect(result.failure?.reason, "the run failed").toBeUndefined();
  expect(result.outcome).toBe("success");
  expect(takeWriteTrackingMisses()).toEqual([]);
  return { ...r, result };
}

// --- the rewrite --------------------------------------------------------------------------------------

describe("the compiler's rewrite of a write", () => {
  it("touches the object written by every member write — assignment, compound, logical, ++/--, delete, destructuring, a loop's target", async () => {
    const { compiled } = await compile(`export default async function f(k: string) {
  const o: Record<string, any> = { n: 1, s: "", m: 0, list: [] as number[] };
  await llm("cut");
  o.n = 2;
  o[k] = 3;
  o.n += 4;
  o.m ??= 5;
  o.s ||= "x";
  o.n &&= 6;
  o.n++;
  --o.m;
  delete o.gone;
  [o.a, o.b] = [1, 2];
  ({ x: o.x } = { x: 9 });
  for (o.i of [1, 2]) {}
  return o;
}`);
    const code = allCode(compiled);
    expect(code).toContain(`$rt.__wrote(($w1 = $scope.o).n = 2, $w1)`);
    expect(code).toContain(`$rt.__wrote(($w2 = $scope.o)[$scope.k] = 3, $w2)`);
    expect(code).toContain(`$rt.__wrote(($w3 = $scope.o).n += 4, $w3)`);
    expect(code).toContain(`$rt.__wrote(($w4 = $scope.o).m ??= 5, $w4)`);
    expect(code).toContain(`$rt.__wrote(($w5 = $scope.o).s ||= "x", $w5)`);
    expect(code).toContain(`$rt.__wrote(($w6 = $scope.o).n &&= 6, $w6)`);
    expect(code).toContain(`$rt.__wrote(($w7 = $scope.o).n++, $w7)`);
    expect(code).toContain(`$rt.__wrote(--($w8 = $scope.o).m, $w8)`);
    expect(code).toContain(`$rt.__wrote(delete ($w9 = $scope.o).gone, $w9)`);
    expect(code).toContain(`$rt.__wrote([$rt.__wrote($w10 = $scope.o, $w10).a, $rt.__wrote($w11 = $scope.o, $w11).b] = [1, 2], $w10, $w11)`);
    expect(code).toContain(`$rt.__wrote({ x: $rt.__wrote($w12 = $scope.o, $w12).x } = { x: 9 }, $w12)`);
    expect(code).toMatch(/for \(\$rt\.__wrote\(\$w13 = \$scope\.o, \$w13\)\.i of \[1, 2\]\) \{\s*\$rt\.__wrote\(void 0, \$w13\);/);
    expect(code).toMatch(/var \$w1: any, \$w2: any/);
    expect(code).toContain("export const $tracksWrites = true;");
  });

  it("touches the receiver of a method that writes it, and the target of a builtin that writes its argument", async () => {
    const { compiled } = await compile(`export default async function f() {
  const xs: number[] = [3, 1, 2];
  const m = new Map<string, number>();
  const s = new Set<string>();
  const d = new Date(0);
  const o: Record<string, number> = {};
  await llm("cut");
  xs.push(4); xs.sort(); xs.splice(0, 1); xs.reverse(); xs.fill(0, 1); xs.copyWithin(0, 1); xs.pop(); xs.shift(); xs.unshift(1);
  m.set("a", 1); m.delete("a"); m.clear();
  s.add("a"); s.delete("a"); s.clear();
  d.setFullYear(2001);
  Object.assign(o, { a: 1 });
  Object.defineProperty(o, "b", { value: 2, enumerable: true });
  Reflect.set(o, "c", 3);
  const n = xs.map((x) => x + 1).filter((x) => x > 1).length + JSON.stringify(o).length + Math.max(...xs);
  return { xs, m: [...m], s: [...s], d: d.toISOString(), o, n };
}`);
    const code = allCode(compiled);
    for (const call of ["push(4)", "sort()", "splice(0, 1)", "reverse()", "fill(0, 1)", "copyWithin(0, 1)", "pop()", "shift()", "unshift(1)"]) {
      expect(code).toMatch(new RegExp(`\\$rt\\.__wrote\\(\\(\\$w\\d+ = \\$scope\\.xs\\)\\.${call.replace(/[()]/g, "\\$&")}, \\$w\\d+\\)`));
    }
    for (const call of [`set("a", 1)`, `delete("a")`, "clear()"]) expect(code).toContain(`= $scope.m).${call}, $w`);
    for (const call of [`add("a")`, `delete("a")`, "clear()"]) expect(code).toContain(`= $scope.s).${call}, $w`);
    expect(code).toContain(`= $scope.d).setFullYear(2001), $w`);
    expect(code).toMatch(/\$rt\.__wrote\(Object\.assign\(\(\$w\d+ = \$scope\.o\), \{ a: 1 \}\), \$w\d+\)/);
    expect(code).toMatch(/\$rt\.__wrote\(Object\.defineProperty\(\(\$w\d+ = \$scope\.o\), "b"/);
    expect(code).toMatch(/\$rt\.__wrote\(Reflect\.set\(\(\$w\d+ = \$scope\.o\), "c", 3\), \$w\d+\)/);
    // What writes nothing is left as it is written.
    expect(code).toContain(`$scope.xs.map((x) => x + 1).filter((x) => x > 1).length + JSON.stringify($scope.o).length + Math.max(...$scope.xs)`);
  });

  it("hands code nobody compiled what it is given, and leaves a call of the script's own functions alone", async () => {
    const { compiled } = await compile(
      `import { mark, Box } from "./lib";
import * as lib from "./lib";
function own(o: { n: number }) { o.n++; }
export default async function f(args: number[]) {
  const o = { n: 0 };
  await llm("cut");
  own(o);
  mark(o, ...args);
  lib.mark(o);
  new Box(o);
  [o].forEach(mark);
  return o;
}`,
      { [`${ROOT}/lib.ts`]: `export function mark(o: any, ..._rest: number[]) { o.marked = true; }\nexport class Box { constructor(readonly o: any) { o.boxed = true; } }` },
    );
    const code = allCode(compiled);
    expect(code).toContain(`own($scope.o);`);
    expect(code).toContain(`mark($rt.__handed($scope.o), ...$rt.__handedAll($scope.args))`);
    expect(code).toContain(`lib.mark($rt.__handed($scope.o))`);
    expect(code).toContain(`new Box($rt.__handed($scope.o))`);
    expect(code).toContain(`$rt.__handed([$scope.o]).forEach($rt.__handed(mark))`);
    // `own`'s body is rewritten where it is declared.
    expect(code).toMatch(/function own\(o: \{\s*n: number;\s*\}\) \{\s*var \$w\d+: any;\s*\$rt\.__wrote\(\(\$w\d+ = o\)\.n\+\+, \$w\d+\);/);
  });

  it("checks a receiver the checker cannot type at run time, and keeps `this`", async () => {
    const { compiled } = await compile(`export default async function f(x: any) {
  const box: any = { items: [], at: 0, add(v: number) { this.items.push(v); return this; } };
  await llm("cut");
  box.add(x);
  box.items.push(x);
  return box.items;
}`);
    const code = allCode(compiled);
    expect(code).toMatch(/\$rt\.__recv\(\$w\d+ = \$scope\.box, "add"\)\.add\(\$rt\.__argOf\(\$w\d+, "add", \$scope\.x\)\)/);
    expect(code).toMatch(/\$rt\.__wrote\(\$rt\.__recv\(\$w\d+ = \$scope\.box\.items, "push"\)\.push\(\$rt\.__argOf\(\$w\d+, "push", \$scope\.x\)\), \$w\d+\)/);
    // At run time: a builtin's method is the builtin's; a function an object holds, or any method of
    // a class instance, may be anybody's — and a getter is not called to find out.
    let got = 0;
    const withGetter = Object.defineProperty({}, "m", { get: () => (got++, () => 1), enumerable: true });
    expect([isForeignReceiver([], "push"), isForeignReceiver(new Map(), "set"), isForeignReceiver({ a: 1 }, "hasOwnProperty")]).toEqual([false, false, false]);
    expect([isForeignReceiver({ m() {} }, "m"), isForeignReceiver(new (class {})(), "x"), isForeignReceiver({}, undefined), isForeignReceiver(withGetter, "m")]).toEqual([true, true, true, true]);
    expect(got).toBe(0);
    const r = await runs(
      `export default async function f(x: number) {
  await llm("cut");
  // Not across a cut: a function has no heap form.
  const box: any = { items: [] as number[], add(v: number) { this.items.push(v); return this; } };
  const same = box.add(x) === box;
  box.items.push(x + 1);
  return { items: box.items, same };
}`,
      { x: 1 },
    );
    expect(r.result.outputs).toEqual({ items: [1, 2], same: true });
  });

  it("marks a module whose writes it cannot express UNTRACKED — the engine walks what it read instead", async () => {
    const { compiled } = await compile(`export default async function f() {
  const o: { a?: { list: number[] } } = { a: { list: [] } };
  await llm("cut");
  o.a?.list.push(1);
  return o;
}`);
    const code = allCode(compiled);
    expect(code).toMatch(/Writes are not tracked here: a method that may write its receiver is called through an optional chain/);
    expect(code).toContain("export const $tracksWrites = false;");
    // And it still runs right: the fallback found the write.
    const r = await runs(`export default async function f() {
  const o: { a?: { list: number[] } } = { a: { list: [] } };
  await llm("cut");
  o.a?.list.push(1);
  await llm("again");
  return o;
}`);
    expect(r.result.outputs).toEqual({ a: { list: [1] } });
  });

  it("keeps JavaScript's values, evaluation order, exceptions and `this` — the rewritten code computes what the source does", async () => {
    const body = `
  const log: string[] = [];
  const o: any = { n: 1, list: [3, 1, 2], m: new Map(), s: new Set() };
  const get = (tag: string): any => { log.push(tag); return o; };
  const key = (tag: string): string => { log.push(tag); return "n"; };
  const val = (tag: string, v: any): any => { log.push(tag); return v; };
  const r: any[] = [];
  r.push(get("a")[key("k")] += val("v", 2));
  r.push(get("b").q = val("v2", 5));
  r.push(get("c").n++);
  r.push(++get("c2").n);
  r.push(delete get("d").q);
  r.push(get("e").z ??= val("v3", 7));
  r.push(get("e2").z ??= val("never", 8));
  r.push(get("f").list.sort() === o.list);
  r.push(get("g").m.set("k", 1) === o.m);
  r.push(get("h").s.add(1).has(1));
  [get("i").p, get("j")[key("k2")]] = [val("v4", 10), val("v5", 11)];
  for (get("l").each of [1, 2]) log.push("body");
  let thrown = "";
  try { (null as any).x = val("before", 1); } catch (e) { thrown = (e as Error).constructor.name; }
  try { get("t")[(() => { throw new RangeError("k"); })()] = val("never2", 1); } catch (e) { thrown += "/" + (e as Error).constructor.name; }
  const counter = { v: 0, inc(this: { v: number }) { this.v++; return this; } };
  r.push(counter.inc().inc() === counter, counter.v);
  const copy = Object.assign(o, { assigned: 1 }) === o;
  return { log, o: { ...o, m: [...o.m], s: [...o.s] }, r, thrown, copy };`;
    const expected = new Function(ts.transpileModule(`return (function () {${body}\n})();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)() as unknown;
    const r = await runs(`export default async function f() {\n${body}\n}`);
    expect(r.result.outputs).toEqual(JSON.parse(JSON.stringify(expected)));
  });
});

// --- what the heap is told ----------------------------------------------------------------------------

describe("a tracked write reaches the heap", () => {
  it("through an alias in a local, and tells every variable holding the object — two of them included", async () => {
    const r = await runs(`export default async function f(i: number) {
  const canvas = { nodes: [{ id: "a", text: "" }, { id: "b", text: "" }] };
  const same = canvas;
  const other = { untouched: true };
  await llm("one");
  const node = canvas.nodes[i]!;
  node.text = "hi";
  await llm("two");
  return { canvas, same: same === canvas, other };
}`, { i: 1 });
    expect(r.result.outputs).toEqual({ canvas: { nodes: [{ id: "a", text: "" }, { id: "b", text: "hi" }] }, same: true, other: { untouched: true } });
    // The write is one: both variables that hold the object are told, the third is not.
    const counts = changedCount(r.events());
    expect(counts["canvas"]).toBe(counts["same"]);
    expect(counts["canvas"]).toBeGreaterThan(0);
    expect(counts["other"] ?? 0).toBe(0);
    const at = changes(r.events()).findIndex(([name]) => name === "canvas");
    expect(changes(r.events()).slice(at, at + 2).map(([name]) => name)).toEqual(["canvas", "same"]);
  });

  it("at a dynamic index, and for objects new to the heap that a write makes reachable — nested", async () => {
    const r = await runs(`export default async function f(k: string) {
  const tree: Record<string, any> = { root: {} };
  await llm("one");
  tree.root[k] = { child: { leaf: [1, 2, { deep: "x" }] } };
  await llm("two");
  tree.root[k].child.leaf[2].deep = "y";
  tree.root[k].child.leaf.push({ more: true });
  await llm("three");
  return { tree };
}`, { k: "dyn" });
    expect(r.result.outputs).toEqual({ tree: { root: { dyn: { child: { leaf: [1, 2, { deep: "y" }, { more: true }] } } } } });
    // Assigned once, written twice.
    expect(changedCount(r.events())["tree"]).toBe(3);
    // The journal's last image of the heap reads as the run left it.
    const image = heapImageOf(r.events());
    expect(JSON.stringify(image.objects)).toContain(`"deep":"y"`);
    expect(JSON.stringify(image.objects)).toContain(`"more":true`);
  });

  it("from Map, Set and array mutators", async () => {
    const r = await runs(`export default async function f() {
  const m = new Map<string, number[]>();
  const s = new Set<string>();
  const xs: number[] = [];
  await llm("one");
  m.set("a", [1]);
  m.get("a")!.push(2);
  s.add("x");
  xs.push(3, 1, 2);
  xs.sort();
  await llm("two");
  s.delete("x");
  m.clear();
  xs.splice(0, 1);
  await llm("three");
  return { m: [...m], s: [...s], xs };
}`);
    expect(r.result.outputs).toEqual({ m: [], s: [], xs: [2, 3] });
    // Each assigned once, then written in two segments.
    expect(changedCount(r.events())).toMatchObject({ m: 3, s: 3, xs: 3 });
  });

  it("from Object.assign and an imported helper — handed, and walked", async () => {
    const r = await runs(
      `import { mark } from "./lib";
export default async function f() {
  const o: Record<string, any> = { inner: { n: 0 } };
  const p: Record<string, any> = {};
  await llm("one");
  Object.assign(p, { a: 1 });
  mark(o);
  await llm("two");
  return { o, p };
}`,
      {},
      { extra: { [`${ROOT}/lib.ts`]: `export function mark(o: any) { o.inner.n = 1; o.inner.added = { new: true }; }` } },
    );
    expect(r.result.outputs).toEqual({ o: { inner: { n: 1, added: { new: true } } }, p: { a: 1 } });
    // Each assigned once, then written once.
    expect(changedCount(r.events())).toMatchObject({ o: 2, p: 2 });
  });

  it("from a closure, and from a fan-out's elements", async () => {
    const r = await runs(`export default async function f(xs: string[]) {
  const acc = { list: [] as string[], byName: {} as Record<string, number> };
  const items = xs.map((x) => ({ x, done: false }));
  await llm("one");
  items.forEach((it) => { it.done = true; });
  await parallel(xs.map((x) => async () => {
    const answer = await llm<string>("ask " + x);
    acc.list.push(answer);
    acc.byName[x] = answer.length;
  }));
  return { acc: { list: [...acc.list].sort(), byName: acc.byName }, items };
}`, { xs: ["a", "bb"] });
    expect(r.result.outputs).toEqual({ acc: { list: ["ask a", "ask bb"], byName: { a: 5, bb: 6 } }, items: [{ x: "a", done: true }, { x: "bb", done: true }] });
    expect(changedCount(r.events())["acc"]).toBeGreaterThanOrEqual(2);
    expect(changedCount(r.events())["items"]).toBeGreaterThanOrEqual(1);
  });

  it("is restored after a crash: a run loaded from its journal sees the mutated object, and asks only what it had not", async () => {
    const SOURCE = `export default async function f() {
  const doc = { items: [] as string[], meta: { n: 0 } };
  const alias = doc;
  await llm("first");
  doc.items.push("x");
  alias.meta.n = 7;
  const w = await llm<string>("second");
  return { doc, w, same: alias === doc };
}`;
    const first = await engineFor(SOURCE, echo);
    await first.engine.run({ inputs: {} });
    const events = first.events();
    // Stopped as the second call was entered: the mutation is journaled, the call not answered.
    const cut = events.findIndex((e) => e.type === "instance.entered" && e.inputs._call !== undefined && JSON.stringify(e.inputs._call).includes("second"));
    expect(cut).toBeGreaterThan(0);
    const kept = events.slice(0, cut + 1);
    const second = await engineFor(SOURCE, echo);
    const resumed = await second.engine.loadRun(loadedFrom(kept, echo), { inputs: {}, heap: heapImageOf(kept) });
    expect(resumed.outcome).toBe("success");
    expect(resumed.outputs).toEqual({ doc: { items: ["x"], meta: { n: 7 } }, w: "second", same: true });
    expect(second.calls()).toEqual(["second"]);
    expect(takeWriteTrackingMisses()).toEqual([]);
  });
});

// --- what it costs ------------------------------------------------------------------------------------

const permissive = { check: () => undefined, assigned: () => undefined };

describe("the cost of a flush", () => {
  it("serializes a constant number of records for one touched object of a thousand — counted, not timed", () => {
    const space = new VarSpace(permissive);
    const scope = space.scope("/", undefined, "i1", "s");
    const items = Array.from({ length: 1000 }, (_, i) => ({ i, text: "" }));
    space.declare(scope, "items", {}, items);
    space.declare(scope, "other", {}, { n: 0 });
    space.flush();
    // The first record of a thousand objects serializes each of them.
    const before = space.stats.serialized;
    expect(before).toBeGreaterThanOrEqual(1001);
    expect(isHeapObject(items[500])).toBe(true);

    items[500]!.text = "hi";
    touched(items[500]);
    const once = space.flush();
    expect(space.stats.serialized - before).toBe(1);
    expect([...once.changed].length).toBe(1);
    expect([...once.reaching]).toEqual(["items#/"]);

    // A write that adds an object: the touched record, and the one new object.
    const mid = space.stats.serialized;
    items[3] = { i: 3, text: "new" };
    touched(items);
    const added = space.flush();
    // The array's own record, and the one new object — never the other 999.
    expect(space.stats.serialized - mid).toBe(2);
    expect(added.objects.size).toBe(2);

    // Nothing touched: nothing serialized.
    const idle = space.stats.serialized;
    space.flush();
    expect(space.stats.serialized).toBe(idle);
  });

  it("walks everything a handed object reaches — the fallback's price, paid only for what was handed", () => {
    const space = new VarSpace(permissive);
    const scope = space.scope("/", undefined, "i1", "s");
    const big = Array.from({ length: 1000 }, (_, i) => ({ i }));
    const small = { list: [] as number[] };
    space.declare(scope, "big", {}, big);
    space.declare(scope, "small", {}, small);
    space.flush();
    const before = space.stats.serialized;
    small.list.push(1);
    space.touchDeepIn([small]);
    const flushed = space.flush();
    expect(space.stats.serialized - before).toBe(2);
    expect([...flushed.reaching]).toEqual(["small#/"]);
  });

  it("verification finds a write nobody touched, and says which", () => {
    const space = new VarSpace(permissive, false, { verify: true });
    const scope = space.scope("/", undefined, "i1", "s");
    const o = { n: 0 };
    space.declare(scope, "o", {}, o);
    space.flush();
    o.n = 1; // untouched
    expect(() => space.flush()).toThrow(WriteTrackingError);
    expect(takeWriteTrackingMisses().join("\n")).toMatch(/o#\//);
  });
});

// --- code nobody compiled -----------------------------------------------------------------------------

/** A state whose operation is hand-written JavaScript — a segment the compiler never saw. */
function handWritten(body: string, extra: Partial<StateDef> = {}): StateDef {
  return {
    outputs: { result: { schema: {} } },
    operation: { script: { code: `export default async function (inputs, entry, scope) {\n${body}\n}`, file: "hand.js" }, output: { result: { schema: {} } } } as never,
    ...extra,
  };
}

describe("the fallback for code nobody compiled", () => {
  async function run(step: string) {
    const persistence = new InMemoryPersistence();
    const spent: number[] = [];
    let engine!: WorkflowEngine;
    const stats = (): number => (engine as unknown as { varSpace: VarSpace }).varSpace.stats.serialized;
    engine = new WorkflowEngine({
      bundle: loadBundle(
        {
          main: {
            vars: { big: { default: Array.from({ length: 1000 }, (_, i) => ({ i })) }, small: { default: { list: [] } } },
            outputs: { small: { schema: {}, binding: ".vars.small" } },
            children: { step: {} },
          },
          "main/step": handWritten(step),
        },
        "main",
      ),
      registry: newRegistry(),
      validator: new SchemaValidator(),
      persistence,
      onEvent: (e: EngineEvent) => {
        if ((e.type === "instance.entered" || e.type === "instance.terminated") && e.stateId === "main/step") spent.push(stats());
      },
    } as never);
    const result = await engine.run({ inputs: {} });
    expect(takeWriteTrackingMisses()).toEqual([]);
    const events = persistence.events.map(({ event }) => event);
    return { result, cost: spent[1]! - spent[0]!, changed: changedCount(events) };
  }

  it("walks only the variables the segment read", async () => {
    const small = await run(`scope.small.list.push(1); return { result: true };`);
    expect(small.result.outcome).toBe("success");
    expect(small.result.outputs).toEqual({ small: { list: [1] } });
    expect(small.changed).toEqual({ small: 1 });
    expect(small.cost).toBeLessThan(20);
    // The same write, by a segment that also READ the big variable: everything it reaches is walked.
    const both = await run(`void scope.big.length; scope.small.list.push(1); return { result: true };`);
    expect(both.result.outputs).toEqual({ small: { list: [1] } });
    expect(both.changed).toEqual({ small: 1 });
    expect(both.cost).toBeGreaterThanOrEqual(1000);
  });
});

describe("a registered function handed a variable's object", () => {
  it("is walked through what it was handed, after it returns — the compiler touches nothing for it", async () => {
    const r = await runs(
      `import { stamp } from "$REGISTRY";
export default async function f() {
  const doc = { n: 0, tags: [] as string[] };
  await llm("one");
  const back = await stamp({ doc });
  await llm("two");
  return { doc, back };
}`,
      {},
      {
        functions: {
          stamp: (inputs) => {
            const doc = inputs["doc"] as { n: number; tags: string[] };
            doc.n = 5;
            doc.tags.push("x");
            return { seen: doc.n };
          },
        },
      },
    );
    expect(r.result.outputs).toEqual({ doc: { n: 5, tags: ["x"] }, back: { seen: 5 } });
    expect(changes(r.events()).filter(([name]) => name === "doc")).toEqual([
      ["doc", 1],
      ["doc", 2],
    ]);
    expect(allCode(r.compiled)).not.toContain("__handed(");
  });
});

/** The run as a host loads it from its journal, stopped after `events` — as scriptScopes.test.ts builds it. */
function loadedFrom(events: readonly EngineEvent[], model: Model): LoadedInstance {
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
