/**
 * `@declarative-ai/hw-ui/react`: the host around a workflow's own React component (JaiRA decision 0035).
 *
 * The component is the run's — frozen into its snapshot when the run began, approved as code that runs
 * with the host's privileges — and this is what draws it: loads its code once per key, mounts it with
 * the props the workflow passed, and keeps a component that throws from taking the page with it. The
 * host supplies how code is fetched (`load`) and how a problem or a wait looks; nothing here knows a
 * transport or a style. Lifted from JaiRA's `universal/src/components/ui/UiFunction.tsx`
 * (mist-weaver-framework R8).
 *
 *  - Drawn by NAME (a plain render), it gets its props alone.
 *  - Asked through `get_ui_submit_value`, it also gets `onSubmit`; the FIRST call is the answer, and
 *    any after it are ignored.
 *  - Once answered it is drawn again with `submitted` — present, even when the answer was null, so
 *    `'submitted' in props` tells an answered component from one still asking.
 *  - Given VARIABLE props (`{ "$var" }` arguments, SPEC §8.3), it is drawn again with each new value
 *    the host streams, and gets `assign(prop, value)` to write one back — until the instance that
 *    declares them ends, when the host passes `readOnly` and no `assign`.
 *
 * Written with `createElement` rather than JSX so it builds as plain TypeScript.
 */
import { Component, createElement, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { UiAssign } from "./index.js";

/** A component's module, evaluated: its exports by name. */
export type UiModuleExports = Record<string, unknown>;

export interface UiFunctionViewProps {
  /** The component's name: its export, else the module's default. */
  name: string;
  /** Where its code is kept: loaded once per key, and asked again only after a failure. */
  cacheKey: string;
  /** Fetch and evaluate its module ({@link evaluateUiModule} runs frozen code). */
  load: () => Promise<UiModuleExports>;
  props: Record<string, unknown>;
  onSubmit?: ((value: unknown) => void) | undefined;
  /** The answer, once there is one — `{ value }` so a null answer is still an answer. */
  submitted?: { value: unknown } | undefined;
  /** Writes a variable prop (SPEC §8.3) — given while the drawing is bound; the component gets it as `assign`. */
  assign?: UiAssign | undefined;
  /** The drawing's variables' instance has ended: drawn with the last values, and nothing to assign. */
  readOnly?: boolean | undefined;
  /** How a problem is said in the component's place. Default: the text alone. */
  renderProblem?: (message: string) => ReactNode;
  /** What shows while its code loads. Default: nothing. */
  renderLoading?: (name: string) => ReactNode;
}

type Loaded = { component: ComponentType<Record<string, unknown>> | undefined } | { error: string };

/** Loaded components by key: a conversation draws one component many times. */
const components = new Map<string, Promise<ComponentType<Record<string, unknown>>>>();

/** Forget every loaded component (a host whose code changed under the same keys, or a test). */
export function forgetUiComponents(): void {
  components.clear();
}

function useUiComponent(name: string, cacheKey: string, load: () => Promise<UiModuleExports>): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ component: undefined });
  useEffect(() => {
    let live = true;
    let pending = components.get(cacheKey);
    if (pending === undefined) {
      pending = load().then((exports) => {
        const found = exports[name] ?? exports["default"];
        if (typeof found !== "function") throw new Error(`its module exports no component named '${name}'`);
        return found as ComponentType<Record<string, unknown>>;
      });
      // A failed load is not kept: the next draw asks again (the host may simply not have been there).
      pending.catch(() => components.delete(cacheKey));
      components.set(cacheKey, pending);
    }
    pending.then(
      (component) => live && setLoaded({ component }),
      (e: unknown) => live && setLoaded({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
    // `load` is the host's and may be a new function each render; the key is what names the code.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, name]);
  return loaded;
}

export function UiFunctionView(view: UiFunctionViewProps): ReactNode {
  const { name, props, onSubmit, submitted } = view;
  const problem = view.renderProblem ?? ((message: string): ReactNode => message);
  const loaded = useUiComponent(name, view.cacheKey, view.load);
  const answered = useRef(false);
  const submit = useMemo(
    () =>
      onSubmit === undefined
        ? undefined
        : (value?: unknown): void => {
            if (answered.current) return;
            answered.current = true;
            onSubmit(value === undefined ? null : value);
          },
    [onSubmit],
  );
  if ("error" in loaded) return problem(`${name} could not be drawn: ${loaded.error}`);
  if (loaded.component === undefined) return view.renderLoading?.(name) ?? null;
  const given: Record<string, unknown> = { ...props };
  if (submitted !== undefined) given["submitted"] = submitted.value;
  else if (submit !== undefined) given["onSubmit"] = submit;
  if (view.readOnly === true) given["readOnly"] = true;
  else if (view.assign !== undefined) given["assign"] = view.assign;
  return createElement(UiBoundary, { name, problem }, createElement(loaded.component, given));
}

interface BoundaryProps {
  name: string;
  problem: (message: string) => ReactNode;
  children?: ReactNode;
}

/** A component that throws says so in its place; the page around it carries on. */
export class UiBoundary extends Component<BoundaryProps, { error: string | undefined }> {
  override state: { error: string | undefined } = { error: undefined };

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    if (this.state.error !== undefined) return this.props.problem(`${this.props.name} failed while drawing: ${this.state.error}`);
    return this.props.children;
  }
}

/**
 * Run a UI function's frozen CommonJS code and hand back what it exports. `modules` is everything it
 * may import — the host's own copies (`react`, `react/jsx-runtime`, and on React Native `react-native`),
 * so a component shares the host's React and renders with its renderer. The freeze refused any other
 * import before the run began; asking for one here is still an error, said plainly.
 */
export function evaluateUiModule(code: string, modules: Readonly<Record<string, unknown>>): UiModuleExports {
  const require = (name: string): unknown => {
    const found = modules[name];
    if (found === undefined) throw new Error(`a UI function cannot import '${name}' — only ${Object.keys(modules).join(", ")}`);
    return found;
  };
  const module = { exports: {} as UiModuleExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("require", "module", "exports", code)(require, module, module.exports);
  return module.exports;
}

/**
 * A module namespace as `require` hands it to CommonJS: its names, and itself as `default`. Each name is
 * read when the UI function reads it, not before: React Native's exports are getters, and some load a
 * module that throws where its native half is missing (`PushNotificationIOS` on iOS). Copying them all
 * up front, as a spread does, stopped JaiRA's iOS app at launch.
 */
export function asRequired(namespace: object): Record<string, unknown> {
  const required: Record<string, unknown> = {};
  for (const name of Object.keys(namespace)) {
    if (name === "default") continue;
    Object.defineProperty(required, name, {
      enumerable: true,
      configurable: true,
      get: () => (namespace as Record<string, unknown>)[name],
    });
  }
  return Object.assign(required, { default: namespace, __esModule: true });
}
