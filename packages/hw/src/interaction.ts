/**
 * The live human-in-the-loop seam (DESIGN §7.1, SPEC §11.4).
 *
 * An interactive state is an ordinary `FunctionOp` whose function is registered
 * as `interactive`. This hub registers such functions and, instead of answering
 * from a script, parks the call and emits a request for a UI to answer. The
 * host (in JaiRA, the Electron main process) forwards those requests to whatever
 * draws them and feeds answers back through {@link InteractionHub.submit}.
 *
 * Why this preserves the approval-gate guarantee: the registry is supplied by
 * the host, and nothing running *inside* a workflow can reach it or this hub. An
 * answer can only arrive through `submit`, which only the host calls — so an
 * agent cannot fabricate a human decision.
 *
 * ## This hub is the process, and the question is not
 *
 * Everything here lives in one Map for as long as one process does. That used to be the whole
 * story, and it made quitting the app an ANSWER: every parked call was rejected, the state took a
 * failure the author never wrote a rule for, and the question somebody was in the middle of
 * reading was gone. A gate is a place a task sits — the same thing `on_user_event` says about a
 * wait — and a place has to still be there when you come back.
 *
 * So a park is now published to a host that writes it down (JaiRA's `pending_interactions`), and {@link RequestFate} is how this hub tells that host which of the two
 * things happened: a person decided, or the process left. The second one keeps the row, the next
 * open offers the same gate, and answering it starts the task again with the answer already in
 * hand — see {@link InteractionHub.seed}, which is the half of that round trip that lives here.
 */
import {
  failureOf,
  hostFunction,
  type CapabilityRegistry,
  type FunctionInputs,
  type FunctionResult,
  type JsonValue,
  type ResolvedValue,
} from "@declarative-ai/exec";
import type { HostCapabilities } from "@declarative-ai/ops";
import { isSkipAbort } from "./directed.js";
import { RENDER_CANVAS, type CanvasVariableDecl } from "./canvas.js";
import type { InstanceVars } from "./engine.js";
import { VAR_ARGS_INPUT } from "./format.js";
import type { EngineEvent, WorkflowMetrics } from "./ports.js";
import { jsonProjection, VAR_CHANGED } from "./vars.js";
import { elementHandlers, isUiElement, UI_HANDLER_EVENT } from "./uiElement.js";

/** A UI function DRAWN by name (SPEC §8.3): it renders and answers nothing — `null`, at once. */
export const DRAWN: HostCapabilities = { interactive: false, readOnly: true, memoizable: false };

/**
 * Where a hub reads and writes a run's VARIABLES for the drawings it keeps (SPEC §8.3) — the run's
 * `WorkflowEngine` is one. Asked lazily, so a registry built before its engine can name it.
 */
export interface UiVarSource {
  /** The variables visible to a LIVE instance, by its durable id (`ExecServices.scope.instanceId`). */
  varsOf(instanceId: string): InstanceVars | undefined;
  /** The variables of a LIVE instance, by its address. */
  vars(address: string): InstanceVars | undefined;
  /**
   * Close a `.tsx` script's drawing (SCRIPTS.md §19) — the person closed its window. The engine is
   * one (`WorkflowEngine.closeDrawing`); a source without it has no drawings of that kind.
   */
  closeDrawing?(drawingId: string): boolean;
}

/** One prop of a drawing that is a VARIABLE: the declaration it resolved to, and the version last drawn. */
export interface HubVarBinding {
  /** The variable's name, as the `$var` argument wrote it. */
  name: string;
  key: string;
  version: number;
  /** The instance that DECLARED it — the drawing stays bound while that instance lives. */
  address: string;
  instanceId: string;
}

/**
 * A UI function drawn with VARIABLE props (SPEC §8.3): each such prop is its variable's current value,
 * drawn again whenever the variable changes, and written back through {@link InteractionHub.assign}.
 * It stays bound while every instance declaring one of its variables lives; after, it is `live: false`
 * — drawn read-only, with the last values.
 */
