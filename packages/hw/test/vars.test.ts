/**
 * VARIABLES (SPEC §4.8): a value a state owns, that the states it encloses read and assign.
 *
 * What is under test is the scope CHAIN — which declaration a name reaches from where, and that an
 * assignment lands there rather than shadowing — and the HEAP: that an object two variables hold is
 * one object, journaled once, and that a resumed run is handed back the same values on the same
 * chain. Code reaches a scope through the third argument of its segment, written here by hand; the
 * script compiler's own spelling of it is not what these tests are about.
 */
import { describe, expect, it } from "vitest";
import "./verifyTracking.js";
import { hostFunction, type ExecServices, type FunctionInputs, type InlineFamily, type ResolvedValue, type Signature } from "@declarative-ai/exec";
import { SchemaValidator } from "@declarative-ai/validate";
import { WorkflowEngine } from "../src/engine.js";
import { loadBundle, WorkflowLoadError } from "../src/loader.js";
import type { StateDef } from "../src/format.js";
import type { LoadedInstance } from "../src/load.js";
import { InMemoryPersistence, type EngineEvent, type WorkflowMetrics } from "../src/ports.js";
import { validateBundle } from "../src/validate.js";
import { heapImageOf, type HeapObjects, type VarStore } from "../src/vars.js";
import { newRegistry } from "./fakes.js";

const ON_EVENT_SIGNATURE = {
  input: { type: { kind: "text", index: 0 }, options: { kind: "json", index: 1, optional: true } },
  output: { name: "value", kind: "json" },
} as const;

const GATE_SIGNATURE = {
  input: { name: { kind: "text", index: 0 } },
  output: { name: "value", kind: "json" },
} as const;

/** A state whose operation is `body`, run as a segment handed `(inputs, entry, scope)`; it returns `{ result }`. */
function code(body: string, extra: Partial<StateDef> = {}): StateDef {
  return {
    outputs: { result: { schema: {} } },
    operation: { script: { code: `export default async function (inputs, entry, scope) {\n${body}\n}`, file: "vars.ts" }, output: { result: { schema: {} } } } as never,
    ...extra,
  };
}

/** Gates a test opens by name — a deferred host call that waits until told. */
class Gates {
  private readonly open = new Map<string, Array<(value: ResolvedValue) => void>>();
  waiting(name: string): boolean {
    return (this.open.get(name)?.length ?? 0) > 0;
  }
  wait(name: string, signal?: AbortSignal): Promise<{ value: ResolvedValue } | { error: string }> {
    return new Promise((resolve) => {
      const list = this.open.get(name) ?? [];
      list.push((value) => resolve({ value }));
      this.open.set(name, list);
      signal?.addEventListener("abort", () => resolve({ error: "canceled" }));
    });
  }
  release(name: string, value: ResolvedValue = true): void {
    for (const settle of this.open.get(name) ?? []) settle(value);
    this.open.delete(name);
  }
}

function setup(files: Record<string, StateDef>, root: string, options: { store?: VarStore; snapshotEvery?: number; onEvent?: (event: EngineEvent) => void } = {}) {
  const gates = new Gates();
  const registry = newRegistry();
  // A host's `on_event` — registered so the guard lowers; the engine answers `var.changed` itself.
  registry.functions.set(
    "on_event",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs, ctx: { abortSignal?: AbortSignal }) => gates.wait(`event:${String(inputs.type)}`, ctx.abortSignal) as never,
      { interactive: false, readOnly: true, memoizable: false, deferred: true, listens: true },
      { signature: ON_EVENT_SIGNATURE as unknown as Signature<InlineFamily> },
    ),
  );
  registry.functions.set(
    "gate",
    hostFunction<ExecServices, WorkflowMetrics>(
      async (inputs: FunctionInputs, ctx: { abortSignal?: AbortSignal }) => gates.wait(String(inputs.name), ctx.abortSignal) as never,
      { interactive: true, readOnly: true, memoizable: false, deferred: true },
      { signature: GATE_SIGNATURE as unknown as Signature<InlineFamily> },
    ),
  );
  const bundle = loadBundle(files, root, { functions: registry.functions });
  const persistence = new InMemoryPersistence();
  const engine: WorkflowEngine = new WorkflowEngine({
    bundle,
    registry,
    validator: new SchemaValidator(),
    persistence,
    ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    vars: { ...(options.store !== undefined ? { store: options.store } : {}), ...(options.snapshotEvery !== undefined ? { snapshotEvery: options.snapshotEvery } : {}) },
  });
  const events = (): EngineEvent[] => persistence.events.map(({ event }) => event);
  const ofType = <T extends EngineEvent["type"]>(type: T): Array<Extract<EngineEvent, { type: T }>> =>
    events().filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);
  return { engine, bundle, persistence, gates, events, ofType };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** The root declares `count` and `label`; its child `step` declares a `label` of its own. */
