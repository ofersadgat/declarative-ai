/**
 * Running a compiled script's code (SCRIPTS.md §6.2, §9, §11) — the engine's half of `$script`.
 *
 * The engine owns dispatch, recording and replay; this module owns the pieces that are only about
 * scripts, so `engine.ts` holds the integration and not the detail:
 *
 *  - {@link ScriptSegments} prepares a segment's module — the code a compiled state runs, plus the
 *    import closure it reaches — through the same loader, resolver and approval gate a function module
 *    goes through (SPEC §7.5.4, §7.5.5).
 *  - {@link lowerLlmCall} turns an `llm()` call into the prompt operation it is, over the environment
 *    the state resolves in.
 *  - {@link ScriptRunState} is one run of a segment: the ordinal of every call it makes, what it has
 *    spent, and the replay scheduler that hands back recorded answers in the order they first settled.
 */
import type { Failure, InlineFamily, JsonValue, Operation } from "@declarative-ai/exec";
import type { JsonSchema } from "@declarative-ai/json";
import { isSubschema, type Schema } from "@declarative-ai/validate";
import type { ExecEnvironmentDecl, OperationFields } from "./format.js";
import { desugarOperation, splitExecEnvironment } from "./loader.js";
import type { ScriptCallRecord } from "./load.js";
import { prepareModules } from "./moduleLoader.js";
import type { Vfs } from "./reference.js";
import type { AgentOptions, ElementFunction, LlmCall } from "./scriptHooks.js";
import { pictureAsked, PICTURES_GIVEN } from "./scriptPictures.js";
import { segmentPath } from "./scriptCompile.js";

/** Where a script's imports resolve, and what an `agent()` call defaults to — the host's seam. */
export interface ScriptModuleOptions {
  /** The filesystem imports are read from. Absent ⇒ a script may import nothing. */
  vfs?: Vfs;
  requirePath?: readonly string[];
  roots?: Readonly<Record<string, string>>;
  /** Whether an imported file may run (SPEC §7.5.5). The segment's own code is part of the definition. */
  approved?: (file: string) => boolean;
  /**
   * The layer every `agent()` call starts from, under its own options (SCRIPTS.md §9) — the tools and
   * configuration "an agent" means on this host. Policy, so the host's to say.
   */
  agent?: OperationFields;
  /**
   * Transpiled code by content hash, for a host that runs the same scripts in many engines (one engine
   * per run): shared, each file is transpiled once for all of them. Absent ⇒ one cache per engine.
   */
  transpiled?: Map<string, string>;
  /** The most calls one instance's code may make — Claude's runaway backstop. Default 1000. */
  maxCalls?: number;
}

/** A state's code, loaded: run it from an entry (its own, when omitted) with its variables. */
/**
 * A compiled segment: handed its inputs, the entry it starts at, and the instance's SCOPE OBJECT
 * (`__vars__`, SPEC §4.8) — the variables it reads and assigns. The scope is a third argument so a
 * segment that declares none is called exactly as it always was.
 */
export type SegmentFunction = ((vars: Record<string, unknown>, entry: number | undefined, scope?: Record<string, unknown>) => Promise<unknown>) & {
  /**
   * The compiler tracked every write this code makes (SPEC §4.8) — its module says so with
   * `export const $tracksWrites = true`. Code that does not (written by hand, or compiled before the
   * compiler tracked writes) is walked over what it read and was handed instead.
   */
  tracksWrites?: boolean;
};

/**
 * What a script's code sees as `Math` and `Date`: Claude's determinism bans (SCRIPTS.md §11). A
 * state's code re-runs from its entry after a restart, so a clock or a coin read inline would come
 * back different the second time; `now()` and `random()` are the calls that may.
 */
const DETERMINISM_GLOBALS: Readonly<Record<string, unknown>> = {
  Math: new Proxy(globalThis.Math, {
    get(target, property) {
      if (property === "random") return () => {
        throw new Error("Math.random() breaks replay — use random() from @declarative-ai/hw/script");
      };
      return Reflect.get(target, property);
    },
  }),
  Date: new Proxy(globalThis.Date, {
    construct(target, args: unknown[]) {
      if (args.length === 0) throw new Error("new Date() with no argument breaks replay — use now() from @declarative-ai/hw/script");
      return Reflect.construct(target, args);
    },
    apply() {
      throw new Error("Date() breaks replay — use now() from @declarative-ai/hw/script");
    },
    get(target, property) {
      if (property === "now") return () => {
        throw new Error("Date.now() breaks replay — use now() from @declarative-ai/hw/script");
      };
      return Reflect.get(target, property);
    },
  }),
};