export interface HubDrawing {
  drawingId: string;
  /** The registered function name — the UI component to render. */
  component: string;
  /** The props as last drawn — the call's own inputs, with each variable prop at its current value. */
  props: Record<string, JsonValue>;
  /** Which props are variables, by prop. */
  vars: Record<string, HubVarBinding>;
  live: boolean;
  taskId?: string;
  /** The parked request this drawing is asked through, when it was asked rather than drawn. */
  requestId?: string;
  /**
   * A `.tsx` script's ELEMENT (SCRIPTS.md §19), when the drawing is one: the whole description as
   * last drawn — `component` and `props` are its outermost element's. Its `vars` are by variable
   * name, the name a `$var` prop carries, and its handlers are called through {@link InteractionHub.handle}.
   */
  element?: JsonValue;
  /** The instance whose scope an element reads — an element drawing's. */
  instanceId?: string;
  /**
   * The ADDRESS of the instance that drew it, when the hub could read it — what a canvas host places
   * a drawing by (`canvasDrawingOf`, SPEC §8.4): the canvas node it was drawn under.
   */
  address?: string;
  /** How the drawing asked to be presented — an element's `renderUI` config, as `ui.drawn` carried it (`slot` among it). */
  present?: Record<string, JsonValue>;
  /**
   * A `render_canvas` drawing's VARIABLES (SPEC §8.4), by name: each one's binding, as its `variables`
   * argument declared it. Their views are `props.variables` — value, owner, schema, readOnly — drawn
   * again when one changes, and assigned through {@link InteractionHub.assignVariable}.
   */
  canvasVars?: Record<string, HubVarBinding & CanvasVariableDecl>;
}

/**
 * A human gate: interactive, side-effect-free, and never memoized (the answer is a fresh human
 * decision, not a cacheable computation).
 */
export const INTERACTIVE: HostCapabilities = { interactive: true, readOnly: true, memoizable: false };

export interface HubRequest {
  requestId: string;
  /** The registered function name — the UI component to render. */
  component: string;
  inputs: Record<string, JsonValue>;
  /**
   * The task whose run parked, when the registration named one.
   *
   * Carried rather than inferred, because the alternative was a guess: the app used to label a
   * request with whichever run happened to be first in its live map, which is right only while
   * exactly one run exists. A registration belongs to one run, so that is where the answer is.
   */
  taskId?: string;
  /**
   * The agent's tool call asking it, when a host function asks mid-call — `git_push`'s publish
   * question, under the agent's `toolu_…`. What lets a view draw the question under that call's row,
   * in the conversation or a subagent's, rather than nowhere: an agent's turn is no program call.
   */
  callId?: string;
  /**
   * The drawing this request's VARIABLE props are bound through, when it has any (SPEC §8.3) — what
   * the window passes `assign` for, and what streams the props as they change.
   */
  drawingId?: string;
}

type Pending = {
  request: HubRequest;
  resolve: (result: FunctionResult<ResolvedValue, WorkflowMetrics>) => void;
};

/**
 * The seeded-answer map key: one task's one component.
 *
 * `\u0000` as the separator, and it is not decoration. A task id and a function name are both
 * caller-supplied strings, and any printable joiner is a string one of them could contain — which
 * would let `unseed` clear a neighbour's answer, or let two different pairs collide on one queue.
 */
function seedKey(taskId: string, component: string): string {
  return `${taskId}\u0000${component}`;
}

/**
 * How a parked request stopped being parked.
 *
 * `settled` is a person: an answer, or a decline, either way a decision that belongs to the run.
 * `abandoned` is the process going away with the question still open — and the difference is the
 * whole of what makes a gate durable, because only the first means the question is over. A host
 * keeping a record of parked gates deletes on `settled` and keeps on `abandoned`.
 */
export type RequestFate = "settled" | "abandoned";

export interface InteractionHubOptions {
  /** Called when a state parks awaiting a human. */
  onRequest?: (request: HubRequest) => void;
  /** Called when a parked request is answered, canceled, or rejected. */
  onResolved?: (requestId: string, fate: RequestFate) => void;
  /** Request id generator — injectable so tests are deterministic. */
  nextId?: () => string;
  /**
   * Told of a drawing with variable props when it is made, and again whenever its props or its
   * liveness change (SPEC §8.3) — how a host streams updated props to the window.
   */
  onDrawing?: (drawing: HubDrawing) => void;
  /** Drawing id generator — injectable so tests are deterministic. */
  nextDrawingId?: () => string;
  /**
   * Where a `.tsx` script's drawings read and write their variables, and are closed (SCRIPTS.md §19)
   * — the run's engine. Without it, `ui.drawn` events are not kept.
   */
  source?: UiVarSource;
  /**
   * Deliver a USER EVENT to the run — what the host's listening `on_user_event` hears. A component's
   * call of a handler is one: `('ui.handler', { handler, args, bound, drawingId })`.
   */
  onUserEvent?: (type: string, payload: JsonValue) => void;
}

