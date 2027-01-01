/**
 * Bundle loading, DESUGARING, and snapshot hashing (SPEC §2.4, §12; API.md, "Binding desugaring").
 *
 * A bundle is a map of state-ID → state-file JSON. State IDs are file paths relative to the
 * workflow root without suffix; `id` inside a file may be omitted and is derived from the path
 * (a present-but-mismatched `id` is a load error).
 *
 * Loading also DESUGARS: every authored binding form (`{ child, output }`, `{ input }`,
 * `{ expr }`, `{ artifact }`, `{ conversation }`) is lowered to a base `Ref<InlineFamily>` case
 * — a literal or a producer edge over a well-known resolver function (`RESOLVER_REFS`). After
 * this pass nothing downstream — checker, hasher, engine — knows the sugar exists.
 *
 * The snapshot hash is the workflow-version identity (SPEC §12, JaiRA DESIGN §5.3):
 * `sha256(canonicalize(sorted [(stateId, contentHash(stateFile))]))` over the transitive closure
 * of states reachable from the root. It hashes the AUTHORED file, so two spellings of the same
 * sugar hash differently but a desugaring change never invalidates a stored snapshot.
 */
import { concreteSchema, mentionsTypeVariable } from "./generic.js";
import { callableSchemaFor, canonicalize, hashCanonical, isCallableKind, kindFor, sha256Hex, type InlineFamily, type JsonSchema, type JsonValue, type NamedParameter, type Operation, type Parameter, type Ref, type RefKind } from "@declarative-ai/exec";
import { isSubschema, type Schema } from "@declarative-ai/validate";
import { computeFanOut } from "./fanout.js";
import { extractOperationFields, extractTopLevelFields, fieldCycle, liftWrappedArgs, lowerFields } from "./fields.js";
import {
  ATTACHED_CHILD,
  bindingForDocument,
  BOUND_CALLEE,
  hasDefault,
  inferredKind,
  hasComputedPart,
  isNameUse,
  isPick,
  isVarArg,
  isWrappedBinding,
  kindIsAmbiguous,
  VAR_ARGS_INPUT,
  RESOLVER_REFS,
  type BindingDecl,
  type ChildAssign,
  type ChildDecl,
  type EnvironmentDecl,
  type EachKind,
  type ExecEnvironmentDecl,
  type HostedEachKind,
  type LimitsDecl,
  type LoadedChild,
  type LoadedState,
  type LoadedTransition,
  type LoadedVar,
  VARS_NAMESPACE,
  type NamedParameterDecl,
  OPERATION_OWN_FIELDS,
  SCRIPT_CODE_INPUT,
  SCRIPT_FILE_INPUT,
  SCRIPT_FUNCTION,
  type OperationDecl,
  type OperationFields,
  type OutputSpread,
  type ParameterDecl,
  type SlotMeta,
  SPAWN_DEFAULTS,
  type SpawnFields,
  type StateDef,
  type TransitionDecl,
  type WorkflowBundle,
} from "./format.js";

/**
 * The kind an authored `each` names (§6.3). `true` is `"inline"`; `false` is no fan-out at all and
 * is refused rather than read as one, since a wire that says `each: false` was edited by someone who
 * meant to take the flag off and left it lying.
 */
function eachKindOf(value: unknown, where: string, stateId: string): EachKind {
  if (value === true || value === "inline") return "inline";
  if (value === "task" || value === "split") return value;
  throw new WorkflowLoadError(
    `${where}: 'each' must be true, "inline", "task" or "split" (got ${JSON.stringify(value)}) — it says what an element becomes: an instance here, a run under this one, or a run beside it`,
    stateId,
  );
}

/**
 * The element fields a hosted wire names — `id`, `title`, `requires`, `start` — checked here so a
 * misspelt or misplaced one is refused at load. On an inline wire they describe nothing, since no
 * run is made of an inline element, and are refused rather than ignored.
 */
function spawnFieldsOf(binding: { id?: unknown; title?: unknown; requires?: unknown; start?: unknown }, kind: EachKind, where: string, stateId: string): Partial<SpawnFields> {
  const fields: Partial<SpawnFields> = {};
  for (const name of ["id", "title", "requires"] as const) {
    const value = binding[name];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length === 0) throw new WorkflowLoadError(`${where}: '${name}' must name an element property (got ${JSON.stringify(value)})`, stateId);
    fields[name] = value;
  }
  if (binding.start !== undefined) {
    if (binding.start !== "manual" && binding.start !== "when_ready") {
      throw new WorkflowLoadError(`${where}: 'start' must be "manual" or "when_ready" (got ${JSON.stringify(binding.start)})`, stateId);
    }
    if (kind !== "split") throw new WorkflowLoadError(`${where}: 'start' is only meaningful on each: "split" — a task element is started by the run waiting on it`, stateId);
    fields.start = binding.start;
  }
  if (kind === "inline" && Object.keys(fields).length > 0) {
    throw new WorkflowLoadError(`${where}: 'id', 'title' and 'requires' describe an element a host makes a run of — they mean nothing on each: "inline"`, stateId);
  }
  return fields;
}
import { ExprError, parseExpression, referencesOf, selfPathOf, type Argument, type Expr } from "./expr.js";
import { bindArguments, bindContextRoot, bindTransitionContext, EXPRESSION_REFS, lowerExpression, parametersFor, pathOfRef, positionalNames, type LowerOptions } from "./lowerExpr.js";
import { VAR_NAME, varListenOf } from "./vars.js";
import { environmentIdentity, mergeArgs, mergeJson, mergeOperationFields, resolutionEnvironment } from "./merge.js";
import { isSessionJoin, normalizeSession, type NormalizedSession, type SessionAncestor, type SessionWriter } from "./session.js";
import { anchorScope } from "./scope.js";
import { isFreshWorkspace, normalizeWorkspace, type NormalizedWorkspace, type WorkspaceAncestor } from "./workspace.js";
import { NameTable, normalizeNames, type NameEntry, type VisibleNames } from "./names.js";
import { resolveStateRef, StateRefError, type StateRefOptions } from "./ref.js";
import { expandReferences } from "./expand.js";
import { isDataFile, isRuntimeReference, MODULE_EXTENSIONS, parseReferencedFile, REGISTRY_ROOT, resolveReference, selectProperty, type Vfs } from "./reference.js";
import type { SymbolIndex } from "./reference.js";
import type { EntrySignature } from "@declarative-ai/exec";
import type { UserFunctions } from "./userFunctions.js";
import { canvasNeedsCompiler, canvasScriptCompiler, canvasStates, isCanvasFile, type InlineScriptCompiler } from "./canvas.js";

export class WorkflowLoadError extends Error {
  constructor(
    message: string,
    readonly stateId?: string,
  ) {
    super(stateId ? `${stateId}: ${message}` : message);
    this.name = "WorkflowLoadError";
  }
}

/**
 * Strip a state-file name to its state ID: forward slashes, no data suffix.
 *
 * A state is authored in JSON or YAML, and the two are interchangeable — both parse to the same
 * value tree, and `snapshotHash` hashes that value rather than the bytes, so one workflow has one
 * identity whichever it was written in.
 */
