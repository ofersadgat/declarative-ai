/**
 * The one reference type (REFERENCES.md).
 *
 * A reference is a path in two halves — `<file-path>.<property-path>` — and the same grammar backs
 * all three of the things a workflow points at: naming a state to run, transcluding a document
 * node, and reading runtime data. What differs is the verb, not the syntax.
 *
 * ```text
 *   feature/plan                          a file, whole
 *   feature/plan.outputs.plan_doc         a property of that file
 *   .children.critique.output.outcome    a property of THIS file
 *   ./goals   ../shared/lint              relative to the referring state's own id
 *   $/types/markdown                      `$` is shorthand for `$JAIRA`
 *   /opt/workflows/review                 absolute
 * ```
 *
 * Two decisions worth stating, because both could reasonably have gone the other way:
 *
 *  - **`./` is relative to the referring state's id-as-a-directory, not to its file's directory.**
 *    `feature/plan.json` lives in `feature/`, but the tree convention puts its children in
 *    `feature/plan/`. Resolving `./goals` to `feature/goals` would be useless in exactly the case
 *    relative references exist for, so a state owns the namespace under its own id.
 *  - **The canonical id keeps the BARE spelling whenever it lands under the default root.** The id
 *    is an identity — it keys the snapshot hash, the event log, task rows, and `$STATE_ID`. If
 *    `feature/plan` canonicalized to an absolute host path, every stored snapshot would drift the
 *    day this shipped, and one workflow would carry different ids on two machines.
 *
 * Where the file path ENDS is decided by longest match against the directory listing, the way a
 * module resolver works — no fixed list of recognized extensions, any extension admitted, and "no
 * such file" reported where the reference is parsed rather than somewhere downstream.
 */
import { parse as parseYaml } from "yaml";

export class ReferenceError_ extends Error {}
export { ReferenceError_ as ReferenceError };

/** The filesystem a reference resolves against — injected, so a bundle can resolve in memory. */
export interface Vfs {
  /** Entry names (not paths) directly inside `dir`; empty when it does not exist. */
  list(dir: string): readonly string[];
  /** File contents as text, or `undefined` when it does not exist. */
  read(path: string): string | undefined;
}

export interface ReferenceOptions {
  /**
   * Where a bare reference hangs off — one root, or an ordered SEARCH PATH (EXPRESSIONS.md §4).
   *
   * With several, a bare reference is tried against each in turn and the first match wins, exactly
   * as a shell resolves a bare command name against `PATH`. Absolute and `file:` references are
   * themselves and `$VAR/…` names its own root, so neither consults it. A `./`/`../` reference is
   * anchored to the referring state FIRST and the result searched — the anchoring is what makes it
   * relative, and searching what follows is what lets a later layer's state point at an earlier
   * layer's override of its own child.
   *
   * EVERY entry produces bare ids (see {@link identityOf}), which is what makes the path a LAYERING
   * mechanism rather than only a convenience: the same bare id means "whichever layer supplies it".
   */
  defaultRoot?: string | readonly string[];
  /** Roots a `$VAR/…` reference may name — each names exactly one place, and never searches. */
  roots?: Readonly<Record<string, string>>;
  /**
   * The ordered LAYER ROOTS that a bare `$` searches — `[<project>/.jaira, ~/.jaira]` in JaiRA.
   *
   * `$` is the sigil for "resolve this against the layers", so `$/lib/review` finds the project's
   * copy if there is one and the shared copy otherwise. That is what lets the fragments a state is
   * assembled from — prompts, types, guards, operation documents — layer exactly as whole states
   * do; without it, an override model covers state files and nothing inside them.
   *
   * `defaultRoot` is derived from this in practice (`<root>/workflows`, `<root>/functions` per
   * root), but the two stay separate options because they answer different questions: this is where
   * a LAYER begins, that is where a BARE state id hangs off.
   *
   * Absent ⇒ `$` keeps its original meaning, an alias for `$JAIRA`.
   */
  rootPath?: readonly string[];
  /** The canonical id of the state doing the referring — the base for `./` and `../`. */
  from?: string;
  vfs?: Vfs;
  /**
   * How a dotted symbol is resolved to the module contributing it (SPEC §7.5.2).
   *
   * Consulted only where the DOCUMENT split finds nothing, so a state file always beats a module
   * symbol of the same name and every existing caller resolves exactly as it did.
   */
  symbols?: SymbolIndex;
  /**
   * Whether the FUNCTION REGISTRY provides a callee of this name (SPEC §7.5, §7.1).
   *
   * The registry is a contributor like a directory is, not a fallback consulted once the path has
   * failed. That distinction is the whole point: a fallback can only ever be last, so a project could
   * not override a host function, while a contributor sits at a POSITION and the position is
   * authored. Where the path does not name {@link REGISTRY_ROOT} the registry is appended to it, so
   * an unqualified workflow keeps the precedence host-shipped documents used to have — a project file
   * of the same name wins — and one that wants otherwise writes `["$REGISTRY", "$INHERITED"]`.
   *
   * A predicate rather than a lookup, for the same reason {@link ReferenceOptions.symbols} is a
   * function: resolution decides WHERE a name comes from, and what an entry then contributes is the
   * caller's to read. Absent ⇒ no registry is on the path, which is the behavior that predates this.
   */
  registry?: (name: string) => boolean;
  /**
   * Parsed documents by path, so the prefix rule below does not re-read a file per candidate.
   *
   * Supplied by a caller that resolves many references against one tree — which is every loader.
   */
  documents?: Map<string, unknown>;
  /**
   * INTERNAL. Whether a document must actually PROVIDE the property to claim the reference.
   *
   * Set by {@link resolveReference}'s two passes and not by callers: the first pass runs strict, and
   * a total miss re-runs relaxed purely to recover the better error. See the note there.
   */
  strictSymbols?: boolean;
  /** Collects non-fatal ambiguities (REFERENCES.md §9). */
  onWarn?: (message: string) => void;
  /**
   * What it means when a bare reference matches at more than one path entry.
   *
   * `"warn"` (the default) reports it: with nothing but `PATH` semantics, a file appearing at an
   * earlier entry silently changes what an existing reference means, anywhere in the workflow.
   *
   * `"override"` says the shadowing IS the design — an earlier entry is a project-local override of
   * a shared base layer — and stays quiet. It changes no resolution, only whether the overlap is
   * reported, because a caller that layers roots deliberately would otherwise get one warning per
   * overridden state and learn to ignore all of them.
   */
  shadowing?: "warn" | "override";
}

