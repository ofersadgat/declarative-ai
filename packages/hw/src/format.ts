/**
 * The hierarchical-workflow state-file format (SPEC §5). Declarative JSON; one file per
 * state; state ID = file path relative to the workflow root, without suffix (SPEC §2.4).
 *
 * Since the ops redesign (DESIGN §3.1) a state's operation IS an
 * `Operation<InlineFamily>` and its wiring IS `Parameter` bindings — the `runtime`/`function`
 * blocks and the `WiringValue` expression strings are gone. What an AUTHOR writes is sugar
 * (§2.1): `{ child, output }`, `{ input }`, `{ expr }`, `{ artifact }`,
 * `{ conversation }`. The loader desugars every one to a base `Ref<InlineFamily>` case — a
 * literal or a producer edge — so the checker, hasher, and engine only ever see base cases.
 * The expression DSL survives only where control flow needs it: transition guards, `limits`,
 * and the `{ expr }` binding leaf (which is itself a producer edge on the evaluator function).
 */
import type {
  FunctionOp,
  InlineFamily,
  JsonSchema,
  JsonValue,
  NamedParameter,
  Operation,
  Parameter,
  PromptOp,
  Ref,
  RefKind,
} from "@declarative-ai/exec";
import type { PermissionMode, PermissionProfile, ScopeDecl } from "@declarative-ai/permissions";
import { BUILTINS } from "./builtins.js";
import { OPERATION_ENGINE_OUTPUT, OPERATION_METADATA_FIELDS } from "./operationNode.js";
import type { NormalizedSession, SessionDecl } from "./session.js";
import type { NameEntry } from "./names.js";
import type { NormalizedWorkspace, WorkspaceDecl } from "./workspace.js";

// The op vocabulary is hw's format vocabulary — re-exported so authors and consumers import
// one set of names.
export type { FunctionOp, InlineFamily, NamedParameter, Operation, Parameter, PromptOp, Ref, RefKind };

/**
 * Termination outcomes (SPEC §3.6) — how a state finished, not what it decided.
 *
 * `skipped` is the one an author cannot transition to: it is what a DIRECTED transition (SPEC §3.3,
 * "Directed transitions") records for the running child it interrupted and for every sequence member
 * it jumped over without entering. It reads as `outcome: "skipped"` to an expression — a child a
 * person stepped past is a fact, where a child that never ran is an absence.
 */
export type TerminationOutcome = "success" | "error" | "canceled" | "timeout" | "skipped";

/** Every outcome an expression may read off `.children.<key>.outcome` — `terminate.*` plus `skipped`. */
export const TERMINATION_OUTCOMES = ["success", "error", "canceled", "timeout", "skipped"] as const;

export const TERMINATE_TARGETS = [
  "terminate.success",
  "terminate.error",
  "terminate.canceled",
  "terminate.timeout",
] as const;

/**
 * The function a compiled script's state runs (SCRIPTS.md §6.2) — `operation.script` desugars to a call
 * of it. Handled by the engine itself, never looked up in the registry: the code it runs is the
 * operation's own input, which is what makes the code part of the state's identity.
 */
export const SCRIPT_FUNCTION = "$script";
/** The script operation's own inputs: its code, and the script it was compiled from. */
export const SCRIPT_CODE_INPUT = "$code";
export const SCRIPT_FILE_INPUT = "$file";
/**
 * How a compiled phase hands on (SCRIPTS.md §6.2): the phase it goes to next, the entry it goes in
 * at, and — when it returned — what the script returned. Every other key of the continuation is a
 * variable.
 */
export const SCRIPT_CONTROL = { next: "_next", entry: "_entry", returned: "_return" } as const;
/** `_next` when the script returned rather than moving to another phase. */
export const SCRIPT_RETURN = "$return";

/**
 * A `function` operation's VARIABLE arguments (SPEC §8.3): the input slot an operation whose `args`
 * pass `{ "$var": "<name>" }` carries, holding `{ <prop>: <variable name> }`. The prop itself is bound
 * to the variable's value (`.vars.<name>`); this slot is what tells the host which props are
 * variables, so it can redraw on `var.changed` and hand the component `assign`. Never checked against
 * the callee's signature — it is the host's, not the function's.
 */
export const VAR_ARGS_INPUT = "$vars";

/** One variable argument as authored in `args` (SPEC §8.3). */
export function isVarArg(value: unknown): value is { $var: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "$var" && typeof (value as { $var: unknown }).$var === "string";
}

/** A compiled script's code, as `operation.script` carries it (SCRIPTS.md §12). */
export interface ScriptDecl {
  /** The module the state runs — the phase's own code, as the compiler emitted it. */
  code: string;
  /** The script it came from — where its imports resolve. */
  file: string;
}

/** Where a generated state document came from (SCRIPTS.md §12). */
export interface GeneratedDecl {
  from: string;
  /** Every file the compile read, by content hash — a change to any makes the document stale. */
  inputs: Record<string, string>;
  /**
   * The code modules the compiled states import and RUN (SCRIPTS.md §13) — what a host gates and
   * freezes as it does a function module (SPEC §7.5.5). A type-only import runs nothing and is not here.
   */
  modules?: string[];
  /**
   * The output that holds the script function's WHOLE return, when its return is not a record —
   * what a caller of the state gets back from `workflow()` or an imported call (SCRIPTS.md §10).
   */
  whole?: string;
  /** The line of the script this state comes from — the source map (SCRIPTS.md §12). */
  at?: { line: number; column: number };
  /**
   * A `.tsx` script's COMPONENTS (SCRIPTS.md §19), on its root document: the module the window runs
   * them from, and each one's props. They are UI functions of the run — approved with the script
   * (`from`, at `inputs[from]`) and frozen with it — and never run in the engine.
   */
  ui?: ScriptUiDecl;
}

/** A `.tsx` script's components as the window draws them — `GeneratedDecl.ui`. */
export interface ScriptUiDecl {
  /**
   * The components' module: TSX, importing only what a window provides (`react`, `react-native`), and
   * exporting every component by its name — the script's own module-level code the components use
   * included, nothing of its body.
   */
  source: string;
  /** Each component's props, as a JSON Schema — what an element hands it (handlers left out). */
  components: Record<string, { props: Record<string, JsonValue> }>;
}

/** State run statuses (SPEC §10.1). */
export type RunStatus =
  | "queued"
  | "running"
  | "waiting_for_user"
  | "waiting_for_event"
  | "sleeping"
  | "blocked"
  | "failed"
  | "completed"
  | "canceled";

// --- Well-known resolver functions (the desugaring targets, §2.1) -------------

/**
 * The registered functions authored binding sugar desugars ONTO. Each is an ordinary
 * `FunctionOp` producer — that is the whole point: after desugaring there is no special
 * wiring case left for the checker or the engine to know about, only producer edges.
 */
export const RESOLVER_REFS = {
  /** Project one property off a producer's object output (`{ child, output }` lowering). */
  select: "select",
  /** Read a declared `inputs.*` value by name (the model's by-name free-slot fill). */
  scope: "scope.get",
  /** Read a session-owned artifact by name. */
  artifact: "artifact.get",
  /** Read a session's transcript, or one message of it. */
  conversation: "conversation.get",

  // --- Operators (EXPRESSIONS.md §2) ------------------------------------------
  //
  // An expression is a tree of producer edges over THESE, rather than a source string handed to an
  // interpreter. That is what stops `{ expr }` being the one construct needing its own static
  // analysis: a dependency is a leaf of the tree, which the fan-out planner and the validator
  // already walk. The set is a registry rather than a grammar, so a user-defined pure function is
  // indistinguishable from `eq`.
  /**
   * Read a SCOPED NAME (NAMES.md §3) — what a `{ "$ref": name }` in a value position lowers to.
   *
   * A resolver, because the answer belongs to the INSTANCE asking: the identity is `(name, scope)`
   * and the scope resolves to the nearest enclosing instance, so the same edge reads one key above a
   * loop and a new one per pass inside it. The configuration it returns was settled at load.
   */
  name: "name.get",
  /** One root of the expression context by name (`inputs`, `children`, `run`, …). */
  context: "context.get",
  /** Property access, with implicit optional chaining — distinct from `select`, which REFUSES a
   *  missing key because a named child output that is not there is an authoring error. */
  member: "op.member",
  not: "op.not",
  eq: "op.eq",
  ne: "op.ne",
  strictEq: "op.strictEq",
  strictNe: "op.strictNe",
  lt: "op.lt",
  le: "op.le",
  gt: "op.gt",
  ge: "op.ge",
  /** The three LAZY forms. They resolve their arguments on demand, which is what preserves
   *  `false && PENDING === false` and keeps an untaken branch from running (EXPRESSIONS.md §6). */
  and: "op.and",
  or: "op.or",
  cond: "op.cond",
  /**
   * An OBJECT LITERAL — `{ to_state: 'deploy' }`.
   *
   * The one resolver whose parameter names are the author's rather than the language's: an object
   * literal's keys ARE the input slots, so there is no positional signature to write down and
   * `OPERATOR_PARAMS` has no entry for it. That is what makes it the natural target — a producer
   * edge's `input` is already a record of named parameters, so a record literal lowers onto the
   * shape it already has instead of needing a variadic call convention the model does not have.
   */
  record: "op.record",
  /**
   * APPLYING a callable VALUE (SPEC §6.2) — `.inputs.reviewer(.inputs.doc)`.
   *
   * The one resolver that DISPATCHES rather than computes: its `callee` operand resolves to an
   * operation, its `arg<n>` operands are bound into that operation's slots by position (spreads by
   * name), and the result is read back exactly as a lowered call's is — the engine runs what the
   * binding demands, and resolution reads. A resolver rather than a lowered call because the callee
   * is not known until the value is: nothing static can name the operation this edge will run.
   */
  apply: "op.apply",
} as const;

/** Every well-known resolver ref, for registry seeding and validator checks. */
export const RESOLVER_REF_VALUES: readonly string[] = Object.values(RESOLVER_REFS);

/**
 * Every name the engine computes INLINE — the resolvers above plus the built-in operation library.
 *
 * Membership decides two things: the validator does not look for a registry entry, and
 * `resolveProducer` runs it in-place rather than treating it as an embedded call to dispatch.
 */
export const RESOLVER_REF_SET: ReadonlySet<string> = new Set([...RESOLVER_REF_VALUES, ...Object.keys(BUILTINS), "map", "filter", "flatMap", "reduce"]);

// --- Authored binding sugar (§2.1) -------------------------------------------