export class InteractionHub {
  private readonly pending = new Map<string, Pending>();
  /**
   * Answers given BEFORE the call that wants them — keyed by {@link seedKey}, FIFO.
   *
   * A gate survives the process that parked it (`pending_interactions`), so a person can answer one
   * whose run is long gone. Answering it starts the task again from the record; the resumed run
   * replays everything that completed and re-dispatches the state it stopped in, which is this
   * function — and re-asking a question already answered is the one thing that must not happen.
   *
   * So the answer is handed to the hub before the run starts and consumed by the park it was meant
   * for. Deliberately NOT a scripted-answers registration, which REPLACES the registration for a
   * function name and so would leave a second park later in the same run with an exhausted queue
   * and no live hub behind it. This is one shot, and everything after it parks normally.
   */
  private readonly seeded = new Map<string, JsonValue[]>();
  /**
   * Requests taken OFF the pending list without being settled — see {@link hold}.
   *
   * A follow-up round: the person answered, the host is asking a model whether to ask more, and the
   * engine's promise has to stay open through that. Not on {@link pending}, because nothing on screen
   * should offer the answered question again; not settled, because the answer is not final.
   */
  private readonly held = new Map<string, { request: HubRequest; resolve: (r: FunctionResult<ResolvedValue, WorkflowMetrics>) => void }>();
  private counter = 0;
  /** Drawings with variable props, and where each reads and writes them (SPEC §8.3). */
  private readonly bound = new Map<string, { drawing: HubDrawing; source: UiVarSource }>();
  private drawingCounter = 0;

  constructor(private readonly options: InteractionHubOptions = {}) {}

  // --- drawings bound to variables (SPEC §8.3) -----------------------------------------------------

  /**
   * Register `name` as a UI function DRAWN by name (SPEC §8.3): its call answers `null` at once. When
   * the call passes variables (`{ "$var" }` arguments, carried in `$vars`) and `vars` is given, the
   * drawing is KEPT — bound to those variables while the instances declaring them live — and
   * published through `onDrawing`.
   */
  draw(registry: CapabilityRegistry<WorkflowMetrics>, name: string, taskId?: string, vars?: UiVarSource): this {
    registry.functions.set(
      name,
      hostFunction(async (inputs: FunctionInputs, ctx: { scope?: { instanceId: string } }) => {
        this.bindDrawing(name, inputs, ctx?.scope?.instanceId, taskId, vars);
        return { value: null } as FunctionResult<ResolvedValue, WorkflowMetrics>;
      }, DRAWN),
    );
    return this;
  }

  /** The drawings currently kept, oldest first. */
  drawings(): HubDrawing[] {
    return [...this.bound.values()].map((b) => b.drawing);
  }

  /** Stop keeping a drawing — its window closed. */
  forget(drawingId: string): boolean {
    return this.bound.delete(drawingId);
  }

  /**
   * ASSIGN a drawing's variable prop (SPEC §8.3): a write of the variable behind it, `by: "ui"`,
   * processed between segments like any host write. A value the variable's schema refuses is not
   * written, and the answer says why; so does a prop that is not a variable, or a drawing whose
   * variables' instance has ended.
   */
  async assign(drawingId: string, prop: string, value: unknown): Promise<{ key: string; version: number } | { error: string }> {
    const entry = this.bound.get(drawingId);
    if (entry === undefined) return { error: `no drawing '${drawingId}'` };
    const binding = entry.drawing.vars[prop];
    if (binding === undefined) return { error: `'${prop}' is not a variable of ${entry.drawing.component} — only a { "$var" } argument can be assigned` };
    if (!entry.drawing.live) return { error: `${entry.drawing.component} is read-only: the instance that declared '${binding.name}' has ended` };
    const vars = entry.source.vars(binding.address);
    if (vars === undefined) {
      this.retireDrawing(entry.drawing);
      return { error: `${entry.drawing.component} is read-only: the instance that declared '${binding.name}' has ended` };
    }
    const written = await vars.write(binding.name, value, "ui");
    if (!("error" in written)) this.refresh(entry, binding.key);
    return written;
  }

