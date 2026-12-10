/**
 * A host's js/ts function modules: what has been approved, whether a module may run, what a bundle
 * reaches, and what a run is frozen to (SPEC §7.5.5). hw supplies the mechanisms (the symbol index,
 * hashing, the closure walk, the freeze); this is the half every host wrote around them: a writable,
 * signed approval store ({@link Approvals}, {@link fileApprovals}), the gate it makes, the built-in
 * layer's exemption, telling an unapproved module from a typo, and the questions a prompt asks.
 *
 * Lifted from JaiRA (`persistence/src/userModules.ts`, mist-weaver-framework R8). What stays with an
 * app is where its roots are, where its store lives, and its process-wide pair.
 *
 * ## An unknown file is an unapproved file
 *
 * A NEW file earlier on the search path changes which module a symbol resolves to without modifying
 * anything that already existed. "Known files must match" does not cover that; only "unknown means
 * unapproved" does. So a store answers `undefined` for a file it has never seen, and both the index
 * and the freeze treat that as no.
 */
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { freezeModules, moduleHash, pendingApprovals, type ApprovalStore, type FrozenModules, type PendingApproval } from "./integrity.js";
import { createSymbolIndex } from "./moduleIndex.js";
import { prepareModules } from "./moduleLoader.js";
import type { SymbolIndex, Vfs } from "./reference.js";
import type { ScriptModuleOptions } from "./scriptRun.js";
import { createUserFunctions, type UserFunctions } from "./userFunctions.js";
import type { WorkflowBundle } from "./format.js";

/** Absolute, forward-slashed — the one spelling a hash, an approval and a require path agree on. */
export function canonicalModulePath(file: string): string {
  return resolvePath(file).replace(/\\/g, "/");
}

/**
 * Whether a module may run, by a store: approved, and unchanged since.
 *
 * Both `undefined`s are refusals and neither may cancel the other: a file that has never been
 * approved has no stored hash, and one that cannot be read has no current hash. Comparing them
 * directly would make an unreadable, never-approved file compare EQUAL and contribute.
 */
export function approvalGate(approvals: ApprovalStore, vfs: Vfs): (file: string) => boolean {
  return (file) => {
    const stored = approvals.approved(file);
    if (stored === undefined) return false;
    const actual = currentModuleHash(vfs, file);
    return actual !== undefined && actual === stored;
  };
}

// --- The approval store -------------------------------------------------------

/**
 * The tag that turns a stored pair into a claim somebody made.
 *
 * Over the path AND the hash, separated by a byte that occurs in neither: tagging the hash alone
 * would let a valid row be moved to another path, which is exactly the substitution this exists to
 * stop — approve a harmless `notes.ts`, then point that approval at the module a workflow calls.
 *
 * Not a whole-table MAC, and that limit is worth stating rather than hiding: a row kept from before
 * a revoke still verifies if it is put back. Closing that needs a counter the store can trust, and
 * somewhere to keep it that the same attacker cannot roll back.
 */
export function approvalMac(key: Buffer, path: string, hash: string): string {
  return createHmac("sha256", key).update(`${path}\u0000${hash}`).digest("hex");
}

/**
 * The machine-local record of what may run: one entry per file, each signed ({@link approvalMac}).
 * {@link fileApprovals} keeps it in a JSON file; a host may keep it anywhere (JaiRA: a table in its
 * machine-global database). An approval is keyed by ABSOLUTE PATH and spans every project on the
 * disk, so it belongs to the machine rather than to any one project.
 *
 * The MAC is the other half: an entry is a claim about what a person agreed to, and a claim is worth
 * only as much as what signs it. Writing into the store is not the same as being approved.
 */
