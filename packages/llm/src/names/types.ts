/**
 * What `models.aliases` and `models.families` hold, and the kinds of name there are. See `./index.ts`.
 */

/** What a call takes in and gives back, by name. A family is for one; an alias comes to one. */
export const CALL_TYPES = ["text", "image", "image_edit", "transcribe", "speak", "upscale"] as const;
export type CallType = (typeof CALL_TYPES)[number];

/** Each type's signature, as a person reads it. */
export const SIGNATURE_WORDS: Readonly<Record<CallType, string>> = Object.freeze({
  text: "a conversation in, text out",
  image: "text in, an image out",
  image_edit: "text and an image in, an image out",
  transcribe: "sound in, text out",
  speak: "text in, sound out",
  upscale: "an image in, an image out",
});

/** Settings an alias lays over what it starts from: a call's knobs, and `system`, `prompt`, `permissions`, `tools`. */
export type CallSet = Record<string, unknown>;

/** What an alias starts from: a name (or several, `a/b`), any model of a type, or a workflow. */
export type AliasFrom = string | { type: CallType } | { workflow: string };

/** Where one of a workflow's inputs comes from: what the call was given, or always the same value. */
export type WorkflowInput = { from: "text" | "files" } | { value: unknown };

export interface AliasDoc {
  from: AliasFrom;
  /** Laid over the start, field by field. */
  set?: CallSet;
  /** Workflow only: the type it acts as. */
  type?: CallType;
  /** Workflow only: where each of its inputs comes from. */
  inputs?: Record<string, WorkflowInput>;
  /** Workflow only: which output is the answer, or an expression over them (`.outputs.pictures[0]`). */
  output?: string;
}

/** What goes with a message, for a line that asks. */
export type Attachment = "picture" | "sound" | "file";
export type Asker = "person" | "agent" | "workflow";

/**
 * When a line holds. Data, not an expression, so a page can draw it and say why it did or did not hold.
 * `left`, `moreThan`, `canAnswer` and `cannotAnswer` take anything a model field takes.
 */
export type Condition =
  | { tokens: { over: number } }
  | { attached: Attachment }
  | { megapixels: { under: number } }
  | { left: string; under: number }
  | { left: string; over: number }
  | { left: string; moreThan: string | string[] }
  | { gpu: "free" | "busy" }
  | { online: boolean }
  | { askedBy: Asker; name?: string }
  | { failed: true }
  | { canAnswer: string }
  | { cannotAnswer: string }
  | { all: Condition[] };

/** One line: when this, then that. The last of a list has no `when`. */
export interface FamilyLine {
  when?: Condition;
  then: string | FamilyLine[];
}

export interface FamilyDoc {
  type: CallType;
  lines: FamilyLine[];
}

/** Where an @ counts: at the start of a message only, or anywhere in it. */
export type MentionPlace = "start" | "anywhere";

export interface NamesConfig {
  aliases?: Record<string, AliasDoc>;
  families?: Record<string, FamilyDoc>;
}

/** An agent as a piece of a stack: what it sets, and the model it asks when nothing else names one. */
export interface AgentPiece {
  set: CallSet;
  model?: string;
}

/** Every name there is here. The host fills what it has; a list left out is empty. */
export interface Names extends NamesConfig {
  agents?: Readonly<Record<string, AgentPiece>>;
  permissionSets?: readonly string[];
  workflows?: readonly string[];
  /** Why a workflow named by its own id, as it is, can't stand where a type is asked for; nothing when it can. */
  workflowFits?: (workflow: string, type: CallType) => string | undefined;
  routes?: readonly string[];
  /** Models known here, with or without their route: `claude-cli/claude-opus-5-6`, `gpt-5.5`. */
  models?: readonly string[];
  /** Where an @ counts in a message: at its start only, when left out. */
  counts?: MentionPlace;
  /** Short names and the model each means here: `opus` → `claude-cli/opus`. */
  shorts?: Readonly<Record<string, string>>;
  /** What a model gives back, where the catalog says. */
  typeOf?: (model: string) => CallType | undefined;
}

/** The route a served speech model is asked through: `speech/<name>`. */
export const SPEECH_ROUTE = "speech";

export type Piece =
  | { kind: "alias" | "family" | "agent" | "permissions" | "workflow" | "route"; name: string }
  | { kind: "model"; name: string; id: string; route?: string };

export type NameKind = Piece["kind"];

export const KIND_WORDS: Readonly<Record<NameKind, string>> = Object.freeze({
  alias: "an alias",
  family: "a family",
  agent: "an agent",
  permissions: "a permission set",
  workflow: "a workflow",
  route: "a route",
  model: "a model",
});