  /**
   * ASSIGN a variable a `render_canvas` drawing shows (SPEC §8.4) — `assignVariable(name, value)` of
   * its props: a write of the variable, `by: "ui"`, checked as any write is. Refused, saying why, for
   * a name the canvas does not show, a read-only one (a backing workflow's input or output), or a
   * drawing whose instance has ended.
   */
  async assignVariable(drawingId: string, name: string, value: unknown): Promise<{ key: string; version: number } | { error: string }> {
    const entry = this.bound.get(drawingId);
    if (entry === undefined) return { error: `no drawing '${drawingId}'` };
    const binding = entry.drawing.canvasVars?.[name];
    if (binding === undefined) return { error: `'${name}' is not a variable this canvas shows` };
    if (binding.readOnly === true) return { error: `'${name}' is the workflow's ${binding.owner === "workflow" ? "input or output" : "variable"}, which a person does not assign` };
    if (!entry.drawing.live) return { error: `the canvas is read-only: the instance that declared '${name}' has ended` };
    const vars = entry.source.vars(binding.address);
    if (vars === undefined) {
      this.retireDrawing(entry.drawing);
      return { error: `the canvas is read-only: the instance that declared '${name}' has ended` };
    }
    // A group's field the backing workflow fills (a member input or output, SPEC §5.5) stays as it is.
    for (const path of binding.readOnlyFields ?? []) {
      const at = (v: unknown): unknown => path.reduce<unknown>((o, step) => (o !== null && typeof o === "object" ? (o as Record<string, unknown>)[step] : undefined), v);
      if (stableJson(at(value)) !== stableJson(at(vars.read(binding.name)))) return { error: `'${[name, ...path].join(".")}' is the workflow's input or output, which a person does not assign` };
    }
    const written = await vars.write(binding.name, value, "ui");
    if (!("error" in written)) this.refresh(entry, binding.key);
    return written;
  }

  /**
   * What the run journaled, for the drawings this hub keeps — a host forwards its engine's events
   * here (`EngineConfig.onEvent`). `var.changed` redraws the drawings bound to that variable, from
   * anywhere it was written; `instance.terminated` of a declaring instance leaves them read-only.
   */
  observe(event: EngineEvent): void {
    if (event.type === VAR_CHANGED) {
      for (const entry of this.bound.values()) {
        // An element is redrawn by the engine, which evaluates it again (`ui.redrawn`).
        if (entry.drawing.element !== undefined) continue;
        const key = (event as { key: string }).key;
        if (Object.values(entry.drawing.vars).some((b) => b.key === key) || Object.values(entry.drawing.canvasVars ?? {}).some((b) => b.key === key)) this.refresh(entry, key);
      }
    } else if (event.type === "instance.terminated") {
      for (const { drawing } of this.bound.values()) {
        if (drawing.live && (drawing.instanceId === event.instanceId || Object.values(drawing.vars).some((b) => b.instanceId === event.instanceId) || Object.values(drawing.canvasVars ?? {}).some((b) => b.instanceId === event.instanceId))) this.retireDrawing(drawing);
      }
    } else if (event.type === "ui.drawn" || event.type === "ui.redrawn") {
      this.drawElement(event);
    } else if (event.type === "ui.closed") {
      const entry = this.bound.get(event.drawingId);
      if (entry !== undefined) {
        this.bound.delete(event.drawingId);
        this.retireDrawing(entry.drawing);
      }
    }
  }

  /** A `.tsx` script's element, drawn or drawn again (SCRIPTS.md §19). */
  private drawElement(event: Extract<EngineEvent, { type: "ui.drawn" | "ui.redrawn" }>): void {
    const source = this.options.source;
    if (source === undefined) return;
    const element = event.element;
    const vars: Record<string, HubVarBinding> = {};
    for (const [name, binding] of Object.entries(event.vars ?? {})) vars[name] = { name, ...binding };
    const existing = this.bound.get(event.drawingId);
    if (existing === undefined && event.type === "ui.redrawn") return;
    const drawing: HubDrawing = existing?.drawing ?? { drawingId: event.drawingId, component: "", props: {}, vars: {}, live: true, instanceId: event.instanceId };
    drawing.element = element;
    drawing.component = isUiElement(element) ? element.$element : "";
    drawing.props = isUiElement(element) ? (element.props as Record<string, JsonValue>) : {};
    drawing.vars = vars;
    if (existing === undefined) {
      const address = source.varsOf(event.instanceId)?.address;
      if (address !== undefined) drawing.address = address;
      if (event.type === "ui.drawn" && event.present !== undefined) drawing.present = event.present;
      this.bound.set(drawing.drawingId, { drawing, source });
    }
    this.options.onDrawing?.(drawing);
  }

