/**
 * A GGUF's SHAPE — read from its header, so the options page can say what a choice costs (the KV cache
 * at a context, whether it is a mixture of experts, the context it was trained for) without loading it.
 *
 * The header is the GGUF's key/value section: `GGUF`, a version (2 or 3), the tensor and key counts, then
 * each key (a string), its type and its value. Everything is little-endian. The file is read a piece at a
 * time and reading stops once the last key is done: the tensors after it (hundreds of GB) are never
 * touched. The tokenizer's arrays — every token and merge, often several MB — are skipped as they are
 * read, never held: only the keys named below are kept.
 *
 * A split model's header is in its FIRST part (`…-00001-of-00005.gguf`), which is what is read here.
 */
import { open, type FileHandle } from "node:fs/promises";
import type { GgufInfo } from "./types.js";

const MAGIC = 0x46554747; // "GGUF", read as a little-endian u32
const CHUNK = 1 << 20;
/** No key is this long, nor any string the header holds that is worth reading: a bigger length is a broken file. */
const MAX_STRING = 64 << 20;
/** A numeric array kept (per-layer head counts): one entry per layer, never more than this. */
const MAX_KEPT_ARRAY = 65_536;

const T = { U8: 0, I8: 1, U16: 2, I16: 3, U32: 4, I32: 5, F32: 6, BOOL: 7, STRING: 8, ARRAY: 9, U64: 10, I64: 11, F64: 12 } as const;

const FIXED_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** The keys kept, after `<architecture>.`. */
const ARCH_KEYS = [
  "context_length",
  "block_count",
  "embedding_length",
  "attention.head_count",
  "attention.head_count_kv",
  "attention.key_length",
  "attention.value_length",
  "attention.kv_lora_rank",
  "rope.dimension_count",
  "expert_count",
  "expert_used_count",
  "attention.sliding_window",
  "attention.compress_ratios",
  "attention.kv_source_layers",
] as const;

type Value = number | bigint | boolean | string | (number | bigint)[];

/** Reads a file front to back through a buffer that grows only as far as one value needs. */
class Reader {
  private buf = Buffer.alloc(0);
  private at = 0; // index into buf
  private fileAt = 0; // the file offset of buf[buf.length]
  private eof = false;

  constructor(private readonly handle: FileHandle) {}

  /** The file offset of the next byte. */
  get offset(): number {
    return this.fileAt - (this.buf.length - this.at);
  }

  private async need(n: number): Promise<void> {
    if (this.buf.length - this.at >= n) return;
    const kept = this.buf.subarray(this.at);
    const chunks: Buffer[] = [kept];
    let have = kept.length;
    while (have < n) {
      if (this.eof) throw new Error(`the file ends inside its header (at byte ${this.offset + have})`);
      const want = Math.max(CHUNK, n - have);
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await this.handle.read(chunk, 0, want, this.fileAt);
      if (bytesRead === 0) this.eof = true;
      this.fileAt += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
      have += bytesRead;
    }
    this.buf = Buffer.concat(chunks, have);
    this.at = 0;
  }

  async skip(n: number): Promise<void> {
    const inBuf = this.buf.length - this.at;
    if (n <= inBuf) {
      this.at += n;
      return;
    }
    // Past what is read: drop the buffer and move the file position; nothing in between is read.
    this.fileAt += n - inBuf;
    this.buf = Buffer.alloc(0);
    this.at = 0;
  }

  async u32(): Promise<number> {
    await this.need(4);
    const v = this.buf.readUInt32LE(this.at);
    this.at += 4;
    return v;
  }

  async u64(): Promise<bigint> {
    await this.need(8);
    const v = this.buf.readBigUInt64LE(this.at);
    this.at += 8;
    return v;
  }

