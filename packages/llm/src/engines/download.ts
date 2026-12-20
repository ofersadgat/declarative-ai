/**
 * DOWNLOADING A QUANT into Hugging Face's cache, and removing one.
 *
 * The bytes land exactly where huggingface_hub would put them, so huggingface_hub, Unsloth Studio,
 * llama.cpp's `-hf` and `findCachedGgufs` all see the model afterwards:
 *
 *   <cacheDir>/models--<owner>--<name>/
 *     blobs/<sha256>                       the file (a non-LFS file: its git blob id)
 *     blobs/<sha256>.partial               OURS, while downloading: written at random offsets
 *     blobs/<sha256>.partial.json          OURS: which byte ranges of the .partial are written
 *     snapshots/<commit>/<repo path>       a relative symlink to ../../blobs/<sha256> (deeper for folders)
 *     refs/main                            the commit, when it is main's
 *
 * Why `.partial` and not huggingface_hub's own `.incomplete`: hub resumes an `.incomplete` by appending
 * from its length, assuming every byte before that is written. A file written in parallel at offsets is
 * long long before it is whole, and hub would take it for nearly done and append after the holes.
 *
 * A file goes over several ranged connections at once (the hub's CDN answers ranges), each chunk written
 * at its offset; the ranges written are recorded beside it every few seconds and when stopped, so the
 * next call continues from there. A whole file is checked against its sha256 before it becomes a blob.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, readlinkSync, rmdirSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import { Agent } from "undici";
import { partPaths, SHARD } from "./ggufFiles.js";
import { cachedGgufsInSnapshot } from "./hfCache.js";
import { authHeaders, checkRepoId, etagOf, quantsOf, readRepoFiles, repoFolderName, sameOrigin, type ListedQuant } from "./hub.js";
import type { CachedGguf, DownloadProgress, DownloadQuantOptions, HubFile } from "./types.js";

const log = createLogger("engine.engines.download");

const MiB = 1024 * 1024;
/** Bytes gathered from a connection before one write: fewer, larger writes, and resume is exact to here. */
const WRITE_BYTES = 1 * MiB;
const PROGRESS_EVERY_MS = 250;
const SPEED_WINDOW_MS = 5000;

/** Seams for tests: none of them is needed to download. */
export interface DownloadSeams {
  /** Makes the snapshot's link to its blob. Default: a relative file symlink. Where links cannot be made
   *  (Windows without Developer Mode: EPERM) the blob is moved into the snapshot instead, as huggingface_hub does. */
  link?: (target: string, linkPath: string) => Promise<void>;
  /** Tries per chunk before the download fails. Default 5. */
  attempts?: number;
  /** The wait before the first retry; it doubles each time. Default 1000 ms. */
  retryDelayMs?: number;
  /** How often the written ranges are recorded. Default 3000 ms. */
  flushIntervalMs?: number;
  now?: () => number;
}

/** A half-open byte range [start, end). */
type Range = [number, number];

interface Sidecar {
  repo: string;
  revision: string;
  path: string;
  etag: string;
  size: number;
  done: Range[];
}

interface Job {
  file: HubFile;
  etag: string;
  blob: string;
  partial: string;
  sidecar: string;
  snapshot: string;
  done: Range[];
  handle?: FileHandle;
  /** Chunks of one file start together: they share one open. */
  opening?: Promise<FileHandle>;
  remaining: number;
  /** Where its bytes come from: a CDN URL, or the resolve URL itself (`auth`: the hub's origin, token sent). */
  url?: string;
  auth: boolean;
  resolving?: Promise<void>;
  dirty: boolean;
  finished: boolean;
}

interface Chunk {
  job: Job;
  start: number;
  end: number;
}

