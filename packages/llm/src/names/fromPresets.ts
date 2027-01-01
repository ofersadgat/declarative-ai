/**
 * The old `models.presets` block said as aliases and families. A preset of one model is an alias; one with
 * candidates is a family that keeps the preset's name, so a frozen workflow's `configRef` still finds it.
 */
import { candidatesOf, presetModelOf, shortModelName } from "../presets.js";
import { restartAliases } from "./parse.js";
import type { AliasDoc, CallSet, Condition, FamilyDoc, FamilyLine, NamesConfig } from "./types.js";

function firstAvailable(answers: readonly string[]): FamilyLine[] {
  return answers.map((then, i) => (i === answers.length - 1 ? { then } : { when: { canAnswer: then }, then }));
}

/** Last first, each against all before it: so among equals the earliest answers, as it did. */
function mostLeft(answers: readonly string[]): FamilyLine[] {
  const lines = answers.map((then, i): FamilyLine => {
    const before = answers.slice(0, i);
    const when: Condition = { left: then, moreThan: before.length === 1 ? before[0]! : before };
    return i === 0 ? { then } : { when, then };
  });
  return lines.reverse();
}

/** What one settings layer says the old way. */
export interface OldNames {
  presets?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Settings for a call that names nothing, and its model. */
  defaults?: Readonly<Record<string, unknown>>;
  /** Models that answered a call that names nothing before anything else did, first to last. */
  first?: readonly string[];
  /** Names that mean something else now: routes, agents. `local/qwen` would ask a preset called `local`. */
  reserved?: readonly string[];
}

/** What a preset is called now: a route's name can't be an alias's. */
export const movedName = (name: string, reserved: readonly string[] = []): string => (reserved.includes(name) ? `${name}_model` : name);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (block: object | undefined, name: string): boolean => block !== undefined && Object.hasOwn(block, name);
const some = (set: object): boolean => Object.keys(set).length > 0;

function merged(under: CallSet, over: CallSet): CallSet {
  const out: CallSet = { ...under };
  for (const [key, value] of Object.entries(over)) out[key] = isObject(out[key]) && isObject(value) ? merged(out[key], value) : value;
  return out;
}

const takesOut = (value: unknown): boolean => value === null || (isObject(value) && Object.values(value).some(takesOut));

/** With every `null` gone, and what a `null` left empty. */
const settled = (set: CallSet): CallSet =>
  Object.fromEntries(Object.entries(set).flatMap(([key, value]) => (value === null ? [] : [[key, isObject(value) ? settled(value as CallSet) : value]]))) as CallSet;

/** One layer's names over those under it, as settings layers are laid: a family's lines replace. */
export function namesOver(under: NamesConfig, over: NamesConfig): Required<NamesConfig> {
  const laid = restartAliases({ models: merged(under as CallSet, over as CallSet) }, { models: over }) as { models: NamesConfig };
  return { aliases: laid.models.aliases ?? {}, families: laid.models.families ?? {} };
}

/**
 * One settings layer's old block said as names, for the move that rewrites its file: the layer's own names
 * with the new ones among them. `under` is what the layers below it come to, already moved.
 *
 * A name keeps the kind it has below, since an alias and a family can't share one. Settings stated with no
 * model go over whatever answers to that name below. A `null` takes out what is set below.
 */
