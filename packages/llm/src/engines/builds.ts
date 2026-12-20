/**
 * WHICH BUILDS COULD RUN HERE — the prebuilt `llama-server`s llama.cpp publishes, read off GitHub
 * releases and ranked for one machine.
 *
 * Two publishers, both on GitHub:
 *
 *  - **ggml-org/llama.cpp**, llama.cpp's own: a release every few hours (`b13526`), every backend, and
 *    the CUDA runtime as separate `cudart-…` archives. Its binary releases are flagged PRERELEASE and
 *    its "latest" release is a non-binary one (`v1.2.0`, one asset), so `/releases/latest` is the wrong
 *    question: the newest release that HAS binaries is read off the list instead.
 *  - **unslothai/llama.cpp**, Unsloth's fork: upstream plus pull requests merged ahead of it, which
 *    some new architectures need before upstream loads them. Its CUDA builds are split by the compute
 *    capabilities they carry kernels for (a manifest asset says which), and they do NOT bundle the CUDA
 *    runtime, so each is given ggml-org's matching `cudart` archive as a companion: a CUDA 13.5 runtime
 *    runs a binary built with 13.3, the major is what has to agree.
 *
 * Reading the releases is unauthenticated, as a plain client: no token, nothing about the person. Sixty
 * requests an hour is plenty for a page that lists builds, and one listing takes at most five.
 */
import { createLogger } from "@declarative-ai/log";
import {
  ENGINE_SOURCES,
  type EngineArch,
  type EngineAsset,
  type EngineBackend,
  type EngineBuild,
  type EngineChoice,
  type EngineOs,
  type EngineSource,
  type GpuInfo,
  type MachineInfo,
} from "./types.js";

const log = createLogger("engine.providers.engines.builds");

/** A GitHub release, as the REST API returns it: only what is read here. */
export interface GithubRelease {
  tag_name: string;
  published_at?: string;
  prerelease?: boolean;
  assets: { name: string; browser_download_url: string; size: number; digest?: string | null }[];
}

/** Unsloth's `llama-prebuilt-manifest.json`: which compute capabilities each CUDA build carries. Fields
 *  that do not apply to an artifact are null in the file. */
export interface UnslothManifest {
  artifacts: {
    asset_name: string;
    install_kind?: string | null;
    bundle_profile?: string | null;
    runtime_line?: string | null;
    coverage_class?: string | null;
    supported_sms?: string[] | null;
    min_sm?: number | null;
    max_sm?: number | null;
    rank?: number | null;
    toolkit_version?: string | null;
  }[];
}

const MANIFEST_ASSET = "llama-prebuilt-manifest.json";

function asset(a: GithubRelease["assets"][number]): EngineAsset {
  const out: EngineAsset = { name: a.name, url: a.browser_download_url, size: a.size };
  const sha = /^sha256:([0-9a-f]{64})$/i.exec(a.digest ?? "")?.[1];
  if (sha !== undefined) out.sha256 = sha.toLowerCase();
  return out;
}

const OS_WORDS: Record<string, EngineOs> = { win: "windows", windows: "windows", ubuntu: "linux", linux: "linux", macos: "macos" };

/** The backend a variant word names, or undefined for one that is not a desktop `llama-server` build
 *  (Snapdragon's Hexagon, Adreno's OpenCL, IBM's zDNN). */
function backendOf(flavor: string, os: EngineOs, arch: EngineArch): EngineBackend | undefined {
  if (flavor === "") return os === "macos" && arch === "arm64" ? "metal" : "cpu";
  if (flavor === "cpu") return "cpu";
  if (/^cuda/.test(flavor)) return "cuda";
  if (flavor === "vulkan") return "vulkan";
  if (/^(rocm|hip)\b/.test(flavor)) return "rocm";
  if (/^sycl\b/.test(flavor)) return "sycl";
  if (/^openvino\b/.test(flavor)) return "openvino";
  return undefined;
}

