/**
 * The hooks a workflow script calls (SCRIPTS.md §6, §9) — `llm`, `agent`, `input`, `parallel`,
 * `pipeline`, `phase`, `log`, `workflow`, `now`, `random`, `budget`.
 *
 * ## One module, reached two ways
 *
 * A script names them as GLOBALS (Claude's spelling) or imports them from
 * `@declarative-ai/hw/script` (hw's). The compiler rewrites a global reference to the import, so both
 * spellings arrive here, and a `"function"`-mode module (SCRIPTS.md §11) reaches the same exports by
 * the same import.
 *
 * ## The CALLER is found, not passed
 *
 * The code calling a hook is user code: it may call it from a helper declared at module level, from a
 * callback three closures deep, or from a function module another state called. None of those can be
 * handed an argument naming the instance it runs for. So the engine RUNS the code inside an
 * `AsyncLocalStorage` scope holding a {@link ScriptHost} for the instance, and each hook reads the host
 * off the current async context. Two instances running concurrently each see their own host, because
 * each await chain carries its own store.
 *
 * `parallel` and `pipeline` are plain JavaScript over promises and need no host — they are Claude's
 * semantics exactly, and nothing about them is recorded: only the calls inside them are.
 *
 * ## Outside any engine: the standalone host
 *
 * A script is also a plain program (SCRIPTS.md §17): `@declarative-ai/hw/script` is an export of this
 * package, so `node my-workflow.ts` resolves it, and a call made with no engine's host in scope goes
 * to the STANDALONE host, when one is installed ({@link installStandaloneHost} —
 * `@declarative-ai/script` installs one that calls models and agents directly). The engine's host
 * always wins inside a run, so one file runs durably under the engine and non-durably under `node`.
 */
import { DURATION_FORM, durationMs, momentMs } from "./duration.js";
import type { JsonSchema } from "@declarative-ai/json";
import type { SessionRef } from "./session.js";
import { handlerRef, varProp, type UiElement } from "./uiElement.js";
import { handObjects, isForeignReceiver, touched, wrote } from "./writeTracking.js";

/** The specifier a script or function module imports the hooks from. */
export const HOOK_MODULE = "@declarative-ai/hw/script";

/** Everything `llm()` takes — the prompt operation of SPEC §7.1 with its environment (SCRIPTS.md §9). */
export interface LlmCall {
  prompt: string;
  system?: string;
  model?: string;
  /** Knobs merged flat over the call — `temperature`, `reasoning`, `configRef`, … */
  config?: Record<string, unknown>;
  /** `picture`: the answer is a picture, as the reference to where it is kept. */
  output?: { schema?: JsonSchema; kind?: "text" | "json" | "picture" };
  /** Pictures sent with the prompt: what an earlier call or an input gave. */
  pictures?: readonly unknown[];
  tools?: string[];
  session?: unknown;
  workspace?: unknown;
  permissions?: unknown;
  conversation?: unknown;
  /** What the call returns if it fails, in place of throwing. */
  failureValue?: unknown;
  /** A display label for the call's record. Not part of its identity. */
  label?: string;
  /**
   * Hand back where the call's conversation ENDED as well as its value: the call resolves to
   * `{ value, session }`, and `session` is the ref the next call continues from (`session: turn.session`)
   * or forks (SCRIPTS.md §9). Not part of the operation — it changes only what the script is handed.
   */
  withSession?: boolean;
  /**
   * A prompt IMPORT's template, rendered with `inputs` — `{{.inputs.x}}` holes and all — where a plain
   * `prompt` is text (SCRIPTS.md §10).
   */
  template?: string;
  inputs?: Record<string, unknown>;
  [knob: string]: unknown;
}

/** Claude's `agent()` options, and every `LlmCall` field besides (SCRIPTS.md §9). */
export interface AgentOptions extends Partial<Omit<LlmCall, "prompt">> {
  schema?: JsonSchema;
  effort?: string;
  isolation?: "worktree";
  agentType?: string;
  phase?: string;
}

