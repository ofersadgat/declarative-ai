/**
 * FOUND ENGINES — the `llama-server`s already on this machine, whoever put them there, and whether each
 * one actually runs.
 *
 * A Connections page should never offer to download 670 MB the machine already has. Unsloth Studio
 * keeps a current CUDA build of llama.cpp in `~/.unsloth/llama.cpp`; Homebrew and winget install one on
 * the PATH; this app's own store has its builds. Each is reported once (by its real path, so a winget
 * link and the PATH entry through it are one engine), with what it says about itself when asked.
 *
 * **Being there is not running.** A CUDA build whose runtime DLLs are not on the PATH either does not
 * start at all (Windows exits 0xC0000135, "a DLL was not found") or — with llama.cpp's backends loaded
 * as plugins, as Unsloth builds them — starts fine, finds no GPU and quietly runs on the CPU. So every
 * engine is asked `--version` (does it start?) and `--list-devices` (what can it use?), and Unsloth's
 * builds are given the folder of CUDA libraries Studio's own Python already carries, the way Studio
 * itself starts them.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import type { EngineStore } from "./store.js";
import type { EngineBackend, EngineRunner, FoundEngine } from "./types.js";

const log = createLogger("engine.engines.found");

/** What an engine says when asked. */
export interface EngineProbe {
  /** It started and answered `--version`. */
  runs: boolean;
  /** `b13171` (from the build number) for current builds, the first token (`6123`) for older ones. */
  version?: string;
  /** `--list-devices`' lines: `CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23036 MiB free)`. Empty: no GPU. */
  devices?: string[];
  /** From the first device's prefix, else from the backend library beside the binary. */
  backend?: EngineBackend;
  /** Why it does not run, or why it runs on the CPU when it was built for a GPU. */
  detail?: string;
}

export interface FindEnginesOptions {
  /** The user's home folder: where Unsloth Studio keeps its build. */
  home: string;
  /** The environment whose PATH is searched (and LOCALAPPDATA, PATHEXT, HOMEBREW_PREFIX read). */
  env: Record<string, string | undefined>;
  /** Defaults to this process's. */
  platform?: NodeJS.Platform;
  /** Runs `--version` and `--list-devices`. Defaults to a plain `execFile`. */
  run?: EngineRunner;
  /** This app's own store: its installs are reported first. */
  store?: EngineStore;
}

const PROBE_TIMEOUT_MS = 15_000;
/** Windows' STATUS_DLL_NOT_FOUND, as an unsigned exit code and as a signed one. */
const DLL_NOT_FOUND = new Set([3221225781, -1073741515]);

/** The default runner: `execFile`, never a shell, and a non-zero exit is an answer, not an error. */
const execRunner: EngineRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        ...(options?.env !== undefined ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as { code?: unknown }).code;
        // A string code is the spawn failing (ENOENT, EACCES): there is no program to have answered.
        if (typeof code === "string") {
          reject(error);
          return;
        }
        resolve({ code: typeof code === "number" ? code : null, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });

/**
 * Ask a `llama-server` what it is: `--version`, then (when that answered) `--list-devices`, with
 * `pathDirs` ahead of the PATH so a build can find libraries that live elsewhere. Never throws.
 */
