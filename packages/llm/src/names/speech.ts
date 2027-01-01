/**
 * Speech by name. `models.speech` holds served speech models by name, each asked for as a model is:
 * `speech/kokoro-82m`. What a voice, a language or a speed is set to is an alias's, so two voices of one
 * model are two aliases over one server; who takes dictation and who reads aloud are the families
 * `transcribe` and `speak`. Pure: what starts the servers is `createSpeechRouter` (`../engines`).
 */
import type { ModelAvailability } from "../presets.js";
import type { SpeechConfig, SpeechRoute, SpeechTask } from "../engines/speechTypes.js";
import { namesOver } from "./fromPresets.js";
import { everyModel, resolveNames, type Facts } from "./resolve.js";
import { SPEECH_ROUTE, type AliasDoc, type CallSet, type FamilyDoc, type Names, type NamesConfig } from "./types.js";

export const SPEECH_TASKS: readonly SpeechTask[] = Object.freeze(["transcribe", "speak"]);
/** What the alias that first does each is called. */
export const SPEECH_ALIASES: Readonly<Record<SpeechTask, string>> = Object.freeze({ transcribe: "dictation", speak: "narrator" });

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (block: object | undefined, name: string): boolean => block !== undefined && Object.hasOwn(block, name);

/** What a speech model does: whisper.cpp only listens; an audio.cpp server is started for one of the two. */
export function speechTaskOf(route: SpeechRoute): SpeechTask {
  if (route.kind === "whisper") return "transcribe";
  const models = route.serve.config?.["models"];
  const task = Array.isArray(models) && isObject(models[0]) ? models[0]["task"] : undefined;
  return task === "asr" ? "transcribe" : "speak";
}

/** The name in `speech/<name>`, or nothing when `model` is no speech model. */
export const speechNameIn = (model: string): string | undefined => (model.startsWith(`${SPEECH_ROUTE}/`) ? model.slice(SPEECH_ROUTE.length + 1) : undefined);

const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
const QUANT = /(^|-)(?:i?q\d\w*|f16|f32|orig)$/;

/**
 * What a speech model is called here: the name it is served under already, else one made from its catalog entry
 * (`audiocpp:Kokoro-82M-GGUF:q8_0` → `kokoro-82m`) or its file. Its precision is said only where the shorter
 * name is another's.
 */
export function speechNameFor(model: { entry?: string | undefined; model: string }, speech: SpeechConfig = {}): string {
  const same = (route: SpeechRoute | undefined): boolean => route !== undefined && (model.entry !== undefined ? route.entry === model.entry : route.model === model.model);
  const there = Object.keys(speech).find((name) => same(speech[name]));
  if (there !== undefined) return there;
  const [kind, pack = "", variant = ""] = (model.entry ?? "").split(":");
  const file = model.model.split(/[\\/]/).pop()!.replace(/\.[A-Za-z0-9]+$/, "");
  const full = plain(model.entry === undefined ? file : kind === "whisper" ? `whisper-${pack}` : [pack.replace(/-GGUF$/i, ""), variant].filter((part) => part !== "").join("-")) || "speech-model";
  const short = plain(full.replace(QUANT, "")) || full;
  const free = [short, full].find((name) => !has(speech, name));
  if (free !== undefined) return free;
  let n = 2;
  while (has(speech, `${full}-${n}`)) n++;
  return `${full}-${n}`;
}

/** The names a call may go by, with the speech models among them and what each does. */
export function withSpeech(names: Names, speech: SpeechConfig | undefined): Names {
  const { typeOf } = names;
  return {
    ...names,
    routes: [...new Set([...(names.routes ?? []), SPEECH_ROUTE])],
    typeOf: (model, wanted) => {
      const name = speechNameIn(model);
      if (name === undefined) return typeOf?.(model, wanted);
      const route = has(speech, name) ? speech![name] : undefined;
      return route === undefined ? undefined : speechTaskOf(route);
    },
  };
}

/**
 * Whether a speech model can answer here, or nothing when `model` is not one. `missing` says what of a route is
 * gone from this machine, where the caller can look.
 */
export function speechAnswers(model: string, speech: SpeechConfig | undefined, missing?: (route: SpeechRoute) => string | undefined): ModelAvailability | undefined {
  const name = speechNameIn(model);
  if (name === undefined) return undefined;
  const route = has(speech, name) ? speech![name] : undefined;
  if (route === undefined) return { available: false, why: `no speech model is called '${name}' here` };
  const gone = missing?.(route);
  return gone === undefined ? { available: true, route: SPEECH_ROUTE } : { available: false, why: gone };
}

/** Every speech model dictation, or reading aloud, may come to, and how many lines say which. */
export function speechUsed(task: SpeechTask, names: Names): { models: string[]; lines: number } {
  const family = has(names.families, task) ? names.families![task]! : undefined;
  if (family === undefined) return { models: [], lines: 0 };
  const every = everyModel(task, names);
  return { models: "refused" in every ? [] : every.models.flatMap((model) => speechNameIn(model) ?? []), lines: family.lines.length };
}

/** The aliases that start from a speech model by its name. */
export const speechAliases = (name: string, names: Pick<Names, "aliases">): string[] =>
  Object.entries(names.aliases ?? {}).flatMap(([alias, doc]) => (doc.from === `${SPEECH_ROUTE}/${name}` ? [alias] : []));

/** What is written to put a model on a task: each alias and family as it is now to be, whole. */
export interface SpeechWrite {
  aliases?: Record<string, AliasDoc>;
  families?: Record<string, FamilyDoc>;
}

const free = (stem: string, taken: (name: string) => boolean): string => {
  let name = stem;
  for (let n = 2; taken(name); n++) name = `${stem}_${n}`;
  return name;
};

