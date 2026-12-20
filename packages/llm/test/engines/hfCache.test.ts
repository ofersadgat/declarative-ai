import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findCachedGgufs, huggingFaceCacheDirs, modelFit, quantOf } from "../../src/engines/hfCache.js";
import type { MachineInfo } from "../../src/engines/types.js";

/**
 * Reading Hugging Face's cache, laid out as `huggingface_hub` lays it out (real files, as on Windows
 * without symlink rights; and links into `blobs/` where this host lets a test make them). The repo and
 * file names are the ones on the machine this was written on.
 */

let root: string;
beforeEach(() => {
  root = path.join(process.env.TEMP ?? "/tmp", `dai-hf-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (file: string, bytes = 10) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes));
};

const REPO = "models--unsloth--DeepSeek-V4.1-Flash-1017-GGUF";
const REV = "dfcee0ec8d6b874c6663eca0fc55d90ab32534c8";

function deepseek(cache: string, parts: number[] = [1, 2, 3, 4, 5]): string {
  const snap = path.join(cache, REPO, "snapshots", REV);
  put(path.join(cache, REPO, "refs", "main"));
  writeFileSync(path.join(cache, REPO, "refs", "main"), REV);
  for (const n of parts) put(path.join(snap, "UD-IQ1_S", `DeepSeek-V4.1-Flash-1017-UD-IQ1_S-0000${n}-of-00005.gguf`), 100 * n);
  put(path.join(snap, "dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf"), 7);
  put(path.join(snap, "mmproj-F16.gguf"), 3);
  put(path.join(snap, "imatrix_unsloth.gguf"), 3);
  put(path.join(snap, "DeepSeek-engram.gguf"), 3);
  return snap;
}

describe("findCachedGgufs", () => {
  it("gathers a split model into one, attaches its projector and drafters, and leaves out companions", () => {
    const snap = deepseek(root);
    const models = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    expect(models).toEqual([
      {
        repo: "unsloth/DeepSeek-V4.1-Flash-1017-GGUF",
        revision: REV,
        quant: "UD-IQ1_S",
        files: [1, 2, 3, 4, 5].map((n) => path.join(snap, "UD-IQ1_S", `DeepSeek-V4.1-Flash-1017-UD-IQ1_S-0000${n}-of-00005.gguf`)),
        path: path.join(snap, "UD-IQ1_S", "DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf"),
        parts: 5,
        complete: true,
        sizeBytes: 1500,
        mmproj: path.join(snap, "mmproj-F16.gguf"),
        label: "DeepSeek-V4.1-Flash-1017 · UD-IQ1_S",
        alias: "DeepSeek-V4.1-Flash-1017-UD-IQ1_S",
        drafters: [path.join(snap, "dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf")],
      },
    ]);
  });

  it("lists every whole drafter in the snapshot, smallest first, and none that is missing a part", () => {
    const snap = deepseek(root);
    put(path.join(snap, "mtp-DeepSeek-V4.1-Flash-1017-BF16.gguf"), 5);
    put(path.join(snap, "big", "DeepSeek-draft-Q8_0-00001-of-00002.gguf"), 50);
    put(path.join(snap, "big", "DeepSeek-draft-Q8_0-00002-of-00002.gguf"), 50);
    put(path.join(snap, "half", "DeepSeek-draft-F16-00002-of-00002.gguf"), 50);
    const [model] = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    expect(model!.drafters).toEqual([
      path.join(snap, "mtp-DeepSeek-V4.1-Flash-1017-BF16.gguf"),
      path.join(snap, "dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf"),
      path.join(snap, "big", "DeepSeek-draft-Q8_0-00001-of-00002.gguf"),
    ]);
  });

  it("says a model whose download stopped partway is incomplete, still naming its first part", () => {
    const snap = deepseek(root, [2, 3]);
    const [model] = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    expect(model).toMatchObject({ complete: false, parts: 5, sizeBytes: 500 });
    expect(model!.path).toBe(path.join(snap, "UD-IQ1_S", "DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf"));
    expect(model!.files).toHaveLength(2);
  });

  it("reads main's snapshot first and an older one only for GGUFs main does not have", () => {
    deepseek(root);
    const old = path.join(root, REPO, "snapshots", "0ld");
    put(path.join(old, "UD-IQ1_S", "DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf"));
    put(path.join(old, "DeepSeek-V4.1-Flash-1017-Q4_K_M.gguf"), 42);
    put(path.join(old, "DeepSeek-V4.1-Flash-1017-Q2_K.gguf.incomplete"), 42);
    const models = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    expect(models.map((m) => [m.revision, m.quant, m.parts, m.complete])).toEqual([
      [REV, "UD-IQ1_S", 5, true],
      ["0ld", "Q4_K_M", 1, true],
    ]);
    expect(models[1]).toMatchObject({ alias: "DeepSeek-V4.1-Flash-1017-Q4_K_M", label: "DeepSeek-V4.1-Flash-1017 · Q4_K_M", sizeBytes: 42 });
  });

  it("follows links into blobs and skips one whose blob is not there yet", () => {
    const repo = path.join(root, "models--org--Tiny-GGUF");
    const blob = path.join(repo, "blobs", "abc");
    put(blob, 64);
    const snap = path.join(repo, "snapshots", "r1");
    mkdirSync(snap, { recursive: true });
    try {
      symlinkSync(path.join("..", "..", "blobs", "abc"), path.join(snap, "Tiny-Q8_0.gguf"), "file");
      symlinkSync(path.join("..", "..", "blobs", "missing"), path.join(snap, "Tiny-F16.gguf"), "file");
    } catch {
      return; // this host does not let a test make links (Windows without developer mode)
    }
    const models = findCachedGgufs({ env: {}, home: root, dirs: [root] });
    expect(models.map((m) => [m.quant, m.sizeBytes])).toEqual([["Q8_0", 64]]);
  });

  it("finds nothing, without throwing, where there is no cache", () => {
    expect(findCachedGgufs({ env: {}, home: path.join(root, "nobody") })).toEqual([]);
  });
});

describe("huggingFaceCacheDirs", () => {
  it("reads every place Hugging Face's library would use, in its order, each existing one once", () => {
    const hub = path.join(root, "hub-cache");
    const hfHome = path.join(root, "hf-home");
    const home = path.join(root, "home");
    mkdirSync(hub, { recursive: true });
    mkdirSync(path.join(hfHome, "hub"), { recursive: true });
    mkdirSync(path.join(home, ".cache", "huggingface", "hub"), { recursive: true });
    const env = { HF_HUB_CACHE: hub, HF_HOME: hfHome, XDG_CACHE_HOME: path.join(root, "absent") };
    expect(huggingFaceCacheDirs(env, home)).toEqual([hub, path.join(hfHome, "hub"), path.join(home, ".cache", "huggingface", "hub")]);
    // The same folder named twice is one.
    expect(huggingFaceCacheDirs({ HF_HUB_CACHE: path.join(hfHome, "hub"), HF_HOME: hfHome }, path.join(root, "x"))).toEqual([path.join(hfHome, "hub")]);
  });
});

describe("quantOf", () => {
  it.each([
    ["DeepSeek-V4.1-Flash-1017-UD-IQ1_S-00001-of-00005.gguf", "UD-IQ1_S"],
    ["UD-IQ1_S", "UD-IQ1_S"],
    ["Qwen3-8B-Q4_K_M.gguf", "Q4_K_M"],
    ["Qwen3-8B-UD-Q4_K_XL.gguf", "UD-Q4_K_XL"],
    ["model-ud-q2_k_xl.gguf", "UD-Q2_K_XL"],
    ["model-IQ2_XXS.gguf", "IQ2_XXS"],
    ["model-TQ1_0.gguf", "TQ1_0"],
    ["model.Q8_0.gguf", "Q8_0"],
    ["model-Q8_K_XL.gguf", "Q8_K_XL"],
    ["gpt-oss-20b-MXFP4.gguf", "MXFP4"],
    ["gpt-oss-120b-MXFP4_MOE-00001-of-00002.gguf", "MXFP4_MOE"],
    ["model-BF16.gguf", "BF16"],
    ["mmproj-F16.gguf", "F16"],
    ["F32", "F32"],
    ["model-Q3_K.gguf", "Q3_K"],
    ["model-IQ4_NL.gguf", "IQ4_NL"],
  ])("%s → %s", (name, quant) => {
    expect(quantOf(name)).toBe(quant);
  });

  it("finds none in a name without one", () => {
    expect(quantOf("model.gguf")).toBeUndefined();
    expect(quantOf("XQ4_K_M2.gguf")).toBeUndefined();
  });
});

describe("modelFit", () => {
  // Machines report memory in GiB (a 4090 is 24 GiB), so the fixtures do too.
  const GiB = 2 ** 30;
  const rtx4090: MachineInfo = {
    os: "windows",
    arch: "x64",
    gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 4090", memoryBytes: 24 * GiB }],
    memoryBytes: 128 * GiB,
    freeMemoryBytes: 100e9,
    notes: [],
  };

  it("fits a model in the GPU with room for llama.cpp's own buffers", () => {
    expect(modelFit(20e9, rtx4090)).toEqual({ where: "gpu", says: "20 GB fits in this machine's 24 GB of GPU memory" });
    expect(modelFit(25e9, rtx4090).where).toBe("memory");
  });

  it("splits a larger one between the GPU and memory", () => {
    expect(modelFit(100e9, rtx4090)).toEqual({
      where: "memory",
      says: "100 GB is more than the GPU's 24 GB: llama.cpp puts what it can on the GPU and the rest in memory",
    });
  });

  it("reads one larger than both together from disk", () => {
    expect(modelFit(233e9, rtx4090)).toEqual({
      where: "disk",
      says: "233 GB is more than this machine's 152 GB of memory and GPU memory together: it is read from disk as it runs, slowly",
    });
  });

  it("counts three quarters of an Apple machine's unified memory as the GPU's", () => {
    const mac: MachineInfo = { os: "macos", arch: "arm64", gpus: [{ vendor: "apple", name: "Apple M3 Max" }], memoryBytes: 64 * GiB, freeMemoryBytes: 40e9, notes: [] };
    expect(modelFit(40e9, mac).where).toBe("gpu");
    expect(modelFit(55e9, mac).where).toBe("memory");
    expect(modelFit(70e9, mac).where).toBe("disk");
  });

  it("runs on the CPU, in memory, where there is no GPU", () => {
    const cpu: MachineInfo = { os: "linux", arch: "x64", gpus: [], memoryBytes: 32 * GiB, freeMemoryBytes: 20e9, notes: [] };
    expect(modelFit(7.5e9, cpu)).toEqual({ where: "memory", says: "7.5 GB fits in this machine's 32 GB of memory, on the CPU" });
  });
});
