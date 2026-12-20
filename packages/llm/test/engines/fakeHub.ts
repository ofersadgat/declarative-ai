import { createHash } from "node:crypto";
import { fakeXet } from "./fakeXet.js";

export { CAS, XORBS } from "./fakeXet.js";

/**
 * A stand-in for Hugging Face's hub and its CDN, behind an injected `fetch`: the JSON API (search,
 * revision, a paginated tree), `HEAD …/resolve/…` redirecting LFS files to a CDN URL, and a CDN that
 * answers byte ranges out of in-memory bytes — slowly, failing, or expiring, as a test asks.
 */

export const ENDPOINT = "https://huggingface.co";
export const CDN = "https://cas-bridge.test";

export interface FakeFile {
  path: string;
  /** The bytes, for a file that is downloaded; else only `size` is listed. */
  bytes?: Uint8Array;
  size?: number;
  /** In LFS (the default for .gguf). */
  lfs?: boolean;
  /** List this sha256 instead of the real one (a corrupt upload). */
  sha256?: string;
}

export interface FakeHubOptions {
  repo: string;
  sha: string;
  /** What `main` is at, when not `sha`. */
  mainSha?: string;
  files: FakeFile[];
  gated?: false | "auto" | "manual";
  license?: string;
  pipeline?: string;
  /** Tree entries per page. */
  pageSize?: number;
  /** What resolve answers instead of a redirect (401 for a gated repo not accepted). */
  resolveStatus?: number;
  search?: Record<string, unknown>[];
  /** Keep the LFS files in Xet too: a read token, a CAS server, xorbs (see fakeXet.ts). */
  xet?: boolean | Parameters<typeof fakeXet>[1];
}

export interface CdnBehaviour {
  /** Answer the next N range requests with HTTP 500. */
  failTimes: number;
  /** Answer the next N range requests with HTTP 403 (an expired signed URL). */
  expireTimes: number;
  /** Bytes per piece of a body, and the wait between pieces. */
  pieceBytes: number;
  pieceDelayMs: number;
  /** Serve these bytes instead (a corrupted transfer), by path. */
  corrupt: Record<string, Uint8Array>;
  /** End every body after this many bytes (a dropped connection), once per request while > 0. */
  cutTimes: number;
}

export interface FakeRequest {
  method: string;
  url: string;
  range?: string;
  authorization?: string;
}

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
export const gitOid = (b: Uint8Array) => createHash("sha1").update(`blob ${b.byteLength}\0`).update(b).digest("hex");

