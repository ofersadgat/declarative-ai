/**
 * What a `.tsx` script's JSX is to a run (SCRIPTS.md §19): ELEMENT DESCRIPTIONS — plain values the
 * engine evaluates, journals and hands to whatever draws the run, never React elements.
 *
 * A script's JSX compiles through React's automatic runtime, as any `.tsx` file does, but its runtime
 * is this module's ({@link JSX_RUNTIME}): `jsx(type, props, key)` makes a {@link UiElement}. A tag
 * is a component's NAME — a component the script declares, or one the app registered and the script
 * imported — and the window resolves the name to the component it draws. Two kinds of prop are not
 * values:
 *
 *  - a VARIABLE (`notes={notes}`, a scoped variable passed as itself): `{ $var: <name>, value }`, the
 *    value drawn and the name the component's `assign` writes (SPEC §8.3);
 *  - a HANDLER (a function the script declares): `{ $handler: <id>, bound? }`. The component calls
 *    it; the call reaches the engine as the user event {@link UI_HANDLER_EVENT}, and the handler runs
 *    there, in the scope it closes over. `bound` carries the values it closed over that are no
 *    variable — an item of the list the element maps over — so the call can hand them back.
 *
 * Everything else in props must have a wire form, as anything the engine journals must.
 */
import type { JsonValue } from "@declarative-ai/json";
import type { EngineEvent } from "./ports.js";

/** The specifier the compiled code of a `.tsx` script imports its JSX runtime from. */
export const JSX_IMPORT_SOURCE = "@declarative-ai/hw/script";
export const JSX_RUNTIME = `${JSX_IMPORT_SOURCE}/jsx-runtime`;

/** The user event a component's call of a handler arrives as: `on_user_event('ui.handler', { handler })`. */
export const UI_HANDLER_EVENT = "ui.handler";

/** The name `<>…</>` draws as. */
export const UI_FRAGMENT = "Fragment";

/** One element: the component it draws, by name, and its props (children among them). */
export interface UiElement {
  $element: string;
  props: Record<string, unknown>;
  key?: string | number;
}

/** A prop that IS a scoped variable: drawn as `value`, assigned through the drawing by `name`. */
export interface UiVarProp {
  $var: string;
  value: unknown;
}

/** A prop that is a handler the script declares: called by the component, run by the engine. */
export interface UiHandlerProp {
  $handler: string;
  /** What the handler closed over that is no variable — handed back with the call. */
  bound?: Record<string, unknown>;
}

/** A component's call of a handler, as the engine is handed it (`WorkflowEngine.handle`). */
export interface UiHandlerCall {
  drawingId: string;
  handler: string;
  args?: readonly unknown[];
  bound?: Record<string, unknown>;
}

/** What `on_user_event('ui.handler', { handler })` resolves to — what the handler's state is handed. */
export interface UiHandlerEvent {
  handler: string;
  args: JsonValue[];
  bound: Record<string, JsonValue>;
  drawingId: string;
}

export function isUiElement(value: unknown): value is UiElement {
  return value !== null && typeof value === "object" && typeof (value as UiElement).$element === "string" && typeof (value as UiElement).props === "object";
}

export function isUiVarProp(value: unknown): value is UiVarProp {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as UiVarProp).$var === "string" && "value" in (value as object);
}

export function isUiHandlerProp(value: unknown): value is UiHandlerProp {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as UiHandlerProp).$handler === "string";
}

// --- the runtime the compiled code calls ------------------------------------------------------------

/** A component's name, as a tag names it: a string, or a function's name (a component in scope as code). */
function typeName(type: unknown): string {
  if (typeof type === "string") return type;
  if (typeof type === "function" && type.name.length > 0) return type.name;
  if (type === UI_FRAGMENT) return UI_FRAGMENT;
  throw new TypeError(`a JSX tag must name a component — ${typeof type === "function" ? "an anonymous function" : String(type)} has no name to draw by`);
}

/** Every prop as a description holds it: a function here is one the compiler could not make a handler of. */
function described(element: string, props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props ?? {})) {
    if (typeof value === "function") {
      throw new TypeError(
        `the prop '${name}' of <${element}> is a function the script does not declare — a handler must be a function written in the script (in place, or by its name), so the engine can run it`,
      );
    }
    out[name] = value;
  }
  return out;
}

