/**
 * A workflow asked as a model is: what each of its inputs gets of a message, and which of its outputs is the
 * answer. An alias says both; of a workflow named by its own id, they are worked out from what it declares.
 */
import { itemsOf, mediumOf, type Medium, type WorkflowSignature } from "./signature.js";
import type { AliasDoc, InputDefault, WorkflowInput } from "./types.js";

/** What a message brings. */
export interface Sent {
  text: string;
  /** What went with it, each as the workflow is to be given it. */
  files?: readonly string[];
  /** The pictures that went with it: where they are said, an input that takes a picture is given these, and `files` go to any other. */
  pictures?: readonly unknown[];
  /** Reads a default that is an expression; nothing when it finds nothing. Without it, none does. */
  evaluate?: (expression: string) => unknown;
}

/** What a default comes to here. */
export function readDefault(value: InputDefault | undefined, evaluate: Sent["evaluate"]): unknown {
  if (value === null || typeof value !== "object" || !("$expr" in value)) return value;
  return evaluate?.((value["$expr"] as string).replace(/^(?=[A-Za-z_])/, ".")) ?? undefined;
}

export interface FilledInputs {
  inputs: Record<string, unknown>;
  /** Where each came from: the message, what went with it, the alias, or whoever was asked. */
  from: Record<string, "text" | "files" | "default" | "alias" | "given">;
  /** What it needs and nothing gives, in the order it declares them. */
  missing: string[];
  /** The message has words, and no input gets them. */
  textLost?: true;
}

const closed = (schema: Record<string, unknown> | undefined): boolean => Array.isArray(schema?.["enum"]) || (schema !== undefined && "const" in schema);
const open = (slot: WorkflowSignature["inputs"][string]): boolean => slot.required === true && slot.schema?.["default"] === undefined;

/**
 * Where a message goes when nothing says: its words to the first input it needs that takes any text, else the
 * first that may have one; what went with it to the first that takes files of some kind.
 */
export function readInputs(workflow: WorkflowSignature): Record<string, WorkflowInput> {
  const all = Object.entries(workflow.inputs);
  const words = all.filter(([, { schema }]) => mediumOf(schema) === "text" && !closed(schema) && schema?.["contentMediaType"] === undefined);
  const text = (words.find(([, slot]) => open(slot)) ?? words[0])?.[0];
  const files = all.find(([, { schema }]) => {
    const one = itemsOf(schema) ?? schema;
    return one?.["type"] === "string" && typeof one["contentMediaType"] === "string";
  })?.[0];
  return { ...(text !== undefined ? { [text]: { from: "text" as const } } : {}), ...(files !== undefined ? { [files]: { from: "files" as const } } : {}) };
}

/** The output that is the answer when nothing says: the only one, or the only one of the kind wanted (`many`: a list of them). */
export function readOutput(workflow: WorkflowSignature, wanted: Medium = "text", many = false): string | undefined {
  const names = Object.keys(workflow.outputs);
  const fit = names.filter((name) => {
    const { schema } = workflow.outputs[name]!;
    return mediumOf(many ? itemsOf(schema) : schema) === wanted;
  });
  const one = names.length === 1 ? names[0] : fit.length === 1 ? fit[0] : undefined;
  return one === undefined ? undefined : `.outputs.${one}`;
}

/** What the workflow is started with. `given` is what somebody was asked for: it has the last word. */
export function fillInputs(alias: Pick<AliasDoc, "inputs"> | undefined, workflow: WorkflowSignature, sent: Sent, given: Readonly<Record<string, unknown>> = {}): FilledInputs {
  const bound = alias?.inputs ?? readInputs(workflow);
  const filled: FilledInputs = { inputs: {}, from: {}, missing: [] };
  const put = (name: string, value: unknown, from: FilledInputs["from"][string]): void => {
    filled.inputs[name] = value;
    filled.from[name] = from;
  };
  for (const [name, slot] of Object.entries(workflow.inputs)) {
    const input = Object.hasOwn(bound, name) ? bound[name]! : undefined;
    const list = itemsOf(slot.schema);
    const pictures = mediumOf(list ?? slot.schema) === "image" ? sent.pictures : undefined;
    const fallback = input !== undefined && "from" in input ? readDefault(input.default, sent.evaluate) : undefined;
    if (Object.hasOwn(given, name)) put(name, given[name], "given");
    else if (input !== undefined && "value" in input) put(name, input.value, "alias");
    else if (input?.from === "text" && sent.text !== "") put(name, sent.text, "text");
    else if (input?.from === "files" && pictures !== undefined && pictures.length > 0) put(name, list !== undefined ? [...pictures] : pictures[0], "files");
    else if (input?.from === "files" && pictures === undefined && (sent.files?.length ?? 0) > 0) put(name, list !== undefined ? [...sent.files!] : sent.files!.join("\n\n"), "files");
    else if (fallback !== undefined) put(name, list !== undefined && !Array.isArray(fallback) ? [fallback] : fallback, "default");
    else if (open(slot)) filled.missing.push(name);
  }
  if (sent.text !== "" && !Object.values(filled.from).includes("text")) filled.textLost = true;
  return filled;
}

/**
 * The answer in what a workflow gave back: the output said, or everything when none is. `evaluate` reads what
 * is more than a path; without one, such an answer is refused.
 */
export function readAnswer(output: string | undefined, outputs: Readonly<Record<string, unknown>>, evaluate?: (expression: string, scope: Record<string, unknown>) => unknown): unknown {
  if (output === undefined) return outputs;
  const path = output.trim();
  if (/^\.outputs(?:\.[A-Za-z_][\w-]*|\[\d+\])+$/.test(path)) {
    return (path.slice(".outputs".length).match(/\.[A-Za-z_][\w-]*|\[\d+\]/g) ?? []).reduce<unknown>((here, step) => {
      const key = step.startsWith("[") ? Number(step.slice(1, -1)) : step.slice(1);
      return here !== null && typeof here === "object" && Object.hasOwn(here, key) ? (here as Record<string | number, unknown>)[key] : undefined;
    }, outputs);
  }
  if (evaluate === undefined) throw new Error(`'${output}' is more than a path, and can't be worked out here`);
  return evaluate(path, { outputs });
}