/** What `llm({ …, withSession: true })` resolves to. */
export interface WithSession<T> {
  value: T;
  /** Where the call's conversation ended; `null` when the executor kept no conversation. */
  session: SessionRef | null;
}

/** What `input()` takes (SCRIPTS.md §17). */
export interface InputOptions {
  /** What the person is being asked — shown where they answer. */
  prompt?: string;
  /**
   * How long to wait for an answer before resolving `{ idle: true }` instead: seconds, or a string
   * like `"4h"`, `"30m"`. Absent ⇒ wait indefinitely.
   */
  idle?: number | string;
  /** A display label for the call's record. */
  label?: string;
  [option: string]: unknown;
}

/**
 * What `input()` resolves to: the person's message — its text, any files, and the settings they
 * chose for it — or `{ idle: true }` when `idle` elapsed, or `null` when they ended the run.
 */
export interface InputMessage {
  text: string;
  files?: unknown[];
  /** The per-message settings the person chose (model, reasoning, tools, …): the program decides. */
  settings?: Record<string, unknown>;
  idle?: false;
}
export type InputAnswer = InputMessage | { idle: true } | null;

/** The function a durable `input()` dispatches: a host registers the gate under this name. */
export const INPUT_FUNCTION = "input";

/** What `sleep()` takes besides a plain length of time (SCRIPTS.md §17). */
export interface SleepOptions {
  /** How long: seconds, or a string like `"30m"`, `"2 days"`. */
  for?: number | string;
  /** The moment to wake at, instead: an ISO date and time, or epoch milliseconds. */
  until?: number | string;
  /** A display label for the wait. */
  label?: string;
}

/**
 * The function a durable `sleep()` dispatches, as `{ until }` — an ISO moment, worked out when the
 * script first slept and recorded, so a run that is stopped and taken up again wakes when it was going
 * to. A host registers its own to show the wait and to let go of the run while it lasts; without one
 * the engine waits it out itself.
 */
export const SLEEP_FUNCTION = "sleep";

/** What one instance's script run can do — implemented by the engine, per instance. */
export interface ScriptHost {
  /** One `llm()` call: dispatched (or replayed) at its own site. Throws on failure. */
  llm(call: LlmCall, schema: JsonSchema | undefined): Promise<unknown>;
  /** One `agent()` call — `llm()` with agent defaults, `null` on failure. */
  agent(prompt: string, options: AgentOptions, schema: JsonSchema | undefined): Promise<unknown>;
  /** One `input()`: wait for a person's next message (SCRIPTS.md §17). */
  input?(options: InputOptions): Promise<unknown>;
  /** One `sleep()` (SCRIPTS.md §17). Optional — a host without one cannot wait. */
  sleep?(options: SleepOptions): Promise<void>;
  /** A called state (SCRIPTS.md §10). */
  workflow(ref: unknown, args: unknown): Promise<unknown>;
  /** A registered function a script imported from `$REGISTRY` (SCRIPTS.md §10). */
  call(ref: string, args: readonly unknown[]): Promise<unknown>;
  /** Code imported `with { as: "operation" }`: run once, recorded, read back on a replay. */
  recorded(name: string, fn: () => unknown): Promise<unknown>;
  phase(title: string): void;
  log(message: string): void;
  /** Journaled: recorded the first time, replayed after. */
  now(): number;
  random(): number;
  /**
   * A fresh interrupt id (decision 0033 §6 in JaiRA): recorded, so a replay hands back the same one.
   * Optional — a host without one is given a random id, which only that run's own calls know.
   */
  interruptSignal?(): string;
  /**
   * How a call already made is drawn — `renderUI(promise, config)` where a call is not a state of its
   * own (the coarser modes): the host ties the config to the call the promise is, and records it with
   * it. A target it did not make is ignored. Optional — a host that draws nothing need not.
   */
  present?(target: unknown, config: RenderConfig): void;
  /**
   * DRAW an element a `.tsx` script made (SCRIPTS.md §19) — `renderUI(<…/>)`, compiled to the
   * element's function, its id, what it closed over that is no variable, and the script's root state
   * (whose scope it reads). A render, not a call: it returns the drawing's id at once.
   */
  draw?(element: ElementFunction, elementId: string, captured: Record<string, unknown>, scopeState: string, config: RenderConfig | undefined): string;
  /** Wait until the person closes the drawing — or, with none named, every drawing this run has open. */
  untilClosed?(drawingId: string | undefined): Promise<unknown>;
  /**
   * The code handed a heap object to code nobody tracks (SPEC §4.8) — compiled code says so before the
   * call. The host walks it again when the segment ends: the code it went to may write it later.
   */
  handed?(obj: object): void;
  readonly budget: { total: number | null; spent(): number; remaining(): number };
}

