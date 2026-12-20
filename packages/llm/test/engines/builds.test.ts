import { describe, expect, it } from "vitest";
import { buildLabel, chooseEngineBuilds, listEngineBuilds, parseEngineRelease, type GithubRelease, type UnslothManifest } from "../../src/engines/builds.js";
import type { EngineBuild, GpuInfo, MachineInfo } from "../../src/engines/types.js";

/**
 * Builds, from the asset names the two publishers really use (ggml-org's b13526, Unsloth's
 * b13171-mix-ed41b12 and its manifest's shape), and the choice each kind of machine gets.
 */

const UPSTREAM_NAMES = `cudart-llama-b13526-bin-ubuntu-cuda-12.8-x64.tar.gz cudart-llama-b13526-bin-ubuntu-cuda-13.5-arm64.tar.gz cudart-llama-b13526-bin-ubuntu-cuda-13.5-x64.tar.gz
cudart-llama-bin-win-cuda-12.4-x64.zip cudart-llama-bin-win-cuda-13.5-arm64.zip cudart-llama-bin-win-cuda-13.5-x64.zip
llama-b13526-bin-android-arm64-snapdragon.tar.gz llama-b13526-bin-android-arm64.tar.gz llama-b13526-bin-linux-arm64-snapdragon.tar.gz
llama-b13526-bin-macos-arm64.tar.gz llama-b13526-bin-ubuntu-26.04-s390x.tar.gz llama-b13526-bin-ubuntu-arm64.tar.gz
llama-b13526-bin-ubuntu-cuda-12.8-x64.tar.gz llama-b13526-bin-ubuntu-cuda-13.5-arm64.tar.gz llama-b13526-bin-ubuntu-cuda-13.5-x64.tar.gz
llama-b13526-bin-ubuntu-openvino-2026.5.1-x64.tar.gz llama-b13526-bin-ubuntu-s390x.tar.gz llama-b13526-bin-ubuntu-sycl-fp16-x64.tar.gz llama-b13526-bin-ubuntu-sycl-fp32-x64.tar.gz
llama-b13526-bin-ubuntu-vulkan-arm64.tar.gz llama-b13526-bin-ubuntu-vulkan-x64.tar.gz llama-b13526-bin-ubuntu-x64.tar.gz llama-b13526-bin-ubuntu-zdnn-s390x.tar.gz
llama-b13526-bin-win-cpu-arm64.zip llama-b13526-bin-win-cpu-x64.zip llama-b13526-bin-win-cuda-12.4-x64.zip llama-b13526-bin-win-cuda-13.5-arm64.zip llama-b13526-bin-win-cuda-13.5-x64.zip
llama-b13526-bin-win-opencl-adreno-arm64.zip llama-b13526-bin-win-openvino-2026.5.1-x64.zip llama-b13526-bin-win-rocm-10.0-x64.zip llama-b13526-bin-win-sycl-x64.zip
llama-b13526-bin-win-vulkan-arm64.zip llama-b13526-bin-win-vulkan-x64.zip llama-b13526-ui.tar.gz llama-b13526-xcframework.zip`.split(/\s+/);

const U = "b13171-mix-ed41b12";
const UNSLOTH_NAMES = [
  ...["cpu", "cuda12-legacy", "cuda12-newer", "cuda12-older", "cuda12-portable", "cuda13-newer", "cuda13-older", "cuda13-portable", "vulkan"].flatMap((f) => [
    `app-${U}-windows-x64-${f}.zip`,
    `app-${U}-linux-x64-${f}.tar.gz`,
  ]),
  ...["gfx103X", "gfx110X", "gfx1150", "gfx1151", "gfx120X", "gfx908", "gfx90a"].flatMap((g) => [`app-${U}-windows-x64-rocm-${g}.zip`, `app-${U}-linux-x64-rocm-${g}.tar.gz`]),
  ...["cpu", "vulkan", "cuda13-portable"].map((f) => `app-${U}-windows-arm64-${f}.zip`),
  `llama-${U}-bin-macos-arm64.tar.gz`,
  `llama-${U}-bin-macos-x64.tar.gz`,
  "llama-prebuilt-manifest.json",
  "llama-prebuilt-sha256.json",
  `llama.cpp-source-${U}.tar.gz`,
];

