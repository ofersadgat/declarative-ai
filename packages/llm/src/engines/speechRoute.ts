/**
 * HOW A SPEECH MODEL IS SERVED — the route a settings file keeps as `speech.<name>`: the server to start, with what, and where to call it.
 *
 *  - **whisper-server** gets the model file, a port on 127.0.0.1, and a secret `--request-path`
 *    (32 hex digits): it has no authentication, so only a caller that knows the path reaches it, and
 *    its `/load` (which loads any file it is named) with it.
 *  - **audiocpp_server** gets a config file (`--config`), which the router writes before each start, with
 *    a model id the router makes up for that start and checks `/v1/models` for. audio.cpp on Windows cannot
 *    open a path over 259 characters and picks a loader by the file's extension after resolving links, so
 *    the model's files are hard-linked (copied where a hard link cannot be made) by their real names into
 *    a short folder of the store's (`<directory>/links/<entry>/`), as Unsloth Studio does. It is started in
 *    a short folder of the store's that is also its home, where eSpeak-ng unpacks its data.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { speechEntryFolder, speechEntryPath } from "./speechModels.js";
import type { CachedSpeechModel, FoundSpeechEngine, SpeechRoute, SpeechTask } from "./speechTypes.js";

/** Windows' audiocpp_server cannot open a longer model path, even with the long-path prefix. */
const WINDOWS_MAX_MODEL_PATH = 259;
/** eSpeak-ng's data path buffer is 160 bytes on POSIX, 230 on Windows, and audio.cpp adds ~65. */
const MAX_HOME_LENGTH = process.platform === "win32" ? 150 : 85;
const READY_TIMEOUT_MS = 120_000;
const GPU_HOST_THREADS = 8;
const CPU_MAX_THREADS = 16;

export interface SpeechRouteOptions {
  port: number;
  task: SpeechTask;
  /** What the route is kept as: its server's config has a file of its own by it. Default: the task. */
  name?: string;
  /** Text to speech: the voice when the caller names none. Default: the entry's first. */
  voice?: string;
  /** The speech store's folder: links, server configs and audio.cpp's home go under it. */
  directory: string;
  threads?: number;
  /** false: run on the processor (whisper `--no-gpu`, audio.cpp `backend: cpu`). Default true. */
  gpu?: boolean;
  readyTimeoutMs?: number;
  idleStopMs?: number;
}

/** The engine a route runs: a found (or installed) speech server. */
export type SpeechRouteEngine = Pick<FoundSpeechEngine, "kind" | "path"> & Partial<Pick<FoundSpeechEngine, "pathDirs" | "backend" | "espeak">>;

function defaultThreads(cpuOnly: boolean): number {
  const cpus = os.availableParallelism?.() ?? os.cpus().length ?? 2;
  return cpuOnly ? Math.max(1, Math.min(CPU_MAX_THREADS, Math.floor(cpus / 2))) : Math.max(1, Math.min(cpus, GPU_HOST_THREADS));
}

/**
 * audio.cpp's home and working folder: `<directory>/home` when that is short enough for eSpeak-ng, else
 * a folder of this user's under the system's temp folder.
 */
export function audioCppHome(directory: string): string {
  const own = path.join(directory, "home");
  if (own.length <= MAX_HOME_LENGTH) return own;
  const user = os.userInfo().username.replace(/[^A-Za-z0-9._-]/g, "-") || "user";
  return path.join(os.tmpdir(), `dai-audiocpp-home-${user}`);
}

/** The same file already: one inode, or (a copy) the same size and modification time. */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev) return true;
    return sa.size === sb.size && Math.trunc(sa.mtimeMs) === Math.trunc(sb.mtimeMs);
  } catch {
    return false;
  }
}

/**
 * Hard-link (or copy) a cached model's files by their real names into `<directory>/links/<entry>/`,
 * keeping their layout below the entry's folder (PocketTTS reads `embeddings/` beside its GGUF), and
 * return the path to point the server at. Files already there are left; a link planted in the way is
 * removed, never written through.
 */
