/**
 * The ENGINE STORE — the llama.cpp builds this app downloaded, each in a folder of its own, and which
 * engine serves.
 *
 * Like the weights store, it picks no directory: the caller names one, and everything lives under it.
 *
 *   <directory>/
 *     in-use.json                          which engine serves: one of these, or one found elsewhere
 *     profiles.json                        how each model is served (a ServeProfile per model path)
 *     ggml-org-b13526-windows-x64-cpu/     one build, unpacked as it was published
 *       engine.json                        { build, server, installedAt } — what makes it "installed"
 *       llama-server.exe …
 *     .downloads/<asset>.partial           a download under way (resumed from where it stopped)
 *     .staging-<folder>/                   a build being unpacked
 *
 * **A folder is installed exactly when it holds `engine.json`.** That file is written into the staging
 * folder last, and the staging folder is renamed into place in one step, so an install interrupted at any
 * point — mid-download, mid-unpack, mid-rename — leaves nothing that `installed()` reports. Dot-folders
 * are never read as builds.
 *
 * Builds are big (a CUDA build with its runtime is ~670 MB), so every byte goes from the socket to disk
 * as it arrives and is hashed from disk; nothing holds a whole archive in memory.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { readFile, rename, rm, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import type { EngineAsset, EngineBuild, EngineInUse, EngineProgress, InstalledEngine, ServeProfile } from "./types.js";

const log = createLogger("engine.engines.store");

export interface EngineStoreOptions {
  /** Where builds live. REQUIRED: the caller owns the filesystem. */
  directory: string;
  /** Transport seam (tests, proxies). */
  fetch?: typeof globalThis.fetch;
  onProgress?: (progress: EngineProgress) => void;
  /** Unpacks one archive into a folder. Defaults to {@link tarExtract}. */
  extract?: (archive: string, into: string, signal?: AbortSignal) => Promise<void>;
}

/** What `engine.json` holds. `server` is relative to the build's folder, so the store can be moved. */
interface EngineRecord {
  build: EngineBuild;
  server: string;
  installedAt: string;
}

const RECORD = "engine.json";
const IN_USE = "in-use.json";
const PROFILES = "profiles.json";
const DOWNLOADS = ".downloads";
const SERVER_NAMES = new Set(["llama-server", "llama-server.exe"]);
/** Upstream Windows zips are flat; Linux and macOS tarballs carry a top folder (`llama-b13526/`), and
 *  some a `build/bin/` below it. Three levels covers every layout published so far without wandering. */
const SERVER_SEARCH_DEPTH = 3;

/**
 * Unpack an archive with the system's `tar`.
 *
 * On Windows it is `%SystemRoot%\System32\tar.exe` BY PATH, never whichever `tar` is first on the PATH:
 * that one is bsdtar, which unpacks the `.zip`s upstream publishes for Windows, while Git for Windows'
 * GNU tar (often earlier on a developer's PATH) cannot read a zip and takes `C:\…` for a remote host.
 * Elsewhere only `.tar.gz` arrives, which every `tar` reads.
 */
export function tarExtract(archive: string, into: string, signal?: AbortSignal): Promise<void> {
  mkdirSync(into, { recursive: true });
  const command =
    process.platform === "win32" ? path.join(process.env["SystemRoot"] ?? process.env["windir"] ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, ["-xf", archive, "-C", into], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      ...(signal !== undefined ? { signal } : {}),
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      // Keep the tail only: a tar complaining about every entry must not grow without bound.
      stderr = (stderr + chunk).slice(-8192);
    });
    child.once("error", (err) => reject(err));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`unpacking ${path.basename(archive)} failed (tar exited ${code}): ${stderr.trim() || "no message"}`));
    });
  });
}

