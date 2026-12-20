import { createHash } from "node:crypto";
import { cdcChunks, encodeChunk } from "./xetEncode.js";

/**
 * A stand-in for the hub's Xet storage: files cut by content into chunks, every chunk stored once across
 * all files in xorbs, a read-token endpoint on the hub, a CAS server answering (ranged) reconstructions in
 * v2 or v1, and signed xorb links that answer only the byte ranges they were listed with — expiring, as a
 * test asks.
 */

export const CAS = "https://cas.test";
export const XORBS = "https://xorbs.test";

export interface XetBehaviour {
  /** What the token endpoint answers instead of a token (401, 404…). */
  tokenStatus?: number;
  /** Seconds a token lives. Default 900. */
  tokenTtlS: number;
  /** The clock tokens are issued and checked by, in ms. */
  now: () => number;
  /** Serve v1 only (v2 answers 404). */
  v1Only: boolean;
  /** Answer the next N xorb requests with 403 (an expired link). */
  expireTimes: number;
  /** Answer the next N reconstruction requests with 500. */
  reconFailTimes: number;
  /** Answer every xorb request with this status (Xet broken). */
  xorbStatus?: number;
}

interface Xorb {
  hash: string;
  chunks: Uint8Array[];
  encoded: Uint8Array[];
  /** Byte offset of each chunk in the serialised xorb, and the end. */
  offsets: number[];
  bytes: Uint8Array;
}

interface FileLayout {
  xetHash: string;
  size: number;
  /** Every chunk in file order: (xorb, index), and its file offset. */
  chunks: { xorb: Xorb; index: number; offset: number; length: number }[];
}

export interface XetRequest {
  kind: "token" | "recon" | "xorb";
  url: string;
  range?: string;
  authorization?: string;
}