  /** A length (u64) that must be small enough to be a number. */
  async count(what: string): Promise<number> {
    const n = await this.u64();
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} is ${n}: not a GGUF header`);
    return Number(n);
  }

  async string(): Promise<string> {
    const n = await this.count("a string's length");
    if (n > MAX_STRING) throw new Error(`a string ${n} bytes long at byte ${this.offset}: not a GGUF header`);
    await this.need(n);
    const s = this.buf.toString("utf8", this.at, this.at + n);
    this.at += n;
    return s;
  }

  async skipString(): Promise<void> {
    await this.skip(await this.count("a string's length"));
  }

  async scalar(type: number): Promise<number | bigint | boolean> {
    const size = FIXED_SIZE[type];
    if (size === undefined) throw new Error(`value type ${type} at byte ${this.offset}: not a GGUF header`);
    await this.need(size);
    const b = this.buf;
    const i = this.at;
    this.at += size;
    switch (type) {
      case T.U8:
        return b.readUInt8(i);
      case T.I8:
        return b.readInt8(i);
      case T.U16:
        return b.readUInt16LE(i);
      case T.I16:
        return b.readInt16LE(i);
      case T.U32:
        return b.readUInt32LE(i);
      case T.I32:
        return b.readInt32LE(i);
      case T.F32:
        return b.readFloatLE(i);
      case T.BOOL:
        return b.readUInt8(i) !== 0;
      case T.U64:
        return b.readBigUInt64LE(i);
      case T.I64:
        return b.readBigInt64LE(i);
      default:
        return b.readDoubleLE(i);
    }
  }

  /** Read past a value of `type` without keeping it. */
  async skipValue(type: number): Promise<void> {
    if (type === T.STRING) return this.skipString();
    if (type === T.ARRAY) {
      const itemType = await this.u32();
      const n = await this.count("an array's length");
      const size = FIXED_SIZE[itemType];
      if (size !== undefined) return this.skip(n * size);
      for (let i = 0; i < n; i++) await this.skipValue(itemType);
      return;
    }
    const size = FIXED_SIZE[type];
    if (size === undefined) throw new Error(`value type ${type} at byte ${this.offset}: not a GGUF header`);
    await this.skip(size);
  }
}

/** The key's value when it is one kept; otherwise it is read past. */
async function readValue(r: Reader, type: number, keep: boolean): Promise<Value | undefined> {
  if (!keep) {
    await r.skipValue(type);
    return undefined;
  }
  if (type === T.STRING) return r.string();
  if (type === T.ARRAY) {
    const itemType = await r.u32();
    const n = await r.count("an array's length");
    if (FIXED_SIZE[itemType] === undefined || itemType === T.BOOL || n > MAX_KEPT_ARRAY) {
      // Not a list of numbers worth keeping: read past it.
      const size = FIXED_SIZE[itemType];
      if (size !== undefined) await r.skip(n * size);
      else for (let i = 0; i < n; i++) await r.skipValue(itemType);
      return undefined;
    }
    const items: (number | bigint)[] = [];
    for (let i = 0; i < n; i++) items.push((await r.scalar(itemType)) as number | bigint);
    return items;
  }
  return r.scalar(type);
}

/** Whether a key is one of those kept, under any architecture (the architecture may not be known yet). */
function wanted(key: string): boolean {
  if (key === "general.architecture" || key === "general.name") return true;
  const dot = key.indexOf(".");
  if (dot <= 0) return false;
  return (ARCH_KEYS as readonly string[]).includes(key.slice(dot + 1));
}

/**
 * The shape of the GGUF at `path` (for a split model, its first part), from its header alone. Rejects
 * when the file is not a GGUF (or is version 1, which no current tool writes) or ends inside its header.
 */
export async function readGgufInfo(path: string): Promise<GgufInfo> {
  const handle = await open(path, "r");
  try {
    const r = new Reader(handle);
    const magic = await r.u32();
    if (magic !== MAGIC) throw new Error(`${path} is not a GGUF (it does not start with "GGUF")`);
    const version = await r.u32();
    if (version !== 2 && version !== 3) throw new Error(`${path} is GGUF version ${version}; versions 2 and 3 are read`);
    await r.u64(); // tensor count
    const kvCount = await r.count("the key count");
    const kept = new Map<string, Value>();
    for (let i = 0; i < kvCount; i++) {
      const key = await r.string();
      const type = await r.u32();
      const keep = wanted(key);
      const value = await readValue(r, type, keep);
      if (value !== undefined) kept.set(key, value);
    }
    return infoOf(kept);
  } finally {
    await handle.close();
  }
}

function num(v: Value | undefined): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) {
    // Per layer (some layers have fewer KV heads, or none): the largest is what the cache is sized for.
    const all = v.map(Number).filter(Number.isFinite);
    return all.length > 0 ? Math.max(...all) : undefined;
  }
  return undefined;
}

function infoOf(kept: Map<string, Value>): GgufInfo {
  const arch = kept.get("general.architecture");
  const architecture = typeof arch === "string" ? arch : "unknown";
  const get = (k: (typeof ARCH_KEYS)[number]) => num(kept.get(`${architecture}.${k}`));
  const info: GgufInfo = { architecture };
  const name = kept.get("general.name");
  if (typeof name === "string" && name.length > 0) info.name = name;
  const set = <K extends keyof GgufInfo>(field: K, value: GgufInfo[K] | undefined) => {
    if (value !== undefined) info[field] = value;
  };
  set("contextLength", get("context_length"));
  set("blockCount", get("block_count"));
  set("embeddingLength", get("embedding_length"));
  set("headCount", get("attention.head_count"));
  set("headCountKv", get("attention.head_count_kv"));
  set("keyLength", get("attention.key_length"));
  set("valueLength", get("attention.value_length"));
  set("kvLoraRank", get("attention.kv_lora_rank"));
  set("ropeDimensionCount", get("rope.dimension_count"));
  set("expertCount", get("expert_count"));
  set("expertUsedCount", get("expert_used_count"));
  set("slidingWindow", get("attention.sliding_window"));
  // A cache compressed per layer, or shared between layers (DeepSeek V4's), or windowed is smaller than
  // heads × dims × context says: the estimate is then the most it could be.
  if (get("attention.compress_ratios") !== undefined || get("attention.kv_source_layers") !== undefined || info.slidingWindow !== undefined) info.compactCache = true;
  if (architecture === "clip") info.projector = true;
  return info;
}

/** Bytes per element of each KV cache type llama.cpp offers (a quant's block size over its 32 elements). */
const KV_BYTES: Record<string, number> = {
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 34 / 32,
  q4_0: 18 / 32,
  q4_1: 20 / 32,
  q5_0: 22 / 32,
  q5_1: 24 / 32,
  iq4_nl: 18 / 32,
  f8_e4m3: 1,
};

/** Bytes per element of a KV cache type, or undefined for one not known here. */
export function kvTypeBytes(type: string): number | undefined {
  return KV_BYTES[type.toLowerCase()];
}

/**
 * About how many bytes the KV cache takes at `contextSize` tokens (all slots together), or undefined when
 * the header does not say enough (or names a type not known here). Standard attention: context × layers
 * × KV heads × (key length × K's bytes + value length × V's bytes), key and value length defaulting to
 * the embedding over the heads. MLA (a `kv_lora_rank`, DeepSeek's): context × layers × (rank + rope
 * dimensions) × K's bytes — the compressed latent is all it keeps. Sliding-window layers are counted at
 * the full context (their real cache is the window), so for such a model this is an upper bound.
 */
export function kvCacheBytes(info: GgufInfo, contextSize: number, types: { kType?: string; vType?: string } = {}): number | undefined {
  if (info.projector || !(contextSize > 0)) return undefined;
  const k = kvTypeBytes(types.kType ?? "f16");
  const v = kvTypeBytes(types.vType ?? types.kType ?? "f16");
  if (k === undefined || v === undefined) return undefined;
  const layers = info.blockCount;
  if (layers === undefined || layers <= 0) return undefined;
  if (info.kvLoraRank !== undefined && info.kvLoraRank > 0) {
    return Math.round(contextSize * layers * (info.kvLoraRank + (info.ropeDimensionCount ?? 0)) * k);
  }
  const heads = info.headCount;
  const kvHeads = info.headCountKv ?? heads;
  if (kvHeads === undefined || kvHeads <= 0) return undefined;
  const perHead = heads !== undefined && heads > 0 && info.embeddingLength !== undefined ? info.embeddingLength / heads : undefined;
  const keyLength = info.keyLength ?? perHead;
  const valueLength = info.valueLength ?? perHead;
  if (keyLength === undefined || valueLength === undefined) return undefined;
  return Math.round(contextSize * layers * kvHeads * (keyLength * k + valueLength * v));
}
