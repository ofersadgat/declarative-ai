/**
 * Expression TYPE INFERENCE (API.md, "Expression language & inference") — the reason the `{ expr }` binding leaf is not a
 * typing hole.
 *
 * The DSL is small (literals, member access, comparison/boolean/arithmetic operators, a
 * conditional) and every namespace it can touch carries a schema, so a result type is computable:
 * member access projects property schemas, each operator has a fixed signature (comparison →
 * boolean, logical → the join of its branches, `!` → boolean), and an unknown reference degrades
 * to the universal schema rather than failing.
 *
 * Semantically an expression IS a pure `FunctionOp` producer whose output schema is the inferred
 * type — so ordinary `isSubschema` binding checking applies to expr leaves with no special case,
 * and a guard is checked by requiring its inference to be `boolean` (strict: no truthiness
 * coercion). A declared `schema` on an expr leaf is an ASSERTION checked against the inferred
 * type, not the only source of typing.
 */
import type { CallableSchema, InlineFamily, JsonSchema, JsonValue, Operation, Parameter, Ref } from "@declarative-ai/exec";
import { genericArgumentIssues, instantiate, isGenericSignature, type SignatureLookup } from "./generic.js";
import { callablePositionalOrder, callableSchemaOf, isCallableSchema } from "@declarative-ai/exec";
import { isSubschema, schemaOfValue, type Schema } from "@declarative-ai/validate";
import { BUILTIN_PARAMS } from "./builtins.js";
import { applySugar, canonicalOperation, isSpread, OPERATOR_PARAMS, pathOf, receiverCallOf, selfPathOf, type Expr } from "./expr.js";
import { RESOLVER_REF_SET, RESOLVER_REFS } from "./format.js";
import { applyArgumentNames, pathOfRef } from "./lowerExpr.js";

/** The universal schema — "any value" (what an unconstrained slot accepts). */
export const ANY_SCHEMA: JsonSchema = {};
const BOOLEAN: JsonSchema = { type: "boolean" };
const NUMBER: JsonSchema = { type: "number" };
const INTEGER: JsonSchema = { type: "integer" };
const STRING: JsonSchema = { type: "string" };
/** One conversation turn, and the array `messages()` yields. Mirrors the engine's `Turn`. */
const TURN: JsonSchema = {
  type: "object",
  properties: { role: { type: "string", enum: ["user", "assistant"] }, content: { type: "string" } },
  required: ["role", "content"],
  additionalProperties: false,
};
const TURNS: JsonSchema = { type: "array", items: TURN };
const NULL: JsonSchema = { type: "null" };

/** True when a schema constrains nothing — the inference result for an unknown reference. */
export function isUniversalSchema(s: JsonSchema | undefined): boolean {
  return s === undefined || Object.keys(s).length === 0;
}

/**
 * The typed namespaces an expression may read. Each maps a root name (`inputs`, `children`, …) to
 * a schema for that namespace, so member access is plain property projection. The validator builds
 * this from the state's declared slots; guard-only scalars (`run`, `limits`) get number schemas.
 */
export type ExprScope = Record<string, JsonSchema>;

export interface InferResult {
  schema: JsonSchema;
  /** Reference paths whose target could not be resolved in the scope — reported as errors by the
   *  validator (a typo'd reference is a mistake, not an `any`). */
  unresolved: string[][];
  /**
   * What inference found WRONG beyond a bad path: a call through a value that is not callable, an
   * argument a callee's signature refuses, a required parameter nothing passes (SPEC §6.2). Reported
   * as errors by the validator.
   */
  issues: string[];
  /** A call through an UNTYPED callable — legal, unchecked, and said out loud (SPEC §7.5.2). */
  warnings: string[];
}

/** The mutable report an inference walk fills — one per top-level call. */
interface Report {
  unresolved: string[][];
  issues: string[];
  warnings: string[];
  /** The signatures registered functions declare — what a GENERIC call is instantiated from (SPEC §7.5.8). */
  signatureOf?: SignatureLookup;
}