export interface Approvals extends ApprovalStore {
  /** Record this file's current bytes as approved. */
  approve(file: string, hash: string): void;
  /** Forget a file, so it is unknown again — and therefore unapproved. */
  revoke(file: string): void;
  /** Everything approved AND verified, for a UI that lists it. */
  all(): ReadonlyMap<string, string>;
  /**
   * Rows that are present but do not verify, for a caller that wants to say so.
   *
   * Separate from {@link all} rather than folded into it, because they are opposite facts: one is
   * what may run, and this is what something put in the table without the key. Reporting them
   * together would present an attempted forgery as an approval.
   */
  unverified(): readonly string[];
  close(): void;
}

/**
 * Whether a module file is the app's OWN code — under the app's built-in layer — and
 * therefore not something a person is asked to approve.
 *
 * The whole layer rather than its `functions/` alone: the decision names `$SYSTEM/functions` because
 * that is where a callee lives, but a shipped function that imports a helper from beside it would
 * otherwise put an approval prompt in front of somebody for code that came in the same installer.
 *
 * By LOCATION, and only by location. A person's `functions/text.ts` that shadows a shipped
 * `text.ts` is a different file at a different path, so it is not under this directory and is gated
 * exactly as it always was; being a copy of trusted bytes does not make a file trusted, because the
 * next edit to it is nobody's but theirs.
 *
 * Compared on the canonical spelling with a trailing slash, so `…/builtin-evil/x.ts` is not "under"
 * `…/builtin`. Case-insensitive on Windows only, where the two spellings are
 * one directory — the same rule `sessionKey` follows.
 */
export function isBuiltInModule(file: string, builtInDir: string): boolean {
  const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
  const root = `${fold(canonicalModulePath(builtInDir))}/`;
  return fold(canonicalModulePath(file)).startsWith(root);
}

/**
 * An approval store that answers YES for the built-in layer's modules and defers for everything else.
 *
 * The exemption is expressed as a store rather than as a branch at each gate because there are three
 * gates — the symbol index, the pending-approvals walk and the freeze — and two of them live
 * upstream, where the only seam is `ApprovalStore.approved`. Answering with the file's CURRENT hash
 * is what "exempt" means in that contract: whatever bytes ship are the bytes agreed to, so an app
 * upgrade that changes a built-in function does not put a prompt in front of anybody.
 *
 * A file that cannot be read has no current hash and is answered `undefined` — unapproved — which is
 * the conservative reading the rest of this module takes of "cannot tell".
 *
 * Only `approved` is widened. `all` and `unverified` still describe the PERSON's table: a settings
 * page listing what they agreed to run should not list code they were never asked about.
 */
export function trustingBuiltIn(approvals: Approvals, builtInDir: string, vfs: Vfs): Approvals {
  return {
    ...approvals,
    approved: (file) =>
      isBuiltInModule(file, builtInDir) ? currentModuleHash(vfs, file) : approvals.approved(file),
  };
}

export interface UserModules {
  symbols: SymbolIndex;
  /**
   * The same index with NO approval gate — for diagnosis, never for resolution.
   *
   * Building it executes nothing (§7.5.4): it parses declarations to learn which file WOULD supply a
   * symbol. That is the one question the gated index structurally cannot answer, and without it an
   * unapproved module is indistinguishable from a typo — see {@link watchingForUnapproved}.
   */
  openSymbols: SymbolIndex;
  userFunctions: UserFunctions;
  approvals: Approvals;
  /** The require path modules resolve each other along — the search path plus its `node_modules`. */
  requirePath: readonly string[];
  vfs: Vfs;
  /**
   * The search path itself, canonical — where a workflow SCRIPT's imported state is named from
   * (`workflowScripts.ts`): a file's state id is its path under whichever entry holds it.
   */
  searchPath: readonly string[];
  /** The `$`-roots an import may name (JaiRA: `$JAIRA`, `$PROJECT`, `$BASE`, `$SYSTEM`) — as a reference's. */
  roots: Readonly<Record<string, string>>;
  /** Whether a module may run: approved, and unchanged since (SPEC §7.5.5) — the gate the index applies. */
  approved: (file: string) => boolean;
}