  /**
   * A component CALLED a handler of a `.tsx` script's drawing (SCRIPTS.md §19): the call reaches the
   * run as the user event `ui.handler`, and the handler runs in the engine, in the scope it closes
   * over. Its arguments, and what it closed over, travel as the journal holds them — JSON — and a call
   * whose are not is refused, as is one of a handler the drawing does not name.
   */
  handle(drawingId: string, handler: string, args: readonly unknown[] = [], bound?: Record<string, unknown>): { ok: true } | { error: string } {
    const entry = this.bound.get(drawingId);
    if (entry === undefined || entry.drawing.element === undefined) return { error: `no drawing '${drawingId}' of a script's element` };
    if (!entry.drawing.live) return { error: `the drawing '${drawingId}' is read-only: its run has moved on` };
    if (!elementHandlers(entry.drawing.element).includes(handler)) return { error: `the drawing '${drawingId}' has no handler '${handler}'` };
    const wire = jsonProjection([...args]);
    if (wire === undefined || JSON.stringify(wire) !== JSON.stringify(args)) return { error: `the handler '${handler}' was called with an argument that has no wire form — a handler's arguments travel as JSON` };
    const kept = bound === undefined ? {} : jsonProjection(bound);
    if (kept === undefined || kept === null || typeof kept !== "object" || Array.isArray(kept)) return { error: `what the handler '${handler}' closed over has no wire form` };
    if (this.options.onUserEvent === undefined) return { error: "this hub delivers no user events — give it onUserEvent" };
    this.options.onUserEvent(UI_HANDLER_EVENT, { handler, args: wire as JsonValue[], bound: kept, drawingId });
    return { ok: true };
  }

  /** The person CLOSED a `.tsx` script's drawing (SCRIPTS.md §19) — what `untilClosed()` waits for. */
  close(drawingId: string): boolean {
    const entry = this.bound.get(drawingId);
    if (entry === undefined || entry.drawing.element === undefined) return false;
    return entry.source.closeDrawing?.(drawingId) ?? false;
  }

