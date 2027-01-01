/**
 * What a name comes to: one model (or one workflow) and the settings over it, with where each came from.
 *
 * Pieces are laid left to right, each over the one before, field by field. A family is read on the way:
 * its first line that holds is laid in its place. Nothing here asks a machine anything; what it knows
 * comes in as {@link Facts}, and a fact left out is unknown, which never makes a line hold.
 */
import type { ModelAvailability } from "../presets.js";
import { splitInside, stackText } from "./split.js";
import { unsaid } from "./signature.js";
import { KIND_WORDS, SIGNATURE_WORDS, type AliasDoc, type Asker, type Attachment, type CallSet, type CallType, type Condition, type FamilyLine, type InputDefault, type Names, type Piece } from "./types.js";

/** What is known when a message goes. */
export interface Facts {
  /** Tokens going in. */
  tokens?: number;
  attached?: readonly Attachment[];
  /** The size of the picture asked for, or given. */
  megapixels?: number;
  gpu?: "free" | "busy";
  online?: boolean;
  askedBy?: { kind: Asker; name?: string };
  /** What was asked last in this conversation did not answer. */
  failed?: boolean;
  /** Allowance left (0–100) on the account a model would spend; `null` when nothing is known. */
  left?: (model: string) => number | null;
  /** Whether a model can answer here, and why not. */
  canAnswer?: (model: string) => ModelAvailability;
}

/** A line that was read and did not hold. */
export interface PassedLine {
  /** Which line, from 1: `[2, 1]` is the first line of the list inside the second. */
  line: number[];
  why: string;
  /** It asked about something nobody knows. */
  unknown?: true;
  /** It asked whether a model can answer, and the answer was no: part of why nothing did. */
  cannot?: true;
}

/** How one family chose. */
export interface Pick {
  family: string;
  line: number[];
  then: string;
  passed: PassedLine[];
}

export interface Resolved {
  /** The model, with its route when one was named. Absent when a workflow answers. */
  model?: string;
  workflow?: { name: string; alias?: string; doc?: AliasDoc };
  /** What a model starts from when no picture is sent, and the alias that says so. A workflow's is in its `doc`. */
  picture?: { default: InputDefault; from: string };
  type: CallType;
  set: CallSet;
  /** Which name set each field: `{ model: "opus_deep", system: "checker" }`. */
  from: Record<string, string>;
  picks: Pick[];
}

export type Resolution = Resolved | { refused: string; picks: Pick[] };

export interface ResolveOptions {
  /** What the call is for. Left out, whatever the name gives back is fine. */
  type?: CallType;
  facts?: Facts;
  /** What the stack is laid over: the conversation's own model. */
  over?: { model?: string };
  /**
   * Whose model is asked about before it is used: every one (as left out), only one a family's line chose, or
   * none, for a page that shows what a name sets.
   */
  check?: "all" | "chosen" | "none";
  /** Only what was written: a stack that names no model keeps none, and nothing of its type's family is under it. */
  bare?: boolean;
}

class Refused extends Error {}

interface State {
  id?: string;
  route?: string;
  /** The route was named by itself, so a model laid later stays on it. */
  routeStays?: boolean;
  workflow?: Resolved["workflow"];
  picture?: Resolved["picture"];
  /** The model an agent asks when nothing else names one. */
  fallback?: { model: string; from: string };
  type?: CallType;
  set: CallSet;
  from: Record<string, string>;
}

interface Walk {
  names: Names;
  facts: Facts;
  picks: Pick[];
  /** What is asked for here: a model that does several things is this one of them. */
  wanted?: CallType | undefined;
}

const empty = (): State => ({ set: {}, from: {} });
const lineWords = (line: readonly number[]): string => line.join(".");

/** One condition against the facts. */
export function conditionHolds(when: Condition, facts: Facts, names: Names = {}): { holds: boolean; why: string; unknown?: true } {
  return holds(when, { names, facts, picks: [] }, []);
}