const SHADOW: Record<string, StateDef> = {
  main: {
    vars: { count: { schema: { type: "integer" }, default: 0 }, label: { schema: { type: "string" }, default: "outer" } },
    outputs: {
      count: { schema: { type: "integer" }, binding: ".vars.count" },
      label: { schema: { type: "string" }, binding: ".vars.label" },
      step: { schema: {}, binding: ".children.step.output.result" },
    },
    children: { step: {} },
  },
  "main/step": code(`scope.count = scope.count + 1; scope.label = "inner, changed"; return { result: [scope.count, scope.label] };`, {
    vars: { label: { schema: { type: "string" }, default: "inner" } },
  }),
};

describe("a scope chain", () => {
  it("reads the nearest declaration, and an assignment lands where the name is declared", async () => {
    const { engine, ofType, bundle } = setup(SHADOW, "main");
    expect(validateBundle(bundle).errors).toEqual([]);
    const result = await engine.run({ inputs: {} });
    expect(result.outcome).toBe("success");
    // `count` is the root's and was written THROUGH the child's scope; `label` is shadowed, so the
    // child's assignment wrote its own and the root's is untouched.
    expect(result.outputs).toEqual({ count: 1, label: "outer", step: [1, "inner, changed"] });
    expect(ofType("var.declared").map((e) => e.key)).toEqual(["count#/", "label#/", "label#step"]);
    const completed = ofType("operation.completed").find((e) => e.stateId === "main/step")!;
    expect(completed.writes?.map((w) => [w.key, w.version])).toEqual([
      ["count#/", 1],
      ["label#step", 1],
    ]);
    expect(ofType("var.changed").map((e) => [e.key, e.version, e.by])).toEqual([
      ["count#/", 1, "step"],
      ["label#step", 1, "step"],
    ]);
  });

  it("refuses a name no scope declares, an assignment to a const, a value its schema refuses, and a delete", async () => {
    const cases: Array<[string, RegExp]> = [
      [`scope.nope = 1;`, /ReferenceError|nope is not defined/],
      [`scope.fixed = 2;`, /Assignment to constant variable 'fixed'/],
      [`scope.count = "many";`, /variable 'count': does not fit its schema/],
      [`delete scope.count;`, /cannot be deleted/],
      [`Object.defineProperty(scope, "fresh", { value: 1 });`, /cannot be declared here/],
      [`scope.count = () => 1;`, /has no heap form/],
    ];
    for (const [body, reason] of cases) {
      const { engine } = setup(
        {
          main: { vars: { count: { schema: { type: "integer" }, default: 0 }, fixed: { default: 1, const: true } }, children: { step: {} } },
          "main/step": code(`${body} return { result: true };`),
        },
        "main",
      );
      const result = await engine.run({ inputs: {} });
      expect(result.outcome, body).toBe("error");
      expect(result.failure?.reason, body).toMatch(reason);
    }
  });

  it("refuses at load a read nothing in scope declares", () => {
    expect(() => loadBundle({ main: { outputs: { x: { schema: {}, binding: ".vars.missing" } } } }, "main")).toThrow(WorkflowLoadError);
    expect(() => loadBundle({ main: { outputs: { x: { schema: {}, binding: ".vars.missing" } } } }, "main")).toThrow(/no state enclosing this one in its workflow declares a variable 'missing'/);
  });

  it("types a read from the declared schema", () => {
    const bundle = loadBundle({ main: { vars: { n: { schema: { type: "integer" }, default: 0 } }, outputs: { x: { schema: { type: "string" }, binding: ".vars.n" } } } }, "main");
    expect(validateBundle(bundle).errors.map((e) => e.path)).toContain("outputs.x");
  });

  it("starts a new chain for a state mounted from elsewhere — and refuses its read of an outer name at load", async () => {
    const files: Record<string, StateDef> = {
      main: {
        vars: { secret: { default: "s" } },
        outputs: { seen: { schema: {}, binding: ".children.tool.output.result" } },
        children: { tool: { state: "lib/tool" } },
      },
      "lib/tool": code(`return { result: ["secret" in scope, Object.getPrototypeOf(scope)] };`),
    };
    const { engine } = setup(files, "main");
    const result = await engine.run({ inputs: {} });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ seen: [false, null] });
    // The same library state reading the outer name is a load error: lexically, nothing declares it.
    expect(() => loadBundle({ ...files, "lib/tool": { outputs: { x: { schema: {}, binding: ".vars.secret" } } } }, "main")).toThrow(/'secret'/);
  });
});

