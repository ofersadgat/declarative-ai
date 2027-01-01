/**
 * Compiling a workflow script to hw states (SCRIPTS.md).
 *
 * A script is a state written as code. This module reads it and produces the STATE DOCUMENTS a person
 * could have written by hand — plain `StateDef`s `loadBundle` loads like any other — so nothing
 * downstream (the loader, the validator, the engine, the journal, the board) learns a new format. The
 * one thing the documents carry that authored JSON rarely does is `operation.script`: the code a state
 * runs, which the engine executes as a recorded operation (`$script`, `engine.ts`).
 *
 * ## The shape of the compile
 *
 *  1. **`meta`** is read as a pure literal: the state's standard properties (SCRIPTS.md §4).
 *  2. **The signature** comes from the exported function, or is `args` in / the exports out when the
 *     body is the function (§5).
 *  3. **In `"calls"` mode every non-deterministic call becomes a statement of its own** (§7): a call
 *     buried in an expression is lifted out with everything evaluated before it held in temporaries,
 *     and `&&`, `||`, `??` and `?:` around one become branches — so evaluation order is kept exactly.
 *     A helper that makes a call is inlined where it is called. `parallel`, `pipeline` and
 *     `Promise.all` over a callback that makes one are a FAN-OUT, compiled on their own.
 *  4. **The body is cut into basic blocks** at every `phase()` and, in `"calls"` mode, every call. A
 *     forward pass works out which phase can be current at each block.
 *  5. **Each cut starts a state.** Everything is a MACHINE — the script's root, each phase, each
 *     fan-out's element — a composite state whose own operation is the code it starts with and whose
 *     children are one state per call it makes: `[the call, the code after it]`, or a mount for a
 *     called state or a fan-out. Control flow becomes the rules on those children.
 *  6. **Variables that live across a cut are declared in a scope** (SCRIPTS.md §8, SPEC §4.8): in the
 *     `vars` of the root state, or of a fan-out element's state, and every state's code reads and
 *     assigns them through its instance's scope object, `$scope` — an element's scope's prototype is
 *     the scope around the fan-out, so it assigns what the script declared. Backward liveness over the
 *     blocks decides only WHICH variables those are; the rest stay locals of one state's code, in `$v`,
 *     which is otherwise the state's inputs. A value a scope cannot keep — a closure, a class instance,
 *     a pending promise — living across a cut is refused, naming the variable.
 *
 * ## What a cut costs
 *
 * JavaScript's block scoping does not survive being cut into `switch` cases, so a variable declared
 * DIRECTLY in a structure that contains a cut — the function body, a loop body that makes a call — is
 * hoisted: one variable per machine, in its scope when it lives across a cut, in `$v` when it does
 * not. Everything inside a statement that contains no cut is left as written, scoping and all. A
 * variable declared in a hoisted position and captured by a closure that outlives one loop iteration
 * sees the variable's latest value rather than the iteration's; that is the one semantic difference
 * hoisting makes.
 */
import { DURATION_FORM, durationMs } from "./duration.js";
import { sha256Hex } from "@declarative-ai/exec";
import type { JsonSchema, JsonValue } from "@declarative-ai/json";
import type * as TS from "typescript";
import {
  CONFIG_FIELD_SCHEMAS,
  SCRIPT_CONTROL,
  SCRIPT_RETURN,
  type ChildDecl,
  type EnvironmentDecl,
  type NamedParameterDecl,
  type ParameterDecl,
  type ScriptUiDecl,
  type StateDef,
  type TitleDecl,
  type TransitionDecl,
  type VarDecl,
} from "./format.js";
import { dirOf, resolveSpecifier, type ModuleResolveOptions } from "./moduleLoader.js";
import { DATA_EXTENSIONS, parseReferencedFile } from "./reference.js";
import { HOOK_GLOBALS_PATH, HOOK_MODULE, HOOK_MODULE_PATH } from "./scriptHooks.js";
import { PICTURE_VALUE, pictureAsked, PICTURES_GIVEN } from "./scriptPictures.js";
import { instrumentWrites, TempPool, type CallClass } from "./scriptWrites.js";
import { UI_HANDLER_EVENT } from "./uiElement.js";
import { awaited, createScriptProgram, loadSignatureContext, readSignature, type SignatureContext } from "./signature.js";
import { typeToWireSchema, typeToWireSlot, WireTypeError } from "./wireType.js";

/**
 * How a script becomes something hw runs (SCRIPTS.md §3), coarsest to finest: a callable, ONE state,
 * a state per phase, a state per call.
 */
export type ScriptMode = "function" | "state" | "phases" | "calls";
export const SCRIPT_MODES: readonly ScriptMode[] = ["function", "state", "phases", "calls"];

/** A compile failure, located at the line of the script that caused it. */
export class ScriptCompileError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super(line === undefined ? `${file}: ${message}` : `${file}:${line}:${column ?? 1}: ${message}`);
  }
}

/** A script's `meta` — the standard properties of the state it is (SCRIPTS.md §4). */
export interface ScriptMeta {
  name?: string;
  label?: string;
  description?: string;
  whenToUse?: string;
  title?: TitleDecl;
  environment?: EnvironmentDecl;
  limits?: Record<string, JsonValue>;
  compile?: ScriptMode;
  /** Claude's display list — descriptions of the compiled phases, declaring nothing (§6.5). */
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

const META_KEYS: ReadonlySet<string> = new Set(["name", "label", "description", "whenToUse", "title", "environment", "limits", "compile", "phases"]);

/** Keys a state file has that a script's `meta` may not — each with where the fact comes from instead. */
const REFUSED_META: Readonly<Record<string, string>> = {
  inputs: "a script's inputs are its exported function's parameters, or `args`",
  outputs: "a script's outputs are what its function returns, or what it exports",
  children: "a script's children are its phases and the calls it makes",
  sequence: "a script's order is its code",
  transitions: "a script's transitions are its control flow",
  operation: "a script's operation is its body",
  id: "a script's id is its path",
};

/** Where the generated documents came from — every file the compile read, by content hash (SCRIPTS.md §12). */
export interface GeneratedProvenance {
  from: string;
  inputs: Record<string, string>;
  /** The code modules the compiled states import and run — see `GeneratedDecl.modules`. */
  modules?: string[];
}

/** A line of the script a generated document answers to — the source map (SCRIPTS.md §12). */
export interface SourceAt {
  line: number;
  column: number;
}

export interface CompileScriptOptions extends ModuleResolveOptions {
  /** The script's path — where its imports resolve, and what the documents record as their source. */
  file: string;
  /** The id of the state the script IS. Everything it compiles to hangs below `<stateId>/`. */
  stateId: string;
  /** The source, when the caller already read it. Else read through `vfs`. */
  source?: string;
  /** The mode for a script whose `meta` names none — the location's default (SCRIPTS.md §3). */
  defaultMode?: ScriptMode;
  compilerOptions?: TS.CompilerOptions;
  /**
   * The state id a file is, when it is one — how an imported state and a `workflow("…")` target are
   * named (SCRIPTS.md §10). Default: the file's path under the workflow root the script itself sits
   * in, which `file` and `stateId` together say.
   */
  stateIdOf?: (file: string) => string | undefined;
}

export interface CompiledScript {
  mode: ScriptMode;
  meta: ScriptMeta;
  /** The state documents, by state id. Empty for a `"function"`-mode module, which stays a module. */
  documents: Record<string, StateDef>;
  warnings: string[];
  generated: GeneratedProvenance;
  /** Where in the script each generated state comes from, by state id. */
  sourceMap: Record<string, SourceAt>;
  /** A `.tsx` script's components (SCRIPTS.md §19) — also on its root document, as `generated.ui`. */
  ui?: ScriptUiDecl;
}

/**
 * Whether a module's source is written as a workflow script — its first statement other than an
 * `import` or a type is `export const meta = …` (SCRIPTS.md §3). The cheap syntactic test a loader probes with;
 * a module under a workflows root is a script whether or not it passes (its mode may still say
 * `"function"`).
 */
export function hasScriptMeta(ts: typeof TS, file: string, source: string): boolean {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindOf(ts, file));
  const first = sf.statements.find((s) => !ts.isImportDeclaration(s) && !isTypeOnly(ts, s));
  return first !== undefined && metaDeclaration(ts, first) !== undefined;
}

/**
 * Whether a `.tsx` file is a workflow SCRIPT (SCRIPTS.md §19) rather than a UI function module (hw-ui):
 * it has a `meta`, or its default export is an ASYNC function — a script's body awaits, a component
 * never does. A UI function's file is the window's, and nothing in it runs in the engine.
 */
export function isTsxScript(ts: typeof TS, file: string, source: string): boolean {
  if (hasScriptMeta(ts, file, source)) return true;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const isAsync = (n: TS.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && hasModifier(ts, s, ts.SyntaxKind.ExportKeyword) && hasModifier(ts, s, ts.SyntaxKind.DefaultKeyword)) return isAsync(s);
    if (ts.isExportAssignment(s) && !s.isExportEquals) {
      const e = unwrap(ts, s.expression);
      if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return isAsync(e);
    }
  }
  return false;
}

/** Compile one script. The one await is loading the compiler; see {@link compileScriptWith}. */
export async function compileScript(options: CompileScriptOptions): Promise<CompiledScript> {
  return compileScriptWith(await loadSignatureContext(), options);
}

/** {@link compileScript} with the compiler already loaded — synchronous, as a loader needs. */
export function compileScriptWith(context: SignatureContext, options: CompileScriptOptions): CompiledScript {
  return new Compiler(context, options).compile();
}

// --- internals --------------------------------------------------------------------------------------

/** What an import binds (SCRIPTS.md §10). */
type ImportKind = "code" | "state" | "prompt" | "registry" | "data" | "operation";

interface ImportedName {
  kind: ImportKind;
  declaration: TS.ImportDeclaration;
  /** A called state's id. */
  stateId?: string;
  /** A called state's inputs by name, when they are known — and whether its only one is `args`. */
  inputNames?: string[];
  argsInput?: boolean;
  /**
   * A called SCRIPT, whose inputs are its function's parameters — so a call of it passes them in
   * order, as the function is written (`turn(text, conv)`), rather than as one object of names.
   */
  positional?: boolean;
  /** Each input's declared type, where the called state declares one. */
  inputSchemas?: Record<string, JsonSchema>;
  /** The output a called script's non-record return lands in. */
  whole?: string;
  /** A registry entry's name. */
  ref?: string;
  /** A prompt import's template. */
  template?: string;
  /** A data import's value. */
  data?: JsonValue;
}

/** What kind of state a call becomes (SCRIPTS.md §7). */
type CallKind = "prompt" | "script" | "mount" | "map";

/** One non-deterministic call site — a cut, in `"calls"` mode. */
interface CallSite {
  id: number;
  kind: CallKind;
  node: TS.Node;
  label: string;
  /** The hoisted temporary the result lands in. */
  target: string;
  /** The `_call` value: the call's arguments, evaluated at the end of the state that makes it. */
  call: TS.Expression;
  resultSchema?: JsonSchema;
  /** `prompt`: the prompt operation's fields, written as a state would write them. */
  op?: Record<string, unknown>;
  /** `prompt`: the result is `{ value }`, a non-object `T` wrapped for the wire. */
  unwrap?: boolean;
  /** The script is handed `{ value, session }` — `llm({ withSession: true })` (SCRIPTS.md §9) — and a `catch` the failed call's position. */
  withSession?: boolean;
  /**
   * The call state's KEY, when it is not `call_<id>`: an `input()` is `input` (then `input_2`, …, in the
   * order they are written) so that the same wait has the same state in every version of the script —
   * adding a call elsewhere renumbers the others, and a running program switches to a newer version at
   * a state the two versions share (SCRIPTS.md §17.1). A call with a `label` of its own is keyed by it
   * ({@link CallSite.named}), once the whole script is known.
   */
  key?: string;
  /** What the call's own `label` says it is called — what its state's key is made from (SCRIPTS.md §7). */
  named?: string;
  /** `script`: the call, as code over `$v._call`. */
  script?: string;
  /**
   * Values the call reads as TYPED variables of their own, by what reads them: a called state's inputs
   * by name, a computed option of a prompt operation by field. Typed where they are made, so the wire
   * into a typed slot checks.
   */
  inputVars?: Record<string, string>;
  /** `mount`: the called state. */
  stateId?: string;
  inputNames?: string[];
  argsInput?: boolean;
  whole?: string;
  /** `map`: the element machine, and whether a failed element reads as `null` (Claude's `parallel`). */
  element?: number;
  failureValue?: boolean;
  /** The `try` the call sits in, when it does. */
  handler?: Handler;
  /**
   * How the call is drawn — `renderUI`'s config, the scopes around the call merged, nearest winning.
   * Written on the call's state as `present`; nothing in the engine reads it.
   */
  present?: Record<string, JsonValue>;
}

/**
 * Merge `renderUI` configs, outer first: a field the inner one names wins, and `renderers` add up —
 * the inner scope's entries after the outer's, so a registry built from them lets the inner win.
 */
function mergePresent(outer: Record<string, JsonValue>, inner: Record<string, JsonValue>): Record<string, JsonValue> {
  const merged: Record<string, JsonValue> = { ...outer, ...inner };
  const renderers = [...((outer["renderers"] as JsonValue[] | undefined) ?? []), ...((inner["renderers"] as JsonValue[] | undefined) ?? [])];
  if (renderers.length > 0) merged["renderers"] = renderers;
  return merged;
}

/** A lowered `try`: its catch block, and the variable its `catch (e)` binds. */
interface Handler {
  id: number;
  block: number;
  param?: string;
  /** The way into a `finally`: what it catches is thrown again after, so it keeps where it was thrown. */
  rethrows?: boolean;
}

/**
 * A `try … finally` being lowered (SCRIPTS.md §7). Every way out of the `try` and its `catch` — running
 * off the end, a throw, a `return`, a `break` or `continue` out of it — enters ONE copy of the
 * `finally` through a block of its own, which records which way it was; the `finally` ends by going on
 * that way. Which way, and with what, are variables like any other: they outlive a cut inside it.
 */
interface FinallyFrame {
  /** The jump targets, and the `try`s, around it: a jump to one of those leaves through the `finally`. */
  loopDepth: number;
  handlerDepth: number;
  line: number;
  /** The variable a `return`'s value waits in. */
  value: string;
  returns?: number;
  jumps: Array<{ block: number; target: number; loop: number }>;
}

/** A fan-out's element — the machine one item runs — or a `.tsx` script's HANDLER (SCRIPTS.md §19). */
interface ElementSpec {
  id: number;
  node: TS.Node;
  /** Its parameters, by where each is fed from. */
  params: Array<{ name: string; from: "item" | "index" }>;
  statements: TS.Statement[];
  entry?: number;
  site?: number;
  /**
   * A handler a drawn element names: a machine of its own, entered by a rule on the script's root
   * when the component calls it — `on_user_event('ui.handler', { handler: id })`.
   */
  handler?: { id: string };
}

/** One `renderUI(<…/>)`: the element's function (`$element_<id>`), and what it closes over that is no variable. */
interface UiDraw {
  id: string;
  /** The element expression, rewritten: variables read off `$scope`, the rest off `$c`. */
  node: TS.Expression;
  captured: string[];
  config?: Record<string, JsonValue>;
}

/** What a window provides a `.tsx` script's components, and nothing in the engine does. */
const UI_SPECIFIERS: ReadonlySet<string> = new Set(["react", "react/jsx-runtime", "react-native", "react-dom"]);

/** The registered function a `.tsx` script asks a component with: `get_ui_submit_value(<Ask … />)` (hw-ui). */
const UI_QUESTION = "get_ui_submit_value";

/** The hooks an element expression or a component may not call: each is the run's, in the engine. */
const ENGINE_HOOKS: ReadonlySet<string> = new Set(["llm", "agent", "input", "sleep", "now", "random", "interruptSignal", "workflow", "renderUI", "untilClosed", "call", "recorded", "phase", "log", "parallel", "pipeline"]);

type Terminator =
  | { kind: "goto"; to: number }
  | { kind: "branch"; cond: TS.Expression; then: number; else: number }
  | { kind: "phase"; phase: string; to: number }
  | { kind: "call"; site: number; to: number }
  | { kind: "return"; value: TS.Expression | undefined; fallthrough: boolean };

interface Block {
  id: number;
  /** Which machine's code this is: 0 the script, `k` element `k`. */
  machine: number;
  /** Rewritten statements, in order, each with the script line it came from. */
  code: Array<{ statement: TS.Statement; line: number }>;
  term?: Terminator;
  /** Jumps a rewritten `break`/`continue` inside `code` makes — edges the terminator does not show. */
  jumps: number[];
  /** The `try` this block's code runs in, when a lowered one. */
  handler?: Handler;
  /** Hoisted variables this block reads before it writes them — its upward-exposed uses. */
  uses: Set<string>;
  /** Hoisted variables this block assigns outright. */
  defs: Set<string>;
  /** Its code holds a `return` of its own — an exit no terminator shows, so its branches cannot be lifted. */
  returns?: boolean;
  line: number;
}

interface LoweredLoop {
  breakTo: number;
  /** `-1` for a `switch` or a labeled block: `continue` passes through it. */
  continueTo: number;
  labels: readonly string[];
}

interface Hoisted {
  /** The unique name it is known by in every segment — and, when it lives across a cut, its name in the scope. */
  name: string;
  schema?: JsonSchema;
  /** Why the variable has no wire form, when it has none — it cannot be an output a lifted rule reads. */
  unrepresentable?: string;
  /**
   * Why its TypeScript type has no HEAP form (SPEC §4.8) — a closure, a class instance, a pending
   * promise — when it has none: an error only if it lives across a cut, where a scope must hold it.
   */
  noHeapForm?: string;
  /** A `catch` clause's binding: what it holds is an `Error`, which no scope can hold. */
  catchParam?: boolean;
  /** The input a root or element PARAMETER is fed from, when it is one — what its declaration's initial value reads. */
  input?: string;
  /** The machine the script DECLARES it in — absent for the compiler's own temporaries, which belong where they are used. */
  machine?: number;
}

/** How a `finally` was entered, when its `try` did not simply end: and a jump's, counting up. */
const THROWN = 1;
const RETURNED = 2;
const JUMPED = 3;

/** Names that are the continuation's, never a variable's. */
const CONTROL_NAMES: ReadonlySet<string> = new Set([...Object.values(SCRIPT_CONTROL), "_call", "_result", "_error", "_error_session", "_items", "_args", "_bound"]);

/** What a handler's state is handed: the component's arguments, and what the handler closed over (SCRIPTS.md §19). */
const ARGS_INPUT = "_args";
const BOUND_INPUT = "_bound";

/** A fan-out's items as a state hands them on — what the element mount's `each` wire reads, and it reads a list. */
const ITEMS_OUTPUT = "_items";
const ITEMS_SCHEMA = { type: "array", items: {} } as unknown as JsonSchema;

/** The `_call`/`_result`/`_error` a state receives besides its variables. */
const CALL_INPUT = "_call";
const RESULT_INPUT = "_result";
const ERROR_INPUT = "_error";
/**
 * Where a failed `llm({ withSession: true })` call's conversation ended (SCRIPTS.md §9): the position
 * its record was written at, read where a successful call's is (`usage.sessionRef`) — so a `catch` can
 * go on AFTER what the failed call said, rather than over it.
 */
const ERROR_SESSION_INPUT = "_error_session";

class Compiler {
  readonly ts: typeof TS;
  private readonly file: string;
  private readonly source: string;
  sf!: TS.SourceFile;
  checker!: TS.TypeChecker;
  private program!: TS.Program;
  private readonly warnings: string[] = [];
  mode: ScriptMode = "calls";
  /** The `renderUI` scopes being lowered, outermost first — every call site made inside takes them. */
  private presentScopes: Array<Record<string, JsonValue>> = [];
  /** Their `interrupt` signals, outermost first — the one field a config may compute (decision 0033 §6). */
  private interruptScopes: TS.Expression[] = [];

  /**
   * Hoisted variables by symbol and the MACHINE that declares them, and by the unique name each is
   * known by. One symbol may be declared in several machines — a helper inlined in the script's body
   * and in a fan-out's element — and each gets a variable of its own, so elements running side by
   * side never share a helper's locals.
   */
  private readonly hoistedBy = new Map<TS.Symbol, Map<number, Hoisted>>();
  readonly hoistedByName = new Map<string, Hoisted>();
  /** Which machine each element's machine is made in — `k + 1`'s parent, by machine. */
  readonly machineParent = new Map<number, number>();
  private synthetic = 0;
  /** Helpers — function declarations and static constants — re-declared at the top of every segment. */
  private readonly helpers: TS.Statement[] = [];
  private readonly helperDeclarations = new Set<TS.VariableDeclaration>();
  private readonly helperRefs = new Set<string>();

  readonly blocks: Block[] = [];
  private cur!: Block;
  /** The machine being lowered — 0 the script, `k + 1` element `k` — whose variables a name resolves to. */
  machine = 0;
  private loops: LoweredLoop[] = [];
  private handlers: Handler[] = [];
  private finallies: FinallyFrame[] = [];
  private handlerCount = 0;
  private pendingLabels: string[] = [];

  /** Body mode: what the fallthrough returns — named exports, or the default export's variable. */
  private readonly exportNames: string[] = [];
  private wholeReturn = false;
  private defaultExport: string | undefined;
  private sawReturn = false;
  private bodyMode = false;
  /** The workflow root the script's own id hangs off — where a called state's id is read from. */
  private readonly root: string;

  /** What each imported local name is (SCRIPTS.md §10). */
  private readonly imported = new Map<string, ImportedName>();
  /** The import declarations a segment re-emits: code, and code imported `as: "operation"`. */
  private readonly codeImports: TS.ImportDeclaration[] = [];

  /** Every call site, by id; and the statement that marks each in the rewritten body. */
  readonly sites: CallSite[] = [];
  private readonly markers = new Map<TS.Statement, CallSite>();
  readonly elements: ElementSpec[] = [];
  /** Helpers being inlined, so a recursive one is refused rather than expanded forever. */
  private readonly inlining: TS.Node[] = [];
  /** The type arguments of the helper being inlined, by type parameter — `llm<T>` inside it. */
  private readonly substitutions: Array<Map<TS.Symbol, TS.Type>> = [];
  /** Memo: whether a helper (transitively) makes a call. */
  private readonly helperCuts = new Map<TS.Node, boolean>();
  /**
   * The states a `"phases"`/`"state"` script calls from its code — imported, or named in `workflow()` —
   * by the key each is mounted under on the root, so the bundle holds them (SCRIPTS.md §10).
   */
  readonly coarseCalls = new Map<string, string>();
  /** Generic helpers whose `llm<T>` needs the caller's `T` (phases/state modes), by declaration. */
  private readonly schemaParams = new Map<TS.Node, string[]>();

  // --- `.tsx` scripts (SCRIPTS.md §19) ---
  /** The script is a `.tsx` file: its JSX is elements the run draws, its components the run's UI functions. */
  private tsx = false;
  /** The script's function, when it has one — where `renderUI(<…/>)` must stand. */
  private entryFn: TS.FunctionLikeDeclaration | undefined;
  /** The components the script declares, by name — and the statements declaring them. */
  readonly components = new Map<string, TS.FunctionLikeDeclaration>();
  private readonly componentStatements = new Set<TS.Statement>();
  /** Imports only a window provides — `react`, or names used only as JSX tags — by local name. */
  private readonly uiImports = new Map<string, TS.ImportDeclaration>();
  /** Every `renderUI(<…/>)`, by its call, in the order they were compiled. */
  private readonly draws = new Map<TS.Node, UiDraw>();
  /** Hoisted variables an element or a handler reads or writes — kept in the scope, whatever their liveness. */
  readonly uiScoped = new Set<string>();
  /** Handlers, by the function they are (an inline one, or a declaration named by several props). */
  private readonly handlerIds = new Map<TS.Node, { id: string; bound: Array<{ name: string; captured: boolean }> }>();
  /** The components' module and props, for the window. */
  ui: ScriptUiDecl | undefined;

  constructor(
    private readonly context: SignatureContext,
    private readonly options: CompileScriptOptions,
  ) {
    this.ts = context.ts;
    this.file = options.file;
    const source = options.source ?? options.vfs.read(options.file);
    if (source === undefined) throw new ScriptCompileError("could not be read", options.file);
    this.source = source;
    const posix = options.file.replace(/\\/g, "/");
    const stem = posix.replace(/\.[^./]+$/, "");
    this.root = stem.endsWith(`/${options.stateId}`) ? stem.slice(0, stem.length - options.stateId.length - 1) : dirOf(posix);
  }