type Held = { holds: boolean; why: string; unknown?: true; cannot?: true };
const said = (holds: boolean, why: string): Held => ({ holds, why });
const unknown = (what: string): Held => ({ holds: false, why: `${what} is not known`, unknown: true });

function holds(when: Condition, walk: Walk, way: readonly string[]): Held {
  const { facts } = walk;
  if ("all" in when) {
    const each = when.all.map((one) => holds(one, walk, way));
    return each.find((one) => !one.holds) ?? said(true, each.map((one) => one.why).join(", and "));
  }
  if ("tokens" in when) {
    if (facts.tokens === undefined) return unknown("how much goes in");
    return said(facts.tokens > when.tokens.over, `${facts.tokens} tokens go in, and the line is for over ${when.tokens.over}`);
  }
  if ("attached" in when) {
    if (facts.attached === undefined) return unknown("what is attached");
    const has = facts.attached.includes(when.attached);
    return said(has, `${has ? "a" : "no"} ${when.attached} is attached`);
  }
  if ("megapixels" in when) {
    if (facts.megapixels === undefined) return unknown("the picture's size");
    return said(facts.megapixels < when.megapixels.under, `the picture is ${facts.megapixels} megapixels, and the line is for under ${when.megapixels.under}`);
  }
  if ("gpu" in when) return facts.gpu === undefined ? unknown("whether the graphics card is busy") : said(facts.gpu === when.gpu, `the graphics card is ${facts.gpu}`);
  if ("online" in when) return facts.online === undefined ? unknown("whether this machine is online") : said(facts.online === when.online, `this machine is ${facts.online ? "online" : "offline"}`);
  if ("failed" in when) return facts.failed === undefined ? unknown("whether the last one answered") : said(facts.failed, facts.failed ? "the last one did not answer" : "nothing has failed");
  if ("askedBy" in when) {
    if (facts.askedBy === undefined) return unknown("who asked");
    const who = facts.askedBy;
    const match = who.kind === when.askedBy && (when.name === undefined || who.name === when.name);
    return said(match, `asked by ${who.kind === "person" ? "you" : `${who.kind === "agent" ? "an agent" : "a workflow"}${who.name !== undefined ? `, ${who.name}` : ""}`}`);
  }
  if ("canAnswer" in when || "cannotAnswer" in when) {
    const name = "canAnswer" in when ? when.canAnswer : when.cannotAnswer;
    const answer = canAnswer(name, walk, way);
    if (answer === undefined) return unknown(`whether ${name} can answer here`);
    if (answer.can) return said("canAnswer" in when, `${name} can answer here`);
    return { holds: "cannotAnswer" in when, why: `${name} can't answer here: ${answer.why}`, cannot: true };
  }
  if ("moreThan" in when) {
    const score = (name: string): number => scoreOf(name, walk, way);
    const mine = score(when.left);
    const others = [when.moreThan].flat().map((name) => ({ name, score: score(name) }));
    const beaten = others.find((other) => mine <= other.score);
    if (beaten === undefined) return said(true, `${when.left} has more left than ${others.map((other) => other.name).join(" and ")}`);
    if (mine === UNREAD && beaten.score === UNREAD) return unknown(`what ${when.left} and ${beaten.name} have left`);
    return said(false, `${when.left} has no more left than ${beaten.name}`);
  }
  const left = leftOf(when.left, walk, way);
  if (left === null) return unknown(`what ${when.left} has left`);
  const wanted = "under" in when ? `under ${when.under}%` : `over ${when.over}%`;
  return said("under" in when ? left < when.under : left > when.over, `${when.left} has ${Math.round(left)}% left, and the line is for ${wanted}`);
}

/** The model a name inside a condition comes to. Its own lines are read, but they are not this call's choice. */
function modelNamed(written: string, walk: Walk, way: readonly string[]): string | undefined {
  return modelOf(stackState(written, { ...walk, picks: [] }, way));
}

function leftOf(written: string, walk: Walk, way: readonly string[]): number | null {
  const model = modelNamed(written, walk, way);
  return model === undefined ? null : (walk.facts.left?.(model) ?? null);
}