describe("instances", () => {
  it("shares a variable declared above a loop across its passes, and makes one declared inside fresh each pass", async () => {
    const { engine } = setup(
      {
        main: {
          vars: { total: { schema: { type: "integer" }, default: 0 } },
          outputs: { total: { schema: {}, binding: ".vars.total" }, last: { schema: {}, binding: ".children.tick.output.result" } },
          children: { tick: { transitions: [{ to: "tick", when: ".vars.total < 3" }] } },
        },
        "main/tick": code(`scope.local = scope.local + 1; scope.total = scope.total + 1; return { result: [scope.local, scope.total] };`, {
          vars: { local: { schema: { type: "integer" }, default: 0 } },
        }),
      },
      "main",
    );
    const result = await engine.run({ inputs: {} });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ total: 3, last: [1, 3] });
  });

  it("gives every element of an each its own scope, enclosed by the mount's", async () => {
    const { engine, ofType } = setup(
      {
        main: {
          inputs: { xs: { schema: { type: "array", items: { type: "integer" } } } },
          vars: { seen: { schema: { type: "array" }, default: [] } },
          outputs: { seen: { schema: {}, binding: ".vars.seen" }, each: { schema: {}, binding: ".children.item.output.result" } },
          children: { item: { inputs: { x: { $expr: ".inputs.xs", each: true } } } },
        },
        "main/item": code(`scope.seen.push(scope.mine); scope.mine = scope.mine * 10; return { result: scope.mine };`, {
          inputs: { x: { schema: { type: "integer" } } },
          vars: { mine: { schema: { type: "integer" }, default: ".inputs.x" } },
        }),
      },
      "main",
    );
    const result = await engine.run({ inputs: { xs: [1, 2, 3] } });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ seen: [1, 2, 3], each: [10, 20, 30] });
    expect(ofType("var.declared").map((e) => e.key)).toEqual(["seen#/", "mine#item[0]", "mine#item[1]", "mine#item[2]"]);
    // Pushing onto the root's array is a WRITE of `seen` — its version moved on each time.
    expect(ofType("var.changed").filter((e) => e.key === "seen#/").map((e) => e.version)).toEqual([1, 2, 3]);
  });
});