const NO_FILES: Vfs = { list: () => [], read: () => undefined };

export class ScriptSegments {
  /** Transpiled code by content hash, shared across every load (and every engine given the same map). */
  private readonly transpiled: Map<string, string>;

  constructor(private readonly options: ScriptModuleOptions = {}) {
    this.transpiled = options.transpiled ?? new Map<string, string>();
  }

  /**
   * Prepare and run a segment's module, returning its entry function. The module is EXECUTED afresh
   * each call — a phase's module-level code is part of the phase — while its transpilation is cached.
   */
  async load(code: string, file: string): Promise<SegmentFunction> {
    const path = segmentPath(file, code);
    const prepared = await prepareModules([path], {
      vfs: this.options.vfs ?? NO_FILES,
      requirePath: this.options.requirePath ?? [],
      ...(this.options.roots !== undefined ? { roots: this.options.roots } : {}),
      // The segment is part of the workflow's definition, hashed with it; only what it IMPORTS is a
      // file the approval gate is asked about.
      approved: (f) => f === path || (this.options.approved?.(f) ?? true),
      cache: this.transpiled,
      sources: { [path]: code },
    });
    // The script's code AND every module it runs inline see Claude's determinism bans (SCRIPTS.md §11).
    const namespace = prepared.execute(path, DETERMINISM_GLOBALS) as { default?: unknown };
    if (typeof namespace.default !== "function") throw new Error(`the compiled code of '${file}' exports no segment`);
    const segment = namespace.default as SegmentFunction;
    // The module is executed afresh on every load, so its function is this load's own to mark.
    segment.tracksWrites = (namespace as { $tracksWrites?: unknown }).$tracksWrites === true;
    return segment;
  }

  /**
   * An ELEMENT's function from a `.tsx` script's compiled code (SCRIPTS.md §19) — `$element_<id>`,
   * which every segment of the script carries. How a loaded run draws a drawing again: the element is
   * evaluated afresh, in the scope the journal restored, without running any of the script's code.
   */
  async loadElement(code: string, file: string, elementId: string): Promise<ElementFunction> {
    const path = segmentPath(file, code);
    const prepared = await prepareModules([path], {
      vfs: this.options.vfs ?? NO_FILES,
      requirePath: this.options.requirePath ?? [],
      ...(this.options.roots !== undefined ? { roots: this.options.roots } : {}),
      approved: (f) => f === path || (this.options.approved?.(f) ?? true),
      cache: this.transpiled,
      sources: { [path]: code },
    });
    const namespace = prepared.execute(path, DETERMINISM_GLOBALS) as Record<string, unknown>;
    const fn = namespace[`$element_${elementId}`];
    if (typeof fn !== "function") throw new Error(`the compiled code of '${file}' has no element '${elementId}'`);
    return fn as ElementFunction;
  }

  get maxCalls(): number {
    return this.options.maxCalls ?? 1000;
  }

  get agentDefaults(): OperationFields | undefined {
    return this.options.agent;
  }
}

/** An `llm()` call as the operation it dispatches, and what its answer needs on the way back. */
export interface LoweredCall {
  op: Operation<InlineFamily>;
  env: ExecEnvironmentDecl;
  /** The typed return was wrapped as `{ value }` for the wire, and is unwrapped on the way back. */
  unwrap: boolean;
  hasFailureValue: boolean;
  failureValue?: unknown;
  label?: string;
  phase?: string;
  /** The call asked for a private workspace — `agent({ isolation: "worktree" })`. */
  isolated: boolean;
  /** The script is handed `{ value, session }` — `llm({ withSession: true })` (SCRIPTS.md §9). */
  withSession?: boolean;
}

/** Fields of an `llm()` call that are not operation knobs. */
const CALL_OWN = new Set(["prompt", "system", "config", "output", "failureValue", "label", "phase", "template", "inputs", "pictures", "withSession"]);