/**
 * Node 26's own `fetch` negotiates HTTP/2 with the hub's CDN, and over HTTP/2 every "connection" is a
 * stream on ONE TCP connection with small flow-control windows: measured on a 100 MB/s line, 3 MB/s on
 * one stream and 6 MB/s on eight, where HTTP/1.1 gives 45 MB/s on one and 77 MB/s on eight. So, unless a
 * `fetch` is handed in, downloads go over HTTP/1.1 sockets of their own; the timeouts make a connection
 * that stalls fail and be retried rather than hang.
 */
let http1: Agent | undefined;
function http1Fetch(): typeof fetch {
  http1 ??= new Agent({ allowH2: false, headersTimeout: 60_000, bodyTimeout: 60_000 });
  const dispatcher = http1;
  return ((input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, { ...init, dispatcher } as unknown as RequestInit)) as typeof fetch;
}

/** `.partial` files some call in this process is writing: a second call for one would corrupt it. */
const writing = new Set<string>();

/**
 * Download a quant's parts, and its vision projector, into the cache. Returns it as `findCachedGgufs`
 * finds it. Anything already whole in the cache is not fetched again; a download stopped earlier
 * continues where it stopped.
 */
export async function downloadQuant(options: DownloadQuantOptions & DownloadSeams): Promise<CachedGguf> {
  const { repo, cacheDir } = options;
  checkRepoId(repo);
  const now = options.now ?? Date.now;
  const signal = options.signal;
  signal?.throwIfAborted();

  const listing = await readRepoFiles(repo, { ...options, ...(options.revision !== undefined ? { revision: options.revision } : {}) });
  const endpoint = listing.endpoint;
  const commit = listing.sha;
  const quant = findQuant(quantsOf(listing.files, repo), options.quant, repo);
  const isMain = await isMainCommit(options, commit);

  const repoDir = path.join(cacheDir, repoFolderName(repo));
  const blobsDir = path.join(repoDir, "blobs");
  const snapshotDir = path.join(repoDir, "snapshots", commit);
  await mkdir(blobsDir, { recursive: true });

  const files = quant.mmproj !== undefined ? [...quant.files, quant.mmproj] : [...quant.files];
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  let receivedBytes = 0;
  let filesDone = 0;
  const filesTotal = files.length;

  // --- progress, throttled, with a speed over the last few seconds ---
  const samples: { at: number; bytes: number }[] = [];
  let sessionBytes = 0;
  let lastEmit = 0;
  const emit = (file: string, phase: DownloadProgress["phase"], force = false) => {
    if (options.onProgress === undefined) return;
    const t = now();
    if (!force && phase === "download" && t - lastEmit < PROGRESS_EVERY_MS) return;
    lastEmit = t;
    let bytesPerSecond: number | undefined;
    if (phase === "download") {
      const first = samples[0];
      if (first !== undefined && t > first.at) bytesPerSecond = Math.round(((sessionBytes - first.bytes) * 1000) / (t - first.at));
    }
    options.onProgress({
      repo,
      quant: quant.quant,
      file,
      phase,
      receivedBytes,
      totalBytes,
      filesDone,
      filesTotal,
      ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
    });
  };
  const received = (file: string, bytes: number) => {
    receivedBytes += bytes;
    sessionBytes += bytes;
    const t = now();
    samples.push({ at: t, bytes: sessionBytes });
    while (samples.length > 1 && t - samples[0]!.at > SPEED_WINDOW_MS) samples.shift();
    emit(file, "download");
  };

  // --- what each file needs ---
  const jobs: Job[] = [];
  const toFetch: Job[] = [];
  for (const file of files) {
    const etag = etagOf(file);
    const blob = path.join(blobsDir, etag);
    const job: Job = {
      file,
      etag,
      blob,
      partial: `${blob}.partial`,
      sidecar: `${blob}.partial.json`,
      snapshot: path.join(snapshotDir, ...file.path.split("/")),
      done: [],
      remaining: 0,
      auth: false,
      dirty: false,
      finished: false,
    };
    jobs.push(job);
    if (sizeIs(job.snapshot, file.size)) {
      job.finished = true;
      receivedBytes += file.size;
      filesDone++;
    } else if (sizeIs(blob, file.size)) {
      await linkInto(job, false, options.link);
      job.finished = true;
      receivedBytes += file.size;
      filesDone++;
    } else {
      toFetch.push(job);
    }
  }

  for (const job of toFetch) {
    if (writing.has(job.partial)) throw new Error(`${job.file.path} of ${repo} is already being downloaded`);
  }
  for (const job of toFetch) writing.add(job.partial);

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  let failure: unknown;
  const fail = (error: unknown) => {
    failure ??= error;
    controller.abort(error);
  };

  const flush = async () => {
    for (const job of toFetch) {
      if (!job.dirty || job.finished || !existsSync(job.partial)) continue;
      job.dirty = false;
      try {
        await job.handle?.datasync();
        await writeSidecar(job, repo, commit);
      } catch (error) {
        log.debug("could not record download progress", { file: job.file.path, error: String(error) });
      }
    }
  };
  let flushing: Promise<void> | undefined;
  const timer = setInterval(() => {
    flushing ??= flush().finally(() => (flushing = undefined));
  }, options.flushIntervalMs ?? 3000);
  timer.unref?.();

  try {
    // Resume what an earlier call left, and plan the rest in chunks, file by file so files finish in order.
    const chunkBytes = Math.max(MiB, Math.floor(options.chunkBytes ?? 64 * MiB));
    const queue: Chunk[] = [];
    for (const job of toFetch) {
      job.done = await readSidecar(job, repo);
      const have = covered(job.done);
      receivedBytes += have;
      for (const [start, end] of gaps(job.done, job.file.size)) {
        for (let at = start; at < end; at += chunkBytes) {
          queue.push({ job, start: at, end: Math.min(end, at + chunkBytes) });
          job.remaining++;
        }
      }
    }
    emit(files[0]?.path ?? "", "download", true);

    // Resolving first: a gated repo says so before anything is written.
    await Promise.all(toFetch.filter((j) => j.remaining > 0).map((job) => ensureResolved(job)));

    let finishing: Promise<void> = Promise.resolve();
    const finish = (job: Job) => {
      finishing = finishing.then(async () => {
        if (controller.signal.aborted) return;
        try {
          await finalize(job);
        } catch (error) {
          fail(error);
        }
      });
    };
    for (const job of toFetch) if (job.remaining === 0) finish(job);

    const worker = async () => {
      while (!controller.signal.aborted) {
        const chunk = queue.shift();
        if (chunk === undefined) return;
        try {
          await runChunk(chunk);
        } catch (error) {
          if (!controller.signal.aborted) fail(error);
          return;
        }
        if (--chunk.job.remaining === 0) finish(chunk.job);
      }
    };
    const connections = Math.max(1, Math.floor(options.connections ?? 8));
    await Promise.all(Array.from({ length: Math.min(connections, Math.max(1, queue.length)) }, worker));
    await finishing;
  } finally {
    clearInterval(timer);
    signal?.removeEventListener("abort", onOuterAbort);
    await flushing;
    for (const job of toFetch) {
      if (!job.finished) {
        job.dirty = true;
        await job.handle?.close().catch(() => undefined);
        job.handle = undefined;
      }
    }
    await flush();
    for (const job of toFetch) writing.delete(job.partial);
  }

  if (signal?.aborted) throw abortError(signal.reason);
  if (failure !== undefined) throw failure;

  if (isMain) {
    await mkdir(path.join(repoDir, "refs"), { recursive: true });
    await writeFile(path.join(repoDir, "refs", "main"), commit);
  }
  emit(files[files.length - 1]?.path ?? "", "link", true);
  return cachedResult(quant, repo, commit, snapshotDir);

  // --- one file's pieces ---

  async function ensureResolved(job: Job): Promise<void> {
    if (job.url !== undefined) return;
    job.resolving ??= resolve(job).finally(() => (job.resolving = undefined));
    return job.resolving;
  }

  /**
   * Where a file's bytes are: `HEAD …/resolve/<commit>/<path>` without following redirects. An LFS file
   * redirects to a signed CDN URL (that takes ranges, and no token); a relative redirect is a renamed
   * repo, followed on the hub; a 200 is a small file served by the hub itself.
   */
  async function resolve(job: Job): Promise<void> {
    const fetchImpl = options.fetch ?? http1Fetch();
    let url = `${endpoint}/${repo}/resolve/${commit}/${job.file.path.split("/").map(encodeURIComponent).join("/")}`;
    for (let hop = 0; hop < 5; hop++) {
      const res = await fetchImpl(url, {
        method: "HEAD",
        redirect: "manual",
        headers: authHeaders(url, options, endpoint),
        signal: controller.signal,
      });
      void res.body?.cancel();
      if (res.status === 401 || res.status === 403) throw gatedError(repo, endpoint, options.token !== undefined);
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`the hub redirected ${job.file.path} of ${repo} nowhere`);
        const next = new URL(location, url).toString();
        if (sameOrigin(next, endpoint)) {
          url = next;
          continue;
        }
        const linkedSize = Number(res.headers.get("x-linked-size") ?? NaN);
        if (Number.isFinite(linkedSize) && linkedSize !== job.file.size) {
          throw new Error(`the hub says ${job.file.path} of ${repo} is ${linkedSize} bytes, its file list ${job.file.size}`);
        }
        job.url = next;
        job.auth = false;
        return;
      }
      if (res.ok) {
        job.url = url;
        job.auth = true;
        return;
      }
      throw new Error(`finding ${job.file.path} of ${repo} on the hub returned HTTP ${res.status}`);
    }
    throw new Error(`the hub redirected ${job.file.path} of ${repo} too many times`);
  }

  function openPartial(job: Job): Promise<FileHandle> {
    if (job.handle !== undefined) return Promise.resolve(job.handle);
    job.opening ??= (async () => {
      try {
        job.handle = await open(job.partial, "r+");
      } catch {
        job.handle = await open(job.partial, "w+");
      }
      return job.handle;
    })().finally(() => (job.opening = undefined));
    return job.opening;
  }

  /** One chunk, written at its offset; retried with backoff from where it got to. */
  async function runChunk(chunk: Chunk): Promise<void> {
    const { job } = chunk;
    const fetchImpl = options.fetch ?? http1Fetch();
    const attempts = Math.max(1, options.attempts ?? 5);
    const handle = await openPartial(job);
    let pos = chunk.start;
    try {
      for (let attempt = 1; pos < chunk.end; attempt++) {
        controller.signal.throwIfAborted();
        const before = pos;
        try {
          await ensureResolved(job);
          const url = job.url!;
          const res = await fetchImpl(url, {
            headers: { ...(job.auth ? authHeaders(url, options, endpoint) : {}), range: `bytes=${pos}-${chunk.end - 1}` },
            signal: controller.signal,
          });
          if (res.status === 401 || res.status === 403 || res.status === 410) {
            void res.body?.cancel();
            if (job.auth) throw new Fatal(gatedError(repo, endpoint, options.token !== undefined));
            // The signed URL expired (they last about an hour; a big file takes longer): ask again.
            job.url = undefined;
            throw new Error(`the download link for ${job.file.path} answered HTTP ${res.status}`);
          }
          if (res.status === 200 && pos !== 0) {
            void res.body?.cancel();
            throw new Fatal(new Error(`the server for ${job.file.path} of ${repo} does not answer byte ranges`));
          }
          if (res.status !== 206 && res.status !== 200) {
            void res.body?.cancel();
            throw new Error(`downloading ${job.file.path} of ${repo} returned HTTP ${res.status}`);
          }
          if (res.body === null) throw new Error(`downloading ${job.file.path} returned no body`);
          let pending: Uint8Array[] = [];
          let pendingBytes = 0;
          const write = async () => {
            if (pendingBytes === 0) return;
            const data = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
            pending = [];
            const bytes = pendingBytes;
            pendingBytes = 0;
            await writeAll(handle, data, pos);
            pos += bytes;
            received(job.file.path, bytes);
          };
          try {
            for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
              const room = chunk.end - pos - pendingBytes;
              const take = piece.byteLength > room ? piece.subarray(0, room) : piece;
              pending.push(take);
              pendingBytes += take.byteLength;
              if (pendingBytes >= WRITE_BYTES) await write();
              if (pos + pendingBytes >= chunk.end) break;
            }
          } finally {
            // What arrived before a break, an abort or a dropped connection is written and kept.
            await write();
          }
          if (pos < chunk.end) throw new Error(`the connection for ${job.file.path} ended ${chunk.end - pos} bytes short`);
        } catch (error) {
          if (controller.signal.aborted) throw error;
          if (error instanceof Fatal) throw error.error;
          // A connection that got somewhere before it dropped starts the count again.
          if (pos > before) attempt = 1;
          if (attempt >= attempts) {
            throw new Error(`downloading ${job.file.path} of ${repo} failed ${attempts} times: ${(error as Error).message ?? error}`);
          }
          log.debug("retrying a chunk", { file: job.file.path, at: pos, attempt, error: String(error) });
          await sleep((options.retryDelayMs ?? 1000) * 2 ** (attempt - 1), controller.signal);
        }
      }
    } finally {
      if (pos > chunk.start) {
        job.done = addRange(job.done, [chunk.start, pos]);
        job.dirty = true;
      }
    }
  }

  /** A whole `.partial`: check it, make it the blob, link it into the snapshot. */
  async function finalize(job: Job): Promise<void> {
    await job.handle?.close();
    job.handle = undefined;
    const size = existsSync(job.partial) ? (await stat(job.partial)).size : -1;
    if (size === -1 && job.file.size === 0) await writeFile(job.partial, "");
    else if (size < job.file.size) throw new Error(`${job.file.path} of ${repo} ended at ${size} of ${job.file.size} bytes`);
    else if (size > job.file.size) {
      const h = await open(job.partial, "r+");
      await h.truncate(job.file.size).finally(() => h.close());
    }
    if (options.verify !== false) {
      emit(job.file.path, "verify", true);
      const actual = await hashFile(job.partial, job.file, controller.signal);
      const expected = job.file.sha256 ?? job.file.gitOid;
      if (expected !== undefined && actual !== expected.toLowerCase()) {
        await rm(job.partial, { force: true });
        await rm(job.sidecar, { force: true });
        throw new Error(
          `${job.file.path} of ${repo} is not the file the hub published (${job.file.sha256 ? "sha256" : "git id"} ${actual}, expected ${expected}); it was deleted`,
        );
      }
    }
    await renameWithRetry(job.partial, job.blob);
    await rm(job.sidecar, { force: true });
    job.finished = true;
    emit(job.file.path, "link", true);
    await linkInto(job, true, options.link);
    filesDone++;
    emit(job.file.path, "link", true);
  }
}

