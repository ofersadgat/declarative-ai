/**
 * The SPEECH ENGINE STORE — the speech servers this app downloaded, each in a folder of its own, and
 * which engine serves each kind. Like the llama.cpp store (store.ts), it picks no directory.
 *
 *   <directory>/
 *     speech.json                              which engine serves each kind: { inUse: { whisper?, audiocpp? } }
 *     whisper-ggml-org-b5907-windows-x64-cpu/  one build, unpacked as published
 *       engine.json                            { build, server, installedAt } — what makes it installed
 *     audiocpp-unsloth-v0.9.8-…-windows-x64-cuda13/
 *     .downloads/<asset>[.partial]             downloads under way (resumed)
 *     .staging-<folder>/                       a build being unpacked
 *     links/ run/ home/                        speechRouteFor's: model links, server configs, audio.cpp's home
 *
 * A folder is installed exactly when it holds `engine.json`, written into the staging folder last and
 * renamed into place in one step, so an interrupted install leaves nothing `installed()` reports.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import { fetchAsset, findProgram, renameWithRetry, safeFileName } from "./assets.js";
import { tarExtract } from "./store.js";
import type { EngineAsset, EngineProgress } from "./types.js";
import type { InstalledSpeechEngine, SpeechEngineBuild, SpeechEngineKind } from "./speechTypes.js";

const log = createLogger("engine.engines.speechStore");

export interface SpeechEngineStoreOptions {
  /** Where builds live (`~/.inklings/engines/speech`). REQUIRED: the caller owns the filesystem. */
  directory: string;
  fetch?: typeof globalThis.fetch;
  onProgress?: (progress: EngineProgress) => void;
  /** Unpacks one archive into a folder. Defaults to the system's tar (store.ts's {@link tarExtract}). */
  extract?: (archive: string, into: string, signal?: AbortSignal) => Promise<void>;
}

/** Which engine serves a kind: one of the store's builds, or a server found elsewhere, by path. */
export type SpeechEngineInUse = { kind: "store"; id: string } | { kind: "external"; path: string };

interface EngineRecord {
  build: SpeechEngineBuild;
  server: string;
  installedAt: string;
}

const RECORD = "engine.json";
const STATE = "speech.json";
const DOWNLOADS = ".downloads";

/** The server program each kind runs. */
export const SPEECH_SERVER_NAMES: Readonly<Record<SpeechEngineKind, readonly string[]>> = Object.freeze({
  whisper: ["whisper-server.exe", "whisper-server"],
  audiocpp: ["audiocpp_server.exe", "audiocpp_server"],
});

/** `${kind}-${source}-${tag}-${os}-${arch}-${flavor}`, filesystem-safe. */
export function speechFolderNameFor(build: SpeechEngineBuild): string {
  const source = build.id.split(":")[1] ?? "x";
  return safeFileName(`${build.kind}-${source}-${build.tag}-${build.os}-${build.arch}-${build.flavor}`);
}

export class SpeechEngineStore {
  private readonly inFlight = new Map<string, Promise<InstalledSpeechEngine>>();

  constructor(private readonly options: SpeechEngineStoreOptions) {}

  get directory(): string {
    return this.options.directory;
  }

  /** Every build installed here, newest first. */
  installed(): InstalledSpeechEngine[] {
    const dir = this.options.directory;
    if (!existsSync(dir)) return [];
    const found: InstalledSpeechEngine[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const engine = this.read(entry.name);
      if (engine !== undefined) found.push(engine);
    }
    return found.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
  }

  /** Which engine serves `kind`; a store id no longer installed is no choice. */
  inUse(kind: SpeechEngineKind): SpeechEngineInUse | undefined {
    const choice = this.readState().inUse[kind];
    if (choice === undefined) return undefined;
    if (choice.kind === "store") {
      const engine = this.read(choice.id);
      return engine !== undefined && engine.build.kind === kind ? choice : undefined;
    }
    return choice;
  }

