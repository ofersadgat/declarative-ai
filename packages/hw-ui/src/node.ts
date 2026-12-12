/**
 * UI functions (`@declarative-ai/hw-ui/node`; JaiRA decision 0035): a workflow's own React components,
 * found on the function search path, typed from their props, and transpiled for the window that draws
 * them. Lifted from JaiRA's `persistence/src/uiFunctions.ts` (mist-weaver-framework R8).
 *
 * A UI function is an exported function component in a `.tsx` file under a `functions` or `workflows`
 * folder of any layer — the places a `.ts` function is found. Calling one renders it; asking one with
 * `get_ui_submit_value` renders it with `onSubmit` and waits for the value it is called with.
 *
 * This is an index of its own rather than hw's (`MODULE_EXTENSIONS` there is `ts`/`js`), because nothing
 * in a UI module ever runs in the engine: what the engine needs is the module's TYPES, to check what
 * it is handed and what it answers, and its transpiled text, to hand to the window. The approval and
 * the freeze are the same store and the same snapshot a `.ts` function's are.
 *
 * Read-only: parsing a file and asking the checker about it executes nothing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { canonicalModulePath, moduleHash, type FrozenUiFunction, type ModuleApproval, type ScriptUiDecl, type WorkflowBundle } from "@declarative-ai/hw";
import { GET_UI_SUBMIT_VALUE, UI_HOST_PROPS } from "./index.js";
import type { JsonValue } from "@declarative-ai/json";
import type { EntrySignature, FunctionCapabilities, InlineFamily, JsonSchema, Parameter, Signature } from "@declarative-ai/exec";

export { GET_UI_SUBMIT_VALUE };

/** The only modules a UI function may import (decision 0035, chosen): the window provides exactly these. */
export const UI_IMPORTS: readonly string[] = ["react", "react/jsx-runtime", "react-native"];

/** The props a component is handed by the host, never by the workflow (`UI_HOST_PROPS`). */
const HOST_PROPS: ReadonlySet<string> = new Set(UI_HOST_PROPS);

/** One UI function: a component a workflow can call or ask. */
export interface UiFunction {
  /** What a workflow names it by: the export's name, or the file's for a default export. */
  name: string;
  /** The `.tsx` file, canonical (absolute, forward-slashed) — the spelling an approval is keyed by. */
  file: string;
  /** The export it is, `default` for a default export. */
  exportName: string;
  /** The JSON Schema of what a workflow hands it: its props, less `onSubmit` and `submitted`. */
  props: Record<string, JsonValue>;
  /**
   * The JSON Schema of the value it answers — `onSubmit`'s parameter. Absent when the component takes
   * no `onSubmit`, which is a component that only renders and cannot be asked.
   */
  answer?: Record<string, JsonValue>;
}

/** One `.tsx` file on the search path, and what it contributes. */
export interface UiModule {
  file: string;
  /** hw's `moduleHash` of the source — the hash an approval records. */
  hash: string;
  source: string;
  functions: UiFunction[];
  /** Why the file's components cannot be drawn: an import outside {@link UI_IMPORTS}. */
  problem?: string;
}

/** The UI functions on a search path, nearest first: a name is answered by the first file that exports it. */
export interface UiFunctionIndex {
  modules: UiModule[];
  byName: Map<string, { fn: UiFunction; module: UiModule }>;
}

/** Every `.tsx` file directly under each search-path folder, in search-path order. */
function filesOn(searchPath: readonly string[]): string[] {
  const out: string[] = [];
  for (const dir of searchPath) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith(".tsx")) continue;
      const file = join(dir, entry);
      try {
        if (statSync(file).isFile()) out.push(canonicalModulePath(file));
      } catch {
        // gone between the listing and the stat
      }
    }
  }
  return out;
}

type TS = typeof import("typescript");

let compiler: TS | undefined;
let compilerSource: (() => TS) | undefined;

