import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadQuant, downloadRepoFiles, removeCachedGguf } from "../../src/engines/download.js";
import { findCachedGgufs } from "../../src/engines/hfCache.js";
import { sharedBlobPath, symlinksSupported } from "../../src/engines/sharedBlobs.js";
import type { DownloadProgress } from "../../src/engines/types.js";
import { forgetXetTokens } from "../../src/engines/xet.js";
import { bytesOf, CAS, CDN, fakeHub, XORBS, type FakeFile } from "./fakeHub.js";
import { noiseOf } from "./xetEncode.js";

/**
 * Downloading over Xet against a fake hub and CAS server: chunk by chunk, reusing what the cache has,
 * into huggingface_hub's shared blob store, and falling back to HTTPS; removing a model whose bytes are
 * in the store.
 */

const MiB = 1024 * 1024;
const REPO = "unsloth/Qwen3-0.6B-GGUF";
const SHA = "c1899de289a04d12100db370d81485cdf75e47ca";
const FOLDER = "models--unsloth--Qwen3-0.6B-GGUF";
const S = "Qwen3-0.6B-Q4_K_S.gguf";
const M = "Qwen3-0.6B-Q4_K_M.gguf";

const A = noiseOf(2 * MiB + 123, 1);
/** Most of A, with a stretch of its own in the middle: two quants that share most chunks. */
const B = Buffer.concat([A.subarray(0, 800_000), noiseOf(300_000, 2), A.subarray(900_000)]);

let cache: string;
beforeEach(() => {
  forgetXetTokens();
  cache = path.join(process.env.TEMP ?? "/tmp", `dai-xet-${Math.random().toString(36).slice(2)}`);
  mkdirSync(cache, { recursive: true });
});
afterEach(() => rmSync(cache, { recursive: true, force: true }));
/** An empty cache again (the shared store too), and no read tokens. */
function fresh() {
  rmSync(cache, { recursive: true, force: true });
  mkdirSync(cache, { recursive: true });
  forgetXetTokens();
}

const repoFiles = (): FakeFile[] => [
  { path: "README.md", bytes: bytesOf(3000, 9), lfs: false },
  { path: S, bytes: A },
  { path: M, bytes: B },
];
const hubOf = (repo = REPO) => fakeHub({ repo, sha: SHA, files: repoFiles(), xet: { xorbChunks: 32 } });
/** A clock that moves a second each time it is read. */
const ticking = () => {
  let t = 0;
  return () => (t += 1000);
};
const base = (hub: ReturnType<typeof fakeHub>, repo = REPO) => ({ repo, cacheDir: cache, fetch: hub.fetch, chunkBytes: MiB, retryDelayMs: 1, env: {} });
const snap = (p: string, folder = FOLDER) => path.join(cache, folder, "snapshots", SHA, p);
const same = (file: string, bytes: Uint8Array) => Buffer.compare(readFileSync(file), Buffer.from(bytes)) === 0;
const fileOf = (hub: ReturnType<typeof fakeHub>, p: string) => hub.files.find((f) => f.path === p)!;
const links = () => symlinksSupported(cache);

/** Bytes of `p`'s chunks that are also chunks of `held` (same xorb, same index): what reuse could save. */
function shared(hub: ReturnType<typeof fakeHub>, p: string, held: string): number {
  const x = hub.xet!;
  const layout = (q: string) => x.layouts.get(x.xetHashOf.get(fileOf(hub, q).sha)!)!;
  const have = new Set(layout(held).chunks.map((c) => `${c.xorb.hash}:${c.index}`));
  return layout(p).chunks.filter((c) => have.has(`${c.xorb.hash}:${c.index}`)).reduce((s, c) => s + c.length, 0);
}

