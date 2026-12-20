/**
 * CACHED MODELS — the GGUFs already in Hugging Face's cache, so a model another program downloaded (a
 * 200 GB one, say, that Unsloth Studio or `huggingface-cli` fetched overnight) is offered as it is
 * rather than fetched again.
 *
 * The cache's layout is Hugging Face's, and this only reads it:
 *
 *   <cache>/models--<org>--<name>/
 *     refs/main                     the commit `main` pointed at when last fetched
 *     snapshots/<commit>/…          the repo's files at that commit: links into ../../blobs/ (real
 *                                   copies on Windows without symlink rights)
 *     blobs/<sha>[.incomplete]      the bytes; `.incomplete` while a download is under way
 *
 * A model split into parts (`…-00001-of-00005.gguf`) is ONE model here: llama-server is handed the first
 * part and finds the rest, and a part that is missing makes the whole thing unusable, which `complete`
 * says. GGUFs that are not models on their own — vision projectors, importance matrices, speculative
 * drafters — are left out, the projector attached to the models beside it.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { CachedGguf, MachineInfo, ModelFit } from "./types.js";

export interface FindCachedOptions {
  env: Record<string, string | undefined>;
  home: string;
  /** Cache folders to read instead of the ones {@link huggingFaceCacheDirs} finds (tests). */
  dirs?: string[];
}

/** How deep under a snapshot GGUFs are looked for: repos put each quant in a folder (`UD-IQ1_S/`),
 *  some a level further (`BF16/part/`); deeper than three is not a layout anyone publishes. */
const SNAPSHOT_DEPTH = 3;

/**
 * Hugging Face's cache folders, in the order its own library resolves them: `HF_HUB_CACHE`, then
 * `$HF_HOME/hub`, then `$XDG_CACHE_HOME/huggingface/hub`, then `~/.cache/huggingface/hub`. All of them,
 * not just the first: one program may have run with `HF_HOME` set and another without. Only folders
 * that exist, each once.
 */
