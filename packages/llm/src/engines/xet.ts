/**
 * XET — the hub's chunked storage, read natively: no client library, no Rust, the protocol huggingface_hub's
 * `hf_xet` speaks, as far as downloading goes.
 *
 * A file the hub keeps in Xet is a sequence of chunks (about 64 KiB each, cut by content), stored in
 * xorbs (up to 64 MiB of chunks each) that every file of every repo shares: two quants of a model, or a
 * model and its fine-tune, hold many of the same chunks, and a chunk is the same bytes wherever it is
 * named — xorb `X`, chunk `i`. So a file can be built from chunks already on this machine and only the
 * rest fetched. The way there:
 *
 *  1. A read token: `GET {hub}/api/models/{repo}/xet-read-token/{revision}` (the Hugging Face token, as a
 *     Bearer, only for gated and private repos, and only to the hub) → `{casUrl, exp, accessToken}`, good
 *     for about a quarter of an hour: refreshed a minute before it runs out. The Hugging Face token never
 *     goes to the CAS server or the xorb links.
 *  2. A reconstruction: `GET {casUrl}/v2/reconstructions/{xetHash}` (v1 where v2 is not served), with the
 *     access token, optionally `Range: bytes=S-E` of the FILE → its terms in file order (xorb, chunk range
 *     [start, end), unpacked length), the bytes of the first term to drop (`offset_into_first_range`), and
 *     per xorb signed links with the chunk ranges and byte ranges (inclusive) each may be asked for. A link
 *     answers any sub-range of a listed byte range and nothing outside it (403); it lasts about an hour.
 *  3. The xorb bytes: consecutive chunks, each an 8-byte header — version 0, compressed length (u24 LE),
 *     scheme, uncompressed length (u24 LE) — then its payload: as is (0), an LZ4 frame (1), or an LZ4 frame
 *     of the bytes grouped by their position mod 4 (2, "BG4": float tensors compress better so).
 *
 * The file is still named, and checked, by its LFS sha256.
 */
import { createHash } from "node:crypto";
import { authHeaders } from "./hub.js";

// --- LZ4 (the frame format, as lz4_flex writes it) ---

/**
 * Decode one LZ4 block `src[sp, send)` into `out` from `op`; returns where it ended. A match may reach back
 * past `op`'s start into what earlier blocks of the frame wrote (linked blocks).
 */
export function lz4BlockDecode(src: Uint8Array, sp: number, send: number, out: Uint8Array, op: number): number {
  while (sp < send) {
    const token = src[sp++]!;
    let literals = token >>> 4;
    if (literals === 15) {
      let b: number;
      do {
        if (sp >= send) throw new Error("lz4: a literal length runs past its block");
        b = src[sp++]!;
        literals += b;
      } while (b === 255);
    }
    if (literals > 0) {
      if (sp + literals > send || op + literals > out.length) throw new Error("lz4: literals run past their block or the output");
      out.set(src.subarray(sp, sp + literals), op);
      sp += literals;
      op += literals;
    }
    if (sp >= send) break; // the last sequence has literals only
    if (sp + 2 > send) throw new Error("lz4: a match offset runs past its block");
    const offset = src[sp]! | (src[sp + 1]! << 8);
    sp += 2;
    if (offset === 0 || offset > op) throw new Error(`lz4: a match reaches back ${offset} bytes from ${op}`);
    let length = token & 15;
    if (length === 15) {
      let b: number;
      do {
        if (sp >= send) throw new Error("lz4: a match length runs past its block");
        b = src[sp++]!;
        length += b;
      } while (b === 255);
    }
    length += 4;
    if (op + length > out.length) throw new Error("lz4: a match runs past the output");
    let from = op - offset;
    if (offset >= length) {
      out.copyWithin(op, from, from + length);
      op += length;
    } else {
      // Overlapping: a run repeating its last `offset` bytes, byte by byte.
      for (let i = 0; i < length; i++) out[op++] = out[from++]!;
    }
  }
  return op;
}

