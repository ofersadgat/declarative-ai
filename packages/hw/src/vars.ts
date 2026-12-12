/**
 * Variables (SPEC §4.8): a value a state OWNS, that the states it encloses read and assign.
 *
 * Three pieces, none of which knows what an instance is:
 *
 *  - {@link VarScope} — one instance's scope object, `__vars__`. Its own properties are the variables
 *    its state declares, its prototype is the enclosing scope's proxy, and it IS a `Proxy` whose traps
 *    are the semantics: `get` is the prototype lookup and records the read; `set` walks up to the
 *    scope that owns the name and writes there (`ReferenceError` when none does, `TypeError` for a
 *    `const`); `defineProperty` is the engine's alone, at entry; `deleteProperty` is refused. A plain
 *    prototype chain would shadow on assignment, which is the one thing a lexical variable must not do.
 *  - {@link VarSpace} — the run's HEAP: every scope, and every object a variable holds, by id. An
 *    object or array keeps its identity for the length of a run (two variables holding one object
 *    hold ONE object, and a cycle is no problem), and is serialized once, under its id, with every
 *    reference to it written `{ "$obj": "<id>" }`. Only what changed since the last journaled record
 *    is written again. What is LOOKED AT to find it is what was written to (`writeTracking.ts`): the
 *    scopes assigned through a proxy, the objects compiled code touched, the objects newly reachable
 *    from those, and — for code nobody compiled — everything reachable from what that code was handed.
 *    Each is compared with the record last written, so a mutation is seen however it was made (through
 *    any variable, or through an input that holds the same object), and every variable that reaches a
 *    changed object is told. `heap.snapshot` walks the whole heap, as every flush once did.
 *  - {@link heapImageOf} — the journal folded back into the heap's last state, which `restore` links:
 *    every object is created first, then references are resolved, and each scope's prototype is set
 *    by the instance tree as the engine rebuilds it.
 *
 * Where the engine comes in — WHEN a write is journaled, what a segment is, who is told a variable
 * changed — is `engine.ts`'s; this module answers what a scope does and what a write consists of.
 */
import type { JsonSchema, JsonValue } from "@declarative-ai/exec";
import type { EngineEvent } from "./ports.js";
import { scopedKeyOf } from "./scope.js";
import { RESOLVER_REFS } from "./format.js";
import { childrenOf, heapKindOf, heapObjectsIn, markOpaque, recordTrackingMiss, registerHeapObject, type TrackingHeap } from "./writeTracking.js";

/** A value as the heap writes it: a JSON primitive, a reference to a heap object, or a JSON-less primitive spelled out. */
export type HeapValue =
  | null
  | boolean
  | number
  | string
  | { $obj: string }
  | { $undefined: true }
  | { $num: "NaN" | "Infinity" | "-Infinity" };

/**
 * One heap object as the journal stores it. A SCOPE is a heap object too: its own variables, and
 * `$proto`, the id of the nearest enclosing scope that is stored (one that declares something), or
 * `null` where its chain starts. `$proto` is written for a reader; restoring links scopes by the
 * instance tree, which says the same thing.
 */
export type HeapRecord =
  | { object: Record<string, HeapValue> }
  | { array: HeapValue[] }
  | { date: string }
  | { map: Array<[HeapValue, HeapValue]> }
  | { set: HeapValue[] }
  | { scope: { $proto: string | null; vars: Record<string, HeapValue> } };

/** Heap records by id. */
export type HeapObjects = Record<string, HeapRecord>;

/** One variable a segment wrote, as `operation.completed` carries it: its key, its new version, and the objects that changed. */
export interface VarWrite {
  key: string;
  version: number;
  objects?: HeapObjects;
}

/** One variable a binding, guard or segment read: by key, at the version it read. */
export interface VarRead {
  key: string;
  version: number;
}

/** The heap's state as the journal last recorded it — what a resumed run is rebuilt from. */
export interface HeapImage {
  objects: HeapObjects;
  versions: Record<string, number>;
}

/**
 * Where a ROOT scope's variables are STORED (SPEC §4.8) — the journal when no store is given.
 *
 * A host that keeps a root variable somewhere of its own (a canvas file) supplies this, and the
 * journal then records the root's keys and versions only, so a value is never kept twice. `read` is
 * asked when the root is entered and when it is loaded: a value there stands in for the declared
 * default. `write` is told every change of a root variable — an assignment, or a mutation of an
 * object it holds — with the version it is now at.
 */
export interface VarStore {
  read(name: string): unknown;
  write(name: string, value: unknown, version: number): void;
  /**
   * Which root variables this store KEEPS — absent, all of them. A name it does not keep is
   * journaled as any other variable is, so a store can hold one variable (a canvas file holds
   * `canvas`, SPEC §5.5) while the root's others stay in the journal.
   */
  keeps?(name: string): boolean;
}

/**
 * One step of a {@link VarView}'s path: a property, an array index, or the element of an array whose
 * `id` is this — how a JSON Canvas node is found among `nodes` whatever its position (SPEC §5.5).
 */
export type VarPathStep = string | number | { id: string };

/**
 * A variable that IS a part of another variable its scope declares (SPEC §5.5): reading it reads
 * `path` inside `of`'s value, and assigning it writes there. Nothing is stored for it — not in the
 * heap, not in the journal, not in a store — so the value is never kept twice; its versions and
 * `var.changed` are its own, moved on whenever the part it names reads differently.
 */
export interface VarView {
  of: string;
  path: readonly VarPathStep[];
}

/** The value at `path` inside `root` — `undefined` where any step finds nothing. */
export function viewGet(root: unknown, path: readonly VarPathStep[]): unknown {
  let at: unknown = root;
  for (const step of path) {
    if (at === null || typeof at !== "object") return undefined;
    if (typeof step === "object") {
      at = Array.isArray(at) ? at.find((e: unknown) => e !== null && typeof e === "object" && (e as { id?: unknown }).id === step.id) : undefined;
    } else at = (at as Record<string | number, unknown>)[step];
  }
  return at;
}

