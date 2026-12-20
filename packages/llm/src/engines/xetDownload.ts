/**
 * A XET DOWNLOAD, window by window, built from the chunks this machine already has wherever it can.
 *
 * A file is fetched in windows (32 MiB by default) spread over the connections. Each window asks the
 * reconstruction for its bytes only, then walks its terms — chunks [start, end) of a xorb — deciding for
 * each piece where its bytes come from:
 *
 *  - a chunk whose place in a file here is known (`XetChunkIndex.chunkAt`): read from that file. Known
 *    from a file's chunk record (`<blob>.xet.json`, written beside every blob downloaded over Xet: each
 *    term's chunks' unpacked and stored lengths) or from what this download already wrote;
 *  - a run of chunks that a held file's term starts with (the same xorb, the same first chunk) or ends
 *    with: read from that file — its terms come from asking the reconstruction for IT, so any complete
 *    file of the repo serves without having been downloaded by this;
 *  - anything else: fetched, each xorb range once however many terms repeat it, a range's chunks before
 *    the ones wanted stepped over rather than decoded (or skipped outright when their stored lengths are
 *    known), and a run stopped as soon as its last wanted chunk has arrived.
 *
 * The bytes are written in file order, so a window stopped halfway has its front written and is resumed
 * from there. Every chunk's lengths learned on the way go into the index, and so into the record.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import { fetchChunkRun, fetchFor, type XetClient, type XetFetch, type XetTerm } from "./xet.js";
import type { HubFile } from "./types.js";

const log = createLogger("engine.engines.xet");

const MiB = 1024 * 1024;
const WRITE_BYTES = 1 * MiB;
const READ_BYTES = 4 * MiB;
/** A gap of held chunks at least this long between wanted ones is skipped (a request of its own); a shorter one is read through. */
const SKIP_GAP_BYTES = 1 * MiB;

/** A file chunks can be read from. Mutable: a download's `.partial` becomes its blob. */
export interface ChunkSource {
  path: string;
}

/** A term of a file here: chunks [start, end) of a xorb at `offset`, `length` bytes. */
interface HeldTerm {
  src: ChunkSource;
  offset: number;
  start: number;
  end: number;
  length: number;
}

interface ChunkAt {
  src: ChunkSource;
  offset: number;
  length: number;
}

/** A file's chunk record: `<blob>.xet.json`. */
export interface XetChunkRecord {
  version: 1;
  xetHash: string;
  sha256?: string;
  size: number;
  xorbs: string[];
  /** Per term: [xorb index, chunk start, chunk end, length, unpacked lengths or null, stored lengths (with header) or null]. */
  terms: [number, number, number, number, number[] | null, number[] | null][];
}

export const CHUNK_RECORD_SUFFIX = ".xet.json";

/** A local file read for reuse failed, or did not hold what its terms said: drop it and try again. */
export class ReuseFailed extends Error {
  constructor(
    readonly sources: ChunkSource[],
    message: string,
  ) {
    super(message);
    this.name = "ReuseFailed";
  }
}

function inner<V>(outer: Map<string, Map<number, V>>, key: string): Map<number, V> {
  let map = outer.get(key);
  if (map === undefined) outer.set(key, (map = new Map()));
  return map;
}

/** Where chunks are on this machine, and how long chunks are, for the xorbs a download wants. */
export class XetChunkIndex {
  private readonly lens = new Map<string, Map<number, [number, number]>>();
  private readonly chunks = new Map<string, Map<number, ChunkAt>>();
  private readonly starts = new Map<string, Map<number, HeldTerm>>();
  private readonly ends = new Map<string, Map<number, HeldTerm>>();

  /** Only these xorbs are indexed (the ones the files being downloaded are made of). Undefined: all. */
  wanted: Set<string> | undefined;

  private wants(xorb: string): boolean {
    return this.wanted === undefined || this.wanted.has(xorb);
  }