/** A parsed and located reference. */
export interface ResolvedReference {
  /** Absolute POSIX path of the target file; absent for a same-file (`.foo`) reference. */
  file?: string;
  /**
   * The canonical identity of the target: bare when it lands under ANY entry of the search path,
   * absolute otherwise, with a `.json`/`.yaml`/`.yml` suffix stripped so a state keeps today's id.
   */
  id?: string;
  /** Property path within the file. Empty ⇒ the file as a whole. */
  property: string[];
  /** True when the reference named no file — a property of the current one. */
  local: boolean;
  /**
   * The REGISTRY entry this reference names, when the search matched at {@link REGISTRY_ROOT}.
   *
   * Set instead of `file`, because there is no file: what the name resolves to is an implementation
   * the host registered. A caller must test this before reading `file`, since a registry hit is
   * neither a document to parse nor the same-file case `local` marks.
   */
  registry?: string;
}

/**
 * The search-path entry that stands for the FUNCTION REGISTRY (SPEC §7.1).
 *
 * A `$`-spelled sentinel rather than a directory, because it is not one — nothing lists it and
 * nothing reads bytes out of it. Putting it in the path list anyway is what makes precedence
 * AUTHORED: `["./ops", "$INHERITED"]` leaves host functions where they were, `["$REGISTRY",
 * "$INHERITED"]` puts them in front, and both are one line in the workflow rather than a rule
 * somewhere in a loader.
 */
export const REGISTRY_ROOT = "$REGISTRY";

/** Suffixes an extensionless reference probes, in order, and that a canonical id drops. */
export const DATA_EXTENSIONS = ["json", "yaml", "yml"] as const;

/**
 * Suffixes a MODULE is written with — a js/ts file contributing symbols (SPEC §7.5.2). A `.tsx` file
 * is a module only when it is a workflow SCRIPT (SCRIPTS.md §19): one that is a UI function and
 * nothing else runs in the window, never in the engine, and hw-ui indexes it on its own.
 *
 * Deliberately NOT added to {@link DATA_EXTENSIONS}, and deliberately not probed by
 * {@link splitAtFile}. A module is not found by matching its NAME against the reference: see
 * {@link SymbolIndex} for why that cannot work.
 */
export const MODULE_EXTENSIONS = ["ts", "tsx", "js"] as const;

/**
 * Resolve a dotted symbol inside ONE directory to the module that contributes it (SPEC §7.5.2).
 *
 * ## Why this is not a predicate over candidate files
 *
 * Everything else here finds a file by NAME: `splitAtFile` walks the reference from its longest
 * prefix down, asking the directory listing whether each prefix names something. That works because
 * a document contributes exactly one symbol — its own path — so the name IS the address.
 *
 * A module contributes a SET, and for an object export the filename contributes nothing at all. So
 * `text.slug` may live in `strings.ts`, in `lib.ts`, or beside forty other helpers — in a file whose
 * name shares not one character with the reference. No amount of prefix-matching the listing will
 * find it, and a resolver built that way answers the easy case (`text.slug` in `text.ts`) while
 * being structurally unable to answer the case the feature exists for.
 *
 * Hence an index, keyed on the fully-qualified symbol and owned by whoever can parse modules. This
 * resolver knows which files exist; only a reader of them knows which symbols they hold.
 *
 * Absent — the default — means no module contributes anything, which is the behavior that predates
 * modules entirely.
 */