export function movedNames({ reserved = [], ...said }: OldNames, own: NamesConfig = {}, under: NamesConfig = {}): Required<NamesConfig> {
  const old: OldNames = { ...said, presets: Object.fromEntries(Object.entries(said.presets ?? {}).map(([name, preset]) => [movedName(name, reserved), preset])) };
  const aliases: Record<string, AliasDoc> = { ...own.aliases };
  const families: Record<string, FamilyDoc> = { ...own.families };
  const now = (): Required<NamesConfig> => namesOver(under, { aliases, families });
  const taken = (name: string): boolean => has(now().aliases, name) || has(now().families, name) || has(old.presets, name);
  const free = (stem: string): string => {
    let name = stem;
    for (let n = 2; taken(name); n++) name = `${stem}_${n}`;
    return name;
  };
  /** The alias that says this: one there is already, or a new one. With nothing set, the model itself. */
  const aliasFor = (name: string, from: string, stated: CallSet): string => {
    const set = settled(stated);
    if (!some(set)) return from;
    const stem = `${name}_${shortModelName(from).replace(/[^A-Za-z0-9]+/g, "_")}`;
    const said = JSON.stringify({ from, set });
    const there = Object.entries(now().aliases).find(([one, doc]) => one.startsWith(stem) && JSON.stringify({ from: doc.from, set: doc.set }) === said);
    if (there !== undefined) return there[0];
    const alias = free(stem);
    aliases[alias] = { from, set };
    return alias;
  };
  const settingsOf = (name: string): CallSet => {
    const { aliases: known, families: chosen } = now();
    if (has(known, name)) return known[name]!.set ?? {};
    const answer = firstThen(chosen[name]?.lines ?? []);
    return answer !== undefined && has(known, answer) ? (known[answer]!.set ?? {}) : {};
  };
  const overWhatAnswers = (name: string, set: CallSet): void => {
    if (!some(set)) return;
    const { aliases: known, families: chosen } = now();
    const lay = (alias: string): void => {
      // Taking a setting out can't be said over the alias below: it is stated whole.
      const whole = takesOut(set) ? known[alias] : undefined;
      aliases[alias] = (whole === undefined ? { ...aliases[alias], set: merged(aliases[alias]?.set ?? {}, set) } : { from: whole.from, set: settled(merged(whole.set ?? {}, set)) }) as AliasDoc;
    };
    if (has(known, name)) return lay(name);
    const family = chosen[name];
    if (family === undefined) return void (aliases[name] = { from: { type: "text" }, set: settled(set) });
    const laid = new Map<string, string>();
    const over = (then: string): string => {
      const before = laid.get(then);
      if (before !== undefined) return before;
      const next = has(known, then) ? then : aliasFor(name, then, set);
      if (next === then) lay(then);
      laid.set(then, next);
      return next;
    };
    const through = (lines: readonly FamilyLine[]): FamilyLine[] => lines.map((line) => ({ ...line, then: typeof line.then === "string" ? over(line.then) : through(line.then) }));
    const lines = through(family.lines);
    if (JSON.stringify(lines) !== JSON.stringify(family.lines)) families[name] = { ...family, lines };
  };

  for (const [name, preset] of Object.entries(old.presets ?? {})) {
    if (has(own.aliases, name) || has(own.families, name)) continue;
    const { model: _model, ...rest } = preset;
    const model = presetModelOf(preset);
    if (model === undefined) {
      if (some(rest)) overWhatAnswers(name, rest);
      else if (!has(now().aliases, name) && !has(now().families, name)) aliases[name] = { from: { type: "text" } };
      continue;
    }
    const set = settled(merged(settingsOf(name), rest));
    const below = now();
    if (typeof model === "string") {
      if (has(below.families, name)) families[name] = { type: "text", lines: [{ then: aliasFor(name, model, set) }] };
      else aliases[name] = { from: model, ...(some(set) ? { set } : {}) };
      continue;
    }
    const answers = [...new Set(candidatesOf(model))].map((id) => aliasFor(name, id, set));
    const family: FamilyDoc = { type: "text", lines: model.choose === "most-left" ? mostLeft(answers) : firstAvailable(answers) };
    if (!has(below.aliases, name)) families[name] = family;
    else {
      const chosen = free(`${name}_models`);
      families[chosen] = family;
      aliases[name] = { from: chosen };
    }
  }

  const { model: named, ...knobs } = old.defaults ?? {};
  const model = typeof named === "string" && has(said.presets, named) ? movedName(named, reserved) : named;
  if (typeof model === "string" && model !== "") {
    const everyday = has(now().families, EVERYDAY) ? free(`${EVERYDAY}_model`) : EVERYDAY;
    const set = merged(now().aliases[everyday]?.set ?? {}, knobs);
    aliases[everyday] = { from: model, ...(some(set) ? { set } : {}) };
    if (!has(own.families, "text")) families["text"] = { type: "text", lines: [{ then: everyday }] };
  } else {
    const first = old.first ?? [];
    const lines = now().families["text"]?.lines ?? [];
    // A model named as the default beat these, and still does.
    if (first.length > 0 && !has(own.families, "text") && firstThen(lines) !== EVERYDAY) {
      families["text"] = { type: "text", lines: lines.length === 0 ? firstAvailable(first) : [...first.map((then): FamilyLine => ({ when: { canAnswer: then }, then })), ...lines] };
    }
    overWhatAnswers(has(now().families, "text") ? "text" : EVERYDAY, knobs);
  }
  return { aliases, families };
}

const EVERYDAY = "everyday";

function firstThen(lines: readonly FamilyLine[]): string | undefined {
  const then = lines[0]?.then;
  return then === undefined || typeof then === "string" ? then : firstThen(then);
}