function newReport(signatureOf?: SignatureLookup): Report {
  return { unresolved: [], issues: [], warnings: [], ...(signatureOf !== undefined ? { signatureOf } : {}) };
}

/** Infer the result type of a parsed expression against a typed scope. */
export function inferExpression(expr: Expr, scope: ExprScope): InferResult {
  const report = newReport();
  const schema = infer(expr, scope, report);
  return { schema, ...report };
}

/**
 * Infer the result type of a LOWERED expression — the same inference over the producer tree
 * (EXPRESSIONS.md §1) rather than over the AST.
 *
 * This is what keeps `{ expr }` from becoming a typing hole once it stops carrying a source string:
 * the inferred type IS the leaf's producer schema, so ordinary `isSubschema` binding checking still
 * applies with no special case, and a guard is still checked by requiring `boolean` strictly.
 *
 * The rules are the AST ones, reached structurally — every operator projects, joins or returns
 * boolean exactly as its resolver computes, because both read the same `projectProperty` and
 * `joinSchemas`. Anything that is not one of the operator resolvers (a literal leaf aside) infers to
 * the universal schema: an embedded operation carries its own contract, and guessing at one here
 * would be worse than admitting it is unknown.
 */
export function inferRef(ref: Ref<InlineFamily>, scope: ExprScope, signatureOf?: SignatureLookup): InferResult {
  const report = newReport(signatureOf);
  const schema = inferOne(ref, scope, report);
  return { schema, ...report };
}

/** The inline family's deref is the identity — a slot's `schema` IS the document. */
const inlineSchema = (schema: JsonSchema): JsonSchema => schema;

