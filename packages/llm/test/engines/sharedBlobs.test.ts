import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isSharedBlobsDir,
  publishBlobToSharedStore,
  readValidManifestReferences,
  relativeBlobPath,
  sharedBlobPath,
  sharedBlobsEnabled,
  sweepSharedBlob,
  symlinksSupported,
  tryLinkFromSharedStore,
} from "../../src/engines/sharedBlobs.js";

/** huggingface_hub's shared blob store, by its own rules: marker, manifest first, links validated, GC. */

const HASH = "ab".repeat(32);
let cache: string;
beforeEach(() => {
  cache = path.join(process.env.TEMP ?? "/tmp", `dai-store-${Math.random().toString(36).slice(2)}`);
  mkdirSync(cache, { recursive: true });
});
afterEach(() => rmSync(cache, { recursive: true, force: true }));

const repoBlob = (repo: string, etag: string) => {
  const dir = path.join(cache, `models--o--${repo}`, "blobs");
  mkdirSync(dir, { recursive: true });
  return path.join(dir, etag);
};

describe("the shared blob store", () => {
  it("reads the marker as huggingface_hub writes it, on either system, and nothing else", () => {
    const dir = path.join(cache, "blobs");
    mkdirSync(dir);
    expect(isSharedBlobsDir(dir)).toBe(false);
    writeFileSync(path.join(dir, ".huggingface-shared-blobs"), "1\r\n");
    expect(isSharedBlobsDir(dir)).toBe(true);
    writeFileSync(path.join(dir, ".huggingface-shared-blobs"), "1\n");
    expect(isSharedBlobsDir(dir)).toBe(true);
    writeFileSync(path.join(dir, ".huggingface-shared-blobs"), "2\n");
    expect(isSharedBlobsDir(dir)).toBe(false);
  });

  it("is off when either variable says so", () => {
    expect(sharedBlobsEnabled({})).toBe(true);
    expect(sharedBlobsEnabled({ HF_HUB_DISABLE_SHARED_BLOBS: "yes" })).toBe(false);
    expect(sharedBlobsEnabled({ HF_HUB_DISABLE_XET: "1" })).toBe(false);
    expect(sharedBlobsEnabled({ HF_HUB_DISABLE_XET: "0" })).toBe(true);
  });

  it("names only a repo's blobs/<etag> as a reference", () => {
    expect(relativeBlobPath(path.join(cache, "models--o--n", "blobs", "e1"), cache)).toBe("models--o--n/blobs/e1");
    expect(relativeBlobPath(path.join(cache, "datasets--o--n", "blobs", "e1"), cache)).toBe("datasets--o--n/blobs/e1");
    expect(relativeBlobPath(path.join(cache, "models--o--n", "snapshots", "e1"), cache)).toBeUndefined();
    expect(relativeBlobPath(path.join(cache, "other", "blobs", "e1"), cache)).toBeUndefined();
    expect(relativeBlobPath(path.join(cache, "..", "models--o--n", "blobs", "e1"), cache)).toBeUndefined();
  });

  it("publishes, links a second repo to it, and collects it only after the last link", () => {
    if (!symlinksSupported(cache)) return;
    const first = repoBlob("a", "e1");
    writeFileSync(first, "payload");
    expect(publishBlobToSharedStore({ blobPath: first, xetHash: HASH, cacheDir: cache, size: 7 })).toBe(true);
    const store = sharedBlobPath(cache, HASH);
    expect(readFileSync(store, "utf8")).toBe("payload");
    expect(readFileSync(first, "utf8")).toBe("payload");
    const second = repoBlob("b", "e1");
    expect(tryLinkFromSharedStore({ blobPath: second, xetHash: HASH, cacheDir: cache, size: 7 })).toBe(true);
    // A wrong size is not used.
    expect(tryLinkFromSharedStore({ blobPath: repoBlob("c", "e1"), xetHash: HASH, cacheDir: cache, size: 8 })).toBe(false);
    expect(readFileSync(`${store}.refs`, "utf8")).toBe("models--o--a/blobs/e1\nmodels--o--b/blobs/e1\n");
    expect(readValidManifestReferences(store, cache)!.sort()).toEqual([first, second].sort());

    rmSync(first);
    expect(sweepSharedBlob(store, cache)).toBe(0);
    expect(readFileSync(`${store}.refs`, "utf8")).toBe("models--o--b/blobs/e1\n");
    rmSync(second);
    expect(sweepSharedBlob(store, cache)).toBe(7);
    expect(existsSync(store) || existsSync(`${store}.refs`)).toBe(false);
  });

  it("never deletes on missing metadata, nor a link that points elsewhere", () => {
    if (!symlinksSupported(cache)) return;
    const blob = repoBlob("a", "e1");
    writeFileSync(blob, "payload");
    publishBlobToSharedStore({ blobPath: blob, xetHash: HASH, cacheDir: cache, size: 7 });
    const store = sharedBlobPath(cache, HASH);
    rmSync(`${store}.refs`);
    rmSync(blob);
    expect(sweepSharedBlob(store, cache)).toBe(0);
    expect(existsSync(store)).toBe(true);
    // A line whose link reads another file does not keep it, and is dropped.
    const other = repoBlob("x", "e2");
    writeFileSync(path.join(cache, "elsewhere"), "z");
    symlinkSync(path.relative(path.dirname(other), path.join(cache, "elsewhere")), other, "file");
    writeFileSync(`${store}.refs`, "models--o--x/blobs/e2\n../escape\n");
    expect(readValidManifestReferences(store, cache)).toEqual([]);
    expect(sweepSharedBlob(store, cache)).toBe(7);
  });

  it("does not take over a blobs folder that is someone else's", () => {
    mkdirSync(path.join(cache, "blobs"));
    writeFileSync(path.join(cache, "blobs", "mine"), "x");
    const blob = repoBlob("a", "e1");
    writeFileSync(blob, "payload");
    expect(publishBlobToSharedStore({ blobPath: blob, xetHash: HASH, cacheDir: cache, size: 7 })).toBe(false);
    expect(readFileSync(blob, "utf8")).toBe("payload");
    expect(isSharedBlobsDir(path.join(cache, "blobs"))).toBe(false);
  });
});