/**
 * The TypeScript compiler UI modules are read and transpiled with. Required where it lies beside this
 * code: under ESM from this file's URL, and in a host's CommonJS bundle (where `import.meta` is empty)
 * from the bundle's own folder, as a host that keeps `typescript` external expects. A host that loads it
 * some other way hands it over with {@link useUiCompiler}.
 */
function typescript(): TS {
  if (compiler !== undefined) return compiler;
  if (compilerSource !== undefined) return (compiler = compilerSource());
  const here = typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url);
  const required = createRequire(here)("typescript") as TS & { default?: TS };
  compiler = required.default ?? required;
  return compiler;
}

/**
 * Use this TypeScript compiler for UI modules, rather than the one beside this package: the compiler
 * itself, or how to get it — asked for only when a UI module is first read, so a host that loads its
 * compiler lazily keeps doing so.
 */
export function useUiCompiler(ts: TS | (() => TS)): void {
  compiler = typeof ts === "function" ? undefined : ts;
  compilerSource = typeof ts === "function" ? ts : undefined;
}

/** The compiler options a UI module is read and emitted under. */
function compilerOptionsOf(ts: TS): import("typescript").CompilerOptions {
  return {
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    allowJs: false,
  };
}

/**
 * The imports a source makes that the window does not provide — a value import of anything outside
 * {@link UI_IMPORTS}, a `require`, or an `import()`. Type-only imports are erased, so they are free.
 */
export function disallowedImportsOf(ts: TS, file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TSX);
  const bad: string[] = [];
  const visit = (node: import("typescript").Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = (node.moduleSpecifier as import("typescript").StringLiteral).text;
      const typeOnly = node.importClause?.isTypeOnly === true;
      if (!typeOnly && !UI_IMPORTS.includes(spec)) bad.push(spec);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const spec = (node.moduleSpecifier as import("typescript").StringLiteral).text;
      if (!node.isTypeOnly && !UI_IMPORTS.includes(spec)) bad.push(spec);
    } else if (ts.isImportEqualsDeclaration(node)) {
      bad.push(node.moduleReference.getText(sf));
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) bad.push("import()");
      else if (ts.isIdentifier(node.expression) && node.expression.text === "require") bad.push("require()");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...new Set(bad)];
}

/**
 * A TypeScript type as JSON Schema, as far as a value that travels as JSON can have one.
 *
 * Functions are not JSON, so a function-typed property is left out of an object; `undefined` makes a
 * property optional and is dropped from a union; anything the checker cannot say is `{}`, which accepts
 * everything — unknown, never wrong.
 */
function schemaOf(ts: TS, checker: import("typescript").TypeChecker, type: import("typescript").Type, depth = 0): Record<string, JsonValue> {
  if (depth > 8) return {};
  const f = type.flags;
  const F = ts.TypeFlags;
  if (f & (F.Any | F.Unknown | F.Never)) return {};
  if (f & F.Null) return { type: "null" };
  if (f & (F.Undefined | F.Void)) return { type: "null" };
  if (f & F.StringLiteral) return { type: "string", const: (type as import("typescript").StringLiteralType).value };
  if (f & F.NumberLiteral) return { type: "number", const: (type as import("typescript").NumberLiteralType).value };
  if (f & F.BooleanLiteral) return { type: "boolean", const: checker.typeToString(type) === "true" };
  if (f & F.String) return { type: "string" };
  if (f & F.Number) return { type: "number" };
  if (f & F.Boolean) return { type: "boolean" };
  if (type.isUnion()) {
    const members = type.types.filter((t) => !(t.flags & (F.Undefined | F.Void)));
    if (members.length === 0) return { type: "null" };
    // `boolean` is `true | false` to the checker.
    if (members.every((t) => t.flags & F.BooleanLiteral)) return { type: "boolean" };
    if (members.every((t) => t.flags & (F.StringLiteral | F.NumberLiteral))) {
      return { enum: members.map((t) => (t as import("typescript").LiteralType).value as string | number) };
    }
    if (members.length === 1) return schemaOf(ts, checker, members[0]!, depth + 1);
    return { anyOf: members.map((t) => schemaOf(ts, checker, t, depth + 1)) };
  }
  if (checker.isArrayType(type)) {
    const [item] = checker.getTypeArguments(type as import("typescript").TypeReference);
    return { type: "array", ...(item !== undefined ? { items: schemaOf(ts, checker, item, depth + 1) } : {}) };
  }
  if (checker.isTupleType(type)) {
    const items = checker.getTypeArguments(type as import("typescript").TypeReference).map((t) => schemaOf(ts, checker, t, depth + 1));
    return { type: "array", prefixItems: items, minItems: items.length, maxItems: items.length };
  }
  if (f & F.Object) {
    if (type.getCallSignatures().length > 0) return {};
    const properties: Record<string, JsonValue> = {};
    const required: string[] = [];
    for (const prop of checker.getPropertiesOfType(type)) {
      const declaration = prop.valueDeclaration ?? prop.declarations?.[0];
      const propType = declaration !== undefined ? checker.getTypeOfSymbolAtLocation(prop, declaration) : checker.getDeclaredTypeOfSymbol(prop);
      if (isFunctionType(ts, propType)) continue;
      properties[prop.name] = schemaOf(ts, checker, propType, depth + 1);
      if (!(prop.flags & ts.SymbolFlags.Optional)) required.push(prop.name);
    }
    const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      ...(index !== undefined ? { additionalProperties: schemaOf(ts, checker, index.type, depth + 1) } : {}),
    };
  }
  return {};
}