describe("the heap", () => {
  it("keeps one object one object — shared by two variables, holding itself — and journals it once", async () => {
    const { engine, ofType } = setup(
      {
        main: {
          vars: { a: { default: null }, b: { default: null } },
          outputs: { same: { schema: {}, binding: ".children.step.output.result" } },
          children: { step: {} },
        },
        "main/step": code(`const o = { n: 1 }; o.self = o; scope.a = o; scope.b = o; return { result: scope.a === scope.b && scope.b.self === scope.a };`),
      },
      "main",
    );
    const result = await engine.run({ inputs: {} });
    expect(result.outputs).toEqual({ same: true });
    const writes = ofType("operation.completed").find((e) => e.stateId === "main/step")!.writes!;
    const objects: HeapObjects = Object.assign({}, ...writes.map((w) => w.objects ?? {}));
    const plain = Object.entries(objects).filter(([, record]) => "object" in record);
    // ONE object record, for one object, whose `self` is a reference to itself…
    expect(plain).toHaveLength(1);
    const [id, record] = plain[0]!;
    expect(record).toEqual({ object: { n: 1, self: { $obj: id } } });
    // …and the scope holds it twice, by reference.
    expect(objects["@/"]).toEqual({ scope: { $proto: null, vars: { a: { $obj: id }, b: { $obj: id } } } });
  });

  it("writes only what changed", async () => {
    const { engine, ofType } = setup(
      {
        main: {
          vars: { big: { default: { $literal: { left: { n: 1 }, right: { n: 2 } } } as never } },
          children: { step: {} },
        },
        "main/step": code(`scope.big.right.n = 3; return { result: true };`),
      },
      "main",
    );
    await engine.run({ inputs: {} });
    const declared = ofType("var.declared")[0]!;
    expect(Object.keys(declared.objects ?? {})).toHaveLength(4); // the scope, `big`, `left`, `right`
    const write = ofType("operation.completed").find((e) => e.stateId === "main/step")!.writes!;
    expect(write.map((w) => w.key)).toEqual(["big#/"]);
    // Only `right` changed: neither `big`, `left` nor the scope's record is written again.
    expect(Object.values(write[0]!.objects ?? {})).toEqual([{ object: { n: 3 } }]);
  });

  it("restores values, shared objects and prototypes when a stopped run is loaded", async () => {
    const files: Record<string, StateDef> = {
      main: {
        vars: { count: { schema: { type: "integer" }, default: 0 }, box: { default: { $literal: { items: [] } } as never }, alias: { default: null }, note: { default: "" } },
        outputs: { count: { schema: {}, binding: ".vars.count" }, b: { schema: {}, binding: ".children.b.output.result" } },
        children: { a: {}, b: {} },
        sequence: ["a", "b"],
      },
      "main/a": code(`scope.box.items.push("a"); scope.box.self = scope.box; scope.alias = scope.box; scope.count = 1; return { result: "a" };`),
      "main/b": code(
        `scope.count = scope.count + 1;
         const proto = Object.getPrototypeOf(scope);
         return { result: { count: scope.count, items: scope.box.items, cycle: scope.box.self === scope.box, shared: scope.alias === scope.box, note: scope.note, chained: proto !== null && Object.hasOwn(proto, "count") } };`,
      ),
    };
    // The first run, whole — with a host's write landing between `a` and `b`.
    let first!: ReturnType<typeof setup>;
    first = setup(files, "main", {
      onEvent: (event) => {
        if (event.type === "instance.terminated" && event.stateId === "main/a") void first.engine.vars("/")!.write("note", "from the host", "ui");
      },
    });
    const whole = await first.engine.run({ inputs: {} });
    expect(whole.outcome).toBe("success");
    const expected = { count: 2, items: ["a"], cycle: true, shared: true, note: "from the host", chained: true };
    expect(whole.outputs).toEqual({ count: 2, b: expected });

    // Stopped before `b` was entered: the journal up to there, and the run as it stood.
    const events = first.events();
    const cut = events.findIndex((e) => e.type === "instance.entered" && e.stateId === "main/b");
    const heap = heapImageOf(events.slice(0, cut));
    const rootId = (events[0] as { instanceId: string }).instanceId;
    const aId = (events.find((e) => e.type === "instance.entered" && e.stateId === "main/a") as { instanceId: string }).instanceId;
    const loaded: LoadedInstance = {
      id: rootId,
      stateId: "main",
      inputs: {},
      live: true,
      cursor: 0,
      unanswered: ["a"],
      children: [{ id: aId, stateId: "main/a", childKey: "a", occurrence: 0, inputs: {}, live: false, outcome: "success", operation: { value: { result: "a" } as ResolvedValue } }],
    };
    const second = setup(files, "main");
    const resumed = await second.engine.loadRun(loaded, { inputs: {}, heap });
    expect(resumed.outcome).toBe("success");
    // The same values, the same sharing, the same cycle, the same chain — as the run that never stopped.
    expect(resumed.outputs).toEqual(whole.outputs);
    // Nothing the stopped run declared is declared again.
    expect(second.ofType("var.declared")).toEqual([]);
  });

  it("folds snapshots: the last snapshot, then what came after it", async () => {
    const { engine, ofType, events } = setup(
      {
        main: { vars: { n: { schema: { type: "integer" }, default: 0 } }, children: { tick: { transitions: [{ to: "tick", when: ".vars.n < 5" }] } } },
        "main/tick": code(`scope.n = scope.n + 1; return { result: scope.n };`),
      },
      "main",
      { snapshotEvery: 2 },
    );
    await engine.run({ inputs: {} });
    expect(ofType("heap.snapshot").length).toBeGreaterThan(0);
    const image = heapImageOf(events());
    expect(image.versions["n#/"]).toBe(5);
    expect(image.objects["@/"]).toEqual({ scope: { $proto: null, vars: { n: 5 } } });
  });
});