/** Deterministic bytes. */
export function bytesOf(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed * 2654435761 + 1;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export function fakeHub(options: FakeHubOptions) {
  const requests: FakeRequest[] = [];
  const cdn: CdnBehaviour = { failTimes: 0, expireTimes: 0, pieceBytes: 256 * 1024, pieceDelayMs: 0, corrupt: {}, cutTimes: 0 };
  let inFlight = 0;
  let maxInFlight = 0;
  let cdnBytes = 0;

  const listed = options.files.map((f) => {
    const size = f.bytes?.byteLength ?? f.size ?? 0;
    const lfs = f.lfs ?? f.path.endsWith(".gguf");
    const oid = f.bytes ? gitOid(f.bytes) : createHash("sha1").update(f.path).digest("hex");
    const sha = f.sha256 ?? (f.bytes ? sha256(f.bytes) : createHash("sha256").update(f.path).digest("hex"));
    return { ...f, size, lfs, oid, sha };
  });
  const xet = options.xet ? fakeXet(listed.filter((f) => f.lfs && f.bytes).map((f) => ({ sha: f.sha, bytes: f.bytes! })), options.xet === true ? {} : options.xet) : undefined;
  const byEtag = new Map(listed.map((f) => [f.lfs ? f.sha : f.oid, f]));
  const dirs = [...new Set(listed.flatMap((f) => (f.path.includes("/") ? [f.path.slice(0, f.path.lastIndexOf("/"))] : [])))];
  const tree = [
    ...dirs.map((d) => ({ type: "directory", oid: "0".repeat(40), size: 0, path: d })),
    ...listed.map((f) => ({
      type: "file",
      oid: f.lfs ? createHash("sha1").update(`pointer ${f.path}`).digest("hex") : f.oid,
      size: f.size,
      ...(f.lfs ? { lfs: { oid: f.sha, size: f.size, pointerSize: 132 }, ...(xet?.xetHashOf.has(f.sha) ? { xetHash: xet.xetHashOf.get(f.sha) } : {}) } : {}),
      path: f.path,
    })),
  ];

  const json = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });

  const rangeBody = (bytes: Uint8Array, start: number, end: number, signal: AbortSignal | undefined, cut: boolean) => {
    const slice = bytes.subarray(start, end + 1);
    const limit = cut ? Math.floor(slice.byteLength / 2) : slice.byteLength;
    let at = 0;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        inFlight--;
      }
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal?.aborted) {
          finish();
          controller.error(signal.reason);
          return;
        }
        if (at >= limit) {
          finish();
          if (cut) controller.error(new TypeError("terminated"));
          else controller.close();
          return;
        }
        if (cdn.pieceDelayMs > 0) await new Promise((r) => setTimeout(r, cdn.pieceDelayMs));
        if (signal?.aborted) {
          finish();
          controller.error(signal.reason);
          return;
        }
        const piece = slice.slice(at, Math.min(limit, at + cdn.pieceBytes));
        at += piece.byteLength;
        cdnBytes += piece.byteLength;
        controller.enqueue(piece);
      },
      cancel() {
        finish();
      },
    });
  };

  const serveRange = (bytes: Uint8Array, range: string | undefined, signal: AbortSignal | undefined): Response => {
    const m = /bytes=(\d+)-(\d*)/.exec(range ?? "");
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
    const cut = cdn.cutTimes > 0;
    if (cut) cdn.cutTimes--;
    return new Response(rangeBody(bytes, start, end, signal, cut), {
      status: m ? 206 : 200,
      headers: { "content-range": `bytes ${start}-${end}/${bytes.byteLength}`, "content-length": String(end - start + 1) },
    });
  };

  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    requests.push({
      method,
      url: url.toString(),
      ...(headers.get("range") ? { range: headers.get("range")! } : {}),
      ...(headers.get("authorization") ? { authorization: headers.get("authorization")! } : {}),
    });
    init.signal?.throwIfAborted();

    if (xet !== undefined) {
      const answer = xet.handle(url, headers, options.repo);
      if (answer !== undefined) return answer;
    }

    if (url.origin === CDN) {
      const etag = url.pathname.slice(1);
      const file = byEtag.get(etag);
      if (!file?.bytes) return new Response("no", { status: 404 });
      if (cdn.expireTimes > 0) {
        cdn.expireTimes--;
        return new Response("expired", { status: 403 });
      }
      if (cdn.failTimes > 0) {
        cdn.failTimes--;
        return new Response("busy", { status: 500 });
      }
      return serveRange(cdn.corrupt[file.path] ?? file.bytes, headers.get("range") ?? undefined, init.signal ?? undefined);
    }

    if (url.origin !== ENDPOINT) return new Response("unknown host", { status: 404 });
    const p = decodeURIComponent(url.pathname);
    if (p === "/api/models") return json(options.search ?? []);
    const revision = new RegExp(`^/api/models/${options.repo}/revision/(.+)$`).exec(p);
    if (revision) {
      const rev = revision[1]!;
      const sha = rev === "main" ? options.mainSha ?? options.sha : rev;
      return json({
        id: options.repo,
        sha,
        gated: options.gated ?? false,
        pipeline_tag: options.pipeline ?? "text-generation",
        cardData: { license: options.license ?? "apache-2.0" },
      });
    }
    if (p.startsWith("/api/models/")) {
      const treeMatch = new RegExp(`^/api/models/${options.repo}/tree/([^/]+)$`).exec(p);
      if (!treeMatch) return new Response(JSON.stringify({ error: "Repository not found" }), { status: 401 });
      const pageSize = options.pageSize ?? 1000;
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      const page = tree.slice(cursor, cursor + pageSize);
      const next = cursor + pageSize < tree.length ? `${ENDPOINT}/api/models/${options.repo}/tree/${treeMatch[1]}?recursive=true&cursor=${cursor + pageSize}` : undefined;
      return json(page, next ? { link: `<${next}>; rel="next"` } : {});
    }
    const resolve = new RegExp(`^/${options.repo}/resolve/([^/]+)/(.+)$`).exec(p);
    if (resolve) {
      if (options.resolveStatus !== undefined) return new Response(null, { status: options.resolveStatus });
      const file = listed.find((f) => f.path === resolve[2]);
      if (!file) return new Response(null, { status: 404 });
      if (!file.lfs) {
        if (method === "HEAD") return new Response(null, { status: 200, headers: { etag: `"${file.oid}"`, "content-length": String(file.size) } });
        return serveRange(file.bytes!, headers.get("range") ?? undefined, init.signal ?? undefined);
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: `${CDN}/${file.sha}?X-Amz-Signature=${requests.length}`,
          "x-linked-size": String(file.size),
          "x-linked-etag": `"${file.sha}"`,
          "x-repo-commit": resolve[1]!,
        },
      });
    }
    return new Response("not found", { status: 404 });
  };

  return {
    fetch: fetchImpl as typeof fetch,
    requests,
    cdn,
    /** The Xet side, when `xet` was asked for. */
    xet,
    files: listed,
    get maxInFlight() {
      return maxInFlight;
    },
    get cdnBytes() {
      return cdnBytes;
    },
    resetCounters() {
      maxInFlight = 0;
      cdnBytes = 0;
      requests.length = 0;
    },
  };
}
