/**
 * GENERIC SIGNATURES — a registered function whose result type depends on what it is passed (SPEC §7.5.8).
 *
 * A signature's slot schemas may hold PARAMETER HOLES, `{ "$param": "R" }` — the same type variables
 * `@declarative-ai/json`'s templates carry. Such a signature is generic, the way
 * `function f<T, R>(component: (props: T & { onSubmit: (value: R) => void }) => void, props: T): R` is:
 * the variables are BOUND at each call by matching the types of the arguments passed against the slot
 * schemas that mention them, and the call's result is the output schema with the bindings put in.
 *
 * Binding is structural matching, never solving: a hole meets the type standing where it stands, a
 * callable meets a callable slot by slot, an object meets an object property by property. The first
 * type a variable meets is its binding; every argument is then checked against its slot as resolved,
 * which is where two arguments disagreeing about one variable surface. A variable nothing binds
 * collapses to the universal schema — the generic floor `resolveTypes` already defines — so an
 * argument whose type is unknown leaves the result unknown rather than wrong.
 *
 * One more form than a template has, for the case the variable is "the REST of a callable's
 * parameters": a callable schema may carry `"$rest": { "$param": "T" }`, binding `T` to the object of
 * every parameter the matched callable declares that the template does not name. It is how `T &
 * { onSubmit … }` is written when parameters are named slots: the slots the template names are
 * matched, the rest are `T`.
 *
 * Only the TYPING is generic. What runs is the same operation as ever, so the loader hands the engine
 * slots with every hole collapsed ({@link concreteSchema}), and a checker that knows nothing of type
 * variables never meets one.
 */
import { collapseHoles, collectParams, isParamHole, resolveTypes, type SchemaDocument } from "@declarative-ai/json";
import { isCallableKind, type InlineFamily, type JsonSchema, type JsonValue, type Signature } from "@declarative-ai/exec";
import { isSubschema, type Schema } from "@declarative-ai/validate";

/** The key a callable schema binds "its other parameters" under. */
export const REST_KEY = "$rest";

/** How a checker finds the signature a registered function declares. */
export type SignatureLookup = (functionRef: string) => Signature<InlineFamily> | undefined;

type Slot = { kind?: string; schema?: unknown; optional?: boolean; binding?: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Whether a signature mentions a type variable anywhere — the one thing that makes it generic. */
export function isGenericSignature(signature: Signature<InlineFamily> | undefined): signature is Signature<InlineFamily> {
  if (signature === undefined) return false;
  const holes = new Set<string>();
  for (const slot of Object.values(signature.input)) collectParams(slot.schema, holes);
  collectParams(signature.output.schema, holes);
  return holes.size > 0;
}

/** A schema with its type variables gone: every hole the universal schema, every `$rest` dropped. */
export function concreteSchema<S>(schema: S): S {
  if (schema === undefined) return schema;
  return dropRest(collapseHoles(schema as unknown as SchemaDocument)) as unknown as S;
}

function dropRest(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(dropRest);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) if (k !== REST_KEY) out[k] = dropRest(v);
  return out;
}

const isUniversal = (s: unknown): boolean => s === undefined || (isRecord(s) && Object.keys(s).length === 0);

/** The callable a slot's type is, read as a template: the slot's kind with its schema's halves. */
function callableTemplate(slot: Slot): Record<string, unknown> | undefined {
  if (!isCallableKind(slot.kind)) return isRecord(slot.schema) && isCallableKind(slot.schema.kind) ? slot.schema : undefined;
  return isRecord(slot.schema) ? slot.schema : {};
}

/** An ACTUAL callable type — what an argument infers to when it is an operation as a value. */
function actualCallable(schema: unknown): { input?: Record<string, Slot>; output?: Slot } | undefined {
  if (!isRecord(schema)) return undefined;
  if (!isCallableKind(schema.kind) && schema.input === undefined && schema.output === undefined) return undefined;
  return {
    ...(isRecord(schema.input) ? { input: schema.input as Record<string, Slot> } : {}),
    ...(isRecord(schema.output) ? { output: schema.output as Slot } : {}),
  };
}

/** The type of one actual slot: a callable-kind slot's schema stamped with its kind, so it reads as callable. */
function slotType(slot: Slot): unknown {
  if (isCallableKind(slot.kind)) return { kind: slot.kind, ...(isRecord(slot.schema) ? slot.schema : {}) };
  return slot.schema;
}

/** Bind the variables `template` mentions from the type `actual` standing in its place. */
function bind(template: unknown, actual: unknown, out: Record<string, SchemaDocument>): void {
  if (isUniversal(actual)) return;
  if (isParamHole(template)) {
    const name = template.$param;
    if (!Object.prototype.hasOwnProperty.call(out, name)) out[name] = actual as SchemaDocument;
    return;
  }
  if (!isRecord(template) || !isRecord(actual)) return;
  const callable = isCallableKind(template.kind) || template[REST_KEY] !== undefined ? template : undefined;
  if (callable !== undefined) {
    bindCallable(callable, actual, out);
    return;
  }
  if (isRecord(template.properties) && isRecord(actual.properties)) {
    for (const [name, sub] of Object.entries(template.properties)) bind(sub, actual.properties[name], out);
  }
  if (template.items !== undefined && actual.items !== undefined) bind(template.items, actual.items, out);
  if (isRecord(template.additionalProperties) && isRecord(actual.additionalProperties)) bind(template.additionalProperties, actual.additionalProperties, out);
}