/**
 * A run's script options, with every module its snapshot FROZE approved for that run — each one whose
 * file on disk still compiles to exactly the frozen code.
 *
 * A module is frozen only once the gate let it through (`snapshotWithModules`: approved, or the
 * built-in layer's), so the frozen list is what this run was agreed to run. The gate asked at RESUME is
 * another process's, though, and it trusts the built-in layer by LOCATION — its own. A run started by
 * one build and resumed by another (JaiRA for Windows' Release and Dev engines, the installed app and
 * the dev app) imports its built-in helper from the first build's folder, which is no layer of the
 * second's and was never asked about: refused (2026-12-04, every "Review a conversation" waiting on
 * "Apply this change?" when another build took over the engine — `'…/x64/Release/engine/builtin/
 * workflows/improve/author.ts' is not approved to run`).
 *
 * Only an unchanged file: compiling it again and comparing with the frozen emit is what keeps an edit
 * since the freeze a question, as it is for any module.
 */
export async function withFrozenApprovals(options: ScriptModuleOptions | undefined, frozen: ReadonlyMap<string, string>): Promise<ScriptModuleOptions | undefined> {
  if (options === undefined || frozen.size === 0 || options.approved === undefined || options.vfs === undefined) return options;
  const gate = options.approved;
  const held = new Set<string>();
  for (const [source, emitted] of frozen) {
    const file = canonicalModulePath(source);
    if (gate(file)) continue;
    try {
      // Compiled, never run: the closure is walked for its imports, and nothing executes here.
      const again = await prepareModules([file], { vfs: options.vfs, requirePath: options.requirePath ?? [], ...(options.roots !== undefined ? { roots: options.roots } : {}) });
      if (again.emitted.get(file) === emitted) held.add(file);
    } catch {
      // Gone, unreadable or no longer compiling: not the frozen code, so the gate's answer stands.
    }
  }
  if (held.size === 0) return options;
  return { ...options, approved: (file) => held.has(canonicalModulePath(file)) || gate(file) };
}

export function currentModuleHash(vfs: Vfs, file: string): string | undefined {
  const source = vfs.read(file);
  return source === undefined ? undefined : moduleHash(source);
}

// --- Telling an unapproved module apart from a typo ---------------------------

/** A symbol a load ASKED FOR and the gate withheld, with the file that would have answered it. */
export interface WithheldSymbol {
  /** The dotted name as the expression wrote it — `confidence.score`. */
  symbol: string;
  /** The file that declares it, which is the file awaiting a decision. */
  file: string;
}

/** Watches one load, and answers what the approval gate cost it. */
export interface UnapprovedWatch {
  /** The index to hand the loader in place of the gated one. */
  symbols: SymbolIndex;
  /** What was withheld and never resolved anywhere else. Read after the load, however it ended. */
  withheld(): WithheldSymbol[];
}

/**
 * Wrap the gated index so one load records what the gate cost it.
 *
 * The problem this solves is the one that makes the feature necessary at all. An unapproved module
 * contributes no symbol, so `confidence.score` resolves to nothing, so the expression fails to lower
 * and the whole bundle fails to LOAD — which means there is no bundle to walk and
 * {@link moduleEntriesOf} has nothing to report. The load has to say what it wanted while it is
 * failing, because afterwards nobody can reconstruct it.
 *
 * ## Two ways to be wrong, and what rules them out
 *
 * **A typo must not become an approval prompt.** A name missing from BOTH indexes is left alone to
 * fail as one; only a name the ungated index can place is recorded. `confidence.nope` stays "not a
 * known operation"; `confidence.score` becomes a file to approve.
 *
 * **A miss is not a failure.** Resolution walks the search path directory by directory, so missing
 * in the first is the ORDINARY way of finding something in the second — and an unapproved
 * `$PROJECT/functions/text.ts` shadowed by an approved `$BASE/functions/text.ts` would otherwise be
 * reported as blocking a load it did not block. So hits are tracked alongside misses and subtracted
 * at the end: a symbol that resolved anywhere resolved.
 *
 * The gated answer is returned UNCHANGED in every case. This observes resolution, it does not
 * participate in it — nothing here can make an unapproved symbol resolve.
 */
