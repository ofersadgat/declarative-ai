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
  /** `named`: nobody's usual place; the path a person gave, for as long as it is the one in use. */
  origin: "unsloth" | "path" | "homebrew" | "winget" | "store" | "named";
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
  /**
   * Where its bytes are when huggingface_hub's shared blob store holds them (huggingface_hub 1.33+, and
   * this package's downloads, keep each Xet file once per cache at `<cache>/blobs/<xx>/<xet hash>`, every
   * repo's `blobs/<sha256>` a link into it). `path`: the store file the first stored part reads from.
   * `alsoUsedBy`: the other repos' blob links (absolute paths) that still read the same store files, any
   * part. Removing the model takes away its own links and frees a store file only when nothing else
   * links to it, so with `alsoUsedBy` non-empty those bytes stay.
   */
  sharedStore?: { path: string; alsoUsedBy: string[] };
  /** Drafters for speculative decoding in the same snapshot (`dspark-…gguf`, `mtp-…gguf`): paths, smallest first. */
  drafters?: string[];
  /** The model folder it was found in (`ModelFolder.path`), where several were read. */
  folder?: string;
}

/** Whose a model folder is: Hugging Face's cache, another app's, or one the person named. */
export type ModelFolderOwner = "huggingface" | "lmstudio" | "unsloth" | "comfyui" | "webui" | "added";

/** A folder models are loaded from. Another app's is read and never written. */
export interface ModelFolder {
  path: string;
  owner: ModelFolderOwner;
  label: string;
  /** It is there now. */
  exists: boolean;
  /** Models are kept in Hugging Face's own layout, so one may be installed there and removed from it. */
  installable: boolean;
  /** Pictures' models and their parts, each type's folders by ComfyUI's name for it (`checkpoints`, `loras`, `vae`). */
  types?: Record<string, string[]>;
  /** New models go here. */
  forNew?: true;
}

/** Whether a model fits, as the page says it: in the GPU, in memory beside it, or only read from disk as it runs. */
export interface ModelFit {
  where: "gpu" | "memory" | "disk";
  /** One line: "217 GB is more than this machine's 152 GB of memory and GPU memory together: it runs from disk, slowly". */
  says: string;
}

// --- Phase 2: Hugging Face's hub — finding a model, downloading a quant into the cache, removing one ---
//
// Everything goes through Hugging Face's own cache layout (`hub/models--<owner>--<name>/{blobs,
// snapshots/<commit>,refs/main}`), so a model downloaded here is one huggingface_hub, Unsloth Studio,
// llama.cpp's `-hf` and `findCachedGgufs` all see, and one they downloaded is one this sees. A download
// is ranged HTTP over several connections at once, resumable, and checked against the file's sha256.
// Phase 4: a file the hub keeps in Xet (its chunked storage) comes chunk by chunk, every chunk the cache
// already holds (another quant's) copied rather than fetched, into huggingface_hub's shared blob store.

/** Where the hub is and who asks it. */
export interface HubOptions {
  /** `HF_ENDPOINT`, else `https://huggingface.co`. */
  endpoint?: string;
  /** A Hugging Face token (`hubToken`): needed for gated and private repos; never logged or put in a URL. */
  token?: string;
  fetch?: typeof fetch;
}

/** One search result. */
export interface HubModelSummary {
  /** `unsloth/Qwen3.8-Flash-Next-GGUF`. */
  repo: string;
  downloads: number;
  likes: number;
  /** ISO time it last changed. */
  updatedAt?: string;
  /** false; "auto" or "manual" when the repo's terms must be accepted on the hub (signed in) before a download. */
  gated: false | "auto" | "manual";
  /** `text-generation`, `image-text-to-text`… */
  pipeline?: string;
}

/** One file of a repo, as the hub's tree lists it. */
export interface HubFile {
  /** Path in the repo: `UD-IQ1_S/DeepSeek-…-00001-of-00005.gguf`. */
  path: string;
  size: number;
  /** The LFS sha256: the file's ETag, its blob's name in the cache, and what a download is checked against. */
  sha256?: string;
  /** The git blob id, for a file that is not in LFS (its ETag then). */
  gitOid?: string;
  /** The file's Xet hash, when the hub keeps it in Xet: what its chunks are asked for by, and its name in the shared blob store. */
  xetHash?: string;
}

