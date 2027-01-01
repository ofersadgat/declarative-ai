/** `models.aliases` and `models.families`, read strictly: a misspelt field is an alias that quietly does nothing. */
import { nameRefusal } from "./split.js";
import { CALL_TYPES, type AliasDoc, type AliasFrom, type CallType, type Condition, type FamilyDoc, type FamilyLine, type InputDefault, type NamesConfig, type WorkflowInput } from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function record(value: unknown, at: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${at} must be an object`);
  return value;
}

function only(value: Record<string, unknown>, fields: readonly string[], at: string): void {
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new Error(`${at}.${key} is not a field (${fields.join(", ")})`);
}

function text(value: unknown, at: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${at} must be a name`);
  return value;
}

function number(value: unknown, at: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`${at} must be a number, 0 or more`);
  return value;
}

function oneOf<T extends string>(value: unknown, all: readonly T[], at: string): T {
  if (!all.includes(value as T)) throw new Error(`${at} must be one of ${all.join(", ")}`);
  return value as T;
}

const typeOf = (value: unknown, at: string): CallType => oneOf(value, CALL_TYPES, at);

function parseFrom(value: unknown, at: string): AliasFrom {
  if (!isRecord(value)) return text(value, at);
  only(value, ["type", "workflow"], at);
  if ((value["type"] === undefined) === (value["workflow"] === undefined)) throw new Error(`${at} must be a name, { "type": … } or { "workflow": … }`);
  return value["type"] !== undefined ? { type: typeOf(value["type"], `${at}.type`) } : { workflow: text(value["workflow"], `${at}.workflow`) };
}

function parseInput(value: unknown, at: string): WorkflowInput {
  const input = record(value, at);
  only(input, "value" in input ? ["value"] : ["from", "default"], at);
  if (("from" in input) === ("value" in input)) throw new Error(`${at} must be { "from": "text" | "files" } or { "value": … }`);
  return "from" in input ? { from: oneOf(input["from"], ["text", "files"], `${at}.from`), ...parseDefault(input, at) } : { value: input["value"] };
}

function parseDefault(input: Record<string, unknown>, at: string): { default?: InputDefault } {
  const value = input["default"];
  if (value === undefined) return {};
  if (isRecord(value) && "$expr" in value) {
    only(value, ["$expr"], `${at}.default`);
    return { default: { $expr: text(value["$expr"], `${at}.default.$expr`) } };
  }
  return { default: value as InputDefault };
}

/** The one input of an alias that is no workflow's: `{ "picture": { "default": … } }`. */
function parsePicture(value: unknown, at: string): Record<string, WorkflowInput> {
  const inputs = record(value, at);
  only(inputs, ["picture"], at);
  if (inputs["picture"] === undefined) return {};
  const here = `${at}.picture`;
  const input = parseInput({ from: "files", ...record(inputs["picture"], here) }, here);
  if (!("from" in input) || input.from !== "files" || input.default === undefined) throw new Error(`${here} must say its "default": what is sent with a message is used without saying so`);
  return { picture: input };
}

export function parseAlias(value: unknown, at: string): AliasDoc {
  const doc = record(value, at);
  const from = parseFrom(doc["from"], `${at}.from`);
  const workflow = typeof from === "object" && "workflow" in from;
  only(doc, workflow ? ["from", "set", "type", "inputs", "output"] : ["from", "set", "inputs"], at);
  const alias: AliasDoc = { from };
  if (doc["set"] !== undefined) {
    const set = record(doc["set"], `${at}.set`);
    for (const key of ["model", "configRef"]) if (key in set) throw new Error(`${at}.set.${key} is not a setting: what an alias starts from is its 'from'`);
    for (const key of ["system", "prompt", "permissions"]) if (key in set && typeof set[key] !== "string") throw new Error(`${at}.set.${key} must be text`);
    alias.set = set;
  }
  if (workflow) {
    alias.type = typeOf(doc["type"], `${at}.type`);
    if (doc["inputs"] !== undefined) alias.inputs = Object.fromEntries(Object.entries(record(doc["inputs"], `${at}.inputs`)).map(([name, input]) => [name, parseInput(input, `${at}.inputs.${name}`)]));
    if (doc["output"] !== undefined) alias.output = text(doc["output"], `${at}.output`);
  } else if (doc["inputs"] !== undefined) alias.inputs = parsePicture(doc["inputs"], `${at}.inputs`);
  return alias;
}