/**
 * What an author may write in a `Parameter.binding` slot. The first five cases ARE the base
 * `Ref<InlineFamily>` union (literals, an existing result, a ref tree, a producer edge); the
 * rest are sugar the loader lowers onto producer edges over {@link RESOLVER_REFS}.
 *
 * `{ result }` is a reference to an ALREADY-EXISTING `GenerationResult` — a different concept
 * from `{ child, output }`, which is a producer EDGE the engine may still have to run.
 */
export type BindingDecl =
  | Ref<InlineFamily>
  /**
   * A RUNTIME reference (REFERENCES.md §5) — a leading-dot path into this instance's data:
   * `.children.critique.output.outcome`, `.inputs.issue`, `.artifacts.design_doc`.
   *
   * Always current-instance: a runtime reference into another file would have no instance to
   * resolve against, since a state can run many times. Cross-file references are transclusion,
   * resolved before anything runs.
   *
   * Also how an EXPRESSION is written without a wrapper — a string binding is parsed with the
   * expression grammar, and the leading dot is what separates a read of this instance's data
   * from a bare name resolved along the search `path` (EXPRESSIONS.md §14).
   */
  | string
  /** A small computation in the expression DSL. Lowers to a TREE of operator producer edges
   *  (EXPRESSIONS.md §1) — parsed once, at load, never carried as a source string. The bare
   *  string above says the same thing; this spelling is emphasis, for a value a reader would
   *  otherwise have to squint at to see is computed. */
  | {
      $expr: string;
      /**
       * An `environment` layer for every CALL this expression makes (SPEC §4.2) — merged nearest-wins
       * ABOVE the state's own, so `{ "session": null }` here gives a title-generating prompt a fresh
       * conversation and `{ "tools": [] }` takes a call's tools away. Legal on any binding; absent, a
       * call borrows the enclosing instance's environment.
       */
      environment?: EnvironmentDecl;
      /**
       * The value this binding takes if evaluation FAILS (SPEC §4.2, §5.3) — a callee that errors,
       * a result the field's schema refuses. Type-checked against the field exactly as the
       * expression is. With it the failure is journaled and this stands in; without it the failure
       * is the instance's. Legal on a FIELD binding (§5.3); a wire into a child has the child's
       * own `default`/`optional` for the same job.
       */
      failureValue?: JsonValue;
      /**
       * FAN OUT over this wire (WORKFLOWS.md §6.2): the bound value must be an array, and the child is
       * entered once per element with this input holding the element. Legal ONLY on a child mount's
       * `inputs` — anywhere else there is nothing to enter per element, and the loader refuses it.
       *
       * Several wires on one mount marked `each` form a cartesian product, the first declared being
       * the outer axis; the other wires of the mount may read `.each.index` (the row-major position)
       * and `.each.axis.<input>` (the position along one wire). Zero elements enters nothing, and the
       * child's outputs then read as empty arrays.
       *
       * The value says what an element BECOMES (§6.3): `"inline"` — an instance in this run, which
       * is what `true` has always meant and still means; `"task"` — a run of its own under this one,
       * which the host makes and this run waits for, reading the outputs back gathered exactly as
       * inline elements are; `"split"` — a run of its own BESIDE this one, carrying this run's history
       * up to the mount and continuing the sequence from it, after which this run ends. The host
       * decides what "a run of its own" is; the engine only hands the elements over. A split host
       * may KEEP one element for this run: the run is then split on the list at that element and
       * continues with it inline, the rest being runs of their own. A split over exactly one element
       * is no split at all: the element runs here and the sequence continues, no host asked.
       */
      each?: EachKind | boolean;
      /**
       * For a `"task"` or `"split"` wire: which property of an element is its IDENTITY — what the
       * host files the run it makes under, and what another element's `requires` names. Default `id`.
       */
      id?: string;
      /** For a `"task"` or `"split"` wire: which property of an element titles the run it makes. Default `title`. */
      title?: string;
      /**
       * For a `"task"` or `"split"` wire: which property of an element lists the ids of the elements
       * it depends on. The host orders the runs it makes by it. Default `requires`.
       */
      requires?: string;
      /**
       * For a `"split"` wire: whether the host starts the runs it makes as soon as their dependencies
       * are done (`"when_ready"`, the default — a run that requires nothing is started the moment it
       * is made), or leaves them standing for a person (`"manual"`). A `"task"` element is always
       * started by the host, since this run is waiting on it.
       */
      start?: "manual" | "when_ready";
    }
  /**
   * A SCOPED NAME in a value position (NAMES.md §1, §3) — `{ "$ref": "review" }`, normalized by the
   * loader so `$in` is the concrete state that scopes it. It reads, for the instance asking, as the
   * identity's configuration with its key beside it (`$key`), or as what `$pick` chose.
   */
  | { $ref: string; $in?: string }
  /**
   * ALTERNATIVES, and the rule for choosing (NAMES.md §6). `$pick` is an expression whose value IS
   * the value used; it reads the alternatives as `.any`. Absent, the first usable alternative wins.
   *
   * WHEN the pick runs is not written here, because it is not the author's to say: it belongs to the
   * position. A `model` is fixed when its session is created; anything else is fixed when the
   * instance that reads it is entered. Either way it is evaluated once and journaled, so a resumed
   * run reads the choice back instead of making it again.
   */
  | { $any: JsonValue[]; $pick?: string }
  /**
   * A LITERAL with computed parts inside it — what the loader makes of an argument such as
   * `{ "options": { "remote": { "$ref": "review" } } }`. Never authored as such: an author writes the
   * literal, and `liftWrappedArgs` marks it so that lowering assembles it instead of reading it.
   */
  | { $literal: JsonValue };

/**
 * What an element of a fan-out becomes (WORKFLOWS.md §6.3) — a place: in this run, under it, or
 * beside it. `true` is the spelling `"inline"` had before the other two existed.
 */
export type EachKind = "inline" | "task" | "split";

/** The `each` kinds a host is handed the elements of — everything but inline. */
export type HostedEachKind = Exclude<EachKind, "inline">;

/**
 * How a hosted fan-out reads its elements (§6.3): which property is an element's identity, which
 * its title, which its dependencies — and whether a split run starts itself. Every field is the
 * authored value or its default, so a host never re-derives the defaults.
 */
export interface SpawnFields {
  id: string;
  title: string;
  requires: string;
  start: "manual" | "when_ready";
}

/** The defaults a hosted fan-out's wire fills in when it names none. */
export const SPAWN_DEFAULTS: Readonly<SpawnFields> = { id: "id", title: "title", requires: "requires", start: "when_ready" };

/**
 * Every key that tags an authored binding form — the base `Ref` cases plus the sugar.
 *
 * `$ref` is here because of WHEN this is asked: after expansion. Every `$ref` that named a file has
 * been spliced away by then, so one still standing is a SCOPED NAME in a value position (NAMES.md
 * §1) — read, per instance, like any other computed value.
 */
const BINDING_TAGS: readonly string[] = ["text", "json", "result", "refs", "op", "$expr", "$ref", "$any"];

/**
 * True when a value is spelled as a BINDING rather than as data.
 *
 * A reference in a binding position can point at anything, and what it points at decides how it
 * reads: a binding form is a binding, an operation document is an operation, and anything else is
 * data. This is the test expansion applies to what it spliced — which is the shape-mismatch rule of
 * REFERENCES.md §3 turned on the target instead of the position.
 *
 * An operation document counts, because it lowers to the `{ op }` producer edge that §3.1 calls the
 * higher-order value of a named operation.
 */
export function isBindingDecl(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return BINDING_TAGS.some((k) => k in o) || o.kind === "prompt" || o.kind === "function";
}

/** A scoped name standing in a value position — `{ "$ref": name }`, `$in` filled in by the loader. */
export function isNameUse(value: unknown): value is { $ref: string; $in?: string } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { $ref?: unknown }).$ref === "string";
}

/**
 * True when a literal has something COMPUTED inside it — a scoped name, alternatives, or a wrapped
 * binding, at any depth. Such a literal is a special object by the ordinary rule (NAMES.md §1): its
 * `$`-keyed nodes instruct and everything around them is payload, so it is assembled per instance
 * rather than handed over as written.
 */
export function hasComputedPart(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (isNameUse(value) || isPick(value) || isWrappedBinding(value)) return true;
  return (Array.isArray(value) ? value : Object.values(value)).some(hasComputedPart);
}

/** Alternatives with a rule for choosing — `{ "$any": […], "$pick": "…" }` (NAMES.md §6). */
export function isPick(value: unknown): value is { $any: JsonValue[]; $pick?: string } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && (value as { $any?: unknown }).$any !== undefined;
}

/**
 * The WRAPPED binding form — `{ "$binding": … }` — for the value positions where a bare binding could
 * not be told from data (SPEC §5.3).
 *
 * Inside `config` and `args` a value is opaque JSON handed to an executor, so an object there is
 * payload unless something says otherwise — and what says otherwise is a `$`-key (NAMES.md §2): a key
 * the state system acts on is visibly not the operation's. Exactly one key: a wrapper carrying
 * anything else is a slot declaration, which those positions do not take.
 */
export const WRAPPED_BINDING_KEY = "$binding";

export function isWrappedBinding(value: unknown): value is { $binding: BindingDecl } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === WRAPPED_BINDING_KEY && isBindingDecl((value as { $binding: unknown }).$binding);
}

/**
 * How a RESOLVED document reads in binding position — the one definition of that dispatch.
 *
 * Two callers reach it from opposite directions and must agree: expansion, splicing a path written
 * as a whole binding, and lowering, resolving a reference inside an expression. `"binding": "lib/x"`
 * and `"binding": "id($BASE/lib/x)"` have to see the same document, so the rule lives in one place.
 *
 * ⚠️ The two spellings differ, and only in the expression: a MULTI-SEGMENT reference there must open
 * with a `$` root, because every other `/` is division. Expansion has no such constraint — a whole
 * binding either is a path or is not, with nothing to disambiguate it against. That is why the pair
 * above reads `lib/x` on one side and `$BASE/lib/x` on the other; one document, two routes.
 *
 * `fromDataFile` is what separates a `.md`'s TEXT from a JSON string: both are strings in hand, and
 * only the file type says whether the author wrote prose or a binding.
 */
export function bindingForDocument(value: unknown, fromDataFile: boolean): BindingDecl {
  if (typeof value === "string" && !fromDataFile) return { text: value };
  return isBindingDecl(value) ? (value as BindingDecl) : { json: value as JsonValue };
}

