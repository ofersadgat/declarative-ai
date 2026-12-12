/**
 * `@declarative-ai/hw-ui`: a workflow's own React components (JaiRA decision 0035). Browser-safe names
 * both halves share; `./node` finds, approves and freezes them, `./react` draws them.
 */

/** The built-in that asks a UI function for an answer: `get_ui_submit_value(component, props)`. */
export const GET_UI_SUBMIT_VALUE = "get_ui_submit_value";

/**
 * The UI function a `get_ui_submit_value` call names in its `component` argument: the operation passed
 * as a value (`get_ui_submit_value(show_counter, …)`), read by the function it names, or a name written
 * as a string. `undefined` for anything else.
 */
export function uiComponentNameOf(component: unknown): string | undefined {
  if (typeof component === "string") return component;
  if (component === null || typeof component !== "object" || Array.isArray(component)) return undefined;
  const op = component as { kind?: unknown; functionRef?: unknown };
  return op.kind === "function" && typeof op.functionRef === "string" ? op.functionRef : undefined;
}

/** One call as a transcript row shows it: `fn` is the function called, where `name` may be a step's label. */
export interface UiCall {
  name: string;
  fn?: string | undefined;
  args?: unknown;
  result?: unknown;
  ok?: boolean | undefined;
}

/** Which UI function a call drew, if it drew one: its own name, or the component it asked through {@link GET_UI_SUBMIT_VALUE}. */
export function drawnBy(call: UiCall, names: ReadonlySet<string>): string | undefined {
  if (call.ok === false) return undefined;
  const fn = call.fn ?? call.name;
  if (names.has(fn)) return fn;
  const args = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
  const component = uiComponentNameOf(args["component"]);
  return fn === GET_UI_SUBMIT_VALUE && component !== undefined && names.has(component) ? component : undefined;
}

// --- props bound to variables (SPEC §8.3) ------------------------------------------------------------

/**
 * What a UI function is handed to write a VARIABLE prop back (SPEC §8.3): an argument written
 * `{ "$var": "<name>" }` is the variable's current value, redrawn whenever it changes, and
 * `assign(prop, value)` writes the variable — `by: "ui"`, between segments, like any write from outside
 * the run. A value its schema refuses is not written, and the answer says why.
 */
export type UiAssign = (prop: string, value: unknown) => Promise<UiAssignResult>;

/** What an {@link UiAssign} answers: the variable's new version, or why it was not written. */
export type UiAssignResult = { key: string; version: number } | { error: string };

/**
 * The props a host adds to a UI function's own, beside the workflow's arguments: `onSubmit` while it
 * is asked (`get_ui_submit_value`), `submitted` once answered, `assign` while it has variable props and
 * the instance declaring them lives, and `readOnly` after — drawn with the last values, assigning nothing.
 */
export interface UiHostProps {
  onSubmit?: (value?: unknown) => void;
  submitted?: unknown;
  assign?: UiAssign;
  readOnly?: boolean;
}

/** The props a host passes and the component does not declare as its arguments. */
export const UI_HOST_PROPS = ["onSubmit", "submitted", "assign", "readOnly"] as const;

/**
 * A drawing with variable props, as a host streams it to the window (`InteractionHub`'s `onDrawing`):
 * the props as they are now, and whether it can still assign them.
 */
export interface UiDrawingUpdate {
  drawingId: string;
  component: string;
  props: Record<string, unknown>;
  /** Which props are variables — the names `assign` takes. */
  vars: string[];
  /** `false` once the instance declaring its variables has ended: drawn read-only. */
  live: boolean;
}

// --- render_canvas (SPEC §8.4) ------------------------------------------------------------------------

/** The UI function a canvas state draws itself with — `render_canvas({ canvas: { "$var": "canvas" } })`. */
export const RENDER_CANVAS = "render_canvas";

/** The user event a canvas node's "Run" sends — `{ node: '<id>' }` (SPEC §5.5). */
export const CANVAS_RUN_EVENT = "canvas.run";

/** The user event closing an opened canvas sends — no options (SPEC §5.5): the canvas state ends. */
export const CANVAS_CLOSE_EVENT = "canvas.close";

/**
 * One variable a canvas shows (SPEC §8.4), by name: its value in the run now — not the default its node
 * holds in the file — who owns it, its type, and whether a person may assign it. A backing workflow's
 * input or output is `readOnly`; a variable of the workflow's root, or the canvas's own, is not.
 */
export interface CanvasVariableView {
  value: unknown;
  owner: "workflow" | "canvas";
  schema?: unknown;
  readOnly?: boolean;
  /** Fields of a group variable a person may not assign, each a path inside its value: a member that is the backing workflow's input or output. */
  readOnlyFields?: string[][];
}

/**
 * A drawing that belongs inside a canvas (SPEC §8.4): one a workflow node's run drew. `nodeId` is the
 * node it was drawn under, `slot` the slot its config named (`renderUI(…, { slot })`); the board draws
 * it in the node whose `slot` matches, else in or beside the node it came from.
 */
export interface CanvasDrawing {
  id: string;
  nodeId?: string;
  slot?: string;
  title?: string;
}

/** What {@link RenderCanvasProps.assignVariable} answers: nothing, or why the value was not written. */
export type CanvasAssignResult = { error?: string } | void;