/** Write `value` at `path` inside `root` — a `TypeError` when the place the path names is not there. */
export function viewSet(root: unknown, path: readonly VarPathStep[], value: unknown, name: string): void {
  const parent = viewGet(root, path.slice(0, -1));
  const last = path[path.length - 1];
  if (last === undefined || parent === null || typeof parent !== "object" || typeof last === "object") {
    throw new TypeError(`variable '${name}' cannot be assigned: the place it names (${describePath(path)}) is no longer there`);
  }
  (parent as Record<string | number, unknown>)[last] = value;
}

function describePath(path: readonly VarPathStep[]): string {
  return path.map((step) => (typeof step === "object" ? `[id=${step.id}]` : String(step))).join(".");
}

/** What a variable name may be: an identifier, so `name#<address>` reads back unambiguously and no name is a `$`-key. */
export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The heap id of the scope object an instance at `address` (an `addressPath`) owns. */
export function scopeIdOf(address: string): string {
  return `@${address}`;
}

/** The root scope's address — the run's own. */
export const ROOT_ADDRESS = "/";

/** One variable a scope declares. */
export interface Declaration {
  readonly name: string;
  readonly key: string;
  readonly schema?: JsonSchema;
  readonly const: boolean;
  /** Present for a variable that is a part of another this scope declares — see {@link VarView}. */
  readonly view?: VarView;
}

/** What the heap asks of whoever runs it. */
export interface VarSpaceHooks {
  /** Why `value` does not fit `schema`, or `undefined` when it does. */
  check(schema: JsonSchema, value: unknown): string | undefined;
  /** An assignment made through a scope's proxy has been applied — `asking` is the scope the code held. */
  assigned(asking: VarScope, owner: VarScope, key: string): void;
}

/**
 * One instance's scope object (SPEC §4.8) — `proxy` is what code and the host are handed.
 *
 * The target's own properties are the declared variables, defined `configurable` so the proxy's
 * traps answer for them with no invariant to keep; constness is the declaration's, enforced by `set`.
 */
export class VarScope {
  readonly target: Record<string, unknown>;
  readonly proxy: Record<string, unknown>;
  /** The variables this scope declares, in declaration order. */
  readonly own = new Map<string, Declaration>();
  /**
   * Where a READ made through this scope is recorded, while something is evaluating in it — a
   * binding, or a segment. Set and cleared by the engine; absent, a read records nothing.
   */
  recorder: Map<string, number> | undefined;
  /** The keys a running SEGMENT assigned through this scope — absent while no segment runs in it. */
  segment: Set<string> | undefined;

  constructor(
    readonly space: VarSpace,
    /** The heap id — `@<address>`. */
    readonly id: string,
    /** The owning instance's address path — the half of every key it declares after the `#`. */
    readonly address: string,
    /** The enclosing scope in the same workflow, or `undefined` where a chain starts (§4.8). */
    readonly parent: VarScope | undefined,
    readonly instanceId: string,
    readonly stateId: string,
  ) {
    this.target = Object.create(parent?.proxy ?? null) as Record<string, unknown>;
    this.proxy = new Proxy(this.target, scopeHandler(this));
    space.register(this);
  }

  /** The declaration `name` resolves to from here: the prototype lookup, nearest first. */
  lookup(name: string): { scope: VarScope; decl: Declaration } | undefined {
    for (let at: VarScope | undefined = this; at !== undefined; at = at.parent) {
      const decl = at.own.get(name);
      if (decl !== undefined) return { scope: at, decl };
    }
    return undefined;
  }

  /** Read `name` as code in this scope would — recorded, by key and version, when a recorder is set. */
  read(name: string): unknown {
    const found = this.lookup(name);
    if (found === undefined) return undefined;
    this.recorder?.set(found.decl.key, this.space.versionOf(found.decl.key));
    return found.scope.target[name];
  }

  /** Read without recording — what a host's look at a variable is. */
  peek(name: string): unknown {
    const found = this.lookup(name);
    return found === undefined ? undefined : found.scope.target[name];
  }

  /** Every name visible here, nearest declaration first, each once. */
  visible(): string[] {
    const seen = new Set<string>();
    for (let at: VarScope | undefined = this; at !== undefined; at = at.parent) for (const name of at.own.keys()) seen.add(name);
    return [...seen];
  }

  /**
   * Assign `name` where it is declared — this scope or the nearest enclosing one that owns it. The
   * `set` trap's whole body, and the host's write path with the trap's errors as values.
   */
  assign(name: string, value: unknown): { owner: VarScope; key: string } {
    const found = this.lookup(name);
    if (found === undefined) throw new ReferenceError(`${name} is not defined — no scope enclosing this one in its workflow declares it`);
    if (found.decl.const) throw new TypeError(`Assignment to constant variable '${name}'`);
    this.space.store(found.scope, found.decl, value);
    this.space.hooks.assigned(this, found.scope, found.decl.key);
    return { owner: found.scope, key: found.decl.key };
  }

  /** Whether anything is stored here — a scope that declares nothing is not a heap object. */
  get stored(): boolean {
    return this.own.size > 0;
  }

  /** The nearest enclosing scope that is stored — what `$proto` names. */
  storedParent(): VarScope | undefined {
    for (let at = this.parent; at !== undefined; at = at.parent) if (at.stored) return at;
    return undefined;
  }
}

/**
 * The variables VISIBLE in a scope as the expression context's `vars` root (SPEC §6.1): one getter
 * per name, each a recorded read through the scope. Read-only — the expression language has no
 * assignment, and a view with no setters keeps it that way. Built on demand, so a resolution that
 * never reads `.vars` builds nothing.
 */
export function varsView(scope: VarScope): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  for (const name of scope.visible()) {
    Object.defineProperty(view, name, { get: () => scope.read(name), enumerable: true });
  }
  return view;
}