/** A `Parameter` as AUTHORED: the binding may still be sugar. */
export interface ParameterDecl {
  kind?: RefKind;
  schema?: JsonSchema;
  binding?: BindingDecl;
  index?: number;
  /** Authoring convenience for a FREE slot: a value used when nothing is wired in. Also the
   *  explicit opt-out from the §7.2 reachability rule. */
  default?: JsonValue;
  /** SPEC §4.1: slots are required by default. */
  optional?: boolean;
  description?: string;
  /**
   * The literal `default` is a value the state's FILE holds — a canvas input's node (SPEC §5.5) — and
   * is kept out of the snapshot hash, as {@link VarDecl.fileValue} is. Written by the canvas reader.
   */
  fileValue?: true;
}

/**
 * The order slots bind POSITIONAL arguments in: by declared `index`, else declaration order.
 *
 * `index` is the model's own "positional sort key for bare/tuple ingestion", so an author who wants
 * to be called positionally says so there; a document declaring none still has an order, and using
 * it is friendlier than refusing.
 *
 * Shared because two things ask this question and must not drift: a CALL binds its arguments to the
 * callee's slots (`lowerExpr`), and an embedded body's synthetic wrapper declares its parameters in
 * the same order (`functionBody`). A caller and its callee disagreeing about argument order is the
 * kind of bug that type-checks.
 */
export function positionalOrder(input: Readonly<Record<string, { index?: number }>>): string[] {
  const entries = Object.entries(input);
  const indexed = entries.filter(([, p]) => p.index !== undefined);
  if (indexed.length === 0) return entries.map(([name]) => name);
  return indexed.sort(([, a], [, b]) => (a.index ?? 0) - (b.index ?? 0)).map(([name]) => name);
}

/** A standalone (named) slot as authored — a state's output. */
export interface NamedParameterDecl extends ParameterDecl {
  name?: string;
}

/**
 * One VARIABLE as authored (SPEC §4.8) — a slot whose `default` is the initial value.
 *
 * `default` is a binding (§5.3), evaluated at the declaring instance's entry in its own scope: a
 * leading-dot runtime reference (`".inputs.outline"`), `{ "$expr" }`, `{ "$binding" }`, or a base ref
 * (`{ "json": [] }`, `{ "text": "" }`). Any other value is the literal it is, so `"default": ""` is
 * the empty string — a variable's default is a VALUE first, as a slot's is.
 */
export interface VarDecl {
  schema?: JsonSchema;
  default?: JsonValue | BindingDecl;
  description?: string;
  /** Never reassigned after entry: an assignment is a `TypeError`. An object it holds may still change. */
  const?: boolean;
  /**
   * The `default` is a VALUE the state's file holds, not the workflow's definition — a canvas's whole
   * document, or a variable node's own content (SPEC §5.5). Written by the canvas reader. It is the
   * literal it is (never read as a binding), and it is kept out of the snapshot hash, so editing what
   * the file holds is not a new version.
   */
  fileValue?: true;
  /**
   * Fields of a file-held `default` that are COMPUTED instead (with {@link fileValue} only): each
   * `path` inside the default takes its `binding`'s value at entry, as a default does, and the rest
   * of the default is the file's literal. A canvas group with an input among its members is one
   * (SPEC §5.5): the member's field reads the input. The bindings are definition, and hashed.
   */
  boundFields?: Array<{ path: string[]; binding: BindingDecl }>;
}

/** A variable as loaded: its initial value lowered to a binding. */
export interface LoadedVar {
  schema?: JsonSchema;
  /** The initial value. Absent ⇒ `undefined`, as `let x;` is. */
  init?: Ref<InlineFamily>;
  description?: string;
  const?: true;
  /** `init` is the file's content, not definition: not hashed — see {@link VarDecl.fileValue}. */
  fileValue?: true;
  /** The fields `init` computes over the file's value, as authored — hashed, unlike `init`. See {@link VarDecl.boundFields}. */
  boundFields?: Array<{ path: string[]; binding: BindingDecl }>;
}

// --- Authored operations (§7.1) ----------------------------------------------


/**
 * The EXECUTION-ENVIRONMENT fields of an operation: session, tools, conversation preamble, and the
 * authored permission baseline (DESIGN §5.1).
 *
 * These used to be a sibling `environment` block, on the reasoning that "how it runs" is not part of
 * the op's identity. They are fields of the operation now, because every one of them is a per-CALL
 * decision — which session the call joins, which tools it may reach mid-loop, how much transcript it
 * carries — and separating them bought nothing except a second place to look. The name `environment`
 * was then free for what authors actually kept asking for: DEFAULTS (see {@link EnvironmentDecl}).
 */
export interface ExecEnvironmentDecl {
  /**
   * The conversation this operation runs under (DESIGN.md §1.6). Five spellings:
   *
   *  - a **name** — `"review"`, sugar for `{ name: "review" }`. A name is qualified by the SCOPE it
   *    was written in, so two states share a stream by writing one name in one scope, and the
   *    `(name, scope)` pair is also the resource-bundle key (workspace, permissions);
   *  - `{ name, in }` — the same, with the scope redirected. `in` is `"parent"`, `"global"`, or an
   *    ancestor's state id, and it says WHERE the name lives, never which session to take;
   *  - `{ join }` — take the declaration an ancestor WROTE, whatever it is called: `"parent"`
   *    (asserting the immediate parent wrote one), `"nearest"` (any writer above), `"global"` (the
   *    run root), or an ancestor's state id. Resolved at load time, so it never reaches a run;
   *  - a **session ref** (`{ id }`) — an exact position to continue or branch from. Opaque: nothing
   *    outside the session store parses it. Normally reached through the expression spelling rather
   *    than written literally, since a ref is a run-time value;
   *  - an **expression** (`{ expr }`, e.g. `{"expr": ".children.plan.operation.output.session"}`) —
   *    the same thing computed per instance. This is the one form EVALUATED rather than read, and
   *    the only practical way to name an exact position, because `operation.output.session` does
   *    not exist until that operation has run;
   *  - **`null`** — start a fresh stream, overriding whatever the environment chain supplied.
   *
   * Every form but `null` takes `fork` (DESIGN.md §1.6): always branch, rather than appending when
   * the position is still the head. It lives ON the session rather than beside it because it is a
   * statement about the session this call joins — as a sibling field it inherited down the
   * environment chain independently, so a root writing `fork: true` branched every descendant's
   * conversation, whatever each of them had declared. Absent and `false` mean the SAME thing, since
   * the stricter reading ("append, or fail") would be an exclusivity claim on the position, and
   * holding that claim is state the prompt executor must not carry. `true` stays useful because
   * deliberate divergence (fan three variants out of one point) cannot be inferred from stream state.
   *
   * ABSENT no longer means a shared default. An undeclared operation gets its own stream, because
   * an implicit process-wide transcript is the thing that drives unbounded context growth; the
   * run's shared WORKSPACE is unaffected, being a separate concern. `""` is an error, never "fresh"
   * — a template interpolating a bad reference would otherwise silently produce an isolated
   * conversation that looks like it worked, and `{ in: … }` with no name is refused for the same
   * reason: it names a session nothing else can reach, which is what `null` already says.
   *
   * ONE spelling. `sessionId` used to be accepted as a synonym so an `LlmConfiguration`-shaped
   * block could paste in unchanged; it is refused now, because a second name for a field costs an
   * equality check at parse, a normalization that has to run before the merge, and a rule about
   * which one wins — all to save an author one rename.
   */
  session?: SessionDecl;
  /**
   * The RESOURCE BUNDLE this operation runs in (NAMES.md §10, `workspace.ts`): the directory its tools
   * act within, the permission ledger, the scope a `"session"` approval covers. A scoped name —
   * `"impl"`, `{ "$ref": "impl", "$in": "parent" }`, `{ "$join": "nearest" }` — or `null` for a fresh
   * one private to this instance and its subtree. Its configuration, when the host needs any (`{ "from": "main" }`), is the name's
   * `environment.names` entry.
   *
   * Separate from `session` on purpose: many sessions may share one workspace, and one session may
   * cross several. ABSENT inherits — from the chain, then from the enclosing instance, then the run.
   */
  workspace?: WorkspaceDecl | NormalizedWorkspace;
  /** Logical names of tools the operation may call mid-loop — resolved through `registry.tools`.
   *  A value (SPEC §5.3), so a binding may stand in for the whole list. */
  tools?: Bindable<string[]>;
  /**
   * Authored per-operation permission baseline (DESIGN §5.1, "the definition-authored baseline").
   *
   * A value (SPEC §5.3): the whole block, or its `profile`/`default`/`other`, may be a binding —
   * written bare, since the format knows each one's type. Materialized before anything runs, so an
   * engine reader sees the literal ({@link literalPermissions}).
   */
  permissions?: Bindable<PermissionsDecl>;
}

export interface PermissionsDecl {
    profile?: Bindable<PermissionProfile>;
    default?: Bindable<PermissionMode>;
    tools?: Record<string, PermissionMode>;
    /** What a tool the host does not register resolves to — see `ProfileTable.other`. */
    other?: Bindable<PermissionMode>;
    /**
     * WHERE each tool may act, as authored on this operation.
     *
     * Carried, never resolved: the engine hands it to the host's `ExecPolicy.scopeOf`, which owns the
     * glob grammar and decides what an unmatched path means. A state's table NARROWS whatever floor
     * the host supplies — it cannot widen past it, for the same reason it cannot widen past a profile.
     */
    scopes?: ScopeDecl[];
}

/**
 * A permission field as a LITERAL — what a materialized definition holds (SPEC §5.3).
 *
 * The five keys the engine reads, plus every key it does not: a host that lowers its own vocabulary
 * into `permissions` (command subjects, the toolset a block came from, whose code serves a tool)
 * gets it back verbatim on the gate's `authored`, the narrowing's `authored` and
 * `ExecServices.authored`. The engine interprets none of them, and materializes none of them.
 */
export interface LiteralPermissions {
  profile?: PermissionProfile;
  default?: PermissionMode;
  tools?: Record<string, PermissionMode>;
  other?: PermissionMode;
  scopes?: ScopeDecl[];
  /** A host's own key, passed through untouched. */
  readonly [host: string]: unknown;
}

/** The keys of a permissions block the engine itself reads; any other key is the host's. */
const ENGINE_PERMISSION_KEYS: ReadonlySet<string> = new Set(["profile", "default", "tools", "other", "scopes"]);

/**
 * The permissions block an engine reads — every binding in it written in by materialization. A
 * binding still present is a definition that was never materialized, which the engine treats as
 * "nothing declared" rather than reading a binding object as a profile name.
 */