/** One quant of a repo: what a person picks to download. */
export interface HubQuant {
  /** `UD-IQ1_S`, `Q4_K_M`; for an extra, the file's name without `.gguf`. */
  quant: string;
  /** `DeepSeek-V4.1-Flash-1017 · UD-IQ1_S`, as `CachedGguf.label` says it. */
  label: string;
  /** "model": a quant of the model itself. "extra": another GGUF in the repo (a drafter such as `mtp-…`, a lone projector), downloadable on its own. */
  kind: "model" | "extra";
  /** Every part, in order; the vision projector is NOT among them (see `mmproj`). */
  files: HubFile[];
  parts: number;
  /** Every part, and the projector when there is one. */
  sizeBytes: number;
  /** The projector downloaded with it (the repo's `mmproj-F16.gguf`, else BF16, else F32, else the first), for a vision model. */
  mmproj?: HubFile;
  /** What the cache already holds of it, at this revision: none, some parts, or all. */
  cached: "none" | "partial" | "complete";
  /** Where it would run, when the machine is known. */
  fit?: ModelFit;
}

export interface HubRepo {
  repo: string;
  /** The commit `main` is at: what a download pins, and the snapshot folder it lands in. */
  revision: string;
  gated: false | "auto" | "manual";
  pipeline?: string;
  license?: string;
  /** `https://huggingface.co/<repo>`: where its card is, and where gated terms are accepted. */
  url: string;
  /** Model quants first, smallest first; then extras. */
  quants: HubQuant[];
  /** Free bytes on the drive the cache is on, when it could be read. */
  diskFreeBytes?: number;
}

export interface DownloadProgress {
  repo: string;
  /** The quant (`downloadQuant`), or `DownloadFilesOptions.label` (`downloadRepoFiles`; "" when none). */
  quant: string;
  /** The file being worked on (its repo path). */
  file: string;
  /** "download": bytes coming in. "verify": its sha256 being checked. "link": put into the snapshot. */
  phase: "download" | "verify" | "link";
  /** Across the whole quant, every file: fetched and reused alike. */
  receivedBytes: number;
  totalBytes: number;
  filesDone: number;
  filesTotal: number;
  /** Over the last few seconds, while downloading. */
  bytesPerSecond?: number;
  /**
   * Of `receivedBytes`, those not fetched: linked from huggingface_hub's shared blob store, or copied
   * out of files already here (another quant of the repo) chunk by chunk, Xet saying which are the same.
   */
  reusedBytes: number;
  /** How `file` is coming: over Xet (the hub's chunked storage) or plain HTTPS ranges. Absent before a file starts. */
  transport?: "xet" | "https";
  /** Why a file that could have come over Xet comes over HTTPS instead ("Xet was not available: …"), once said. */
  transportNote?: string;
}

/**
 * How a file's bytes are fetched. "xet": from the hub's Xet storage, chunk by chunk, every chunk already
 * held in the cache copied rather than fetched; a file the hub has no Xet hash for, or one that cannot
 * be had so, fails. "https": plain ranged HTTPS from the CDN. "auto" (the default): Xet for every file
 * that has a Xet hash and whose read token can be had, HTTPS otherwise — and HTTPS for a file whose Xet
 * download fails before it wrote anything (`transportNote` says so). `HF_HUB_DISABLE_XET` makes "auto" HTTPS.
 */
export type DownloadTransport = "auto" | "xet" | "https";

/** Downloading files of a repo into the cache (`downloadRepoFiles`), whatever they are. */
export interface DownloadFilesOptions extends HubOptions {
  repo: string;
  /** A commit, branch or tag. Absent: `main` now. */
  revision?: string;
  /** Repo-relative paths of the files to download (`whisper/ggml-base.en.bin`, every file of a folder…). */
  paths: string[];
  /** The `hub` folder to download into: `huggingFaceCacheDirs(env, home)[0]`. */
  cacheDir: string;
  /** Connections at once, across the files. Default 8. */
  connections?: number;
  /** Bytes per ranged request. Default 64 MiB over HTTPS, 32 MiB per Xet window. */
  chunkBytes?: number;
  /** Check each file's sha256 (or git id) after it is whole. Default true. */
  verify?: boolean;
  /** Default "auto". */
  transport?: DownloadTransport;
  /** What progress names as `quant`. Default "". */
  label?: string;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
}

/** What `downloadRepoFiles` put in the cache. */
export interface DownloadedFiles {
  /** The commit the files are at: the snapshot folder they are in. */
  revision: string;
  /** In the order asked; `localPath` is the snapshot entry (`…/snapshots/<commit>/<path>`). */
  files: { path: string; localPath: string; size: number }[];
}

