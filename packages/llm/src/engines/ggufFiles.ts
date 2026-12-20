/**
 * GGUF FILE NAMES — how a repo's (or a cached snapshot's) `.gguf` files are told apart and gathered:
 * which are quants of the model, which parts belong together and in what order, which is the vision
 * projector, and what each is called. One function, used by both the cache reader (hfCache.ts) and the
 * hub reader (hub.ts), so a quant offered for download and the same quant found in the cache afterwards
 * always carry the same quant name, label and alias.
 *
 * Paths here are REPO paths (`UD-IQ1_S/…-00001-of-00005.gguf`, `/`-separated): the caller maps them to
 * disk or to the hub.
 */

/** A shard's name: `<stem>-00001-of-00005.gguf`. */
export const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

/** The quantization a file or folder name carries, upper-cased as llama.cpp writes it. */
const QUANT =
  /(?:^|[-_./\s])((?:UD-)?(?:IQ[1-4]_(?:XXS|XS|NL|S|M)|Q[2-8]_K_(?:XXL|XL|S|M|L)|Q[2-8]_K|Q[2-8]_[01]|TQ[12]_0|MXFP4_MOE|MXFP4|BF16|F16|F32))(?=$|[-_.\s])/i;

/** `Q4_K_M`, `UD-IQ1_S`, `MXFP4_MOE`, `BF16` — read off a file or folder name; undefined when none. */
export function quantOf(name: string): string | undefined {
  const match = QUANT.exec(baseName(name));
  return match?.[1]?.toUpperCase();
}

/** One group of files: a model's quant (its parts gathered) or another GGUF of the repo. */
export interface GgufGroup<T> {
  /** "model": a quant of the model. "extra": a drafter, an n-gram memory, a lone projector, a GGUF of something else. */
  kind: "model" | "extra";
  /** The folder it is in, `""` at the top. */
  dir: string;
  stem: string;
  /** How many parts the name says there are (1 for a file that is not split). */
  parts: number;
  /** Named as a shard (`-00001-of-00001` counts), so its parts' names are made from `stem`. */
  sharded: boolean;
  /** The parts there are, by number (1-based). */
  present: Map<number, T>;
  /** The repo path of the first part, there or not: what `llama-server -m` is given. */
  first: string;
  /** For a model, the quant its names carry (absent when none does); for an extra, its name. */
  quant?: string;
  label: string;
  alias: string;
}

export interface GgufFiles<T> {
  groups: GgufGroup<T>[];
  /** The vision projectors (`mmproj*.gguf`), in repo-path order. */
  projectors: { path: string; item: T }[];
}

export interface GroupOptions {
  /**
   * Also call "extra" a group whose name does not share the model's base name (the base most quants
   * have: `DeepSeek-V4.1-Flash-1017` of `DeepSeek-V4.1-Flash-1017-UD-IQ1_S-…`). Right for a hub repo,
   * where every file is listed; wrong for a cache snapshot, which may hold one odd file alone and would
   * then call it the model.
   */
  byBaseName?: boolean;
}

/**
 * Sort a repo's GGUFs into model quants, extras and projectors. Importance matrices are neither and are
 * left out. A split model's parts are one group keyed by folder, stem and part count.
 */
export function groupGgufs<T>(entries: Iterable<{ path: string; item: T }>, repo: string, options: GroupOptions = {}): GgufFiles<T> {
  const projectors: { path: string; item: T }[] = [];
  const groups = new Map<string, GgufGroup<T>>();
  for (const entry of entries) {
    const name = baseName(entry.path);
    const lower = name.toLowerCase();
    if (!lower.endsWith(".gguf")) continue;
    if (lower.startsWith("mmproj")) {
      projectors.push(entry);
      continue;
    }
    if (lower.includes("imatrix")) continue;
    const kind = isExtraName(lower) ? "extra" : "model";
    const dir = dirName(entry.path);
    const shard = SHARD.exec(name);
    if (shard !== null) {
      const parts = Number(shard[3]);
      const key = `${kind}\u0000${dir}\u0000${shard[1]}\u0000${parts}`;
      const group = groups.get(key) ?? blankGroup<T>(kind, dir, shard[1]!, parts, true);
      group.present.set(Number(shard[2]), entry.item);
      groups.set(key, group);
    } else {
      const group = blankGroup<T>(kind, dir, name.replace(/\.gguf$/i, ""), 1, false);
      group.present.set(1, entry.item);
      groups.set(`${entry.path}\u0000single`, group);
    }
  }

  const all = [...groups.values()];
  for (const group of all) name(group, repo);
  if (options.byBaseName) {
    const base = dominantBase(all.filter((g) => g.kind === "model"), repo);
    if (base !== undefined) {
      for (const group of all) {
        if (group.kind === "model" && baseOf(group) !== base) {
          group.kind = "extra";
          name(group, repo);
        }
      }
    }
  }
  projectors.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { groups: all, projectors };
}

