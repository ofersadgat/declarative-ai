/**
 * Reading `a/b/c` as names. Some names hold slashes (`docs/illustrate`, `base/deny-all`,
 * `claude-cli/opus`), so a stack is split by the LONGEST name that exists, never at every slash.
 */
import { modelFamilyOf } from "../presets.js";
import { CLAUDE_ROUTES, claudeModelFor, isClaudeName } from "./claude.js";
import { KIND_WORDS, type NameKind, type Names, type Piece } from "./types.js";

export type Split = { pieces: Piece[] } | { unknown: string; near?: string };

const own = (map: object | undefined, key: string): boolean => map !== undefined && Object.prototype.hasOwnProperty.call(map, key);

/** A name in a list, however it was cased; as it is spelled there. */
function named(all: readonly string[] | undefined, want: string): string | undefined {
  if (all === undefined) return undefined;
  if (all.includes(want)) return want;
  const lower = want.toLowerCase();
  return all.find((one) => one.toLowerCase() === lower);
}

const keys = (map: object | undefined): string[] => (map === undefined ? [] : Object.keys(map));

/**
 * The model `text` is, after a route or on its own: one that is listed, or a short name. After a route, an id
 * of a known maker too; on its own that is a guess (`gemini-notes.md` is a file), made only with no list.
 */
function modelPiece(text: string, names: Names, after?: string): Piece | undefined {
  if (after !== undefined) {
    const listed = named(names.models, `${after}/${text}`) ?? named(names.models, text);
    if (listed !== undefined) return { kind: "model", name: text, id: listed.startsWith(`${after}/`) ? listed.slice(after.length + 1) : listed };
    const maker = text.split("/");
    // `openrouter/anthropic/claude-…`: after a route, a maker that is also a route is the maker.
    const first = maker.length === 2 ? kindOf(maker[0]!, names) : undefined;
    const loose = maker.length <= 2 && (first === undefined || first.kind === "route");
    if (CLAUDE_ROUTES.includes(after) && isClaudeName(text)) return { kind: "model", name: text, id: claudeModelFor(after, text) };
    if (own(names.shorts, text.toLowerCase()) || text === "default" || (loose && modelFamilyOf(text) !== undefined)) return { kind: "model", name: text, id: text };
    return undefined;
  }
  const short = own(names.shorts, text.toLowerCase()) ? names.shorts![text.toLowerCase()] : undefined;
  const listed = short ?? named(names.models, text) ?? names.models?.find((id) => id.slice(id.indexOf("/") + 1).toLowerCase() === text.toLowerCase());
  if (listed !== undefined) {
    const slash = listed.indexOf("/");
    const route = slash > 0 ? named(names.routes, listed.slice(0, slash)) : undefined;
    // Listed through a route but asked for without one: which route serves it stays the router's to say.
    const given = route !== undefined && (short !== undefined || text.toLowerCase().startsWith(`${route.toLowerCase()}/`));
    return { kind: "model", name: text, id: route === undefined ? listed : listed.slice(slash + 1), ...(given ? { route } : {}) };
  }
  return names.models === undefined && !text.includes("/") && modelFamilyOf(text) !== undefined ? { kind: "model", name: text, id: text } : undefined;
}

/** What one whole name is, or nothing. */
export function kindOf(text: string, names: Names): Piece | undefined {
  const lists: Array<[Exclude<NameKind, "model">, readonly string[] | undefined]> = [
    ["alias", keys(names.aliases)],
    ["family", keys(names.families)],
    ["agent", keys(names.agents)],
    ["workflow", names.workflows],
    ["permissions", names.permissionSets],
    ["route", names.routes],
  ];
  for (const [kind, all] of lists) {
    const name = named(all, text);
    if (name !== undefined) return { kind, name };
  }
  return modelPiece(text, names);
}

/** The names of a stack, strictly: every one has to exist. What an @ is read with. */
export function splitNames(written: string, names: Names): Split {
  const segments = written.split("/");
  const pieces: Piece[] = [];
  let at = 0;
  while (at < segments.length) {
    const before = pieces[pieces.length - 1];
    let found: { piece: Piece; to: number } | undefined;
    for (let to = segments.length; to > at && found === undefined; to--) {
      const text = segments.slice(at, to).join("/");
      const piece = (before?.kind === "route" ? modelPiece(text, names, before.name) : undefined) ?? kindOf(text, names);
      if (piece !== undefined) found = { piece, to };
    }
    if (found === undefined) {
      const unknown = segments[at]!;
      const near = nearest(unknown, names);
      return { unknown, ...(near !== undefined ? { near } : {}) };
    }
    // A route and the model written after it are one piece: that model, on that route.
    if (before?.kind === "route" && found.piece.kind === "model") pieces[pieces.length - 1] = { kind: "model", name: `${before.name}/${found.piece.name}`, id: found.piece.id, route: before.name };
    else pieces.push(found.piece);
    at = found.to;
  }
  return { pieces };
}