/**
 * Lower one `llm()` call (SCRIPTS.md §9) over the defaults its state resolves in.
 *
 * The prompt goes in VERBATIM: it is bound as an input and the template is `{{.inputs.prompt}}`, and
 * a render does not re-render what it substitutes — so braces in a prompt are text, as they are in
 * the JavaScript string that built it. A call gets a FRESH conversation unless it names one (§10).
 */
export function lowerLlmCall(stateId: string, defaults: OperationFields | undefined, call: LlmCall, typed: JsonSchema | undefined): LoweredCall {
  if (typeof call.prompt !== "string" && typeof call.template !== "string") throw new TypeError("llm() needs a string 'prompt'");
  const fields: Record<string, unknown> = { ...(defaults ?? {}) };
  delete fields.session;
  fields.session = null;
  let isolated = false;
  for (const [key, value] of Object.entries(call)) {
    if (CALL_OWN.has(key) || value === undefined) continue;
    if (key === "workspace" && value === null) {
      isolated = true;
      continue;
    }
    fields[key] = value;
  }
  if (call.config !== undefined) Object.assign(fields, call.config);

  const picture = pictureAsked(call.output);
  const written = picture === undefined ? call.output?.schema : undefined;
  if (picture !== undefined) typed = undefined;
  if (typed !== undefined && written !== undefined) {
    const a = isSubschema(typed as Schema, written as Schema);
    const b = isSubschema(written as Schema, typed as Schema);
    if (!a.ok || !b.ok) {
      throw new TypeError(`llm(): the type argument and output.schema describe different values — ${(!a.ok ? a.reason : b.reason) ?? "they disagree"}`);
    }
  }
  const schema = written ?? typed;
  // A plain string is text: the model says it, and nothing wraps it as `{ value }`.
  const text = picture === undefined && (schema === undefined || JSON.stringify(schema) === '{"type":"string"}') && call.output?.kind !== "json";
  const object = !text && schema !== undefined && (schema as { type?: unknown }).type === "object";
  const output = picture !== undefined
    ? { picture: { kind: "blob", schema: picture } }
    : text
    ? { text: { kind: "text" } }
    : object || schema === undefined
      ? { value: { kind: "json", ...(schema !== undefined ? { schema } : {}) } }
      : { value: { schema } };
  const { op: opFields, env } = splitExecEnvironment(fields as OperationFields);
  // A template renders its own holes from the call's inputs; plain text is bound and rendered verbatim.
  const input: Record<string, unknown> = {};
  if (typeof call.template === "string") {
    for (const [name, value] of Object.entries(call.inputs ?? {})) input[name] = { kind: "json", binding: { json: value } };
  } else input.prompt = { kind: "text", binding: { text: call.prompt } };
  if (call.pictures !== undefined) input.pictures = { kind: "json", schema: PICTURES_GIVEN, binding: { json: call.pictures } };
  const op = desugarOperation(
    {
      ...opFields,
      kind: "prompt",
      prompt: typeof call.template === "string" ? call.template : "{{.inputs.prompt}}",
      ...(call.system !== undefined ? { system: call.system } : {}),
      input,
      output: output as unknown as OperationFields["output"],
    } as OperationFields,
    stateId,
  );
  return {
    op,
    env,
    unwrap: !text && !object && schema !== undefined,
    hasFailureValue: "failureValue" in call,
    ...("failureValue" in call ? { failureValue: call.failureValue } : {}),
    ...(typeof call.label === "string" ? { label: call.label } : {}),
    ...(typeof call.phase === "string" ? { phase: call.phase } : {}),
    isolated,
    ...(call.withSession === true ? { withSession: true } : {}),
  };
}

/**
 * Claude's `agent(prompt, opts)` as the `llm()` call it is (SCRIPTS.md §9): the host's agent layer,
 * then the options lowered, with `null` on failure.
 */
export function agentCall(prompt: string, options: AgentOptions, hostDefaults: OperationFields | undefined): LlmCall {
  const { schema, model, effort, isolation, agentType, phase, label, config, output, ...rest } = options;
  const call: LlmCall = {
    ...((hostDefaults ?? {}) as Record<string, unknown>),
    ...rest,
    prompt,
    failureValue: "failureValue" in options ? options.failureValue : null,
  };
  const knobs: Record<string, unknown> = { ...(config ?? {}) };
  if (model !== undefined) knobs.model = model;
  if (effort !== undefined) knobs.reasoning = { effort };
  if (agentType !== undefined) knobs.configRef = agentType;
  if (Object.keys(knobs).length > 0) call.config = { ...(call.config ?? {}), ...knobs };
  if (isolation === "worktree") call.workspace = null;
  if (schema !== undefined || output !== undefined) call.output = { ...(output ?? {}), ...(schema !== undefined ? { schema } : {}) };
  if (typeof label === "string") call.label = label;
  if (phase !== undefined) call.phase = phase;
  return call;
}