/**
 * An element as the compiled code hands it to the host: evaluated in the drawing's scope (`$scope`)
 * with what it closed over (`$c`) — again whenever a variable it read changes.
 */
export type ElementFunction = (scope: Record<string, unknown>, captured: Record<string, unknown>) => UiElement;

/** The async-context store the engine runs script code in. Loaded once, on first use. */
interface Store {
  run<T>(host: ScriptHost, fn: () => T): T;
  getStore(): ScriptHost | undefined;
}
let store: Store | undefined;

/**
 * Load `AsyncLocalStorage` — the one await the hooks need, taken by the engine before it runs any
 * script code. Dynamic so this module stays importable where `node:async_hooks` is not.
 */
export async function loadScriptContext(): Promise<void> {
  if (store !== undefined) return;
  const { AsyncLocalStorage } = await import("node:async_hooks");
  store = new AsyncLocalStorage<ScriptHost>() as unknown as Store;
}

/** Whether {@link loadScriptContext} has completed. */
export function hasScriptContext(): boolean {
  return store !== undefined;
}

/** Run `fn` with `host` as the current script host. {@link loadScriptContext} must have completed. */
export function runWithScriptHost<T>(host: ScriptHost, fn: () => T): T {
  if (store === undefined) throw new Error("the script context is not loaded — await loadScriptContext() first");
  return store.run(host, fn);
}

/**
 * The standalone host lives on `globalThis`, under a registered symbol, so every copy of this module
 * a process loads (the built one, a source one a test imports) sees the same host.
 */
const STANDALONE = Symbol.for("@declarative-ai/hw/script#standalone");
type WithStandalone = { [STANDALONE]?: ScriptHost };

/**
 * Install the host a hook uses when no engine's host is in scope — what makes a script a plain program
 * (`node my-workflow.ts`). `undefined` removes it. Returns the host it replaced.
 */
export function installStandaloneHost(standalone: ScriptHost | undefined): ScriptHost | undefined {
  const g = globalThis as WithStandalone;
  const previous = g[STANDALONE];
  if (standalone === undefined) delete g[STANDALONE];
  else g[STANDALONE] = standalone;
  return previous;
}

/** The standalone host, if one is installed. */
export function standaloneHost(): ScriptHost | undefined {
  return (globalThis as WithStandalone)[STANDALONE];
}

function host(hook: string): ScriptHost {
  const current = store?.getStore() ?? standaloneHost();
  if (current === undefined) {
    throw new Error(
      `${hook}() was called outside a workflow run — it can only run inside a script or a function a workflow called, or under a standalone host (run the file with dai-script, or install one with installStandaloneHost)`,
    );
  }
  return current;
}

/** `llm("…")`, `llm("…", { … })` and `llm({ prompt, … })` are one call. */
function normalizeCall(first: unknown, second: unknown): LlmCall {
  if (typeof first === "string") return { ...((second as Partial<LlmCall> | undefined) ?? {}), prompt: first };
  if (first !== null && typeof first === "object" && typeof (first as LlmCall).prompt === "string") return first as LlmCall;
  throw new TypeError("llm() takes a prompt string, or an object with a 'prompt'");
}