export function watchingForUnapproved(modules: UserModules): UnapprovedWatch {
  const missed = new Map<string, string>();
  const resolved = new Set<string>();
  return {
    symbols: (dir, symbol) => {
      const name = symbol.join(".");
      const gated = modules.symbols(dir, symbol);
      if (gated.found) {
        resolved.add(name);
        return gated;
      }
      if (!missed.has(name)) {
        const open = modules.openSymbols(dir, symbol);
        if (open.found) missed.set(name, canonicalModulePath(open.file));
      }
      return gated;
    },
    withheld: () =>
      [...missed]
        .filter(([name]) => !resolved.has(name))
        .map(([symbol, file]) => ({ symbol, file }))
        .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)),
  };
}

// --- Which modules a bundle actually reaches ----------------------------------

/** The prefix `userFunctionRef` gives every resolved module symbol. */
const USER_REF = "user:";
/** An embedded body's pseudo-path — a module with no file behind it. */
const BODY_PSEUDO_PATH = "<body>/";

/**
 * The module FILES this bundle calls into, as absolute paths.
 *
 * Read off the resolved states rather than off `UserFunctions.entries`, and the difference matters:
 * the facade accumulates every symbol resolved for the life of the process, so a second workflow
 * loaded in the same app would be frozen against the first one's modules as well as its own.
 *
 * An EMBEDDED body is deliberately excluded. Its pseudo-path names no file to hash, and it needs
 * none: the body is part of the document, so it is inlined into the resolved state and already
 * inside the snapshot hash (SPEC §7.5.1).
 */
export function moduleEntriesOf(bundle: WorkflowBundle): string[] {
  const files = new Set(userFunctionRefsOf(bundle).map((ref) => ref.file));
  // A workflow SCRIPT's imported code runs when its states do (hw SCRIPTS.md §13), so it is gated
  // and frozen exactly as a function module is. The script's own code is not here: it is carried in
  // its documents, and so is inside the snapshot hash already, as an embedded body is.
  for (const state of Object.values(bundle.states)) {
    for (const file of (state as { generated?: { modules?: readonly string[] } }).generated?.modules ?? []) files.add(canonicalModulePath(file));
  }
  return [...files].sort();
}

/**
 * The workflow SCRIPTS a bundle's states were compiled from , each once, sorted.
 *
 * A script's own code is carried in its documents and so is inside the snapshot hash — but it RUNS, in
 * this process, like a function module does. A file whose content nobody approved (one a person just
 * edited, or one an improver wrote) is therefore asked about before it runs, by the same content-hash
 * approval a module gets ({@link scriptApprovalsFor}). The built-in layer's scripts are exempt, as its
 * modules are.
 */
export function scriptFilesOf(bundle: WorkflowBundle): string[] {
  const files = new Set<string>();
  for (const state of Object.values(bundle.states)) {
    const from = (state as { generated?: { from?: unknown } }).generated?.from;
    if (typeof from === "string" && from.length > 0) files.add(canonicalModulePath(from));
  }
  return [...files].sort();
}

/**
 * The scripts among `files` whose current content is not the approved one — as the approvals a prompt
 * shows: the file, its hash and its whole source, and the hash approved before, when there was one.
 * The script's own text only: what it IMPORTS is a module, gated by {@link moduleApprovalsFor}.
 */
export function scriptApprovalsFor(modules: ModuleGate, files: readonly string[]): ModuleApproval[] {
  const out: ModuleApproval[] = [];
  for (const file of files) {
    const source = modules.vfs.read(file);
    if (source === undefined) continue;
    const hash = moduleHash(source);
    const approved = modules.approvals.approved(file);
    if (approved === hash) continue;
    out.push({ file, hash, source, ...(approved !== undefined ? { previousHash: approved } : {}) });
  }
  return out;
}