const hex = (n: number): string => n.toString(16).padStart(64, "0");
const release = (tag: string, names: string[], extra: Partial<GithubRelease> = {}): GithubRelease => ({
  tag_name: tag,
  published_at: "2026-12-19T22:41:55Z",
  prerelease: true,
  assets: names.map((name, i) => ({ name, browser_download_url: `https://github.com/x/releases/download/${tag}/${name}`, size: 1000 + i, digest: `sha256:${hex(i)}` })),
  ...extra,
});
const UPSTREAM = release("b13526", UPSTREAM_NAMES);
const UNSLOTH = release(U, UNSLOTH_NAMES, { prerelease: false, published_at: "2026-12-19T10:21:24Z" });

const cuda = (profile: string, min: number, max: number, toolkit: string, os = "windows-x64", ext = "zip"): UnslothManifest["artifacts"][number] => ({
  asset_name: `app-${U}-${os}-${profile}.${ext}`,
  install_kind: "windows-cuda",
  bundle_profile: profile,
  runtime_line: profile.slice(0, 6),
  coverage_class: profile.slice(7),
  min_sm: min,
  max_sm: max,
  rank: 40,
  toolkit_version: toolkit,
});
const MANIFEST: UnslothManifest = {
  artifacts: [
    cuda("cuda12-legacy", 50, 61, "12.8"),
    cuda("cuda12-older", 70, 89, "12.8"),
    cuda("cuda12-newer", 86, 120, "12.8"),
    cuda("cuda12-portable", 70, 120, "12.8"),
    cuda("cuda13-older", 75, 89, "13.3"),
    cuda("cuda13-newer", 86, 120, "13.3"),
    cuda("cuda13-portable", 75, 120, "13.3"),
    cuda("cuda13-older", 75, 89, "13.3", "linux-x64", "tar.gz"),
    { asset_name: `app-${U}-windows-x64-vulkan.zip`, install_kind: "windows-vulkan", runtime_line: null, coverage_class: null, rank: 60 },
  ],
};

const upstream = parseEngineRelease("ggml-org", UPSTREAM);
const cudaRuntimes = UPSTREAM.assets.filter((a) => a.name.startsWith("cudart-")).map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size }));
const unsloth = parseEngineRelease("unsloth", UNSLOTH, { manifest: MANIFEST, cudaRuntimes });
const ALL = [...upstream, ...unsloth];

const byId = (builds: EngineBuild[], id: string): EngineBuild => {
  const b = builds.find((x) => x.id === id);
  if (b === undefined) throw new Error(`no build ${id} in ${builds.map((x) => x.id).join(", ")}`);
  return b;
};

const RTX4090: GpuInfo = { vendor: "nvidia", name: "NVIDIA GeForce RTX 4090", computeCapability: "8.9", cudaVersion: "13.5", driver: "621.24" };
const machine = (os: MachineInfo["os"], arch: MachineInfo["arch"], gpus: GpuInfo[]): MachineInfo => ({ os, arch, gpus, memoryBytes: 128 * 2 ** 30, freeMemoryBytes: 90 * 2 ** 30, notes: [] });