/**
 * `llm()` as a script's author sees it — the SAME overloads the script checker declares
 * ({@link HOOK_MODULE_SOURCE}). They have to agree: an editor or `tsc` reads these, the compiler reads
 * those, and a script that is clean under one and red under the other is a script nobody can trust
 * either about. `llm<T>(…)` is how a script states its output contract (SCRIPTS.md §9).
 */
export interface LlmHook {
  <T = string>(call: LlmCall & { withSession: true }): Promise<WithSession<T>>;
  <T = string>(prompt: string, call: Partial<LlmCall> & { withSession: true }): Promise<WithSession<T>>;
  <T = string>(call: LlmCall): Promise<T>;
  <T = string>(prompt: string, call?: Partial<LlmCall>): Promise<T>;
  /**
   * The same hook with its OUTPUT CONTRACT fixed — what `llm<T>(…)` compiles to (SCRIPTS.md §9): the
   * type argument is gone at run time, and this carries the schema it was converted to.
   */
  withOutput(schema: JsonSchema): LlmHook;
}

/** `agent()` as a script's author sees it — see {@link LlmHook}. `null` when the agent failed. */
export interface AgentHook {
  <T = string>(prompt: string, options?: AgentOptions): Promise<T | null>;
  /** The same hook with its output contract fixed — what `agent<T>(…)` compiles to. */
  withOutput(schema: JsonSchema): AgentHook;
}

function typedLlm(schema: JsonSchema | undefined): (first: unknown, second?: unknown) => Promise<unknown> {
  return (first, second) => host("llm").llm(normalizeCall(first, second), schema);
}
function typedAgent(schema: JsonSchema | undefined): (prompt: unknown, options?: unknown) => Promise<unknown> {
  return (prompt, options) => {
    if (typeof prompt !== "string") return Promise.reject(new TypeError("agent() takes a prompt string"));
    return host("agent").agent(prompt, (options as AgentOptions | undefined) ?? {}, schema);
  };
}

const typedLlmHook = (schema: JsonSchema | undefined): LlmHook =>
  Object.assign(typedLlm(schema), { withOutput: (fixed: JsonSchema) => typedLlmHook(fixed) }) as unknown as LlmHook;
const typedAgentHook = (schema: JsonSchema | undefined): AgentHook =>
  Object.assign(typedAgent(schema), { withOutput: (fixed: JsonSchema) => typedAgentHook(fixed) }) as unknown as AgentHook;

export const llm: LlmHook = typedLlmHook(undefined);
export const agent: AgentHook = typedAgentHook(undefined);

/** Claude's `parallel`: a barrier, and a thunk that throws resolves to `null`. */
export async function parallel<T>(thunks: ReadonlyArray<() => Promise<T> | T>): Promise<Array<T | null>> {
  if (!Array.isArray(thunks)) throw new TypeError("parallel() takes an array of functions");
  if (thunks.length > MAX_ITEMS) throw new RangeError(`parallel() takes at most ${MAX_ITEMS} items; got ${thunks.length}`);
  return Promise.all(thunks.map(async (thunk) => {
    try {
      return await thunk();
    } catch {
      return null;
    }
  }));
}

/**
 * Claude's `pipeline`: every item through every stage with no barrier between stages; each stage gets
 * `(previous, item, index)`, and a stage that throws drops that item to `null`.
 */
export async function pipeline(items: readonly unknown[], ...stages: Array<(prev: unknown, item: unknown, index: number) => unknown>): Promise<unknown[]> {
  if (!Array.isArray(items)) throw new TypeError("pipeline() takes an array of items");
  if (items.length > MAX_ITEMS) throw new RangeError(`pipeline() takes at most ${MAX_ITEMS} items; got ${items.length}`);
  return Promise.all(items.map(async (item, index) => {
    let value: unknown = item;
    try {
      for (const stage of stages) value = await stage(value, item, index);
      return value;
    } catch {
      return null;
    }
  }));
}