const LZ4_MAGIC = 0x184d2204;

/**
 * Decode LZ4 frames (one after another, skippable frames skipped) into exactly `outLength` bytes:
 * compressed and stored blocks, linked or independent, with or without block and content checksums,
 * content size and dictionary id (checksums are not checked: the file's sha256 is, at the end).
 */
export function lz4FrameDecode(src: Uint8Array, outLength: number): Uint8Array {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const out = new Uint8Array(outLength);
  let sp = 0;
  let op = 0;
  const need = (n: number) => {
    if (sp + n > src.length) throw new Error("lz4: the frame ends early");
  };
  while (sp < src.length) {
    need(4);
    const magic = view.getUint32(sp, true);
    sp += 4;
    if ((magic & 0xfffffff0) >>> 0 === 0x184d2a50) {
      need(4);
      sp += 4 + view.getUint32(sp, true);
      continue;
    }
    if (magic !== LZ4_MAGIC) throw new Error(`lz4: not a frame (magic ${magic.toString(16)})`);
    need(3);
    const flg = src[sp++]!;
    sp++; // BD: the block maximum, which the output's known length makes moot
    if (flg >> 6 !== 1) throw new Error(`lz4: frame version ${flg >> 6}`);
    const blockChecksum = (flg >> 4) & 1;
    const contentSize = (flg >> 3) & 1;
    const contentChecksum = (flg >> 2) & 1;
    const dictId = flg & 1;
    if (dictId) throw new Error("lz4: a frame that needs a dictionary");
    if (contentSize) sp += 8;
    sp += 1; // header checksum
    for (;;) {
      need(4);
      const word = view.getUint32(sp, true);
      sp += 4;
      if (word === 0) break; // EndMark
      const stored = (word & 0x80000000) !== 0;
      const length = word & 0x7fffffff;
      need(length);
      if (stored) {
        if (op + length > out.length) throw new Error("lz4: a stored block runs past the output");
        out.set(src.subarray(sp, sp + length), op);
        op += length;
      } else {
        op = lz4BlockDecode(src, sp, sp + length, out, op);
      }
      sp += length + (blockChecksum ? 4 : 0);
    }
    if (contentChecksum) sp += 4;
  }
  if (op !== outLength) throw new Error(`lz4: decoded ${op} bytes, the chunk says ${outLength}`);
  return out;
}

/** BG4: the bytes were stored grouped by position mod 4 (all the 0th bytes, then the 1st…); put them back. */
export function bg4Regroup(grouped: Uint8Array): Uint8Array {
  const n = grouped.length;
  const split = n >>> 2;
  const rem = n & 3;
  const o1 = split + Math.min(1, rem);
  const o2 = o1 + split + Math.min(1, Math.max(0, rem - 1));
  const o3 = o2 + split + Math.min(1, Math.max(0, rem - 2));
  const out = new Uint8Array(n);
  for (let i = 0; i < split; i++) {
    const j = 4 * i;
    out[j] = grouped[i]!;
    out[j + 1] = grouped[o1 + i]!;
    out[j + 2] = grouped[o2 + i]!;
    out[j + 3] = grouped[o3 + i]!;
  }
  if (rem >= 1) out[4 * split] = grouped[split]!;
  if (rem >= 2) out[4 * split + 1] = grouped[o1 + split]!;
  if (rem >= 3) out[4 * split + 2] = grouped[o2 + split]!;
  return out;
}

// --- xorb chunks ---

export const CHUNK_HEADER_BYTES = 8;

export interface ChunkHeader {
  /** The payload's length, after the 8-byte header. */
  compressed: number;
  scheme: number;
  uncompressed: number;
}

export function readChunkHeader(buf: Uint8Array, at: number): ChunkHeader {
  const version = buf[at]!;
  if (version !== 0) throw new Error(`a xorb chunk of version ${version}, which this does not read`);
  return {
    compressed: buf[at + 1]! | (buf[at + 2]! << 8) | (buf[at + 3]! << 16),
    scheme: buf[at + 4]!,
    uncompressed: buf[at + 5]! | (buf[at + 6]! << 8) | (buf[at + 7]! << 16),
  };
}