/** True for a js/ts module — a file whose value is its export rather than its text. */
function isModuleFile(file: string): boolean {
  const ext = file.split("/").pop()?.split(".").pop()?.toLowerCase();
  return ext !== undefined && (MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

export function stateIdFromPath(relPath: string): string {
  // A JSON Canvas file is a state too (SPEC §5.5), its id its path without the suffix.
  return relPath.replace(/\\/g, "/").replace(/\.state\.json$|\.(json|yaml|yml|canvas)$/i, "");
}

// --- Desugaring (§2.1) --------------------------------------------------------

/**
 * The kind a slot carries when the author didn't say — DELEGATED to `kindFor`, never re-derived here.
 *
 * This used to be a local copy of the rule that only knew `text` vs `json`, which is exactly the drift
 * `kindFor` exists to prevent: an artifact slot authored with JSON Schema's own content keywords (the
 * thing §7 replaced the bespoke `x-artifact` marker with) loaded as `text`, the engine's artifact
 * registration gates on `kind === "blob"`, and so the artifact silently never existed.
 */
function kindOf(decl: { kind?: RefKind; schema?: JsonSchema }): RefKind {
  return decl.kind ?? kindFor(decl.schema);
}

/** A producer edge on an embedded resolver `FunctionOp` — the shape EVERY sugar lowers to. */
function resolverEdge(functionRef: string, args: Record<string, Ref<InlineFamily>>, outKind: RefKind = "json"): Ref<InlineFamily> {
  const input: Record<string, Parameter<InlineFamily>> = {};
  for (const [name, binding] of Object.entries(args)) {
    input[name] = { kind: "text" in binding ? "text" : "json", binding };
  }
  return {
    op: { kind: "function", functionRef, input, output: { name: "value", kind: outKind } },
  };
}

/** True for the base `Ref<InlineFamily>` cases — everything else in `BindingDecl` is sugar. */
function isBaseRef(b: Exclude<BindingDecl, string>): b is Ref<InlineFamily> {
  return "text" in b || "json" in b || "result" in b || "refs" in b || "op" in b;
}

/**
 * Lower ONE authored binding to a base `Ref<InlineFamily>`. The mapping is §2.1's table:
 * every sugar becomes a producer edge (or a literal), so the base vocabulary stays closed.
 */
export function desugarBinding(
  binding: BindingDecl,
  where: string,
  stateId: string,
  /** The slot this binding fills — the default for a `{ child }` binding's `output`. */
  slotName?: string,
  /** How an expression resolves an operation NAME to the operation (§3). */
  lower: LowerOptions = {},
): Ref<InlineFamily> {
  if (typeof binding === "string") {
    // A leading-dot path is this instance's data and has direct lowerings worth keeping (`.inputs.x`
    // is `scope.get`, not `context.get` — a missing input REFUSES rather than reading `undefined`).
    // Everything else is an expression: a bare path cannot reach here, because expansion resolved it.
    if (isRuntimeReference(binding)) return desugarRuntimeReference(binding, where, stateId, slotName);
    return desugarExpression(binding, where, stateId, lower);
  }
  if (isBaseRef(binding)) return binding;
  // An operation document — what a reference in binding position resolves to when it names an
  // operation. §3.1's first tier: the operation itself, as a value, with nothing applied to it.
  if (isOperationDecl(binding)) return { op: desugarOperation(binding as OperationFields, stateId, undefined, lower) };

  if ("$expr" in binding) {
    // `each` is a property of a MOUNT — "enter this child once per element" — and only the children
    // loop below knows it is lowering a mount's wire, so it strips the flag before reaching here. A
    // flag that arrives is one written somewhere nothing can fan out: an output, an operation
    // argument, a transition override. Refused rather than ignored, because a silently dropped `each`
    // would hand the child the whole array as one value and report success.
    if (binding.each !== undefined) {
      throw new WorkflowLoadError(`${where}: 'each' is only legal on a child mount's inputs (children.<key>.inputs.<name>)`, stateId);
    }
    return desugarExpression(binding.$expr, where, stateId, lower);
  }
  if ("$literal" in binding) return lowerLiteral(binding.$literal, where, stateId, lower);
  if (isPick(binding)) return lowerPick(binding, where, stateId, lower);
  if (isNameUse(binding)) {
    // Normalized where it was WRITTEN (`normalizeStateNames`), so the scope is already a state id.
    // One that is not is a name reached some way the loader's walk does not cover.
    if (binding.$in === undefined) throw new WorkflowLoadError(`${where}: the name '${binding.$ref}' reached lowering with no scope`, stateId);
    return resolverEdge(RESOLVER_REFS.name, { name: { text: binding.$ref }, in: { text: binding.$in } });
  }
  throw new WorkflowLoadError(`${where}: unrecognized binding form ${JSON.stringify(binding)}`, stateId);
}

/**
 * Lower a LITERAL that has computed parts inside it — a name, alternatives, a wrapped binding — to
 * the tree that assembles it.
 *
 * Only the path down to a computed part becomes structure: an object on it is a `record` edge (the
 * resolver an object literal in an expression already lowers to), an array on it is `append` folded
 * over its items, and every subtree with nothing computed in it stays the one `json` leaf it was.
 * So an argument bag that mentions a name once costs one edge per level above the name, and the
 * function receives exactly the object the author wrote, with the name read in place.
 */
function lowerLiteral(value: JsonValue, where: string, stateId: string, lower: LowerOptions): Ref<InlineFamily> {
  if (!hasComputedPart(value)) return { json: value };
  if (isWrappedBinding(value)) return desugarBinding(value.$binding, where, stateId, undefined, lower);
  if (isNameUse(value) || isPick(value)) return desugarBinding(value, where, stateId, undefined, lower);
  if (Array.isArray(value)) {
    return value.reduce<Ref<InlineFamily>>(
      (list, item, i) => resolverEdge("append", { value: list, item: lowerLiteral(item, `${where}.${i}`, stateId, lower) }),
      { json: [] },
    );
  }
  const entries = Object.entries(value as Record<string, JsonValue>).map(([key, child]) => [key, lowerLiteral(child, `${where}.${key}`, stateId, lower)] as const);
  return resolverEdge(RESOLVER_REFS.record, Object.fromEntries(entries));
}

/**
 * Lower `{ "$any": […], "$pick": "…" }` to the tree that chooses (NAMES.md §6).
 *
 * The alternatives are literal by the time they are here — expansion spliced any file they named —
 * so `.any` is bound into the pick as a constant and what comes out is an ordinary binding, with no
 * second context for the engine to evaluate it in. With no `$pick` there is nothing to evaluate at
 * all: the first alternative wins, decided now.
 *
 * `null` is a VALUE here, as it is everywhere an author writes it — `"remote": null` is how a gate
 * opts out of a remote, so "a remote if there is one, else none" has to be sayable as alternatives.
 * What "usable" means was settled before this point: an alternative that REFERENCES something
 * (`{ "$ref": "$/roles.plan" }`) and finds nothing there is not usable, and expansion dropped it
 * (`expandAlternatives`) — which is what lets a base layer list a role a project may not define.
 */
function lowerPick(binding: { $any: JsonValue[]; $pick?: string }, where: string, stateId: string, lower: LowerOptions): Ref<InlineFamily> {
  const alternatives = binding.$any;
  if (!Array.isArray(alternatives) || alternatives.length === 0) {
    throw new WorkflowLoadError(`${where}: '$any' is a non-empty list of alternatives`, stateId);
  }
  const computed = (value: JsonValue): boolean =>
    value !== null && typeof value === "object" && (Array.isArray(value) ? value.some(computed) : Object.entries(value).some(([k, v]) => k.startsWith("$") || computed(v)));
  if (alternatives.some(computed)) {
    throw new WorkflowLoadError(`${where}: an alternative is a literal value (or a '$/…' reference to one) — it cannot itself be computed`, stateId);
  }
  if (binding.$pick === undefined) return { json: alternatives[0] as JsonValue };
  if (typeof binding.$pick !== "string") throw new WorkflowLoadError(`${where}: '$pick' is an expression — a string`, stateId);
  return bindContextRoot(desugarExpression(binding.$pick, `${where}.$pick`, stateId, lower), "any", alternatives);
}

/**
 * An operation document, as distinct from a binding: it declares WHAT IT RUNS.
 *
 * This used to test `kind` alone, which stopped working the moment `kind` became optional — a
 * document declaring only `prompt` read as an unrecognized binding form. So it asks the question
 * `kind` was standing in for, through the same `inferredKind` every other reader uses.
 *
 * Safe to test by these keys — no binding form carries any of them. A `Parameter`'s `kind` lives on
 * the slot rather than on the binding inside it, and no sugar has a `prompt` or a `function`.
 */
function isOperationDecl(binding: object): boolean {
  const fields = binding as OperationFields;
  return inferredKind(fields) !== undefined || kindIsAmbiguous(fields) || fields.body !== undefined;
}

/**
 * Parse and lower one expression — the single place a source string becomes a producer tree.
 *
 * An expression IS a producer, structurally, as a TREE of operator edges rather than a source string
 * handed to an interpreter at resolution time (EXPRESSIONS.md §1). Its references are leaves, so the
 * fan-out planner and the validator walk it with the code they already walk every other binding
 * with, and its type is inferred by `inferRef` rather than by re-parsing.
 */
function desugarExpression(source: string, where: string, stateId: string, lower: LowerOptions): Ref<InlineFamily> {
  try {
    return lowerExpression(parseExpression(source), lower);
  } catch (e) {
    // A malformed expression is a binding error like any other here — the same treatment
    // `unrecognized binding form` already gets.
    throw new WorkflowLoadError(`${where}: expression does not parse: ${(e as Error).message}`, stateId);
  }
}

/** The child a spread republishes — `.children.<key>.output`, the whole object it fans out. */
function spreadChildOf(binding: BindingDecl | undefined): string | undefined {
  if (typeof binding !== "string") return undefined;
  const parts = binding.split(".");
  return parts.length === 4 && parts[0] === "" && parts[1] === "children" && parts[3] === "output" ? parts[2] : undefined;
}

/**
 * Lower a RUNTIME reference — `.children.critique.output.outcome` — to a producer edge
 * (REFERENCES.md §5).
 *
 * This is the ONLY spelling. `{ child }`, `{ input }`, `{ artifact }` and `{ conversation }` each
 * said one of these separately and were kept alongside it while workflows migrated; they are gone,
 * so there is one way to name a runtime value and no table mapping five spellings onto it.
 */
function desugarRuntimeReference(reference: string, where: string, stateId: string, slotName?: string): Ref<InlineFamily> {
  const path = reference.slice(1).split(".");
  const [namespace, ...rest] = path;
  const bad = (why: string): never => {
    throw new WorkflowLoadError(`${where}: '${reference}' ${why}`, stateId);
  };

  switch (namespace) {
    case "inputs": {
      if (rest.length !== 1) bad("must name exactly one input, as '.inputs.<name>'");
      return resolverEdge(RESOLVER_REFS.scope, { scope: { text: "inputs" }, name: { text: rest[0]! } });
    }
    case "outputs": {
      // This state's own outputs are only reachable by evaluation, which is what `expr` is.
      if (rest.length === 0) bad("must name an output");
      return desugarBinding({ $expr: `.outputs.${rest.join(".")}` }, where, stateId);
    }
    case "children": {
      const [child, section, ...tail] = rest;
      if (child === undefined) bad("must name a child, as '.children.<key>.output.<name>'");
      if (section === undefined || section === "output") {
        // `.children.c.output` is the whole object; `.children.c.output.x` projects one output.
        // hw states lower to single-object-output ops, so a named output IS a property select.
        //
        // SINGULAR, matching `.operation.output` and the `output` an operation declares: plural is
        // where a name is DECLARED, singular is where a value is READ. The producer edge resolves to
        // the CURRENT pass, which is what the bare spelling has always meant; an earlier pass is
        // reached by index, `.children.c[-2].output.x`, and lowers as an expression.
        const childEdge: Ref<InlineFamily> = { op: child! };
        if (tail.length === 0) return childEdge;
        return resolverEdge(RESOLVER_REFS.select, { value: childEdge, key: { text: tail.join(".") } });
      }
      // `outcome` and anything else about a child is control-flow state, which guards read.
      return desugarBinding({ $expr: `.children.${child}.${[section, ...tail].join(".")}` }, where, stateId);
    }
    case "artifacts": {
      if (rest.length !== 1) bad("must name exactly one artifact, as '.artifacts.<name>'");
      return resolverEdge(RESOLVER_REFS.artifact, { name: { text: rest[0]! } });
    }
    case "operation": {
      // The state's OWN call, as data: what it returned (`.operation.output.<name>`), and what the
      // engine measured about it (`outcome`, `cost`, `model`, `usage`).
      //
      // Evaluated rather than lowered to a producer edge, exactly as `.children.<key>.outcome` is.
      // The operation is not a node in the producer graph — it runs AT this state rather than being
      // resolved for it — so there is no edge to point at; the value is read off the instance once
      // the call has completed. `operationNodeSchema` types it, so a name the call never returns is
      // still a load-time error and not a silent undefined.
      if (rest.length === 0) bad("must name something on the operation, as '.operation.output.<name>'");
      return desugarBinding({ $expr: `.operation.${rest.join(".")}` }, where, stateId);
    }
    case "each": {
      // The element position of a fanned-out mount (§6.2) — `.each.index`, `.each.axis.<input>`.
      // Lowered as an expression, exactly as `.run.iteration` is: a `context` read of the `each`
      // root, which the engine puts in scope only while it wires one element. WHERE it may be read is
      // the validator's rule, not this desugaring's.
      if (rest.length === 0) bad("must name what it reads, as '.each.index' or '.each.axis.<input>'");
      return desugarBinding({ $expr: reference }, where, stateId);
    }
    case "event":
      // What a taken rule's deferred call resolved to (`EVENT_NAMESPACE`) — `.event` whole, or a
      // path into it. A `context` read like `.each`, put in scope by the engine only while it wires
      // the child that rule enters; WHERE it may be read is the validator's rule.
      return desugarBinding({ $expr: reference }, where, stateId);
    case "vars":
      // A VARIABLE in scope (SPEC §4.8) — `.vars.<name>`, or a path into its value. A `context` read,
      // as `.event` is: the engine puts the visible variables in scope, read through the instance's
      // scope object so the read is recorded. Which declaration `<name>` is, is decided at load by
      // `checkVarUses`; a name nothing declares is refused there.
      if (rest.length === 0) bad("must name a variable, as '.vars.<name>'");
      return desugarBinding({ $expr: reference }, where, stateId);
    case "title":
    case "label":
    case "description":
    case "environment":
    case "limits":
      // The state's own fields (SPEC §6.1), read back from the definition the instance runs —
      // evaluated, as `.operation.*` is, since a field is a value the instance settles at entry.
      return desugarBinding({ $expr: reference }, where, stateId);
    default:
      return bad(
        `starts with '${String(namespace)}', which is not a runtime namespace — ` +
          `expected inputs, outputs, operation, children, artifacts, or one of the state's own fields ` +
          `(title, label, description, environment, limits) — a conversation is read with ` +
          `messages(<session ref>), since a session is a position and not a name`,
      );
  }
}

/**
 * The `output` value meaning "the child's whole output object", and the slot-key suffix meaning
 * "spread the child's outputs into this state's, under this prefix" (§3.4).
 *
 * The spread marker lives in the slot KEY rather than in `output` because a spread declares N slots,
 * not one, and that has to be visible where the slots are declared. Overloading `output` for it
 * would also be ambiguous: `{ "output": "plan_" }` could not be told apart from selecting an output
 * genuinely named `plan_`.
 */
export const WHOLE_OUTPUT = "*";
export const SPREAD_SUFFIX = "*";

/** Lower an authored slot to a `Parameter<InlineFamily>`, splitting off its authoring metadata. */
function desugarParameter(
  decl: ParameterDecl,
  where: string,
  stateId: string,
  slotName?: string,
  lower: LowerOptions = {},
): { param: Parameter<InlineFamily>; meta?: SlotMeta } {
  const param: Parameter<InlineFamily> = { kind: kindOf(decl) };
  if (decl.schema !== undefined) param.schema = decl.schema;
  // A CALLABLE slot's schema is a signature, made self-describing here (SPEC §4.1): the slot's kind
  // is stamped into it, so inference, the checker and a scope built over the slots read one form.
  if (isCallableKind(param.kind)) param.schema = callableSchemaFor(param.kind, decl.schema) as unknown as JsonSchema;
  if (decl.binding !== undefined) param.binding = desugarBinding(decl.binding, where, stateId, slotName, lower);
  if (decl.index !== undefined) param.index = decl.index;
  const meta: SlotMeta = {};
  // A default is a VALUE (SPEC §5.3), so it may be computed — but only the `{ expr }` and wrapped
  // spellings are read as bindings here. A literal default that happens to be an object with a
  // `text` or `json` key is the value it always was: a literal default IS a literal, and there is
  // nothing a literal binding form could add except a way to misread one.
  if (decl.default !== undefined) {
    const computed = isWrappedBinding(decl.default)
      ? decl.default.$binding
      : typeof decl.default === "object" && decl.default !== null && !Array.isArray(decl.default) && "$expr" in decl.default
        ? (decl.default as unknown as BindingDecl)
        : undefined;
    if (computed !== undefined) meta.defaultRef = desugarBinding(computed, `${where}.default`, stateId, slotName, lower);
    else meta.default = decl.default;
  }
  if (decl.optional !== undefined) meta.optional = decl.optional;
  if (decl.description !== undefined) meta.description = decl.description;
  if (decl.fileValue === true && meta.default !== undefined) meta.fileValue = true;
  return { param, ...(Object.keys(meta).length > 0 ? { meta } : {}) };
}

function desugarNamedParameter(name: string, decl: NamedParameterDecl, where: string, stateId: string, slotName?: string, lower: LowerOptions = {}): { param: NamedParameter<InlineFamily>; meta?: SlotMeta } {
  const { param, meta } = desugarParameter(decl, where, stateId, slotName, lower);
  return { param: { ...param, name: decl.name ?? name }, ...(meta ? { meta } : {}) };
}

function desugarSlotMap(
  section: string,
  fields: Record<string, ParameterDecl> | undefined,
  stateId: string,
  slotMeta: Record<string, SlotMeta>,
  lower: LowerOptions = {},
): Record<string, Parameter<InlineFamily>> | undefined {
  if (!fields) return undefined;
  const out: Record<string, Parameter<InlineFamily>> = {};
  for (const [name, decl] of Object.entries(fields)) {
    const { param, meta } = desugarParameter(decl, `${section}.${name}`, stateId, undefined, lower);
    out[name] = param;
    if (meta) slotMeta[`${section}.${name}`] = meta;
  }
  return out;
}

/** The default output slot of a state operation: one object carrying the state's declared outputs. */
function defaultOutput(): NamedParameter<InlineFamily> {
  return { name: "output", kind: "json" };
}

/**
 * Split a merged operation into the part the engine EXECUTES and the part it executes it IN (§5).
 *
 * Both halves are authored in one block now, but they are consumed by different machinery — the op
 * goes to the prompt runner or the function registry, the environment decides the session, the tool
 * set and the permission baseline — so the loader hands each consumer only what it needs.
 */
export function splitExecEnvironment(fields: OperationFields): { op: OperationFields; env: ExecEnvironmentDecl } {
  const { session, workspace, tools, permissions, ...op } = fields;
  const env: ExecEnvironmentDecl = {};
  // `session` is tested against `undefined` rather than for truthiness because `null` is a REAL
  // declaration — "start fresh, whatever the chain said" — and dropping it here would silently
  // restore the inherited session the author was opting out of. `fork` used to be split out beside
  // it and is now a property OF it, so the two can no longer arrive from different layers.
  if (session !== undefined) env.session = session;
  if (workspace !== undefined) env.workspace = workspace;
  if (tools !== undefined) env.tools = tools;
  if (permissions !== undefined) env.permissions = permissions;
  return { op, env };
}

/**
 * Lower a MERGED operation block to a real `Operation<InlineFamily>` (§7.1).
 *
 * `decl` is post-inheritance (§5), so `kind` and `function` may have come from an ancestor's
 * `environment` rather than from the state file — which is why the "did the author say enough to
 * build an operation?" checks live here rather than in the type.
 */
export function desugarOperation(
  authored: OperationFields,
  stateId: string,
  outputs?: Record<string, NamedParameterDecl>,
  lower: LowerOptions = {},
): Operation<InlineFamily> {
  // The VARIABLE arguments (SPEC §8.3), read before they are lifted into input slots like any other
  // computed argument: which props a host must keep drawing from a variable, and assigning to it.
  const varArgs = varArgsOf(authored.args, stateId);
  // A wrapped `args` value is an input slot's binding (SPEC §5.3) — lifted before anything reads
  // `args` as constants.
  const decl = liftWrappedArgs(authored);
  if (varArgs !== undefined && decl.script === undefined && decl.body === undefined && inferredKind(decl) === "prompt") {
    throw new WorkflowLoadError(`operation.args: a { "$var" } argument is for a function a host draws (SPEC §8.3), not for a prompt`, stateId);
  }
  // A compiled SCRIPT (SCRIPTS.md §6.2): a call of the engine's own `$script`, with the code as its
  // input — so the code is part of the operation's identity, and of the snapshot's.
  if (decl.script !== undefined) return scriptOperation(decl, stateId, lower);
  const userFunctions = lower.userFunctions;
  // An EMBEDDED BODY (SPEC §7.5.1, form 2). The document declares its slots the way a state does and
  // supplies js/ts; the wrapper's parameters are those slots in `positionalOrder`, so a call binds
  // against exactly what the author declared. From here down it is a module like any other.
  if (decl.body !== undefined) {
    if (userFunctions === undefined) {
      throw new WorkflowLoadError(
        "operation declares a 'body', but this loader was given no way to compile js/ts",
        stateId,
      );
    }
    if (decl.function !== undefined) {
      throw new WorkflowLoadError(
        "operation declares both a 'body' and a 'function' — exactly one says what it runs",
        stateId,
      );
    }
    return userFunctions.operationForBody(stateId, decl.body, decl.input ?? {}).operation;
  }
  if (decl.kind !== undefined && decl.kind !== "prompt" && decl.kind !== "function") {
    throw new WorkflowLoadError(`operation.kind '${String(decl.kind)}' is not 'prompt' or 'function'`, stateId);
  }
  if (kindIsAmbiguous(decl)) {
    throw new WorkflowLoadError(
      "operation declares both a 'prompt' and a 'function' — write 'kind' to say which of the two it runs",
      stateId,
    );
  }
  // WHAT the operation is comes from what it declares (§7.1). An explicit `kind` still settles the
  // one case the fields cannot, and is checked above; this is every other case, where saying it a
  // third time could only ever disagree with the two statements already made.
  const kind = inferredKind(decl);
  if (kind === undefined) {
    throw new WorkflowLoadError(
      "operation declares neither a 'prompt' nor a 'function', and no ancestor's environment supplies one",
      stateId,
    );
  }
  // By here a BOUND `prompt`/`function`/`system` has been taken out as a field (`fields.ts`) and the
  // position holds a string or nothing. A callee DOCUMENT is not extracted — it is a static
  // declaration, and a binding object in one of these positions there is an authoring error.
  for (const field of ["prompt", "system", "function"] as const) {
    if (decl[field] !== undefined && typeof decl[field] !== "string") {
      throw new WorkflowLoadError(`operation.${field} is a binding, which a callee document cannot carry — only a state's own operation is evaluated per instance`, stateId);
    }
  }
  const promptText = typeof decl.prompt === "string" ? decl.prompt : undefined;
  const systemText = typeof decl.system === "string" ? decl.system : undefined;
  const functionName = typeof decl.function === "string" ? decl.function : undefined;
  if (kind === "function" && functionName === undefined) {
    throw new WorkflowLoadError(
      "function operation names no 'function', and no ancestor's environment supplies one",
      stateId,
    );
  }
  const input: Record<string, Parameter<InlineFamily>> = {};
  for (const [name, p] of Object.entries(decl.input ?? {})) {
    // `lower` threaded, as at every other desugar site. An operation's own input may be a CALL —
    // `renderTemplate(.inputs.template, .inputs.values)` feeding a `{{.inputs.turn}}` prompt — and
    // without it the expression lowers against an empty option bag: no `resolveOperation`, no
    // `resolveName`, no `userFunctions`. Built-ins resolve either way, which is what kept the hole
    // invisible; a workflow's own `.ts` function named here failed the load with "is not a known
    // operation" about a function that is approved, resolved and registered.
    input[name] = desugarParameter(p, `operation.input.${name}`, stateId, undefined, lower).param;
  }

  // The op's output: the operation's OWN `output` map when it has one, and otherwise — for a state
  // that declares none — the state's unbound outputs.
  //
  // The first case is the one that matters. An operation that names what it returns owns its own
  // signature, so the model's structured-output contract comes from the call rather than from
  // whatever the state around it happens to publish, and `.operation.output.<name>` has names to
  // expose. The second is the older rule, kept for states that still lean on it.
  const output = outputSlotFor(decl.output, stateId);

  if (kind === "prompt") {
    // The template's `{{.inputs.*}}` scope IS the operation's resolved inputs (§3.1: authored render
    // variables ride bound input slots, never a field on the op shape), so there is nothing to merge
    // in here — every render variable is just one of `input`.
    const op: Operation<InlineFamily> = {
      kind: "prompt",
      user: promptText ?? "",
      config: callConfigOf(decl) as JsonValue,
      input,
      output,
    };
    if (systemText !== undefined) op.system = systemText;
    return op;
  }
  // A FunctionOp — a host function, a sub-workflow, or a delegated runtime adapter alike (§3.1).
  //
  // `function` is a CALLEE NAME resolved along the search path, exactly as an expression's is. It
  // used to mean "a name in `registry.functions`" and nothing else, which made a state's own call the
  // one call in the system that could not reach a document or a module — and made the registry a
  // namespace of its own, since nothing else could address it. Now that the registry is a contributor
  // (§7.1) the distinction has nothing left to stand on: `review(doc)` and `"function": "review"`
  // reach the same declaration by the same route.
  //
  // A name that resolves NOWHERE keeps its older meaning — a bare ref the validator warns about and
  // the engine looks up at dispatch — because that is what a loader with no registry and no
  // filesystem has always done, and it is what an unregistered function is supposed to be: a warning,
  // not a load failure (a state the run never enters never needs its function).
  const call = parseCallForm(functionName!, stateId);
  // A BOUND callee (SPEC §7.1) is a placeholder the engine replaces per instance; nothing on the
  // search path answers for it, and asking would only cost a lookup that must miss.
  const callee = call.callee === BOUND_CALLEE ? undefined : lower.resolveOperation?.(call.callee);
  if (callee === undefined) {
    // Nothing declared the callee's positions, so nothing can say which slot an unnamed argument
    // fills. A NAMED one still can — that is the whole difference between the two forms — so the
    // refusal is exactly as narrow as the missing knowledge.
    if (call.args.some((a) => a.type !== "spread")) {
      throw new WorkflowLoadError(
        `operation calls '${call.callee}' with positional arguments, but the name resolves to no declaration — nothing says what its positions are; pass them by name, or put the callee on the search path`,
        stateId,
      );
    }
    const applied = applyCallForm(call, undefined, stateId, lower);
    return {
      kind: "function",
      functionRef: call.callee,
      input: withVarArgs(bindIntoSlots({}, input, decl.args, applied.bound, call.callee, stateId), varArgs),
      ...(applied.spread.length > 0 ? { spread: applied.spread } : {}),
      output,
    };
  }
  if (callee.kind !== "function") {
    throw new WorkflowLoadError(
      `operation names '${call.callee}', which resolves to a ${callee.kind} operation — a 'function' operation must name a callable`,
      stateId,
    );
  }
  const applied = applyCallForm(call, callee, stateId, lower);
  return {
    kind: "function",
    functionRef: callee.functionRef,
    input: withVarArgs(bindIntoSlots(callee.input, input, decl.args, applied.bound, call.callee, stateId), varArgs),
    ...(applied.spread.length > 0 ? { spread: applied.spread } : {}),
    output: decl.output !== undefined ? narrowedOutput(output, callee.output, call.callee, stateId) : callee.output,
  };
}

/**
 * The `{ "$var": "<name>" }` arguments of an operation's `args`, by prop (SPEC §8.3) — `undefined`
 * when it has none. The name must be a variable name; whether something in scope DECLARES it is the
 * closure walk's to say, since the prop is bound to `.vars.<name>` and every such read is checked.
 */
function varArgsOf(args: Record<string, JsonValue> | undefined, stateId: string): Record<string, string> | undefined {
  let out: Record<string, string> | undefined;
  for (const [prop, value] of Object.entries(args ?? {})) {
    if (!isVarArg(value)) continue;
    if (!VAR_NAME.test(value.$var)) throw new WorkflowLoadError(`operation.args.${prop}: '${value.$var}' is not a variable name — a name is an identifier`, stateId);
    (out ??= {})[prop] = value.$var;
  }
  return out;
}

/** A function call's input slots with its variable arguments named in {@link VAR_ARGS_INPUT}, for the host. */
function withVarArgs(input: Record<string, Parameter<InlineFamily>>, varArgs: Record<string, string> | undefined): Record<string, Parameter<InlineFamily>> {
  if (varArgs === undefined) return input;
  return { ...input, [VAR_ARGS_INPUT]: { kind: "json", optional: true, binding: { json: varArgs } } };
}

/**
 * The output a call RETURNS, when the state also wrote one down (SPEC §7.1).
 *
 * Declaring it is optional, because a resolved callee already says what it returns — read off a
 * module's return type, a document's `outputs`, or a registry entry's signature. So a state that
 * writes none is not leaving a hole; it is taking the answer that already exists.
 *
 * A state that DOES write one is making an assertion about that same value, and the two have to
 * agree. Narrowing is what agreement means here — `{"type": "string"}` against a callee's
 * `{"type": ["string", "null"]}` is a state saying it knows more about this call site than the
 * signature does, which is legitimate and checkable. Contradicting is not, and it used to be
 * SILENT: the declaration simply replaced the callee's, so a call typed against a return value it
 * could never produce validated clean and every consumer downstream was checked against fiction.
 *
 * A side that declared nothing has said nothing to disagree with — the rule `bindIntoSlots` and
 * `checkAgainstSignature` both already follow, applied to the other end of the call.
 */
function narrowedOutput(
  declared: NamedParameter<InlineFamily>,
  callee: NamedParameter<InlineFamily>,
  name: string,
  stateId: string,
): NamedParameter<InlineFamily> {
  const want = callee.schema;
  const said = declared.schema;
  if (want === undefined || said === undefined || Object.keys(want).length === 0 || Object.keys(said).length === 0) {
    return declared;
  }
  const check = isSubschema(said as Schema, want as Schema);
  if (!check.ok) {
    throw new WorkflowLoadError(
      `operation declares an output '${name}' does not return: ${check.reason}`,
      stateId,
    );
  }
  return declared;
}

/**
 * Read `function` as either spelling: a NAME, or a CALL (SPEC §7.1).
 *
 * `{"function": "show_prompt", "args": {"mode": "plan"}}` and `{"function": "show_prompt(...{mode:
 * 'plan'})"}` are one operation written two ways, and they meet here — the second is parsed with the
 * expression parser, so a call in a `function` field and a call in a binding are the same grammar
 * and cannot drift into two dialects of one syntax.
 *
 * A bare name is detected by the absence of `(`, which is exact: a function NAME can no more contain
 * a parenthesis than a file path can, so there is no spelling both readings accept.
 *
 * The parse must yield ONE application of a NAMED callee. `a ? f : g` applied is already a parse
 * error in the language, and anything else that parses — a bare reference, an operator, a literal —
 * is not a call and is refused here rather than half-read.
 */
function parseCallForm(source: string, stateId: string): { callee: string; args: Argument[] } {
  if (!source.includes("(")) return { callee: source, args: [] };
  let parsed;
  try {
    parsed = parseExpression(source);
  } catch (e) {
    throw new WorkflowLoadError(`operation.function '${source}' does not parse as a call: ${(e as ExprError).message}`, stateId);
  }
  // An OPERATOR is an application too — `f('a') === 'b'` parses to `op.strictEq(f('a'), 'b')` — so
  // "did it parse to an apply" is not the question. The question is whether the author NAMED what is
  // being called, and an operator's name was synthesized by the parser from syntax the author wrote
  // instead. A resolver is not a callable, and reading one as the callee would take the outermost
  // operator of an arbitrary expression as the function this state runs.
  if (parsed.type !== "apply" || EXPRESSION_REFS.has(parsed.op)) {
    throw new WorkflowLoadError(`operation.function '${source}' is not a call — 'function' names a callee, applied or not`, stateId);
  }
  return { callee: parsed.op, args: parsed.args };
}

/**
 * Lower a call form's arguments against the callee's slots — the same walk an expression's call uses.
 *
 * Shared with `lowerExpression` deliberately: `review(doc)` in a binding and `"function":
 * "review(doc)"` on an operation are the same call, and a second implementation of "which argument
 * fills which slot" is exactly the drift that makes two spellings of one thing stop meaning it.
 *
 * The ARGUMENTS themselves are lowered as {@link desugarBinding} lowers them, not as an expression
 * operand — because that is what the form promises. `"function": "shout(.inputs.issue)"` and
 * `{"function": "shout", "input": {"text": {"binding": ".inputs.issue"}}}` are one operation written
 * two ways, so `.inputs.issue` has to reach the slot as the same ref either way. Lowering it as an
 * expression operand instead gave it `context.get` where the binding gives `scope.get` — the same
 * text, one spelling reading `undefined` for a missing input and the other REFUSING, which is exactly
 * the divergence an alternate spelling must not introduce.
 */
function applyCallForm(
  call: { callee: string; args: Argument[] },
  callee: Operation<InlineFamily> | undefined,
  stateId: string,
  lower: LowerOptions,
): { bound: Record<string, Parameter<InlineFamily>>; spread: Ref<InlineFamily>[] } {
  const names = callee ? positionalNames(callee) : [];
  const slots = callee ? Object.keys(callee.input) : [];
  try {
    const applied = bindArguments(call.args, names, slots, call.callee, (e) =>
      asArgument(e, stateId, lower),
    );
    return { bound: parametersFor(applied.bound, callee?.input), spread: applied.spread };
  } catch (e) {
    if (e instanceof WorkflowLoadError) throw e;
    throw new WorkflowLoadError(`operation.function: ${(e as ExprError).message}`, stateId);
  }
}

/**
 * One argument of a call form, lowered the way the same value written in `input` would be.
 *
 * A leading-dot RUNTIME REFERENCE has a binding lowering of its own — `.inputs.x` is `scope.get`,
 * `.children.c.output.y` is a child producer edge — and those are what an authored binding produces.
 * Everything else is an expression and has only ever had the one lowering. Reconstructing the
 * reference from the parsed path rather than slicing the source keeps this reading exactly what the
 * parser read, so the two can not disagree about where the reference ended.
 */
function asArgument(expr: Expr, stateId: string, lower: LowerOptions): Ref<InlineFamily> {
  const path = selfPathOf(expr);
  if (path !== undefined && path.length > 0) {
    return desugarBinding(`.${path.join(".")}`, "operation.function", stateId, undefined, lower);
  }
  return lowerExpression(expr, lower);
}

/**
 * Bind a state's authored slots and `args` into the CALLEE's declared ones.
 *
 * This is what "a callee is one thing, declared one way" costs at the call site, and it is one rule:
 * the callee's slot carries the TYPE, the caller's carries the VALUE. A state that declares a slot
 * the callee also declares keeps the callee's `schema`, `kind` and `index` unless it overrode them —
 * which is what stops a caller from quietly re-typing a parameter it does not own.
 *
 * A name the callee has no slot for is an ERROR, and only where the callee declared slots at all. An
 * argument nothing reads is the failure this whole change exists to make visible; a callee that
 * declared nothing has said nothing to disagree with, which is every host function written before
 * signatures existed. `declared = {}` is therefore not a special case but the low end of that rule —
 * it is what a `function` naming something the path does not resolve gets, and it does exactly what
 * binding `args` by name has to do on its own.
 *
 * **`args` is the shorthand for `input`**: `{"args": {"mode": "plan"}}` is `{"input": {"mode":
 * {"kind": "text", "binding": {"text": "plan"}}}}`, which is what an author writes when the value is
 * a constant and there is nothing to say about its type. A slot declared in `input` wins, and the
 * overlap is ordinary rather than a mistake — `args` merges per key down the environment chain
 * (§7.1a), so an ancestor's default and a state's own typed slot routinely name the same thing, and
 * the typed one is the more specific statement of the two.
 *
 * A string binds as `text` and everything else as `json`, which is the call `parametersFor` already
 * makes for an expression's arguments — one rule for how a literal reaches a slot rather than two
 * that could disagree about the kind of `"plan"`.
 *
 * **A CALL FORM's arguments are a third source, and the only one that can CONTRADICT another.**
 * `args` and `input` are layered — one is shorthand for the other, and the typed declaration is the
 * more specific statement of the two — but `{"function": "f(...{mode: 'plan'})", "args": {"mode":
 * "full"}}` is one block saying `mode` twice, differently. Neither half is more specific, so neither
 * can win: agreeing is fine and disagreeing is refused. That is a narrower rule than "you may not
 * write both", which would break the ordinary case of an environment's `args` restating what the
 * inherited call already passes.
 */
export function bindIntoSlots(
  declared: Record<string, Parameter<InlineFamily>>,
  authored: Record<string, Parameter<InlineFamily>>,
  args: Record<string, JsonValue> | undefined,
  /** What the CALL FORM bound, if `function` was written applied — `f(x)` rather than `f`. */
  called: Record<string, Parameter<InlineFamily>>,
  name: string,
  stateId: string,
): Record<string, Parameter<InlineFamily>> {
  const strict = Object.keys(declared).length > 0;
  const out: Record<string, Parameter<InlineFamily>> = {};
  for (const [slot, parameter] of Object.entries(declared)) out[slot] = { ...parameter };
  const reach = (slot: string): Parameter<InlineFamily> | undefined => {
    if (out[slot] !== undefined) return out[slot];
    if (strict) {
      throw new WorkflowLoadError(`operation passes '${slot}', which '${name}' does not accept`, stateId);
    }
    return undefined;
  };
  /** Refuse a second, DIFFERENT value for a slot the call already filled. */
  const agree = (slot: string, binding: Ref<InlineFamily> | undefined): void => {
    const already = called[slot]?.binding;
    if (already === undefined || binding === undefined) return;
    if (canonicalize(already as JsonValue) === canonicalize(binding as JsonValue)) return;
    throw new WorkflowLoadError(
      `operation passes '${slot}' twice with different values: once in the call to '${name}', once in its own ${authored[slot] !== undefined ? "input" : "args"}`,
      stateId,
    );
  };
  for (const [slot, parameter] of Object.entries(called)) {
    reach(slot);
    out[slot] = { ...out[slot], ...parameter };
  }
  for (const [slot, parameter] of Object.entries(authored)) {
    agree(slot, parameter.binding);
    reach(slot);
    out[slot] = { ...out[slot], ...parameter };
  }
  for (const [slot, value] of Object.entries(args ?? {})) {
    // An authored `input` slot of the same name already answered for this one.
    if (authored[slot] !== undefined) continue;
    const binding = typeof value === "string" ? { text: value } : { json: value };
    agree(slot, binding);
    if (called[slot] !== undefined) continue;
    const existing = reach(slot);
    out[slot] = { kind: existing?.kind ?? (typeof value === "string" ? "text" : "json"), ...existing, binding };
  }
  return out;
}

/**
 * The operation a REGISTRY entry denotes (SPEC §7.1).
 *
 * The registry is a contributor on the search path like a directory is, so a name that resolves there
 * has to produce the same thing a document or a module symbol produces: an `Operation` whose `input`
 * slots are what a call binds against. An entry's declared `signature` IS those slots — the same map
 * `operationOf` reads off a TypeScript parameter list — so the two routes converge here rather than
 * in three places downstream.
 *
 * An entry that declares NO signature still resolves, and produces an operation with no slots. That
 * is not a degenerate case to reject: it is every host function written before signatures existed,
 * and refusing it would make putting the registry on the path a breaking change for every one of
 * them. What it costs is exactly what it should — such a callee cannot be called positionally,
 * because nothing said what its positions are.
 */
export function registryOperation(ref: string, entry: EntrySignature | undefined): Operation<InlineFamily> {
  const signature = entry?.signature;
  return {
    kind: "function",
    functionRef: ref,
    // Copied rather than aliased: the loader binds arguments INTO these slots, and a registry entry
    // is shared by every state that calls it.
    //
    // A GENERIC signature (SPEC §7.5.8) is copied with its type variables collapsed: what runs is the
    // same operation whatever the variables are bound to, and only the checker instantiates them.
    input: Object.fromEntries(Object.entries(signature?.input ?? {}).map(([name, slot]) => [name, concreteSlot(slot)])),
    output: signature?.output !== undefined ? concreteSlot(signature.output) : { name: "output", kind: "json" },
  };
}

/** A copy of a signature slot whose schema mentions no type variable. */
function concreteSlot<P extends { schema?: JsonSchema }>(slot: P): P {
  return slot.schema !== undefined && mentionsTypeVariable(slot.schema) ? { ...slot, schema: concreteSchema(slot.schema) } : { ...slot };
}

/** `operation.script` as the function operation it is (SCRIPTS.md §6.2). */
function scriptOperation(decl: OperationFields, stateId: string, lower: LowerOptions = {}): Operation<InlineFamily> {
  const script = decl.script!;
  if (typeof script !== "object" || script === null || typeof script.code !== "string" || typeof script.file !== "string") {
    throw new WorkflowLoadError("operation.script must be { code, file } — the code a compiled script runs, and the script it came from", stateId);
  }
  for (const field of ["prompt", "function", "body", "args"] as const) {
    if (decl[field] !== undefined) throw new WorkflowLoadError(`operation declares both a 'script' and a '${field}' — exactly one says what it runs`, stateId);
  }
  const text = (value: string, where: string) => desugarParameter({ kind: "text", binding: { text: value } }, where, stateId).param;
  return {
    kind: "function",
    functionRef: SCRIPT_FUNCTION,
    input: {
      // What the code is handed besides the state's inputs — the result of the call before it, when
      // the state is a call followed by its code (SCRIPTS.md §7).
      ...Object.fromEntries(Object.entries(decl.input ?? {}).map(([name, p]) => [name, desugarParameter(p, `operation.input.${name}`, stateId, undefined, lower).param])),
      [SCRIPT_CODE_INPUT]: text(script.code, "operation.script.code"),
      [SCRIPT_FILE_INPUT]: text(script.file, "operation.script.file"),
    },
    output: outputSlotFor(decl.output, stateId),
  };
}

/**
 * What a script state's `llm()` calls inherit (SCRIPTS.md §10): the environment chain the state
 * resolves in, as LITERALS — its model and knobs, tools, permissions, workspace and session — and
 * none of what makes it one operation or another. A computed default is skipped: a call made from
 * code has no field of the state to be evaluated as.
 */
function scriptDefaultsOf(environment: OperationFields): OperationFields {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (["kind", "prompt", "system", "function", "args", "input", "output", "outputs", "body", "script", "path", "names", "functions"].includes(key)) continue;
    if (hasComputedPart(value)) continue;
    out[key] = value;
  }
  return out as OperationFields;
}

/**
 * The call configuration a prompt operation assembles: every authored field hw does not own itself.
 *
 * "The operation IS the call" (REFERENCES.md §7.2) — `model`, `temperature` and the rest sit
 * directly on the operation rather than nested under a `config` bag, so an author writes one flat
 * block and a knob hw has never heard of still reaches the model.
 */
function callConfigOf(decl: OperationFields): Record<string, JsonValue> {
  const config: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(decl)) {
    if (!OPERATION_OWN_FIELDS.has(key) && value !== undefined) config[key] = value as JsonValue;
  }
  return config;
}

