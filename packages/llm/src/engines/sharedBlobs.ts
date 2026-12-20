/**
 * HUGGING FACE'S SHARED BLOB STORE — huggingface_hub 1.33+ keeps each Xet file once per cache, however
 * many repos hold it, and this follows its layout and rules exactly (`huggingface_hub/utils/_shared_blobs.py`),
 * so the two read and write one store:
 *
 *   <cache>/blobs/.huggingface-shared-blobs     the marker: "1" and a newline. No marker, no store: a folder
 *                                               that is there unmarked and not empty is never taken over.
 *   <cache>/blobs/<xx>/<xet hash>                the file (a regular file; xx: the hash's first two characters)
 *   <cache>/blobs/<xx>/<xet hash>.refs           the repo blob links that point at it, one per line, relative
 *                                               to the cache (`models--o--n/blobs/<sha256>`): appended and
 *                                               flushed BEFORE the link is made, so a link is never unlisted
 *   <cache>/models--o--n/blobs/<sha256>          a relative symlink into the store
 *
 * The manifest is a hint, never trusted: a line counts only while its link exists and points at that file,
 * and a missing or unreadable manifest keeps the file rather than risk deleting what something reads.
 * The store is not used when `HF_HUB_DISABLE_SHARED_BLOBS` or `HF_HUB_DISABLE_XET` is set, or where links
 * cannot be made (Windows without the right to make them).
 *
 * Everything here is synchronous, so no two calls in this process interleave. huggingface_hub also takes a
 * file lock (`<xet hash>.lock`) against other processes; Node has no such lock, so a Python process
 * publishing the same hash at the same instant is not excluded — each step is a rename, so the worst case
 * is a file published twice, never one lost.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  fsyncSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { EOL } from "node:os";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";

const log = createLogger("engine.engines.shared-blobs");

export const SHARED_BLOBS_DIR_NAME = "blobs";
export const SHARED_BLOBS_MARKER_NAME = ".huggingface-shared-blobs";
const LAYOUT_VERSION = "1";
const XET_HASH = /^[0-9a-f]{64}$/;
const REPO_DIR = /^(?:datasets|models|spaces)--.+$/;
const MARKER_TMP = /^\.huggingface-shared-blobs\.[0-9a-f]{8}\.tmp$/;
const TRUE_VALUES = new Set(["1", "ON", "YES", "TRUE"]);

/** Whether the environment allows the store: neither `HF_HUB_DISABLE_SHARED_BLOBS` nor `HF_HUB_DISABLE_XET` is true. */
export function sharedBlobsEnabled(env: Record<string, string | undefined>): boolean {
  const on = (name: string) => TRUE_VALUES.has((env[name] ?? "").toUpperCase());
  return !on("HF_HUB_DISABLE_SHARED_BLOBS") && !on("HF_HUB_DISABLE_XET");
}

export function sharedBlobsDir(cacheDir: string): string {
  return path.join(cacheDir, SHARED_BLOBS_DIR_NAME);
}

export function sharedBlobPath(cacheDir: string, xetHash: string): string {
  if (!XET_HASH.test(xetHash)) throw new Error(`"${xetHash}" is not a Xet file hash`);
  return path.join(sharedBlobsDir(cacheDir), xetHash.slice(0, 2), xetHash);
}

export function manifestPathOf(storePath: string): string {
  return `${storePath}.refs`;
}

