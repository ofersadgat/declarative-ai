/**
 * WHICH SPEECH BUILDS COULD RUN HERE — the prebuilt speech servers, read off their GitHub releases and
 * ranked for one machine, as builds.ts does for llama.cpp.
 *
 *  - **whisper.cpp** (`ggml-org/whisper.cpp`): its binaries are on the nightly `bNNNN` pre-releases (the
 *    `v1.x` version tags carry none), so the newest release that HAS them is read off the list. Windows
 *    has a CPU zip and CUDA zips with their runtime inside; Linux a CPU tarball; macOS nothing (Homebrew's
 *    `whisper-server` is found instead).
 *  - **audio.cpp** (`unslothai/audio.cpp`): a bundle per platform and accelerator, each with eSpeak-ng
 *    linked in and its data beside it. Every asset must be named in the release's
 *    `audio-cpp-prebuilt-sha256.json` with the sha256 the download is checked against; one it does not
 *    cover is not offered. The CUDA bundles carry no CUDA runtime: on Windows the release's `cudart`
 *    archive goes beside one as a companion, unless Unsloth Studio's Python already has the libraries
 *    (then it starts with those folders ahead of its PATH, as Studio starts it).
 *
 * Reading the releases is unauthenticated unless a token is given (it only raises GitHub's rate limit).
 */
import { createLogger } from "@declarative-ai/log";
import type { GithubRelease } from "./builds.js";
import { libraryFolders } from "./found.js";
import type { EngineArch, EngineAsset, EngineBackend, EngineOs, GpuInfo, MachineInfo } from "./types.js";
import type { SpeechEngineBuild, SpeechEngineChoice, SpeechEngineKind } from "./speechTypes.js";

const log = createLogger("engine.engines.speechBuilds");

export const SPEECH_ENGINE_REPOS: Readonly<Record<SpeechEngineKind, { repo: string; source: string; label: string }>> = Object.freeze({
  whisper: { repo: "ggml-org/whisper.cpp", source: "ggml-org", label: "whisper.cpp" },
  audiocpp: { repo: "unslothai/audio.cpp", source: "unsloth", label: "audio.cpp" },
});

/** audio.cpp's `audio-cpp-prebuilt-sha256.json`: every asset of the release, with its sha256. */
export interface AudioCppShaIndex {
  release_tag?: string;
  artifacts: Record<string, { sha256: string; kind?: string }>;
}

/** audio.cpp's `audio-cpp-prebuilt-manifest.json`: what each bundle is built for. */
export interface AudioCppManifest {
  artifacts: {
    asset: string;
    kind?: string;
    backend?: string | null;
    accel?: string | null;
    runtime_line?: string | null;
    cuda_toolkit?: string | null;
    cuda_architectures?: string[] | null;
    espeak?: boolean | null;
  }[];
}

const SHA_INDEX = "audio-cpp-prebuilt-sha256.json";
const MANIFEST = "audio-cpp-prebuilt-manifest.json";
const USER_AGENT = "declarative-ai-engines";

/**
 * The CUDA libraries an audio.cpp CUDA bundle loads and does not carry, by runtime line and OS. Studio's
 * PyTorch has them (`torch/lib`) for the line it was installed with; the release's `cudart` archive has
 * them too.
 */
export const AUDIOCPP_CUDA_LIBRARIES: Readonly<Record<string, Partial<Record<EngineOs, string[]>>>> = Object.freeze({
  "12": {
    windows: ["cudart64_12.dll", "cublas64_12.dll", "cublasLt64_12.dll", "cufft64_11.dll"],
    linux: ["libcudart.so.12", "libcublas.so.12", "libcublasLt.so.12", "libcufft.so.11"],
  },
  "13": {
    windows: ["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll", "cufft64_12.dll"],
    linux: ["libcudart.so.13", "libcublas.so.13", "libcublasLt.so.13", "libcufft.so.12"],
  },
});

function assetOf(a: GithubRelease["assets"][number], sha256?: string): EngineAsset {
  const out: EngineAsset = { name: a.name, url: a.browser_download_url, size: a.size };
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? "")?.[1]?.toLowerCase();
  const sha = sha256?.toLowerCase() ?? digest;
  if (sha !== undefined) out.sha256 = sha;
  return out;
}

