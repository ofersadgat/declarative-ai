/**
 * LOCAL ENGINES — the contract every file under `engines/` implements, in one place.
 *
 * An engine is a program that runs GGUF weights and answers OpenAI's API: llama.cpp's `llama-server`
 * today. This module family answers four questions a Connections page asks, and one a `local` route
 * needs answered before it can start anything:
 *
 *  - **What is this machine?** (`detectMachine`, hardware.ts) — the GPUs, their memory and compute
 *    capability, the CUDA the driver supports, and the memory beside them. It decides which build runs.
 *  - **Which builds could run here?** (`listEngineBuilds`, `chooseEngineBuilds`, builds.ts) — the
 *    prebuilt binaries llama.cpp publishes (ggml-org's own, and Unsloth's fork), read off their GitHub
 *    releases and ranked for this machine, the recommended one first and every choice saying why.
 *  - **What is installed?** (`EngineStore`, store.ts) — the builds this app downloaded, each in a folder
 *    of its own under a directory the CALLER names, one of them (or an engine found elsewhere) in use;
 *    and (`findEngines`, found.ts) the `llama-server`s other programs put here: Unsloth Studio's, one on
 *    the PATH, Homebrew's, winget's.
 *  - **Which models are already here?** (`findCachedGgufs`, hfCache.ts) — the GGUFs in Hugging Face's
 *    cache, a split model's parts gathered into one, so a 200 GB download another app made is used
 *    rather than fetched again.
 *  - **How is one served?** (`servingArgs`, serve.ts) — the `llama-server` arguments a `local` route's
 *    `serve` block starts it with, placement left to llama.cpp's own `--fit`.
 *
 * Node only, and none of it needs `node-llama-cpp`. Every process and network seam is injectable
 * (`EngineRunner`, `fetch`), so every outcome is tested without a GPU, a network or a binary. Like the
 * weights store, nothing here picks a directory: the caller owns the filesystem.
 */

/** The operating systems a build is published for, in llama.cpp's own words where they differ. */
export type EngineOs = "windows" | "linux" | "macos";
export type EngineArch = "x64" | "arm64";

/** One GPU, as the machine reports it. Every field but `vendor` and `name` may be unknown. */
export interface GpuInfo {
  vendor: "nvidia" | "amd" | "intel" | "apple" | "other";
  name: string;
  /** Dedicated memory. Absent where it cannot be read (Windows' WMI caps it at 4 GB, so it is left out there). */
  memoryBytes?: number;
  /** Free now, where the driver says (nvidia-smi does). */
  freeBytes?: number;
  /** NVIDIA's compute capability, `"8.9"` for an RTX 4090. It decides which CUDA builds carry kernels for it. */
  computeCapability?: string;
  /** The driver's version as it prints it. */
  driver?: string;
  /** The newest CUDA the DRIVER supports (`nvidia-smi`'s "CUDA Version"), `"13.0"`: a CUDA build's runtime must not be newer in its major. */
  cudaVersion?: string;
  /** AMD's gfx target (`gfx1100`), where it could be read. */
  gfx?: string;
}

/** The machine, as far as choosing and sizing an engine goes. */
export interface MachineInfo {
  os: EngineOs;
  arch: EngineArch;
  gpus: GpuInfo[];
  /** System memory. On Apple silicon it is also the GPU's (unified). */
  memoryBytes: number;
  freeMemoryBytes: number;
  /** What could not be asked, in a line each ("nvidia-smi is not installed"): never a reason to fail. */
  notes: string[];
}

/** Runs a program to completion and hands back what it printed. Never throws for a non-zero exit; a
 *  program that is not there rejects (ENOENT), which callers treat as "not here". */
export type EngineRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; env?: Record<string, string> },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** The accelerator a build is compiled for. */
export type EngineBackend = "cuda" | "vulkan" | "cpu" | "metal" | "rocm" | "sycl" | "openvino" | "opencl";

/** Who publishes a build: llama.cpp's own releases, or Unsloth's fork (upstream plus the pull requests
 *  Unsloth merges ahead of it, which some new architectures need). */
export type EngineSource = "ggml-org" | "unsloth";

export const ENGINE_SOURCES: Readonly<Record<EngineSource, { label: string; repo: string }>> = Object.freeze({
  "ggml-org": { label: "llama.cpp", repo: "ggml-org/llama.cpp" },
  unsloth: { label: "Unsloth's llama.cpp", repo: "unslothai/llama.cpp" },
});

/** One file of a build, as its release lists it. */
export interface EngineAsset {
  name: string;
  url: string;
  size: number;
  /** From the release's `digest` (`sha256:…`), lower-case hex. Checked before anything is unpacked. */
  sha256?: string;
}

/** One prebuilt build: what it is for, and every file it takes (a CUDA build on Windows takes its CUDA
 *  runtime as a second archive, unpacked into the same folder). */
