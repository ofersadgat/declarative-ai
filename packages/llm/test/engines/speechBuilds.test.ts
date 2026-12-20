import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GithubRelease } from "../../src/engines/builds.js";
import {
  chooseSpeechEngineBuilds,
  listSpeechEngineBuilds,
  parseAudioCppRelease,
  parseWhisperRelease,
  speechBuildLabel,
  type AudioCppManifest,
  type AudioCppShaIndex,
} from "../../src/engines/speechBuilds.js";
import type { MachineInfo } from "../../src/engines/types.js";

/**
 * Speech builds, read off fake GitHub releases shaped like the real ones (asset names, sizes and the
 * sha256 index as unslothai/audio.cpp v0.9.8-mr3-acemusic-unsloth.1 and ggml-org/whisper.cpp b5907 publish them).
 */

const sha = (n: number) => n.toString(16).padStart(64, "0");
const asset = (name: string, size: number, digest?: string) => ({ name, size, browser_download_url: `https://github.com/x/releases/download/t/${name}`, ...(digest !== undefined ? { digest } : {}) });

const WHISPER: GithubRelease = {
  tag_name: "b5907",
  published_at: "2026-11-20T15:48:53Z",
  prerelease: true,
  assets: [
    asset("whisper-b5907-xcframework.zip", 67242929),
    asset("whisper-bin-ubuntu-arm64.tar.gz", 4623550, `sha256:${sha(1)}`),
    asset("whisper-bin-ubuntu-x64.tar.gz", 10413708, `sha256:${sha(2)}`),
    asset("whisper-bin-win-cpu-arm64.zip", 4379517, `sha256:${sha(3)}`),
    asset("whisper-bin-win-cuda-11.8.0-x64.zip", 766166703, `sha256:${sha(4)}`),
    asset("whisper-bin-win-cuda-12.4.0-x64.zip", 735571214, `sha256:${sha(5)}`),
    asset("whisper-bin-win-cuda-13.5-arm64.zip", 437734473, `sha256:${sha(6)}`),
    asset("whisper-bin-win-opencl-adreno-arm64.zip", 5142074),
    asset("whisper-bin-Win32.zip", 5742070),
    asset("whisper-bin-x64.zip", 9168428, `sha256:${sha(7)}`),
    asset("whisper-blas-bin-x64.zip", 21955392),
  ],
};
const WHISPER_TAG_ONLY: GithubRelease = { tag_name: "v1.9.6", published_at: "2026-11-23T17:51:11Z", assets: [] };

const TAG = "v0.9.8-mr3-acemusic-unsloth.1";
const A = (rest: string) => `audio-${TAG}-${rest}`;
const AUDIO_ASSETS: [string, number][] = [
  [A("bin-macos-arm64-metal.tar.gz"), 31938746],
  [A("bin-macos-x64-metal.tar.gz"), 33460938],
  [A("bin-ubuntu-x64-cpu.tar.gz"), 41802866],
  [A("bin-ubuntu-x64-cuda13.tar.gz"), 199118628],
  [A("bin-ubuntu-x64-vulkan.tar.gz"), 59006636],
  [A("bin-windows-arm64-cpu.zip"), 32236571],
  [A("bin-windows-arm64-cuda13.zip"), 95916868],
  [A("bin-windows-x64-cpu-portable.zip"), 33029931],
  [A("bin-windows-x64-cpu.zip"), 29946165],
  [A("bin-windows-x64-cuda12.zip"), 194073193],
  [A("bin-windows-x64-cuda13.zip"), 192430853],
  [A("bin-windows-x64-vulkan.zip"), 47189906],
  [A("cudart-windows-arm64-cuda13.zip"), 314758241],
  [A("cudart-windows-x64-cuda12.zip"), 759623102],
  [A("cudart-windows-x64-cuda13.zip"), 617567738],
  [A("cufft-windows-arm64-cuda13.zip"), 160603216],
];
const AUDIO: GithubRelease = {
  tag_name: TAG,
  published_at: "2026-12-16T01:48:15Z",
  assets: [
    asset("audio-cpp-prebuilt-manifest.json", 17997),
    asset("audio-cpp-prebuilt-sha256.json", 9389),
    ...AUDIO_ASSETS.map(([n, s], i) => asset(n, s, `sha256:${sha(100 + i)}`)),
    asset("audio.cpp-source-v0.9.8.tar.gz", 119145593),
  ],
};
const INDEX: AudioCppShaIndex = { release_tag: TAG, artifacts: Object.fromEntries(AUDIO_ASSETS.map(([n], i) => [n, { sha256: sha(100 + i) }])) };
const ARCHS = ["75-real", "80-real", "86-real", "89-real", "90-real", "100-real", "120-real", "100-virtual"];
const MANIFEST: AudioCppManifest = {
  artifacts: [
    { asset: A("bin-macos-x64-metal.tar.gz"), backend: "cpu", espeak: true },
    { asset: A("bin-windows-x64-cuda13.zip"), backend: "cuda", runtime_line: "cuda13", cuda_toolkit: "13.0.2", cuda_architectures: ARCHS, espeak: true },
    { asset: A("bin-windows-x64-cuda12.zip"), backend: "cuda", runtime_line: "cuda12", cuda_toolkit: "12.8.1", cuda_architectures: ARCHS, espeak: true },
    { asset: A("bin-windows-arm64-cuda13.zip"), backend: "cuda", runtime_line: "cuda13", cuda_toolkit: "13.4.1", cuda_architectures: ["121-real", "120-real", "100-virtual"], espeak: true },
  ],
};