function makeBuild(
  kind: SpeechEngineKind,
  release: GithubRelease,
  parts: { os: EngineOs; arch: EngineArch; backend: EngineBackend; flavor: string },
  assets: EngineAsset[],
  extra: Pick<SpeechEngineBuild, "espeak" | "cuda"> = {},
): SpeechEngineBuild {
  const meta = SPEECH_ENGINE_REPOS[kind];
  const build: SpeechEngineBuild = {
    id: `${kind}:${meta.source}:${release.tag_name}:${parts.os}-${parts.arch}-${parts.flavor}`,
    kind,
    repo: meta.repo,
    tag: release.tag_name,
    os: parts.os,
    arch: parts.arch,
    backend: parts.backend,
    flavor: parts.flavor,
    assets,
    sizeBytes: assets.reduce((n, a) => n + a.size, 0),
  };
  if (release.published_at !== undefined) build.publishedAt = release.published_at;
  if (extra.espeak !== undefined) build.espeak = extra.espeak;
  if (extra.cuda !== undefined) build.cuda = extra.cuda;
  return build;
}

/**
 * whisper.cpp's builds in one release. Pure. Only `whisper-server`'s desktop builds: not 32-bit Windows,
 * not the OpenBLAS variants (the plain CPU build is as fast for the server), not Adreno's OpenCL, not the
 * Apple framework.
 */
export function parseWhisperRelease(release: GithubRelease): SpeechEngineBuild[] {
  const builds: SpeechEngineBuild[] = [];
  for (const a of release.assets) {
    let parts: { os: EngineOs; arch: EngineArch; backend: EngineBackend; flavor: string } | undefined;
    let cuda: string | undefined;
    let m: RegExpExecArray | null;
    if (a.name === "whisper-bin-x64.zip") parts = { os: "windows", arch: "x64", backend: "cpu", flavor: "cpu" };
    else if ((m = /^whisper-bin-win-cpu-(x64|arm64)\.zip$/.exec(a.name)) !== null) parts = { os: "windows", arch: m[1] as EngineArch, backend: "cpu", flavor: "cpu" };
    else if ((m = /^whisper-bin-win-cuda-([\d.]+)-(x64|arm64)\.zip$/.exec(a.name)) !== null || (m = /^whisper-cublas-([\d.]+)-bin-(x64|arm64)\.zip$/.exec(a.name)) !== null) {
      cuda = m[1]!;
      parts = { os: "windows", arch: m[2] as EngineArch, backend: "cuda", flavor: `cuda-${cuda}` };
    } else if ((m = /^whisper-bin-ubuntu-(x64|arm64)\.tar\.gz$/.exec(a.name)) !== null) parts = { os: "linux", arch: m[1] as EngineArch, backend: "cpu", flavor: "cpu" };
    if (parts === undefined) continue;
    // Two spellings of one build in one release: the first wins.
    if (builds.some((b) => b.os === parts!.os && b.arch === parts!.arch && b.flavor === parts!.flavor)) continue;
    builds.push(makeBuild("whisper", release, parts, [assetOf(a)], cuda !== undefined ? { cuda: { version: cuda } } : {}));
  }
  return builds;
}

const AUDIO_OS: Record<string, EngineOs> = { windows: "windows", ubuntu: "linux", linux: "linux", macos: "macos" };

/** `75-real` → 75; the lowest, and the highest when no `-virtual` (PTX) entry lets newer cards JIT. */
function smRange(archs: readonly string[] | null | undefined): { minSm?: number; maxSm?: number } {
  if (archs === null || archs === undefined || archs.length === 0) return {};
  const nums = archs.map((a) => Number(/^(\d+)/.exec(a)?.[1])).filter((n) => Number.isFinite(n));
  if (nums.length === 0) return {};
  const out: { minSm?: number; maxSm?: number } = { minSm: Math.min(...nums) };
  if (!archs.some((a) => /virtual/.test(a))) out.maxSm = Math.max(...nums);
  return out;
}

/**
 * audio.cpp's builds in one release, every asset checked against the release's sha256 index. Pure: the
 * index and the manifest are handed in by whoever fetched them. Without an index nothing is offered: a
 * bundle no index vouches for is not installed.
 */