/** The field that says which condition it is, and the fields beside it. */
const CONDITIONS: Readonly<Record<string, readonly string[]>> = {
  tokens: [],
  attached: [],
  megapixels: [],
  left: ["under", "over", "moreThan"],
  gpu: [],
  online: [],
  askedBy: ["name"],
  failed: [],
  canAnswer: [],
  cannotAnswer: [],
  all: [],
};

export function parseCondition(value: unknown, at: string): Condition {
  const when = record(value, at);
  const kinds = Object.keys(CONDITIONS).filter((key) => key in when);
  const kind = kinds[0];
  if (kind === undefined || kinds.length > 1) throw new Error(`${at} must say one of ${Object.keys(CONDITIONS).join(", ")}; several things go in 'all'`);
  only(when, [kind, ...CONDITIONS[kind]!], at);
  const it = when[kind];
  const here = `${at}.${kind}`;
  switch (kind) {
    case "tokens": {
      const range = record(it, here);
      only(range, ["over"], here);
      return { tokens: { over: number(range["over"], `${here}.over`) } };
    }
    case "megapixels": {
      const range = record(it, here);
      only(range, ["under"], here);
      return { megapixels: { under: number(range["under"], `${here}.under`) } };
    }
    case "attached":
      return { attached: oneOf(it, ["picture", "sound", "file"], here) };
    case "gpu":
      return { gpu: oneOf(it, ["free", "busy"], here) };
    case "online":
      if (typeof it !== "boolean") throw new Error(`${here} must be true or false`);
      return { online: it };
    case "failed":
      if (it !== true) throw new Error(`${here} must be true`);
      return { failed: true };
    case "askedBy":
      return { askedBy: oneOf(it, ["person", "agent", "workflow"], here), ...(when["name"] !== undefined ? { name: text(when["name"], `${at}.name`) } : {}) };
    case "canAnswer":
      return { canAnswer: text(it, here) };
    case "cannotAnswer":
      return { cannotAnswer: text(it, here) };
    case "left": {
      const left = text(it, here);
      const said = (["under", "over", "moreThan"] as const).filter((key) => when[key] !== undefined);
      if (said.length !== 1) throw new Error(`${at} must say one of under, over, moreThan`);
      if (said[0] === "under") return { left, under: number(when["under"], `${at}.under`) };
      if (said[0] === "over") return { left, over: number(when["over"], `${at}.over`) };
      const than = when["moreThan"];
      if (!Array.isArray(than)) return { left, moreThan: text(than, `${at}.moreThan`) };
      if (than.length === 0) throw new Error(`${at}.moreThan must name something`);
      return { left, moreThan: than.map((one, i) => text(one, `${at}.moreThan[${i}]`)) };
    }
    default: {
      if (!Array.isArray(it) || it.length === 0) throw new Error(`${here} must be a list of conditions`);
      return { all: it.map((one, i) => parseCondition(one, `${here}[${i}]`)) };
    }
  }
}

