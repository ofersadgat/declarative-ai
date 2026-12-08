/**
 * Reading a setup file's text, JSON or YAML, as the value it denotes — or where it is broken.
 *
 * JSON is read tolerantly (`jsonc-parser`: comments and a trailing comma allowed), because that is how
 * such files are written; what is not tolerated is silence, so the first error is said with where it
 * is. YAML honours merge keys (`<<`), as the tools that read the same files do. A failure is a value,
 * never a throw: a broken file is when a person most needs to be told where.
 */
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { parseAllDocuments } from "yaml";

/** Where a complaint points: 1-based, as a person counts. */
export interface TextSpot {
  line: number;
  column: number;
}

export type ParsedDocument = { ok: true; value: unknown } | { ok: false; message: string; spot?: TextSpot };

/** A 0-based offset into `text`, as the line and column a person would count to. */
function spotOf(text: string, offset: number): TextSpot {
  const upto = text.slice(0, Math.max(0, Math.min(offset, text.length)));
  const line = upto.split("\n").length;
  return { line, column: upto.length - (upto.lastIndexOf("\n") + 1) + 1 };
}

/** The value a JSON or YAML document denotes, or why it denotes none. Never throws. */
export function parseDocument(text: string, format: "json" | "yaml"): ParsedDocument {
  try {
    if (text.trim() === "") return { ok: false, message: "The document is empty." };
    if (format === "json") {
      const errors: ParseError[] = [];
      const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
      const first = errors[0];
      if (first !== undefined) return { ok: false, message: printParseErrorCode(first.error), spot: spotOf(text, first.offset) };
      return { ok: true, value };
    }
    const docs = parseAllDocuments(text, { prettyErrors: true, merge: true });
    if (!Array.isArray(docs)) return { ok: false, message: "The document is empty." };
    for (const doc of docs) {
      const error = doc.errors[0];
      if (error !== undefined) {
        const at = error.linePos?.[0];
        return { ok: false, message: error.message.split("\n")[0]!, ...(at !== undefined ? { spot: { line: at.line, column: at.col } } : {}) };
      }
    }
    if (docs.length === 0) return { ok: false, message: "The document is empty." };
    if (docs.length > 1) return { ok: false, message: "A setup file is one document; this one has several (---)." };
    return { ok: true, value: docs[0]!.toJS() };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
