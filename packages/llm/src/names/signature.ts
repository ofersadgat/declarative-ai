/**
 * Whether a name fits where it is used: what goes in and what comes out. Most names say their type; a
 * workflow says its inputs and outputs, and an alias says which of them stand for the type's.
 */
import { splitField } from "./split.js";
import { readOutput } from "./workflow.js";
import { makesPictures } from "../pictureRoutes.js";
import { SIGNATURE_WORDS, SPEECH_ROUTE, type AliasDoc, type CallType, type FamilyLine, type Names, type WorkflowInput } from "./types.js";

export type Medium = "text" | "image" | "sound";
/** What each type is given, and what it gives back. */
const TAKES: Readonly<Record<CallType, { text: boolean; files?: Medium }>> = {
  text: { text: true },
  image: { text: true },
  "image[]": { text: true },
  image_edit: { text: true, files: "image" },
  transcribe: { text: false, files: "sound" },
  speak: { text: true },
  upscale: { text: false, files: "image" },
};
const GIVES: Readonly<Record<CallType, Medium>> = { text: "text", image: "image", "image[]": "image", image_edit: "image", transcribe: "text", speak: "sound", upscale: "image" };
const MEDIUM_WORDS: Readonly<Record<Medium, string>> = { text: "text", image: "a picture", sound: "sound" };

/** What each type gives back, and whether it is a list of them. */
export const answerOfType = (type: CallType): { medium: Medium; many: boolean } => ({ medium: GIVES[type], many: type === "image[]" });

/** What a stack gives back, as far as names alone say. `undefined`: nothing says, so nothing is wrong. */
export function typeOfStack(written: string, names: Names, way: readonly string[] = []): CallType | undefined {
  const split = splitField(written, names);
  if ("unknown" in split) return undefined;
  let type: CallType | undefined;
  for (const piece of split.pieces) {
    if (way.includes(piece.name)) continue;
    if (piece.kind === "family") type = names.families![piece.name]!.type;
    else if (piece.kind === "model") type = names.typeOf?.(piece.route === undefined ? piece.id : `${piece.route}/${piece.id}`) ?? type;
    else if (piece.kind === "alias") {
      const doc = names.aliases![piece.name]!;
      type = (typeof doc.from === "string" ? typeOfStack(doc.from, names, [...way, piece.name]) : "type" in doc.from ? doc.from.type : doc.type) ?? type;
    }
  }
  return type;
}

/**
 * Only a speech model listens or speaks, and only some routes make pictures: where one of those is wanted, any
 * other model that nothing says more of answers in text.
 */
export function unsaid(wanted: CallType | undefined, model: string | undefined): CallType | undefined {
  if (wanted === undefined || wanted === "text" || model === undefined) return undefined;
  const route = model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined;
  if (wanted === "transcribe" || wanted === "speak") return route === SPEECH_ROUTE ? undefined : "text";
  if (route !== undefined && !makesPictures(route)) return "text";
  // One call gives one: a list is a workflow's to give.
  return wanted === "image[]" ? "image" : undefined;
}

/** {@link typeOfStack}, read where `wanted` is asked for. */
export const typeWhere = (wanted: CallType | undefined, written: string, names: Names): CallType | undefined =>
  typeOfStack(written, { ...names, typeOf: (model) => names.typeOf?.(model, wanted) ?? unsaid(wanted, model) });

/** One thing wrong with an alias or family, for the page and for a log. */
export interface NameProblem {
  name: string;
  /** For a family: the line, from 1, and the one inside it. */
  line?: number[];
  why: string;
}

/** Everything wrong with the names there are: a name nothing has, or a line of the wrong kind. */
export function nameProblems(names: Names): NameProblem[] {
  const problems: NameProblem[] = [];
  const missing = (written: string): string | undefined => {
    const split = splitField(written, names);
    return "unknown" in split ? `nothing here is called '${split.unknown}'${split.near !== undefined ? `; did you mean '${split.near}'?` : ""}` : undefined;
  };
  for (const [name, doc] of Object.entries(names.aliases ?? {})) {
    const why =
      typeof doc.from === "string"
        ? missing(doc.from)
        : "workflow" in doc.from && names.workflows !== undefined && !names.workflows.includes(doc.from.workflow)
          ? `there is no workflow '${doc.from.workflow}'`
          : undefined;
    if (why !== undefined) problems.push({ name, why });
  }
  for (const [name, doc] of Object.entries(names.families ?? {})) {
    const read = (lines: readonly FamilyLine[], at: readonly number[]): void =>
      lines.forEach((line, i) => {
        const here = [...at, i + 1];
        if (typeof line.then !== "string") return read(line.then, here);
        const split = splitField(line.then, names);
        const last = "pieces" in split ? split.pieces.filter((piece) => piece.kind === "workflow").pop() : undefined;
        const type = typeWhere(doc.type, line.then, names);
        const why =
          missing(line.then) ??
          (last !== undefined
            ? names.workflowFits === undefined
              ? `'${last.name}' is a workflow: say which of its inputs and outputs stand for the family's`
              : names.workflowFits(last.name, doc.type)
            : type !== undefined && type !== doc.type
              ? `'${line.then}' is ${SIGNATURE_WORDS[type]}; the family is ${SIGNATURE_WORDS[doc.type]}`
              : undefined);
        if (why !== undefined) problems.push({ name, line: here, why });
      });
    read(doc.lines, []);
  }
  return problems;
}

type Schema = Record<string, unknown>;
export interface WorkflowSignature {
  inputs: Record<string, { schema?: Schema; required?: boolean }>;
  outputs: Record<string, { schema?: Schema }>;
}
/** `isSubschema` of `@declarative-ai/validate`, handed in: this package does not depend on it. */
export type SchemaFits = (from: Schema, to: Schema) => { ok: boolean; reason?: string };