export class EngineStore {
  private readonly inFlight = new Map<string, Promise<InstalledEngine>>();
  /** Profile writes, one after another: two at once would each read the file and the second would undo the first. */
  private profileWrites: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: EngineStoreOptions) {}

  /** Every build installed here, newest first. A folder without a readable `engine.json` is not one. */
  installed(): InstalledEngine[] {
    const dir = this.options.directory;
    if (!existsSync(dir)) return [];
    const found: InstalledEngine[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const engine = this.read(entry.name);
      if (engine !== undefined) found.push(engine);
    }
    return found.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
  }

  /**
   * Which engine serves, or `undefined` when none was chosen. A choice naming a store build that is no
   * longer installed is reported as no choice: the folder it named is gone, and a caller handed a stale
   * id would try to start a binary that is not there.
   */
  inUse(): EngineInUse | undefined {
    const file = path.join(this.options.directory, IN_USE);
    if (!existsSync(file)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const choice = parsed as Record<string, unknown>;
    if (choice["kind"] === "store" && typeof choice["id"] === "string") {
      return this.read(choice["id"]) !== undefined ? { kind: "store", id: choice["id"] } : undefined;
    }
    if (choice["kind"] === "external" && typeof choice["path"] === "string") return { kind: "external", path: choice["path"] };
    return undefined;
  }

  /** Choose the engine that serves. A store id must name an installed build. */
  use(choice: EngineInUse): void {
    if (choice.kind === "store" && this.read(choice.id) === undefined) {
      throw new Error(`no engine "${choice.id}" is installed in ${this.options.directory}`);
    }
    mkdirSync(this.options.directory, { recursive: true });
    const record = choice.kind === "store" ? { kind: "store", id: choice.id } : { kind: "external", path: choice.path };
    writeFileSync(path.join(this.options.directory, IN_USE), `${JSON.stringify(record, null, 2)}\n`);
  }

  clearUse(): void {
    rmSync(path.join(this.options.directory, IN_USE), { force: true });
  }

  /** Delete an installed build; if it was the one in use, nothing is in use afterwards. */
  remove(id: string): void {
    const dir = this.folderPath(id);
    const current = this.inUse();
    rmSync(dir, { recursive: true, force: true });
    if (current?.kind === "store" && current.id === id) this.clearUse();
    log.debug("engine removed", { id });
  }

  /** How the model at `modelPath` was last chosen to be served, or undefined when it never was. */
  async profileOf(modelPath: string): Promise<ServeProfile | undefined> {
    return (await this.readProfiles())[profileKey(modelPath)];
  }

  /** Every remembered profile, by model path (normalised: resolved, and lower-cased on Windows). */
  async profiles(): Promise<Record<string, ServeProfile>> {
    return this.readProfiles();
  }

  /**
   * Remember how the model at `modelPath` is served; an empty profile (nothing set) forgets it. The file
   * is written whole to a temporary name and renamed over the old one, so a crash mid-write leaves the
   * old file, never half of a new one.
   */
  rememberProfile(modelPath: string, profile: ServeProfile): Promise<void> {
    const write = this.profileWrites.then(async () => {
      const all = await this.readProfiles();
      const key = profileKey(modelPath);
      const clean = JSON.parse(JSON.stringify(profile ?? {})) as ServeProfile;
      if (Object.keys(clean).length === 0) delete all[key];
      else all[key] = clean;
      await mkdir(this.options.directory, { recursive: true });
      const file = path.join(this.options.directory, PROFILES);
      const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(temp, `${JSON.stringify(all, null, 2)}
`);
      try {
        await renameWithRetry(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    });
    this.profileWrites = write.catch(() => undefined);
    return write;
  }

  private async readProfiles(): Promise<Record<string, ServeProfile>> {
    let text: string;
    try {
      text = await readFile(path.join(this.options.directory, PROFILES), "utf8");
    } catch {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      log.warn("profiles.json is not JSON; reading it as empty", { error: String(error) });
      return {};
    }
    const out: Record<string, ServeProfile> = {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) out[profileKey(key)] = value as ServeProfile;
    }
    return out;
  }

  /**
   * Download, verify and unpack a build, and return it installed.
   *
   * Concurrent calls for one build COALESCE: two clicks on Install must not download 670 MB twice into
   * the same `.partial`, where the second writer would corrupt the first. An already-installed build is
   * returned as it is.
   */
  install(build: EngineBuild, signal?: AbortSignal): Promise<InstalledEngine> {
    const existing = this.inFlight.get(build.id);
    if (existing !== undefined) return existing;
    const run = this.installNow(build, signal).finally(() => this.inFlight.delete(build.id));
    this.inFlight.set(build.id, run);
    return run;
  }

  private async installNow(build: EngineBuild, signal?: AbortSignal): Promise<InstalledEngine> {
    const folder = folderNameFor(build);
    const already = this.read(folder);
    if (already !== undefined) return already;
    if (build.assets.length === 0) throw new Error(`build ${build.id} lists no files to download`);

    const root = this.options.directory;
    const downloads = path.join(root, DOWNLOADS);
    const staging = path.join(root, `.staging-${folder}`);
    const target = path.join(root, folder);
    mkdirSync(downloads, { recursive: true });

    // Every archive first: a failure on the second must not leave a half-unpacked first behind.
    const archives: string[] = [];
    for (const asset of build.assets) {
      signal?.throwIfAborted();
      archives.push(await this.download(build, asset, downloads, signal));
    }

    // A staging folder left by an earlier, interrupted attempt is not trusted: start it clean.
    rmSync(staging, { recursive: true, force: true });
    const extract = this.options.extract ?? tarExtract;
    let server: string | undefined;
    for (const [index, asset] of build.assets.entries()) {
      signal?.throwIfAborted();
      // Companions (Windows' CUDA runtime zip) go BESIDE the binaries: the loader looks for a DLL next to
      // the executable, and a tarball with a top folder would otherwise leave them one level away.
      const into = server !== undefined ? path.dirname(server) : staging;
      this.progress(build, asset, "extract", 0, asset.size);
      await extract(archives[index]!, into, signal);
      this.progress(build, asset, "extract", asset.size, asset.size);
      server ??= findServer(staging);
    }
    if (server === undefined) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error(`build ${build.id} unpacked without a llama-server in it (looked ${SERVER_SEARCH_DEPTH} folders deep)`);
    }
    if (process.platform !== "win32") chmodSync(server, 0o755);

    const record: EngineRecord = {
      build,
      server: path.relative(staging, server).split(path.sep).join("/"),
      installedAt: new Date().toISOString(),
    };
    // The record goes in BEFORE the rename, so the folder becomes an install in one atomic step.
    writeFileSync(path.join(staging, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    signal?.throwIfAborted();
    // A folder by the target name without a record is the leftover of something interrupted (this store
    // never makes one, but a person might): it is not an install, and it would block the rename.
    rmSync(target, { recursive: true, force: true });
    await renameWithRetry(staging, target);
    for (const archive of archives) rmSync(archive, { force: true });

    const engine = this.read(folder)!;
    log.debug("engine installed", { id: folder, build: build.id });
    if (this.inUse() === undefined) this.use({ kind: "store", id: folder });
    this.prune(engine);
    return engine;
  }

  /**
   * Fetch one asset to `<downloads>/<name>`, resuming a `.partial` an earlier attempt left. Returns the
   * finished file. The un-suffixed name only ever holds a file that passed its checksum (or, with none
   * published, its declared size), so a corrupt download is never mistaken for a finished one.
   */
  private async download(build: EngineBuild, asset: EngineAsset, downloads: string, signal?: AbortSignal): Promise<string> {
    const dest = path.join(downloads, safeName(asset.name));
    if (existsSync(dest) && (asset.size <= 0 || statSync(dest).size === asset.size)) return dest;
    const partial = `${dest}.partial`;
    let have = existsSync(partial) ? statSync(partial).size : 0;
    if (asset.size > 0 && have > asset.size) {
      rmSync(partial, { force: true });
      have = 0;
    }

    // A partial already as long as the asset needs no request at all; asking for `bytes=<size>-` would
    // only earn a 416.
    if (!(asset.size > 0 && have === asset.size)) await this.fetchInto(build, asset, partial, have, signal);

    const size = statSync(partial).size;
    if (asset.size > 0 && size !== asset.size) {
      // Short: the connection ended early. Keep it, so the next attempt resumes from here.
      throw new Error(`downloading ${asset.name} stopped at ${size} of ${asset.size} bytes; trying again continues from there`);
    }
    if (asset.sha256 !== undefined) {
      const actual = await this.hash(build, asset, partial, signal);
      if (actual !== asset.sha256.toLowerCase()) {
        rmSync(partial, { force: true });
        throw new Error(`${asset.name} is not the file its release published (sha256 ${actual}, expected ${asset.sha256}); it was deleted`);
      }
    }
    renameSync(partial, dest);
    return dest;
  }

  private async fetchInto(build: EngineBuild, asset: EngineAsset, partial: string, have: number, signal?: AbortSignal): Promise<void> {
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const headers: Record<string, string> = {};
    if (have > 0) headers["range"] = `bytes=${have}-`;
    let res = await fetchImpl(asset.url, { headers, ...(signal !== undefined ? { signal } : {}) });
    if (res.status === 416 && have > 0) {
      // The server will not continue this partial (the asset changed under the same name, say): start over.
      void res.body?.cancel();
      rmSync(partial, { force: true });
      have = 0;
      res = await fetchImpl(asset.url, signal !== undefined ? { signal } : {});
    }
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`downloading ${asset.name} from ${asset.url} returned HTTP ${res.status}`);
    }
    // A server that ignores `Range` answers 200 with the WHOLE file; appending it to what is here would
    // make a file the right size for nothing.
    const resuming = have > 0 && res.status === 206;
    if (have > 0 && !resuming) log.debug("server ignored the range request; restarting the download", { asset: asset.name });
    const body = res.body;
    if (body === null) throw new Error(`downloading ${asset.name} returned no body`);

    let received = resuming ? have : 0;
    const total = asset.size > 0 ? asset.size : undefined;
    const handle = openSync(partial, resuming ? "a" : "w");
    try {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        writeSync(handle, chunk);
        received += chunk.byteLength;
        this.progress(build, asset, "download", received, total);
      }
    } finally {
      closeSync(handle);
    }
  }

  private async hash(build: EngineBuild, asset: EngineAsset, file: string, signal?: AbortSignal): Promise<string> {
    const hash = createHash("sha256");
    let done = 0;
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(file, signal !== undefined ? { signal } : {});
      stream.on("data", (chunk) => {
        hash.update(chunk);
        done += chunk.length;
        this.progress(build, asset, "verify", done, asset.size > 0 ? asset.size : undefined);
      });
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
    return hash.digest("hex");
  }

  /**
   * Keep the store small: per publisher and accelerator, the newest install and whatever is in use stay;
   * older ones go. A build that cannot be deleted now (a server still running from it holds its files on
   * Windows) is left for the next install to try again.
   */
  private prune(newest: InstalledEngine): void {
    const current = this.inUse();
    for (const engine of this.installed()) {
      if (engine.id === newest.id) continue;
      if (engine.build.source !== newest.build.source || engine.build.backend !== newest.build.backend) continue;
      if (current?.kind === "store" && current.id === engine.id) continue;
      try {
        rmSync(engine.dir, { recursive: true, force: true });
        log.debug("older engine pruned", { id: engine.id, keeping: newest.id });
      } catch (error) {
        log.warn("could not remove an older engine; leaving it", { id: engine.id, error: String(error) });
      }
    }
  }

  private read(id: string): InstalledEngine | undefined {
    let dir: string;
    try {
      dir = this.folderPath(id);
    } catch {
      return undefined;
    }
    const file = path.join(dir, RECORD);
    if (!existsSync(file)) return undefined;
    try {
      const record = JSON.parse(readFileSync(file, "utf8")) as EngineRecord;
      if (typeof record.server !== "string" || typeof record.build?.id !== "string") return undefined;
      return { id, build: record.build, dir, server: path.join(dir, record.server), installedAt: record.installedAt ?? "" };
    } catch {
      return undefined;
    }
  }

  /** An id is a folder name directly under the store, never a path that leaves it. */
  private folderPath(id: string): string {
    if (id.length === 0 || id.startsWith(".") || /[\\/:]/.test(id)) throw new Error(`"${id}" is not an engine id`);
    return path.join(this.options.directory, id);
  }

  private progress(build: EngineBuild, asset: EngineAsset, phase: EngineProgress["phase"], receivedBytes: number, totalBytes: number | undefined): void {
    this.options.onProgress?.({
      buildId: build.id,
      asset: asset.name,
      phase,
      receivedBytes,
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    });
  }
}

/** A model path as profiles.json keys it: resolved, and on Windows (whose paths ignore case) lower-cased. */
export function profileKey(modelPath: string): string {
  const resolved = path.resolve(modelPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** `${source}-${tag}-${os}-${arch}-${flavor}`, with anything a filesystem might object to made a dash. */
export function folderNameFor(build: EngineBuild): string {
  return safeName(`${build.source}-${build.tag}-${build.os}-${build.arch}-${build.flavor}`);
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
}

/** The shallowest `llama-server` under a folder, at most {@link SERVER_SEARCH_DEPTH} folders down. */
function findServer(root: string): string | undefined {
  let level = [root];
  for (let depth = 0; depth <= SERVER_SEARCH_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) next.push(path.join(dir, entry.name));
        else if (SERVER_NAMES.has(entry.name.toLowerCase())) return path.join(dir, entry.name);
      }
    }
    level = next;
  }
  return undefined;
}

/**
 * Rename a folder, retrying briefly. On Windows a virus scanner opens freshly unpacked executables for a
 * moment, and a rename during that moment fails with EPERM/EBUSY although nothing is wrong.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}