/** One chunk's bytes out of its payload. */
export function decodeChunkPayload(header: ChunkHeader, payload: Uint8Array): Uint8Array {
  let data: Uint8Array;
  if (header.scheme === 0) data = payload;
  else if (header.scheme === 1) data = lz4FrameDecode(payload, header.uncompressed);
  else if (header.scheme === 2) data = bg4Regroup(lz4FrameDecode(payload, header.uncompressed));
  else throw new Error(`a xorb chunk compressed by scheme ${header.scheme}, which this does not read`);
  if (data.length !== header.uncompressed) throw new Error(`a xorb chunk decoded to ${data.length} bytes, its header says ${header.uncompressed}`);
  return data;
}

/** Every chunk of a fetched xorb range, decoded. */
export function decodeChunks(buf: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let p = 0;
  while (p < buf.length) {
    if (p + CHUNK_HEADER_BYTES > buf.length) throw new Error("a xorb range ends inside a chunk header");
    const header = readChunkHeader(buf, p);
    const end = p + CHUNK_HEADER_BYTES + header.compressed;
    if (end > buf.length) throw new Error("a xorb range ends inside a chunk");
    chunks.push(decodeChunkPayload(header, buf.subarray(p + CHUNK_HEADER_BYTES, end)));
    p = end;
  }
  return chunks;
}

// --- the CAS protocol ---

/** One term of a file: chunks [start, end) of a xorb, `length` bytes once unpacked. */
export interface XetTerm {
  xorb: string;
  start: number;
  end: number;
  length: number;
}

/** A signed link to a xorb, for chunks [start, end) at bytes [byteStart, byteEnd] (inclusive). */
export interface XetFetch {
  url: string;
  start: number;
  end: number;
  byteStart: number;
  byteEnd: number;
}

export interface XetReconstruction {
  /** Bytes of the first term before the range asked for. */
  offsetIntoFirstRange: number;
  terms: XetTerm[];
  /** Per xorb, the ranges its links may be asked for. */
  fetches: Map<string, XetFetch[]>;
}

export interface XetAccess {
  casUrl: string;
  accessToken: string;
  /** Seconds since the epoch. */
  exp: number;
}

/** The hub would give no Xet read token (not a Xet repo, a mirror without Xet, or a gated repo without access). */
export class XetUnavailable extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "XetUnavailable";
  }
}

/** A signed xorb link answered 401/403/410: it has expired (or was asked outside its ranges); ask the reconstruction again. */
export class XetLinkExpired extends Error {
  constructor(status: number) {
    super(`a xorb link answered HTTP ${status}: it has expired`);
    this.name = "XetLinkExpired";
  }
}

export interface XetClientOptions {
  /** The hub, without a trailing slash. */
  endpoint: string;
  repo: string;
  /** A commit (or branch) the token is for. */
  revision: string;
  /** The Hugging Face token: sent to the hub for the read token, never further. */
  token?: string;
  fetch: typeof fetch;
  /** Milliseconds; for tests. */
  now?: () => number;
}

/** Read tokens, by hub, repo, revision and who asks: shared by every download in the process. */
const accessCache = new Map<string, { access?: XetAccess; pending?: Promise<XetAccess> }>();
/** CAS servers that answered a v2 reconstruction with 404/501: asked v1 from then on. */
const v1Only = new Set<string>();
const REFRESH_BEFORE_S = 60;

/** Forget every read token and what each CAS server serves (tests; or after signing in as someone else). */
export function forgetXetTokens(): void {
  accessCache.clear();
  v1Only.clear();
}

export class XetClient {
  private readonly key: string;
  private readonly now: () => number;

  constructor(private readonly options: XetClientOptions) {
    const who = options.token ? createHash("sha256").update(options.token).digest("hex").slice(0, 16) : "anonymous";
    this.key = `${options.endpoint}\n${options.repo}\n${options.revision}\n${who}`;
    this.now = options.now ?? Date.now;
  }