/** One `user:` reference a bundle makes, split back into the file and the symbol inside it. */
export interface UserFunctionRef {
  /** The registry key exactly as the lowered operation spells it — `user:<file>#<a.b>`. */
  ref: string;
  /** The module file, absolute and forward-slashed. */
  file: string;
  /** The dotted property path as segments — `confidence.score` is `["confidence", "score"]`. */
  property: string[];
}

/**
 * Every module FUNCTION this bundle calls, by reference, each once, in the order first met.
 *
 * The walk {@link moduleEntriesOf} always did, keeping the symbol instead of dropping it. Read off the
 * resolved states for the reason that function gives — the facade accumulates for the life of the
 * process, and this is about ONE bundle. Embedded bodies are skipped here as they are there: a body
 * is compiled from text the document carries, and re-resolving it takes that text, which a
 * reference does not hold.
 */
export function userFunctionRefsOf(bundle: WorkflowBundle): UserFunctionRef[] {
  const out = new Map<string, UserFunctionRef>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const ref = record.functionRef;
    if (typeof ref === "string" && ref.startsWith(USER_REF) && !out.has(ref)) {
      const withoutPrefix = ref.slice(USER_REF.length);
      const hash = withoutPrefix.indexOf("#");
      const file = hash < 0 ? withoutPrefix : withoutPrefix.slice(0, hash);
      const property = hash < 0 ? [] : withoutPrefix.slice(hash + 1).split(".").filter((part) => part.length > 0);
      if (file.length > 0 && !file.startsWith(BODY_PSEUDO_PATH)) out.set(ref, { ref, file, property });
    }
    for (const value of Object.values(record)) walk(value);
  };
  walk(bundle.states);
  return [...out.values()];
}

/**
 * Make the facade hold an entry for every module function this bundle names.
 *
 * `UserFunctions.entries` is filled by RESOLUTION — the loader asking for `confidence.score` while it
 * lowers a binding — and a run does not always load. A task pinned to a snapshot reads the resolved
 * definition back and resolves nothing, and a pair rebuilt after an approval starts with nothing in
 * it; either way a host that merges `entries` into its registry merges an empty map, and the run fails
 * at the first call with "no function is registered" about a function that is approved, frozen and
 * sitting in the snapshot. Seen live on a re-run of an already-pinned task. So a host asks for each
 * reference by name before it merges, which is the same resolution the loader would have done —
 * type-checked, cached per reference, executing nothing (SPEC §7.5.4) — and idempotent where a load
 * already did it.
 *
 * Returns how many references were resolved. Throws where the loader would have: a module that no
 * longer reads or types is a run that cannot start, and the message names the file.
 */
export function resolveUserFunctions(modules: UserModules, bundle: WorkflowBundle): number {
  const refs = userFunctionRefsOf(bundle);
  for (const { file, property } of refs) modules.userFunctions.operationFor(file, property);
  return refs.length;
}

// --- Approval and the freeze --------------------------------------------------




/**
 * What a workflow reaches that has not been agreed to.
 *
 * Runs the closure walk with no gate — which is safe because preparing does not execute anything —
 * so the answer covers a module's imports as well as the module a state names.
 */
export async function approvalsPending(modules: ModuleGate, entries: readonly string[]): Promise<PendingApproval[]> {
  return pendingApprovals(entries.map(canonicalModulePath), {
    vfs: modules.vfs,
    requirePath: modules.requirePath,
    approvals: modules.approvals,
  });
}

/**
 * The withheld symbols alone, as approvals — no closure walk, and therefore SYNCHRONOUS.
 *
 * For the lint surface, which is sync all the way down to the host's handler and would have to become
 * async to reach {@link moduleApprovalsFor}. What it gives up is a module's own imports: a file
 * reached only by `import` of a withheld file is not listed here. That is the honest boundary for
 * lint — it reports the files this workflow NAMES — and the run gate, which is async anyway, walks
 * the rest before anybody is asked to answer.
 */