/** The traps (SPEC §4.8's table). A trap's error is thrown into whatever code made the access, and is that instance's failure. */
function scopeHandler(scope: VarScope): ProxyHandler<Record<string, unknown>> {
  return {
    get: (_target, prop) => (typeof prop === "string" ? scope.read(prop) : undefined),
    has: (_target, prop) => typeof prop === "string" && scope.lookup(prop) !== undefined,
    set: (_target, prop, value) => {
      if (typeof prop !== "string") throw new TypeError("a variable is named by a string");
      scope.assign(prop, value);
      return true;
    },
    defineProperty: (target, prop, descriptor) => {
      if (!scope.space.declaring) throw new TypeError(`'${String(prop)}' cannot be declared here — a state declares its variables in 'vars', and the engine defines them at entry`);
      return Reflect.defineProperty(target, prop, descriptor);
    },
    deleteProperty: (_target, prop) => {
      throw new TypeError(`the variable '${String(prop)}' cannot be deleted`);
    },
    setPrototypeOf: () => {
      throw new TypeError("a scope's prototype is the scope enclosing it, and cannot be changed");
    },
    preventExtensions: () => {
      throw new TypeError("a scope cannot be made non-extensible");
    },
  };
}

/** What a {@link VarSpace} is told beyond its hooks. */
export interface VarSpaceOptions {
  /**
   * VERIFY tracking: after every flush, walk the whole heap as a flush once did, and throw a
   * {@link WriteTrackingError} naming any write the tracked flush did not find (each also recorded
   * for `takeWriteTrackingMisses`). For tests: it costs what tracking saves.
   */
  verify?: boolean;
}

/** A write tracking missed, found by verification ({@link VarSpaceOptions.verify}). */
export class WriteTrackingError extends Error {
  constructor(readonly misses: readonly string[]) {
    super(`write tracking missed ${misses.length} write${misses.length === 1 ? "" : "s"}: ${misses.slice(0, 5).join("; ")}${misses.length > 5 ? "; …" : ""}`);
    this.name = "WriteTrackingError";
  }
}

/** What one flush did — {@link VarSpace.stats}. */
export interface FlushStats {
  /** Records serialized (an object's or a scope's), over the heap's life. */
  serialized: number;
  /** Flushes made. */
  flushes: number;
}

/** The run's heap: every scope, and every object a variable holds, by id. */
export class VarSpace implements TrackingHeap {
  /** Set only while the engine defines a declared variable — the one way past the `defineProperty` trap. */
  declaring = false;
  /** How much serializing the heap has done — what a test of tracking's cost counts. */
  readonly stats: FlushStats = { serialized: 0, flushes: 0 };
  // --- what the next flush looks at (write tracking, `writeTracking.ts`) ---
  /** Objects written since the last flush — their own records are serialized again. */
  private readonly dirty = new Set<object>();
  /** Objects handed to code nobody tracks since the last flush — walked in full. */
  private readonly deepDirty = new Set<object>();
  /** Objects code nobody tracks HOLDS now — walked in full at every flush until released, and once after. */
  private readonly holds = new Map<number, object[]>();
  private nextHold = 1;
  /** Scopes assigned through (or declared in) since the last flush. */
  private readonly dirtyScopes = new Set<VarScope>();
  /** Keys assigned or declared since the last flush. */
  private readonly dirtyKeys = new Set<string>();
  /**
   * Which object ids each key reaches, and the keys reaching each id — kept as writes are found, so a
   * flush tells every variable that reaches a changed object without walking to find out. A SUPERSET:
   * a reference dropped since the last full walk leaves its id behind, which only tells a variable of
   * a change it no longer holds; `snapshot` and `restore` walk, and start it over.
   */
  private reach = new Map<string, Set<string>>();
  private reachedBy = new Map<string, Set<string>>();
  /** The VIEWS declared over each key — what to read again when it changes. */
  private readonly viewsOf = new Map<string, Array<{ scope: VarScope; decl: Declaration }>>();
  /** The order scopes were made in — the order a walk meets them, which keys are reported in. */
  private readonly scopeOrder = new WeakMap<VarScope, number>();
  private scopesMade = 0;
  private readonly scopes = new Map<string, VarScope>();
  private readonly proxies = new WeakSet<object>();
  private readonly ids = new WeakMap<object, string>();
  private nextId = 1;
  private readonly versions = new Map<string, number>();
  private readonly owners = new Map<string, { scope: VarScope; name: string }>();
  /** What was last journaled for each id, as text — a record that still reads the same is not written again. */
  private readonly written = new Map<string, string>();
  /** Scope records a restored image holds, waiting for the instance that owns each to be rebuilt. */
  private readonly pending = new Map<string, { $proto: string | null; vars: Record<string, HeapValue> }>();
  /** Restored objects by id — what a `{ "$obj" }` in a pending scope resolves to. */
  private readonly restored = new Map<string, object>();
  /** Each VIEW's value as last recorded, as text — a view whose part reads differently was written. */
  private readonly viewSeen = new Map<string, string>();

  constructor(
    readonly hooks: VarSpaceHooks,
    /**
     * The ROOT variables a {@link VarStore} keeps — `true` for all of them, or which by name. Neither
     * a kept variable's value nor what only it reaches is journaled.
     */
    private readonly externalRoot: boolean | ((name: string) => boolean) = false,
    private readonly options: VarSpaceOptions = {},
  ) {}

  /** A new scope for one instance. */
  scope(address: string, parent: VarScope | undefined, instanceId: string, stateId: string): VarScope {
    return new VarScope(this, scopeIdOf(address), address, parent, instanceId, stateId);
  }

  /** @internal — every scope registers itself as it is made. */
  register(scope: VarScope): void {
    this.proxies.add(scope.proxy);
    markOpaque(scope.proxy);
    this.scopes.set(scope.id, scope);
    this.scopeOrder.set(scope, this.scopesMade++);
  }

  /**
   * A scope whose instance has TERMINATED: no code runs in it again and nothing restores it, so it
   * leaves the heap's walk. Its objects stay wherever a live variable still holds them.
   */
  retire(scope: VarScope): void {
    if (this.scopes.get(scope.id) !== scope) return;
    this.scopes.delete(scope.id);
    this.dirtyScopes.delete(scope);
    for (const decl of scope.own.values()) {
      this.dropReach(decl.key);
      if (decl.view !== undefined) {
        const base = scopedKeyOf(decl.view.of, scope.address);
        const list = this.viewsOf.get(base)?.filter((v) => v.decl !== decl);
        if (list === undefined || list.length === 0) this.viewsOf.delete(base);
        else this.viewsOf.set(base, list);
      }
    }
  }