export function parseAudioCppRelease(release: GithubRelease, index: AudioCppShaIndex | undefined, manifest?: AudioCppManifest): SpeechEngineBuild[] {
  if (index === undefined || typeof index.artifacts !== "object" || index.artifacts === null) return [];
  const tag = release.tag_name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const binName = new RegExp(`^audio-${tag}-bin-(windows|ubuntu|macos)-(x64|arm64)-(.+)\\.(?:zip|tar\\.gz)$`);
  const companionName = new RegExp(`^audio-${tag}-(cudart|cufft)-(windows|ubuntu)-(x64|arm64)-(.+)\\.(?:zip|tar\\.gz)$`);
  /** An asset the index covers, with the index's sha256; undefined (and a log line) otherwise. */
  const vouched = (a: GithubRelease["assets"][number]): EngineAsset | undefined => {
    const sha = index.artifacts[a.name]?.sha256?.toLowerCase();
    if (sha === undefined || !/^[0-9a-f]{64}$/.test(sha)) {
      log.debug("audio.cpp asset not in the release's sha256 index; not offered", { asset: a.name });
      return undefined;
    }
    const digest = /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? "")?.[1]?.toLowerCase();
    if (digest !== undefined && digest !== sha) {
      log.warn("audio.cpp asset's GitHub digest disagrees with the release's sha256 index; not offered", { asset: a.name });
      return undefined;
    }
    return assetOf(a, sha);
  };

  const companions = release.assets
    .map((a) => ({ a, m: companionName.exec(a.name) }))
    .filter((x): x is { a: GithubRelease["assets"][number]; m: RegExpExecArray } => x.m !== null);

  const builds: SpeechEngineBuild[] = [];
  for (const a of release.assets) {
    const m = binName.exec(a.name);
    if (m === null) continue;
    const os = AUDIO_OS[m[1] ?? ""];
    const arch = m[2] as EngineArch;
    const flavor = m[3] ?? "";
    if (os === undefined) continue;
    const bin = vouched(a);
    if (bin === undefined) continue;
    const entry = manifest?.artifacts.find((x) => x.asset === a.name);
    const backend: EngineBackend | undefined =
      entry?.backend === "cuda" || /^cuda/.test(flavor)
        ? "cuda"
        : entry?.backend === "vulkan" || /^vulkan/.test(flavor)
          ? "vulkan"
          : entry?.backend === "metal" || (flavor === "metal" && arch === "arm64")
            ? "metal"
            : entry?.backend === "cpu" || /^cpu/.test(flavor) || flavor === "metal"
              ? "cpu"
              : undefined;
    if (backend === undefined) continue;
    const assets = [bin];
    const extra: Pick<SpeechEngineBuild, "espeak" | "cuda"> = {};
    if (entry?.espeak !== undefined && entry.espeak !== null) extra.espeak = entry.espeak;
    else extra.espeak = true; // every audio.cpp bundle Unsloth publishes links eSpeak-ng
    if (backend === "cuda") {
      const line = /^cuda(\d+)/.exec(flavor)?.[1] ?? /(\d+)/.exec(entry?.runtime_line ?? "")?.[1];
      if (line === undefined) continue;
      extra.cuda = { version: entry?.cuda_toolkit ?? line, ...smRange(entry?.cuda_architectures) };
      // Its runtime (and on arm64 cuFFT, separately) beside it, when the release has them for it.
      for (const { a: c, m: cm } of companions) {
        if (AUDIO_OS[cm[2] ?? ""] === os && cm[3] === arch && cm[4] === flavor) {
          const companion = vouched(c);
          if (companion !== undefined) assets.push(companion);
        }
      }
    }
    builds.push(makeBuild("audiocpp", release, { os, arch, backend, flavor }, assets, extra));
  }
  return builds;
}

async function getJson<T>(url: string, fetchImpl: typeof fetch, signal: AbortSignal | undefined, accept: string, token?: string): Promise<T> {
  const headers: Record<string, string> = { Accept: accept, "User-Agent": USER_AGENT };
  // Only GitHub's API is given the token: a release asset is a redirect to a storage host.
  if (token !== undefined && token.length > 0 && url.startsWith("https://api.github.com/")) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetchImpl(url, { headers, ...(signal !== undefined ? { signal } : {}) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let message: string | undefined;
    try {
      message = (JSON.parse(body) as { message?: string }).message;
    } catch {
      message = undefined;
    }
    throw new Error(`GitHub answered ${res.status} for ${url}${message !== undefined ? `: ${message}` : ""}`);
  }
  return (await res.json()) as T;
}

async function releasesOf(repo: string, fetchImpl: typeof fetch, signal: AbortSignal | undefined, token?: string): Promise<GithubRelease[]> {
  const releases = await getJson<GithubRelease[]>(`https://api.github.com/repos/${repo}/releases?per_page=10`, fetchImpl, signal, "application/vnd.github+json", token);
  if (!Array.isArray(releases)) throw new Error(`GitHub did not list ${repo}'s releases`);
  return releases
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (b.r.published_at ?? "").localeCompare(a.r.published_at ?? "") || a.i - b.i)
    .map(({ r }) => r);
}

