/** What an @ leaves of the conversation it is said in: its model's stack, and the permission set it names. */
import { notFound, resolveNames, type Facts } from "./resolve.js";
import { splitField, stackText } from "./split.js";
import { grownStack } from "./stack.js";
import type { Names, Piece } from "./types.js";

export interface Moved {
  /** What the conversation asks from here. Absent when neither it nor the @ names anything to ask. */
  model?: string;
  /** The permission set the @ names, and which name in it says so. */
  permissions?: { set: string; from: string };
  /** Every field the @ says something about: `["model", "reasoning"]`. What it does not name stays. */
  says: string[];
}

/** Whether a name is a whole start: an alias with its own model, a family, an agent, a workflow. A model's or a route's own name says only the model. */
function starts(piece: Piece, names: Names, facts: Facts): boolean {
  if (piece.kind !== "alias") return piece.kind === "family" || piece.kind === "agent" || piece.kind === "workflow";
  const one = resolveNames([piece], names, { facts, check: "none", bare: true });
  return !("refused" in one) && (one.model !== undefined || one.workflow !== undefined);
}

/**
 * `over` said in a conversation asking `under`. A permission set is no part of the stack a model is asked by:
 * the conversation keeps its own, and is given that one. A name that is a whole start takes the place of the one
 * before it, settings and all; what was laid over that one stays.
 */
export function movedBy(under: string | undefined, over: readonly Piece[], names: Names, facts: Facts = {}): Moved | { refused: string } {
  const said = resolveNames(over, names, { facts, check: "none", bare: true });
  if ("refused" in said) return { refused: said.refused };
  const base = under === undefined || under === "" ? { pieces: [] } : splitField(under, names);
  if ("unknown" in base) return { refused: notFound(base.unknown, base.near, under) };
  const keeps = over.filter((piece) => piece.kind !== "permissions");
  const kept = keeps.some((piece) => starts(piece, names, facts)) ? base.pieces.filter((piece) => piece.kind !== "model" && piece.kind !== "route" && !starts(piece, names, facts)) : base.pieces;
  const model = stackText(keeps.length === 0 ? base.pieces : grownStack(kept, keeps, names));
  const set = said.set["permissions"];
  return {
    ...(model !== "" ? { model } : {}),
    ...(typeof set === "string" ? { permissions: { set, from: said.from["permissions"] ?? set } } : {}),
    says: [...new Set([...(said.model !== undefined || said.workflow !== undefined ? ["model"] : []), ...Object.keys(said.set)])],
  };
}