/** `<os>-[<variant>-]<arch>` (ggml-org's order) into its parts, or undefined for a build not run here. */
function parseUpstreamPlatform(platform: string): { os: EngineOs; arch: EngineArch; flavor: string } | undefined {
  const words = platform.split("-");
  const os = OS_WORDS[words[0] ?? ""];
  const arch = words[words.length - 1];
  if (os === undefined || (arch !== "x64" && arch !== "arm64") || words.length < 2) return undefined;
  return { os, arch, flavor: words.slice(1, -1).join("-") };
}

/** A major version's number, `13` of `13.5`. */
const majorOf = (version: string): number => Number(version.split(".")[0]);

/**
 * The CUDA runtime archive a CUDA build needs beside it: the same version on Windows (ggml-org) and on
 * Linux, else (Unsloth's, built with a toolkit ggml-org does not ship a runtime for) the newest runtime
 * with the same major. Undefined when the release has none for this platform.
 */
function cudaRuntimeFor(runtimes: readonly EngineAsset[], os: EngineOs, arch: EngineArch, version: string, exact: boolean): EngineAsset | undefined {
  const osWord = os === "windows" ? "win" : os === "linux" ? "ubuntu" : undefined;
  if (osWord === undefined) return undefined;
  const fitting = runtimes
    .map((rt) => ({ rt, m: new RegExp(`^cudart-llama-(?:[^-]+-)?bin-${osWord}-cuda-([\\d.]+)-${arch}\\.(?:zip|tar\\.gz)$`).exec(rt.name) }))
    .filter((x): x is { rt: EngineAsset; m: RegExpExecArray } => x.m !== null)
    .map(({ rt, m }) => ({ rt, version: m[1] ?? "" }))
    .filter((x) => (exact ? x.version === version : majorOf(x.version) === majorOf(version)))
    .sort((a, b) => compareVersions(b.version, a.version));
  return fitting[0]?.rt;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function makeBuild(
  source: EngineSource,
  release: GithubRelease,
  parts: { os: EngineOs; arch: EngineArch; flavor: string; backend: EngineBackend },
  assets: EngineAsset[],
  extra: Pick<EngineBuild, "cuda" | "gfx">,
): EngineBuild {
  // A bare `ubuntu-x64` names no variant; the id still says which it is.
  const flavor = parts.flavor || (parts.backend === "metal" ? "metal" : "cpu");
  const build: EngineBuild = {
    id: `${source}:${release.tag_name}:${parts.os}-${parts.arch}-${flavor}`,
    source,
    tag: release.tag_name,
    os: parts.os,
    arch: parts.arch,
    backend: parts.backend,
    flavor,
    assets,
    sizeBytes: assets.reduce((n, a) => n + a.size, 0),
  };
  if (release.published_at !== undefined) build.publishedAt = release.published_at;
  if (extra.cuda !== undefined) build.cuda = extra.cuda;
  if (extra.gfx !== undefined) build.gfx = extra.gfx;
  return build;
}

/** A manifest artifact by its asset's name, or failing that by the `<os>-<arch>-<flavor>.<ext>` it
 *  ends with, so a manifest whose tag spelling drifted from the release's still applies. */
function manifestEntry(manifest: UnslothManifest | undefined, name: string): UnslothManifest["artifacts"][number] | undefined {
  if (manifest === undefined) return undefined;
  const exact = manifest.artifacts.find((a) => a.asset_name === name);
  if (exact !== undefined) return exact;
  const tail = /-((?:windows|linux|macos)-(?:x64|arm64)-.+)$/.exec(name)?.[1];
  return tail === undefined ? undefined : manifest.artifacts.find((a) => a.asset_name.endsWith(`-${tail}`));
}

/**
 * The builds in one release, each with every file it takes. Pure: the manifest (Unsloth's compute
 * ranges) and the CUDA runtimes (ggml-org's `cudart` archives, for Unsloth's CUDA builds) are handed
 * in by whoever fetched them. Anything that is not a desktop `llama-server` build is left out: Android,
 * Snapdragon, s390x, the web UI, the Apple framework, sources and checksum lists.
 */
export function parseEngineRelease(
  source: EngineSource,
  release: GithubRelease,
  options: { manifest?: UnslothManifest; cudaRuntimes?: EngineAsset[] } = {},
): EngineBuild[] {
  const tag = release.tag_name;
  const own = release.assets.map(asset);
  const runtimes = [...own.filter((a) => a.name.startsWith("cudart-")), ...(options.cudaRuntimes ?? [])];
  const builds: EngineBuild[] = [];
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const upstreamName = new RegExp(`^llama-${escapedTag}-bin-(.+)\\.(?:zip|tar\\.gz)$`);
  const unslothName = new RegExp(`^app-${escapedTag}-(windows|linux|macos)-(x64|arm64)-(.+)\\.(?:zip|tar\\.gz)$`);

  for (const a of own) {
    const upstream = upstreamName.exec(a.name);
    if (upstream !== null) {
      const parts = parseUpstreamPlatform(upstream[1] ?? "");
      if (parts === undefined) continue;
      const backend = backendOf(parts.flavor, parts.os, parts.arch);
      if (backend === undefined) continue;
      const assets = [a];
      let cuda: EngineBuild["cuda"];
      if (backend === "cuda") {
        const version = /^cuda-([\d.]+)$/.exec(parts.flavor)?.[1];
        if (version === undefined) continue;
        cuda = { version };
        const runtime = cudaRuntimeFor(runtimes, parts.os, parts.arch, version, true);
        if (runtime !== undefined) assets.push(runtime);
      }
      builds.push(makeBuild(source, release, { ...parts, backend }, assets, { cuda }));
      continue;
    }
    const unsloth = unslothName.exec(a.name);
    if (unsloth !== null) {
      const os = OS_WORDS[unsloth[1] ?? ""];
      const arch = unsloth[2] as EngineArch;
      const flavor = unsloth[3] ?? "";
      if (os === undefined) continue;
      const backend = backendOf(flavor, os, arch);
      if (backend === undefined) continue;
      const assets = [a];
      const extra: Pick<EngineBuild, "cuda" | "gfx"> = {};
      if (backend === "cuda") {
        const major = /^cuda(\d+)/.exec(flavor)?.[1];
        if (major === undefined) continue;
        const entry = manifestEntry(options.manifest, a.name);
        const cuda: NonNullable<EngineBuild["cuda"]> = { version: entry?.toolkit_version ?? major };
        if (typeof entry?.min_sm === "number") cuda.minSm = entry.min_sm;
        if (typeof entry?.max_sm === "number") cuda.maxSm = entry.max_sm;
        extra.cuda = cuda;
        const runtime = cudaRuntimeFor(runtimes, os, arch, major, false);
        if (runtime !== undefined) assets.push(runtime);
      }
      if (backend === "rocm") {
        const gfx = /^rocm-(gfx[0-9a-zA-Z]+)$/.exec(flavor)?.[1];
        if (gfx !== undefined) extra.gfx = gfx;
      }
      builds.push(makeBuild(source, release, { os, arch, flavor, backend }, assets, extra));
    }
  }
  return builds;
}

const USER_AGENT = "declarative-ai-engines";

async function getJson<T>(url: string, fetchImpl: typeof fetch, signal: AbortSignal | undefined, accept: string): Promise<T> {
  const res = await fetchImpl(url, { headers: { Accept: accept, "User-Agent": USER_AGENT }, ...(signal !== undefined ? { signal } : {}) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const message = (() => {
      try {
        return (JSON.parse(body) as { message?: string }).message;
      } catch {
        return undefined;
      }
    })();
    throw new Error(`GitHub answered ${res.status} for ${url}${message !== undefined ? `: ${message}` : ""}`);
  }
  return (await res.json()) as T;
}

/** The releases, newest PUBLISHED first: GitHub lists by creation, and a fork's tags are made before
 *  the builds behind them finish, so the list order and the publishing order differ. */
async function releasesOf(source: EngineSource, fetchImpl: typeof fetch, signal: AbortSignal | undefined): Promise<GithubRelease[]> {
  const repo = ENGINE_SOURCES[source].repo;
  const releases = await getJson<GithubRelease[]>(`https://api.github.com/repos/${repo}/releases?per_page=10`, fetchImpl, signal, "application/vnd.github+json");
  return releases
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (b.r.published_at ?? "").localeCompare(a.r.published_at ?? "") || a.i - b.i)
    .map(({ r }) => r);
}

/**
 * Every build the newest binary release of each source publishes (default both), read from GitHub.
 *
 * ggml-org's releases are fetched even when only Unsloth's are asked for: Unsloth's CUDA builds need
 * its `cudart` archives. Unsloth's manifest is fetched beside its release; without it (a release that
 * has none, a failed download) its CUDA builds are listed by name alone, with no compute range.
 */
export async function listEngineBuilds(options: { sources?: EngineSource[]; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<EngineBuild[]> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const signal = options.signal;
  const sources = options.sources ?? (Object.keys(ENGINE_SOURCES) as EngineSource[]);
  const builds: EngineBuild[] = [];

  let upstream: { release: GithubRelease; builds: EngineBuild[] } | undefined;
  if (sources.length > 0) {
    try {
      for (const release of await releasesOf("ggml-org", fetchImpl, signal)) {
        const parsed = parseEngineRelease("ggml-org", release);
        if (parsed.length > 0) {
          upstream = { release, builds: parsed };
          break;
        }
      }
    } catch (err) {
      // Asked for, its failure is the answer; fetched only for Unsloth's runtimes, it is a missing
      // companion and a log line.
      if (sources.includes("ggml-org")) throw err;
      log.warn("could not read llama.cpp's releases for the CUDA runtimes Unsloth's builds need", { error: String(err) });
    }
    if (sources.includes("ggml-org") && upstream !== undefined) builds.push(...upstream.builds);
  }

  if (sources.includes("unsloth")) {
    const cudaRuntimes = (upstream?.release.assets ?? []).filter((a) => a.name.startsWith("cudart-")).map(asset);
    for (const release of await releasesOf("unsloth", fetchImpl, signal)) {
      if (parseEngineRelease("unsloth", release).length === 0) continue;
      let manifest: UnslothManifest | undefined;
      const manifestAsset = release.assets.find((a) => a.name === MANIFEST_ASSET);
      if (manifestAsset !== undefined) {
        try {
          manifest = await getJson<UnslothManifest>(manifestAsset.browser_download_url, fetchImpl, signal, "application/json");
          if (!Array.isArray(manifest?.artifacts)) manifest = undefined;
        } catch (err) {
          log.warn("could not read Unsloth's prebuilt manifest; its CUDA builds are listed without compute ranges", { error: String(err) });
        }
      }
      builds.push(...parseEngineRelease("unsloth", release, { ...(manifest !== undefined ? { manifest } : {}), cudaRuntimes }));
      break;
    }
  }
  return builds;
}

/** `8.9` → 89, the form Unsloth's manifest counts in. */
function smOf(gpu: GpuInfo | undefined): number | undefined {
  const cc = gpu?.computeCapability;
  if (cc === undefined) return undefined;
  const n = Number(cc);
  return Number.isFinite(n) ? Math.round(n * 10) : undefined;
}

const smText = (sm: number): string => `${Math.floor(sm / 10)}.${sm % 10}`;

/** A GPU's name without its maker's prefix: "RTX 4090", not "NVIDIA GeForce RTX 4090". */
function shortName(gpu: GpuInfo): string {
  return gpu.name.replace(/^(NVIDIA\s+)?(GeForce\s+)?/i, "").replace(/^(AMD\s+)/i, "").replace(/^Intel\(R\)\s+/i, "").trim() || gpu.name;
}

const VENDOR_ORDER: GpuInfo["vendor"][] = ["nvidia", "amd", "intel", "apple", "other"];

/** The GPU the choice is made for: the vendor that runs llama.cpp best, then (among NVIDIA's) the most
 *  capable. A desktop with an Intel iGPU beside an RTX card is chosen for as the RTX card. */
function primaryGpu(machine: MachineInfo): GpuInfo | undefined {
  return [...machine.gpus].sort((a, b) => VENDOR_ORDER.indexOf(a.vendor) - VENDOR_ORDER.indexOf(b.vendor) || (smOf(b) ?? 0) - (smOf(a) ?? 0))[0];
}

/** Unsloth's CUDA coverage, best first: a build for a band of cards beats the one-size-fits-all
 *  portable bundle, and legacy (Pascal and older) is only for cards nothing else covers. */
const COVERAGE_ORDER = ["older", "newer", "portable", "legacy"];
const coverageOf = (flavor: string): number => {
  const i = COVERAGE_ORDER.indexOf(/^cuda\d+-(.+)$/.exec(flavor)?.[1] ?? "");
  return i < 0 ? COVERAGE_ORDER.length : i;
};

/** `gfx110X` covers gfx1100–gfx110f: Unsloth's names end in `X` for "any of this family". */
function gfxMatches(pattern: string, gfx: string): boolean {
  const escaped = pattern.toLowerCase().replace(/x$/, "[0-9a-f]");
  return new RegExp(`^${escaped}$`).test(gfx.toLowerCase());
}

interface Ranked {
  build: EngineBuild;
  rank: number;
  why: string;
}

/** Newer first: by tag order within a source (`b13526` after `b13525`), by CUDA version within one tag. */
function newerFirst(a: EngineBuild, b: EngineBuild): number {
  return compareVersions(b.cuda?.version ?? "0", a.cuda?.version ?? "0") || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "");
}

function rankForNvidia(builds: EngineBuild[], gpu: GpuInfo): Ranked[] {
  const ranked: Ranked[] = [];
  const sm = smOf(gpu);
  const driverMajor = gpu.cudaVersion !== undefined ? majorOf(gpu.cudaVersion) : undefined;
  const name = shortName(gpu);
  const who = sm !== undefined ? `your ${name} (compute ${gpu.computeCapability ?? smText(sm)})` : `your ${name}`;
  const driverSays =
    gpu.cudaVersion !== undefined ? `its driver's CUDA ${gpu.cudaVersion}` : "a driver whose CUDA version could not be read, so it may not start";
  /** A CUDA runtime this card and driver can run: the driver at least as new in its major, and CUDA 13
   *  only for compute 7.5 and up (it dropped Maxwell, Pascal and Volta). */
  const runs = (version: string): boolean => {
    const major = majorOf(version);
    if (driverMajor !== undefined && major > driverMajor) return false;
    if (major >= 13 && sm !== undefined && sm < 75) return false;
    return true;
  };

  const upstreamCuda = builds.filter((b) => b.source === "ggml-org" && b.backend === "cuda" && b.cuda !== undefined && runs(b.cuda.version)).sort(newerFirst);
  upstreamCuda.forEach((build, i) => {
    ranked.push(
      i === 0
        ? { build, rank: 10, why: `CUDA ${build.cuda?.version ?? ""} for ${who} and ${driverSays}` }
        : { build, rank: 30 + i, why: `CUDA ${build.cuda?.version ?? ""}, an older runtime, if the newer one will not start` },
    );
  });

  // One Unsloth CUDA build: the one whose kernels cover this card, in the CUDA line the driver runs,
  // the newest line first. Without a compute capability there is no telling which covers it.
  if (sm !== undefined) {
    const unsloth = builds
      .filter((b) => b.source === "unsloth" && b.backend === "cuda" && b.cuda !== undefined)
      .filter((b) => runs(b.cuda?.version ?? "0"))
      .filter((b) => b.cuda?.minSm !== undefined && b.cuda.maxSm !== undefined && sm >= b.cuda.minSm && sm <= b.cuda.maxSm)
      // It needs the CUDA runtime beside it; a build listed without one would not start.
      .filter((b) => b.assets.length > 1)
      .sort((a, b) => majorOf(b.cuda?.version ?? "0") - majorOf(a.cuda?.version ?? "0") || coverageOf(a.flavor) - coverageOf(b.flavor));
    const best = unsloth[0];
    if (best !== undefined) ranked.push({ build: best, rank: 20, why: "Unsloth's fork, for models upstream does not load yet" });
  }

  for (const build of builds) {
    if (build.backend === "vulkan") ranked.push({ build, rank: build.source === "ggml-org" ? 40 : 45, why: `Vulkan, through your ${name}'s ordinary graphics driver; slower than CUDA` });
    if (build.backend === "cpu") ranked.push({ build, rank: build.source === "ggml-org" ? 50 : 55, why: "The processor alone, if no GPU build will start; slow for a large model" });
  }
  return ranked;
}

function rankForAmd(builds: EngineBuild[], gpu: GpuInfo): Ranked[] {
  const ranked: Ranked[] = [];
  const name = shortName(gpu);
  for (const build of builds) {
    if (build.backend === "vulkan") ranked.push({ build, rank: build.source === "ggml-org" ? 10 : 15, why: `Vulkan, through your ${name}'s ordinary graphics driver: the steadiest way onto an AMD GPU` });
    if (build.backend === "rocm" && build.source === "ggml-org") ranked.push({ build, rank: 20, why: `ROCm (HIP), AMD's own compute stack; faster on some cards, fussier about drivers` });
    if (build.backend === "rocm" && build.source === "unsloth" && build.gfx !== undefined && gpu.gfx !== undefined && gfxMatches(build.gfx, gpu.gfx)) {
      ranked.push({ build, rank: 25, why: `Unsloth's fork, built for ${build.gfx} (your ${gpu.gfx}), for models upstream does not load yet` });
    }
    if (build.backend === "cpu") ranked.push({ build, rank: build.source === "ggml-org" ? 50 : 55, why: "The processor alone, if no GPU build will start; slow for a large model" });
  }
  return ranked;
}

function rankForIntel(builds: EngineBuild[], gpu: GpuInfo): Ranked[] {
  const ranked: Ranked[] = [];
  const name = shortName(gpu);
  for (const build of builds) {
    if (build.backend === "vulkan") ranked.push({ build, rank: build.source === "ggml-org" ? 10 : 15, why: `Vulkan, through your ${name}'s ordinary graphics driver` });
    if (build.backend === "sycl") ranked.push({ build, rank: 20, why: "SYCL, Intel's oneAPI; it needs Intel's GPU compute runtime installed" });
    if (build.backend === "openvino") ranked.push({ build, rank: 25, why: "OpenVINO, Intel's inference runtime" });
    if (build.backend === "cpu") ranked.push({ build, rank: build.source === "ggml-org" ? 50 : 55, why: "The processor alone, if no GPU build will start; slow for a large model" });
  }
  return ranked;
}

function rankForApple(builds: EngineBuild[], gpu: GpuInfo): Ranked[] {
  return builds
    .filter((b) => b.backend === "metal")
    .map((build) => ({ build, rank: build.source === "ggml-org" ? 10 : 15, why: `Metal, on ${gpu.name}'s GPU and the memory it shares with the processor` }));
}

function rankForCpu(builds: EngineBuild[], machine: MachineInfo, gpu: GpuInfo | undefined): Ranked[] {
  const ranked: Ranked[] = [];
  for (const build of builds) {
    if (build.backend === "cpu") {
      ranked.push({ build, rank: build.source === "ggml-org" ? 10 : 15, why: machine.os === "macos" ? "The processor: an Intel Mac's GPU is not used" : "No GPU llama.cpp can use was found: it runs on the processor" });
    }
    // A GPU that is neither NVIDIA's, AMD's nor Intel's may still speak Vulkan.
    if (build.backend === "vulkan" && gpu !== undefined) ranked.push({ build, rank: 20, why: `Vulkan, in case ${gpu.name} can run it` });
  }
  return ranked;
}

/**
 * The builds that run on this machine, best first, the first recommended and each saying why in a line.
 *
 * Chosen for the machine's best GPU (NVIDIA's, then AMD's, Intel's, Apple's): on NVIDIA the newest
 * llama.cpp CUDA build its driver runs, then Unsloth's CUDA build whose kernels cover the card, then
 * Vulkan, then the processor; on AMD Vulkan, then ROCm; on Intel Vulkan, then SYCL and OpenVINO; on
 * Apple silicon Metal; with no GPU the processor.
 *
 * `backend` and `source` move the builds that match them to the front, so the one asked for is the
 * recommended one when it runs here; the rest stay after it as alternatives. When nothing that runs
 * here matches, the order is unchanged, so a caller checks the first choice's backend.
 */
export function chooseEngineBuilds(builds: EngineBuild[], machine: MachineInfo, options: { backend?: EngineBackend; source?: EngineSource } = {}): EngineChoice[] {
  const here = builds.filter((b) => b.os === machine.os && b.arch === machine.arch);
  const gpu = primaryGpu(machine);
  const ranked =
    gpu?.vendor === "nvidia"
      ? rankForNvidia(here, gpu)
      : gpu?.vendor === "amd"
        ? rankForAmd(here, gpu)
        : gpu?.vendor === "intel"
          ? rankForIntel(here, gpu)
          : gpu?.vendor === "apple"
            ? rankForApple(here, gpu)
            : rankForCpu(here, machine, gpu);
  const seen = new Set<string>();
  const ordered = ranked
    .sort((a, b) => a.rank - b.rank || newerFirst(a.build, b.build))
    .filter((r) => (seen.has(r.build.id) ? false : (seen.add(r.build.id), true)));
  const wanted = (r: Ranked): boolean =>
    (options.backend === undefined || r.build.backend === options.backend) && (options.source === undefined || r.build.source === options.source);
  const final = options.backend !== undefined || options.source !== undefined ? [...ordered.filter(wanted), ...ordered.filter((r) => !wanted(r))] : ordered;
  return final.map((r, i) => ({ build: r.build, recommended: i === 0, why: r.why }));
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

/**
 * One line naming a build for a person: `llama.cpp b13526 · CUDA 13.5`, `Unsloth's llama.cpp
 * b13171-mix-036ab38 · CUDA 13 (compute 7.5–8.9)`, `… · ROCm gfx110X`. Unsloth's CUDA builds name the
 * major and the cards they cover, since two builds of one CUDA line differ only in that.
 */
export function buildLabel(build: EngineBuild): string {
  const who = `${ENGINE_SOURCES[build.source].label} ${build.tag}`;
  const word = BACKEND_WORDS[build.backend];
  let what: string = word;
  if (build.backend === "cuda" && build.cuda !== undefined) {
    if (build.source === "unsloth") {
      what = `CUDA ${majorOf(build.cuda.version)}`;
      if (build.cuda.minSm !== undefined && build.cuda.maxSm !== undefined) what += ` (compute ${smText(build.cuda.minSm)}–${smText(build.cuda.maxSm)})`;
      else {
        const coverage = /^cuda\d+-(.+)$/.exec(build.flavor)?.[1];
        if (coverage !== undefined) what += ` (${coverage})`;
      }
    } else what = `CUDA ${build.cuda.version}`;
  } else if (build.backend === "rocm") {
    const rest = build.gfx ?? /^(?:rocm|hip)-(.+)$/.exec(build.flavor)?.[1];
    if (rest !== undefined) what = `${word} ${rest}`;
  } else if (build.backend === "sycl" || build.backend === "openvino") {
    const rest = new RegExp(`^${build.backend}-(.+)$`).exec(build.flavor)?.[1];
    if (rest !== undefined) what = `${word} ${rest.toUpperCase().startsWith("FP") ? rest.toUpperCase() : rest}`;
  }
  return `${who} · ${what}`;
}
