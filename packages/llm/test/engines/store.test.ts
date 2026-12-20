import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EngineStore, folderNameFor, tarExtract } from "../../src/engines/store.js";
import type { EngineBuild, EngineProgress } from "../../src/engines/types.js";

/**
 * The engine store against a real HTTP origin (resume, range handling and integrity are transport
 * behaviour), with a stand-in unpacker: an "archive" here is JSON naming the files it holds, so layouts
 * (flat, a top folder, a companion runtime) are written out exactly without a real zip. `tarExtract`
 * itself is checked once against the system's tar.
 */

/** Archives the origin serves, by URL path. */
let archives: Record<string, Buffer> = {};
let mode: { ignoreRange?: boolean; cutAfter?: number; stallAfter?: number } = {};
let requests: { url: string; range: string | undefined }[] = [];
let server: Server;
let origin: string;
let dir: string;

const archive = (files: Record<string, string>): Buffer => Buffer.from(JSON.stringify(files).padEnd(20_000, " "));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** The stand-in unpacker: writes out the files the JSON names. */
const fakeExtract = async (file: string, into: string): Promise<void> => {
  const files = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(into, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
};

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", range: req.headers.range });
    const body = archives[req.url ?? ""];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    const range = mode.ignoreRange ? undefined : req.headers.range;
    const from = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
    const slice = body.subarray(from);
    if (mode.stallAfter !== undefined) {
      // Send some, then hang: the client aborts.
      res.writeHead(from > 0 ? 206 : 200, { "content-length": String(slice.length) });
      res.write(slice.subarray(0, mode.stallAfter));
      return;
    }
    const payload = mode.cutAfter !== undefined ? slice.subarray(0, mode.cutAfter) : slice;
    res.writeHead(from > 0 && !mode.ignoreRange ? 206 : 200, { "content-length": String(payload.length) });
    res.end(payload);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  archives = {};
  mode = {};
  requests = [];
  dir = path.join(process.env.TEMP ?? "/tmp", `dai-engines-${Math.random().toString(36).slice(2)}`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A build whose assets the origin serves. */
function buildOf(
  overrides: Partial<EngineBuild> & { files: Record<string, string>[]; badSha?: boolean; noSha?: boolean },
): EngineBuild {
  const tag = overrides.tag ?? "b100";
  const flavor = overrides.flavor ?? "cpu";
  const assets = overrides.files.map((files, i) => {
    const name = `llama-${tag}-${flavor}-${i}.zip`;
    const body = archive(files);
    archives[`/${name}`] = body;
    return {
      name,
      url: `${origin}/${name}`,
      size: body.length,
      ...(overrides.noSha ? {} : { sha256: overrides.badSha ? "0".repeat(64) : sha(body) }),
    };
  });
  const source = overrides.source ?? "ggml-org";
  const backend = overrides.backend ?? "cpu";
  return {
    id: `${source}:${tag}:windows-x64-${flavor}`,
    source,
    tag,
    os: "windows",
    arch: "x64",
    backend,
    flavor,
    assets,
    sizeBytes: assets.reduce((s, a) => s + a.size, 0),
  };
}

const storeOf = (extra: { onProgress?: (p: EngineProgress) => void } = {}) => new EngineStore({ directory: dir, extract: fakeExtract, ...extra });

describe("install", () => {
  it("downloads, verifies and unpacks a build, finds its llama-server, and puts it in use", async () => {
    const progress: EngineProgress[] = [];
    const store = storeOf({ onProgress: (p) => progress.push(p) });
    const build = buildOf({ files: [{ "llama-b100/bin/llama-server.exe": "server", "llama-b100/bin/ggml.dll": "dll" }] });

    const engine = await store.install(build);
    expect(engine.id).toBe("ggml-org-b100-windows-x64-cpu");
    expect(engine.server).toBe(path.join(dir, engine.id, "llama-b100", "bin", "llama-server.exe"));
    expect(readFileSync(engine.server, "utf8")).toBe("server");
    expect(store.installed().map((e) => e.id)).toEqual([engine.id]);
    expect(store.inUse()).toEqual({ kind: "store", id: engine.id });
    // engine.json keeps the server relative, so the store can move.
    expect(JSON.parse(readFileSync(path.join(engine.dir, "engine.json"), "utf8")).server).toBe("llama-b100/bin/llama-server.exe");
    // The archive is gone, and no staging folder is left.
    expect(readdirSync(path.join(dir, ".downloads"))).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith(".staging"))).toEqual([]);
    expect(new Set(progress.map((p) => p.phase))).toEqual(new Set(["download", "verify", "extract"]));
    expect(progress.at(-1)).toMatchObject({ buildId: build.id, phase: "extract", receivedBytes: build.assets[0]!.size });
  });

  it("unpacks a companion (the CUDA runtime) beside the binaries", async () => {
    const store = storeOf();
    const build = buildOf({
      flavor: "cuda-13.1",
      backend: "cuda",
      files: [{ "top/llama-server.exe": "server", "top/ggml-cuda.dll": "cuda" }, { "cudart64_13.dll": "rt" }],
    });
    const engine = await store.install(build);
    expect(existsSync(path.join(engine.dir, "top", "cudart64_13.dll"))).toBe(true);
  });

  it("returns an installed build without downloading again", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }] });
    const first = await store.install(build);
    requests = [];
    expect(await store.install(build)).toEqual(first);
    expect(requests).toEqual([]);
  });

  it("coalesces concurrent installs of one build onto one download", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }] });
    const [a, b] = await Promise.all([store.install(build), store.install(build)]);
    expect(a).toEqual(b);
    expect(requests).toHaveLength(1);
  });

  it("refuses a file whose checksum is wrong, deletes it, and installs nothing", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }], badSha: true });
    await expect(store.install(build)).rejects.toThrow(/not the file its release published/);
    expect(readdirSync(path.join(dir, ".downloads"))).toEqual([]);
    expect(store.installed()).toEqual([]);
    expect(store.inUse()).toBeUndefined();
  });

  it("fails plainly when the build holds no llama-server, leaving nothing installed", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "a/b/c/d/llama-server.exe": "too deep", "readme.txt": "x" }] });
    await expect(store.install(build)).rejects.toThrow(/without a llama-server/);
    expect(store.installed()).toEqual([]);
    expect(readdirSync(dir).filter((n) => !n.startsWith(".downloads"))).toEqual([]);
  });

  it("resumes a partial download with a Range request", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }] });
    const body = archives[`/${build.assets[0]!.name}`]!;
    mkdirSync(path.join(dir, ".downloads"), { recursive: true });
    writeFileSync(path.join(dir, ".downloads", `${build.assets[0]!.name}.partial`), body.subarray(0, 5000));
    await store.install(build);
    expect(requests[0]!.range).toBe("bytes=5000-");
    expect(store.installed()).toHaveLength(1);
  });

  it("starts over when the server ignores Range, rather than appending the whole file", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }] });
    const body = archives[`/${build.assets[0]!.name}`]!;
    mkdirSync(path.join(dir, ".downloads"), { recursive: true });
    writeFileSync(path.join(dir, ".downloads", `${build.assets[0]!.name}.partial`), body.subarray(0, 5000));
    mode.ignoreRange = true;
    await expect(store.install(build)).resolves.toMatchObject({ id: folderNameFor(build) });
  });

  it("keeps a short download to resume, and reports it", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }], noSha: true });
    mode.cutAfter = 3000;
    await expect(store.install(build)).rejects.toThrow(/stopped at 3000 of/);
    expect(store.installed()).toEqual([]);
    mode = {};
    await store.install(build);
    expect(requests.at(-1)!.range).toBe("bytes=3000-");
    expect(store.installed()).toHaveLength(1);
  });

  it("after an abort mid-download, nothing looks installed, and the next attempt resumes", async () => {
    const store = storeOf();
    const build = buildOf({ files: [{ "llama-server.exe": "s" }] });
    mode.stallAfter = 4000;
    const controller = new AbortController();
    const progressSeen = new Promise<void>((resolve) => {
      const watcher = new EngineStore({
        directory: dir,
        extract: fakeExtract,
        onProgress: (p) => {
          if (p.receivedBytes >= 4000) resolve();
        },
      });
      void watcher.install(build, controller.signal).catch(() => undefined);
    });
    await progressSeen;
    controller.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect(store.installed()).toEqual([]);
    expect(store.inUse()).toBeUndefined();
    mode = {};
    await store.install(build);
    expect(requests.at(-1)!.range).toBe("bytes=4000-");
    expect(store.installed()).toHaveLength(1);
  });
});