describe("downloadQuant over Xet", () => {
  it("fetches a file chunk by chunk into the cache, the shared store and a chunk record", async () => {
    const hub = hubOf();
    const progress: DownloadProgress[] = [];
    const model = await downloadQuant({ ...base(hub), quant: "Q4_K_S", token: "hf_secret", onProgress: (p) => progress.push(p) });
    const file = fileOf(hub, S);
    const xetHash = hub.xet!.xetHashOf.get(file.sha)!;
    expect(same(snap(S), A)).toBe(true);
    expect(model).toMatchObject({ quant: "Q4_K_S", complete: true, sizeBytes: A.length });

    // Over Xet only: no CDN, no resolve; the hub token to the hub only.
    expect(hub.requests.some((r) => r.url.startsWith(CDN) || r.method === "HEAD")).toBe(false);
    expect(hub.xet!.requests.filter((r) => r.kind === "xorb").length).toBeGreaterThan(0);
    expect(hub.requests.filter((r) => r.url.startsWith(CAS) || r.url.startsWith(XORBS)).every((r) => r.authorization !== "Bearer hf_secret")).toBe(true);
    expect(hub.requests.filter((r) => r.url.startsWith(XORBS)).every((r) => r.authorization === undefined)).toBe(true);
    expect(progress.some((p) => p.transport === "xet")).toBe(true);
    expect(progress[progress.length - 1]).toMatchObject({ receivedBytes: A.length, reusedBytes: 0, filesDone: 1 });

    const blob = path.join(cache, FOLDER, "blobs", file.sha);
    expect(existsSync(`${blob}.xet.json`)).toBe(true);
    const record = JSON.parse(readFileSync(`${blob}.xet.json`, "utf8"));
    expect(record).toMatchObject({ version: 1, xetHash, size: A.length });
    expect(record.terms.every((t: unknown[]) => Array.isArray(t[4]))).toBe(true);

    if (!links()) return;
    // huggingface_hub's layout: the blob a link into blobs/<xx>/<xet hash>, listed in its manifest.
    const store = sharedBlobPath(cache, xetHash);
    expect(lstatSync(blob).isSymbolicLink()).toBe(true);
    expect(same(store, A)).toBe(true);
    expect(readFileSync(path.join(cache, "blobs", ".huggingface-shared-blobs"), "utf8").replace(/\r\n/g, "\n")).toBe("1\n");
    expect(readFileSync(`${store}.refs`, "utf8")).toBe(`${FOLDER}/blobs/${file.sha}\n`);
    expect(findCachedGgufs({ env: {}, home: cache, dirs: [cache] })[0]!.sharedStore).toEqual({ path: store, alsoUsedBy: [] });
  });

  it("copies the chunks another quant here holds, found by its terms alone", async () => {
    const hub = hubOf();
    await downloadQuant({ ...base(hub), quant: "Q4_K_S" });
    rmSync(path.join(cache, FOLDER, "blobs", `${fileOf(hub, S).sha}.xet.json`));
    hub.xet!.reset();
    const progress: DownloadProgress[] = [];
    await downloadQuant({ ...base(hub), quant: "Q4_K_M", onProgress: (p) => progress.push(p) });
    expect(same(snap(M), B)).toBe(true);
    const reused = progress[progress.length - 1]!.reusedBytes;
    expect(reused).toBeGreaterThan(B.length * 0.5);
    expect(reused).toBeLessThanOrEqual(shared(hub, M, S));
    expect(hub.xet!.xorbBytes).toBeLessThan(B.length * 0.6);
  });

  it("copies every chunk it holds when the other quant has its chunk record", async () => {
    const hub = hubOf();
    await downloadQuant({ ...base(hub), quant: "Q4_K_S" });
    hub.xet!.reset();
    const progress: DownloadProgress[] = [];
    await downloadQuant({ ...base(hub), quant: "Q4_K_M", onProgress: (p) => progress.push(p) });
    expect(same(snap(M), B)).toBe(true);
    // Exactly the chunks the two share, every one, and nothing of them fetched.
    expect(progress[progress.length - 1]!.reusedBytes).toBe(shared(hub, M, S));
    expect(hub.xet!.xorbBytes).toBeLessThan(B.length - shared(hub, M, S) + 64 * 1024);
  });

  it("links a file the shared store has, fetching nothing; and collects the store only when the last link goes", async () => {
    if (!links()) return;
    const hub = hubOf();
    const first = await downloadQuant({ ...base(hub), quant: "Q4_K_S" });
    const OTHER = "someone/Qwen3-0.6B-GGUF";
    const OTHER_FOLDER = "models--someone--Qwen3-0.6B-GGUF";
    forgetXetTokens();
    const other = hubOf(OTHER);
    const progress: DownloadProgress[] = [];
    const second = await downloadQuant({ ...base(other, OTHER), quant: "Q4_K_S", onProgress: (p) => progress.push(p) });
    expect(other.requests.some((r) => r.url.startsWith(CDN) || r.url.startsWith(XORBS) || r.url.startsWith(CAS))).toBe(false);
    expect(progress[progress.length - 1]).toMatchObject({ reusedBytes: A.length, receivedBytes: A.length });
    expect(same(snap(S, OTHER_FOLDER), A)).toBe(true);

    const file = fileOf(hub, S);
    const store = sharedBlobPath(cache, hub.xet!.xetHashOf.get(file.sha)!);
    const ownBlob = path.join(cache, FOLDER, "blobs", file.sha);
    const otherBlob = path.join(cache, OTHER_FOLDER, "blobs", file.sha);
    expect(readFileSync(`${store}.refs`, "utf8")).toBe(`${FOLDER}/blobs/${file.sha}\n${OTHER_FOLDER}/blobs/${file.sha}\n`);
    const found = findCachedGgufs({ env: {}, home: cache, dirs: [cache] });
    expect(found.find((m) => m.repo === REPO)!.sharedStore).toEqual({ path: store, alsoUsedBy: [otherBlob] });
    expect(found.find((m) => m.repo === OTHER)!.sharedStore).toEqual({ path: store, alsoUsedBy: [ownBlob] });

    // The first goes: its links only; the store keeps the bytes for the other, its manifest rewritten.
    // (Only its chunk record, a few KB, is freed.)
    expect(await removeCachedGguf(first, cache)).toBeLessThan(10_000);
    expect(existsSync(path.join(cache, FOLDER))).toBe(false);
    expect(existsSync(store)).toBe(true);
    expect(readFileSync(`${store}.refs`, "utf8")).toBe(`${OTHER_FOLDER}/blobs/${file.sha}\n`);
    expect(same(second.path, A)).toBe(true);
    // The last goes: the store file and its manifest too.
    expect(await removeCachedGguf(second, cache)).toBe(A.length);
    expect(existsSync(store)).toBe(false);
    expect(existsSync(`${store}.refs`)).toBe(false);
    expect(existsSync(path.join(cache, OTHER_FOLDER))).toBe(false);
  });

  it("resumes a download stopped halfway over the other transport, both ways", async () => {
    for (const [firstWay, secondWay] of [["xet", "https"], ["https", "xet"]] as const) {
      fresh();
      const hub = hubOf();
      hub.cdn.pieceDelayMs = 2;
      hub.cdn.pieceBytes = 32 * 1024;
      const controller = new AbortController();
      await expect(
        downloadQuant({
          ...base(hub),
          quant: "Q4_K_S",
          transport: firstWay,
          connections: 1,
          // Progress is said at most every 250 ms by the clock: one that moves a second a reading says
          // every step, so the stop lands where the test means it to however fast this machine is.
          now: ticking(),
          chunkBytes: MiB,
          signal: controller.signal,
          onProgress: (p) => {
            if (p.receivedBytes >= MiB) controller.abort();
          },
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(readdirSync(path.join(cache, FOLDER, "blobs")).some((n) => n.endsWith(".partial.json"))).toBe(true);
      hub.resetCounters();
      hub.xet!.reset();
      const progress: DownloadProgress[] = [];
      await downloadQuant({ ...base(hub), quant: "Q4_K_S", transport: secondWay, onProgress: (p) => progress.push(p) });
      expect(same(snap(S), A)).toBe(true);
      expect(progress[0]!.receivedBytes).toBeGreaterThanOrEqual(MiB);
      expect({ resumedAs: secondWay, transports: [...new Set(progress.map((p) => `${p.phase}:${p.transport ?? "-"}:${p.transportNote ?? ""}`))] }).toMatchObject({ transports: expect.arrayContaining([expect.stringContaining(`:${secondWay}:`)]) });
      const fetched = secondWay === "https" ? hub.cdnBytes : hub.xet!.xorbBytes;
      expect(fetched).toBeLessThan(A.length * 0.75);
    }
  });

  it("asks the reconstruction again when a xorb link has expired", async () => {
    const hub = hubOf();
    hub.xet!.behaviour.expireTimes = 2;
    await downloadQuant({ ...base(hub), quant: "Q4_K_S", connections: 1 });
    expect(same(snap(S), A)).toBe(true);
    const windows = Math.ceil(A.length / MiB);
    // One whole-file reconstruction, one per window, and one more per expiry.
    expect(hub.xet!.requests.filter((r) => r.kind === "recon").length).toBe(1 + windows + 2);
  });

  it("asks for a new read token when the one it has is about to run out", async () => {
    const hub = hubOf();
    let clock = 1_000_000_000_000;
    const tick = () => (clock += 30_000);
    hub.xet!.behaviour.now = () => clock;
    hub.xet!.behaviour.tokenTtlS = 100;
    await downloadQuant({ ...base(hub), quant: "Q4_K_S", connections: 1, tokenNow: tick });
    expect(same(snap(S), A)).toBe(true);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").length).toBeGreaterThan(1);
  });

  it("reads v1 reconstructions where v2 is not served", async () => {
    const hub = hubOf();
    hub.xet!.behaviour.v1Only = true;
    await downloadQuant({ ...base(hub), quant: "Q4_K_S" });
    expect(same(snap(S), A)).toBe(true);
  });

  it("downloads over HTTPS, and says why, when Xet has no token for it or fails before writing", async () => {
    const hub = hubOf();
    hub.xet!.behaviour.tokenStatus = 404;
    const progress: DownloadProgress[] = [];
    await downloadQuant({ ...base(hub), quant: "Q4_K_S", onProgress: (p) => progress.push(p) });
    expect(same(snap(S), A)).toBe(true);
    expect(progress.some((p) => p.transport === "https" && /Xet was not available \(.*HTTP 404\)/.test(p.transportNote ?? ""))).toBe(true);
    expect(hub.cdnBytes).toBe(A.length);

    fresh();
    forgetXetTokens();
    const broken = hubOf();
    broken.xet!.behaviour.xorbStatus = 500;
    const said: DownloadProgress[] = [];
    await downloadQuant({ ...base(broken), quant: "Q4_K_S", attempts: 2, onProgress: (p) => said.push(p) });
    expect(same(snap(S), A)).toBe(true);
    expect(said.some((p) => /Xet failed before writing anything/.test(p.transportNote ?? ""))).toBe(true);

    // Asked for Xet and only Xet: it fails instead.
    fresh();
    forgetXetTokens();
    const gated = hubOf();
    gated.xet!.behaviour.tokenStatus = 401;
    await expect(downloadQuant({ ...base(gated), quant: "Q4_K_S", transport: "xet" })).rejects.toThrow(/is gated or private/);
    await expect(downloadRepoFiles({ ...base(hubOf()), paths: ["README.md"], transport: "xet" })).rejects.toThrow(/is not kept in Xet/);
  });

  it("keeps out of the shared store when the environment says so, or the folder is not one", async () => {
    const hub = hubOf();
    await downloadQuant({ ...base(hub), quant: "Q4_K_S", env: { HF_HUB_DISABLE_SHARED_BLOBS: "1" } });
    const blob = path.join(cache, FOLDER, "blobs", fileOf(hub, S).sha);
    expect(lstatSync(blob).isFile() || !lstatSync(snap(S)).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(cache, "blobs"))).toBe(false);

    // HF_HUB_DISABLE_XET: over HTTPS, and no store.
    fresh();
    const plain = hubOf();
    await downloadQuant({ ...base(plain), quant: "Q4_K_S", env: { HF_HUB_DISABLE_XET: "true" } });
    expect(plain.xet!.requests.length).toBe(0);
    expect(plain.cdnBytes).toBe(A.length);

    // A `blobs` folder someone else put there, unmarked: never taken over.
    fresh();
    mkdirSync(path.join(cache, "blobs"));
    writeFileSync(path.join(cache, "blobs", "theirs.txt"), "x");
    await downloadQuant({ ...base(hubOf()), quant: "Q4_K_S" });
    expect(readdirSync(path.join(cache, "blobs"))).toEqual(["theirs.txt"]);
    expect(lstatSync(blob).isFile() || !lstatSync(snap(S)).isSymbolicLink()).toBe(true);
  });
});

describe("downloadRepoFiles", () => {
  it("downloads files by path, whatever they are, and says where each is", async () => {
    const hub = hubOf();
    const progress: DownloadProgress[] = [];
    const got = await downloadRepoFiles({ ...base(hub), paths: ["README.md", S], label: "speech", onProgress: (p) => progress.push(p) });
    expect(got.revision).toBe(SHA);
    expect(got.files).toEqual([
      { path: "README.md", localPath: snap("README.md"), size: 3000 },
      { path: S, localPath: snap(S), size: A.length },
    ]);
    expect(same(snap("README.md"), fileOf(hub, "README.md").bytes!)).toBe(true);
    expect(same(snap(S), A)).toBe(true);
    expect(progress.every((p) => p.quant === "speech")).toBe(true);
    // The small file over HTTPS (not in Xet), the GGUF over Xet.
    expect(progress.some((p) => p.file === "README.md" && p.transport === "https")).toBe(true);
    expect(progress.some((p) => p.file === S && p.transport === "xet")).toBe(true);
    await expect(downloadRepoFiles({ ...base(hub), paths: ["nope.bin"] })).rejects.toThrow(/has no file "nope.bin"/);
  });
});