/**
 * Remove a cached model: its snapshot files (its parts, and its projector unless another model in the
 * same snapshot still uses it), its unfinished downloads, then every blob of the repo that no snapshot
 * links to any more, and the folders left empty — the repo's folder too when nothing is left in it.
 *
 * Nothing outside `<cacheDir>/models--<owner>--<name>` is touched, and no link is followed to delete:
 * Unsloth Studio keeps its blobs as links into a store of its own (`hub/blobs/<xx>/<hash>`), and those
 * links are removed, not what they point at. Returns the bytes freed (files deleted, not links).
 */
export async function removeCachedGguf(gguf: CachedGguf, cacheDir: string): Promise<number> {
  checkRepoId(gguf.repo);
  if (!/^[A-Za-z0-9._-]+$/.test(gguf.revision) || gguf.revision.startsWith(".")) throw new Error(`"${gguf.revision}" is not a revision`);
  const repoDir = path.resolve(cacheDir, repoFolderName(gguf.repo));
  const snapshotDir = path.join(repoDir, "snapshots", gguf.revision);
  const inside = (p: string, dir: string) => {
    const rel = path.relative(dir, path.resolve(p));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  for (const p of [gguf.path, ...gguf.files, ...(gguf.mmproj !== undefined ? [gguf.mmproj] : [])]) {
    if (!inside(p, snapshotDir)) throw new Error(`${p} is not in ${gguf.repo}'s snapshot ${gguf.revision} under ${cacheDir}`);
  }
  let freed = 0;
  const unlink = (p: string) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) return;
    rmSync(p, { force: true });
    if (st.isFile()) freed += st.size;
  };

  // Every part, the missing ones' dangling links too.
  const rel = (p: string) => path.relative(snapshotDir, path.resolve(p)).split(path.sep).join("/");
  const firstRel = rel(gguf.path);
  const shard = SHARD.exec(path.basename(gguf.path));
  const dir = firstRel.includes("/") ? firstRel.slice(0, firstRel.lastIndexOf("/")) : "";
  const parts =
    shard !== null
      ? partPaths({ dir, stem: shard[1]!, parts: Number(shard[3]), first: firstRel, sharded: true })
      : [firstRel];
  const partFiles = new Set([...parts.map((p) => path.join(snapshotDir, ...p.split("/"))), ...gguf.files.map((f) => path.resolve(f))]);

  // Unfinished downloads of its parts, by what their resume records say they are.
  const blobsDir = path.join(repoDir, "blobs");
  for (const entry of safeReaddir(blobsDir)) {
    if (!entry.name.endsWith(".partial.json")) continue;
    try {
      const record = JSON.parse(await readFile(path.join(blobsDir, entry.name), "utf8")) as Sidecar;
      if (record.revision === gguf.revision && parts.includes(record.path)) {
        unlink(path.join(blobsDir, entry.name.slice(0, -".json".length)));
        unlink(path.join(blobsDir, entry.name));
      }
    } catch {
      // not ours to judge
    }
  }

  for (const file of partFiles) unlink(file);
  if (gguf.mmproj !== undefined) {
    const others = cachedGgufsInSnapshot(snapshotDir, gguf.repo, gguf.revision).filter((m) => path.resolve(m.path) !== path.resolve(gguf.path));
    if (others.length === 0) unlink(gguf.mmproj);
  }
  removeEmptyDirs(snapshotDir, path.join(repoDir, "snapshots"));

  // Blobs no snapshot links to any more. A snapshot link is read, not followed past the repo's blobs.
  const linked = new Set<string>();
  const collect = (dir: string) => {
    for (const entry of safeReaddir(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.isSymbolicLink()) {
        try {
          linked.add(sameKey(path.resolve(dir, readlinkSync(full))));
        } catch {
          // unreadable link: nothing it keeps
        }
      }
    }
  };
  collect(path.join(repoDir, "snapshots"));
  for (const entry of safeReaddir(blobsDir)) {
    // Only finished blobs: a `.partial` or `.incomplete` is a download under way.
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(entry.name)) continue;
    const full = path.join(blobsDir, entry.name);
    if (!linked.has(sameKey(full))) unlink(full);
  }
  removeEmptyDirs(blobsDir, repoDir);

  const left = (dir: string) => safeReaddir(dir).length > 0;
  if (!left(path.join(repoDir, "snapshots")) && !left(blobsDir)) {
    rmSync(repoDir, { recursive: true, force: true });
  }
  return freed;
}