export interface EngineBuild {
  /** `${source}:${tag}:${os}-${arch}-${flavor}` — stable, and what an install request names. */
  id: string;
  source: EngineSource;
  /** The release tag: `b13526`, `b13171-mix-036ab38`. */
  tag: string;
  os: EngineOs;
  arch: EngineArch;
  backend: EngineBackend;
  /** The asset's own word for its variant: `cuda-13.5`, `cuda13-older`, `vulkan`, `cpu`, `rocm-gfx110X`. */
  flavor: string;
  /** The binaries first, then companions (the CUDA runtime). */
  assets: EngineAsset[];
  /** Every asset together. */
  sizeBytes: number;
  publishedAt?: string;
  /** For a CUDA build: the runtime it was built with, and (Unsloth's) the compute capabilities it has kernels for. */
  cuda?: { version: string; minSm?: number; maxSm?: number };
  /** For a ROCm build: the gfx targets it is for, as its name says (`gfx110X` covers gfx1100–gfx1103). */
  gfx?: string;
}

/** A build that runs here, and why it is offered. */
export interface EngineChoice {
  build: EngineBuild;
  /** Exactly one choice is recommended, the first, when any is offered. */
  recommended: boolean;
  /** One line: "your RTX 4090 (compute 8.9) and its driver's CUDA 13.0". */
  why: string;
}

/** How an install is going. */
export interface EngineProgress {
  buildId: string;
  asset: string;
  phase: "download" | "verify" | "extract";
  receivedBytes: number;
  totalBytes?: number;
}

/** What the store writes beside each build it installed (`engine.json`), and reads back. */
export interface InstalledEngine {
  /** The build's folder name under the store's directory: also what `use` and `remove` name. */
  id: string;
  build: EngineBuild;
  /** The build's folder. */
  dir: string;
  /** The `llama-server` (`llama-server.exe`) inside it. */
  server: string;
  installedAt: string;
}

/** A `llama-server` another program put on this machine. */
export interface FoundEngine {
  /** Absolute path to `llama-server`. */
  path: string;
  /** Who put it there: Unsloth Studio, the PATH (unknown who), Homebrew, winget, or this app's own store. */
  origin: "unsloth" | "path" | "homebrew" | "winget" | "store";
  /** `llama-server --version`'s version line: `b13171-mix-036ab38` or `6123 (abc1234)`. */
  version?: string;
  /** What it is built for, where that could be read (Unsloth's BUILD_INFO.txt says; `--list-devices` shows). */
  backend?: EngineBackend;
  /** The devices it can use, as `--list-devices` lists them: `CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23036 MiB free)`. */
  devices?: string[];
  /** It answers `--version`. False: it is there but does not run (a missing CUDA runtime DLL, typically). */
  runs: boolean;
  /** Why it does not run, or anything worth a line ("CUDA 13 build; its runtime is not bundled"). */
  detail?: string;
  /**
   * Folders that must be ahead of the PATH for it to find its libraries. Unsloth's CUDA builds ship
   * without the CUDA runtime (BUILD_INFO.txt says so) and Studio puts its own Python's `torch/lib`
   * (cudart64_13.dll, cublas64_13.dll, cublasLt64_13.dll) on the PATH when it starts one; run without
   * them, `--list-devices` lists "(none)" and the build silently runs on the CPU. Found the same way.
   */
  pathDirs?: string[];
  /** The store's id, for `origin: "store"`. */
  id?: string;
}

/** Which engine serves: one of the store's builds, or a `llama-server` found elsewhere, by path. */
export type EngineInUse = { kind: "store"; id: string } | { kind: "external"; path: string };

/** A GGUF model in Hugging Face's cache, a split model's parts gathered. */
export interface CachedGguf {
  /** `unsloth/DeepSeek-V4.1-Flash-1017-GGUF`. */
  repo: string;
  /** The snapshot it is in (a commit hash). */
  revision: string;
  /** `UD-IQ1_S`, `Q4_K_M`, `BF16` — read off the file or folder name; absent when none could be. */
  quant?: string;
  /** Every part, in order (`-00001-of-00005` first). */
  files: string[];
  /** The first part: what `llama-server -m` is given; it finds the rest. */
  path: string;
  /** How many parts the name says there are. */
  parts: number;
  /** Every part is on disk (a download interrupted halfway leaves some missing). */
  complete: boolean;
  /** Bytes on disk, every part (symlinks followed). */
  sizeBytes: number;
  /** A vision projector beside it in the snapshot (`mmproj-F16.gguf`), where there is one. */
  mmproj?: string;
  /** `DeepSeek-V4.1-Flash-1017 · UD-IQ1_S`: the repo without its owner and `-GGUF`, and the quant. */
  label: string;
  /** A model id that names it on a `local` route: `DeepSeek-V4.1-Flash-1017-UD-IQ1_S`. */
  alias: string;
}

/** Whether a model fits, as the page says it: in the GPU, in memory beside it, or only read from disk as it runs. */
export interface ModelFit {
  where: "gpu" | "memory" | "disk";
  /** One line: "217 GB is more than this machine's 152 GB of memory and GPU memory together: it runs from disk, slowly". */
  says: string;
}