/** A type a value of which is a function: every member of a union, if a union. */
function isFunctionType(ts: TS, type: import("typescript").Type): boolean {
  const members = type.isUnion() ? type.types.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) : [type];
  return members.length > 0 && members.every((t) => t.getCallSignatures().length > 0);
}

/** What a component's props say: the schema a workflow fills, and the one `onSubmit` answers, if any. */
function propsOf(
  ts: TS,
  checker: import("typescript").TypeChecker,
  signature: import("typescript").Signature,
  at: import("typescript").Node,
): { props: Record<string, JsonValue>; answer?: Record<string, JsonValue> } {
  const first = signature.getParameters()[0];
  if (first === undefined) return { props: { type: "object", properties: {} } };
  const type = checker.getTypeOfSymbolAtLocation(first, first.valueDeclaration ?? at);
  const properties: Record<string, JsonValue> = {};
  const required: string[] = [];
  let answer: Record<string, JsonValue> | undefined;
  for (const prop of checker.getPropertiesOfType(type)) {
    const declaration = prop.valueDeclaration ?? prop.declarations?.[0] ?? at;
    const propType = checker.getTypeOfSymbolAtLocation(prop, declaration);
    if (prop.name === "onSubmit") {
      const members = propType.isUnion() ? propType.types : [propType];
      const callable = members.find((t) => t.getCallSignatures().length > 0);
      const param = callable?.getCallSignatures()[0]?.getParameters()[0];
      answer = param === undefined ? { type: "null" } : answerSchemaOf(ts, checker, param, declaration);
      continue;
    }
    if (HOST_PROPS.has(prop.name) || isFunctionType(ts, propType)) continue;
    properties[prop.name] = schemaOf(ts, checker, propType);
    if (!(prop.flags & ts.SymbolFlags.Optional)) required.push(prop.name);
  }
  return { props: { type: "object", properties, ...(required.length > 0 ? { required } : {}) }, ...(answer !== undefined ? { answer } : {}) };
}

/**
 * What `onSubmit`'s parameter accepts, as the answer is WRITTEN: an undefined answer is recorded as
 * null (decision 0035 §3), so a parameter that may be undefined — optional, or a union with it — also
 * accepts null, and one that can only be undefined or void accepts null alone.
 */