export function literalPermissions(env: ExecEnvironmentDecl | undefined): LiteralPermissions | undefined {
  const declared = env?.permissions;
  if (declared === undefined || isBindingDecl(declared)) return undefined;
  const p = declared as PermissionsDecl;
  const literal = <T>(v: Bindable<T> | undefined): T | undefined => (v === undefined || (typeof v !== "string" && isBindingDecl(v)) ? undefined : (v as T));
  // The host's keys first, verbatim and in their authored order; the engine's own are written over
  // them below, so a host key can never stand in for one the engine reads.
  const host: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(p as Record<string, unknown>)) {
    if (!ENGINE_PERMISSION_KEYS.has(key) && key !== "__proto__" && value !== undefined) host[key] = value;
  }
  const out: { -readonly [K in keyof LiteralPermissions]: LiteralPermissions[K] } = host;
  const profile = literal<PermissionProfile>(p.profile);
  if (profile !== undefined) out.profile = profile;
  const mode = literal<PermissionMode>(p.default);
  if (mode !== undefined) out.default = mode;
  const other = literal<PermissionMode>(p.other);
  if (other !== undefined) out.other = other;
  if (p.tools !== undefined) out.tools = p.tools;
  if (p.scopes !== undefined) out.scopes = p.scopes;
  return out;
}

/**
 * Every field an operation may carry, all optional — the shape BOTH `operation` and `environment`
 * are written in (§5). `operation` narrows it to {@link MergedOperationDecl} once the inheritance
 * chain has been merged; `environment` never does, because a defaults layer is partial by nature.
 */
export interface OperationFields extends ExecEnvironmentDecl {
  /**
   * Which call this is — OPTIONAL, because the fields below already say.
   *
   * A prompt operation carries a `prompt`; a function operation names a `function`. Those are
   * disjoint, so the discriminator was a third statement of something two others had already made,
   * and the only thing it could add was a way to be wrong. Writing it is still allowed and still
   * settles an ambiguity ({@link inferredKind}); leaving it out is not a shorthand for anything,
   * because there was never a second reading to choose between.
   */
  kind?: "prompt" | "function";
  /**
   * The prompt, as text. `{{.inputs.x}}` interpolation applies.
   *
   * A reusable prompt is a REFERENCE to a file — `{"$ref": "$/prompts/review.md"}` — which is what
   * replaced the old `prompt.skill` and `registry.skills` (REFERENCES.md §7.1). A referenced `.md`
   * is still a template; nothing about interpolation changes.
   */
  prompt?: Bindable<string>;
  system?: Bindable<string>;
  /**
   * Registry name — a host function, or a runtime adapter (`claude-code`, …) — or a BINDING whose
   * value is a function-kind callable (SPEC §7.1): `{ "expr": ".inputs.reviewer" }` runs whatever
   * callable the input carries, typed at load by the input's declared signature.
   */
  function?: Bindable<string>;
  /**
   * A FUNCTION operation's authored arguments, bound to its input slots BY NAME.
   *
   * The shorthand for `input`: `{"args": {"mode": "plan"}}` is `{"input": {"mode": {"kind": "text",
   * "binding": {"text": "plan"}}}}`, which is what an author writes when the value is a constant and
   * there is nothing to say about its type. A slot the author declared in `input` wins, since `args`
   * merges per key down the environment chain and the typed declaration is the more specific of the
   * two statements. `bindIntoSlots` is the one place that rule lives.
   *
   * They used to arrive as one blob in a slot called `config`, because a registered function had no
   * way to declare named parameters and there were no slots to bind to. There are now (§7.5.2), and
   * an impl reads `inputs.mode`.
   *
   * Untyped by nature — only the function knows what it takes — which makes this the one position
   * where a reference must be written `{"$ref": …}` rather than as a bare string (§3.1).
   */
  args?: Record<string, JsonValue>;
  input?: Record<string, ParameterDecl>;
  /**
   * An EMBEDDED js/ts body (SPEC §7.5.1) — the middle of the three function-body forms.
   *
   * A statement list, or a single expression whose value is returned. The engine wraps it in a
   * synthetic function whose parameters are the declared `input` slots in `positionalOrder`, so an
   * embedded body and a module form compile to the same artifact and run down one path.
   *
   * It may not import: self-containment is what keeps the body INLINED into this document, and
   * therefore part of the snapshot identity (§12) rather than a separate file needing its own
   * approval. Code that needs imports is a module.
   */
  body?: string;
  /**
   * A compiled SCRIPT's code (SCRIPTS.md §6.2) — what a state generated from a workflow script runs.
   * Desugars to a function operation calling {@link SCRIPT_FUNCTION} with the code as its input.
   */
  script?: ScriptDecl;
  /**
   * What the operation RETURNS, by name — and, for a prompt op, the structured-output contract the
   * model is held to.
   *
   * A map, like `input`, because an operation returns named values exactly as it takes them. The KEY
   * is the name, so nothing declares one twice; these are the names `.operation.output.<name>`
   * exposes, and what a state's outputs bind FROM.
   *
   * ONE field, singular, matching the read. There used to be a second — a `outputs` map beside a
   * single `output` slot, the map lowered into the slot — because {@link outputSlotFor} dropped each
   * entry's `kind` and always produced `json`, which left the single form as the only way to say
   * "the whole return value is a blob" (§4.4). It honours `kind` on a lone entry now, so a
   * one-entry map says that, and the second field has nothing left to say.
   *
   * The map is not redundant sugar either way: most declarations name more than one output, and what
   * the map buys is `required`, derived per entry from `optional`/`default` rather than restated by
   * hand beside the properties it has to stay in step with.
   */
  output?: Record<string, ParameterDecl>;
  /**
   * The ordered roots a BARE reference is searched along, inherited down the tree (EXPRESSIONS.md
   * §4). Shell `PATH` semantics: first match wins, and only the first entry produces bare ids.
   *
   * Two things about it are deliberate and easy to get wrong:
   *
   *  - **It is spliced, not unioned.** Arrays REPLACE everywhere else in this merge, and that rule
   *    is what makes `"tools": []` the way to drop an inherited tool. Rather than exempt this one
   *    field, a `"$INHERITED"` entry splices in what the chain supplied — the same idiom JaiRA's
   *    `artifacts.destination: "$DEFAULT"` already uses. `["./ops", "$INHERITED"]` prepends;
   *    `["./ops"]` shadows everything, built-ins included.
   *  - **Its own entries may not be bare**, or resolving the path would need the path. `$VAR`,
   *    absolute or relative only — exactly as a shell `PATH` holds directories rather than names to
   *    search for.
   *
   * It sits on `OperationFields` because that is the shape the environment chain merges, and a
   * second inheritance chain for one field would be worse. It is not an operation field in any
   * other sense — nothing dispatches on it — which is why it is in `OPERATION_OWN_FIELDS` (so it is
   * never hoisted into an LLM call) and out of `KIND_SPECIFIC` (a prompt op's guards resolve
   * references too).
   */
  path?: readonly string[];
  /**
   * Configuration for the scoped names of this subtree (NAMES.md §4) — legal on an `environment`
   * only, since a name's scope is a state and an operation is one call.
   *
   * The one key here that does NOT deep-merge down the tree: the nearest entry for a name wins
   * WHOLE, and extending the enclosing one is said out loud with `{ "$ref": "<same name>", … }`.
   * Per key it would be impossible to write a new `impl` that simply lacks a key the outer one has.
   * AUTHORED as a plain block per name; after load every entry also carries `$in`, the state that
   * scopes it ({@link NameEntry}, stamped by `normalizeNames`), which is how the chain stays a plain
   * nearest-wins merge and still knows who wrote what.
   */
  names?: Record<string, NameEntry | Readonly<Record<string, JsonValue>>>;
  /**
   * A function's DEFAULT ARGUMENTS for this subtree, under the function's name (NAMES.md §7) — legal
   * on an `environment` only.
   *
   * Under the function's name is what keeps them typed: the block is checked against that function's
   * parameters, which a root-level `args` could never be — it would be handed to every function in
   * the subtree. And it is what keeps them ALIVE: `args` is kind-specific, so a layer that changes
   * the kind drops an inherited one, whereas this is not the operation's `args` and never meets that
   * rule. Precedence: the state's own `args`, then the nearest block here (merged per key down the
   * tree), then the function's own default.
   */
  functions?: Record<string, FunctionDefaults>;

