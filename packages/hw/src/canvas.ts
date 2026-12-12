/**
 * A JSON Canvas file as a state (SPEC §5.5), and the `render_canvas` contract (SPEC §8.4).
 *
 * A `.canvas` file — JSON Canvas 1.0, the open format Obsidian uses — loads as a state whose id is its
 * path without the suffix. What hw reads are a few more keys on the file, on nodes and on edges, each
 * named for what it is (`name`, `role`, `schema`, `slot`, `inputs`, `workflow`, `fromPort`,
 * `toPort`), so a reader that knows nothing of hw draws the same canvas. Only these flat keys are read;
 * any other key is unknown and binds nothing. This module reads a canvas document into the state
 * documents it IS, which `loadBundle` then loads like any other; nothing downstream knows a canvas
 * was involved.
 *
 *  - A node of any type with a `role` — `input`, `output` or `variable` — is a VARIABLE, named by its
 *    `name`, else its id: a text node's text (parsed as JSON when its `schema` is not a string's), a
 *    file node's reference, a link node's URL, a group's object of the variables inside it. The file
 *    holds each one's default; a run holds its value. A node without a role is never a variable. A
 *    member of a group with `input` or `output` is also that input or output, its value the field.
 *  - A text node with no role that is one fenced `hw` / `hw-yaml` / `hw-ts` / `hw-tsx` block is an
 *    INLINE workflow, the state `<canvas id>/<node id>`, enclosed by the canvas — it reads and assigns
 *    its variables.
 *  - A file node with no role naming a workflow is a child MOUNT from elsewhere, starting a scope chain
 *    of its own.
 *  - An edge binds when it joins a variable and a workflow node, or two workflow nodes: into an input,
 *    from a sibling's output, or an output ASSIGNED to a variable as soon as it has a value (SPEC §4.3).
 *  - `input` and `output` give a wired canvas its signature; `workflow` makes the canvas the UI of that
 *    workflow, each role binding its kind by name — an input, an output (shown as soon as it
 *    resolves), a root variable, else a variable of the canvas's own.
 *  - Read for a CALL, the canvas runs the nodes its outputs need, in order; read as OPENED by a person,
 *    nothing runs by itself and each node is entered by a rule listening for
 *    `on_user_event('canvas.run', { node: '<id>' })`, until `canvas.close` ends it.
 *
 * Layout — positions, sizes, colours, the view — is not hw's. The loader reads none of it, and what
 * the file holds as values (a variable's default, the document itself) is kept out of the snapshot hash.
 */
import { parse as parseYaml } from "yaml";
import type { JsonSchema, JsonValue } from "@declarative-ai/exec";
import { isSubschema, type Schema } from "@declarative-ai/validate";
import type { BindingDecl, ChildAssign, ChildDecl, NamedParameterDecl, ParameterDecl, StateDef, TransitionDecl, VarDecl } from "./format.js";
import type { CompileScriptOptions } from "./scriptCompile.js";
import { VAR_NAME } from "./vars.js";

/** The UI function a canvas is drawn by (SPEC §8.4): `render_canvas({ canvas: { $var }, variables })`. */
export const RENDER_CANVAS = "render_canvas";

/** The variable a canvas state holds its whole document — its definition — in (SPEC §8.4). */
export const CANVAS_VAR = "canvas";

/** The user event a person's "Run" on a canvas node is (SPEC §5.5): `{ node: '<id>' }`. */
export const CANVAS_RUN_EVENT = "canvas.run";

/** The user event a person's closing an opened canvas is (SPEC §5.5): the canvas state ends, successfully. */
export const CANVAS_CLOSE_EVENT = "canvas.close";

/** The host function a canvas's run rules listen through. It must be registered as a LISTENING deferred function. */
export const ON_USER_EVENT = "on_user_event";

/** The suffix a canvas file has. */
export const CANVAS_EXTENSION = ".canvas";

/** The child key a backed canvas mounts its workflow under (SPEC §5.5). */
export const CANVAS_WORKFLOW_CHILD = "workflow";

/** The last segment of a backed canvas's board state, `<canvas id>/$canvas` — no node id starts with `$`. */
export const CANVAS_BOARD_SEGMENT = "$canvas";

/** Who owns a variable a canvas shows: the backing workflow (SPEC §5.5), or the canvas itself. */
export type CanvasVariableOwner = "workflow" | "canvas";

/**
 * What `render_canvas` is told of one variable its canvas shows, by name (its `variables` argument):
 * who owns it, whether a person may assign it, and its type. Values are not here — the host reads them
 * from the run and hands them to the drawing (SPEC §8.4).
 */
export interface CanvasVariableDecl {
  owner: CanvasVariableOwner;
  readOnly?: true;
  schema?: JsonSchema;
  /**
   * Fields of a group variable a person may not assign, each a path inside its value: a member that
   * is a backing workflow's input or output (SPEC §5.5). The rest of the group is the person's.
   */
  readOnlyFields?: string[][];
}

/**
 * `render_canvas`'s argument contract: `canvas` is a JSON Canvas document, passed as a VARIABLE
 * (`{ "$var": "<name>" }`, SPEC §8.3) — so the drawing is handed the value, redrawn on every change,
 * and given `assign` to write the whole document back. `variables` names the variables its nodes show
 * ({@link CanvasVariableDecl}), which the host draws over the document with their current values.
 */
export const RENDER_CANVAS_SIGNATURE = {
  input: {
    canvas: { kind: "json", index: 0, schema: { type: "object" } },
    variables: { kind: "json", index: 1, optional: true, schema: { type: "object" } },
  },
  output: { name: "output", kind: "json", schema: { type: "null" } },
} as const;

/** The arguments a `render_canvas` operation is written with. */
export interface RenderCanvasArgs {
  canvas: { $var: string };
  variables?: Record<string, CanvasVariableDecl>;
}

// --- JSON Canvas 1.0, with hw's keys ------------------------------------------------------------------

/** The roles that make a node a variable (SPEC §5.5). */
export const CANVAS_ROLES = ["input", "output", "variable"] as const;
export type CanvasRole = (typeof CANVAS_ROLES)[number];