function answerSchemaOf(
  ts: TS,
  checker: import("typescript").TypeChecker,
  param: import("typescript").Symbol,
  at: import("typescript").Node,
): Record<string, JsonValue> {
  const declaration = param.valueDeclaration ?? at;
  const type = checker.getTypeOfSymbolAtLocation(param, declaration);
  const empty = ts.TypeFlags.Undefined | ts.TypeFlags.Void;
  const members = type.isUnion() ? type.types : [type];
  if (members.every((t) => (t.flags & empty) !== 0)) return { type: "null" };
  const optional =
    members.some((t) => (t.flags & empty) !== 0) || (ts.isParameter(declaration) && (declaration.questionToken !== undefined || declaration.initializer !== undefined));
  const schema = schemaOf(ts, checker, type);
  return optional ? { anyOf: [schema, { type: "null" }] } : schema;
}

/** The file's stem — what a default export is named by. */
const stemOf = (file: string): string => basename(file).replace(/\.tsx$/i, "");

/**
 * Read every `.tsx` file on `searchPath` into a {@link UiFunctionIndex}.
 *
 * One program for all of them, so the checker is built once. A file whose imports the window does not
 * provide still contributes its components, with its `problem`, so a run that names one is refused
 * with the reason rather than silently drawing nothing.
 */
export function uiFunctionIndex(searchPath: readonly string[]): UiFunctionIndex {
  const files = filesOn(searchPath);
  // Keyed by every file and when it last changed: the index is a TypeScript program, and a load, a
  // validation and a freeze all ask for it within one start.
  const key = files.map((file) => `${file}\u0000${stampOf(file)}`).join("\n");
  const cached = INDEX_CACHE.get(key);
  if (cached !== undefined) return cached;
  const index = indexOf(files);
  INDEX_CACHE.clear();
  INDEX_CACHE.set(key, index);
  return index;
}

/** The last index read, by the files it read and their times. One entry: the path a process loads changes rarely. */
const INDEX_CACHE = new Map<string, UiFunctionIndex>();

/** When a file last changed and how long it is — what says the index read of it is still the file. */
function stampOf(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "gone";
  }
}

function indexOf(files: readonly string[]): UiFunctionIndex {
  const modules: UiModule[] = [];
  const byName = new Map<string, { fn: UiFunction; module: UiModule }>();
  if (files.length === 0) return { modules, byName };
  const ts = typescript();
  const options = compilerOptionsOf(ts);
  const sources = new Map<string, string>();
  for (const file of files) {
    try {
      sources.set(file, readFileSync(file, "utf8"));
    } catch {
      // unreadable: not a UI function
    }
  }
  const program = ts.createProgram({ rootNames: [...sources.keys()], options });
  const checker = program.getTypeChecker();
  for (const [file, source] of sources) {
    const module: UiModule = { file, hash: moduleHash(source), source, functions: [] };
    modules.push(module);
    const bad = disallowedImportsOf(ts, file, source);
    // Kept, with its problem, rather than skipped: a workflow that names one of its components is then
    // refused at start with the reason, instead of drawing nothing.
    if (bad.length > 0) module.problem = `imports ${bad.join(", ")}; a UI function may import only ${UI_IMPORTS.join(", ")}`;
    const sf = program.getSourceFile(file) ?? program.getSourceFiles().find((s) => canonicalModulePath(s.fileName) === file);
    if (sf === undefined) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (moduleSymbol === undefined) continue;
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (declaration === undefined) continue;
      const type = checker.getTypeOfSymbolAtLocation(symbol, declaration);
      const signature = type.getCallSignatures()[0];
      if (signature === undefined) continue;
      const exportName = exported.name;
      const name = exportName === "default" ? stemOf(file) : exportName;
      const fn: UiFunction = { name, file, exportName, ...propsOf(ts, checker, signature, declaration) };
      module.functions.push(fn);
      if (!byName.has(name)) byName.set(name, { fn, module });
    }
  }
  return { modules, byName };
}

/**
 * The signature a UI function is CALLED by (decision 0035): one slot per prop, in declaration order,
 * and the two the host hands it — `onSubmit`, a function of the answer, and `submitted`, the answer
 * once given. Both optional, because a plain call passes neither: it only draws.
 *
 * `onSubmit`'s one parameter is called `value` whatever the component calls it, because it is
 * matched by NAME (`get_ui_submit_value`'s signature reads it as `value`) and the name a component
 * gives it is its own business.
 */