describe("var.changed", () => {
  it("wakes a rule listening on the variable when a host writes it", async () => {
    const { engine, ofType } = setup(
      {
        main: {
          vars: { flag: { schema: { type: "integer" }, default: 0 } },
          sequence: [],
          transitions: [{ when: "on_event('var.changed', { var: 'flag' })", to: "terminate.success" }],
        },
      },
      "main",
    );
    let done = false;
    const run = engine.run({ inputs: {} }).then((r) => {
      done = true;
      return r;
    });
    await settled();
    expect(done).toBe(false);
    expect(await engine.vars("/")!.write("flag", 1, "ui")).toEqual({ key: "flag#/", version: 1 });
    expect((await run).outcome).toBe("success");
    expect(ofType("var.changed").map((e) => [e.key, e.version, e.by])).toEqual([["flag#/", 1, "ui"]]);
  });

  it("wakes a rule listening on the variable when a segment writes it", async () => {
    const { engine } = setup(
      {
        main: {
          vars: { flag: { schema: { type: "integer" }, default: 0 } },
          outputs: { flag: { schema: {}, binding: ".vars.flag" } },
          sequence: [],
          children: { bump: { async: true } },
          transitions: [
            { when: ".run.index === 0", to: "bump" },
            { when: "on_event('var.changed', { var: 'flag' })", to: "terminate.success" },
          ],
        },
        "main/bump": code(`scope.flag = 7; return { result: true };`),
      },
      "main",
    );
    const result = await engine.run({ inputs: {} });
    expect(result.outcome).toBe("success");
    expect(result.outputs).toEqual({ flag: 7 });
  });

  it("refuses at load a listen on a name nothing in scope declares", () => {
    const registry = newRegistry();
    registry.functions.set(
      "on_event",
      hostFunction<ExecServices, WorkflowMetrics>(async () => ({ value: true as ResolvedValue }), { interactive: false, readOnly: true, memoizable: false, deferred: true, listens: true }, {
        signature: ON_EVENT_SIGNATURE as unknown as Signature<InlineFamily>,
      }),
    );
    expect(() =>
      loadBundle({ main: { sequence: [], transitions: [{ when: "on_event('var.changed', { var: 'ghost' })", to: "terminate.success" }] } }, "main", { functions: registry.functions }),
    ).toThrow(/'ghost'/);
  });
});