  compile(): CompiledScript {
    const { ts } = this;
    this.tsx = this.file.toLowerCase().endsWith(".tsx");
    this.program = createScriptProgram(this.context, this.file, {
      vfs: this.options.vfs,
      requirePath: this.options.requirePath,
      ...(this.options.roots !== undefined ? { roots: this.options.roots } : {}),
      sources: { [this.file]: this.source },
      // A Claude script is plain JavaScript; its types are inferred, never checked (SCRIPTS.md §13).
      compilerOptions: { allowJs: true, checkJs: false, ...(this.tsx ? { jsx: ts.JsxEmit.Preserve } : {}), ...this.options.compilerOptions },
    });
    this.checker = this.program.getTypeChecker();
    const sf = this.program.getSourceFile(this.file);
    if (sf === undefined) throw new ScriptCompileError("could not be read for compiling", this.file);
    this.sf = sf;

    const statements = [...sf.statements];
    const rest = statements.filter((s) => !ts.isImportDeclaration(s));

    // `meta`, when there is one, comes first — Claude's rule, and what makes a script recognizable
    // without running anything. Types have no run-time effect, so they may sit above it too.
    let meta: ScriptMeta = {};
    const metaIndex = rest.findIndex((s) => metaDeclaration(ts, s) !== undefined);
    if (metaIndex >= 0 && rest.slice(0, metaIndex).some((s) => !isTypeOnly(ts, s))) {
      throw this.error(rest[metaIndex]!, "`export const meta` must be the first statement after the imports (and any types)");
    }
    if (metaIndex >= 0) meta = this.readMeta(metaDeclaration(ts, rest[metaIndex]!)!);
    const body = metaIndex >= 0 ? rest.filter((_, i) => i !== metaIndex) : rest;

    this.mode = meta.compile ?? this.options.defaultMode ?? "calls";
    const generated = this.provenance();
    if (this.mode === "function") return { mode: this.mode, meta, documents: {}, warnings: this.warnings, generated, sourceMap: {} };
    // A `.tsx` script's components are found first: an import its components alone use is the window's.
    if (this.tsx) {
      const jsx = this.firstJsx(sf);
      if (jsx !== undefined && this.mode !== "calls") {
        throw this.error(jsx, `a .tsx script draws in "calls" mode only — its handlers are machines, and its elements are drawn where the call is made; remove meta.compile "${this.mode}"`);
      }
      this.findComponents(body);
    }

    for (const s of statements) if (ts.isImportDeclaration(s)) this.classifyImport(s);
    const modules = this.runModules();
    if (modules.length > 0) generated.modules = modules;

    const entry = this.entryFunction(body.filter((s) => !this.componentStatements.has(s)));
    this.entryFn = entry?.fn;
    this.bodyMode = entry === undefined;
    if (this.tsx) {
      this.checkJsx(sf);
      this.ui = this.uiModule(sf);
    }
    const prelude: TS.Statement[] = [];
    let bodyStatements: TS.Statement[];
    let inputs: Record<string, ParameterDecl>;
    let returns: JsonSchema | undefined;
    if (entry !== undefined) {
      for (const s of body) if (s !== entry.statement && !this.componentStatements.has(s)) prelude.push(s);
      const signature = this.checker.getSignatureFromDeclaration(entry.fn);
      if (signature === undefined) throw this.error(entry.fn, "has no signature the checker can read");
      const read = readSignature(ts, this.checker, sf, signature, this.file);
      this.warnings.push(...read.warnings.filter((w) => !w.includes(": return")));
      inputs = {};
      for (const p of read.parameters) {
        inputs[p.name] = {
          ...(Object.keys(p.schema).length > 0 ? { schema: p.schema } : {}),
          ...(p.optional ? { optional: true } : {}),
          ...(p.default !== undefined ? { default: p.default } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
        };
      }
      entry.fn.parameters.forEach((param, i) => {
        const symbol = this.checker.getSymbolAtLocation(param.name);
        const input = read.parameters[i]?.name;
        if (symbol !== undefined) {
          const hoisted = this.hoist(symbol, param.name);
          if (input !== undefined) hoisted.input = input;
        }
      });
      returns = read.returns;
      bodyStatements = [...this.entryBody(entry.fn)];
    } else {
      // The body is the function: its one input is Claude's `args` (SCRIPTS.md §5).
      for (const s of body) if (isTypeOnly(ts, s)) prelude.push(s);
      bodyStatements = body.filter((s) => !isTypeOnly(ts, s) && !this.componentStatements.has(s));
      inputs = { args: { optional: true, description: "What the caller passed — Claude's `args`." } };
      const argsSymbol = this.globalSymbol("args");
      if (argsSymbol !== undefined) this.hoistNamed(argsSymbol, "args", undefined).input = "args";
    }

    this.checkPhaseCalls([...bodyStatements, ...prelude], entry?.fn);
    if (this.mode !== "calls") this.findSchemaParams([...bodyStatements, ...prelude]);

    // In "calls" mode every call becomes a statement of its own, and every fan-out an element.
    if (this.mode === "calls") bodyStatements = this.anfList(bodyStatements);

    // Every hoisted variable is decided BEFORE anything is rewritten, so a helper declared above a
    // variable it reads still reads it through `$v`.
    for (const s of bodyStatements) this.collectHoisting(s);

    // Lower the body into blocks — machine 0 — and then each element, which the body may have queued.
    this.machine = 0;
    this.cur = this.newBlock(lineOf(this.sf, bodyStatements[0] ?? sf));
    this.lowerList(bodyStatements);
    this.end({ kind: "return", value: undefined, fallthrough: true });
    for (let i = 0; i < this.elements.length; i++) this.lowerElement(this.elements[i]!);

    if (this.bodyMode && this.sawReturn && (this.exportNames.length > 0 || this.defaultExport !== undefined)) {
      throw new ScriptCompileError("a script returns a value OR exports its outputs — it does both", this.file);
    }
    // A body's return is its exports: the record they make, typed by the variables they are.
    if (this.bodyMode && this.exportNames.length > 0) {
      const properties: Record<string, JsonValue> = {};
      for (const name of this.exportNames) properties[name] = (this.hoistedByName.get(name)?.schema ?? {}) as JsonValue;
      returns = { type: "object", properties } as unknown as JsonSchema;
    }

    const built = new MachineBuilder(this, {
      stateId: this.options.stateId,
      meta,
      inputs,
      returns,
      generated,
      prelude,
      imports: this.codeImports,
      rootOutputs: (spelling, optional) => this.rootOutputs(returns, spelling, optional),
    }).build();
    this.checkUnusedPhaseDescriptions(meta, built.phases);
    return { mode: this.mode, meta, documents: built.documents, warnings: this.warnings, generated, sourceMap: built.sourceMap, ...(this.ui !== undefined ? { ui: this.ui } : {}) };
  }

  // --- imports -------------------------------------------------------------------------------------

  /**
   * What an import binds (SCRIPTS.md §10), decided by what it resolves to: a STATE (a `.json`/`.yaml`
   * document, or a script with a `meta`), a PROMPT (`.md`), a REGISTRY entry (`$REGISTRY`), DATA
   * (`with { type: "json" }`), code imported `with { as: "operation" }`, or plain CODE.
   */
  private classifyImport(declaration: TS.ImportDeclaration): void {
    const { ts } = this;
    const clause = declaration.importClause;
    if (!ts.isStringLiteral(declaration.moduleSpecifier)) return;
    const specifier = declaration.moduleSpecifier.text;
    if (clause === undefined || clause.isTypeOnly || specifier === HOOK_MODULE) {
      if (clause !== undefined && !clause.isTypeOnly) this.codeImports.push(declaration);
      return;
    }
    const attributes = importAttributes(ts, declaration);
    const locals = importedLocals(ts, clause);
    // The registry first: a registered function a `.tsx` script only calls from a component is still
    // the run's (and refused there), never a component the window provides.
    if (specifier === "$REGISTRY") {
      for (const { local, imported } of locals) this.imported.set(local, { kind: "registry", declaration, ref: imported ?? local });
      return;
    }
    if (this.tsx && this.isUiImport(declaration, specifier)) {
      for (const local of this.importBindings(clause)) this.uiImports.set(local, declaration);
      return;
    }
    if (attributes.type === "json") {
      const file = this.relative(specifier);
      const text = file !== undefined ? this.options.vfs.read(file) : undefined;
      if (text === undefined) throw this.error(declaration, `'${specifier}' could not be read`);
      if (clause.name === undefined) throw this.error(declaration, "a JSON import binds its value as a default import");
      this.imported.set(clause.name.text, { kind: "data", declaration, data: JSON.parse(text) as JsonValue });
      return;
    }
    if (specifier.toLowerCase().endsWith(".md")) {
      const file = this.relative(specifier);
      const text = file !== undefined ? this.options.vfs.read(file) : undefined;
      if (text === undefined) throw this.error(declaration, `'${specifier}' could not be read`);
      if (clause.name === undefined) throw this.error(declaration, "a prompt import binds its template as a default import");
      this.imported.set(clause.name.text, { kind: "prompt", declaration, template: text });
      return;
    }
    const state = this.stateFileOf(specifier);
    if (state !== undefined) {
      if (clause.namedBindings !== undefined || clause.name === undefined) {
        throw this.error(declaration, `'${specifier}' is a state: import it as a default — \`import name from "${specifier}"\` — which binds a function that runs it`);
      }
      const stateId = this.stateIdOfFile(state, declaration);
      this.imported.set(clause.name.text, { kind: "state", declaration, stateId, ...this.calledShape(state) });
      this.coarseCalls.set(sanitizeKey(clause.name.text), stateId);
      return;
    }
    if (attributes.as === "operation") {
      for (const { local } of locals) this.imported.set(local, { kind: "operation", declaration });
      this.codeImports.push(declaration);
      return;
    }
    this.codeImports.push(declaration);
  }

  private relative(specifier: string): string | undefined {
    if (specifier.startsWith(".")) return normalizePath(`${dirOf(this.file.replace(/\\/g, "/"))}/${specifier}`);
    if (specifier.startsWith("/")) return specifier;
    return resolveSpecifier(specifier, dirOf(this.file.replace(/\\/g, "/")), this.options);
  }

  /** The state file a specifier names, if it names one. */
  private stateFileOf(specifier: string): string | undefined {
    const options = this.options;
    const base = specifier.startsWith(".") ? normalizePath(`${dirOf(this.file.replace(/\\/g, "/"))}/${specifier}`) : undefined;
    if (base !== undefined) {
      for (const ext of DATA_EXTENSIONS) if (options.vfs.read(`${base}.${ext}`) !== undefined) return `${base}.${ext}`;
      if (/\.(json|ya?ml)$/i.test(base) && options.vfs.read(base) !== undefined) return base;
    }
    const module = resolveSpecifier(specifier, dirOf(this.file.replace(/\\/g, "/")), options);
    if (module === undefined || module === this.file) return undefined;
    const text = options.vfs.read(module);
    if (text === undefined || !hasScriptMeta(this.ts, module, text)) return undefined;
    // A script that declares itself a library is code, not a state.
    return /compile\s*:\s*["']function["']/.test(text) ? undefined : module;
  }

  /** What a called state takes and gives back — its input names, and where a script's whole return is. */
  private calledShape(file: string): Pick<ImportedName, "inputNames" | "argsInput" | "whole" | "inputSchemas" | "positional"> {
    const text = this.options.vfs.read(file) ?? "";
    if (/\.(json|ya?ml)$/i.test(file)) {
      const doc = parseReferencedFile(file, text) as { inputs?: Record<string, { schema?: JsonSchema }> } | undefined;
      const names = Object.keys(doc?.inputs ?? {});
      const inputSchemas: Record<string, JsonSchema> = {};
      for (const name of names) {
        const schema = doc!.inputs![name]!.schema;
        if (schema !== undefined) inputSchemas[name] = schema;
      }
      return { inputNames: names, inputSchemas };
    }
    // A script: its exported function's parameters, or Claude's `args`. One this script imports is in
    // its program; one it only NAMES — `workflow("helper", …)` — is read in a program of its own, so its
    // signature is the one it declares rather than an `args` it never took.
    let sf = this.program.getSourceFile(file);
    let checker = this.checker;
    if (sf === undefined && /\.(ts|js)$/i.test(file)) {
      const own = createScriptProgram(this.context, file, {
        vfs: this.options.vfs,
        requirePath: this.options.requirePath,
        ...(this.options.roots !== undefined ? { roots: this.options.roots } : {}),
        compilerOptions: { allowJs: true, checkJs: false, ...this.options.compilerOptions },
      });
      sf = own.getSourceFile(file);
      checker = own.getTypeChecker();
    }
    const moduleSymbol = sf !== undefined ? checker.getSymbolAtLocation(sf) : undefined;
    const exported = moduleSymbol !== undefined ? checker.getExportsOfModule(moduleSymbol) : [];
    const fn = exported.find((e) => e.getName() === "default") ?? exported.find((e) => e.getName() !== "meta");
    const type = fn !== undefined && sf !== undefined ? checker.getTypeOfSymbolAtLocation(fn, sf) : undefined;
    const signature = type?.getCallSignatures()[0];
    if (signature === undefined) return { inputNames: ["args"], argsInput: true, whole: "result" };
    const returned = awaited(this.ts, checker, signature.getReturnType());
    const record = (returned.flags & this.ts.TypeFlags.Object) !== 0 && checker.getPropertiesOfType(returned).length > 0 && !checker.isArrayType(returned);
    const inputSchemas: Record<string, JsonSchema> = {};
    try {
      for (const p of readSignature(this.ts, checker, sf!, signature, file).parameters) if (Object.keys(p.schema).length > 0) inputSchemas[p.name] = p.schema;
    } catch {
      /* an unreadable signature types nothing, which the wire then asserts */
    }
    return { inputNames: signature.getParameters().map((p) => p.getName()), inputSchemas, positional: true, ...(record ? {} : { whole: "result" }) };
  }

  private stateIdOfFile(file: string, at: TS.Node): string {
    const id = this.options.stateIdOf?.(file) ?? (file.startsWith(`${this.root}/`) ? file.slice(this.root.length + 1).replace(/\.[^./]+$/, "") : undefined);
    if (id === undefined) throw this.error(at, `'${file}' is not under the workflow root '${this.root}', so it names no state`);
    return id;
  }

  /**
   * The state a `workflow(ref)` names — a LITERAL, since a computed name can be neither mounted nor
   * frozen (SCRIPTS.md §10). A relative ref is read from the script's directory, a bare one from the
   * workflow root; Claude's `{ scriptPath }` is a path.
   */
  workflowTarget(call: TS.CallExpression): { stateId: string } & Pick<ImportedName, "inputNames" | "argsInput" | "whole" | "inputSchemas"> {
    const { ts } = this;
    const arg = call.arguments[0];
    let ref: string | undefined;
    if (arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) ref = arg.text;
    else if (arg !== undefined && ts.isObjectLiteralExpression(arg)) {
      const path = arg.properties.find((p): p is TS.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "scriptPath");
      if (path !== undefined && (ts.isStringLiteral(path.initializer) || ts.isNoSubstitutionTemplateLiteral(path.initializer))) ref = path.initializer.text;
    }
    if (ref === undefined) throw this.error(call, "workflow() names its state with a literal — a computed name can be neither declared nor frozen; import the state instead");
    const clean = ref.replace(/\.(json|ya?ml|ts|js)$/, "");
    const stateId = clean.startsWith(".") ? this.stateIdOfFile(normalizePath(`${dirOf(this.file.replace(/\\/g, "/"))}/${clean}`), call) : clean.replace(/^\/+/, "");
    // Where the file is, when it is under the root: what it takes and gives back.
    let shape: Pick<ImportedName, "inputNames" | "argsInput" | "whole" | "inputSchemas"> = {};
    for (const ext of [...DATA_EXTENSIONS, "ts", "js"]) {
      const file = `${this.root}/${stateId}.${ext}`;
      if (this.options.vfs.read(file) !== undefined) {
        shape = this.calledShape(file);
        break;
      }
    }
    return { stateId, ...shape };
  }

  // --- meta ----------------------------------------------------------------------------------------

  private readMeta(declaration: TS.VariableDeclaration): ScriptMeta {
    if (declaration.initializer === undefined) throw this.error(declaration, "`meta` has no value");
    const value = this.literal(declaration.initializer, "meta");
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw this.error(declaration, "`meta` must be an object literal");
    const meta = value as Record<string, JsonValue>;
    for (const key of Object.keys(meta)) {
      const refused = REFUSED_META[key];
      if (refused !== undefined) throw this.error(declaration, `meta.${key} is not a script property — ${refused}`);
      if (!META_KEYS.has(key)) throw this.error(declaration, `meta.${key} is not a property a script's meta takes (${[...META_KEYS].join(", ")})`);
    }
    if (meta.name !== undefined && meta.label !== undefined) {
      throw this.error(declaration, "meta names both `name` and `label` — they are one field (Claude's spelling and hw's)");
    }
    if (meta.compile !== undefined && !SCRIPT_MODES.includes(meta.compile as ScriptMode)) {
      throw this.error(declaration, `meta.compile is '${String(meta.compile)}' — one of ${SCRIPT_MODES.join(", ")}`);
    }
    return meta as unknown as ScriptMeta;
  }

  /** A PURE LITERAL — Claude's rule for `meta`, and what lets it be read without running anything. */
  private literal(node: TS.Expression, where: string): JsonValue {
    const value = this.staticValue(node, false);
    if (value === undefined) throw this.error(node, `${where} must be a pure literal — no identifiers, calls, spreads or interpolation`);
    return value;
  }

  /**
   * The value an expression has at COMPILE time, when it has one: a literal, or — where `constants` —
   * a `const` whose initializer does, which is how Claude's top-level `FINDINGS` schema reaches a
   * call's output contract. `undefined` when it has none.
   */
  staticValue(node: TS.Expression, constants: boolean, seen: Set<TS.Node> = new Set()): JsonValue | undefined {
    const { ts } = this;
    const e = unwrap(ts, node);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (e.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
    if (ts.isArrayLiteralExpression(e)) {
      const out: JsonValue[] = [];
      for (const x of e.elements) {
        if (ts.isOmittedExpression(x)) return undefined;
        if (ts.isSpreadElement(x)) {
          if (!constants) return undefined;
          const spread = this.staticValue(x.expression, constants, seen);
          if (!Array.isArray(spread)) return undefined;
          out.push(...spread);
          continue;
        }
        const v = this.staticValue(x, constants, seen);
        if (v === undefined) return undefined;
        out.push(v);
      }
      return out;
    }
    if (ts.isObjectLiteralExpression(e)) {
      const out: Record<string, JsonValue> = {};
      for (const member of e.properties) {
        if (ts.isSpreadAssignment(member) && constants) {
          const spread = this.staticValue(member.expression, constants, seen);
          if (spread === null || typeof spread !== "object" || Array.isArray(spread)) return undefined;
          Object.assign(out, spread);
          continue;
        }
        if (ts.isShorthandPropertyAssignment(member) && constants) {
          const v = this.constantOf(member.name, seen);
          if (v === undefined) return undefined;
          out[member.name.text] = v;
          continue;
        }
        if (!ts.isPropertyAssignment(member)) return undefined;
        const name = member.name;
        const key = ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
        if (key === undefined) return undefined;
        const v = this.staticValue(member.initializer, constants, seen);
        if (v === undefined) return undefined;
        out[key] = v;
      }
      return out;
    }
    if (constants && ts.isIdentifier(e)) return this.constantOf(e, seen);
    if (constants && ts.isPropertyAccessExpression(e)) {
      const object = this.staticValue(e.expression, constants, seen);
      return object !== null && typeof object === "object" && !Array.isArray(object) ? (object as Record<string, JsonValue>)[e.name.text] : undefined;
    }
    return undefined;
  }

  private constantOf(identifier: TS.Identifier, seen: Set<TS.Node>): JsonValue | undefined {
    const { ts } = this;
    const imported = this.imported.get(identifier.text);
    if (imported?.kind === "data") return imported.data;
    const symbol = this.checker.getSymbolAtLocation(identifier);
    const declaration = symbol?.valueDeclaration;
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
    if ((declaration.parent.flags & ts.NodeFlags.Const) === 0 || seen.has(declaration)) return undefined;
    seen.add(declaration);
    return this.staticValue(declaration.initializer, true, seen);
  }

  // --- the entry function --------------------------------------------------------------------------

  /** The exported function whose signature is the state's (SCRIPTS.md §5), when there is one. */
  private entryFunction(body: readonly TS.Statement[]): { fn: TS.FunctionLikeDeclaration; statement: TS.Statement } | undefined {
    const { ts } = this;
    const found: Array<{ fn: TS.FunctionLikeDeclaration; statement: TS.Statement; isDefault: boolean }> = [];
    for (const s of body) {
      const exported = hasModifier(ts, s, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(ts, s, ts.SyntaxKind.DefaultKeyword);
      if (ts.isFunctionDeclaration(s) && exported && s.body !== undefined) found.push({ fn: s, statement: s, isDefault });
      else if (ts.isVariableStatement(s) && exported) {
        for (const d of s.declarationList.declarations) {
          const init = d.initializer && unwrap(ts, d.initializer);
          if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) found.push({ fn: init, statement: s, isDefault: false });
        }
      } else if (ts.isExportAssignment(s) && !s.isExportEquals) {
        const init = unwrap(ts, s.expression);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) found.push({ fn: init, statement: s, isDefault: true });
      }
    }
    const byDefault = found.find((f) => f.isDefault);
    if (byDefault !== undefined) return byDefault;
    if (found.length === 1) return found[0];
    if (found.length > 1) {
      throw new ScriptCompileError(
        `exports ${found.length} functions and none is the default — which one is the state? Export it as the default, or set meta.compile to "function" for a library`,
        this.file,
      );
    }
    return undefined;
  }

  private entryBody(fn: TS.FunctionLikeDeclaration): readonly TS.Statement[] {
    const { ts } = this;
    if (fn.body === undefined) throw this.error(fn, "has no body");
    if (ts.isBlock(fn.body)) return fn.body.statements;
    // `async (x) => expr` — the expression is what it returns.
    return [ts.factory.createReturnStatement(fn.body as TS.Expression)];
  }

  // --- hoisting ------------------------------------------------------------------------------------

  /** Hoist a declaration — in the machine being lowered, unless `machine` names another (an element's parameter). */
  hoist(symbol: TS.Symbol, at: TS.Node, machine = this.machine): Hoisted {
    return this.hoistNamed(symbol, symbol.getName(), at, machine);
  }

  private hoistNamed(symbol: TS.Symbol, base: string, at: TS.Node | undefined, machine = this.machine): Hoisted {
    const existing = this.hoistedBy.get(symbol)?.get(machine);
    if (existing !== undefined) return existing;
    // A variable's name is an identifier a scope accepts (SPEC §4.8): `$` and the like become `_`.
    const safe = base.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=[0-9])/, "_") || "_";
    let name = safe;
    for (let n = 1; this.hoistedByName.has(name) || CONTROL_NAMES.has(name); n++) name = `${safe}_${n}`;
    const entry: Hoisted = { name, machine };
    if (at !== undefined) {
      const type =this.checker.getTypeOfSymbolAtLocation(symbol, at);
      try {
        const slot = typeToWireSlot(this.ts, this.checker, type, `variable '${base}'`);
        if (Object.keys(slot.schema).length > 0) entry.schema = slot.schema;
      } catch (e) {
        if (!(e instanceof WireTypeError)) throw e;
        entry.unrepresentable = e.message;
      }
      const problem = this.heapProblem(type);
      if (problem !== undefined) entry.noHeapForm = problem;
    }
    let byMachine = this.hoistedBy.get(symbol);
    if (byMachine === undefined) this.hoistedBy.set(symbol, (byMachine = new Map()));
    byMachine.set(machine, entry);
    this.hoistedByName.set(name, entry);
    return entry;
  }