export function uiFunctionSignature(fn: Pick<UiFunction, "props" | "answer">): Signature<InlineFamily> {
  const properties = (fn.props.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(fn.props.required) ? (fn.props.required as string[]) : []);
  const input: Record<string, Parameter<InlineFamily>> = {};
  for (const [name, schema] of Object.entries(properties)) {
    input[name] = { kind: "json", schema, ...(required.has(name) ? {} : { optional: true }) };
  }
  if (fn.answer !== undefined) {
    const answer = fn.answer as JsonSchema;
    input.onSubmit = { kind: "function", optional: true, schema: { input: { value: { kind: "json", schema: answer, index: 0 } } } as unknown as JsonSchema };
    input.submitted = { kind: "json", optional: true, schema: answer };
  }
  return { input, output: { name: "output", kind: "json", schema: { type: "null" } } };
}

/**
 * `get_ui_submit_value<T, R>(component: (T & { onSubmit: (value: R) => void; submitted?: R }) => void, props: T): R`
 * as a GENERIC signature (hw SPEC §7.5.8): `R` is read off the component's `onSubmit`, `T` is the rest
 * of its props — so what it returns is the type the component submits, and `props` is checked against
 * the props the component takes.
 */
export const GET_UI_SUBMIT_VALUE_SIGNATURE: Signature<InlineFamily> = {
  input: {
    component: {
      kind: "function",
      index: 0,
      schema: {
        input: {
          onSubmit: { kind: "function", schema: { input: { value: { kind: "json", schema: { $param: "R" } } } } },
          submitted: { kind: "json", optional: true, schema: { $param: "R" } },
        },
        $rest: { $param: "T" },
      } as unknown as JsonSchema,
    },
    props: { kind: "json", index: 1, optional: true, schema: { $param: "T" } as unknown as JsonSchema },
  },
  output: { name: "output", kind: "json", schema: { $param: "R" } as unknown as JsonSchema },
};

/** What a UI component is to a run: it draws and returns nothing. */
const UI_CAPABILITIES = { interactive: false, readOnly: true, memoizable: false } as const;
/** What `get_ui_submit_value` is to a run: it waits on a person. */
const ASK_CAPABILITIES = { interactive: true, readOnly: true, memoizable: false } as const;

/**
 * The callees UI functions add to a load or a validation, over `base`: `get_ui_submit_value` always,
 * and each component on `searchPath` the first time a name `base` does not answer is asked for.
 *
 * Lazy because the index is a TypeScript program and most loads name no component: the loader asks
 * the registry only for a name nothing else on the path answered. A name `base` answers is `base`'s —
 * the host's own functions are not shadowed by a component of the same name.
 */
export function withUiCallees<E extends EntrySignature>(
  base: ReadonlyMap<string, E>,
  searchPath: readonly string[],
  entry: (signature: Signature<InlineFamily>, asks: boolean) => E,
): ReadonlyMap<string, E> {
  let ui: Map<string, E> | undefined;
  const added = (): Map<string, E> => {
    if (ui !== undefined) return ui;
    ui = new Map<string, E>([[GET_UI_SUBMIT_VALUE, entry(GET_UI_SUBMIT_VALUE_SIGNATURE, true)]]);
    for (const [name, { fn }] of uiFunctionIndex(searchPath).byName) ui.set(name, entry(uiFunctionSignature(fn), false));
    return ui;
  };
  const get = (name: string): E | undefined => base.get(name) ?? added().get(name);
  const all = (): Map<string, E> => new Map<string, E>([...added(), ...base]);
  return {
    get,
    has: (name) => get(name) !== undefined,
    get size() {
      return all().size;
    },
    forEach: (fn, thisArg) => all().forEach((v, k) => fn.call(thisArg, v, k, all())),
    entries: () => all().entries(),
    keys: () => all().keys(),
    values: () => all().values(),
    [Symbol.iterator]: () => all()[Symbol.iterator](),
  };
}