function canAnswer(written: string, walk: Walk, way: readonly string[]): { can: true } | { can: false; why: string } | undefined {
  let model: string | undefined;
  try {
    model = modelNamed(written, walk, way);
  } catch (error) {
    if (error instanceof Refused) return { can: false, why: error.message };
    throw error;
  }
  if (model === undefined || walk.facts.canAnswer === undefined) return undefined;
  const answer = walk.facts.canAnswer(model);
  return answer.available ? { can: true } : { can: false, why: answer.why };
}

/** Nothing is known: better than an account known to be spent, and worse than any figure. */
const UNREAD = -1;
function scoreOf(written: string, walk: Walk, way: readonly string[]): number {
  if (canAnswer(written, walk, way)?.can === false) return -3;
  const left = leftOf(written, walk, way);
  return left === null ? UNREAD : left <= 0 ? -2 : left;
}

/** The line of a list that holds. */
function chooseLine(lines: readonly FamilyLine[], walk: Walk, way: readonly string[], at: readonly number[], passed: PassedLine[]): { line: number[]; then: string } {
  for (const [index, line] of lines.entries()) {
    const here = [...at, index + 1];
    if (line.when !== undefined) {
      const held = holds(line.when, walk, way);
      if (!held.holds) {
        passed.push({ line: here, why: held.why, ...(held.unknown ? { unknown: true } : {}), ...(held.cannot ? { cannot: true } : {}) });
        continue;
      }
    }
    return typeof line.then === "string" ? { line: here, then: line.then } : chooseLine(line.then, walk, way, here, passed);
  }
  throw new Refused("none of its lines held, and it has no last one");
}

function into(state: State, set: CallSet | undefined, name: string): void {
  for (const [key, value] of Object.entries(set ?? {})) {
    if (value === undefined) continue;
    state.set[key] = value;
    state.from[key] = name;
  }
}

/** Lay what `over` says on `state`. */
function layState(state: State, over: State): void {
  if (over.id !== undefined) {
    state.id = over.id;
    delete state.workflow;
    if (over.route !== undefined || state.routeStays !== true) {
      delete state.route;
      delete state.routeStays;
    }
  }
  if (over.workflow !== undefined) {
    state.workflow = over.workflow;
    for (const key of ["id", "route", "routeStays"] as const) delete state[key];
  }
  if (over.route !== undefined) {
    state.route = over.route;
    if (over.routeStays === true) state.routeStays = true;
    else delete state.routeStays;
  }
  if (over.picture !== undefined) state.picture = over.picture;
  if (over.fallback !== undefined) state.fallback = over.fallback;
  if (over.type !== undefined) state.type = over.type;
  Object.assign(state.set, over.set);
  Object.assign(state.from, over.from);
}

const givenBy = (state: State, wanted: CallType | undefined): CallType | undefined => state.type ?? unsaid(wanted, modelOf(state));