const rtx4090 = (cuda = "13.0"): MachineInfo => ({
  os: "windows",
  arch: "x64",
  gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce RTX 4090", computeCapability: "8.9", cudaVersion: cuda }],
  memoryBytes: 128e9,
  freeMemoryBytes: 64e9,
  notes: [],
});
const plain = (os: MachineInfo["os"], arch: MachineInfo["arch"], gpus: MachineInfo["gpus"] = []): MachineInfo => ({ os, arch, gpus, memoryBytes: 16e9, freeMemoryBytes: 8e9, notes: [] });

let home: string;
beforeEach(() => {
  home = path.join(process.env.TEMP ?? "/tmp", `dai-speech-builds-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("parseWhisperRelease", () => {
  it("reads the server's desktop builds and nothing else", () => {
    const builds = parseWhisperRelease(WHISPER);
    expect(builds.map((b) => `${b.os}-${b.arch}-${b.flavor}`).sort()).toEqual(
      ["linux-arm64-cpu", "linux-x64-cpu", "windows-arm64-cpu", "windows-arm64-cuda-13.5", "windows-x64-cpu", "windows-x64-cuda-11.8.0", "windows-x64-cuda-12.4.0"].sort(),
    );
    const cuda = builds.find((b) => b.flavor === "cuda-12.4.0")!;
    expect(cuda).toMatchObject({ id: "whisper:ggml-org:b5907:windows-x64-cuda-12.4.0", kind: "whisper", repo: "ggml-org/whisper.cpp", backend: "cuda", cuda: { version: "12.4.0" }, sizeBytes: 735571214 });
    expect(cuda.assets[0]!.sha256).toBe(sha(5));
    expect(parseWhisperRelease(WHISPER_TAG_ONLY)).toEqual([]);
  });
});

describe("parseAudioCppRelease", () => {
  it("offers only what the sha256 index covers, with the index's checksum, CUDA builds with their runtime beside", () => {
    const builds = parseAudioCppRelease(AUDIO, INDEX, MANIFEST);
    const ids = builds.map((b) => `${b.os}-${b.arch}-${b.flavor}`);
    expect(ids).toContain("windows-x64-cuda13");
    expect(ids).not.toContain("windows-x64-cudart");
    const cuda13 = builds.find((b) => b.id.endsWith("windows-x64-cuda13"))!;
    expect(cuda13.assets.map((a) => a.name)).toEqual([A("bin-windows-x64-cuda13.zip"), A("cudart-windows-x64-cuda13.zip")]);
    expect(cuda13).toMatchObject({ backend: "cuda", espeak: true, cuda: { version: "13.0.2", minSm: 75 }, sizeBytes: 192430853 + 617567738 });
    expect(cuda13.cuda?.maxSm).toBeUndefined();
    const arm = builds.find((b) => b.id.endsWith("windows-arm64-cuda13"))!;
    expect(arm.assets.map((a) => a.name)).toEqual([A("bin-windows-arm64-cuda13.zip"), A("cudart-windows-arm64-cuda13.zip"), A("cufft-windows-arm64-cuda13.zip")]);
    expect(arm.cuda?.minSm).toBe(100);
    expect(builds.find((b) => b.id.endsWith("macos-arm64-metal"))!.backend).toBe("metal");
    expect(builds.find((b) => b.id.endsWith("macos-x64-metal"))!.backend).toBe("cpu");
    expect(builds.find((b) => b.id.endsWith("linux-x64-cuda13"))!.assets).toHaveLength(1);
  });

  it("refuses an asset the index leaves out, or whose GitHub digest disagrees with it, and everything without an index", () => {
    const partial: AudioCppShaIndex = { artifacts: { ...INDEX.artifacts } };
    delete partial.artifacts[A("bin-windows-x64-vulkan.zip")];
    partial.artifacts[A("bin-windows-x64-cpu.zip")] = { sha256: sha(999) };
    const builds = parseAudioCppRelease(AUDIO, partial, MANIFEST);
    expect(builds.some((b) => b.flavor === "vulkan" && b.os === "windows")).toBe(false);
    expect(builds.some((b) => b.flavor === "cpu" && b.os === "windows" && b.arch === "x64")).toBe(false);
    expect(parseAudioCppRelease(AUDIO, undefined, MANIFEST)).toEqual([]);
  });
});

describe("listSpeechEngineBuilds", () => {
  it("reads the newest release with binaries of each, and the index and manifest beside audio.cpp's", async () => {
    const asked: { url: string; auth?: string }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      asked.push({ url, ...(auth !== undefined ? { auth } : {}) });
      const body = url.includes("whisper.cpp/releases")
        ? [WHISPER_TAG_ONLY, WHISPER]
        : url.includes("audio.cpp/releases")
          ? [AUDIO]
          : url.endsWith("audio-cpp-prebuilt-sha256.json")
            ? INDEX
            : url.endsWith("audio-cpp-prebuilt-manifest.json")
              ? MANIFEST
              : undefined;
      return body === undefined ? new Response("no", { status: 404 }) : Response.json(body);
    }) as unknown as typeof globalThis.fetch;
    const builds = await listSpeechEngineBuilds({ fetch, token: "ghp_secret" });
    expect(builds.filter((b) => b.kind === "whisper")).toHaveLength(7);
    expect(builds.filter((b) => b.kind === "audiocpp").length).toBeGreaterThan(10);
    // The token goes to GitHub's API only.
    expect(asked.filter((a) => a.auth !== undefined).every((a) => a.url.startsWith("https://api.github.com/"))).toBe(true);
    expect(asked.some((a) => a.url.includes("sha256.json") && a.auth !== undefined)).toBe(false);
  });

  it("lists what it could read when one repo fails, and throws when none could be read", async () => {
    const half = (async (url: string) => (url.includes("whisper.cpp") ? Response.json([WHISPER]) : new Response("{}", { status: 500 }))) as unknown as typeof globalThis.fetch;
    expect((await listSpeechEngineBuilds({ fetch: half })).every((b) => b.kind === "whisper")).toBe(true);
    const none = (async () => new Response('{"message":"API rate limit exceeded"}', { status: 403 })) as unknown as typeof globalThis.fetch;
    await expect(listSpeechEngineBuilds({ fetch: none })).rejects.toThrow(/rate limit/);
  });
});

describe("chooseSpeechEngineBuilds", () => {
  const all = () => [...parseWhisperRelease(WHISPER), ...parseAudioCppRelease(AUDIO, INDEX, MANIFEST)];

  it("on an RTX 4090 with CUDA 13: whisper's CUDA 12.4 and audio.cpp's CUDA 13 with its runtime, each recommended first", () => {
    const choices = chooseSpeechEngineBuilds(all(), rtx4090(), { home, platform: "win32" });
    const whisper = choices.filter((c) => c.build.kind === "whisper");
    const audio = choices.filter((c) => c.build.kind === "audiocpp");
    expect(choices[0]!.build.kind).toBe("whisper");
    expect(whisper[0]).toMatchObject({ recommended: true, build: { flavor: "cuda-12.4.0" } });
    expect(whisper.filter((c) => c.recommended)).toHaveLength(1);
    expect(whisper.at(-1)!.build.flavor).toBe("cpu");
    expect(audio[0]).toMatchObject({ recommended: true, build: { flavor: "cuda13" } });
    expect(audio[0]!.build.assets).toHaveLength(2);
    expect(audio[0]!.why).toMatch(/CUDA 13 for your RTX 4090 \(compute 8\.9\) and its driver's CUDA 13\.0; its CUDA runtime comes with it/);
    expect(audio.map((c) => c.build.flavor)).toEqual(["cuda13", "cuda12", "vulkan", "cpu", "cpu-portable"]);
    expect(audio.filter((c) => c.recommended)).toHaveLength(1);
  });

  it("drops the runtime companion when Unsloth Studio's Python already has the libraries", () => {
    const lib = path.join(home, ".unsloth", "studio", "unsloth_studio", "Lib", "site-packages", "torch", "lib");
    mkdirSync(lib, { recursive: true });
    for (const f of ["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll", "cufft64_12.dll"]) writeFileSync(path.join(lib, f), "x");
    const audio = chooseSpeechEngineBuilds(all(), rtx4090(), { home, platform: "win32" }).filter((c) => c.build.kind === "audiocpp");
    expect(audio[0]!.build.assets.map((a) => a.name)).toEqual([A("bin-windows-x64-cuda13.zip")]);
    expect(audio[0]!.build.sizeBytes).toBe(192430853);
    expect(audio[0]!.why).toMatch(/Unsloth Studio already has/);
  });

  it("takes CUDA 12 for a driver that runs only 12, and none for a card older than compute 7.5", () => {
    expect(chooseSpeechEngineBuilds(all(), rtx4090("12.8")).find((c) => c.build.kind === "audiocpp")!.build.flavor).toBe("cuda12");
    const pascal: MachineInfo = { ...rtx4090(), gpus: [{ vendor: "nvidia", name: "NVIDIA GeForce GTX 1080", computeCapability: "6.1", cudaVersion: "12.4" }] };
    expect(chooseSpeechEngineBuilds(all(), pascal).find((c) => c.build.kind === "audiocpp")!.build.flavor).toBe("vulkan");
  });

  it("Vulkan for AMD, the processor with no GPU, Metal on Apple silicon (and no whisper build for a Mac)", () => {
    const amd = chooseSpeechEngineBuilds(all(), plain("windows", "x64", [{ vendor: "amd", name: "AMD Radeon RX 7900 XTX" }]));
    expect(amd.find((c) => c.build.kind === "audiocpp")).toMatchObject({ recommended: true, build: { flavor: "vulkan" } });
    expect(amd.find((c) => c.build.kind === "whisper")).toMatchObject({ recommended: true, build: { flavor: "cpu" } });
    const cpu = chooseSpeechEngineBuilds(all(), plain("linux", "x64"));
    expect(cpu.filter((c) => c.recommended).map((c) => `${c.build.kind}:${c.build.flavor}`)).toEqual(["whisper:cpu", "audiocpp:cpu"]);
    const mac = chooseSpeechEngineBuilds(all(), plain("macos", "arm64", [{ vendor: "apple", name: "Apple M4 Max" }]));
    expect(mac.filter((c) => c.build.kind === "whisper")).toEqual([]);
    expect(mac[0]).toMatchObject({ recommended: true, build: { backend: "metal" } });
  });

  it("labels a build for a person", () => {
    const b = all();
    expect(speechBuildLabel(b.find((x) => x.flavor === "cuda-12.4.0")!)).toBe("whisper.cpp b5907 · CUDA 12.4.0");
    expect(speechBuildLabel(b.find((x) => x.id.endsWith("windows-x64-cuda13"))!)).toBe(`audio.cpp ${TAG} · CUDA 13`);
    expect(speechBuildLabel(b.find((x) => x.id.endsWith("windows-x64-cpu-portable"))!)).toBe(`audio.cpp ${TAG} · CPU (portable)`);
  });
});