/** {@link withUiCallees} for a load: signatures alone, which is all the loader reads. */
export function withUiSignatures(base: ReadonlyMap<string, EntrySignature>, searchPath: readonly string[]): ReadonlyMap<string, EntrySignature> {
  return withUiCallees(base, searchPath, (signature) => ({ signature }));
}

/** {@link withUiCallees} for a validation against a run's registry: capabilities beside each signature. */
export function withUiFunctions(base: ReadonlyMap<string, FunctionCapabilities>, searchPath: readonly string[]): ReadonlyMap<string, FunctionCapabilities> {
  return withUiCallees(base, searchPath, (signature, asks) => ({ kind: "host", capabilities: asks ? ASK_CAPABILITIES : UI_CAPABILITIES, signature }));
}

/**
 * A UI module's source as the CommonJS the window runs: JSX through React's automatic runtime, types
 * erased. Its `require` is the window's, which answers {@link UI_IMPORTS} and nothing else.
 */
export function transpileUiModule(file: string, source: string): string {
  const ts = typescript();
  const out = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { ...compilerOptionsOf(ts), noEmit: false, inlineSourceMap: true, inlineSources: true },
  });
  return out.outputText;
}

/**
 * The UI functions a bundle reaches: every name in `index` its states mention as a string — a
 * state's `function`, `get_ui_submit_value`'s `component`, a script's `call("…")`.
 *
 * By mention rather than by binding, because a component name reaches `get_ui_submit_value` as an
 * argument, which can be written several ways. Over-reaching only asks the person about a file the run
 * may not draw; under-reaching would draw code nobody approved, so this errs the safe way.
 */