/**
 * Build the operation's single object-output slot from the names it returns.
 *
 * The executor seam takes ONE output — a prompt op asks the model for one object — so a map of named
 * returns is lowered into an object schema here. This is what a prompt operation's structured-output
 * contract IS.
 *
 * Built from the OPERATION's own `outputs` and nothing else. It used to fall back to the state's
 * unbound outputs, so a call borrowed its signature from whatever the state around it happened to
 * publish — which is why its result had no address and could only be received, never renamed. A
 * state now says what it publishes and the operation says what it returns, with a binding between
 * them.
 */
function outputSlotFor(output: Record<string, ParameterDecl> | undefined, stateId?: string): NamedParameter<InlineFamily> {
  const produced = Object.entries(output ?? {});
  if (produced.length === 0) return defaultOutput();
  // A LONE entry with an EXPLICIT `kind` means the return IS that value, not a record with one
  // field. That is the only way to say the two things a map otherwise cannot — "the whole return is
  // a blob" (§4.4) and "the whole return is this list", where a wrapper would make
  // `.operation.output.output` the spelling for the value.
  //
  // Explicit is the whole signal: `{ goals: { schema: <array> } }` is a contract for an object with
  // a `goals` field, and `{ goals: { kind: "json", schema: <array> } }` is the list itself. The
  // schemas are identical, so nothing but the author's `kind` can tell them apart.
  //
  // Which is why `kind` on a MULTI-entry map is refused rather than ignored. Reading it only when
  // the map happens to hold one entry would put a cliff under the author: adding a second output
  // would silently turn a bare return into a wrapped one, changing what the callee must hand back
  // and breaking every binding onto it, with nothing said. A map with two entries IS a JSON object
  // contract and its fields are JSON, so a `kind` there had no meaning to lose.
  const [soleName, sole] = produced[0]!;
  if (produced.length === 1 && sole.kind !== undefined) {
    return { name: soleName, kind: sole.kind, ...(sole.schema !== undefined ? { schema: sole.schema } : {}) };
  }
  for (const [name, decl] of produced) {
    if (decl.kind !== undefined) {
      throw new WorkflowLoadError(
        `operation.output.${name}: declares kind '${decl.kind}', but an operation returning more than one name returns a ` +
          `JSON object and its fields are JSON. Drop the kind here, or declare it on the STATE's output slot, which is ` +
          `where "what this value IS" belongs.`,
        stateId,
      );
    }
  }
  const properties: Record<string, JsonValue> = {};
  const required: string[] = [];
  for (const [name, decl] of produced) {
    // An unconstrained slot (no schema) constrains nothing; the checker treats it as universal.
    properties[name] = (decl.schema ?? {}) as JsonValue;
    if (decl.optional !== true && decl.default === undefined) required.push(name);
  }
  const schema: JsonSchema = { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
  return { name: "output", kind: "json", schema };
}

/**
 * Canonicalize every SCOPED NAME a state WRITES, at the place it was written (§1.6, NAMES.md §3).
 *
 * This is the pass that makes scoped names work, and it has to run before the environment merge for
 * one reason: the merge is a nearest-wins overwrite, so afterwards a root's `session: "planning"`
 * and a leaf's are the same string, and lexical scoping needs to tell them apart. Normalizing at the
 * origin stamps the scope on while the origin is still known, and everything downstream — the merge,
 * the variant identity, the engine — then handles one already-scoped value.
 *
 * Three things are written by one state, in this order because each needs the one before:
 *
 *  1. its `names` entries — which decide where a name it declares LIVES, so they come first;
 *  2. its `session` declarations, in the three sites below;
 *  3. every other use — a `{ "$ref": name }` still standing after expansion, wherever it sits.
 *
 * A use's scope is the state that wrote a VISIBLE entry for the name, and the writer of the use when
 * there is none (NAMES.md §3); `$in` redirects either. "Visible" is the chain that reached this state
 * plus its own entries — and, inside a child mount's `environment`, that layer's entries too.
 *
 * The three session sites belong to one state, and all three are its own writing:
 *
 *  - `environment.session` — the default for its SUBTREE;
 *  - `operation.session` — the session its own call joins;
 *  - `children.<key>.environment.session` — a layer it applies to one child (§7.1a). Written by THIS
 *    state, so it scopes here: `$in: "parent"` inside a mount environment means this state's parent.
 *
 * What a state DECLARED, for a descendant's `$join`, is its operation's declaration where it has one
 * and its subtree default otherwise — "the session this state's own call runs in, as it wrote it".
 * A state that only INHERITED one is not a writer, which is what makes `$join: "parent"` able to fail
 * where `$join: "nearest"` succeeds.
 */
function normalizeStateNames(
  def: StateDef,
  writer: SessionWriter,
  ancestry: readonly Ancestor[],
  inherited: VisibleNames,
  table: NameTable,
): { def: StateDef; declared?: NormalizedSession; workspace?: NormalizedWorkspace; error?: { path: string; message: string } } {
  let error: { path: string; message: string } | undefined;
  // FIRST complaint only, and reported against the state rather than thrown: one unusable
  // declaration must not hide every other authoring error in the document.
  const complain = (path: string, message: string): void => {
    error ??= { path, message };
  };

  const namesAt = (authored: unknown, path: string, enclosing: VisibleNames): Record<string, NameEntry> | undefined => {
    if (authored === undefined) return undefined;
    const outcome = normalizeNames(authored, writer, ancestry, enclosing, table, path);
    if ("error" in outcome) {
      complain(outcome.error.path, outcome.error.message);
      return undefined;
    }
    return outcome.names;
  };

  const sessionAt = (path: string, value: unknown, visible: VisibleNames): NormalizedSession | undefined => {
    const outcome = normalizeSession(value as never, writer, ancestry, (name) => visible[name]?.$in);
    if ("error" in outcome) {
      complain(path, outcome.error);
      return undefined;
    }
    const session = outcome.session;
    // A `$join` took an ancestor's declaration verbatim, and the ancestor already bound it.
    if (session !== null && session !== undefined && "$ref" in session && !isSessionJoin(value)) {
      const site = { state: writer.id, path };
      // The plain keys beside the `$ref` override the NAME's configuration, so they go to the table
      // with every other writer's — and are held to the position's type with the rest of it.
      if (outcome.configuration !== undefined) table.configure(session.$ref, session.$in, outcome.configuration, site);
      table.bind(session.$ref, session.$in, "session", site);
    }
    return session;
  };

  // The OTHER providing position. Same three sites, same rule for where the name lives; the plain
  // keys beside a `$ref` configure the NAME, so they go to the table with every other writer's.
  const workspaceAt = (path: string, value: unknown, visible: VisibleNames): NormalizedWorkspace | undefined => {
    const outcome = normalizeWorkspace(value, writer, ancestry, (name) => visible[name]?.$in);
    if ("error" in outcome) {
      complain(path, outcome.error);
      return undefined;
    }
    const workspace = outcome.workspace;
    if (workspace !== undefined && !isFreshWorkspace(workspace) && !(value !== null && typeof value === "object" && "$join" in value)) {
      const site = { state: writer.id, path };
      if (outcome.configuration !== undefined) table.configure(workspace.$ref, workspace.$in, outcome.configuration as Record<string, JsonValue>, site);
      table.bind(workspace.$ref, workspace.$in, "workspace", site);
    }
    return workspace;
  };

  /**
   * Every OTHER use: a `{ "$ref": name }` left standing by expansion, which resolved every `$ref`
   * that named a file. Found by shape rather than by position, so a name works wherever a value
   * does without this pass knowing the list. Some keys are never entered: a JSON Schema's `$ref` is
   * JSON Schema's (REFERENCES.md §6), and `names`, `session` and `workspace` were handled above.
   *
   * Those keys are the FORMAT's, and only where the format is what is being read. Inside an argument
   * bag a key is whatever the function calls its parameter — `workspace`, `session` and `schema` are
   * exactly what a host function is likely to call one — so once the walk is in `args` (`payload`)
   * nothing is skipped: there is no format below that point, only the operation's own data.
   */
  const usesIn = (value: unknown, path: string, visible: VisibleNames, payload = false): unknown => {
    if (Array.isArray(value)) return value.map((item, i) => usesIn(item, `${path}.${i}`, visible, payload));
    if (value === null || typeof value !== "object") return value;
    const node = value as Record<string, unknown>;
    if (typeof node.$ref === "string") {
      const { $ref: name, $in: redirect, ...overrides } = node;
      // What a refused use is left as: still a name, scoped at its writer, so the load goes on and
      // the complaint is what the author reads - not a second error from lowering about the first.
      const unusable = { $ref: name, $in: writer.id };
      const stray = Object.keys(overrides).find((key) => key.startsWith("$"));
      if (stray !== undefined) {
        complain(path, `'${stray}' means nothing beside a '$ref' here — a name in a value position takes '$in' and plain keys that configure it`);
        return unusable;
      }
      if (redirect !== undefined && (typeof redirect !== "string" || redirect === "")) {
        complain(path, "'$in' must name an ancestor state, or one of parent, global");
        return unusable;
      }
      const declaredAt = redirect === undefined ? visible[name]?.$in : undefined;
      const scope = declaredAt !== undefined ? { id: declaredAt } : anchorScope(redirect as string | undefined, writer, ancestry, `name '${name}'`);
      if ("error" in scope) {
        complain(path, scope.error);
        return unusable;
      }
      const site = { state: writer.id, path };
      table.bind(name, scope.id, "value", site);
      // A name whose entry holds ALTERNATIVES is a role, and reads as the choice among them. It has
      // no identity worth a key — nothing is created for it — so the use becomes the pick itself,
      // lowered like one written in place. Read off the IDENTITY the use resolved to (the table),
      // not off whichever entry is nearest: `$in` can reach past a nearer role of the same name.
      const role = table.roleOf(name, scope.id);
      if (role !== undefined) {
        // With no identity there is nothing shared for a use's plain keys to configure, so they are
        // this use's own: they override the alternative chosen HERE (NAMES.md §2's `$ref` row), which
        // is said by laying them over every alternative — whichever is picked carries them.
        if (Object.keys(overrides).length === 0) return role;
        const flat = role.$any.findIndex((alternative) => alternative === null || typeof alternative !== "object" || Array.isArray(alternative));
        if (flat !== -1) {
          complain(path, `the keys beside '$ref: "${name}"' override the alternative that is chosen, and alternative ${flat} of '${name}' is ${JSON.stringify(role.$any[flat])}, which has no keys to override — write it as an object`);
          return unusable;
        }
        return { ...role, $any: role.$any.map((alternative) => mergeJson(alternative as Record<string, JsonValue>, overrides as Record<string, JsonValue>)) };
      }
      table.configure(name, scope.id, overrides as Record<string, JsonValue>, site);
      return { $ref: name, $in: scope.id };
    }
    let out: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(node)) {
      if (!payload && (key === "schema" || key === "names" || key === "session" || key === "workspace")) continue;
      const next = usesIn(child, path === "" ? key : `${path}.${key}`, visible, payload || (key === "args" && ARGS_PARENT.test(path)));
      if (next === child) continue;
      out ??= { ...node };
      out[key] = next;
    }
    return out ?? value;
  };

  let out = def;
  const replace = (patch: Partial<StateDef>): void => {
    out = { ...out, ...patch };
  };

  const ownNames = namesAt(def.environment?.names, "environment.names", inherited);
  const visible: VisibleNames = { ...inherited, ...ownNames };

  let envSession: NormalizedSession | undefined;
  let envWorkspace: NormalizedWorkspace | undefined;
  if (def.environment !== undefined) {
    const environment = { ...def.environment };
    if (ownNames !== undefined) environment.names = ownNames;
    if ("session" in def.environment) {
      envSession = sessionAt("environment.session", def.environment.session, visible);
      environment.session = envSession;
    }
    if ("workspace" in def.environment) {
      envWorkspace = workspaceAt("environment.workspace", def.environment.workspace, visible);
      environment.workspace = envWorkspace;
    }
    replace({ environment });
  }
  let opSession: NormalizedSession | undefined;
  let wroteOp = false;
  let opWorkspace: NormalizedWorkspace | undefined;
  let wroteOpWorkspace = false;
  if (Array.isArray(def.operation)) {
    // A LIST's calls each canonicalize their own, at their own path — and none of them is what the
    // STATE declared, for a `$join` or for its bundle: that is its `environment`'s (SPEC §7.1d).
    replace({
      operation: def.operation.map((call, i) => {
        let written = call;
        if ("session" in call) written = { ...written, session: sessionAt(`operation.${i}.session`, call.session, visible) };
        if ("workspace" in call) written = { ...written, workspace: workspaceAt(`operation.${i}.workspace`, call.workspace, visible) };
        return written;
      }),
    });
  } else if (def.operation !== undefined) {
    if ("session" in def.operation) {
      wroteOp = true;
      opSession = sessionAt("operation.session", def.operation.session, visible);
      replace({ operation: { ...out.operation, session: opSession } as StateDef["operation"] });
    }
    if ("workspace" in def.operation) {
      wroteOpWorkspace = true;
      opWorkspace = workspaceAt("operation.workspace", def.operation.workspace, visible);
      replace({ operation: { ...out.operation, workspace: opWorkspace } as StateDef["operation"] });
    }
  }

  const children = out.children;
  if (children !== undefined) {
    let rewritten: Record<string, ChildDecl> | undefined;
    for (const [key, child] of Object.entries(children)) {
      const layer = child.environment;
      if (layer === undefined || (!("session" in layer) && !("workspace" in layer) && layer.names === undefined)) continue;
      const at = `children.${key}.environment`;
      const mountNames = namesAt(layer.names, `${at}.names`, visible);
      const environment = { ...layer };
      if (mountNames !== undefined) environment.names = mountNames;
      if ("session" in layer) environment.session = sessionAt(`${at}.session`, layer.session, { ...visible, ...mountNames });
      if ("workspace" in layer) environment.workspace = workspaceAt(`${at}.workspace`, layer.workspace, { ...visible, ...mountNames });
      rewritten ??= { ...children };
      rewritten[key] = { ...child, environment };
    }
    if (rewritten !== undefined) replace({ children: rewritten });
  }

  // The remaining uses, over the whole document. A child mount's `environment` sees that layer's
  // names as well; everything else — its wires included — is this state's own scope.
  const { children: mounts, ...rest } = out;
  out = usesIn(rest, "", visible) as StateDef;
  if (mounts !== undefined) {
    const walked: Record<string, ChildDecl> = {};
    for (const [key, child] of Object.entries(mounts)) {
      const { environment, ...wiring } = child;
      const mount = usesIn(wiring, `children.${key}`, visible) as ChildDecl;
      walked[key] =
        environment === undefined
          ? mount
          : { ...mount, environment: usesIn(environment, `children.${key}.environment`, { ...visible, ...(environment.names as VisibleNames | undefined) }) as EnvironmentDecl };
    }
    out = { ...out, children: walked };
  }

  const declared = wroteOp ? opSession : envSession;
  const workspace = wroteOpWorkspace ? opWorkspace : envWorkspace;
  return {
    def: out,
    ...(declared !== undefined ? { declared } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/** Where an `args` key IS an argument bag - on an operation, an environment, or a function's defaults - rather than a slot that happens to be called `args`. */
const ARGS_PARENT = /^(operation(\.\d+)?|environment|children\.[^.]+\.environment)(\.functions\.[^.]+)?$/;

/** One state on the path to a writer, with what it WROTE for each providing position — what a `$join` searches. */
type Ancestor = SessionAncestor & WorkspaceAncestor;

/**
 * Desugar one authored state file into its loaded form.
 *
 * `inherited` is the merged `environment` of every ancestor on the path that reached this state
 * (§5) — empty for a root, and for any caller that loads a state in isolation.
 */
export function desugarState(
  id: string,
  def: StateDef,
  inherited: OperationFields = {},
  refs: StateRefOptions = {},
  inferredChildren?: Record<string, ChildDecl>,
  /** How an expression in THIS state resolves an operation name (§3) — the loader supplies it. */
  lower: LowerOptions = {},
): LoadedState {
  if (def.children === undefined && inferredChildren !== undefined && Object.keys(inferredChildren).length > 0) {
    def = { ...def, children: inferredChildren };
  }
  // The COMPUTED FIELDS of the top level (SPEC §5.3) — `title`, a bound `label`, a bound limit —
  // taken out of the document here, so everything below sees the positions as empty and the
  // bindings are lowered once, with the rest of the state's.
  const top = extractTopLevelFields(def);
  def = top.def;
  // The environment this state resolves in, computed BEFORE anything below is desugared. Every
  // reference in the slots, the wiring and the children resolves against it, so it cannot be
  // assembled at the point the operation is (which is where it used to be) — see
  // `resolutionEnvironment`.
  const environment = resolutionEnvironment(inherited, def.environment);
  const slotMeta: Record<string, SlotMeta> = {};
  const inputs = desugarSlotMap("inputs", def.inputs, id, slotMeta, lower);

  let outputs: Record<string, NamedParameter<InlineFamily>> | undefined;
  // A `prefix*` output declares however many slots the child has, so it cannot be lowered until that
  // child is loaded. Collected here, expanded by the bundle once the closure is known (§3.4).
  const spreads: OutputSpread[] = [];
  if (def.outputs) {
    outputs = {};
    for (const [name, decl] of Object.entries(def.outputs)) {
      if (name.endsWith(SPREAD_SUFFIX)) {
        const child = spreadChildOf(decl.binding);
        if (child === undefined) {
          throw new WorkflowLoadError(
            `outputs.${name}: a '${SPREAD_SUFFIX}' output must bind a child's output — '.children.<key>.output'`,
            id,
          );
        }
        spreads.push({ prefix: name.slice(0, -SPREAD_SUFFIX.length), child, ...(decl.optional !== undefined ? { optional: decl.optional } : {}) });
        continue;
      }
      const { param, meta } = desugarNamedParameter(name, decl, `outputs.${name}`, id, name, lower);
      outputs[name] = param;
      if (meta) slotMeta[`outputs.${name}`] = meta;
    }
  }

  // Guards, lowered HERE rather than by the engine: a guard may CALL an operation, and resolving a
  // callee needs the search path, the referring state and a filesystem — load-time knowledge. Engine-
  // side lowering worked while expressions were operators only, and threw the moment one held a call.
  //
  // One function for both lists: a child's transitions are the state's, narrowed to when that child
  // finishes (§3.3), and lowering them differently would make the same guard mean two things.
  const lowerTransitions = (list: TransitionDecl[] | undefined): LoadedTransition[] | undefined =>
    list?.map((t) => {
      // The overrides desugar exactly as a mount's wiring does — same scope, same forms — so a
      // reader has one rule for "what fills a child's input" wherever it is written.
      const wired: Record<string, Ref<InlineFamily>> = {};
      for (const [name, binding] of Object.entries(t.inputs ?? {})) {
        wired[name] = desugarBinding(binding, `transitions.${t.to}.inputs.${name}`, id, undefined, lower);
      }
      const withInputs = t.inputs === undefined ? {} : { inputRefs: wired };
      if (t.when === undefined) return { ...t, ...withInputs };
      try {
        const parsed = parseExpression(t.when);
        // Which children's OUTCOME the guard reads — the fact that makes it an explicit answer to
        // that child's failure. See `LoadedTransition.handles`.
        const handles = [...new Set(referencesOf(parsed).filter((p) => p[0] === "children" && p[2] === "outcome").map((p) => p[1]!))];
        return {
          ...t,
          ...withInputs,
          whenRef: bindTransitionContext(lowerExpression(parsed, lower), t.to),
          ...(handles.length > 0 ? { handles } : {}),
        };
      } catch (e) {
        // Carried, not thrown — see `LoadedTransition.whenError`.
        return { ...t, ...withInputs, whenError: (e as Error).message };
      }
    });

  let children: Record<string, LoadedChild> | undefined;
  if (def.children) {
    children = {};
    for (const [key, child] of Object.entries(def.children)) {
      const wired: Record<string, Ref<InlineFamily>> = {};
      // The wires marked `each: true`, in declaration order — the fan-out's axes, outer first (§6.2).
      // The flag is a fact about the mount and is taken off the binding here, so the wire itself
      // lowers to the same producer edge any other wire does: the resolver never sees `each`.
      const each: string[] = [];
      const eachExprs: Record<string, string> = {};
      // What the elements become (§6.3) — one answer per mount. The first `each` wire sets it and
      // every later one must agree: a batch is in one place.
      let eachKind: EachKind | undefined;
      let spawn: Partial<SpawnFields> = {};
      for (const [inputName, binding] of Object.entries(child.inputs ?? {})) {
        const where = `children.${key}.inputs.${inputName}`;
        if (typeof binding === "object" && binding !== null && "$expr" in binding && binding.each !== undefined) {
          const kind = eachKindOf(binding.each, where, id);
          if (eachKind !== undefined && kind !== eachKind) {
            throw new WorkflowLoadError(
              `${where}: each: "${kind}" disagrees with the mount's other each wire (each: "${eachKind}") — a mount's elements are one batch, in one place`,
              id,
            );
          }
          eachKind = kind;
          spawn = { ...spawn, ...spawnFieldsOf(binding, kind, where, id) };
          each.push(inputName);
          eachExprs[inputName] = binding.$expr;
          wired[inputName] = desugarBinding({ $expr: binding.$expr }, where, id, undefined, lower);
          continue;
        }
        wired[inputName] = desugarBinding(binding, where, id, undefined, lower);
      }
      const hosted = eachKind !== undefined && eachKind !== "inline";
      // A split is on ONE list: the run it makes is "element i of that list", and an element of a
      // product of two lists is a pair nothing downstream can name a run by.
      if (eachKind === "split" && each.length > 1) {
        throw new WorkflowLoadError(`children.${key}: each: "split" is on one list, and this mount fans out over ${each.length} (${each.join(", ")})`, id);
      }
      children[key] = {
        // A child that declares no `state` is the one its KEY names (REFERENCES.md §7.3), so the
        // common case says the path nowhere — and a declared child differs from an inferred one
        // (§6) only by the wiring it adds.
        state: resolveChildRef(child.state ?? `./${key}`, id, key, refs),
        ...(child.inputs ? { inputs: wired } : {}),
        ...(child.called === true ? { called: true as const } : {}),
        ...("failureValue" in child ? { failureValue: child.failureValue as JsonValue } : {}),
        ...(each.length > 0 ? { each } : {}),
        ...(hosted ? { eachKind: eachKind as HostedEachKind, eachExprs, spawn: { ...SPAWN_DEFAULTS, ...spawn } } : {}),
        // A literal flag stays one; a BOUND one (SPEC §5.3) is lowered in this state's scope, to be
        // resolved when the mount is entered — the moment the flag is read.
        ...(typeof child.async === "boolean" ? { async: child.async } : {}),
        ...(child.async !== undefined && typeof child.async !== "boolean"
          ? { asyncRef: desugarBinding(child.async, `children.${key}.async`, id, undefined, lower) }
          : {}),
        // Carried, never merged here: this layer belongs to the CHILD's chain, and folding it into
        // the parent's own environment would apply it to the parent's operation too (§5).
        ...(child.environment !== undefined ? { environment: child.environment } : {}),
        ...(child.transitions !== undefined ? { transitions: lowerTransitions(child.transitions) } : {}),
        ...(child.needs !== undefined ? { needs: siblingsOf(child.needs, `children.${key}.needs`, def.children, id) } : {}),
        ...(child.assigns !== undefined ? { assigns: assignsOf(child.assigns, `children.${key}.assigns`, id) } : {}),
        ...(child.encloses === true ? { encloses: true as const } : {}),
        ...(child.attach !== undefined ? { attach: attachOf(child.attach, `children.${key}.attach`, id, key, refs, lower) } : {}),
      };
    }
  }

  const transitions = lowerTransitions(def.transitions);

  // The effective operation (§5): the resolution environment above, then the op itself. Only a
  // state that DECLARES an operation gets one — otherwise every pure composite under an
  // `environment`-declaring root would inherit its ancestor's op and start running it.
  // The operation's computed fields come out of the MERGED block (SPEC §5.3): a binding an ancestor's
  // `environment` supplied is this state's to evaluate, in this state's scope, exactly as a literal
  // it supplied is this state's to run under.
  //
  // A LIST is merged per call (SPEC §7.1d): each element is its own `own.operation` over the same
  // chain, and its fields are found under its own index — `operation.1.config.model`.
  const list = Array.isArray(def.operation);
  const authoredCalls: readonly OperationDecl[] = def.operation === undefined ? [] : Array.isArray(def.operation) ? def.operation : [def.operation];
  const calls = authoredCalls.map((call, i) => {
    const mergedAll = withFunctionDefaults(mergeOperationFields(environment, call));
    const extracted = extractOperationFields(mergedAll);
    const split = splitExecEnvironment(extracted.op);
    const found = list ? extracted.found.map((f) => ({ ...f, path: indexedFieldPath(f.path, i) })) : extracted.found;
    const lowered = lowerFields(found, (binding, where) => desugarBinding(binding, where, id, undefined, lower), split.env);
    return { mergedAll, split, fields: lowered };
  });

  const fields = [
    // A top-level field's own `environment` layers over the STATE's — a single operation's, and
    // nothing for a list, whose calls each have their own (`environmentOf`).
    ...lowerFields(top.found, (binding, where) => desugarBinding(binding, where, id, undefined, lower), list ? undefined : calls[0]?.split.env),
    ...calls.flatMap((c) => c.fields),
  ];
  // A field that reads itself, through however many others, can never settle (§5.3).
  const cycle = fieldCycle(fields);
  if (cycle !== undefined) {
    throw new WorkflowLoadError(`fields form a cycle: ${cycle.join(" → ")}`, id);
  }

  // The cursor's order, defaulted to the order the children were declared in (§6). Resolved here
  // rather than in the engine so the validator's reachability pass and the lint surface see the same
  // spine the engine will walk.
  const sequence = def.sequence ?? (children ? Object.keys(children) : undefined);

  // An operation the merged chain never completed is an AUTHORING error, so it is carried as data
  // and reported by the validator alongside every other one. Throwing here instead aborted the load
  // at the first such state, and the author saw a downstream consequence — "this leaf has no kind" —
  // in place of the mistake they actually made two files away.
  const operationOrError = list ? describeOperationList(calls.map((c) => c.split), id, lower) : describeOperation(calls[0]?.split, id, def.outputs, lower);
  const single = list ? undefined : calls[0];
  const operationEnvironment = list
    ? { environment: calls.map((c) => c.split.env) }
    : single !== undefined && Object.keys(single.split.env).length > 0
      ? { environment: single.split.env }
      : {};

  const vars = lowerVars(def.vars, id, lower);

  const { operation, environment: _e, inputs: _i, outputs: _o, vars: _v, children: _c, sequence: _s, transitions: _t, title: _title, label, description, limits, ...rest } = def;
  return {
    ...rest,
    ...(vars !== undefined ? { vars } : {}),
    // Literal where the author wrote a literal; a bound one left the position empty (`fields`).
    ...(typeof label === "string" ? { label } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(limits !== undefined ? { limits: limits as LimitsDecl } : {}),
    ...(fields.length > 0 ? { fields } : {}),
    id,
    ...(inputs ? { inputs } : {}),
    ...(outputs ? { outputs } : {}),
    ...(children ? { children } : {}),
    ...(transitions ? { transitions } : {}),
    ...(sequence ? { sequence, sequenceAuthored: def.sequence !== undefined } : {}),
    ...(operationOrError.operation !== undefined ? { operation: operationOrError.operation } : {}),
    ...(operationOrError.error !== undefined ? { operationError: operationOrError.error } : {}),
    ...operationEnvironment,
    // The session this state's SUBTREE resolves in, recorded separately from `environment` because
    // `environment` exists only on a state that declares an OPERATION. A pure composite that
    // declares `environment.session` — the ordinary way to give a whole subtree one session — would
    // otherwise carry no trace of it, and the engine would key its children's resource bundle on the
    // run instead of on the name the author wrote (DESIGN.md §1.6).
    // Cast, because `ExecEnvironmentDecl.session` is the AUTHORED union and this is the normalized
    // one: `normalizeStateSessions` ran over every writer on this path before the merge, so what the
    // chain holds here has its scope resolved and its `join` already taken (`session.ts`).
    ...("session" in environment ? { scopeSession: environment.session as NormalizedSession } : {}),
    // The bundle this state's OWN instance runs in is what its call runs in — its operation's
    // `workspace` where it wrote one, else the chain's. A child the chain names a workspace for
    // resolves its own, through its own `scopeWorkspace`; one it names none for inherits the
    // ENCLOSING INSTANCE's bundle (`resourceKeyFor`) — which, under a state that has both an
    // operation and children, is the bundle that operation runs in. Deliberately unlike the rest of
    // `operation`: a bundle belongs to an instance, and "absent" means "where my parent is working".
    // A LIST's calls are not the instance, so its bundle is the chain's; a call naming a workspace
    // runs in that one, as a binding's own call does (SPEC §7.1d).
    ...(single !== undefined && "workspace" in single.mergedAll
      ? { scopeWorkspace: single.mergedAll.workspace as NormalizedWorkspace }
      : "workspace" in environment
        ? { scopeWorkspace: environment.workspace as NormalizedWorkspace }
        : {}),
    ...functionDefaultsOf(def),
    ...(!list && (def.operation as OperationDecl | undefined)?.script !== undefined ? { scriptDefaults: scriptDefaultsOf(environment) } : {}),
    ...(spreads.length > 0 ? { outputSpreads: spreads } : {}),
    ...(Object.keys(slotMeta).length > 0 ? { slotMeta } : {}),
  };
}

/**
 * A state's `vars` (SPEC §4.8), each initial value lowered to a binding.
 *
 * A `default` is a VALUE first, as a slot's is: a string is the string it spells unless it is a
 * leading-dot runtime reference, an array or plain object is the literal it is (with any `$binding`
 * or name inside it computed), and only the binding forms — `{ "$expr" }`, `{ "$literal" }`, a base
 * ref — are read as bindings. So `"default": []` and `"default": ""` say what they look like.
 */
function lowerVars(decls: StateDef["vars"], id: string, lower: LowerOptions): Record<string, LoadedVar> | undefined {
  if (decls === undefined) return undefined;
  if (typeof decls !== "object" || decls === null || Array.isArray(decls)) throw new WorkflowLoadError(`vars: must be an object of variable declarations, by name`, id);
  const out: Record<string, LoadedVar> = {};
  for (const [name, decl] of Object.entries(decls)) {
    const where = `vars.${name}`;
    if (!VAR_NAME.test(name)) throw new WorkflowLoadError(`${where}: '${name}' is not a variable name — a name is an identifier (letters, digits, '_'), so it reads back out of 'name#<address>' unambiguously`, id);
    if (typeof decl !== "object" || decl === null || Array.isArray(decl)) throw new WorkflowLoadError(`${where}: must be a declaration — { schema?, default?, const? }`, id);
    if (decl.const !== undefined && typeof decl.const !== "boolean") throw new WorkflowLoadError(`${where}.const: must be true or false`, id);
    // A value the FILE holds (SPEC §5.5) is the literal it is, untouched: lowering it as an authored
    // default would read a canvas's bindings, or a string that starts with a dot, as computed.
    const bound = decl.boundFields;
    if (bound !== undefined) {
      if (decl.fileValue !== true) throw new WorkflowLoadError(`${where}.boundFields: only a file-held default (fileValue) has fields bound over it`, id);
      if (!Array.isArray(bound) || !bound.every((f) => f !== null && typeof f === "object" && Array.isArray(f.path) && f.path.length > 0 && f.path.every((s) => typeof s === "string") && f.binding !== undefined)) {
        throw new WorkflowLoadError(`${where}.boundFields: must be a list of { path, binding }, each path a non-empty list of field names`, id);
      }
    }
    const init =
      decl.default === undefined && bound === undefined
        ? undefined
        : bound !== undefined && bound.length > 0
          ? lowerLiteral(fieldsBoundOver((decl.default ?? {}) as JsonValue, bound), `${where}.default`, id, lower)
          : decl.fileValue === true
            ? { json: decl.default as JsonValue }
            : lowerVarDefault(decl.default!, `${where}.default`, id, lower);
    out[name] = {
      ...(decl.schema !== undefined ? { schema: decl.schema } : {}),
      ...(init !== undefined ? { init } : {}),
      ...(typeof decl.description === "string" ? { description: decl.description } : {}),
      ...(decl.const === true ? { const: true as const } : {}),
      ...(decl.fileValue === true ? { fileValue: true as const } : {}),
      ...(bound !== undefined && bound.length > 0 ? { boundFields: bound } : {}),
    };
  }
  return out;
}

/**
 * A file-held value with some fields computed (`VarDecl.boundFields`), as a literal `lowerLiteral`
 * reads: each bound path a `{ "$binding" }`, and every other part of the file's value kept literal —
 * wrapped as `{ "$literal" }` where it holds a key a literal would otherwise compute (`$binding`, a
 * name use), since what the file holds is never read as a binding.
 */
function fieldsBoundOver(value: JsonValue, fields: ReadonlyArray<{ path: string[]; binding: BindingDecl }>): JsonValue {
  const build = (at: JsonValue | undefined, prefix: readonly string[]): JsonValue | undefined => {
    const under = fields.filter((f) => prefix.every((step, i) => f.path[i] === step));
    if (under.length === 0) return at === undefined || !hasComputedPart(at) ? at : ({ $binding: { $literal: at } } as unknown as JsonValue);
    const exact = under.find((f) => f.path.length === prefix.length);
    if (exact !== undefined) return { $binding: exact.binding } as unknown as JsonValue;
    const base = at !== null && typeof at === "object" && !Array.isArray(at) ? (at as Record<string, JsonValue>) : {};
    const keys = new Set([...Object.keys(base), ...under.map((f) => f.path[prefix.length]!)]);
    const out: Record<string, JsonValue> = {};
    for (const key of keys) {
      const built = build(base[key], [...prefix, key]);
      if (built !== undefined) out[key] = built;
    }
    return out;
  };
  return build(value, []) ?? {};
}

/** A mount's `needs` (SPEC §5.5): sibling keys, each one this state declares. */
function siblingsOf(value: unknown, where: string, siblings: Record<string, ChildDecl>, id: string): string[] {
  if (!Array.isArray(value) || !value.every((k) => typeof k === "string")) throw new WorkflowLoadError(`${where}: must be a list of sibling child keys`, id);
  for (const key of value as string[]) if (siblings[key] === undefined) throw new WorkflowLoadError(`${where}: '${key}' is not a child of this state`, id);
  return [...(value as string[])];
}

/**
 * A mount's `attach` (SPEC §5.5): the state mounted into the child, its wiring from the child's scope,
 * and the child's outputs it is handed as they resolve (`assigns`).
 */
function attachOf(value: unknown, where: string, id: string, key: string, refs: StateRefOptions, lower: LowerOptions): NonNullable<LoadedChild["attach"]> {
  const a = value as ChildDecl["attach"] | null;
  if (a === null || typeof a !== "object" || typeof a.state !== "string") throw new WorkflowLoadError(`${where}: must be { state: <state reference>, inputs?, assigns? }`, id);
  if (a.inputs !== undefined && (a.inputs === null || typeof a.inputs !== "object" || Array.isArray(a.inputs))) throw new WorkflowLoadError(`${where}.inputs: must be an object of bindings, by input`, id);
  const inputs: Record<string, Ref<InlineFamily>> = {};
  for (const [name, binding] of Object.entries(a.inputs ?? {})) inputs[name] = desugarBinding(binding, `${where}.inputs.${name}`, id, undefined, lower);
  const assigns = a.assigns !== undefined ? assignsOf(a.assigns, `${where}.assigns`, id) : [];
  return { state: resolveChildRef(a.state, id, key, refs), ...(a.inputs !== undefined ? { inputs } : {}), ...(assigns.length > 0 ? { assigns } : {}) };
}

/** A mount's `assigns` (SPEC §5.5): which output goes to which variable on success. */
function assignsOf(value: unknown, where: string, id: string): ChildAssign[] {
  if (!Array.isArray(value)) throw new WorkflowLoadError(`${where}: must be a list of { output, var, path? }`, id);
  return value.map((entry, i) => {
    const e = entry as Partial<ChildAssign> | null;
    if (e === null || typeof e !== "object" || typeof e.output !== "string" || typeof e.var !== "string" || !VAR_NAME.test(e.var)) {
      throw new WorkflowLoadError(`${where}.${i}: must be { output: <output name>, var: <variable name>, path?: [<field>, ...] }`, id);
    }
    if (e.path !== undefined && (!Array.isArray(e.path) || !e.path.every((step) => typeof step === "string"))) {
      throw new WorkflowLoadError(`${where}.${i}.path: must be a list of field names`, id);
    }
    return { output: e.output, var: e.var, ...(e.path !== undefined && e.path.length > 0 ? { path: [...e.path] } : {}) };
  });
}

function lowerVarDefault(value: JsonValue | BindingDecl, where: string, id: string, lower: LowerOptions): Ref<InlineFamily> {
  if (typeof value === "string") return isRuntimeReference(value) ? desugarBinding(value, where, id, undefined, lower) : { json: value };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return lowerLiteral(value as JsonValue, where, id, lower);
  const binding = value as Exclude<BindingDecl, string>;
  if (isBaseRef(binding) || "$expr" in binding || "$literal" in binding) return desugarBinding(binding, where, id, undefined, lower);
  return lowerLiteral(value as JsonValue, where, id, lower);
}

/**
 * Every variable NAME a loaded state uses (SPEC §4.8) — each `.vars.<name>` read in any of its
 * bindings, guards, fields or initial values, and each `on_event('var.changed', { var })` it waits
 * on — found structurally in what it lowered to, so no spelling of a read is missed.
 */
function varUsesOf(state: LoadedState): Set<string> {
  const uses = new Set<string>();
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    seen.add(node);
    const producer = (node as { op?: unknown }).op;
    if (typeof producer === "object" && producer !== null) {
      const path = pathOfRef(node as Ref<InlineFamily>);
      if (path !== undefined && path[0] === VARS_NAMESPACE && path[1] !== undefined) uses.add(path[1]);
    }
    const listen = varListenOf(node);
    if (listen !== undefined) uses.add(listen.name);
    for (const child of Array.isArray(node) ? node : Object.values(node)) walk(child);
  };
  // Only the state's OWN positions: `vars` declarations' inits are read in this scope too.
  const { children, ...own } = state;
  walk(own);
  for (const child of Object.values(children ?? {})) {
    walk({ inputs: child.inputs, asyncRef: child.asyncRef, transitions: child.transitions });
    // An output a child's success ASSIGNS is a write of a variable this state's scope must reach.
    for (const assign of child.assigns ?? []) uses.add(assign.var);
  }
  return uses;
}

/**
 * Whether `child` is ENCLOSED by `parent` in one workflow (SPEC §4.8) — its id a path under the
 * parent's, as `review/critique` is under `review`. Source ids, never variants: a variant suffix is
 * about the environment a state loads in, not where it sits.
 */
export function isEnclosedBy(child: string, parent: string): boolean {
  return child.startsWith(`${parent}/`);
}

/** A variable use nothing in scope declares — a load error, naming the path the scope was read down. */
function unresolvedVar(name: string, variant: string, ancestry: readonly Ancestor[]): WorkflowLoadError {
  const along = ancestry.length > 0 ? ` (reached through ${ancestry.map((a) => a.id).join(" → ")})` : "";
  return new WorkflowLoadError(
    `'.vars.${name}' — no state enclosing this one in its workflow declares a variable '${name}'${along}; declare it in 'vars' here or on an enclosing state`,
    variant,
  );
}

/**
 * Every `functions` block this state WROTE, with the path it wrote it at — its own `environment`'s,
 * and each layer it applies to one child (`children.<key>.environment`). Both are its writing, so
 * both are checked at its lines.
 */
function functionDefaultsOf(def: StateDef): Pick<LoadedState, "functionDefaults"> {
  const written: NonNullable<LoadedState["functionDefaults"]> = [];
  if (def.environment?.functions !== undefined) written.push({ path: "environment.functions", functions: def.environment.functions });
  for (const [key, child] of Object.entries(def.children ?? {})) {
    if (child.environment?.functions !== undefined) written.push({ path: `children.${key}.environment.functions`, functions: child.environment.functions });
  }
  return written.length > 0 ? { functionDefaults: written } : {};
}

/**
 * Does the DECLARED type of a receiver have this property — the question that separates a callable
 * input being called (`.inputs.f(x)`) from a receiver call (`.inputs.xs.map(f)`), NAMES.md §8.
 *
 * Answered from the state's own `inputs`, which is where a callable value is declared: `.inputs`
 * has a property per slot, and below a slot its schema says. Anything else — a child's output, a
 * call's result — has no declaration in hand at this point, and "cannot say" is `false`: the word
 * after the dot is then tried as an operation, and a callable that really is there is still reached
 * the way it always could be, `(.children.k.output.f)(x)`.
 */
function declaresProperty(def: StateDef, recv: Expr, name: string): boolean {
  const path = selfPathOf(recv);
  if (path === undefined || path[0] !== "inputs") return false;
  if (path.length === 1) return def.inputs !== undefined && Object.hasOwn(def.inputs, name);
  let schema: unknown = def.inputs?.[path[1]!]?.schema;
  for (const segment of [...path.slice(2), name]) {
    const properties = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
    if (properties === undefined || !Object.hasOwn(properties, segment)) return false;
    schema = properties[segment];
  }
  return true;
}

/**
 * Put a function's DEFAULT ARGUMENTS under the state's own (NAMES.md §7).
 *
 * Read off the merged block, where the chain's `functions` has already merged per key down the
 * tree, and applied only once the callee's NAME is in hand — which is the point of keying the
 * defaults by function: `args` written on a root would reach every function under it, and a change
 * of `kind` would drop it (`KIND_SPECIFIC`), while this reaches exactly the function it names and is
 * not the operation's `args` until this moment. A bound callee (`function: { "$expr" }`) has no name
 * at load and takes no defaults.
 */
function withFunctionDefaults(merged: OperationFields): OperationFields {
  const name = typeof merged.function === "string" ? merged.function : undefined;
  const defaults = name === undefined ? undefined : merged.functions?.[name]?.args;
  if (defaults === undefined || inferredKind(merged) !== "function") return merged;
  return { ...merged, args: mergeArgs(defaults, merged.args) };
}

/**
 * Expand a state's `prefix*` outputs, now that its children are loaded (§3.4).
 *
 * Each of the named child's declared outputs becomes an output of THIS state, prefixed and bound to
 * it — so a parent can republish a child's whole result without restating every slot, and still get
 * one typed slot per value rather than one opaque object.
 */
function expandOutputSpreads(state: LoadedState, states: Record<string, LoadedState>): void {
  if (state.outputSpreads === undefined) return;
  const outputs = state.outputs ?? {};
  const slotMeta = state.slotMeta ?? {};
  for (const spread of state.outputSpreads) {
    const childRef = state.children?.[spread.child];
    const childState = childRef ? states[childRef.state] : undefined;
    // An unknown child is a VALIDATION error with the field attached; expanding nothing keeps the
    // load going so the validator can say so properly.
    if (!childState) continue;
    for (const [name, slot] of Object.entries(childState.outputs ?? {})) {
      const target = `${spread.prefix}${name}`;
      // An explicitly declared slot wins over a spread — the author named that one on purpose.
      if (outputs[target] !== undefined) continue;
      outputs[target] = {
        name: target,
        kind: slot.kind,
        ...(slot.schema !== undefined ? { schema: slot.schema } : {}),
        binding: desugarBinding(`.children.${spread.child}.output.${name}`, `outputs.${spread.prefix}${SPREAD_SUFFIX}`, state.id),
      };
      const childMeta = childState.slotMeta?.[`outputs.${name}`];
      const optional = spread.optional ?? childMeta?.optional;
      if (optional !== undefined) slotMeta[`outputs.${target}`] = { optional };
    }
  }
  state.outputs = outputs;
  if (Object.keys(slotMeta).length > 0) state.slotMeta = slotMeta;
}

/**
 * The picture a prompt is asked for when all its state gives back is one. A picture is no field of a JSON
 * answer, so nothing else could be meant. An SVG is words, and a model that writes words can write it.
 */
function pictureAnswered(outputs: Record<string, NamedParameterDecl> | undefined): NamedParameter<InlineFamily> | undefined {
  const open = Object.entries(outputs ?? {}).filter(([, slot]) => slot.binding === undefined);
  const [name, slot] = open[0] ?? [];
  const media = slot?.schema?.contentMediaType;
  if (name === undefined || open.length !== 1 || kindOf(slot!) !== "blob" || typeof media !== "string" || !media.startsWith("image/") || media.startsWith("image/svg")) return undefined;
  return { name, kind: "blob", schema: slot!.schema! };
}

/** Lower the merged operation, keeping an incomplete one as a reportable error rather than a throw. */
function describeOperation(
  split: { op: OperationFields } | undefined,
  id: string,
  outputs: Record<string, NamedParameterDecl> | undefined,
  lower: LowerOptions,
): { operation?: Operation<InlineFamily>; error?: string } {
  if (split === undefined) return {};
  try {
    const operation = desugarOperation(split.op, id, outputs, lower);
    const picture = operation.kind === "prompt" && split.op.output === undefined ? pictureAnswered(outputs) : undefined;
    return { operation: picture !== undefined ? { ...operation, output: picture } : operation };
  } catch (e) {
    if (e instanceof WorkflowLoadError) return { error: e.message.replace(`${id}: `, "") };
    throw e;
  }
}

/**
 * Lower an operation LIST call by call (SPEC §7.1d). One call the chain never completed makes the
 * whole list unbuildable — a list missing a call is not the list the author wrote — and the error
 * names which call. `[]` is refused: a state with no operation leaves the field out.
 */
function describeOperationList(
  splits: readonly { op: OperationFields }[],
  id: string,
  lower: LowerOptions,
): { operation?: readonly Operation<InlineFamily>[]; error?: string } {
  if (splits.length === 0) return { error: "operation is an empty list — a state with no operation leaves the field out" };
  const operation: Operation<InlineFamily>[] = [];
  for (const [i, split] of splits.entries()) {
    // No state outputs to default from: a list's result is an array, and the state binds each output
    // it declares rather than having one poured into it (§7.1d).
    const built = describeOperation(split, id, undefined, lower);
    if (built.error !== undefined) return { error: `operation[${i}]: ${built.error}` };
    operation.push(built.operation!);
  }
  return { operation };
}

/** A field path found on one call of a list, moved under that call's index: `operation.config.model` → `operation.1.config.model`. */
function indexedFieldPath(path: string, index: number): string {
  const [root, ...rest] = path.split(".");
  return root === "operation" || root === "environment" ? [root, String(index), ...rest].join(".") : path;
}

/** Resolve a `children[].state` reference, reporting it against the field that named it. */
function resolveChildRef(ref: string, parentId: string, key: string, refs: StateRefOptions): string {
  try {
    return resolveStateRef(ref, { ...refs, from: parentId });
  } catch (e) {
    if (e instanceof StateRefError) throw new WorkflowLoadError(`children.${key}.state: ${e.message}`, parentId);
    throw e;
  }
}

// --- Bundle loading -----------------------------------------------------------

export interface LoadBundleOptions extends Omit<StateRefOptions, "defaultRoot"> {
  /**
   * Where a bare reference hangs off — one root, or an ordered SEARCH PATH (EXPRESSIONS.md §4).
   *
   * A list is searched in order for a *document* reference, where a filesystem is in hand to test a
   * candidate against. A `children[].state` does not search — state-id resolution is pure path
   * arithmetic with nothing to check existence with — but it does fold a rooted or absolute spelling
   * back against EVERY entry, so `$BASE/lib/review` and a project's own `lib/review` name one state
   * rather than two.
   */
  defaultRoot?: string | readonly string[];
  /**
   * Whether a bare reference matching at more than one path entry is worth reporting. `"override"`
   * suits a caller that layers roots deliberately — see `ReferenceOptions.shadowing`.
   */
  shadowing?: "warn" | "override";
  /** The ordered layer roots a bare `$` searches — see `ReferenceOptions.rootPath`. */
  rootPath?: readonly string[];
  /**
   * Fetch a state the `files` map does not hold, by canonical id — how an out-of-tree reference
   * (`/opt/workflows/lib/review`, `$JAIRA/shared/x`) is read. Sync, because loading is; returning
   * `undefined` leaves the reference to the validator to report as unknown.
   */
  loadState?: (id: string) => unknown | undefined;
  /**
   * The filesystem document references resolve against (REFERENCES.md §1.1). Absent ⇒ expansion is
   * skipped, which is what an in-memory bundle with no references wants.
   */
  vfs?: Vfs;
  /**
   * The registry the bundle will run against — a CONTRIBUTOR on the search path (SPEC §7.1).
   *
   * Loading reads the registry for the same reason validation does (DESIGN §7): a callee's declared
   * slots are what a call binds against, and for a host function those slots live on the entry. This
   * replaced a `documents` option that let a host ship an operation DOCUMENT beside its
   * implementation, which existed only because registering the implementation said what a function
   * does and nothing about how it is called. An entry declares that itself now.
   *
   * Absent ⇒ the registry is not on the path at all, and `operation.function` keeps its older
   * meaning: a bare name the validator checks and the engine looks up at dispatch.
   */
  functions?: ReadonlyMap<string, EntrySignature>;
  /**
   * How a dotted symbol resolves to the MODULE contributing it (SPEC §7.5.2).
   *
   * Built by `createSymbolIndex`, which is asynchronous once and synchronous thereafter — which is
   * what lets a sync loader consult it. Absent ⇒ no module contributes anything, which is the
   * behavior that predates the feature.
   */
  symbols?: SymbolIndex;
  /** Parsed documents, shared across every reference this load resolves. */
  documentCache?: Map<string, unknown>;
  /**
   * The bridge from a resolved js/ts symbol to an operation (SPEC §7.5).
   *
   * Absent ⇒ a module callee is an authoring error rather than silently unresolvable, because a
   * loader that can FIND a symbol and cannot type it would report "not an operation document" about
   * a file that is perfectly good.
   */
  userFunctions?: UserFunctions;
  /** Non-fatal ambiguities from reference resolution (§9). */
  onWarn?: (message: string) => void;
  /** Every file expansion read, for the snapshot closure (§8.1). */
  onReferencedFile?: (file: string) => void;
  /**
   * How a canvas's inline `hw-ts` node is compiled (SPEC §5.5) — `canvasScriptCompiler`, which
   * `loadBundleFromDir` builds itself when a canvas needs one. Absent ⇒ such a node is a load error.
   */
  compileScript?: InlineScriptCompiler;
  /**
   * The root is a canvas a person OPENED (SPEC §5.5): it draws itself with `render_canvas`, runs
   * nothing by itself, and runs a node on its `canvas.run` event. Without it — and always for a canvas
   * mounted by another state — a canvas is read as CALLED: it runs the nodes its outputs need.
   */
  openCanvas?: boolean;
}

/**
 * Load a bundle from raw file contents (`stateId or relative path` → parsed JSON), desugaring
 * each state. Restricts the bundle to the transitive closure reachable from `rootId` so the
 * snapshot hash never varies with unrelated files lying around the workflow dir.
 *
 * The walk carries the ENVIRONMENT CHAIN (§5): each state's effective operation is merged from every
 * ancestor's `environment` on the path that reached it. That is a property of the path, not of the
 * file — the tree convention is only a convention, so a shared library state can be mounted under
 * two different parents. When those two parents would give it two DIFFERENT environments the load
 * fails rather than picking one, because either choice would be silently wrong for the other mount.
 */
export function loadBundle(files: Record<string, unknown>, rootRef: string, options: LoadBundleOptions = {}): WorkflowBundle {
  // `resolveStateRef` does path arithmetic with no filesystem in hand, so it cannot SEARCH a path —
  // it has nothing to test a candidate's existence against. It is given the whole path anyway,
  // because folding a rooted spelling back to a bare id needs no oracle: `$BASE/lib/review` is
  // `lib/review` whether or not the file is there. Searching for a `children[].state` would need an
  // existence oracle and remains a separate decision.
  const refs: StateRefOptions = {
    ...(options.defaultRoot !== undefined ? { defaultRoot: options.defaultRoot } : {}),
    ...(options.roots !== undefined ? { roots: options.roots } : {}),
    ...(options.rootPath !== undefined ? { rootPath: options.rootPath } : {}),
  };
  const authored = new Map<string, StateDef>();
  const rootId = resolveStateRef(rootRef, refs);
  const canvases = new Map<string, string>();
  for (const [key, raw] of Object.entries(files)) {
    const id = resolveStateRef(stateIdFromPath(key), refs);
    // A CANVAS (SPEC §5.5) is read below, once every other file is in hand: its file nodes and its
    // `workflow` are read for their ports and types.
    if (isCanvasFile(key)) {
      canvases.set(id, key);
      continue;
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new WorkflowLoadError("state file is not a JSON object", id);
    }
    const def = raw as StateDef;
    if (def.id !== undefined && resolveStateRef(def.id, refs) !== id) {
      throw new WorkflowLoadError(`declared id '${def.id}' does not match path-derived id '${id}'`, id);
    }
    authored.set(id, def);
  }
  // Each canvas is read into the state documents it is — itself and its inline workflow nodes — and
  // from here on loads like any other. A canvas another one names is read first, for its signature.
  const reading = new Set<string>();
  const readCanvas = (id: string): StateDef | undefined => {
    const key = canvases.get(id)!;
    if (authored.has(id)) return authored.get(id);
    if (reading.has(id)) return undefined; // canvases that name each other: the ports are read off the edges
    reading.add(id);
    const root = typeof options.defaultRoot === "string" ? options.defaultRoot : options.defaultRoot?.[0];
    let read: Record<string, StateDef>;
    try {
      read = canvasStates(files[key], id, {
        ...(options.compileScript !== undefined ? { compileScript: options.compileScript } : {}),
        file: root !== undefined && !/^([a-zA-Z]:)?[\\/]/.test(key) ? `${root.replace(/\\/g, "/")}/${key.replace(/\\/g, "/")}` : key,
        mode: options.openCanvas === true && id === rootId ? "opened" : "called",
        stateOf: (ref) => {
          let named: string;
          try {
            named = resolveStateRef(ref, refs);
          } catch {
            return undefined;
          }
          return authored.get(named) ?? (canvases.has(named) ? readCanvas(named) : undefined);
        },
      });
    } catch (e) {
      throw new WorkflowLoadError((e as Error).message, id);
    } finally {
      reading.delete(id);
    }
    for (const [stateId, def] of Object.entries(read)) {
      if (authored.has(stateId) || (stateId !== id && Object.keys(files).some((k) => k !== key && stateIdFromPath(k) === stateId))) {
        throw new WorkflowLoadError(`the canvas '${key}' defines this state, and so does another file — keep one`, stateId);
      }
      authored.set(stateId, def);
    }
    return authored.get(id);
  };
  for (const id of canvases.keys()) readCanvas(id);

  // The registry as a path CONTRIBUTOR: a predicate, because resolution decides where a name comes
  // from and reading what the entry contributes is a separate question with a separate answer.
  // Built once, since it is asked per callee per state.
  const registryHas = options.functions === undefined ? undefined : (name: string): boolean => options.functions!.has(name);

  const rawById = new Map<string, StateDef>(authored);

  /**
   * Expand one state's document references (REFERENCES.md §4), or pass it through untouched when
   * the caller supplied no filesystem — an in-memory bundle has nothing to resolve against.
   */
  const expandFor = (id: string, def: StateDef, path: readonly string[] | undefined, enclosing: Readonly<Record<string, unknown>>): StateDef => {
    if (options.vfs === undefined) return def;
    // The inherited search path, when the chain declared one, replaces the single default root for
    // this state's bare references (EXPRESSIONS.md §4). The primary root stays first, so an id under
    // it keeps its bare spelling and the snapshot identity is unaffected.
    const defaultRoot = path !== undefined && path.length > 0 ? path : options.defaultRoot;
    try {
      return expandReferences(def, {
        vfs: options.vfs,
        from: id,
        ...(defaultRoot !== undefined ? { defaultRoot } : {}),
        ...(options.roots !== undefined ? { roots: options.roots } : {}),
        ...(options.rootPath !== undefined ? { rootPath: options.rootPath } : {}),
        ...(options.onWarn !== undefined ? { onWarn: options.onWarn } : {}),
        ...(options.shadowing !== undefined ? { shadowing: options.shadowing } : {}),
        ...(options.onReferencedFile !== undefined ? { onRead: options.onReferencedFile } : {}),
        // The names the chain above declares: what a bare string here may mean before it means a
        // file, and what an entry pasting its own name pastes (NAMES.md §4, §6).
        enclosing,
      }) as StateDef;
    } catch (e) {
      throw new WorkflowLoadError((e as Error).message, id);
    }
  };

  /**
   * Children by DIRECTORY, for a state that declares none (§6).
   *
   * A state owns the namespace under its own id, so the states one segment below it are its
   * children — `feature/plan/goals` and `feature/plan/context` are `feature/plan`'s, keyed by
   * basename, alphabetically. The bundle's own file map IS the directory listing, so this needs no
   * filesystem and gives the same answer whether it is reading live `workflows/` or a snapshot.
   *
   * Only an ABSENT `children` infers. `"children": {}` is an author saying "none", and a leaf that
   * happens to have a directory beside it must be able to say so.
   */
  const childrenByParent = new Map<string, Record<string, ChildDecl>>();
  for (const childId of [...authored.keys()].sort()) {
    const cut = childId.lastIndexOf("/");
    if (cut <= 0) continue;
    const parent = childId.slice(0, cut);
    if (!authored.has(parent)) continue;
    const bucket = childrenByParent.get(parent) ?? {};
    bucket[childId.slice(cut + 1)] = { state: childId };
    childrenByParent.set(parent, bucket);
  }

  /** Read a state the files map doesn't hold — the out-of-tree escape hatch. */
  const fetch = (id: string): StateDef | undefined => {
    const known = rawById.get(id);
    if (known !== undefined) return known;
    const raw = options.loadState?.(id);
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new WorkflowLoadError("state file is not a JSON object", id);
    const def = raw as StateDef;
    rawById.set(id, def);
    return def;
  };

  if (fetch(rootId) === undefined) {
    throw new WorkflowLoadError(`root state '${rootId}' not found in bundle`);
  }
  /**
   * The id one MOUNT of a state loads under.
   *
   * A state mounted under two parents that hand it different environments is running as two
   * different things, so it gets two entries — the first mount keeps the plain id, and any later
   * one that inherits something different gets a `#`-suffixed VARIANT. Everything downstream
   * (validation, snapshots, the board, events) then goes on treating a state as one id with one
   * operation, which is what it needs to be; only the loader knows a variant exists.
   *
   * The suffix hashes the inherited environment rather than the parent's name, so the id depends on
   * what the state RUNS AS and not on where it was reached from: two parents that happen to pass the
   * same environment collapse back onto one entry, which is both correct and what keeps the ordinary
   * shared-library case from sprouting duplicates.
   */
  const variantsById = new Map<string, Map<string, string>>();
  const variantFor = (id: string, identity: string): string => {
    let byIdentity = variantsById.get(id);
    if (byIdentity === undefined) {
      byIdentity = new Map();
      variantsById.set(id, byIdentity);
    }
    const existing = byIdentity.get(identity);
    if (existing !== undefined) return existing;
    const variant = byIdentity.size === 0 ? id : `${id}${VARIANT_SEPARATOR}${sha256Hex(identity).slice(0, 8)}`;
    byIdentity.set(identity, variant);
    return variant;
  };

  // Transitive closure from the root, carrying each path's accumulated environment.
  const states: Record<string, LoadedState> = {};
  // What the whole tree says about its scoped names — filled by each state as it is reached, closed
  // after the walk, because a name's configuration has writers on more than one path (NAMES.md §4).
  const names = new NameTable();
  const sourceOf = new Map<string, string>();
  // The variables VISIBLE to each state from the states enclosing it (SPEC §4.8), by name → the
  // variant that declares it — the lexical half of a scope, carried down each mount the walk takes.
  const varUsesByVariant = new Map<string, ReadonlySet<string>>();
  const queue: Array<{ id: string; variant: string; inherited: OperationFields; ancestry: readonly Ancestor[]; vars: Readonly<Record<string, string>>; attach?: LoadedChild["attach"] }> = [
    { id: rootId, variant: rootId, inherited: {}, ancestry: [], vars: {} },
  ];
  while (queue.length > 0) {
    const { id, variant, inherited, ancestry, vars: enclosingVars, attach } = queue.shift()!;
    if (states[variant]) {
      // Reached again, down another mount: every variable it uses must resolve on THIS path too,
      // since a scope is the chain of the instance a mount makes, and this mount makes one.
      const declaredHere = Object.keys(states[variant].vars ?? {});
      for (const name of varUsesByVariant.get(variant) ?? []) {
        if (!declaredHere.includes(name) && enclosingVars[name] === undefined) throw unresolvedVar(name, variant, ancestry);
      }
      continue;
    }
    const visibleVars: Record<string, string> = { ...enclosingVars };
    const def = rawById.get(id);
    if (!def) {
      // Missing children are a VALIDATION error (with context), not a load error —
      // keep loading so the validator can report all of them at once.
      continue;
    }
    sourceOf.set(variant, id);
    // Document references are expanded FIRST, so children inference, environment inheritance and
    // desugaring all see a state as though the author had typed it out in full (§8).
    // The search path this state resolves under has to be known BEFORE its own document is expanded,
    // which is why it is read off the raw `environment` rather than the expanded one. That is the
    // cycle §9 flagged, and this is where it breaks: a state whose `environment` is itself a
    // transclusion cannot use a path declared inside that same transclusion — you cannot resolve a
    // reference with a path you have not loaded yet. Everything else inherits normally.
    const ownEnvironment = def.environment !== undefined && !Array.isArray(def.environment) && typeof def.environment === "object" ? def.environment : undefined;
    const searchPath = resolutionEnvironment(inherited, ownEnvironment).path;
    const expanded = expandFor(id, def, searchPath, inherited.names ?? {});
    // Desugared against the SOURCE id: `./goals` means "under the state's own path", and a variant
    // suffix is an identity for this mount, not a different place on disk.
  /**
   * Resolve an operation NAME used in an expression to the operation it denotes (EXPRESSIONS.md §3).
   *
   * A path-resolved callee is an operation DOCUMENT — the same `OperationFields` an `operation` block
   * is written in — so `$/functions/classify.json` looks exactly like the operation it would be if
   * typed inline. That is what makes a built-in and a project's own indistinguishable (§2), and it is
   * why the document carries its own `input` declarations: they are the signature a call's positional
   * arguments bind against (§3.3).
   *
   * A callee is ALWAYS a reference — children and callees are separate namespaces that do not
   * interact, so a child named `classify` and a callee `classify` simply coexist. An earlier draft
   * had a declared child win, on a "lexical scope beats a module path" analogy; but a child is a
   * STATE (with its own children, sequence, transitions and limits), and "calling" one would
   * duplicate what `children[].inputs` and `.children.k.output.x` already do, with no clear answer
   * for re-entry or the cursor.
   */
  /**
   * Locate a name along the search `path` and say what is there, or `undefined` if nothing is.
   *
   * ONE walk over uniform contributors. Three kinds of thing can answer — a document, a js/ts symbol,
   * a registry entry — and which one wins is decided by WHERE it sits on the path, never by a
   * fallback order compiled into this function. That is what lets a project shadow a host function by
   * putting its own directory first, visibly, in the workflow file.
   */
  const resolveDocument = (
    name: string,
    stateId: string,
    path: readonly string[] | undefined,
  ): { document: unknown; file?: string; symbol?: readonly string[]; registry?: string } | undefined => {
    const declared = path !== undefined && path.length > 0 ? path : options.defaultRoot;
    // With no filesystem, a DIRECTORY entry cannot answer and must not be walked: `splitAtFile`
    // matches anything when it has nothing to list against, which is right for the "name a state"
    // verb it serves and would here let the first root on the path swallow every callee name. So the
    // path collapses to the registry — which needs no `vfs`, since it answers a predicate. An
    // in-memory bundle with host functions is exactly that case, and it is a real one.
    if (options.vfs === undefined && registryHas === undefined) return undefined;
    const defaultRoot = options.vfs === undefined ? [REGISTRY_ROOT] : declared;
    let located;
    try {
      located = resolveReference(name, {
        ...(options.vfs !== undefined ? { vfs: options.vfs } : {}),
        from: stateId,
        ...(defaultRoot !== undefined ? { defaultRoot } : {}),
        ...(options.roots !== undefined ? { roots: options.roots } : {}),
        ...(options.symbols !== undefined ? { symbols: options.symbols } : {}),
        ...(registryHas !== undefined ? { registry: registryHas } : {}),
        ...(options.documentCache !== undefined ? { documents: options.documentCache } : {}),
        ...(options.onWarn !== undefined ? { onWarn: options.onWarn } : {}),
      });
    } catch {
      // A name that matches nothing on the path THROWS rather than returning empty-handed. Callee
      // resolution is allowed to come back empty — `operation.function` naming an unregistered
      // function is a validator WARNING, not a load failure — so the miss is swallowed here and the
      // caller decides. An expression's `resolveName` raises its own error, which says more.
      return undefined;
    }
    // A REGISTRY entry has no file to read: its declaration is the entry's own signature.
    if (located.registry !== undefined) return { document: undefined, registry: located.registry };
    if (located.file === undefined) return undefined;
    // A MODULE is not read as a document. `parseReferencedFile` returns a `.ts` file's TEXT (which is
    // right for a `.md` prompt and wrong here), and `selectProperty` on text reports "text has no
    // properties" — an error about the wrong thing entirely. A module's value is its EXPORT, reached
    // by loading it, so it is handed on as a symbol for `resolveOperationName` to type.
    if (isModuleFile(located.file)) {
      return { document: undefined, file: located.file, symbol: located.property };
    }
    const text = options.vfs?.read(located.file);
    if (text === undefined) return undefined;
    return { document: selectProperty(parseReferencedFile(located.file, text), located.property, name), file: located.file };
  };

  /**
   * Names currently being resolved, so a callee document cannot resolve back into itself.
   *
   * `functions/shout.json` declaring `{"kind": "function", "function": "shout"}` is not a mistake —
   * it is the ordinary shape of a document that declares slots for a registered implementation. But
   * `function` resolves along the path now, so desugaring it asks for `shout` again and finds the
   * same document. Suppressing the inner resolution is not a workaround for that; it is what makes
   * the document mean what it reads as: THESE slots, dispatched to the registered `shout`.
   *
   * A genuine cycle across two documents lands here too, and resolves the same way — the inner name
   * falls back to a bare ref, which the validator then reports if nothing is registered under it.
   */
  const resolving = new Set<string>();

  const resolveOperationName = (
    name: string,
    stateId: string,
    path: readonly string[] | undefined,
  ): Operation<InlineFamily> | undefined => {
    if (resolving.has(name)) return undefined;
    const found = resolveDocument(name, stateId, path);
    if (found === undefined) return undefined;
    // A REGISTRY entry: its signature IS its declaration, exactly as a module's parameter list is.
    if (found.registry !== undefined) return registryOperation(found.registry, options.functions?.get(found.registry));
    // A js/ts SYMBOL: its signature IS its declaration (SPEC §7.5.2), so the operation is read out of
    // the TypeScript rather than out of a JSON block somebody also had to write.
    if (found.symbol !== undefined) {
      if (options.userFunctions === undefined) {
        throw new WorkflowLoadError(
          `'${name}' resolves to '${found.file!}', but this loader was given no way to read a js/ts signature`,
          stateId,
        );
      }
      return options.userFunctions.operationFor(found.file!, found.symbol).operation;
    }
    const { document } = found;
    if (document === null || typeof document !== "object" || Array.isArray(document)) {
      throw new WorkflowLoadError(`operation '${name}' resolved to ${typeof document}, not an operation document`, stateId);
    }
    resolving.add(name);
    try {
      return desugarOperation(document as OperationFields, stateId, undefined, calleeLower(stateId, path));
    } finally {
      resolving.delete(name);
    }
  };

  /**
   * The resolution context a CALLEE DOCUMENT is desugared in.
   *
   * A callee document is an operation like any other, so its own `function` resolves along the path
   * and its own expressions resolve names — under the referring state's path, since that is the path
   * the reference was found on. Only the operation half is offered: a callee document's bindings are
   * resolved where it was spliced, and handing it `resolveName` here would resolve them twice.
   */
  const calleeLower = (stateId: string, path: readonly string[] | undefined): LowerOptions => ({
    resolveOperation: (inner) => resolveOperationName(inner, stateId, path),
    ...(options.userFunctions !== undefined ? { userFunctions: options.userFunctions } : {}),
  });

  /**
   * Resolve a bare name in VALUE position — inside an expression — to whatever it names.
   *
   * The counterpart of `resolveOperationName`, and deliberately wider: a name in callee position
   * must be an operation, while a name in an argument may be an operation, another binding, or plain
   * data. `bindingForDocument` makes that call once for both this and expansion, so
   * `"binding": "lib/x"` and `add(lib/x, 1)` cannot disagree about what `lib/x` is.
   */
  const resolveValueName = (
    name: string,
    stateId: string,
    path: readonly string[] | undefined,
    lower: LowerOptions,
  ): Ref<InlineFamily> | undefined => {
    const found = resolveDocument(name, stateId, path);
    if (found === undefined) return undefined;
    // A registry entry in VALUE position is the operation itself, as a value — the higher-order form
    // §3.1's first tier already gives a document. There is nothing else it could be: an entry has no
    // text and no data, only a callable.
    if (found.registry !== undefined) return { op: registryOperation(found.registry, options.functions?.get(found.registry)) };
    return desugarBinding(bindingForDocument(found.document, isDataFile(found.file)), `reference '${name}'`, stateId, undefined, lower);
  };

    const lower: LowerOptions = {
      resolveOperation: (name) => resolveOperationName(name, id, searchPath),
      resolveName: (name) => resolveValueName(name, id, searchPath, lower),
      receiverHas: (recv, name) => declaresProperty(expanded, recv, name),
      ...(options.userFunctions !== undefined ? { userFunctions: options.userFunctions } : {}),
    };
    // Session declarations are canonicalized HERE, before the merge and before desugaring, because
    // this is the last point at which "who wrote this" is still known (§1.6). The ancestry carries
    // each ancestor's VARIANT id, so a scope resolves to the state as this path reaches it — which
    // is what makes two mounts of one subtree scope their names apart instead of colliding.
    // Everything on the chain was normalized by the state that wrote it, so every entry has its scope.
    const scoped = normalizeStateNames(expanded, { id: variant, source: id }, ancestry, (inherited.names ?? {}) as VisibleNames, names);
    const loaded = desugarState(id, scoped.def, inherited, refs, childrenByParent.get(id), lower);
    loaded.id = variant;
    // A state ATTACHED by the mount that reached this variant (a backed canvas, SPEC §5.5) is one more
    // child of it: async, enclosed by its scope, wired from it, entered with it, and handed this
    // state's outputs as they resolve.
    if (attach !== undefined) {
      loaded.children = {
        ...(loaded.children ?? {}),
        [ATTACHED_CHILD]: { state: attach.state, ...(attach.inputs !== undefined ? { inputs: attach.inputs } : {}), async: true, encloses: true },
      };
      loaded.attached = [ATTACHED_CHILD];
      if (attach.assigns !== undefined) loaded.attachedAssigns = attach.assigns;
    }
    // The variables in scope here (SPEC §4.8): this state's own, over those of the states enclosing it
    // in the same workflow — the nearest declaration wins, as a prototype lookup finds it. Every use
    // must resolve, or the state reads a name nothing declares.
    for (const name of Object.keys(loaded.vars ?? {})) visibleVars[name] = variant;
    const uses = varUsesOf(loaded);
    for (const name of uses) if (visibleVars[name] === undefined) throw unresolvedVar(name, variant, ancestry);
    varUsesByVariant.set(variant, uses);
    if (Object.keys(visibleVars).length > 0) loaded.varScope = { ...visibleVars };
    if (scoped.error !== undefined) loaded.sessionError = scoped.error;
    // Fan-out is a static property of the wiring (§7.3, rule 2): with every consumer of every producer
    // desugared to a base ref, the loader can tally them once here rather than the engine discovering a
    // second reader at run time.
    const fanOut = computeFanOut(loaded);
    if (fanOut !== undefined) loaded.fanOut = fanOut;
    states[variant] = loaded;
    // Children inherit the chain plus THIS state's `environment` — never its `operation`, which
    // describes what this state does, not what its subtree defaults to. Read off the EXPANDED
    // document, like every other pass: expansion runs first precisely so nothing downstream has to
    // know references exist, and reading the raw one here meant a transcluded `environment` reached
    // this state and not its children.
    const forChildren = resolutionEnvironment(inherited, scoped.def.environment);
    // What a descendant's `join` searches: this state, plus everything above it. Carried rather than
    // recomputed because "did this state WRITE a session" is knowable only where its own document is
    // in hand — after the merge every state appears to have one.
    const childAncestry: readonly Ancestor[] = [
      ...ancestry,
      {
        id: variant,
        source: id,
        ...(scoped.declared !== undefined ? { declared: scoped.declared } : {}),
        ...(scoped.workspace !== undefined ? { workspace: scoped.workspace } : {}),
      },
    ];
    // From the LOADED children, so inferred ones (§6) are walked exactly like declared ones and
    // their references are already resolved to canonical ids. Each child's `state` is then rewritten
    // to the variant THIS mount reaches, so a parent always points at the child it actually runs.
    for (const child of Object.values(loaded.children ?? {})) {
      const childSource = child.state;
      fetch(childSource);
      // PER CHILD, not per state: a child's own `environment` is the nearest layer above the state it
      // mounts, so two children of one parent can hand the SAME state two different environments —
      // which is the whole point (`ChildDecl.environment`). With none declared this is the parent's
      // chain unchanged, and the identity is the one every sibling shares, so the ordinary
      // shared-library case still collapses onto a single entry.
      const childEnvironment = child.environment !== undefined ? resolutionEnvironment(forChildren, child.environment) : forChildren;
      // A mount that ATTACHES a state makes a different thing of its child, so it is a variant of its own.
      const identity = environmentIdentity(childEnvironment) + (child.attach !== undefined ? `\u0000attach:${JSON.stringify(child.attach)}` : "");
      const childVariant = variantFor(childSource, identity);
      child.state = childVariant;
      // A child ENCLOSED by this state in its workflow — its id a path under this one, or a mount that
      // says it is — sees this state's variables; one mounted from elsewhere, or CALLED, starts a scope
      // chain of its own (§4.8).
      const encloses = child.called !== true && (child.encloses === true || isEnclosedBy(childSource, id));
      queue.push({
        id: childSource,
        variant: childVariant,
        inherited: childEnvironment,
        ancestry: childAncestry,
        vars: encloses ? visibleVars : {},
        ...(child.attach !== undefined ? { attach: child.attach } : {}),
      });
    }
  }
  // Spreads resolve against the loaded closure, so they run once the walk is done. Fan-out is
  // recomputed after, because republishing a child's outputs adds consumers of that child.
  for (const state of Object.values(states)) {
    if (state.outputSpreads === undefined) continue;
    expandOutputSpreads(state, states);
    const fanOut = computeFanOut(state);
    if (fanOut !== undefined) state.fanOut = fanOut;
  }

  // A name's configuration is every writer's contribution, so it is only known now. It lands on the
  // state that SCOPES the name — a use carries that id — and a disagreement lands on the state whose
  // line has to change.
  const closed = names.finish();
  for (const [scope, configs] of closed.configs) {
    const state = states[scope];
    if (state !== undefined) state.names = configs;
  }
  for (const { state: at, path, message } of closed.complaints) {
    const state = states[at];
    if (state !== undefined) (state.nameErrors ??= []).push({ path, message });
  }
  // Where each identity was first put into a position — the bind point its type answers at (§5).
  for (const { state: at, ...bind } of closed.binds) {
    const state = states[at];
    if (state !== undefined) (state.nameBinds ??= []).push(bind);
  }

  // Keep the authored files for hashing — the snapshot identity is what the AUTHOR wrote. A variant
  // maps back to the file it came from, so two mounts of one state store its one authored form
  // twice, under the two ids they run as.
  const source: Record<string, StateDef> = {};
  for (const variant of Object.keys(states)) {
    const def = rawById.get(sourceOf.get(variant) ?? variant);
    if (def) source[variant] = def;
  }
  return { rootId, states, source };
}

/**
 * Separates a state id from the mount VARIANT suffix the loader may append (see `variantFor`).
 *
 * `#` because a state id is a path (§2.1) and this is not another path segment — it names which
 * *reading* of that path is meant, exactly as a URI fragment does.
 */
export const VARIANT_SEPARATOR = "#";

/** The authored state a (possibly variant) id came from. */
export function sourceStateId(id: string): string {
  const cut = id.lastIndexOf(VARIANT_SEPARATOR);
  return cut > 0 ? id.slice(0, cut) : id;
}

/**
 * The snapshot hash — the bundle's version identity (SPEC §12). This is the content-identity a
 * `hierarchical-workflow` execution memoizes under: `workflowDefinitionHash` returns it and it becomes
 * the memo-key's definition-hash component (DESIGN §3.4) via `withMemoize`'s `identify` seam.
 *
 * Over the RESOLVED states, not over `bundle.source`.
 *
 * Definition evaluation — path lookup, reference resolution, transclusion, expression lowering — is a
 * pre-pass, and each stage hashes the OUTPUT of its own stage: `hashOperation` keys a memo on a
 * resolved op, and this keys a snapshot on a resolved definition. Hashing the authored form instead
 * made a pin fix BYTES rather than MEANING, so a task pinned before a lowering change replayed its
 * files through the new loader with no hash change to signal it; it also left every file a reference
 * pulled in to be tracked into the identity separately, since resolution reads the project
 * filesystem rather than the snapshot. Both problems are absent here rather than mitigated: what was
 * referenced is inlined, and a change to what anything lowers to is a different hash by construction.
 *
 * This is why `LoadedState` has to be plain JSON — see `fanOut`, which was a `Set` and hashed as `{}`.
 */
export function snapshotHash(bundle: WorkflowBundle): string {
  const entries = Object.keys(bundle.states)
    .map((id) => [id, hashCanonical(stripDerivedId(bundle.states[id]!))] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // The module digest is SPLICED IN only when there is one (SPEC §7.5.5). A js/ts module reached by
  // name cannot be inlined the way every other reference is, so its content has to reach the identity
  // some other way or a pinned task would run edited code under an unchanged version. Omitting the
  // key entirely when absent is what keeps every snapshot taken before modules existed unchanged —
  // `{ rootId, states }` must hash to exactly what it always did.
  const document =
    bundle.moduleDigest === undefined
      ? { rootId: bundle.rootId, states: entries }
      : { rootId: bundle.rootId, states: entries, modules: bundle.moduleDigest };
  return sha256Hex(canonicalize(document));
}

/**
 * The `id` is the map KEY already, and a variant suffix names a mount rather than content. A
 * variable whose initial value is the FILE's own content (a canvas's document, SPEC §5.5) is hashed
 * without it — and so is an input's default the file holds (a canvas's input node): what a file holds
 * is a value, and the graph is the definition.
 */
function stripDerivedId(def: StateDef | LoadedState): JsonValue {
  const { id: _id, ...rest } = def;
  const slotMeta = (rest as { slotMeta?: Record<string, SlotMeta> }).slotMeta;
  if (slotMeta !== undefined && Object.values(slotMeta).some((m) => m.fileValue === true)) {
    const kept: Record<string, SlotMeta> = {};
    for (const [slot, m] of Object.entries(slotMeta)) {
      if (m.fileValue !== true) kept[slot] = m;
      else {
        const { default: _default, ...shape } = m;
        kept[slot] = shape;
      }
    }
    (rest as { slotMeta?: Record<string, SlotMeta> }).slotMeta = kept;
  }
  const inputs = (rest as { inputs?: unknown }).inputs;
  if (inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) && Object.values(inputs).some((p) => (p as ParameterDecl)?.fileValue === true)) {
    const kept: Record<string, unknown> = {};
    for (const [name, p] of Object.entries(inputs as Record<string, ParameterDecl>)) {
      if (p?.fileValue !== true) kept[name] = p;
      else {
        const { default: _default, ...shape } = p;
        kept[name] = shape;
      }
    }
    (rest as { inputs?: unknown }).inputs = kept;
  }
  const vars = (rest as { vars?: Record<string, { fileValue?: true; init?: unknown; default?: unknown }> }).vars;
  if (vars !== undefined && Object.values(vars).some((v) => v.fileValue === true)) {
    const kept: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(vars)) {
      if (v.fileValue !== true) kept[name] = v;
      else {
        // The file's value is not hashed; the fields bound over it (`boundFields`) are, as authored.
        const { init: _init, default: _default, ...shape } = v;
        kept[name] = shape;
      }
    }
    return { ...rest, vars: kept } as unknown as JsonValue;
  }
  return rest as unknown as JsonValue;
}

/**
 * Node-only convenience: load every state under a directory as a bundle rooted at `rootId` — each
 * `*.json`, and each workflow SCRIPT (`*.ts`/`*.tsx`/`*.js`), compiled to the states it is (SCRIPTS.md §3). A
 * script under a workflow directory compiles to states unless its `meta` says otherwise; one whose
 * mode is `"function"` stays a module and contributes no state. A JSON file GENERATED from a script is
 * checked against it and must still match (SCRIPTS.md §12); a JSON file and a script that both define
 * one state are refused. Uses dynamic imports so the module stays edge-safe when unused.
 */
export async function loadBundleFromDir(dir: string, rootId: string, options: LoadBundleOptions = {}): Promise<WorkflowBundle> {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join, relative, resolve } = await import("node:path");
  const files: Record<string, unknown> = {};
  const scripts: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") await walk(full);
      } else if (entry.isFile() && (lower.endsWith(".json") || lower.endsWith(".canvas"))) {
        const rel = relative(dir, full);
        files[rel] = JSON.parse(await readFile(full, "utf8")) as unknown;
      } else if (entry.isFile() && (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".js")) && !lower.endsWith(".d.ts") && !entry.name.startsWith(".")) {
        scripts.push(full);
      }
    }
  };
  await walk(dir);
  const root = resolve(dir).split("\\").join("/");
  if (scripts.length > 0) {
    const { readFileSync, readdirSync, existsSync } = await import("node:fs");
    const { compileScript, staleGenerated, isTsxScript } = await import("./scriptCompile.js");
    // A `.tsx` file under a workflow folder may be a UI function (hw-ui) rather than a script: only
    // one with a `meta`, or whose default export is an async function, is compiled (SCRIPTS.md §19).
    const tsx = scripts.filter((s) => s.toLowerCase().endsWith(".tsx"));
    if (tsx.length > 0) {
      const { loadSignatureContext } = await import("./signature.js");
      const { ts } = await loadSignatureContext();
      for (const file of tsx) {
        if (!isTsxScript(ts, file, await readFile(file, "utf8"))) scripts.splice(scripts.indexOf(file), 1);
      }
    }
    const vfs: Vfs = options.vfs ?? {
      read: (path) => {
        try {
          return existsSync(path) ? readFileSync(path, "utf8") : undefined;
        } catch {
          return undefined;
        }
      },
      list: (d) => {
        try {
          return readdirSync(d);
        } catch {
          return [];
        }
      },
    };
    const byId = new Map<string, string>();
    for (const rel of Object.keys(files)) byId.set(stateIdFromPath(rel.split("\\").join("/")), rel);
    for (const script of scripts) {
      const file = resolve(script).split("\\").join("/");
      const stateId = file.slice(root.length + 1).replace(/\.[^./]+$/, "");
      const compiled = await compileScript({ file, stateId, vfs, requirePath: [root], ...(options.roots !== undefined ? { roots: options.roots } : {}), defaultMode: "calls" });
      for (const [id, document] of Object.entries(compiled.documents)) {
        const existing = byId.get(id);
        if (existing !== undefined) {
          const authored = files[existing] as StateDef;
          if (authored.generated === undefined) {
            throw new WorkflowLoadError(`'${existing}' and '${relative(dir, script)}' both define this state — keep one`, id);
          }
          const stale = staleGenerated(authored, compiled);
          if (stale !== undefined) throw new WorkflowLoadError(stale, id);
          delete files[existing];
        }
        files[`${id}.json`] = document;
      }
    }
  }
  // A canvas holding an inline `hw-ts` node (SPEC §5.5) compiles it as the script it is, with the
  // compiler loaded once here so the load itself stays synchronous.
  let compileScript = options.compileScript;
  if (compileScript === undefined && Object.entries(files).some(([rel, doc]) => isCanvasFile(rel) && canvasNeedsCompiler(doc))) {
    const { readFileSync, readdirSync, existsSync } = await import("node:fs");
    const vfs: Vfs = options.vfs ?? {
      read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
      list: (d) => {
        try {
          return readdirSync(d);
        } catch {
          return [];
        }
      },
    };
    compileScript = await canvasScriptCompiler({ vfs, requirePath: [root], ...(options.roots !== undefined ? { roots: options.roots } : {}) });
  }
  // The directory IS the default root, so a bare reference in any of these files means "under here".
  return loadBundle(files, rootId, { defaultRoot: resolve(dir), ...options, ...(compileScript !== undefined ? { compileScript } : {}) });
}