// --- helpers ---

class Fatal {
  constructor(readonly error: Error) {}
}

function findQuant(quants: ListedQuant[], wanted: string, repo: string): ListedQuant {
  const found = quants.find((q) => q.quant === wanted) ?? quants.find((q) => q.quant.toLowerCase() === wanted.toLowerCase());
  if (found === undefined) {
    throw new Error(`${repo} has no quant "${wanted}"; it has ${quants.map((q) => q.quant).join(", ") || "no GGUFs"}`);
  }
  return found;
}

/** Whether `commit` is the one main is at, so `refs/main` may say so. */
async function isMainCommit(options: DownloadQuantOptions, commit: string): Promise<boolean> {
  if (options.revision === undefined || options.revision === "main") return true;
  if (!/^[0-9a-f]{40}$/i.test(options.revision)) return false;
  try {
    const main = await readMainSha(options);
    return main === commit;
  } catch {
    return false;
  }
}

async function readMainSha(options: DownloadQuantOptions): Promise<string | undefined> {
  const endpoint = (options.endpoint ?? "https://huggingface.co").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const url = `${endpoint}/api/models/${options.repo}/revision/main`;
  const res = await fetchImpl(url, { headers: authHeaders(url, options, endpoint) });
  if (!res.ok) {
    void res.body?.cancel();
    return undefined;
  }
  const info = (await res.json()) as Record<string, unknown>;
  return typeof info["sha"] === "string" ? info["sha"] : undefined;
}