export function withheldApprovalsOf(modules: UserModules, withheld: readonly WithheldSymbol[]): ModuleApproval[] {
  const byFile = new Map<string, Set<string>>();
  for (const { file, symbol } of withheld) {
    const canonical = canonicalModulePath(file);
    const known = byFile.get(canonical) ?? new Set<string>();
    known.add(symbol);
    byFile.set(canonical, known);
  }
  const out: ModuleApproval[] = [];
  for (const [file, symbols] of [...byFile].sort()) {
    const source = modules.vfs.read(file);
    // A file the index placed but the vfs cannot re-read has been deleted mid-lint. Dropping it is
    // right: there is nothing left to approve, and the load error it caused is now the true answer.
    if (source === undefined) continue;
    const previousHash = modules.approvals.approved(file);
    out.push({
      file,
      hash: moduleHash(source),
      source,
      ...(previousHash !== undefined ? { previousHash } : {}),
      symbols: [...symbols].sort(),
    });
  }
  return out;
}

/**
 * Everything a person would have to agree to before this workflow could run, as a prompt sees it.
 *
 * Takes both halves because the two ways a workflow reaches an unapproved module produce different
 * evidence and neither covers the other:
 *
 *  - `entries` are the files a LOADED bundle names, from {@link moduleEntriesOf}. Available only
 *    when the bundle loaded, which it does when the module is approved and one of its imports is not.
 *  - `withheld` is what {@link watchingForUnapproved} caught during a load that FAILED. Available
 *    only when it failed, which is the ordinary case of a module nobody has approved yet.
 *
 * Either way the closure walk runs over the union, so an import two files deep is on the list before
 * anybody is asked rather than after they answer the first prompt.
 */