export async function probeEngine(file: string, options: { run?: EngineRunner; pathDirs?: string[] } = {}): Promise<EngineProbe> {
  const run = options.run ?? execRunner;
  const env = options.pathDirs !== undefined && options.pathDirs.length > 0 ? envWithPath(process.env, options.pathDirs) : undefined;
  const ask = (flag: string) => run(file, [flag], { timeoutMs: PROBE_TIMEOUT_MS, ...(env !== undefined ? { env } : {}) });

  let answer: Awaited<ReturnType<EngineRunner>>;
  try {
    answer = await ask("--version");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { runs: false, detail: code === "ENOENT" ? "it is not there any more" : `it could not be started: ${String(error)}` };
  }
  if (answer.code !== null && DLL_NOT_FOUND.has(answer.code)) {
    return { runs: false, detail: "it does not start: a library it needs (a DLL) is missing" };
  }
  const versionText = `${answer.stdout}\n${answer.stderr}`;
  const version = parseVersion(versionText);
  if (answer.code === null && version === undefined) return { runs: false, detail: "it did not answer --version within 15 seconds" };
  if (answer.code !== 0 && version === undefined) {
    const line = firstLine(answer.stderr) ?? firstLine(answer.stdout);
    return { runs: false, detail: `it exited ${answer.code} when asked its version${line !== undefined ? `: ${line}` : ""}` };
  }

  const probe: EngineProbe = { runs: true, ...(version !== undefined ? { version } : {}) };
  const besideBackend = backendBeside(file);
  try {
    const listed = await ask("--list-devices");
    const devices = parseDevices(`${listed.stdout}\n${listed.stderr}`);
    if (devices !== undefined) {
      probe.devices = devices;
      const backend = devices.length > 0 ? backendOfDevice(devices[0]!) : undefined;
      if (backend !== undefined) probe.backend = backend;
      else if (besideBackend !== undefined) probe.backend = besideBackend;
      if (devices.length === 0) {
        probe.detail =
          besideBackend === "cuda"
            ? "a CUDA build that lists no GPU: its CUDA runtime libraries were not found, so it runs on the CPU"
            : "it lists no GPU, so it runs on the CPU";
      }
    } else if (besideBackend !== undefined) {
      probe.backend = besideBackend;
    }
  } catch (error) {
    log.debug("--list-devices failed", { file, error: String(error) });
    if (besideBackend !== undefined) probe.backend = besideBackend;
  }
  return probe;
}

/**
 * `version: 1.1.1-dev (build 13171, commit 368fbb730)` → `b13171`; `version: 6123 (abc1234)` → `6123`.
 * The build number is the release tag's number, which is how builds are named everywhere else.
 */
function parseVersion(text: string): string | undefined {
  const match = /version:\s*(\S+)(?:\s*\(build\s+(\d+))?/i.exec(text);
  if (match === null) return undefined;
  return match[2] !== undefined ? `b${match[2]}` : match[1];
}

/** The device lines after `Available devices:`, `(none)` read as no devices; undefined when not listed. */
function parseDevices(text: string): string[] | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*Available devices:/i.test(l));
  if (start < 0) return undefined;
  const devices: string[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line === "(none)") continue;
    // A device always carries its index (`CUDA0:`, `MTL0:`); a log line after the list (`warning: …`) does not.
    if (!/^[A-Za-z]+\d+:/.test(line)) break;
    devices.push(line);
  }
  return devices;
}

function backendOfDevice(device: string): EngineBackend | undefined {
  const prefix = /^([A-Za-z]+)\d+:/.exec(device)?.[1]?.toLowerCase();
  switch (prefix) {
    case "cuda":
      return "cuda";
    case "vulkan":
      return "vulkan";
    case "metal":
    case "mtl":
      return "metal";
    case "rocm":
    case "hip":
      return "rocm";
    case "sycl":
      return "sycl";
    case "opencl":
      return "opencl";
    default:
      return undefined;
  }
}

/** llama.cpp built with plugin backends ships each as `ggml-<name>.dll` / `libggml-<name>.so` beside it. */
function backendBeside(file: string): EngineBackend | undefined {
  const dir = path.dirname(file);
  const names: [string, EngineBackend][] = [
    ["cuda", "cuda"],
    ["hip", "rocm"],
    ["vulkan", "vulkan"],
    ["sycl", "sycl"],
    ["metal", "metal"],
    ["opencl", "opencl"],
  ];
  for (const [name, backend] of names) {
    for (const lib of [`ggml-${name}.dll`, `libggml-${name}.so`, `libggml-${name}.dylib`]) {
      if (existsSync(path.join(dir, lib))) return backend;
    }
  }
  return undefined;
}