  // --- The LlmConfiguration surface, inline on a prompt operation (REFERENCES.md §7.2) ----------
  //
  // Structurally restated rather than imported: hw does not depend on `@declarative-ai/llm`, and
  // the prompt runner is what type-checks the assembled call. Any field NOT owned by hw
  // (`OPERATION_OWN_FIELDS`) is passed through to the call config too, so a knob missing from this
  // list still reaches the model — it just is not statically known here.
  //
  // Every one of these is a VALUE (SPEC §5.3), so each may be a binding in its place: a known field
  // is written bare (`"model": { "expr": ".inputs.model" }`), and a knob hw has never heard of is
  // WRAPPED (`"foo": { "binding": { "expr": … } }`), because an unknown knob is opaque JSON and a bare
  // binding there could not be told from a literal object — see `isWrappedBinding`.
  model?: Bindable<string>;
  maxOutputTokens?: Bindable<number>;
  stopSequences?: Bindable<string[]>;
  seed?: Bindable<number>;
  maxSteps?: Bindable<number>;
  toolChoice?: JsonValue;
  providerOptions?: Record<string, JsonValue>;
  outputModalities?: Bindable<string[]>;
  /** How a picture is to be, where one is asked for. Mirrors `llm`'s `PICTURE_SETTING_KEYS`; what a model takes is its catalog row's business. */
  size?: Bindable<string>;
  aspectRatio?: Bindable<string>;
  resolution?: Bindable<string>;
  quality?: Bindable<string>;
  background?: Bindable<string>;
  outputFormat?: Bindable<string>;
  temperature?: Bindable<number>;
  topP?: Bindable<number>;
  topK?: Bindable<number>;
  presencePenalty?: Bindable<number>;
  frequencyPenalty?: Bindable<number>;
  /** How hard to think. Mirrors `llm`'s `ReasoningSpec` by hand, as everything on this authoring
   *  surface does — every level of `REASONING_EFFORTS`, since an author must be able to write a level
   *  here or it cannot be requested at all. Which levels a model takes is its catalog row's business. */
  reasoning?: Bindable<{ effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"; budgetTokens?: number }>;
}

/** What an `environment` may say about one function — see {@link OperationFields.functions}. */
export interface FunctionDefaults {
  args?: Record<string, JsonValue>;
}

/**
 * The call-configuration fields hw KNOWS the type of, with that type — the ones a bare binding may
 * stand in for (SPEC §5.3). Anything else authored on a prompt operation is an opaque knob, bindable
 * only through the wrapped form.
 */
export const CONFIG_FIELD_SCHEMAS: Readonly<Record<string, JsonSchema>> = {
  model: { type: "string" },
  maxOutputTokens: { type: "integer" },
  stopSequences: { type: "array", items: { type: "string" } },
  seed: { type: "integer" },
  maxSteps: { type: "integer" },
  outputModalities: { type: "array", items: { type: "string" } },
  size: { type: "string" },
  aspectRatio: { type: "string" },
  resolution: { type: "string" },
  quality: { type: "string" },
  background: { type: "string" },
  outputFormat: { type: "string" },
  temperature: { type: "number" },
  topP: { type: "number" },
  topK: { type: "integer" },
  presencePenalty: { type: "number" },
  frequencyPenalty: { type: "number" },
  reasoning: { type: "object" },
};

/** The fields that make an operation a PROMPT, and the ones that make it a FUNCTION. */
const PROMPT_FIELDS = ["prompt", "system"] as const;
const FUNCTION_FIELDS = ["function", "args", "script"] as const;

/**
 * What KIND of operation a layer declares — read off its fields, or taken from `kind` where the
 * author wrote one (SPEC §7.1).
 *
 * `undefined` means the layer does not say, which is a real answer and not a failure: an
 * `environment` supplying only `model` and `tools` belongs to whatever operation inherits it, and
 * an `"operation": {}` is the explicit request to inherit the whole thing.
 *
 * An explicit `kind` WINS, and that is the point of keeping it: `{"kind": "prompt", "function": …}`
 * is the one shape the fields alone cannot resolve, and an author who means it has a way to say so.
 * Absent that, a layer carrying both is refused rather than guessed at — the two readings run
 * different machinery, and picking one silently would send the call to the wrong executor.
 */
export function inferredKind(fields: OperationFields): "prompt" | "function" | undefined {
  if (fields.kind !== undefined) return fields.kind;
  const prompt = PROMPT_FIELDS.some((f) => fields[f] !== undefined);
  const fn = FUNCTION_FIELDS.some((f) => fields[f] !== undefined);
  if (prompt && fn) return undefined;
  return prompt ? "prompt" : fn ? "function" : undefined;
}

/** True when a layer names both a prompt and a function and did not say which it meant. */
export function kindIsAmbiguous(fields: OperationFields): boolean {
  return (
    fields.kind === undefined &&
    PROMPT_FIELDS.some((f) => fields[f] !== undefined) &&
    FUNCTION_FIELDS.some((f) => fields[f] !== undefined)
  );
}

/**
 * The operation fields hw itself consumes. Everything else an author writes on a prompt operation
 * is call configuration and is hoisted into the lowered op's `config` — "the operation IS the call"
 * (REFERENCES.md §7.2).
 */
export const OPERATION_OWN_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "prompt",
  "system",
  "function",
  "args",
  "input",
  "output",
  "outputs",
  "path",
  "names",
  "functions",
  "session",
  "workspace",
  "sessionId",
  "fork",
  "tools",
  "conversation",
  "permissions",
  "script",
]);

/**
 * A `prompt` operation: one structured LLM call, with exactly one of `prompt.template` /
 * `prompt.skill` (a skill is a named template resolved through `registry.skills` at render time).
 */
export interface PromptOpDecl extends OperationFields {
  kind: "prompt";
}

/**
 * A `function` operation: invoke a registered function (`registry.functions`) — sync or async, host
 * code or a DELEGATED AGENT ADAPTER (§3.1). A sub-workflow, a composite unit, and a `claude-code`
 * invocation are all this one shape; the resolved registry ENTRY's capabilities distinguish them,
 * never the op.
 */
export interface FunctionOpDecl extends OperationFields {
  kind: "function";
  function: string;
}

/** A state's `operation` block AS AUTHORED — partial, because an ancestor's `environment` may supply
 *  `kind`, `function`, `config`, or anything else it leaves out. `{}` is legal and means "inherit the
 *  whole operation". */
export type OperationDecl = OperationFields;

/** An operation after the environment chain is merged in: `kind` is settled and the shape is checked. */
export type MergedOperationDecl = PromptOpDecl | FunctionOpDecl;

/**
 * The DEFAULTS layer (§5): an operation shape, all fields optional, inherited by this state's
 * operation AND by every descendant's.
 *
 * A state's effective operation is the deep merge of every ancestor's `environment` (outermost
 * first), then its own `environment`, then its own `operation` — the nearest layer wins. Only a state
 * that declares an `operation` block gets one, so a pure composite under an `environment`-declaring
 * root stays a pure composite; `"operation": {}` is the explicit opt-in to a fully inherited one.
 */
export type EnvironmentDecl = OperationFields;

// --- States ------------------------------------------------------------------

export interface ChildDecl {
  /** The child's state reference. Absent ⇒ `./<key>` — the state the child's own key names. */
  state?: string;
  /**
   * A state a compiled SCRIPT calls (SCRIPTS.md §10) — mounted so the bundle holds it and the
   * validator sees it, and entered only by the script's calls, which hand it its inputs. So its
   * inputs are not wired here, and nothing requires them to be.
   */
  called?: true;
  /**
   * What a FAILED element of a fan-out reads as (WORKFLOWS.md §6.2): with it, an element that ends
   * badly contributes this value for every output and the batch carries on — Claude's `parallel`,
   * where a failed item is `null` (SCRIPTS.md §7). Without it the first bad element ends the batch.
   */
  failureValue?: JsonValue;
  /** Wiring into the child's declared inputs — the same authored binding sugar (§2.1). */
  inputs?: Record<string, BindingDecl>;
  /**
   * SPEC §10.4: starting this child does not block the sequence.
   *
   * A value (SPEC §5.3): a binding here is resolved in the PARENT's scope when the mount is entered —
   * the moment the flag is read — so "run this review in the background when the change is small"
   * is one expression rather than two mounts.
   */
  async?: Bindable<boolean>;
  /**
   * Defaults for THIS MOUNT of the child, and its subtree (§5).
   *
   * The `environment` chain was per-STATE, so every child of one parent inherited the same layer and
   * two children could not differ in it. That is fine until the difference is the point: mounting one
   * `review/agent_review` twice, once under `claude-code` and once under `codex-cli`, is a two-line
   * change with this and two near-duplicate state files without it.
   *
   * ```json
   * "children": {
   *   "claude_review": { "state": "$/review/agent_review", "async": true,
   *                      "environment": { "kind": "function", "function": "claude-code" } },
   *   "codex_review":  { "state": "$/review/agent_review", "async": true,
   *                      "environment": { "kind": "function", "function": "codex-cli" } }
   * }
   * ```
   *
   * It sits BETWEEN the parent's `environment` and the child's own, in the ordinary nearest-wins
   * order — so it is a default the child may still override, not an imposition. A state that names
   * its own `operation.function` therefore cannot be varied this way, which is correct: a state that
   * says what it runs means it. A state meant to be mounted under several runtimes leaves `function`
   * to the chain (`"operation": { "kind": "function" }`), which the loader already supports.
   *
   * Two mounts under two different environments load as two VARIANTS of the state (see `variantFor`),
   * so everything downstream — validation, snapshots, the board, events — still sees one id with one
   * operation. That machinery predates this field; per-child layers just reach it.
   */
  environment?: EnvironmentDecl;
  /**
   * Transitions considered ONLY when this child finishes, and BEFORE the state's own (SPEC §3.3).
   *
   * The DEFAULT place for a transition. The state's list ({@link StateDef.transitions}) is for the
   * rules that hold whichever child just finished, or none did.
   *
   * The state-level list answers "what does this state do next", which is the right question when the
   * answer depends on the state's whole situation and the wrong one when it depends on a single
   * child's outcome. Written there, "if the review failed, escalate" has to say WHICH review failed
   * and then stay true only while that is the freshest fact — so a list that grew a per-child branch
   * for each of five children was five guards, each of which every other child's completion also had
   * to be evaluated against.
   *
   * Here the "when" is structural: the child's completion is what makes the list eligible, and only
   * for the round that completion triggered. A child that finished two rounds ago no longer diverts
   * anything, so an unconditional `to` means "after this child, go here" rather than "from now on,
   * always go here".
   *
   * ONCE PER COMPLETION, in the first round that STARTS after the child finished — see the snapshot
   * the evaluation loop takes. Not once per child: a looped child is answered on every pass.
   *
   * Guards resolve in the ENCLOSING state's scope, exactly as the state-level ones do — this child is
   * `.children.<key>` from here, and it is spelled out. A `self` alias would be one namespace whose
   * meaning depended on where it was written, and the same guard would then mean two things depending
   * on which list it had been moved into.
   *
   * `to` may name any sibling child or a `terminate.*` outcome, and entering a sibling resets the
   * sequence exactly as a state-level transition does. Taking one HANDLES this child's failure: an
   * error or timeout routed here is dealt with, not merely reacted to.
   */
  transitions?: TransitionDecl[];
  /**
   * Siblings this mount's wiring reads that must have FINISHED — a record of theirs that succeeded,
   * in any pass — before a RULE may enter it (SPEC §5.5: a canvas node whose wired producer never
   * ran). An entry before then is REFUSED: `instance.blocked` names the first producer that has not
   * finished, the rule's answer is consumed, and the state carries on as though nothing fired.
   * Written by the canvas reader.
   */
  needs?: string[];
  /**
   * Outputs ASSIGNED to variables (SPEC §5.5, a canvas edge from a workflow node to a variable): each
   * a write of the variable the name resolves to from the parent, with the child's address as `by` —
   * made as soon as the output RESOLVES, again whenever its value changes while the child runs (SPEC
   * §4.3), and at the child's success unless that value was already assigned. A `path` writes a field
   * inside the variable's object (a variable inside a canvas group): the object is copied with that
   * field set, and the copy assigned. Written by the canvas reader.
   */
  assigns?: ChildAssign[];
  /**
   * This mount is part of the PARENT's own definition, whatever its state id says: its scope's
   * prototype is the parent's (SPEC §4.8), as it is for a child whose id is a path under the parent's.
   * Written by the canvas reader, for a canvas's inline nodes and for the canvas a backing workflow
   * carries (SPEC §5.5). Ignored on a `called` mount.
   */
  encloses?: true;
  /**
   * A state ATTACHED to this child (SPEC §5.5, a backed canvas): mounted into the child's instance as
   * an async child of its own, under the key {@link ATTACHED_CHILD}, entered when the child is entered
   * and before its operation, enclosed by its scope, and wired from its scope by `inputs`. It moves no
   * cursor; the child ends when it and the rest of the child's work have (an opened canvas is there
   * while a person has it). The child loads as a variant that carries the mount. `assigns` hands the
   * CHILD's outputs to the attached state as they resolve (SPEC §4.3): each a write, by the child's
   * address, of a variable the attached state's scope reaches — a `const` one included, which nothing
   * else writes. Written by the canvas reader: a backed canvas's nodes named like its workflow's
   * outputs.
   */
  attach?: { state: string; inputs?: Record<string, BindingDecl>; assigns?: ChildAssign[] };
}