describe("parseEngineRelease", () => {
  it("ggml-org: every desktop build, the CUDA ones with their runtime, nothing for phones, s390x or the UI", () => {
    expect(upstream.map((b) => `${b.os}-${b.arch}-${b.flavor}:${b.backend}`).sort()).toEqual(
      [
        "linux-arm64-cpu:cpu",
        "linux-arm64-cuda-13.5:cuda",
        "linux-arm64-vulkan:vulkan",
        "linux-x64-cpu:cpu",
        "linux-x64-cuda-12.8:cuda",
        "linux-x64-cuda-13.5:cuda",
        "linux-x64-openvino-2026.5.1:openvino",
        "linux-x64-sycl-fp16:sycl",
        "linux-x64-sycl-fp32:sycl",
        "linux-x64-vulkan:vulkan",
        "macos-arm64-metal:metal",
        "windows-arm64-cpu:cpu",
        "windows-arm64-cuda-13.5:cuda",
        "windows-arm64-vulkan:vulkan",
        "windows-x64-cpu:cpu",
        "windows-x64-cuda-12.4:cuda",
        "windows-x64-cuda-13.5:cuda",
        "windows-x64-openvino-2026.5.1:openvino",
        "windows-x64-rocm-10.0:rocm",
        "windows-x64-sycl:sycl",
        "windows-x64-vulkan:vulkan",
      ].sort(),
    );
    const win = byId(upstream, "ggml-org:b13526:windows-x64-cuda-13.5");
    expect(win.assets.map((a) => a.name)).toEqual(["llama-b13526-bin-win-cuda-13.5-x64.zip", "cudart-llama-bin-win-cuda-13.5-x64.zip"]);
    expect(win.cuda).toEqual({ version: "13.5" });
    expect(win.sizeBytes).toBe(win.assets[0]!.size + win.assets[1]!.size);
    expect(win.assets[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(win.publishedAt).toBe("2026-12-19T22:41:55Z");
    expect(byId(upstream, "ggml-org:b13526:windows-x64-cuda-12.4").assets[1]?.name).toBe("cudart-llama-bin-win-cuda-12.4-x64.zip");
    expect(byId(upstream, "ggml-org:b13526:linux-x64-cuda-12.8").assets[1]?.name).toBe("cudart-llama-b13526-bin-ubuntu-cuda-12.8-x64.tar.gz");
    expect(byId(upstream, "ggml-org:b13526:linux-arm64-cuda-13.5").assets[1]?.name).toBe("cudart-llama-b13526-bin-ubuntu-cuda-13.5-arm64.tar.gz");
    expect(byId(upstream, "ggml-org:b13526:windows-x64-vulkan").assets).toHaveLength(1);
  });

  it("Unsloth: compute ranges from the manifest, the upstream runtime of the same major, gfx from the name", () => {
    const older = byId(unsloth, `unsloth:${U}:windows-x64-cuda13-older`);
    expect(older.cuda).toEqual({ version: "13.3", minSm: 75, maxSm: 89 });
    expect(older.assets.map((a) => a.name)).toEqual([`app-${U}-windows-x64-cuda13-older.zip`, "cudart-llama-bin-win-cuda-13.5-x64.zip"]);
    expect(byId(unsloth, `unsloth:${U}:windows-x64-cuda12-older`).assets[1]?.name).toBe("cudart-llama-bin-win-cuda-12.4-x64.zip");
    expect(byId(unsloth, `unsloth:${U}:linux-x64-cuda13-older`).assets[1]?.name).toBe("cudart-llama-b13526-bin-ubuntu-cuda-13.5-x64.tar.gz");
    expect(byId(unsloth, `unsloth:${U}:windows-x64-rocm-gfx110X`)).toMatchObject({ backend: "rocm", gfx: "gfx110X" });
    expect(byId(unsloth, `unsloth:${U}:macos-arm64-metal`).backend).toBe("metal");
    expect(byId(unsloth, `unsloth:${U}:macos-x64-cpu`).backend).toBe("cpu");
    expect(unsloth.some((b) => b.assets[0]?.name.includes("source") || b.assets[0]?.name.endsWith(".json"))).toBe(false);
  });

  it("Unsloth without a manifest: the CUDA line from the name, no compute range, and no runtime without ggml-org's", () => {
    const bare = parseEngineRelease("unsloth", UNSLOTH);
    expect(byId(bare, `unsloth:${U}:windows-x64-cuda13-older`)).toMatchObject({ cuda: { version: "13" } });
    expect(byId(bare, `unsloth:${U}:windows-x64-cuda13-older`).assets).toHaveLength(1);
    expect(buildLabel(byId(bare, `unsloth:${U}:windows-x64-cuda13-older`))).toBe(`Unsloth's llama.cpp ${U} · CUDA 13 (older)`);
  });

  it("a release without binaries (ggml-org's v1.2.0) has no builds", () => {
    expect(parseEngineRelease("ggml-org", release("v1.2.0", ["llama.cpp-v1.2.0.tar.gz"], { prerelease: false }))).toEqual([]);
  });
});

describe("chooseEngineBuilds", () => {
  it("an RTX 4090 on Windows: CUDA 13.5 recommended, then Unsloth's CUDA 13 build for its compute, then CUDA 12.4, Vulkan, CPU", () => {
    const iGpu: GpuInfo = { vendor: "intel", name: "Intel(R) UHD Graphics 770" };
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [iGpu, RTX4090]));
    expect(choices.map((c) => c.build.id)).toEqual([
      "ggml-org:b13526:windows-x64-cuda-13.5",
      `unsloth:${U}:windows-x64-cuda13-older`,
      "ggml-org:b13526:windows-x64-cuda-12.4",
      "ggml-org:b13526:windows-x64-vulkan",
      `unsloth:${U}:windows-x64-vulkan`,
      "ggml-org:b13526:windows-x64-cpu",
      `unsloth:${U}:windows-x64-cpu`,
    ]);
    expect(choices.map((c) => c.recommended)).toEqual([true, false, false, false, false, false, false]);
    expect(choices[0]?.why).toBe("CUDA 13.5 for your RTX 4090 (compute 8.9) and its driver's CUDA 13.5");
    expect(choices[1]?.why).toBe("Unsloth's fork, for models upstream does not load yet");
    for (const c of choices) expect(c.why).not.toMatch(/\n/);
  });

  it("a driver whose CUDA is 12: no CUDA 13 build, from either source", () => {
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [{ ...RTX4090, cudaVersion: "12.6" }]));
    expect(choices[0]?.build.id).toBe("ggml-org:b13526:windows-x64-cuda-12.4");
    expect(choices[1]?.build.id).toBe(`unsloth:${U}:windows-x64-cuda12-older`);
    expect(choices.some((c) => c.build.cuda !== undefined && c.build.cuda.version.startsWith("13"))).toBe(false);
  });

  it("a Pascal card (compute 6.1): CUDA 12 only, and Unsloth's legacy build because nothing else covers it", () => {
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [{ vendor: "nvidia", name: "NVIDIA GeForce GTX 1080", computeCapability: "6.1", cudaVersion: "13.5" }]));
    expect(choices[0]?.build.id).toBe("ggml-org:b13526:windows-x64-cuda-12.4");
    expect(choices[1]?.build.id).toBe(`unsloth:${U}:windows-x64-cuda12-legacy`);
  });

  it("an RTX 5090 (compute 12.0): Unsloth's newer band, not the portable bundle", () => {
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 5090", computeCapability: "12.0", cudaVersion: "13.5" }]));
    expect(choices[1]?.build.id).toBe(`unsloth:${U}:windows-x64-cuda13-newer`);
  });

  it("an unreadable driver CUDA: still offered, and the line says so", () => {
    const { cudaVersion: _, ...unknownDriver } = RTX4090;
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [unknownDriver]));
    expect(choices[0]?.build.id).toBe("ggml-org:b13526:windows-x64-cuda-13.5");
    expect(choices[0]?.why).toMatch(/could not be read/);
  });

  it("AMD: Vulkan recommended, then ROCm, Unsloth's ROCm only for a matching gfx", () => {
    const amd: GpuInfo = { vendor: "amd", name: "AMD Radeon RX 7900 XTX", gfx: "gfx1100" };
    const choices = chooseEngineBuilds(ALL, machine("windows", "x64", [amd]));
    expect(choices.map((c) => c.build.id).slice(0, 4)).toEqual([
      "ggml-org:b13526:windows-x64-vulkan",
      `unsloth:${U}:windows-x64-vulkan`,
      "ggml-org:b13526:windows-x64-rocm-10.0",
      `unsloth:${U}:windows-x64-rocm-gfx110X`,
    ]);
    expect(choices.filter((c) => c.build.backend === "rocm")).toHaveLength(2);
    const noGfx = chooseEngineBuilds(ALL, machine("linux", "x64", [{ vendor: "amd", name: "AMD GPU (card0)" }]));
    expect(noGfx.some((c) => c.build.backend === "rocm")).toBe(false); // Linux upstream has no ROCm build, and the gfx is unknown
  });

  it("Intel: Vulkan, then SYCL and OpenVINO, then CPU", () => {
    const choices = chooseEngineBuilds(upstream, machine("linux", "x64", [{ vendor: "intel", name: "Intel GPU (card0)" }]));
    expect(choices.map((c) => c.build.flavor)).toEqual(["vulkan", "sycl-fp16", "sycl-fp32", "openvino-2026.5.1", "cpu"]);
  });

  it("Apple silicon: Metal; no GPU: the processor", () => {
    const mac = chooseEngineBuilds(ALL, machine("macos", "arm64", [{ vendor: "apple", name: "Apple M2 Max" }]));
    expect(mac.map((c) => c.build.id)).toEqual(["ggml-org:b13526:macos-arm64-metal", `unsloth:${U}:macos-arm64-metal`]);
    const none = chooseEngineBuilds(ALL, machine("linux", "arm64", []));
    expect(none.map((c) => c.build.id)).toEqual(["ggml-org:b13526:linux-arm64-cpu"]);
    expect(none[0]?.recommended).toBe(true);
  });

  it("backend and source bring the one asked for to the front, recommended", () => {
    const m = machine("windows", "x64", [RTX4090]);
    const vulkan = chooseEngineBuilds(ALL, m, { backend: "vulkan" });
    expect(vulkan[0]).toMatchObject({ recommended: true, build: { id: "ggml-org:b13526:windows-x64-vulkan" } });
    expect(vulkan).toHaveLength(chooseEngineBuilds(ALL, m).length); // the rest stay as alternatives
    const fork = chooseEngineBuilds(ALL, m, { source: "unsloth", backend: "cuda" });
    expect(fork[0]?.build.id).toBe(`unsloth:${U}:windows-x64-cuda13-older`);
    expect(fork.filter((c) => c.recommended)).toHaveLength(1);
  });

  it("an Unsloth CUDA build without its runtime is never offered (it would run on the CPU, or not at all)", () => {
    const bare = parseEngineRelease("unsloth", UNSLOTH, { manifest: MANIFEST });
    expect(chooseEngineBuilds(bare, machine("windows", "x64", [RTX4090])).some((c) => c.build.backend === "cuda")).toBe(false);
  });
});