  /**
   * The variable a symbol names from `machine`: its own declaration there, or the nearest machine
   * enclosing it that declares one — how an element reads what the script around it declared.
   */
  hoistedOf(symbol: TS.Symbol, machine = this.machine): Hoisted | undefined {
    const byMachine = this.hoistedBy.get(symbol);
    if (byMachine === undefined) return undefined;
    for (let at: number | undefined = machine; at !== undefined; at = this.machineParent.get(at)) {
      const found = byMachine.get(at);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** Whether anything hoists the symbol, in any machine. */
  private isHoisted(symbol: TS.Symbol): boolean {
    return this.hoistedBy.has(symbol);
  }

  /**
   * Why a value of this type has no HEAP form (SPEC §4.8), so no scope can hold it across a cut — or
   * `undefined` when it has one: JSON, an object or array (any shape, any sharing), a `Date`, a `Set`
   * or a `Map` of such values. A type the checker cannot see into (`any`, `unknown`, a type parameter)
   * passes: the scope refuses a value with no heap form when it is assigned.
   */
  heapProblem(type: TS.Type, seen: Set<TS.Type> = new Set()): string | undefined {
    const { ts, checker } = this;
    if (seen.has(type)) return undefined;
    seen.add(type);
    const flags = type.flags;
    if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return "a bigint";
    if (flags & (ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol)) return "a symbol";
    if (type.isUnionOrIntersection()) {
      for (const member of type.types) {
        const problem = this.heapProblem(member, seen);
        if (problem !== undefined) return problem;
      }
      return undefined;
    }
    if ((flags & ts.TypeFlags.Object) === 0) return undefined;
    const elements = (): string | undefined => {
      for (const arg of checker.getTypeArguments(type as TS.TypeReference)) {
        const problem = this.heapProblem(arg, seen);
        if (problem !== undefined) return problem;
      }
      return undefined;
    };
    if (checker.isArrayType(type) || checker.isTupleType(type)) return elements();
    const symbol = type.getSymbol();
    const name = symbol?.getName();
    if (name === "Date") return undefined;
    if (name === "Map" || name === "Set" || name === "ReadonlyMap" || name === "ReadonlySet") return elements();
    if (name === "Promise" || name === "PromiseLike") return "a pending promise";
    if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return "a function — a closure";
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Class) !== 0) return `an instance of the class '${name}'`;
    // A built-in that is not a plain object (`Error`, `RegExp`, `Uint8Array`, `WeakMap`, …) is declared
    // as an interface by the standard library, and is a class instance all the same.
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Interface) !== 0 && name !== "Object" && (symbol.declarations ?? []).some((d) => this.program.isSourceFileDefaultLibrary(d.getSourceFile()))) {
      return `an instance of '${name}'`;
    }
    for (const property of checker.getPropertiesOfType(type)) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0];
      const member = declaration !== undefined ? checker.getTypeOfSymbolAtLocation(property, declaration) : checker.getDeclaredTypeOfSymbol(property);
      const problem = this.heapProblem(member, seen);
      if (problem !== undefined) return problem;
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      const problem = this.heapProblem(info.type, seen);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }

  syntheticVar(base: string, schema: JsonSchema | undefined): Hoisted {
    let name = `${base}_${this.synthetic++}`;
    while (this.hoistedByName.has(name)) name = `${base}_${this.synthetic++}`;
    const entry: Hoisted = { name, ...(schema !== undefined && Object.keys(schema).length > 0 ? { schema } : {}) };
    this.hoistedByName.set(name, entry);
    return entry;
  }

  private globalSymbol(name: string): TS.Symbol | undefined {
    const globals = this.program.getSourceFile(HOOK_GLOBALS_PATH);
    if (globals === undefined) return undefined;
    for (const s of globals.statements) {
      if (this.ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) {
          if (this.ts.isIdentifier(d.name) && d.name.text === name) return this.checker.getSymbolAtLocation(d.name);
        }
      }
    }
    return undefined;
  }

  // --- hooks ---------------------------------------------------------------------------------------

  /** Which hook an identifier names, if any — through a global or an import of the hook module. */
  hookOf(node: TS.Identifier): string | undefined {
    let symbol = this.checker.getSymbolAtLocation(node);
    if (symbol === undefined) return undefined;
    if (symbol.flags & this.ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    const declaration = symbol.declarations?.[0];
    const file = declaration?.getSourceFile().fileName;
    if (file !== HOOK_GLOBALS_PATH && file !== HOOK_MODULE_PATH) return undefined;
    const name = symbol.getName();
    return name === "args" ? undefined : name;
  }

  /** A hook named as a GLOBAL (Claude's spelling) — rewritten to the hook module's export. */
  isGlobalHook(n: TS.Identifier): boolean {
    const symbol = this.checker.getSymbolAtLocation(n);
    return symbol !== undefined && (symbol.flags & this.ts.SymbolFlags.Alias) === 0 && symbol.declarations?.[0]?.getSourceFile().fileName === HOOK_GLOBALS_PATH && symbol.getName() !== "args";
  }

  /** What an identifier a script CALLS is, when the script imported it (SCRIPTS.md §10). */
  importedAs(node: TS.Identifier): ImportedName | undefined {
    const imported = this.imported.get(node.text);
    if (imported === undefined) return undefined;
    // Only the import itself — a local of the same name shadows it.
    const symbol = this.checker.getSymbolAtLocation(node);
    return symbol !== undefined && (symbol.flags & this.ts.SymbolFlags.Alias) !== 0 ? imported : undefined;
  }

  // --- write tracking (SPEC §4.8, `scriptWrites.ts`) ------------------------------------------------

  /** The script's own node a printed one was made from — `undefined` for one the compiler made. */
  private sourceOf<N extends TS.Node>(node: N): N | undefined {
    const original = this.ts.getOriginalNode(node) as N;
    if (original.pos < 0 || (original.flags & this.ts.NodeFlags.Synthesized) !== 0) return undefined;
    return original.getSourceFile() === this.sf ? original : undefined;
  }

  /** Whether a declaration is the script's own CODE — a body the compiler compiles — rather than a type. */
  private isOwnImplementation(d: TS.Node): boolean {
    const { ts } = this;
    if (d.getSourceFile() !== this.sf) return false;
    if ((ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isGetAccessor(d) || ts.isSetAccessor(d) || ts.isConstructorDeclaration(d)) && d.body !== undefined) return true;
    if (ts.isFunctionExpression(d) || ts.isArrowFunction(d) || ts.isClassDeclaration(d) || ts.isClassExpression(d)) return true;
    const init = ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d) ? d.initializer : undefined;
    if (init === undefined) return false;
    const value = unwrap(ts, init);
    if (!(ts.isFunctionExpression(value) || ts.isArrowFunction(value) || ts.isClassExpression(value))) return false;
    // A `let` may be assigned another function later; a `const` (or a property) is the one written.
    return !ts.isVariableDeclaration(d) || (d.parent.flags & ts.NodeFlags.Const) !== 0;
  }

  private isDefaultLibrary(d: TS.Node): boolean {
    return this.program.isSourceFileDefaultLibrary(d.getSourceFile());
  }

  private isHookDeclaration(d: TS.Node): boolean {
    const file = d.getSourceFile().fileName;
    return file === HOOK_GLOBALS_PATH || file === HOOK_MODULE_PATH;
  }

  /** What a script's import binds, as far as a call of it goes: hooks or the engine's own (none), or code nobody compiles. */
  private importCallClass(identifier: TS.Identifier, symbol: TS.Symbol): CallClass {
    const imported = this.importedAs(identifier);
    if (imported !== undefined) return imported.kind === "operation" ? { kind: "uncompiled", receiver: false } : { kind: "none" };
    const target = this.checker.getAliasedSymbol(symbol);
    if ((target.declarations ?? []).some((d) => this.isHookDeclaration(d))) return { kind: "none" };
    // A `.tsx` script's window imports are names (`importStubs`), never code that runs here.
    if (this.uiImports.has(identifier.text)) return { kind: "none" };
    return { kind: "uncompiled", receiver: false };
  }

  /**
   * What a printed call is, for write tracking — read off the script's source it came from: code the
   * script declares, a hook, a builtin (and whether it writes its receiver or its first argument), an
   * import nobody compiles, or something the checker cannot tell.
   */
  classifyCall(node: TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression): CallClass {
    const { ts } = this;
    const source = this.sourceOf(node);
    const printed = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
    const callee = source !== undefined ? (ts.isTaggedTemplateExpression(source) ? source.tag : source.expression) : (this.sourceOf(printed) ?? printed);
    if (this.sourceOf(callee) === undefined) {
      // The compiler's own call: a hook (`$rt.…`), or code it wrote around the script's.
      let root: TS.Expression = callee;
      while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
      if (ts.isIdentifier(root) && root.text === "$rt") return { kind: "none" };
      if (ts.isPropertyAccessExpression(callee) && !ts.isPrivateIdentifier(callee.name)) return { kind: "unknown", name: callee.name.text };
      return { kind: "unknown" };
    }
    return this.calleeClass(unwrap(ts, callee), source, ts.isNewExpression(node));
  }

  private calleeClass(callee: TS.Expression, call: TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression | undefined, constructs: boolean): CallClass {
    const { ts, checker } = this;
    if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee) || ts.isClassExpression(callee)) return { kind: "none" };
    if (ts.isIdentifier(callee)) {
      if (this.hookOf(callee) !== undefined) return { kind: "none" };
      const symbol = checker.getSymbolAtLocation(callee);
      if (symbol === undefined) return { kind: "unknown" };
      if (symbol.flags & ts.SymbolFlags.Alias) return this.importCallClass(callee, symbol);
      const declarations = symbol.declarations ?? [];
      if (declarations.some((d) => this.isOwnImplementation(d))) return { kind: "none" };
      if (declarations.length > 0 && declarations.every((d) => this.isDefaultLibrary(d))) {
        // A builtin constructor copies what it is given; a global function is pure, or unknown.
        return constructs || PURE_GLOBAL_FUNCTIONS.has(callee.text) ? { kind: "none" } : { kind: "unknown" };
      }
      // A parameter, a `let`, a value from elsewhere: what it was resolved to is the best the checker knows.
      const declaration = call !== undefined && !ts.isTaggedTemplateExpression(call) ? checker.getResolvedSignature(call)?.declaration : undefined;
      if (declaration !== undefined && this.isOwnImplementation(declaration)) return { kind: "none" };
      return { kind: "unknown" };
    }
    if (ts.isPropertyAccessExpression(callee) && !ts.isPrivateIdentifier(callee.name)) {
      const name = callee.name.text;
      const receiver = unwrap(ts, callee.expression);
      if (ts.isIdentifier(receiver)) {
        const symbol = checker.getSymbolAtLocation(receiver);
        if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
          const of = this.importCallClass(receiver, symbol);
          return of.kind === "none" ? of : { kind: "uncompiled", receiver: false };
        }
        const namespace = GLOBAL_NAMESPACES[receiver.text];
        if (namespace !== undefined && symbol !== undefined && (symbol.declarations ?? []).length > 0 && (symbol.declarations ?? []).every((d) => this.isDefaultLibrary(d))) {
          const of = namespace[name] ?? "none";
          return of === "target" ? { kind: "target" } : of === "uncompiled" ? { kind: "uncompiled", receiver: false } : { kind: "none" };
        }
      }
      // `f.call(…)`, `f.apply(…)`: the function called is the receiver.
      if ((name === "call" || name === "apply") && !constructs) {
        const of = this.calleeClass(receiver, undefined, false);
        return of.kind === "none" ? of : { kind: "uncompiled", receiver: false };
      }
      const member = checker.getSymbolAtLocation(callee.name);
      const declarations = member?.declarations ?? [];
      if (declarations.length === 0) return { kind: "unknown", name };
      if (declarations.some((d) => this.isDefaultLibrary(d))) return constructs ? { kind: "none" } : { kind: "method", name };
      if (declarations.some((d) => this.isHookDeclaration(d))) return { kind: "none" };
      if (declarations.every((d) => d.getSourceFile() === this.sf)) return declarations.some((d) => this.isOwnImplementation(d)) ? { kind: "none" } : { kind: "unknown", name };
      return { kind: "uncompiled", receiver: true };
    }
    if (ts.isElementAccessExpression(callee)) {
      const key = callee.argumentExpression;
      return ts.isStringLiteralLike(key) ? { kind: "unknown", name: key.text } : { kind: "unknown" };
    }
    return { kind: "unknown" };
  }

  /** Whether a printed argument names a function of code nobody compiles — an import's, or a member of one. */
  isUncompiledFunction(arg: TS.Expression): boolean {
    const { ts } = this;
    const source = this.sourceOf(arg);
    if (source === undefined) return false;
    let e = unwrap(ts, source);
    if (ts.isPropertyAccessExpression(e)) e = unwrap(ts, e.expression);
    if (!ts.isIdentifier(e)) return false;
    const symbol = this.checker.getSymbolAtLocation(e);
    return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 && this.importCallClass(e, symbol).kind === "uncompiled";
  }

  private isPhaseCall(node: TS.Node): node is TS.CallExpression {
    return this.ts.isCallExpression(node) && this.ts.isIdentifier(node.expression) && this.hookOf(node.expression) === "phase";
  }

  /** `phase("X");` or `await phase("X");` as a statement of its own — the one spelling a cut takes. */
  private phaseStatement(s: TS.Statement): string | undefined {
    const { ts } = this;
    if (!ts.isExpressionStatement(s)) return undefined;
    let e = s.expression;
    if (ts.isAwaitExpression(e)) e = e.expression;
    if (!this.isPhaseCall(e)) return undefined;
    // In "state" mode a phase is Claude's display group, and its title may be anything.
    if (this.mode === "state") return "";
    const arg = e.arguments[0];
    if (arg === undefined || !(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) || e.arguments.length !== 1) {
      throw this.error(e, "phase() takes one string literal — a phase is a state, and a computed name has no state to be");
    }
    if (arg.text.length === 0) throw this.error(e, "phase(\"\") names no phase");
    return arg.text;
  }

  /**
   * Every `phase()` call must be one the compiler can cut at — a statement of its own, in the entry
   * function (or the script body), outside every callback (SCRIPTS.md §6.1). In `"state"` mode a phase
   * is Claude's display group and may be called from anywhere.
   */
  private checkPhaseCalls(statements: readonly TS.Statement[], entry: TS.FunctionLikeDeclaration | undefined): void {
    if (this.mode === "state") return;
    const { ts } = this;
    const visit = (node: TS.Node, insideFunction: boolean): void => {
      if (this.isPhaseCall(node)) {
        if (insideFunction) {
          throw this.error(node, "phase() inside a function or a callback — only the script's own control flow can move to another phase (a `parallel` thunk or a `pipeline` stage cannot); use `{ phase }` on the call to group it instead");
        }
        const parent = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
        if (!ts.isExpressionStatement(parent)) throw this.error(node, "phase() must be a statement of its own: `phase(\"X\");`");
      }
      const boundary = isFunctionBoundary(ts, node) && node !== entry;
      ts.forEachChild(node, (child) => visit(child, insideFunction || boundary));
    };
    for (const s of statements) visit(s, false);
  }

  // --- calls: what is one --------------------------------------------------------------------------

  /** A helper's declaration, when an identifier a script calls is a script-local function. */
  private helperOf(callee: TS.Expression): TS.FunctionLikeDeclaration | undefined {
    const { ts } = this;
    const e = unwrap(ts, callee);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
    // `renderUI(fn, { … })` is `fn`, drawn as the config says (decision 0033 §4).
    const presented = this.renderUIOf(e);
    if (presented !== undefined) return presented.target !== undefined ? this.helperOf(presented.target) : undefined;
    if (!ts.isIdentifier(e)) return undefined;
    const symbol = this.checker.getSymbolAtLocation(e);
    const declaration = symbol?.valueDeclaration;
    if (declaration === undefined || declaration.getSourceFile() !== this.sf) return undefined;
    if (ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
      const init = unwrap(ts, declaration.initializer);
      if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) return init;
      if (this.renderUIOf(init) !== undefined && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) return this.helperOf(init);
    }
    return undefined;
  }

  // --- renderUI (decision 0033 §4) -----------------------------------------------------------------

  /**
   * `renderUI(target, config)`: what it describes and the config, read at compile time — every field a
   * literal but `interrupt`, the `interruptSignal()` id the calls inside are registered under, which is
   * a value of the run's and so may be any expression.
   */
  private renderUIOf(node: TS.Node): { target: TS.Expression | undefined; config: Record<string, JsonValue>; interrupt?: TS.Expression } | undefined {
    const { ts } = this;
    const e = ts.isExpression(node) ? unwrap(ts, node) : node;
    if (!ts.isCallExpression(e)) return undefined;
    const callee = unwrap(ts, e.expression);
    if (!ts.isIdentifier(callee) || this.hookOf(callee) !== "renderUI") return undefined;
    const [target, written] = e.arguments;
    const refuse = (at: TS.Node): never => {
      throw this.error(at, "renderUI's config must be an object the compiler can read — a literal, or a constant (only `interrupt` may be computed)");
    };
    const bare = written !== undefined ? unwrap(ts, written) : undefined;
    if (bare !== undefined && ts.isObjectLiteralExpression(bare)) {
      const named = (p: TS.ObjectLiteralElementLike): string | undefined =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
      const field = bare.properties.find((p) => named(p) === "interrupt");
      if (field !== undefined) {
        const interrupt = ts.isPropertyAssignment(field) ? field.initializer : this.shorthandValue(field as TS.ShorthandPropertyAssignment);
        const config: Record<string, JsonValue> = {};
        for (const p of bare.properties) {
          if (p === field) continue;
          const name = named(p);
          const value = name !== undefined && ts.isPropertyAssignment(p) ? this.staticValue(p.initializer, true) : undefined;
          if (name === undefined || value === undefined) refuse(p);
          config[name!] = value!;
        }
        return { target, config, interrupt };
      }
    }
    const config = written !== undefined ? this.staticValue(written, true) : {};
    if (config === null || config === undefined || typeof config !== "object" || Array.isArray(config)) refuse(written ?? e);
    return { target, config: config as Record<string, JsonValue> };
  }

  /**
   * The config a helper is drawn under, when the callee is `renderUI(fn, …)` or a constant bound to
   * one — the scope every call inlined from it takes.
   */
  private presentOfCallee(callee: TS.Expression): { config: Record<string, JsonValue>; interrupt?: TS.Expression } | undefined {
    const { ts } = this;
    const e = unwrap(ts, callee);
    const direct = this.renderUIOf(e);
    if (direct !== undefined) return direct;
    if (!ts.isIdentifier(e)) return undefined;
    const declaration = this.checker.getSymbolAtLocation(e)?.valueDeclaration;
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
    return this.renderUIOf(declaration.initializer);
  }

  // --- `.tsx` scripts: components, elements, handlers (SCRIPTS.md §19) -----------------------------

  /** The first JSX under a node, if any — a `.tsx` script without any compiles as a `.ts` one. */
  private firstJsx(root: TS.Node): TS.Node | undefined {
    const { ts } = this;
    let found: TS.Node | undefined;
    const visit = (n: TS.Node): void => {
      if (found !== undefined) return;
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
        found = n;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    return found;
  }

  /**
   * The COMPONENTS a `.tsx` script declares: a top-level function — a declaration, or a `const` bound
   * to one — whose name is capitalized and whose body holds JSX. One declared anywhere else is
   * refused: a component is the window's, and only the module's top level is the window's too.
   */
  private findComponents(body: readonly TS.Statement[]): void {
    const { ts } = this;
    const capitalized = (name: string): boolean => /^[A-Z]/.test(name);
    const holdsJsx = (n: TS.Node): boolean => this.firstJsx(n) !== undefined;
    const isAsync = (n: TS.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    for (const s of body) {
      if (ts.isFunctionDeclaration(s) && s.name !== undefined && s.body !== undefined && capitalized(s.name.text) && !isAsync(s) && holdsJsx(s.body)) {
        this.components.set(s.name.text, s);
        this.componentStatements.add(s);
      } else if (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Const) !== 0 && s.declarationList.declarations.length === 1) {
        const d = s.declarationList.declarations[0]!;
        const init = d.initializer !== undefined ? unwrap(ts, d.initializer) : undefined;
        if (ts.isIdentifier(d.name) && capitalized(d.name.text) && init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && !isAsync(init) && holdsJsx(init.body)) {
          this.components.set(d.name.text, init);
          this.componentStatements.add(s);
        }
      }
    }
    // A component declared inside the script's code is refused, rather than drawn as code it closes over.
    const visit = (n: TS.Node, depth: number): void => {
      if (depth > 0 && (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n))) {
        const name = n.name !== undefined && ts.isIdentifier(n.name) ? n.name.text : undefined;
        const fn = ts.isFunctionDeclaration(n) ? n : n.initializer !== undefined ? unwrap(ts, n.initializer) : undefined;
        if (name !== undefined && capitalized(name) && fn !== undefined && (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.body !== undefined && holdsJsx(fn.body)) {
          throw this.error(n, `the component '${name}' is declared inside the script's code — declare it at the top level of the file: a component runs in the window, and closes over nothing of the run`);
        }
      }
      ts.forEachChild(n, (c) => visit(c, depth + (isFunctionBoundary(ts, n) ? 1 : 0)));
    };
    for (const s of body) if (!this.componentStatements.has(s)) visit(s, 0);
  }

  /** Every name an import binds — a namespace import's too. */
  private importBindings(clause: TS.ImportClause): string[] {
    const { ts } = this;
    const names = importedLocals(ts, clause).map((l) => l.local);
    if (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text);
    return names;
  }

  /**
   * Whether an import is the WINDOW's (SCRIPTS.md §19): from what only a window provides (`react`,
   * `react-native`), or binding names the script uses only as JSX tags, in its components and in types
   * — a component the app registered. Such an import never runs in the engine; a use of one there is
   * refused, naming it.
   */
  private isUiImport(declaration: TS.ImportDeclaration, specifier: string): boolean {
    const { ts } = this;
    const clause = declaration.importClause!;
    const names = new Set(this.importBindings(clause));
    if (names.size === 0) return false;
    const engineUse = (): TS.Identifier | undefined => {
      let found: TS.Identifier | undefined;
      const visit = (n: TS.Node): void => {
        if (found !== undefined || n === declaration) return;
        if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
        if (this.componentStatements.has(n as TS.Statement)) return;
        if (ts.isIdentifier(n) && names.has(n.text) && !this.isJsxTagName(n)) {
          const symbol = this.checker.getSymbolAtLocation(n);
          const declared = symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? symbol.declarations?.[0] : undefined;
          if (declared !== undefined && isWithin(declared, declaration)) found = n;
        }
        ts.forEachChild(n, visit);
      };
      visit(this.sf);
      return found;
    };
    if (UI_SPECIFIERS.has(specifier)) {
      const used = engineUse();
      if (used !== undefined) throw this.error(used, `'${used.text}' is imported from '${specifier}', which only a window provides — use it in a component, or as a JSX tag; nothing of it runs in the engine`);
      return true;
    }
    // A relative import is the script's own code, or a state; only a package can be the app's components.
    if (specifier.startsWith(".") || specifier.startsWith("/") || specifier === HOOK_MODULE) return false;
    if (this.relative(specifier) !== undefined) return false;
    return engineUse() === undefined;
  }

  /** Whether an identifier is (part of) a JSX tag's name — what a component is drawn by. */
  isJsxTagName(n: TS.Identifier): boolean {
    const { ts } = this;
    let at: TS.Node = n;
    while (at.parent !== undefined && ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at) at = at.parent;
    const parent = at.parent;
    return parent !== undefined && (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) && parent.tagName === at;
  }

  /**
   * Where JSX may stand in a `.tsx` script, and what it may do (SCRIPTS.md §19): in a component — the
   * window's code — or as `renderUI`'s element, which is evaluated again whenever a variable it reads
   * changes, so it makes no call: no `llm()`, no `now()`, nothing that would answer differently the
   * second time. A component makes none either, and reads nothing of the run but its props.
   */
  private checkJsx(sf: TS.SourceFile): void {
    const { ts } = this;
    for (const [name, fn] of this.components) {
      const call = this.engineCallIn(fn.body!, true);
      if (call !== undefined) {
        throw this.error(call, `the component '${name}' calls '${call.expression.getText(sf)}' — a component runs in the window and draws its props: it makes no call of the run's (llm, agent, now, random, a registered function…). Make the call in the script, and pass the result`);
      }
      const visit = (n: TS.Node): void => {
        if (ts.isIdentifier(n) && !this.isJsxTagName(n)) {
          const symbol = this.checker.getSymbolAtLocation(n);
          const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
          if (symbol !== undefined && declaration !== undefined && declaration.getSourceFile() === sf && !isWithin(declaration, fn)) {
            if (this.entryFn !== undefined && isWithin(declaration, this.entryFn)) {
              throw this.error(n, `the component '${name}' reads '${n.text}', which the script's code declares — a component reads its props: pass it as one`);
            }
            if ((symbol.flags & ts.SymbolFlags.Alias) !== 0 && !this.uiImports.has(n.text) && !(ts.isImportSpecifier(declaration) && declaration.parent.parent.parent.importClause?.isTypeOnly === true)) {
              throw this.error(n, `the component '${name}' uses '${n.text}', imported as code the engine runs — a component may use only what a window provides (react, react-native) and the file's own top-level code`);
            }
            if (ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) === 0) {
              throw this.error(n, `the component '${name}' reads the variable '${n.text}' — a variable of the run is the script's: pass it as a prop`);
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(fn);
    }
    const visit = (n: TS.Node): void => {
      if (this.componentStatements.has(n as TS.Statement)) return;
      if (ts.isCallExpression(n) && this.isDrawCall(n)) {
        this.checkDrawCall(n);
        return;
      }
      if (ts.isCallExpression(n) && this.isQuestion(n)) {
        this.checkQuestion(n);
        n.arguments.slice(1).forEach(visit);
        visit(n.expression);
        const element = unwrap(ts, n.arguments[0]!);
        // The element's own attribute values may hold JSX (a prop that is an element) and calls: it is
        // an ARGUMENT, evaluated once where the question is asked, and its calls are cut as any are.
        ts.forEachChild(element, (child) => {
          if (ts.isJsxAttributes(child)) ts.forEachChild(child, visit);
        });
        return;
      }
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
        throw this.error(n, "JSX in a script is an element it draws — write it as renderUI's element, `renderUI(<…/>)`, as the question `get_ui_submit_value(<…/>)`, or in a component");
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  /**
   * `get_ui_submit_value(<Ask … />)` — the QUESTION (SCRIPTS.md §19): the registered
   * `get_ui_submit_value`, imported from `$REGISTRY`, asked with an element. A call like any registered
   * one — a cut, journaled — whose element is evaluated ONCE, where it is asked, and handed over as the
   * component's name and its props (the engine unfolds it, `scriptRegistryCall`).
   */
  isQuestion(call: TS.CallExpression): boolean {
    const { ts } = this;
    if (!this.tsx) return false;
    const callee = unwrap(ts, call.expression);
    if (!ts.isIdentifier(callee) || this.importedAs(callee)?.kind !== "registry" || this.importedAs(callee)?.ref !== UI_QUESTION) return false;
    const first = call.arguments[0] !== undefined ? unwrap(ts, call.arguments[0]) : undefined;
    return first !== undefined && (ts.isJsxElement(first) || ts.isJsxSelfClosingElement(first) || ts.isJsxFragment(first));
  }

  /** What a question's element may be: one component, its props, nothing that runs when it answers. */
  private checkQuestion(call: TS.CallExpression): void {
    const { ts } = this;
    if (call.arguments.length > 1) throw this.error(call.arguments[1]!, `${UI_QUESTION}(<…/>) takes the element alone — its props are the element's`);
    const element = unwrap(ts, call.arguments[0]!);
    if (ts.isJsxFragment(element)) throw this.error(element, `a question asks ONE component: ${UI_QUESTION}(<Ask … />), not a fragment`);
    const opening = ts.isJsxElement(element) ? element.openingElement : (element as TS.JsxSelfClosingElement);
    if (ts.isJsxElement(element) && element.children.some((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces))) {
      throw this.error(element, "a question's component is handed its props — pass what it shows as one, not as children");
    }
    for (const attribute of opening.attributes.properties) {
      if (!ts.isJsxAttribute(attribute) || attribute.initializer === undefined || !ts.isJsxExpression(attribute.initializer) || attribute.initializer.expression === undefined) continue;
      const value = unwrap(ts, attribute.initializer.expression);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
        throw this.error(value, "a question's component answers through its onSubmit — it is handed no function; draw it with renderUI(<…/>) to give it handlers");
      }
    }
  }

  /** `renderUI(<…/>)` — a call that DRAWS (SCRIPTS.md §19), not the `renderUI(fn, config)` that describes how calls are drawn. */
  isDrawCall(call: TS.CallExpression): boolean {
    const { ts } = this;
    if (!this.tsx) return false;
    const callee = unwrap(ts, call.expression);
    if (!ts.isIdentifier(callee) || this.hookOf(callee) !== "renderUI") return false;
    const first = call.arguments[0] !== undefined ? unwrap(ts, call.arguments[0]) : undefined;
    return first !== undefined && (ts.isJsxElement(first) || ts.isJsxSelfClosingElement(first) || ts.isJsxFragment(first));
  }

  /** Where a drawing call may stand, and what its element may do. */
  private checkDrawCall(call: TS.CallExpression): void {
    const { ts } = this;
    let fn: TS.Node | undefined = call.parent;
    while (fn !== undefined && !ts.isFunctionLike(fn)) fn = fn.parent;
    if (fn !== this.entryFn) {
      throw this.error(call, "renderUI(<…/>) draws from the script's own code — not inside a helper, a callback or a handler, whose drawing nothing could keep");
    }
    const element = call.arguments[0]!;
    const made = this.engineCallIn(element, false);
    if (made !== undefined) {
      throw this.error(made, `an element is evaluated again whenever a variable it reads changes, so it makes no call — '${made.expression.getText(this.sf)}' would be made again at every redraw. Make the call before renderUI, into a variable, and read that`);
    }
    const visit = (n: TS.Node): void => {
      if (ts.isCallExpression(n) && this.isDrawCall(n)) throw this.error(n, "renderUI(<…/>) inside an element draws nothing — an element is drawn by the renderUI around it");
      ts.forEachChild(n, visit);
    };
    visit(element);
  }

  /**
   * A call of the run's — a cut (`llm`, `now`, a registered function, a helper making one), or a hook
   * the engine answers (`renderUI`, `phase`, `log`, …) — inside a node: what neither an element
   * expression nor a component may make. Into the functions it declares when `intoFunctions`.
   */
  private engineCallIn(node: TS.Node, intoFunctions: boolean): TS.CallExpression | undefined {
    const { ts } = this;
    let found: TS.CallExpression | undefined;
    const visit = (n: TS.Node): void => {
      if (found !== undefined) return;
      if (ts.isCallExpression(n)) {
        const callee = unwrap(ts, n.expression);
        const hook = ts.isIdentifier(callee) ? this.hookOf(callee) : undefined;
        if ((hook !== undefined && ENGINE_HOOKS.has(hook)) || this.isCutCall(n)) {
          found = n;
          return;
        }
      }
      if (!intoFunctions && isFunctionBoundary(ts, n) && n !== node) return;
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  /**
   * The module the window runs a `.tsx` script's components from (SCRIPTS.md §19): what only a window
   * provides, the types, the file's own top-level code the components use — transitively — and the
   * components, each exported by its name. `undefined` when the script declares none.
   */
  private uiModule(sf: TS.SourceFile): ScriptUiDecl | undefined {
    const { ts } = this;
    if (this.components.size === 0) return undefined;
    const needed = new Set<TS.Statement>(this.componentStatements);
    const topLevelOf = (declaration: TS.Node): TS.Statement | undefined => {
      let at: TS.Node = declaration;
      while (at.parent !== undefined && at.parent !== sf) at = at.parent;
      return at.parent === sf ? (at as TS.Statement) : undefined;
    };
    const work = [...needed];
    while (work.length > 0) {
      const s = work.pop()!;
      const visit = (n: TS.Node): void => {
        if (ts.isIdentifier(n)) {
          const symbol = this.checker.getSymbolAtLocation(n);
          const declaration = symbol?.declarations?.[0];
          const top = declaration !== undefined && declaration.getSourceFile() === sf ? topLevelOf(declaration) : undefined;
          if (top !== undefined && !needed.has(top) && !ts.isImportDeclaration(top) && metaDeclaration(ts, top) === undefined && !isTypeOnly(ts, top)) {
            if (this.entryFn !== undefined && isWithin(this.entryFn, top)) throw this.error(n, `a component uses '${n.text}', which is the script's function — a component runs in the window`);
            const call = this.engineCallIn(top, true);
            if (call !== undefined) throw this.error(n, `a component uses '${n.text}', which calls '${call.expression.getText(sf)}' — a component runs in the window, and makes no call of the run's`);
            needed.add(top);
            work.push(top);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(s);
    }
    const lines: string[] = [`// The components of ${this.file} — drawn by the window (SCRIPTS.md §19). Edit the script, not this.`];
    const uiImports = new Set(this.uiImports.values());
    // Only what a component USES: a package's component the script only draws as an element's tag
    // (`<Row>` in renderUI) is the app's to resolve by its name, and is no import of this module.
    const used = new Set<string>();
    for (const statement of needed) {
      const visit = (n: TS.Node): void => {
        if (ts.isIdentifier(n)) used.add(n.text);
        ts.forEachChild(n, visit);
      };
      visit(statement);
    }
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s)) {
        if (s.importClause?.isTypeOnly === true) lines.push(s.getText(sf));
        else if (uiImports.has(s) && this.importBindings(s.importClause!).some((name) => used.has(name))) lines.push(s.getText(sf));
        continue;
      }
      if (isTypeOnly(ts, s)) lines.push(s.getText(sf));
      else if (needed.has(s)) {
        const exported = hasModifier(ts, s, ts.SyntaxKind.ExportKeyword) || !this.componentStatements.has(s);
        lines.push(`${exported ? "" : "export "}${s.getText(sf)}`);
      }
    }
    const components: ScriptUiDecl["components"] = {};
    for (const [name, fn] of [...this.components].sort(([a], [b]) => a.localeCompare(b))) components[name] = { props: this.propsOf(fn) };
    return { source: `${lines.join("\n")}\n`, components };
  }

  /** A component's props, as a JSON Schema: each one that has a wire form — a handler has none, and is left out. */
  private propsOf(fn: TS.FunctionLikeDeclaration): Record<string, JsonValue> {
    const first = fn.parameters[0];
    if (first === undefined) return { type: "object", properties: {} };
    const type = this.checker.getTypeAtLocation(first);
    const properties: Record<string, JsonValue> = {};
    const required: string[] = [];
    for (const property of this.checker.getPropertiesOfType(type)) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0];
      const member = declaration !== undefined ? this.checker.getTypeOfSymbolAtLocation(property, declaration) : this.checker.getDeclaredTypeOfSymbol(property);
      if (member.getCallSignatures().length > 0 || member.getNonNullableType().getCallSignatures().length > 0) continue;
      let schema: JsonValue = {};
      try {
        schema = typeToWireSchema(this.ts, this.checker, member, `prop '${property.getName()}'`).schema as JsonValue;
      } catch (e) {
        if (!(e instanceof WireTypeError)) throw e;
      }
      properties[property.getName()] = schema;
      if ((property.flags & this.ts.SymbolFlags.Optional) === 0) required.push(property.getName());
    }
    return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
  }

  /**
   * `renderUI(<…/>)`, rewritten for the segment: `$rt.draw($element_<id>, id, { captured }, scope, config)`.
   * The element itself becomes the module-level function `$element_<id>` every segment of the script
   * carries — which is how a redraw, and a loaded run, evaluates it without running any of the code.
   */
  drawCall(call: TS.CallExpression): TS.Expression {
    const { ts } = this;
    const f = ts.factory;
    let draw = this.draws.get(call);
    if (draw === undefined) {
      draw = this.makeDraw(call);
      this.draws.set(call, draw);
    }
    const captured = f.createObjectLiteralExpression(draw.captured.map((name) => f.createPropertyAssignment(name, f.createIdentifier(name))));
    const args: TS.Expression[] = [f.createIdentifier(`$element_${draw.id}`), f.createStringLiteral(draw.id), captured, f.createStringLiteral(this.options.stateId)];
    if (draw.config !== undefined) args.push(jsonExpression(f, draw.config));
    return f.createCallExpression(hookRef(ts, "draw"), undefined, args);
  }

  /** Every element, in order — what each segment's module declares. */
  get drawList(): readonly UiDraw[] {
    return [...this.draws.values()];
  }

  /**
   * What a name in an element (or a handler) is, from where it is drawn: a VARIABLE (hoisted — read
   * off the scope), the file's own top-level code or a helper every segment declares (`module`), a
   * name declared inside `within` (`inside`), a local of the script's code that is no variable
   * (`captured` — handed over by value), or something else entirely (`other`).
   */
  private nameKind(n: TS.Identifier, within: TS.Node): { kind: "hoisted"; hoisted: Hoisted } | { kind: "module" | "inside" | "captured" | "other"; declaration?: TS.Node } {
    const { ts } = this;
    const symbol = n.parent !== undefined && ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? this.checker.getShorthandAssignmentValueSymbol(n.parent) : this.checker.getSymbolAtLocation(n);
    if (symbol === undefined) return { kind: "other" };
    const hoisted = this.hoistedOf(symbol, 0);
    if (hoisted !== undefined) return { kind: "hoisted", hoisted };
    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (declaration === undefined || declaration.getSourceFile() !== this.sf) return { kind: "other" };
    if (isWithin(declaration, within)) return { kind: "inside", declaration };
    if ((symbol.flags & ts.SymbolFlags.Variable) === 0) return { kind: "module", declaration };
    if (ts.isVariableDeclaration(declaration) && this.helperDeclarations.has(declaration)) return { kind: "module", declaration };
    let at: TS.Node = declaration;
    while (at.parent !== undefined && at.parent !== this.sf && !isFunctionBoundary(ts, at.parent)) at = at.parent;
    if (at.parent === this.sf) return { kind: "module", declaration };
    return { kind: "captured", declaration };
  }

  /** The element's function, and what it closes over. */
  private makeDraw(call: TS.CallExpression): UiDraw {
    const { ts } = this;
    const compiler = this;
    const id = `e${this.draws.size}`;
    const element = unwrap(ts, call.arguments[0]!);
    let config: Record<string, JsonValue> | undefined;
    const written = call.arguments[1];
    if (written !== undefined) {
      const value = this.staticValue(written, true);
      if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
        throw this.error(written, "renderUI's config must be an object the compiler can read — a literal, or a constant");
      }
      if ("interrupt" in value) throw this.error(written, "a drawing has no calls of its own to interrupt — `interrupt` is for renderUI(fn, config)");
      config = value;
    }
    const captured = new Set<string>();
    const transformer: TS.TransformerFactory<TS.Node> = (context) => {
      const f = context.factory;
      const capturedRef = (name: string): TS.Expression => {
        captured.add(name);
        return f.createPropertyAccessExpression(f.createIdentifier("$c"), name);
      };
      const visit = (n: TS.Node): TS.Node => {
        if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return n;
        if (ts.isJsxAttribute(n) && n.initializer !== undefined && ts.isJsxExpression(n.initializer) && n.initializer.expression !== undefined) {
          const prop = n.name.getText(compiler.sf);
          const value = unwrap(ts, n.initializer.expression);
          const handler = compiler.handlerFor(value, prop, element);
          if (handler !== undefined) {
            const bound = f.createObjectLiteralExpression(handler.bound.map((b) => f.createPropertyAssignment(b.name, b.captured ? capturedRef(b.name) : f.createIdentifier(b.name))));
            return f.updateJsxAttribute(n, n.name, f.createJsxExpression(undefined, f.createCallExpression(hookRef(ts, "handlerRef"), undefined, [f.createStringLiteral(handler.id), bound])));
          }
          if (ts.isIdentifier(value)) {
            const kind = compiler.nameKind(value, element);
            if (kind.kind === "hoisted") {
              // A VARIABLE passed as itself: drawn as its value, assigned through the drawing by its name.
              compiler.uiScoped.add(kind.hoisted.name);
              const ref = f.createCallExpression(hookRef(ts, "varProp"), undefined, [f.createStringLiteral(kind.hoisted.name), vRef(ts, kind.hoisted.name)]);
              return f.updateJsxAttribute(n, n.name, f.createJsxExpression(undefined, ref));
            }
          }
        }
        if (ts.isJsxAttribute(n)) return f.updateJsxAttribute(n, n.name, n.initializer !== undefined ? (ts.visitNode(n.initializer, visit) as TS.JsxAttributeValue) : undefined);
        if (ts.isIdentifier(n) && n.pos >= 0) {
          if (compiler.isJsxTagName(n) || !compiler.isReference(n)) return n;
          const kind = compiler.nameKind(n, element);
          if (kind.kind === "hoisted") {
            compiler.uiScoped.add(kind.hoisted.name);
            return vRef(ts, kind.hoisted.name);
          }
          if (kind.kind === "captured") return capturedRef(n.text);
          if (compiler.isGlobalHook(n)) return hookRef(ts, compiler.hookOf(n)!);
          return n;
        }
        if (ts.isShorthandPropertyAssignment(n)) {
          const kind = compiler.nameKind(n.name, element);
          if (kind.kind === "hoisted") {
            compiler.uiScoped.add(kind.hoisted.name);
            return f.createPropertyAssignment(n.name.text, vRef(ts, kind.hoisted.name));
          }
          if (kind.kind === "captured") return f.createPropertyAssignment(n.name.text, capturedRef(n.name.text));
          return n;
        }
        return ts.visitEachChild(n, visit, context);
      };
      return (root) => visit(root);
    };
    const result = ts.transform(element as TS.Node, [transformer]);
    const node = result.transformed[0] as TS.Expression;
    result.dispose();
    return { id, node, captured: [...captured].sort(), ...(config !== undefined ? { config } : {}) };
  }

  /** Whether an identifier is a REFERENCE — never a name being declared, a property, a label, a JSX attribute's name. */
  isReference(n: TS.Identifier): boolean {
    const { ts } = this;
    const parent = n.parent as TS.Node | undefined;
    if (parent === undefined) return true;
    if ((ts.isPropertyAccessExpression(parent) && parent.name === n) || (ts.isQualifiedName(parent) && parent.right === n)) return false;
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === n) return false;
    if ((ts.isBindingElement(parent) && parent.propertyName === n) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isBindingElement(parent) || ts.isFunctionExpression(parent)) && parent.name === n) return false;
    if (ts.isJsxAttribute(parent) && parent.name === n) return false;
    if (ts.isShorthandPropertyAssignment(parent)) return false;
    return true;
  }

  /**
   * A prop's value as a HANDLER (SCRIPTS.md §19), when it is one: a function written in place, or the
   * name of one the script declares. It becomes a machine of its own — its calls are cut as any are —
   * entered on the script's root when the component calls it. What it closes over that is no variable
   * (an item of the list the element maps) is handed back with the call (`bound`).
   */
  private handlerFor(value: TS.Expression, prop: string, element: TS.Node): { id: string; bound: Array<{ name: string; captured: boolean }> } | undefined {
    const { ts } = this;
    const f = ts.factory;
    let fn: TS.FunctionLikeDeclaration | undefined;
    let name: string | undefined;
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) fn = value;
    else if (ts.isIdentifier(value)) {
      const symbol = this.checker.getSymbolAtLocation(value);
      const declaration = symbol?.valueDeclaration;
      if (symbol !== undefined && declaration !== undefined && declaration.getSourceFile() === this.sf && this.hoistedOf(symbol, 0) === undefined) {
        if (ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) fn = declaration;
        else if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) {
          const init = unwrap(ts, declaration.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) fn = init;
        }
        if (fn !== undefined) name = value.text;
        if (name !== undefined && this.components.has(name)) return undefined;
      }
    }
    if (fn === undefined) return undefined;
    const known = this.handlerIds.get(fn);
    if (known !== undefined) return known;
    if (fn.asteriskToken !== undefined) throw this.error(fn, "a handler cannot be a generator");
    const used = new Set([...this.handlerIds.values()].map((h) => h.id));
    const base = sanitizeKey(name ?? prop) || "handler";
    let id = base;
    for (let k = 2; used.has(id); k++) id = `${base}_${k}`;

    // What the handler reads that is no variable and not the file's own: handed back with the call —
    // a local of the script's code, or a name the element itself declares (a `.map` callback's item).
    const bound = new Map<string, { declaration: TS.Node; captured: boolean }>();
    const visit = (n: TS.Node): void => {
      if (ts.isIdentifier(n) && n.pos >= 0 && !this.isJsxTagName(n) && (this.isReference(n) || (n.parent !== undefined && ts.isShorthandPropertyAssignment(n.parent)))) {
        // The element's own names first: a `.map` callback's item is declared OUTSIDE the handler but
        // inside the element, and is handed over from the element, not captured from the script.
        const own = this.nameKind(n, fn!);
        if (own.kind !== "inside" && own.kind !== "hoisted") {
          const there = this.nameKind(n, element);
          if (there.kind === "inside") bound.set(n.text, { declaration: there.declaration!, captured: false });
          else if (own.kind === "captured") bound.set(n.text, { declaration: own.declaration!, captured: true });
        }
      }
      ts.forEachChild(n, visit);
    };
    if (fn.body !== undefined) visit(fn.body);
    for (const p of fn.parameters) if (p.initializer !== undefined) visit(p.initializer);

    const statements: TS.Statement[] = [];
    const letOf = (nameNode: TS.BindingName, init: TS.Expression): TS.Statement =>
      f.createVariableStatement(undefined, f.createVariableDeclarationList([f.createVariableDeclaration(nameNode, undefined, undefined, init)], ts.NodeFlags.Let));
    fn.parameters.forEach((p, i) => {
      let arg: TS.Expression =
        p.dotDotDotToken !== undefined
          ? f.createCallExpression(f.createPropertyAccessExpression(f.createParenthesizedExpression(f.createBinaryExpression(vRef(ts, ARGS_INPUT), ts.SyntaxKind.QuestionQuestionToken, f.createArrayLiteralExpression([]))), "slice"), undefined, [f.createNumericLiteral(i)])
          : f.createElementAccessChain(vRef(ts, ARGS_INPUT), f.createToken(ts.SyntaxKind.QuestionDotToken), f.createNumericLiteral(i));
      if (p.initializer !== undefined) arg = f.createBinaryExpression(arg, ts.SyntaxKind.QuestionQuestionToken, p.initializer);
      statements.push(letOf(p.name, arg));
    });
    for (const [boundName, { declaration }] of bound) {
      const nameNode = (declaration as { name?: TS.Node }).name;
      if (nameNode === undefined || !ts.isIdentifier(nameNode)) throw this.error(declaration, `a handler reads '${boundName}', which it cannot be handed back — bind it to a plain name`);
      statements.push(letOf(nameNode, f.createElementAccessChain(vRef(ts, BOUND_INPUT), f.createToken(ts.SyntaxKind.QuestionDotToken), f.createStringLiteral(boundName))));
    }
    const body = fn.body!;
    if (ts.isBlock(body)) statements.push(...body.statements);
    else statements.push(f.createReturnStatement(body as TS.Expression));

    const spec: ElementSpec = { id: this.elements.length, node: fn, params: [], statements, handler: { id } };
    // A handler's machine is made in the script's root: what it does not declare, it reads — and
    // assigns — there.
    this.machineParent.set(spec.id + 1, 0);
    this.elements.push(spec);
    const handler = { id, bound: [...bound].map(([n, b]) => ({ name: n, captured: b.captured })).sort((a, b) => a.name.localeCompare(b.name)) };
    this.handlerIds.set(fn, handler);
    return handler;
  }

  /** Lower something with a `renderUI` scope around it. */
  private presenting<T>(scope: { config: Record<string, JsonValue>; interrupt?: TS.Expression } | undefined, lower: () => T): T {
    if (scope === undefined) return lower();
    this.presentScopes.push(scope.config);
    if (scope.interrupt !== undefined) this.interruptScopes.push(scope.interrupt);
    try {
      return lower();
    } finally {
      this.presentScopes.pop();
      if (scope.interrupt !== undefined) this.interruptScopes.pop();
    }
  }

  /** Whether a helper makes a call, through however many helpers it calls itself. */
  private helperMakesCall(fn: TS.FunctionLikeDeclaration): boolean {
    const known = this.helperCuts.get(fn);
    if (known !== undefined) return known;
    this.helperCuts.set(fn, false); // a recursive reference answers "not yet", which the refusal below catches
    const result = fn.body !== undefined && this.hasCut(fn.body, true);
    this.helperCuts.set(fn, result);
    return result;
  }

  /**
   * Whether a call expression is a CUT — a non-deterministic call, a fan-out over one, or a helper
   * that makes one (SCRIPTS.md §7).
   */
  isCutCall(call: TS.CallExpression): boolean {
    const { ts } = this;
    const callee = unwrap(ts, call.expression);
    if (ts.isIdentifier(callee)) {
      const hook = this.hookOf(callee);
      if (hook === "llm" || hook === "agent" || hook === "input" || hook === "sleep" || hook === "now" || hook === "random" || hook === "interruptSignal" || hook === "workflow" || hook === "untilClosed") return true;
      if (hook === "parallel" || hook === "pipeline") return call.arguments.some((a) => this.hasCut(a, true));
      const imported = this.importedAs(callee);
      if (imported !== undefined) return imported.kind === "state" || imported.kind === "prompt" || imported.kind === "registry" || imported.kind === "operation";
    }
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Promise" && callee.name.text === "all") {
      return call.arguments.some((a) => this.hasCut(a, true));
    }
    const helper = this.helperOf(call.expression);
    return helper !== undefined && this.helperMakesCall(helper);
  }

  /**
   * Whether a node makes a call — outside the functions it declares, unless `intoFunctions`, which is
   * how a fan-out's callback and a helper's body are asked.
   */
  hasCut(node: TS.Node, intoFunctions = false): boolean {
    if (this.mode !== "calls") return false;
    const { ts } = this;
    let found = false;
    const visit = (n: TS.Node): void => {
      if (found) return;
      if (this.markers.has(n as TS.Statement)) {
        found = true;
        return;
      }
      if (ts.isCallExpression(n) && this.isCutCall(n)) {
        found = true;
        return;
      }
      if (!intoFunctions && isFunctionBoundary(ts, n) && n !== node) return;
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  /** Whether a statement contains a CUT the lowering has to cut at — a `phase()` or a call. */
  private containsCut(node: TS.Node): boolean {
    if (this.mode === "state") return false;
    const { ts } = this;
    let found = false;
    const visit = (n: TS.Node): void => {
      if (found) return;
      if (this.markers.has(n as TS.Statement) || this.isPhaseCall(n)) {
        found = true;
        return;
      }
      if (isFunctionBoundary(ts, n) && n !== node) return;
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  // --- calls: lifting each one into a statement of its own ("calls" mode) -----------------------------

  private anfList(statements: readonly TS.Statement[]): TS.Statement[] {
    return statements.flatMap((s) => this.anfStatement(s));
  }

  /**
   * One statement with every call in it lifted out: the calls become marker statements in evaluation
   * order, each followed by what used their results (SCRIPTS.md §7).
   */
  private anfStatement(s: TS.Statement): TS.Statement[] {
    const { ts } = this;
    const f = ts.factory;
    // A function the script declares is a helper — inlined where it is called — or a handler: either
    // way its calls are cut where it runs, never where it is declared.
    if (ts.isFunctionDeclaration(s)) return [s];
    if (!this.hasCut(s)) return [s];
    const block = (statements: TS.Statement[]): TS.Statement => (statements.length === 1 && ts.isBlock(statements[0]!) ? statements[0]! : f.createBlock(statements, true));
    if (ts.isBlock(s)) return [f.updateBlock(s, this.anfList(s.statements))];
    if (ts.isVariableStatement(s)) {
      const out: TS.Statement[] = [];
      for (const d of s.declarationList.declarations) {
        let initializer = d.initializer;
        if (initializer !== undefined && this.hasCut(initializer)) {
          const r = this.anfExpr(initializer);
          out.push(...r.pre);
          initializer = r.value;
        }
        const declaration = f.updateVariableDeclaration(d, d.name, d.exclamationToken, d.type, initializer);
        out.push(f.createVariableStatement(ts.getModifiers(s), f.createVariableDeclarationList([declaration], s.declarationList.flags)));
      }
      return out;
    }
    if (ts.isExpressionStatement(s)) {
      const r = this.anfExpr(s.expression);
      return [...r.pre, ...(isTempRef(ts, r.value) ? [] : [f.updateExpressionStatement(s, r.value)])];
    }
    if (ts.isReturnStatement(s)) {
      const r = this.anfExpr(s.expression!);
      return [...r.pre, f.updateReturnStatement(s, r.value)];
    }
    if (ts.isThrowStatement(s)) {
      const r = this.anfExpr(s.expression);
      return [...r.pre, f.updateThrowStatement(s, r.value)];
    }
    if (ts.isExportAssignment(s)) {
      const r = this.anfExpr(s.expression);
      return [...r.pre, f.updateExportAssignment(s, ts.getModifiers(s), r.value)];
    }
    if (ts.isIfStatement(s)) {
      const r = this.anfExpr(s.expression);
      const then = block(this.anfStatement(s.thenStatement));
      const otherwise = s.elseStatement !== undefined ? block(this.anfStatement(s.elseStatement)) : undefined;
      return [...r.pre, f.updateIfStatement(s, r.value, then, otherwise)];
    }
    if (ts.isWhileStatement(s)) {
      const body = block(this.anfStatement(s.statement));
      if (!this.hasCut(s.expression)) return [f.updateWhileStatement(s, s.expression, body)];
      // `while (C) S` with a call in C: the condition is re-evaluated at the top of every pass.
      const r = this.anfExpr(s.expression);
      const guard = f.createIfStatement(f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createParenthesizedExpression(r.value)), f.createBreakStatement());
      return [f.createWhileStatement(f.createTrue(), f.createBlock([...r.pre, guard, body], true))];
    }
    if (ts.isDoStatement(s)) {
      if (this.hasCut(s.expression)) throw this.error(s.expression, "a call in a `do…while` condition cannot be cut — compute it at the end of the body into a variable, and test that");
      return [f.updateDoStatement(s, block(this.anfStatement(s.statement)), s.expression)];
    }
    if (ts.isForStatement(s)) {
      if ((s.condition !== undefined && this.hasCut(s.condition)) || (s.incrementor !== undefined && this.hasCut(s.incrementor))) {
        throw this.error(s, "a call in a `for` loop's condition or step cannot be cut — write the loop as a `while` and make the call in its body");
      }
      const pre: TS.Statement[] = [];
      let initializer = s.initializer;
      if (initializer !== undefined && this.hasCut(initializer)) {
        pre.push(...this.anfStatement(ts.isVariableDeclarationList(initializer) ? f.createVariableStatement(undefined, initializer) : f.createExpressionStatement(initializer)));
        initializer = undefined;
      }
      return [...pre, f.updateForStatement(s, initializer, s.condition, s.incrementor, block(this.anfStatement(s.statement)))];
    }
    if (ts.isForOfStatement(s) || ts.isForInStatement(s)) {
      const r = this.anfExpr(s.expression);
      const body = block(this.anfStatement(s.statement));
      return [...r.pre, ts.isForOfStatement(s) ? f.updateForOfStatement(s, s.awaitModifier, s.initializer, r.value, body) : f.updateForInStatement(s, s.initializer, r.value, body)];
    }
    if (ts.isLabeledStatement(s)) {
      const inner = this.anfStatement(s.statement);
      const last = inner.pop()!;
      return [...inner, f.updateLabeledStatement(s, s.label, last)];
    }
    if (ts.isSwitchStatement(s)) {
      const r = this.anfExpr(s.expression);
      const clauses = s.caseBlock.clauses.map((c) => {
        if (ts.isCaseClause(c) && this.hasCut(c.expression)) throw this.error(c.expression, "a call in a `case` label cannot be cut — compute it before the `switch`");
        return ts.isCaseClause(c) ? f.updateCaseClause(c, c.expression, this.anfList(c.statements)) : f.updateDefaultClause(c, this.anfList(c.statements));
      });
      return [...r.pre, f.updateSwitchStatement(s, r.value, f.updateCaseBlock(s.caseBlock, clauses))];
    }
    if (ts.isTryStatement(s)) {
      const tryBlock = f.updateBlock(s.tryBlock, this.anfList(s.tryBlock.statements));
      const catchClause = s.catchClause !== undefined ? f.updateCatchClause(s.catchClause, s.catchClause.variableDeclaration, f.updateBlock(s.catchClause.block, this.anfList(s.catchClause.block.statements))) : undefined;
      const finallyBlock = s.finallyBlock !== undefined ? f.updateBlock(s.finallyBlock, this.anfList(s.finallyBlock.statements)) : undefined;
      return [f.updateTryStatement(s, tryBlock, catchClause, finallyBlock)];
    }
    throw this.error(s, "a call inside this statement cannot be cut — make the call in a statement of its own");
  }

  /** An expression with every call in it lifted out: what to run first, and the value that is left. */
  private anfExpr(e: TS.Expression): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    if (!this.hasCut(e)) return { pre: [], value: e };
    if (ts.isParenthesizedExpression(e)) {
      const r = this.anfExpr(e.expression);
      return { pre: r.pre, value: f.updateParenthesizedExpression(e, r.value) };
    }
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) {
      return this.anfExpr(e.expression);
    }
    if (ts.isAwaitExpression(e)) {
      const inner = unwrap(ts, e.expression);
      if (ts.isCallExpression(inner) && this.isCutCall(inner)) return this.cut(inner);
      const r = this.anfExpr(e.expression);
      return { pre: r.pre, value: f.updateAwaitExpression(e, r.value) };
    }
    if (ts.isCallExpression(e)) {
      if (this.isCutCall(e)) return this.cut(e);
      // `renderUI(call, { … })` IS the call, drawn as the config says: the call is lowered inside the
      // config's scope, and the wrapper — which only returns its argument — is dropped.
      const presented = this.renderUIOf(e);
      if (presented !== undefined && presented.target !== undefined) {
        const target = presented.target;
        const bare = unwrap(ts, target);
        const inner = ts.isAwaitExpression(bare) ? unwrap(ts, bare.expression) : bare;
        if (ts.isCallExpression(inner) && this.isCutCall(inner)) return this.presenting(presented, () => this.anfExpr(target));
        this.warnings.push(`${this.where(e)}: renderUI cannot tell which call this describes — it describes a call written inside it, or a function`);
      }
      const pre: TS.Statement[] = [];
      const argsCut = e.arguments.some((a) => this.hasCut(a));
      let callee = e.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        const r = this.anfExpr(callee.expression);
        pre.push(...r.pre);
        callee = f.updatePropertyAccessExpression(callee, argsCut ? this.hold(r.value, pre) : r.value, callee.name);
      } else if (this.hasCut(callee) || argsCut) {
        const r = this.anfExpr(callee);
        pre.push(...r.pre);
        callee = (argsCut ? this.hold(r.value, pre) : r.value) as TS.LeftHandSideExpression;
      }
      const args = this.anfSequence(e.arguments);
      return { pre: [...pre, ...args.pre], value: f.updateCallExpression(e, callee as TS.LeftHandSideExpression, e.typeArguments, args.values) };
    }
    if (ts.isNewExpression(e)) {
      const parts = this.anfSequence([e.expression, ...(e.arguments ?? [])]);
      return { pre: parts.pre, value: f.updateNewExpression(e, parts.values[0]!, e.typeArguments, parts.values.slice(1)) };
    }
    if (ts.isBinaryExpression(e)) return this.anfBinary(e);
    if (ts.isConditionalExpression(e)) {
      const c = this.anfExpr(e.condition);
      if (!this.hasCut(e.whenTrue) && !this.hasCut(e.whenFalse)) return { pre: c.pre, value: f.updateConditionalExpression(e, c.value, e.questionToken, e.whenTrue, e.colonToken, e.whenFalse) };
      const t = this.syntheticVar("t", undefined);
      const a = this.anfExpr(e.whenTrue);
      const b = this.anfExpr(e.whenFalse);
      const branch = f.createIfStatement(c.value, f.createBlock([...a.pre, assign(ts, t.name, a.value)], true), f.createBlock([...b.pre, assign(ts, t.name, b.value)], true));
      return { pre: [...c.pre, branch], value: vRef(ts, t.name) };
    }
    if (ts.isPrefixUnaryExpression(e)) {
      const r = this.anfExpr(e.operand);
      return { pre: r.pre, value: f.updatePrefixUnaryExpression(e, r.value as TS.UnaryExpression) };
    }
    if (ts.isPostfixUnaryExpression(e)) {
      const r = this.anfExpr(e.operand);
      return { pre: r.pre, value: f.updatePostfixUnaryExpression(e, r.value as TS.LeftHandSideExpression) };
    }
    if (ts.isTypeOfExpression(e) || ts.isVoidExpression(e) || ts.isDeleteExpression(e)) {
      const r = this.anfExpr(e.expression);
      const value = ts.isTypeOfExpression(e) ? f.updateTypeOfExpression(e, r.value) : ts.isVoidExpression(e) ? f.updateVoidExpression(e, r.value) : f.updateDeleteExpression(e, r.value);
      return { pre: r.pre, value };
    }
    if (ts.isPropertyAccessExpression(e)) {
      const r = this.anfExpr(e.expression);
      return { pre: r.pre, value: f.updatePropertyAccessExpression(e, r.value, e.name) };
    }
    if (ts.isElementAccessExpression(e)) {
      const parts = this.anfSequence([e.expression, e.argumentExpression]);
      return { pre: parts.pre, value: f.updateElementAccessExpression(e, parts.values[0]!, parts.values[1]!) };
    }
    if (ts.isArrayLiteralExpression(e)) {
      const parts = this.anfSequence(e.elements);
      return { pre: parts.pre, value: f.updateArrayLiteralExpression(e, parts.values) };
    }
    if (ts.isObjectLiteralExpression(e)) return this.anfObject(e);
    if (ts.isTemplateExpression(e)) {
      const parts = this.anfSequence(e.templateSpans.map((span) => span.expression));
      return { pre: parts.pre, value: f.updateTemplateExpression(e, e.head, e.templateSpans.map((span, i) => f.updateTemplateSpan(span, parts.values[i]!, span.literal))) };
    }
    if (ts.isSpreadElement(e)) {
      const r = this.anfExpr(e.expression);
      return { pre: r.pre, value: f.updateSpreadElement(e, r.value) };
    }
    throw this.error(e, "a call inside this expression cannot be cut — make the call in a statement of its own");
  }

  /** `&&`, `||` and `??` around a call become branches; an assignment keeps JavaScript's order. */
  private anfBinary(e: TS.BinaryExpression): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    const op = e.operatorToken.kind;
    const K = ts.SyntaxKind;
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken || op === K.QuestionQuestionToken) {
      const left = this.anfExpr(e.left);
      if (!this.hasCut(e.right)) return { pre: left.pre, value: f.updateBinaryExpression(e, left.value, e.operatorToken, e.right) };
      const t = this.syntheticVar("t", undefined);
      const right = this.anfExpr(e.right);
      const held = vRef(ts, t.name);
      const test = op === K.AmpersandAmpersandToken ? held : op === K.BarBarToken ? f.createPrefixUnaryExpression(K.ExclamationToken, held) : f.createBinaryExpression(held, K.EqualsEqualsToken, f.createNull());
      return {
        pre: [...left.pre, assign(ts, t.name, left.value), f.createIfStatement(test, f.createBlock([...right.pre, assign(ts, t.name, right.value)], true))],
        value: vRef(ts, t.name),
      };
    }
    if (op === K.CommaToken) {
      const left = this.anfExpr(e.left);
      const right = this.anfExpr(e.right);
      return { pre: [...left.pre, f.createExpressionStatement(left.value), ...right.pre], value: right.value };
    }
    if (op === K.EqualsToken) {
      const pre: TS.Statement[] = [];
      let target = e.left;
      // The compiler's own `$v.x` needs no holding: nothing a call does can move it.
      if (ts.isPropertyAccessExpression(target) && !isTempRef(ts, target) && this.hasCut(e.right)) {
        const object = this.anfExpr(target.expression);
        pre.push(...object.pre);
        target = f.updatePropertyAccessExpression(target, this.hold(object.value, pre), target.name);
      } else if (ts.isElementAccessExpression(target) && this.hasCut(e.right)) {
        const parts = this.anfSequence([target.expression, target.argumentExpression]);
        pre.push(...parts.pre);
        target = f.updateElementAccessExpression(target, this.hold(parts.values[0]!, pre), this.hold(parts.values[1]!, pre));
      }
      const right = this.anfExpr(e.right);
      return { pre: [...pre, ...right.pre], value: f.updateBinaryExpression(e, target, e.operatorToken, right.value) };
    }
    if (op >= K.FirstCompoundAssignment && op <= K.LastCompoundAssignment) {
      if (op === K.AmpersandAmpersandEqualsToken || op === K.BarBarEqualsToken || op === K.QuestionQuestionEqualsToken) {
        // `x ||= await llm(…)` is `x || (x = await llm(…))`.
        const base = op === K.AmpersandAmpersandEqualsToken ? K.AmpersandAmpersandToken : op === K.BarBarEqualsToken ? K.BarBarToken : K.QuestionQuestionToken;
        return this.anfExpr(f.createBinaryExpression(e.left, base, f.createParenthesizedExpression(f.createAssignment(e.left, e.right))));
      }
      // `x += await llm(…)` reads `x` BEFORE the call.
      const pre: TS.Statement[] = [];
      const t = this.syntheticVar("t", undefined);
      pre.push(assign(ts, t.name, e.left));
      const right = this.anfExpr(e.right);
      return { pre: [...pre, ...right.pre], value: f.createAssignment(e.left, f.createBinaryExpression(vRef(ts, t.name), compoundBase(ts, op), right.value)) };
    }
    const parts = this.anfSequence([e.left, e.right]);
    return { pre: parts.pre, value: f.updateBinaryExpression(e, parts.values[0]!, e.operatorToken, parts.values[1]!) };
  }

  private anfObject(e: TS.ObjectLiteralExpression): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    const values: TS.Expression[] = [];
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p)) {
        if (ts.isComputedPropertyName(p.name)) values.push(p.name.expression);
        values.push(p.initializer);
      } else if (ts.isSpreadAssignment(p)) values.push(p.expression);
    }
    const parts = this.anfSequence(values);
    let i = 0;
    const properties = e.properties.map((p) => {
      if (ts.isPropertyAssignment(p)) {
        const name = ts.isComputedPropertyName(p.name) ? f.updateComputedPropertyName(p.name, parts.values[i++]!) : p.name;
        return f.updatePropertyAssignment(p, name, parts.values[i++]!);
      }
      if (ts.isSpreadAssignment(p)) return f.updateSpreadAssignment(p, parts.values[i++]!);
      return p;
    });
    return { pre: parts.pre, value: f.updateObjectLiteralExpression(e, properties) };
  }

  /**
   * Expressions evaluated left to right, some of which make calls: each one evaluated BEFORE a later
   * call is held in a temporary, so the call does not move ahead of it (SCRIPTS.md §7).
   */
  private anfSequence(expressions: readonly TS.Expression[]): { pre: TS.Statement[]; values: TS.Expression[] } {
    const { ts } = this;
    let lastCut = -1;
    expressions.forEach((x, i) => {
      if (this.hasCut(x)) lastCut = i;
    });
    const pre: TS.Statement[] = [];
    const values: TS.Expression[] = [];
    expressions.forEach((x, i) => {
      const spread = ts.isSpreadElement(x);
      const r = this.anfExpr(spread ? x.expression : x);
      pre.push(...r.pre);
      let value = r.value;
      if (i < lastCut && !isStable(ts, value)) value = this.hold(value, pre);
      values.push(spread ? ts.factory.createSpreadElement(value) : value);
    });
    return { pre, values };
  }

  /** Evaluate an expression now, into a temporary, and stand the temporary in for it. */
  private hold(value: TS.Expression, pre: TS.Statement[]): TS.Expression {
    if (isStable(this.ts, value)) return value;
    const t = this.syntheticVar("t", undefined);
    pre.push(assign(this.ts, t.name, value));
    return vRef(this.ts, t.name);
  }

  // --- calls: what each becomes -------------------------------------------------------------------------

  /**
   * A value a call reads, held in a TYPED variable of its own: typed by TypeScript where the checker
   * knows the type, and otherwise by the slot that receives it — an assertion the engine then enforces
   * when the value is handed on.
   */
  private typedValue(value: TS.Expression, fallback: JsonSchema | undefined, pre: TS.Statement[], base: string): string {
    let schema: JsonSchema | undefined;
    if (isTempRef(this.ts, value)) schema = this.hoistedByName.get((value as TS.PropertyAccessExpression).name.text)?.schema;
    else if (value.pos >= 0) {
      try {
        schema = typeToWireSchema(this.ts, this.checker, this.checker.getTypeAtLocation(value), "an argument").schema;
      } catch {
        schema = undefined;
      }
    }
    if (schema === undefined || Object.keys(wireForm(schema)).length === 0) schema = fallback;
    const held = this.syntheticVar(base, schema);
    pre.push(assign(this.ts, held.name, value));
    return held.name;
  }

  /** `{ x }`'s value: the VARIABLE `x` — which the name alone does not resolve to. */
  private shorthandValue(p: TS.ShorthandPropertyAssignment): TS.Expression {
    const symbol = this.checker.getShorthandAssignmentValueSymbol(p);
    const hoisted = symbol !== undefined ? this.hoistedOf(symbol) : undefined;
    return hoisted !== undefined ? vRef(this.ts, hoisted.name) : p.name;
  }

  /** A call as the marker that cuts at it, with its arguments lifted first (SCRIPTS.md §7). */
  private cut(call: TS.CallExpression): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    const callee = unwrap(ts, call.expression);

    const hook = ts.isIdentifier(callee) ? this.hookOf(callee) : undefined;
    const imported = ts.isIdentifier(callee) ? this.importedAs(callee) : undefined;
    const isPromiseAll = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Promise" && callee.name.text === "all";
    if (hook === undefined && imported === undefined && !isPromiseAll) {
      const helper = this.helperOf(call.expression);
      // A helper `renderUI` describes: every call inlined from it is drawn under its config.
      if (helper !== undefined) return this.presenting(this.presentOfCallee(call.expression), () => this.inline(call, helper));
    }
    if (hook === "parallel" || hook === "pipeline" || isPromiseAll) return this.fanOut(call, hook ?? "all");

    const args = this.anfSequence(call.arguments);
    const pre = [...args.pre];
    // A call made as code is handed its arguments as `_call.args` — `_call` is always an object.
    const array = f.createObjectLiteralExpression([f.createPropertyAssignment("args", f.createArrayLiteralExpression(args.values))]);
    // `withSession: true` hands the script `{ value, session }`: T is still the VALUE's contract, so it
    // is read off the `value` the call resolves to, and the call runs as code, where the host pairs it.
    const paired = hook === "llm" && this.asksWithSession(call);
    const typed =
      call.typeArguments?.[0] !== undefined
        ? this.typeArgumentSchema(call)
        : hook === "llm" || hook === "agent"
          ? this.inferredOutput(call, paired ? "value" : undefined)
          : undefined;
    const withOutput = (schema: JsonSchema | undefined): string => (schema !== undefined ? `.withOutput(${JSON.stringify(schema)})` : "");

    let partial: Omit<CallSite, "id" | "target" | "node">;
    if (hook === "llm" && paired) {
      // A real prompt state where its options can be read — so the call is a turn in its conversation
      // the way an authored one is, journaled with the position it ended at — else code, paired by the host.
      const plan = this.promptPlan(args.values, typed, call, pre, true);
      partial = plan ?? { kind: "script", ...this.labelOf(args.values, "llm"), call: array, script: `$rt.llm${withOutput(typed)}(...$v._call.args)`, resultSchema: withSessionSchema(typed ?? ({ type: "string" } as JsonSchema)), withSession: true };
    } else if (hook === "llm") {
      const plan = this.promptPlan(args.values, typed, call, pre);
      partial = plan ?? { kind: "script", ...this.labelOf(args.values, "llm"), call: array, script: `$rt.llm${withOutput(typed)}(...$v._call.args)`, resultSchema: typed ?? ({ type: "string" } as JsonSchema) };
    } else if (hook === "input") {
      // A person's message, `{ idle: true }`, or `null` when they end the run: any of the three crosses.
      partial = { kind: "script", ...this.labelOf(args.values, "input"), call: array, script: `$rt.input(...$v._call.args)`, resultSchema: {} as JsonSchema, key: "input" };
    } else if (hook === "sleep") {
      partial = { kind: "script", ...this.sleepLabel(args.values[0]), call: array, script: `$rt.sleep(...$v._call.args)`, resultSchema: {} as JsonSchema };
    } else if (hook === "agent") {
      const schema = typed ?? this.optionSchema(args.values[1]);
      partial = { kind: "script", ...this.labelOf(args.values, "agent"), call: array, script: `$rt.agent${withOutput(typed)}(...$v._call.args)`, ...(schema !== undefined ? { resultSchema: schema } : {}) };
    } else if (hook === "now" || hook === "random") {
      partial = { kind: "script", label: `${hook}()`, call: array, script: `$rt.${hook}()`, resultSchema: { type: "number" } as JsonSchema };
    } else if (hook === "untilClosed") {
      // The person closing a drawing (SCRIPTS.md §19): a wait like `input()`, recorded when it settles.
      partial = { kind: "script", label: "untilClosed()", call: array, script: "$rt.untilClosed(...$v._call.args)", resultSchema: {} as JsonSchema };
    } else if (hook === "interruptSignal") {
      // A fresh id, recorded: a replay hands back the same one (decision 0033 §6).
      partial = { kind: "script", label: "interruptSignal()", call: array, script: "$rt.interruptSignal()", resultSchema: { type: "string" } as JsonSchema };
    } else if (hook === "workflow") {
      const target = this.workflowTarget(call);
      partial = this.mountPlan(target.stateId, target, args.values[1], pre);
    } else if (imported?.kind === "state") {
      // A script's own signature is positional: `turn(text, conv)` binds by order. One object of
      // names is still how a JSON state — or a script called that way — is handed its inputs.
      const first = args.values[0] !== undefined ? unwrap(ts, args.values[0]) : undefined;
      const byName = args.values.length === 1 && first !== undefined && ts.isObjectLiteralExpression(first) && (imported.inputNames?.length ?? 0) !== 1;
      partial =
        imported.positional === true && !byName
          ? this.positionalMountPlan(imported.stateId!, imported, args.values, pre)
          : this.mountPlan(imported.stateId!, imported, args.values[0], pre);
    } else if (imported?.kind === "registry") {
      partial = { kind: "script", label: imported.ref!, call: array, script: `$rt.call(${JSON.stringify(imported.ref)}, ...$v._call.args)` };
    } else if (imported?.kind === "operation") {
      partial = { kind: "script", label: (callee as TS.Identifier).text, call: array, script: `${(callee as TS.Identifier).text}(...$v._call.args)` };
    } else if (imported?.kind === "prompt") {
      partial = this.templatePlan(imported.template!, args.values[0], typed, (callee as TS.Identifier).text);
    } else {
      throw this.error(call, "this call cannot be cut");
    }
    // A `renderUI` scope's signal (decision 0033 §6): every model call inside is registered under the
    // nearest, as its own `interrupt` option would be — unless the call names one of its own.
    const signal = this.interruptScopes.at(-1);
    if (signal !== undefined && (hook === "llm" || hook === "agent")) {
      if (partial.kind === "prompt" && partial.op !== undefined) {
        if (partial.op["interrupt"] === undefined) {
          const v = this.typedValue(signal, { type: "string" } as JsonSchema, pre, "interrupt");
          partial = { ...partial, op: { ...partial.op, interrupt: { $binding: { $expr: `.inputs.${v}` } } }, inputVars: { ...(partial.inputVars ?? {}), interrupt: v } };
        }
      } else {
        this.warnings.push(`${this.where(call)}: this call runs as code, so the renderUI scope's interrupt does not reach it — give it an interrupt option of its own`);
      }
    }
    const site = this.addSite(call, partial);
    return { pre: [...pre, this.marker(site)], value: vRef(ts, site.target) };
  }

  private addSite(node: TS.Node, partial: Omit<CallSite, "id" | "target" | "node">): CallSite {
    const target = this.syntheticVar("r", partial.resultSchema);
    let key = partial.key;
    if (key === "input") {
      const before = this.sites.filter((s) => s.key !== undefined && /^input(_\d+)?$/.test(s.key)).length;
      key = before === 0 ? "input" : `input_${before + 1}`;
    }
    // The `renderUI` scopes this call sits in, nearest winning; a `label` there names the step.
    const present = this.presentScopes.reduce<Record<string, JsonValue> | undefined>((merged, scope) => mergePresent(merged ?? {}, scope), undefined);
    const label = typeof present?.["label"] === "string" ? (present["label"] as string) : partial.label;
    const site: CallSite = { id: this.sites.length, target: target.name, node, ...partial, label, ...(key !== undefined ? { key } : {}), ...(present !== undefined ? { present } : {}) };
    this.sites.push(site);
    return site;
  }

  private marker(site: CallSite): TS.Statement {
    const marker = this.ts.factory.createExpressionStatement(this.ts.factory.createIdentifier(`__cut_${site.id}`));
    this.markers.set(marker, site);
    return marker;
  }

  /**
   * An `llm()` call as the PROMPT OPERATION it is, when its options can be read at compile time:
   * literal options become literal fields of the operation, computed ones read the state's `_call`
   * input — so the generated state shows its model and its prompt as any authored one does. `undefined`
   * when the options are not an object the compiler can read, and the call runs as code instead.
   */
  private promptPlan(args: readonly TS.Expression[], typed: JsonSchema | undefined, call: TS.CallExpression, pre: TS.Statement[], paired = false): Omit<CallSite, "id" | "target" | "node"> | undefined {
    const { ts } = this;
    const f = ts.factory;
    const [a0, a1] = args;
    let prompt: TS.Expression | undefined;
    let options: TS.ObjectLiteralExpression | undefined;
    if (a0 !== undefined && ts.isObjectLiteralExpression(unwrap(ts, a0)) && a1 === undefined) options = unwrap(ts, a0) as TS.ObjectLiteralExpression;
    else if (a0 !== undefined && (a1 === undefined || ts.isObjectLiteralExpression(unwrap(ts, a1)))) {
      prompt = a0;
      options = a1 !== undefined ? (unwrap(ts, a1) as TS.ObjectLiteralExpression) : undefined;
    } else return undefined;

    const op: Record<string, unknown> = {};
    const inputVars: Record<string, string> = {};
    const held: TS.Statement[] = [];
    let output: Record<string, unknown> | undefined;
    let named: { label: string; name?: string } | undefined;
    // A computed option is a typed variable the call state takes as an input, and the field reads it.
    const knob = (name: string, value: TS.Expression): void => {
      const literal = this.staticValue(value, true);
      if (literal !== undefined) {
        op[name] = literal;
        return;
      }
      const v = this.typedValue(value, CONFIG_FIELD_SCHEMAS[name] ?? (name === "system" ? ({ type: "string" } as JsonSchema) : undefined), held, name);
      inputVars[name] = v;
      op[name] = CONFIG_FIELD_SCHEMAS[name] !== undefined || name === "system" ? { $expr: `.inputs.${v}` } : { $binding: { $expr: `.inputs.${v}` } };
    };
    for (const member of options?.properties ?? []) {
      const valueOf = ts.isPropertyAssignment(member) ? member.initializer : ts.isShorthandPropertyAssignment(member) ? this.shorthandValue(member) : undefined;
      const nameNode = ts.isPropertyAssignment(member) || ts.isShorthandPropertyAssignment(member) ? member.name : undefined;
      const name = nameNode !== undefined && (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) ? nameNode.text : undefined;
      if (valueOf === undefined || name === undefined) return undefined;
      if (name === "prompt") prompt = valueOf;
      else if (name === "output") {
        const value = this.staticValue(valueOf, true);
        if (value === null || typeof value !== "object" || Array.isArray(value)) throw this.error(valueOf, "an llm() call's `output` must be known when compiling — a literal, or a constant");
        output = value as Record<string, unknown>;
      } else if (name === "label") {
        named = this.nameFrom(valueOf);
      } else if (name === "phase") continue;
      else if (name === "failureValue") return undefined;
      else if (name === "withSession") continue; // read by the caller: `paired`
      else if (name === "config") {
        const config = unwrap(ts, valueOf);
        if (!ts.isObjectLiteralExpression(config)) return undefined;
        for (const k of config.properties) {
          if (!ts.isPropertyAssignment(k) || !(ts.isIdentifier(k.name) || ts.isStringLiteral(k.name))) return undefined;
          knob(k.name.text, k.initializer);
        }
      } else if (name === "session") {
        // A literal is the field; a computed one — the ref a previous call ended at, or `null` before
        // there was one — is a typed input the field reads at run time (`{ $expr }`, SPEC §4.2).
        const value = this.staticValue(valueOf, true);
        if (value !== undefined) {
          op.session = value;
          continue;
        }
        const v = this.typedValue(valueOf, undefined, held, "session");
        inputVars.session = v;
        op.session = { $expr: `.inputs.${v}` };
      } else if (name === "pictures") {
        const v = this.typedValue(valueOf, undefined, held, "pictures");
        inputVars.pictures = v;
        op.input = { pictures: { kind: "json", schema: PICTURES_GIVEN, binding: { $expr: `.inputs.${v}` } } };
      } else if (["tools", "workspace", "permissions", "conversation"].includes(name)) {
        const value = this.staticValue(valueOf, true);
        if (value === undefined) return undefined;
        op[name] = value;
      } else knob(name, valueOf);
    }
    if (prompt === undefined) return undefined;
    pre.push(...held);
    const picture = pictureAsked(output);
    const written = picture === undefined ? (output?.schema as JsonSchema | undefined) : undefined;
    if (picture !== undefined) typed = undefined;
    if (typed !== undefined && written !== undefined) this.checkAgreement(typed, written, call);
    const schema = written ?? typed;
    // A plain string is text: the model says it, and nothing wraps it as `{ value }`.
    const text = picture === undefined && (schema === undefined || JSON.stringify(schema) === '{"type":"string"}') && output?.kind !== "json";
    const object = !text && schema !== undefined && (schema as { type?: unknown }).type === "object";
    op.prompt = `{{.inputs.${CALL_INPUT}.prompt}}`;
    if (picture !== undefined) op.output = { picture: { kind: "blob", schema: picture } };
    else op.output = text ? { text: { kind: "text" } } : object || schema === undefined ? { value: { kind: "json", ...(schema !== undefined ? { schema } : {}) } } : { value: { schema } };
    const resultSchema = picture !== undefined ? PICTURE_VALUE : (text ? { type: "string" } : (schema ?? {})) as JsonSchema;
    return {
      kind: "prompt",
      label: named?.label ?? this.labelOf([prompt], "llm").label,
      ...(named?.name !== undefined ? { named: named.name } : {}),
      call: f.createObjectLiteralExpression([f.createPropertyAssignment("prompt", prompt)]),
      op,
      inputVars,
      unwrap: !text && !object && schema !== undefined,
      ...(paired ? { withSession: true } : {}),
      resultSchema: paired ? withSessionSchema(resultSchema) : resultSchema,
    };
  }

  /** A prompt IMPORT's call: the template itself is the operation's prompt, its holes the call's inputs. */
  private templatePlan(template: string, inputs: TS.Expression | undefined, returned: JsonSchema | undefined, name: string): Omit<CallSite, "id" | "target" | "node"> {
    const { ts } = this;
    const typed = returned !== undefined && JSON.stringify(returned) === '{"type":"string"}' ? undefined : returned;
    const f = ts.factory;
    const literal = inputs !== undefined ? unwrap(ts, inputs) : undefined;
    const keys =
      literal !== undefined && ts.isObjectLiteralExpression(literal)
        ? literal.properties.flatMap((p) => ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : []))
        : [...template.matchAll(/\{\{\s*\.inputs\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]!);
    const input: Record<string, unknown> = {};
    for (const key of new Set(keys)) input[key] = { binding: { $expr: `.inputs.${CALL_INPUT}.${key}` } };
    const object = typed !== undefined && (typed as { type?: unknown }).type === "object";
    return {
      kind: "prompt",
      label: name,
      call: inputs ?? f.createObjectLiteralExpression([]),
      op: { prompt: template, input, output: typed === undefined ? { text: { kind: "text" } } : object ? { value: { kind: "json", schema: typed } } : { value: { schema: typed } } },
      unwrap: typed !== undefined && !object,
      resultSchema: typed ?? ({ type: "string" } as JsonSchema),
    };
  }

  /** A called state (SCRIPTS.md §10) — a mount, entered with the call's arguments by name. */
  /** A called script's mount, its arguments bound to its parameters in order. */
  private positionalMountPlan(stateId: string, shape: Pick<ImportedName, "inputNames" | "whole" | "inputSchemas">, args: readonly TS.Expression[], pre: TS.Statement[]): Omit<CallSite, "id" | "target" | "node"> {
    const names = shape.inputNames ?? [];
    const inputVars: Record<string, string> = {};
    const inputNames: string[] = [];
    args.forEach((arg, i) => {
      const name = names[i];
      if (name === undefined) return;
      inputVars[name] = this.typedValue(arg, shape.inputSchemas?.[name], pre, name);
      inputNames.push(name);
    });
    return {
      kind: "mount",
      label: stateId,
      call: this.ts.factory.createObjectLiteralExpression([]),
      inputVars,
      stateId,
      inputNames,
      ...(shape.whole !== undefined ? { whole: shape.whole } : {}),
    };
  }

  private mountPlan(stateId: string, shape: Pick<ImportedName, "inputNames" | "argsInput" | "whole" | "inputSchemas">, args: TS.Expression | undefined, pre: TS.Statement[]): Omit<CallSite, "id" | "target" | "node"> {
    const { ts } = this;
    const f = ts.factory;
    const literal = args !== undefined ? unwrap(ts, args) : undefined;
    let inputNames = shape.inputNames;
    // Each argument is a typed variable of its own, which the rule hands the called state by name.
    const inputVars: Record<string, string> = {};
    if (shape.argsInput) {
      if (args !== undefined) inputVars.args = this.typedValue(args, shape.inputSchemas?.args, pre, "args");
    } else if (literal !== undefined && ts.isObjectLiteralExpression(literal)) {
      inputNames = [];
      for (const p of literal.properties) {
        if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
          throw this.error(p, "a called state takes its arguments as `name: value` pairs");
        }
        const value = ts.isPropertyAssignment(p) ? p.initializer : this.shorthandValue(p);
        inputVars[p.name.text] = this.typedValue(value, shape.inputSchemas?.[p.name.text], pre, p.name.text);
        inputNames.push(p.name.text);
      }
    } else if (args !== undefined) {
      // A computed object: each input the state declares, read off it.
      const whole = this.typedValue(args, undefined, pre, "args");
      for (const name of inputNames ?? []) inputVars[name] = this.typedValue(f.createPropertyAccessExpression(vRef(ts, whole), name), shape.inputSchemas?.[name], pre, name);
    }
    return {
      kind: "mount",
      label: stateId,
      call: f.createObjectLiteralExpression([]),
      inputVars,
      stateId,
      inputNames: inputNames ?? [],
      ...(shape.argsInput ? { argsInput: true } : {}),
      ...(shape.whole !== undefined ? { whole: shape.whole } : {}),
    };
  }

  /**
   * A FAN-OUT (SCRIPTS.md §7): `parallel(xs.map(x => () => …))`, `Promise.all(xs.map(async x => …))`,
   * `pipeline(xs, …stages)`, or `parallel`/`Promise.all` over a list of calls. Each item runs as an
   * ELEMENT — a machine of its own, mounted with `each` — and the result is their results in order.
   * Claude's `parallel` and `pipeline` read a failed item as `null`; `Promise.all` fails with it.
   */
  private fanOut(call: TS.CallExpression, how: string): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    const tolerant = how === "parallel" || how === "pipeline";
    const pre: TS.Statement[] = [];
    let items: TS.Expression;
    let spec: ElementSpec;
    const id = this.elements.length;
    // The element's machine is made inside the one being lowered: what it does not declare, it reads there.
    this.machineParent.set(id + 1, this.machine);

    if (how === "pipeline") {
      const [source, ...stages] = call.arguments;
      if (source === undefined) throw this.error(call, "pipeline() takes the items first");
      const r = this.anfExpr(source);
      pre.push(...r.pre);
      items = r.value;
      // One item's chain: `v = item; v = await s1(v, item, index); …; return v`.
      const item = this.syntheticVar("item", undefined);
      const index = this.syntheticVar("index", undefined);
      const value = this.syntheticVar("value", undefined);
      const statements: TS.Statement[] = [assign(ts, value.name, vRef(ts, item.name))];
      for (const stage of stages) {
        statements.push(assign(ts, value.name, f.createAwaitExpression(f.createCallExpression(stage, undefined, [vRef(ts, value.name), vRef(ts, item.name), vRef(ts, index.name)]))));
      }
      statements.push(f.createReturnStatement(vRef(ts, value.name)));
      spec = { id, node: call, params: [{ name: item.name, from: "item" }, { name: index.name, from: "index" }], statements };
    } else {
      const source = call.arguments[0];
      if (source === undefined) throw this.error(call, `${how === "all" ? "Promise.all" : "parallel"}() needs a list`);
      const list = unwrap(ts, source);
      if (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === "map") {
        const r = this.anfExpr(list.expression.expression);
        pre.push(...r.pre);
        items = r.value;
        spec = this.elementOf(id, list.arguments[0], how === "parallel", call);
      } else if (ts.isArrayLiteralExpression(list)) {
        // A list of calls: element `i` runs the `i`-th — `if (i === 0) return await e0; …`.
        items = f.createArrayLiteralExpression(list.elements.map((_, i) => f.createNumericLiteral(i)));
        const index = this.syntheticVar("i", undefined);
        const statements = list.elements.map((element, i) => {
          let body: TS.Expression = element;
          const u = unwrap(ts, element);
          if (how === "parallel" && (ts.isArrowFunction(u) || ts.isFunctionExpression(u))) body = f.createCallExpression(u, undefined, []);
          return f.createIfStatement(f.createBinaryExpression(vRef(ts, index.name), ts.SyntaxKind.EqualsEqualsEqualsToken, f.createNumericLiteral(i)), f.createReturnStatement(f.createAwaitExpression(body))) as TS.Statement;
        });
        spec = { id, node: call, params: [{ name: index.name, from: "item" }], statements };
      } else {
        throw this.error(call, `${how === "all" ? "Promise.all" : "parallel"}() over a list made elsewhere cannot be compiled — map over the items where they are awaited, or list the calls`);
      }
    }
    this.elements.push(spec);
    const site = this.addSite(call, {
      kind: "map",
      label: how === "all" ? "Promise.all" : how,
      call: f.createObjectLiteralExpression([f.createPropertyAssignment("items", f.createArrayLiteralExpression([f.createSpreadElement(items)]))]),
      element: id,
      ...(tolerant ? { failureValue: true } : {}),
      resultSchema: { type: "array" } as JsonSchema,
    });
    spec.site = site.id;
    return { pre: [...pre, this.marker(site)], value: vRef(ts, site.target) };
  }

  /** A `.map` callback as an element: its parameters, and its body — through Claude's thunk, for `parallel`. */
  private elementOf(id: number, callback: TS.Expression | undefined, thunked: boolean, at: TS.Node): ElementSpec {
    const { ts } = this;
    const f = ts.factory;
    if (callback === undefined) throw this.error(at, "map() needs a callback");
    const fn = unwrap(ts, callback);
    if (ts.isIdentifier(fn)) {
      // `xs.map(verify)` — the element calls the helper with the item and its index.
      const item = this.syntheticVar("item", undefined);
      const index = this.syntheticVar("index", undefined);
      let body: TS.Expression = f.createCallExpression(fn, undefined, [vRef(ts, item.name), vRef(ts, index.name)]);
      if (thunked) body = f.createCallExpression(body, undefined, []);
      return { id, node: callback, params: [{ name: item.name, from: "item" }, { name: index.name, from: "index" }], statements: [f.createReturnStatement(f.createAwaitExpression(body))] };
    }
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) throw this.error(callback, "a fan-out's callback must be a function written in place, or a helper's name");
    let body: TS.ConciseBody = fn.body;
    if (thunked) {
      // Claude's `x => () => agent(…)`: the element is the thunk's body.
      const inner = ts.isBlock(body) ? undefined : unwrap(ts, body);
      if (inner !== undefined && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner))) body = inner.body;
    }
    const params: ElementSpec["params"] = [];
    fn.parameters.forEach((p, i) => {
      if (!ts.isIdentifier(p.name) || i > 1) throw this.error(p, "a fan-out's callback takes the item and, optionally, its index");
      const symbol = this.checker.getSymbolAtLocation(p.name);
      if (symbol === undefined) throw this.error(p, "has no symbol");
      // A parameter is the element's own: declared in its machine, so each element has its own.
      params.push({ name: this.hoist(symbol, p.name, id + 1).name, from: i === 0 ? "item" : "index" });
    });
    // What the callback assigns outside it, it assigns there (SCRIPTS.md §7, §8): its scope's prototype
    // is the scope around the fan-out, so nothing about a write needs refusing.
    const statements = ts.isBlock(body) ? [...body.statements] : [f.createReturnStatement(body)];
    return { id, node: callback, params, statements };
  }

  /**
   * A helper that makes a call, INLINED where it is called: its parameters bound to the arguments, its
   * `return` a jump out of a labeled block (SCRIPTS.md §7). Its `T` is the caller's.
   */
  private inline(call: TS.CallExpression, fn: TS.FunctionLikeDeclaration): { pre: TS.Statement[]; value: TS.Expression } {
    const { ts } = this;
    const f = ts.factory;
    if (this.inlining.includes(fn)) throw this.error(call, "a helper that makes a call calls itself — recursion cannot be compiled to states; write it as a loop");
    const args = this.anfSequence(call.arguments);
    const pre = [...args.pre];
    const ret = this.syntheticVar("ret", undefined);
    const label = `inline_${this.synthetic++}`;
    const statements: TS.Statement[] = [];
    fn.parameters.forEach((p, i) => {
      if (p.dotDotDotToken !== undefined) throw this.error(p, "a helper that makes a call cannot take rest parameters");
      let value: TS.Expression = args.values[i] ?? f.createIdentifier("undefined");
      if (p.initializer !== undefined) {
        const held = this.hold(value, statements);
        value = f.createConditionalExpression(f.createBinaryExpression(held, ts.SyntaxKind.EqualsEqualsEqualsToken, f.createIdentifier("undefined")), undefined, p.initializer, undefined, held);
      }
      statements.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([f.createVariableDeclaration(p.name, undefined, undefined, value)], ts.NodeFlags.Let)));
    });
    const body = fn.body!;
    if (ts.isBlock(body)) for (const s of body.statements) statements.push(replaceReturns(ts, s, ret.name, label));
    else statements.push(assign(ts, ret.name, body as TS.Expression));
    const substitution = this.typeSubstitution(call, fn);
    this.inlining.push(fn);
    this.substitutions.push(substitution);
    try {
      pre.push(...this.anfStatement(f.createLabeledStatement(label, f.createBlock(statements, true))));
    } finally {
      this.inlining.pop();
      this.substitutions.pop();
    }
    return { pre, value: vRef(ts, ret.name) };
  }

  /** The type arguments a call gives a generic helper — written, or read back off what it returns. */
  private typeSubstitution(call: TS.CallExpression, fn: TS.FunctionLikeDeclaration): Map<TS.Symbol, TS.Type> {
    const { ts } = this;
    const out = new Map<TS.Symbol, TS.Type>();
    (fn.typeParameters ?? []).forEach((tp, i) => {
      const symbol = this.checker.getSymbolAtLocation(tp.name);
      if (symbol === undefined) return;
      const written = call.typeArguments?.[i];
      if (written !== undefined) {
        out.set(symbol, this.resolveType(this.checker.getTypeFromTypeNode(written)));
        return;
      }
      // Inferred: when the helper returns `T` or `Promise<T>`, the call's own type says what `T` is.
      let declared = fn.type;
      if (declared !== undefined && ts.isTypeReferenceNode(declared) && declared.typeName.getText(this.sf) === "Promise") declared = declared.typeArguments?.[0];
      if (declared !== undefined && ts.isTypeReferenceNode(declared) && this.checker.getSymbolAtLocation(declared.typeName) === symbol) {
        out.set(symbol, awaited(ts, this.checker, this.checker.getTypeAtLocation(call)));
      }
    });
    return out;
  }

  /** A type with the helper being inlined's type parameters replaced by the caller's. */
  private resolveType(type: TS.Type): TS.Type {
    if ((type.flags & this.ts.TypeFlags.TypeParameter) !== 0) {
      const symbol = type.getSymbol();
      for (let i = this.substitutions.length - 1; i >= 0; i--) {
        const found = symbol !== undefined ? this.substitutions[i]!.get(symbol) : undefined;
        if (found !== undefined) return found;
      }
    }
    return type;
  }

  /**
   * The output contract `llm<T>` names — `T` converted by the one TS → wire path (SCRIPTS.md §9), each
   * named type a `$defs` entry when `T` is an object, and `T` resolved through the helper being
   * inlined when it is that helper's own type parameter.
   */
  typeArgumentSchema(call: TS.CallExpression, node: TS.TypeNode = call.typeArguments![0]!): JsonSchema {
    const type = this.resolveType(this.checker.getTypeFromTypeNode(node));
    try {
      const where = `the type argument '${node.getText(this.sf)}'`;
      const withDefs = typeToWireSchema(this.ts, this.checker, type, where, { defs: true });
      const result = (withDefs.schema as { type?: unknown }).type === "object" ? withDefs : typeToWireSchema(this.ts, this.checker, type, where);
      for (const w of result.warnings) this.warnings.push(`${this.where(node)}: ${w}`);
      return result.schema;
    } catch (e) {
      if (e instanceof WireTypeError) throw this.error(node, e.message);
      throw e;
    }
  }

  /**
   * The `T` TypeScript INFERRED for an `llm()`/`agent()` written without one — from what the call's
   * result is assigned to, or the other side of a `||` (SCRIPTS.md §9). The script's own types say
   * that is what the call returns, so it is the contract the model is held to. Text (`string`), or a
   * type nothing constrains, asks for text as an unwritten `T` does.
   */
  /** Whether an `llm()` call's options say `withSession: true` — they must, literally. */
  private asksWithSession(call: TS.CallExpression): boolean {
    const { ts } = this;
    for (const arg of call.arguments) {
      const options = unwrap(ts, arg);
      if (!ts.isObjectLiteralExpression(options)) continue;
      for (const member of options.properties) {
        if (!ts.isPropertyAssignment(member) || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) || member.name.text !== "withSession") continue;
        const value = unwrap(ts, member.initializer);
        if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
        if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
        throw this.error(member, "`withSession` must be written `true` or `false` — it changes what the call returns, so it has to be known when compiling");
      }
    }
    return false;
  }

  inferredOutput(call: TS.CallExpression, member?: string): JsonSchema | undefined {
    const { ts } = this;
    if (call.pos < 0) return undefined;
    const signature = this.checker.getResolvedSignature(call);
    if (signature === undefined) return undefined;
    let type = awaited(ts, this.checker, signature.getReturnType());
    if (member !== undefined) {
      // `{ value: T; session }` — the contract is T's.
      const property = type.getProperty(member);
      if (property === undefined) return undefined;
      type = this.checker.getTypeOfSymbolAtLocation(property, call);
    }
    if (type.isUnion()) {
      const present = type.types.filter((t) => (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0);
      if (present.length === 1) type = present[0]!;
    }
    if ((type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0) return undefined;
    try {
      return this.schemaOfType(type, call);
    } catch {
      return undefined;
    }
  }

  private checkAgreement(typed: JsonSchema, written: JsonSchema, at: TS.Node): void {
    // Structural equality is the cheap check at compile time; the hook repeats `isSubschema` both ways
    // when the call is made, where it is exact.
    if (JSON.stringify(stripDefs(typed)) !== JSON.stringify(stripDefs(written))) {
      this.warnings.push(`${this.where(at)}: the type argument and output.schema are written differently — they must describe the same values`);
    }
  }

  /** `agent(p, { schema })` — the contract, when the compiler can read it. */
  private optionSchema(options: TS.Expression | undefined): JsonSchema | undefined {
    if (options === undefined) return undefined;
    const value = this.staticValue(options, true);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? ((value as { schema?: JsonSchema }).schema ?? undefined) : undefined;
  }

  /**
   * What a `label` calls its step: the text, when it is known now. One written as a template —
   * `` `review:${file}` `` — is shown as written and NAMED by its fixed text (`review`), since the state
   * is one state however many times it runs. One that is all computed names nothing, and says so.
   */
  private nameFrom(value: TS.Expression): { label: string; name?: string } | undefined {
    const { ts } = this;
    const known = this.staticValue(value, true);
    if (typeof known === "string") return { label: known, name: known };
    const u = unwrap(ts, value);
    if (ts.isTemplateExpression(u)) {
      const name = [u.head.text, ...u.templateSpans.map((s) => s.literal.text)].join(" ");
      if (/[a-z0-9]/i.test(name)) return { label: promptText(ts, u)!, name };
    }
    this.warnings.push(`${this.where(value)}: this label is computed, so the step is named by its prompt — start it with text that does not change (\`review: \${file}\`) to name the step`);
    return undefined;
  }

  /**
   * What a call state is called on the board: its `label`, or the start of its prompt — and, for a
   * `label`, the name its key is made from.
   */
  private labelOf(args: readonly TS.Expression[], hook: string): { label: string; named?: string } {
    const { ts } = this;
    const first = args[0] !== undefined ? unwrap(ts, args[0]) : undefined;
    const second = args[1] !== undefined ? unwrap(ts, args[1]) : undefined;
    const options = first !== undefined && ts.isObjectLiteralExpression(first) ? first : second !== undefined && ts.isObjectLiteralExpression(second) ? second : undefined;
    const labelled = options?.properties.find((p): p is TS.PropertyAssignment | TS.ShorthandPropertyAssignment => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === "label");
    const named = labelled !== undefined ? this.nameFrom(ts.isPropertyAssignment(labelled) ? labelled.initializer : this.shorthandValue(labelled)) : undefined;
    if (named !== undefined) return { label: named.label, ...(named.name !== undefined ? { named: named.name } : {}) };
    const promptNode = first !== undefined && ts.isObjectLiteralExpression(first) ? first.properties.find((p): p is TS.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "prompt")?.initializer : first;
    const text = promptNode !== undefined ? promptText(ts, promptNode) : undefined;
    return { label: text !== undefined ? `${hook}: ${text.length > 48 ? `${text.slice(0, 47)}…` : text}` : hook };
  }

  /** What a `sleep()` is called — `sleep 2 days` — and keyed by: its `label`, or `sleep`. */
  private sleepLabel(time: TS.Expression | undefined): { label: string; named?: string } {
    const { ts } = this;
    if (time === undefined) return { label: "sleep", named: "sleep" };
    const labelled = this.labelOf([time], "sleep");
    if (labelled.named !== undefined) return labelled;
    const known = this.staticValue(time, true);
    if ((typeof known === "string" || typeof known === "number") && durationMs(known) === undefined) throw this.error(time, `${JSON.stringify(known)} is not a length of time — write ${DURATION_FORM}`);
    const options = known !== null && typeof known === "object" && !Array.isArray(known) ? (known as { for?: unknown; until?: unknown }) : undefined;
    const said = typeof known === "string" ? known : typeof known === "number" ? `${known}s` : options?.for !== undefined ? String(options.for) : options?.until !== undefined ? `until ${String(options.until)}` : undefined;
    void ts;
    return { label: said !== undefined ? `sleep ${said}` : "sleep", named: "sleep" };
  }

  // --- generic helpers in the coarse modes -----------------------------------------------------------

  /**
   * In `"phases"`/`"state"` mode a helper is not inlined, so a generic helper's `llm<T>` cannot know
   * its `T` when compiling. It is handed the schema instead: the helper gains a trailing parameter per
   * type parameter its calls use, and every call of it passes the caller's `T` converted (SCRIPTS.md §9).
   */
  private findSchemaParams(statements: readonly TS.Statement[]): void {
    const { ts } = this;
    const visit = (n: TS.Node): void => {
      if (ts.isCallExpression(n) && n.typeArguments?.[0] !== undefined && ts.isIdentifier(n.expression)) {
        const hook = this.hookOf(n.expression);
        const arg = n.typeArguments[0];
        if ((hook === "llm" || hook === "agent") && ts.isTypeReferenceNode(arg)) {
          const symbol = this.checker.getSymbolAtLocation(arg.typeName);
          const declaration = symbol?.declarations?.[0];
          if (declaration !== undefined && ts.isTypeParameterDeclaration(declaration) && isFunctionBoundary(ts, declaration.parent)) {
            const owner = declaration.parent;
            const names = this.schemaParams.get(owner) ?? [];
            if (!names.includes(declaration.name.text)) names.push(declaration.name.text);
            this.schemaParams.set(owner, names);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    for (const s of statements) visit(s);
  }

  // --- hoisting ------------------------------------------------------------------------------------

  /**
   * The pre-pass: every declaration at a HOISTED position — directly in the body, or directly in a
   * structure that contains a cut — becomes a `$v` variable, unless it is a helper or a constant.
   * Mirrors {@link lower}'s walk exactly, since the two must agree about which positions are cut.
   */
  private collectHoisting(s: TS.Statement): void {
    const { ts } = this;
    if (ts.isVariableStatement(s)) return this.collectVariables(s.declarationList, hasModifier(ts, s, ts.SyntaxKind.ExportKeyword));
    if (!this.containsCut(s)) return;
    if (ts.isBlock(s)) return s.statements.forEach((x) => this.collectHoisting(x));
    if (ts.isLabeledStatement(s)) return this.collectHoisting(s.statement);
    if (ts.isIfStatement(s)) {
      this.collectHoisting(s.thenStatement);
      if (s.elseStatement !== undefined) this.collectHoisting(s.elseStatement);
      return;
    }
    if (ts.isWhileStatement(s) || ts.isDoStatement(s)) return this.collectHoisting(s.statement);
    if (ts.isForStatement(s)) {
      if (s.initializer !== undefined && ts.isVariableDeclarationList(s.initializer)) this.collectVariables(s.initializer, false);
      return this.collectHoisting(s.statement);
    }
    if (ts.isForOfStatement(s)) {
      if (ts.isVariableDeclarationList(s.initializer)) {
        for (const d of s.initializer.declarations) for (const id of bindingIdentifiers(ts, d.name)) this.hoistIdentifier(id);
      }
      return this.collectHoisting(s.statement);
    }
    if (ts.isSwitchStatement(s)) {
      for (const clause of s.caseBlock.clauses) clause.statements.forEach((x) => this.collectHoisting(x));
      return;
    }
    if (ts.isTryStatement(s)) {
      s.tryBlock.statements.forEach((x) => this.collectHoisting(x));
      const binding = s.catchClause?.variableDeclaration?.name;
      if (binding !== undefined && ts.isIdentifier(binding)) {
        this.hoistIdentifier(binding);
        this.hoistedOf(this.checker.getSymbolAtLocation(binding)!)!.catchParam = true;
      }
      s.catchClause?.block.statements.forEach((x) => this.collectHoisting(x));
      s.finallyBlock?.statements.forEach((x) => this.collectHoisting(x));
    }
  }

  private collectVariables(list: TS.VariableDeclarationList, exported: boolean): void {
    const { ts } = this;
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    for (const d of list.declarations) {
      if (isConst && !exported && ts.isIdentifier(d.name) && d.initializer !== undefined && this.isStatic(d.initializer)) {
        this.helperDeclarations.add(d);
        continue;
      }
      for (const id of bindingIdentifiers(ts, d.name)) this.hoistIdentifier(id);
    }
  }

  private hoistIdentifier(identifier: TS.Identifier): void {
    const symbol = this.checker.getSymbolAtLocation(identifier);
    if (symbol === undefined) throw this.error(identifier, `'${identifier.text}' has no symbol the compiler can hoist`);
    this.hoist(symbol, identifier);
  }

  /** An initializer that is the same in every segment — so it is re-evaluated, never carried. */
  private isStatic(node: TS.Expression): boolean {
    const { ts } = this;
    const e = unwrap(ts, node);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e)) return !this.hasCut(e, true);
    if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return true;
    if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isPrefixUnaryExpression(e)) return this.isStatic(e.operand);
    if (ts.isTemplateExpression(e)) return e.templateSpans.every((span) => this.isStatic(span.expression));
    if (ts.isArrayLiteralExpression(e)) return !this.isMutated(node) && e.elements.every((x) => (ts.isSpreadElement(x) ? this.isStatic(x.expression) : ts.isOmittedExpression(x) || this.isStatic(x)));
    if (ts.isObjectLiteralExpression(e)) {
      if (this.isMutated(node)) return false;
      return e.properties.every((p) =>
        ts.isPropertyAssignment(p) ? !ts.isComputedPropertyName(p.name) && this.isStatic(p.initializer) : ts.isSpreadAssignment(p) ? this.isStatic(p.expression) : ts.isMethodDeclaration(p),
      );
    }
    // The compiler's own `$v.…` — a call's result, a temporary — is a value of this run, never static.
    if (isTempRef(ts, e)) return false;
    if (ts.isIdentifier(e)) {
      if (e.pos < 0) return false;
      const symbol = this.checker.getSymbolAtLocation(e);
      // A hoisted variable changes; anything else an identifier can name here (an import, a helper,
      // a module-level declaration, a global) is the same in every segment.
      return symbol === undefined || !this.isHoisted(symbol);
    }
    if (ts.isPropertyAccessExpression(e)) return this.isStatic(e.expression);
    return false;
  }

  /**
   * Whether the `const` an initializer belongs to is ever CHANGED — a method called on it, a member
   * assigned, or handed to code that might: a constant object re-declared in every state must be one
   * nobody writes, or each state would start from a fresh copy.
   */
  private isMutated(initializer: TS.Expression): boolean {
    const { ts } = this;
    const declaration = initializer.parent;
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return true;
    const symbol = this.checker.getSymbolAtLocation(declaration.name);
    if (symbol === undefined) return true;
    let mutated = false;
    const visit = (n: TS.Node): void => {
      if (mutated) return;
      if (ts.isIdentifier(n) && n !== declaration.name && this.checker.getSymbolAtLocation(n) === symbol) {
        let at: TS.Node = n;
        while (ts.isPropertyAccessExpression(at.parent) || ts.isElementAccessExpression(at.parent) || ts.isParenthesizedExpression(at.parent)) {
          const parent: TS.Node = at.parent;
          // `x.method(…)` — a call on it may change it.
          if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent && at === n) {
            mutated = true;
            return;
          }
          at = parent;
        }
        const parent = at.parent;
        if (ts.isBinaryExpression(parent) && parent.left === at && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) mutated = true;
        else if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && at !== n) mutated = true;
        else if (ts.isDeleteExpression(parent)) mutated = true;
        else if (ts.isCallExpression(parent) && parent.arguments.includes(at as TS.Expression)) {
          // Handed to a function: only a hook, which reads it, keeps it constant.
          const callee = parent.expression;
          if (!(ts.isIdentifier(callee) && this.hookOf(callee) !== undefined) && !(ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "JSON")) mutated = true;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    return mutated;
  }

  // --- lowering ------------------------------------------------------------------------------------

  private newBlock(line: number): Block {
    const block: Block = { id: this.blocks.length, machine: this.machine, code: [], jumps: [], uses: new Set(), defs: new Set(), line };
    const handler = this.handlers[this.handlers.length - 1];
    if (handler !== undefined) block.handler = handler;
    this.blocks.push(block);
    return block;
  }

  private end(term: Terminator): void {
    if (this.cur.term !== undefined) return;
    this.cur.term = term;
    const reads = new Set<string>();
    if (term.kind === "branch") this.collectRefs(term.cond, reads);
    if (term.kind === "call") {
      const site = this.sites[term.site]!;
      this.collectRefs(site.call, reads);
      for (const v of Object.values(site.inputVars ?? {})) reads.add(v);
    }
    if (term.kind === "return" && term.value !== undefined) this.collectRefs(term.value, reads);
    if (term.kind === "return" && term.fallthrough) {
      for (const name of this.exportNames) reads.add(name);
      if (this.defaultExport !== undefined) reads.add(this.defaultExport);
    }
    this.touch(reads, []);
  }

  /** Record, in order, what the current block reads and then assigns. */
  private touch(reads: Iterable<string>, writes: Iterable<string>): void {
    for (const r of reads) if (!CONTROL_NAMES.has(r) && !this.cur.defs.has(r)) this.cur.uses.add(r);
    for (const w of writes) if (!CONTROL_NAMES.has(w)) this.cur.defs.add(w);
  }

  private lowerList(statements: readonly TS.Statement[]): void {
    for (const s of statements) this.lower(s);
  }

  private lower(s: TS.Statement): void {
    const { ts } = this;
    const f = ts.factory;
    const line = this.lineOf(s);
    if (ts.isEmptyStatement(s)) return;
    if (isTypeOnly(ts, s)) return; // types have no run-time effect
    const site = this.markers.get(s);
    if (site !== undefined) {
      // A CALL: the state making it ends here, and the next state starts with its result.
      const handler = this.handlers[this.handlers.length - 1];
      if (handler !== undefined) site.handler = handler;
      const next = this.newBlock(line);
      this.end({ kind: "call", site: site.id, to: next.id });
      this.cur = next;
      this.emit(assign(ts, site.target, vRef(ts, RESULT_INPUT)), s, [site.target], this.lineOf(site.node));
      return;
    }
    if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) {
      this.addHelper(s);
      return;
    }
    if (ts.isExportAssignment(s)) {
      // `export default <value>` in a body: the default output.
      const v = this.syntheticVar("default", undefined);
      this.defaultExport = v.name;
      this.emit(assign(ts, v.name, s.expression), s, [v.name]);
      return;
    }
    if (ts.isVariableStatement(s)) {
      this.lowerVariables(s.declarationList, s, hasModifier(ts, s, ts.SyntaxKind.ExportKeyword));
      return;
    }
    const phase = this.phaseStatement(s);
    if (phase !== undefined && this.mode !== "state") {
      const next = this.newBlock(line);
      this.end({ kind: "phase", phase, to: next.id });
      this.cur = next;
      return;
    }
    if (!this.containsCut(s)) {
      this.verbatim(s);
      return;
    }
    const labels = this.pendingLabels;
    this.pendingLabels = [];
    if (ts.isBlock(s)) return this.lowerList(s.statements);
    if (ts.isLabeledStatement(s)) {
      if (ts.isBlock(s.statement)) {
        // A labeled BLOCK — how an inlined helper returns: `break <label>` leaves it.
        const exit = this.newBlock(line);
        this.loops.push({ breakTo: exit.id, continueTo: -1, labels: [...labels, s.label.text] });
        this.lowerList(s.statement.statements);
        this.loops.pop();
        this.end({ kind: "goto", to: exit.id });
        this.cur = exit;
        return;
      }
      this.pendingLabels = [...labels, s.label.text];
      return this.lower(s.statement);
    }
    if (ts.isIfStatement(s)) {
      const then = this.newBlock(line);
      const otherwise = s.elseStatement !== undefined ? this.newBlock(line) : undefined;
      const join = this.newBlock(line);
      this.end({ kind: "branch", cond: s.expression, then: then.id, else: (otherwise ?? join).id });
      this.cur = then;
      this.lower(s.thenStatement);
      this.end({ kind: "goto", to: join.id });
      if (otherwise !== undefined) {
        this.cur = otherwise;
        this.lower(s.elseStatement!);
        this.end({ kind: "goto", to: join.id });
      }
      this.cur = join;
      return;
    }
    if (ts.isWhileStatement(s)) {
      const head = this.newBlock(line);
      const body = this.newBlock(line);
      const exit = this.newBlock(line);
      this.end({ kind: "goto", to: head.id });
      this.cur = head;
      this.end({ kind: "branch", cond: s.expression, then: body.id, else: exit.id });
      this.loop({ breakTo: exit.id, continueTo: head.id, labels }, body, s.statement, head.id);
      this.cur = exit;
      return;
    }
    if (ts.isDoStatement(s)) {
      const body = this.newBlock(line);
      const cond = this.newBlock(line);
      const exit = this.newBlock(line);
      this.end({ kind: "goto", to: body.id });
      this.loop({ breakTo: exit.id, continueTo: cond.id, labels }, body, s.statement, cond.id);
      this.cur = cond;
      this.end({ kind: "branch", cond: s.expression, then: body.id, else: exit.id });
      this.cur = exit;
      return;
    }
    if (ts.isForStatement(s)) {
      if (s.initializer !== undefined) {
        if (ts.isVariableDeclarationList(s.initializer)) this.lowerVariables(s.initializer, s, false);
        else this.verbatim(f.createExpressionStatement(s.initializer), s);
      }
      const head = this.newBlock(line);
      const body = this.newBlock(line);
      const cont = this.newBlock(line);
      const exit = this.newBlock(line);
      this.end({ kind: "goto", to: head.id });
      this.cur = head;
      if (s.condition !== undefined) this.end({ kind: "branch", cond: s.condition, then: body.id, else: exit.id });
      else this.end({ kind: "goto", to: body.id });
      this.loop({ breakTo: exit.id, continueTo: cont.id, labels }, body, s.statement, cont.id);
      this.cur = cont;
      if (s.incrementor !== undefined) this.verbatim(f.createExpressionStatement(s.incrementor), s);
      this.end({ kind: "goto", to: head.id });
      this.cur = exit;
      return;
    }
    if (ts.isForOfStatement(s)) {
      if (s.awaitModifier !== undefined) throw this.error(s, "a `for await` loop that is cut cannot be compiled — iterate an array");
      // What it iterates is copied into an array the loop's states read through the scope — so each
      // item must be a value a scope can hold (SPEC §4.8), whatever the iterable itself is.
      const binding = ts.isVariableDeclarationList(s.initializer) ? s.initializer.declarations[0]?.name : undefined;
      const itemType = binding !== undefined && ts.isIdentifier(binding) && binding.pos >= 0 ? this.checker.getTypeAtLocation(binding) : undefined;
      const problem = itemType !== undefined ? this.heapProblem(itemType) : undefined;
      if (problem !== undefined) {
        throw this.error(s.expression, `a loop that is cut keeps what it iterates in its scope across its states, so each item must be a value a scope can hold — but an item is ${problem}`);
      }
      const items = this.syntheticVar("items", undefined);
      const index = this.syntheticVar("index", { type: "integer" } as JsonSchema);
      this.emit(assign(ts, items.name, f.createArrayLiteralExpression([f.createSpreadElement(s.expression)])), s, [items.name]);
      this.emit(assign(ts, index.name, f.createNumericLiteral(0)), s, [index.name]);
      const head = this.newBlock(line);
      const body = this.newBlock(line);
      const cont = this.newBlock(line);
      const exit = this.newBlock(line);
      this.end({ kind: "goto", to: head.id });
      this.cur = head;
      const cond = f.createBinaryExpression(vRef(ts, index.name), ts.SyntaxKind.LessThanToken, f.createPropertyAccessExpression(vRef(ts, items.name), "length"));
      this.end({ kind: "branch", cond, then: body.id, else: exit.id });
      this.cur = body;
      const element = f.createElementAccessExpression(vRef(ts, items.name), vRef(ts, index.name));
      if (ts.isVariableDeclarationList(s.initializer)) this.assignDeclaration(s.initializer.declarations[0]!.name, element, s);
      else this.verbatim(f.createExpressionStatement(f.createAssignment(s.initializer as TS.Expression, element)), s);
      this.loop({ breakTo: exit.id, continueTo: cont.id, labels }, undefined, s.statement, cont.id);
      this.cur = cont;
      this.emit(f.createExpressionStatement(f.createPostfixIncrement(vRef(ts, index.name))), s, [index.name]);
      this.end({ kind: "goto", to: head.id });
      this.cur = exit;
      return;
    }
    if (ts.isSwitchStatement(s)) {
      // A `switch` that is cut: its value held, a chain of tests, and its clauses in order — falling
      // through as JavaScript's do.
      const held = this.syntheticVar("switch", undefined);
      this.emit(assign(ts, held.name, s.expression), s, [held.name]);
      const exit = this.newBlock(line);
      const clauseBlocks = s.caseBlock.clauses.map((c) => this.newBlock(this.lineOf(c)));
      const defaultIndex = s.caseBlock.clauses.findIndex((c) => ts.isDefaultClause(c));
      s.caseBlock.clauses.forEach((c, i) => {
        if (!ts.isCaseClause(c)) return;
        const next = this.newBlock(line);
        this.end({ kind: "branch", cond: f.createBinaryExpression(vRef(ts, held.name), ts.SyntaxKind.EqualsEqualsEqualsToken, f.createParenthesizedExpression(c.expression)), then: clauseBlocks[i]!.id, else: next.id });
        this.cur = next;
      });
      this.end({ kind: "goto", to: defaultIndex >= 0 ? clauseBlocks[defaultIndex]!.id : exit.id });
      this.loops.push({ breakTo: exit.id, continueTo: -1, labels, });
      (this.loops[this.loops.length - 1] as LoweredLoop & { isSwitch?: boolean }).isSwitch = true;
      s.caseBlock.clauses.forEach((c, i) => {
        this.cur = clauseBlocks[i]!;
        this.lowerList(c.statements);
        this.end({ kind: "goto", to: clauseBlocks[i + 1]?.id ?? exit.id });
      });
      this.loops.pop();
      this.cur = exit;
      return;
    }
    if (ts.isTryStatement(s)) {
      if (s.finallyBlock !== undefined) return this.lowerFinally(s, s.finallyBlock);
      const clause = s.catchClause!;
      const binding = clause.variableDeclaration?.name;
      const param = binding !== undefined && ts.isIdentifier(binding) ? this.hoistedOf(this.checker.getSymbolAtLocation(binding)!)?.name : undefined;
      // The catch block is created OUTSIDE the handler: a throw in it goes to the enclosing `try`.
      const catchBlock = this.newBlock(this.lineOf(clause));
      const join = this.newBlock(line);
      const handler: Handler = { id: this.handlerCount++, block: catchBlock.id, ...(param !== undefined ? { param } : {}) };
      this.handlers.push(handler);
      const start = this.newBlock(line);
      this.end({ kind: "goto", to: start.id });
      this.cur = start;
      this.lowerList(s.tryBlock.statements);
      this.end({ kind: "goto", to: join.id });
      this.handlers.pop();
      this.cur = catchBlock;
      this.lowerList(clause.block.statements);
      this.end({ kind: "goto", to: join.id });
      this.cur = join;
      return;
    }
    if (ts.isForInStatement(s)) throw this.error(s, "a `for…in` loop that is cut cannot be compiled — iterate `Object.keys(…)` with `for…of`");
    throw this.error(s, "a phase() or a call cannot be cut here — make it a statement of its own, directly in the script's control flow");
  }

  /**
   * `try { … } catch { … } finally { … }` that is cut — see {@link FinallyFrame}. What was thrown is
   * thrown again as itself where nothing cuts the `finally`; across a cut a scope keeps what an error
   * says (`__heldError`), since it can keep no `Error`.
   *
   * A run that is stopped does not run it: a stopped run can be resumed, and is then still in the `try`.
   */
  private lowerFinally(s: TS.TryStatement, body: TS.Block): void {
    const { ts } = this;
    const f = ts.factory;
    const line = this.lineOf(s);
    const cut = body.statements.some((x) => this.containsCut(x));
    const how = this.syntheticVar("how", { type: "integer" } as JsonSchema).name;
    const value = this.syntheticVar("value", undefined).name;
    const error = this.syntheticVar("thrown", undefined);
    error.catchParam = true;
    const held = cut ? this.syntheticVar("held", undefined).name : error.name;
    const last = this.newBlock(this.lineOf(body));
    const thrown = this.newBlock(line);
    const done = this.newBlock(line);
    const join = this.newBlock(line);
    const frame: FinallyFrame = { loopDepth: this.loops.length, handlerDepth: this.handlers.length, line, value, jumps: [] };

    this.finallies.push(frame);
    this.handlers.push({ id: this.handlerCount++, block: thrown.id, param: error.name, rethrows: true });
    const start = this.newBlock(line);
    this.end({ kind: "goto", to: start.id });
    this.cur = start;
    if (s.catchClause !== undefined) this.lower(f.createTryStatement(s.tryBlock, s.catchClause, undefined));
    else this.lowerList(s.tryBlock.statements);
    this.end({ kind: "goto", to: done.id });
    this.handlers.pop();
    this.finallies.pop();

    // The ways in. Each says every variable the way out reads, so none is carried into the `try`.
    const undefinedValue = (): TS.Expression => f.createIdentifier("undefined");
    const enter = (block: number, way: number): void => {
      this.cur = this.blocks[block]!;
      this.emit(assign(ts, how, f.createNumericLiteral(way)), body, [how]);
      if (way === THROWN) {
        if (cut) this.emit(assign(ts, held, f.createCallExpression(hookRef(ts, "__heldError"), undefined, [vRef(ts, error.name)])), body, [held]);
      } else this.emit(assign(ts, held, undefinedValue()), body, [held]);
      if (way !== RETURNED) this.emit(assign(ts, value, undefinedValue()), body, [value]);
      this.end({ kind: "goto", to: last.id });
    };
    enter(done.id, 0);
    enter(thrown.id, THROWN);
    if (frame.returns !== undefined) enter(frame.returns, RETURNED);
    frame.jumps.forEach((jump, i) => enter(jump.block, JUMPED + i));

    this.cur = last;
    this.lowerList(body.statements);

    // The way out.
    const leaving = (way: number, leave: () => void): void => {
      const taken = this.newBlock(line);
      const next = this.newBlock(line);
      this.end({ kind: "branch", cond: f.createBinaryExpression(vRef(ts, how), ts.SyntaxKind.EqualsEqualsEqualsToken, f.createNumericLiteral(way)), then: taken.id, else: next.id });
      this.cur = taken;
      leave();
      this.cur = next;
    };
    leaving(THROWN, () => {
      this.verbatim(f.createThrowStatement(cut ? f.createCallExpression(hookRef(ts, "__thrownAgain"), undefined, [vRef(ts, held)]) : vRef(ts, held)), s);
      this.end({ kind: "goto", to: join.id });
    });
    if (frame.returns !== undefined) {
      leaving(RETURNED, () => {
        this.verbatim(f.createReturnStatement(vRef(ts, value)), s);
        this.end({ kind: "goto", to: join.id });
      });
    }
    frame.jumps.forEach((jump, i) => leaving(JUMPED + i, () => this.end({ kind: "goto", to: this.leaveTo(jump.target, jump.loop) })));
    this.end({ kind: "goto", to: join.id });
    this.cur = join;
  }

  /** A block a `finally` is entered through, made while its `try` is being lowered — and outside it. */
  private entrance(frame: FinallyFrame): number {
    const handlers = this.handlers;
    this.handlers = handlers.slice(0, frame.handlerDepth);
    const block = this.newBlock(frame.line);
    this.handlers = handlers;
    return block.id;
  }

  /** Where a jump to `target` — a way out of `loops[loop]` — goes: there, or through the `finally` between. */
  leaveTo(target: number, loop: number): number {
    const frame = this.finallies[this.finallies.length - 1];
    if (frame === undefined || loop >= frame.loopDepth) return target;
    let jump = frame.jumps.find((j) => j.target === target);
    if (jump === undefined) frame.jumps.push((jump = { block: this.entrance(frame), target, loop }));
    return jump.block;
  }

  /** The block a `return` goes through, and the variable its value waits in, when a `finally` is around it. */
  returnThrough(): { block: number; value: string } | undefined {
    const frame = this.finallies[this.finallies.length - 1];
    if (frame === undefined) return undefined;
    frame.returns ??= this.entrance(frame);
    return { block: frame.returns, value: frame.value };
  }

  /** Lower a loop body under its jump targets, ending in a jump to `after`. */
  private loop(loop: LoweredLoop, body: Block | undefined, statement: TS.Statement, after: number): void {
    if (body !== undefined) this.cur = body;
    this.loops.push(loop);
    this.lower(statement);
    this.loops.pop();
    this.end({ kind: "goto", to: after });
  }

  private lowerVariables(list: TS.VariableDeclarationList, at: TS.Node, exported: boolean): void {
    const { ts } = this;
    for (const d of list.declarations) {
      const original = (d as { original?: TS.Node }).original as TS.VariableDeclaration | undefined;
      if (this.helperDeclarations.has(d) || (original !== undefined && this.helperDeclarations.has(original))) {
        // A helper or a constant: re-declared in every segment rather than carried across cuts.
        this.addHelper(ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList([d], ts.NodeFlags.Const)));
        continue;
      }
      if (exported) for (const name of boundNames(ts, d.name)) this.exportNames.push(this.hoistedOf(this.checker.getSymbolAtLocation(bindingIdentifiers(ts, d.name).find((i) => i.text === name)!)!)?.name ?? name);
      this.assignDeclaration(d.name, d.initializer ?? ts.factory.createIdentifier("undefined"), at);
    }
  }

  /** `const <pattern> = value` at a hoisted position → an assignment into `$v`. */
  private assignDeclaration(name: TS.BindingName, value: TS.Expression, at: TS.Node): void {
    const { ts } = this;
    const f = ts.factory;
    for (const identifier of bindingIdentifiers(ts, name)) this.hoistIdentifier(identifier);
    const target = this.assignmentTarget(name);
    const written = bindingIdentifiers(ts, name).map((i) => this.hoistedOf(this.checker.getSymbolAtLocation(i)!)!.name);
    this.emit(f.createExpressionStatement(f.createAssignment(target, value)), at, written);
  }

  private assignmentTarget(name: TS.BindingName): TS.Expression {
    const { ts } = this;
    const f = ts.factory;
    if (ts.isIdentifier(name)) return vRef(ts, this.hoistedOf(this.checker.getSymbolAtLocation(name)!)!.name);
    if (ts.isObjectBindingPattern(name)) {
      return f.createObjectLiteralExpression(
        name.elements.map((e) => {
          const target = this.assignmentTarget(e.name);
          if (e.dotDotDotToken !== undefined) return f.createSpreadAssignment(target);
          const key = e.propertyName ?? (ts.isIdentifier(e.name) ? e.name : undefined);
          if (key === undefined) throw this.error(e, "a nested pattern needs a property name");
          const withDefault = e.initializer !== undefined ? f.createAssignment(target, e.initializer) : target;
          return f.createPropertyAssignment(key as TS.PropertyName, withDefault);
        }),
      );
    }
    return f.createArrayLiteralExpression(
      name.elements.map((e) => {
        if (ts.isOmittedExpression(e)) return e;
        const target = this.assignmentTarget(e.name);
        if (e.dotDotDotToken !== undefined) return f.createSpreadElement(target);
        return e.initializer !== undefined ? f.createAssignment(target, e.initializer) : target;
      }),
    );
  }

  private addHelper(s: TS.Statement): void {
    const rewritten = this.rewrite(s, false);
    for (const name of rewritten.refs) this.helperRefs.add(name);
    this.helpers.push(rewritten.node as TS.Statement);
  }

  /**
   * A statement as written, rewritten for the segment. What it names counts as READ — the
   * conservative answer for arbitrary code — except an assignment the compiler made itself
   * (`$v.x = …`), whose target is WRITTEN.
   */
  private verbatim(s: TS.Statement, original?: TS.Node, writes: readonly string[] = [], line?: number): void {
    const { ts } = this;
    let target: string | undefined;
    if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = s.expression.left;
      if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === "$v" && left.pos < 0) target = left.name.text;
    }
    if (target !== undefined) {
      const assignment = s as TS.ExpressionStatement & { expression: TS.BinaryExpression };
      const right = this.rewrite(this.ts.factory.createExpressionStatement(assignment.expression.right), true, original);
      const rewritten = this.ts.factory.createExpressionStatement(this.ts.factory.createAssignment(assignment.expression.left, (right.node as TS.ExpressionStatement).expression));
      this.cur.code.push({ statement: rewritten, line: line ?? this.lineOf(original ?? s) });
      this.touch(right.refs, [...writes, target]);
      this.cur.jumps.push(...right.jumps);
      return;
    }
    const rewritten = this.rewrite(s, true, original);
    this.cur.code.push({ statement: rewritten.node as TS.Statement, line: line ?? this.lineOf(original ?? s) });
    this.touch(rewritten.refs, writes);
    this.cur.jumps.push(...rewritten.jumps);
    if (rewritten.returns) {
      this.sawReturn = true;
      this.cur.returns = true;
    }
  }

  /** A synthesized assignment whose value is source — its target is WRITTEN, its value read. */
  private emit(s: TS.Statement, original: TS.Node, writes: readonly string[], line?: number): void {
    this.verbatim(s, original, writes, line);
  }

  /** A fan-out's element, lowered as a machine of its own (SCRIPTS.md §7). */
  private lowerElement(spec: ElementSpec): void {
    this.machine = spec.id + 1;
    this.loops = [];
    this.handlers = [];
    this.finallies = [];
    this.pendingLabels = [];
    const statements = this.mode === "calls" ? this.anfList(spec.statements) : spec.statements;
    for (const s of statements) this.collectHoisting(s);
    this.cur = this.newBlock(this.lineOf(spec.node));
    spec.entry = this.cur.id;
    this.lowerList(statements);
    this.end({ kind: "return", value: undefined, fallthrough: false });
  }

  // --- the rewrite ---------------------------------------------------------------------------------

  /**
   * Rewrite a statement for a segment: hoisted variables become `$v.<name>`, a hook becomes the hook
   * module's export, `llm<T>(…)` becomes `llm.withOutput(<schema>)(…)`, and — where `controlFlow` —
   * a `return` becomes the continuation that ends the state, and a `break`/`continue` that leaves the
   * statement becomes a jump to the block it targets.
   */
  rewrite(node: TS.Node, controlFlow: boolean, original?: TS.Node): { node: TS.Node; refs: Set<string>; jumps: number[]; returns: boolean } {
    const { ts } = this;
    const refs = new Set<string>();
    const jumps: number[] = [];
    let returns = false;
    const loops = this.loops;
    const compiler = this;

    const transformer: TS.TransformerFactory<TS.Node> = (context) => {
      const f = context.factory;
      /** Jump targets defined INSIDE the statement being rewritten, which a `break` there keeps. */
      const local: Array<{ kind: "loop" | "switch" | "label"; label?: string }> = [];
      let functionDepth = 0;

      const jump = (target: number): TS.Statement => {
        jumps.push(target);
        return f.createBlock([f.createExpressionStatement(f.createAssignment(f.createIdentifier("$pc"), f.createNumericLiteral(target))), f.createContinueStatement(f.createIdentifier("$dispatch"))]);
      };

      const visit = (n: TS.Node): TS.Node | undefined => {
        if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return n;
        if (isFunctionBoundary(ts, n)) {
          functionDepth++;
          const saved = local.splice(0);
          let out = ts.visitEachChild(n, visit, context);
          local.push(...saved);
          functionDepth--;
          const names = compiler.schemaParams.get(n);
          if (names !== undefined) out = withSchemaParams(ts, out, names);
          return out;
        }
        if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "$v" && n.pos < 0) {
          refs.add(n.name.text);
          return n;
        }
        if (ts.isIdentifier(n)) return compiler.rewriteIdentifier(n, refs, f);
        if (ts.isShorthandPropertyAssignment(n)) {
          const symbol = compiler.checker.getShorthandAssignmentValueSymbol(n);
          const hoisted = symbol !== undefined ? compiler.hoistedOf(symbol) : undefined;
          if (hoisted !== undefined) {
            refs.add(hoisted.name);
            return f.createPropertyAssignment(n.name.text, vRef(ts, hoisted.name));
          }
          const hook = compiler.hookOf(n.name);
          if (hook !== undefined && compiler.isGlobalHook(n.name)) return f.createPropertyAssignment(n.name.text, hookRef(ts, hook));
          return n;
        }
        if (ts.isCallExpression(n) && n.pos >= 0 && compiler.isDrawCall(n)) return compiler.drawCall(n);
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.pos >= 0) {
          const hook = compiler.hookOf(n.expression);
          if (hook === "workflow") {
            const target = compiler.workflowTarget(n);
            compiler.coarseCalls.set(sanitizeKey(target.stateId.split("/").pop()!), target.stateId);
            return f.createCallExpression(visit(n.expression) as TS.Expression, undefined, [f.createStringLiteral(target.stateId), ...n.arguments.slice(1).map((a) => visit(a) as TS.Expression)]);
          }
          const inferred = (hook === "llm" || hook === "agent") && n.typeArguments === undefined ? compiler.inferredOutput(n) : undefined;
          if (inferred !== undefined) {
            const callee = visit(n.expression) as TS.Expression;
            const typed = f.createCallExpression(f.createPropertyAccessExpression(callee, "withOutput"), undefined, [jsonExpression(f, inferred as JsonValue)]);
            return f.createCallExpression(typed, undefined, n.arguments.map((a) => visit(a) as TS.Expression));
          }
          if ((hook === "llm" || hook === "agent") && n.typeArguments?.[0] !== undefined) {
            const callee = visit(n.expression) as TS.Expression;
            const schema = compiler.schemaExpression(n, f);
            const typed = f.createCallExpression(f.createPropertyAccessExpression(callee, "withOutput"), undefined, [schema]);
            return f.createCallExpression(typed, undefined, n.arguments.map((a) => visit(a) as TS.Expression));
          }
          const imported = compiler.importedAs(n.expression);
          if (imported?.kind === "operation") {
            // Code imported `as: "operation"`: its call is RECORDED, so a replay reads it back rather than running it again.
            // Recording is asynchronous, so the call is AWAITED where it stands — which a synchronous
            // function it stands in cannot do.
            let scope: TS.Node | undefined = n.parent;
            while (scope !== undefined && !ts.isFunctionLike(scope)) scope = scope.parent;
            const isAsync = scope === undefined || (ts.getCombinedModifierFlags(scope as TS.Declaration) & ts.ModifierFlags.Async) !== 0;
            if (!isAsync) throw compiler.error(n, `'${n.expression.text}' is imported as an operation, whose call is recorded and so awaited; call it from an async function`);
            const call = f.createCallExpression(n.expression, undefined, n.arguments.map((a) => visit(a) as TS.Expression));
            const record = f.createCallExpression(hookRef(ts, "recorded"), undefined, [f.createStringLiteral(n.expression.text), f.createArrowFunction(undefined, undefined, [], undefined, undefined, call)]);
            return f.createParenthesizedExpression(f.createAwaitExpression(record));
          }
          const helper = compiler.helperOf(n.expression);
          const names = helper !== undefined ? compiler.schemaParams.get(helper) : undefined;
          if (helper !== undefined && names !== undefined) {
            const args = n.arguments.map((a) => visit(a) as TS.Expression);
            const substitution = compiler.typeSubstitutionOf(n, helper);
            const schemas = names.map((name) => {
              const tp = helper.typeParameters?.find((p) => p.name.text === name);
              const symbol = tp !== undefined ? compiler.checker.getSymbolAtLocation(tp.name) : undefined;
              const type = symbol !== undefined ? substitution.get(symbol) : undefined;
              return type !== undefined ? jsonExpression(f, compiler.schemaOfType(type, n) as JsonValue) : f.createIdentifier("undefined");
            });
            while (args.length < helper.parameters.length) args.push(f.createIdentifier("undefined"));
            return f.createCallExpression(visit(n.expression) as TS.Expression, undefined, [...args, ...schemas]);
          }
        }
        if (controlFlow && functionDepth === 0) {
          if (ts.isReturnStatement(n)) {
            const value = n.expression !== undefined ? (visit(n.expression) as TS.Expression) : undefined;
            const through = compiler.returnThrough();
            if (through !== undefined) return f.createBlock([assign(ts, through.value, value ?? f.createIdentifier("undefined")), jump(through.block)]);
            returns = true;
            return f.createReturnStatement(continuation(f, SCRIPT_RETURN, undefined, value));
          }
          if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
            const label = n.label?.text;
            const isBreak = ts.isBreakStatement(n);
            const kept = label !== undefined ? local.some((l) => l.label === label) : local.some((l) => l.kind === "loop" || (isBreak && l.kind === "switch"));
            if (kept) return n;
            const candidates = [...loops].reverse();
            const target =
              label !== undefined
                ? candidates.find((l) => l.labels.includes(label))
                : isBreak
                  ? candidates.find((l) => l.continueTo >= 0 || (l as LoweredLoop & { isSwitch?: boolean }).isSwitch === true)
                  : candidates.find((l) => l.continueTo >= 0);
            if (target === undefined || (!isBreak && target.continueTo < 0)) throw compiler.error(original ?? n, `\`${isBreak ? "break" : "continue"}${label ? ` ${label}` : ""}\` has no loop to leave`);
            return jump(compiler.leaveTo(isBreak ? target.breakTo : target.continueTo, loops.indexOf(target)));
          }
          if (ts.isLabeledStatement(n)) {
            local.push({ kind: "label", label: n.label.text });
            const out = ts.visitEachChild(n, visit, context);
            local.pop();
            return out;
          }
          if (ts.isIterationStatement(n, false) || ts.isSwitchStatement(n)) {
            local.push({ kind: ts.isSwitchStatement(n) ? "switch" : "loop" });
            const out = ts.visitEachChild(n, visit, context);
            local.pop();
            return out;
          }
        }
        return ts.visitEachChild(n, visit, context);
      };
      return (root) => visit(root) as TS.Node;
    };

    const result = ts.transform(node, [transformer]);
    const out = result.transformed[0]!;
    result.dispose();
    return { node: out, refs, jumps, returns };
  }

  rewriteIdentifier(n: TS.Identifier, refs: Set<string>, f: TS.NodeFactory): TS.Node {
    const { ts } = this;
    if (n.pos < 0) return n; // the compiler's own `$v`, `$rt`, `$pc`
    const parent = n.parent as TS.Node | undefined;
    // Only a REFERENCE is rewritten — never a name being declared, a property, or a label.
    if (parent !== undefined) {
      if ((ts.isPropertyAccessExpression(parent) && parent.name === n) || (ts.isQualifiedName(parent) && parent.right === n)) return n;
      if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === n) return n;
      if ((ts.isBindingElement(parent) && parent.propertyName === n) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return n;
      if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isBindingElement(parent) || ts.isFunctionExpression(parent)) && parent.name === n) return n;
    }
    const symbol = this.checker.getSymbolAtLocation(n);
    if (symbol !== undefined) {
      const hoisted = this.hoistedOf(symbol);
      if (hoisted !== undefined) {
        refs.add(hoisted.name);
        return vRef(ts, hoisted.name);
      }
      // A type parameter a generic helper was handed as a schema (`"phases"`/`"state"` mode).
    }
    if (this.isGlobalHook(n)) return hookRef(ts, this.hookOf(n)!);
    return n;
  }

  /** The schema an `llm<T>` names, as code: a literal, or — for a generic helper's `T` — its schema parameter. */
  schemaExpression(call: TS.CallExpression, f: TS.NodeFactory): TS.Expression {
    const { ts } = this;
    const node = call.typeArguments![0]!;
    if (ts.isTypeReferenceNode(node)) {
      const symbol = this.checker.getSymbolAtLocation(node.typeName);
      const declaration = symbol?.declarations?.[0];
      if (declaration !== undefined && ts.isTypeParameterDeclaration(declaration) && this.schemaParams.has(declaration.parent)) {
        return f.createIdentifier(`$schema_${declaration.name.text}`);
      }
    }
    return jsonExpression(f, this.typeArgumentSchema(call) as JsonValue);
  }

  /** {@link typeSubstitution}, for a call site the rewrite reaches (a generic helper, not inlined). */
  typeSubstitutionOf(call: TS.CallExpression, fn: TS.FunctionLikeDeclaration): Map<TS.Symbol, TS.Type> {
    return this.typeSubstitution(call, fn);
  }

  schemaOfType(type: TS.Type, at: TS.Node): JsonSchema {
    try {
      const withDefs = typeToWireSchema(this.ts, this.checker, type, "a helper's type argument", { defs: true });
      return (withDefs.schema as { type?: unknown }).type === "object" ? withDefs.schema : typeToWireSchema(this.ts, this.checker, type, "a helper's type argument").schema;
    } catch (e) {
      if (e instanceof WireTypeError) throw this.error(at, e.message);
      throw e;
    }
  }

  collectRefs(node: TS.Node, into: Set<string>): void {
    const visit = (n: TS.Node): void => {
      if (this.ts.isIdentifier(n) && n.pos >= 0) {
        // `{ approval }` reads the variable `approval`, but the symbol AT the name is the property's:
        // asked for that, a variable used only in shorthand was never carried to the state that used
        // it, and arrived there undefined (2026-12-06: a conversation's `approval: "accept"` reached the
        // lesson it started as nothing, so the lesson fell back to "propose" and asked).
        const shorthand = n.parent !== undefined && this.ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n;
        const symbol = shorthand ? this.checker.getShorthandAssignmentValueSymbol(n.parent) : this.checker.getSymbolAtLocation(n);
        const hoisted = symbol !== undefined ? this.hoistedOf(symbol) : undefined;
        if (hoisted !== undefined) into.add(hoisted.name);
      } else if (this.ts.isPropertyAccessExpression(n) && this.ts.isIdentifier(n.expression) && n.expression.text === "$v") {
        into.add(n.name.text);
      }
      this.ts.forEachChild(n, visit);
    };
    visit(node);
  }

  // --- documents: the parts only the compiler knows -----------------------------------------------------

  /** Helpers, rewritten, re-declared in every segment. */
  get helperStatements(): readonly TS.Statement[] {
    return this.helpers;
  }

  get helperReads(): ReadonlySet<string> {
    return this.helperRefs;
  }

  get scriptFile(): string {
    return this.file;
  }

  /** What the fallthrough returns: the exports (body mode), the default export, or nothing. */
  fallthroughValue(f: TS.NodeFactory, machine: number): TS.Expression | undefined {
    const { ts } = this;
    if (machine !== 0) return undefined;
    if (this.exportNames.length > 0) return f.createObjectLiteralExpression(this.exportNames.map((n) => f.createPropertyAssignment(n, vRef(ts, n))));
    if (this.defaultExport !== undefined) return vRef(ts, this.defaultExport);
    return undefined;
  }

  /** The preamble every segment carries for what the script imported (SCRIPTS.md §10). */
  importStubs(): string[] {
    const lines: string[] = [];
    // A component, and what only a window provides, is a NAME to the engine: `<Panel/>` describes
    // the element the window draws, and nothing of it runs here (SCRIPTS.md §19).
    for (const [name, declaration] of this.uiImports) {
      const bindings = declaration.importClause?.namedBindings;
      const namespace = bindings !== undefined && this.ts.isNamespaceImport(bindings) && bindings.name.text === name;
      lines.push(namespace ? `const ${name}: any = new Proxy({}, { get: (_t: unknown, k: string | symbol) => String(k) });` : `const ${name}: any = ${JSON.stringify(name)};`);
    }
    for (const name of this.components.keys()) lines.push(`const ${name}: any = ${JSON.stringify(name)};`);
    for (const [name, imported] of this.imported) {
      if (imported.kind === "state") lines.push(`const ${name} = (inputs?: unknown): Promise<any> => $rt.workflow(${JSON.stringify(imported.stateId)}, inputs);`);
      else if (imported.kind === "registry") lines.push(`const ${name} = (...args: unknown[]): Promise<any> => $rt.call(${JSON.stringify(imported.ref)}, ...args);`);
      else if (imported.kind === "data") lines.push(`const ${name}: any = ${JSON.stringify(imported.data)};`);
      else if (imported.kind === "prompt") {
        const template = JSON.stringify(imported.template);
        lines.push(`const ${name}: any = Object.assign((inputs?: Record<string, unknown>) => $rt.llm({ prompt: "", template: ${template}, inputs: inputs ?? {} }), { withOutput: (schema: unknown) => (inputs?: Record<string, unknown>) => $rt.llm.withOutput(schema)({ prompt: "", template: ${template}, inputs: inputs ?? {} }) });`);
      }
    }
    return lines;
  }

  /** The rootOutputs of the root machine — what the function returns, read off the machine's `_return`. */
  rootOutputs(returns: JsonSchema | undefined, returned: (path: string) => string | { $expr: string }, optional = false): Record<string, NamedParameterDecl> {
    const outputs: Record<string, NamedParameterDecl> = {};
    const slot = (schema: JsonSchema | undefined, path: string, isOptional: boolean): NamedParameterDecl =>
      ({
        ...(schema !== undefined && Object.keys(wireForm(schema)).length > 0 ? { schema: wireForm(schema) } : {}),
        ...(isOptional || optional ? { optional: true } : {}),
        binding: returned(path),
      }) as NamedParameterDecl;
    if (this.bodyMode) {
      if (this.exportNames.length > 0) {
        for (const name of this.exportNames) outputs[name] = slot(this.hoistedByName.get(name)?.schema, `.${name}`, false);
        return outputs;
      }
      if (this.defaultExport !== undefined || this.sawReturn) {
        outputs.result = slot(undefined, "", true);
        this.wholeReturn = true;
      }
      return outputs;
    }
    const schema = returns as { type?: unknown; properties?: Record<string, JsonSchema>; required?: string[] } | undefined;
    if (schema === undefined || schema.type === "null") return outputs;
    if (schema.type === "object" && schema.properties !== undefined) {
      for (const [name, property] of Object.entries(schema.properties)) outputs[name] = slot(property, `.${name}`, !(schema.required ?? []).includes(name));
      return outputs;
    }
    outputs.result = slot(returns, "", false);
    this.wholeReturn = true;
    return outputs;
  }

  get returnsWhole(): boolean {
    return this.wholeReturn;
  }

  private checkUnusedPhaseDescriptions(meta: ScriptMeta, phases: readonly string[]): void {
    for (const described of meta.phases ?? []) {
      if (this.mode !== "state" && !phases.includes(described.title)) {
        this.warnings.push(`${this.file}: meta.phases names '${described.title}', which no phase() call reaches`);
      }
    }
  }

  private provenance(): GeneratedProvenance {
    const inputs: Record<string, string> = {};
    for (const sf of this.program.getSourceFiles()) {
      const name = sf.fileName;
      if (name === HOOK_GLOBALS_PATH || name === HOOK_MODULE_PATH || this.program.isSourceFileDefaultLibrary(sf) || name.includes("/node_modules/")) continue;
      inputs[name] = sha256Hex(sf.text);
    }
    // A prompt or data import is read, not compiled — it is an input all the same.
    for (const s of this.sf.statements) {
      if (!this.ts.isImportDeclaration(s) || !this.ts.isStringLiteral(s.moduleSpecifier)) continue;
      const specifier = s.moduleSpecifier.text;
      if (!/\.(md|json|ya?ml)$/i.test(specifier) && importAttributes(this.ts, s).type !== "json") continue;
      const file = this.relative(specifier);
      const text = file !== undefined ? this.options.vfs.read(file) : undefined;
      if (file !== undefined && text !== undefined) inputs[file] = sha256Hex(text);
    }
    return { from: this.file, inputs };
  }

  /**
   * The code the compiled states RUN when they import it — a host gates and freezes these as it does
   * a function module (SPEC §7.5.5). A type-only import, a state, a prompt or data runs nothing.
   */
  private runModules(): string[] {
    const modules = new Set<string>();
    for (const declaration of this.codeImports) {
      if (!this.ts.isStringLiteral(declaration.moduleSpecifier) || declaration.moduleSpecifier.text === HOOK_MODULE) continue;
      let file: string | undefined;
      try {
        file = resolveSpecifier(declaration.moduleSpecifier.text, dirOf(this.file.replace(/\\/g, "/")), this.options);
      } catch {
        file = undefined;
      }
      if (file !== undefined) modules.add(file);
    }
    return [...modules].sort();
  }

  // --- errors and lines ----------------------------------------------------------------------------

  lineOf(node: TS.Node): number {
    let n: TS.Node | undefined = node;
    while (n !== undefined && n.pos < 0) n = (n as { original?: TS.Node }).original ?? undefined;
    if (n === undefined) return this.cur?.line ?? 1;
    return this.sf.getLineAndCharacterOfPosition(n.getStart(this.sf)).line + 1;
  }

  columnOf(node: TS.Node): number {
    return node.pos < 0 ? 1 : this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).character + 1;
  }

  where(node: TS.Node): string {
    return `${this.file}:${this.lineOf(node)}:${this.columnOf(node)}`;
  }

  error(node: TS.Node, message: string): ScriptCompileError {
    // A synthesized node has no position; report it at the file.
    if (node.pos < 0) return new ScriptCompileError(message, this.file, this.lineOf(node));
    const at = this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf));
    return new ScriptCompileError(message, this.file, at.line + 1, at.character + 1);
  }

  get warningsOut(): string[] {
    return this.warnings;
  }
}