  /** Make a drawing of a call that passes variables — `undefined` (nothing kept) for one that passes none. */
  private bindDrawing(component: string, inputs: FunctionInputs, instanceId: string | undefined, taskId: string | undefined, source: UiVarSource | undefined, requestId?: string): HubDrawing | undefined {
    const names = (inputs as Record<string, unknown>)[VAR_ARGS_INPUT];
    if (source === undefined || instanceId === undefined || names === null || typeof names !== "object") return undefined;
    const vars = source.varsOf(instanceId);
    if (vars === undefined) return undefined;
    const bindings: Record<string, HubVarBinding> = {};
    for (const [prop, name] of Object.entries(names as Record<string, unknown>)) {
      if (typeof name !== "string") continue;
      const found = vars.binding(name);
      if (found !== undefined) bindings[prop] = { name, ...found };
    }
    if (Object.keys(bindings).length === 0) return undefined;
    const props = propsOf(inputs);
    // A canvas's VARIABLES (SPEC §8.4): its `variables` argument names them, with who owns each; the
    // drawing is handed each one's view, and redrawn when one changes.
    let canvasVars: Record<string, HubVarBinding & CanvasVariableDecl> | undefined;
    if (component === RENDER_CANVAS) {
      canvasVars = {};
      const declared = props["variables"];
      if (declared !== null && typeof declared === "object" && !Array.isArray(declared)) {
        for (const [name, decl] of Object.entries(declared as unknown as Record<string, CanvasVariableDecl>)) {
          const found = vars.binding(name);
          if (found !== undefined) canvasVars[name] = { name, ...found, ...decl };
        }
      }
      props["variables"] = variableViews(canvasVars, vars) as unknown as JsonValue;
    }
    const drawing: HubDrawing = {
      drawingId: this.options.nextDrawingId?.() ?? `drawing-${++this.drawingCounter}`,
      component,
      props,
      vars: bindings,
      live: true,
      address: vars.address,
      ...(canvasVars !== undefined ? { canvasVars } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    };
    this.bound.set(drawing.drawingId, { drawing, source });
    this.options.onDrawing?.(drawing);
    return drawing;
  }

  /** Read a drawing's variables again, from the instances that declare them, and publish it if they moved. */
  private refresh(entry: { drawing: HubDrawing; source: UiVarSource }, key: string): void {
    const { drawing, source } = entry;
    // An element is drawn again by the engine (`ui.redrawn`), never patched prop by prop here.
    if (!drawing.live || drawing.element !== undefined) return;
    let moved = false;
    const props = { ...drawing.props };
    const vars = { ...drawing.vars };
    for (const [prop, binding] of Object.entries(drawing.vars)) {
      if (binding.key !== key) continue;
      const at = source.vars(binding.address);
      if (at === undefined) {
        this.retireDrawing(drawing);
        return;
      }
      const now = at.binding(binding.name);
      if (now === undefined || now.version === binding.version) continue;
      props[prop] = (jsonProjection(at.read(binding.name)) ?? null) as JsonValue;
      vars[prop] = { ...binding, version: now.version };
      moved = true;
    }
    let canvasVars = drawing.canvasVars;
    for (const [name, binding] of Object.entries(drawing.canvasVars ?? {})) {
      if (binding.key !== key) continue;
      const at = source.vars(binding.address);
      if (at === undefined) {
        this.retireDrawing(drawing);
        return;
      }
      const now = at.binding(binding.name);
      if (now === undefined || now.version === binding.version) continue;
      canvasVars = { ...canvasVars, [name]: { ...binding, version: now.version } };
      const views = { ...((props["variables"] ?? {}) as Record<string, JsonValue>) };
      views[name] = viewOf(binding, at.read(binding.name)) as unknown as JsonValue;
      props["variables"] = views;
      moved = true;
    }
    if (!moved) return;
    drawing.props = props;
    drawing.vars = vars;
    if (canvasVars !== undefined) drawing.canvasVars = canvasVars;
    this.options.onDrawing?.(drawing);
  }

  private retireDrawing(drawing: HubDrawing): void {
    if (!drawing.live) return;
    drawing.live = false;
    this.options.onDrawing?.(drawing);
  }

  /**
   * Answer the NEXT park of `component` by `taskId` without ever showing it — see {@link seeded}.
   *
   * Scoped to a task because a component name is not an identity: `choose_option` is parked by every
   * workflow that asks a question, and an answer meant for one task must not be eaten by another
   * task's run that happens to reach its gate first.
   */
  seed(taskId: string, component: string, value: JsonValue): void {
    const key = seedKey(taskId, component);
    this.seeded.set(key, [...(this.seeded.get(key) ?? []), value]);
  }

  /**
   * Drop every seeded answer for a task.
   *
   * A resumed run may never reach the state it was seeded for — an earlier transition can take it
   * somewhere else — and an answer left lying about would be spent on whatever asked next, which
   * from the person's side is a question that answered itself.
   */
  unseed(taskId: string): void {
    for (const key of [...this.seeded.keys()]) if (key.startsWith(seedKey(taskId, ""))) this.seeded.delete(key);
  }

  /** Requests currently awaiting an answer, oldest first. */
  list(): HubRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /**
   * Register `name` as an interactive function backed by this hub. Every call
   * parks until `submit`/`reject` names its request id.
   *
   * `taskId` is the run this registration serves — a registry is built per run, so it is known here
   * and stamped on every request the registration parks.
   */
  register(registry: CapabilityRegistry<WorkflowMetrics>, name: string, taskId?: string, vars?: UiVarSource): this {
    registry.functions.set(
      name,
      hostFunction(async (inputs: FunctionInputs, ctx: { abortSignal?: AbortSignal; scope?: { instanceId: string } }) => {
        // A call passing VARIABLES (SPEC §8.3) is asked through a drawing bound to them, so the
        // window can show their values as they change and `assign` them while it asks.
        const requestId = VAR_ARGS_INPUT in inputs && vars !== undefined ? (this.options.nextId?.() ?? `ui-${++this.counter}`) : undefined;
        const drawing = requestId === undefined ? undefined : this.bindDrawing(name, inputs, ctx?.scope?.instanceId, taskId, vars, requestId);
        return this.park(name, drawing === undefined ? inputs : (drawing.props as FunctionInputs), taskId, undefined, ctx?.abortSignal, undefined, drawing === undefined ? undefined : { requestId: requestId!, drawingId: drawing.drawingId });
      }, INTERACTIVE),
    );
    return this;
  }

  /**
   * Put a question to a person on behalf of a HOST FUNCTION, mid-call.
   *
   * {@link register} is for a state whose whole operation is the question. This is for a function
   * that has one to ask on the way to doing something else — `remote_push` asking whether it may
   * publish. It parks exactly as a registered component does: published, written down by the host,
   * answered through {@link submit}, and answerable from a seed after a restart.
   */
  ask(
    component: string,
    inputs: Record<string, JsonValue>,
    taskId?: string,
    /** Told the request's id the moment it parks — never called for a seeded answer, which parks nothing. */
    onParked?: (requestId: string) => void,
    /** The agent's tool call asking — see {@link HubRequest.callId}. */
    callId?: string,
    /** The asking call's signal — a SKIP settles the question, as it does a registered component's. */
    abortSignal?: AbortSignal,
  ): Promise<FunctionResult<ResolvedValue, WorkflowMetrics>> {
    return this.park(component, inputs as FunctionInputs, taskId, onParked, abortSignal, callId);
  }

  private park(
    component: string,
    inputs: FunctionInputs,
    taskId?: string,
    onParked?: (requestId: string) => void,
    /**
     * The calling state's signal. Honoured for ONE reason: a SKIP (decision 0005) — a person stepped
     * past the state that asked. The engine has already recorded the state `skipped` and is waiting
     * for this call to wind down before it enters the target, and a gate has no process to kill:
     * nothing else would ever settle it, so the move would wait on a question the person just walked
     * away from. The question is OVER (`settled`), not abandoned — reopening the app must not ask it
     * again. Every other abort is left to the paths that own it (a stop rejects the task's gates, a
     * close abandons them), because what they tell the host about the row differs.
     */
    abortSignal?: AbortSignal,
    callId?: string,
    /** A request asked through a drawing bound to variables: its id, minted with the drawing. */
    bound?: { requestId: string; drawingId: string },
  ): Promise<FunctionResult<ResolvedValue, WorkflowMetrics>> {
    // The answer somebody already gave, if this is the park it was given for — see {@link seeded}.
    // Consumed before a request id is minted, because there is no request: nothing is shown, nothing
    // is published, and the engine gets its value in the same turn it asked.
    const queue = taskId === undefined ? undefined : this.seeded.get(seedKey(taskId, component));
    if (queue !== undefined && queue.length > 0) {
      const value = queue.shift()!;
      if (queue.length === 0) this.seeded.delete(seedKey(taskId!, component));
      return Promise.resolve({ value } as FunctionResult<ResolvedValue, WorkflowMetrics>);
    }
    const requestId = bound?.requestId ?? this.options.nextId?.() ?? `ui-${++this.counter}`;
    const request: HubRequest = {
      requestId,
      component,
      inputs: inputs as Record<string, JsonValue>,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(callId !== undefined ? { callId } : {}),
      ...(bound !== undefined ? { drawingId: bound.drawingId } : {}),
    };
    return new Promise<FunctionResult<ResolvedValue, WorkflowMetrics>>((resolve) => {
      this.pending.set(requestId, { request, resolve });
      this.options.onRequest?.(request);
      onParked?.(requestId);
      if (abortSignal !== undefined) {
        const onAbort = (): void => {
          if (!isSkipAbort(abortSignal.reason)) return;
          this.settle(requestId, { error: { classification: "canceled", reason: "the state that asked was skipped" } }, "settled");
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
        if (abortSignal.aborted) onAbort();
      }
    });
  }

  /** Answer a parked request. Returns false when the id is unknown (or already answered). */
  submit(requestId: string, value: JsonValue): boolean {
    return this.settle(requestId, { value }, "settled");
  }

  /**
   * Take a parked request off the list while the host decides what to do with its answer.
   *
   * Reported to the host as SETTLED — the durable row closes and the renderer drops the gate — but
   * the engine's promise stays open on {@link held}, to be {@link release}d with a value or
   * {@link repark}ed as a new request. `undefined` when the id is not a live park.
   */
  hold(requestId: string): HubRequest | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    this.pending.delete(requestId);
    this.held.set(requestId, entry);
    this.options.onResolved?.(requestId, "settled");
    return entry.request;
  }

  /** Settle a held request with its final value. False when nothing is held under the id. */
  release(requestId: string, value: JsonValue): boolean {
    const entry = this.held.get(requestId);
    if (!entry) return false;
    this.held.delete(requestId);
    entry.resolve({ value } as FunctionResult<ResolvedValue, WorkflowMetrics>);
    return true;
  }

  /**
   * Park a held request AGAIN, as a new request with new inputs — the next round of a gate that
   * asks follow-up questions. Same component, same task, same engine promise; a fresh id, because a
   * request id names one question put to a person and this is a different one. Published like any
   * park, so it gets its durable row and its place on screen.
   */
  repark(requestId: string, inputs: Record<string, JsonValue>): HubRequest | undefined {
    const entry = this.held.get(requestId);
    if (!entry) return undefined;
    this.held.delete(requestId);
    const next = this.options.nextId?.() ?? `ui-${++this.counter}`;
    const request: HubRequest = { ...entry.request, requestId: next, inputs };
    this.pending.set(next, { request, resolve: entry.resolve });
    this.options.onRequest?.(request);
    return request;
  }

  /** Fail a parked request — a declined gate, as DATA (the engine's contract). */
  reject(requestId: string, reason: string): boolean {
    return this.settle(requestId, { error: failureOf(new Error(reason)) }, "settled");
  }

  /**
   * Let one parked request go without answering it — its run is being set down to be picked up
   * elsewhere (a conversation moved to another workspace). The host keeps its question, as at a close.
   */
  abandon(requestId: string, reason: string): boolean {
    return this.settle(requestId, { error: failureOf(new Error(reason)) }, "abandoned");
  }

  /**
   * Fail every parked request — used when a run is canceled or the window
   * closes, so a workflow never hangs on a gate nobody can answer any more.
   *
   * `fate` is what the host is told about each. The default is `abandoned`, because every caller of
   * the whole-hub form is a shutdown: the promise has to settle so the engine can unwind and the
   * database can close, and that is a fact about THIS PROCESS rather than an answer to the question.
   * A host holding the question durably keeps it — which is what makes closing the app not a
   * decision, and reopening it not a fresh start.
   */
  rejectAll(reason: string, fate: RequestFate = "abandoned"): void {
    for (const requestId of [...this.pending.keys()]) {
      this.settle(requestId, { error: failureOf(new Error(reason)) }, fate);
    }
    // A held request has no row and no place on screen any more — its answer is with the host,
    // mid-decision — so there is nothing to keep; the engine is simply unblocked.
    for (const [requestId, entry] of [...this.held.entries()]) {
      this.held.delete(requestId);
      entry.resolve({ error: failureOf(new Error(reason)) });
    }
  }

  private settle(
    requestId: string,
    result: FunctionResult<ResolvedValue, WorkflowMetrics>,
    fate: RequestFate,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    entry.resolve(result);
    this.options.onResolved?.(requestId, fate);
    return true;
  }
}

/** What `render_canvas` is handed of one variable (SPEC §8.4): its value now, who owns it, its type. */
export interface CanvasVariableViewProp {
  value: JsonValue;
  owner: CanvasVariableDecl["owner"];
  schema?: JsonValue;
  readOnly?: true;
  /** Fields of a group a person may not assign — see `CanvasVariableDecl.readOnlyFields`. */
  readOnlyFields?: string[][];
}

function viewOf(decl: CanvasVariableDecl, value: unknown): CanvasVariableViewProp {
  return {
    value: (jsonProjection(value) ?? null) as JsonValue,
    owner: decl.owner,
    ...(decl.schema !== undefined ? { schema: decl.schema as JsonValue } : {}),
    ...(decl.readOnly === true ? { readOnly: true as const } : {}),
    ...(decl.readOnlyFields !== undefined && decl.readOnlyFields.length > 0 ? { readOnlyFields: decl.readOnlyFields } : {}),
  };
}

/** JSON with its object keys in order — two values compare equal however their keys were written. */
function stableJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sort(value));
}

function variableViews(canvasVars: Record<string, HubVarBinding & CanvasVariableDecl>, vars: InstanceVars): Record<string, CanvasVariableViewProp> {
  const out: Record<string, CanvasVariableViewProp> = {};
  for (const [name, binding] of Object.entries(canvasVars)) out[name] = viewOf(binding, vars.read(binding.name));
  return out;
}

/** A call's inputs as a drawing's props: everything it was handed, less the host's own `$vars`. */
function propsOf(inputs: FunctionInputs): Record<string, JsonValue> {
  const props: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(inputs as Record<string, unknown>)) if (name !== VAR_ARGS_INPUT) props[name] = value as JsonValue;
  return props;
}