/**
 * A callable template against an actual callable: parameters BY NAME, the way every call in hw binds
 * its arguments, and the result against the result. `$rest` takes what the template did not name.
 */
function bindCallable(template: Record<string, unknown>, actualSchema: unknown, out: Record<string, SchemaDocument>): void {
  const actual = actualCallable(actualSchema);
  if (actual === undefined) return;
  const named = isRecord(template.input) ? (template.input as Record<string, Slot>) : {};
  for (const [name, slot] of Object.entries(named)) {
    const there = actual.input?.[name];
    if (there === undefined) continue;
    bindSlot(slot, slotType(there), out);
  }
  const output = isRecord(template.output) ? (template.output as Slot) : undefined;
  if (output !== undefined && actual.output !== undefined) bindSlot(output, slotType(actual.output), out);
  const rest = template[REST_KEY];
  if (rest !== undefined && actual.input !== undefined) bind(rest, restObject(actual.input, new Set(Object.keys(named))), out);
}

/**
 * The parameters a callable declares beyond `named`, as ONE object type — folded the way a signature's
 * input is folded into the value it takes, and CLOSED, because these are all the parameters there are.
 */
function restObject(input: Record<string, Slot>, named: ReadonlySet<string>): JsonSchema {
  const properties: Record<string, JsonValue> = {};
  const required: string[] = [];
  for (const [name, slot] of Object.entries(input)) {
    if (named.has(name)) continue;
    properties[name] = (slotType(slot) ?? {}) as JsonValue;
    if (slot.optional !== true) required.push(name);
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false };
}

/** One signature slot against the type of what fills it. */
function bindSlot(slot: Slot, actual: unknown, out: Record<string, SchemaDocument>): void {
  const callable = callableTemplate(slot);
  if (callable !== undefined) bindCallable(callable, actual, out);
  else bind(slot.schema, actual, out);
}

/** A generic signature, instantiated for one call. */
export interface Instantiation {
  /** The type variables the arguments bound. */
  bindings: Record<string, JsonSchema>;
  /** What the call returns, with the bindings put in — every unbound variable the universal schema. */
  output: JsonSchema | undefined;
  /** Each DATA slot's type as this call sees it, for checking what is passed into it. */
  input: Record<string, JsonSchema | undefined>;
}

/**
 * Instantiate `signature` for a call passing arguments of these types (a missing or universal one
 * binds nothing). Callable slots are matched first — they are where a variable is most often
 * DETERMINED, as `R` is by the component's `onSubmit` — and data slots after, so a data argument is
 * checked against a variable some callable already fixed rather than fixing it itself.
 */
export function instantiate(signature: Signature<InlineFamily>, args: Readonly<Record<string, JsonSchema | undefined>>): Instantiation {
  const bound: Record<string, SchemaDocument> = {};
  const slots = Object.entries(signature.input) as [string, Slot][];
  const order = [...slots.filter(([, s]) => callableTemplate(s) !== undefined), ...slots.filter(([, s]) => callableTemplate(s) === undefined)];
  for (const [name, slot] of order) bindSlot(slot, args[name], bound);
  const resolve = (s: unknown): JsonSchema | undefined => (s === undefined ? undefined : (dropRest(resolveTypes(s as SchemaDocument, bound)) as JsonSchema));
  const input: Record<string, JsonSchema | undefined> = {};
  for (const [name, slot] of slots) if (callableTemplate(slot) === undefined) input[name] = resolve(slot.schema);
  return { bindings: bound as Record<string, JsonSchema>, output: resolve(signature.output.schema), input };
}

/**
 * The arguments of one call against its instantiated data slots — the check that catches `props`
 * not being what the component takes. Callable slots are skipped: they are what the variables were
 * read off, so they agree with themselves by construction.
 */
export function genericArgumentIssues(
  functionRef: string,
  instance: Instantiation,
  args: Readonly<Record<string, JsonSchema | undefined>>,
): string[] {
  const issues: string[] = [];
  for (const [name, want] of Object.entries(instance.input)) {
    const have = args[name];
    if (have === undefined || isUniversal(have) || want === undefined || isUniversal(want)) continue;
    const check = isSubschema(have as Schema, want as Schema);
    if (!check.ok) issues.push(`'${functionRef}' is passed '${name}' as a type this call does not accept: ${check.reason}`);
  }
  return issues;
}

/** Whether a schema still mentions a type variable — a slot only a generic instantiation can check. */
export function mentionsTypeVariable(schema: unknown): boolean {
  return collectParams(schema).size > 0;
}