  /** A chunk's unpacked length and its stored length (header included). */
  learn(xorb: string, index: number, unpacked: number, stored: number): void {
    inner(this.lens, xorb).set(index, [unpacked, stored]);
  }

  stored(xorb: string, index: number): number | undefined {
    return this.lens.get(xorb)?.get(index)?.[1];
  }

  unpacked(xorb: string, index: number): number | undefined {
    return this.lens.get(xorb)?.get(index)?.[0];
  }

  addChunk(xorb: string, index: number, at: ChunkAt): void {
    if (!this.wants(xorb)) return;
    const map = inner(this.chunks, xorb);
    if (!map.has(index)) map.set(index, at);
  }

  chunkAt(xorb: string, index: number): ChunkAt | undefined {
    return this.chunks.get(xorb)?.get(index);
  }

  addTerm(term: HeldTerm, xorb: string): void {
    if (!this.wants(xorb)) return;
    const s = inner(this.starts, xorb);
    const had = s.get(term.start);
    if (had === undefined || had.end < term.end) s.set(term.start, term);
    const e = inner(this.ends, xorb);
    const hadEnd = e.get(term.end);
    if (hadEnd === undefined || hadEnd.start > term.start) e.set(term.end, term);
  }

  termStarting(xorb: string, index: number): HeldTerm | undefined {
    return this.starts.get(xorb)?.get(index);
  }

  termEnding(xorb: string, index: number): HeldTerm | undefined {
    return this.ends.get(xorb)?.get(index);
  }

  /** A whole file here, by its terms in order, and its chunks' lengths where known. */
  addFile(src: ChunkSource, terms: XetTerm[], lens?: ([number[], number[]] | null)[]): void {
    let offset = 0;
    terms.forEach((t, n) => {
      this.addTerm({ src, offset, start: t.start, end: t.end, length: t.length }, t.xorb);
      const known = lens?.[n];
      if (known != null) {
        let at = offset;
        for (let i = t.start; i < t.end; i++) {
          const u = known[0][i - t.start]!;
          this.learn(t.xorb, i, u, known[1][i - t.start]!);
          this.addChunk(t.xorb, i, { src, offset: at, length: u });
          at += u;
        }
      }
      offset += t.length;
    });
  }

  /** Forget every place in these files. */
  drop(sources: ChunkSource[]): void {
    const gone = new Set(sources);
    for (const map of [this.chunks, this.starts, this.ends] as Map<string, Map<number, { src: ChunkSource }>>[]) {
      for (const inner of map.values()) for (const [k, v] of inner) if (gone.has(v.src)) inner.delete(k);
    }
  }

  /** The record of a file made of `terms`, each term's lengths filled in where every one of its chunks' is known. */
  recordOf(xetHash: string, size: number, terms: XetTerm[], sha256?: string): XetChunkRecord {
    const xorbs: string[] = [];
    const slot = new Map<string, number>();
    const rows: XetChunkRecord["terms"] = terms.map((t) => {
      let n = slot.get(t.xorb);
      if (n === undefined) {
        n = xorbs.push(t.xorb) - 1;
        slot.set(t.xorb, n);
      }
      const u: number[] = [];
      const c: number[] = [];
      let whole = true;
      for (let i = t.start; i < t.end && whole; i++) {
        const known = this.lens.get(t.xorb)?.get(i);
        if (known === undefined) whole = false;
        else {
          u.push(known[0]);
          c.push(known[1]);
        }
      }
      if (whole && u.reduce((a, b) => a + b, 0) !== t.length) whole = false;
      return [n, t.start, t.end, t.length, whole ? u : null, whole ? c : null];
    });
    return { version: 1, xetHash, ...(sha256 !== undefined ? { sha256 } : {}), size, xorbs, terms: rows };
  }
}