  // --- write tracking ----------------------------------------------------------------------------------

  /** `obj` was written ({@link TrackingHeap.touch}): its record is serialized again at the next flush. */
  touch(obj: object): void {
    if (obj !== null && typeof obj === "object" && this.ids.has(obj)) this.dirty.add(obj);
  }

  /** `obj` was handed to code nobody tracks ({@link TrackingHeap.touchDeep}): all it reaches is compared at the next flush. */
  touchDeep(obj: object): void {
    if (obj !== null && typeof obj === "object" && this.ids.has(obj)) this.deepDirty.add(obj);
  }

  /** {@link touchDeep} every heap object in `values` — what was handed to code nobody tracks. */
  touchDeepIn(values: readonly unknown[]): void {
    for (const value of values) for (const obj of heapObjectsIn(value)) this.touchDeep(obj);
  }

  /**
   * Code nobody tracks HOLDS `values` from now until the answer is called — a registered function
   * running with them as its inputs: every heap object in them is walked in full at each flush until
   * then, and at the one after.
   */
  hold(values: readonly unknown[]): () => void {
    const objects: object[] = [];
    for (const value of values) for (const obj of heapObjectsIn(value)) if (this.ids.has(obj)) objects.push(obj);
    if (objects.length === 0) return () => undefined;
    const token = this.nextHold++;
    this.holds.set(token, objects);
    return () => {
      if (!this.holds.delete(token)) return;
      for (const obj of objects) this.deepDirty.add(obj);
    };
  }

  private addReach(key: string, id: string): boolean {
    let ids = this.reach.get(key);
    if (ids === undefined) this.reach.set(key, (ids = new Set()));
    if (ids.has(id)) return false;
    ids.add(id);
    let keys = this.reachedBy.get(id);
    if (keys === undefined) this.reachedBy.set(id, (keys = new Set()));
    keys.add(key);
    return true;
  }

  private dropReach(key: string): void {
    const ids = this.reach.get(key);
    if (ids === undefined) return;
    this.reach.delete(key);
    for (const id of ids) {
      const keys = this.reachedBy.get(id);
      keys?.delete(key);
      if (keys !== undefined && keys.size === 0) this.reachedBy.delete(id);
    }
  }

  versionOf(key: string): number {
    return this.versions.get(key) ?? 0;
  }

  /** Bump a key's version without assigning it — an object it holds changed. */
  bump(key: string): number {
    const next = this.versionOf(key) + 1;
    this.versions.set(key, next);
    return next;
  }

  /** The scope and name a key belongs to. */
  ownerOf(key: string): { scope: VarScope; name: string } | undefined {
    return this.owners.get(key);
  }

  /**
   * Whether a variable of `scope` lives in a {@link VarStore} rather than the journal — `name` the
   * one asked about; without it, whether the scope's whole record does (every name it stores).
   */
  isExternal(scope: VarScope, name?: string): boolean {
    if (scope.address !== ROOT_ADDRESS || this.externalRoot === false) return false;
    if (this.externalRoot === true) return true;
    if (name !== undefined) return this.externalRoot(name);
    for (const decl of scope.own.values()) if (decl.view === undefined && !this.externalRoot(decl.name)) return false;
    return true;
  }

  /** Whether `key` is a {@link VarView} — a part of another variable, stored nowhere of its own. */
  isView(key: string): boolean {
    const owner = this.owners.get(key);
    return owner?.scope.own.get(owner.name)?.view !== undefined;
  }

  /**
   * DECLARE a variable in `scope` — what `vars` is, at entry (SPEC §4.8). The value is checked as an
   * assignment would be: it must have a heap form, and fit the schema.
   */
  declare(scope: VarScope, name: string, options: { schema?: JsonSchema; const?: boolean }, value: unknown): Declaration {
    if (!VAR_NAME.test(name)) throw new TypeError(`'${name}' is not a variable name — a name is an identifier`);
    if (scope.own.has(name)) throw new TypeError(`'${name}' is already declared in this scope`);
    this.admit(name, options.schema, value);
    const decl: Declaration = { name, key: scopedKeyOf(name, scope.address), ...(options.schema !== undefined ? { schema: options.schema } : {}), const: options.const === true };
    this.define(scope, decl, value);
    // A version a restored image recorded stands: a root variable a store keeps is declared again on
    // load, and its count of writes did not start over.
    if (!this.versions.has(decl.key)) this.versions.set(decl.key, 0);
    return decl;
  }

  /**
   * DECLARE a {@link VarView} in `scope`: a variable that is a part of `view.of`, which the scope must
   * already declare. It stores nothing; its value is read from, and written into, that one's.
   */
  declareView(scope: VarScope, name: string, options: { schema?: JsonSchema; const?: boolean }, view: VarView): Declaration {
    if (!VAR_NAME.test(name)) throw new TypeError(`'${name}' is not a variable name — a name is an identifier`);
    if (scope.own.has(name)) throw new TypeError(`'${name}' is already declared in this scope`);
    const base = scope.own.get(view.of);
    if (base === undefined || base.view !== undefined) throw new TypeError(`'${name}' is a part of '${view.of}', which this scope does not declare as a variable of its own`);
    const decl: Declaration = {
      name,
      key: scopedKeyOf(name, scope.address),
      ...(options.schema !== undefined ? { schema: options.schema } : {}),
      const: options.const === true,
      view,
    };
    scope.own.set(name, decl);
    this.owners.set(decl.key, { scope, name });
    this.declaring = true;
    try {
      Reflect.defineProperty(scope.proxy, name, { get: () => viewGet(scope.target[view.of], view.path), enumerable: true, configurable: true });
    } finally {
      this.declaring = false;
    }
    this.viewSeen.set(decl.key, viewText(scope.target[name]));
    let list = this.viewsOf.get(base.key);
    if (list === undefined) this.viewsOf.set(base.key, (list = []));
    list.push({ scope, decl });
    if (!this.versions.has(decl.key)) this.versions.set(decl.key, 0);
    return decl;
  }

