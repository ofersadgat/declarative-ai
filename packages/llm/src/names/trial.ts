/** What a message would come to, with nothing sent: an app's "Try it" and "Right now", over what it knows. */
import { readMentions } from "./mentions.js";
import { notFound, resolveNames, type Facts, type Pick } from "./resolve.js";
import type { CallSet, Names } from "./types.js";

export interface NameTrial {
  /** What was asked: the message's first @, or the family a call that names nothing asks. */
  asked: string;
  /** Why it could not go. */
  refused?: string;
  model?: string;
  /** Through what, in the app's words: `Claude Code`. */
  through?: string;
  workflow?: string;
  /** The alias that says how the workflow is asked: absent where it was named by its own id. */
  alias?: string;
  set: CallSet;
  /** Which name set each field. */
  from: Record<string, string>;
  /** How each family on the way chose, line by line. */
  picks: Pick[];
  /** The message with its names taken off. */
  text: string;
}

/** `title` says a route in the app's words. A model served by the route it names is said without it. */
export function tryNames(message: string, names: Names, facts: Facts, title: (route: string) => string = (route) => route): NameTrial {
  const { mentions, rest } = readMentions(message, names);
  const first = mentions[0];
  const asked = first?.written ?? "text";
  if (first !== undefined && "unknown" in first) return { asked, refused: notFound(first.unknown, first.near, first.written), set: {}, from: {}, picks: [], text: message };
  const out = resolveNames(first?.pieces, names, { facts });
  if ("refused" in out) return { asked, refused: out.refused, set: {}, from: {}, picks: out.picks, text: rest };
  const where = out.model === undefined ? undefined : facts.canAnswer?.(out.model);
  return {
    asked,
    ...(out.model !== undefined ? { model: where?.available === true && out.model.startsWith(`${where.route}/`) ? out.model.slice(where.route.length + 1) : out.model } : {}),
    ...(where?.available === true ? { through: title(where.route) } : {}),
    ...(out.workflow !== undefined ? { workflow: out.workflow.name, ...(out.workflow.alias !== undefined ? { alias: out.workflow.alias } : {}) } : {}),
    set: out.set,
    from: out.from,
    picks: out.picks,
    text: rest,
  };
}