/** What Unsloth's `BUILD_INFO.txt` says about a build. */
export function parseBuildInfo(text: string): {
  version?: string;
  backend?: EngineBackend;
  variant?: string;
  cudaRuntimeBundled?: boolean;
  requiredLibraries?: string[];
} {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const cut = line.indexOf(":");
    if (cut <= 0) continue;
    const key = line.slice(0, cut).trim().toLowerCase();
    if (!fields.has(key)) fields.set(key, line.slice(cut + 1).trim());
  }
  const info: ReturnType<typeof parseBuildInfo> = {};
  const version = fields.get("llama.cpp version");
  if (version) info.version = version;
  const backend = backendOfWord(fields.get("backend"));
  if (backend !== undefined) info.backend = backend;
  const variant = fields.get("variant");
  if (variant) info.variant = variant;
  const runtime = fields.get("cuda runtime");
  if (runtime !== undefined) {
    const lower = runtime.toLowerCase();
    if (lower.startsWith("not bundled")) info.cudaRuntimeBundled = false;
    else if (lower.startsWith("bundled")) info.cudaRuntimeBundled = true;
    const libs = runtime.match(/[A-Za-z0-9_+-]+(?:\.dll|\.dylib|\.so(?:\.\d+)*)\b/g);
    if (libs !== null) info.requiredLibraries = [...new Set(libs)];
  }
  return info;
}

function backendOfWord(word: string | undefined): EngineBackend | undefined {
  const w = word?.trim().toLowerCase();
  if (!w) return undefined;
  if (w.startsWith("cuda")) return "cuda";
  if (w.startsWith("vulkan")) return "vulkan";
  if (w.startsWith("metal")) return "metal";
  if (w.startsWith("rocm") || w.startsWith("hip")) return "rocm";
  if (w.startsWith("sycl")) return "sycl";
  if (w.startsWith("openvino")) return "openvino";
  if (w.startsWith("opencl")) return "opencl";
  if (w.startsWith("cpu")) return "cpu";
  return undefined;
}

/** A candidate before it is asked anything. */
interface Candidate {
  path: string;
  origin: FoundEngine["origin"];
  id?: string;
  version?: string;
  backend?: EngineBackend;
  pathDirs?: string[];
  /** Said before probing (why it may run on the CPU); the probe's own detail wins when it does not run. */
  detail?: string;
}

/**
 * Every `llama-server` on this machine: the store's, Unsloth Studio's, the PATH's, then Homebrew's and
 * winget's usual places — each once, each asked whether it runs. Never throws: what cannot be read is
 * simply not reported.
 */
