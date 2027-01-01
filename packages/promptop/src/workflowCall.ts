/**
 * A prompt call answered by a workflow: what the workflow is started with, and its outputs read back as the
 * one value the call asked for. Running it is the host's ({@link WorkflowPort}).
 */
import type { ExecServices, Failure, InlineFamily, JsonValue, PromptOp, ResolvedValue } from "@declarative-ai/exec";
import { SAMPLING_KEYS } from "@declarative-ai/llm";
import { fillInputs, mediumOf, readAnswer, readOutput, type CallSet, type Medium, type Resolved, type WorkflowSignature } from "@declarative-ai/llm/names";
import { isPicture, picturesOf, typeAsked } from "./pictures.js";

/** A workflow to run for a call. */
export interface WorkflowAsk {
  workflow: string;
  /** The name the call said. */
  asked: string;
  /** The call's own words. */
  message: string;
  inputs: Record<string, JsonValue>;
  /** Which of its outputs is the answer. Absent, whatever fits what the call asks for. */
  output?: string;
  /** What its steps are asked with where they say nothing themselves. */
  steps: CallSet;
}

export type WorkflowEnd = { outputs: Record<string, unknown> } | { failure: Failure };

/** What a host lends so that a call can be answered by a workflow. */
export interface WorkflowPort {
  /** What it takes and gives back; nothing when there is no such workflow. */
  signatureOf(workflow: string): WorkflowSignature | undefined;
  /**
   * Run it to its end. `ctx.scope` says which call this is: the same call made again, by a run that was
   * stopped and taken up, must be given the run it already started and not a second one.
   */
  run(ask: WorkflowAsk, ctx: ExecServices, signal: AbortSignal): Promise<WorkflowEnd>;
  /** Reads an alias's `output` that is more than a path. */
  evaluate?(expression: string, scope: Record<string, unknown>): unknown;
}

/** The settings of a call that mean something to another one. Its tools, session and model are its own. */
const PASSED_ON: readonly string[] = [...SAMPLING_KEYS, "maxOutputTokens", "reasoning", "seed", "stopSequences"];

const quoted = (names: readonly string[]): string => names.map((name) => `'${name}'`).join(" and ");

/** What the workflow `resolved` came to is started with for `op`, or why it can't be. */
export function askOf(
  op: PromptOp<InlineFamily>,
  config: Record<string, JsonValue>,
  resolved: Resolved,
  asked: string,
  options: { port: WorkflowPort; unsaid?: CallSet; filesOf?: (message: string) => { text: string; files: string }; evaluate?: (expression: string) => unknown },
): WorkflowAsk | { refused: string } {
  const { name, doc } = resolved.workflow!;
  const { permissions, tools, ...set } = resolved.set;
  const holds = permissions !== undefined ? "permissions" : tools !== undefined ? "tools" : undefined;
  if (holds !== undefined) return { refused: `'${resolved.from[holds] ?? holds}' says what may be done, and ${name} is a workflow: its own steps say that` };
  const signature = options.port.signatureOf(name);
  if (signature === undefined) return { refused: `'${asked}' is the workflow '${name}', and there is none here` };
  const message = typeof op.user === "string" ? op.user : "";
  const { text, files } = options.filesOf?.(message) ?? { text: message, files: "" };
  const filled = fillInputs(doc, signature, { text, files: files === "" ? [] : [files], pictures: picturesOf(op), ...(options.evaluate !== undefined ? { evaluate: options.evaluate } : {}) });
  if (filled.missing.length > 0) return { refused: `'${asked}' is the workflow '${name}', which also needs ${quoted(filled.missing)}: an alias of it can say what they are` };
  // What fits a shape is told from the outputs themselves, once they are there.
  const output = doc?.output ?? (op.output.kind === "json" ? undefined : readOutput(signature, wanted(op)));
  const own = Object.fromEntries(Object.entries(config).filter(([key]) => PASSED_ON.includes(key)));
  return {
    workflow: name,
    asked,
    message,
    inputs: filled.inputs as Record<string, JsonValue>,
    ...(output !== undefined ? { output } : {}),
    steps: { ...options.unsaid, ...set, ...own, ...(typeof op.system === "string" ? { system: op.system } : {}) },
  };
}

const wanted = (op: PromptOp<InlineFamily>): Medium | undefined => (op.output.kind === "text" ? "text" : mediumOf(op.output.schema as Record<string, unknown> | undefined));

/** What the workflow gave back as the call's one value, or why it is not one. */
export async function answerOf(op: PromptOp<InlineFamily>, ask: WorkflowAsk, outputs: Record<string, unknown>, port: WorkflowPort, ctx: ExecServices): Promise<{ value: ResolvedValue } | { refused: string }> {
  const whose = `the workflow '${ask.workflow}'`;
  let answer: unknown;
  try {
    answer = readAnswer(ask.output, outputs, port.evaluate?.bind(port));
  } catch (e) {
    return { refused: `the answer of ${whose} could not be read: ${(e as Error).message}` };
  }
  const at = ask.output === undefined ? "" : ` at ${ask.output}`;
  if (answer === undefined || answer === null) return { refused: `${whose} gave no answer${at}` };
  if (op.output.kind === "text") {
    if (typeof answer === "string") return { value: answer };
    if (typeof answer === "number" || typeof answer === "boolean") return { value: String(answer) };
    return { refused: ask.output === undefined ? `${whose} gives back ${quoted(Object.keys(outputs))}, and text is asked for here: an alias of it can say which is the answer` : `${whose} gave something${at} that is not text` };
  }
  if (typeAsked(op) === "image" || typeAsked(op) === "image_edit") return isPicture(answer) ? { value: answer as ResolvedValue } : { refused: `${whose} gave something${at} that is not a picture` };
  const schema = op.output.schema;
  if (op.output.kind !== "json" || schema === undefined || ctx.validator === undefined) return { value: answer as ResolvedValue };
  // A model is told the shape to answer in; a workflow has its own. One value goes in the one place there is
  // for it, and outputs that are the whole shape already are taken as they are.
  const places = isObject(schema) && isObject(schema["properties"]) ? Object.keys(schema["properties"]) : [];
  const only = ask.output === undefined && Object.keys(outputs).length === 1 ? Object.values(outputs) : [];
  const shapes = [answer, ...only, ...(places.length === 1 ? [...only, ...(ask.output !== undefined ? [answer] : [])].map((value) => ({ [places[0]!]: value })) : [])];
  let why = "";
  for (const shape of shapes) {
    const checked = await ctx.validator.validateValue(schema, shape as JsonValue);
    if (checked.ok) return { value: shape as ResolvedValue };
    why ||= checked.errors ?? "";
  }
  return { refused: `${whose} gave an answer${at} that does not fit what is asked for here${why === "" ? "" : `: ${why}`}` };
}

const isObject = (value: unknown): value is Record<string, JsonValue> => value !== null && typeof value === "object" && !Array.isArray(value);