export type SymbolIndex = (dir: string, symbol: readonly string[]) => SymbolLookup;

/** What a {@link SymbolIndex} answers with. */
export type SymbolLookup =
  /** The module providing the symbol, and where inside it the value sits. */
  | { found: true; file: string; property: readonly string[] }
  /**
   * Nothing here provides it — with, optionally, what the directory offers NEARBY.
   *
   * `near` is carried purely so the final failure can say "there is no `text.slug`, but `lib/text.ts`
   * has `text.trim`". A near miss is nearly always a typo or a rename that missed a caller, and that
   * diagnosis is worth more than the refusal.
   */
  | { found: false; near?: readonly PartialMatch[] };

/** A file that held something close to the symbol, but not the symbol. */
export interface PartialMatch {
  file: string;
  /** Fully-qualified symbols this file does contribute, around the miss. */
  symbols: readonly string[];
}

/**
 * Every candidate named a real file or directory; none provided the symbol.
 *
 * Distinct from a plain miss because the search treats them identically — both mean "not here, keep
 * going" — while only this one has something to say once the whole path has been tried.
 */
export class SymbolMissError extends ReferenceError_ {
  constructor(
    message: string,
    readonly partials: readonly PartialMatch[],
  ) {
    super(message);
  }
}

/** The "found these instead" tail shared by every symbol-miss message. */
function describePartials(partials: readonly PartialMatch[]): string {
  const useful = partials.filter((p) => p.symbols.length > 0);
  if (useful.length === 0) return "";
  return ` — ${useful.map((p) => `'${p.file}' provides ${p.symbols.map((s) => `'${s}'`).join(", ")}`).join("; ")}`;
}

/**
 * True when a file deserializes to a VALUE rather than to text (REFERENCES.md §4.3).
 *
 * The same split `parseReferencedFile` makes, asked ahead of reading — which a caller needs when the
 * two produce indistinguishable JavaScript, as a `.md`'s text and a JSON string do.
 */
export function isDataFile(file: string | undefined): boolean {
  if (file === undefined) return true; // a property of the current document is already a value
  const ext = file.split("/").pop()?.split(".").pop()?.toLowerCase();
  return ext !== undefined && (DATA_EXTENSIONS as readonly string[]).includes(ext);
}

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?(.*)$/;
const ROOT_VAR = /^\$([A-Z_][A-Z0-9_]*)?(?:\/(.*))?$/;

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:[/\\]/.test(path);
}