export interface DownloadQuantOptions extends Omit<DownloadFilesOptions, "paths" | "label"> {
  /** A commit (`HubRepo.revision`). Absent: `main` now. */
  revision?: string;
  /** `HubQuant.quant`. */
  quant: string;
}

// --- Phase 3: how a model is served — a typed launch profile, the engine's own choices, the model's shape ---
//
// A `ServeProfile` is what a person chooses; `servingArgs` turns it into `llama-server` arguments for the
// binary at hand (an option it does not list is left out; `--load-mode` where it has it, `--mlock` /
// `--no-mmap` where it is older). Nothing chosen is the phase-1 default: `--fit on` places the weights and
// picks the context from the memory free at start. The profile is remembered per model by the app's
// EngineStore (`profileOf` / `rememberProfile`), so serving a model again brings its choices back, and it
// is written beside the args in the route's `serve` block (`serve.profile`), so the page shows what runs.

export interface ServeProfile {
  /** Tokens of context. Absent: --fit chooses (the model's own when it fits). */
  contextSize?: number;
  /** The KV cache's type, K and V alike (`f16`, `q8_0`, `q4_0`…; the engine's `values["--cache-type-k"]`). Absent: f16. */
  kvCacheType?: string;
  /**
   * Where the weights go. "fit" (the default): llama.cpp measures and places them, leaving `fitTargetMiB`
   * free on each GPU (its default 1024). "manual": `gpuLayers` on the GPU (`-ngl`, "all" or a number) and,
   * for a mixture-of-experts model, the experts of the first `cpuMoeLayers` layers kept in system memory
   * (`--n-cpu-moe`, or `--cpu-moe` for "all") — --fit off.
   */
  placement?: { mode: "fit"; fitTargetMiB?: number } | { mode: "manual"; gpuLayers?: number | "all"; cpuMoeLayers?: number | "all" };
  flashAttention?: "on" | "off" | "auto";
  /** `--load-mode`: "mmap" (read from disk as needed), "mlock"/"mmap+mlock" (kept in memory), "none" (read wholly at start), "dio" (direct I/O). Absent: the engine's auto. */
  loadMode?: string;
  /** Server slots (`-np`): requests answered at once; the context is shared among them. Absent: auto. */
  parallel?: number;
  /** CPU threads (`-t`). Absent: llama.cpp's choice. */
  threads?: number;
  batchSize?: number;
  ubatchSize?: number;
  /** Serve the vision projector beside it when it has one. Default true. */
  vision?: boolean;
  /** Speculative decoding with a drafter (a `CachedGguf.drafters` path): `-md <model> --spec-type <type>`. */
  draft?: { model: string; type?: string; maxTokens?: number };
  /** Anything else, verbatim, after everything above. */
  extraArgs?: string[];
}

/** What one `llama-server` accepts: its options, and the values it lists for the ones that take a choice. */
export interface EngineCapabilities {
  /** Every option token `--help` lists (`--fit`, `-ncmoe`…). */
  flags: string[];
  /** For `--cache-type-k`, `--load-mode`, `--spec-type`, `--flash-attn`: the values `--help` lists. */
  values: Record<string, string[]>;
}

/** A GGUF's shape, read from its header: what the options page needs to say what a choice costs. */
export interface GgufInfo {
  /** `deepseek2`, `qwen3moe`, `llama`… */
  architecture: string;
  name?: string;
  /** The context it was trained for (`<arch>.context_length`). */
  contextLength?: number;
  blockCount?: number;
  embeddingLength?: number;
  headCount?: number;
  headCountKv?: number;
  keyLength?: number;
  valueLength?: number;
  /** MLA (DeepSeek): the compressed KV rank and the rope part, which set its cache size instead of heads × dims. */
  kvLoraRank?: number;
  ropeDimensionCount?: number;
  expertCount?: number;
  expertUsedCount?: number;
  /** Sliding-window attention's window, where some layers use it (their cache is the window, not the context). */
  slidingWindow?: number;
  /** A vision projector rather than a language model (`clip`). */
  projector?: boolean;
  /**
   * Its cache is smaller than heads × dims × context: compressed per layer, shared between layers
   * (DeepSeek V4's `compress_ratios`, `kv_source_layers`) or windowed. `kvCacheBytes` is then the most it could take.
   */
  compactCache?: boolean;
}