export interface WorkflowFit {
  ok: boolean;
  problems: Array<{ input: string; why: string } | { output: string; why: string }>;
}

export function mediumOf(schema: Schema | undefined): Medium | undefined {
  if (schema === undefined || schema["type"] !== "string") return undefined;
  const media = schema["contentMediaType"];
  if (typeof media !== "string") return "text";
  return media.startsWith("image") ? "image" : media.startsWith("audio") ? "sound" : "text";
}

export const itemsOf = (schema: Schema | undefined): Schema | undefined => (schema?.["type"] === "array" && typeof schema["items"] === "object" && schema["items"] !== null ? (schema["items"] as Schema) : undefined);

/** The schema at a plain path, `.outputs.pictures[0]`. `"unread"` for anything more: that is checked when it runs. */
function schemaAt(path: string, outputs: WorkflowSignature["outputs"]): Schema | undefined | "unread" {
  const plain = /^\.outputs\.([A-Za-z_][\w-]*)((?:\.[A-Za-z_][\w-]*|\[\d+\])*)$/.exec(path.trim());
  if (plain === null) return "unread";
  if (!Object.hasOwn(outputs, plain[1]!)) return undefined;
  let here = outputs[plain[1]!]!.schema;
  for (const step of plain[2]!.match(/\.[A-Za-z_][\w-]*|\[\d+\]/g) ?? []) {
    if (here === undefined) return "unread";
    here = step.startsWith("[") ? itemsOf(here) : ((here["properties"] as Record<string, Schema> | undefined)?.[step.slice(1)]);
    if (here === undefined) return undefined;
  }
  return here ?? "unread";
}

/** Whether a workflow, mapped as `alias` says, can stand where `type` is asked for; each misfit in words. */
export function workflowFit(alias: Pick<AliasDoc, "inputs" | "output">, type: CallType, workflow: WorkflowSignature, fits: SchemaFits): WorkflowFit {
  const problems: WorkflowFit["problems"] = [];
  const takes = TAKES[type];
  const bound = alias.inputs ?? {};
  for (const [name, input] of Object.entries(bound)) {
    const slot = Object.hasOwn(workflow.inputs, name) ? workflow.inputs[name]! : undefined;
    const why = slot === undefined ? "the workflow has no such input" : misfit(input, slot.schema);
    if (why !== undefined) problems.push({ input: name, why });
  }
  for (const [name, slot] of Object.entries(workflow.inputs)) {
    if (!Object.hasOwn(bound, name) && slot.required === true && slot.schema?.["default"] === undefined) problems.push({ input: name, why: "it needs a value, and nothing gives it one" });
  }
  if (takes.text && !Object.values(bound).some((input) => "from" in input && input.from === "text")) {
    problems.push({ input: "", why: "no input gets the message, so what is asked would be lost" });
  }
  if (takes.files !== undefined && !Object.values(bound).some((input) => "from" in input && input.from === "files")) {
    problems.push({ input: "", why: `no input gets ${takes.files === "image" ? "the picture" : "the sound"}` });
  }

  const { medium: gives, many } = answerOfType(type);
  const names = Object.keys(workflow.outputs);
  const path = alias.output ?? readOutput(workflow, gives, many);
  if (path === undefined) problems.push({ output: "", why: names.length === 0 ? "the workflow gives nothing back" : `it gives back ${names.join(", ")}: say which is the answer` });
  else {
    const schema = schemaAt(path, workflow.outputs);
    if (schema === undefined) problems.push({ output: path, why: "the workflow gives no such thing back" });
    else if (schema !== "unread") {
      const medium = mediumOf(schema);
      const items = mediumOf(itemsOf(schema));
      if (many && items !== gives) {
        problems.push({ output: path, why: `it is no list, and the answer has to be a list of ${gives === "image" ? "pictures" : gives}` });
      } else if (!many && medium !== gives) {
        problems.push({ output: path, why: items === gives ? `it is a list; ${path}[0] is the first of it` : `it gives ${medium !== undefined ? MEDIUM_WORDS[medium] : `a ${String(schema["type"] ?? "value")}`}, and the answer has to be ${MEDIUM_WORDS[gives]}` });
      }
    }
  }
  return { ok: problems.length === 0, problems };

  function misfit(input: WorkflowInput, schema: Schema | undefined): string | undefined {
    if (schema === undefined) return undefined;
    if ("value" in input) {
      const answer = fits({ const: input.value, ...(typeof input.value === "string" ? { type: "string" } : {}) }, schema);
      return answer.ok ? undefined : `it can't be ${JSON.stringify(input.value)}: ${answer.reason ?? "it does not fit"}`;
    }
    if (input.from === "text") {
      if (!takes.text) return `${SIGNATURE_WORDS[type]}: there is no text to give it`;
      const answer = fits({ type: "string" }, schema);
      if (mediumOf(schema) === "image" || mediumOf(schema) === "sound") return `it takes ${MEDIUM_WORDS[mediumOf(schema)!]}, not text`;
      return answer.ok ? undefined : `it does not take just any text: ${answer.reason ?? "it does not fit"}`;
    }
    const wanted = mediumOf(itemsOf(schema) ?? schema);
    if (wanted === undefined) return "it does not take a file";
    return takes.files !== undefined && wanted !== takes.files && wanted !== "text" ? `it takes ${MEDIUM_WORDS[wanted]}, not ${MEDIUM_WORDS[takes.files]}` : undefined;
  }
}