// --- machines: blocks → states --------------------------------------------------------------------------

/** The region label of the script's own code before any phase, and of fan-out element `k`. */
const ROOT = "\u0000root";
const elementLabel = (k: number): string => `\u0000element:${k}`;

interface BuildSpec {
  stateId: string;
  meta: ScriptMeta;
  inputs: Record<string, ParameterDecl>;
  returns: JsonSchema | undefined;
  generated: GeneratedProvenance;
  prelude: readonly TS.Statement[];
  imports: readonly TS.ImportDeclaration[];
  rootOutputs: (returned: (path: string) => string | { $expr: string }, optional: boolean) => Record<string, NamedParameterDecl>;
}

/** One STATE a composite holds: its head (the composite's own operation), or a child. */
interface MNode {
  key: string;
  kind: "head" | "call" | "after" | "catch";
  composite: Composite;
  entries: number[];
  site?: CallSite;
  handler?: Handler;
  region: Set<number>;
  /** What it is handed BY VALUE besides its control fields — a call's typed arguments; variables are in the scope. */
  in: Set<string>;
  /** What it hands on by value: the next call's typed arguments, and what a lifted guard on it reads. */
  out: Set<string>;
  exits: MExit[];
  label: string;
  line: number;
  /** The rules its exits became, where lifting found readable guards. */
  lifted?: TransitionDecl[];
}