/** Forward slashes, `.` segments dropped, `..` applied; a leading `..` survives to signal escape. */
function normalizeSegments(path: string): string[] {
  const out: string[] = [];
  for (const segment of path.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return ["..", ...out];
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out;
}

/** Absolute paths canonicalize to POSIX separators so one target spells the same on either OS. */
function canonicalAbsolute(path: string): string {
  const posix = path.replace(/\\/g, "/");
  const drive = /^([a-zA-Z]:)(\/.*)$/.exec(posix);
  const segments = normalizeSegments(drive ? drive[2]! : posix);
  if (segments[0] === "..") throw new ReferenceError_(`'${path}' climbs above the filesystem root`);
  return drive ? `${drive[1]}/${segments.join("/")}` : `/${segments.join("/")}`;
}

/** True when a reference's head is a relative FILE path (`./x`, `../x`) rather than a property. */
function isRelativeFilePath(body: string): boolean {
  return /^\.\.?(\/|$)/.test(body);
}

/**
 * Characters the EXPRESSION grammar uses that a reference can never contain.
 *
 * Whitespace, the two quotes, parentheses, brackets, the comma, and every operator character.
 * Deliberately a blacklist rather than a whitelist of legal path characters: an unusual filename
 * keeps working, whereas a whitelist would silently reclassify one as an expression. Brackets
 * joined the list when the grammar gained indexing (`xs[-1]`, sugar for `at`) — a bracket-bearing
 * FILENAME therefore stopped being addressable, and fails loudly as an unparseable expression
 * rather than silently resolving to nothing.
 */
const EXPRESSION_ONLY = /[\s()'",!?<>=&|[\]]/;

/**
 * True when a string is spelled entirely within the REFERENCE grammar — a path and nothing else.
 *
 * This is the one predicate that decides which pass owns an authored string: expansion resolves a
 * path against the filesystem, and the loader lowers anything else as an expression. It has to be
 * shared, because two copies of "is this a path" drifting apart would move the boundary silently.
 *
 * It is decidable because the two grammars are disjoint outside the path characters themselves —
 * an expression that is *also* a well-formed path is precisely a bare dotted path, and that overlap
 * is settled by rule rather than by guessing: a bare name is a reference, and a leading dot is
 * runtime data (REFERENCES.md §5). So a string that passes here and names no file gets a reference
 * error, never a silent reinterpretation.
 */
export function isPathSpelling(reference: string): boolean {
  return reference.length > 0 && !EXPRESSION_ONLY.test(reference);
}

/**
 * True when a binding string reads THIS INSTANCE's data — a leading dot that is not `./` or `../`.
 *
 * The dot is the whole distinction, so it is tested in exactly one place. `./x` and `../x` are
 * relative FILE paths and belong to expansion; `.inputs.issue` is runtime and belongs to the
 * desugarer; `.inputs.n === 1` is neither a path nor a bare reference, so it lowers as an
 * expression like any other computation.
 */
export function isRuntimeReference(reference: string): boolean {
  return reference.startsWith(".") && !isRelativeFilePath(reference) && isPathSpelling(reference);
}

/**
 * Split a reference into the part naming a file and the part naming a property inside it.
 *
 * Everything before the last `/` is the directory; the remainder is matched against that
 * directory's listing, longest first. `user.address` in a directory holding `user.json` is the file
 * `user.json` and the property `address`; the same reference in a directory that also holds
 * `user.address.json` is that file, whole — deterministic, but ambiguous enough in intent to warn.
 */
function splitAtFile(
  absolutePrefix: string,
  options: ReferenceOptions,
  original: string,
): { file: string; property: string[] } {
  const cut = absolutePrefix.lastIndexOf("/");
  const dir = cut > 0 ? absolutePrefix.slice(0, cut) : "/";
  const tail = absolutePrefix.slice(cut + 1);
  if (tail === "") throw new ReferenceError_(`reference '${original}' names a directory, not a file`);

  const vfs = options.vfs;
  if (!vfs) {
    // No filesystem in hand: the whole tail is the file, which is what a caller resolving ids alone
    // (the "name a state" verb) means by it.
    return { file: `${dir}/${tail}`, property: [] };
  }
  const entries = new Set(vfs.list(dir));

  const parts = tail.split(".");
  const matches: Array<{ file: string; property: string[] }> = [];
  for (let take = parts.length; take >= 1; take--) {
    const prefix = parts.slice(0, take).join(".");
    const property = parts.slice(take);
    if (entries.has(prefix)) {
      matches.push({ file: `${dir}/${prefix}`, property });
      continue;
    }
    for (const ext of DATA_EXTENSIONS) {
      if (entries.has(`${prefix}.${ext}`)) {
        matches.push({ file: `${dir}/${prefix}.${ext}`, property });
        break;
      }
    }
  }
  if (matches.length === 0) {
    throw new ReferenceError_(`reference '${original}' matches no file in '${dir}'`);
  }

  // A PREFIX MATCH IS NOT A MATCH, applied to documents (SPEC §7.5.2). Naming a real file is only
  // half of matching: `plan.json` is a candidate for `plan.inner` and does not necessarily hold an
  // `inner`, so under the strict pass it MISSES and the search moves on — to the module index, and
  // then to the next entry on the path. Without this a document's name claims its whole dotted
  // subtree, and a module contributing `plan.inner` could never be reached.
  //
  // Only under the strict pass: the relaxed one is the behaviour that predates modules, kept so a
  // total miss can be re-run to produce the error that names the file and the missing property.
  if (options.strictSymbols === true) {
    const provided = matches.filter((c) => documentProvides(c, options));
    if (provided.length === 0) {
      throw new SymbolMissError(
        `reference '${original}' matches a file in '${dir}' that does not provide it`,
        matches.map((c) => ({ file: c.file, symbols: [] as string[] })),
      );
    }
    matches.length = 0;
    matches.push(...provided);
  }
  const best = matches[0]!;
  if (matches.length > 1 && options.onWarn) {
    options.onWarn(
      `reference '${original}' matches '${best.file}' but '${matches[1]!.file}' also matches — ` +
        `the longest match wins, so adding or removing a file here changes what this reference means`,
    );
  }
  // Two spellings of one state (`plan.json` and `plan.yaml`) are a stale-file hazard, not an error.
  if (options.onWarn) {
    const stem = best.file.replace(/\.(json|yaml|yml)$/i, "");
    const rivals = DATA_EXTENSIONS.map((e) => `${stem}.${e}`).filter((p) => p !== best.file && entries.has(p.slice(dir.length + 1)));
    if (rivals.length > 0) {
      options.onWarn(`'${best.file}' and '${rivals.join("', '")}' both define the same state; '${best.file}' wins`);
    }
  }
  return best;
}

/**
 * Does this document actually hold the property the reference asked of it?
 *
 * An empty property path asks for the file AS A WHOLE, which any document provides. Anything else is
 * a real question about contents, so the file is read and parsed — the one place resolution looks
 * inside a file rather than only at a directory listing, and why {@link ReferenceOptions.documents}
 * exists to keep it to once per file.
 *
 * A parse FAILURE is not a miss and is allowed to propagate: a malformed document is an error worth
 * surfacing, and swallowing it here would turn it into a mysterious "resolves to nothing".
 */
function documentProvides(candidate: { file: string; property: string[] }, options: ReferenceOptions): boolean {
  if (candidate.property.length === 0) return true;
  const vfs = options.vfs;
  if (vfs === undefined) return true;

  let parsed: unknown;
  if (options.documents?.has(candidate.file) === true) {
    parsed = options.documents.get(candidate.file);
  } else {
    const text = vfs.read(candidate.file);
    if (text === undefined) return false;
    parsed = parseReferencedFile(candidate.file, text);
    options.documents?.set(candidate.file, parsed);
  }

  let current = parsed;
  for (const key of candidate.property) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return false;
    if (!Object.hasOwn(current, key)) return false;
    current = (current as Record<string, unknown>)[key];
  }
  return true;
}

/**
 * Find what a reference names in one directory: a DOCUMENT first, then a module SYMBOL.
 *
 * The order is what keeps this change invisible to everything that predates it. A document is found
 * by name and always wins, so no existing reference can be captured by a module that happens to
 * contribute a matching symbol; the index is reached only where the old resolver would have thrown.
 *
 * That is also what implements SPEC §7.5.2's **a prefix match is not a match** — not as a rule
 * layered on top, but as a consequence of modules never being name-matched in the first place.
 * `text.ts` holding `{ text: { trim } }` is not a candidate for `text.slug` at all: it is not a
 * document, and the index answers for the symbol rather than for the filename.
 */
function locate(
  absolutePrefix: string,
  options: ReferenceOptions,
  original: string,
): { file: string; property: readonly string[] } {
  let documentMiss: unknown;
  try {
    return splitAtFile(absolutePrefix, options, original);
  } catch (e) {
    documentMiss = e;
  }
  const index = options.symbols;
  if (index === undefined) throw documentMiss;

  const cut = absolutePrefix.lastIndexOf("/");
  const dir = cut > 0 ? absolutePrefix.slice(0, cut) : "/";
  const tail = absolutePrefix.slice(cut + 1);
  if (tail === "") throw documentMiss;

  const lookup = index(dir, tail.split("."));
  if (lookup.found) return { file: lookup.file, property: lookup.property };
  const near = lookup.near ?? [];
  if (near.length === 0) throw documentMiss;
  throw new SymbolMissError(
    `reference '${original}' names no symbol in '${dir}'${describePartials(near)}`,
    near,
  );
}

/**
 * Warn when a bare reference matches at more than one entry of the search path.
 *
 * `PATH` semantics buy shadowing along with the convenience: a file added at an EARLIER entry
 * silently changes what an existing reference means, anywhere in the workflow. `splitAtFile` already
 * warns about a collision within one directory; this is the same hazard across roots, and without it
 * the path is the hazard without the `which -a`.
 *
 * A DIRECTORY entry is only meaningful with a filesystem in hand — with no `vfs` every root "matches"
 * trivially, because there is nothing to check existence against — so those are skipped. The registry
 * entry is not: it answers by predicate, so a file shadowing a registered function of the same name
 * is reportable whether or not anything else is. Silent under `shadowing: "override"`, where an
 * earlier entry shadowing a later one is the caller's whole intent.
 */
function warnIfShadowed(
  path: readonly string[],
  matchedAt: number,
  body: string,
  options: ReferenceOptions,
  reference: string,
  chosen: string,
): void {
  const onWarn = options.onWarn;
  if (!onWarn || options.shadowing === "override") return;
  for (const root of path.slice(matchedAt + 1)) {
    // The registry answers by predicate, so it is the one entry that can be probed with no `vfs`.
    if (root === REGISTRY_ROOT) {
      if (options.registry?.(body) === true) {
        onWarn(
          `reference '${reference}' resolves to '${chosen}' but a registered function '${body}' also matches further along the path — ` +
            `the earlier entry wins, so adding or removing a file changes what this reference means`,
        );
      }
      continue;
    }
    if (options.vfs === undefined) continue;
    try {
      // Quiet: the shadowed candidate's own within-directory ambiguities are not this warning's news.
      const other = locate(canonicalAbsolute(`${root}/${body}`), { ...options, onWarn: undefined }, reference);
      onWarn(
        `reference '${reference}' resolves to '${chosen}' but '${other.file}' also matches further along the path — ` +
          `the earlier entry wins, so adding or removing a file changes what this reference means`,
      );
    } catch {
      // No match at this root: nothing is being shadowed.
    }
  }
}

/**
 * Resolve a BARE body against the search path: first match wins, exactly as a shell resolves a bare
 * command name against `PATH`.
 *
 * Shared by the two spellings that produce a bare target — a bare reference, and a `./`/`../` one
 * whose referring state is itself bare. Both have to search, or a relative link inside a base-layer
 * state would be pinned to the base layer and never see the project's override of what it points at.
 */
function searchBare(body: string, options: ReferenceOptions, reference: string): ResolvedReference {
  const path = effectiveSearchPath(options);
  if (path.length === 0) {
    // No root configured: the reference IS its own id, which is what an in-memory bundle means.
    const segments = normalizeSegments(body);
    if (segments[0] === "..") throw new ReferenceError_(`reference '${reference}' climbs above the root`);
    if (segments.length === 0) throw new ReferenceError_(`reference '${reference}' names no path`);
    return { file: segments.join("/"), id: segments.join("/"), property: [], local: false };
  }
  let lastError: unknown;
  // Every directory that held something close to the symbol without holding it. The only state the
  // fall-through carries, and it exists entirely for the message at the end.
  const partials: PartialMatch[] = [];
  for (const [index, root] of path.entries()) {
    // The REGISTRY entry: an entry with no directory behind it, answered by a predicate rather than
    // by a listing. It sits in the loop rather than before or after it precisely so that whether a
    // project file wins is decided by where the author put it.
    if (root === REGISTRY_ROOT) {
      if (options.registry?.(body) !== true) continue;
      warnIfShadowed(path, index, body, options, reference, `${REGISTRY_ROOT}/${body}`);
      return { registry: body, id: body, property: [], local: false };
    }
    let found;
    try {
      found = locate(canonicalAbsolute(`${root}/${body}`), options, reference);
    } catch (e) {
      lastError = e; // not here — try the next entry
      if (e instanceof SymbolMissError) partials.push(...e.partials);
      continue;
    }
    warnIfShadowed(path, index, body, options, reference, found.file);
    return { file: found.file, id: identityOf(found.file, options), property: [...found.property], local: false };
  }
  // With one root there is no "path" to speak of, so the single lookup's own message — which names
  // the directory it looked in — says more than a list of one would. `lastError` is unset when the
  // only entry was the registry, which has no lookup of its own to report.
  if (path.length === 1 && lastError !== undefined) throw lastError as Error;
  // Somewhere on the path had near misses. That is a different failure from "no such file anywhere",
  // and almost always a typo or a rename, so it reports what WAS found rather than only what was not.
  if (partials.length > 0) {
    throw new SymbolMissError(
      `reference '${reference}' names no symbol on the path (${path.join(", ")})${describePartials(partials)}`,
      partials,
    );
  }
  throw new ReferenceError_(`reference '${reference}' matches no file on the path (${path.join(", ")})`);
}

/**
 * Resolve a `$`-rooted body against the ordered LAYER ROOTS: first match wins.
 *
 * The same rule `searchBare` uses, over a different list. Kept separate because the two lists mean
 * different things — `rootPath` entries are layer roots (`…/.jaira`), `defaultRoot` entries are the
 * directories a bare state id hangs off (`…/.jaira/workflows`) — and conflating them would make
 * `$/workflows/x` and `x` two spellings that resolve differently for no reason a reader could see.
 *
 * A miss everywhere reports the roots tried, because "not found" without "looked here" is the least
 * useful message a path-based resolver can produce.
 */
function searchRoots(
  rootPath: readonly string[],
  rest: string,
  options: ReferenceOptions,
  reference: string,
): ResolvedReference {
  let lastError: unknown;
  const partials: PartialMatch[] = [];
  for (const root of rootPath) {
    let found;
    try {
      found = locate(canonicalAbsolute(`${root}/${rest}`), options, reference);
    } catch (e) {
      lastError = e;
      if (e instanceof SymbolMissError) partials.push(...e.partials);
      continue;
    }
    return { file: found.file, id: identityOf(found.file, options), property: [...found.property], local: false };
  }
  if (rootPath.length === 1) throw lastError as Error;
  if (partials.length > 0) {
    throw new SymbolMissError(
      `reference '${reference}' names no symbol under any layer root (${rootPath.join(", ")})${describePartials(partials)}`,
      partials,
    );
  }
  throw new ReferenceError_(`reference '${reference}' matches no file under any layer root (${rootPath.join(", ")})`);
}

/** The DECLARED search path: the roots an author or a host named, and nothing else. */
function searchPath(options: ReferenceOptions): readonly string[] {
  const d = options.defaultRoot;
  if (d === undefined) return [];
  return typeof d === "string" ? [d] : d;
}

/**
 * The path a bare reference is actually tried against: the declared roots, plus the registry.
 *
 * The registry is appended rather than required to be written down, and the asymmetry is deliberate.
 * A path is a list of places an author knows about; the registry is not one of those — a workflow
 * writing `"path": ["./ops"]` is saying where ITS documents live, not renouncing `claude-code`. So
 * omission means "wherever it goes by default", and the default is last, which is the precedence
 * host-shipped documents already had: what the host provides is a default, not a reservation.
 *
 * Naming {@link REGISTRY_ROOT} explicitly pins the position instead, and is the whole point of the
 * sentinel — `["$REGISTRY", "$INHERITED"]` is how a workflow says host functions win.
 *
 * Kept apart from {@link searchPath} because {@link identityOf} must not see it: folding a resolved
 * FILE back against a root that is not a directory can only produce nonsense.
 */
function effectiveSearchPath(options: ReferenceOptions): readonly string[] {
  const declared = searchPath(options);
  if (options.registry === undefined || declared.includes(REGISTRY_ROOT)) return declared;
  return [...declared, REGISTRY_ROOT];
}

/**
 * Fold an absolute target back to its bare id when it lands under ANY entry of the search path.
 *
 * This is what makes the path a LAYERING mechanism. A canonical id keys the snapshot hash, the event
 * log, task rows and `$STATE_ID`; folding back from every entry means `feature/plan` names the same
 * state whether the file came from the project's own root or from a shared base root further along.
 * Two files at two entries therefore share one id — which is not a collision but an OVERRIDE, and
 * resolution has already picked the winner (first entry wins) before this is asked.
 *
 * The cost is real and worth stating: an id alone no longer says which file it came from, so a
 * workflow can mean different things in two projects. What keeps a RUN honest is that execution
 * reads a pinned snapshot of the resolved bundle rather than re-resolving the live path.
 *
 * The LONGEST matching root wins, so nested entries (`…/.jaira/workflows` inside `…/.jaira`) fold to
 * the most specific id rather than to whichever happens to be listed first.
 */
function identityOf(file: string, options: ReferenceOptions): string {
  const stripped = file.replace(/\.(json|yaml|yml)$/i, "");
  let best: string | undefined;
  for (const root of searchPath(options)) {
    const canonicalRoot = canonicalAbsolute(root);
    const prefix = canonicalRoot.endsWith("/") ? canonicalRoot : `${canonicalRoot}/`;
    if (!stripped.startsWith(prefix)) continue;
    const bare = stripped.slice(prefix.length);
    if (best === undefined || bare.length < best.length) best = bare;
  }
  return best ?? stripped;
}

/** Parse and locate one reference. */
export function resolveReference(reference: string, options: ReferenceOptions = {}): ResolvedReference {
  // TWO PASSES, and the second exists only to produce a better message.
  //
  // The strict pass applies "a prefix match is not a match" to documents as well as modules, which is
  // what lets a module contribute `plan.inner` beside a `plan.json`. Its failure mode is a
  // path-wide "names no symbol anywhere", which is the right answer when something else on the path
  // might have held it — and a poor one when nothing did, because the reader wanted to be told that
  // `plan.json` has no `inner`.
  //
  // So a total miss RE-RUNS relaxed. That pass is exactly the behaviour that predates modules: the
  // first name match wins, and `selectProperty` reports the missing property against the file it is
  // missing from, at the point of use. Re-running is cheap (documents are cached) and it means the
  // precise diagnostic is recovered rather than traded away for the new rule.
  if (options.strictSymbols === undefined) {
    const strict: ReferenceOptions = { ...options, strictSymbols: true, documents: options.documents ?? new Map() };
    try {
      return resolveReference(reference, strict);
    } catch (e) {
      if (!(e instanceof SymbolMissError)) throw e;
      try {
        return resolveReference(reference, { ...strict, strictSymbols: false });
      } catch {
        // The relaxed pass found nothing either, so the strict failure — which carries the near
        // misses — is the more useful of the two.
        throw e;
      }
    }
  }

  const trimmed = reference.trim();
  if (trimmed.length === 0) throw new ReferenceError_("reference is empty");

  // `.foo.bar` — a property of the current file. `./x` and `../x` are relative FILE paths.
  if (trimmed.startsWith(".") && !isRelativeFilePath(trimmed)) {
    const property = trimmed.slice(1).split(".");
    if (property.some((p) => p === "")) throw new ReferenceError_(`reference '${reference}' has an empty path segment`);
    return { property, local: true };
  }

  let body = trimmed;
  const scheme = SCHEME.exec(body);
  if (scheme && scheme[1]!.length > 1) {
    if (scheme[1]!.toLowerCase() !== "file") {
      throw new ReferenceError_(
        `unknown scheme '${scheme[1]!}:' in reference '${reference}' — only 'file:' is supported (or no scheme)`,
      );
    }
    body = scheme[3] ?? "";
    if (!isAbsolutePath(body)) throw new ReferenceError_(`'file:' reference '${reference}' must be absolute`);
  }

  // A trailing slash means a directory was named, which has no value — caught before normalization
  // strips it (REFERENCES.md §9), and before the bare branch searches the path.
  if (body.endsWith("/") || body.endsWith("\\")) {
    throw new ReferenceError_(`reference '${reference}' names a directory, not a file`);
  }

  let absolutePrefix: string;
  if (isAbsolutePath(body)) {
    absolutePrefix = canonicalAbsolute(body);
  } else if (body.startsWith("$")) {
    const rootVar = ROOT_VAR.exec(body);
    if (!rootVar) throw new ReferenceError_(`malformed root variable in reference '${reference}'`);
    const rest = rootVar[2] ?? "";
    // `$` alone SEARCHES `rootPath` — the ordered layer roots — so a shared fragment (a prompt, a
    // type, a guard, an operation document) layers exactly as a shared state does. Without this,
    // layering would cover whole state files and nothing they are assembled from, which is half a
    // feature. A NAMED root still names exactly one place: that is what `$JAIRA` is for.
    if (rootVar[1] === undefined && options.rootPath !== undefined && options.rootPath.length > 0) {
      return searchRoots(options.rootPath, rest, options, reference);
    }
    // `$` with no `rootPath` configured falls back to `$JAIRA`, which is what it has always meant.
    const name = rootVar[1] ?? "JAIRA";
    const root = options.roots?.[name];
    if (root === undefined) {
      const known = Object.keys(options.roots ?? {});
      throw new ReferenceError_(
        `unknown root '$${rootVar[1] ?? ""}' in reference '${reference}'` +
          (known.length > 0 ? ` — known: ${known.map((r) => `$${r}`).join(", ")}` : ""),
      );
    }
    absolutePrefix = canonicalAbsolute(`${root}/${rest}`);
  } else if (isRelativeFilePath(body)) {
    const from = options.from;
    if (from === undefined) {
      throw new ReferenceError_(`relative reference '${reference}' has no referring state to resolve against`);
    }
    const segments = normalizeSegments(`${from}/${body}`);
    if (segments[0] === "..") {
      throw new ReferenceError_(`relative reference '${reference}' from '${from}' climbs above the root`);
    }
    if (!isAbsolutePath(from)) {
      // The referring id is bare, so the target has a bare spelling too — and it is SEARCHED like any
      // other bare reference. Anchoring it to the primary root instead would mean a `./child` inside a
      // base-layer state could never reach the project's override of that child.
      if (segments.length === 0) throw new ReferenceError_(`reference '${reference}' names no path`);
      return searchBare(segments.join("/"), options, reference);
    }
    // An absolute referring id is out of tree and stays there: it has no bare spelling to search with.
    absolutePrefix = /^[a-zA-Z]:/.test(from.replace(/\\/g, "/"))
      ? `${segments[0]}/${segments.slice(1).join("/")}`
      : `/${segments.join("/")}`;
  } else {
    return searchBare(body, options, reference);
  }

  const { file, property } = locate(absolutePrefix, options, reference);
  return { file, id: identityOf(file, options), property: [...property], local: false };
}

// --- Loading a reference's value ---------------------------------------------

/** What a referenced file deserializes to, by extension (REFERENCES.md §4.3). */
export function parseReferencedFile(path: string, text: string): unknown {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase();
  if (ext === "json") {
    try {
      return JSON.parse(text) as unknown;
    } catch (e) {
      throw new ReferenceError_(`'${path}' is not valid JSON: ${(e as Error).message}`);
    }
  }
  if (ext === "yaml" || ext === "yml") {
    let value: unknown;
    try {
      // Duplicate keys are an authoring mistake, not last-wins.
      value = parseYaml(text, { uniqueKeys: true });
    } catch (e) {
      throw new ReferenceError_(`'${path}' is not valid YAML: ${(e as Error).message}`);
    }
    assertJsonRepresentable(value, path, new Set());
    return value;
  }
  // Anything else IS its text — which is what makes a prompt in a .md file work.
  return text;
}

/**
 * YAML is a superset of JSON, and the excess cannot survive the rest of the system: a non-string
 * key or a `Date` has no canonical form, and an anchor/alias cycle sends `canonicalize` into
 * unbounded recursion. Both are refused here, where the file name is still in hand.
 */
function assertJsonRepresentable(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ReferenceError_(`'${path}': ${String(value)} is not representable in JSON`);
    return;
  }
  if (typeof value !== "object") {
    throw new ReferenceError_(`'${path}': ${typeof value} is not representable in JSON`);
  }
  if (seen.has(value)) throw new ReferenceError_(`'${path}' contains an alias cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonRepresentable(item, path, seen);
  } else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof key !== "string") throw new ReferenceError_(`'${path}' has a non-string key`);
      assertJsonRepresentable(item, path, seen);
    }
  } else {
    throw new ReferenceError_(`'${path}' contains a ${value.constructor?.name ?? "non-plain"} value, which JSON cannot represent`);
  }
  seen.delete(value);
}

/** Walk a property path into a loaded value. */
export function selectProperty(value: unknown, property: readonly string[], reference: string): unknown {
  let current = value;
  for (const [index, key] of property.entries()) {
    if (typeof current === "string") {
      throw new ReferenceError_(`reference '${reference}' reads property '${key}' of text — text has no properties`);
    }
    if (current === null || typeof current !== "object") {
      throw new ReferenceError_(`reference '${reference}' has no '${property.slice(0, index + 1).join(".")}'`);
    }
    // OWN properties only. A transclusion is spliced into the document, so an inherited hit
    // (`$/types/user.constructor`) put a FUNCTION where a node was expected rather than reporting
    // that the file has no such property.
    current = Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined;
    if (current === undefined) {
      throw new ReferenceError_(`reference '${reference}' has no '${property.slice(0, index + 1).join(".")}'`);
    }
  }
  return current;
}