/**
 * One run of a segment's code: the ORDINAL of every call it makes, what it has spent, and the replay
 * of what an earlier run of the same code already recorded.
 *
 * A call's site is `<content hash>#<k>`, k counting the identical calls this run has made before it.
 * The ordinal is what keeps three skeptics asked one prompt three draws rather than one memo hit —
 * and it restarts with the run, so a replay of the same code assigns the same sites.
 */
export class ScriptRunState {
  private readonly ordinals = new Map<string, number>();
  spent = 0;
  calls = 0;
  /** The phase `phase()` last named, in `"state"` mode — what a call is grouped under by default. */
  phase: string | undefined;
  /** What the code handed to code nobody tracks (SPEC §4.8) — walked again at the segment's last record. */
  readonly handed = new Set<object>();
  private readonly recorded: Map<string, { record: ScriptCallRecord; order: number }>;
  private readonly waiting: Array<{ order: number; release: () => void }> = [];
  private scheduled = false;

  constructor(
    records: readonly ScriptCallRecord[] | undefined,
    /** Prepended to every site — a function call's own, so its calls never share a site with the state's. */
    private readonly prefix = "",
  ) {
    // A call the run was STOPPED under — canceled or interrupted, because the process or the run went
    // away while it waited — was never answered: it is asked again rather than replayed as a failure.
    // (A program parked at `input()` when the app closed is the everyday case.)
    const answered = (records ?? []).filter((record) => record.failure?.classification !== "canceled" && record.failure?.classification !== "interrupted");
    this.recorded = new Map(answered.map((record, order) => [record.site, { record, order }]));
  }

  /** The next site for a call with this content key. */
  site(key: string): string {
    const k = this.ordinals.get(key) ?? 0;
    this.ordinals.set(key, k + 1);
    return `${this.prefix}${key}#${k}`;
  }

  /** What an earlier run recorded at this site, if anything. */
  recordAt(site: string): ScriptCallRecord | undefined {
    return this.recorded.get(site)?.record;
  }

  /**
   * Wait for a recorded answer's TURN (SCRIPTS.md §11): whenever the code is quiescent, the
   * earliest-settled recorded answer it is waiting on is released — so a race it ran the first time
   * resolves the same way, and a call it issues after one answer is issued before the next arrives.
   */
  release(site: string): Promise<void> {
    const order = this.recorded.get(site)?.order ?? Number.MAX_SAFE_INTEGER;
    return new Promise((release) => {
      this.waiting.push({ order, release });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.waiting.sort((a, b) => a.order - b.order);
      this.waiting.shift()?.release();
      if (this.waiting.length > 0) this.schedule();
    });
  }
}

/** A failed call, thrown into the script: its classification travels with it. */
export class ScriptCallError extends Error {
  /** A failed `withSession` call's conversation, as a `catch` reads it — where to continue AFTER what it said. */
  readonly session?: { id: string };
  constructor(
    readonly failure: Failure,
    session?: string,
  ) {
    super(failure.reason);
    if (session !== undefined) this.session = { id: session };
  }
}

/** The value a recorded or live answer resolves to in the script. */
export function answerOf(lowered: LoweredCall, value: unknown): unknown {
  if (!lowered.unwrap) return value;
  return value !== null && typeof value === "object" ? (value as { value?: unknown }).value : value;
}

/**
 * A `withSession` call's answer: the value as the script reads it, and the position its conversation
 * ended at — `<session>@<seq>`, the ref a next call continues from. What is RECORDED is this pair, so a
 * replay hands back the same position the first run did.
 */
export function withSessionOf(lowered: LoweredCall, value: unknown, sessionRef: string | undefined): { value: unknown; session: { id: string } | null } {
  return { value: answerOf(lowered, value), session: sessionRef !== undefined ? { id: sessionRef } : null };
}

export type { JsonValue };