export interface ListSpeechBuildsOptions {
  fetch?: typeof fetch;
  /** A GitHub token: raises the rate limit; never sent anywhere but GitHub's API. */
  token?: string;
  kinds?: SpeechEngineKind[];
  signal?: AbortSignal;
}

/**
 * Every build the newest binary release of each speech server publishes. A kind whose releases cannot
 * be read is left out with a log line when the other was read; when none could be, the first failure
 * is thrown.
 */
export async function listSpeechEngineBuilds(options: ListSpeechBuildsOptions = {}): Promise<SpeechEngineBuild[]> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { signal, token } = options;
  const kinds = options.kinds ?? (["whisper", "audiocpp"] as SpeechEngineKind[]);
  const readers: Record<SpeechEngineKind, () => Promise<SpeechEngineBuild[]>> = {
    whisper: async () => {
      for (const release of await releasesOf(SPEECH_ENGINE_REPOS.whisper.repo, fetchImpl, signal, token)) {
        const builds = parseWhisperRelease(release);
        if (builds.length > 0) return builds;
      }
      return [];
    },
    audiocpp: async () => {
      for (const release of await releasesOf(SPEECH_ENGINE_REPOS.audiocpp.repo, fetchImpl, signal, token)) {
        const indexAsset = release.assets.find((a) => a.name === SHA_INDEX);
        if (indexAsset === undefined) continue;
        const index = await getJson<AudioCppShaIndex>(indexAsset.browser_download_url, fetchImpl, signal, "application/json");
        let manifest: AudioCppManifest | undefined;
        const manifestAsset = release.assets.find((a) => a.name === MANIFEST);
        if (manifestAsset !== undefined) {
          try {
            manifest = await getJson<AudioCppManifest>(manifestAsset.browser_download_url, fetchImpl, signal, "application/json");
            if (!Array.isArray(manifest?.artifacts)) manifest = undefined;
          } catch (error) {
            log.warn("could not read audio.cpp's prebuilt manifest; its builds are listed by name", { error: String(error) });
          }
        }
        const builds = parseAudioCppRelease(release, index, manifest);
        if (builds.length > 0) return builds;
      }
      return [];
    },
  };
  const results = await Promise.allSettled(kinds.map((k) => readers[k]()));
  const builds: SpeechEngineBuild[] = [];
  const failures: unknown[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") builds.push(...r.value);
    else {
      failures.push(r.reason);
      log.warn("could not read a speech engine's releases", { kind: kinds[i], error: String(r.reason) });
    }
  });
  if (failures.length > 0 && failures.length === kinds.length) throw failures[0];
  return builds;
}

// --- choosing ---

const majorOf = (version: string): number => Number(version.split(".")[0]);

function smOf(gpu: GpuInfo | undefined): number | undefined {
  const n = Number(gpu?.computeCapability);
  return gpu?.computeCapability !== undefined && Number.isFinite(n) ? Math.round(n * 10) : undefined;
}

function shortName(gpu: GpuInfo): string {
  return gpu.name.replace(/^(NVIDIA\s+)?(GeForce\s+)?/i, "").replace(/^(AMD\s+)/i, "").trim() || gpu.name;
}

const VENDOR_ORDER: GpuInfo["vendor"][] = ["nvidia", "amd", "intel", "apple", "other"];
function primaryGpu(machine: MachineInfo): GpuInfo | undefined {
  return [...machine.gpus].sort((a, b) => VENDOR_ORDER.indexOf(a.vendor) - VENDOR_ORDER.indexOf(b.vendor) || (smOf(b) ?? 0) - (smOf(a) ?? 0))[0];
}

const mb = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

export interface ChooseSpeechBuildsOptions {
  /**
   * The user's home: when Unsloth Studio's Python there has a CUDA bundle's libraries, that bundle is
   * offered without its `cudart` companion (and started with those folders on its PATH, as findSpeechEngines
   * reports it). Absent: the companion stays.
   */
  home?: string;
  /** Defaults to this process's (it names the libraries looked for). */
  platform?: NodeJS.Platform;
}

interface Ranked {
  build: SpeechEngineBuild;
  rank: number;
  why: string;
}