  /** Choose the engine that serves `kind`. A store id must name an installed build of that kind. */
  use(kind: SpeechEngineKind, choice: SpeechEngineInUse): void {
    if (choice.kind === "store") {
      const engine = this.read(choice.id);
      if (engine === undefined) throw new Error(`no speech engine "${choice.id}" is installed in ${this.options.directory}`);
      if (engine.build.kind !== kind) throw new Error(`"${choice.id}" is a ${engine.build.kind} engine, not ${kind}`);
    } else if (typeof choice.path !== "string" || choice.path.length === 0) {
      throw new Error("an external speech engine needs a path");
    }
    const state = this.readState();
    state.inUse[kind] = choice.kind === "store" ? { kind: "store", id: choice.id } : { kind: "external", path: choice.path };
    this.writeState(state);
  }

  clearUse(kind: SpeechEngineKind): void {
    const state = this.readState();
    if (state.inUse[kind] === undefined) return;
    delete state.inUse[kind];
    this.writeState(state);
  }

  /** Delete an installed build; if it was in use, nothing of its kind is in use afterwards. */
  remove(id: string): void {
    const engine = this.read(id);
    const dir = this.folderPath(id);
    rmSync(dir, { recursive: true, force: true });
    if (engine !== undefined) {
      const current = this.readState().inUse[engine.build.kind];
      if (current?.kind === "store" && current.id === id) this.clearUse(engine.build.kind);
    }
    log.debug("speech engine removed", { id });
  }

  /**
   * Download, verify and unpack a build, and return it installed. Concurrent calls for one build
   * coalesce; an installed build is returned as it is. The first install of a kind becomes the one in use.
   */
  install(build: SpeechEngineBuild, signal?: AbortSignal): Promise<InstalledSpeechEngine> {
    const existing = this.inFlight.get(build.id);
    if (existing !== undefined) return existing;
    const run = this.installNow(build, signal).finally(() => this.inFlight.delete(build.id));
    this.inFlight.set(build.id, run);
    return run;
  }

  private async installNow(build: SpeechEngineBuild, signal?: AbortSignal): Promise<InstalledSpeechEngine> {
    const folder = speechFolderNameFor(build);
    const already = this.read(folder);
    if (already !== undefined) return already;
    if (build.assets.length === 0) throw new Error(`build ${build.id} lists no files to download`);
    // Nothing is installed that a checksum does not vouch for, except whisper.cpp's older releases
    // (GitHub's digests began in 2025); audio.cpp's are always indexed.
    if (build.kind === "audiocpp" && build.assets.some((a) => a.sha256 === undefined)) {
      throw new Error(`build ${build.id} has a file its release's sha256 index does not cover; it is not installed`);
    }

    const root = this.options.directory;
    const downloads = path.join(root, DOWNLOADS);
    const staging = path.join(root, `.staging-${folder}`);
    const target = path.join(root, folder);
    mkdirSync(downloads, { recursive: true });

    const archives: string[] = [];
    for (const asset of build.assets) {
      signal?.throwIfAborted();
      archives.push(
        await fetchAsset({
          asset,
          dir: downloads,
          ...(this.options.fetch !== undefined ? { fetch: this.options.fetch } : {}),
          ...(signal !== undefined ? { signal } : {}),
          onProgress: (p) => this.progress(build, asset, p.phase, p.receivedBytes, p.totalBytes),
        }),
      );
    }

    rmSync(staging, { recursive: true, force: true });
    const extract = this.options.extract ?? tarExtract;
    const names = SPEECH_SERVER_NAMES[build.kind];
    let server: string | undefined;
    for (const [index, asset] of build.assets.entries()) {
      signal?.throwIfAborted();
      // Companions (audio.cpp's CUDA runtime) go BESIDE the server: Windows looks for a DLL next to the executable.
      const into = server !== undefined ? path.dirname(server) : staging;
      this.progress(build, asset, "extract", 0, asset.size);
      await extract(archives[index]!, into, signal);
      this.progress(build, asset, "extract", asset.size, asset.size);
      server ??= findProgram(staging, names);
    }
    if (server === undefined) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error(`build ${build.id} unpacked without ${names[names.length - 1]} in it`);
    }
    if (process.platform !== "win32") chmodSync(server, 0o755);