type MExit =
  | { kind: "node"; node: MNode }
  | { kind: "mount"; mount: Mount }
  | { kind: "composite"; target: Composite; entry: number }
  | { kind: "leave"; next: string; entry?: number };

/** A mount one state exits INTO — a called state or a fan-out — and the state its result goes to. */
interface Mount {
  key: string;
  site: CallSite;
  from: MNode;
  after: MNode;
  element?: Composite;
}

/** A MACHINE: the script's root, a phase, or a fan-out's element — a composite state (SCRIPTS.md §7). */
interface Composite {
  id: string;
  key: string;
  label: string;
  kind: "root" | "phase" | "element";
  region: string;
  head: MNode;
  nodes: MNode[];
  mounts: Mount[];
  phases: Composite[];
  /** The composite's exits, when it is a phase: where it can hand on to. */
  leaves: Map<string, number | undefined>;
  element?: ElementSpec;
  line: number;
  description?: string;
}

class MachineBuilder {
  private readonly ts: typeof TS;
  private readonly sets = new Map<number, Set<string>>();
  private readonly composites = new Map<string, Composite>();
  private readonly liveIn = new Map<number, Set<string>>();
  private readonly phaseKeys = new Map<string, string>();
  private readonly documents: Record<string, StateDef> = {};
  private readonly sourceMap: Record<string, SourceAt> = {};
  private printer!: TS.Printer;
  /** Write tracking (`scriptWrites.ts`): the module's temporaries, the pool of the function being printed, and why its writes cannot be tracked. */
  private temps = { next: 1 };
  private pool = new TempPool(this.temps);
  private untracked: string | undefined;
  /**
   * The variables that live across a cut — live where some state is entered — and so are DECLARED in
   * a scope (SCRIPTS.md §8): each on the state of the machine that owns it, `home`. Every other
   * variable is a plain local of the one segment that uses it.
   */
  private readonly scoped = new Set<string>();
  private readonly home = new Map<string, number>();
  /** The first state each scoped variable is live into — where a refusal names it. */
  private readonly crossesInto = new Map<string, MNode>();

