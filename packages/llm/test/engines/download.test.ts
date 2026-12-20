import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRange, downloadQuant, removeCachedGguf } from "../../src/engines/download.js";
import { findCachedGgufs } from "../../src/engines/hfCache.js";
import { readHubRepo } from "../../src/engines/hub.js";
import type { DownloadProgress } from "../../src/engines/types.js";
import { bytesOf, CDN, fakeHub, type FakeFile } from "./fakeHub.js";

/**
 * Downloading a quant into Hugging Face's cache layout, against a fake hub whose CDN answers ranges out
 * of in-memory bytes; and removing one. Files are a few MiB so 1 MiB chunks make several per file.
 */

const MiB = 1024 * 1024;
const REPO = "unsloth/Qwen3-0.6B-GGUF";
const SHA = "c1899de289a04d12100db370d81485cdf75e47ca";
const FOLDER = "models--unsloth--Qwen3-0.6B-GGUF";

let cache: string;
beforeEach(() => {
  cache = path.join(process.env.TEMP ?? "/tmp", `dai-dl-${Math.random().toString(36).slice(2)}`);
  mkdirSync(cache, { recursive: true });
});
afterEach(() => rmSync(cache, { recursive: true, force: true }));

const repoFiles = (): FakeFile[] => [
  { path: "README.md", bytes: bytesOf(3000, 9), lfs: false },
  { path: "BF16/Qwen3-0.6B-BF16-00001-of-00002.gguf", bytes: bytesOf(3.5 * MiB, 1) },
  { path: "BF16/Qwen3-0.6B-BF16-00002-of-00002.gguf", bytes: bytesOf(2.25 * MiB + 17, 2) },
  { path: "Qwen3-0.6B-Q4_K_M.gguf", bytes: bytesOf(1.5 * MiB + 3, 3) },
  { path: "mmproj-F16.gguf", bytes: bytesOf(1.25 * MiB, 4) },
  { path: "mmproj-BF16.gguf", bytes: bytesOf(1.25 * MiB, 5) },
];

/** A clock that moves a second each time it is read. */
const ticking = () => {
  let t = 0;
  return () => (t += 1000);
};
const base = (hub: ReturnType<typeof fakeHub>) => ({ repo: REPO, cacheDir: cache, fetch: hub.fetch, chunkBytes: MiB, retryDelayMs: 1 });
const snap = (...p: string[]) => path.join(cache, FOLDER, "snapshots", SHA, ...p);
const blob = (hub: ReturnType<typeof fakeHub>, p: string) => path.join(cache, FOLDER, "blobs", hub.files.find((f) => f.path === p)!.sha);
const same = (file: string, bytes: Uint8Array) => Buffer.compare(readFileSync(file), Buffer.from(bytes)) === 0;