function gatedError(repo: string, endpoint: string, hadToken: boolean): Error {
  return new Error(
    `${repo} is gated or private: accept its terms at ${endpoint}/${repo} signed in to Hugging Face, and ${
      hadToken ? "check that the token the app has belongs to that account" : "give the app a Hugging Face token"
    }`,
  );
}

/** Link the snapshot entry to the blob; where links cannot be made, move (new blob) or copy it there. */
async function linkInto(job: Job, newBlob: boolean, link?: (target: string, linkPath: string) => Promise<void>): Promise<void> {
  await mkdir(path.dirname(job.snapshot), { recursive: true });
  await rm(job.snapshot, { force: true });
  const target = path.relative(path.dirname(job.snapshot), job.blob);
  try {
    await (link ?? ((t, p) => symlink(t, p, "file")))(target, job.snapshot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EINVAL") throw error;
    log.debug("cannot make links here; putting the file in the snapshot", { file: job.file.path, code });
    if (newBlob) await renameWithRetry(job.blob, job.snapshot);
    else await copyFile(job.blob, job.snapshot);
  }
}

/** The model as `findCachedGgufs` reports it; an extra (which it leaves out) put the same way. */
function cachedResult(quant: ListedQuant, repo: string, commit: string, snapshotDir: string): CachedGguf {
  const abs = (rel: string) => path.join(snapshotDir, ...rel.split("/"));
  const first = abs(quant.group.first);
  const found = cachedGgufsInSnapshot(snapshotDir, repo, commit).find((m) => sameKey(m.path) === sameKey(first));
  if (found !== undefined) return found;
  const files = partPaths(quant.group).map(abs);
  return {
    repo,
    revision: commit,
    ...(quant.group.quant !== undefined ? { quant: quant.group.quant } : {}),
    files,
    path: first,
    parts: quant.group.parts,
    complete: files.every((f) => existsSync(f)),
    sizeBytes: files.reduce((sum, f) => sum + (existsSync(f) ? statSync(f).size : 0), 0),
    ...(quant.projector !== undefined ? { mmproj: abs(quant.projector.path) } : {}),
    label: quant.group.label,
    alias: quant.group.alias,
  };
}

async function readSidecar(job: Job, repo: string): Promise<Range[]> {
  if (!existsSync(job.partial)) {
    await rm(job.sidecar, { force: true });
    return [];
  }
  let record: Sidecar | undefined;
  try {
    record = JSON.parse(await readFile(job.sidecar, "utf8")) as Sidecar;
  } catch {
    record = undefined;
  }
  const length = (await stat(job.partial)).size;
  if (record === undefined || record.size !== job.file.size || record.etag !== job.etag || !Array.isArray(record.done)) {
    // A `.partial` without a record of what is in it could hold anything: start it over.
    log.debug("starting a download over: no record of what its partial file holds", { repo, file: job.file.path });
    await rm(job.partial, { force: true });
    return [];
  }
  // A range recorded but not on disk (the machine stopped before the bytes reached it) is not trusted.
  let done: Range[] = [];
  for (const [start, end] of record.done) {
    if (Number.isInteger(start) && Number.isInteger(end) && start < end) done = addRange(done, [start, Math.min(end, length)]);
  }
  return done.filter(([s, e]) => s < e);
}

async function writeSidecar(job: Job, repo: string, revision: string): Promise<void> {
  const record: Sidecar = { repo, revision, path: job.file.path, etag: job.etag, size: job.file.size, done: job.done };
  const tmp = `${job.sidecar}.tmp`;
  await writeFile(tmp, JSON.stringify(record));
  try {
    await rename(tmp, job.sidecar);
  } catch {
    await writeFile(job.sidecar, JSON.stringify(record));
    await rm(tmp, { force: true });
  }
}

/** Merge a range into a sorted, disjoint list. */
export function addRange(ranges: Range[], range: Range): Range[] {
  const out: Range[] = [];
  let [start, end] = range;
  let placed = false;
  for (const [s, e] of ranges) {
    if (e < start) out.push([s, e]);
    else if (s > end) {
      if (!placed) {
        out.push([start, end]);
        placed = true;
      }
      out.push([s, e]);
    } else {
      start = Math.min(start, s);
      end = Math.max(end, e);
    }
  }
  if (!placed) out.push([start, end]);
  return out;
}

function gaps(done: Range[], size: number): Range[] {
  const out: Range[] = [];
  let at = 0;
  for (const [s, e] of done) {
    if (s > at) out.push([at, Math.min(s, size)]);
    at = Math.max(at, e);
  }
  if (at < size) out.push([at, size]);
  return out.filter(([s, e]) => s < e);
}

function covered(done: Range[]): number {
  return done.reduce((sum, [s, e]) => sum + (e - s), 0);
}

async function writeAll(handle: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset, position + offset);
    offset += bytesWritten;
  }
}

