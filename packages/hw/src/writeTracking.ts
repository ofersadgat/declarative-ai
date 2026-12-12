/**
 * Write tracking (SPEC §4.8, SCRIPTS.md §8): how a write INSIDE a variable's object reaches the heap.
 *
 * A scope's proxy sees `x = …`; it cannot see `x.nodes[3].text = "hi"`, `items.push(v)` or
 * `seen.add(id)`. The script compiler can: after every such write in code it compiles, it calls
 * {@link touched} with the OBJECT that was written — not a path — and the heap, which knows every
 * object it holds by identity and which variables reach it, re-serializes that one object at its next
 * record. An alias (`const n = canvas.nodes[i]; n.text = "hi"`), a dynamic index or any depth needs
 * nothing more: the object is the object.
 *
 * Objects are found by identity in a process-wide registry, so a touch needs no engine, no instance
 * and no async context: an object no heap holds is not in it, and touching it does nothing.
 *
 * Code the compiler does not compile — an imported package, a builtin that writes its argument — is
 * HANDED what it is given ({@link handed}): every heap object found in the value is walked in full at
 * the next record, since that code may have written anywhere below it.
 */

/** What a heap answers a touch with. */
export interface TrackingHeap {
  /** `obj` was written: its own record is serialized again at the next flush. */
  touch(obj: object): void;
  /** `obj` was handed to code nobody tracks: everything reachable from it is compared at the next flush. */
  touchDeep(obj: object): void;
}

interface Registry {
  heaps: WeakMap<object, TrackingHeap | TrackingHeap[]>;
  /** Objects that are never searched for heap objects — a scope's proxy, whose every property read is a recorded variable read. */
  opaque: WeakSet<object>;
}

/** On `globalThis` under a registered symbol, so every copy of this module a process loads shares one registry. */
const REGISTRY = Symbol.for("@declarative-ai/hw/writeTracking#registry");

function registry(): Registry {
  const g = globalThis as { [REGISTRY]?: Registry };
  return (g[REGISTRY] ??= { heaps: new WeakMap(), opaque: new WeakSet() });
}

/** @internal — a heap took `obj` in: a touch of it is now the heap's to answer. */
export function registerHeapObject(obj: object, heap: TrackingHeap): void {
  const { heaps } = registry();
  const at = heaps.get(obj);
  if (at === undefined) heaps.set(obj, heap);
  else if (Array.isArray(at)) {
    if (!at.includes(heap)) at.push(heap);
  } else if (at !== heap) heaps.set(obj, [at, heap]);
}

/** @internal — never search `obj` for heap objects (a scope's proxy). */
export function markOpaque(obj: object): void {
  registry().opaque.add(obj);
}

/** Whether some heap holds `obj`. */
export function isHeapObject(obj: unknown): boolean {
  return obj !== null && typeof obj === "object" && registry().heaps.has(obj);
}

/**
 * `obj` was WRITTEN — a property set or deleted, an element pushed, an entry added. A no-op for a
 * primitive and for an object no heap holds; otherwise one Set add on each heap holding it.
 */
export function touched(obj: unknown): void {
  if (obj === null || typeof obj !== "object") return;
  const at = registry().heaps.get(obj);
  if (at === undefined) return;
  if (Array.isArray(at)) for (const heap of at) heap.touch(obj);
  else at.touch(obj);
}

/** A write's VALUE, with the objects it wrote touched after it — what compiled code wraps a write in. */
export function wrote<T>(value: T, ...objects: unknown[]): T {
  for (const obj of objects) touched(obj);
  return value;
}

/**
 * The heap objects in `value`: `value` itself when a heap holds it, else the heap objects found by
 * searching it — an array, a Map, a Set, or an object's own data properties (a class instance's
 * fields included, since code that is handed one may write what its fields hold). A heap object is
 * not searched further: the heap walks it in full.
 */
export function heapObjectsIn(value: unknown): object[] {
  if (value === null || typeof value !== "object") return [];
  const { heaps, opaque } = registry();
  if (heaps.has(value)) return [value];
  const found: object[] = [];
  const seen = new Set<object>();
  const stack: object[] = [value];
  while (stack.length > 0) {
    const obj = stack.pop()!;
    if (seen.has(obj) || opaque.has(obj)) continue;
    seen.add(obj);
    if (heaps.has(obj)) {
      found.push(obj);
      continue;
    }
    const push = (v: unknown): void => {
      if (v !== null && typeof v === "object") stack.push(v);
    };
    if (Array.isArray(obj)) {
      for (const v of obj) push(v);
      continue;
    }
    const tag = Object.prototype.toString.call(obj);
    if (tag === "[object Map]") {
      for (const [k, v] of obj as Map<unknown, unknown>) {
        push(k);
        push(v);
      }
      continue;
    }
    if (tag === "[object Set]") {
      for (const v of obj as Set<unknown>) push(v);
      continue;
    }
    // Own DATA properties only: a getter is code, and reading one here would run it.
    for (const key of Object.keys(obj)) {
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (descriptor !== undefined && "value" in descriptor) push(descriptor.value);
    }
  }
  return found;
}