describe("downloadQuant", () => {
  it("fetches every part and the projector over parallel ranges into the cache's layout", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.pieceDelayMs = 1;
    const progress: DownloadProgress[] = [];
    let clock = 0;
    const now = () => (clock += 100); // every write a tenth of a second on: progress is throttled to 4 a second
    const model = await downloadQuant({ ...base(hub), quant: "BF16", connections: 3, token: "hf_secret", now, onProgress: (p) => progress.push(p) });

    // The bytes, whole, under their sha256 in blobs/, and the snapshot entries reading them.
    for (const p of ["BF16/Qwen3-0.6B-BF16-00001-of-00002.gguf", "BF16/Qwen3-0.6B-BF16-00002-of-00002.gguf", "mmproj-F16.gguf"]) {
      const file = hub.files.find((f) => f.path === p)!;
      expect(same(snap(...p.split("/")), file.bytes!)).toBe(true);
      if (lstatSync(snap(...p.split("/"))).isSymbolicLink()) expect(same(blob(hub, p), file.bytes!)).toBe(true);
    }
    expect(existsSync(snap("mmproj-BF16.gguf"))).toBe(false);
    expect(readFileSync(path.join(cache, FOLDER, "refs", "main"), "utf8")).toBe(SHA);
    expect(readdirSync(path.join(cache, FOLDER, "blobs")).filter((n) => n.includes(".partial"))).toEqual([]);

    // Returned as the cache reader finds it.
    expect(findCachedGgufs({ env: {}, home: cache, dirs: [cache] })).toEqual([model]);
    expect(model).toMatchObject({ repo: REPO, revision: SHA, quant: "BF16", parts: 2, complete: true, alias: "Qwen3-0.6B-BF16", mmproj: snap("mmproj-F16.gguf") });

    // In parallel, in ranges; the token to the hub only, never to the CDN.
    const ranged = hub.requests.filter((r) => r.url.startsWith(CDN));
    expect(ranged.length).toBe(4 + 3 + 2);
    expect(ranged.every((r) => /^bytes=\d+-\d+$/.test(r.range ?? ""))).toBe(true);
    expect(ranged.every((r) => r.authorization === undefined)).toBe(true);
    expect(hub.requests.filter((r) => r.method === "HEAD").every((r) => r.authorization === "Bearer hf_secret")).toBe(true);
    expect(hub.maxInFlight).toBeGreaterThan(1);
    expect(hub.maxInFlight).toBeLessThanOrEqual(3);

    const last = progress[progress.length - 1]!;
    expect(last).toMatchObject({ repo: REPO, quant: "BF16", receivedBytes: last.totalBytes, filesDone: 3, filesTotal: 3, phase: "link" });
    expect(last.totalBytes).toBe(3.5 * MiB + 2.25 * MiB + 17 + 1.25 * MiB);
    expect(new Set(progress.map((p) => p.phase))).toEqual(new Set(["download", "verify", "link"]));
    expect(progress.some((p) => (p.bytesPerSecond ?? 0) > 0)).toBe(true);
  });

  it("stops when aborted, keeping what it has, and a second call continues from there", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.pieceDelayMs = 5;
    hub.cdn.pieceBytes = 64 * 1024;
    const controller = new AbortController();
    const first = downloadQuant({
      ...base(hub),
      quant: "BF16",
      connections: 2,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.receivedBytes > p.totalBytes / 2) controller.abort();
      },
    });
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const firstBytes = hub.cdnBytes;
    expect(firstBytes).toBeGreaterThan(0);
    const blobs = readdirSync(path.join(cache, FOLDER, "blobs"));
    expect(blobs.some((n) => n.endsWith(".partial"))).toBe(true);
    expect(blobs.some((n) => n.endsWith(".partial.json"))).toBe(true);
    expect(blobs.some((n) => n.endsWith(".incomplete"))).toBe(false);
    const listing = await readHubRepo(REPO, { fetch: hub.fetch, cacheDirs: [cache], diskFree: async () => undefined });
    expect(listing.quants.find((q) => q.quant === "BF16")!.cached).toBe("partial");

    hub.resetCounters();
    hub.cdn.pieceDelayMs = 0;
    hub.cdn.pieceBytes = 256 * 1024;
    const progress: DownloadProgress[] = [];
    const model = await downloadQuant({ ...base(hub), quant: "BF16", onProgress: (p) => progress.push(p) });
    const total = 3.5 * MiB + 2.25 * MiB + 17 + 1.25 * MiB;
    // Only what was missing was asked for the second time.
    expect(hub.cdnBytes).toBeLessThan(total);
    expect(hub.cdnBytes + firstBytes).toBeGreaterThanOrEqual(total);
    expect(progress[0]!.receivedBytes).toBeGreaterThan(0);
    expect(model.complete).toBe(true);
    for (const p of ["BF16/Qwen3-0.6B-BF16-00001-of-00002.gguf", "BF16/Qwen3-0.6B-BF16-00002-of-00002.gguf", "mmproj-F16.gguf"]) {
      expect(same(snap(...p.split("/")), hub.files.find((f) => f.path === p)!.bytes!)).toBe(true);
    }
  });

  it("retries a failed or dropped chunk, and fails after its tries", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.failTimes = 3;
    hub.cdn.cutTimes = 2;
    const model = await downloadQuant({ ...base(hub), quant: "Q4_K_M", connections: 2 });
    expect(model.complete).toBe(true);
    expect(same(snap("Qwen3-0.6B-Q4_K_M.gguf"), hub.files.find((f) => f.path === "Qwen3-0.6B-Q4_K_M.gguf")!.bytes!)).toBe(true);

    const other = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    other.cdn.failTimes = 1000;
    await expect(downloadQuant({ ...base(other), cacheDir: path.join(cache, "b"), quant: "Q4_K_M", attempts: 2 })).rejects.toThrow(/failed 2 times.*HTTP 500/);
  });

  it("asks the hub again when the signed CDN link has expired", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.expireTimes = 1;
    await downloadQuant({ ...base(hub), quant: "Q4_K_M", connections: 1 });
    // One HEAD for each of the two files, and one more after the expiry.
    expect(hub.requests.filter((r) => r.method === "HEAD").length).toBe(3);
  });

  it("says a gated repo must have its terms accepted, and writes nothing", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles(), resolveStatus: 401 });
    await expect(downloadQuant({ ...base(hub), quant: "Q4_K_M" })).rejects.toThrow(
      `${REPO} is gated or private: accept its terms at https://huggingface.co/${REPO} signed in to Hugging Face, and give the app a Hugging Face token`,
    );
    expect(readdirSync(path.join(cache, FOLDER, "blobs"))).toEqual([]);
    expect(hub.requests.some((r) => r.url.startsWith(CDN))).toBe(false);
  });

  it("deletes a file whose sha256 is not the published one", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.corrupt["Qwen3-0.6B-Q4_K_M.gguf"] = bytesOf(1.5 * MiB + 3, 77);
    await expect(downloadQuant({ ...base(hub), quant: "Q4_K_M" })).rejects.toThrow(/is not the file the hub published .*it was deleted/);
    const blobs = readdirSync(path.join(cache, FOLDER, "blobs"));
    expect(blobs.filter((n) => n.startsWith(hub.files.find((f) => f.path === "Qwen3-0.6B-Q4_K_M.gguf")!.sha))).toEqual([]);
    expect(existsSync(snap("Qwen3-0.6B-Q4_K_M.gguf"))).toBe(false);
  });

  it("puts the file itself in the snapshot where links cannot be made", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    const link = async () => {
      throw Object.assign(new Error("operation not permitted, symlink"), { code: "EPERM" });
    };
    const model = await downloadQuant({ ...base(hub), quant: "Q4_K_M", link });
    const file = snap("Qwen3-0.6B-Q4_K_M.gguf");
    expect(lstatSync(file).isFile()).toBe(true);
    expect(same(file, hub.files.find((f) => f.path === "Qwen3-0.6B-Q4_K_M.gguf")!.bytes!)).toBe(true);
    // Moved, as huggingface_hub does: not kept twice.
    expect(existsSync(blob(hub, "Qwen3-0.6B-Q4_K_M.gguf"))).toBe(false);
    expect(findCachedGgufs({ env: {}, home: cache, dirs: [cache] })).toEqual([model]);
    // Whole in the snapshot already: a second call fetches nothing.
    hub.resetCounters();
    await downloadQuant({ ...base(hub), quant: "Q4_K_M", link });
    expect(hub.requests.filter((r) => r.url.startsWith(CDN) || r.method === "HEAD")).toEqual([]);
  });

  it("links a blob already whole in the cache rather than fetching it again", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    const projector = hub.files.find((f) => f.path === "mmproj-F16.gguf")!;
    mkdirSync(path.join(cache, FOLDER, "blobs"), { recursive: true });
    writeFileSync(blob(hub, "mmproj-F16.gguf"), projector.bytes!);
    await downloadQuant({ ...base(hub), quant: "Q4_K_M" });
    expect(hub.requests.filter((r) => r.url.includes(projector.sha))).toEqual([]);
    expect(same(snap("mmproj-F16.gguf"), projector.bytes!)).toBe(true);
  });

  it("writes refs/main only for main's commit", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, mainSha: "f".repeat(40), files: repoFiles() });
    await downloadQuant({ ...base(hub), quant: "Q4_K_M", revision: SHA });
    expect(existsSync(path.join(cache, FOLDER, "refs", "main"))).toBe(false);
    expect(existsSync(snap("Qwen3-0.6B-Q4_K_M.gguf"))).toBe(true);
  });

  it("names a quant the repo does not have", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    await expect(downloadQuant({ ...base(hub), quant: "Q2_K" })).rejects.toThrow(/has no quant "Q2_K"; it has Q4_K_M, BF16/);
  });
});