function pieceState(piece: Piece, walk: Walk, way: readonly string[]): State {
  const state = empty();
  const { names } = walk;
  switch (piece.kind) {
    case "model": {
      state.id = piece.id;
      if (piece.route !== undefined) state.route = piece.route;
      state.from["model"] = piece.name;
      const type = names.typeOf?.(piece.route === undefined ? piece.id : `${piece.route}/${piece.id}`, walk.wanted);
      if (type !== undefined) state.type = type;
      return state;
    }
    case "route":
      state.route = piece.name;
      state.routeStays = true;
      state.from["route"] = piece.name;
      return state;
    case "permissions":
      into(state, { permissions: piece.name }, piece.name);
      return state;
    case "workflow":
      state.workflow = { name: piece.name };
      state.from["model"] = piece.name;
      return state;
    case "agent": {
      const agent = names.agents![piece.name]!;
      into(state, agent.set, piece.name);
      if (agent.model !== undefined) state.fallback = { model: agent.model, from: piece.name };
      return state;
    }
    case "alias": {
      refuseCircle(piece.name, way);
      const doc = names.aliases![piece.name]!;
      if (typeof doc.from === "string") {
        layState(state, stackState(doc.from, walk, [...way, piece.name]));
      } else if ("type" in doc.from) {
        state.type = doc.from.type;
      } else {
        state.workflow = { name: doc.from.workflow, alias: piece.name, doc };
        if (doc.type !== undefined) state.type = doc.type;
      }
      // Through an alias, a model is the alias's: that is the name a person knows it by.
      for (const key of ["model", "route"]) if (state.from[key] !== undefined) state.from[key] = piece.name;
      if (state.workflow !== undefined) state.from["model"] = piece.name;
      into(state, doc.set, piece.name);
      const picture = state.workflow === undefined ? doc.inputs?.["picture"] : undefined;
      if (picture !== undefined && "from" in picture && picture.default !== undefined) state.picture = { default: picture.default, from: piece.name };
      return state;
    }
    case "family": {
      refuseCircle(piece.name, way);
      const doc = names.families![piece.name]!;
      const inside = [...way, piece.name];
      const passed: PassedLine[] = [];
      const { line, then } = chooseLine(doc.lines, walk, inside, [], passed);
      walk.picks.push({ family: piece.name, line, then, passed });
      const chosen = stackState(then, { ...walk, wanted: doc.type }, inside);
      const gives = givenBy(chosen, doc.type);
      if (gives !== undefined && gives !== doc.type) {
        throw new Refused(`line ${lineWords(line)} of '${piece.name}' is '${then}', which is ${SIGNATURE_WORDS[gives]}; the family is ${SIGNATURE_WORDS[doc.type]}`);
      }
      layState(state, chosen);
      state.type = doc.type;
      return state;
    }
  }
}

function refuseCircle(name: string, way: readonly string[]): void {
  if (way.includes(name)) throw new Refused(`${[...way.slice(way.indexOf(name)), name].join(" → ")} comes back to itself`);
}

function stackState(written: string | readonly Piece[], walk: Walk, way: readonly string[]): State {
  let pieces: readonly Piece[];
  if (typeof written === "string") {
    const split = splitInside(written, walk.names, way[way.length - 1]);
    if ("unknown" in split) throw new Refused(notFound(split.unknown, split.near, written));
    pieces = split.pieces;
  } else pieces = written;
  const state = empty();
  for (const piece of pieces) layState(state, pieceState(piece, walk, way));
  return state;
}

/** What is said of a name nothing has. */
export function notFound(name: string, near?: string, written?: string): string {
  const where = written !== undefined && written !== name ? ` (in '${written}')` : "";
  return `nothing here is called '${name}'${where}${near !== undefined ? `; did you mean '${near}'?` : ""}`;
}

/** A route alone asks that route's own model, which every route calls `default`. */
function modelOf(state: State): string | undefined {
  if (state.workflow !== undefined) return undefined;
  if (state.id !== undefined) return state.route === undefined ? state.id : `${state.route}/${state.id}`;
  return state.route !== undefined ? `${state.route}/default` : state.fallback?.model;
}