/** Claude's item cap for `parallel`/`pipeline` — an explicit error, never a silent truncation. */
const MAX_ITEMS = 4096;

/**
 * Wait for the person's next message (SCRIPTS.md §17). Under the engine it is a gate the run parks
 * at; under the standalone host it reads the terminal. Resolves `null` when the person ends the run.
 */
export function input(options?: InputOptions | string): Promise<InputAnswer> {
  const h = host("input");
  if (h.input === undefined) return Promise.reject(new Error("this host cannot ask a person for input"));
  return h.input(typeof options === "string" ? { prompt: options } : (options ?? {})) as Promise<InputAnswer>;
}

/**
 * Wait a length of time — `await sleep("2 days")` — or until a moment, `{ until }` (SCRIPTS.md §17).
 * Under the engine the wait is durable: the moment it ends is recorded when it begins, so time the run
 * spent stopped counts, and a wait that ended meanwhile is over as soon as the run is taken up again.
 */
export function sleep(time: number | string | SleepOptions): Promise<void> {
  const h = host("sleep");
  if (h.sleep === undefined) return Promise.reject(new Error("this host cannot wait"));
  const options: SleepOptions = time !== null && typeof time === "object" ? time : { for: time };
  if ((options.for === undefined) === (options.until === undefined)) return Promise.reject(new TypeError("sleep() takes how long, or the moment to wake at — one of them"));
  if (options.for !== undefined && durationMs(options.for) === undefined) return Promise.reject(new TypeError(`sleep(): ${JSON.stringify(options.for)} is not a length of time — write ${DURATION_FORM}`));
  if (options.until !== undefined && momentMs(options.until) === undefined) return Promise.reject(new TypeError(`sleep({ until }): ${JSON.stringify(options.until)} is not a moment — write an ISO date and time, or epoch milliseconds`));
  return h.sleep(options);
}

/** When a wait that begins at `now` ends — {@link sleep} checked what it was given. */
export function sleepUntil(options: SleepOptions, now: number): number {
  return momentMs(options.until) ?? now + (durationMs(options.for) ?? 0);
}

export function phase(title: string): void {
  host("phase").phase(String(title));
}
export function log(message: string): void {
  host("log").log(String(message));
}
export function workflow(ref: unknown, args?: unknown): Promise<unknown> {
  return host("workflow").workflow(ref, args);
}
/** A registered function, by name — what `import { f } from "$REGISTRY"` compiles to. */
export function call(ref: string, ...args: unknown[]): Promise<unknown> {
  return host("call").call(ref, args);
}
/** A recorded call of imported code — what `with { as: "operation" }` compiles to. */
export function recorded(name: string, fn: () => unknown): Promise<unknown> {
  return host("recorded").recorded(name, fn);
}
export function now(): number {
  return host("now").now();
}
export function random(): number {
  return host("random").random();
}

/** A renderer by its id, with options bound to it; `null` draws nothing. */
export type RendererRef = string | { id: string; options?: Record<string, unknown> } | null;

/**
 * How a call is drawn — a hint to whatever shows the run, never to the run. Every field is optional;
 * a scope's fields are the defaults of every call inside it that does not say otherwise.
 */
export interface RenderConfig {
  /** An open string — `aside`, `hidden`, or one a registry knows: what a view shows, folds or hides. */
  role?: string;
  /** What the call is called where it is drawn in a conversation. */
  title?: string;
  /** The step's name everywhere — the same as the call's own `label`. */
  label?: string;
  renderer?: RendererRef;
  /** Registry entries for the calls inside this scope: `[function, role, renderer]`, `"*"` for either. */
  renderers?: ReadonlyArray<readonly [string, string, RendererRef]>;
  /** An `interruptSignal()` id every model call inside is registered under — the one field that may be computed. */
  interrupt?: string;
}