  /** The read token, from the cache while it has more than a minute left. */
  async access(signal?: AbortSignal): Promise<XetAccess> {
    let entry = accessCache.get(this.key);
    if (entry === undefined) accessCache.set(this.key, (entry = {}));
    const fresh = entry.access !== undefined && this.now() / 1000 < entry.access.exp - REFRESH_BEFORE_S;
    if (fresh) return entry.access!;
    const e = entry;
    e.pending ??= this.requestAccess(signal)
      .then((access) => {
        e.access = access;
        return access;
      })
      .finally(() => (e.pending = undefined));
    return e.pending;
  }

  /** Forget the read token (the CAS server refused it). */
  invalidate(stale?: XetAccess): void {
    const entry = accessCache.get(this.key);
    if (entry !== undefined && (stale === undefined || entry.access === stale)) entry.access = undefined;
  }

  private async requestAccess(signal?: AbortSignal): Promise<XetAccess> {
    const { endpoint, repo, revision } = this.options;
    const url = `${endpoint}/api/models/${repo}/xet-read-token/${encodeURIComponent(revision)}`;
    let res: Response;
    try {
      res = await this.options.fetch(url, { headers: authHeaders(url, { ...(this.options.token ? { token: this.options.token } : {}) }, endpoint), ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new XetUnavailable(`the hub could not be asked for a Xet read token: ${(error as Error).message ?? error}`);
    }
    if (!res.ok) {
      void res.body?.cancel();
      throw new XetUnavailable(`the hub gave no Xet read token for ${repo} (HTTP ${res.status})`, res.status);
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const casUrl = typeof body["casUrl"] === "string" ? body["casUrl"] : res.headers.get("x-xet-cas-url") ?? undefined;
    const accessToken = typeof body["accessToken"] === "string" ? body["accessToken"] : res.headers.get("x-xet-access-token") ?? undefined;
    const exp = typeof body["exp"] === "number" ? body["exp"] : Number(res.headers.get("x-xet-token-expiration") ?? NaN);
    if (!casUrl || !accessToken || !Number.isFinite(exp)) throw new XetUnavailable(`the hub's Xet read token for ${repo} was not one`);
    return { casUrl: casUrl.replace(/\/+$/, ""), accessToken, exp };
  }

  /**
   * How a file is made, or the bytes [start, end) of it: v2, falling back to v1 where the CAS server has
   * no v2. A refused token is asked for again once.
   */
  async reconstruction(xetHash: string, range?: [number, number], signal?: AbortSignal): Promise<XetReconstruction> {
    if (!/^[0-9a-f]{64}$/.test(xetHash)) throw new Error(`"${xetHash}" is not a Xet hash`);
    for (let attempt = 0; ; attempt++) {
      const access = await this.access(signal);
      const headers: Record<string, string> = { authorization: `Bearer ${access.accessToken}` };
      if (range !== undefined) headers["range"] = `bytes=${range[0]}-${range[1] - 1}`;
      let version: "v1" | "v2" = v1Only.has(access.casUrl) ? "v1" : "v2";
      let res = await this.options.fetch(`${access.casUrl}/${version}/reconstructions/${xetHash}`, { headers, ...(signal ? { signal } : {}) });
      if (version === "v2" && (res.status === 404 || res.status === 501)) {
        void res.body?.cancel();
        version = "v1";
        res = await this.options.fetch(`${access.casUrl}/v1/reconstructions/${xetHash}`, { headers, ...(signal ? { signal } : {}) });
        if (res.ok) v1Only.add(access.casUrl);
      }
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        void res.body?.cancel();
        this.invalidate(access);
        continue;
      }
      if (res.status === 416) {
        void res.body?.cancel();
        throw new Error(`the bytes ${range?.[0]}-${range?.[1]} are past the end of the file`);
      }
      if (!res.ok) {
        void res.body?.cancel();
        throw new Error(`the Xet reconstruction of ${xetHash.slice(0, 12)}… returned HTTP ${res.status}`);
      }
      return parseReconstruction((await res.json()) as Record<string, unknown>);
    }
  }
}

/** A v2 answer, or a v1 one (`fetch_info`), as one shape. */
export function parseReconstruction(body: Record<string, unknown>): XetReconstruction {
  const num = (v: unknown, what: string): number => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`a Xet reconstruction's ${what} is not a number`);
    return v;
  };
  const terms: XetTerm[] = [];
  for (const t of (body["terms"] ?? []) as Record<string, unknown>[]) {
    const range = (t["range"] ?? {}) as Record<string, unknown>;
    const xorb = String(t["hash"] ?? "");
    if (!/^[0-9a-f]{64}$/.test(xorb)) throw new Error("a Xet reconstruction names a xorb that is not a hash");
    terms.push({ xorb, start: num(range["start"], "chunk start"), end: num(range["end"], "chunk end"), length: num(t["unpacked_length"], "term length") });
  }
  const fetches = new Map<string, XetFetch[]>();
  const add = (xorb: string, f: XetFetch) => {
    let list = fetches.get(xorb);
    if (list === undefined) fetches.set(xorb, (list = []));
    list.push(f);
  };
  if (body["xorbs"] !== undefined) {
    for (const [xorb, entries] of Object.entries(body["xorbs"] as Record<string, Record<string, unknown>[]>)) {
      for (const entry of entries) {
        const url = String(entry["url"] ?? "");
        for (const r of (entry["ranges"] ?? []) as Record<string, Record<string, unknown>>[]) {
          add(xorb, {
            url,
            start: num(r["chunks"]?.["start"], "chunk start"),
            end: num(r["chunks"]?.["end"], "chunk end"),
            byteStart: num(r["bytes"]?.["start"], "byte start"),
            byteEnd: num(r["bytes"]?.["end"], "byte end"),
          });
        }
      }
    }
  } else {
    for (const [xorb, entries] of Object.entries((body["fetch_info"] ?? {}) as Record<string, Record<string, Record<string, unknown>>[]>)) {
      for (const entry of entries) {
        add(xorb, {
          url: String(entry["url"] ?? ""),
          start: num(entry["range"]?.["start"], "chunk start"),
          end: num(entry["range"]?.["end"], "chunk end"),
          byteStart: num(entry["url_range"]?.["start"], "byte start"),
          byteEnd: num(entry["url_range"]?.["end"], "byte end"),
        });
      }
    }
  }
  for (const list of fetches.values()) list.sort((a, b) => a.start - b.start);
  return { offsetIntoFirstRange: num(body["offset_into_first_range"] ?? 0, "offset"), terms, fetches };
}