export async function moduleApprovalsFor(
  modules: ModuleGate,
  entries: readonly string[],
  withheld: readonly WithheldSymbol[] = [],
): Promise<ModuleApproval[]> {
  const calls = new Map<string, Set<string>>();
  for (const { file, symbol } of withheld) {
    const canonical = canonicalModulePath(file);
    const known = calls.get(canonical) ?? new Set<string>();
    known.add(symbol);
    calls.set(canonical, known);
  }
  const roots = [...new Set([...entries.map(canonicalModulePath), ...calls.keys()])];
  if (roots.length === 0) return [];
  const pending = await approvalsPending(modules, roots);
  return pending
    .map((entry): ModuleApproval => {
      const symbols = [...(calls.get(canonicalModulePath(entry.file)) ?? [])].sort();
      return {
        file: canonicalModulePath(entry.file),
        hash: entry.hash,
        source: entry.source,
        ...(entry.previousHash !== undefined ? { previousHash: entry.previousHash } : {}),
        // Omitted rather than empty where nothing named it: a file reached only as an import has no
        // call site, and an empty array reads as "called with no symbols", which is not the same.
        ...(symbols.length > 0 ? { symbols } : {}),
      };
    })
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/**
 * Freeze every module this run reaches, refusing before anything executes if one is unapproved.
 *
 * An error and not a prompt, deliberately: a run is not the moment to be deciding what code to
 * trust. The caller's job is to have asked first — {@link approvalsPending} is how.
 */
export async function freezeForRun(modules: ModuleGate, entries: readonly string[]): Promise<FrozenModules> {
  return freezeModules(entries.map(canonicalModulePath), {
    vfs: modules.vfs,
    requirePath: modules.requirePath,
    approvals: modules.approvals,
  });
}


// --- What every host shares ----------------------------------------------------

/** What gating, freezing and running a script's code — or a module's — needs. */
export type ModuleGate = Pick<UserModules, "vfs" | "requirePath" | "approvals">;

/**
 * One js/ts module file a workflow reaches that nobody has agreed to run, as a prompt shows it: hw's
 * {@link PendingApproval} with the symbols the workflow calls out of it, where they are known, and
 * where it runs when not in the engine.
 */
export interface ModuleApproval extends PendingApproval {
  /** Empty for a file reached only as an IMPORT of another module: nothing names it directly. */
  symbols?: readonly string[];
  /** `window` for a UI function (hw-ui): a component the host's window mounts with its own privileges. */
  runsIn?: "window";
}

/** A signed approval as {@link fileApprovals} keeps it. */
interface StoredApproval {
  hash: string;
  mac: string;
  approvedAt: number;
}

/**
 * The approval store in one JSON file, each entry signed with `key` ({@link approvalMac}): the default
 * a host without a database uses. The key is asked for only once there is an entry to verify or one to
 * write, so a store nobody uses never unwraps a secret. Read fresh at each question, as another process
 * may have approved something since; written whole, through a temporary file and a rename.
 */
export function fileApprovals(options: { file: string; key: () => Buffer }): Approvals {
  let cached: Buffer | undefined;
  const key = (): Buffer => (cached ??= options.key());
  const read = (): Record<string, StoredApproval> => {
    if (!existsSync(options.file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(options.file, "utf8")) as unknown;
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, StoredApproval>) : {};
    } catch {
      // A store that does not parse approves nothing: the conservative reading of "cannot tell".
      return {};
    }
  };
  const write = (entries: Record<string, StoredApproval>): void => {
    mkdirSync(dirname(options.file), { recursive: true });
    const staged = `${options.file}.${process.pid}.tmp`;
    writeFileSync(staged, `${JSON.stringify(entries, null, 2)}
`);
    renameSync(staged, options.file);
  };
  const verified = (): Map<string, string> => {
    const out = new Map<string, string>();
    const entries = Object.entries(read());
    if (entries.length === 0) return out;
    const k = key();
    for (const [path, entry] of entries) if (entry.mac === approvalMac(k, path, entry.hash)) out.set(path, entry.hash);
    return out;
  };
  return {
    approved: (file) => verified().get(canonicalModulePath(file)),
    approve: (file, hash) => {
      const path = canonicalModulePath(file);
      write({ ...read(), [path]: { hash, mac: approvalMac(key(), path, hash), approvedAt: Date.now() } });
    },
    revoke: (file) => {
      const entries = read();
      delete entries[canonicalModulePath(file)];
      write(entries);
    },
    all: () => verified(),
    unverified: () => {
      const entries = Object.entries(read());
      if (entries.length === 0) return [];
      const k = key();
      return entries.filter(([path, entry]) => entry.mac !== approvalMac(k, path, entry.hash)).map(([path]) => path);
    },
    close: () => undefined,
  };
}

/** Where a host's modules resolve, and the store that says which may run. */
export interface UserModulesOptions {
  vfs: Vfs;
  approvals: Approvals;
  /** The search path, canonical. */
  searchPath: readonly string[];
  /** The search path plus its `node_modules` (hw's `requirePathFor`). */
  requirePath: readonly string[];
  roots: Readonly<Record<string, string>>;
}

/**
 * Build the pair a host resolves and runs user functions with: the gated symbol index, the ungated one
 * for diagnosis, and the function facade. Async once (the TypeScript compiler is awaited) and
 * synchronous after, so a host builds it at start and keeps it; a rebuild is how a new file is seen.
 */
export async function buildUserModules(options: UserModulesOptions): Promise<UserModules> {
  const { vfs, approvals, searchPath, requirePath, roots } = options;
  // One parse cache behind both indexes: they read the very same files.
  const cache: NonNullable<Parameters<typeof createSymbolIndex>[0]["cache"]> = new Map();
  // The gate, where it can be applied without lying about resolution: an unapproved file contributes
  // no symbol, so it cannot capture a name a later approved file would answer.
  const approved = approvalGate(approvals, vfs);
  const symbols = await createSymbolIndex({ vfs, approved, cache });
  const openSymbols = await createSymbolIndex({ vfs, cache });
  const userFunctions = await createUserFunctions({ vfs, requirePath });
  return { symbols, openSymbols, userFunctions, approvals, requirePath, vfs, searchPath, roots, approved };
}