/**
 * `render_canvas`'s props (SPEC §8.4). `canvas` is the JSON Canvas document, passed as a variable, so it
 * arrives as the variable's current value and is written back whole with `assign("canvas", next)` — a
 * moved node, an edited text node, an added edge. `variables` are the run's values of the variables its
 * nodes name, drawn over the defaults the nodes hold; `assignVariable(name, value)` writes one, `by:
 * "ui"`. `drawings` are the drawings its nodes' runs made, each placed by node and slot. What the
 * drawing looks like is the host's.
 */
export interface RenderCanvasProps extends UiHostProps {
  canvas: Record<string, unknown>;
  variables: Record<string, CanvasVariableView>;
  assignVariable: (name: string, value: unknown) => Promise<CanvasAssignResult> | CanvasAssignResult;
  drawings: CanvasDrawing[];
}

/**
 * Where a drawing sits on a canvas (SPEC §8.4): the canvas node it was drawn under — the child of the
 * canvas instance on the way down to the drawing's instance — and the slot its config named. Addresses
 * are hw's instance addresses: `/` for the root, else child keys joined by `/`, a re-entry `key:n`, a
 * fan-out element `key[i]`. No `nodeId` for a drawing the canvas instance made itself, or one not under
 * it (a backing workflow's). Pure: a host reads both addresses off its run, and the config off the
 * drawing (`ui.drawn`'s `present`).
 */
export function canvasDrawingOf(canvasInstanceAddress: string, drawingInstanceAddress: string, config?: { slot?: unknown } | null): { nodeId?: string; slot?: string } {
  const slot = config !== null && config !== undefined && typeof config.slot === "string" ? config.slot : undefined;
  const trim = (address: string): string => address.replace(/^\/+|\/+$/g, "");
  const base = trim(canvasInstanceAddress);
  const under = trim(drawingInstanceAddress);
  let nodeId: string | undefined;
  const rest = base === "" ? under : under.startsWith(`${base}/`) ? under.slice(base.length + 1) : undefined;
  // The first step down from the canvas, less a re-entry's `:n` and a fan-out element's `[i]`.
  if (rest !== undefined && rest !== "") nodeId = rest.split("/")[0]!.replace(/(:\d+)?(\[\d+\])?$/, "");
  return { ...(nodeId !== undefined ? { nodeId } : {}), ...(slot !== undefined ? { slot } : {}) };
}

// --- elements a .tsx script draws (SCRIPTS.md §19) ----------------------------------------------------

/**
 * One element a `.tsx` script draws (`renderUI(<Notes … />)`), as the run journals it: the component (or
 * the intrinsic tag) by name, and its props. A prop that is a script VARIABLE arrives as
 * `{ $var, value }`; a function the script declared arrives as `{ $handler, bound? }` — it runs in the
 * engine, not here. The same shape as hw's `UiElement`, restated so a window needs nothing of hw.
 */
export interface UiScriptElement {
  $element: string;
  props: Record<string, unknown>;
  key?: string | number;
}

/** What a window does with an element's variables and handlers — `InteractionHub.assign` and `.handle`. */
export interface UiElementHost {
  /** Write a variable the element passed as a prop, by the VARIABLE's name. */
  assignVar?: (name: string, value: unknown) => Promise<UiAssignResult>;
  /** Call a handler the script declared: its id, the component's arguments, what the element bound. */
  handle?: (handler: string, args: unknown[], bound?: Record<string, unknown>) => void;
}

/** Whether a value is an element description a `.tsx` script drew. */
export function isUiScriptElement(value: unknown): value is UiScriptElement {
  return value !== null && typeof value === "object" && typeof (value as { $element?: unknown }).$element === "string" && typeof (value as { props?: unknown }).props === "object";
}

/**
 * An element's props as its component takes them: a variable as its value, a handler as a function
 * that asks the engine to run it, and — when it has variables — the host's `assign(prop, value)`, which
 * writes the variable the prop is. Elements among the props (`children`, a prop that is one) are left
 * as descriptions: drawing them is the window's, through this same function.
 */
export function uiElementProps(element: UiScriptElement, host: UiElementHost): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const vars = new Map<string, string>();
  for (const [prop, value] of Object.entries(element.props)) {
    if (value !== null && typeof value === "object" && typeof (value as { $var?: unknown }).$var === "string") {
      vars.set(prop, (value as { $var: string }).$var);
      out[prop] = (value as { value?: unknown }).value;
    } else if (value !== null && typeof value === "object" && typeof (value as { $handler?: unknown }).$handler === "string") {
      const { $handler, bound } = value as { $handler: string; bound?: Record<string, unknown> };
      out[prop] = (...args: unknown[]): void => host.handle?.($handler, args, bound);
    } else out[prop] = value;
  }
  if (vars.size > 0 && host.assignVar !== undefined && !("assign" in out)) {
    const assignVar = host.assignVar;
    out["assign"] = (prop: string, value: unknown): Promise<UiAssignResult> => {
      const name = vars.get(prop);
      return name !== undefined ? assignVar(name, value) : Promise.resolve({ error: `'${prop}' is not a variable of this drawing` });
    };
  }
  return out;
}