export function uiFunctionsReached(operationsJson: string, index: UiFunctionIndex): UiFunction[] {
  const out: UiFunction[] = [];
  for (const [name, { fn }] of index.byName) {
    const quoted = JSON.stringify(name);
    if (operationsJson.includes(quoted) || operationsJson.includes(JSON.stringify(quoted).slice(1, -1))) out.push(fn);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** What a snapshot keeps of one UI function: enough to draw it and check its answer without the file. */
export type { FrozenUiFunction };

/** What {@link freezeUiFunctions} found: what to ask, what cannot be drawn, and what to keep. */
export interface UiFreeze {
  /** Files a person must approve first — never approved, or changed since. */
  pending: ModuleApproval[];
  /** Components that cannot be drawn whatever is approved, with the reason. */
  problems: string[];
  /** name → what it was read as, and its transpiled code. */
  frozen: Map<string, { frozen: FrozenUiFunction; code: string }>;
  /** One value standing for every frozen UI function — folded into the snapshot's module digest. */
  digest?: string;
}

/**
 * The UI functions a bundle reaches, checked against the approval store and transpiled for the
 * snapshot (decision 0035 §5). Nothing is frozen while anything is pending: the caller asks first.
 *
 * A `.tsx` script's COMPONENTS (SCRIPTS.md §19) are UI functions of its run too, reached by being
 * the script's: each root document that carries `generated.ui` contributes them all. They are
 * approved WITH the script — the file is `generated.from`, its hash the one the compile recorded
 * (`generated.inputs[from]`) — and what the person is shown, and what the window runs, is the
 * components' module the compiler cut from it: the script's body never reaches the window.
 */
export function freezeUiFunctions(
  searchPath: readonly string[],
  approved: (file: string) => string | undefined,
  bundle: WorkflowBundle,
): UiFreeze {
  const index = uiFunctionIndex(searchPath);
  const frozen = new Map<string, { frozen: FrozenUiFunction; code: string }>();
  const scripts = scriptComponentsOf(bundle);
  if (index.byName.size === 0 && scripts.length === 0) return { pending: [], problems: [], frozen };
  const reached = index.byName.size > 0 ? uiFunctionsReached(operationsJsonOf(bundle), index) : [];
  const pendingByFile = new Map<string, ModuleApproval>();
  const problems: string[] = [];
  const claimed = new Set<string>();
  for (const script of scripts) {
    const names = Object.keys(script.ui.components).sort();
    const bad = disallowedImportsOf(typescript(), `${script.from}.ui.tsx`, script.ui.source);
    if (bad.length > 0) {
      problems.push(`the components of ${script.from} import ${bad.join(", ")}; a UI function may import only ${UI_IMPORTS.join(", ")}`);
      continue;
    }
    // The window finds a component by its name, so one name is one component across the whole run.
    const clash = names.find((name) => index.byName.has(name) || claimed.has(name));
    if (clash !== undefined) {
      problems.push(`'${clash}', a component of ${script.from}, has the name of another UI function — rename one of them`);
      continue;
    }
    for (const name of names) claimed.add(name);
    const previous = approved(script.from);
    if (previous !== script.hash) {
      pendingByFile.set(script.from, {
        file: script.from,
        hash: script.hash,
        source: script.ui.source,
        runsIn: "window" as const,
        symbols: names,
        ...(previous !== undefined ? { previousHash: previous } : {}),
      });
      continue;
    }
    const code = transpileUiModule(`${script.from}.ui.tsx`, script.ui.source);
    for (const name of names) {
      frozen.set(name, { frozen: { file: script.from, exportName: name, hash: script.hash, props: script.ui.components[name]!.props as Record<string, JsonValue> }, code });
    }
  }
  for (const fn of reached) {
    const module = index.byName.get(fn.name)!.module;
    if (module.problem !== undefined) {
      problems.push(`'${fn.name}' (${module.file}) ${module.problem}`);
      continue;
    }
    const previous = approved(module.file);
    if (previous !== module.hash) {
      const entry = pendingByFile.get(module.file) ?? {
        file: module.file,
        hash: module.hash,
        source: module.source,
        runsIn: "window" as const,
        symbols: [],
        ...(previous !== undefined ? { previousHash: previous } : {}),
      };
      entry.symbols = [...(entry.symbols ?? []), fn.name];
      pendingByFile.set(module.file, entry);
      continue;
    }
    frozen.set(fn.name, {
      frozen: { file: fn.file, exportName: fn.exportName, hash: module.hash, props: fn.props, ...(fn.answer !== undefined ? { answer: fn.answer } : {}) },
      code: transpileUiModule(module.file, module.source),
    });
  }
  const pending = [...pendingByFile.values()].sort((a, b) => a.file.localeCompare(b.file));
  if (pending.length > 0 || problems.length > 0 || frozen.size === 0) return { pending, problems, frozen: pending.length > 0 ? new Map() : frozen };
  const digest = createHash("sha256")
    .update([...frozen].map(([name, { frozen: f }]) => `${name}\u0000${f.exportName}\u0000${f.hash}`).sort().join("\n"))
    .digest("hex");
  return { pending, problems, frozen, digest };
}

/**
 * The `.tsx` scripts a bundle holds, by the root document that carries their components
 * (`generated.ui`), with the hash their compile recorded for the script — the one an approval names.
 */
function scriptComponentsOf(bundle: WorkflowBundle): Array<{ from: string; hash: string; ui: ScriptUiDecl }> {
  const out = new Map<string, { from: string; hash: string; ui: ScriptUiDecl }>();
  for (const state of Object.values(bundle.states)) {
    const generated = (state as { generated?: { from: string; inputs: Record<string, string>; ui?: ScriptUiDecl } }).generated;
    if (generated?.ui === undefined) continue;
    const from = canonicalModulePath(generated.from);
    const hash = generated.inputs[generated.from] ?? generated.inputs[from] ?? moduleHash(generated.ui.source);
    out.set(from, { from, hash, ui: generated.ui });
  }
  return [...out.values()].sort((a, b) => a.from.localeCompare(b.from));
}

/**
 * Every state of a bundle, as JSON — what {@link uiFunctionsReached} searches for names. The WHOLE
 * state, not its operation alone: a component passed to `get_ui_submit_value` in an output's
 * expression is reached as surely as one a state calls.
 */
function operationsJsonOf(bundle: WorkflowBundle): string {
  return JSON.stringify(Object.values(bundle.states));
}