/** The key a state {@link ChildDecl.attach}ed to a child is mounted under in it. No authored key starts with `$`. */
export const ATTACHED_CHILD = "$attached";

/** One output assigned to a variable as it resolves — see {@link ChildDecl.assigns} and `ChildDecl.attach`. */
export interface ChildAssign {
  output: string;
  var: string;
  /** A field inside the variable's value, outermost first — see {@link ChildDecl.assigns}. */
  path?: string[];
}

export interface TransitionDecl {
  /**
   * The rule's NAME — optional, and unique within the one list it is written in.
   *
   * A label for the rule, not a part of what it does: it is what a layer that `$ref`s this list
   * filters by (`filter(…, (t) => t.name !== 'push_main')`, SPEC §5.4), what an editor
   * shows, and what `transition.taken` reports as the rule that fired. It is deliberately NOT part of
   * any call's identity — the `transition` input a guard's call may declare carries only `to` — so
   * naming or renaming a rule changes no operation hash, no memo and no deferred call's key.
   */
  name?: string;
  /** A declared child key, or one of `terminate.*`. */
  to: string;
  /** Guard expression; absent = unconditional. Must INFER to boolean (§7.2) — strict, no
   *  truthiness coercion. */
  when?: string;
  /**
   * Inputs this transition hands the target, overriding the mount's wiring for the names it gives.
   *
   * The mount says what a child ALWAYS takes; a transition says what it takes WHEN IT ARRIVES THIS
   * WAY. Those are different questions the moment a child can be reached from more than one place,
   * and without this the second one has no answer: several siblings may send control back to one
   * child, each with its own evidence for doing so, and a mount can only name a value that is true
   * of all of them. Coalescing at the mount does not work either — every candidate has a value from
   * the previous pass, so "the findings that sent me here" is unanswerable there.
   *
   * The transition KNOWS which one fired. Saying it here is the only place the question is decided
   * rather than guessed.
   *
   * Resolved in the PARENT's scope, exactly as `children[].inputs` is, and merged over it per NAME:
   * a transition restates only what it changes. Here — and nowhere else — `.event` reads what the
   * rule's deferred call resolved to (`EVENT_NAMESPACE`), so a rule woken by an event can hand the
   * event on: `"inputs": { "request": ".event.merge_request" }`.
   */
  inputs?: Record<string, BindingDecl>;
  /**
   * A STANDING rule: an offer that stands beside the state's ordinary progress instead of a decision
   * the state parks on (SPEC §3.3, "Standing rules").
   *
   * An ordinary rule waiting on a deferred call stops the list, holds the sequence and keeps the
   * state from terminating — it is a question the state has asked and will not move without. A
   * standing rule asks the same question and holds nothing: it is evaluated LAST, behind every
   * other rule of the round whatever position it was written in; while it waits the rules behind it
   * still get their turn, the sequence still advances, and a state with nothing left to do still
   * terminates (withdrawing the offer). When its guard comes true while a sync child holds the
   * cursor it is HELD, and taken in the round that child's end triggers — unless an authored rule
   * fires first, which cancels the wait like any taken transition does.
   *
   * What a host GENERATES for "a person may move this task there" —
   * `on_user_event('task_move', { to_state })` — is written with this, so a task nobody moves
   * follows the workflow as if the rule were not there.
   */
  standing?: boolean;
  /**
   * What this rule ANSWERS: `"operation"` — the state's own operation completing. Such a rule is
   * eligible only in the round that completion triggered (SPEC §3.3), once per completion, exactly as a
   * rule written on a child's mount is eligible only in the round that child's end triggered. Absent: a
   * rule of the state's list, consulted in every round.
   *
   * The difference matters for a state that has both an operation and children. A rule that enters a
   * child after the operation, guarded on the operation's output, holds from then on — so on the
   * state's plain list, any later round that finds nothing else to do enters that child again. A
   * compiled script's composite is such a state: its own code runs first, and the calls it makes are
   * its children (SCRIPTS.md §6), so the rules after its code are written with this.
   */
  after?: "operation";
}

/**
 * A transition after loading: its guard LOWERED (EXPRESSIONS.md §1).
 *
 * Lowered at load rather than by the engine, because a guard may CALL an operation and resolving a
 * callee is load-time knowledge — it needs the search path, the referring state and a filesystem.
 * Lowering guards engine-side worked while expressions were operators only, and threw
 * `'x' is not a known operation` the moment one contained a call.
 *
 * `when` is kept alongside: it is what the validator reports against, and what a human reads.
 */
export interface LoadedTransition extends TransitionDecl {
  whenRef?: Ref<InlineFamily>;
  /** {@link TransitionDecl.inputs}, desugared — the same producer edges a mount's wiring lowers to. */
  inputRefs?: Record<string, Ref<InlineFamily>>;
  /**
   * Why the guard could not be lowered — carried as DATA, not thrown.
   *
   * The same rule `operationError` follows: an authoring mistake is reported by the validator
   * alongside every other one, because throwing at load aborts at the FIRST bad state and hides the
   * rest. A transition carrying this never fires; validation blocks the run anyway, and a guard that
   * failed to parse must not read as unconditional.
   */
  whenError?: string;
  /**
   * The children whose OUTCOME this guard reads — `.children.<key>.outcome` — by key.
   *
   * What makes a rule an explicit answer to a child's failure (SPEC §3.3). A child that terminated
   * with `error` or `timeout` is handled only by a taken transition that names its outcome; a rule
   * whose condition merely happens to hold — `isEmpty(.children.draft.output.questions)` is true of
   * a child that produced nothing at all — is not consulted while that failure stands. Computed at
   * load from the guard's references, so the engine's check is a set lookup. Absent or empty ⇒ the
   * guard names no outcome, and the rule sits out any round with a failure to answer.
   */
  handles?: readonly string[];
}

export interface LimitsDecl {
  /** Guard value exposed as `limits.max_iterations` in expressions (SPEC §3.4). */
  max_iterations?: number;
  /** State timeout in seconds → `terminate.timeout` when exceeded. */
  timeout?: number;
  /** A script's spending ceiling, in USD — what its `budget.total` reports (SCRIPTS.md §6). */
  budget?: number;
}

/**
 * A value position that may be COMPUTED (SPEC §5.3): the literal, or a binding in its place.
 *
 * Every value in a state file is a binding; what stays authored is structure — `id`, `children`,
 * `sequence`, `transitions`, a slot's `schema`. Where the format knows the field's type the binding is
 * written BARE in the value's place, which is this type.
 */
export type Bindable<T> = T | BindingDecl;

/**
 * The state's `title` (SPEC §5.2): the INSTANCE's display name, slot-shaped — a binding under
 * `binding`, evaluated once when the instance is created, typed as a string. A task shows the nearest
 * declared title on its active path, itself included, and the state's `label` while it settles.
 */
export interface TitleDecl {
  binding: BindingDecl;
  description?: string;
}

export interface StateDef {
  /** The state's PATH REFERENCE (§2.1) — equal to its own location, so it may be omitted and
   *  derived (a present-but-mismatched `id` is a load error). Bare paths hang off the default
   *  workflow root; `/…`, `$VAR/…`, `file:…`, and `./…` are the escape hatches. */
  id?: string;
  label?: Bindable<string>;
  title?: TitleDecl;
  description?: Bindable<string>;
  inputs?: Record<string, ParameterDecl>;
  outputs?: Record<string, NamedParameterDecl>;
  /**
   * The VARIABLES this state owns (SPEC §4.8), by name. The names are structure, fixed at load like
   * `children`; only their initial values are computed — once, at the declaring instance's entry.
   */
  vars?: Record<string, VarDecl>;
  /** The state's operation (§7.1). A state with children and no operation is a pure composite;
   *  `{}` means "the operation my `environment` chain describes". An ARRAY is a list of calls run in
   *  order, whose result is the array of their results (SPEC §7.1d); each element inherits alone. */
  operation?: OperationDecl | OperationDecl[];
  /** Defaults for this state's operation AND every descendant's (§5). */
  environment?: EnvironmentDecl;
  children?: Record<string, ChildDecl>;
  /** Order the engine's cursor advances through `children`. Absent ⇒ declaration order (§6). */
  sequence?: string[];
  /**
   * Transitions that apply to the state AS A WHOLE — a decision made from its own operation's output,
   * an entry into a child, an iteration limit.
   *
   * A rule about one child goes on that child instead ({@link ChildDecl.transitions}), which is the
   * default. Written here it has to name the child in its guard, hold its position against every
   * other rule in the list, and be re-evaluated after every unrelated child completion; written on
   * the mount, the round it is eligible in is already the one it is about.
   */
  transitions?: TransitionDecl[];
  limits?: { max_iterations?: Bindable<number>; timeout?: Bindable<number>; budget?: Bindable<number> };
  /** Claude's `whenToUse` — documentation for whatever chooses among workflows (SCRIPTS.md §4). */
  whenToUse?: string;
  /** Present on a document compiled from a script: where it came from (SCRIPTS.md §12). */
  generated?: GeneratedDecl;
  /**
   * How this state's call is drawn — a script's `renderUI` config (`role`, `title`, `label`,
   * `renderer`, `renderers`). For whatever shows the run; the engine never reads it.
   */
  present?: Record<string, JsonValue>;
}

/**
 * One COMPUTED FIELD of a loaded state (SPEC §5.3): a value position whose author wrote a binding.
 *
 * The loader takes the binding out of the document, leaves the position empty, and records it here;
 * the engine evaluates every field once at instance entry, in dependency order, and writes the value
 * back at `path` before anything reads the definition. A field is a node in the same graph the
 * inputs and the operation are in, which is what lets a title read `.inputs.issue` and a model
 * choice read `.title`.
 */
/**
 * How long a computed value stays chosen — a property of the POSITION (NAMES.md §6).
 *
 * `instance`, the default, is every field's: evaluated at entry, once. `session` is the model's: a
 * model is fixed when its session is created, so every call that joins the conversation runs on the
 * model the first one chose, and the next session chooses afresh.
 */
