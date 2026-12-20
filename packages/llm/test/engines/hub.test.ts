import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findCachedGgufs } from "../../src/engines/hfCache.js";
import { hubEndpoint, hubToken, readHubRepo, readRepoFiles, searchHub } from "../../src/engines/hub.js";
import type { MachineInfo } from "../../src/engines/types.js";
import { bytesOf, ENDPOINT, fakeHub, type FakeFile } from "./fakeHub.js";

/**
 * Reading the hub: search, and a repo's files as quants, against a fake hub laid out like
 * unsloth/DeepSeek-V4.1-Flash-1017-GGUF (its real file names and sizes, fewer quants).
 */

let root: string;
beforeEach(() => {
  root = path.join(process.env.TEMP ?? "/tmp", `dai-hub-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const REPO = "unsloth/DeepSeek-V4.1-Flash-1017-GGUF";
const SHA = "dfcee0ec8d6b874c6663eca0fc55d90ab32534c8";
const IQ1_S = [5780868, 49120285248, 48899707008, 24358544704, 110595290592];
const IQ1_M = [5780868, 49707332128, 49292777280, 40803165856, 110595290592];

const deepseekFiles = (): FakeFile[] => [
  { path: ".gitattributes", size: 11135, lfs: false },
  { path: "README.md", size: 7355, lfs: false },
  // The tree does not promise part order.
  ...[5, 3, 1, 2, 4].map((n) => ({ path: `UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-0000${n}-of-00005.gguf`, size: IQ1_S[n - 1]! })),
  ...[1, 2, 3, 4, 5].map((n) => ({ path: `UD-IQ1_M/DeepSeek-V4.1-Flash-1017-UD-IQ1_M-0000${n}-of-00005.gguf`, size: IQ1_M[n - 1]! })),
  { path: "dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf", size: 7976914240 },
  { path: "dspark/dspark-DeepSeek-V4.1-Flash-1017-BF16.gguf", size: 8506281280 },
  { path: "MTP/mtp-DeepSeek-V4.1-Flash-1017-Q8_0.gguf", size: 3_000_000_000 },
  { path: "other/SomethingElse-Q4_K_M.gguf", size: 4_000_000_000 },
  { path: "engram/DeepSeek-V4.1-Flash-1017-engram-Q5_K.gguf_file", size: 135172021792 },
  { path: "imatrix_unsloth.gguf", size: 789186368 },
  { path: "mmproj-BF16.gguf", size: 972208288 },
  { path: "mmproj-F16.gguf", size: 971004064 },
  { path: "mmproj-F32.gguf", size: 1_900_000_000 },
];

const GiB = 2 ** 30;
const rtx4090: MachineInfo = {
  os: "windows",
  arch: "x64",
  gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 4090", memoryBytes: 24 * GiB }],
  memoryBytes: 128 * GiB,
  freeMemoryBytes: 100e9,
  notes: [],
};

const put = (file: string, bytes: number) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes));
};

describe("hubToken / hubEndpoint", () => {
  it("takes HF_TOKEN, then HUGGING_FACE_HUB_TOKEN, then the token file under HF_HOME, then ~/.cache/huggingface/token", () => {
    const home = path.join(root, "home");
    const hfHome = path.join(root, "hf");
    expect(hubToken({ env: { HF_TOKEN: " hf_a ", HUGGING_FACE_HUB_TOKEN: "hf_b" }, home })).toBe("hf_a");
    expect(hubToken({ env: { HUGGING_FACE_HUB_TOKEN: "hf_b" }, home })).toBe("hf_b");
    expect(hubToken({ env: {}, home })).toBeUndefined();
    put(path.join(home, ".cache", "huggingface", "token"), 0);
    writeFileSync(path.join(home, ".cache", "huggingface", "token"), "hf_default\n");
    expect(hubToken({ env: {}, home })).toBe("hf_default");
    put(path.join(hfHome, "token"), 0);
    writeFileSync(path.join(hfHome, "token"), "hf_home\n");
    expect(hubToken({ env: { HF_HOME: hfHome }, home })).toBe("hf_home");
    // An empty token file is no token: the next place is read.
    writeFileSync(path.join(hfHome, "token"), "\n");
    expect(hubToken({ env: { HF_HOME: hfHome }, home })).toBe("hf_default");
  });

  it("uses HF_ENDPOINT when set", () => {
    expect(hubEndpoint({})).toBe("https://huggingface.co");
    expect(hubEndpoint({ HF_ENDPOINT: "https://hf-mirror.com/" })).toBe("https://hf-mirror.com");
  });
});

describe("searchHub", () => {
  it("asks for GGUF repos, most downloaded first, and reads each row", async () => {
    const hub = fakeHub({
      repo: REPO,
      sha: SHA,
      files: [],
      search: [
        {
          id: "unsloth/Qwen3.8-Flash-Next-GGUF",
          gated: false,
          lastModified: "2026-12-01T00:00:00.000Z",
          likes: 1904,
          downloads: 9188353,
          pipeline_tag: "image-text-to-text",
          tags: ["gguf"],
        },
        { id: "someone/Gated-GGUF", gated: "manual", likes: 3, downloads: 10 },
      ],
    });
    const rows = await searchHub("Qwen3.8", { fetch: hub.fetch, token: "hf_secret" });
    expect(rows).toEqual([
      {
        repo: "unsloth/Qwen3.8-Flash-Next-GGUF",
        downloads: 9188353,
        likes: 1904,
        updatedAt: "2026-12-01T00:00:00.000Z",
        gated: false,
        pipeline: "image-text-to-text",
      },
      { repo: "someone/Gated-GGUF", downloads: 10, likes: 3, gated: "manual" },
    ]);
    const asked = new URL(hub.requests[0]!.url);
    expect(Object.fromEntries(asked.searchParams)).toEqual({ search: "Qwen3.8", filter: "gguf", sort: "downloads", direction: "-1", limit: "30" });
    expect(hub.requests[0]!.authorization).toBe("Bearer hf_secret");
    expect(asked.toString()).not.toContain("hf_secret");
  });
});

describe("readHubRepo", () => {
  it("gathers parts into quants, attaches the F16 projector, and lists drafters and other GGUFs as extras", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: deepseekFiles(), pageSize: 4, license: "mit", pipeline: "image-text-to-text" });
    const info = await readHubRepo(REPO, { fetch: hub.fetch, cacheDirs: [root], machine: rtx4090, diskFree: async () => 1e12 });

    expect(info).toMatchObject({
      repo: REPO,
      revision: SHA,
      gated: false,
      pipeline: "image-text-to-text",
      license: "mit",
      url: `${ENDPOINT}/${REPO}`,
      diskFreeBytes: 1e12,
    });
    // Every page of the tree was read.
    expect(hub.requests.filter((r) => r.url.includes("/tree/")).length).toBe(Math.ceil((deepseekFiles().length + 6) / 4));

    expect(info.quants.map((q) => [q.quant, q.kind, q.parts])).toEqual([
      ["UD-IQ1_S", "model", 5],
      ["UD-IQ1_M", "model", 5],
      ["mtp-DeepSeek-V4.1-Flash-1017-Q8_0", "extra", 1],
      ["SomethingElse-Q4_K_M", "extra", 1],
      ["dspark-DeepSeek-V4.1-Flash-1017-Q8_0", "extra", 1],
      ["dspark-DeepSeek-V4.1-Flash-1017-BF16", "extra", 1],
    ]);
    const [iq1s] = info.quants;
    expect(iq1s!.files.map((f) => f.path)).toEqual([1, 2, 3, 4, 5].map((n) => `UD-IQ1_S/DeepSeek-V4.1-Flash-1017-UD-IQ1_S-0000${n}-of-00005.gguf`));
    expect(iq1s!.mmproj?.path).toBe("mmproj-F16.gguf");
    expect(iq1s!.sizeBytes).toBe(IQ1_S.reduce((a, b) => a + b, 0) + 971004064);
    expect(iq1s!.label).toBe("DeepSeek-V4.1-Flash-1017 · UD-IQ1_S");
    expect(iq1s!.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(iq1s!.cached).toBe("none");
    expect(iq1s!.fit?.where).toBe("disk");
    // Extras carry no projector.
    expect(info.quants.filter((q) => q.kind === "extra").every((q) => q.mmproj === undefined)).toBe(true);
  });

  it("says what the cache holds of each quant at this revision, under the label and alias the cache reader uses", async () => {
    const files: FakeFile[] = [
      { path: "Qwen3-0.6B-Q4_K_M.gguf", size: 400 },
      { path: "Qwen3-0.6B-Q8_0.gguf", size: 600 },
      { path: "BF16/Qwen3-0.6B-BF16-00001-of-00002.gguf", size: 700 },
      { path: "BF16/Qwen3-0.6B-BF16-00002-of-00002.gguf", size: 700 },
      { path: "mmproj-F16.gguf", size: 50 },
    ];
    const hub = fakeHub({ repo: "unsloth/Qwen3-0.6B-GGUF", sha: SHA, files });
    const snap = path.join(root, "models--unsloth--Qwen3-0.6B-GGUF", "snapshots", SHA);
    put(path.join(snap, "Qwen3-0.6B-Q4_K_M.gguf"), 400);
    put(path.join(snap, "mmproj-F16.gguf"), 50);
    put(path.join(snap, "BF16", "Qwen3-0.6B-BF16-00002-of-00002.gguf"), 700);
    put(path.join(snap, "Qwen3-0.6B-Q8_0.gguf"), 599); // short: not whole
    const info = await readHubRepo("unsloth/Qwen3-0.6B-GGUF", { fetch: hub.fetch, cacheDirs: [root], diskFree: async () => undefined });
    expect(info.quants.map((q) => [q.quant, q.cached, q.sizeBytes])).toEqual([
      ["Q4_K_M", "complete", 450],
      ["Q8_0", "none", 650], // the projector they share is there, but none of this quant
      ["BF16", "partial", 1450],
    ]);
    expect(info.diskFreeBytes).toBeUndefined();

    const cached = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    for (const model of cached) {
      const quant = info.quants.find((q) => q.quant === model.quant)!;
      expect(quant.label).toBe(model.label);
    }
    expect(cached.map((m) => m.alias).sort()).toEqual(["Qwen3-0.6B-BF16", "Qwen3-0.6B-Q4_K_M", "Qwen3-0.6B-Q8_0"]);
  });

  it("calls a quant whose parts are all there without its projector partial", async () => {
    const hub = fakeHub({ repo: "org/Vis-GGUF", sha: SHA, files: [{ path: "Vis-Q4_K_M.gguf", size: 40 }, { path: "mmproj-F16.gguf", size: 5 }] });
    put(path.join(root, "models--org--Vis-GGUF", "snapshots", SHA, "Vis-Q4_K_M.gguf"), 40);
    const info = await readHubRepo("org/Vis-GGUF", { fetch: hub.fetch, cacheDirs: [root], diskFree: async () => undefined });
    expect(info.quants.map((q) => q.cached)).toEqual(["partial"]);
  });

  it("counts a file whose blob is whole as held, and offers a lone projector as an extra", async () => {
    const hub = fakeHub({ repo: "org/Proj-GGUF", sha: SHA, files: [{ path: "mmproj-model-f16.gguf", size: 30 }] });
    const blob = hub.files[0]!.sha;
    put(path.join(root, "models--org--Proj-GGUF", "blobs", blob), 30);
    const info = await readHubRepo("org/Proj-GGUF", { fetch: hub.fetch, cacheDirs: [root], diskFree: async () => 5 });
    expect(info.quants).toMatchObject([{ quant: "mmproj-model-f16", kind: "extra", parts: 1, sizeBytes: 30, cached: "complete" }]);
  });

  it("says a repo that is not there, or private, is not there", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: [] });
    await expect(readHubRepo("nobody/Nothing-GGUF", { fetch: hub.fetch, cacheDirs: [] })).rejects.toThrow(/not on Hugging Face, or it is private/);
    await expect(readHubRepo("../etc", { fetch: hub.fetch })).rejects.toThrow(/not a Hugging Face repo id/);
  });

  it("reads a gated repo's files (listing is public) and says it is gated", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: deepseekFiles().slice(0, 7), gated: "manual" });
    const info = await readHubRepo(REPO, { fetch: hub.fetch, cacheDirs: [], diskFree: async () => undefined });
    expect(info.gated).toBe("manual");
    expect(info.quants[0]!.quant).toBe("UD-IQ1_S");
  });

  it("lists every file with its size, sha256 and Xet hash (none for a file that is not in Xet)", async () => {
    const hub = fakeHub({ repo: REPO, sha: SHA, files: [{ path: "README.md", bytes: bytesOf(100, 1), lfs: false }, { path: "a.gguf", bytes: bytesOf(5000, 2) }], xet: true });
    const listed = await readRepoFiles(REPO, { fetch: hub.fetch });
    expect(listed.sha).toBe(SHA);
    const [readme, gguf] = listed.files;
    expect(readme).toEqual({ path: "README.md", size: 100, gitOid: hub.files[0]!.oid });
    expect(gguf).toMatchObject({ path: "a.gguf", size: 5000, sha256: hub.files[1]!.sha, xetHash: hub.xet!.xetHashOf.get(hub.files[1]!.sha) });
    expect(gguf!.xetHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