function inferOne(ref: Ref<InlineFamily>, scope: ExprScope, report: Report): JsonSchema {
  const { unresolved } = report;
  if ("text" in ref) return literalSchema(ref.text);
  if ("json" in ref) {
    const v = ref.json;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return literalSchema(v);
    // A literal ARRAY is typed exactly, as the binding checker types one: it is where every array an
    // expression writes starts (`[a, b]` lowers to `append(append([], a), b)`), and reading it as
    // unknown widened every such array's items to unknown with it.
    return Array.isArray(v) ? schemaOfValue(v) : ANY_SCHEMA;
  }
  if (!("op" in ref)) return ANY_SCHEMA;
  const producer = ref.op;
  // A local child key names a producer whose schema is the CONSUMER's business, not the expression's.
  if (typeof producer === "string") return ANY_SCHEMA;
  // An EMBEDDED operation — a document, a module symbol, a registry entry, reached by name. UNCALLED
  // (no arguments bound) it is the operation as a VALUE, and its type is its own contract (SPEC
  // §4.1): what `map(xs, classify)` passes, and what a `function`-kind slot receives. CALLED, its
  // type is what it returns — which is what makes `classify(x) === 'y'` checkable rather than any.
  if (producer.kind !== "function" || !RESOLVER_REF_SET.has(producer.functionRef)) {
    if (ref.parameters === undefined && producer.spread === undefined) {
      return callableSchemaOf(producer, inlineSchema) as unknown as JsonSchema;
    }
    const generic = producer.kind === "function" ? genericResult(producer, ref.parameters, scope, report) : undefined;
    return generic ?? producer.output.schema ?? ANY_SCHEMA;
  }
  const operand = (name: string): JsonSchema => {
    const binding = producer.input[name]?.binding;
    return binding === undefined ? ANY_SCHEMA : inferOne(binding, scope, report);
  };

  switch (producer.functionRef) {
    case RESOLVER_REFS.context: {
      const binding = producer.input.name?.binding;
      const name = binding !== undefined && "text" in binding ? binding.text : undefined;
      if (name === undefined) return ANY_SCHEMA;
      const s = scope[name];
      if (s === undefined) {
        unresolved.push([name]);
        return ANY_SCHEMA;
      }
      return s;
    }
    case RESOLVER_REFS.apply: {
      // A call THROUGH a value (SPEC §6.2): the callee's type is its signature, and the arguments
      // are checked against it exactly as a named call's are against a declaration.
      const calleeBinding = producer.input.callee?.binding;
      const callee = calleeBinding === undefined ? undefined : pathOfRef(calleeBinding);
      const args = applyArgumentNames(producer.input).map(operand);
      return applyResult(operand("callee"), args, (producer.spread ?? []).length, report, callee === undefined ? "a call through a value" : `a call through '.${callee.join(".")}'`);
    }
    case RESOLVER_REFS.member: {
      const propBinding = producer.input.prop?.binding;
      const prop = propBinding !== undefined && "text" in propBinding ? propBinding.text : undefined;
      const base = operand("value");
      if (prop === undefined) return ANY_SCHEMA;
      const projected = projectProperty(base, prop);
      if (projected === undefined) {
        // Only report a MISSING property when the base was actually typed — projecting off an
        // already-universal schema is legitimately unknown, not a mistake.
        if (!isUniversalSchema(base)) {
          const path = pathOfRef(ref);
          if (path) unresolved.push(path);
        }
        return ANY_SCHEMA;
      }
      return projected;
    }
    case RESOLVER_REFS.conversation:
      // `messages(s)` is an array of turns, TYPED — so `at(messages(s), -1).content` checks and
      // `.text` is a lint error rather than a comparison that is quietly always false. The same
      // property `run.cursor` has, and the reason for typing a closed shape at all.
      operand("session");
      return TURNS;
    case RESOLVER_REFS.not:
      operand("value");
      return BOOLEAN; // `!x` is boolean whatever `x` is
    case RESOLVER_REFS.eq:
    case RESOLVER_REFS.ne:
    case RESOLVER_REFS.strictEq:
    case RESOLVER_REFS.strictNe:
    case RESOLVER_REFS.lt:
    case RESOLVER_REFS.le:
    case RESOLVER_REFS.gt:
    case RESOLVER_REFS.ge:
      operand("left");
      operand("right");
      return BOOLEAN; // every modeled binary operator is a comparison
    case RESOLVER_REFS.and:
    case RESOLVER_REFS.or:
      // `a && b` / `a || b` yield one of their operand types (JS semantics), so the result is their
      // join — which for differing types widens to the universal schema.
      return joinSchemas(operand("left"), operand("right"));
    case RESOLVER_REFS.cond:
      operand("test");
      return joinSchemas(operand("then"), operand("else"));
    case RESOLVER_REFS.record:
      // An object literal types as the object it is: one property per input slot, closed, and
      // required — every key it declares is a key it has, which is what lets a call's options bag be
      // checked against the parameter it fills instead of widening to the universal schema.
      return recordSchema(Object.keys(producer.input).map((name) => [name, operand(name)]));
    default: {
      // A BUILT-IN, reached by its own name — `add`, `pluck`, `maxBy`. Its arguments are bound to the
      // ordered parameter names §3.3 gives it, so reading them back is the same positional mapping the
      // lowering used, in reverse. Anything else is an operation document whose declared output is not
      // in this scope: unknown rather than wrong.
      const params = BUILTIN_PARAMS[producer.functionRef];
      if (params === undefined) return ANY_SCHEMA;
      return builtinResult(producer.functionRef, params.map(operand)) ?? ANY_SCHEMA;
    }
  }
}

/**
 * The result of a call to a registered function whose signature is GENERIC (SPEC §7.5.8): its type
 * variables bound from what this call passes, the arguments checked against the slots as bound.
 * `undefined` for any other call, which is typed by its declared output as before.
 */
