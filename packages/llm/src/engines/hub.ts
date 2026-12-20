/**
 * HUGGING FACE'S HUB — finding a GGUF model and reading what a repo offers, quant by quant, with what the
 * local cache already holds of each and where each would run here.
 *
 * Only the hub's public JSON API is used (`/api/models`, `…/revision/<rev>`, `…/tree/<sha>`): no client
 * library. A token, when there is one, goes in an `Authorization` header to the hub's own origin and
 * nowhere else — never into a URL, a log line or a redirect to another host.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { groupGgufs, pickProjector, repoDisplayName, safeId, type GgufGroup } from "./ggufFiles.js";
import { huggingFaceCacheDir, huggingFaceCacheDirs, modelFit } from "./hfCache.js";
import type { HubFile, HubModelSummary, HubOptions, HubQuant, HubRepo, MachineInfo } from "./types.js";

const DEFAULT_ENDPOINT = "https://huggingface.co";

/**
 * The Hugging Face token this machine already has, found where huggingface_hub looks: `HF_TOKEN`, then
 * `HUGGING_FACE_HUB_TOKEN` (its older name), then the file `HF_TOKEN_PATH` names, then `$HF_HOME/token`
 * (`HF_HOME` defaulting to `~/.cache/huggingface`), which is where `hf auth login` writes it. Never logged.
 */
export function hubToken(options: { env: Record<string, string | undefined>; home: string }): string | undefined {
  const { env, home } = options;
  for (const name of ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  const files = [
    env["HF_TOKEN_PATH"],
    env["HF_HOME"] ? path.join(env["HF_HOME"], "token") : undefined,
    path.join(home, ".cache", "huggingface", "token"),
  ];
  for (const file of files) {
    if (file === undefined) continue;
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {
      // not there: the next place
    }
  }
  return undefined;
}

/** `HF_ENDPOINT` (a mirror), else `https://huggingface.co`; without a trailing slash. */
export function hubEndpoint(env: Record<string, string | undefined>): string {
  const value = env["HF_ENDPOINT"]?.trim();
  return (value || DEFAULT_ENDPOINT).replace(/\/+$/, "");
}

/** GGUF repos matching `query`, most downloaded first. */
export async function searchHub(query: string, options: HubOptions & { limit?: number } = {}): Promise<HubModelSummary[]> {
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const params = new URLSearchParams({
    search: query,
    filter: "gguf",
    sort: "downloads",
    direction: "-1",
    limit: String(options.limit ?? 30),
  });
  const res = await hubGet(`${endpoint}/api/models?${params.toString()}`, options);
  if (!res.ok) {
    void res.body?.cancel();
    throw new Error(`searching Hugging Face for "${query}" returned HTTP ${res.status}`);
  }
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) return [];
  const out: HubModelSummary[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const repo = typeof row["id"] === "string" ? row["id"] : typeof row["modelId"] === "string" ? row["modelId"] : undefined;
    if (repo === undefined) continue;
    out.push({
      repo,
      downloads: typeof row["downloads"] === "number" ? row["downloads"] : 0,
      likes: typeof row["likes"] === "number" ? row["likes"] : 0,
      ...(typeof row["lastModified"] === "string" ? { updatedAt: row["lastModified"] } : {}),
      gated: gatedOf(row["gated"]),
      ...(typeof row["pipeline_tag"] === "string" ? { pipeline: row["pipeline_tag"] } : {}),
    });
  }
  return out;
}

export interface ReadHubRepoOptions extends HubOptions {
  /** A branch, tag or commit. Default `main`. */
  revision?: string;
  /** Size each quant against this machine (`detectMachine()`). */
  machine?: MachineInfo;
  /** The cache folders to compare with. Default: every one {@link huggingFaceCacheDirs} finds. */
  cacheDirs?: string[];
  /** Free bytes on the drive a folder is on. Default: `statfs`. */
  diskFree?: (dir: string) => Promise<number | undefined>;
}

/**
 * What a repo offers: its quants (a split model's parts gathered, the projector attached), what the
 * cache already holds of each at this revision, and where each would run. Two requests and the tree's
 * pages; nothing downloaded.
 */
export async function readHubRepo(repo: string, options: ReadHubRepoOptions = {}): Promise<HubRepo> {
  const read = await readRepoFiles(repo, options);
  const cacheDirs = options.cacheDirs ?? huggingFaceCacheDirs(process.env, homedir());
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const quants = quantsOf(read.files, repo).map(({ group, projector, ...quant }) => {
    const cached = cachedState(quant.files, quant.mmproj, repo, read.sha, cacheDirs);
    return {
      ...quant,
      cached,
      ...(options.machine !== undefined ? { fit: modelFit(quant.sizeBytes, options.machine) } : {}),
    } satisfies HubQuant;
  });
  const diskDir = cacheDirs[0] ?? huggingFaceCacheDir(process.env, homedir());
  const diskFreeBytes = await (options.diskFree ?? freeBytes)(diskDir).catch(() => undefined);
  return {
    repo,
    revision: read.sha,
    gated: read.gated,
    ...(read.pipeline !== undefined ? { pipeline: read.pipeline } : {}),
    ...(read.license !== undefined ? { license: read.license } : {}),
    url: `${read.endpoint}/${repo}`,
    quants,
    ...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
  };
}

