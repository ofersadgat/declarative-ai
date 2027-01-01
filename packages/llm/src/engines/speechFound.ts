/**
 * FOUND SPEECH ENGINES — the `whisper-server`s and `audiocpp_server`s already on this machine, whoever
 * put them there, and whether each runs: this app's own store, Unsloth Studio's installs
 * (`~/.unsloth/audio.cpp`, `~/.unsloth/whisper.cpp/build/bin`), the PATH, Homebrew's.
 *
 * As with llama.cpp (found.ts), being there is not running: audio.cpp's CUDA bundles carry no CUDA
 * runtime, and Studio starts its own with its Python's `torch/lib` ahead of the PATH. Without it the
 * CUDA backend does not load and the server runs on the processor, so each audio.cpp is asked
 * `--list-devices --json` with those folders, and a CUDA build listing no CUDA device says so.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import { nodeEngineRunner } from "./hardware.js";
import { pathEnv } from "../localServer.js";
import { libraryFolders } from "./found.js";
import { AUDIOCPP_CUDA_LIBRARIES } from "./speechBuilds.js";
import { SpeechEngineStore } from "./speechStore.js";
import type { EngineBackend, EngineOs, EngineRunner } from "./types.js";
import type { FoundSpeechEngine, SpeechEngineKind } from "./speechTypes.js";

const log = createLogger("engine.engines.speechFound");

export interface FindSpeechEnginesOptions {
  home: string;
  env: Record<string, string | undefined>;
  /** The app's speech store: its installs are reported first. */
  directory?: string;
  /** Runs `--version` / `--help` / `--list-devices`. Defaults to `execFile`. */
  run?: EngineRunner;
  platform?: NodeJS.Platform;
}

const PROBE_TIMEOUT_MS = 20_000;
const DLL_NOT_FOUND = new Set([3221225781, -1073741515]);
const ESPEAK_DATA = ["espeak-ng-data.bin", "espeak-ng-data.gguf", "espeak-ng-data"];

/** eSpeak-ng's data is beside the server: Kokoro, Piper and KittenTTS can speak. */
export function hasEspeakData(server: string): boolean {
  const dir = path.dirname(server);
  return ESPEAK_DATA.some((name) => existsSync(path.join(dir, name)));
}

interface Candidate {
  kind: SpeechEngineKind;
  path: string;
  origin: FoundSpeechEngine["origin"];
  id?: string;
  version?: string;
  backend?: EngineBackend;
  pathDirs?: string[];
  detail?: string;
}

export interface SpeechEngineProbe {
  runs: boolean;
  version?: string;
  backend?: EngineBackend;
  /** audio.cpp: the backends of the devices it lists (`cuda`, `vulkan`, `cpu`). */
  devices?: string[];
  detail?: string;
}

const BACKEND_RANK: EngineBackend[] = ["cuda", "rocm", "vulkan", "metal", "cpu"];
function backendWord(word: string): EngineBackend | undefined {
  const w = word.trim().toLowerCase();
  if (w === "hip" || w === "rocm") return "rocm";
  return (BACKEND_RANK as string[]).includes(w) ? (w as EngineBackend) : undefined;
}

/**
 * Ask a speech server what it is. audio.cpp: `--version` (its first line, and `backends: cpu,cuda`), then
 * `--list-devices --json`. whisper-server has no `--version`: `--help` answering is that it runs. Never throws.
 */
export async function probeSpeechEngine(kind: SpeechEngineKind, file: string, options: { run?: EngineRunner; pathDirs?: string[] } = {}): Promise<SpeechEngineProbe> {
  const run = options.run ?? nodeEngineRunner;
  const env = options.pathDirs !== undefined && options.pathDirs.length > 0 ? pathEnv(options.pathDirs) : undefined;
  const ask = (args: string[]) => run(file, args, { timeoutMs: PROBE_TIMEOUT_MS, ...(env !== undefined ? { env } : {}) });
  let answer: Awaited<ReturnType<EngineRunner>>;
  try {
    answer = await ask(kind === "audiocpp" ? ["--version"] : ["--help"]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { runs: false, detail: code === "ENOENT" ? "it is not there any more" : `it could not be started: ${String(error)}` };
  }
  if (answer.code !== null && DLL_NOT_FOUND.has(answer.code)) return { runs: false, detail: "it does not start: a library it needs (a DLL) is missing" };
  const text = `${answer.stdout}\n${answer.stderr}`;
  if (kind === "whisper") {
    if (answer.code === 0 || /usage:/i.test(text)) return { runs: true };
    const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
    return { runs: false, detail: `it exited ${answer.code ?? "without a code"} when asked --help${line !== undefined ? `: ${line}` : ""}` };
  }
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => /^audio\.cpp\b/i.test(l));
  if (answer.code !== 0 && first === undefined) {
    const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
    return { runs: false, detail: `it exited ${answer.code ?? "without a code"} when asked its version${line !== undefined ? `: ${line}` : ""}` };
  }
  const probe: SpeechEngineProbe = { runs: true, ...(first !== undefined ? { version: first } : {}) };
  const backends = /^\s*backends:\s*(.+)$/im.exec(text)?.[1]?.split(",").map(backendWord).filter((b): b is EngineBackend => b !== undefined) ?? [];
  const best = BACKEND_RANK.find((b) => backends.includes(b));
  if (best !== undefined) probe.backend = best;
  try {
    const listed = await ask(["--list-devices", "--json"]);
    const json = /\{[\s\S]*\}/.exec(listed.stdout)?.[0];
    if (json !== undefined) {
      const devices = ((JSON.parse(json) as { devices?: { backend?: string }[] }).devices ?? []).map((d) => String(d.backend ?? "").toLowerCase()).filter((b) => b.length > 0);
      probe.devices = devices;
      if (probe.backend !== undefined && probe.backend !== "cpu" && !devices.some((d) => backendWord(d) === probe.backend)) {
        probe.detail =
          probe.backend === "cuda"
            ? "a CUDA build that lists no CUDA device: its CUDA runtime libraries were not found, so it runs on the processor"
            : `a ${probe.backend} build that lists no ${probe.backend} device, so it runs on the processor`;
      }
    }
  } catch (error) {
    log.debug("--list-devices failed", { file, error: String(error) });
  }
  return probe;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function envValue(env: Record<string, string | undefined>, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key !== undefined ? env[key] : undefined;
}

function identity(file: string, windows: boolean): string {
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    real = path.resolve(file);
  }
  return windows ? real.toLowerCase() : real;
}