export async function findEngines(options: FindEnginesOptions): Promise<FoundEngine[]> {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (candidate: Candidate): void => {
    const key = identity(candidate.path, windows);
    if (key === undefined || seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  try {
    for (const engine of options.store?.installed() ?? []) {
      add({ path: engine.server, origin: "store", id: engine.id, version: engine.build.tag, backend: engine.build.backend });
    }
  } catch (error) {
    log.debug("reading the store failed", { error: String(error) });
  }

  try {
    const unsloth = unslothCandidate(options.home, platform);
    if (unsloth !== undefined) add(unsloth);
  } catch (error) {
    log.debug("reading Unsloth Studio's build failed", { error: String(error) });
  }

  const env = options.env;
  const localAppData = envValue(env, "LOCALAPPDATA", windows) ?? path.join(options.home, "AppData", "Local");
  const wingetRoot = path.join(localAppData, "Microsoft", "WinGet");
  const brewPrefix = envValue(env, "HOMEBREW_PREFIX", windows);
  const originOf = (file: string): FoundEngine["origin"] => {
    const real = realPath(file) ?? file;
    if (windows) return [file, real].some((p) => isUnder(p, wingetRoot, true)) ? "winget" : "path";
    const brew = [file, real].some(
      (p) =>
        p.includes("/Cellar/") ||
        isUnder(p, "/opt/homebrew", false) ||
        isUnder(p, "/home/linuxbrew/.linuxbrew", false) ||
        (brewPrefix !== undefined && isUnder(p, brewPrefix, false)),
    );
    return brew ? "homebrew" : "path";
  };

  try {
    const names = serverNames(env, windows);
    const pathValue = envValue(env, "PATH", windows) ?? "";
    for (const dir of pathValue.split(windows ? ";" : ":")) {
      const trimmed = dir.trim().replace(/^"(.*)"$/, "$1");
      if (trimmed.length === 0) continue;
      for (const name of names) {
        const file = path.join(trimmed, name);
        if (isFile(file)) add({ path: file, origin: originOf(file) });
      }
    }
  } catch (error) {
    log.debug("searching the PATH failed", { error: String(error) });
  }

  if (platform === "darwin") {
    for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      const file = path.join(dir, "llama-server");
      if (isFile(file)) add({ path: file, origin: originOf(file) });
    }
  } else if (windows) {
    const file = path.join(wingetRoot, "Links", "llama-server.exe");
    if (isFile(file)) add({ path: file, origin: "winget" });
  }

  try {
    const chosen = options.store?.inUse();
    if (chosen?.kind === "external" && isFile(chosen.path)) add({ path: chosen.path, origin: "named" });
  } catch (error) {
    log.debug("reading the engine in use failed", { error: String(error) });
  }

  return Promise.all(
    candidates.map(async (candidate): Promise<FoundEngine> => {
      let probe: EngineProbe;
      try {
        probe = await probeEngine(candidate.path, {
          ...(options.run !== undefined ? { run: options.run } : {}),
          ...(candidate.pathDirs !== undefined ? { pathDirs: candidate.pathDirs } : {}),
        });
      } catch (error) {
        probe = { runs: false, detail: String(error) };
      }
      const version = candidate.version ?? probe.version;
      const backend = candidate.backend ?? probe.backend;
      // A build KNOWN to be for CUDA that lists no GPU found no CUDA runtime, whatever the probe could tell.
      let detail = probe.runs ? candidate.detail ?? probe.detail : probe.detail ?? candidate.detail;
      if (probe.runs && candidate.detail === undefined && backend === "cuda" && probe.devices?.length === 0) {
        detail = "a CUDA build that lists no GPU: its CUDA runtime libraries were not found, so it runs on the CPU";
      }
      // A CPU build listing no GPU is doing what it was built for: nothing worth a line.
      if (probe.runs && backend === "cpu" && candidate.detail === undefined) detail = undefined;
      return {
        path: candidate.path,
        origin: candidate.origin,
        runs: probe.runs,
        ...(version !== undefined ? { version } : {}),
        ...(backend !== undefined ? { backend } : {}),
        ...(probe.devices !== undefined ? { devices: probe.devices } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(candidate.pathDirs !== undefined ? { pathDirs: candidate.pathDirs } : {}),
        ...(candidate.id !== undefined ? { id: candidate.id } : {}),
      };
    }),
  );
}

/**
 * Unsloth Studio's build, with what its BUILD_INFO.txt says. Its CUDA builds are published WITHOUT the
 * CUDA runtime (it is ~500 MB, and Studio's own PyTorch already has it): Studio puts that Python's
 * `torch/lib` on the PATH when it starts one, so this does the same, having checked the folder really
 * holds every library the build names.
 */
function unslothCandidate(home: string, platform: NodeJS.Platform): Candidate | undefined {
  const windows = platform === "win32";
  const root = path.join(home, ".unsloth", "llama.cpp");
  const server = windows ? path.join(root, "build", "bin", "Release", "llama-server.exe") : path.join(root, "build", "bin", "llama-server");
  if (!isFile(server)) return undefined;
  const candidate: Candidate = { path: server, origin: "unsloth" };
  const infoFile = path.join(root, "BUILD_INFO.txt");
  if (!isFile(infoFile)) return candidate;
  const info = parseBuildInfo(readFileSync(infoFile, "utf8"));
  if (info.version !== undefined) candidate.version = info.version;
  if (info.backend !== undefined) candidate.backend = info.backend;
  const required = info.requiredLibraries ?? [];
  if (info.cudaRuntimeBundled === false && required.length > 0) {
    const dirs = libraryFolders(home, platform, required);
    if (dirs !== undefined) candidate.pathDirs = dirs;
    else candidate.detail = `its CUDA runtime (${required.join(", ")}) is not bundled and was not found here, so it runs on the CPU`;
  }
  return candidate;
}

/**
 * The folder(s) of Unsloth Studio's Python that hold every library in `required`: one that holds them
 * all when there is one (PyTorch's `torch/lib`), else the fewest NVIDIA pip-wheel folders that cover them
 * between them (`nvidia/cuda_runtime/bin` and `nvidia/cublas/bin` in CUDA 12's wheels).
 */
export function libraryFolders(home: string, platform: NodeJS.Platform, required: string[]): string[] | undefined {
  const windows = platform === "win32";
  const studio = path.join(home, ".unsloth", "studio");
  const sitePackages: string[] = [];
  for (const env of subfolders(studio)) {
    if (windows) {
      sitePackages.push(path.join(env, "Lib", "site-packages"));
    } else {
      for (const lib of subfolders(path.join(env, "lib"))) {
        if (/^python3/.test(path.basename(lib))) sitePackages.push(path.join(lib, "site-packages"));
      }
    }
  }
  const folders: string[] = [];
  for (const site of sitePackages) {
    folders.push(path.join(site, "torch", "lib"));
    for (const pkg of subfolders(path.join(site, "nvidia"))) {
      const libDir = path.join(pkg, windows ? "bin" : "lib");
      folders.push(libDir, ...subfolders(libDir));
    }
  }
  const norm = (n: string) => (windows ? n.toLowerCase() : n);
  const wanted = required.map(norm);
  const holds = new Map<string, Set<string>>();
  for (const folder of folders) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    const have = new Set(names.map(norm).filter((n) => wanted.includes(n)));
    if (have.size > 0) holds.set(folder, have);
  }
  for (const [folder, have] of holds) if (have.size === wanted.length) return [folder];
  const chosen: string[] = [];
  const missing = new Set(wanted);
  while (missing.size > 0) {
    let best: string | undefined;
    let bestCount = 0;
    for (const [folder, have] of holds) {
      const count = [...have].filter((n) => missing.has(n)).length;
      if (count > bestCount) {
        best = folder;
        bestCount = count;
      }
    }
    if (best === undefined) return undefined;
    chosen.push(best);
    for (const n of holds.get(best)!) missing.delete(n);
  }
  return chosen;
}

/** `llama-server` plus each executable extension PATHEXT allows that `execFile` can run directly. */
function serverNames(env: Record<string, string | undefined>, windows: boolean): string[] {
  if (!windows) return ["llama-server"];
  const exts = (envValue(env, "PATHEXT", true) ?? ".EXE").split(";").map((e) => e.trim().toLowerCase());
  // A .cmd or .bat shim needs a shell to run, and every installer that ships llama-server ships an .exe.
  return [".exe", ".com"].filter((e) => exts.includes(e)).map((e) => `llama-server${e}`);
}

/** Copy of an environment with `dirs` ahead of its PATH (under whichever key it already uses: Windows'
 *  is usually `Path`, and adding a second `PATH` beside it would leave which one wins to chance). On
 *  Linux the dynamic loader reads LD_LIBRARY_PATH, not PATH, so the folders go there as well. */
function envWithPath(base: NodeJS.ProcessEnv, dirs: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[key] = [...dirs, env[key] ?? ""].filter((p) => p.length > 0).join(path.delimiter);
  if (process.platform === "linux") {
    env["LD_LIBRARY_PATH"] = [...dirs, env["LD_LIBRARY_PATH"] ?? ""].filter((p) => p.length > 0).join(":");
  }
  return env;
}

function envValue(env: Record<string, string | undefined>, name: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key !== undefined ? env[key] : undefined;
}

/** The key one engine is known by: its real path, case-folded where the filesystem folds case. */
function identity(file: string, windows: boolean): string | undefined {
  const real = realPath(file) ?? path.resolve(file);
  return windows ? real.toLowerCase() : real;
}

function realPath(file: string): string | undefined {
  try {
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
}

function isUnder(file: string, dir: string, foldCase: boolean): boolean {
  const f = foldCase ? file.toLowerCase().replace(/\//g, "\\") : file;
  let d = foldCase ? dir.toLowerCase().replace(/\//g, "\\") : dir;
  const sep = foldCase ? "\\" : "/";
  if (!d.endsWith(sep)) d += sep;
  return f.startsWith(d);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function firstLine(text: string): string | undefined {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line;
}