// --- shared with download.ts ---

export interface RepoFiles {
  endpoint: string;
  /** The commit the revision is at. */
  sha: string;
  gated: false | "auto" | "manual";
  pipeline?: string;
  license?: string;
  files: HubFile[];
}

/** A repo id the hub would accept, and that cannot walk out of a cache folder: `owner/name`. */
export function checkRepoId(repo: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo) || repo.includes("..")) {
    throw new Error(`"${repo}" is not a Hugging Face repo id (owner/name)`);
  }
}

/** The revision's commit and metadata, and every file in its tree (the tree's pages followed). */
export async function readRepoFiles(repo: string, options: HubOptions & { revision?: string }): Promise<RepoFiles> {
  checkRepoId(repo);
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const revision = options.revision ?? "main";
  const infoRes = await hubGet(`${endpoint}/api/models/${repo}/revision/${encodeURIComponent(revision)}`, options);
  if (!infoRes.ok) {
    void infoRes.body?.cancel();
    if (infoRes.status === 401 || infoRes.status === 403 || infoRes.status === 404) {
      throw new Error(
        `${repo} (at ${revision}) is not on Hugging Face, or it is private${options.token ? " and this token cannot see it" : ": a token that can see it is needed"}`,
      );
    }
    throw new Error(`reading ${repo} from Hugging Face returned HTTP ${infoRes.status}`);
  }
  const info = (await infoRes.json()) as Record<string, unknown>;
  const sha = typeof info["sha"] === "string" ? info["sha"] : undefined;
  if (sha === undefined) throw new Error(`Hugging Face did not say which commit ${repo}'s ${revision} is at`);
  const card = (info["cardData"] ?? {}) as Record<string, unknown>;
  const license = typeof card["license"] === "string" ? card["license"] : undefined;
  const pipeline = typeof info["pipeline_tag"] === "string" ? info["pipeline_tag"] : undefined;

  const files: HubFile[] = [];
  let next: string | undefined = `${endpoint}/api/models/${repo}/tree/${sha}?recursive=true`;
  for (let page = 0; next !== undefined; page++) {
    if (page > 1000) throw new Error(`${repo}'s file list did not end after 1000 pages`);
    const res: Response = await hubGet(next, options, endpoint);
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`listing ${repo}'s files returned HTTP ${res.status}`);
    }
    for (const entry of (await res.json()) as Record<string, unknown>[]) {
      if (entry["type"] !== "file" || typeof entry["path"] !== "string") continue;
      const lfs = entry["lfs"] as Record<string, unknown> | undefined;
      const lfsOid = typeof lfs?.["oid"] === "string" ? lfs["oid"] : undefined;
      const size = typeof entry["size"] === "number" ? entry["size"] : typeof lfs?.["size"] === "number" ? lfs["size"] : 0;
      files.push({
        path: entry["path"],
        size,
        ...(lfsOid !== undefined ? { sha256: lfsOid.replace(/^sha256:/, "").toLowerCase() } : {}),
        ...(typeof entry["oid"] === "string" ? { gitOid: entry["oid"] } : {}),
        ...(typeof entry["xetHash"] === "string" && /^[0-9a-f]{64}$/i.test(entry["xetHash"]) ? { xetHash: entry["xetHash"].toLowerCase() } : {}),
      });
    }
    next = nextLink(res.headers.get("link"));
  }
  return {
    endpoint,
    sha,
    gated: gatedOf(info["gated"]),
    ...(pipeline !== undefined ? { pipeline } : {}),
    ...(license !== undefined ? { license } : {}),
    files,
  };
}

/** A quant as listed, with the group it came from (for its part names) and its projector. */
export type ListedQuant = Omit<HubQuant, "cached" | "fit"> & { group: GgufGroup<HubFile>; projector?: HubFile };

/**
 * A repo's files as quants: model quants smallest first, then extras smallest first. The projector is
 * not a quant: the preferred one rides along with every model quant; only a repo with no model quant at
 * all offers its projectors, as extras.
 */