export type FieldLifetime = "instance" | "session";

export interface LoadedField {
  /** See {@link FieldLifetime}. Absent means `instance`. */
  lifetime?: FieldLifetime;
  /**
   * WHERE the value goes, in AUTHORED terms — `title`, `label`, `limits.max_iterations`,
   * `operation.prompt`, `operation.function`, `operation.config.model`, `environment.tools`. The
   * authored names rather than the lowered op's (`user`, `functionRef`) because they are also the
   * names an expression reads the field back under (§6.1), and one spelling has to serve both.
   */
  path: string;
  ref: Ref<InlineFamily>;
  /** The field's own type — a string for a title, a number for a limit, a callable for `function`. */
  schema?: JsonSchema;
  /** The kind the value is read as — `function`/`prompt` for a callable field, else data. */
  kind?: RefKind;
  /** See `BindingDecl.failureValue`. */
  failureValue?: JsonValue;
  /** See `BindingDecl.environment` — the layer this field's calls run under, merged over the state's. */
  environment?: ExecEnvironmentDecl;
}

/** The authored roots a FIELD is read back under (§6.1), beside `operation.*` and `limits.*`. */
export const FIELD_NAMESPACES = ["title", "label", "description", "environment"] as const;

/**
 * A state after loading: its operation desugared to base `Ref` cases, ready for the checker and the
 * engine. `operation` is a real `Operation<InlineFamily>`; the authored sugar is gone, and so is the
 * environment chain — the loader merged it in (§5), which is why `environment` here is the RESOLVED
 * execution environment rather than the partial defaults layer the author wrote.
 */
export interface LoadedState
  extends Omit<StateDef, "operation" | "environment" | "inputs" | "outputs" | "vars" | "children" | "sequence" | "transitions" | "label" | "title" | "description" | "limits"> {
  /** The variables this state declares (SPEC §4.8), their initial values lowered. */
  vars?: Record<string, LoadedVar>;
  /**
   * Children ATTACHED to this state by the mount that reached it (`ChildDecl.attach`) — entered as the
   * instance starts, async, moving no cursor. Only a variant carries any.
   */
  attached?: string[];
  /** This state's outputs handed to its attached child as they resolve — `ChildDecl.attach.assigns`. */
  attachedAssigns?: ChildAssign[];
  /**
   * Every variable VISIBLE here — this state's own and those of the states enclosing it in the same
   * workflow (§4.8) — by name, mapped to the (variant) id of the state that declares it, the nearest
   * winning. Decided at load, from the mount the loader first reached this state through; it is what
   * a `.vars.<name>` read is checked and typed against. Absent when nothing is visible.
   */
  varScope?: Record<string, string>;
  /** Transitions with their guards lowered (§1). */
  transitions?: LoadedTransition[];
  id: string;
  /** Literal when authored so; absent while a bound one is unevaluated (see {@link fields}). */
  label?: string;
  /** The instance's display name, once its field has been evaluated (§5.2). Never authored here. */
  title?: string;
  description?: string;
  limits?: LimitsDecl;
  /**
   * The state's COMPUTED FIELDS (§5.3), in declaration order — which is their scheduling priority.
   * Each names the position its value is written back to; the engine materializes a per-instance
   * definition from these before the instance reads anything else.
   */
  fields?: LoadedField[];
  inputs?: Record<string, Parameter<InlineFamily>>;
  outputs?: Record<string, NamedParameter<InlineFamily>>;
  /**
   * The state's operation — shaped as it was WRITTEN: one call, or the list of calls an authored
   * array lowers to (SPEC §7.1d). The shape is a fact about the state, not about how many calls there
   * are: `[op]` is a list of one, and its result is a one-element array. {@link operationsOf} reads
   * either as the calls in order.
   */
  operation?: Operation<InlineFamily> | readonly Operation<InlineFamily>[];
  /**
   * The merged execution environment this state's operation runs under — for a LIST, one per call,
   * aligned with `operation`, since each call is merged over the chain on its own (SPEC §7.1d).
   * {@link environmentOf} reads the one a call runs in.
   */
  environment?: ExecEnvironmentDecl | readonly ExecEnvironmentDecl[];
  /**
   * The session this state's SUBTREE resolves in — its own `environment.session` merged over what the
   * chain supplied, whether or not this state declares an operation.
   *
   * Distinct from `environment.session`, which is the merged view for this state's OWN operation and
   * is therefore absent on a pure composite. That gap matters: declaring `environment.session` on a
   * composite root is the ordinary way to give a whole subtree one session, and the engine needs to
   * see it there to key the subtree's resource bundle — workspace, permission ledger, approval scope
   * — on the name the author actually wrote (DESIGN.md §1.6).
   *
   * Present-but-`null` is meaningful: it is an explicit "start fresh", not an absent declaration.
   *
   * NORMALIZED (`session.ts`): the scope a name is qualified by is already resolved to a concrete
   * state id, so the resource key a subtree gets is the `(name, scope)` pair the author wrote and
   * not the bare word, which two unrelated subtrees could each have written meaning different things.
   */
  scopeSession?: NormalizedSession;
  /**
   * The workspace this state's SUBTREE resolves in, recorded apart from `environment` for the reason
   * `scopeSession` is: a composite has no `environment`, and naming a workspace on a composite root is
   * the ordinary way to give a whole subtree one bundle. The engine keys an instance's resource
   * bundle on this; absent, the instance inherits its parent's.
   */
  scopeWorkspace?: NormalizedWorkspace;
  children?: Record<string, LoadedChild>;
  /**
   * Why this state's `operation` could not be built — an incomplete merge (§5), reported by the
   * validator rather than thrown, so one broken state does not hide every other authoring error.
   * A state carrying this always has NO `operation`; the engine refuses to run it.
   */
  operationError?: string;
  /**
   * Why this state's `session` could not be resolved — an `in` or a `join` that names no ancestor,
   * or a `join` whose target declares nothing (DESIGN.md §1.6).
   *
   * Separate from `operationError` because it is a different question answered in a different pass:
   * the operation merge asks "did the author say enough to build a call", while this asks "does the
   * scope this name was written in exist". A composite that declares only `environment.session` has
   * no operation to carry an error on, and its session still has to be reportable. Carried rather
   * than thrown for the same reason as its neighbour — one unusable session must not hide the rest
   * of a document's authoring errors.
   *
   * Carries the PATH as well as the message because a state has several places to write a session —
   * its own operation, its subtree defaults, and a layer it applies to one child — and naming the
   * line the author wrote is the whole value of reporting it at the origin instead of downstream.
   */
  sessionError?: { path: string; message: string };
  /**
   * The names this state SCOPES, each with the configuration the whole tree gave it (NAMES.md §4):
   * its entry, every `{ "$in": … }` contribution, and the plain keys beside each use's `$ref`,
   * merged once the closure is loaded. Keyed here because the scope IS this state — a use carries
   * `(name, this id)` and reads its configuration off the state it names, with no lookup.
   */
  names?: Record<string, JsonValue>;
  /** What is wrong with this state's names — conflicting configuration, a name bound as two types. */
  nameErrors?: Array<{ path: string; message: string }>;
  /**
   * Where each identity was FIRST put into a position by this state (NAMES.md §5) — the bind point a
   * name's type is answerable at. A `session` or `workspace` bind is held to what the HOST says that
   * position's configuration is (`ValidationEnvironment.positions`); a `value` bind is typed like any
   * other binding, where it is read.
   */
  nameBinds?: Array<{ path: string; name: string; in: string; kind: "session" | "workspace" | "value" }>;
  /**
   * Every `functions` block this state WROTE — its own `environment`'s and each child mount layer's,
   * not what it inherited — kept so the validator can check each default against the function it is
   * for, at the line that wrote it.
   */
  functionDefaults?: Array<{ path: string; functions: Record<string, FunctionDefaults> }>;
  /** Unexpanded `prefix*` outputs, pending the child's slots — expanded by `loadBundle` (§3.4). */
  outputSpreads?: OutputSpread[];
  /**
   * For a state compiled from a script, what its `llm()` calls inherit (SCRIPTS.md §10): the
   * environment chain it resolves in, as literals — model and knobs, tools, permissions, workspace,
   * session — and nothing that makes it a prompt or a function.
   */
  scriptDefaults?: OperationFields;
  /** Always present when the state has children: the authored order, or declaration order (§6). */
  sequence?: string[];
  /** Whether `sequence` was written in the file rather than derived — the lint surface treats an
   *  authored order as a claim a transition can contradict, and a derived one as no claim at all. */
  sequenceAuthored?: boolean;
  /** Per-slot authoring metadata the op model doesn't carry (defaults, optionality, docs),
   *  keyed `"<section>.<name>"` — read by the engine when filling free slots. */
  slotMeta?: Record<string, SlotMeta>;
  /**
   * The declared-child outputs this state's wiring FANS OUT — a producer output referenced by two or
   * more consumers (§7.3, rule 2). Computed statically at load time, because fan-out is a property of
   * the DOCUMENT (the validator/loader can already see every consumer of a producer), not something to
   * discover when a second reader shows up at run time. Keyed `"<childKey>\0<output>"` for a specific
   * output and `"<childKey>\0*"` when the whole child is read enough times that every output fans out.
   * The engine drains a matching blob output ONCE, when the producer child completes, so both consumers
   * receive the bytes instead of racing to read one stream. Absent ⇒ no fan-out.
   *
   * A sorted ARRAY rather than a `Set`, because a `LoadedState` is a resolved definition and a
   * definition has to be plain JSON: `JSON.stringify` renders a `Set` as `{}`, dropping every entry
   * without an error.
   */
  fanOut?: readonly string[];
}

/**
 * A state's calls, in the order they run: the one call of a single operation, or every element of a
 * list (SPEC §7.1d). Empty for a pure composite.
 */
export function operationsOf(def: Pick<LoadedState, "operation">): readonly Operation<InlineFamily>[] {
  const op = def.operation;
  if (op === undefined) return [];
  return isOperationList(op) ? op : [op];
}

/** Whether an operation was written as a LIST — which decides that its result is an array (§7.1d). */
export function isOperationList(op: LoadedState["operation"]): op is readonly Operation<InlineFamily>[] {
  return Array.isArray(op);
}

/**
 * The environment call `index` runs under: the state's one environment for a single operation, the
 * call's own for a list. With no index, the environment of the STATE — a single operation's, and
 * nothing for a list, whose calls each have their own and none of which is the state's (§7.1d).
 */