/** Whether a value is one of the roles that make a node a variable. */
export function isCanvasRole(value: unknown): value is CanvasRole {
  return typeof value === "string" && (CANVAS_ROLES as readonly string[]).includes(value);
}

/** The keys hw reads on a node, flat. Layout (`layout`, `flex`) and drawing (`render`, `cards`) are not hw's. */
export interface CanvasNodeKeys {
  /** A variable's name (an identifier); without one, the node's id. Without a `role` it means nothing to hw. */
  name?: string;
  /**
   * The node is a variable: `input` or `output` — one of a wired canvas's inputs or outputs, or the
   * backing workflow's input or output of its name; `variable` — internal, or the backing workflow's
   * root variable of its name.
   */
  role?: CanvasRole;
  /** The variable's JSON Schema; without one its type is its node type's. */
  schema?: JsonSchema;
  /** Drawings whose config names this slot are drawn in this node (SPEC §8.4). */
  slot?: string;
  /** A workflow node's values for inputs no edge wires, as bindings. */
  inputs?: Record<string, BindingDecl>;
}

interface CanvasNodeBase extends CanvasNodeKeys {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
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
  /** The output at the edge's workflow end it leaves — optional where the node has one, or one named like the variable. */
  fromPort?: string;
  /** The input at the edge's workflow end it enters — optional likewise. */
  toPort?: string;
  [key: string]: unknown;
}

/** The view a canvas was last left at — the board's, never hw's. */
export interface CanvasViewport {
  x?: number;
  y?: number;
  zoom?: number;
}