/** The folders of Studio's Python holding every CUDA library a bundle of this line needs, or undefined. */
export function studioCudaFolders(home: string, os: EngineOs, line: string, platform: NodeJS.Platform = process.platform): string[] | undefined {
  const libs = AUDIOCPP_CUDA_LIBRARIES[line]?.[os];
  if (libs === undefined) return undefined;
  return libraryFolders(home, platform, libs);
}

function rankWhisper(builds: SpeechEngineBuild[], machine: MachineInfo, gpu: GpuInfo | undefined): Ranked[] {
  const ranked: Ranked[] = [];
  const cpuWhy = machine.os === "linux" ? "The processor: whisper.cpp publishes only a CPU build for Linux; fine for the small models" : "The processor alone: fine for the small models";
  if (gpu?.vendor === "nvidia") {
    const sm = smOf(gpu);
    const driverMajor = gpu.cudaVersion !== undefined ? majorOf(gpu.cudaVersion) : undefined;
    const runs = (b: SpeechEngineBuild): boolean => {
      const major = majorOf(b.cuda?.version ?? "0");
      if (driverMajor !== undefined && major > driverMajor) return false;
      if (major >= 13 && sm !== undefined && sm < 75) return false;
      return true;
    };
    const cuda = builds
      .filter((b) => b.backend === "cuda" && runs(b))
      .sort((a, b) => majorOf(b.cuda?.version ?? "0") - majorOf(a.cuda?.version ?? "0"));
    cuda.forEach((build, i) =>
      ranked.push({
        build,
        rank: 10 + i,
        why:
          i === 0
            ? `CUDA ${build.cuda?.version ?? ""} for your ${shortName(gpu)}${gpu.cudaVersion !== undefined ? ` and its driver's CUDA ${gpu.cudaVersion}` : ""}; its runtime is inside (${mb(build.sizeBytes)})`
            : `CUDA ${build.cuda?.version ?? ""}, an older runtime, if the newer one will not start`,
      }),
    );
    for (const build of builds) if (build.backend === "cpu") ranked.push({ build, rank: 50, why: `The processor alone (${mb(build.sizeBytes)}), if the CUDA build will not start` });
  } else {
    for (const build of builds) if (build.backend === "cpu") ranked.push({ build, rank: 10, why: cpuWhy });
  }
  return ranked;
}

function rankAudioCpp(builds: SpeechEngineBuild[], machine: MachineInfo, gpu: GpuInfo | undefined, options: ChooseSpeechBuildsOptions): Ranked[] {
  const ranked: Ranked[] = [];
  const platform = options.platform ?? process.platform;
  const cpu = (rank: number, prefix: string) => {
    for (const build of builds) {
      if (build.backend !== "cpu") continue;
      if (build.flavor === "cpu-portable") ranked.push({ build, rank: rank + 1, why: "The processor, built for older processors the ordinary build does not start on" });
      else ranked.push({ build, rank, why: prefix });
    }
  };

  if (machine.os === "macos") {
    for (const build of builds) {
      if (build.backend === "metal") ranked.push({ build, rank: 10, why: `Metal, on ${gpu?.name ?? "this Mac"}'s GPU` });
      else if (build.backend === "cpu") ranked.push({ build, rank: 20, why: "The processor: an Intel Mac's GPU is not used" });
    }
    return ranked;
  }

  if (gpu?.vendor === "nvidia") {
    const sm = smOf(gpu);
    const driverMajor = gpu.cudaVersion !== undefined ? majorOf(gpu.cudaVersion) : undefined;
    const name = shortName(gpu);
    const covers = (b: SpeechEngineBuild): boolean => {
      const line = majorOf(b.cuda?.version ?? "0");
      if (driverMajor !== undefined && line > driverMajor) return false;
      // audio.cpp's CUDA bundles start at compute 7.5 (Turing).
      if (sm === undefined || sm < 75) return false;
      if (b.cuda?.minSm !== undefined && sm < b.cuda.minSm) return false;
      if (b.cuda?.maxSm !== undefined && sm > b.cuda.maxSm) return false;
      return true;
    };
    const cuda = builds.filter((b) => b.backend === "cuda" && covers(b)).sort((a, b) => majorOf(b.cuda?.version ?? "0") - majorOf(a.cuda?.version ?? "0"));
    cuda.forEach((original, i) => {
      const line = String(majorOf(original.cuda?.version ?? "0"));
      const studio = options.home !== undefined ? studioCudaFolders(options.home, machine.os, line, platform) : undefined;
      let build = original;
      let runtime: string;
      if (studio !== undefined) {
        const assets = original.assets.slice(0, 1);
        build = { ...original, assets, sizeBytes: assets.reduce((n, a) => n + a.size, 0) };
        runtime = "with the CUDA runtime Unsloth Studio already has";
      } else if (original.assets.length > 1) {
        runtime = `its CUDA runtime comes with it (${mb(original.sizeBytes)} in all)`;
      } else {
        runtime = `it needs CUDA ${line}'s runtime libraries on this machine, which were not found`;
      }
      const usable = studio !== undefined || original.assets.length > 1;
      ranked.push({
        build,
        rank: usable ? 10 + i : 35 + i,
        why: `CUDA ${line} for your ${name} (compute ${gpu.computeCapability ?? "?"})${gpu.cudaVersion !== undefined ? ` and its driver's CUDA ${gpu.cudaVersion}` : ""}; ${runtime}`,
      });
    });
    for (const build of builds) if (build.backend === "vulkan") ranked.push({ build, rank: 30, why: `Vulkan, through your ${name}'s ordinary graphics driver; slower than CUDA` });
    cpu(50, "The processor alone, if no GPU build will start");
    return ranked;
  }

  if (gpu?.vendor === "amd") {
    for (const build of builds) if (build.backend === "vulkan") ranked.push({ build, rank: 10, why: `Vulkan, through your ${shortName(gpu)}'s ordinary graphics driver` });
    cpu(50, "The processor alone, if the Vulkan build will not start");
    return ranked;
  }

  cpu(10, "No GPU audio.cpp uses well was found: it runs on the processor");
  if (gpu !== undefined) for (const build of builds) if (build.backend === "vulkan") ranked.push({ build, rank: 20, why: `Vulkan, in case ${gpu.name} can run it` });
  return ranked;
}

