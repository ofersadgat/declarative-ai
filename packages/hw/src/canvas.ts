/**
 * A JSON Canvas file as a state (SPEC §5.5), and the `render_canvas` contract (SPEC §8.4).
 *
 * A `.canvas` file — JSON Canvas 1.0, the open format Obsidian uses — loads as a state whose id is its
 * path without the suffix. Everything hw reads sits under an `hw` key — on the file, a node, an edge —
 * so a reader that knows nothing of hw draws the same canvas. This module reads a canvas document
 * into the state documents it IS (the canvas, and each inline workflow node), which `loadBundle` then
 * loads like any other; nothing downstream knows a canvas was involved.
 *
 *  - The canvas state declares `canvas`, the file's whole document — a variable whose STORAGE is the
 *    file ({@link canvasVarStore}), so a host that opens a canvas keeps it there and the journal keeps
 *    its versions only.
 *  - Each text node is a VARIABLE (named `hw.name`, or its id when that is a variable name) that IS
 *    the node's `text` inside `canvas`: a VIEW (`vars.ts`), so reading it reads that field and
 *    assigning it writes there, and nothing is stored twice.
 *  - A text node that is one fenced `hw` / `hw-yaml` / `hw-ts` block is an INLINE workflow, the state
 *    `<canvas id>/<node id>`, enclosed by the canvas — it reads and assigns the canvas's variables.
 *  - A file node naming a workflow is a child MOUNT from elsewhere, starting a scope chain of its own.
 *  - An edge with an `hw` key is a binding: into an input, from a sibling's output, or an output
 *    ASSIGNED to a text node's variable when its node succeeds.
 *  - Nothing runs by itself (`sequence: []`): each workflow node is entered by a rule listening for
 *    `on_user_event('canvas.run', { node: '<id>' })`. A node whose wired producer has never finished
 *    is refused, naming it.
 *
 * Layout — positions, sizes, colours, groups — is not hw's. The loader reads none of it, and the
 * document (text included) is the `canvas` variable's VALUE, which the snapshot hash leaves out.
 */
import { parse as parseYaml } from "yaml";
import type { JsonSchema, JsonValue } from "@declarative-ai/exec";
import type { BindingDecl, ChildAssign, ChildDecl, NamedParameterDecl, ParameterDecl, StateDef, TransitionDecl, VarDecl } from "./format.js";
import type { CompileScriptOptions } from "./scriptCompile.js";
import { VAR_NAME, type VarStore } from "./vars.js";

/** The UI function a canvas is drawn by (SPEC §8.4): `render_canvas({ canvas: { $var } })`. */
export const RENDER_CANVAS = "render_canvas";

/** The variable a canvas state holds its whole document in (SPEC §8.4). */
export const CANVAS_VAR = "canvas";

/** The user event a person's "Run" on a canvas node is (SPEC §5.5): `{ node: '<id>' }`. */
export const CANVAS_RUN_EVENT = "canvas.run";

/** The host function a canvas's run rules listen through. It must be registered as a LISTENING deferred function. */
export const ON_USER_EVENT = "on_user_event";

/** The suffix a canvas file has. */
export const CANVAS_EXTENSION = ".canvas";

/**
 * `render_canvas`'s argument contract: `canvas` is a JSON Canvas document, and it is passed as a
 * VARIABLE (`{ "$var": "<name>" }`, SPEC §8.3) — so the drawing is handed the value, redrawn on every
 * change, and given `assign` to write the whole document back.
 */
export const RENDER_CANVAS_SIGNATURE = {
  input: { canvas: { kind: "json", index: 0, schema: { type: "object" } } },
  output: { name: "output", kind: "json", schema: { type: "null" } },
} as const;

/** The arguments a `render_canvas` operation is written with. */
export interface RenderCanvasArgs {
  canvas: { $var: string };
}

// --- JSON Canvas 1.0 ---------------------------------------------------------------------------------

/** What hw reads off a node: a variable's name, an inline or file workflow's unwired inputs. Layout (`layout`) is not hw's. */
export interface CanvasNodeHw {
  name?: string;
  inputs?: Record<string, BindingDecl>;
  [key: string]: unknown;
}

interface CanvasNodeBase {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  hw?: CanvasNodeHw;
  [key: string]: unknown;
}