  /** @internal — assign through a declaration: the value is admitted, written, and its version moves on. */
  store(owner: VarScope, decl: Declaration, value: unknown): void {
    this.admit(decl.name, decl.schema, value);
    // A VIEW writes into the variable it is a part of: that one's object changes — touched, so the
    // next record finds the change and moves its version on, as for any mutation.
    if (decl.view !== undefined) {
      const root = owner.target[decl.view.of];
      viewSet(root, decl.view.path, value, decl.name);
      this.touch(viewGet(root, decl.view.path.slice(0, -1)) as object);
    } else {
      Object.defineProperty(owner.target, decl.name, { value, writable: true, enumerable: true, configurable: true });
      this.dirtyScopes.add(owner);
    }
    this.dirtyKeys.add(decl.key);
    this.bump(decl.key);
    if (decl.view !== undefined) this.viewSeen.set(decl.key, viewText(value));
  }

  /** A value a variable may hold: one with a heap form, that fits the schema when there is one. */
  private admit(name: string, schema: JsonSchema | undefined, value: unknown): void {
    this.assertHeapable(value, name);
    if (schema === undefined || value === undefined) return;
    const complaint = this.hooks.check(schema, value);
    if (complaint !== undefined) throw new TypeError(`variable '${name}': ${complaint}`);
  }

  private define(scope: VarScope, decl: Declaration, value: unknown): void {
    scope.own.set(decl.name, decl);
    this.owners.set(decl.key, { scope, name: decl.name });
    this.dirtyScopes.add(scope);
    this.dirtyKeys.add(decl.key);
    this.declaring = true;
    try {
      Reflect.defineProperty(scope.proxy, decl.name, { value, writable: true, enumerable: true, configurable: true });
    } finally {
      this.declaring = false;
    }
  }

  /** Refuse what has no heap form: a function, a symbol, a bigint, a class instance, a scope. */
  assertHeapable(value: unknown, name: string): void {
    const seen = new Set<object>();
    const stack: unknown[] = [value];
    while (stack.length > 0) {
      const v = stack.pop();
      const kind = heapKindOf(v);
      if (kind === "primitive") continue;
      if (kind === undefined) throw new TypeError(`variable '${name}' cannot hold ${describe(v)} — it has no heap form`);
      const obj = v as object;
      if (this.proxies.has(obj)) throw new TypeError(`variable '${name}' cannot hold a scope — a scope is not a value`);
      if (seen.has(obj)) continue;
      seen.add(obj);
      stack.push(...childrenOf(obj, kind));
    }
  }

