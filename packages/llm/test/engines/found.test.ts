import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEngines, parseBuildInfo, probeEngine } from "../../src/engines/found.js";
import { EngineStore } from "../../src/engines/store.js";
import type { EngineRunner } from "../../src/engines/types.js";

/**
 * Finding engines, with a scripted runner standing in for `llama-server` (its answers are copied from
 * real builds on a Windows machine with an RTX 4090) and real folders laid out the way Unsloth Studio,
 * the PATH and winget lay them out. Names follow this host's platform, as `findEngines` does.
 */

const windows = process.platform === "win32";
const exe = windows ? "llama-server.exe" : "llama-server";

const NEW_VERSION =
  "version: 1.1.1-dev (build 13171, commit 368fbb730)\nbuilt with MSVC 19.44.35230.0 for Windows AMD64 (Compiled by the Unsloth team)\n";
const GPU = "Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23036 MiB free)\n";
const NONE = "Available devices:\n  (none)\n";

const BUILD_INFO = `llama.cpp version: b13171-mix-036ab38
requested source ref: b13171-mix-036ab38
resolved source ref: b13171-mix-036ab38
variant: cuda13-older
runtime line: cuda13
coverage class: older
bundle rank: 40
docker image: github-hosted windows-2022, CUDA 13.3 (NVIDIA redist)
backend: CUDA
toolkit version: 13.3
supported sms: 75,80,86,89
notes: CUDA 13 older bundle.
cuda runtime: not bundled; requires cudart64_13.dll, cublas64_13.dll, cublasLt64_13.dll (a CUDA 13.x toolkit, or NVIDIA's CUDA 13 runtime and cuBLAS pip wheels as PyTorch installs them) on PATH or beside the binaries
`;