function genericResult(
  producer: Operation<InlineFamily>,
  parameters: Readonly<Record<string, Parameter<InlineFamily>>> | undefined,
  scope: ExprScope,
  report: Report,
): JsonSchema | undefined {
  if (producer.kind !== "function") return undefined;
  const signature = report.signatureOf?.(producer.functionRef);
  if (!isGenericSignature(signature)) return undefined;
  // An argument is bound either into the slot itself (a state's `args`) or beside the edge (a call in
  // an expression). Its type is read with a scratch report: what is wrong inside an argument is that
  // argument's finding, reported where it is checked, not once more for every call it sits in.
  const args: Record<string, JsonSchema> = {};
  for (const name of Object.keys(signature.input)) {
    const binding = parameters?.[name]?.binding ?? producer.input[name]?.binding;
    if (binding !== undefined) args[name] = inferOne(binding, scope, newReport(report.signatureOf));
  }
  const instance = instantiate(signature, args);
  report.issues.push(...genericArgumentIssues(producer.functionRef, instance, args));
  return instance.output ?? ANY_SCHEMA;
}

/**
 * The result of applying a callable of type `callee` to arguments of these types (SPEC §6.2).
 *
 * The one rule both inference walks share — the AST's `call` node and the lowered `op.apply` edge —
 * so the two cannot disagree about what a call through a value means. A typed callee is checked
 * both ways: an argument its signature refuses is an issue, and so is a required parameter nothing
 * passes; a callee that is not callable is an issue; an UNTYPED callee is the degradation §7.5.2
 * defines — legal, unchecked, and reported as a warning naming the call.
 */
function applyResult(callee: JsonSchema, args: readonly JsonSchema[], spreads: number, report: Report, what: string): JsonSchema {
  // "Some callable" — a slot typed by kind alone — is as untyped as no type at all (SPEC §4.1).
  if (isUniversalSchema(callee) || (isCallableSchema(callee) && callee.input === undefined && callee.output === undefined)) {
    report.warnings.push(`${what} applies an untyped callable, so its arguments and its result are not checked`);
    return ANY_SCHEMA;
  }
  if (!isCallableSchema(callee)) {
    report.issues.push(`${what} applies a value that is not callable — it is ${describe(callee)}`);
    return ANY_SCHEMA;
  }
  const signature: CallableSchema = callee;
  const input = signature.input;
  if (input !== undefined) {
    const order = callablePositionalOrder(signature);
    if (args.length > order.length) {
      report.issues.push(
        `${what} takes ${order.length === 0 ? "no arguments" : `${order.length} argument${order.length === 1 ? "" : "s"} (${order.join(", ")})`}, but ${args.length} were given`,
      );
    }
    args.forEach((arg, i) => {
      const name = order[i];
      const want = name === undefined ? undefined : input[name]?.schema;
      if (want === undefined || isUniversalSchema(want) || isUniversalSchema(arg)) return;
      const r = isSubschema(arg as Schema, want as Schema);
      if (!r.ok) report.issues.push(`${what} passes argument '${name}' as a type the callable does not accept: ${r.reason}`);
    });
    // A spread may fill anything by name, and its keys are only knowable from its type — so only a
    // call with NO spread can be told it left a required parameter unfilled.
    if (spreads === 0) {
      for (const [name, slot] of Object.entries(input)) {
        const at = order.indexOf(name);
        if (slot.optional !== true && (at < 0 || at >= args.length)) report.issues.push(`${what} does not pass '${name}', which the callable requires`);
      }
    }
  }
  return signature.output?.schema ?? ANY_SCHEMA;
}

/** A schema, for a message. */
function describe(s: JsonSchema): string {
  return typeof s.type === "string" ? `a ${s.type}` : JSON.stringify(s);
}