export function linkSpeechModel(model: CachedSpeechModel, directory: string): string {
  if (!model.complete || model.path === undefined) throw new Error(`${model.entry.label} is not downloaded completely`);
  const entryPath = speechEntryPath(model.entry);
  const entryParts = entryPath.split("/");
  // The snapshot folder: the model's path with the entry's repo-relative path taken off.
  let snapshot = model.path;
  for (let i = 0; i < entryParts.length; i++) snapshot = path.dirname(snapshot);
  const root = entryParts.slice(0, -1).join("/");
  const farm = path.join(directory, "links", speechEntryFolder(model.entry));

  const targets = model.entry.files.map((file) => {
    if (root.length > 0 && !file.startsWith(`${root}/`)) throw new Error(`${file} is not beside ${entryPath}: refusing to serve it`);
    const rel = root.length > 0 ? file.slice(root.length + 1) : file;
    const parts = rel.split("/");
    if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes(":") || p.includes("\\"))) throw new Error(`refusing the model file path ${file}`);
    return { source: path.join(snapshot, ...file.split("/")), dest: path.join(farm, ...parts) };
  });
  const served = path.join(farm, path.basename(entryPath));
  if (process.platform === "win32") {
    const longest = [served, ...targets.map((t) => t.dest)].reduce((a, b) => (b.length > a.length ? b : a));
    if (longest.length > WINDOWS_MAX_MODEL_PATH) {
      throw new Error(`the path audio.cpp would load ${model.entry.label} from is ${longest.length} characters, over the ${WINDOWS_MAX_MODEL_PATH} Windows allows; use a speech folder with a shorter path`);
    }
  }

  for (const { source, dest } of targets) {
    if (!existsSync(source)) throw new Error(`${source} is missing: download ${model.entry.label} again`);
    // A link anywhere between the farm and the file would take the write elsewhere.
    for (let dir = path.dirname(dest); dir.startsWith(directory) && dir !== directory; dir = path.dirname(dir)) {
      try {
        if (lstatSync(dir).isSymbolicLink()) rmSync(dir, { force: true });
      } catch {
        // not there yet
      }
    }
    try {
      if (lstatSync(dest).isSymbolicLink()) rmSync(dest, { force: true });
    } catch {
      // not there
    }
    if (existsSync(dest) && sameFile(dest, source)) continue;
    mkdirSync(path.dirname(dest), { recursive: true });
    const temp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      try {
        // A hard link to the file itself, not to the link the snapshot may hold.
        linkSync(realPath(source), temp);
      } catch {
        copyFileSync(source, temp);
      }
      renameSync(temp, dest);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return served;
}

function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
}

/**
 * The route that serves `model` with `engine` for `task`: the command, its arguments, and (audio.cpp)
 * the config it is started with. audio.cpp's model files are linked into the store here, so this touches
 * the filesystem; nothing is started.
 */
export function speechRouteFor(engine: SpeechRouteEngine, model: CachedSpeechModel, options: SpeechRouteOptions): SpeechRoute {
  const entry = model.entry;
  if (entry.kind !== engine.kind) throw new Error(`${entry.label} is a ${entry.kind} model; ${engine.path} is ${engine.kind}`);
  if (!entry.tasks.includes(options.task)) throw new Error(`${entry.label} cannot ${options.task === "speak" ? "speak" : "transcribe"}`);
  if (!model.complete || model.path === undefined) throw new Error(`${entry.label} is not downloaded completely`);
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) throw new Error(`${options.port} is not a port`);
  const gpu = options.gpu !== false && engine.backend !== "cpu";
  const threads = options.threads ?? defaultThreads(!gpu);
  const serveExtras = {
    ...(engine.pathDirs !== undefined && engine.pathDirs.length > 0 ? { path: [...engine.pathDirs] } : {}),
    readyTimeoutMs: options.readyTimeoutMs ?? READY_TIMEOUT_MS,
    ...(options.idleStopMs !== undefined ? { idleStopMs: options.idleStopMs } : {}),
  };

  if (engine.kind === "whisper") {
    const secret = randomBytes(16).toString("hex");
    const args = ["-m", model.path, "--host", "127.0.0.1", "--port", String(options.port), "--request-path", `/${secret}`, "-t", String(threads)];
    if (options.gpu === false) args.push("-ng");
    return {
      kind: "whisper",
      model: model.path,
      entry: entry.id,
      baseURL: `http://127.0.0.1:${options.port}/${secret}`,
      serve: { command: engine.path, ...serveExtras, args },
    };
  }

  if (entry.needsEspeak === true && engine.espeak === false) {
    throw new Error(`${entry.label} needs eSpeak-ng's data beside the server, and ${engine.path} has none`);
  }
  if (entry.family === undefined) throw new Error(`${entry.label} names no audio.cpp family`);
  const served = linkSpeechModel(model, options.directory);
  const modelId = `speech-${randomBytes(6).toString("hex")}`;
  const backend = !gpu ? "cpu" : engine.backend === "rocm" ? "hip" : engine.backend === "cuda" || engine.backend === "vulkan" || engine.backend === "metal" ? engine.backend : "cpu";
  const runDir = path.join(options.directory, "run", `audiocpp-${options.name ?? options.task}`);
  const configFile = path.join(runDir, "server.json");
  const home = audioCppHome(options.directory);
  const config: Record<string, unknown> = {
    host: "127.0.0.1",
    port: options.port,
    backend,
    lazy_load: false,
    max_loaded_models: 1,
    busy_timeout_ms: 0,
    models: [{ id: modelId, family: entry.family, path: served, task: options.task === "speak" ? "tts" : "asr", mode: "offline" }],
  };
  const voice = options.task === "speak" ? (options.voice ?? entry.voices?.[0]) : undefined;
  return {
    kind: "audiocpp",
    model: model.path,
    entry: entry.id,
    baseURL: `http://127.0.0.1:${options.port}`,
    modelId,
    ...(voice !== undefined ? { voice } : {}),
    serve: {
      command: engine.path,
      args: ["--config", configFile, "--no-ui", "--threads", String(threads)],
      ...serveExtras,
      cwd: home,
      env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home },
      config,
    },
  };
}

/** What a served speech model needs that is gone from this machine, for `speechAnswers`. */
export function speechMissing(route: SpeechRoute): string | undefined {
  if (!existsSync(route.model)) return `its file is gone from this machine: ${route.model}`;
  const { command } = route.serve;
  return path.basename(command) !== command && !existsSync(command) ? `the engine it was served with is gone: ${command}` : undefined;
}