export function huggingFaceCacheDirs(env: Record<string, string | undefined>, home: string): string[] {
  const candidates: string[] = [];
  const hubCache = env["HF_HUB_CACHE"] ?? env["HUGGINGFACE_HUB_CACHE"];
  if (hubCache) candidates.push(hubCache);
  if (env["HF_HOME"]) candidates.push(path.join(env["HF_HOME"], "hub"));
  if (env["XDG_CACHE_HOME"]) candidates.push(path.join(env["XDG_CACHE_HOME"], "huggingface", "hub"));
  candidates.push(path.join(home, ".cache", "huggingface", "hub"));

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of candidates) {
    if (!isDir(dir)) continue;
    const key = sameKey(realOr(dir));
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

/** Every GGUF model in the cache, a split model's parts gathered into one. Never throws. */
export function findCachedGgufs(options: FindCachedOptions): CachedGguf[] {
  const dirs = options.dirs ?? huggingFaceCacheDirs(options.env, options.home);
  const models: CachedGguf[] = [];
  const seenRepos = new Set<string>();
  for (const cache of dirs) {
    for (const entry of safeReaddir(cache)) {
      if (!entry.isDirectory() || !entry.name.startsWith("models--")) continue;
      const repo = repoOf(entry.name);
      if (repo === undefined) continue;
      // The same repo in two caches (HF_HOME set for one program, not another): the first cache wins.
      if (seenRepos.has(repo.toLowerCase())) continue;
      seenRepos.add(repo.toLowerCase());
      models.push(...modelsInRepo(path.join(cache, entry.name), repo));
    }
  }
  return models;
}

/** `models--unsloth--DeepSeek-V4.1-Flash-1017-GGUF` → `unsloth/DeepSeek-V4.1-Flash-1017-GGUF`. */
function repoOf(folder: string): string | undefined {
  const rest = folder.slice("models--".length);
  const cut = rest.indexOf("--");
  if (cut <= 0) return undefined;
  return `${rest.slice(0, cut)}/${rest.slice(cut + 2).replace(/--/g, "/")}`;
}

/**
 * The models in one repo's snapshots. The one `refs/main` names comes first; any other snapshot (an
 * older commit, or one fetched by revision) adds only GGUFs the first did not have — the same file name
 * at an older commit is the same model, superseded.
 */
function modelsInRepo(repoDir: string, repo: string): CachedGguf[] {
  const snapshotsDir = path.join(repoDir, "snapshots");
  const snapshots = safeReaddir(snapshotsDir)
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  if (snapshots.length === 0) return [];
  let main: string | undefined;
  try {
    main = readFileSync(path.join(repoDir, "refs", "main"), "utf8").trim();
  } catch {
    main = undefined;
  }
  const mtime = (name: string) => {
    try {
      return statSync(path.join(snapshotsDir, name)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const ordered = [...snapshots].sort((a, b) => (a === main ? -1 : b === main ? 1 : mtime(b) - mtime(a)));

  const models: CachedGguf[] = [];
  const seen = new Set<string>();
  for (const revision of ordered) {
    for (const model of modelsInSnapshot(path.join(snapshotsDir, revision), repo, revision)) {
      const key = path.relative(path.join(snapshotsDir, revision), model.path).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(model);
    }
  }
  return models;
}

/** A shard's name: `<stem>-00001-of-00005.gguf`. */
const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

function modelsInSnapshot(snapshot: string, repo: string, revision: string): CachedGguf[] {
  const ggufs = walk(snapshot, SNAPSHOT_DEPTH);
  const projectors: string[] = [];
  /** Keyed by folder + stem + part count; a plain file is its own group. */
  const groups = new Map<string, { dir: string; stem: string; parts: number; present: Map<number, string> }>();
  for (const file of ggufs) {
    const name = path.basename(file);
    const lower = name.toLowerCase();
    if (lower.startsWith("mmproj")) {
      projectors.push(file);
      continue;
    }
    if (!isModelName(lower)) continue;
    const dir = path.dirname(file);
    const shard = SHARD.exec(name);
    if (shard !== null) {
      const parts = Number(shard[3]);
      const key = `${dir}\u0000${shard[1]}\u0000${parts}`;
      const group = groups.get(key) ?? { dir, stem: shard[1]!, parts, present: new Map() };
      group.present.set(Number(shard[2]), file);
      groups.set(key, group);
    } else {
      groups.set(`${file}\u0000single`, { dir, stem: name.replace(/\.gguf$/i, ""), parts: 1, present: new Map([[1, file]]) });
    }
  }

  const mmproj = pickProjector(projectors);
  const repoName = (repo.split("/").pop() ?? repo).replace(/-GGUF$/i, "");
  const models: CachedGguf[] = [];
  for (const group of groups.values()) {
    const indexes: number[] = [];
    const files: string[] = [];
    let size = 0;
    for (const index of [...group.present.keys()].sort((a, b) => a - b)) {
      const file = group.present.get(index)!;
      const bytes = fileSize(file);
      if (bytes === undefined) continue; // a link into a blob that is not there (yet)
      size += bytes;
      indexes.push(index);
      files.push(file);
    }
    if (files.length === 0) continue;
    const sharded = group.parts > 1 || SHARD.test(path.basename(files[0]!));
    // The FIRST part is what llama-server is given, even while it is the one still missing.
    const first = sharded ? path.join(group.dir, `${group.stem}-${pad5(1)}-of-${pad5(group.parts)}.gguf`) : files[0]!;
    const complete = indexes.length === group.parts && indexes.every((n, i) => n === i + 1);
    const quant = quantOf(path.basename(first)) ?? quantOf(path.basename(group.dir));
    const label = quant !== undefined ? `${repoName} · ${quant}` : repoName;
    const alias = safeId(quant !== undefined ? `${repoName}-${quant}` : group.stem);
    models.push({
      repo,
      revision,
      ...(quant !== undefined ? { quant } : {}),
      files,
      path: first,
      parts: group.parts,
      complete,
      sizeBytes: size,
      ...(mmproj !== undefined ? { mmproj } : {}),
      label,
      alias,
    });
  }
  return models.sort((a, b) => a.path.localeCompare(b.path));
}

/** Not a model on its own: an importance matrix, a speculative-decoding drafter, an n-gram memory. */
function isModelName(lower: string): boolean {
  if (lower.includes("imatrix")) return false;
  if (lower.startsWith("dspark-") || lower.includes("draft")) return false;
  if (lower.includes("engram")) return false;
  return true;
}

/** The projector to attach when a repo has several precisions of it: F16 (what llama.cpp's own docs
 *  use), then BF16, then whichever sorts first. */
function pickProjector(files: string[]): string | undefined {
  if (files.length === 0) return undefined;
  const sorted = [...files].sort();
  return (
    sorted.find((f) => /[-_.]f16\.gguf$/i.test(f) && !/bf16\.gguf$/i.test(f)) ?? sorted.find((f) => /bf16\.gguf$/i.test(f)) ?? sorted[0]
  );
}

/** Every `.gguf` under `root`, `depth` folders down, links followed (they are how the cache works). */
function walk(root: string, depth: number): string[] {
  const out: string[] = [];
  for (const entry of safeReaddir(root)) {
    const full = path.join(root, entry.name);
    const lower = entry.name.toLowerCase();
    if (lower.endsWith(".incomplete")) continue;
    let directory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        directory = statSync(full).isDirectory();
      } catch {
        directory = false; // a dangling link: a part not yet downloaded, if a GGUF
      }
    }
    if (directory) {
      if (depth > 0) out.push(...walk(full, depth - 1));
    } else if (lower.endsWith(".gguf")) {
      out.push(full);
    }
  }
  return out;
}

/** The quantization a file or folder name carries, upper-cased as llama.cpp writes it. */
const QUANT =
  /(?:^|[-_./\s])((?:UD-)?(?:IQ[1-4]_(?:XXS|XS|NL|S|M)|Q[2-8]_K_(?:XXL|XL|S|M|L)|Q[2-8]_K|Q[2-8]_[01]|TQ[12]_0|MXFP4_MOE|MXFP4|BF16|F16|F32))(?=$|[-_.\s])/i;

/** `Q4_K_M`, `UD-IQ1_S`, `MXFP4_MOE`, `BF16` — read off a file or folder name; undefined when none. */
export function quantOf(name: string): string | undefined {
  const match = QUANT.exec(path.basename(name));
  return match?.[1]?.toUpperCase();
}

/** llama.cpp's own buffers beyond the weights: the KV cache at a modest context, compute scratch. */
const RUNTIME_OVERHEAD = 1.5e9;
/** Apple silicon's GPU may wire about three quarters of unified memory by default. */
const APPLE_GPU_SHARE = 0.75;
/** What of system memory a model may take before the machine itself starts to swap. */
const MEMORY_SHARE = 0.9;

/**
 * Where a model of `sizeBytes` would run on this machine: wholly in the GPU, split between the GPU and
 * memory (llama.cpp's `--fit` places what fits on the GPU and the rest in memory), or — larger than both
 * together — memory-mapped and read from disk as it runs, which works but slowly.
 */
export function modelFit(sizeBytes: number, machine: MachineInfo): ModelFit {
  const size = bytesInWords(sizeBytes);
  const apple = machine.gpus.some((g) => g.vendor === "apple");
  if (apple) {
    const gpu = machine.memoryBytes * APPLE_GPU_SHARE;
    if (sizeBytes + RUNTIME_OVERHEAD <= gpu) {
      return { where: "gpu", says: `${size} fits in the ${memoryInWords(gpu)} of memory the GPU can use` };
    }
    if (sizeBytes <= machine.memoryBytes * MEMORY_SHARE) {
      return { where: "memory", says: `${size} is more than the GPU's share of memory: llama.cpp puts what it can on the GPU and the rest in memory` };
    }
    return {
      where: "disk",
      says: `${size} is more than this machine's ${memoryInWords(machine.memoryBytes)} of memory: it is read from disk as it runs, slowly`,
    };
  }

  const gpu = machine.gpus.reduce((sum, g) => sum + (g.vendor !== "apple" ? g.memoryBytes ?? 0 : 0), 0);
  if (gpu > 0 && sizeBytes + RUNTIME_OVERHEAD <= gpu) {
    return { where: "gpu", says: `${size} fits in this machine's ${memoryInWords(gpu)} of GPU memory` };
  }
  if (sizeBytes <= gpu + machine.memoryBytes * MEMORY_SHARE) {
    return {
      where: "memory",
      says:
        gpu > 0
          ? `${size} is more than the GPU's ${memoryInWords(gpu)}: llama.cpp puts what it can on the GPU and the rest in memory`
          : `${size} fits in this machine's ${memoryInWords(machine.memoryBytes)} of memory, on the CPU`,
    };
  }
  const together = gpu + machine.memoryBytes;
  return {
    where: "disk",
    says:
      gpu > 0
        ? `${size} is more than this machine's ${memoryInWords(together)} of memory and GPU memory together: it is read from disk as it runs, slowly`
        : `${size} is more than this machine's ${memoryInWords(together)} of memory: it is read from disk as it runs, slowly`,
  };
}

/**
 * Memory, as it is sold and as the machine line says it: a 24 GiB card is "24 GB", 128 GiB of RAM is
 * "128 GB". Files are counted in powers of 1000 (below) because disks and Hugging Face count them so;
 * memory in powers of 1000 would make one page say a 4090 has 24 GB and, a line later, that it and the
 * RAM beside it have 163 GB together.
 */
function memoryInWords(bytes: number): string {
  const gib = bytes / 2 ** 30;
  return `${gib >= 10 ? Math.round(gib) : Math.round(gib * 10) / 10} GB`;
}

/** `233 GB`, `7.5 GB`, `850 MB`: powers of 1000, as disks and downloads are sold and shown. */
function bytesInWords(bytes: number): string {
  if (bytes >= 1e9) {
    const gb = bytes / 1e9;
    return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
  }
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.round(bytes / 1e3)} KB`;
}

function safeId(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

function pad5(n: number): string {
  return String(n).padStart(5, "0");
}

function fileSize(file: string): number | undefined {
  try {
    const stat = statSync(file);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

function isDir(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realOr(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

function sameKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function safeReaddir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