export function quantsOf(files: HubFile[], repo: string): ListedQuant[] {
  const { groups, projectors } = groupGgufs(
    files.map((file) => ({ path: file.path, item: file })),
    repo,
    { byBaseName: true },
  );
  const models = groups.filter((g) => g.kind === "model");
  const extras = groups.filter((g) => g.kind === "extra");
  const projector = models.length > 0 ? pickProjector(projectors)?.item : undefined;
  const taken = new Set<string>();
  const listed = (group: GgufGroup<HubFile>, kind: "model" | "extra"): ListedQuant => {
    const parts = [...group.present.entries()].sort(([a], [b]) => a - b).map(([, f]) => f);
    // Quants are what a download names, so two groups reading as one (a `Q4_K_M` at the top and in a
    // folder) are told apart by path.
    let quant = group.quant ?? group.stem;
    if (taken.has(quant)) quant = group.first.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/i, "");
    taken.add(quant);
    const mmproj = kind === "model" ? projector : undefined;
    const sizeBytes = parts.reduce((sum, f) => sum + f.size, 0) + (mmproj?.size ?? 0);
    return {
      quant,
      label: group.label,
      kind,
      files: parts,
      parts: group.parts,
      sizeBytes,
      ...(mmproj !== undefined ? { mmproj } : {}),
      group,
      ...(mmproj !== undefined ? { projector: mmproj } : {}),
    };
  };
  const bySize = (a: ListedQuant, b: ListedQuant) => a.sizeBytes - b.sizeBytes || a.quant.localeCompare(b.quant);
  const out = [...models.map((g) => listed(g, "model")).sort(bySize), ...extras.map((g) => listed(g, "extra")).sort(bySize)];
  if (models.length === 0) {
    for (const p of projectors) {
      const stem = (p.path.split("/").pop() ?? p.path).replace(/\.gguf$/i, "");
      const group: GgufGroup<HubFile> = {
        kind: "extra",
        dir: p.path.includes("/") ? p.path.slice(0, p.path.lastIndexOf("/")) : "",
        stem,
        parts: 1,
        sharded: false,
        present: new Map([[1, p.item]]),
        first: p.path,
        quant: stem,
        label: `${repoDisplayName(repo)} · ${stem}`,
        alias: safeId(stem),
      };
      out.push(listed(group, "extra"));
    }
  }
  return out;
}

/** `models--unsloth--DeepSeek-V4.1-Flash-1017-GGUF`: a repo's folder in the cache. */
export function repoFolderName(repo: string): string {
  return `models--${repo.split("/").join("--")}`;
}

/** The blob a file is stored as: its LFS sha256, else its git blob id. */
export function etagOf(file: HubFile): string {
  const etag = file.sha256 ?? file.gitOid;
  if (etag === undefined || !/^[0-9a-f]{40,64}$/i.test(etag)) throw new Error(`the hub gave ${file.path} no usable id to store it under`);
  return etag.toLowerCase();
}

/**
 * GET from the hub: the token goes along only to the hub's own origin. `origin` is the endpoint a
 * followed `Link` must stay on for the token to go with it.
 */
export function hubGet(url: string, options: HubOptions, origin?: string): Promise<Response> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  return fetchImpl(url, { headers: authHeaders(url, options, origin) });
}

export function authHeaders(url: string, options: HubOptions, origin?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.token && sameOrigin(url, origin ?? options.endpoint ?? DEFAULT_ENDPOINT)) headers["authorization"] = `Bearer ${options.token}`;
  return headers;
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Free bytes on the drive `dir` is on, asked of its nearest folder that exists. */
export async function freeBytes(dir: string): Promise<number | undefined> {
  let at = path.resolve(dir);
  while (!existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return undefined;
    at = up;
  }
  const stats = await statfs(at);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** `<…>; rel="next"` out of a `Link` header. */
function nextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part);
    if (match) return match[1];
  }
  return undefined;
}

function gatedOf(value: unknown): false | "auto" | "manual" {
  if (value === "manual") return "manual";
  if (value === "auto" || value === true) return "auto";
  return false;
}

/**
 * What the cache holds of a quant at `revision`, in any of the cache folders: a file counts when its
 * snapshot entry is whole, or when its blob is (another snapshot has it: a download only links it). A
 * `.partial` download under way makes it "partial" rather than "none". The projector is shared by every
 * quant, so holding it alone is not holding some of a quant: it only decides "complete" (the parts and
 * it) from "partial" (the parts without it).
 */
function cachedState(parts: HubFile[], mmproj: HubFile | undefined, repo: string, revision: string, cacheDirs: string[]): HubQuant["cached"] {
  let best: HubQuant["cached"] = "none";
  for (const cacheDir of cacheDirs) {
    const repoDir = path.join(cacheDir, repoFolderName(repo));
    if (!existsSync(repoDir)) continue;
    let whole = 0;
    let started = false;
    const held = (file: HubFile): "whole" | "started" | "no" => {
      const snapshot = path.join(repoDir, "snapshots", revision, ...file.path.split("/"));
      let etag: string | undefined;
      try {
        etag = etagOf(file);
      } catch {
        etag = undefined;
      }
      const blob = etag !== undefined ? path.join(repoDir, "blobs", etag) : undefined;
      if (sizeIs(snapshot, file.size) || (blob !== undefined && sizeIs(blob, file.size))) return "whole";
      return blob !== undefined && existsSync(`${blob}.partial`) ? "started" : "no";
    };
    for (const part of parts) {
      const state = held(part);
      if (state === "whole") whole++;
      else if (state === "started") started = true;
    }
    const projector = mmproj !== undefined ? held(mmproj) : "whole";
    const allParts = parts.length > 0 && whole === parts.length;
    const state = allParts && projector === "whole" ? "complete" : whole > 0 || started ? "partial" : "none";
    if (state === "complete") return state;
    if (state === "partial") best = state;
  }
  return best;
}

function sizeIs(file: string, size: number): boolean {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size === size;
  } catch {
    return false;
  }
}