/** The link range that holds chunks [start, end) of a xorb. */
export function fetchFor(rec: XetReconstruction, xorb: string, start: number, end: number): XetFetch | undefined {
  return rec.fetches.get(xorb)?.find((f) => f.start <= start && end <= f.end);
}

export interface ChunkRunOptions {
  fetch: typeof fetch;
  url: string;
  /** Bytes [byteStart, byteEnd] (inclusive) of the xorb, within one listed range. */
  byteStart: number;
  byteEnd: number;
  /** The chunk index at `byteStart`. */
  firstChunk: number;
  /** Whether a chunk is decoded; the others are only stepped over (their lengths reported). Default: all. */
  want?: (index: number) => boolean;
  /** Stop after the chunk before this index; the rest of the body is let go. */
  wantTo: number;
  /** Each chunk: its bytes (undefined when stepped over), its unpacked length, and its stored length with the header. */
  onChunk: (index: number, data: Uint8Array | undefined, uncompressed: number, stored: number) => void;
  /** Every byte that came over the wire. */
  onWire?: (bytes: number) => void;
  signal?: AbortSignal;
}

/** Fetch a run of chunks of one xorb link, decoding them as they arrive. */
export async function fetchChunkRun(o: ChunkRunOptions): Promise<void> {
  const res = await o.fetch(o.url, { headers: { range: `bytes=${o.byteStart}-${o.byteEnd}` }, ...(o.signal ? { signal: o.signal } : {}) });
  if (res.status === 401 || res.status === 403 || res.status === 410) {
    void res.body?.cancel();
    throw new XetLinkExpired(res.status);
  }
  if (res.status !== 206 && !(res.status === 200 && o.byteStart === 0)) {
    void res.body?.cancel();
    throw new Error(`a xorb range returned HTTP ${res.status}`);
  }
  if (res.body === null) throw new Error("a xorb range returned no body");
  let index = o.firstChunk;
  let held: Uint8Array = new Uint8Array(0);
  let at = 0;
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  try {
    while (index < o.wantTo) {
      const { done, value } = await reader.read();
      if (done) break;
      o.onWire?.(value.byteLength);
      if (at < held.length) {
        const joined = new Uint8Array(held.length - at + value.byteLength);
        joined.set(held.subarray(at), 0);
        joined.set(value, held.length - at);
        held = joined;
      } else {
        held = value;
      }
      at = 0;
      while (index < o.wantTo && held.length - at >= CHUNK_HEADER_BYTES) {
        const header = readChunkHeader(held, at);
        const end = at + CHUNK_HEADER_BYTES + header.compressed;
        if (end > held.length) break;
        const data = (o.want?.(index) ?? true) ? decodeChunkPayload(header, held.subarray(at + CHUNK_HEADER_BYTES, end)) : undefined;
        // The payload may be a view of `held`, which is replaced, not written over: it stays good.
        o.onChunk(index, data, header.uncompressed, CHUNK_HEADER_BYTES + header.compressed);
        index++;
        at = end;
      }
    }
  } finally {
    // Whatever is left (a run that stops before its range's end, or a failure) is not read.
    void reader.cancel().catch(() => undefined);
  }
  if (index < o.wantTo) throw new Error(`a xorb range ended ${o.wantTo - index} chunks short`);
}