  constructor(
    private readonly c: Compiler,
    private readonly spec: BuildSpec,
  ) {
    this.ts = c.ts;
  }

  build(): { documents: Record<string, StateDef>; sourceMap: Record<string, SourceAt>; phases: string[] } {
    this.printer = this.ts.createPrinter({ removeComments: false });
    this.phaseSets();
    const phases = this.phaseOrder();
    this.nameSteps();
    this.liveness();
    const root = this.composite(ROOT, this.spec.stateId, "", this.spec.meta.name ?? this.spec.meta.label ?? this.spec.stateId.split("/").pop()!, "root", [0], 1);
    for (const phase of phases) {
      const key = this.phaseKeys.get(phase)!;
      const entries = this.c.blocks.filter((b) => b.term?.kind === "phase" && b.term.phase === phase && this.sets.has(b.id)).map((b) => (b.term as { to: number }).to);
      const detail = this.spec.meta.phases?.find((p) => p.title === phase)?.detail;
      const composite = this.composite(phase, `${this.spec.stateId}/${key}`, key, phase, "phase", [...new Set(entries)], this.c.blocks[entries[0]!]?.line ?? 1);
      if (detail !== undefined) composite.description = detail;
      root.phases.push(composite);
    }
    for (const element of this.c.elements) {
      // A handler (SCRIPTS.md §19): a machine of its own, mounted on the root and entered by a rule there.
      if (element.handler !== undefined && element.entry !== undefined) {
        const id = element.handler.id;
        this.composite(elementLabel(element.id), "", `handler_${id}`, `handler: ${id}`, "element", [element.entry], this.c.blocks[element.entry]!.line, element);
        continue;
      }
      if (element.site === undefined || element.entry === undefined) continue;
      const label = `each: ${this.c.sites[element.site]!.label}`;
      this.composite(elementLabel(element.id), "", "", label, "element", [element.entry], this.c.blocks[element.entry]!.line, element);
    }
    // Nodes: one per call (per region it is reached in), per result of a mount, per catch.
    for (const block of this.c.blocks) {
      if (block.term?.kind !== "call") continue;
      const site = this.c.sites[block.term.site]!;
      for (const region of this.sets.get(block.id) ?? []) {
        const composite = this.composites.get(region)!;
        const line = this.c.lineOf(site.node);
        if (site.kind === "prompt" || site.kind === "script") this.node(composite, callKeyOf(site), "call", [block.term.to], site.label, line, site);
        else this.node(composite, `after_${site.id}`, "after", [block.term.to], `after ${site.label}`, line, site);
        if (site.handler !== undefined) this.node(composite, `catch_${site.handler.id}`, "catch", [site.handler.block], "catch", this.c.blocks[site.handler.block]!.line, undefined, site.handler);
      }
    }
    // Element composites live under the composite the fan-out is made in.
    for (const composite of [...this.composites.values()]) {
      for (const node of [composite.head, ...composite.nodes]) node.region = this.region(node);
    }
    for (const composite of this.composites.values()) for (const node of [composite.head, ...composite.nodes]) node.exits = this.exitsOf(node);
    this.flows();
    this.homes();
    for (const composite of this.composites.values()) for (const node of [composite.head, ...composite.nodes]) this.lift(node);
    this.checkScoped();
    this.emitComposite(root, undefined);
    return { documents: this.documents, sourceMap: this.sourceMap, phases };
  }

  // --- regions ---------------------------------------------------------------------------------------

