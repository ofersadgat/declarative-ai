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