/**
 * The builds that run on this machine, per kind: whisper.cpp's first, then audio.cpp's, each kind's
 * best first and recommended, every choice saying why in a line.
 *
 * whisper.cpp: on NVIDIA the newest CUDA build its driver runs, else the processor. audio.cpp: on NVIDIA
 * (compute 7.5 and up) the newest CUDA line the driver runs (13 before 12), then Vulkan, then the
 * processor; on AMD Vulkan; on Apple silicon Metal; otherwise the processor (`cpu`, then
 * `cpu-portable`).
 */
export function chooseSpeechEngineBuilds(builds: SpeechEngineBuild[], machine: MachineInfo, options: ChooseSpeechBuildsOptions = {}): SpeechEngineChoice[] {
  const here = builds.filter((b) => b.os === machine.os && b.arch === machine.arch);
  const gpu = primaryGpu(machine);
  const out: SpeechEngineChoice[] = [];
  for (const kind of ["whisper", "audiocpp"] as SpeechEngineKind[]) {
    const mine = here.filter((b) => b.kind === kind);
    const ranked = kind === "whisper" ? rankWhisper(mine, machine, gpu) : rankAudioCpp(mine, machine, gpu, options);
    const seen = new Set<string>();
    ranked
      .sort((a, b) => a.rank - b.rank || (b.build.publishedAt ?? "").localeCompare(a.build.publishedAt ?? ""))
      .filter((r) => (seen.has(r.build.id) ? false : (seen.add(r.build.id), true)))
      .forEach((r, i) => out.push({ build: r.build, recommended: i === 0, why: r.why }));
  }
  return out;
}

const BACKEND_WORDS: Record<EngineBackend, string> = {
  cuda: "CUDA",
  vulkan: "Vulkan",
  cpu: "CPU",
  metal: "Metal",
  rocm: "ROCm",
  sycl: "SYCL",
  openvino: "OpenVINO",
  opencl: "OpenCL",
};

/** `whisper.cpp b5907 · CUDA 12.4.0`, `audio.cpp v0.9.8-mr3-acemusic-unsloth.1 · CUDA 13`, `… · CPU (portable)`. */
export function speechBuildLabel(build: SpeechEngineBuild): string {
  let what = BACKEND_WORDS[build.backend];
  if (build.backend === "cuda" && build.cuda !== undefined) what = build.kind === "whisper" ? `CUDA ${build.cuda.version}` : `CUDA ${majorOf(build.cuda.version)}`;
  if (build.flavor === "cpu-portable") what = "CPU (portable)";
  return `${SPEECH_ENGINE_REPOS[build.kind].label} ${build.tag} · ${what}`;
}