export function environmentOf(def: Pick<LoadedState, "environment">, index?: number): ExecEnvironmentDecl | undefined {
  const env = def.environment;
  if (env === undefined) return undefined;
  if (!Array.isArray(env)) return env as ExecEnvironmentDecl;
  return index === undefined ? undefined : (env as readonly ExecEnvironmentDecl[])[index];
}

/** One `prefix*` output: republish every output of `child`, prefixed, as this state's own (§3.4). */
export interface OutputSpread {
  prefix: string;
  child: string;
  optional?: boolean;
}

/** Authoring metadata for one declared slot, kept alongside (never inside) the op. */
export interface SlotMeta {
  default?: JsonValue;
  /**
   * A COMPUTED default (SPEC §5.3) — `"default": { "expr": … }` — lowered, resolved in the declaring
   * state's own scope when nothing is wired in: at entry for an input, at termination for an output.
   * Present-or-`default`, never both; either makes the slot optional and opts it out of reachability.
   */
  defaultRef?: Ref<InlineFamily>;
  optional?: boolean;
  description?: string;
  /** `default` is the file's value, not definition: not hashed — see {@link ParameterDecl.fileValue}. */
  fileValue?: true;
}

/** Whether a slot has a fallback for an absent value — a literal default or a computed one. */
export function hasDefault(meta: SlotMeta | undefined): boolean {
  return meta?.default !== undefined || meta?.defaultRef !== undefined;
}

export interface LoadedChild {
  state: string;
  /** Desugared wiring into the child's declared inputs. */
  inputs?: Record<string, Ref<InlineFamily>>;
  /**
   * The inputs whose wires were marked `each: true`, in declaration order — the fan-out AXES, outer
   * first. Absent or empty means an ordinary mount: entered once, its outputs its own.
   *
   * Kept as a list beside `inputs` rather than as a flag on each `Ref` because a `Ref` is the closed
   * producer vocabulary the resolver reads, and "enter once per element" is not something a producer
   * edge means — it is a property of the MOUNT, which is what the engine consults when it enters one.
   */
  each?: string[];
  /**
   * What the elements BECOME (§6.3): absent is inline — instances in this run — and the other two
   * are handed to the host's `fanOut` hook. One kind per mount: the loader refuses a mount whose
   * `each` wires disagree, since the elements are one batch and a batch is in one place.
   */
  eachKind?: HostedEachKind;
  /**
   * The authored expression of each `each` wire, by input — kept beside the lowered wire because a
   * SPLIT run is split on an EXPRESSION, and the engine has to recognise the same list in a later
   * mount to narrow it to this run's element. The lowered `Ref` is not comparable; the text is.
   */
  eachExprs?: Record<string, string>;
  /** The element fields a hosted fan-out reads — see the `id`/`title`/`requires`/`start` wire fields. */
  spawn?: SpawnFields;
  async?: boolean;
  /** A COMPUTED `async` (SPEC §5.3), lowered — resolved in the parent's scope at each entry. */
  asyncRef?: Ref<InlineFamily>;
  /** Entered only by a compiled script's calls, which supply its inputs (SCRIPTS.md §10). */
  called?: true;
  /** What a failed element reads as, when the mount says (see `ChildDecl.failureValue`). */
  failureValue?: JsonValue;
  /** The per-mount defaults this child was declared with, carried through so the closure walk can
   *  fold them into the chain (and so a lint surface can see why a state loaded as two variants). */
  environment?: EnvironmentDecl;
  /** This mount's own transitions, guards lowered — considered when this child finishes, ahead of the
   *  state's list (`ChildDecl.transitions`). */
  transitions?: LoadedTransition[];
  /** Siblings that must have succeeded before a rule may enter this mount — `ChildDecl.needs`. */
  needs?: string[];
  /** Outputs assigned to variables as they resolve, and when this child succeeds — `ChildDecl.assigns`. */
  assigns?: ChildAssign[];
  /** The mount is enclosed by the parent's scope whatever the ids say — `ChildDecl.encloses`. */
  encloses?: true;
  /**
   * The state attached to this child — `ChildDecl.attach`, its reference resolved and its wiring
   * lowered. The loader mounts it on the variant of the child this mount reaches.
   */
  attach?: { state: string; inputs?: Record<string, Ref<InlineFamily>>; assigns?: ChildAssign[] };
}

/** A loaded workflow: the root state ID plus every reachable state, keyed by state ID. */
export interface WorkflowBundle {
  rootId: string;
  states: Record<string, LoadedState>;
  /** The states AS AUTHORED (pre-desugaring), kept because the snapshot hash is the identity of
   *  what the author wrote — so improving the lowering never invalidates a stored snapshot. */
  source?: Record<string, StateDef>;
  /**
   * One value standing for every js/ts MODULE this workflow reaches — `FrozenModules.digest`
   * (SPEC §7.5.5).
   *
   * `snapshotHash` hashes the RESOLVED states on the stated grounds that "what was referenced is
   * inlined, and a change to what anything lowers to is a different hash by construction". A module
   * reached by name breaks that premise: it is not inlined, so without this a task pinned to a
   * snapshot would run edited code under an unchanged version — the exact failure resolved-form
   * hashing exists to prevent.
   *
   * Absent for a bundle that reaches no module, and absent is not the same as empty: the key is left
   * out of the hashed document entirely, so every snapshot taken before modules existed keeps its
   * identity.
   */
  moduleDigest?: string;
}

/**
 * Expression-context namespaces, split by ROLE after the rewrite (§7.5):
 *  - REF vocabulary — the data namespaces authored bindings point into. They are reachable from
 *    `{ expr }` leaves too, since an expr leaf IS a producer over the same data.
 *  - GUARD-ONLY scalars — control-flow state (`run`, `limits`), never a reference binding.
 *
 * `operation` is the state's OWN call as an addressable node (SPEC.md §6.1) — its outcome, what it
 * cost, which model served it, and for a prompt op the conversation position it ended at. It is a
 * namespace rather than a child on purpose: a child would perturb the instance tree, which is what
 * `run.cursor`, `run.position` and `sequence` are defined against.
 * The old `function.*` namespace is GONE: a function state's result is an ordinary state output,
 * so guards read `outputs.*` / `children.<key>.outputs.*` uniformly.
 */
export const REF_NAMESPACES = ["inputs", "outputs", "operation", "children", "artifacts", "vars"] as const;
/**
 * The variables in scope (SPEC §4.8): `.vars.<name>` reads the nearest declaration of `<name>` in the
 * same workflow — this state's, or an enclosing one's — resolved at load. Read-only here: the
 * expression language has no mutation.
 */
export const VARS_NAMESPACE = "vars" as const;
export const GUARD_NAMESPACES = ["run", "limits"] as const;
/**
 * The one namespace readable ONLY in the wiring of a mount that fans out (`each: true`, §6.2):
 * `.each.index` is the element's row-major position and `.each.axis.<input>` its position along one
 * `each` wire. Neither a reference namespace nor a guard one — it exists for exactly the bindings
 * that are evaluated once per element, and the validator refuses it everywhere else.
 */
export const EACH_NAMESPACE = "each" as const;
/**
 * The one namespace readable ONLY in a transition's own `inputs`: `.event` is the value the rule's
 * deferred call resolved to — `on_event('git.push')`'s event, `on_user_event(…)`'s answer — so the
 * rule can hand the child it enters what woke it (`"inputs": { "push": ".event" }`). With several
 * deferred calls in one guard it is the FIRST one the guard read; with none, it is absent.
 * Refused everywhere else, as `.each` is outside a fanned-out mount's wiring.
 */
export const EVENT_NAMESPACE = "event" as const;
export const CONTEXT_NAMESPACES = [...REF_NAMESPACES, ...GUARD_NAMESPACES, ...FIELD_NAMESPACES] as const;

/**
 * The `functionRef` a FUNCTION operation carries while its callee is BOUND rather than named (SPEC
 * §7.1, "`function` and `prompt` may be bound").
 *
 * A placeholder, never dispatched: the engine replaces the whole operation with the callee the
 * field resolved to before the instance runs anything. The validator recognizes it to check the
 * field's type instead of looking the name up in a registry it was never meant to be in.
 */
export const BOUND_CALLEE = "$bound";

/**
 * What a read of a runtime path CONSUMES from a producing child — `undefined` for a read of nothing
 * that could be a stream, and an `output` of {@link WHOLE_CHILD} for one that reaches every output.
 *
 * This lives here, beside the namespace vocabulary it interprets, because the question is "what does
 * this SHAPE mean" and the shape is defined right above. It used to be answered inline in
 * `fanout.ts` by indexing path positions — `path[2] === "outputs"`, `path[2] !== "outcome"` — which
 * made the tally a third place hard-coding the `children` namespace, alongside the validator's
 * `childrenProps` and the engine's `exprContext`. Two of those three fail SILENTLY when the
 * namespace grows a segment, because a miscounted consumer is a wrong number and not an error.
 */
export type Consumption = { child: string; output: string } | undefined;

/** Marks a read that consumes EVERY output of a child. */
export const WHOLE_CHILD = "*";

/**
 * Decide what one lowered path consumes.
 *
 * The distinctions are load-bearing (see the `fanout.ts` header): a specific output is one blob
 * consumed, a coarser read consumes every output, and a read of how the child WENT consumes none.
 * Counting that last kind forces a materialization nothing needs, and §7.4 wants a single-consumer
 * output left a live stream so it can be piped.
 */
export function consumptionOf(path: readonly string[]): Consumption {
  if (path[0] !== "children" || path[1] === undefined) return undefined;
  const child = path[1];
  const whole: Consumption = { child, output: WHOLE_CHILD };
  const [section, ...tail] = path.slice(2);

  if (section === undefined) return whole; // `.children.k` — the child itself, so all of it
  if (section === "outcome") return undefined; // the termination STATUS, not an output
  if (section === "outputs") return tail[0] !== undefined ? { child, output: tail[0] } : whole;
  if (section !== "operation") return whole;

  const field = tail[0];
  // The node itself carries what the call returned, so a bare read reaches it.
  if (field === undefined) return whole;
  // How the call WENT, not what it produced.
  if (OPERATION_METADATA_FIELDS.has(field)) return undefined;
  if (field !== "output") return whole;
  // Engine-written and opaque: a session ref is never bytes.
  if (tail[1] === OPERATION_ENGINE_OUTPUT) return undefined;
  // Otherwise this IS the returned value. WHICH declared slot it feeds is not knowable from the
  // referring state alone — a state may publish it under another name — so it counts as all of them.
  // Over-materializing is the safe direction: under-counting races two readers on one stream,
  // silently.
  return whole;
}