/** A record's terms and lengths, or undefined when it is not one. */
export function parseChunkRecord(text: string): { record: XetChunkRecord; terms: XetTerm[]; lens: ([number[], number[]] | null)[] } | undefined {
  try {
    const record = JSON.parse(text) as XetChunkRecord;
    if (record.version !== 1 || !Array.isArray(record.terms) || !Array.isArray(record.xorbs)) return undefined;
    const terms: XetTerm[] = [];
    const lens: ([number[], number[]] | null)[] = [];
    for (const [x, start, end, length, u, c] of record.terms) {
      const xorb = record.xorbs[x];
      if (xorb === undefined || !(end > start)) return undefined;
      terms.push({ xorb, start, end, length });
      lens.push(Array.isArray(u) && Array.isArray(c) && u.length === end - start && c.length === end - start ? [u, c] : null);
    }
    return { record, terms, lens };
  } catch {
    return undefined;
  }
}

export function writeChunkRecord(blobPath: string, record: XetChunkRecord): void {
  try {
    writeFileSync(`${blobPath}${CHUNK_RECORD_SUFFIX}`, JSON.stringify(record));
  } catch (error) {
    log.debug("could not write a chunk record", { blob: blobPath, error: String(error) });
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

/** Files smaller than this are not asked about: what they could give is less than the asking costs. */
const HELD_MIN_BYTES = 1 * MiB;

/**
 * Index the complete files of one repo in the cache: by their chunk records where they have one, else by
 * asking the reconstruction for each (any file the listing names with a Xet hash, whole on disk). The
 * files being downloaded (`exclude`, by etag) are not among them.
 */
export async function indexHeldFiles(o: {
  index: XetChunkIndex;
  client: XetClient;
  repoDir: string;
  files: HubFile[];
  exclude: Set<string>;
  signal?: AbortSignal;
}): Promise<{ held: number }> {
  const blobsDir = path.join(o.repoDir, "blobs");
  const covered = new Set<string>();
  let held = 0;
  let names: string[] = [];
  try {
    names = readdirSync(blobsDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(CHUNK_RECORD_SUFFIX)) continue;
    const etag = name.slice(0, -CHUNK_RECORD_SUFFIX.length);
    if (o.exclude.has(etag)) continue;
    const blob = path.join(blobsDir, etag);
    let parsed;
    try {
      parsed = parseChunkRecord(readFileSync(path.join(blobsDir, name), "utf8"));
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || !sizeIs(blob, parsed.record.size)) continue;
    o.index.addFile({ path: blob }, parsed.terms, parsed.lens);
    covered.add(parsed.record.xetHash);
    held++;
  }
  for (const file of o.files) {
    if (file.xetHash === undefined || file.sha256 === undefined || covered.has(file.xetHash) || o.exclude.has(file.sha256)) continue;
    if (file.size < HELD_MIN_BYTES) continue;
    const where = heldCopy(o.repoDir, file);
    if (where === undefined) continue;
    try {
      const rec = await o.client.reconstruction(file.xetHash, undefined, o.signal);
      o.index.addFile({ path: where }, rec.terms);
      covered.add(file.xetHash);
      held++;
    } catch (error) {
      if (o.signal?.aborted) throw error;
      log.debug("could not read how a held file is made; not reusing it", { file: file.path, error: String(error) });
    }
  }
  return { held };
}

/** A whole copy of a listed file in the repo's folder: its blob, else a snapshot entry of it. */
function heldCopy(repoDir: string, file: HubFile): string | undefined {
  const blob = path.join(repoDir, "blobs", file.sha256!);
  if (sizeIs(blob, file.size)) return blob;
  let snapshots: string[] = [];
  try {
    snapshots = readdirSync(path.join(repoDir, "snapshots"));
  } catch {
    snapshots = [];
  }
  for (const s of snapshots) {
    const entry = path.join(repoDir, "snapshots", s, ...file.path.split("/"));
    if (sizeIs(entry, file.size)) return entry;
  }
  return undefined;
}

// --- one window ---

type Segment =
  | { kind: "chunk"; index: number; at: ChunkAt }
  | { kind: "remote"; from: number; to: number }
  | { kind: "whole"; term: HeldTerm }
  | { kind: "prefix"; term: HeldTerm }
  | { kind: "suffix"; term: HeldTerm };

export interface WindowIo {
  client: XetClient;
  fetch: typeof fetch;
  index: XetChunkIndex;
  /** The file being written, as a source for later windows (only regions already written are indexed). */
  self: ChunkSource;
  /** Write bytes at a file offset. */
  write: (offset: number, data: Uint8Array) => Promise<void>;
  /** Bytes written: how many, and how many of them were read here rather than fetched. */
  advanced: (bytes: number, reused: number) => void;
  /** Bytes over the wire. */
  wire?: (bytes: number) => void;
  /** Whether to plan reuse at all. */
  reuse: boolean;
  signal: AbortSignal;
}

/**
 * Write the bytes [at.pos, end) of a Xet file, `at.pos` moving as they are written (so a failure leaves
 * it where the written bytes end).
 */
export async function runXetWindow(io: WindowIo, xetHash: string, at: { pos: number }, end: number): Promise<void> {
  const start = at.pos;
  if (start >= end) return;
  const rec = await io.client.reconstruction(xetHash, [start, end], io.signal);
  const { index } = io;
  const used = new Set<ChunkSource>();

  // Where each term's bytes come from.
  const plans: Segment[][] = rec.terms.map((t) => {
    const segs: Segment[] = [];
    let c = t.start;
    while (c < t.end) {
      if (io.reuse) {
        const chunk = index.chunkAt(t.xorb, c);
        if (chunk !== undefined) {
          segs.push({ kind: "chunk", index: c, at: chunk });
          used.add(chunk.src);
          c++;
          continue;
        }
        const held = index.termStarting(t.xorb, c);
        if (held !== undefined) {
          used.add(held.src);
          if (held.end >= t.end) {
            segs.push({ kind: "prefix", term: held });
            c = t.end;
          } else {
            segs.push({ kind: "whole", term: held });
            c = held.end;
          }
          continue;
        }
        const ending = index.termEnding(t.xorb, t.end);
        if (ending !== undefined && ending.start <= c) {
          used.add(ending.src);
          segs.push({ kind: "suffix", term: ending });
          c = t.end;
          continue;
        }
      }
      let d = c + 1;
      while (io.reuse && d < t.end && index.chunkAt(t.xorb, d) === undefined && index.termStarting(t.xorb, d) === undefined) d++;
      if (!io.reuse) d = t.end;
      segs.push({ kind: "remote", from: c, to: d });
      c = d;
    }
    return segs;
  });

  // What must be fetched: per xorb, the chunks, and the first term that needs each.
  const needed = new Map<string, Map<number, number>>();
  plans.forEach((segs, n) => {
    const xorb = rec.terms[n]!.xorb;
    for (const s of segs) {
      if (s.kind !== "remote") continue;
      const m = inner(needed, xorb);
      for (let i = s.from; i < s.to; i++) if (!m.has(i)) m.set(i, n);
    }
  });

  interface Run {
    xorb: string;
    fetch: XetFetch;
    /** The first and one past the last wanted chunk. */
    from: number;
    to: number;
    want: Set<number>;
    order: number;
  }
  const sumStored = (xorb: string, from: number, to: number): number | undefined => {
    let b = 0;
    for (let i = from; i < to; i++) {
      const s = index.stored(xorb, i);
      if (s === undefined) return undefined;
      b += s;
    }
    return b;
  };
  const runs: Run[] = [];
  for (const [xorb, chunks] of needed) {
    const sorted = [...chunks.keys()].sort((a, b) => a - b);
    let k = 0;
    while (k < sorted.length) {
      const f = fetchFor(rec, xorb, sorted[k]!, sorted[k]! + 1);
      if (f === undefined) throw new Error(`the reconstruction listed no link for chunk ${sorted[k]} of xorb ${xorb.slice(0, 12)}…`);
      // The wanted chunks in this link's range, grouped into runs. A gap of chunks held here is skipped by
      // a request of its own when it is worth one; a gap whose stored lengths are not known, or a small
      // one, is read through.
      const inRange: number[] = [];
      while (k < sorted.length && sorted[k]! < f.end) inRange.push(sorted[k++]!);
      let r = 0;
      while (r < inRange.length) {
        const want = new Set<number>([inRange[r]!]);
        let last = inRange[r]!;
        let order = chunks.get(last)!;
        r++;
        while (r < inRange.length) {
          const next = inRange[r]!;
          const gap = sumStored(xorb, last + 1, next);
          if (gap !== undefined && gap >= SKIP_GAP_BYTES) break;
          want.add(next);
          order = Math.min(order, chunks.get(next)!);
          last = next;
          r++;
        }
        runs.push({ xorb, fetch: f, from: Math.min(...want), to: last + 1, want, order });
      }
    }
  }
  // In the order the terms need them; a range's runs in chunk order, so each starts where the one before
  // it (now known) ended.
  runs.sort((a, b) => a.order - b.order || (a.xorb === b.xorb ? a.from - b.from : 0));

  /** Where a run's request starts and ends, from what is known when it is made. */
  const place = (run: Run) => {
    const f = run.fetch;
    // Start at its first wanted chunk when every stored length before it in the range is known; else at
    // the furthest point that is, stepping over the rest.
    let first = f.start;
    let byteStart = f.byteStart;
    while (first < run.from) {
      const s = index.stored(run.xorb, first);
      if (s === undefined) break;
      byteStart += s;
      first++;
    }
    // End where chunk `to` starts when that can be known — counting forward from the start, or back from
    // the range's end over the chunks after it (held ones, typically); else the range's end, the body let
    // go once the last wanted chunk is in.
    let byteEnd = f.byteEnd;
    if (run.to < f.end) {
      const forward = sumStored(run.xorb, first, run.to);
      const backward = forward === undefined ? sumStored(run.xorb, run.to, f.end) : undefined;
      if (forward !== undefined) byteEnd = byteStart + forward - 1;
      else if (backward !== undefined) byteEnd = f.byteEnd - backward;
    }
    return { first, byteStart, byteEnd };
  };

  // --- writing, in file order ---
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let pendingReused = 0;
  /** Chunks of this file written by this window: indexed once on disk. */
  let pendingIndex: { xorb: string; index: number; offset: number; length: number }[] = [];
  const flush = async () => {
    if (pendingBytes === 0) return;
    const data = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    const bytes = pendingBytes;
    const reused = pendingReused;
    pending = [];
    pendingBytes = 0;
    pendingReused = 0;
    await io.write(at.pos, data);
    at.pos += bytes;
    io.advanced(bytes, reused);
    const ready = pendingIndex.filter((p) => p.offset + p.length <= at.pos);
    pendingIndex = pendingIndex.filter((p) => p.offset + p.length > at.pos);
    for (const p of ready) index.addChunk(p.xorb, p.index, { src: io.self, offset: p.offset, length: p.length });
  };
  const head = () => at.pos + pendingBytes;
  const put = async (offset: number, data: Uint8Array, reused: boolean) => {
    const from = Math.max(offset, head());
    const to = Math.min(offset + data.length, end);
    if (to <= from) return;
    if (from > head()) throw new Error(`a Xet window skipped bytes ${head()}-${from}`);
    pending.push(data.subarray(from - offset, to - offset));
    pendingBytes += to - from;
    if (reused) pendingReused += to - from;
    if (pendingBytes >= WRITE_BYTES) await flush();
  };
  const putLocal = async (src: ChunkSource, srcOffset: number, offset: number, length: number) => {
    const from = Math.max(offset, head());
    const to = Math.min(offset + length, end);
    if (to <= from) return;
    let fd: number;
    try {
      fd = openSync(src.path, "r");
    } catch (error) {
      throw new ReuseFailed([src], `${src.path} could not be read: ${(error as Error).message}`);
    }
    try {
      for (let p = from; p < to; ) {
        const n = Math.min(READ_BYTES, to - p);
        const buf = Buffer.allocUnsafe(n);
        let got = 0;
        while (got < n) {
          const r = readSync(fd, buf, got, n - got, srcOffset + (p - offset) + got);
          if (r === 0) throw new ReuseFailed([src], `${src.path} ended before the chunks it was to give`);
          got += r;
        }
        await put(p, buf, true);
        p += n;
      }
    } finally {
      closeSync(fd);
    }
  };

  const remote = new Map<string, Map<number, Uint8Array>>();
  let fileOffset = start - rec.offsetIntoFirstRange;
  const termOffsets = rec.terms.map((t) => {
    const o = fileOffset;
    fileOffset += t.length;
    return o;
  });
  let next = 0;
  const ready = (n: number) =>
    plans[n]!.every((s) => {
      if (s.kind !== "remote") return true;
      const got = remote.get(rec.terms[n]!.xorb);
      for (let i = s.from; i < s.to; i++) if (!got?.has(i)) return false;
      return true;
    });
  const emitTerm = async (n: number) => {
    const t = rec.terms[n]!;
    const base = termOffsets[n]!;
    let consumed = 0;
    for (const s of plans[n]!) {
      const remaining = t.length - consumed;
      if (s.kind === "chunk") {
        await putLocal(s.at.src, s.at.offset, base + consumed, s.at.length);
        consumed += s.at.length;
      } else if (s.kind === "whole") {
        await putLocal(s.term.src, s.term.offset, base + consumed, s.term.length);
        consumed += s.term.length;
      } else if (s.kind === "prefix" || s.kind === "suffix") {
        if (remaining <= 0 || remaining > s.term.length) throw new ReuseFailed([s.term.src], `a held term does not fit chunks ${t.start}-${t.end} of xorb ${t.xorb.slice(0, 12)}…`);
        await putLocal(s.term.src, s.kind === "prefix" ? s.term.offset : s.term.offset + s.term.length - remaining, base + consumed, remaining);
        consumed = t.length;
      } else {
        const got = remote.get(t.xorb)!;
        for (let i = s.from; i < s.to; i++) {
          const data = got.get(i)!;
          const o = base + consumed;
          if (o >= start && o + data.length <= end) pendingIndex.push({ xorb: t.xorb, index: i, offset: o, length: data.length });
          await put(o, data, false);
          consumed += data.length;
        }
      }
    }
    if (consumed !== t.length) {
      throw new ReuseFailed([...used], `chunks ${t.start}-${t.end} of xorb ${t.xorb.slice(0, 12)}… made ${consumed} bytes, not ${t.length}`);
    }
  };
  const emitReady = async () => {
    while (next < rec.terms.length && termOffsets[next]! < end && ready(next)) await emitTerm(next++);
  };

  await emitReady();
  for (const run of runs) {
    io.signal.throwIfAborted();
    const got = inner(remote, run.xorb);
    const { first, byteStart, byteEnd } = place(run);
    await fetchChunkRun({
      fetch: io.fetch,
      url: run.fetch.url,
      byteStart,
      byteEnd,
      firstChunk: first,
      want: (i) => run.want.has(i) && !got.has(i),
      wantTo: run.to,
      onChunk: (i, data, unpacked, stored) => {
        index.learn(run.xorb, i, unpacked, stored);
        if (data !== undefined) got.set(i, data);
      },
      ...(io.wire ? { onWire: io.wire } : {}),
      signal: io.signal,
    });
    await emitReady();
  }
  await flush();
  if (at.pos < end) throw new Error(`a Xet window made ${at.pos - start} of ${end - start} bytes`);
}
