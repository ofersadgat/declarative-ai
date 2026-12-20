import { describe, expect, it } from "vitest";
import {
  bg4Regroup,
  decodeChunks,
  lz4FrameDecode,
  parseReconstruction,
  XetClient,
  xetFetchRange,
  XetUnavailable,
  forgetXetTokens,
} from "../../src/engines/xet.js";
import { bytesOf, CAS, ENDPOINT, fakeHub } from "./fakeHub.js";
import { bg4Split, cdcChunks, encodeChunk, lz4CompressBlock, lz4Frame } from "./xetEncode.js";

/**
 * Xet's pieces: the LZ4 frames and BG4 grouping chunks are stored in, the chunk headers, the
 * reconstruction answer (v2 and v1), the read token's life, and a file's bytes rebuilt from a fake CAS.
 */

const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const text = (s: string) => new TextEncoder().encode(s);
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/** Compressible bytes: runs, repeats near and far, and noise. */
function mixed(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  const noise = bytesOf(size, seed);
  for (let i = 0; i < size; i++) {
    const zone = Math.floor(i / 997) % 4;
    out[i] = zone === 0 ? 7 : zone === 1 ? noise[i % 61]! : zone === 2 ? (i * 31) & 255 : noise[i]!;
  }
  return out;
}

describe("lz4FrameDecode", () => {
  it("reads what a compressor wrote, every block shape", () => {
    for (const [size, seed] of [[0, 1], [1, 2], [13, 3], [4096, 4], [70_000, 5], [200_000, 6]] as const) {
      const data = mixed(size, seed);
      expect(same(lz4FrameDecode(lz4Frame(data), size), data)).toBe(true);
      expect(same(lz4FrameDecode(lz4Frame(data, { store: true }), size), data)).toBe(true);
      expect(same(lz4FrameDecode(lz4Frame(data, { blockBytes: 1000, contentSize: true, blockChecksum: true, contentChecksum: true }), size), data)).toBe(true);
    }
    // Random bytes do not compress: stored blocks.
    const noise = bytesOf(50_000, 9);
    expect(same(lz4FrameDecode(lz4Frame(noise), noise.length), noise)).toBe(true);
  });

  it("follows a match into the block before (linked blocks), an overlapping run, and long lengths", () => {
    const header = [...u32(0x184d2204), 0x40, 0x40, 0];
    // Block 1: "abcdefgh" as literals. Block 2: a match 8 back (into block 1) of 8 bytes, then nothing.
    const block1 = [0x80, ...text("abcdefgh")];
    const block2 = [0x04, 8, 0, 0x00];
    const frame = Uint8Array.from([...header, ...u32(block1.length), ...block1, ...u32(block2.length), ...block2, 0, 0, 0, 0]);
    expect(new TextDecoder().decode(lz4FrameDecode(frame, 16))).toBe("abcdefghabcdefgh");

    // "x" then a match of offset 1, length 4 + 15 + 255 + 6 = 280: one byte repeated (overlapping copy),
    // and a literal run of 15 + 255 + 3 = 273 bytes before it.
    const lits = bytesOf(273, 4);
    const block = [0xff, 255, 3, ...lits, 1, 0, 255, 6, 0x00];
    const one = Uint8Array.from([...header, ...u32(block.length), ...block, 0, 0, 0, 0]);
    const out = lz4FrameDecode(one, 273 + 280);
    expect(same(out.subarray(0, 273), lits)).toBe(true);
    expect(out.subarray(273).every((b) => b === lits[272])).toBe(true);
  });

  it("skips skippable frames and reads frames one after another", () => {
    const a = mixed(3000, 1);
    const b = mixed(2000, 2);
    const skippable = [...u32(0x184d2a53), ...u32(5), 1, 2, 3, 4, 5];
    const joined = Uint8Array.from([...skippable, ...lz4Frame(a), ...skippable, ...lz4Frame(b)]);
    const out = lz4FrameDecode(joined, 5000);
    expect(same(out.subarray(0, 3000), a) && same(out.subarray(3000), b)).toBe(true);
  });

  it("refuses what is not a frame, or not the length it should be", () => {
    expect(() => lz4FrameDecode(Uint8Array.from([1, 2, 3, 4, 5]), 1)).toThrow(/not a frame/);
    expect(() => lz4FrameDecode(lz4Frame(mixed(100, 1)), 99)).toThrow();
    expect(() => lz4FrameDecode(lz4Frame(mixed(100, 1)).subarray(0, 20), 100)).toThrow(/ends early/);
    const bad = Uint8Array.from([...u32(0x184d2204), 0x60, 0x40, 0, ...u32(4), 0x04, 9, 0, 0, 0, 0, 0, 0]);
    expect(() => lz4FrameDecode(bad, 8)).toThrow(/reaches back/);
  });

  it("matches the compressor on its own", () => {
    const data = mixed(10_000, 3);
    const block = lz4CompressBlock(data);
    expect(block.length).toBeLessThan(data.length);
  });
});