let home: string;
beforeEach(() => {
  home = path.join(process.env.TEMP ?? "/tmp", `dai-found-${Math.random().toString(36).slice(2)}`);
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const touch = (file: string, content = "x") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

/** A runner that answers like llama-server: GPU devices only when `gpuDir` is on the PATH it is given. */
function scripted(opts: { gpuDir?: string; version?: string; calls?: { command: string; args: readonly string[]; env?: Record<string, string> }[] } = {}): EngineRunner {
  return async (command, args, options) => {
    opts.calls?.push({ command, args, ...(options?.env !== undefined ? { env: options.env } : {}) });
    if (args[0] === "--version") return { code: 0, stdout: "", stderr: opts.version ?? NEW_VERSION };
    const pathValue = Object.entries(options?.env ?? {}).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
    const gpu = opts.gpuDir !== undefined && pathValue.split(path.delimiter).includes(opts.gpuDir);
    return { code: 0, stdout: gpu ? GPU : NONE, stderr: "" };
  };
}

describe("probeEngine", () => {
  it("reads the build number as the version, and the backend from the device", async () => {
    const run: EngineRunner = async (_c, args) => ({ code: 0, stdout: args[0] === "--version" ? NEW_VERSION : GPU, stderr: "" });
    expect(await probeEngine("x", { run })).toEqual({
      runs: true,
      version: "b13171",
      devices: ["CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23036 MiB free)"],
      backend: "cuda",
    });
  });

  it("reads an older build's version from stderr as its first token", async () => {
    const run: EngineRunner = async (_c, args) =>
      args[0] === "--version" ? { code: 0, stdout: "", stderr: "version: 6123 (abc1234)\nbuilt with clang" } : { code: 0, stdout: "Available devices:\n  Vulkan0: AMD Radeon (8 GiB)\n", stderr: "" };
    expect(await probeEngine("x", { run })).toMatchObject({ runs: true, version: "6123", backend: "vulkan" });
  });

  it("says a DLL is missing when Windows reports STATUS_DLL_NOT_FOUND", async () => {
    for (const code of [3221225781, -1073741515]) {
      const run: EngineRunner = async () => ({ code, stdout: "", stderr: "" });
      expect(await probeEngine("x", { run })).toEqual({ runs: false, detail: expect.stringMatching(/DLL\) is missing/) });
    }
  });

  it("reports a binary that is not there as not running, without throwing", async () => {
    const run: EngineRunner = async () => {
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    };
    expect(await probeEngine("x", { run })).toEqual({ runs: false, detail: "it is not there any more" });
  });

  it("says a CUDA build listing no GPU did not find its runtime", async () => {
    const server = path.join(home, "bin", exe);
    touch(server);
    touch(path.join(home, "bin", "ggml-cuda.dll"));
    const probe = await probeEngine(server, { run: scripted() });
    expect(probe).toMatchObject({ runs: true, devices: [], backend: "cuda" });
    expect(probe.detail).toMatch(/CUDA runtime libraries were not found/);
  });

  it("puts pathDirs ahead of the PATH under the key the environment already uses", async () => {
    const calls: { command: string; args: readonly string[]; env?: Record<string, string> }[] = [];
    // A folder as this platform writes one: "D:/cuda" would split at its own colon on Linux.
    const cuda = process.platform === "win32" ? "D:/cuda" : "/opt/cuda/bin";
    await probeEngine("x", { run: scripted({ calls }), pathDirs: [cuda] });
    const env = calls[0]!.env!;
    const keys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
    expect(keys).toHaveLength(1);
    expect(env[keys[0]!]!.split(path.delimiter)[0]).toBe(cuda);
  });
});

describe("parseBuildInfo", () => {
  it("reads Unsloth's BUILD_INFO.txt", () => {
    expect(parseBuildInfo(BUILD_INFO)).toEqual({
      version: "b13171-mix-036ab38",
      backend: "cuda",
      variant: "cuda13-older",
      cudaRuntimeBundled: false,
      requiredLibraries: ["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll"],
    });
  });

  it("reads a bundled runtime and Linux library names", () => {
    expect(parseBuildInfo("backend: CUDA\ncuda runtime: bundled (libcudart.so.13, libcublas.so.13)")).toMatchObject({
      cudaRuntimeBundled: true,
      requiredLibraries: ["libcudart.so.13", "libcublas.so.13"],
    });
  });
});

describe("findEngines", () => {
  const unslothServer = () =>
    windows ? path.join(home, ".unsloth", "llama.cpp", "build", "bin", "Release", exe) : path.join(home, ".unsloth", "llama.cpp", "build", "bin", exe);
  const torchLib = () =>
    windows
      ? path.join(home, ".unsloth", "studio", "unsloth_studio", "Lib", "site-packages", "torch", "lib")
      : path.join(home, ".unsloth", "studio", "unsloth_studio", "lib", "python3.12", "site-packages", "torch", "lib");

  it("finds Unsloth Studio's build, with Studio's CUDA libraries ahead of the PATH, and it sees the GPU", async () => {
    touch(unslothServer());
    touch(path.join(home, ".unsloth", "llama.cpp", "BUILD_INFO.txt"), BUILD_INFO);
    for (const lib of ["cudart64_13.dll", "cublas64_13.dll", "cublasLt64_13.dll"]) touch(path.join(torchLib(), lib));
    const engines = await findEngines({ home, env: { PATH: "" }, run: scripted({ gpuDir: torchLib() }) });
    expect(engines).toEqual([
      {
        path: unslothServer(),
        origin: "unsloth",
        runs: true,
        version: "b13171-mix-036ab38",
        backend: "cuda",
        devices: ["CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23036 MiB free)"],
        pathDirs: [torchLib()],
      },
    ]);
  });

  it("gathers the libraries from NVIDIA's pip-wheel folders when no one folder has them all", async () => {
    touch(unslothServer());
    touch(path.join(home, ".unsloth", "llama.cpp", "BUILD_INFO.txt"), BUILD_INFO);
    const site = path.dirname(path.dirname(torchLib()));
    const rt = path.join(site, "nvidia", "cuda_runtime", windows ? "bin" : "lib");
    const blas = path.join(site, "nvidia", "cublas", windows ? "bin" : "lib");
    touch(path.join(rt, "cudart64_13.dll"));
    touch(path.join(blas, "cublas64_13.dll"));
    touch(path.join(blas, "cublasLt64_13.dll"));
    const [engine] = await findEngines({ home, env: { PATH: "" }, run: scripted() });
    expect(new Set(engine!.pathDirs)).toEqual(new Set([rt, blas]));
  });

  it("says the build runs on the CPU when its CUDA runtime is nowhere", async () => {
    touch(unslothServer());
    touch(path.join(home, ".unsloth", "llama.cpp", "BUILD_INFO.txt"), BUILD_INFO);
    const [engine] = await findEngines({ home, env: { PATH: "" }, run: scripted() });
    expect(engine).toMatchObject({ origin: "unsloth", runs: true, devices: [], backend: "cuda" });
    expect(engine!.pathDirs).toBeUndefined();
    expect(engine!.detail).toMatch(/not bundled and was not found here, so it runs on the CPU/);
  });

  it("looks where a person said an engine is, while that one is in use and there", async () => {
    const store = new EngineStore({ directory: path.join(home, "store") });
    const at = path.join(home, "somewhere", exe);
    store.use({ kind: "external", path: at });
    expect(await findEngines({ home, env: { PATH: "" }, run: scripted(), store })).toEqual([]);
    touch(at);
    expect(await findEngines({ home, env: { PATH: "" }, run: scripted(), store })).toMatchObject([{ path: at, origin: "named", runs: true }]);
    // One the PATH has too is the PATH's.
    expect(await findEngines({ home, env: { PATH: path.dirname(at), PATHEXT: ".EXE" }, run: scripted(), store })).toMatchObject([{ origin: "path" }]);
  });

  it("reports the store's installs first, then the PATH's, each real path once", async () => {
    const storeDir = path.join(home, "store");
    const folder = path.join(storeDir, "ggml-org-b13526-windows-x64-cpu");
    touch(path.join(folder, exe));
    writeFileSync(
      path.join(folder, "engine.json"),
      JSON.stringify({ build: { id: "ggml-org:b13526:windows-x64-cpu", tag: "b13526", backend: "cpu", source: "ggml-org" }, server: exe, installedAt: "2026-12-19T00:00:00Z" }),
    );
    const onPath = path.join(home, "tools");
    touch(path.join(onPath, exe));
    // The store's folder on the PATH too, and the tools folder twice (case-changed on Windows): once each.
    const env = { PATH: [folder, onPath, windows ? onPath.toUpperCase() : onPath].join(path.delimiter), PATHEXT: ".COM;.EXE;.BAT" };
    const engines = await findEngines({ home, env, run: scripted({ version: "version: 6123 (abc1234)" }), store: new EngineStore({ directory: storeDir }) });
    expect(engines.map((e) => [e.origin, e.path, e.version])).toEqual([
      ["store", path.join(folder, exe), "b13526"],
      ["path", path.join(onPath, exe), "6123"],
    ]);
    expect(engines[0]!.id).toBe("ggml-org-b13526-windows-x64-cpu");
    // A CPU build listing no GPU is as built; one of unknown build is told it runs on the CPU.
    expect(engines[0]!.detail).toBeUndefined();
    expect(engines[1]!.detail).toBe("it lists no GPU, so it runs on the CPU");
  });

  it.runIf(windows)("calls winget's link an engine from winget, once though it is also on the PATH", async () => {
    const local = path.join(home, "AppData", "Local");
    const links = path.join(local, "Microsoft", "WinGet", "Links");
    touch(path.join(links, exe));
    const engines = await findEngines({ home, env: { Path: links, LOCALAPPDATA: local }, run: scripted() });
    expect(engines.map((e) => [e.origin, e.path])).toEqual([["winget", path.join(links, exe)]]);
  });

  it("never throws: an engine that cannot be run is reported as not running", async () => {
    touch(unslothServer());
    const run: EngineRunner = async () => {
      throw new Error("boom");
    };
    const engines = await findEngines({ home, env: {}, run });
    expect(engines).toEqual([{ path: unslothServer(), origin: "unsloth", runs: false, detail: expect.stringMatching(/boom/) }]);
  });
});