const osOf = (platform: NodeJS.Platform): EngineOs => (platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux");

/** Studio's folders for a CUDA line's libraries, when the folder of `server` does not have them itself. */
function cudaDirsFor(server: string, line: string, home: string, platform: NodeJS.Platform): { dirs?: string[]; detail?: string } {
  const libs = AUDIOCPP_CUDA_LIBRARIES[line]?.[osOf(platform)];
  if (libs === undefined) return {};
  const beside = path.dirname(server);
  if (libs.every((lib) => existsSync(path.join(beside, lib)))) return {};
  const dirs = libraryFolders(home, platform, libs);
  if (dirs !== undefined) return { dirs };
  return { detail: `its CUDA ${line} runtime (${libs.join(", ")}) is neither beside it nor in Unsloth Studio's Python, so it runs on the processor` };
}

/** The CUDA line an audio.cpp install was built for, from what is written beside it. */
function audioCppLine(dir: string, flavor?: string): string | undefined {
  const fromFlavor = /^cuda(\d+)/.exec(flavor ?? "")?.[1];
  if (fromFlavor !== undefined) return fromFlavor;
  try {
    const info = JSON.parse(readFileSync(path.join(dir, "UNSLOTH_AUDIO_CPP_PREBUILT_INFO.json"), "utf8")) as Record<string, unknown>;
    const asset = typeof info["asset"] === "string" ? info["asset"] : "";
    const m = /-cuda(\d+)\.(?:zip|tar\.gz)$/.exec(asset);
    if (m !== null) return m[1];
  } catch {
    // no record
  }
  try {
    const m = /^runtime line:\s*cuda(\d+)/im.exec(readFileSync(path.join(dir, "BUILD_INFO.txt"), "utf8"));
    if (m !== null) return m[1];
  } catch {
    // no build info
  }
  return undefined;
}

/**
 * Every speech server on this machine: the store's, Unsloth Studio's, the PATH's, Homebrew's — each once,
 * each asked whether it runs. Never throws.
 */
export async function findSpeechEngines(options: FindSpeechEnginesOptions): Promise<FoundSpeechEngine[]> {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const home = options.home;
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (c: Candidate): void => {
    const key = identity(c.path, windows);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  if (options.directory !== undefined) {
    try {
      for (const engine of new SpeechEngineStore({ directory: options.directory }).installed()) {
        const c: Candidate = { kind: engine.build.kind, path: engine.server, origin: "store", id: engine.id, version: `${engine.build.kind === "whisper" ? "whisper.cpp" : "audio.cpp"} ${engine.build.tag}`, backend: engine.build.backend };
        if (engine.build.kind === "audiocpp" && engine.build.backend === "cuda") {
          const line = audioCppLine(engine.dir, engine.build.flavor);
          if (line !== undefined) {
            const cuda = cudaDirsFor(engine.server, line, home, platform);
            if (cuda.dirs !== undefined) c.pathDirs = cuda.dirs;
            if (cuda.detail !== undefined) c.detail = cuda.detail;
          }
        }
        add(c);
      }
    } catch (error) {
      log.debug("reading the speech store failed", { error: String(error) });
    }
  }

  // Unsloth Studio's audio.cpp, as Studio installed it.
  try {
    const root = path.join(home, ".unsloth", "audio.cpp");
    const server = path.join(root, windows ? "audiocpp_server.exe" : "audiocpp_server");
    if (isFile(server)) {
      const c: Candidate = { kind: "audiocpp", path: server, origin: "unsloth" };
      try {
        const info = JSON.parse(readFileSync(path.join(root, "UNSLOTH_AUDIO_CPP_PREBUILT_INFO.json"), "utf8")) as Record<string, unknown>;
        const b = typeof info["backend"] === "string" ? backendWord(info["backend"]) : undefined;
        if (b !== undefined) c.backend = b;
        if (typeof info["release_tag"] === "string") c.version = `audio.cpp ${info["release_tag"]}`;
      } catch {
        // no record: the probe says what it is
      }
      const line = audioCppLine(root);
      if (line !== undefined && (c.backend === undefined || c.backend === "cuda")) {
        const cuda = cudaDirsFor(server, line, home, platform);
        if (cuda.dirs !== undefined) c.pathDirs = cuda.dirs;
        if (cuda.detail !== undefined) c.detail = cuda.detail;
      }
      add(c);
    }
  } catch (error) {
    log.debug("reading Unsloth Studio's audio.cpp failed", { error: String(error) });
  }

  // Unsloth Studio's whisper.cpp: built against its llama.cpp's ggml, whose libraries (and CUDA runtime) it loads.
  try {
    const bin = path.join(home, ".unsloth", "whisper.cpp", "build", "bin");
    const names = windows ? [path.join(bin, "Release", "whisper-server.exe"), path.join(bin, "whisper-server.exe")] : [path.join(bin, "whisper-server")];
    const server = names.find(isFile);
    if (server !== undefined) {
      const dirs: string[] = [];
      const llamaBin = path.join(home, ".unsloth", "llama.cpp", "build", "bin");
      for (const d of windows ? [path.join(llamaBin, "Release"), llamaBin] : [llamaBin]) if (existsSync(d)) dirs.push(d);
      const torch = libraryFolders(home, platform, AUDIOCPP_CUDA_LIBRARIES["13"]?.[osOf(platform)]?.slice(0, 3) ?? []);
      if (torch !== undefined) dirs.push(...torch);
      add({ kind: "whisper", path: server, origin: "unsloth", ...(dirs.length > 0 ? { pathDirs: dirs } : {}) });
    }
  } catch (error) {
    log.debug("reading Unsloth Studio's whisper.cpp failed", { error: String(error) });
  }

  // The PATH, then Homebrew's usual places.
  const brewPrefix = envValue(options.env, "HOMEBREW_PREFIX", windows);
  const isBrew = (file: string) => file.includes("/Cellar/") || file.startsWith("/opt/homebrew/") || file.startsWith("/home/linuxbrew/") || (brewPrefix !== undefined && file.startsWith(`${brewPrefix}/`));
  const pathValue = envValue(options.env, "PATH", windows) ?? "";
  for (const kind of ["whisper", "audiocpp"] as SpeechEngineKind[]) {
    const base = kind === "whisper" ? "whisper-server" : "audiocpp_server";
    const names = windows ? [`${base}.exe`] : [base];
    for (const dir of pathValue.split(windows ? ";" : ":")) {
      const trimmed = dir.trim().replace(/^"(.*)"$/, "$1");
      if (trimmed.length === 0) continue;
      for (const name of names) {
        const file = path.join(trimmed, name);
        if (isFile(file)) add({ kind, path: file, origin: !windows && isBrew(identity(file, false)) ? "homebrew" : "path" });
      }
    }
    if (platform === "darwin") {
      for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
        const file = path.join(dir, base);
        if (isFile(file)) add({ kind, path: file, origin: "homebrew" });
      }
    }
    try {
      const chosen = options.directory === undefined ? undefined : new SpeechEngineStore({ directory: options.directory }).inUse(kind);
      if (chosen?.kind === "external" && isFile(chosen.path)) add({ kind, path: chosen.path, origin: "named" });
    } catch (error) {
      log.debug("reading the speech engine in use failed", { error: String(error) });
    }
  }

  return Promise.all(
    candidates.map(async (c): Promise<FoundSpeechEngine> => {
      const probe = await probeSpeechEngine(c.kind, c.path, {
        ...(options.run !== undefined ? { run: options.run } : {}),
        ...(c.pathDirs !== undefined ? { pathDirs: c.pathDirs } : {}),
      }).catch((error: unknown): SpeechEngineProbe => ({ runs: false, detail: String(error) }));
      let backend = c.backend ?? probe.backend;
      if (backend === undefined && c.kind === "whisper") backend = existsSync(path.join(path.dirname(c.path), windows ? "ggml-cuda.dll" : "libggml-cuda.so")) ? "cuda" : "cpu";
      const version = c.version ?? probe.version;
      const detail = probe.runs ? (c.detail ?? probe.detail) : (probe.detail ?? c.detail);
      return {
        kind: c.kind,
        path: c.path,
        origin: c.origin,
        runs: probe.runs,
        ...(version !== undefined ? { version } : {}),
        ...(backend !== undefined ? { backend } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(c.pathDirs !== undefined ? { pathDirs: c.pathDirs } : {}),
        ...(c.kind === "audiocpp" ? { espeak: hasEspeakData(c.path) } : {}),
        ...(c.id !== undefined ? { id: c.id } : {}),
      };
    }),
  );
}
