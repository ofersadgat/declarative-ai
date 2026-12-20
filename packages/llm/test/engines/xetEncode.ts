/**
 * The writing side of Xet, for tests: an LZ4 block compressor and frame writer (as lz4_flex frames them),
 * BG4 grouping, xorb chunk headers, and a content-defined chunker — what a fake CAS server needs to serve
 * files as the hub does.
 */

/** Compress one LZ4 block greedily (4-byte hash, the spec's end rules: the last 5 bytes are literals). */
export function lz4CompressBlock(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  const n = src.length;
  const table = new Int32Array(1 << 12).fill(-1);
  const read32 = (i: number) => (src[i]! | (src[i + 1]! << 8) | (src[i + 2]! << 16) | (src[i + 3]! << 24)) >>> 0;
  const hash = (v: number) => (Math.imul(v, 2654435761) >>> 20) & 0xfff;
  const length = (v: number) => {
    while (v >= 255) {
      out.push(255);
      v -= 255;
    }
    out.push(v);
  };
  let anchor = 0;
  let i = 0;
  const matchLimit = n - 12;
  while (i < matchLimit) {
    const seq = read32(i);
    const h = hash(seq);
    const ref = table[h]!;
    table[h] = i;
    if (ref >= 0 && i - ref <= 65535 && read32(ref) === seq) {
      let len = 4;
      while (i + len < n - 5 && src[ref + len] === src[i + len]) len++;
      const lit = i - anchor;
      out.push((Math.min(lit, 15) << 4) | Math.min(len - 4, 15));
      if (lit >= 15) length(lit - 15);
      for (let k = anchor; k < i; k++) out.push(src[k]!);
      const offset = i - ref;
      out.push(offset & 255, offset >> 8);
      if (len - 4 >= 15) length(len - 4 - 15);
      i += len;
      anchor = i;
    } else {
      i++;
    }
  }
  const lit = n - anchor;
  out.push(Math.min(lit, 15) << 4);
  if (lit >= 15) length(lit - 15);
  for (let k = anchor; k < n; k++) out.push(src[k]!);
  return Uint8Array.from(out);
}

const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];

/**
 * An LZ4 frame of `data`: FLG 0x60 (independent blocks, no checksums) unless asked otherwise, blocks of
 * `blockBytes`, each compressed or stored, whichever is smaller (or stored, `store: true`).
 */
export function lz4Frame(
  data: Uint8Array,
  o: { blockBytes?: number; store?: boolean; contentSize?: boolean; blockChecksum?: boolean; contentChecksum?: boolean } = {},
): Uint8Array {
  const flg = 0x60 | (o.blockChecksum ? 0x10 : 0) | (o.contentSize ? 0x08 : 0) | (o.contentChecksum ? 0x04 : 0);
  const out: number[] = [...u32(0x184d2204), flg, 0x40];
  if (o.contentSize) out.push(...u32(data.length), 0, 0, 0, 0);
  out.push(0); // header checksum: not checked by the reader
  const size = o.blockBytes ?? 65536;
  for (let at = 0; at < data.length; at += size) {
    const block = data.subarray(at, Math.min(data.length, at + size));
    const packed = o.store ? undefined : lz4CompressBlock(block);
    if (packed !== undefined && packed.length < block.length) {
      out.push(...u32(packed.length), ...packed);
    } else {
      out.push(...u32((block.length | 0x80000000) >>> 0), ...block);
    }
    if (o.blockChecksum) out.push(0, 0, 0, 0);
  }
  out.push(0, 0, 0, 0);
  if (o.contentChecksum) out.push(0, 0, 0, 0);
  return Uint8Array.from(out);
}

/** BG4's grouping: the bytes at positions 0 mod 4, then 1 mod 4, then 2, then 3. */
export function bg4Split(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  let o = 0;
  for (let g = 0; g < 4; g++) for (let i = g; i < data.length; i += 4) out[o++] = data[i]!;
  return out;
}

/** One chunk as a xorb stores it: the 8-byte header, then the payload in `scheme`. */
export function encodeChunk(data: Uint8Array, scheme: 0 | 1 | 2): Uint8Array {
  const payload = scheme === 0 ? data : scheme === 1 ? lz4Frame(data) : lz4Frame(bg4Split(data));
  const out = new Uint8Array(8 + payload.length);
  out[0] = 0;
  out[1] = payload.length & 255;
  out[2] = (payload.length >> 8) & 255;
  out[3] = (payload.length >> 16) & 255;
  out[4] = scheme;
  out[5] = data.length & 255;
  out[6] = (data.length >> 8) & 255;
  out[7] = (data.length >> 16) & 255;
  out.set(payload, 8);
  return out;
}

const GEAR = (() => {
  const t = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    t[i] = x >>> 0;
  }
  return t;
})();

/** Cut by content (a gear hash over the last 32 bytes), as Xet does: the same bytes cut the same way wherever they are. */
export function cdcChunks(data: Uint8Array, o: { min?: number; max?: number; maskBits?: number } = {}): Uint8Array[] {
  const min = o.min ?? 4096;
  const max = o.max ?? 32768;
  const mask = (1 << (o.maskBits ?? 13)) - 1;
  const chunks: Uint8Array[] = [];
  let start = 0;
  let h = 0;
  for (let i = 0; i < data.length; i++) {
    h = ((h << 1) + GEAR[data[i]!]!) >>> 0;
    const len = i + 1 - start;
    if ((len >= min && (h & mask) === 0) || len >= max) {
      chunks.push(data.subarray(start, i + 1));
      start = i + 1;
      h = 0;
    }
  }
  if (start < data.length) chunks.push(data.subarray(start));
  return chunks;
}

/** Deterministic bytes that look random to a content-defined chunker (fakeHub's `bytesOf`, a plain LCG's top byte, does not: its cuts are mostly forced). */
export function noiseOf(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = (seed * 0x9e3779b1) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = (x >>> 0) & 255;
  }
  return out;
}