/**
 * Put the speech model `name` on `task`: the family's last line comes to an alias of it, the lines above stay.
 * An alias of this model is used again; one of another model is left as it is, with its own voice and speed.
 * A `voice` said for the alias that answers already changes that alias.
 */
export function speechOn(task: SpeechTask, name: string, names: Names, voice?: string): SpeechWrite {
  const from = `${SPEECH_ROUTE}/${name}`;
  const aliases = names.aliases ?? {};
  const family = has(names.families, task) ? names.families![task]! : undefined;
  const last = family?.lines[family.lines.length - 1]?.then;
  const mine = speechAliases(name, names);
  const now = typeof last === "string" && mine.includes(last) ? last : undefined;
  const voiceOf = (alias: string): unknown => aliases[alias]!.set?.["voice"];
  const write: SpeechWrite = {};
  let then = now ?? mine.find((alias) => voice === undefined || voiceOf(alias) === voice);
  if (then === undefined) {
    const taken = (one: string): boolean => has(aliases, one) || has(names.families, one) || [names.agents, names.shorts].some((block) => has(block, one)) || [names.routes, names.workflows, names.permissionSets].some((all) => all?.includes(one) === true);
    const stem = SPEECH_ALIASES[task];
    then = taken(stem) ? free(`${stem}_${name.replace(/[^A-Za-z0-9]+/g, "_")}`, taken) : stem;
    write.aliases = { [then]: { from, ...(voice !== undefined ? { set: { voice } } : {}) } };
  } else if (voice !== undefined && voiceOf(then) !== voice) {
    write.aliases = { [then]: { ...aliases[then]!, set: { ...aliases[then]!.set, voice } } };
  }
  if (last !== then) write.families = { [task]: { type: task, lines: [...(family?.lines.slice(0, -1) ?? []), { then }] } };
  return write;
}

/** One settings layer's speech the old way: one server for each task, with its voice. */
export type OldSpeech = Partial<Record<SpeechTask, unknown>>;

/** Whether a layer still says its speech by task. */
export const saysOldSpeech = (speech: unknown): speech is Record<string, unknown> => isObject(speech) && SPEECH_TASKS.some((task) => Object.hasOwn(speech, task));

/**
 * One settings layer's `speech.transcribe` and `speech.speak` said as names: the server under the model's name,
 * an alias of it that says its voice, and the task's family coming to that. The layer's own names come back with
 * them among them. `under` is what the layers below come to. What is no route is left out.
 */
export function movedSpeech(speech: Record<string, unknown>, own: NamesConfig = {}, under: NamesConfig = {}, reserved: readonly string[] = []): Required<NamesConfig> & { speech: Record<string, SpeechRoute> } {
  const kept = Object.fromEntries(Object.entries(speech).filter(([name]) => !(SPEECH_TASKS as readonly string[]).includes(name))) as Record<string, SpeechRoute>;
  let aliases: Record<string, AliasDoc> = { ...own.aliases };
  let families: Record<string, FamilyDoc> = { ...own.families };
  for (const task of SPEECH_TASKS) {
    const old = speech[task];
    if (!isObject(old) || typeof old["model"] !== "string" || !isObject(old["serve"])) continue;
    const route = old as unknown as SpeechRoute;
    const { voice } = route;
    const name = speechNameFor(route, kept);
    kept[name] = route;
    // A family of the layer's own says already who does it.
    if (has(own.families, task)) continue;
    const now = namesOver(under, { aliases, families });
    // What the layers below say of the task is not added to: this one answered by itself.
    const { [task]: _below, ...others } = now.families;
    const write = speechOn(task, name, { ...now, families: others, routes: [...reserved, SPEECH_ROUTE] }, typeof voice === "string" && voice !== "" ? voice : undefined);
    aliases = { ...aliases, ...write.aliases };
    families = { ...families, ...write.families };
  }
  return { aliases, families, speech: kept };
}

/** What a dictation or a reading comes to: the speech model to ask (`route`) and how, or why it can't be. */
export type SpeechCall = { options: ReturnType<typeof speechOptions> & { route: string } } | { refused: string; unset?: true };

/**
 * What answers a speech call: `model` by name, else what the task's family comes to now, with what its aliases
 * set under the call's `own`. `text` is what is to be read, so a line may go by how much there is. `unset`:
 * nothing does this task here.
 */
export function speechCall(task: SpeechTask, ask: { model?: string | undefined; own?: CallSet; text?: string }, names: Names, facts: Facts = {}): SpeechCall {
  const model = ask.model === "" ? undefined : ask.model;
  if (model === undefined && !has(names.families, task)) return { refused: `there is no family called '${task}'`, unset: true };
  const out = resolveNames(model, names, { type: task, facts: { ...facts, ...(ask.text !== undefined ? { tokens: Math.ceil(ask.text.length / 4) } : {}) } });
  if ("refused" in out) return { refused: out.refused };
  const route = out.model === undefined ? undefined : speechNameIn(out.model);
  if (route === undefined) return { refused: `'${out.workflow?.name ?? out.model ?? task}' is not a speech model here` };
  return { options: { ...speechOptions(out.set, ask.own), route } };
}

/** A call's own settings over what its names bring, as the speech router takes them. */
export function speechOptions(set: CallSet, own: CallSet = {}): { voice?: string; speed?: number; language?: string; prompt?: string } {
  const all = { ...set, ...Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined && value !== "")) };
  const text = (key: string): object => (typeof all[key] === "string" && all[key] !== "" ? { [key]: all[key] } : {});
  return { ...text("voice"), ...text("language"), ...text("prompt"), ...(typeof all["speed"] === "number" ? { speed: all["speed"] } : {}) };
}