/**
 * The projector to attach when a repo has several precisions of it: F16 (what llama.cpp's own docs
 * use), then BF16, then F32, then whichever sorts first.
 */
export function pickProjector<T extends { path: string }>(projectors: readonly T[]): T | undefined {
  if (projectors.length === 0) return undefined;
  const sorted = [...projectors].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return (
    sorted.find((p) => /[-_.]f16\.gguf$/i.test(p.path) && !/bf16\.gguf$/i.test(p.path)) ??
    sorted.find((p) => /bf16\.gguf$/i.test(p.path)) ??
    sorted.find((p) => /[-_.]f32\.gguf$/i.test(p.path)) ??
    sorted[0]
  );
}

/** Every part's repo path, in order, the missing ones too. */
export function partPaths(group: Pick<GgufGroup<unknown>, "dir" | "stem" | "parts" | "first" | "sharded">): string[] {
  if (!group.sharded) return [group.first];
  return Array.from({ length: group.parts }, (_, i) => joinRepo(group.dir, `${group.stem}-${pad5(i + 1)}-of-${pad5(group.parts)}.gguf`));
}

/** `unsloth/DeepSeek-V4.1-Flash-1017-GGUF` → `DeepSeek-V4.1-Flash-1017`: what labels start with. */
export function repoDisplayName(repo: string): string {
  return (repo.split("/").pop() ?? repo).replace(/-GGUF$/i, "");
}

export function joinRepo(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** A speculative-decoding drafter (`dspark-…`, `mtp-…`, `…draft…`), by its file name. */
export function isDrafterName(name: string): boolean {
  const lower = baseName(name).toLowerCase();
  return lower.startsWith("dspark-") || lower.startsWith("mtp-") || lower.includes("draft");
}

/** Not a quant of the model: a speculative-decoding drafter, an n-gram memory. */
function isExtraName(lower: string): boolean {
  if (isDrafterName(lower)) return true;
  if (lower.includes("engram")) return true;
  return false;
}

function blankGroup<T>(kind: "model" | "extra", dir: string, stem: string, parts: number, sharded: boolean): GgufGroup<T> {
  return { kind, dir, stem, parts, sharded, present: new Map(), first: "", label: "", alias: "" };
}

/** Fill in `first`, `quant`, `label` and `alias` for the group's kind. */
function name<T>(group: GgufGroup<T>, repo: string): void {
  const repoName = repoDisplayName(repo);
  group.first = group.sharded ? joinRepo(group.dir, `${group.stem}-${pad5(1)}-of-${pad5(group.parts)}.gguf`) : joinRepo(group.dir, `${group.stem}.gguf`);
  if (group.kind === "model") {
    const quant = quantOf(baseName(group.first)) ?? (group.dir !== "" ? quantOf(baseName(group.dir)) : undefined);
    if (quant !== undefined) group.quant = quant;
    else delete group.quant;
    group.label = quant !== undefined ? `${repoName} · ${quant}` : repoName;
    group.alias = safeId(quant !== undefined ? `${repoName}-${quant}` : group.stem);
  } else {
    group.quant = group.stem;
    group.label = `${repoName} · ${group.stem}`;
    group.alias = safeId(group.stem);
  }
}

/** A name's base: the stem before its quant (`DeepSeek-V4.1-Flash-1017`), compared without case or separator style. */
function baseOf(group: GgufGroup<unknown>): string {
  const match = QUANT.exec(group.stem);
  const base = match !== null ? group.stem.slice(0, match.index) : group.stem;
  return base.toLowerCase().replace(/[-_.\s]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The base most model groups share; a tie goes to the one that is the repo's own name, then the shorter. */
function dominantBase(groups: GgufGroup<unknown>[], repo: string): string | undefined {
  if (groups.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const group of groups) counts.set(baseOf(group), (counts.get(baseOf(group)) ?? 0) + 1);
  const repoBase = repoDisplayName(repo).toLowerCase().replace(/[-_.\s]+/g, "-");
  return [...counts.entries()].sort(
    ([a, n], [b, m]) => m - n || Number(b === repoBase) - Number(a === repoBase) || a.length - b.length || (a < b ? -1 : 1),
  )[0]![0];
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

function dirName(p: string): string {
  const cut = p.lastIndexOf("/");
  return cut < 0 ? "" : p.slice(0, cut);
}

export function safeId(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

function pad5(n: number): string {
  return String(n).padStart(5, "0");
}