function isRegularFile(p: string): boolean {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A marked store of the layout this knows. */
export function isSharedBlobsDir(dir: string): boolean {
  const marker = path.join(dir, SHARED_BLOBS_MARKER_NAME);
  if (!isDirectory(dir) || !isRegularFile(marker)) return false;
  try {
    // huggingface_hub reads it with universal newlines: on Windows it wrote "1\r\n".
    return readFileSync(marker, "utf8").replace(/\r\n/g, "\n") === `${LAYOUT_VERSION}\n`;
  } catch {
    return false;
  }
}

/** A store entry that is a regular, readable file of the expected size. */
export function isUsableStoreEntry(storePath: string, size: number | undefined): boolean {
  if (size === undefined) return false;
  try {
    const st = lstatSync(storePath);
    if (!st.isFile()) return false;
    if (st.size !== size) {
      log.warn("a shared blob has an unexpected size; not using it", { path: storePath, size: st.size, expected: size });
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `cacheDir`'s store has the file `xetHash` at `size` (and may be used). */
export function hasSharedBlob(cacheDir: string, xetHash: string, size: number, env: Record<string, string | undefined>): boolean {
  return sharedBlobsEnabled(env) && XET_HASH.test(xetHash) && isSharedBlobsDir(sharedBlobsDir(cacheDir)) && isUsableStoreEntry(sharedBlobPath(cacheDir, xetHash), size);
}

const symlinkSupport = new Map<string, boolean>();

/** Whether links can be made in `cacheDir`, tried once per folder as huggingface_hub does. */
export function symlinksSupported(cacheDir: string): boolean {
  const key = sameKey(cacheDir);
  const known = symlinkSupport.get(key);
  if (known !== undefined) return known;
  let ok = false;
  let tmp: string | undefined;
  try {
    mkdirSync(cacheDir, { recursive: true });
    tmp = mkdtempSync(path.join(cacheDir, "tmp"));
    writeFileSync(path.join(tmp, "dummy_file_src"), "");
    symlinkSync("dummy_file_src", path.join(tmp, "dummy_file_dst"), "file");
    ok = true;
  } catch {
    ok = false;
  } finally {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
  }
  symlinkSupport.set(key, ok);
  return ok;
}

/** The cache-relative form of a repo blob path (`models--o--n/blobs/<etag>`), or undefined when it is not one. */
export function relativeBlobPath(blobPath: string, cacheDir: string): string | undefined {
  const rel = path.relative(path.resolve(cacheDir), path.resolve(blobPath));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  const parts = rel.split(path.sep);
  if (parts.length !== 3 || !REPO_DIR.test(parts[0]!) || parts[1] !== "blobs" || !parts[2]) return undefined;
  const posix = parts.join("/");
  return /[\r\n]/.test(posix) ? undefined : posix;
}

/** Where a repo blob link points in the store, when it is such a link (whether or not the file is there). */
function linkTarget(blobPath: string, cacheDir: string, throwOnIoError = false): string | undefined {
  if (relativeBlobPath(blobPath, cacheDir) === undefined) return undefined;
  let target: string;
  try {
    if (!lstatSync(blobPath).isSymbolicLink()) return undefined;
    target = readlinkSync(blobPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (throwOnIoError) throw error;
    return undefined;
  }
  const resolved = path.resolve(path.dirname(path.resolve(blobPath)), target);
  const rel = path.relative(path.resolve(sharedBlobsDir(cacheDir)), resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || !XET_HASH.test(parts[1]!) || parts[0] !== parts[1]!.slice(0, 2)) return undefined;
  return path.join(sharedBlobsDir(cacheDir), parts[0]!, parts[1]!);
}

/** The store file a repo blob link reads, when it is a valid link into an existing store file. */
export function sharedBlobTarget(blobPath: string, cacheDir: string): string | undefined {
  const target = linkTarget(blobPath, cacheDir);
  return target !== undefined && isRegularFile(target) ? target : undefined;
}

function cleanupAbandonedMarkerTemps(storeDir: string): boolean {
  const expected = `${LAYOUT_VERSION}\n`;
  const entries = readdirSync(storeDir);
  for (const name of entries) {
    const full = path.join(storeDir, name);
    if (!MARKER_TMP.test(name) || !isRegularFile(full)) return false;
    try {
      if (!expected.startsWith(readFileSync(full, "utf8").replace(/\r\n/g, "\n"))) return false;
    } catch {
      return false;
    }
  }
  for (const name of entries) rmSync(path.join(storeDir, name), { force: true });
  return readdirSync(storeDir).length === 0;
}

function directoryMode(cacheDir: string): number {
  try {
    return statSync(cacheDir).mode & 0o7777;
  } catch {
    return 0o700;
  }
}

function repairDirectoryMode(dir: string, cacheDir: string): void {
  if (process.platform === "win32") return;
  const expected = directoryMode(cacheDir);
  if ((lstatSync(dir).mode & 0o7777) !== expected) chmodSync(dir, expected);
}

function blobMode(cacheDir: string): number {
  // Windows: 0444 would set the read-only attribute and block replacing and collecting it.
  if (process.platform === "win32") return 0o666;
  try {
    const mode = statSync(cacheDir).mode;
    return 0o400 | (mode & 0o010 ? 0o040 : 0) | (mode & 0o001 ? 0o004 : 0);
  } catch {
    return 0o400;
  }
}

/** Make and mark the store; never take over a folder that is there unmarked with something in it. */
function ensureSharedBlobsDir(cacheDir: string): boolean {
  const storeDir = sharedBlobsDir(cacheDir);
  const marker = path.join(storeDir, SHARED_BLOBS_MARKER_NAME);
  try {
    try {
      mkdirSync(storeDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (isSharedBlobsDir(storeDir)) return true;
    if (!isDirectory(storeDir) || !cleanupAbandonedMarkerTemps(storeDir)) {
      log.debug("refusing to use an unmarked shared blob folder", { dir: storeDir });
      return false;
    }
    repairDirectoryMode(storeDir, cacheDir);
    const tmp = `${marker}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      // As Python's write_text writes it: "1\r\n" on Windows.
      writeFileSync(tmp, `${LAYOUT_VERSION}${EOL}`);
      chmodSync(tmp, blobMode(cacheDir));
      renameSync(tmp, marker);
    } finally {
      rmSync(tmp, { force: true });
    }
    return isSharedBlobsDir(storeDir);
  } catch (error) {
    log.debug("could not set up the shared blob folder", { dir: storeDir, error: String(error) });
    return false;
  }
}

function ensurePrefixDir(cacheDir: string, xetHash: string): string | undefined {
  if (!ensureSharedBlobsDir(cacheDir)) return undefined;
  const prefix = path.dirname(sharedBlobPath(cacheDir, xetHash));
  try {
    mkdirSync(prefix);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      log.debug("could not make a shared blob prefix folder", { dir: prefix, error: String(error) });
      return undefined;
    }
  }
  if (!isDirectory(prefix)) return undefined;
  try {
    repairDirectoryMode(prefix, cacheDir);
  } catch {
    return undefined;
  }
  return prefix;
}

/** Append one reference and flush it to disk: before the link it names is made visible. */
function appendManifestReference(manifest: string, relative: string): void {
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(manifest, flags, 0o666);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`the shared blob manifest ${manifest} is not a regular file`);
    const line = Buffer.from(`${relative}\n`);
    if (writeSync(fd, line) !== line.length) throw new Error(`could not append a whole reference to ${manifest}`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function makeTemporarySymlink(blobPath: string, storePath: string): string {
  const tmp = path.join(path.dirname(blobPath), `.${path.basename(blobPath)}.${randomBytes(4).toString("hex")}.shared`);
  symlinkSync(path.relative(path.dirname(path.resolve(blobPath)), path.resolve(storePath)), tmp, "file");
  return tmp;
}

/**
 * Make `blobPath` (a repo's `blobs/<etag>`) a link to the store's file for `xetHash`, when the store has
 * it at `size`: no download at all. Its manifest line is flushed before the link appears. False, and
 * nothing changed, when it cannot be.
 */
export function tryLinkFromSharedStore(o: { blobPath: string; xetHash: string; cacheDir: string; size: number }): boolean {
  if (!XET_HASH.test(o.xetHash) || !isSharedBlobsDir(sharedBlobsDir(o.cacheDir))) return false;
  const storePath = sharedBlobPath(o.cacheDir, o.xetHash);
  const relative = relativeBlobPath(o.blobPath, o.cacheDir);
  if (relative === undefined) return false;
  let tmp: string | undefined;
  try {
    if (!isUsableStoreEntry(storePath, o.size)) return false;
    tmp = makeTemporarySymlink(o.blobPath, storePath);
    appendManifestReference(manifestPathOf(storePath), relative);
    renameSync(tmp, o.blobPath);
    tmp = undefined;
    return true;
  } catch (error) {
    log.debug("could not link a blob from the shared store", { blob: o.blobPath, error: String(error) });
    return false;
  } finally {
    if (tmp !== undefined) rmSync(tmp, { force: true });
  }
}

/**
 * Move a fresh, checked download into the store and make its repo blob a link to it (or, when the store
 * already has a good copy, drop this one for a link). Best effort: on failure the blob stays (or is put
 * back as) a regular file. Returns whether the blob is now shared.
 */
export function publishBlobToSharedStore(o: { blobPath: string; xetHash: string; cacheDir: string; size: number }): boolean {
  if (!XET_HASH.test(o.xetHash)) return false;
  const prefix = ensurePrefixDir(o.cacheDir, o.xetHash);
  const relative = relativeBlobPath(o.blobPath, o.cacheDir);
  if (prefix === undefined || relative === undefined) return false;
  const storePath = sharedBlobPath(o.cacheDir, o.xetHash);
  let tmp: string | undefined;
  let moved = false;
  try {
    tmp = makeTemporarySymlink(o.blobPath, storePath);
    const storeUsable = isUsableStoreEntry(storePath, o.size);
    appendManifestReference(manifestPathOf(storePath), relative);
    if (!storeUsable) {
      chmodSync(o.blobPath, blobMode(o.cacheDir));
      renameSync(o.blobPath, storePath);
      moved = true;
    }
    try {
      renameSync(tmp, o.blobPath);
      tmp = undefined;
    } catch (error) {
      if (moved) {
        copyFileSync(storePath, o.blobPath); // put it back before anything could collect it
        moved = false;
      }
      throw error;
    }
    return true;
  } catch (error) {
    log.debug("could not publish a blob to the shared store", { blob: o.blobPath, error: String(error) });
    if (moved) throw new Error(`could not put ${o.blobPath} back after the shared store failed: ${String(error)}`);
    return false;
  } finally {
    if (tmp !== undefined) rmSync(tmp, { force: true });
  }
}

/**
 * The manifest's references that are still links to `storePath` (absolute paths), or undefined when the
 * manifest is missing or cannot be read (then nothing may be collected).
 */
export function readValidManifestReferences(storePath: string, cacheDir: string): string[] | undefined {
  const manifest = manifestPathOf(storePath);
  if (!isRegularFile(manifest)) return undefined;
  let lines: string[];
  try {
    lines = readFileSync(manifest, "utf8").split(/\r?\n/);
  } catch {
    return undefined;
  }
  const out = new Map<string, string>();
  const root = path.resolve(cacheDir);
  for (const line of lines) {
    if (line === "" || path.isAbsolute(line) || line.split(/[\\/]/).includes("..")) continue;
    const candidate = path.join(root, ...line.split("/"));
    if (relativeBlobPath(candidate, root) === undefined) continue;
    let target: string | undefined;
    try {
      target = linkTarget(candidate, root, true);
    } catch {
      return undefined;
    }
    if (target !== undefined && sameKey(target) === sameKey(storePath)) out.set(sameKey(candidate), candidate);
  }
  return [...out.values()];
}

function rewriteManifest(manifest: string, references: string[], cacheDir: string): void {
  const tmp = `${manifest}.${randomBytes(4).toString("hex")}.tmp`;
  const root = path.resolve(cacheDir);
  try {
    const content = references
      .map((r) => path.relative(root, r).split(path.sep).join("/"))
      .sort()
      .map((r) => `${r}\n`)
      .join("");
    writeFileSync(tmp, content);
    const fd = openSync(tmp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, manifest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Collect one store file when its manifest lists no link that still points at it; otherwise rewrite the
 * manifest to the links that do (dropping the ones gone). Missing or unreadable metadata never deletes.
 * Returns the bytes freed.
 */
export function sweepSharedBlob(storePath: string, cacheDir: string): number {
  const store = path.resolve(storePath);
  const storeDir = path.resolve(sharedBlobsDir(cacheDir));
  const rel = path.relative(storeDir, store);
  const parts = rel.split(path.sep);
  if (
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    !isSharedBlobsDir(storeDir) ||
    parts.length !== 2 ||
    !XET_HASH.test(path.basename(store)) ||
    path.basename(path.dirname(store)) !== path.basename(store).slice(0, 2)
  ) {
    return 0;
  }
  try {
    const references = readValidManifestReferences(store, cacheDir);
    if (references === undefined) return 0;
    const manifest = manifestPathOf(store);
    if (references.length > 0) {
      rewriteManifest(manifest, references, cacheDir);
      return 0;
    }
    if (!isRegularFile(store)) return 0;
    const size = lstatSync(store).size;
    unlinkSync(store);
    rmSync(manifest, { force: true });
    return size;
  } catch (error) {
    log.debug("could not collect a shared blob", { path: store, error: String(error) });
    return 0;
  }
}

function sameKey(p: string): string {
  return process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
}