export interface CanvasTextNode extends CanvasNodeBase {
  type: "text";
  text: string;
}
export interface CanvasFileNode extends CanvasNodeBase {
  type: "file";
  file: string;
  subpath?: string;
}
export interface CanvasLinkNode extends CanvasNodeBase {
  type: "link";
  url: string;
}
export interface CanvasGroupNode extends CanvasNodeBase {
  type: "group";
  label?: string;
  background?: string;
  backgroundStyle?: "cover" | "ratio" | "repeat";
}
export type CanvasNode = CanvasTextNode | CanvasFileNode | CanvasLinkNode | CanvasGroupNode;

/** An edge's binding (SPEC §5.5): `to` an input of the node it points at, `from` an output of the node it leaves. */
export interface CanvasEdgeHw {
  from?: string;
  to?: string;
  [key: string]: unknown;
}

export interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: "top" | "right" | "bottom" | "left";
  toSide?: "top" | "right" | "bottom" | "left";
  fromEnd?: "none" | "arrow";
  toEnd?: "none" | "arrow";
  color?: string;
  label?: string;
  hw?: CanvasEdgeHw;
  [key: string]: unknown;
}

/** What a canvas FILE's own `hw` may carry — a state file's top level, less what the canvas says itself. */
export interface CanvasHw {
  label?: string;
  description?: string;
  inputs?: Record<string, ParameterDecl>;
  outputs?: Record<string, NamedParameterDecl>;
  vars?: Record<string, VarDecl>;
  [key: string]: unknown;
}

/** A JSON Canvas document. */
export interface JsonCanvas {
  nodes?: CanvasNode[];
  edges?: CanvasEdge[];
  hw?: CanvasHw;
  [key: string]: unknown;
}

// --- reading -----------------------------------------------------------------------------------------

/** An error reading a canvas — the loader reports it as a load error of the canvas's state. */
export class CanvasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanvasError";
  }
}

/** Whether a file (by name or path) is a canvas. */
export function isCanvasFile(path: string): boolean {
  return path.toLowerCase().endsWith(CANVAS_EXTENSION);
}

/** The info strings that make a text node an INLINE workflow, and what each is compiled as. */
export const INLINE_WORKFLOW_LANGS = { hw: "json", "hw-yaml": "yaml", "hw-ts": "ts", "hw-tsx": "tsx" } as const;
export type InlineWorkflowLang = keyof typeof INLINE_WORKFLOW_LANGS;

/** The suffixes a file node may name a workflow by: a state file, a script, another canvas. */
const WORKFLOW_FILE = /\.(canvas|state\.json|json|ya?ml|ts|js)$/i;

/** A key a workflow node is mounted under — its id, which has to read back out of `.children.<key>`. */
const CHILD_KEY = /^[A-Za-z0-9_-]+$/;

/** What compiles an inline `hw-ts` node: its states, by id — `<canvas id>/<node id>` and what is under it. */
export type InlineScriptCompiler = (request: { stateId: string; source: string; file: string }) => Record<string, StateDef>;

export interface CanvasReadOptions {
  /** Compiles an `hw-ts` node. Absent ⇒ a canvas holding one is refused, saying what is missing. */
  compileScript?: InlineScriptCompiler;
  /** The canvas file's path — what an inline script's file is placed under. Default `<canvas id>.canvas`. */
  file?: string;
}

/** The one fenced block a text node's whole text is, when its info string names an inline workflow. */
export function inlineWorkflowOf(text: string): { lang: InlineWorkflowLang; source: string } | undefined {
  const match = /^(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]+)[^\n]*\n([\s\S]*?)\n?\1[ \t]*$/.exec(text.trim());
  if (match === null) return undefined;
  const lang = match[2]!;
  if (!(lang in INLINE_WORKFLOW_LANGS)) return undefined;
  // The block must be ONE block: a closing fence inside the body would make it two.
  if (new RegExp(`^${match[1]}`, "m").test(match[3]!)) return undefined;
  return { lang: lang as InlineWorkflowLang, source: match[3]! };
}

/** The state id a file node names, when it names a workflow — its path without the suffix. */
export function workflowFileId(file: string): string | undefined {
  const normalized = file.replace(/\\/g, "/");
  return WORKFLOW_FILE.test(normalized) ? normalized.replace(WORKFLOW_FILE, "") : undefined;
}

/** How a node takes part: a variable, a workflow (inline or from a file), or drawing only. */
type NodeRole = { kind: "var"; name: string } | { kind: "inline"; lang: InlineWorkflowLang; source: string } | { kind: "file"; state: string } | { kind: "drawn" };