    const record: EngineRecord = { build, server: path.relative(staging, server).split(path.sep).join("/"), installedAt: new Date().toISOString() };
    writeFileSync(path.join(staging, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    signal?.throwIfAborted();
    rmSync(target, { recursive: true, force: true });
    await renameWithRetry(staging, target);
    for (const archive of archives) rmSync(archive, { force: true });

    const engine = this.read(folder)!;
    log.debug("speech engine installed", { id: folder, build: build.id });
    if (this.inUse(build.kind) === undefined) this.use(build.kind, { kind: "store", id: folder });
    this.prune(engine);
    return engine;
  }

  /** Per kind and accelerator, the newest install and whatever is in use stay; older ones go. */
  private prune(newest: InstalledSpeechEngine): void {
    const current = this.readState().inUse[newest.build.kind];
    for (const engine of this.installed()) {
      if (engine.id === newest.id) continue;
      if (engine.build.kind !== newest.build.kind || engine.build.backend !== newest.build.backend) continue;
      if (current?.kind === "store" && current.id === engine.id) continue;
      try {
        rmSync(engine.dir, { recursive: true, force: true });
      } catch (error) {
        log.warn("could not remove an older speech engine; leaving it", { id: engine.id, error: String(error) });
      }
    }
  }

  private read(id: string): InstalledSpeechEngine | undefined {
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
      if (typeof record.server !== "string" || typeof record.build?.id !== "string" || (record.build.kind !== "whisper" && record.build.kind !== "audiocpp")) return undefined;
      return { id, build: record.build, dir, server: path.join(dir, record.server), installedAt: record.installedAt ?? "" };
    } catch {
      return undefined;
    }
  }

  private folderPath(id: string): string {
    if (id.length === 0 || id.startsWith(".") || /[\\/:]/.test(id)) throw new Error(`"${id}" is not a speech engine id`);
    return path.join(this.options.directory, id);
  }

  private readState(): { inUse: Partial<Record<SpeechEngineKind, SpeechEngineInUse>> } {
    const file = path.join(this.options.directory, STATE);
    const empty = { inUse: {} };
    if (!existsSync(file)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { inUse?: Record<string, unknown> };
      const inUse: Partial<Record<SpeechEngineKind, SpeechEngineInUse>> = {};
      for (const kind of ["whisper", "audiocpp"] as SpeechEngineKind[]) {
        const c = parsed?.inUse?.[kind] as Record<string, unknown> | undefined;
        if (c?.["kind"] === "store" && typeof c["id"] === "string") inUse[kind] = { kind: "store", id: c["id"] };
        else if (c?.["kind"] === "external" && typeof c["path"] === "string") inUse[kind] = { kind: "external", path: c["path"] };
      }
      return { inUse };
    } catch {
      return empty;
    }
  }

  private writeState(state: { inUse: Partial<Record<SpeechEngineKind, SpeechEngineInUse>> }): void {
    mkdirSync(this.options.directory, { recursive: true });
    writeFileSync(path.join(this.options.directory, STATE), `${JSON.stringify(state, null, 2)}\n`);
  }

  private progress(build: SpeechEngineBuild, asset: EngineAsset, phase: EngineProgress["phase"], receivedBytes: number, totalBytes: number | undefined): void {
    this.options.onProgress?.({ buildId: build.id, asset: asset.name, phase, receivedBytes, ...(totalBytes !== undefined ? { totalBytes } : {}) });
  }
}