  /** Which region — the script's root, a phase, an element — can be current at the start of each block. */
  private phaseSets(): void {
    const add = (block: number, labels: Iterable<string>): boolean => {
      const set = this.sets.get(block) ?? new Set<string>();
      const before = set.size;
      for (const l of labels) set.add(l);
      this.sets.set(block, set);
      return set.size !== before;
    };
    const work: number[] = [];
    if (this.c.blocks.length > 0) {
      add(0, [ROOT]);
      work.push(0);
    }
    for (const element of this.c.elements) {
      if (element.entry === undefined) continue;
      add(element.entry, [elementLabel(element.id)]);
      work.push(element.entry);
    }
    while (work.length > 0) {
      const id = work.pop()!;
      const block = this.c.blocks[id]!;
      const current = this.sets.get(id)!;
      const flow = (to: number, labels: Iterable<string>): void => {
        if (add(to, labels)) work.push(to);
      };
      for (const j of block.jumps) flow(j, current);
      if (block.handler !== undefined) flow(block.handler.block, current);
      const term = block.term;
      if (term === undefined) continue;
      if (term.kind === "goto") flow(term.to, current);
      else if (term.kind === "branch") {
        flow(term.then, current);
        flow(term.else, current);
      } else if (term.kind === "call") flow(term.to, current);
      else if (term.kind === "phase") flow(term.to, [term.phase]);
    }
  }

  /** The phases, in the order control first reaches them — and their keys. */
  private phaseOrder(): string[] {
    const order: string[] = [];
    for (const block of this.c.blocks) {
      if (block.term?.kind === "phase" && this.sets.has(block.id) && !order.includes(block.term.phase)) order.push(block.term.phase);
    }
    const taken = new Map<string, string>();
    for (const phase of order) {
      const key = phase.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "phase";
      const clash = taken.get(key);
      if (clash !== undefined) throw new ScriptCompileError(`phases '${clash}' and '${phase}' both become the state '${key}' — rename one`, this.c.scriptFile);
      taken.set(key, phase);
      this.phaseKeys.set(phase, key);
    }
    return order;
  }

  /**
   * Key each labelled call's state by its label (SCRIPTS.md §7), as a phase's is by its title: `draft`,
   * and `draft_2` for the next one the script calls that. A key says which step it is in every version
   * of the script, where `call_<n>` says only how many calls are written above it. Two PHASES of one
   * name are refused, since `phase()` is a place you return to; two calls of one name are two calls.
   */
  private nameSteps(): void {
    const regions = new Map<number, Set<string>>();
    for (const block of this.c.blocks) {
      if (block.term?.kind !== "call") continue;
      const at = regions.get(block.term.site) ?? new Set<string>();
      for (const region of this.sets.get(block.id) ?? []) at.add(region);
      regions.set(block.term.site, at);
    }
    // The keys the compiler makes itself, which no name may be taken for.
    const mounts = this.c.sites.filter((s) => s.kind === "mount").map((s) => `${sanitizeKey(s.stateId!.split("/").pop()!)}_${s.id}`);
    const own = (key: string): boolean => /^(input|call|after|catch|map|handler)(_|$)/.test(key) || /^\d/.test(key) || mounts.some((m) => key === m || key.startsWith(`${m}_`));
    const taken = new Set<string>();
    const phaseKeys = new Set(this.phaseKeys.values());
    for (const site of this.c.sites) {
      if (site.key !== undefined || site.named === undefined || (site.kind !== "prompt" && site.kind !== "script")) continue;
      if (!/[a-z0-9]/i.test(site.named)) continue; // nothing a key could be made of: `call_<n>`
      let base = sanitizeKey(site.named).slice(0, 40).replace(/_+$/, "");
      if (own(base)) base = `step_${base}`;
      const inRoot = regions.get(site.id)?.has(ROOT) === true;
      let key = base;
      for (let n = 2; taken.has(key) || own(key) || (inRoot && phaseKeys.has(key)); n++) key = `${base}_${n}`;
      taken.add(key);
      site.key = key;
    }
  }

  private composite(region: string, id: string, key: string, label: string, kind: Composite["kind"], entries: number[], line: number, element?: ElementSpec): Composite {
    const composite = { id, key, label, kind, region, nodes: [], mounts: [], phases: [], leaves: new Map(), line, ...(element !== undefined ? { element } : {}) } as unknown as Composite;
    composite.head = { key: "", kind: "head", composite, entries, region: new Set(), in: new Set(), out: new Set(), exits: [], label, line };
    this.composites.set(region, composite);
    return composite;
  }

  private node(composite: Composite, key: string, kind: MNode["kind"], entries: number[], label: string, line: number, site?: CallSite, handler?: Handler): MNode {
    const existing = composite.nodes.find((n) => n.key === key);
    if (existing !== undefined) return existing;
    const node: MNode = { key, kind, composite, entries, region: new Set(), in: new Set(), out: new Set(), exits: [], label, line, ...(site !== undefined ? { site } : {}), ...(handler !== undefined ? { handler } : {}) };
    composite.nodes.push(node);
    return node;
  }

  /** The blocks a state runs: reachable from its entries, in its region, without crossing a cut. */
  private region(node: MNode): Set<number> {
    const label = node.composite.region;
    const region = new Set<number>();
    const work = [...node.entries];
    while (work.length > 0) {
      const id = work.pop()!;
      if (region.has(id) || !this.sets.get(id)?.has(label)) continue;
      region.add(id);
      const block = this.c.blocks[id]!;
      work.push(...block.jumps);
      if (block.handler !== undefined) work.push(block.handler.block);
      const term = block.term;
      if (term?.kind === "goto") work.push(term.to);
      else if (term?.kind === "branch") work.push(term.then, term.else);
      else if (term?.kind === "phase" && term.phase === label) work.push(term.to);
    }
    return region;
  }

  private exitsOf(node: MNode): MExit[] {
    const composite = node.composite;
    const exits: MExit[] = [];
    const seen = new Set<string>();
    const push = (key: string, exit: MExit): void => {
      if (seen.has(key)) return;
      seen.add(key);
      exits.push(exit);
    };
    for (const id of [...node.region].sort((a, b) => a - b)) {
      const term = this.c.blocks[id]!.term;
      if (term === undefined || term.kind === "return") {
        push("$return", { kind: "leave", next: SCRIPT_RETURN });
        continue;
      }
      if (term.kind === "call") {
        const site = this.c.sites[term.site]!;
        if (site.kind === "prompt" || site.kind === "script") push(callKeyOf(site), { kind: "node", node: composite.nodes.find((n) => n.key === callKeyOf(site))! });
        else push(`mount_${site.id}`, { kind: "mount", mount: this.mount(node, site) });
      } else if (term.kind === "phase" && term.phase !== composite.region) {
        const key = this.phaseKeys.get(term.phase)!;
        if (composite.kind === "root") push(key, { kind: "composite", target: this.composites.get(term.phase)!, entry: term.to });
        else {
          push(key, { kind: "leave", next: key, entry: term.to });
          composite.leaves.set(key, term.to);
        }
      }
    }
    return exits;
  }

  /** The mount a state exits into for a call site — one per state that can make the call. */
  private mount(from: MNode, site: CallSite): Mount {
    const composite = from.composite;
    const existing = composite.mounts.find((m) => m.site === site && m.from === from);
    if (existing !== undefined) return existing;
    const base = site.kind === "map" ? "map" : sanitizeKey(site.stateId!.split("/").pop()!);
    const count = composite.mounts.filter((m) => m.site === site).length;
    const key = `${base}_${site.id}${count > 0 ? `_${count}` : ""}`;
    const after = composite.nodes.find((n) => n.key === `after_${site.id}`)!;
    const mount: Mount = { key, site, from, after };
    if (site.kind === "map") mount.element = this.composites.get(elementLabel(site.element!))!;
    composite.mounts.push(mount);
    return mount;
  }

  // --- what crosses --------------------------------------------------------------------------------

  /**
   * Backward liveness over the blocks. A cut — a call, a `phase()` — is an edge like any other, and it
   * is exactly where a live value has to CROSS into another state.
   */
  private liveness(): void {
    const successors = (b: Block): number[] => {
      const out = [...b.jumps];
      if (b.handler !== undefined) out.push(b.handler.block);
      const t = b.term;
      if (t?.kind === "goto" || t?.kind === "phase" || t?.kind === "call") out.push(t.to);
      else if (t?.kind === "branch") out.push(t.then, t.else);
      return out;
    };
    // A `catch` binding is assigned as its handler is entered — by the segment's own `catch`, or by
    // the catch state's preamble — so it is never live INTO the handler, nor anywhere before it.
    const bound = new Map<number, string>();
    for (const b of this.c.blocks) if (b.handler?.param !== undefined) bound.set(b.handler.block, b.handler.param);
    for (const site of this.c.sites) if (site.handler?.param !== undefined) bound.set(site.handler.block, site.handler.param);
    for (const b of this.c.blocks) {
      const live = new Set([...b.uses, ...this.c.helperReads]);
      const param = bound.get(b.id);
      if (param !== undefined) live.delete(param);
      this.liveIn.set(b.id, live);
    }
    // A fan-out READS, at the call, whatever its element reads from outside it.
    const elementReads = (b: Block): string[] => {
      if (b.term?.kind !== "call") return [];
      const site = this.c.sites[b.term.site]!;
      if (site.kind !== "map") return [];
      const element = this.c.elements[site.element!]!;
      if (element.entry === undefined) return [];
      const params = new Set(element.params.map((p) => p.name));
      return [...this.liveIn.get(element.entry)!].filter((v) => !params.has(v));
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (const b of [...this.c.blocks].reverse()) {
        const into = this.liveIn.get(b.id)!;
        for (const v of elementReads(b)) {
          if (!into.has(v)) {
            into.add(v);
            changed = true;
          }
        }
        const param = bound.get(b.id);
        for (const next of successors(b)) {
          for (const v of this.liveIn.get(next)!) {
            if (!b.defs.has(v) && v !== param && !into.has(v)) {
              into.add(v);
              changed = true;
            }
          }
        }
      }
    }
  }

  private liveAt(blocks: Iterable<number>, without: Array<string | undefined> = []): Set<string> {
    const out = new Set<string>();
    for (const b of blocks) for (const v of this.liveIn.get(b) ?? []) out.add(v);
    for (const w of without) if (w !== undefined) out.delete(w);
    return out;
  }

  /**
   * Which variables live across a cut, and what each state still hands on BY VALUE.
   *
   * A variable live where some state is entered — a call's continuation, the code after a mount, a
   * `catch`, a phase, a fan-out's element — is SCOPED: declared once, on its machine's state, and read
   * and assigned there by every state that names it (SCRIPTS.md §8). Nothing about it is wired. What a
   * state still carries in and out are values that belong to one hand-over: a call's arguments
   * (`_call`, and the typed values a call reads, `inputVars`), a fan-out's items, what it returns, and
   * — added by `lift` — the values a lifted rule reads off its outputs.
   */
  private flows(): void {
    const all = [...this.composites.values()];
    for (const composite of all) {
      for (const node of [composite.head, ...composite.nodes]) {
        if (node.kind === "head" && composite.kind === "root") continue;
        // A call's result and a catch's binding are assigned as the state starts: not live INTO it.
        const assignedAtEntry = node.kind === "call" || node.kind === "after" ? node.site!.target : node.kind === "catch" ? node.handler!.param : undefined;
        // An element's parameters are its inputs: only a LATER state that reads one needs it in a scope.
        const params = node.kind === "head" ? (composite.element?.params.map((p) => p.name) ?? []) : [];
        for (const v of this.liveAt(node.entries, [assignedAtEntry, ...params])) {
          if (this.scoped.has(v)) continue;
          this.scoped.add(v);
          this.crossesInto.set(v, node);
        }
      }
    }
    // What a drawn element reads, and what a handler reads or assigns of the script's own variables,
    // lives in the root's scope whatever its liveness (SCRIPTS.md §19): the element is evaluated again
    // there at every change, and the handler runs as a state of its own, later.
    const root = all.find((c) => c.kind === "root");
    const keep = (v: string, node: MNode | undefined): void => {
      if (this.scoped.has(v) || node === undefined) return;
      this.scoped.add(v);
      this.crossesInto.set(v, node);
    };
    for (const v of this.c.uiScoped) keep(v, root?.head);
    for (const composite of all) {
      if (composite.element?.handler === undefined) continue;
      for (const b of this.c.blocks) {
        if (b.machine !== composite.element.id + 1) continue;
        for (const v of [...b.uses, ...b.defs]) if (this.c.hoistedByName.get(v)?.machine === 0) keep(v, composite.head);
      }
    }
    for (const composite of all) {
      for (const node of [composite.head, ...composite.nodes]) node.in = new Set(node.kind === "call" ? Object.values(node.site!.inputVars ?? {}) : []);
    }
    for (const composite of all) {
      for (const node of [composite.head, ...composite.nodes]) {
        for (const exit of node.exits) {
          if (exit.kind === "node") for (const v of exit.node.in) node.out.add(v);
          else if (exit.kind === "mount") for (const v of Object.values(exit.mount.site.inputVars ?? {})) node.out.add(v);
        }
      }
    }
  }

  /** The machine a composite runs: 0 for the script's root and its phases, `k + 1` for element `k`. */
  private machineOf(composite: Composite): number {
    return composite.kind === "element" ? composite.element!.id + 1 : 0;
  }

  /**
   * The machine each scoped variable belongs to — the innermost one enclosing every machine that
   * names it. A variable the script's body declares is the root's; one only an element names is that
   * element's, so each element has its own; one an element assigns and the body declared is the
   * body's, so every element assigns the one variable (SCRIPTS.md §7).
   */
  private homes(): void {
    const machines = new Map<string, Set<number>>();
    const add = (v: string, machine: number): void => {
      let set = machines.get(v);
      if (set === undefined) machines.set(v, (set = new Set()));
      set.add(machine);
    };
    for (const b of this.c.blocks) for (const v of [...b.uses, ...b.defs]) add(v, b.machine);
    for (const element of this.c.elements) for (const p of element.params) add(p.name, element.id + 1);
    // A variable the script declares belongs where it is declared, wherever it is used (`ref`, read only in an element).
    for (const [v, hoisted] of this.c.hoistedByName) if (hoisted.machine !== undefined) add(v, hoisted.machine);
    const chain = (m: number): number[] => {
      const out: number[] = [];
      for (let at: number | undefined = m; at !== undefined; at = this.c.machineParent.get(at)) out.push(at);
      if (out[out.length - 1] !== 0) out.push(0);
      return out;
    };
    for (const v of this.scoped) {
      const named = [...(machines.get(v) ?? new Set([0]))];
      const others = named.slice(1).map((m) => new Set(chain(m)));
      const home = chain(named[0] ?? 0).find((m) => others.every((c) => c.has(m))) ?? 0;
      this.home.set(v, home);
    }
  }

  /**
   * The variables a root or element state DECLARES (SPEC §4.8): the scoped ones its machine owns,
   * typed as the wiring checker would type them, a parameter's initial value read off its input.
   */
  private varsOf(composite: Composite): Record<string, VarDecl> {
    // A phase runs the root's machine: what it names is declared on the root, around it.
    if (composite.kind === "phase") return {};
    const machine = this.machineOf(composite);
    const params = new Set(composite.element?.params.map((p) => p.name) ?? []);
    const vars: Record<string, VarDecl> = {};
    for (const v of [...this.scoped].sort()) {
      if (this.home.get(v) !== machine) continue;
      const schema = this.wireSchemaOf(v);
      const input = composite.kind === "root" ? this.c.hoistedByName.get(v)?.input : params.has(v) ? v : undefined;
      vars[v] = { ...(schema !== undefined ? { schema } : {}), ...(input !== undefined ? { default: `.inputs.${input}` } : {}) };
    }
    return vars;
  }

  /**
   * What lives across a cut is kept in a scope, so it must be a value a scope can hold (SPEC §4.8):
   * JSON, objects and arrays (shared, cycles and all), `Date`, `Set`, `Map`. A closure, another class
   * instance or a pending promise is refused here, naming the variable — as is a `catch` binding,
   * which holds an `Error`.
   */
  private checkScoped(): void {
    for (const v of this.scoped) {
      const hoisted = this.c.hoistedByName.get(v);
      const node = this.crossesInto.get(v)!;
      if (hoisted?.catchParam === true) {
        throw new ScriptCompileError(
          `the catch binding '${v}' is used after a cut (in '${node.label}'), so a scope would have to keep it — but it holds an Error, which a scope cannot keep. Copy what you need from it (its message, its session) into a variable before the call`,
          this.c.scriptFile,
          node.line,
        );
      }
      if (hoisted?.noHeapForm !== undefined) {
        throw new ScriptCompileError(
          `the variable '${v}' lives across a cut (into '${node.label}'), so its state's scope keeps it — but it holds ${hoisted.noHeapForm}, which a scope cannot keep. Keep it between two calls, or hold a value a scope can: JSON, an object or an array, a Date, a Set or a Map`,
          this.c.scriptFile,
          node.line,
        );
      }
    }
  }

  // --- readable guards -------------------------------------------------------------------------------

  /**
   * LIFT a state's exits into guards a person could have written (SCRIPTS.md §6.2): when its code is a
   * tree of branches whose conditions are expressions over its outputs — boolean-typed, and not touched
   * by any code between the branch and the exit — each exit's rule is the conjunction of the conditions
   * on its path, instead of the continuation's `_next`.
   */
  private lift(node: MNode): void {
    if (node.entries.length !== 1) return;
    const composite = node.composite;
    // A name in its code resolves to the variable of the machine it runs in.
    this.c.machine = this.c.blocks[node.entries[0]!]!.machine;
    type Tree = { kind: "leaf"; exit: MExit } | { kind: "branch"; cond: TS.Expression; then: Tree; else: Tree };
    const failure = Symbol("unliftable");
    const exitOf = (term: Terminator | undefined): MExit | undefined => {
      if (term === undefined || term.kind === "return") return node.exits.find((e) => e.kind === "leave" && e.next === SCRIPT_RETURN);
      if (term.kind === "call") {
        const site = this.c.sites[term.site]!;
        return node.exits.find((e) => (e.kind === "node" && e.node.site === site) || (e.kind === "mount" && e.mount.site === site));
      }
      if (term.kind === "phase") {
        const key = this.phaseKeys.get(term.phase);
        return node.exits.find((e) => (e.kind === "composite" && e.target.key === key) || (e.kind === "leave" && e.next === key));
      }
      return undefined;
    };
    const touchedBelow = new Map<Tree, Set<string>>();
    const decide = (start: number, visited: Set<number>): Tree => {
      let id = start;
      const touched = new Set<string>();
      for (;;) {
        if (visited.has(id)) throw failure;
        visited.add(id);
        const block = this.c.blocks[id]!;
        // A `return` inside the block's code ends the state where no terminator shows it.
        if (block.handler !== undefined || block.jumps.length > 0 || block.returns === true) throw failure;
        for (const { statement } of block.code) this.c.collectRefs(statement, touched);
        const term = block.term;
        if (term?.kind === "goto" || (term?.kind === "phase" && term.phase === composite.region)) {
          id = term.to;
          continue;
        }
        if (term?.kind === "branch") {
          const then = decide(term.then, new Set(visited));
          const otherwise = decide(term.else, new Set(visited));
          const below = new Set([...(touchedBelow.get(then) ?? []), ...(touchedBelow.get(otherwise) ?? [])]);
          const tree: Tree = { kind: "branch", cond: term.cond, then, else: otherwise };
          touchedBelow.set(tree, new Set([...below, ...touched]));
          // The condition must still mean at the exit what it meant at the branch.
          const reads = new Set<string>();
          this.c.collectRefs(term.cond, reads);
          for (const r of reads) if (below.has(r)) throw failure;
          return tree;
        }
        const exit = exitOf(term);
        if (exit === undefined) throw failure;
        const leaf: Tree = { kind: "leaf", exit };
        touchedBelow.set(leaf, touched);
        return leaf;
      }
    };
    let tree: Tree;
    try {
      tree = decide(node.entries[0]!, new Set());
    } catch (e) {
      if (e === failure) return;
      throw e;
    }
    if (tree.kind === "leaf") return;
    const prefix = this.prefixOf(node);
    const paths: Array<{ guards: string[]; exit: MExit }> = [];
    const reads = new Set<string>();
    const walk = (t: Tree, guards: string[]): boolean => {
      if (t.kind === "leaf") {
        paths.push({ guards, exit: t.exit });
        return true;
      }
      if (!this.isBoolean(t.cond)) return false;
      const translated = this.translate(t.cond, prefix, reads);
      if (translated === undefined) return false;
      return walk(t.then, [...guards, translated]) && walk(t.else, [...guards, `!(${translated})`]);
    };
    if (!walk(tree, [])) return;
    for (const r of reads) {
      if (this.c.hoistedByName.get(r)?.unrepresentable !== undefined) return;
      node.out.add(r);
    }
    node.lifted = paths.map((p, i) => ({ ...this.ruleFor(node, p.exit), name: `${this.ruleName(p.exit)}${paths.filter((q) => q.exit === p.exit).length > 1 ? `_${i}` : ""}`, when: p.guards.join(" && ") }));
  }

