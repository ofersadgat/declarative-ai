import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSpeechEngines, probeSpeechEngine } from "../../src/engines/speechFound.js";
import { SpeechEngineStore } from "../../src/engines/speechStore.js";
import type { EngineRunner } from "../../src/engines/types.js";

/**
 * Finding speech servers, with a scripted runner standing in for them (audio.cpp's answers copied from
 * Unsloth Studio's CUDA 13 build on a Windows machine with an RTX 4090) and folders laid out the way
 * Studio, the store and the PATH lay them out. Names follow this host's platform.
 */

const windows = process.platform === "win32";
const exe = (name: string) => (windows ? `${name}.exe` : name);
const AUDIO_VERSION = "audio.cpp v0.9.8-mr3-acemusic-unsloth.1\ngit: d6b1e19 2026-12-13\nbuild: Release, msvc 19.44.35230.0, Windows AMD64\nbackends: cpu,cuda\n";
const DEVICES_GPU = '{"schema_version":1,"devices":[{"backend":"cuda","name":"CUDA0","description":"NVIDIA GeForce RTX 4090","type":"gpu"},{"backend":"cpu","name":"CPU","type":"cpu"}]}';
const DEVICES_CPU = '{"schema_version":1,"devices":[{"backend":"cpu","name":"CPU","type":"cpu"}]}';

let home: string;
beforeEach(() => {
  home = path.join(process.env.TEMP ?? "/tmp", `dai-speech-found-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const touch = (file: string, content = "x") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

function scripted(gpuDir?: string): EngineRunner {
  return async (command, args, options) => {
    if (path.basename(command).startsWith("whisper-server")) return { code: 0, stdout: "", stderr: "\nusage: whisper-server [options]\n" };
    if (args[0] === "--version") return { code: 0, stdout: AUDIO_VERSION, stderr: "" };
    const pathValue = Object.entries(options?.env ?? {}).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
    const gpu = gpuDir !== undefined && pathValue.split(path.delimiter).includes(gpuDir);
    return { code: 0, stdout: gpu ? DEVICES_GPU : DEVICES_CPU, stderr: "load_backend: loaded CPU backend\n" };
  };
}

function studioAudioCpp(): string {
  const root = path.join(home, ".unsloth", "audio.cpp");
  touch(path.join(root, exe("audiocpp_server")));
  touch(path.join(root, "espeak-ng-data.bin"));
  touch(
    path.join(root, "UNSLOTH_AUDIO_CPP_PREBUILT_INFO.json"),
    JSON.stringify({ release_tag: "v0.9.8-mr3-acemusic-unsloth.1", asset: "audio-v0.9.8-mr3-acemusic-unsloth.1-bin-windows-x64-cuda13.zip", backend: "cuda" }),
  );
  return root;
}

function studioTorch(): string {
  const lib = windows
    ? path.join(home, ".unsloth", "studio", "unsloth_studio", "Lib", "site-packages", "torch", "lib")
    : path.join(home, ".unsloth", "studio", "unsloth_studio", "lib", "python3.12", "site-packages", "torch", "lib");
  for (const f of windows ? ["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll", "cufft64_12.dll"] : ["libcudart.so.13", "libcublas.so.13", "libcublasLt.so.13", "libcufft.so.12"]) touch(path.join(lib, f));
  return lib;
}

describe("findSpeechEngines", () => {
  it("finds Unsloth Studio's audio.cpp, starts it with Studio's torch/lib, and sees its GPU through them", async () => {
    studioAudioCpp();
    const lib = studioTorch();
    const found = await findSpeechEngines({ home, env: { PATH: "" }, run: scripted(lib) });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "audiocpp", origin: "unsloth", runs: true, backend: "cuda", espeak: true, version: "audio.cpp v0.9.8-mr3-acemusic-unsloth.1", pathDirs: [lib] });
    expect(found[0]!.detail).toBeUndefined();
  });

  it("says when a CUDA build finds no CUDA runtime and runs on the processor", async () => {
    studioAudioCpp();
    const [engine] = await findSpeechEngines({ home, env: { PATH: "" }, run: scripted() });
    expect(engine).toMatchObject({ kind: "audiocpp", runs: true });
    expect(engine!.detail).toMatch(/neither beside it nor in Unsloth Studio's Python/);
  });

  it("looks where a person said an engine is, for its own kind", async () => {
    const directory = path.join(home, "speech");
    const at = path.join(home, "somewhere", exe("whisper-server"));
    touch(at);
    new SpeechEngineStore({ directory }).use("whisper", { kind: "external", path: at });
    expect(await findSpeechEngines({ home, env: { PATH: "" }, directory, run: scripted() })).toMatchObject([{ kind: "whisper", path: at, origin: "named" }]);
  });

  it("reports the store's installs first, then the PATH's, each once", async () => {
    const directory = path.join(home, "speech");
    const id = "whisper-ggml-org-b5907-windows-x64-cpu";
    touch(path.join(directory, id, "Release", exe("whisper-server")));
    touch(
      path.join(directory, id, "engine.json"),
      JSON.stringify({ build: { id: "whisper:ggml-org:b5907:windows-x64-cpu", kind: "whisper", tag: "b5907", backend: "cpu", flavor: "cpu" }, server: `Release/${exe("whisper-server")}`, installedAt: "2026-12-20T00:00:00Z" }),
    );
    const bin = path.join(home, "bin");
    touch(path.join(bin, exe("whisper-server")));
    touch(path.join(bin, exe("audiocpp_server")));
    const found = await findSpeechEngines({ home, env: { PATH: [bin, bin].join(path.delimiter) }, directory, run: scripted() });
    expect(found.map((f) => `${f.kind}:${f.origin}`)).toEqual(["whisper:store", "whisper:path", "audiocpp:path"]);
    expect(found[0]).toMatchObject({ id, version: "whisper.cpp b5907", backend: "cpu", runs: true });
    expect(found[2]).toMatchObject({ espeak: false, backend: "cuda" });
  });
});

describe("probeSpeechEngine", () => {
  it("tells a missing DLL and a program that is gone from one that runs", async () => {
    const dll: EngineRunner = async () => ({ code: 3221225781, stdout: "", stderr: "" });
    expect(await probeSpeechEngine("audiocpp", "x", { run: dll })).toEqual({ runs: false, detail: "it does not start: a library it needs (a DLL) is missing" });
    const gone: EngineRunner = async () => {
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    };
    expect((await probeSpeechEngine("whisper", "x", { run: gone })).detail).toBe("it is not there any more");
    expect(await probeSpeechEngine("whisper", "whisper-server", { run: scripted() })).toEqual({ runs: true });
  });
});