/**
 * Say how a call — or every call a function makes — is drawn. It changes nothing about how the call
 * runs: under the engine the compiler ties the config to the call site, and this returns its argument;
 * anywhere else it simply returns its argument.
 *
 *   await renderUI(llm({ … }), { title: "Reply" });
 *   const check = renderUI(async (text: string) => { … }, { role: "aside", title: "Checking" });
 *
 * The config must be a literal the compiler can read.
 */
export function renderUI<T>(target: T, config?: RenderConfig): T {
  // Where the call is not a state of its own, the host is told which call this is (a promise it made).
  if (config !== undefined) (store?.getStore() ?? standaloneHost())?.present?.(target, config);
  return target;
}

/**
 * `renderUI(<…/>)` as a `.tsx` script's compiled code makes it (SCRIPTS.md §19): the element's
 * function, drawn by the host where the call is made. Not for scripts to call by hand.
 */
export function draw(element: ElementFunction, elementId: string, captured: Record<string, unknown>, scopeState: string, config?: RenderConfig): string {
  const h = host("renderUI");
  if (h.draw === undefined) throw new Error("renderUI(<element>): this host draws nothing — run the script under an engine that draws (SCRIPTS.md §19)");
  return h.draw(element, elementId, captured, scopeState, config);
}

/**
 * Wait until the person closes the drawing — `renderUI(<…/>)`'s id — or, named nothing, every drawing
 * the run has open (SCRIPTS.md §19). What a script that only draws and reacts awaits before it
 * returns: its handlers do the work, and the run lives until the person is done. A call: recorded, so
 * a replay of the code after it is not asked again.
 */
export function untilClosed(drawing?: string): Promise<null> {
  const h = host("untilClosed");
  if (h.untilClosed === undefined) return Promise.reject(new Error("untilClosed(): this host draws nothing, so there is nothing to close"));
  return h.untilClosed(drawing) as Promise<null>;
}

/**
 * A fresh id calls can be registered under, so one interrupt reaches them all: `llm({ …, interrupt: s })`.
 * Recorded under the engine, so a replay hands back the same id.
 */
