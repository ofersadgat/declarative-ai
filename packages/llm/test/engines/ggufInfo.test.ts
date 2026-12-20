import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kvCacheBytes, kvTypeBytes, readGgufInfo } from "../../src/engines/ggufInfo.js";
import type { GgufInfo } from "../../src/engines/types.js";

/**
 * GGUF headers written here byte for byte, as llama.cpp's writer lays them out (little-endian; a key, its
 * type, its value), with the shapes that matter: a plain transformer, DeepSeek's MLA, a mixture of
 * experts with per-layer KV head counts, and a tokenizer array big enough that holding it would show.
 */

type V =
  | { t: "u32"; v: number }
  | { t: "i32"; v: number }
  | { t: "u64"; v: bigint }
  | { t: "f32"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "str"; v: string }
  | { t: "arr"; of: "u32" | "i32" | "f32" | "str"; v: (number | string)[] };

const TYPE = { u32: 4, i32: 5, f32: 6, bool: 7, str: 8, arr: 9, u64: 10 } as const;

function str(s: string): Buffer {
  const bytes = Buffer.from(s, "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([len, bytes]);
}

function scalar(t: "u32" | "i32" | "f32", v: number): Buffer {
  const b = Buffer.alloc(4);
  if (t === "u32") b.writeUInt32LE(v);
  else if (t === "i32") b.writeInt32LE(v);
  else b.writeFloatLE(v);
  return b;
}

function value(v: V): Buffer {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(TYPE[v.t]);
  switch (v.t) {
    case "u32":
    case "i32":
    case "f32":
      return Buffer.concat([type, scalar(v.t, v.v)]);
    case "u64": {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(v.v);
      return Buffer.concat([type, b]);
    }
    case "bool":
      return Buffer.concat([type, Buffer.from([v.v ? 1 : 0])]);
    case "str":
      return Buffer.concat([type, str(v.v)]);
    case "arr": {
      const head = Buffer.alloc(12);
      head.writeUInt32LE(TYPE[v.of], 0);
      head.writeBigUInt64LE(BigInt(v.v.length), 4);
      const items = v.v.map((x) => (v.of === "str" ? str(String(x)) : scalar(v.of, Number(x))));
      return Buffer.concat([type, head, ...items]);
    }
  }
}

/** A GGUF of `kvs`, then `tail` bytes standing in for the tensors (never read). */
function gguf(kvs: [string, V][], options: { version?: number; tail?: number; magic?: string } = {}): Buffer {
  const head = Buffer.alloc(24);
  head.write(options.magic ?? "GGUF", 0, "latin1");
  head.writeUInt32LE(options.version ?? 3, 4);
  head.writeBigUInt64LE(7n, 8);
  head.writeBigUInt64LE(BigInt(kvs.length), 16);
  return Buffer.concat([head, ...kvs.map(([k, v]) => Buffer.concat([str(k), value(v)])), Buffer.alloc(options.tail ?? 0, 0xab)]);
}

const u32 = (v: number): V => ({ t: "u32", v });
const s = (v: string): V => ({ t: "str", v });

let dir: string;
beforeEach(() => {
  dir = path.join(process.env.TEMP ?? "/tmp", `dai-gguf-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, bytes: Buffer): string => {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
};

describe("readGgufInfo", () => {
  it("reads a plain transformer's shape, skipping a tokenizer of several MB on the way", async () => {
    // 200,000 tokens of ~20 bytes: about 5.6 MB of strings, read past a megabyte at a time.
    const tokens = Array.from({ length: 200_000 }, (_, i) => `token-number-${i.toString().padStart(8, "0")}`);
    const file = write(
      "llama.gguf",
      gguf(
        [
          ["general.architecture", s("llama")],
          ["general.name", s("Llama 3.1 8B")],
          ["general.tags", { t: "arr", of: "str", v: ["a", "b"] }],
          ["llama.context_length", u32(131072)],
          ["llama.block_count", u32(32)],
          ["llama.embedding_length", u32(4096)],
          ["llama.attention.head_count", u32(32)],
          ["llama.attention.head_count_kv", u32(8)],
          ["llama.rope.dimension_count", u32(128)],
          ["llama.rope.freq_base", { t: "f32", v: 500000 }],
          ["tokenizer.ggml.tokens", { t: "arr", of: "str", v: tokens }],
          ["tokenizer.ggml.scores", { t: "arr", of: "f32", v: Array.from({ length: 200_000 }, () => 0.5) }],
          ["tokenizer.ggml.add_bos_token", { t: "bool", v: true }],
          ["general.file_type", { t: "u64", v: 15n }],
        ],
        { tail: 4096 },
      ),
    );
    expect(await readGgufInfo(file)).toEqual({
      architecture: "llama",
      name: "Llama 3.1 8B",
      contextLength: 131072,
      blockCount: 32,
      embeddingLength: 4096,
      headCount: 32,
      headCountKv: 8,
      ropeDimensionCount: 128,
    });
  });

  it("reads DeepSeek's MLA shape: the KV rank and the rope part", async () => {
    const file = write(
      "deepseek.gguf",
      gguf([
        ["general.architecture", s("deepseek2")],
        ["deepseek2.context_length", u32(163840)],
        ["deepseek2.block_count", u32(61)],
        ["deepseek2.embedding_length", u32(7168)],
        ["deepseek2.attention.head_count", u32(128)],
        ["deepseek2.attention.head_count_kv", u32(1)],
        ["deepseek2.attention.key_length", u32(576)],
        ["deepseek2.attention.value_length", u32(512)],
        ["deepseek2.attention.kv_lora_rank", u32(512)],
        ["deepseek2.rope.dimension_count", u32(64)],
        ["deepseek2.expert_count", u32(256)],
        ["deepseek2.expert_used_count", u32(8)],
      ]),
    );
    const info = await readGgufInfo(file);
    expect(info).toMatchObject({ architecture: "deepseek2", kvLoraRank: 512, ropeDimensionCount: 64, expertCount: 256, expertUsedCount: 8, blockCount: 61 });
    // 32K × 61 layers × (512 + 64) × 2 bytes.
    expect(kvCacheBytes(info, 32768)).toBe(32768 * 61 * 576 * 2);
    expect(kvCacheBytes(info, 32768, { kType: "q8_0" })).toBe(Math.round(32768 * 61 * 576 * (34 / 32)));
  });

  it("takes the largest of per-layer KV head counts, and reads a mixture of experts and a sliding window", async () => {
    const file = write(
      "moe.gguf",
      gguf(
        [
          ["general.architecture", s("qwen3moe")],
          ["qwen3moe.block_count", u32(4)],
          ["qwen3moe.context_length", u32(40960)],
          ["qwen3moe.embedding_length", u32(2048)],
          ["qwen3moe.attention.head_count", u32(32)],
          ["qwen3moe.attention.head_count_kv", { t: "arr", of: "i32", v: [4, 0, 4, 2] }],
          ["qwen3moe.attention.key_length", u32(128)],
          ["qwen3moe.attention.value_length", u32(128)],
          ["qwen3moe.attention.sliding_window", u32(4096)],
          ["qwen3moe.expert_count", u32(128)],
          ["qwen3moe.expert_used_count", u32(8)],
        ],
        { version: 2 },
      ),
    );
    const info = await readGgufInfo(file);
    expect(info).toEqual({
      architecture: "qwen3moe",
      contextLength: 40960,
      blockCount: 4,
      embeddingLength: 2048,
      headCount: 32,
      headCountKv: 4,
      keyLength: 128,
      valueLength: 128,
      slidingWindow: 4096,
      compactCache: true,
      expertCount: 128,
      expertUsedCount: 8,
    });
  });

  it("calls a clip model a projector", async () => {
    const file = write("mmproj.gguf", gguf([["general.architecture", s("clip")], ["clip.has_vision_encoder", { t: "bool", v: true }]]));
    expect(await readGgufInfo(file)).toEqual({ architecture: "clip", projector: true });
  });

  it("refuses what is not a GGUF, version 1, and a header cut short", async () => {
    await expect(readGgufInfo(write("x.gguf", gguf([], { magic: "GGML" })))).rejects.toThrow(/not a GGUF/);
    await expect(readGgufInfo(write("v1.gguf", gguf([], { version: 1 })))).rejects.toThrow(/version 1/);
    const whole = gguf([["general.architecture", s("llama")], ["llama.block_count", u32(32)]]);
    await expect(readGgufInfo(write("cut.gguf", whole.subarray(0, whole.length - 2)))).rejects.toThrow(/ends inside its header/);
  });
});

describe("kvCacheBytes", () => {
  const llama: GgufInfo = { architecture: "llama", blockCount: 32, embeddingLength: 4096, headCount: 32, headCountKv: 8 };

  it("is context × layers × KV heads × (key + value) × bytes, key and value length from the embedding", () => {
    // 8192 × 32 × 8 × (128 + 128) × 2 = 1 GiB: Llama 3 8B at 8K in f16, as llama.cpp reports it.
    expect(kvCacheBytes(llama, 8192)).toBe(2 ** 30);
    expect(kvCacheBytes(llama, 8192, { kType: "q8_0", vType: "q8_0" })).toBe(Math.round(2 ** 30 * (34 / 32 / 2)));
    expect(kvCacheBytes(llama, 8192, { kType: "q4_0", vType: "f16" })).toBe(8192 * 32 * 8 * (128 * (18 / 32) + 128 * 2));
    expect(kvCacheBytes({ ...llama, keyLength: 192, valueLength: 128 }, 1000, { kType: "f32" })).toBe(1000 * 32 * 8 * (192 * 4 + 128 * 4));
  });

  it("uses every head when the KV heads are not said", () => {
    const { headCountKv: _, ...mha } = llama;
    expect(kvCacheBytes(mha, 1024)).toBe(1024 * 32 * 32 * 256 * 2);
  });

  it("knows each cache type's bytes per element", () => {
    expect(kvTypeBytes("f32")).toBe(4);
    expect(kvTypeBytes("BF16")).toBe(2);
    expect(kvTypeBytes("iq4_nl")).toBe(18 / 32);
    expect(kvTypeBytes("q5_1")).toBe(24 / 32);
    expect(kvTypeBytes("f8_e4m3")).toBe(1);
    expect(kvTypeBytes("q2_k")).toBeUndefined();
  });

  it("says nothing when the shape is too incomplete, for a projector, or for an unknown type", () => {
    expect(kvCacheBytes({ architecture: "x", headCount: 8 }, 1024)).toBeUndefined();
    expect(kvCacheBytes({ architecture: "x", blockCount: 4 }, 1024)).toBeUndefined();
    expect(kvCacheBytes({ architecture: "x", blockCount: 4, headCount: 8 }, 1024)).toBeUndefined(); // no embedding, no key length
    expect(kvCacheBytes({ architecture: "clip", projector: true, blockCount: 4 }, 1024)).toBeUndefined();
    expect(kvCacheBytes(llama, 1024, { kType: "q3_k" })).toBeUndefined();
    expect(kvCacheBytes(llama, 0)).toBeUndefined();
  });
});