function infer(expr: Expr, scope: ExprScope, report: Report): JsonSchema {
  const { unresolved } = report;
  switch (expr.type) {
    case "lit":
      return literalSchema(expr.value);
    case "self":
      // The scope IS this state's runtime data, so the self root types as an object over it and
      // `.inputs.n` is ordinary property projection from there. Reporting an unknown namespace stays
      // the `member` case's job, which is where it always was — `inputs` used to be an `ident`, and
      // it is now the first projection off this.
      return { type: "object", properties: { ...scope } };
    case "ident":
      // A bare name is a reference to a document, whose declared output is not in this scope. Its
      // type is knowable only once the loader has resolved it, so it is unknown here rather than
      // wrong — the same answer §3 gives a call's result.
      return ANY_SCHEMA;
    case "member": {
      // A bare dotted path is one NAME, not a projection: `lib.helpers.trim` is a reference the
      // loader resolves whole. Projecting into it here would report a missing property on a document
      // this scope has never heard of.
      if (expr.obj.type !== "self" && pathOf(expr) !== undefined) return ANY_SCHEMA;
      const base = infer(expr.obj, scope, report);
      const projected = projectProperty(base, expr.prop);
      if (projected === undefined) {
        // Only report a MISSING property when the base was actually typed — projecting off an
        // already-universal schema is legitimately unknown, not a mistake.
        const path = selfPathOf(expr);
        if (!isUniversalSchema(base) && path) unresolved.push(path);
        return ANY_SCHEMA;
      }
      return projected;
    }
    case "apply": {
      // Every argument is inferred whatever the operation is, so a bad reference inside one is still
      // reported. The RESULT depends on which operation: the built-ins have known signatures, and
      // anything else is a reference to an operation document whose declared output is not in this
      // scope — unknown rather than wrong, until the loader has resolved it.
      //
      // A SPREAD's operand is inferred for that first reason and then dropped, because the cases
      // below index their operands: every one of them is written as syntax (`!x`, `a && b`, `a ? b :
      // c`), which has no argument list to spread into, so `args[0]` must keep meaning "the first
      // thing the author wrote in that position" rather than "the first entry, whatever kind".
      const args: JsonSchema[] = [];
      for (const a of expr.args) {
        const schema = infer(isSpread(a) ? a.value : a, scope, report);
        if (!isSpread(a)) args.push(schema);
      }
      switch (expr.op) {
        case RESOLVER_REFS.conversation:
          return TURNS; // `messages(s)` — see the tree case below, which must agree
        case RESOLVER_REFS.not:
          return BOOLEAN; // `!x` is boolean whatever `x` is
        case RESOLVER_REFS.and:
        case RESOLVER_REFS.or:
          // These yield one of their OPERAND types (JS semantics), so the result is their join —
          // which for differing types widens to the universal schema.
          return joinSchemas(args[0] ?? ANY_SCHEMA, args[1] ?? ANY_SCHEMA);
        case RESOLVER_REFS.cond:
          return joinSchemas(args[1] ?? ANY_SCHEMA, args[2] ?? ANY_SCHEMA);
        case RESOLVER_REFS.eq:
        case RESOLVER_REFS.ne:
        case RESOLVER_REFS.strictEq:
        case RESOLVER_REFS.strictNe:
        case RESOLVER_REFS.lt:
        case RESOLVER_REFS.le:
        case RESOLVER_REFS.gt:
        case RESOLVER_REFS.ge:
          return BOOLEAN; // every built-in comparison is one
        default:
          // A built-in by name, typed from the same table the lowered walk reads — one table, so the
          // two paths cannot drift. Anything else is a document reference, unknown until the loader
          // has resolved it.
          return builtinResult(expr.op, args) ?? ANY_SCHEMA;
      }
    }
    case "call": {
      // `recv.name(args)` is `name(recv, args)` unless the receiver's TYPE has a property `name` —
      // then it is what it always was, a call of a callable value (NAMES.md §8). Decided here by the
      // inferred type, quietly: a property that is not there is not "an unresolved reference" when
      // the word after the dot names an operation instead.
      const receiver = receiverCallOf(expr);
      if (receiver !== undefined) {
        const recv = infer(receiver.recv, scope, newReport());
        // The SAME question lowering asks (`declaresProperty`), so what is checked is what runs: a
        // callable value is one a state's `inputs` DECLARE — a slot, or a property its schema names —
        // and nothing else. A child's output that happens to have a property called `max` does not
        // turn `.children.k.output.stats.max()` into a call of it: lowering cannot see that type, so
        // it lowers the built-in, and reading the type here would check a program that never runs.
        const declared = selfPathOf(receiver.recv)?.[0] === "inputs" && declaresOwn(recv, receiver.name);
        // A built-in's name settles it outright. Any other word is an operation only if the search
        // path says so, which inference cannot ask — so it is taken as one when the receiver's type
        // is known and has no such property, and otherwise keeps the older reading and its "untyped
        // callable" warning rather than vanishing into `any`.
        const operation = OPERATOR_PARAMS[canonicalOperation(receiver.name)] !== undefined || (!isUniversalSchema(recv) && projectProperty(recv, receiver.name) === undefined);
        if (!declared && operation) {
          return infer(applySugar(receiver.name, [receiver.recv, ...expr.args]), scope, report);
        }
      }
      // A call THROUGH a value: the callee's type comes from the scope — the declared signature of
      // the input or field it reads — and the same rule the lowered walk applies decides the rest.
      const callee = infer(expr.callee, scope, report);
      const args: JsonSchema[] = [];
      let spreads = 0;
      for (const a of expr.args) {
        const schema = infer(isSpread(a) ? a.value : a, scope, report);
        if (isSpread(a)) spreads++;
        else args.push(schema);
      }
      const path = selfPathOf(expr.callee);
      return applyResult(callee, args, spreads, report, path === undefined ? "a call through a value" : `a call through '.${path.join(".")}'`);
    }
    case "object":
      // The same schema the lowered walk builds, from the same helper — the two paths type an object
      // literal identically because there is one place that says what its type is.
      return recordSchema(expr.entries.map((entry) => [entry.key, infer(entry.value, scope, report)]));
    case "array": {
      // An array of the JOIN of its items — what the lowered `append` chain computes, typed the way
      // the two lazy operators type their operands.
      const items = expr.items.map((item) => infer(item, scope, report));
      const joined = items.length === 0 ? ANY_SCHEMA : items.reduce((a, b) => joinSchemas(a, b));
      return { type: "array", items: joined as JsonValue };
    }
    case "lambda":
      // Lowering refuses a lambda at run time, so a load that got this far never runs one; nothing
      // can be said about it as a value.
      return ANY_SCHEMA;
  }
}