describe("bg4Regroup", () => {
  it("puts bytes grouped by position mod 4 back, every remainder", () => {
    for (let n = 0; n <= 11; n++) {
      const data = Uint8Array.from({ length: n }, (_, i) => i + 1);
      expect([...bg4Regroup(bg4Split(data))]).toEqual([...data]);
    }
    // A vector by hand: 0..6 grouped is [0,4, 1,5, 2,6, 3].
    expect([...bg4Regroup(Uint8Array.from([0, 4, 1, 5, 2, 6, 3]))]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...bg4Split(Uint8Array.from([0, 1, 2, 3, 4, 5, 6]))]).toEqual([0, 4, 1, 5, 2, 6, 3]);
  });
});

describe("decodeChunks", () => {
  it("reads a xorb range's chunks in every scheme", () => {
    const chunks = [mixed(5000, 1), bytesOf(3000, 2), mixed(70_001, 3), Uint8Array.from([]), mixed(9, 4)];
    const encoded = chunks.map((c, i) => encodeChunk(c, (i % 3) as 0 | 1 | 2));
    const out = decodeChunks(Buffer.concat(encoded));
    expect(out.length).toBe(chunks.length);
    out.forEach((c, i) => expect(same(c, chunks[i]!)).toBe(true));
  });

  it("refuses a later chunk version, an unknown scheme, and a cut range", () => {
    const one = encodeChunk(mixed(100, 1), 1);
    const v1 = Uint8Array.from(one);
    v1[0] = 1;
    expect(() => decodeChunks(v1)).toThrow(/version 1/);
    const s9 = Uint8Array.from(one);
    s9[4] = 9;
    expect(() => decodeChunks(s9)).toThrow(/scheme 9/);
    expect(() => decodeChunks(one.subarray(0, one.length - 1))).toThrow(/ends inside a chunk/);
  });
});

describe("parseReconstruction", () => {
  const xorb = "a".repeat(64);
  it("reads v2 and v1 alike", () => {
    const terms = [{ hash: xorb, unpacked_length: 10, range: { start: 2, end: 5 } }];
    const v2 = parseReconstruction({
      offset_into_first_range: 3,
      terms,
      xorbs: { [xorb]: [{ url: "https://x/1", ranges: [{ chunks: { start: 0, end: 5 }, bytes: { start: 0, end: 99 } }, { chunks: { start: 7, end: 9 }, bytes: { start: 150, end: 199 } }] }] },
    });
    const v1 = parseReconstruction({
      offset_into_first_range: 3,
      terms,
      fetch_info: {
        [xorb]: [
          { range: { start: 7, end: 9 }, url: "https://x/1", url_range: { start: 150, end: 199 } },
          { range: { start: 0, end: 5 }, url: "https://x/1", url_range: { start: 0, end: 99 } },
        ],
      },
    });
    for (const rec of [v2, v1]) {
      expect(rec.offsetIntoFirstRange).toBe(3);
      expect(rec.terms).toEqual([{ xorb, start: 2, end: 5, length: 10 }]);
      expect(rec.fetches.get(xorb)).toEqual([
        { url: "https://x/1", start: 0, end: 5, byteStart: 0, byteEnd: 99 },
        { url: "https://x/1", start: 7, end: 9, byteStart: 150, byteEnd: 199 },
      ]);
    }
  });
});