describe("buildLabel", () => {
  it("names the publisher, the tag and the backend in a line", () => {
    expect(buildLabel(byId(upstream, "ggml-org:b13526:windows-x64-cuda-13.5"))).toBe("llama.cpp b13526 · CUDA 13.5");
    expect(buildLabel(byId(unsloth, `unsloth:${U}:windows-x64-cuda13-older`))).toBe(`Unsloth's llama.cpp ${U} · CUDA 13 (compute 7.5–8.9)`);
    expect(buildLabel(byId(unsloth, `unsloth:${U}:windows-x64-cuda13-newer`))).toBe(`Unsloth's llama.cpp ${U} · CUDA 13 (compute 8.6–12.0)`);
    expect(buildLabel(byId(upstream, "ggml-org:b13526:linux-x64-vulkan"))).toBe("llama.cpp b13526 · Vulkan");
    expect(buildLabel(byId(upstream, "ggml-org:b13526:windows-x64-cpu"))).toBe("llama.cpp b13526 · CPU");
    expect(buildLabel(byId(upstream, "ggml-org:b13526:linux-x64-cpu"))).toBe("llama.cpp b13526 · CPU");
    expect(buildLabel(byId(upstream, "ggml-org:b13526:macos-arm64-metal"))).toBe("llama.cpp b13526 · Metal");
    expect(buildLabel(byId(unsloth, `unsloth:${U}:linux-x64-rocm-gfx110X`))).toBe(`Unsloth's llama.cpp ${U} · ROCm gfx110X`);
    expect(buildLabel(byId(upstream, "ggml-org:b13526:linux-x64-sycl-fp16"))).toBe("llama.cpp b13526 · SYCL FP16");
  });
});