/**
 * The names of a MODEL FIELD's value. It may also hold a model nothing here has heard of, as it always
 * could (`local/my-own.gguf`, a model newer than the catalog): what follows a route, or a value that
 * starts with no name at all, is such an id, up to the first thing after it that is a name.
 */
export function splitField(written: string, names: Names): Split {
  const strict = splitNames(written, names);
  if ("pieces" in strict) return strict;
  const segments = written.split("/");
  const route = named(names.routes, segments[0]!);
  const start = route === undefined ? 0 : 1;
  if (route === undefined && segments.length > 1 && kindOf(segments[0]!, names) !== undefined) return strict;
  if (segments.length === start) return strict;
  // One plain word that is nearly a name was meant as that name; an id nobody has heard of has more to it.
  if (route === undefined && strict.near !== undefined && /^[A-Za-z][A-Za-z0-9_]*$/.test(segments[0]!)) return strict;
  for (let to = start + 1; to <= segments.length; to++) {
    const rest = to === segments.length ? { pieces: [] } : splitNames(segments.slice(to).join("/"), names);
    // A model cannot follow an id here: `acme/claude-x` is one id from a maker, not two models.
    if (!("pieces" in rest) || rest.pieces[0]?.kind === "model") continue;
    const id = segments.slice(start, to).join("/");
    return { pieces: [{ kind: "model", name: route !== undefined ? `${route}/${id}` : id, id, ...(route !== undefined ? { route } : {}) }, ...rest.pieces] };
  }
  return strict;
}

/**
 * The names of what the alias or family `inside` leads to. Its own name after a route is that route's model,
 * never itself again: `coder` may ask `local/coder`.
 */
export function splitInside(written: string, names: Names, inside: string | undefined): Split {
  const slash = written.indexOf("/");
  const route = slash < 0 ? undefined : named(names.routes, written.slice(0, slash));
  const id = written.slice(slash + 1);
  return route !== undefined && id === inside ? { pieces: [{ kind: "model", name: written, id, route }] } : splitField(written, names);
}

export const stackText = (pieces: readonly Piece[]): string => pieces.map((piece) => piece.name).join("/");

/** Every name there is, for a menu or a near miss. */
export function everyName(names: Names): Array<{ name: string; kind: NameKind }> {
  const of = (kind: NameKind, all: readonly string[] | undefined): Array<{ name: string; kind: NameKind }> => (all ?? []).map((name) => ({ name, kind }));
  return [
    ...of("alias", keys(names.aliases)),
    ...of("family", keys(names.families)),
    ...of("agent", keys(names.agents)),
    ...of("workflow", names.workflows),
    ...of("permissions", names.permissionSets),
    ...of("route", names.routes),
    ...of("model", [...keys(names.shorts), ...(names.models ?? [])]),
  ];
}

/** How many letters apart two words are; two swapped count once. */
function apart(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** The name `word` was probably meant to be: at most a letter in three wrong. */
export function nearest(word: string, names: Names): string | undefined {
  const want = word.toLowerCase();
  let best: { name: string; far: number } | undefined;
  for (const { name } of everyName(names)) {
    const far = apart(want, name.toLowerCase());
    if (far <= Math.max(1, Math.floor(want.length / 3)) && (best === undefined || far < best.far)) best = { name, far };
  }
  return best?.name;
}

/**
 * Why `name` cannot be a new alias's or family's, or `undefined` when it can. A word, so it can never be
 * read as a model id, and no other name's: one name means one thing wherever it is written.
 */
export function nameRefusal(name: string, names: Names = {}): string | undefined {
  if (name.length === 0) return "it needs a name";
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) return "a name is a word: letters, digits and _, starting with a letter";
  if (name.toLowerCase() === "default") return "'default' is what a route calls its own model";
  const taken = kindOf(name, names) ?? (modelFamilyOf(name) !== undefined ? { kind: "model" as const, name, id: name } : undefined);
  if (taken !== undefined) return taken.kind === "model" ? `'${name}' reads as a model` : `'${taken.name}' is already ${KIND_WORDS[taken.kind]}`;
  const folder = [...(names.workflows ?? []), ...(names.permissionSets ?? [])].find((id) => id.toLowerCase().startsWith(`${name.toLowerCase()}/`));
  if (folder !== undefined) return `'${name}/…' already begins other names, such as '${folder}'`;
  return undefined;
}