/** What `written` comes to. `written` may be empty: then the family called by the type answers. */
export function resolveNames(written: string | readonly Piece[] | undefined, names: Names, options: ResolveOptions = {}): Resolution {
  const walk: Walk = { names, facts: options.facts ?? {}, picks: [], wanted: options.type };
  try {
    const state = empty();
    if (options.over?.model !== undefined) layState(state, stackState(options.over.model, walk, []));
    if (written !== undefined && written.length > 0) layState(state, stackState(written, walk, []));
    const type = state.type ?? options.type ?? "text";
    if (options.bare !== true && modelOf(state) === undefined && state.workflow === undefined) {
      // Nothing named a model: the type's own family does, under everything that was said.
      if (names.families === undefined || !Object.hasOwn(names.families, type)) throw new Refused(`nothing names a model for ${SIGNATURE_WORDS[type]}: there is no family called '${type}'`);
      const under = stackState([{ kind: "family", name: type }], walk, []);
      layState(under, state);
      Object.assign(state, under);
    }
    const gives = givenBy(state, options.type);
    if (options.type !== undefined && gives !== undefined && gives !== options.type) {
      const what = typeof written === "string" ? written : written !== undefined ? stackText(written) : type;
      throw new Refused(`'${what}' is ${SIGNATURE_WORDS[gives]}; this asks for ${SIGNATURE_WORDS[options.type]}`);
    }
    const model = modelOf(state);
    if (model !== undefined && state.id === undefined && state.route === undefined && state.fallback !== undefined) state.from["model"] = state.fallback.from;
    const check = options.check ?? "all";
    if (model !== undefined && (check === "all" || (check === "chosen" && walk.picks.length > 0))) {
      const answer = walk.facts.canAnswer?.(model);
      if (answer !== undefined && !answer.available) throw new Refused(cannot(model, answer.why, state.from["model"], walk.picks));
    }
    return {
      ...(model !== undefined ? { model } : {}),
      ...(state.workflow !== undefined ? { workflow: state.workflow } : {}),
      ...(state.picture !== undefined && state.workflow === undefined ? { picture: state.picture } : {}),
      type,
      set: state.set,
      from: state.from,
      picks: walk.picks,
    };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.message, picks: walk.picks };
    throw error;
  }
}

/**
 * Every model `written` may come to, whatever its lines say, and every workflow: what a check before a run
 * asks about. Neither when it names no more than settings.
 */
export function everyModel(written: string, names: Names): { models: string[]; workflows: string[] } | { refused: string } {
  const walk: Walk = { names, facts: {}, picks: [] };
  const over = (under: State[], on: State[]): State[] =>
    under.flatMap((one) => on.map((next) => {
      const state: State = { ...one, set: { ...one.set }, from: { ...one.from } };
      layState(state, next);
      return state;
    }));
  const thens = (lines: readonly FamilyLine[]): string[] => lines.flatMap((line) => (typeof line.then === "string" ? [line.then] : thens(line.then)));
  const states = (stack: string, way: readonly string[]): State[] => {
    const split = splitInside(stack, names, way[way.length - 1]);
    if ("unknown" in split) throw new Refused(notFound(split.unknown, split.near, stack));
    return split.pieces.reduce<State[]>((so, piece) => {
      const from = piece.kind === "alias" ? names.aliases![piece.name]!.from : undefined;
      if (piece.kind === "family" || typeof from === "string") refuseCircle(piece.name, way);
      if (piece.kind === "family") return over(so, thens(names.families![piece.name]!.lines).flatMap((then) => states(then, [...way, piece.name])));
      if (typeof from === "string") return over(so, states(from, [...way, piece.name]));
      return over(so, [pieceState(piece, walk, way)]);
    }, [empty()]);
  };
  try {
    const every = states(written, []);
    return {
      models: [...new Set(every.map(modelOf).filter((model) => model !== undefined))],
      workflows: [...new Set(every.flatMap((state) => (state.workflow !== undefined ? [state.workflow.name] : [])))],
    };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.message };
    throw error;
  }
}

/** A model that was chosen and can't answer: the line that chose it, and why not. */
function cannot(model: string, why: string, from: string | undefined, picks: readonly Pick[]): string {
  const last = picks[picks.length - 1];
  const whose = last !== undefined ? `line ${lineWords(last.line)} of '${last.family}' chose ${last.then}, and ` : from !== undefined && from !== model ? `'${from}' is ${model}, and ` : "";
  const tried = (last?.passed ?? []).filter((line) => line.cannot).map((line) => line.why);
  return `${whose}${model} can't answer here: ${why}${tried.length > 0 ? `. Before it, ${tried.join("; ")}` : ""}`;
}

/** One line of what a name is, for a menu: `an alias`, `a family`. */
export const kindWords = (piece: Piece): string => KIND_WORDS[piece.kind];