export function interruptSignal(): string {
  const fresh = (store?.getStore() ?? standaloneHost())?.interruptSignal?.();
  return fresh ?? `signal-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/**
 * Why an interrupted call failed: what it was interrupted with, when anything. A run that does not
 * catch one ends STOPPED, not failed.
 */
export class Interrupted extends Error {
  readonly reason: unknown;
  constructor(reason?: unknown) {
    super(reason === undefined ? "interrupted" : `interrupted: ${typeof reason === "string" ? reason : JSON.stringify(reason)}`);
    this.name = "Interrupted";
    this.reason = reason;
  }
}

/** Claude's `budget` — read through the current host, so it is the running instance's. */
export const budget = {
  get total(): number | null {
    return host("budget").budget.total;
  },
  spent: (): number => host("budget").budget.spent(),
  remaining: (): number => host("budget").budget.remaining(),
};

// --- write tracking (SPEC §4.8, SCRIPTS.md §8) — what compiled code calls; not for scripts to call by hand ---

/** `obj` was written. */
export function __touched(obj: unknown): void {
  touched(obj);
}

/** A write's value, with the objects it wrote touched after it: `a.p = v` compiles to `__wrote(($w = a).p = v, $w)`. */
export const __wrote = wrote;

/** `value` is handed to code nobody tracks: every heap object in it is walked in full, now and when the segment ends. */
export function __handed<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const found = handObjects(value);
  if (found.length > 0) {
    const h = store?.getStore();
    if (h?.handed !== undefined) for (const obj of found) h.handed(obj);
  }
  return value;
}

/** {@link __handed} for a spread argument: the iterable, and — an array — each of its elements. */
export function __handedAll<T>(values: T): T {
  if (Array.isArray(values)) for (const v of values) __handed(v);
  else __handed(values);
  return values;
}

/**
 * A method's receiver whose kind the compiler could not tell, `name` the method (`undefined` for a
 * computed one): handed when the method may be code nobody tracks (`isForeignReceiver`).
 */
export function __recv<T>(receiver: T, name?: PropertyKey): T {
  if (isForeignReceiver(receiver, name)) __handed(receiver);
  return receiver;
}

/** An argument of the method `name` called on `receiver` ({@link __recv}): handed when the receiver was. */
export function __argOf<T>(receiver: unknown, name: PropertyKey | undefined, value: T): T {
  return isForeignReceiver(receiver, name) ? __handed(value) : value;
}

/** {@link __argOf} for a spread argument. */
export function __argsOf<T>(receiver: unknown, name: PropertyKey | undefined, values: T): T {
  return isForeignReceiver(receiver, name) ? __handedAll(values) : values;
}

// --- a `finally` that is cut (SCRIPTS.md §7) — what compiled code calls; not for scripts to call by hand ---

/** What was thrown on the way into a `finally`, as a scope can keep it. */
type HeldError = { error: Record<string, unknown> } | { thrown: unknown };

/** The line an error on its way into a `finally` was thrown at: where it is thrown again says less. */
export function __thrownAt(error: unknown, line: number): void {
  if (error === null || typeof error !== "object" || !Object.isExtensible(error) || "$at" in error) return;
  Object.defineProperty(error, "$at", { value: line, enumerable: false, configurable: true, writable: true });
}

/** An error as a value a scope keeps: what it says, and its own plain fields — or, not an error, itself. */
export function __heldError(error: unknown): HeldError {
  if (error === null || typeof error !== "object" || typeof (error as Error).message !== "string") return { thrown: error };
  const plain = Object.entries(error).filter(([, v]) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean");
  const session = (error as { session?: { id?: unknown } | null }).session;
  const at = (error as { $at?: number }).$at;
  return {
    error: {
      ...Object.fromEntries(plain),
      name: (error as Error).name,
      message: (error as Error).message,
      ...(typeof session?.id === "string" ? { session: { id: session.id } } : {}),
      ...(at !== undefined ? { $at: at } : {}),
    },
  };
}

/** The error {@link __heldError} kept, to throw again. */
export function __thrownAgain(held: HeldError): unknown {
  if (!("error" in held)) return held.thrown;
  const { message, name, $at, $located, ...rest } = held.error;
  const error = Object.assign(new Error(String(message)), rest);
  for (const [key, value] of Object.entries({ name, $at, $located })) {
    if (value !== undefined) Object.defineProperty(error, key, { value, enumerable: false, configurable: true, writable: true });
  }
  return error;
}

/** The module a `require(HOOK_MODULE)` returns. */
export const hookModule: Readonly<Record<string, unknown>> = Object.freeze({
  llm,
  agent,
  input,
  sleep,
  parallel,
  pipeline,
  phase,
  log,
  workflow,
  call,
  recorded,
  now,
  random,
  renderUI,
  untilClosed,
  draw,
  handlerRef,
  varProp,
  interruptSignal,
  Interrupted,
  budget,
  __touched,
  __wrote,
  __handed,
  __handedAll,
  __recv,
  __argOf,
  __argsOf,
  __thrownAt,
  __heldError,
  __thrownAgain,
});

/**
 * The hooks' TYPES, for the checker a script or a function module is read under (SCRIPTS.md §13):
 * the globals a Claude-style script uses, and the module an hw-style one imports.
 */
export const HOOK_GLOBALS_PATH = "/__hw_script__/globals.d.ts";
export const HOOK_MODULE_PATH = "/__hw_script__/index.d.ts";

const HOOK_TYPES = `
interface HwPicture { artifact: boolean; name: string; format?: string; path?: string; hash?: string }
interface HwLlmCall {
  prompt: string;
  system?: string;
  model?: string;
  config?: Record<string, unknown>;
  output?: { schema?: object; kind?: "text" | "json" | "picture" };
  pictures?: readonly HwPicture[];
  tools?: string[];
  session?: unknown;
  workspace?: unknown;
  permissions?: unknown;
  conversation?: unknown;
  failureValue?: unknown;
  label?: string;
  withSession?: boolean;
  interrupt?: string;
  [knob: string]: unknown;
}
type HwRenderer = string | { id: string; options?: Record<string, unknown> } | null;
interface HwRenderConfig {
  role?: string;
  title?: string;
  label?: string;
  renderer?: HwRenderer;
  renderers?: ReadonlyArray<readonly [string, string, HwRenderer]>;
  interrupt?: string;
}
interface HwSessionRef { id: string }
interface HwInputOptions { prompt?: string; idle?: number | string; label?: string; [option: string]: unknown }
interface HwSleepOptions { for?: number | string; until?: number | string; label?: string }
interface HwMessage { text: string; files?: unknown[]; settings?: Record<string, unknown>; idle?: false }
interface HwAgentOptions extends Partial<Omit<HwLlmCall, "prompt">> {
  schema?: object;
  effort?: string;
  isolation?: "worktree";
  agentType?: string;
  phase?: string;
}
interface HwBudget { readonly total: number | null; spent(): number; remaining(): number }
`;

const HOOK_SIGNATURES = (prefix: string): string => `
${prefix} function llm(call: HwLlmCall & { output: { kind: "picture" }; withSession?: false }): Promise<HwPicture>;
${prefix} function llm(prompt: string, call: Partial<HwLlmCall> & { output: { kind: "picture" }; withSession?: false }): Promise<HwPicture>;
${prefix} function llm<T = string>(call: HwLlmCall & { withSession: true }): Promise<{ value: T; session: HwSessionRef | null }>;
${prefix} function llm<T = string>(prompt: string, call: Partial<HwLlmCall> & { withSession: true }): Promise<{ value: T; session: HwSessionRef | null }>;
${prefix} function llm<T = string>(call: HwLlmCall): Promise<T>;
${prefix} function llm<T = string>(prompt: string, call?: Partial<HwLlmCall>): Promise<T>;
${prefix} function agent<T = string>(prompt: string, options?: HwAgentOptions): Promise<T | null>;
${prefix} function input(options?: HwInputOptions | string): Promise<HwMessage | { idle: true } | null>;
${prefix} function sleep(time: number | string | HwSleepOptions): Promise<void>;
${prefix} function parallel<T>(thunks: ReadonlyArray<() => Promise<T> | T>): Promise<Array<T | null>>;
${prefix} function pipeline(items: readonly any[], ...stages: Array<(prev: any, item: any, index: number) => any>): Promise<any[]>;
${prefix} function phase(title: string): void;
${prefix} function log(message: string): void;
${prefix} function workflow(ref: string | { scriptPath: string }, args?: unknown): Promise<any>;
${prefix} function now(): number;
${prefix} function random(): number;
${prefix} function renderUI<T>(target: T, config: HwRenderConfig): T;
${prefix} function renderUI(element: any, config?: HwRenderConfig): string;
${prefix} function untilClosed(drawing?: string): Promise<null>;
${prefix} function interruptSignal(): string;
${prefix} class Interrupted extends Error { readonly reason: unknown; constructor(reason?: unknown); }
${prefix} const budget: HwBudget;
`;

export const HOOK_GLOBALS_SOURCE = `${HOOK_TYPES}${HOOK_SIGNATURES("declare")}\ndeclare const args: any;\n`;
export const HOOK_MODULE_SOURCE = `${HOOK_TYPES}${HOOK_SIGNATURES("export declare")}`;