/**
 * An object literal's type: one property per entry, closed and required.
 *
 * CLOSED because the literal is the whole object — there is no later step that could add a key, so
 * `additionalProperties: false` is a fact about it rather than a restriction placed on it. REQUIRED
 * for the same reason: a key written down is a key present.
 */
function recordSchema(entries: readonly (readonly [string, JsonSchema])[]): JsonSchema {
  const properties: Record<string, JsonValue> = {};
  for (const [name, schema] of entries) properties[name] = schema as JsonValue;
  return { type: "object", properties, required: entries.map(([name]) => name), additionalProperties: false };
}

/**
 * An array schema's element type, or the universal schema when it declares none. A TUPLE with no
 * `items` (an operation list's result, SPEC §7.1d) has the join of its positions as its element type.
 */
function itemsOf(s: JsonSchema): JsonSchema {
  const items = s.items;
  if (items !== null && typeof items === "object" && !Array.isArray(items)) return items as JsonSchema;
  const tuple = tupleOf(s);
  return tuple !== undefined && tuple.length > 0 ? tuple.reduce(joinSchemas) : ANY_SCHEMA;
}

/** A tuple schema's positions (`prefixItems`), or undefined when it declares none. */
function tupleOf(s: JsonSchema): JsonSchema[] | undefined {
  const prefix = s.prefixItems;
  return Array.isArray(prefix) ? (prefix as JsonSchema[]) : undefined;
}

/** The position a literal index names in a tuple — counted from the end when negative, as `at` does. */
function tupleAt(s: JsonSchema, index: JsonSchema): JsonSchema | undefined {
  const tuple = tupleOf(s);
  const i = "const" in index ? index.const : undefined;
  if (tuple === undefined || typeof i !== "number" || !Number.isInteger(i)) return undefined;
  return tuple[i < 0 ? tuple.length + i : i];
}

const arrayOf = (items: JsonSchema): JsonSchema => ({ type: "array", items: items as JsonValue });