describe("choosing, removing and pruning", () => {
  it("keeps the newest install per publisher and backend, plus the one in use", async () => {
    const store = storeOf();
    const old = await store.install(buildOf({ tag: "b100", files: [{ "llama-server.exe": "1" }] }));
    expect(store.inUse()).toEqual({ kind: "store", id: old.id });
    // In use: kept when a newer one arrives.
    const mid = await store.install(buildOf({ tag: "b200", files: [{ "llama-server.exe": "2" }] }));
    expect(store.installed().map((e) => e.id).sort()).toEqual([old.id, mid.id].sort());
    // Choosing the newer one leaves the old one to the next prune.
    store.use({ kind: "store", id: mid.id });
    const vulkan = await store.install(buildOf({ tag: "b200", flavor: "vulkan", backend: "vulkan", files: [{ "llama-server.exe": "v" }] }));
    const newest = await store.install(buildOf({ tag: "b300", files: [{ "llama-server.exe": "3" }] }));
    const ids = store.installed().map((e) => e.id);
    expect(ids).toContain(newest.id);
    expect(ids).toContain(mid.id); // in use
    expect(ids).toContain(vulkan.id); // another backend
    expect(ids).not.toContain(old.id);
    expect(store.installed()[0]!.id).toBe(newest.id); // newest first
  });

  it("refuses to use an id that is not installed, and accepts an engine found elsewhere", () => {
    const store = storeOf();
    expect(() => store.use({ kind: "store", id: "nope" })).toThrow(/no engine "nope"/);
    store.use({ kind: "external", path: "C:/x/llama-server.exe" });
    expect(store.inUse()).toEqual({ kind: "external", path: "C:/x/llama-server.exe" });
    store.clearUse();
    expect(store.inUse()).toBeUndefined();
  });

  it("remove deletes the folder and clears the choice when it was the one in use", async () => {
    const store = storeOf();
    const engine = await store.install(buildOf({ files: [{ "llama-server.exe": "s" }] }));
    store.remove(engine.id);
    expect(existsSync(engine.dir)).toBe(false);
    expect(store.installed()).toEqual([]);
    expect(store.inUse()).toBeUndefined();
    expect(() => store.remove("../escape")).toThrow(/not an engine id/);
  });

  it("does not read a folder without engine.json, or a dot-folder, as installed", () => {
    mkdirSync(path.join(dir, "half-done"), { recursive: true });
    mkdirSync(path.join(dir, ".staging-x"), { recursive: true });
    writeFileSync(path.join(dir, ".staging-x", "engine.json"), "{}");
    expect(storeOf().installed()).toEqual([]);
  });

  it("names folders safely", () => {
    const build = { source: "unsloth", tag: "b13171-mix-036ab38", os: "windows", arch: "x64", flavor: "cuda13/older" } as EngineBuild;
    expect(folderNameFor(build)).toBe("unsloth-b13171-mix-036ab38-windows-x64-cuda13-older");
  });
});