/**
 * The bytes [start, end) of a Xet file, fetched whole: the reconstruction for the range, each listed
 * xorb range fetched once (terms that repeat a range share it), the terms joined, the front dropped.
 */
export async function xetFetchRange(
  client: XetClient,
  file: { xetHash: string },
  start: number,
  end: number,
  options: { fetch: typeof fetch; signal?: AbortSignal },
): Promise<Uint8Array> {
  if (end <= start) return new Uint8Array(0);
  const rec = await client.reconstruction(file.xetHash, [start, end], options.signal);
  const got = new Map<string, Map<number, Uint8Array>>();
  for (const [xorb, list] of rec.fetches) {
    const chunks = new Map<number, Uint8Array>();
    got.set(xorb, chunks);
    for (const f of list) {
      await fetchChunkRun({
        fetch: options.fetch,
        url: f.url,
        byteStart: f.byteStart,
        byteEnd: f.byteEnd,
        firstChunk: f.start,
        wantTo: f.end,
        onChunk: (i, data) => chunks.set(i, data!),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  }
  const out = new Uint8Array(end - start);
  let fileAt = start - rec.offsetIntoFirstRange;
  for (const term of rec.terms) {
    const chunks = got.get(term.xorb);
    let termAt = fileAt;
    for (let i = term.start; i < term.end; i++) {
      const data = chunks?.get(i);
      if (data === undefined) throw new Error(`the reconstruction listed no link for chunk ${i} of xorb ${term.xorb.slice(0, 12)}…`);
      const from = Math.max(termAt, start);
      const to = Math.min(termAt + data.length, end);
      if (to > from) out.set(data.subarray(from - termAt, to - termAt), from - start);
      termAt += data.length;
    }
    if (termAt - fileAt !== term.length) throw new Error(`a term unpacked to ${termAt - fileAt} bytes, the reconstruction says ${term.length}`);
    fileAt = termAt;
    if (fileAt >= end) break;
  }
  if (fileAt < end) throw new Error(`the reconstruction made ${fileAt - start} of ${end - start} bytes`);
  return out;
}
