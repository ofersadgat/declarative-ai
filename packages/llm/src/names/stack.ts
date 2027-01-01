/** A conversation's stack as it grows: what a later name has wholly replaced is dropped. */
import { splitField } from "./split.js";
import { thensOf } from "./parse.js";
import type { Names, Piece } from "./types.js";

type Keys = ReadonlySet<string>;
const NONE: Keys = new Set();

/** What a piece certainly sets, and everything it may set. They differ for a family: it depends on the line. */
function setsOf(piece: Piece, names: Names, way: readonly string[]): { must: Keys; may: Keys } {
  const both = (...keys: string[]): { must: Keys; may: Keys } => ({ must: new Set(keys), may: new Set(keys) });
  switch (piece.kind) {
    case "model":
      return piece.route === undefined ? both("model") : { must: new Set(["model", "route"]), may: new Set(["model"]) };
    case "workflow":
      return { must: new Set(["model", "route"]), may: new Set(["model"]) };
    case "route":
      return both("route");
    case "permissions":
      return both("permissions");
    case "agent": {
      const agent = names.agents?.[piece.name];
      return both(...Object.keys(agent?.set ?? {}), ...(agent?.model !== undefined ? ["agent model"] : []));
    }
    case "alias": {
      const doc = names.aliases?.[piece.name];
      if (doc === undefined) return { must: NONE, may: NONE };
      const own = Object.keys(doc.set ?? {});
      const start = typeof doc.from === "string" ? stackSets(doc.from, names, [...way, piece.name]) : "workflow" in doc.from ? { must: ["model", "route"], may: ["model"] } : { must: [], may: [] };
      return { must: new Set([...start.must, ...own]), may: new Set([...start.may, ...own]) };
    }
    case "family": {
      const each = thensOf(names.families?.[piece.name]?.lines ?? []).map((then) => stackSets(then, names, [...way, piece.name]));
      const [first, ...rest] = each;
      if (first === undefined) return { must: NONE, may: NONE };
      return { must: new Set([...first.must].filter((key) => rest.every((one) => one.must.has(key)))), may: new Set(each.flatMap((one) => [...one.may])) };
    }
  }
}

function stackSets(written: string, names: Names, way: readonly string[]): { must: Keys; may: Keys } {
  const split = splitField(written, names);
  // An unreadable stack may set anything and certainly sets nothing; so may one that comes back to itself.
  if ("unknown" in split || split.pieces.some((piece) => way.includes(piece.name))) return { must: NONE, may: new Set(["anything"]) };
  const each = split.pieces.map((piece) => setsOf(piece, names, way));
  return { must: new Set(each.flatMap((one) => [...one.must])), may: new Set(each.flatMap((one) => [...one.may])) };
}

/** `over` laid on `under`, less every piece that changes nothing any more. */
export function grownStack(under: readonly Piece[], over: readonly Piece[], names: Names): Piece[] {
  const pieces = [...under, ...over];
  const sets = pieces.map((piece) => setsOf(piece, names, []));
  return pieces.filter((_, i) => {
    const later = new Set(sets.slice(i + 1).flatMap((one) => [...one.must]));
    const may = sets[i]!.may;
    return may.size === 0 ? i >= under.length : [...may].some((key) => !later.has(key));
  });
}