  private isBoolean(cond: TS.Expression): boolean {
    const { ts } = this;
    const e = unwrap(ts, cond);
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken].includes(k)) return true;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken) return this.isBoolean(e.left) && this.isBoolean(e.right);
    }
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return this.isBoolean(e.operand);
    if (e.pos < 0) return false;
    const type = this.c.checker.getTypeAtLocation(e);
    return (type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) !== 0;
  }

  /** A JavaScript condition as an hw expression over a state's outputs — a safe subset, or `undefined`. */
  private translate(e: TS.Expression, prefix: string, reads: Set<string>): string | undefined {
    const { ts } = this;
    const K = ts.SyntaxKind;
    if (ts.isParenthesizedExpression(e)) {
      const inner = this.translate(e.expression, prefix, reads);
      return inner === undefined ? undefined : `(${inner})`;
    }
    if (ts.isAsExpression(e) || ts.isNonNullExpression(e)) return this.translate(e.expression, prefix, reads);
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "$v" && e.expression.pos < 0) {
      reads.add(e.name.text);
      return `${prefix}.${e.name.text}`;
    }
    if (ts.isIdentifier(e)) {
      if (e.pos < 0) return undefined;
      const symbol = this.c.checker.getSymbolAtLocation(e);
      const hoisted = symbol !== undefined ? this.c.hoistedOf(symbol) : undefined;
      if (hoisted === undefined) return undefined;
      reads.add(hoisted.name);
      return `${prefix}.${hoisted.name}`;
    }
    if (ts.isNumericLiteral(e)) return e.text;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return `'${e.text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    if (e.kind === K.TrueKeyword) return "true";
    if (e.kind === K.FalseKeyword) return "false";
    if (e.kind === K.NullKeyword) return "null";
    if (ts.isPropertyAccessExpression(e)) {
      const object = this.translate(e.expression, prefix, reads);
      return object === undefined || !/^[A-Za-z_][\w]*$/.test(e.name.text) ? undefined : `${object}.${e.name.text}`;
    }
    if (ts.isElementAccessExpression(e)) {
      const object = this.translate(e.expression, prefix, reads);
      const index = unwrap(ts, e.argumentExpression);
      if (object === undefined || !(ts.isNumericLiteral(index) || ts.isStringLiteral(index))) return undefined;
      return `${object}[${ts.isNumericLiteral(index) ? index.text : `'${index.text}'`}]`;
    }
    if (ts.isPrefixUnaryExpression(e) && (e.operator === K.ExclamationToken || e.operator === K.MinusToken)) {
      const operand = this.translate(e.operand, prefix, reads);
      return operand === undefined ? undefined : `${e.operator === K.ExclamationToken ? "!" : "-"}${operand}`;
    }
    if (ts.isBinaryExpression(e)) {
      const ops: Partial<Record<number, string>> = {
        [K.EqualsEqualsEqualsToken]: "===",
        [K.ExclamationEqualsEqualsToken]: "!==",
        [K.LessThanToken]: "<",
        [K.LessThanEqualsToken]: "<=",
        [K.GreaterThanToken]: ">",
        [K.GreaterThanEqualsToken]: ">=",
        [K.AmpersandAmpersandToken]: "&&",
        [K.BarBarToken]: "||",
        [K.PlusToken]: "+",
        [K.MinusToken]: "-",
        [K.AsteriskToken]: "*",
        [K.SlashToken]: "/",
      };
      const op = ops[e.operatorToken.kind];
      if (op === undefined) return undefined;
      const left = this.translate(e.left, prefix, reads);
      const right = this.translate(e.right, prefix, reads);
      return left === undefined || right === undefined ? undefined : `${left} ${op} ${right}`;
    }
    return undefined;
  }

  // --- rules -----------------------------------------------------------------------------------------

  /** How a state's outputs are read in the composite that holds it. */
  private prefixOf(node: MNode): string {
    return node.kind === "head" ? ".operation.output" : `.children.${node.key}.output`;
  }

  private keyOf(exit: MExit): string {
    if (exit.kind === "node") return exit.node.key;
    if (exit.kind === "mount") return exit.mount.key;
    if (exit.kind === "composite") return exit.target.key;
    return exit.next;
  }

  private ruleName(exit: MExit): string {
    return exit.kind === "leave" && exit.next === SCRIPT_RETURN ? "return" : `to_${this.keyOf(exit)}`;
  }

  /** The rule an exit is — its target and what it hands over; the guard is the caller's. */
  private ruleFor(node: MNode, exit: MExit): TransitionDecl {
    const pre = this.prefixOf(node);
    const vars = (names: Iterable<string>): Record<string, string> => Object.fromEntries([...names].sort().map((v) => [v, `${pre}.${v}`]));
    if (exit.kind === "node") {
      return { to: exit.node.key, inputs: { ...vars(exit.node.in), ...(exit.node.kind === "call" ? { [CALL_INPUT]: `${pre}.${CALL_INPUT}` } : {}) } } as unknown as TransitionDecl;
    }
    if (exit.kind === "mount") {
      const site = exit.mount.site;
      if (site.kind === "map") return { to: exit.mount.key } as TransitionDecl;
      const inputs = Object.fromEntries(Object.entries(site.inputVars ?? {}).map(([name, v]) => [name, `${pre}.${v}`]));
      return { to: exit.mount.key, inputs } as unknown as TransitionDecl;
    }
    if (exit.kind === "composite") {
      return { to: exit.target.key, inputs: { [SCRIPT_CONTROL.entry]: `${pre}.${SCRIPT_CONTROL.entry}` } } as unknown as TransitionDecl;
    }
    return { to: "terminate.success" } as TransitionDecl;
  }

  /** A state's rules: its exits, guarded by the continuation's `_next` — or lifted — and its failure. */
  private rulesOf(node: MNode): TransitionDecl[] {
    const pre = this.prefixOf(node);
    const rules: TransitionDecl[] = node.lifted ?? node.exits.map((exit) => ({ name: this.ruleName(exit), when: `${pre}.${SCRIPT_CONTROL.next} === '${this.keyOf(exit)}'`, ...this.ruleFor(node, exit) }) as TransitionDecl);
    if (node.kind === "call" && node.site!.handler !== undefined) {
      const handler = node.composite.nodes.find((n) => n.key === `catch_${node.site!.handler!.id}`)!;
      const self = `.children.${node.key}`;
      rules.push({
        name: "catch",
        // The CALL failed — not the code after it, which catches its own throws.
        when: `${self}.outcome === 'error' && ${self}.operation[0].outcome === 'error'`,
        to: handler.key,
        inputs: {
          [ERROR_INPUT]: `${self}.failure`,
          ...(node.site!.withSession === true ? { [ERROR_SESSION_INPUT]: `${self}.operation[0].usage.sessionRef` } : {}),
        },
      } as unknown as TransitionDecl);
    }
    return rules;
  }

  /** The rules on a mount: its result handed to the state after it, and — in a `try` — its failure to the `catch`. */
  private mountRules(mount: Mount): TransitionDecl[] {
    const self = `.children.${mount.key}`;
    const result = mount.site.kind === "map" ? `${self}.output.${SCRIPT_CONTROL.returned}` : mount.site.whole !== undefined ? `${self}.output.${mount.site.whole}` : `${self}.output`;
    const rules: TransitionDecl[] = [
      { name: "then", to: mount.after.key, inputs: { [RESULT_INPUT]: result } } as unknown as TransitionDecl,
    ];
    if (mount.site.handler !== undefined) {
      const handler = mount.from.composite.nodes.find((n) => n.key === `catch_${mount.site.handler!.id}`)!;
      rules.push({
        name: "catch",
        when: `${self}.outcome === 'error'`,
        to: handler.key,
        inputs: { [ERROR_INPUT]: `${self}.failure` },
      } as unknown as TransitionDecl);
    }
    return rules;
  }

  // --- documents -------------------------------------------------------------------------------------

  private emitComposite(composite: Composite, parent: Composite | undefined): void {
    if (composite.kind === "element") composite.id = `${parent!.id}/${composite.key}`;
    const spec = this.spec;
    const children: Record<string, ChildDecl> = {};
    for (const node of composite.nodes) {
      children[node.key] = { transitions: this.rulesOf(node) } as ChildDecl;
      this.emitNode(node);
    }
    for (const mount of composite.mounts) {
      if (mount.element !== undefined) {
        if (mount.element.key === "") mount.element.key = mount.key;
        const element = mount.element;
        const from = this.prefixOf(mount.from);
        const inputs: Record<string, unknown> = {};
        for (const p of element.element!.params) inputs[p.name] = p.from === "item" ? { $expr: `${from}.${ITEMS_OUTPUT}`, each: true } : ".each.index";
        if (!this.documents[`${composite.id}/${element.key}`]) this.emitComposite(element, composite);
        children[mount.key] = {
          state: element.id,
          async: true,
          inputs,
          ...(mount.site.failureValue ? { failureValue: null } : {}),
          transitions: this.mountRules(mount),
        } as unknown as ChildDecl;
      } else {
        children[mount.key] = { state: mount.site.stateId!, called: true, transitions: this.mountRules(mount) } as ChildDecl;
      }
    }
    // A `.tsx` script's handlers (SCRIPTS.md §19): each a machine mounted on the root, entered — beside
    // whatever the script is doing — when a component calls it.
    const handlerRules: TransitionDecl[] = [];
    if (composite.kind === "root") {
      for (const handler of this.composites.values()) {
        const id = handler.element?.handler?.id;
        if (id === undefined) continue;
        this.emitComposite(handler, composite);
        children[handler.key] = { state: handler.id, async: true } as ChildDecl;
        handlerRules.push({
          name: `handler ${id}`,
          when: `on_user_event('${UI_HANDLER_EVENT}', { handler: '${id}' })`,
          to: handler.key,
          inputs: { [ARGS_INPUT]: ".event.args", [BOUND_INPUT]: ".event.bound" },
        } as unknown as TransitionDecl);
      }
    }
    for (const phase of composite.phases) {
      const rules: TransitionDecl[] = [];
      for (const [next] of phase.leaves) {
        const target = composite.phases.find((p) => p.key === next);
        if (target === undefined) continue;
        rules.push({
          name: `to_${next}`,
          when: `.children.${phase.key}.output.${SCRIPT_CONTROL.next} === '${next}'`,
          to: next,
          inputs: { [SCRIPT_CONTROL.entry]: `.children.${phase.key}.output.${SCRIPT_CONTROL.entry}` },
        } as unknown as TransitionDecl);
      }
      if (this.canReturn(phase)) rules.push({ name: "return", when: `.children.${phase.key}.output.${SCRIPT_CONTROL.next} === '${SCRIPT_RETURN}'`, to: "terminate.success" } as TransitionDecl);
      children[phase.key] = { transitions: rules } as ChildDecl;
      this.emitComposite(phase, composite);
    }

    // In the coarse modes a called state is entered by the code, not a rule: it is mounted on the root
    // only so the bundle holds it and the validator sees it.
    if (composite.kind === "root" && this.c.mode !== "calls") {
      for (const [key, stateId] of this.c.coarseCalls) if (children[key] === undefined) children[key] = { state: stateId, called: true } as ChildDecl;
    }
    const hasChildren = Object.keys(children).length > 0;
    const at: SourceAt = { line: composite.line, column: 1 };
    const doc: Record<string, unknown> = {};
    let outputs: Record<string, NamedParameterDecl>;
    let inputs: Record<string, ParameterDecl>;
    if (composite.kind === "root") {
      const returning = this.returners(composite);
      outputs = spec.rootOutputs((path) => this.chain(returning, `${SCRIPT_CONTROL.returned}${path}`), returning.length > 1 || returning[0]?.pre !== ".operation.output");
      inputs = spec.inputs;
      Object.assign(doc, rootProperties(spec.meta, spec.stateId));
    } else {
      doc.label = composite.label;
      if (composite.description !== undefined) doc.description = composite.description;
      inputs = composite.kind === "phase" ? { [SCRIPT_CONTROL.entry]: { schema: { type: "integer" } as JsonSchema, optional: true } } : {};
      // An element's parameters are fed one item of a list each, so they are typed by what they hold.
      const params = new Set(composite.element?.params.map((p) => p.name) ?? []);
      for (const p of params) inputs[p] = { optional: true };
      if (composite.element?.handler !== undefined) {
        inputs[ARGS_INPUT] = { optional: true, description: "What the component called the handler with." };
        inputs[BOUND_INPUT] = { optional: true, description: "What the handler closed over that is no variable, as the element was drawn." };
      }
      const leaving = this.leavers(composite);
      outputs = {};
      const fields = composite.kind === "phase" ? [SCRIPT_CONTROL.next, SCRIPT_CONTROL.entry, SCRIPT_CONTROL.returned] : [SCRIPT_CONTROL.returned];
      for (const field of fields) {
        outputs[field] = { ...(this.hoistedSchema(field, composite) ?? {}), optional: true, binding: this.chain(leaving, field) } as NamedParameterDecl;
      }
    }
    // What lives across a cut in this machine, declared on its state (SCRIPTS.md §8).
    const vars = this.varsOf(composite);
    Object.assign(doc, {
      inputs,
      ...(Object.keys(vars).length > 0 ? { vars } : {}),
      ...(Object.keys(outputs).length > 0 ? { outputs } : {}),
      operation: { script: { code: this.module(composite.head), file: this.c.scriptFile }, output: this.continuationOutput(composite.head.out, composite) },
      // The rules after the composite's own code answer that code finishing — once, in the round it
      // triggers (`after: "operation"`), never in a later round that finds nothing else to do.
      ...(hasChildren ? { children, sequence: [], transitions: [...this.rulesOf(composite.head).map((rule) => ({ ...rule, after: "operation" as const })), ...handlerRules] } : {}),
      generated: {
        ...spec.generated,
        at,
        ...(composite.kind === "root" && this.c.returnsWhole ? { whole: "result" } : {}),
        ...(composite.kind === "root" && this.c.ui !== undefined ? { ui: this.c.ui } : {}),
      },
    });
    if (composite.kind === "root") {
      if (spec.meta.environment !== undefined) doc.environment = spec.meta.environment;
      if (spec.meta.limits !== undefined) doc.limits = spec.meta.limits;
    }
    this.documents[composite.id] = doc as StateDef;
    this.sourceMap[composite.id] = at;
  }

  /** A child state: a call — the call, then the code after it — or the code after a mount, or a catch. */
  private emitNode(node: MNode): void {
    const id = `${node.composite.id}/${node.key}`;
    const at: SourceAt = { line: node.line, column: 1 };
    const inputs: Record<string, ParameterDecl> = {};
    if (node.kind === "call") inputs[CALL_INPUT] = { optional: true, description: "The call's arguments." };
    if (node.kind === "after") inputs[RESULT_INPUT] = { optional: true, description: "What the call returned." };
    if (node.kind === "catch") {
      inputs[ERROR_INPUT] = { optional: true, description: "Why the call failed." };
      // Untyped, as `_error` is: `usage` is the executor's measurement record, and the code checks it is a string.
      inputs[ERROR_SESSION_INPUT] = { optional: true, description: "Where a failed call that asked for its session ended its conversation." };
    }
    for (const v of [...node.in].sort()) inputs[v] = this.slotOf(v);
    const tail = { script: { code: this.module(node), file: this.c.scriptFile }, output: this.continuationOutput(node.out, node.composite) };
    let doc: Record<string, unknown>;
    if (node.kind === "call") {
      const site = node.site!;
      const call =
        site.kind === "prompt"
          ? { ...site.op }
          : { script: { code: this.callModule(site), file: this.c.scriptFile }, output: { value: { kind: "json", ...(site.resultSchema !== undefined && !hasDefs(site.resultSchema) ? { schema: withoutUnions(site.resultSchema as JsonValue) } : {}) } } };
      // A prompt operation's object result also carries the engine's `session` (SPEC §6.1) — not the
      // call's answer, so the code is handed the answer without it, unless the call asked for one.
      const declaresSession = JSON.stringify(site.resultSchema ?? {}).includes('"session"');
      const object = (site.resultSchema as { type?: unknown } | undefined)?.type === "object";
      // `withSession`: the answer, and the position the call ENDED at — which the session layer reports
      // on the call's metrics (`sessionRef`), and so on its node's `usage`, whatever the answer's shape.
      const valueObject = site.withSession === true && ((site.resultSchema as { properties?: { value?: { type?: unknown } } } | undefined)?.properties?.value?.type === "object");
      const result =
        site.kind === "prompt" && site.withSession === true
          ? {
              $expr: `{ value: ${site.unwrap ? ".operation[0].output.value" : valueObject ? "omit(.operation[0].output, ['session'])" : ".operation[0].output"}, session: { id: .operation[0].usage.sessionRef } }`,
            }
          : site.kind === "prompt" && site.unwrap
            ? ".operation[0].output.value"
            : site.kind === "prompt" && object && !declaresSession
              ? { $expr: "omit(.operation[0].output, ['session'])" }
              : ".operation[0].output";
      const outputs: Record<string, NamedParameterDecl> = {};
      for (const field of [SCRIPT_CONTROL.next, SCRIPT_CONTROL.entry, SCRIPT_CONTROL.returned, CALL_INPUT, ITEMS_OUTPUT, ...[...node.out].sort()]) {
        outputs[field] = { ...(this.hoistedSchema(field, node.composite) ?? {}), ...(field === SCRIPT_CONTROL.next ? {} : { optional: true }), binding: `.operation[1].output.${field}` } as NamedParameterDecl;
      }
      doc = { label: node.label, inputs, outputs, operation: [call, { ...tail, input: { [RESULT_INPUT]: { binding: result } } }] };
      // How the call is drawn (`renderUI`) — for whatever shows the run; the engine never reads it.
      if (site.present !== undefined) doc.present = site.present;
    } else {
      doc = { label: node.label, inputs, outputs: this.nodeOutputs(node.out, node.composite), operation: tail };
    }
    doc.generated = { ...this.spec.generated, at };
    this.documents[id] = doc as StateDef;
    this.sourceMap[id] = at;
  }

  private nodeOutputs(vars: ReadonlySet<string>, composite: Composite): Record<string, NamedParameterDecl> {
    const outputs: Record<string, NamedParameterDecl> = {
      [SCRIPT_CONTROL.next]: { schema: { type: "string" } as JsonSchema, description: "Where this state hands on to, or '$return'." },
      [SCRIPT_CONTROL.entry]: { schema: { type: "integer" } as JsonSchema, optional: true },
      [SCRIPT_CONTROL.returned]: { ...(this.returnSchema(composite) ?? {}), optional: true, description: "What the script returned, when it returned here." },
      [CALL_INPUT]: { optional: true, description: "The arguments of the call this state hands on to." },
      [ITEMS_OUTPUT]: { schema: ITEMS_SCHEMA, optional: true, description: "The items of the fan-out this state hands on to." },
    };
    for (const v of [...vars].sort()) outputs[v] = this.slotOf(v);
    return outputs;
  }

  /** What `_return` carries: the script's return type — or, in a fan-out's element, whatever the element returns. */
  private returnSchema(composite: Composite): { schema: JsonSchema } | undefined {
    if (composite.kind === "element") return undefined;
    const returns = this.spec.returns;
    if (returns === undefined) return undefined;
    const widened = wireForm(returns);
    return Object.keys(widened).length > 0 ? { schema: widened } : undefined;
  }

  private hoistedSchema(field: string, composite: Composite): { schema: JsonSchema } | undefined {
    if (field === SCRIPT_CONTROL.next) return { schema: { type: "string" } as JsonSchema };
    if (field === SCRIPT_CONTROL.entry) return { schema: { type: "integer" } as JsonSchema };
    if (field === SCRIPT_CONTROL.returned) return this.returnSchema(composite);
    if (field === ITEMS_OUTPUT) return { schema: ITEMS_SCHEMA };
    if (CONTROL_NAMES.has(field)) return undefined;
    const schema = this.wireSchemaOf(field);
    return schema !== undefined ? { schema } : undefined;
  }

  private slotOf(v: string): ParameterDecl {
    const schema = this.wireSchemaOf(v);
    return { ...(schema !== undefined ? { schema } : {}), optional: true };
  }

  /**
   * A variable's type as a state declares it, or hands it on by value. A UNION inside it is widened to "anything": the
   * wiring checker does not reason about unions yet (§6.2), and both ends of every wire the compiler
   * makes are the same variable, so nothing is lost that the checker could have used.
   */
  private wireSchemaOf(v: string): JsonSchema | undefined {
    const schema = this.c.hoistedByName.get(v)?.schema;
    if (schema === undefined || hasDefs(schema)) return undefined;
    const widened = wireForm(schema);
    return Object.keys(widened).length > 0 ? widened : undefined;
  }

  /** The continuation a state's code returns, typed — what `.operation.output` reads (SCRIPTS.md §6.2). */
  private continuationOutput(vars: ReadonlySet<string>, composite: Composite): Record<string, ParameterDecl> {
    const properties: Record<string, JsonValue> = {
      [SCRIPT_CONTROL.next]: { type: "string" },
      [SCRIPT_CONTROL.entry]: { type: "integer" },
      [SCRIPT_CONTROL.returned]: (this.returnSchema(composite)?.schema ?? {}) as JsonValue,
      [CALL_INPUT]: {},
      [ITEMS_OUTPUT]: ITEMS_SCHEMA as JsonValue,
    };
    for (const v of [...vars].sort()) properties[v] = (this.wireSchemaOf(v) ?? {}) as JsonValue;
    return { continuation: { kind: "json", schema: { type: "object", properties, required: [SCRIPT_CONTROL.next] } as unknown as JsonSchema } };
  }

  /** The states of a composite that can end it — and the `_next` values they end it with. */
  private leavers(composite: Composite): Array<{ pre: string; nexts: string[] }> {
    const out: Array<{ pre: string; nexts: string[] }> = [];
    for (const node of [composite.head, ...composite.nodes]) {
      const nexts = node.exits.filter((e): e is Extract<MExit, { kind: "leave" }> => e.kind === "leave").map((e) => e.next);
      if (nexts.length > 0) out.push({ pre: this.prefixOf(node), nexts });
    }
    return out;
  }

  /** The states — and, for the root, the phases — that can return from the script. */
  private returners(root: Composite): Array<{ pre: string; nexts: string[] }> {
    const out = this.leavers(root).filter((l) => l.nexts.includes(SCRIPT_RETURN)).map((l) => ({ pre: l.pre, nexts: [SCRIPT_RETURN] }));
    for (const phase of root.phases) if (this.canReturn(phase)) out.push({ pre: `.children.${phase.key}.output`, nexts: [SCRIPT_RETURN] });
    return out;
  }

  private canReturn(composite: Composite): boolean {
    return [composite.head, ...composite.nodes].some((n) => n.exits.some((e) => e.kind === "leave" && e.next === SCRIPT_RETURN));
  }

  /** A field of whichever state ended a composite: the one whose `_next` says it ended it. */
  private chain(candidates: Array<{ pre: string; nexts: string[] }>, field: string): string | { $expr: string } {
    const nested = field.includes(".");
    if (candidates.length === 0) return nested ? { $expr: `.operation.output.${field}` } : `.operation.output.${field}`;
    if (candidates.length === 1) return nested ? { $expr: `${candidates[0]!.pre}.${field}` } : `${candidates[0]!.pre}.${field}`;
    let expr = `${candidates[candidates.length - 1]!.pre}.${field}`;
    for (const candidate of candidates.slice(0, -1).reverse()) {
      const cond = candidate.nexts.map((n) => `${candidate.pre}.${SCRIPT_CONTROL.next} === '${n}'`).join(" || ");
      expr = `(${cond}) ? ${candidate.pre}.${field} : ${expr}`;
    }
    return { $expr: expr };
  }

  // --- code ------------------------------------------------------------------------------------------

  /**
   * A node as code — its variables read off the scope, and every write it makes TOUCHED (SPEC §4.8,
   * `scriptWrites.ts`), its temporaries taken from `pool`: those of the function it is printed into.
   */
  private print(node: TS.Node, pool: TempPool = this.pool): string {
    const tracked = instrumentWrites(this.ts, this.scopeRefs(node), this.c, pool, this.temps);
    if (tracked.untracked !== undefined) this.untracked ??= tracked.untracked;
    return this.printer.printNode(this.ts.EmitHint.Unspecified, tracked.node, this.c.sf);
  }

  /** Start a module: no temporary taken yet, and nothing found that its writes cannot be tracked through. */
  private startModule(): void {
    this.temps = { next: 1 };
    this.pool = new TempPool(this.temps);
    this.untracked = undefined;
  }

  /** `var <temporaries>;` for a function's pool — nothing when it took none. */
  private tempsLine(pool: TempPool, indent: string): string[] {
    return pool.names.length > 0 ? [`${indent}var ${pool.names.map((name) => `${name}: any`).join(", ")};`] : [];
  }

  /** The module's last line: whether the engine may trust its touches (`ScriptSegments.load`). */
  private tracksLine(): string[] {
    return [
      ...(this.untracked !== undefined ? [`// Writes are not tracked here: ${this.untracked.replace(/\s+/g, " ")} — the engine walks what this code reads.`] : []),
      `export const $tracksWrites = ${this.untracked === undefined};`,
    ];
  }

  /**
   * The compiler's `$v.x` for a variable that lives across a cut becomes `$scope.x`: read through the
   * scope's prototype chain, assigned where it is declared (SPEC §4.8). Every other `$v.x` is a local
   * of the segment, or one of its inputs.
   */
  private scopeRefs<T extends TS.Node>(node: T): T {
    const { ts } = this;
    if (this.scoped.size === 0) return node;
    const scoped = this.scoped;
    const result = ts.transform(node, [
      (context) => (root) => {
        const visit = (n: TS.Node): TS.Node => {
          if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "$v" && n.expression.pos < 0 && ts.isIdentifier(n.name) && scoped.has(n.name.text)) {
            return context.factory.createPropertyAccessExpression(context.factory.createIdentifier("$scope"), n.name.text);
          }
          return ts.visitEachChild(n, visit, context);
        };
        return visit(root) as T;
      },
    ]);
    const out = result.transformed[0]!;
    result.dispose();
    return out;
  }

  /** The module preamble every segment shares: the imports, the hooks, what the script imported, its static code. */
  private preamble(heading: string): string[] {
    const lines: string[] = [`// Generated from ${this.c.scriptFile} — ${heading}. Edit the script, not this.`];
    for (const i of this.spec.imports) lines.push(this.print(i));
    lines.push(`import * as $rt from ${JSON.stringify(HOOK_MODULE)};`);
    lines.push(...this.c.importStubs());
    // The module's own code: its temporaries are the module's.
    const prelude = this.spec.prelude.map((s) => this.print(this.c.rewrite(s, false).node, this.pool));
    lines.push(...this.tempsLine(this.pool, ""), ...prelude);
    // Every element the script draws (SCRIPTS.md §19), evaluated over the drawing's scope (`$scope`)
    // and what it closed over (`$c`) — here, and again at every change of a variable it read.
    for (const draw of this.c.drawList) {
      const pool = new TempPool(this.temps);
      const body = [...this.c.helperStatements.map((h) => this.print(h, pool)), `  return (${this.print(draw.node, pool)});`];
      lines.push(`export function $element_${draw.id}($scope: any, $c: any): any {`);
      lines.push("  const $v: any = $scope;");
      lines.push(...this.tempsLine(pool, "  "), ...body);
      lines.push("}");
    }
    return lines;
  }

  /** The code a state runs: its region's blocks as a `switch`, entered at its entry. */
  private module(node: MNode): string {
    const { ts } = this;
    const f = ts.factory;
    const composite = node.composite;
    this.startModule();
    const lines = this.preamble(node.kind === "head" ? `${composite.kind} '${composite.label}'` : `'${node.label}'`);
    const entry = node.entries.length === 1 ? ` = ${node.entries[0]}` : "";
    // `$v` is the state's inputs, and the segment's own locals; `$scope` is its instance's scope
    // (SPEC §4.8), where every variable that lives across a cut is read and assigned.
    lines.push(`export default async function $segment($v: any, $pc: number${entry}, $scope: any): Promise<any> {`);
    // The segment's temporaries, declared here once its body is printed (`var`, so where is no matter).
    const segmentPool = new TempPool(this.temps);
    this.pool = segmentPool;
    const declareAt = lines.length;
    for (const h of this.c.helperStatements) lines.push(this.print(h));
    lines.push(`  let $ln = ${node.line};`);
    lines.push(`  const $carry = (): any => ({ ${[...node.out].sort().map((v) => `${v}: ${this.scoped.has(v) ? "$scope" : "$v"}.${v}`).join(", ")} });`);
    if (node.kind === "catch" && node.handler?.param !== undefined) {
      lines.push(
        `  $v.${node.handler.param} = Object.assign(new Error(String($v._error?.reason ?? "the call failed")), { classification: $v._error?.classification }, typeof $v.${ERROR_SESSION_INPUT} === "string" ? { session: { id: $v.${ERROR_SESSION_INPUT} } } : {}${node.handler.rethrows === true ? ", { $located: true }" : ""});`,
      );
    }
    lines.push("  try {");
    lines.push("  $dispatch: for (;;) {");
    lines.push("    switch ($pc) {");
    for (const id of [...node.region].sort((a, b) => a - b)) {
      const block = this.c.blocks[id]!;
      lines.push(`      case ${id}: {`);
      const guarded = block.handler !== undefined && node.region.has(block.handler.block);
      if (guarded) lines.push("      try {");
      for (const { statement, line } of block.code) {
        lines.push(`        $ln = ${line};`);
        lines.push(this.print(statement));
      }
      for (const s of this.termCode(node, block, f)) lines.push(this.print(s));
      if (guarded) {
        const handler = block.handler!;
        lines.push(`      } catch ($err) { ${handler.rethrows === true ? "$rt.__thrownAt($err, $ln); " : ""}${handler.param !== undefined ? `$v.${handler.param} = $err; ` : ""}$pc = ${handler.block}; continue $dispatch; }`);
      }
      lines.push("      }");
    }
    lines.push(`      default: throw new Error("'${node.label.replace(/["\\]/g, "")}' has no entry " + $pc);`);
    lines.push("    }");
    lines.push("  }");
    lines.push(`  } catch ($e: any) { if ($e && typeof $e === "object" && typeof $e.message === "string" && !$e.$located) { $e.message = ${JSON.stringify(`${this.c.scriptFile}:`)} + ($e.$at ?? $ln) + ": " + $e.message; $e.$located = true; } throw $e; }`);
    lines.push("}");
    lines.splice(declareAt, 0, ...this.tempsLine(segmentPool, "  "));
    lines.push(...this.tracksLine());
    return lines.join("\n");
  }

  private termCode(node: MNode, block: Block, f: TS.NodeFactory): TS.Statement[] {
    const { ts } = this;
    const composite = node.composite;
    const term = block.term;
    // What the terminator names resolves to the variables of the block's machine.
    this.c.machine = block.machine;
    const leave =(next: string, extra: TS.ObjectLiteralElementLike[]): TS.Statement[] => [
      f.createReturnStatement(f.createObjectLiteralExpression([carried(f), f.createPropertyAssignment(SCRIPT_CONTROL.next, f.createStringLiteral(next)), ...extra])),
    ];
    if (term === undefined || term.kind === "return") {
      const value = term?.kind === "return" ? (term.value !== undefined ? (this.c.rewrite(f.createExpressionStatement(term.value), false).node as TS.ExpressionStatement).expression : term.fallthrough ? this.c.fallthroughValue(f, block.machine) : undefined) : undefined;
      return leave(SCRIPT_RETURN, value !== undefined ? [f.createPropertyAssignment(SCRIPT_CONTROL.returned, value)] : []);
    }
    if (term.kind === "goto") return gotoStatements(f, term.to);
    if (term.kind === "branch") {
      const cond = (this.c.rewrite(f.createExpressionStatement(term.cond), false).node as TS.ExpressionStatement).expression;
      return [
        f.createExpressionStatement(f.createAssignment(f.createIdentifier("$pc"), f.createConditionalExpression(cond, undefined, f.createNumericLiteral(term.then), undefined, f.createNumericLiteral(term.else)))),
        f.createContinueStatement(f.createIdentifier("$dispatch")),
      ];
    }
    if (term.kind === "phase") {
      if (term.phase === composite.region) return gotoStatements(f, term.to);
      return leave(this.phaseKeys.get(term.phase)!, [f.createPropertyAssignment(SCRIPT_CONTROL.entry, f.createNumericLiteral(term.to))]);
    }
    const site = this.c.sites[term.site]!;
    const args = (this.c.rewrite(f.createExpressionStatement(site.call), false).node as TS.ExpressionStatement).expression;
    const key = site.kind === "prompt" || site.kind === "script" ? callKeyOf(site) : composite.mounts.find((m) => m.site === site && m.from === node)!.key;
    void ts;
    // A fan-out hands on its items as a list of their own, which the `each` wire reads.
    if (site.kind === "map") return leave(key, [f.createPropertyAssignment(ITEMS_OUTPUT, f.createPropertyAccessExpression(f.createParenthesizedExpression(args), "items"))]);
    return leave(key, [f.createPropertyAssignment(CALL_INPUT, args)]);
  }

  /** The code a call state's CALL runs, when the call is not a prompt operation: the one call, over `_call`. */
  private callModule(site: CallSite): string {
    this.startModule();
    const lines = this.preamble(`the call '${site.label}'`);
    lines.push(`export default async function $segment($v: any): Promise<any> {`);
    lines.push(`  return await (${site.script});`);
    lines.push("}");
    // The one call is a hook's, or code imported as an operation — which nobody compiled.
    if (!(site.script ?? "").startsWith("$rt.")) this.untracked ??= "the call is to code nobody compiled";
    lines.push(...this.tracksLine());
    return lines.join("\n");
  }
}

// --- helpers --------------------------------------------------------------------------------------------

/** Global functions that write nothing they are handed (write tracking, `scriptWrites.ts`). */
const PURE_GLOBAL_FUNCTIONS: ReadonlySet<string> = new Set([
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "Array",
  "Object",
  "Date",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "structuredClone",
  "atob",
  "btoa",
  "queueMicrotask",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
]);

/**
 * The standard library's namespaces, and which of their functions write what they are handed: its
 * first argument (`target`), or anything (`uncompiled` — they call a function they are handed). Every
 * other function of these namespaces writes nothing.
 */
const GLOBAL_NAMESPACES: Readonly<Record<string, Readonly<Record<string, "target" | "uncompiled">>>> = {
  Object: { assign: "target", defineProperty: "target", defineProperties: "target", setPrototypeOf: "target" },
  Reflect: { set: "target", defineProperty: "target", deleteProperty: "target", setPrototypeOf: "target", apply: "uncompiled", construct: "uncompiled" },
  JSON: {},
  Math: {},
  Number: {},
  String: {},
  Array: {},
  Promise: {},
  console: {},
  Date: {},
  Symbol: {},
  BigInt: {},
  Intl: {},
  Boolean: {},
};

function vRef(ts: typeof TS, name: string): TS.PropertyAccessExpression {
  return ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("$v"), name);
}

function hookRef(ts: typeof TS, name: string): TS.PropertyAccessExpression {
  return ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("$rt"), name);
}

function assign(ts: typeof TS, name: string, value: TS.Expression): TS.Statement {
  return ts.factory.createExpressionStatement(ts.factory.createAssignment(vRef(ts, name), value));
}

function gotoStatements(f: TS.NodeFactory, to: number): TS.Statement[] {
  return [f.createExpressionStatement(f.createAssignment(f.createIdentifier("$pc"), f.createNumericLiteral(to))), f.createContinueStatement(f.createIdentifier("$dispatch"))];
}

/**
 * `...$carry()` — what a state hands on BY VALUE besides its control fields: a call's typed arguments
 * and what a lifted rule reads. Variables are not among them; they live in the scope (SCRIPTS.md §8).
 */
function carried(f: TS.NodeFactory): TS.ObjectLiteralElementLike {
  return f.createSpreadAssignment(f.createCallExpression(f.createIdentifier("$carry"), undefined, []));
}

/** `{ ...$carry(), _next, _entry?, _return? }` — how a state's code ends it (SCRIPTS.md §6.2). */
function continuation(f: TS.NodeFactory, next: string, entry: number | undefined, value: TS.Expression | undefined): TS.Expression {
  const properties: TS.ObjectLiteralElementLike[] = [carried(f)];
  properties.push(f.createPropertyAssignment(SCRIPT_CONTROL.next, f.createStringLiteral(next)));
  if (entry !== undefined) properties.push(f.createPropertyAssignment(SCRIPT_CONTROL.entry, f.createNumericLiteral(entry)));
  if (value !== undefined) properties.push(f.createPropertyAssignment(SCRIPT_CONTROL.returned, value));
  return f.createObjectLiteralExpression(properties);
}

function jsonExpression(f: TS.NodeFactory, value: JsonValue): TS.Expression {
  if (value === null) return f.createNull();
  if (typeof value === "string") return f.createStringLiteral(value);
  if (typeof value === "number") return value < 0 ? f.createPrefixUnaryExpression(40 /* MinusToken */, f.createNumericLiteral(-value)) : f.createNumericLiteral(value);
  if (typeof value === "boolean") return value ? f.createTrue() : f.createFalse();
  if (Array.isArray(value)) return f.createArrayLiteralExpression(value.map((v) => jsonExpression(f, v)));
  return f.createObjectLiteralExpression(Object.entries(value).map(([k, v]) => f.createPropertyAssignment(f.createStringLiteral(k), jsonExpression(f, v as JsonValue))));
}

/**
 * A type as a WIRE between generated states carries it: unions and tuples widened, since the wiring
 * checker models neither yet (§6.2). Both ends of every generated wire are the same value, so nothing
 * is lost the checker could have used.
 */
function wireForm(schema: JsonSchema): JsonSchema {
  const widen = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(widen);
    if (value === null || typeof value !== "object") return value;
    if ("anyOf" in value || "oneOf" in value || "allOf" in value) return {};
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "minItems" || k === "maxItems") continue;
      out[k] = k === "items" && Array.isArray(v) ? {} : widen(v as JsonValue);
    }
    return out;
  };
  return widen(schema as JsonValue) as JsonSchema;
}

/** A schema with every union widened to the universal schema — see `wireSchemaOf`. */
function withoutUnions(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutUnions);
  if (value === null || typeof value !== "object") return value;
  if ("anyOf" in value || "oneOf" in value || "allOf" in value) return {};
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutUnions(v as JsonValue)]));
}

function hasDefs(schema: JsonSchema): boolean {
  return JSON.stringify(schema).includes("\"$ref\"");
}

function stripDefs(schema: JsonSchema): JsonValue {
  const { $defs: _d, ...rest } = schema as Record<string, JsonValue>;
  return rest;
}

function metaDeclaration(ts: typeof TS, s: TS.Statement): TS.VariableDeclaration | undefined {
  if (!ts.isVariableStatement(s) || !hasModifier(ts, s, ts.SyntaxKind.ExportKeyword)) return undefined;
  if ((s.declarationList.flags & ts.NodeFlags.Const) === 0) return undefined;
  const d = s.declarationList.declarations[0];
  return d !== undefined && ts.isIdentifier(d.name) && d.name.text === "meta" ? d : undefined;
}

function hasModifier(ts: typeof TS, node: TS.Node, kind: TS.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function unwrap(ts: typeof TS, e: TS.Expression): TS.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

function isTypeOnly(ts: typeof TS, s: TS.Statement): boolean {
  return ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || (ts.isModuleDeclaration(s) && hasModifier(ts, s, ts.SyntaxKind.DeclareKeyword));
}

/** Whether `node` lies inside `container` (or is it). */
function isWithin(node: TS.Node, container: TS.Node): boolean {
  for (let at: TS.Node | undefined = node; at !== undefined; at = at.parent) if (at === container) return true;
  return false;
}

function isFunctionBoundary(ts: typeof TS, n: TS.Node): boolean {
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n);
}

function bindingIdentifiers(ts: typeof TS, name: TS.BindingName): TS.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  const out: TS.Identifier[] = [];
  for (const e of name.elements) if (!ts.isOmittedExpression(e)) out.push(...bindingIdentifiers(ts, e.name));
  return out;
}

function boundNames(ts: typeof TS, name: TS.BindingName): string[] {
  return bindingIdentifiers(ts, name).map((i) => i.text);
}

function scriptKindOf(ts: typeof TS, file: string): TS.ScriptKind {
  const lower = file.toLowerCase();
  return lower.endsWith(".js") ? ts.ScriptKind.JS : lower.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** A value the compiler may read twice without holding it: a literal, or its own temporary. */
function isStable(ts: typeof TS, e: TS.Expression): boolean {
  const u = unwrap(ts, e);
  return ts.isStringLiteral(u) || ts.isNumericLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) || u.kind === ts.SyntaxKind.TrueKeyword || u.kind === ts.SyntaxKind.FalseKeyword || u.kind === ts.SyntaxKind.NullKeyword || isTempRef(ts, u);
}

function isTempRef(ts: typeof TS, e: TS.Expression): boolean {
  return ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "$v" && e.pos < 0;
}

function compoundBase(ts: typeof TS, op: TS.SyntaxKind): TS.BinaryOperator {
  const K = ts.SyntaxKind;
  const table: Partial<Record<number, TS.BinaryOperator>> = {
    [K.PlusEqualsToken]: K.PlusToken,
    [K.MinusEqualsToken]: K.MinusToken,
    [K.AsteriskEqualsToken]: K.AsteriskToken,
    [K.AsteriskAsteriskEqualsToken]: K.AsteriskAsteriskToken,
    [K.SlashEqualsToken]: K.SlashToken,
    [K.PercentEqualsToken]: K.PercentToken,
    [K.LessThanLessThanEqualsToken]: K.LessThanLessThanToken,
    [K.GreaterThanGreaterThanEqualsToken]: K.GreaterThanGreaterThanToken,
    [K.GreaterThanGreaterThanGreaterThanEqualsToken]: K.GreaterThanGreaterThanGreaterThanToken,
    [K.AmpersandEqualsToken]: K.AmpersandToken,
    [K.BarEqualsToken]: K.BarToken,
    [K.CaretEqualsToken]: K.CaretToken,
  };
  return table[op] ?? K.PlusToken;
}

/** The literal text a prompt starts with, when the compiler can read it — for a call state's label. */
function promptText(ts: typeof TS, e: TS.Expression): string | undefined {
  const u = unwrap(ts, e);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
  if (ts.isTemplateExpression(u)) return `${u.head.text}${u.templateSpans.map((s) => `{${s.expression.getText?.() ?? "…"}}${s.literal.text}`).join("")}`;
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) return promptText(ts, u.left);
  return undefined;
}

/** `with { type: "json" }` and `with { as: "operation" }` — an import's attributes, by key. */
function importAttributes(ts: typeof TS, declaration: TS.ImportDeclaration): Record<string, string> {
  const out: Record<string, string> = {};
  const attributes = (declaration as { attributes?: TS.ImportAttributes }).attributes;
  for (const element of attributes?.elements ?? []) {
    const key = ts.isIdentifier(element.name) ? element.name.text : element.name.text;
    if (ts.isStringLiteral(element.value)) out[key] = element.value.text;
  }
  return out;
}

/** The local names an import clause binds, each with the name it imports. */
function importedLocals(ts: typeof TS, clause: TS.ImportClause): Array<{ local: string; imported?: string }> {
  const out: Array<{ local: string; imported?: string }> = [];
  if (clause.name !== undefined) out.push({ local: clause.name.text, imported: "default" });
  const bindings = clause.namedBindings;
  if (bindings !== undefined && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) out.push({ local: element.name.text, imported: element.propertyName?.text ?? element.name.text });
  }
  return out;
}

/** A helper's body with its `return`s turned into a jump out of the labeled block it is inlined as. */
function replaceReturns(ts: typeof TS, statement: TS.Statement, ret: string, label: string): TS.Statement {
  const transformer: TS.TransformerFactory<TS.Node> = (context) => {
    const f = context.factory;
    const visit = (n: TS.Node): TS.Node => {
      if (isFunctionBoundary(ts, n)) return n;
      if (ts.isReturnStatement(n)) return f.createBlock([...(n.expression !== undefined ? [assign(ts, ret, n.expression)] : []), f.createBreakStatement(label)], true);
      return ts.visitEachChild(n, visit, context);
    };
    return (root) => visit(root);
  };
  const result = ts.transform(statement, [transformer]);
  const out = result.transformed[0]! as TS.Statement;
  result.dispose();
  return out;
}

/** A generic helper with a schema parameter per type parameter its `llm<T>` needs (SCRIPTS.md §9). */
function withSchemaParams(ts: typeof TS, fn: TS.Node, names: readonly string[]): TS.Node {
  const f = ts.factory;
  const extra = names.map((n) => f.createParameterDeclaration(undefined, undefined, `$schema_${n}`, f.createToken(ts.SyntaxKind.QuestionToken), f.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword)));
  if (ts.isFunctionDeclaration(fn)) return f.updateFunctionDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.typeParameters, [...fn.parameters, ...extra], fn.type, fn.body);
  if (ts.isArrowFunction(fn)) return f.updateArrowFunction(fn, fn.modifiers, fn.typeParameters, [...fn.parameters, ...extra], fn.type, fn.equalsGreaterThanToken, fn.body);
  if (ts.isFunctionExpression(fn)) return f.updateFunctionExpression(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.typeParameters, [...fn.parameters, ...extra], fn.type, fn.body);
  return fn;
}

function sanitizeKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "state";
}

function lineOf(sf: TS.SourceFile, node: TS.Node): number {
  return node.pos < 0 ? 1 : sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** POSIX separators, `.` dropped, `..` applied. */
function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const drive = /^[a-zA-Z]:/.exec(path)?.[0];
  const out: string[] = [];
  for (const segment of (drive !== undefined ? path.slice(2) : path).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  const joined = out.join("/");
  return drive !== undefined ? `${drive}/${joined}` : absolute ? `/${joined}` : joined;
}

/** The state properties `meta` sets — `name` read as `label` (SCRIPTS.md §4). */
function rootProperties(meta: ScriptMeta, stateId: string): Record<string, unknown> {
  const label = meta.name ?? meta.label ?? stateId.split("/").pop()!;
  return {
    label,
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.whenToUse !== undefined ? { whenToUse: meta.whenToUse } : {}),
    ...(meta.title !== undefined ? { title: meta.title } : {}),
  };
}

/** Where a segment's code is prepared: beside the script, so its relative imports resolve as written. */
export function segmentPath(file: string, code: string): string {
  const base = file.replace(/\\/g, "/").split("/").pop()!.replace(/\.[^.]+$/, "");
  // A `.tsx` script's code may hold JSX (SCRIPTS.md §19), which only a `.tsx` file is read with.
  const ext = file.toLowerCase().endsWith(".tsx") ? "tsx" : "ts";
  return `${dirOf(file.replace(/\\/g, "/"))}/.${base}.${sha256Hex(code).slice(0, 12)}.segment.${ext}`;
}

// --- the generated files ------------------------------------------------------------------------------

/**
 * The compiled states as FILES — `<state id>.json` beside the script, as a host writes them
 * (SCRIPTS.md §12), each carrying its provenance. Paths are relative to the workflow root.
 */
export function generatedFiles(compiled: CompiledScript): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, document] of Object.entries(compiled.documents)) out[`${id}.json`] = `${JSON.stringify(document, null, 2)}\n`;
  return out;
}

/**
 * Why a generated document no longer matches the script it came from — a file the compile read has
 * changed — or `undefined` when it still does (SCRIPTS.md §12). The script is the source: a stale or
 * hand-edited generated file is an error that says to edit the script, never a silent pick of one.
 */
export function staleGenerated(document: StateDef, current: CompiledScript): string | undefined {
  const recorded = document.generated?.inputs ?? {};
  const now = current.generated.inputs;
  for (const file of new Set([...Object.keys(recorded), ...Object.keys(now)])) {
    if (recorded[file] !== now[file]) {
      return `'${file}' changed since this state was generated from '${current.generated.from}' — edit the script and regenerate, rather than this file`;
    }
  }
  return undefined;
}


/** The wire type of what `llm({ withSession: true })` resolves to: the value, and where its conversation ended. */
function withSessionSchema(value: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: {
      value,
      session: { anyOf: [{ type: "object", properties: { id: { type: "string" } }, required: ["id"] }, { type: "null" }] },
    },
    required: ["value", "session"],
  } as JsonSchema;
}


/** A call state's key: its label's (`Emitter.nameSteps`), an `input()`'s stable `input`, else `call_<id>`. */
function callKeyOf(site: Pick<CallSite, "id" | "key">): string {
  return site.key ?? `call_${site.id}`;
}