/** The automatic runtime's `jsx`: an element description. */
export function jsx(type: unknown, props: Record<string, unknown> | null | undefined, key?: string | number): UiElement {
  const $element = typeName(type);
  return { $element, props: described($element, props), ...(key !== undefined && key !== null ? { key } : {}) };
}

/** The runtime module a `.tsx` script's compiled code requires ({@link JSX_RUNTIME}). */
export const jsxRuntimeModule: Readonly<Record<string, unknown>> = Object.freeze({ jsx, jsxs: jsx, jsxDEV: jsx, Fragment: UI_FRAGMENT });

/** `{ $var }` — what the compiler writes for a prop that is a scoped variable. */
export function varProp(name: string, value: unknown): UiVarProp {
  return { $var: name, value };
}

/** `{ $handler }` — what the compiler writes for a prop that is a handler the script declares. */
export function handlerRef(handler: string, bound?: Record<string, unknown>): UiHandlerProp {
  return { $handler: handler, ...(bound !== undefined && Object.keys(bound).length > 0 ? { bound } : {}) };
}

// --- reading one -------------------------------------------------------------------------------------

/** Visit every value in an element tree — props, children, nested elements — depth first. */
export function walkElement(value: unknown, visit: (value: unknown) => void, seen: Set<object> = new Set()): void {
  visit(value);
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkElement(item, visit, seen);
    return;
  }
  if (isUiVarProp(value)) return;
  for (const item of Object.values(value)) walkElement(item, visit, seen);
}

/** The variables an element passes as themselves (`$var` props), by name. */
export function elementVars(element: unknown): string[] {
  const out = new Set<string>();
  walkElement(element, (v) => {
    if (isUiVarProp(v)) out.add(v.$var);
  });
  return [...out].sort();
}

/** The handlers an element's props name. */
export function elementHandlers(element: unknown): string[] {
  const out = new Set<string>();
  walkElement(element, (v) => {
    if (isUiHandlerProp(v)) out.add(v.$handler);
  });
  return [...out].sort();
}

// --- the journal's drawings ----------------------------------------------------------------------------

/** A drawing as the journal last left it: drawn, perhaps redrawn, not closed. */
export interface JournaledDrawing {
  drawingId: string;
  /** The instance whose scope the element reads — the script's root (or a canvas node's). */
  instanceId: string;
  stateId: string;
  /** The element's id in the script (`e<n>`), and the state whose code holds its function. */
  elementId: string;
  source: { stateId: string; index?: number };
  /** The values the element closed over that are no variable, as it was drawn with them. */
  captured: Record<string, JsonValue>;
  element: JsonValue;
  present?: Record<string, JsonValue>;
}

/**
 * The drawings a stopped run had open, folded from its journal (`ui.drawn`, `ui.redrawn`, `ui.closed`)
 * — what `loadRun(…, { drawings })` draws again, as `heapImageOf` is what it restores the variables
 * from. A drawing whose instance terminated is not open: nothing could redraw it.
 */
export function drawingsOf(journal: Iterable<EngineEvent | { event: EngineEvent }>): JournaledDrawing[] {
  const open = new Map<string, JournaledDrawing>();
  for (const entry of journal) {
    const event = ("event" in entry && typeof (entry as { event?: unknown }).event === "object" ? (entry as { event: EngineEvent }).event : entry) as EngineEvent;
    if (event.type === "ui.drawn") {
      open.set(event.drawingId, {
        drawingId: event.drawingId,
        instanceId: event.instanceId,
        stateId: event.stateId,
        elementId: event.elementId,
        source: event.source,
        captured: event.captured ?? {},
        element: event.element,
        ...(event.present !== undefined ? { present: event.present } : {}),
      });
    } else if (event.type === "ui.redrawn") {
      const drawing = open.get(event.drawingId);
      if (drawing !== undefined) drawing.element = event.element;
    } else if (event.type === "ui.closed") {
      open.delete(event.drawingId);
    } else if (event.type === "instance.terminated") {
      for (const [id, drawing] of open) if (drawing.instanceId === event.instanceId) open.delete(id);
    }
  }
  return [...open.values()];
}
