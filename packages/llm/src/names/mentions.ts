/** The @s of a message: who is asked. `@opus/checker @gpt-5.5, look at this` asks two. */
import { splitNames } from "./split.js";
import type { Names, Piece } from "./types.js";

/** Where an @ counts: at the start of a message only, or anywhere in it. */
export type MentionPlace = "start" | "anywhere";

export type Mention = { written: string; from: number; to: number } & ({ pieces: Piece[] } | { unknown: string; near?: string });

export interface Mentions {
  /** In the order written. Each asks one; several ask several. */
  mentions: Mention[];
  /** The message without the @s it starts with. The whole of it when one of those is no name here. */
  rest: string;
}

/** What is written after an @, less the punctuation of the sentence around it: `@opus: look`. */
function readAt(text: string, at: number, names: Names): Mention | undefined {
  const word = /^[^\s,]+/.exec(text.slice(at + 1))?.[0] ?? "";
  // `sonnet[1m]` is a model's name: its bracket is its own.
  const written = word.replace(word.includes("[") ? /[.:;!?)}'"]+$/ : /[.:;!?)\]}'"]+$/, "");
  return written === "" ? undefined : { written, from: at, to: at + 1 + written.length, ...splitNames(written, names) };
}

export function readMentions(text: string, names: Names, place: MentionPlace = "start"): Mentions {
  const mentions: Mention[] = [];
  let at = /^\s*/.exec(text)![0].length;
  while (text[at] === "@") {
    const mention = readAt(text, at, names);
    if (mention === undefined) break;
    mentions.push(mention);
    at = mention.to + /^[\s,:;]*/.exec(text.slice(mention.to))![0].length;
  }
  const rest = mentions.some((mention) => "unknown" in mention) ? text : mentions.length === 0 ? text : text.slice(at);
  if (place === "anywhere") {
    for (const found of text.slice(at).matchAll(/(^|[\s(,])@/g)) {
      const mention = readAt(text, at + found.index + found[0].length - 1, names);
      if (mention !== undefined) mentions.push(mention);
    }
  }
  return { mentions, rest };
}