describe("a host's reads and writes", () => {
  it("reads and writes a live instance's variables, checked and journaled with who wrote them", async () => {
    const { engine, gates, ofType } = setup(
      {
        main: {
          vars: { n: { schema: { type: "integer" }, default: 1 }, k: { default: "k", const: true } },
          outputs: { n: { schema: {}, binding: ".vars.n" } },
          children: { wait: {} },
        },
        "main/wait": { vars: { mine: { default: "x" } }, outputs: { v: { schema: {} } }, operation: { kind: "function", function: "gate", args: { name: "go" } } },
      },
      "main",
    );
    const run = engine.run({ inputs: {} });
    await settled();
    expect(gates.waiting("go")).toBe(true);
    const inner = engine.vars("wait")!;
    expect(inner.names().sort()).toEqual(["k", "mine", "n"]);
    expect(inner.read("n")).toBe(1);
    // Written THROUGH the child's scope, landing on the root's declaration.
    expect(await inner.write("n", 5, "ui")).toEqual({ key: "n#/", version: 1 });
    expect(engine.vars("/")!.read("n")).toBe(5);
    expect(await inner.write("n", "five")).toEqual({ error: expect.stringMatching(/does not fit its schema/) });
    expect(await inner.write("k", "j")).toEqual({ error: expect.stringMatching(/constant/) });
    expect(await inner.write("ghost", 1)).toEqual({ error: expect.stringMatching(/ghost is not defined/) });
    expect(engine.vars("nowhere")).toBeUndefined();
    gates.release("go", { v: 1 });
    expect((await run).outputs).toEqual({ n: 5 });
    expect(ofType("var.written").map((e) => [e.key, e.version, e.by])).toEqual([["n#/", 1, "ui"]]);
  });

  it("holds a write that arrives while code runs until the segment's completion is journaled", async () => {
    let engineRef!: WorkflowEngine;
    let pending: Promise<unknown> | undefined;
    const { engine, events } = setup(
      {
        main: { vars: { n: { schema: { type: "integer" }, default: 0 } }, outputs: { n: { schema: {}, binding: ".vars.n" } }, children: { step: {} } },
        "main/step": code(`await new Promise((r) => setTimeout(r, 20)); scope.n = scope.n + 1; return { result: scope.n };`),
      },
      "main",
      {
        onEvent: (event) => {
          if (event.type === "operation.started" && event.stateId === "main/step") setTimeout(() => (pending = engineRef.vars("/")!.write("n", 100, "ui")), 5);
        },
      },
    );
    engineRef = engine;
    const result = await engine.run({ inputs: {} });
    await pending;
    const kinds = events()
      .filter((e) => (e.type === "operation.completed" && e.stateId === "main/step") || e.type === "var.written")
      .map((e) => e.type);
    // The host's write waited for the segment: it neither landed under the running code nor was lost.
    expect(kinds).toEqual(["operation.completed", "var.written"]);
    expect(result.outputs).toEqual({ n: 100 });
  });

  it("keeps the root's variables in a VarStore when one is given, journaling versions only", async () => {
    const kept = new Map<string, unknown>([["n", 10]]);
    const written: Array<[string, unknown, number]> = [];
    const store: VarStore = { read: (name) => kept.get(name), write: (name, value, version) => void written.push([name, value, version]) };
    const { engine, ofType } = setup(
      {
        main: { vars: { n: { schema: { type: "integer" }, default: 0 } }, outputs: { n: { schema: {}, binding: ".vars.n" } }, children: { step: {} } },
        "main/step": code(`scope.n = scope.n + 1; return { result: true };`),
      },
      "main",
      { store },
    );
    const result = await engine.run({ inputs: {} });
    expect(result.outputs).toEqual({ n: 11 });
    expect(written).toEqual([["n", 11, 1]]);
    expect(ofType("var.declared")[0]).not.toHaveProperty("objects");
    expect(ofType("var.declared")[0]).not.toHaveProperty("initial");
    expect(ofType("operation.completed").find((e) => e.stateId === "main/step")!.writes).toEqual([{ key: "n#/", version: 1 }]);
  });
});

describe("reads", () => {
  it("records what a field, a binding and a segment read, by key and version", async () => {
    const { engine, ofType } = setup(
      {
        main: {
          vars: { name: { schema: { type: "string" }, default: "ada" }, n: { schema: { type: "integer" }, default: 2 } },
          children: { step: {} },
        },
        "main/step": code(`return { result: scope.n * 2 };`, { label: { $expr: ".vars.name" } as never }),
      },
      "main",
    );
    await engine.run({ inputs: {} });
    expect(ofType("value.settled").find((e) => e.field === "label")?.reads).toEqual([{ key: "name#/", version: 0 }]);
    expect(ofType("operation.completed").find((e) => e.stateId === "main/step")?.reads).toEqual([{ key: "n#/", version: 0 }]);
  });
});