describe("XetClient and xetFetchRange", () => {
  const REPO = "unsloth/Qwen3-0.6B-GGUF";
  const SHA = "c1899de289a04d12100db370d81485cdf75e47ca";
  const fileBytes = mixed(1_500_000, 7);
  const setup = (more: { token?: string } = {}) => {
    forgetXetTokens();
    const hub = fakeHub({ repo: REPO, sha: SHA, files: [{ path: "m.gguf", bytes: fileBytes }], xet: { xorbChunks: 16 } });
    let clock = 1_000_000_000_000;
    hub.xet!.behaviour.now = () => clock;
    const client = new XetClient({ endpoint: ENDPOINT, repo: REPO, revision: `${SHA}-${Math.random()}`, fetch: hub.fetch, now: () => clock, ...more });
    const xetHash = hub.xet!.xetHashOf.get(hub.files[0]!.sha)!;
    return { hub, client, xetHash, tick: (ms: number) => (clock += ms) };
  };

  it("rebuilds any range of a file byte for byte", async () => {
    const { hub, client, xetHash } = setup();
    for (const [s, e] of [[0, fileBytes.length], [1, 2], [100_000, 700_000], [fileBytes.length - 5, fileBytes.length], [333_333, 333_334]] as const) {
      const got = await xetFetchRange(client, { xetHash }, s, e, { fetch: hub.fetch });
      expect(same(got, fileBytes.subarray(s, e))).toBe(true);
    }
    // The chunker cut it into many chunks, stored over several xorbs.
    expect(cdcChunks(fileBytes).length).toBeGreaterThan(30);
    expect(hub.xet!.xorbs.size).toBeGreaterThan(2);
  });

  it("asks v1 where v2 is not served", async () => {
    const { hub, client, xetHash } = setup();
    hub.xet!.behaviour.v1Only = true;
    expect(same(await xetFetchRange(client, { xetHash }, 10, 400_000, { fetch: hub.fetch }), fileBytes.subarray(10, 400_000))).toBe(true);
    expect(hub.xet!.requests.some((r) => r.kind === "recon" && r.url.includes("/v1/"))).toBe(true);
  });

  it("keeps a read token until a minute before it runs out, then asks again; never sends the hub token on", async () => {
    const { hub, client, xetHash, tick } = setup({ token: "hf_secret" });
    hub.xet!.behaviour.tokenTtlS = 300;
    await client.reconstruction(xetHash);
    await client.reconstruction(xetHash);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").length).toBe(1);
    tick(239_000);
    await client.reconstruction(xetHash);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").length).toBe(1);
    tick(2_000); // 59 s left
    await client.reconstruction(xetHash);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").length).toBe(2);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").every((r) => r.authorization === "Bearer hf_secret")).toBe(true);
    await xetFetchRange(client, { xetHash }, 0, 1000, { fetch: hub.fetch });
    expect(hub.xet!.requests.filter((r) => r.kind !== "token").every((r) => r.authorization !== "Bearer hf_secret")).toBe(true);
    expect(hub.xet!.requests.filter((r) => r.kind === "xorb").every((r) => r.authorization === undefined)).toBe(true);
  });

  it("asks for a new token when the CAS server refuses the one it has", async () => {
    const { hub, client, xetHash, tick } = setup();
    await client.reconstruction(xetHash);
    // The server's clock says the token is gone though ours does not.
    hub.xet!.behaviour.now = () => Date.now() * 10;
    hub.xet!.behaviour.tokenTtlS = 10 ** 12;
    tick(1);
    await client.reconstruction(xetHash);
    expect(hub.xet!.requests.filter((r) => r.kind === "token").length).toBe(2);
  });

  it("says so when the hub gives no token", async () => {
    const { hub, client } = setup();
    hub.xet!.behaviour.tokenStatus = 401;
    await expect(client.access()).rejects.toBeInstanceOf(XetUnavailable);
    await expect(client.access()).rejects.toMatchObject({ status: 401 });
    expect(CAS).toBe("https://cas.test");
  });
});