/** A JSON Canvas document. */
export interface JsonCanvas {
  nodes?: CanvasNode[];
  edges?: CanvasEdge[];
  /** The workflow this canvas is the UI of (SPEC §5.5), by its path, as a file node names one. */
  workflow?: string;
  label?: string;
  description?: string;
  viewport?: CanvasViewport;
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
const WORKFLOW_FILE = /\.(canvas|state\.json|json|ya?ml|tsx|ts|js)$/i;

/** A key a workflow node is mounted under — its id, which has to read back out of `.children.<key>`. */
const CHILD_KEY = /^[A-Za-z0-9_-]+$/;

/** What compiles an inline `hw-ts` node: its states, by id — `<canvas id>/<node id>` and what is under it. */
export type InlineScriptCompiler = (request: { stateId: string; source: string; file: string }) => Record<string, StateDef>;

/** Which of the two states one canvas file is read as (SPEC §5.5). */
export type CanvasMode = "called" | "opened";

export interface CanvasReadOptions {
  /** Compiles an `hw-ts` node. Absent ⇒ a canvas holding one is refused, saying what is missing. */
  compileScript?: InlineScriptCompiler;
  /** The canvas file's path — what an inline script's file is placed under. Default `<canvas id>.canvas`. */
  file?: string;
  /**
   * `called` (the default) — mounted by a workflow, or a node on another canvas: it runs the workflow
   * nodes its outputs need, in dependency order, and draws nothing. `opened` — by a person: it draws
   * itself with `render_canvas`, runs nothing by itself, and runs a node on its `canvas.run` event.
   */
  mode?: CanvasMode;
  /**
   * The state document a file node, or the canvas's `workflow`, names — by the reference the canvas
   * wrote (its path without the suffix) — read for its inputs, outputs and variables: which port an
   * edge means, and whether its types fit. The loader supplies it. Absent, or answering `undefined`,
   * a port must be written on the edge, and the canvas cannot be backed.
   */
  stateOf?: (ref: string) => StateDef | undefined;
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

/** The state reference a file node names, when it names a workflow — its path without the suffix. */
export function workflowFileId(file: string): string | undefined {
  const normalized = file.replace(/\\/g, "/");
  return WORKFLOW_FILE.test(normalized) ? normalized.replace(WORKFLOW_FILE, "") : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The type a variable node has without a `schema` (SPEC §5.5). */
const STRING: JsonSchema = { type: "string" };

/** A file node's variable: a reference to the file, its content read when used. */
export interface CanvasFileRef {
  path: string;
  subpath?: string;
  mediaType: string;
}

/** The type of a file node's variable (SPEC §5.5). */
export const CANVAS_FILE_SCHEMA: JsonSchema = {
  type: "object",
  properties: { path: { type: "string" }, subpath: { type: "string" }, mediaType: { type: "string" } },
  required: ["path", "mediaType"],
};

const MEDIA_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  canvas: "application/json",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  js: "text/javascript",
  yaml: "application/yaml",
  yml: "application/yaml",
};

/** The media type a file is read as, by its extension. */
export function mediaTypeOf(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return (ext !== undefined ? MEDIA_TYPES[ext] : undefined) ?? "application/octet-stream";
}

/** Whether a schema says its value is a string — a text node's text is then the value as it is. */
function isStringSchema(schema: JsonSchema): boolean {
  if (schema.type === "string") return true;
  if (schema.type !== undefined) return false;
  const values = Array.isArray(schema.enum) ? schema.enum : "const" in schema ? [schema.const] : undefined;
  return values !== undefined && values.length > 0 && values.every((v) => typeof v === "string");
}

/** How a node takes part: a variable, a workflow (inline or from a file), or drawing only. */
type NodePart =
  | { kind: "var"; name: string; type: "text" | "file" | "link" | "group" }
  | { kind: "inline"; lang: InlineWorkflowLang; source: string }
  | { kind: "file"; ref: string }
  | { kind: "drawn" };

function fail(message: string): never {
  throw new CanvasError(message);
}

/**
 * The name a variable node's variable has: its `name`, else its id when that is an identifier — and
 * a node with neither is a load error naming it. Only a node with a role is asked.
 */
function variableNameOf(node: CanvasNode): string {
  const name = node.name;
  if (name !== undefined) {
    if (typeof name !== "string" || !VAR_NAME.test(name)) {
      fail(`node '${node.id}': its name '${String(name)}' is not a variable name — a name is an identifier (letters, digits, '_')`);
    }
    return name;
  }
  if (typeof node.id === "string" && VAR_NAME.test(node.id)) return node.id;
  return fail(`node '${node.id}' has role '${String(node.role)}' but no name, and its id is not an identifier (letters, digits, '_') — give it a name`);
}

function partOf(node: CanvasNode): NodePart {
  const role = node.role;
  if (role !== undefined && !isCanvasRole(role)) fail(`node '${node.id}': role must be "input", "output" or "variable"`);
  // A role makes a node a variable, whatever its type and whatever it holds: a text node with a role
  // is its text even when that is a fenced workflow, a file node a reference even to a workflow.
  // Without a role, `name` means nothing to hw.
  if (role !== undefined && (node.type === "text" || (node.type === "file" && typeof node.file === "string") || node.type === "link" || node.type === "group")) {
    return { kind: "var", name: variableNameOf(node), type: node.type };
  }
  if (node.type === "text") {
    const inline = typeof node.text === "string" ? inlineWorkflowOf(node.text) : undefined;
    return inline !== undefined ? { kind: "inline", ...inline } : { kind: "drawn" };
  }
  if (node.type === "file" && typeof node.file === "string") {
    const ref = workflowFileId(node.file);
    return ref !== undefined ? { kind: "file", ref } : { kind: "drawn" };
  }
  // Anything else — a note, a picture, a group for layout, a node type JSON Canvas 1.0 does not have — is drawn only.
  return { kind: "drawn" };
}

/** A node's rectangle, when it has one. */
function rectOf(node: CanvasNode): { x: number; y: number; w: number; h: number } | undefined {
  const { x, y, width, height } = node;
  return [x, y, width, height].every((v) => typeof v === "number" && Number.isFinite(v)) ? { x, y, w: width, h: height } : undefined;
}

/** One variable node, as the canvas holds it. */
interface CanvasVar {
  node: CanvasNode;
  name: string;
  type: "text" | "file" | "link" | "group";
  /** The named group it sits inside — the smallest — if any: then it is a field of that group's value. */
  group?: CanvasVar;
  members: CanvasVar[];
  schema: JsonSchema;
  /** Whether the schema was written on the node rather than taken from its type. */
  declared: boolean;
  value: unknown;
}

/** Where each variable node's value is (SPEC §5.5): the top-level variable's name, then the field names inside groups. */
export interface CanvasVariableNode {
  node: string;
  path: string[];
}

/**
 * The variable nodes of a canvas and where each one's value is: `path[0]` is the variable a run holds
 * (and `render_canvas` is handed by name); a node inside a named group is a field of the group's value,
 * `path[1]` and so on. What a board needs to draw a value over its node.
 */
export function canvasVariableNodes(document: unknown): CanvasVariableNode[] {
  if (!isObject(document)) return [];
  const { vars } = readVariables(document as JsonCanvas);
  return vars.map((v) => ({ node: v.node.id, path: pathOf(v) }));
}

/** The top-level variable a variable node's value is part of: itself, or the outermost group it sits in. */
function topOf(v: CanvasVar): CanvasVar {
  return v.group === undefined ? v : topOf(v.group);
}

function pathOf(v: CanvasVar): string[] {
  const out: string[] = [];
  for (let at: CanvasVar | undefined = v; at !== undefined; at = at.group) out.unshift(at.name);
  return out;
}

/** Every variable node, each placed in its smallest enclosing named group, and their values and types. */
function readVariables(doc: JsonCanvas): { vars: CanvasVar[]; top: CanvasVar[] } {
  const vars: CanvasVar[] = [];
  for (const node of doc.nodes ?? []) {
    if (!isObject(node)) continue;
    const part = partOf(node);
    if (part.kind !== "var") continue;
    if (node.schema !== undefined && !isObject(node.schema)) fail(`node '${node.id}': its schema must be a JSON Schema object`);
    vars.push({ node, name: part.name, type: part.type, members: [], schema: {}, declared: node.schema !== undefined, value: undefined });
  }
  // Membership is the rectangle (JSON Canvas 1.0): a variable sits in the smallest named group whose
  // rectangle holds its own — a group, in one strictly larger, so nested groups nest.
  const groups = vars.filter((v) => v.type === "group" && rectOf(v.node) !== undefined);
  for (const v of vars) {
    const r = rectOf(v.node);
    if (r === undefined) continue;
    let best: { g: CanvasVar; area: number } | undefined;
    for (const g of groups) {
      if (g === v) continue;
      const gr = rectOf(g.node)!;
      const area = gr.w * gr.h;
      const holds = r.x >= gr.x && r.y >= gr.y && r.x + r.w <= gr.x + gr.w && r.y + r.h <= gr.y + gr.h;
      if (!holds || (v.type === "group" && area <= r.w * r.h)) continue;
      if (best === undefined || area < best.area) best = { g, area };
    }
    if (best !== undefined) {
      v.group = best.g;
      best.g.members.push(v);
    }
  }
  const top = vars.filter((v) => v.group === undefined);
  const unique = (list: CanvasVar[], where: string): void => {
    const seen = new Map<string, string>();
    for (const v of list) {
      const other = seen.get(v.name);
      if (other !== undefined) fail(`nodes '${other}' and '${v.node.id}' are both named '${v.name}'${where}`);
      seen.set(v.name, v.node.id);
    }
  };
  unique(top, "");
  for (const g of groups) unique(g.members, ` inside the group '${g.node.id}'`);
  const settle = (v: CanvasVar): void => {
    for (const m of v.members) settle(m);
    if (v.type === "group") {
      const properties: Record<string, JsonValue> = {};
      const value: Record<string, unknown> = {};
      for (const m of v.members) {
        properties[m.name] = m.schema as JsonValue;
        if (m.value !== undefined) value[m.name] = m.value;
      }
      v.schema = v.declared ? (v.node.schema as JsonSchema) : { type: "object", properties };
      v.value = value;
      return;
    }
    if (v.type === "file") {
      const node = v.node as CanvasFileNode;
      v.schema = v.declared ? (node.schema as JsonSchema) : CANVAS_FILE_SCHEMA;
      v.value = { path: node.file, ...(typeof node.subpath === "string" ? { subpath: node.subpath } : {}), mediaType: mediaTypeOf(node.file) };
      return;
    }
    if (v.type === "link") {
      v.schema = v.declared ? (v.node.schema as JsonSchema) : STRING;
      v.value = typeof (v.node as CanvasLinkNode).url === "string" ? (v.node as CanvasLinkNode).url : undefined;
      return;
    }
    v.schema = v.declared ? (v.node.schema as JsonSchema) : STRING;
    const text = typeof (v.node as CanvasTextNode).text === "string" ? (v.node as CanvasTextNode).text : "";
    if (isStringSchema(v.schema)) v.value = text;
    else if (text.trim() === "") v.value = undefined;
    else {
      try {
        v.value = JSON.parse(text) as unknown;
      } catch (e) {
        fail(`node '${v.node.id}': its schema is not a string's, so its text is read as JSON, and it does not parse: ${(e as Error).message}`);
      }
    }
  };
  for (const v of top) settle(v);
  return { vars, top };
}

/** A workflow node's ports, when its document is known. */
interface Ports {
  inputs: Record<string, ParameterDecl>;
  outputs: Record<string, NamedParameterDecl>;
}

function portsOf(doc: StateDef | undefined): Ports | undefined {
  if (doc === undefined) return undefined;
  return { inputs: isObject(doc.inputs) ? doc.inputs : {}, outputs: isObject(doc.outputs) ? doc.outputs : {} };
}

/** Whether a value of type `sub` may go where `sup` is wanted — `undefined` when it may, else why not. */
function misfit(sub: JsonSchema | undefined, sup: JsonSchema | undefined): string | undefined {
  if (sub === undefined || sup === undefined) return undefined;
  const check = isSubschema(sub as Schema, sup as Schema);
  return check.ok ? undefined : (check.reason ?? "the types differ");
}

/** ` — <what>: a, b` for a message, or nothing when there are none. */
function namesOf(record: Record<string, unknown>, what: string): string {
  const names = Object.keys(record);
  return names.length === 0 ? " — it has none" : ` — ${what}: ${names.map((n) => `'${n}'`).join(", ")}`;
}

function describeSchema(schema: JsonSchema | undefined): string {
  return schema === undefined ? "any" : JSON.stringify(schema);
}

/**
 * The state documents a canvas IS (SPEC §5.5): the canvas itself under `canvasId`, each inline
 * workflow node under `<canvasId>/<node id>` (with whatever a script node compiled to beneath it),
 * and — for a canvas that names a `workflow` and is opened — its board under `<canvasId>/$canvas`.
 */
export function canvasStates(document: unknown, canvasId: string, options: CanvasReadOptions = {}): Record<string, StateDef> {
  if (!isObject(document)) fail("a canvas file must hold a JSON object");
  if (document["nodes"] !== undefined && !Array.isArray(document["nodes"])) fail("'nodes' must be an array");
  if (document["edges"] !== undefined && !Array.isArray(document["edges"])) fail("'edges' must be an array");
  const doc = document as JsonCanvas;
  const mode = options.mode ?? "called";
  const nodes = doc.nodes ?? [];
  const edges = doc.edges ?? [];

  const parts = new Map<string, NodePart>();
  const byId = new Map<string, CanvasNode>();
  for (const [i, node] of nodes.entries()) {
    if (!isObject(node) || typeof node.id !== "string" || typeof node.type !== "string") fail(`nodes[${i}] must be an object with an 'id' and a 'type'`);
    if (byId.has(node.id)) fail(`two nodes have the id '${node.id}'`);
    byId.set(node.id, node);
    parts.set(node.id, partOf(node));
  }
  const { vars: allVars, top } = readVariables(doc);
  const varOfNode = new Map(allVars.map((v) => [v.node.id, v]));

  // --- the backing workflow (SPEC §5.5) ---
  const backedBy = doc.workflow;
  if (backedBy !== undefined && (typeof backedBy !== "string" || backedBy.trim() === "")) fail("'workflow' must be the path of the workflow this canvas is the UI of");
  const workflowRef = backedBy === undefined ? undefined : (workflowFileId(backedBy) ?? backedBy.replace(/\\/g, "/"));
  const workflow = workflowRef === undefined ? undefined : options.stateOf?.(workflowRef);
  if (workflowRef !== undefined && workflow === undefined) {
    fail(`'workflow': '${backedBy!}' is not a workflow this canvas can read — it must be loaded beside the canvas`);
  }
  const boardId = workflowRef !== undefined ? `${canvasId}/${CANVAS_BOARD_SEGMENT}` : canvasId;

  // What a backing workflow names: its root's variables, its inputs and its outputs.
  const workflowVars = isObject(workflow?.vars) ? (workflow!.vars as Record<string, VarDecl>) : {};
  const workflowInputs = isObject(workflow?.inputs) ? (workflow!.inputs as Record<string, ParameterDecl>) : {};
  const workflowOutputs = isObject(workflow?.outputs) ? (workflow!.outputs as Record<string, NamedParameterDecl>) : {};
  type Binding = { owner: "workflow"; as: "var" | "input" | "output"; schema: JsonSchema | undefined } | { owner: "canvas" };
  /**
   * What a top-level variable binds to in a backed canvas — by its role: `input` the workflow's input
   * of its name, `output` its output, `variable` its root variable if it has one, else the canvas's
   * own. An input or output the workflow does not have is a load error naming the node.
   */
  const bindingOf = (v: CanvasVar): Binding => {
    if (workflow === undefined) return { owner: "canvas" };
    const role = v.node.role as CanvasRole;
    if (role === "input") {
      const decl = workflowInputs[v.name];
      if (decl === undefined) fail(`node '${v.node.id}' has role "input", and the workflow '${backedBy!}' has no input '${v.name}'${namesOf(workflowInputs, "its inputs")}`);
      return { owner: "workflow", as: "input", schema: decl.schema };
    }
    if (role === "output") {
      const decl = workflowOutputs[v.name];
      if (decl === undefined) fail(`node '${v.node.id}' has role "output", and the workflow '${backedBy!}' has no output '${v.name}'${namesOf(workflowOutputs, "its outputs")}`);
      return { owner: "workflow", as: "output", schema: decl.schema };
    }
    if (workflowVars[v.name] !== undefined) return { owner: "workflow", as: "var", schema: workflowVars[v.name]!.schema };
    return { owner: "canvas" };
  };
  /** The kind each top-level variable bound to the workflow is bound as. */
  const boundAs = new Map<string, "var" | "input" | "output">();

  // --- variables: the document, and each top-level variable node ---
  const vars: Record<string, VarDecl> = {
    [CANVAS_VAR]: {
      schema: { type: "object" } as JsonSchema,
      default: document as JsonValue,
      fileValue: true,
      description: "This canvas's JSON Canvas document — its definition. The app that opened the file saves it.",
    },
  };
  const inputs: Record<string, ParameterDecl> = {};
  const outputs: Record<string, NamedParameterDecl> = {};
  const shown: Record<string, CanvasVariableDecl> = {};
  /** Inputs of a backing workflow the board reads, wired from the workflow's scope. */
  const boardInputs: Record<string, ParameterDecl> = {};
  /** Outputs of a backing workflow the board shows, handed to its variables as they resolve. */
  const boardOutputs: ChildAssign[] = [];
  /** The type each top-level variable has in the run — the workflow's, for one bound to it. */
  const typeOf = new Map<string, JsonSchema | undefined>();
  for (const v of top) {
    if (v.name === CANVAS_VAR) fail(`node '${v.node.id}': '${CANVAS_VAR}' is the canvas's own document — name the variable something else`);
    const role = v.node.role as CanvasRole;
    const bound = bindingOf(v);
    if (bound.owner === "workflow") {
      boundAs.set(v.name, bound.as);
      const why = misfit(v.schema, bound.schema);
      if (why !== undefined) {
        fail(`node '${v.node.id}' is bound to the workflow's ${bound.as} '${v.name}', whose type is ${describeSchema(bound.schema)}, and the node's (${describeSchema(v.schema)}) does not fit it: ${why}`);
      }
      typeOf.set(v.name, bound.schema);
      if (bound.as === "var") {
        shown[v.name] = { owner: "workflow", ...(bound.schema !== undefined ? { schema: bound.schema } : {}) };
        continue;
      }
      const schema = bound.schema ?? v.schema;
      if (bound.as === "input") {
        // An input is read where the workflow's scope has it, and is never assigned.
        boardInputs[v.name] = { schema, optional: true };
        vars[v.name] = { schema, default: `.inputs.${v.name}`, const: true };
      } else {
        // An output is handed to the node as soon as it resolves, and again whenever it changes
        // (SPEC §4.3) — the attach's `assigns`; until then the node shows its default. Nothing else
        // writes it.
        vars[v.name] = { schema, ...(v.value !== undefined ? { default: v.value as JsonValue, fileValue: true as const } : {}), const: true };
        boardOutputs.push({ output: v.name, var: v.name });
      }
      shown[v.name] = { owner: "workflow", readOnly: true, schema };
      continue;
    }
    typeOf.set(v.name, v.schema);
    shown[v.name] = { owner: "canvas", schema: v.schema };
    if (role === "input") {
      inputs[v.name] = { schema: v.schema, ...(v.value !== undefined ? { default: v.value as JsonValue, fileValue: true as const } : {}) };
      vars[v.name] = { schema: v.schema, default: `.inputs.${v.name}` };
    } else {
      vars[v.name] = { schema: v.schema, ...(v.value !== undefined ? { default: v.value as JsonValue, fileValue: true as const } : {}) };
      if (role === "output") outputs[v.name] = { schema: v.schema, binding: `.vars.${v.name}` };
    }
  }
  // --- members of a group variable with a role of their own (SPEC §5.5) ---
  // A member with `input` or `output` is itself an input or output, as any node with that role is, and
  // its value is also its field of the group's object. Its group's own role still governs the group: an
  // output inside an input group, or an input inside an output group, would be two writers of one value.
  /** Which node gave each input and each output its name: a name is given once. */
  const signatureNodes = { input: new Map<string, string>(), output: new Map<string, string>() };
  const claim = (kind: "input" | "output", name: string, node: string): void => {
    const other = signatureNodes[kind].get(name);
    if (other !== undefined) fail(`nodes '${other}' and '${node}' are both the ${kind} '${name}' — an ${kind} is named once, across groups and their members`);
    signatureNodes[kind].set(name, node);
  };
  for (const v of top) if (v.node.role === "input" || v.node.role === "output") claim(v.node.role, v.name, v.node.id);
  /** The top-level variable each output of the canvas reads — for the order a called canvas runs in. */
  const outputVar = new Map<string, string>(Object.keys(outputs).map((name) => [name, name]));
  /** Fields of top-level variables an input fills at entry. */
  const boundFields = new Map<string, Array<{ path: string[]; binding: BindingDecl }>>();
  const bindField = (topName: string, path: string[], binding: BindingDecl): void => {
    const list = boundFields.get(topName) ?? [];
    list.push({ path, binding });
    boundFields.set(topName, list);
  };
  const readOnlyField = (topName: string, path: string[]): void => {
    const decl = shown[topName];
    if (decl !== undefined && decl.readOnly !== true) (decl.readOnlyFields ??= []).push(path);
  };
  /** Members whose field a backing workflow fills: nothing on the canvas assigns them. */
  const workflowFields = new Map<CanvasVar, "input" | "output">();
  for (const v of allVars) {
    const role = v.node.role as CanvasRole;
    if (v.group === undefined || role === "variable") continue;
    const opposite = role === "input" ? "output" : "input";
    let covered = false;
    for (let g: CanvasVar | undefined = v.group; g !== undefined; g = g.group) {
      if (g.node.role === opposite) {
        fail(`node '${v.node.id}' has role "${role}" inside the group '${g.node.id}', whose role is "${opposite}": the ${opposite === "input" ? "group's input" : "group's output"} fills the field, and so would the node's ${role} — two writers of one value. Give the node role "variable", or change the group's`);
      }
      if (g.node.role === role) covered = true;
    }
    claim(role, v.name, v.node.id);
    const topVar = topOf(v);
    const path = pathOf(v);
    if (workflow !== undefined) {
      const decl = role === "input" ? workflowInputs[v.name] : workflowOutputs[v.name];
      if (decl === undefined) {
        fail(`node '${v.node.id}' has role "${role}", and the workflow '${backedBy!}' has no ${role} '${v.name}'${namesOf(role === "input" ? workflowInputs : workflowOutputs, `its ${role}s`)}`);
      }
      const why = misfit(v.schema, decl.schema);
      if (why !== undefined) {
        fail(`node '${v.node.id}' is bound to the workflow's ${role} '${v.name}', whose type is ${describeSchema(decl.schema)}, and the node's (${describeSchema(v.schema)}) does not fit it: ${why}`);
      }
      workflowFields.set(v, role);
      // Inside a group that is the workflow's input or output, the group's value fills the field already.
      if (covered) continue;
      if (role === "input") {
        if (boundAs.get(topVar.name) === "var") {
          fail(`node '${v.node.id}' has role "input" inside the group '${topVar.node.id}', which is the workflow's variable '${topVar.name}': the workflow fills that variable, and its input cannot be written into it — make the group the canvas's own (a name the workflow's root does not declare), or give the node role "variable"`);
        }
        // Read where the workflow's scope has it, into the field, at entry.
        boardInputs[v.name] = { schema: decl.schema ?? v.schema, optional: true };
        bindField(topVar.name, path.slice(1), `.inputs.${v.name}`);
      } else {
        // Handed to the field as soon as it resolves, and again whenever it changes (SPEC §4.3).
        boardOutputs.push({ output: v.name, var: path[0]!, path: path.slice(1) });
      }
      readOnlyField(topVar.name, path.slice(1));
      continue;
    }
    // A wired canvas: the member is in the signature, as any input or output is.
    if (role === "input") {
      inputs[v.name] = { schema: v.schema, ...(v.value !== undefined ? { default: v.value as JsonValue, fileValue: true as const } : {}) };
      // Inside an input group, the group's input fills the field: the member's is redundant.
      if (!covered) bindField(topVar.name, path.slice(1), `.inputs.${v.name}`);
    } else {
      outputs[v.name] = { schema: v.schema, binding: `.vars.${path.join(".")}` };
      outputVar.set(v.name, topVar.name);
    }
  }
  for (const [name, fields] of boundFields) vars[name] = { ...vars[name]!, fileValue: true, boundFields: fields };

  // --- workflow nodes: children ---
  const out: Record<string, StateDef> = {};
  const children: Record<string, ChildDecl> = {};
  const ports = new Map<string, Ports | undefined>();
  const workflowNodes: string[] = [];
  for (const node of nodes) {
    const part = parts.get(node.id)!;
    if (part.kind !== "inline" && part.kind !== "file") continue;
    if (!CHILD_KEY.test(node.id)) fail(`workflow node '${node.id}': its id is what it is mounted under, and must be letters, digits, '_' or '-'`);
    if (workflowRef !== undefined && node.id === CANVAS_WORKFLOW_CHILD) fail(`workflow node '${node.id}': '${CANVAS_WORKFLOW_CHILD}' is where a backed canvas mounts its workflow — give the node another id`);
    workflowNodes.push(node.id);
    const stateId = `${canvasId}/${node.id}`;
    if (part.kind === "inline") {
      const states = inlineStates(part.lang, part.source, stateId, node.id, canvasId, options);
      for (const [id, def] of Object.entries(states)) {
        if (out[id] !== undefined) fail(`node '${node.id}' defines the state '${id}' twice`);
        out[id] = def;
      }
      ports.set(node.id, portsOf(states[stateId]));
    } else {
      ports.set(node.id, portsOf(options.stateOf?.(part.ref)));
    }
    children[node.id] = {
      // An inline node is the canvas's own; a file node is a state from elsewhere, named by its path
      // from the workflow root as JSON Canvas paths are written.
      state: part.kind === "inline" ? stateId : part.ref,
      // An inline node is part of the canvas's definition, whatever its id is under (a backed canvas's
      // board is not its parent by id).
      ...(part.kind === "inline" ? { encloses: true as const } : {}),
      // Opened, several nodes may run at once, and the canvas keeps listening while they do.
      ...(mode === "opened" ? { async: true } : {}),
    };
  }

  // --- edges: bindings ---
  const isWorkflow = (part: NodePart | undefined): boolean => part?.kind === "inline" || part?.kind === "file";
  const wiredBy = new Map<string, string>();
  /** Which workflow nodes each one reads from — an edge between them, or a variable one assigns and the other reads. */
  const readsFrom = new Map<string, Set<string>>(workflowNodes.map((id) => [id, new Set<string>()]));
  const writersOf = new Map<string, Set<string>>();
  const readersOf = new Map<string, Set<string>>();
  const addTo = (map: Map<string, Set<string>>, key: string, value: string): void => {
    let set = map.get(key);
    if (set === undefined) map.set(key, (set = new Set()));
    set.add(value);
  };
  const wire = (child: string, input: string, binding: BindingDecl, edge: string): void => {
    const at = `${child}.${input}`;
    if (wiredBy.has(at)) fail(`edge '${edge}': input '${input}' of node '${child}' is already wired by edge '${wiredBy.get(at)!}'`);
    wiredBy.set(at, edge);
    (children[child]!.inputs ??= {})[input] = binding;
  };
  /** The one port on a side, or the one named like `like` — `undefined` when neither decides. */
  const pick = (names: string[], like: string | undefined): string | undefined => (names.length === 1 ? names[0] : like !== undefined && names.includes(like) ? like : undefined);
  const typeOfVar = (v: CanvasVar): JsonSchema | undefined => (v.group === undefined ? typeOf.get(v.name) : v.schema);
  for (const [i, raw] of edges.entries()) {
    if (!isObject(raw)) fail(`edges[${i}] must be an object`);
    const edge = raw as CanvasEdge;
    const name = typeof edge.id === "string" ? edge.id : `#${i}`;
    const from = byId.get(edge.fromNode);
    const to = byId.get(edge.toNode);
    // An edge to a node the canvas does not have binds nothing: it is drawn, or not, by the board.
    if (from === undefined || to === undefined) continue;
    const fromPart = parts.get(from.id);
    const toPart = parts.get(to.id);
    const fromVar = varOfNode.get(from.id);
    const toVar = varOfNode.get(to.id);
    let fromPort = edge.fromPort;
    let toPort = edge.toPort;
    if (fromPort !== undefined && typeof fromPort !== "string") fail(`edge '${name}': fromPort must name an output`);
    if (toPort !== undefined && typeof toPort !== "string") fail(`edge '${name}': toPort must name an input`);
    const undecided = (side: "input" | "output", node: string, like: string | undefined, known: boolean): never =>
      fail(
        known
          ? `edge '${name}': node '${node}' has more than one ${side} and none is named ${like !== undefined ? `'${like}'` : "like the other end"} — say which with ${side === "input" ? "toPort" : "fromPort"}`
          : `edge '${name}': which ${side} of node '${node}' it ${side === "input" ? "enters" : "leaves"} cannot be read off the node — say it with ${side === "input" ? "toPort" : "fromPort"}`,
      );
    const inputOf = (node: string, like: string | undefined): { port: string; schema?: JsonSchema } => {
      const p = ports.get(node);
      const port = toPort ?? (p === undefined ? undefined : pick(Object.keys(p.inputs), like));
      if (port === undefined) undecided("input", node, like, p !== undefined);
      if (p !== undefined && p.inputs[port!] === undefined) fail(`edge '${name}': node '${node}' has no input '${port!}'`);
      return { port: port!, ...(p?.inputs[port!]?.schema !== undefined ? { schema: p.inputs[port!]!.schema! } : {}) };
    };
    const outputOf = (node: string, like: string | undefined): { port: string; schema?: JsonSchema } => {
      const p = ports.get(node);
      const port = fromPort ?? (p === undefined ? undefined : pick(Object.keys(p.outputs), like));
      if (port === undefined) undecided("output", node, like, p !== undefined);
      if (p !== undefined && p.outputs[port!] === undefined) fail(`edge '${name}': node '${node}' has no output '${port!}'`);
      return { port: port!, ...(p?.outputs[port!]?.schema !== undefined ? { schema: p.outputs[port!]!.schema! } : {}) };
    };
    const typed = (sub: JsonSchema | undefined, sup: JsonSchema | undefined, what: string): void => {
      const why = misfit(sub, sup);
      if (why !== undefined) fail(`edge '${name}': ${what} — ${describeSchema(sub)} does not fit ${describeSchema(sup)}: ${why}`);
    };
    if (fromVar !== undefined && isWorkflow(toPart)) {
      const input = inputOf(to.id, fromVar.name);
      typed(typeOfVar(fromVar), input.schema, `the variable '${pathOf(fromVar).join(".")}' does not fit input '${input.port}' of node '${to.id}'`);
      wire(to.id, input.port, `.vars.${pathOf(fromVar).join(".")}`, name);
      addTo(readersOf, topOf(fromVar).name, to.id);
    } else if (isWorkflow(fromPart) && isWorkflow(toPart)) {
      // Each side may be read off the other: an output named like the input, an input like the output.
      const fromPorts = ports.get(from.id);
      const toPorts = ports.get(to.id);
      fromPort ??= fromPorts === undefined ? undefined : pick(Object.keys(fromPorts.outputs), toPort);
      toPort ??= toPorts === undefined ? undefined : pick(Object.keys(toPorts.inputs), fromPort);
      fromPort ??= fromPorts === undefined ? undefined : pick(Object.keys(fromPorts.outputs), toPort);
      const output = outputOf(from.id, toPort);
      const input = inputOf(to.id, output.port);
      typed(output.schema, input.schema, `output '${output.port}' of node '${from.id}' does not fit input '${input.port}' of node '${to.id}'`);
      wire(to.id, input.port, `.children.${from.id}.output.${output.port}`, name);
      const needs = (children[to.id]!.needs ??= []);
      if (!needs.includes(from.id)) needs.push(from.id);
      readsFrom.get(to.id)!.add(from.id);
    } else if (isWorkflow(fromPart) && toVar !== undefined) {
      const output = outputOf(from.id, toVar.name);
      const target = typeOfVar(toVar);
      typed(output.schema ?? undefined, target, `output '${output.port}' of node '${from.id}' does not fit the variable '${pathOf(toVar).join(".")}'`);
      const shownAs = shown[topOf(toVar).name];
      if (shownAs?.readOnly === true) fail(`edge '${name}': '${topOf(toVar).name}' is the workflow's ${boundAs.get(topOf(toVar).name) ?? "output"}, which nothing on the canvas assigns`);
      const path = pathOf(toVar);
      for (const [member, kind] of workflowFields) {
        const field = pathOf(member);
        const overlaps = field.length <= path.length ? field.every((s, j) => path[j] === s) : path.every((s, j) => field[j] === s);
        if (overlaps) fail(`edge '${name}': '${field.join(".")}' is the workflow's ${kind}, which nothing on the canvas assigns`);
      }
      const assign: ChildAssign = { output: output.port, var: path[0]!, ...(path.length > 1 ? { path: path.slice(1) } : {}) };
      (children[from.id]!.assigns ??= []).push(assign);
      addTo(writersOf, path[0]!, from.id);
    }
    // Every other edge — a note's, between two variables, to a node of no kind hw reads — is drawn only.
  }
  for (const [variable, readers] of readersOf) {
    for (const reader of readers) for (const writer of writersOf.get(variable) ?? []) if (writer !== reader) readsFrom.get(reader)!.add(writer);
  }

  // --- unwired inputs bound on the node ---
  for (const node of nodes) {
    const child = children[node.id];
    if (child === undefined || node.inputs === undefined) continue;
    if (!isObject(node.inputs)) fail(`node '${node.id}': inputs must be an object of bindings, by input`);
    for (const [input, binding] of Object.entries(node.inputs)) {
      if (wiredBy.has(`${node.id}.${input}`)) fail(`node '${node.id}': inputs.${input} binds an input edge '${wiredBy.get(`${node.id}.${input}`)!}' already wires`);
      (child.inputs ??= {})[input] = binding as BindingDecl;
    }
  }

  // --- how it runs: called, or opened ---
  let sequence: string[] = [];
  const transitions: TransitionDecl[] = [];
  if (mode === "opened") {
    for (const id of workflowNodes) {
      // `.event`-free and literal: the node's id is all a person's "Run" names.
      transitions.push({ name: `run ${id}`, when: `${ON_USER_EVENT}('${CANVAS_RUN_EVENT}', { node: '${id.replace(/'/g, "\\'")}' })`, to: id });
    }
    // Open until a person closes it — or the run is stopped. Without this a canvas with no workflow
    // node listened for nothing and ended at once, and a backing workflow with it.
    transitions.push({ name: "close", when: `${ON_USER_EVENT}('${CANVAS_CLOSE_EVENT}')`, to: "terminate.success" });
  } else {
    // Called: the nodes the outputs need, producers first.
    const needed = new Set<string>();
    const visit = (id: string): void => {
      if (needed.has(id)) return;
      needed.add(id);
      for (const producer of readsFrom.get(id) ?? []) visit(producer);
    };
    for (const name of Object.keys(outputs)) for (const writer of writersOf.get(outputVar.get(name) ?? name) ?? []) visit(writer);
    sequence = topological([...needed].sort((a, b) => workflowNodes.indexOf(a) - workflowNodes.indexOf(b)), readsFrom);
    for (const child of Object.values(children)) delete child.needs;
  }

  const label = typeof doc.label === "string" ? { label: doc.label } : {};
  const description = typeof doc.description === "string" ? { description: doc.description } : {};
  const drawing: StateDef["operation"] = {
    kind: "function",
    function: RENDER_CANVAS,
    args: { canvas: { $var: CANVAS_VAR }, variables: shown } as unknown as Record<string, JsonValue>,
  };
  const board: StateDef = {
    ...(workflow === undefined ? { ...label, ...description } : {}),
    ...(workflow === undefined && Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(workflow !== undefined && Object.keys(boardInputs).length > 0 ? { inputs: boardInputs } : {}),
    ...(workflow === undefined && Object.keys(outputs).length > 0 ? { outputs } : {}),
    vars,
    ...(mode === "opened" ? { operation: drawing } : {}),
    children,
    sequence,
    transitions,
  };
  if (workflow === undefined) {
    out[canvasId] = board;
    return out;
  }

  // A BACKED canvas: the workflow, mounted with its signature passed through, and — opened — the board
  // attached to it, so the canvas's scope is enclosed by the workflow root's.
  const passInputs: Record<string, ParameterDecl> = {};
  const wiring: Record<string, BindingDecl> = {};
  for (const [name, decl] of Object.entries(workflowInputs) as Array<[string, ParameterDecl]>) {
    if (decl === null || typeof decl !== "object") continue;
    const optional = decl.optional === true || decl.default !== undefined || decl.binding !== undefined;
    passInputs[name] = {
      ...(decl.kind !== undefined ? { kind: decl.kind } : {}),
      ...(decl.schema !== undefined ? { schema: decl.schema } : {}),
      ...(decl.index !== undefined ? { index: decl.index } : {}),
      ...(decl.description !== undefined ? { description: decl.description } : {}),
      ...(optional ? { optional: true } : {}),
    };
    wiring[name] = `.inputs.${name}`;
  }
  const passOutputs: Record<string, NamedParameterDecl> = {};
  for (const [name, decl] of Object.entries(workflowOutputs) as Array<[string, NamedParameterDecl]>) {
    if (decl === null || typeof decl !== "object") continue;
    passOutputs[name] = {
      ...(decl.kind !== undefined ? { kind: decl.kind } : {}),
      ...(decl.schema !== undefined ? { schema: decl.schema } : {}),
      ...(decl.optional === true ? { optional: true } : {}),
      binding: `.children.${CANVAS_WORKFLOW_CHILD}.output.${name}`,
    };
  }
  const attachInputs: Record<string, BindingDecl> = {};
  for (const name of Object.keys(boardInputs)) attachInputs[name] = `.inputs.${name}`;
  out[canvasId] = {
    ...label,
    ...description,
    ...(Object.keys(passInputs).length > 0 ? { inputs: passInputs } : {}),
    ...(Object.keys(passOutputs).length > 0 ? { outputs: passOutputs } : {}),
    children: {
      [CANVAS_WORKFLOW_CHILD]: {
        state: workflowRef!,
        ...(Object.keys(wiring).length > 0 ? { inputs: wiring } : {}),
        ...(mode === "opened"
          ? { attach: { state: boardId, ...(Object.keys(attachInputs).length > 0 ? { inputs: attachInputs } : {}), ...(boardOutputs.length > 0 ? { assigns: boardOutputs } : {}) } }
          : {}),
      },
    },
    sequence: [CANVAS_WORKFLOW_CHILD],
  };
  if (mode === "opened") out[boardId] = board;
  else {
    // Called, a backed canvas is its workflow: its own nodes are a person's, and not mounted.
    for (const id of workflowNodes) delete out[`${canvasId}/${id}`];
    for (const id of Object.keys(out)) if (id !== canvasId && workflowNodes.some((n) => id.startsWith(`${canvasId}/${n}/`))) delete out[id];
  }
  return out;
}

/** Workflow nodes in an order where each comes after those it reads from — a cycle is a load error, naming it. */
function topological(ids: string[], readsFrom: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      const cycle = [...path.slice(path.indexOf(id)), id];
      fail(`a called canvas runs the nodes its outputs need in order, and these read from each other in a cycle: ${cycle.join(" → ")}`);
    }
    state.set(id, "visiting");
    for (const producer of readsFrom.get(id) ?? []) if (ids.includes(producer)) visit(producer, [...path, id]);
    state.set(id, "done");
    order.push(id);
  };
  for (const id of ids) visit(id, []);
  return order;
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

/** Whether a canvas document holds an `hw-ts` node — whether reading it needs a script compiler. A text node with a role is a variable, never compiled. */
export function canvasNeedsCompiler(document: unknown): boolean {
  if (!isObject(document) || !Array.isArray(document.nodes)) return false;
  return (document.nodes as CanvasNode[]).some((node) => {
    const lang = node?.type === "text" && node.role === undefined && typeof node.text === "string" ? inlineWorkflowOf(node.text)?.lang : undefined;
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