function roleOf(node: CanvasNode): NodeRole {
  if (node.type === "text") {
    const inline = typeof node.text === "string" ? inlineWorkflowOf(node.text) : undefined;
    if (inline !== undefined) return { kind: "inline", ...inline };
    const name = typeof node.hw?.name === "string" ? node.hw.name : VAR_NAME.test(node.id) ? node.id : undefined;
    return name === undefined ? { kind: "drawn" } : { kind: "var", name };
  }
  if (node.type === "file" && typeof node.file === "string") {
    const state = workflowFileId(node.file);
    if (state !== undefined) return { kind: "file", state };
  }
  return { kind: "drawn" };
}

function fail(message: string): never {
  throw new CanvasError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The state documents a canvas IS (SPEC §5.5): the canvas itself under `canvasId`, and each inline
 * workflow node under `<canvasId>/<node id>` (with whatever a script node compiled to beneath it).
 */
export function canvasStates(document: unknown, canvasId: string, options: CanvasReadOptions = {}): Record<string, StateDef> {
  if (!isObject(document)) fail("a canvas file must hold a JSON object");
  const doc = document as JsonCanvas;
  const nodes = doc.nodes ?? [];
  const edges = doc.edges ?? [];
  if (!Array.isArray(nodes)) fail("'nodes' must be an array");
  if (!Array.isArray(edges)) fail("'edges' must be an array");
  const hw: CanvasHw = isObject(doc.hw) ? doc.hw : {};
  if (doc.hw !== undefined && !isObject(doc.hw)) fail("the file's 'hw' must be an object");

  const out: Record<string, StateDef> = {};
  const roles = new Map<string, NodeRole>();
  const byId = new Map<string, CanvasNode>();
  for (const [i, node] of nodes.entries()) {
    if (!isObject(node) || typeof node.id !== "string" || typeof node.type !== "string") fail(`nodes[${i}] must be an object with an 'id' and a 'type'`);
    if (byId.has(node.id)) fail(`two nodes have the id '${node.id}'`);
    if (node.hw !== undefined && !isObject(node.hw)) fail(`node '${node.id}': 'hw' must be an object`);
    byId.set(node.id, node);
    roles.set(node.id, roleOf(node));
  }

  // --- variables: the document, each text node's part of it, and the file's own `vars` ---
  const vars: Record<string, VarDecl> = {
    [CANVAS_VAR]: {
      schema: { type: "object" } as JsonSchema,
      default: document as JsonValue,
      fileValue: true,
      description: "This canvas's whole JSON Canvas document — kept in its file.",
    },
  };
  const declare = (name: string, decl: VarDecl, what: string): void => {
    if (!VAR_NAME.test(name)) fail(`${what}: '${name}' is not a variable name — a name is an identifier (letters, digits, '_')`);
    if (vars[name] !== undefined) fail(`${what}: the canvas already has a variable '${name}'${name === CANVAS_VAR ? " — it holds the canvas's own document" : ""}`);
    vars[name] = decl;
  };
  for (const node of nodes) {
    const role = roles.get(node.id)!;
    if (role.kind !== "var") continue;
    declare(role.name, { schema: { type: "string" } as JsonSchema, view: { of: CANVAS_VAR, path: ["nodes", { id: node.id }, "text"] } }, `text node '${node.id}'`);
  }
  if (hw.vars !== undefined && !isObject(hw.vars)) fail("hw.vars must be an object of variable declarations");
  for (const [name, decl] of Object.entries(hw.vars ?? {})) {
    if (isObject(decl) && ((decl as VarDecl).view !== undefined || (decl as VarDecl).fileValue !== undefined)) fail(`hw.vars.${name}: 'view' and 'fileValue' are the canvas's own to write`);
    declare(name, decl, `hw.vars.${name}`);
  }

  // --- workflow nodes: children, each entered by a person's "Run" ---
  const children: Record<string, ChildDecl & { inputs?: Record<string, BindingDecl> }> = {};
  const transitions: TransitionDecl[] = [];
  for (const node of nodes) {
    const role = roles.get(node.id)!;
    if (role.kind !== "inline" && role.kind !== "file") continue;
    if (!CHILD_KEY.test(node.id)) fail(`workflow node '${node.id}': its id is what it is mounted under, and must be letters, digits, '_' or '-'`);
    const stateId = `${canvasId}/${node.id}`;
    if (role.kind === "inline") {
      for (const [id, def] of Object.entries(inlineStates(role.lang, role.source, stateId, node.id, canvasId, options))) {
        if (out[id] !== undefined) fail(`node '${node.id}' defines the state '${id}' twice`);
        out[id] = def;
      }
    }
    children[node.id] = {
      // An inline node is the canvas's own (`./<id>` under the canvas); a file node is a state from
      // elsewhere, named by its path from the workflow root as JSON Canvas paths are written.
      state: role.kind === "inline" ? `./${node.id}` : role.state,
      // Several nodes may run at once, and the canvas keeps listening while they do.
      async: true,
    };
    // `.event`-free and literal: the node's id is all a person's "Run" names.
    transitions.push({ name: `run ${node.id}`, when: `${ON_USER_EVENT}('${CANVAS_RUN_EVENT}', { node: '${node.id.replace(/'/g, "\\'")}' })`, to: node.id });
  }

  // --- edges with `hw`: bindings ---
  const wiredBy = new Map<string, string>();
  const wire = (child: string, input: string, binding: BindingDecl, edge: string): void => {
    const at = `${child}.${input}`;
    if (wiredBy.has(at)) fail(`edge '${edge}': input '${input}' of node '${child}' is already wired by edge '${wiredBy.get(at)!}'`);
    wiredBy.set(at, edge);
    (children[child]!.inputs ??= {})[input] = binding;
  };
  for (const [i, edge] of edges.entries()) {
    if (!isObject(edge)) fail(`edges[${i}] must be an object`);
    if (edge.hw === undefined) continue; // drawn only
    const name = typeof edge.id === "string" ? edge.id : `#${i}`;
    if (!isObject(edge.hw)) fail(`edge '${name}': 'hw' must be an object`);
    const from = byId.get(edge.fromNode);
    const to = byId.get(edge.toNode);
    if (from === undefined || to === undefined) fail(`edge '${name}' joins a node the canvas does not have ('${String(from === undefined ? edge.fromNode : edge.toNode)}')`);
    const fromRole = roles.get(from!.id)!;
    const toRole = roles.get(to!.id)!;
    const output = edge.hw.from;
    const input = edge.hw.to;
    if (output !== undefined && typeof output !== "string") fail(`edge '${name}': hw.from must name an output`);
    if (input !== undefined && typeof input !== "string") fail(`edge '${name}': hw.to must name an input`);
    const isWorkflow = (role: NodeRole): boolean => role.kind === "inline" || role.kind === "file";
    if (fromRole.kind === "var" && isWorkflow(toRole)) {
      if (input === undefined || output !== undefined) fail(`edge '${name}': from a text node into a workflow, an edge says hw.to — the input the variable is bound to — and no hw.from`);
      wire(to!.id, input!, `.vars.${fromRole.name}`, name);
    } else if (isWorkflow(fromRole) && isWorkflow(toRole)) {
      if (input === undefined || output === undefined) fail(`edge '${name}': between two workflows, an edge says hw.from (an output) and hw.to (an input)`);
      wire(to!.id, input!, `.children.${from!.id}.output.${output!}`, name);
      const needs = (children[to!.id]!.needs ??= []);
      if (!needs.includes(from!.id)) needs.push(from!.id);
    } else if (isWorkflow(fromRole) && toRole.kind === "var") {
      if (output === undefined || input !== undefined) fail(`edge '${name}': from a workflow into a text node, an edge says hw.from — the output assigned to the variable — and no hw.to`);
      const assign: ChildAssign = { output: output!, var: toRole.name, text: true };
      (children[from!.id]!.assigns ??= []).push(assign);
    } else {
      fail(`edge '${name}' has an 'hw' key but does not join a text node and a workflow, or two workflows — only those bind (a text node needs hw.name or an id that is a variable name)`);
    }
  }

  // --- unwired inputs bound on the node ---
  for (const node of nodes) {
    const child = children[node.id];
    if (child === undefined || node.hw?.inputs === undefined) continue;
    if (!isObject(node.hw.inputs)) fail(`node '${node.id}': hw.inputs must be an object of bindings, by input`);
    for (const [input, binding] of Object.entries(node.hw.inputs)) {
      if (wiredBy.has(`${node.id}.${input}`)) fail(`node '${node.id}': hw.inputs.${input} binds an input edge '${wiredBy.get(`${node.id}.${input}`)!}' already wires`);
      (child.inputs ??= {})[input] = binding as BindingDecl;
    }
  }

  const state: StateDef = {
    ...(typeof hw.label === "string" ? { label: hw.label } : {}),
    ...(typeof hw.description === "string" ? { description: hw.description } : {}),
    ...(hw.inputs !== undefined ? { inputs: hw.inputs } : {}),
    ...(hw.outputs !== undefined ? { outputs: hw.outputs } : {}),
    vars,
    operation: { kind: "function", function: RENDER_CANVAS, args: { canvas: { $var: CANVAS_VAR } } as unknown as Record<string, JsonValue> },
    children,
    sequence: [],
    transitions,
  };
  for (const key of Object.keys(hw)) {
    if (!["label", "description", "inputs", "outputs", "vars"].includes(key)) fail(`hw.${key}: a canvas's 'hw' may carry label, description, inputs, outputs and vars — the rest the canvas says itself`);
  }
  out[canvasId] = state;
  return out;
}

/** The state documents one inline workflow node compiles to. */
function inlineStates(lang: InlineWorkflowLang, source: string, stateId: string, nodeId: string, canvasId: string, options: CanvasReadOptions): Record<string, StateDef> {
  const where = `node '${nodeId}'`;
  if (lang === "hw" || lang === "hw-yaml") {
    let value: unknown;
    try {
      value = lang === "hw" ? JSON.parse(source) : parseYaml(source, { uniqueKeys: true });
    } catch (e) {
      throw new CanvasError(`${where}: its ${lang} block does not parse: ${(e as Error).message}`);
    }
    if (!isObject(value)) throw new CanvasError(`${where}: its ${lang} block must be a state document — an object`);
    // JSON-only, as a state file is: YAML's dates and non-string keys have no place in one.
    return { [stateId]: JSON.parse(JSON.stringify(value)) as StateDef };
  }
  if (options.compileScript === undefined) {
    throw new CanvasError(`${where}: an ${lang} node needs a script compiler — load the canvas with loadBundleFromDir, or pass compileScript (canvasScriptCompiler)`);
  }
  const base = (options.file ?? `${canvasId}${CANVAS_EXTENSION}`).replace(/\\/g, "/").replace(/\.canvas$/i, "");
  try {
    // An `hw-tsx` node is a `.tsx` script (SCRIPTS.md §19): its JSX compiles, its components are the run's.
    return options.compileScript({ stateId, source, file: `${base}/${nodeId}.${lang === "hw-tsx" ? "tsx" : "ts"}` });
  } catch (e) {
    throw new CanvasError(`${where}: ${(e as Error).message}`);
  }
}

/** Whether a canvas document holds an `hw-ts` node — whether reading it needs a script compiler. */
export function canvasNeedsCompiler(document: unknown): boolean {
  if (!isObject(document) || !Array.isArray(document.nodes)) return false;
  return (document.nodes as CanvasNode[]).some((node) => {
    const lang = node?.type === "text" && typeof node.text === "string" ? inlineWorkflowOf(node.text)?.lang : undefined;
    return lang === "hw-ts" || lang === "hw-tsx";
  });
}

/**
 * An {@link InlineScriptCompiler} over the script compiler (SCRIPTS.md) — loaded once, synchronous
 * after, as a loader needs. `base` is what every inline script compiles with: where its imports
 * resolve (`vfs`, `requirePath`, `roots`).
 */
export async function canvasScriptCompiler(base: Omit<CompileScriptOptions, "file" | "stateId" | "source">): Promise<InlineScriptCompiler> {
  const { compileScriptWith } = await import("./scriptCompile.js");
  const { loadSignatureContext } = await import("./signature.js");
  const context = await loadSignatureContext();
  return ({ stateId, source, file }) => compileScriptWith(context, { defaultMode: "calls", ...base, file, stateId, source }).documents;
}

// --- the file as the canvas variable's storage -----------------------------------------------------

/** The read half of a `Vfs` with a write beside it — what keeping a variable in a file needs. */
export interface VfsWriter {
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

/**
 * The `VarStore` that keeps a canvas state's `canvas` variable IN ITS FILE (SPEC §5.5, §4.8): a host
 * that opens a canvas runs it with `vars: { store: canvasVarStore(fs, path) }`, every change of the
 * document — a text node's variable assigned, a node moved through `render_canvas` — is written back
 * to the file, and the journal records its versions only. The canvas's other root variables (the
 * file's `hw.vars`) stay in the journal.
 *
 * Written with tabs, as Obsidian writes a canvas, so a file round-trips through either.
 */
export function canvasVarStore(fs: VfsWriter, path: string): VarStore {
  return {
    keeps: (name) => name === CANVAS_VAR,
    read: (name) => {
      if (name !== CANVAS_VAR) return undefined;
      const text = fs.read(path);
      if (text === undefined) return undefined;
      try {
        const value = JSON.parse(text) as unknown;
        return isObject(value) ? value : undefined;
      } catch {
        return undefined;
      }
    },
    write: (name, value) => {
      if (name !== CANVAS_VAR) return;
      fs.write(path, `${JSON.stringify(value, null, "\t")}\n`);
    },
  };
}
