/**
 * RELEASE ASSETS — fetching one published file to disk, resumably, and checking it is the file its
 * release published; and finding a program inside what was unpacked.
 *
 * The same rules the llama.cpp engine store keeps (store.ts), in a file of their own so the speech
 * engine store (speechStore.ts) shares them rather than copying them:
 *
 *  - every byte goes from the socket to disk as it arrives, and is hashed from disk: nothing holds a
 *    whole archive in memory (a CUDA build with its runtime is most of a gigabyte);
 *  - an interrupted download is a `<name>.partial` that the next attempt continues with a `Range`
 *    request, and starts over when the server ignores the range (a 200 with the whole file) or refuses it
 *    (416);
 *  - the un-suffixed name only ever holds a file that passed its sha256 (or, with none published, its
 *    declared size), so a corrupt download is never mistaken for a finished one.
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { rename } from "node:fs/promises";
import path from "node:path";
import type { EngineAsset } from "./types.js";

export interface AssetProgress {
  asset: string;
  phase: "download" | "verify";
  receivedBytes: number;
  totalBytes?: number;
}

export interface FetchAssetOptions {
  asset: EngineAsset;
  /** The folder downloads are kept in until unpacked (`.downloads`). */
  dir: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  onProgress?: (progress: AssetProgress) => void;
}

/** A name a filesystem takes: anything else made a dash, no leading dots. */
export function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
}

/**
 * Fetch one asset to `<dir>/<name>`, resuming a `.partial` an earlier attempt left. Returns the finished
 * file, checked.
 */
export async function fetchAsset(options: FetchAssetOptions): Promise<string> {
  const { asset, dir, signal } = options;
  const dest = path.join(dir, safeFileName(asset.name));
  if (existsSync(dest) && (asset.size <= 0 || statSync(dest).size === asset.size)) return dest;
  const partial = `${dest}.partial`;
  let have = existsSync(partial) ? statSync(partial).size : 0;
  if (asset.size > 0 && have > asset.size) {
    rmSync(partial, { force: true });
    have = 0;
  }
  // A partial already as long as the asset needs no request: asking for `bytes=<size>-` earns a 416.
  if (!(asset.size > 0 && have === asset.size)) await fetchInto(options, partial, have);

  const size = statSync(partial).size;
  if (asset.size > 0 && size !== asset.size) {
    // Short: the connection ended early. Kept, so the next attempt continues from here.
    throw new Error(`downloading ${asset.name} stopped at ${size} of ${asset.size} bytes; trying again continues from there`);
  }
  if (asset.sha256 !== undefined) {
    const actual = await hashFile(partial, signal, (done) =>
      options.onProgress?.({ asset: asset.name, phase: "verify", receivedBytes: done, ...(asset.size > 0 ? { totalBytes: asset.size } : {}) }),
    );
    if (actual !== asset.sha256.toLowerCase()) {
      rmSync(partial, { force: true });
      throw new Error(`${asset.name} is not the file its release published (sha256 ${actual}, expected ${asset.sha256}); it was deleted`);
    }
  }
  renameSync(partial, dest);
  return dest;
}

async function fetchInto(options: FetchAssetOptions, partial: string, have: number): Promise<void> {
  const { asset, signal } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = {};
  if (have > 0) headers["range"] = `bytes=${have}-`;
  let res = await fetchImpl(asset.url, { headers, ...(signal !== undefined ? { signal } : {}) });
  if (res.status === 416 && have > 0) {
    void res.body?.cancel();
    rmSync(partial, { force: true });
    have = 0;
    res = await fetchImpl(asset.url, signal !== undefined ? { signal } : {});
  }
  if (!res.ok) {
    void res.body?.cancel();
    throw new Error(`downloading ${asset.name} from ${asset.url} returned HTTP ${res.status}`);
  }
  // A server that ignores `Range` answers 200 with the WHOLE file; appending it would make a file the
  // right size for nothing.
  const resuming = have > 0 && res.status === 206;
  const body = res.body;
  if (body === null) throw new Error(`downloading ${asset.name} returned no body`);
  let received = resuming ? have : 0;
  const handle = openSync(partial, resuming ? "a" : "w");
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      writeSync(handle, chunk);
      received += chunk.byteLength;
      options.onProgress?.({ asset: asset.name, phase: "download", receivedBytes: received, ...(asset.size > 0 ? { totalBytes: asset.size } : {}) });
    }
  } finally {
    closeSync(handle);
  }
}

/** A file's sha256, lower-case hex, read from disk. */
export async function hashFile(file: string, signal?: AbortSignal, onBytes?: (done: number) => void): Promise<string> {
  const hash = createHash("sha256");
  let done = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file, signal !== undefined ? { signal } : {});
    stream.on("data", (chunk) => {
      hash.update(chunk);
      done += chunk.length;
      onBytes?.(done);
    });
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

/**
 * The shallowest file under `root` whose name is one of `names` (compared without case), at most
 * `depth` folders down. Upstream Windows zips are flat; tarballs carry a top folder, some a `build/bin/`.
 */
export function findProgram(root: string, names: readonly string[], depth = 3): string | undefined {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  let level = [root];
  for (let d = 0; d <= depth && level.length > 0; d++) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) next.push(path.join(dir, entry.name));
        else if (wanted.has(entry.name.toLowerCase())) return path.join(dir, entry.name);
      }
    }
    level = next;
  }
  return undefined;
}

/**
 * Rename, retrying briefly. On Windows a virus scanner opens freshly unpacked executables for a moment,
 * and a rename during that moment fails with EPERM/EBUSY although nothing is wrong.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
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