function parseLines(value: unknown, at: string): FamilyLine[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${at} must be a list of lines, the last with no 'when'`);
  return value.map((entry, i) => {
    const here = `${at}[${i}]`;
    const line = record(entry, here);
    only(line, ["when", "then"], here);
    const last = i === value.length - 1;
    if (last && line["when"] !== undefined) throw new Error(`${here} is the last line, so it must have no 'when': it answers when nothing above it does`);
    if (!last && line["when"] === undefined) throw new Error(`${here} has no 'when', so the lines under it would never be read`);
    const then = Array.isArray(line["then"]) ? parseLines(line["then"], `${here}.then`) : text(line["then"], `${here}.then`);
    return { ...(line["when"] !== undefined ? { when: parseCondition(line["when"], `${here}.when`) } : {}), then };
  });
}

export function parseFamily(value: unknown, at: string): FamilyDoc {
  const doc = record(value, at);
  only(doc, ["type", "lines"], at);
  return { type: typeOf(doc["type"], `${at}.type`), lines: parseLines(doc["lines"], `${at}.lines`) };
}

/** Every string a family's lines lead to. */
export const thensOf = (lines: readonly FamilyLine[]): string[] => lines.flatMap((line) => (typeof line.then === "string" ? [line.then] : thensOf(line.then)));

/** Every string a condition asks about. */
export function asksAbout(when: Condition | undefined): string[] {
  if (when === undefined) return [];
  if ("all" in when) return when.all.flatMap(asksAbout);
  if ("left" in when) return [when.left, ...("moreThan" in when ? [when.moreThan].flat() : [])];
  if ("canAnswer" in when) return [when.canAnswer];
  return "cannotAnswer" in when ? [when.cannotAnswer] : [];
}

const asksOf = (lines: readonly FamilyLine[]): string[] => lines.flatMap((line) => [...asksAbout(line.when), ...(typeof line.then === "string" ? [] : asksOf(line.then))]);

/** Refuse an alias or family that comes back to itself, naming the way round. */
function refuseCircles(config: NamesConfig, where: string): void {
  const has = (name: string): boolean => Object.hasOwn(config.aliases ?? {}, name) || Object.hasOwn(config.families ?? {}, name);
  const leads = (name: string): string[] => {
    const alias = Object.hasOwn(config.aliases ?? {}, name) ? config.aliases![name] : undefined;
    const lines = config.families?.[name]?.lines ?? [];
    const to = alias !== undefined ? (typeof alias.from === "string" ? [alias.from] : []) : [...thensOf(lines), ...asksOf(lines)];
    // What follows a word that is no name here may be a model on that route: `coder` may ask `local/coder`. A
    // circle behind one is refused when it is read (`resolveNames`), where the routes are known.
    return to.map((stack) => stack.split("/")).flatMap((words) => (has(words[0]!) ? words.filter(has) : []));
  };
  const done = new Set<string>();
  const visit = (name: string, way: readonly string[]): void => {
    if (way.includes(name)) throw new Error(`${where}: ${[...way.slice(way.indexOf(name)), name].join(" → ")} comes back to itself`);
    if (done.has(name)) return;
    for (const next of leads(name)) visit(next, [...way, name]);
    done.add(name);
  };
  for (const name of [...Object.keys(config.aliases ?? {}), ...Object.keys(config.families ?? {})]) visit(name, []);
}

/** Both blocks of a merged `models` document. Throws naming the field. */
export function parseNames(raw: { aliases?: unknown; families?: unknown }, where = "config.models"): NamesConfig {
  const config: NamesConfig = {};
  const block = <T>(value: unknown, at: string, parse: (one: unknown, at: string) => T): Record<string, T> =>
    Object.fromEntries(
      Object.entries(record(value, at)).map(([name, one]) => {
        const refused = nameRefusal(name);
        if (refused !== undefined) throw new Error(`${at}.${name}: ${refused}`);
        return [name, parse(one, `${at}.${name}`)];
      }),
    );
  if (raw.aliases !== undefined) config.aliases = block(raw.aliases, `${where}.aliases`, parseAlias);
  if (raw.families !== undefined) config.families = block(raw.families, `${where}.families`, parseFamily);
  const both = Object.keys(config.families ?? {}).find((name) => Object.hasOwn(config.aliases ?? {}, name));
  if (both !== undefined) throw new Error(`${where}.families.${both}: '${both}' is already an alias`);
  refuseCircles(config, where);
  return config;
}

/**
 * `merged` is settings layers laid key by key, the last of them `over`. An alias whose `from` that layer states
 * is that layer's whole: what was set for another start may mean nothing for this one.
 */
export function restartAliases(merged: unknown, over: unknown): unknown {
  const aliasesIn = (doc: unknown): Record<string, unknown> | undefined => {
    const models = isRecord(doc) ? doc["models"] : undefined;
    const aliases = isRecord(models) ? models["aliases"] : undefined;
    return isRecord(aliases) ? aliases : undefined;
  };
  const restarted = Object.entries(aliasesIn(over) ?? {}).filter(([, alias]) => isRecord(alias) && alias["from"] !== undefined && alias["from"] !== null);
  const aliases = aliasesIn(merged);
  if (restarted.length === 0 || aliases === undefined) return merged;
  const doc = merged as { models: Record<string, unknown> };
  return { ...doc, models: { ...doc.models, aliases: { ...aliases, ...Object.fromEntries(restarted) } } };
}