describe("serve profiles", () => {
  it("remembers a profile per model, finds it by any spelling of its path, and forgets it when emptied", async () => {
    const store = storeOf();
    const model = path.join(dir, "hf", "DeepSeek-00001-of-00005.gguf");
    expect(await store.profileOf(model)).toBeUndefined();
    expect(await store.profiles()).toEqual({});
    await store.rememberProfile(model, { contextSize: 32768, kvCacheType: "q8_0", draft: { model: "d.gguf", type: undefined } as never });
    const spelled = process.platform === "win32" ? model.toUpperCase() : path.join(dir, "hf", ".", "DeepSeek-00001-of-00005.gguf");
    expect(await store.profileOf(spelled)).toEqual({ contextSize: 32768, kvCacheType: "q8_0", draft: { model: "d.gguf" } });
    // Another store on the same folder reads what this one wrote.
    expect(await new EngineStore({ directory: dir }).profileOf(model)).toEqual({ contextSize: 32768, kvCacheType: "q8_0", draft: { model: "d.gguf" } });
    await store.rememberProfile(path.join(dir, "hf", "Qwen.gguf"), { parallel: 2 });
    expect(Object.values(await store.profiles())).toHaveLength(2);
    await store.rememberProfile(spelled, {});
    expect(await store.profileOf(model)).toBeUndefined();
    expect(Object.values(await store.profiles())).toEqual([{ parallel: 2 }]);
    // Written whole and renamed into place: no temporary file is left.
    expect(readdirSync(dir).filter((f) => f.startsWith("profiles.json"))).toEqual(["profiles.json"]);
  });

  it("keeps every one of several profiles remembered at once", async () => {
    const store = storeOf();
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.rememberProfile(path.join(dir, `m${i}.gguf`), { threads: i + 1 })));
    expect(Object.values(await store.profiles()).map((p) => p.threads).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("reads a broken profiles.json as none, and an entry that is not an object as absent", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "profiles.json"), "{ not json");
    expect(await storeOf().profiles()).toEqual({});
    writeFileSync(path.join(dir, "profiles.json"), JSON.stringify({ [path.join(dir, "a.gguf")]: 3, [path.join(dir, "b.gguf")]: { parallel: 1 } }));
    expect(await storeOf().profileOf(path.join(dir, "a.gguf"))).toBeUndefined();
    expect(await storeOf().profileOf(path.join(dir, "b.gguf"))).toEqual({ parallel: 1 });
  });
});

describe("tarExtract", () => {
  it("unpacks an archive the system's tar made", async () => {
    const src = path.join(dir, "src");
    mkdirSync(path.join(src, "inner"), { recursive: true });
    writeFileSync(path.join(src, "inner", "llama-server"), "hello");
    const file = path.join(dir, process.platform === "win32" ? "a.zip" : "a.tar.gz");
    const tar = process.platform === "win32" ? path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    execFileSync(tar, process.platform === "win32" ? ["-a", "-cf", file, "-C", src, "inner"] : ["-czf", file, "-C", src, "inner"]);
    const out = path.join(dir, "out");
    await tarExtract(file, out);
    expect(readFileSync(path.join(out, "inner", "llama-server"), "utf8")).toBe("hello");
    await expect(tarExtract(path.join(dir, "missing.zip"), out)).rejects.toThrow(/unpacking missing\.zip failed/);
  });
});