  /** The heap value `v` is written as — an object is written by reference, and given an id on first sight. */
  encode(v: unknown): HeapValue {
    if (v === undefined) return { $undefined: true };
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : { $num: Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity" };
    return { $obj: this.idOf(v as object) };
  }

  private idOf(obj: object): string {
    let id = this.ids.get(obj);
    if (id === undefined) {
      id = `o${this.nextId++}`;
      this.ids.set(obj, id);
      registerHeapObject(obj, this);
    }
    return id;
  }

  private recordOf(obj: object): HeapRecord {
    this.stats.serialized++;
    const kind = heapKindOf(obj);
    if (kind === "array") return { array: (obj as unknown[]).map((v) => this.encode(v)) };
    if (kind === "date") {
      const time = (obj as Date).getTime();
      return { date: Number.isNaN(time) ? "invalid" : (obj as Date).toISOString() };
    }
    if (kind === "map") return { map: [...(obj as Map<unknown, unknown>)].map(([k, v]) => [this.encode(k), this.encode(v)] as [HeapValue, HeapValue]) };
    if (kind === "set") return { set: [...(obj as Set<unknown>)].map((v) => this.encode(v)) };
    const out: Record<string, HeapValue> = {};
    for (const key of Object.keys(obj)) out[key] = this.encode((obj as Record<string, unknown>)[key]);
    return { object: out };
  }

  private scopeRecord(scope: VarScope): HeapRecord {
    this.stats.serialized++;
    const vars: Record<string, HeapValue> = {};
    // A view is a part of another variable, and a store-kept one lives in the store: neither is
    // written into the scope's record, so no value is kept twice.
    for (const decl of scope.own.values()) {
      if (decl.view === undefined && !this.isExternal(scope, decl.name)) vars[decl.name] = this.encode(scope.target[decl.name]);
    }
    return { scope: { $proto: scope.storedParent()?.id ?? null, vars } };
  }

  /**
   * Every stored scope's record and every object reachable from one, and which objects each key
   * reaches — the walk both a flush and a snapshot are made of.
   */
  private walk(): { records: Map<string, HeapRecord>; reach: Map<string, Set<string>>; journaled: Set<string> } {
    const records = new Map<string, HeapRecord>();
    const reach = new Map<string, Set<string>>();
    const journaled = new Set<string>();
    for (const scope of this.scopes.values()) {
      if (!scope.stored) continue;
      records.set(scope.id, this.scopeRecord(scope));
      if (!this.isExternal(scope)) journaled.add(scope.id);
      for (const decl of scope.own.values()) {
        if (decl.view !== undefined) continue;
        const external = this.isExternal(scope, decl.name);
        const ids = new Set<string>();
        const stack: unknown[] = [scope.target[decl.name]];
        while (stack.length > 0) {
          const v = stack.pop();
          const kind = heapKindOf(v);
          if (kind === "primitive" || kind === undefined) continue;
          const id = this.idOf(v as object);
          if (ids.has(id)) continue;
          ids.add(id);
          if (!external) journaled.add(id);
          if (!records.has(id)) records.set(id, this.recordOf(v as object));
          stack.push(...childrenOf(v as object, kind));
        }
        reach.set(decl.key, ids);
      }
    }
    return { records, reach, journaled };
  }

  /**
   * What changed since the last flush — the records to journal, and the keys that reach a changed
   * object — and mark it written. The caller journals it, or the next flush would not see it again.
   *
   * Only what was WRITTEN is looked at (`writeTracking.ts`): the scopes assigned or declared in, and
   * the values just assigned; the objects touched, each serialized again on its own; every object
   * newly reachable from one of those; and everything reachable from what code nobody tracks was
   * handed or holds. `reach` is every key's reach as kept — a superset, see {@link reach} — and
   * `reaching` the keys among them that reach a changed object.
   */
  flush(): { objects: Map<string, HeapRecord>; reach: Map<string, Set<string>>; changed: Set<string>; views: Set<string>; reaching: Set<string> } {
    this.stats.flushes++;
    const records = new Map<string, HeapRecord>();
    // The scopes written: each value assigned is linked to its key, and the scope's record compared.
    for (const scope of this.dirtyScopes) {
      if (this.scopes.get(scope.id) !== scope) continue;
      for (const decl of scope.own.values()) {
        if (decl.view === undefined && this.dirtyKeys.has(decl.key)) this.link([decl.key], scope.target[decl.name], records);
      }
      if (scope.stored) this.compare(scope.id, this.scopeRecord(scope), records);
    }
    // The objects written: each serialized again; a child it did not hold before is linked to every
    // key that reaches it — new objects serialized as they are found.
    for (const obj of this.dirty) {
      const id = this.ids.get(obj)!;
      const keys = this.reachedBy.get(id);
      if (keys === undefined || keys.size === 0) continue; // nothing live reaches it any more
      const kind = heapKindOf(obj);
      if (!this.compare(id, this.recordOf(obj), records)) continue;
      const by = [...keys];
      for (const child of childrenOf(obj, kind)) this.link(by, child, records);
    }
    // What code nobody tracks was handed, or holds: walked in full, as every flush once walked all.
    const deep = (root: object): void => {
      const rootId = this.ids.get(root);
      const keys = rootId !== undefined ? this.reachedBy.get(rootId) : undefined;
      if (keys === undefined || keys.size === 0) return;
      const by = [...keys];
      const visited = new Set<object>();
      const stack: unknown[] = [root];
      while (stack.length > 0) {
        const v = stack.pop();
        const kind = heapKindOf(v);
        if (kind === "primitive" || kind === undefined || visited.has(v as object)) continue;
        const obj = v as object;
        visited.add(obj);
        const id = this.idOf(obj);
        for (const key of by) this.addReach(key, id);
        this.compare(id, this.recordOf(obj), records);
        for (const child of childrenOf(obj, kind)) stack.push(child);
      }
    };
    for (const root of this.deepDirty) deep(root);
    for (const held of this.holds.values()) for (const root of held) deep(root);

    const objects = new Map<string, HeapRecord>();
    const reaching = new Set<string>();
    for (const [id, record] of records) {
      if ("scope" in record) {
        const scope = this.scopes.get(id);
        if (scope !== undefined && !this.isExternal(scope)) objects.set(id, record);
        continue;
      }
      let journaled = false;
      for (const key of this.reachedBy.get(id) ?? []) {
        reaching.add(key);
        if (!journaled && !this.isExternalKey(key)) journaled = true;
      }
      if (journaled) objects.set(id, record);
    }
    // A VIEW changed when the part it names reads differently than it last did — however that came
    // about: through the view, through the variable it is a part of, or that variable replaced whole.
    // Only a view over a variable written, or reaching a changed object, can read differently.
    const views = new Set<string>();
    for (const key of new Set([...this.dirtyKeys, ...reaching])) {
      for (const { scope, decl } of this.viewsOf.get(key) ?? []) {
        if (this.scopes.get(scope.id) !== scope) continue;
        const text = viewText(scope.target[decl.name]);
        if (this.viewSeen.get(decl.key) === text) continue;
        this.viewSeen.set(decl.key, text);
        views.add(decl.key);
      }
    }
    this.dirty.clear();
    this.deepDirty.clear();
    this.dirtyScopes.clear();
    this.dirtyKeys.clear();
    if (this.options.verify === true) this.verify();
    return { objects, reach: this.reach, changed: new Set(records.keys()), views, reaching: this.inWalkOrder(reaching) };
  }

  /** Keys in the order a walk of the heap meets them — the scopes as they were made, each one's variables as declared. */
  private inWalkOrder(keys: Set<string>): Set<string> {
    if (keys.size < 2) return keys;
    const rank = (key: string): [number, number] => {
      const owner = this.owners.get(key);
      if (owner === undefined) return [Number.MAX_SAFE_INTEGER, 0];
      return [this.scopeOrder.get(owner.scope) ?? Number.MAX_SAFE_INTEGER, [...owner.scope.own.keys()].indexOf(owner.name)];
    };
    return new Set(
      [...keys]
        .map((key) => ({ key, at: rank(key) }))
        .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1])
        .map((k) => k.key),
    );
  }

  /** Whether `record` differs from what was last written for `id` — and, when it does, mark it written and collect it. */
  private compare(id: string, record: HeapRecord, into: Map<string, HeapRecord>): boolean {
    const text = JSON.stringify(record);
    if (this.written.get(id) === text) return false;
    this.written.set(id, text);
    into.set(id, record);
    return true;
  }

  /**
   * `value` is reached by `keys` now: every object in it they did not reach is added to their reach,
   * and one never written is serialized. What a key already reaches, it reaches all of — every child
   * an object gained was linked when the object was found written — so the walk stops there.
   */
  private link(keys: readonly string[], value: unknown, into: Map<string, HeapRecord>): void {
    const stack: unknown[] = [value];
    while (stack.length > 0) {
      const v = stack.pop();
      const kind = heapKindOf(v);
      if (kind === "primitive" || kind === undefined) continue;
      const obj = v as object;
      const id = this.idOf(obj);
      let added = false;
      for (const key of keys) if (this.addReach(key, id)) added = true;
      if (!added) continue;
      // Never written, or written to this flush while no live key reached it: serialized now.
      if (!this.written.has(id) || this.dirty.has(obj)) this.compare(id, this.recordOf(obj), into);
      for (const child of childrenOf(obj, kind)) stack.push(child);
    }
  }

  private isExternalKey(key: string): boolean {
    const owner = this.owners.get(key);
    return owner !== undefined && this.isExternal(owner.scope, owner.name);
  }

  /**
   * VERIFICATION ({@link VarSpaceOptions.verify}): the whole heap walked as a flush once did, against
   * what tracking left written. A record that reads differently, a key reaching an object tracking
   * does not know it reaches, or a view that reads differently, is a write tracking missed. What the
   * walk found is taken in, so one miss is reported once.
   */
  private verify(): void {
    const serialized = this.stats.serialized;
    const { records, reach } = this.walk();
    this.stats.serialized = serialized;
    const misses: string[] = [];
    for (const [id, record] of records) {
      const text = JSON.stringify(record);
      if (this.written.get(id) === text) continue;
      const keys = [...reach].filter(([, ids]) => ids.has(id)).map(([key]) => key);
      misses.push(`${id} (reached by ${keys.join(", ") || "a scope"}) is ${this.written.has(id) ? "changed" : "new"} and was not seen: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
      this.written.set(id, text);
    }
    for (const [key, ids] of reach) {
      for (const id of ids) {
        if (this.addReach(key, id)) misses.push(`${key} reaches ${id}, which tracking did not link to it`);
      }
    }
    for (const scope of this.scopes.values()) {
      for (const decl of scope.own.values()) {
        if (decl.view === undefined) continue;
        const text = viewText(scope.target[decl.name]);
        if (this.viewSeen.get(decl.key) === text) continue;
        misses.push(`the view ${decl.key} reads differently and was not seen`);
        this.viewSeen.set(decl.key, text);
      }
    }
    if (misses.length === 0) return;
    for (const miss of misses) recordTrackingMiss(miss);
    throw new WriteTrackingError(misses);
  }

  /** The whole heap, as `heap.snapshot` writes it — every stored scope, every object reachable from one, every version. */
  snapshot(): { objects: HeapObjects; scopes: HeapObjects; versions: Record<string, number> } {
    const { records, journaled, reach } = this.walk();
    const objects: HeapObjects = {};
    const scopes: HeapObjects = {};
    for (const [id, record] of records) {
      this.written.set(id, JSON.stringify(record));
      if (!journaled.has(id)) continue;
      if ("scope" in record) scopes[id] = record;
      else objects[id] = record;
    }
    // The walk knows exactly what each key reaches: what tracking kept, stale references and all, is
    // started over from it.
    this.reach = new Map();
    this.reachedBy = new Map();
    for (const [key, ids] of reach) for (const id of ids) this.addReach(key, id);
    return { objects, scopes, versions: Object.fromEntries(this.versions) };
  }

  /**
   * Rebuild the heap from an image — every object created first, then linked. Scopes wait in
   * `pending` until the engine rebuilds the instance that owns each ({@link restoreScope}), because a
   * scope's prototype is the instance tree's to say.
   */
  restore(image: HeapImage): void {
    const entries = Object.entries(image.objects);
    for (const [id, record] of entries) {
      const n = /^o(\d+)$/.exec(id);
      if (n !== null) this.nextId = Math.max(this.nextId, Number(n[1]) + 1);
      this.written.set(id, JSON.stringify(record));
      if ("scope" in record) {
        this.pending.set(id, record.scope);
        continue;
      }
      const shell: object =
        "array" in record ? [] : "date" in record ? new Date(record.date === "invalid" ? Number.NaN : record.date) : "map" in record ? new Map() : "set" in record ? new Set() : {};
      this.restored.set(id, shell);
      this.ids.set(shell, id);
      registerHeapObject(shell, this);
    }
    for (const [id, record] of entries) {
      const shell = this.restored.get(id);
      if (shell === undefined) continue;
      if ("array" in record) for (const v of record.array) (shell as unknown[]).push(this.decode(v));
      else if ("map" in record) for (const [k, v] of record.map) (shell as Map<unknown, unknown>).set(this.decode(k), this.decode(v));
      else if ("set" in record) for (const v of record.set) (shell as Set<unknown>).add(this.decode(v));
      else if ("object" in record) {
        for (const [key, v] of Object.entries(record.object)) {
          Object.defineProperty(shell, key, { value: this.decode(v), writable: true, enumerable: true, configurable: true });
        }
      }
    }
    for (const [key, version] of Object.entries(image.versions)) this.versions.set(key, version);
  }

  /**
   * Give a rebuilt instance's scope back the variables its image recorded, under its declarations.
   * Answers the names restored; a name the definition no longer declares is dropped.
   */
  restoreScope(scope: VarScope, declared: Readonly<Record<string, { schema?: JsonSchema; const?: boolean }>>): string[] {
    const record = this.pending.get(scope.id);
    if (record === undefined) return [];
    this.pending.delete(scope.id);
    const names: string[] = [];
    for (const [name, value] of Object.entries(record.vars)) {
      const options = declared[name];
      if (options === undefined) continue;
      const decl: Declaration = { name, key: scopedKeyOf(name, scope.address), ...(options.schema !== undefined ? { schema: options.schema } : {}), const: options.const === true };
      this.define(scope, decl, this.decode(value));
      if (!this.versions.has(decl.key)) this.versions.set(decl.key, 0);
      names.push(name);
    }
    return names;
  }

  /** Whether a restored image recorded a value for this key — so a stored root variable is not given its default again. */
  restoredVersion(key: string): number | undefined {
    return this.versions.get(key);
  }

  /** A restored root variable whose value a store keeps: defined without a record. */
  adopt(scope: VarScope, name: string, options: { schema?: JsonSchema; const?: boolean }, value: unknown): Declaration {
    const decl: Declaration = { name, key: scopedKeyOf(name, scope.address), ...(options.schema !== undefined ? { schema: options.schema } : {}), const: options.const === true };
    this.assertHeapable(value, name);
    this.define(scope, decl, value);
    if (!this.versions.has(decl.key)) this.versions.set(decl.key, 0);
    return decl;
  }

  private decode(v: HeapValue): unknown {
    if (v === null || typeof v !== "object") return v;
    if ("$obj" in v) {
      const obj = this.restored.get(v.$obj);
      if (obj === undefined) throw new Error(`the heap image references object '${v.$obj}', which it does not hold`);
      return obj;
    }
    if ("$undefined" in v) return undefined;
    return v.$num === "NaN" ? Number.NaN : v.$num === "Infinity" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  }
}

/** A view's value as text, for telling whether it changed. */
function viewText(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "unreadable";
  }
}

function describe(v: unknown): string {
  if (typeof v === "function") return "a function";
  if (typeof v === "symbol") return "a symbol";
  if (typeof v === "bigint") return "a bigint";
  const name = (v as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" && name !== "" ? `a ${name}` : "an object of no plain kind";
}

/** The event every write emits (SPEC §4.8) — what `on_event('var.changed', { var })` waits on. */
export const VAR_CHANGED = "var.changed";

/** The function a guard listens for an event through — a host's, by convention named this. */
const ON_EVENT = "on_event";

/**
 * The variable a call LISTENS to, when it is `on_event('var.changed', { var: '<name>' })` — read
 * off the call itself: an argument that is the literal `'var.changed'`, and one that is an object
 * literal naming `var`. `undefined` for every other call. Either form of the call is read — the
 * lowered edge (`{ op, parameters }`, the arguments beside the callee) or the bound operation the
 * engine dispatches (the arguments in its `input`).
 *
 * The engine answers such a call itself — it is the engine that writes variables — so a host's
 * `on_event` is never asked about one; the loader asks the same question to refuse a name nothing
 * in scope declares.
 */
export function varListenOf(call: unknown): { name: string } | undefined {
  if (typeof call !== "object" || call === null) return undefined;
  const edge = call as { op?: unknown; parameters?: unknown };
  const lowered = typeof edge.op === "object" && edge.op !== null;
  const o = (lowered ? edge.op : call) as { kind?: unknown; functionRef?: unknown; input?: unknown };
  if (o.kind !== "function" || typeof o.functionRef !== "string") return undefined;
  const ref = o.functionRef;
  if (ref !== ON_EVENT && !ref.endsWith(`/${ON_EVENT}`) && !ref.endsWith(`.${ON_EVENT}`)) return undefined;
  const params = { ...(o.input as object | undefined), ...(lowered ? (edge.parameters as object | undefined) : {}) } as Record<string, { binding?: unknown }>;
  let listens = false;
  let name: string | undefined;
  for (const param of Object.values(params)) {
    const value = literalOf(param?.binding);
    if (value === VAR_CHANGED) listens = true;
    else if (typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { var?: unknown }).var === "string") {
      name = (value as { var: string }).var;
    }
  }
  return listens && name !== undefined ? { name } : undefined;
}

/** The literal a binding is — a `text`/`json` leaf, or an object literal lowered to a record edge — or `undefined`. */
function literalOf(binding: unknown): unknown {
  if (typeof binding !== "object" || binding === null) return undefined;
  if ("text" in binding) return (binding as { text: unknown }).text;
  if ("json" in binding) return (binding as { json: unknown }).json;
  const op = (binding as { op?: unknown }).op;
  if (typeof op !== "object" || op === null) return undefined;
  const edge = op as { kind?: unknown; functionRef?: unknown; input?: Record<string, { binding?: unknown }> };
  if (edge.kind !== "function" || edge.functionRef !== RESOLVER_REFS.record || edge.input === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, param] of Object.entries(edge.input)) {
    const value = literalOf(param?.binding);
    if (value === undefined) return undefined;
    out[key] = value;
  }
  return out;
}

/**
 * A value as JSON, for a schema to check — `undefined` when it has no JSON reading (a cycle, a Map,
 * a Set, an `undefined` inside it), which a JSON Schema has nothing to say about.
 */
export function jsonProjection(value: unknown): JsonValue | undefined {
  const onPath = new Set<object>();
  let ok = true;
  const project = (v: unknown): JsonValue | undefined => {
    if (!ok) return undefined;
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") return v;
    const kind = heapKindOf(v);
    if (kind === "date") return Number.isNaN((v as Date).getTime()) ? null : (v as Date).toISOString();
    if (kind !== "array" && kind !== "object") {
      ok = false;
      return undefined;
    }
    const obj = v as object;
    if (onPath.has(obj)) {
      ok = false;
      return undefined;
    }
    onPath.add(obj);
    try {
      if (kind === "array") return (obj as unknown[]).map((e) => project(e) ?? null);
      const out: Record<string, JsonValue> = {};
      for (const key of Object.keys(obj)) {
        const projected = project((obj as Record<string, unknown>)[key]);
        if (projected !== undefined) out[key] = projected;
      }
      return out;
    } finally {
      onPath.delete(obj);
    }
  };
  const projected = project(value);
  return ok ? projected : undefined;
}

/**
 * Fold a journal into the heap's last recorded state (SPEC §4.8, "Restoring"): from the last
 * `heap.snapshot`, then every `var.declared`, `var.written` and segment write after it, in journal
 * order, the later record of an object winning. What `WorkflowEngine.loadRun` is handed as `heap`.
 */
export function heapImageOf(journal: Iterable<EngineEvent | { event: EngineEvent }>): HeapImage {
  let objects: HeapObjects = {};
  let versions: Record<string, number> = {};
  const merge = (more: HeapObjects | undefined): void => {
    if (more !== undefined) objects = { ...objects, ...more };
  };
  for (const entry of journal) {
    const event = "event" in entry ? entry.event : entry;
    switch (event.type) {
      case "heap.snapshot":
        objects = { ...event.objects, ...event.scopes };
        versions = { ...event.versions };
        break;
      case "var.declared":
      case "var.written":
        merge(event.objects);
        versions[event.key] = event.version;
        break;
      case "operation.completed":
      case "operation.failed":
        for (const write of event.writes ?? []) {
          merge(write.objects);
          versions[write.key] = write.version;
        }
        break;
      default:
        break;
    }
  }
  return { objects, versions };
}