export function fakeXet(files: { sha: string; bytes: Uint8Array }[], o: { xorbChunks?: number; chunker?: Parameters<typeof cdcChunks>[1] } = {}) {
  const behaviour: XetBehaviour = { tokenTtlS: 900, now: Date.now, v1Only: false, expireTimes: 0, reconFailTimes: 0 };
  const requests: XetRequest[] = [];
  const xorbs = new Map<string, Xorb>();
  const layouts = new Map<string, FileLayout>();
  const xetHashOf = new Map<string, string>();
  let xorbBytes = 0;
  let issued = 0;
  const tokens = new Map<string, number>();
  const signed = new Map<string, { xorb: Xorb; ranges: [number, number][] }>();
  let scheme = 0;

  // Every file cut by content; each distinct chunk numbered as first seen, and stored in xorbs of
  // `xorbChunks` chunks in that order (each chunk in a scheme of its own: none, LZ4, BG4).
  const ids = new Map<string, number>();
  const unique: Uint8Array[] = [];
  const cut = files.map((f) =>
    cdcChunks(f.bytes, o.chunker).map((chunk) => {
      const key = createHash("sha256").update(chunk).digest("hex");
      let id = ids.get(key);
      if (id === undefined) {
        id = unique.push(chunk) - 1;
        ids.set(key, id);
      }
      return { id, length: chunk.length };
    }),
  );
  const per = o.xorbChunks ?? 64;
  const xorbOf: Xorb[] = [];
  for (let k = 0; k * per < unique.length; k++) {
    const chunks = unique.slice(k * per, (k + 1) * per);
    const encoded = chunks.map((c) => encodeChunk(c, (scheme++ % 3) as 0 | 1 | 2));
    const offsets: number[] = [0];
    for (const e of encoded) offsets.push(offsets[offsets.length - 1]! + e.length);
    const bytes = Buffer.concat(encoded);
    const xorb: Xorb = { hash: createHash("sha256").update(bytes).digest("hex"), chunks, encoded, offsets, bytes };
    xorbs.set(xorb.hash, xorb);
    xorbOf.push(xorb);
  }
  files.forEach((f, n) => {
    const xetHash = createHash("sha256").update(`xet:${f.sha}`).digest("hex");
    xetHashOf.set(f.sha, xetHash);
    const layout: FileLayout = { xetHash, size: f.bytes.length, chunks: [] };
    let offset = 0;
    for (const c of cut[n]!) {
      layout.chunks.push({ xorb: xorbOf[Math.floor(c.id / per)]!, index: c.id % per, offset, length: c.length });
      offset += c.length;
    }
    layouts.set(xetHash, layout);
  });

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** The reconstruction of [start, end] (inclusive) of a file. */
  const reconstruct = (layout: FileLayout, start: number, end: number, v1: boolean) => {
    const first = layout.chunks.findIndex((c) => c.offset + c.length > start);
    let last = first;
    while (last + 1 < layout.chunks.length && layout.chunks[last + 1]!.offset <= end) last++;
    const terms: { hash: string; unpacked_length: number; range: { start: number; end: number } }[] = [];
    for (let i = first; i <= last; i++) {
      const c = layout.chunks[i]!;
      const t = terms[terms.length - 1];
      if (t !== undefined && t.hash === c.xorb.hash && t.range.end === c.index) {
        t.range.end++;
        t.unpacked_length += c.length;
      } else {
        terms.push({ hash: c.xorb.hash, unpacked_length: c.length, range: { start: c.index, end: c.index + 1 } });
      }
    }
    const byXorb = new Map<string, [number, number][]>();
    for (const t of terms) {
      const list = byXorb.get(t.hash) ?? [];
      list.push([t.range.start, t.range.end]);
      byXorb.set(t.hash, list);
    }
    const fetches: Record<string, unknown[]> = {};
    for (const [hash, list] of byXorb) {
      const xorb = xorbs.get(hash)!;
      list.sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const [s, e] of list) {
        const m = merged[merged.length - 1];
        if (m !== undefined && s <= m[1]) m[1] = Math.max(m[1], e);
        else merged.push([s, e]);
      }
      const sig = String(++issued);
      const ranges = merged.map(([s, e]) => [xorb.offsets[s]!, xorb.offsets[e]! - 1] as [number, number]);
      signed.set(sig, { xorb, ranges });
      const url = `${XORBS}/xorbs/${hash}?sig=${sig}`;
      fetches[hash] = v1
        ? merged.map(([s, e], k) => ({ range: { start: s, end: e }, url, url_range: { start: ranges[k]![0], end: ranges[k]![1] } }))
        : [{ url, ranges: merged.map(([s, e], k) => ({ chunks: { start: s, end: e }, bytes: { start: ranges[k]![0], end: ranges[k]![1] } })) }];
    }
    const offset = start - layout.chunks[first]!.offset;
    return v1 ? { offset_into_first_range: offset, terms, fetch_info: fetches } : { offset_into_first_range: offset, terms, xorbs: fetches };
  };

  /** Answer a request to the CAS server or the xorb store, or the hub's token endpoint; undefined: not ours. */
  const handle = (url: URL, headers: Headers, repo: string): Response | undefined => {
    const auth = headers.get("authorization") ?? undefined;
    const range = headers.get("range") ?? undefined;
    if (url.pathname.startsWith(`/api/models/${repo}/xet-read-token/`)) {
      requests.push({ kind: "token", url: url.toString(), ...(auth ? { authorization: auth } : {}) });
      if (behaviour.tokenStatus !== undefined) return new Response("no", { status: behaviour.tokenStatus });
      const token = `xet-token-${tokens.size + 1}`;
      const exp = Math.floor(behaviour.now() / 1000) + behaviour.tokenTtlS;
      tokens.set(token, exp);
      return json({ casUrl: CAS, exp, accessToken: token });
    }
    if (url.origin === CAS) {
      requests.push({ kind: "recon", url: url.toString(), ...(range ? { range } : {}), ...(auth ? { authorization: auth } : {}) });
      const m = /^\/(v1|v2)\/reconstructions\/([0-9a-f]{64})$/.exec(url.pathname);
      if (!m) return new Response("no", { status: 404 });
      if (m[1] === "v2" && behaviour.v1Only) return new Response("no v2", { status: 404 });
      const token = auth?.replace(/^Bearer /, "");
      const exp = token !== undefined ? tokens.get(token) : undefined;
      if (exp === undefined || behaviour.now() / 1000 >= exp) return new Response("unauthorized", { status: 401 });
      if (behaviour.reconFailTimes > 0) {
        behaviour.reconFailTimes--;
        return new Response("busy", { status: 500 });
      }
      const layout = layouts.get(m[2]!);
      if (!layout) return new Response("no file", { status: 404 });
      let start = 0;
      let end = layout.size - 1;
      const r = /bytes=(\d+)-(\d+)/.exec(range ?? "");
      if (r) {
        start = Number(r[1]);
        end = Math.min(Number(r[2]), layout.size - 1);
        if (start >= layout.size) return new Response("past the end", { status: 416 });
      }
      return json(reconstruct(layout, start, end, m[1] === "v1"));
    }
    if (url.origin === XORBS) {
      requests.push({ kind: "xorb", url: url.toString(), ...(range ? { range } : {}), ...(auth ? { authorization: auth } : {}) });
      if (behaviour.xorbStatus !== undefined) return new Response("broken", { status: behaviour.xorbStatus });
      if (behaviour.expireTimes > 0) {
        behaviour.expireTimes--;
        return new Response("expired", { status: 403 });
      }
      const sig = signed.get(url.searchParams.get("sig") ?? "");
      const r = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      if (!sig || !r) return new Response("forbidden", { status: 403 });
      const s = Number(r[1]);
      const e = Number(r[2]);
      if (!sig.ranges.some(([a, b]) => a <= s && e <= b)) return new Response("outside the signed ranges", { status: 403 });
      const body = sig.xorb.bytes.slice(s, e + 1);
      xorbBytes += body.length;
      return new Response(body, { status: 206, headers: { "content-range": `bytes ${s}-${e}/${sig.xorb.bytes.length}`, "content-length": String(body.length) } });
    }
    return undefined;
  };

  return {
    behaviour,
    requests,
    xetHashOf,
    layouts,
    xorbs,
    handle,
    /** Xorb bytes served. */
    get xorbBytes() {
      return xorbBytes;
    },
    reset() {
      xorbBytes = 0;
      requests.length = 0;
    },
    /** The terms of a whole file, as the CAS server would list them. */
    termsOf(xetHash: string) {
      const layout = layouts.get(xetHash)!;
      return reconstruct(layout, 0, layout.size - 1, false).terms;
    },
  };
}