describe("addRange", () => {
  it("keeps ranges sorted and merged", () => {
    let r: [number, number][] = [];
    r = addRange(r, [10, 20]);
    r = addRange(r, [0, 5]);
    r = addRange(r, [30, 40]);
    expect(r).toEqual([[0, 5], [10, 20], [30, 40]]);
    expect(addRange(r, [5, 10])).toEqual([[0, 20], [30, 40]]);
    expect(addRange(r, [15, 35])).toEqual([[0, 5], [10, 40]]);
  });
});

describe("removeCachedGguf", () => {
  /** Two quants sharing a projector, downloaded for real into the cache. */
  async function twoQuants() {
    const files: FakeFile[] = [
      { path: "Qwen3-0.6B-Q4_K_M.gguf", bytes: bytesOf(100_000, 1) },
      { path: "Qwen3-0.6B-Q8_0.gguf", bytes: bytesOf(200_000, 2) },
      { path: "mmproj-F16.gguf", bytes: bytesOf(30_000, 3) },
    ];
    const hub = fakeHub({ repo: REPO, sha: SHA, files });
    const q4 = await downloadQuant({ ...base(hub), quant: "Q4_K_M" });
    const q8 = await downloadQuant({ ...base(hub), quant: "Q8_0" });
    return { hub, q4, q8 };
  }

  it("removes one quant's files and blobs, keeping the projector another still uses, then the rest", async () => {
    const { hub, q4, q8 } = await twoQuants();
    const linked = lstatSync(q4.path).isSymbolicLink();
    const freed = await removeCachedGguf(q4, cache);
    expect(freed).toBe(100_000);
    expect(existsSync(q4.path)).toBe(false);
    if (linked) expect(existsSync(blob(hub, "Qwen3-0.6B-Q4_K_M.gguf"))).toBe(false);
    expect(findCachedGgufs({ env: {}, home: cache, dirs: [cache] })).toEqual([q8]);
    expect(existsSync(q8.mmproj!)).toBe(true);

    expect(await removeCachedGguf(q8, cache)).toBe(230_000);
    expect(existsSync(path.join(cache, FOLDER))).toBe(false);
    expect(existsSync(cache)).toBe(true);
  });

  it("removes a quant whose download stopped partway, with its unfinished files", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: repoFiles() });
    hub.cdn.pieceDelayMs = 5;
    hub.cdn.pieceBytes = 64 * 1024;
    const controller = new AbortController();
    await downloadQuant({
      ...base(hub),
      quant: "BF16",
      connections: 1,
      signal: controller.signal,
      // Progress is said at most every 250 ms by the clock: one that moves a second a reading says
      // every step, so the stop lands where the test means it to however fast this machine is.
      now: ticking(),
      onProgress: (p) => {
        if (p.filesDone >= 1 && p.receivedBytes > 3.5 * MiB + 64 * 1024) controller.abort();
      },
    }).catch(() => undefined);
    const [partial] = findCachedGgufs({ env: {}, home: cache, dirs: [cache] });
    expect(partial).toMatchObject({ quant: "BF16", complete: false, parts: 2 });
    // The vision projector downloaded with it, stopped partway too: not in the snapshot, so only its record names it.
    const projector = "e".repeat(64);
    writeFileSync(path.join(cache, FOLDER, "blobs", `${projector}.partial`), Buffer.alloc(10));
    writeFileSync(path.join(cache, FOLDER, "blobs", `${projector}.partial.json`), JSON.stringify({ repo: REPO, revision: SHA, path: "mmproj-F16.gguf", etag: projector, size: 20, done: [[0, 10]] }));
    await removeCachedGguf(partial!, cache);
    // What is left, said by name when anything is.
    const left = existsSync(path.join(cache, FOLDER)) ? readdirSync(path.join(cache, FOLDER), { recursive: true }).map(String) : [];
    expect(left).toEqual([]);
  });

  it("removes a blob that is a link into another store without touching what it points at", async () => {
    // Unsloth Studio's layout: the repo's blob is itself a link into hub/blobs/<xx>/<hash>.
    const repoDir = path.join(cache, FOLDER);
    const store = path.join(cache, "blobs", "a9", "a9b9");
    mkdirSync(path.dirname(store), { recursive: true });
    writeFileSync(store, Buffer.alloc(500));
    const etag = "5".repeat(64);
    mkdirSync(path.join(repoDir, "blobs"), { recursive: true });
    mkdirSync(path.join(repoDir, "snapshots", SHA), { recursive: true });
    try {
      symlinkSync(path.join("..", "..", "blobs", "a9", "a9b9"), path.join(repoDir, "blobs", etag), "file");
      symlinkSync(path.join("..", "..", "blobs", etag), snap("Qwen3-0.6B-Q4_K_M.gguf"), "file");
    } catch {
      return; // this host does not let a test make links
    }
    const [model] = findCachedGgufs({ env: {}, home: cache, dirs: [cache] });
    expect(model).toMatchObject({ quant: "Q4_K_M", complete: true, sizeBytes: 500 });
    expect(await removeCachedGguf(model!, cache)).toBe(0);
    expect(existsSync(repoDir)).toBe(false);
    expect(readFileSync(store).byteLength).toBe(500);
  });

  it("keeps a blob another snapshot still links to, and refuses a model outside the repo's folder", async () => {
    const { hub, q4 } = await twoQuants();
    if (!lstatSync(q4.path).isSymbolicLink()) return; // the shared blob is a link's matter
    // An older snapshot holding the same Q4 file.
    const old = path.join(cache, FOLDER, "snapshots", "0ld");
    mkdirSync(old, { recursive: true });
    symlinkSync(path.join("..", "..", "blobs", hub.files[0]!.sha), path.join(old, "Qwen3-0.6B-Q4_K_M.gguf"), "file");
    await removeCachedGguf(q4, cache);
    expect(readFileSync(path.join(old, "Qwen3-0.6B-Q4_K_M.gguf")).byteLength).toBe(100_000);

    const elsewhere = path.join(cache, "elsewhere.gguf");
    writeFileSync(elsewhere, "x");
    await expect(removeCachedGguf({ ...q4, path: elsewhere, files: [elsewhere] }, cache)).rejects.toThrow(/is not in/);
    await expect(removeCachedGguf({ ...q4, revision: ".." }, cache)).rejects.toThrow(/not a revision/);
    expect(existsSync(elsewhere)).toBe(true);
  });
});