/** Hand the heap objects in `value` to code nobody tracks — see {@link TrackingHeap.touchDeep}. Answers them. */
export function handObjects(value: unknown): object[] {
  const found = heapObjectsIn(value);
  const { heaps } = registry();
  for (const obj of found) {
    const at = heaps.get(obj);
    if (at === undefined) continue;
    if (Array.isArray(at)) for (const heap of at) heap.touchDeep(obj);
    else at.touchDeep(obj);
  }
  return found;
}

/** How the heap treats a value: a primitive it writes inline, an object kind it writes by id, or `undefined` for one it cannot write. */
export type HeapKind = "primitive" | "array" | "object" | "date" | "map" | "set";

export function heapKindOf(v: unknown): HeapKind | undefined {
  if (v === undefined || v === null || typeof v === "boolean" || typeof v === "string" || typeof v === "number") return "primitive";
  if (typeof v !== "object") return undefined;
  if (Array.isArray(v)) return "array";
  const tag = Object.prototype.toString.call(v);
  if (tag === "[object Date]") return "date";
  if (tag === "[object Map]") return "map";
  if (tag === "[object Set]") return "set";
  // A PLAIN object, from any realm: its prototype is null, or an `Object.prototype` (whose own is null).
  const proto = Object.getPrototypeOf(v) as object | null;
  return proto === null || Object.getPrototypeOf(proto) === null ? "object" : undefined;
}

export function childrenOf(obj: object, kind: HeapKind | undefined): unknown[] {
  if (kind === "array") return [...(obj as unknown[])];
  if (kind === "map") return [...(obj as Map<unknown, unknown>)].flat();
  if (kind === "set") return [...(obj as Set<unknown>)];
  if (kind === "object") return Object.keys(obj).map((k) => (obj as Record<string, unknown>)[k]);
  return [];
}

/**
 * Whether the method `name` called on `receiver` may be code nobody tracks: any method of an object
 * that is not a heap kind (a class instance, a module's namespace, a function), and a function a PLAIN
 * object holds itself — it may have come from anywhere. An array's, a `Map`'s, a `Set`'s or a `Date`'s
 * methods are the builtins', and the compiler already touches a receiver whose method writes it
 * (`push`, `set`, `add`, …); so are the methods every plain object inherits. `name` unknown (a computed
 * key): a plain object's method is foreign. Saying foreign when it is not costs a walk, never a miss.
 */
export function isForeignReceiver(receiver: unknown, name?: PropertyKey): boolean {
  if (receiver === null || (typeof receiver !== "object" && typeof receiver !== "function")) return false;
  if (typeof receiver === "function") return true;
  if (registry().opaque.has(receiver)) return false;
  const kind = heapKindOf(receiver);
  if (kind === undefined) return true;
  if (kind !== "object") return false;
  if (name === undefined) return true;
  // Its OWN property, read without calling a getter: what it inherits is `Object.prototype`'s, or nothing.
  const own = Object.getOwnPropertyDescriptor(receiver, name);
  return own !== undefined && (own.get !== undefined || own.set !== undefined || typeof own.value === "function");
}

/** Set when verification found a write tracking missed — see `VarSpace` and `takeWriteTrackingMisses`. */
const MISSES = Symbol.for("@declarative-ai/hw/writeTracking#misses");

/** @internal — record a miss verification found. */
export function recordTrackingMiss(message: string): void {
  const g = globalThis as { [MISSES]?: string[] };
  (g[MISSES] ??= []).push(message);
}

/**
 * The writes verification found that tracking missed since the last call, and forget them — what a
 * test asserts is empty. Verification is on with `vars.verifyTracking`, or `HW_VERIFY_TRACKING=1`.
 */
export function takeWriteTrackingMisses(): string[] {
  const g = globalThis as { [MISSES]?: string[] };
  const misses = g[MISSES] ?? [];
  g[MISSES] = [];
  return misses;
}