/** The file's sha256, or — for a non-LFS file, checked against its git blob id — git's sha1 of it. */
function hashFile(file: string, hubFile: HubFile, signal: AbortSignal): Promise<string> {
  const hash = hubFile.sha256 !== undefined ? createHash("sha256") : createHash("sha1").update(`blob ${hubFile.size}\0`);
  return new Promise((resolve, reject) => {
    const stream = createReadStream(file, { highWaterMark: 4 * MiB, signal });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  return new DOMException("The download was stopped", "AbortError");
}

/** A rename on Windows fails for a moment while a virus scanner has the fresh file open. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

function sizeIs(file: string, size: number): boolean {
  try {
    const st = statSync(file);
    return st.isFile() && st.size === size;
  } catch {
    return false;
  }
}

/** Remove `dir` and its parents up to (not including) `stop` while they are empty; empty folders under `dir` first. */
function removeEmptyDirs(dir: string, stop: string): void {
  const prune = (d: string): boolean => {
    for (const entry of safeReaddir(d)) if (entry.isDirectory()) prune(path.join(d, entry.name));
    if (safeReaddir(d).length > 0) return false;
    try {
      rmdirSync(d);
      return true;
    } catch {
      return false;
    }
  };
  if (!existsSync(dir)) return;
  if (!prune(dir)) return;
  let up = path.dirname(dir);
  while (path.resolve(up) !== path.resolve(stop) && path.relative(stop, up) !== "" && !path.relative(stop, up).startsWith("..")) {
    if (safeReaddir(up).length > 0) return;
    try {
      rmdirSync(up);
    } catch {
      return;
    }
    up = path.dirname(up);
  }
}

function safeReaddir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function sameKey(p: string): string {
  return process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
}
