/**
 * The old `models.presets` block said as aliases and families. A preset of one model is an alias; one with
 * candidates is a family that keeps the preset's name, so a frozen workflow's `configRef` still finds it.
 */
import { candidatesOf, presetModelOf, shortModelName } from "../presets.js";
import type { AliasDoc, Condition, FamilyDoc, FamilyLine, NamesConfig } from "./types.js";

/** What is already called something in `has` is left as it is: a name given the new way wins. */
export function presetsAsNames(presets: Readonly<Record<string, Record<string, unknown>>>, has: NamesConfig = {}): Required<NamesConfig> {
  const aliases: Record<string, AliasDoc> = { ...has.aliases };
  const families: Record<string, FamilyDoc> = { ...has.families };
  const taken = (name: string): boolean => Object.hasOwn(aliases, name) || Object.hasOwn(families, name) || Object.hasOwn(presets, name);
  for (const [name, preset] of Object.entries(presets)) {
    if (Object.hasOwn(has.aliases ?? {}, name) || Object.hasOwn(has.families ?? {}, name)) continue;
    const { model: _model, ...rest } = preset;
    const set = Object.keys(rest).length > 0 ? { set: rest } : {};
    const model = presetModelOf(preset);
    if (model === undefined || typeof model === "string") {
      aliases[name] = { from: model ?? { type: "text" }, ...set };
      continue;
    }
    // One set of settings was shared by every candidate: each gets an alias that holds them.
    const answers = candidatesOf(model).map((id) => {
      if (Object.keys(rest).length === 0) return id;
      const stem = `${name}_${shortModelName(id).replace(/[^A-Za-z0-9]+/g, "_")}`;
      let alias = stem;
      for (let n = 2; taken(alias); n++) alias = `${stem}_${n}`;
      aliases[alias] = { from: id, ...set };
      return alias;
    });
    families[name] = { type: "text", lines: model.choose === "most-left" ? mostLeft(answers) : firstAvailable(answers) };
  }
  return { aliases, families };
}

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