/** The literal string a schema pins down, for the built-ins that take a KEY NAME as an argument. */
function constStringOf(s: JsonSchema): string | undefined {
  const v = "const" in s ? s.const : undefined;
  return typeof v === "string" ? v : undefined;
}

/**
 * The result type of a built-in (§3), given its ARGUMENT types. `undefined` = not a built-in.
 *
 * One table, read by both inference paths — the AST walk and the lowered-tree walk. They used to
 * agree by having nothing to disagree about: every built-in fell through to the universal schema, so
 * `append(xs, 'a')` bound into an `array of string` slot failed as "producer declares none" and the
 * only way to author it was to drop the consumer's schema. Typing them here is what lets an
 * expression-valued output keep a declared type, which is most of what the lint is for.
 *
 * Precision where it is free and honest: `slice` preserves whichever of string-or-array it was given,
 * `first`/`maxBy`/`find` return the ELEMENT type of their argument, and `pluck` projects the named key
 * off that element when the key is a literal — which is what makes `sum(pluck(scores, 'total'))` check
 * end to end instead of degrading to any at the first hop.
 */
export function builtinResult(name: string, args: readonly JsonSchema[]): JsonSchema | undefined {
  const a = args[0] ?? ANY_SCHEMA;
  const b = args[1] ?? ANY_SCHEMA;
  switch (name) {
    case "add": case "sub": case "mul": case "div": case "mod":
    case "min": case "max": case "abs":
    case "sum": case "avg": case "dot":
      return NUMBER;
    case "round": case "floor": case "ceil": case "len": case "indexOf":
      return INTEGER;
    case "isEmpty": case "startsWith": case "endsWith": case "contains":
    case "isArray": case "isNull": case "any": case "all":
      return BOOLEAN;
    case "trim": case "lower": case "upper": case "replace":
    case "join": case "to_json": case "typeof":
      return STRING;
    case "split": case "keys":
      return arrayOf(STRING);
    case "range":
      return arrayOf(INTEGER);
    case "values":
      return arrayOf(ANY_SCHEMA);
    case "entries":
      return arrayOf(arrayOf(ANY_SCHEMA));
    case "merge": case "pick": case "omit": case "fromEntries":
      return { type: "object" };
    case "reverse": case "sort": case "unique": case "sortBy":
      return a.type === "array" ? a : arrayOf(ANY_SCHEMA);
    case "slice":
      return a.type === "string" ? STRING : a.type === "array" ? a : ANY_SCHEMA;
    case "append": {
      // Onto the EMPTY array the result holds only what was appended — nothing to join it with.
      const empty = Array.isArray(a.const) && a.const.length === 0;
      return arrayOf(empty ? b : joinSchemas(itemsOf(a), b));
    }
    case "flatten": {
      // One level off: the element type of the element type when the elements are arrays, and the
      // element type itself otherwise, since a non-array element is kept as it is.
      const inner = itemsOf(a);
      return arrayOf(inner.type === "array" ? itemsOf(inner) : inner);
    }
    case "concat":
      // Array when either side is one, string otherwise — the implementation's own rule, restated.
      return a.type === "array" || b.type === "array" ? arrayOf(joinSchemas(itemsOf(a), itemsOf(b))) : STRING;
    // A TUPLE read at a literal position is that position's type, not the join of all of them — which
    // is what lets `.operation[1].output.x` check against call 1's return (SPEC §7.1d).
    case "at":
      return tupleAt(a, b) ?? itemsOf(a);
    case "first":
      return tupleAt(a, { const: 0 }) ?? itemsOf(a);
    case "last":
      return tupleAt(a, { const: -1 }) ?? itemsOf(a);
    case "find": case "maxBy": case "minBy":
      return itemsOf(a);
    case "pluck": {
      const key = constStringOf(b);
      const projected = key === undefined ? undefined : projectProperty(itemsOf(a), key);
      return arrayOf(projected ?? ANY_SCHEMA);
    }
    case "coalesce":
      return joinSchemas(a, b);
    // Honestly unknown rather than absent: a dynamic key and a parsed document have no static type,
    // and saying so is different from not having an opinion.
    case "get": case "parse_json":
      return ANY_SCHEMA;
    default:
      return undefined;
  }
}