describe("listEngineBuilds", () => {
  /** A GitHub that answers the two release lists and the manifest, recording what it was asked. */
  function github(over: { upstream?: GithubRelease[]; unsloth?: GithubRelease[]; status?: number } = {}) {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      if (over.status !== undefined) return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: over.status });
      if (url.startsWith("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10")) {
        return Response.json(over.upstream ?? [release("v1.2.0", ["llama.cpp-v1.2.0.tar.gz"], { prerelease: false, published_at: "2026-12-20T00:00:00Z" }), UPSTREAM]);
      }
      if (url.startsWith("https://api.github.com/repos/unslothai/llama.cpp/releases?per_page=10")) {
        const older = release("b13171-mix-0000000", [`app-b13171-mix-0000000-windows-x64-cpu.zip`], { published_at: "2026-12-19T11:00:00Z" });
        // Listed first (created first) but published earlier than the release after it.
        return Response.json(over.unsloth ?? [{ ...UNSLOTH, published_at: "2026-12-19T03:07:07Z" }, older]);
      }
      if (url.endsWith("/llama-prebuilt-manifest.json")) return Response.json(MANIFEST);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, requests };
  }

  it("takes each source's newest release WITH binaries, never /releases/latest, and sends no credential", async () => {
    const { fetchImpl, requests } = github({ unsloth: [{ ...UNSLOTH }] });
    const builds = await listEngineBuilds({ fetch: fetchImpl });
    expect(builds.filter((b) => b.source === "ggml-org").every((b) => b.tag === "b13526")).toBe(true);
    expect(byId(builds, `unsloth:${U}:windows-x64-cuda13-older`).cuda).toEqual({ version: "13.3", minSm: 75, maxSm: 89 });
    expect(byId(builds, `unsloth:${U}:windows-x64-cuda13-older`).assets[1]?.name).toBe("cudart-llama-bin-win-cuda-13.5-x64.zip");
    expect(requests.some((r) => r.url.includes("/releases/latest"))).toBe(false);
    for (const r of requests) {
      expect(r.headers["User-Agent"]).toBe("declarative-ai-engines");
      expect(Object.keys(r.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }
    expect(requests[0]?.headers["Accept"]).toBe("application/vnd.github+json");
  });

  it("orders a source's releases by when they were published, not by GitHub's list order", async () => {
    const { fetchImpl } = github();
    const builds = await listEngineBuilds({ fetch: fetchImpl, sources: ["unsloth"] });
    expect(new Set(builds.map((b) => b.tag))).toEqual(new Set(["b13171-mix-0000000"]));
  });

  it("only Unsloth asked for: ggml-org's release is still read, for the CUDA runtimes, but not listed", async () => {
    const { fetchImpl, requests } = github({ unsloth: [UNSLOTH] });
    const builds = await listEngineBuilds({ fetch: fetchImpl, sources: ["unsloth"] });
    expect(builds.every((b) => b.source === "unsloth")).toBe(true);
    expect(requests.some((r) => r.url.includes("ggml-org"))).toBe(true);
    expect(byId(builds, `unsloth:${U}:linux-x64-cuda13-older`).assets).toHaveLength(2);
  });

  it("a refusal from GitHub is an error that says what it said", async () => {
    const { fetchImpl } = github({ status: 403 });
    await expect(listEngineBuilds({ fetch: fetchImpl })).rejects.toThrow(/GitHub answered 403.*API rate limit exceeded/);
  });
});