/**
 * A literal infers to its EXACT value (`const`), not just its type. This is what lets a conditional
 * over literals — `cond ? 'complete' : 'blocked'` — infer as the enum `["complete","blocked"]` and
 * so satisfy an enum-constrained consumer slot, instead of widening to `string` and being
 * conservatively rejected.
 */
function literalSchema(v: string | number | boolean | null): JsonSchema {
  if (v === null) return NULL;
  const type = typeof v === "string" ? "string" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : "boolean";
  return { type, const: v };
}

/** Project one property's schema off an object schema. `undefined` = the schema doesn't declare it. */
/** Does a schema DECLARE this property — name it under `properties`? An open object declares nothing. */
function declaresOwn(base: JsonSchema, prop: string): boolean {
  const props = base.properties;
  return props !== null && typeof props === "object" && !Array.isArray(props) && Object.hasOwn(props, prop);
}

function projectProperty(base: JsonSchema, prop: string): JsonSchema | undefined {
  // `.length` is the ONE property an array or a string exposes — the evaluator says so, and nothing
  // else about those types is readable in this DSL. Without a projection for it `inputs.items.length`
  // resolved to nothing, which the validator reports as a bad reference: `when: "inputs.items.length
  // > 0"` was unauthorable even though it evaluates perfectly well.
  if (prop === "length" && (base.type === "array" || base.type === "string")) return INTEGER;
  const props = base.properties;
  if (props !== null && typeof props === "object" && !Array.isArray(props)) {
    // OWN properties only: an inherited hit (`constructor`, `toString`) is not a declared property,
    // and reporting it as one typed `inputs.o.constructor` as `ANY` instead of as a bad reference.
    const p = Object.hasOwn(props, prop) ? (props as Record<string, JsonValue>)[prop] : undefined;
    if (p !== undefined && p !== null && typeof p === "object" && !Array.isArray(p)) return p as JsonSchema;
    if (p !== undefined) return ANY_SCHEMA;
  }
  // An OPEN object (no `properties`, or `additionalProperties` allowed) may carry anything.
  const additional = base.additionalProperties;
  if (additional !== null && typeof additional === "object" && !Array.isArray(additional)) return additional as JsonSchema;
  if (base.type === "object" && props === undefined) return ANY_SCHEMA;
  return undefined;
}

/** The allowed values a schema pins down (`const`/`enum`), or undefined when it is not value-constrained. */
function allowedValues(s: JsonSchema): JsonValue[] | undefined {
  if ("const" in s && s.const !== undefined) return [s.const as JsonValue];
  if (Array.isArray(s.enum)) return s.enum as JsonValue[];
  return undefined;
}

/** The least schema accepting values of both branches. Two value-constrained schemas of the same
 *  type join to the UNION of their values (an enum), preserving the precision that lets an
 *  enum-constrained consumer accept a conditional over literals; otherwise the type is kept, and a
 *  genuine type mismatch widens to any. */
export function joinSchemas(a: JsonSchema, b: JsonSchema): JsonSchema {
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  if (a.type === b.type && a.type !== undefined) {
    const av = allowedValues(a);
    const bv = allowedValues(b);
    if (av && bv) {
      const values: JsonValue[] = [...av];
      for (const v of bv) if (!values.some((x) => JSON.stringify(x) === JSON.stringify(v))) values.push(v);
      return { type: a.type, enum: values };
    }
    return { type: a.type };
  }
  // `integer` ⊆ `number`, so a mixed numeric join is `number`.
  const numeric = new Set(["integer", "number"]);
  if (typeof a.type === "string" && typeof b.type === "string" && numeric.has(a.type) && numeric.has(b.type)) return NUMBER;
  return ANY_SCHEMA;
}

/** True iff the inferred type is exactly boolean — what a `when` guard must be (§7.2, strict). */
export function isBooleanSchema(s: JsonSchema): boolean {
  return s.type === "boolean";
}
