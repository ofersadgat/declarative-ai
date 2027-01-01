import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  downloadSpeechModel,
  findCachedSpeechModels,
  removeSpeechModel,
  speechCatalogFiles,
  speechModelCatalog,
  speechModelEntry,
  type DownloadRepoFilesLike,
} from "../../src/engines/speechModels.js";
import { linkSpeechModel, speechRouteFor } from "../../src/engines/speechRoute.js";
import type { CachedSpeechModel, SpeechModelEntry } from "../../src/engines/speechTypes.js";

const LISTING = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "speech-hub-listing.json"), "utf8"),
) as Record<string, [string, number][]>;

let root: string;
let cache: string;
let store: string;
beforeEach(() => {
  root = path.join(process.env.TEMP ?? "/tmp", `dai-speech-models-${Math.random().toString(36).slice(2)}`);
  cache = path.join(root, "hub");
  store = path.join(root, "speech");
  mkdirSync(cache, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const entry = (id: string): SpeechModelEntry => speechModelEntry(id)!;

/** Lay a model's files into a cache snapshot as huggingface_hub does on Windows without symlink rights (real files). */
function cacheModel(e: SpeechModelEntry, revision = "a".repeat(40), opts: { only?: number; main?: boolean; bytes?: number } = {}): string {
  const repoDir = path.join(cache, `models--${e.repo.replace("/", "--")}`);
  const snap = path.join(repoDir, "snapshots", revision);
  e.files.slice(0, opts.only ?? e.files.length).forEach((f) => {
    const file = path.join(snap, ...f.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, Buffer.alloc(opts.bytes ?? 64, 7));
  });
  if (opts.main !== false) {
    mkdirSync(path.join(repoDir, "refs"), { recursive: true });
    writeFileSync(path.join(repoDir, "refs", "main"), revision);
  }
  return snap;
}

describe("speechModelCatalog", () => {
  const catalog = speechModelCatalog();

  it("has unique ids, every file in the recorded hub listing at its recorded size", () => {
    expect(new Set(catalog.map((e) => e.id)).size).toBe(catalog.length);
    for (const e of catalog) {
      const listed = new Map(LISTING[e.repo]);
      expect(listed.size, e.repo).toBeGreaterThan(0);
      const files = speechCatalogFiles(e.id);
      expect(files.map((f) => f.path)).toEqual(e.files);
      for (const f of files) {
        expect(listed.get(f.path), `${e.id} ${f.path}`).toBe(f.size);
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(e.sizeBytes).toBe(files.reduce((n, f) => n + f.size, 0));
    }
  });

  it("is sane per kind: whisper files are ggml .bin; audio.cpp entries name a family, their entry, and files beside it", () => {
    for (const e of catalog) {
      if (e.kind === "whisper") {
        expect(e.tasks).toEqual(["transcribe"]);
        expect(e.files).toHaveLength(1);
        expect(e.files[0]).toMatch(/^ggml-[a-z0-9._-]+\.bin$/);
        expect(e.family).toBeUndefined();
      } else {
        expect(e.family).toMatch(/^[a-z0-9_]+$/);
        expect(e.files).toContain(e.entry);
        const folder = e.entry!.slice(0, e.entry!.lastIndexOf("/") + 1);
        for (const f of e.files) expect(f.startsWith(folder)).toBe(true);
      }
      if (e.tasks.includes("speak")) expect(e.kind).toBe("audiocpp");
      if (e.voices !== undefined) expect(e.voices.length).toBeGreaterThan(0);
    }
    // One recommended per kind and task.
    const recommended = catalog.filter((e) => e.recommended).map((e) => `${e.kind}:${e.tasks.join()}`);
    expect(recommended.sort()).toEqual(["audiocpp:speak", "audiocpp:transcribe", "whisper:transcribe"]);
    expect(entry("audiocpp:Kokoro-82M-GGUF:q8_0")).toMatchObject({ family: "kokoro_tts", needsEspeak: true, sizeBytes: 189550976 });
    expect(entry("audiocpp:Kokoro-82M-GGUF:q8_0").voices![0]).toBe("af_heart");
    expect(entry("whisper:base.en-q8_0").sizeBytes).toBe(81781811);
  });
});

describe("findCachedSpeechModels", () => {
  it("finds complete models (refs/main's snapshot first) and partial ones, and nothing that is not there", () => {
    const kokoro = entry("audiocpp:Kokoro-82M-GGUF:q8_0");
    const pocket = entry("audiocpp:PocketTTS-GGUF:english-q8_0");
    const snap = cacheModel(kokoro);
    cacheModel(pocket, "b".repeat(40), { only: 1, main: false });
    const found = findCachedSpeechModels({ env: {}, home: root, dirs: [cache] });
    expect(found.map((f) => f.entry.id).sort()).toEqual([kokoro.id, pocket.id].sort());
    expect(found.find((f) => f.entry.id === kokoro.id)).toMatchObject({ complete: true, bytes: 64, revision: "a".repeat(40), path: path.join(snap, "Kokoro-82M-GGUF", "kokoro-82m-q8_0.gguf") });
    const partial = found.find((f) => f.entry.id === pocket.id)!;
    expect(partial).toMatchObject({ complete: false, bytes: 64 });
    expect(partial.path).toBeUndefined();
  });
});

describe("downloadSpeechModel", () => {
  it("downloads every file of an entry through downloadRepoFiles and returns it as cached", async () => {
    const pocket = entry("audiocpp:PocketTTS-GGUF:english-q8_0");
    const calls: Parameters<DownloadRepoFilesLike>[0][] = [];
    const download: DownloadRepoFilesLike = async (o) => {
      calls.push(o);
      const snap = cacheModel(pocket, "c".repeat(40));
      return { revision: "c".repeat(40), files: o.paths.map((p) => ({ path: p, localPath: path.join(snap, ...p.split("/")), size: 64 })) };
    };
    const got = await downloadSpeechModel({ entry: pocket, cacheDir: cache, token: "hf_x", download });
    expect(calls[0]).toMatchObject({ repo: "audio-cpp/audio.cpp-gguf", paths: pocket.files, cacheDir: cache, token: "hf_x" });
    expect(got).toMatchObject({ complete: true, bytes: 128, revision: "c".repeat(40) });
    expect(got.path).toBe(path.join(cache, "models--audio-cpp--audio.cpp-gguf", "snapshots", "c".repeat(40), "PocketTTS-GGUF", "english", "pocket-tts-english-q8_0.gguf"));
    const short: DownloadRepoFilesLike = async () => ({ revision: "d".repeat(40), files: [] });
    await expect(downloadSpeechModel({ entry: pocket, cacheDir: cache, download: short })).rejects.toThrow(/did not fetch/);
  });
});

describe("removeSpeechModel", () => {
  it("removes one model of a shared repo, its blobs and its links, and leaves the other models", async () => {
    const kokoro = entry("audiocpp:Kokoro-82M-GGUF:q8_0");
    const piper = entry("audiocpp:Piper-TTS-GGUF:en-us-lessac-medium");
    const rev = "e".repeat(40);
    cacheModel(kokoro, rev, { bytes: 1000 });
    cacheModel(piper, rev, { bytes: 500 });
    const [model] = findCachedSpeechModels({ env: {}, home: root, dirs: [cache], entries: [kokoro] });
    const linked = linkSpeechModel(model!, store);
    expect(statSync(linked).nlink).toBeGreaterThanOrEqual(2);
    const freed = await removeSpeechModel(model!, cache, { directory: store });
    expect(freed).toBe(1000);
    expect(existsSync(linked)).toBe(false);
    expect(existsSync(model!.path!)).toBe(false);
    expect(findCachedSpeechModels({ env: {}, home: root, dirs: [cache] }).map((f) => f.entry.id)).toEqual([piper.id]);
    const [p] = findCachedSpeechModels({ env: {}, home: root, dirs: [cache], entries: [piper] });
    expect(await removeSpeechModel(p!, cache)).toBe(500);
    expect(existsSync(path.join(cache, "models--audio-cpp--audio.cpp-gguf"))).toBe(false);
  });

  it("removes a symlinked snapshot file's blob when nothing else links to it", async (ctx) => {
    const whisper = entry("whisper:base.en-q8_0");
    const repoDir = path.join(cache, "models--ggerganov--whisper.cpp");
    const sha = speechCatalogFiles(whisper.id)[0]!.sha256;
    mkdirSync(path.join(repoDir, "blobs"), { recursive: true });
    writeFileSync(path.join(repoDir, "blobs", sha), Buffer.alloc(300));
    writeFileSync(path.join(repoDir, "blobs", `${sha}.incomplete`), Buffer.alloc(10));
    const snap = path.join(repoDir, "snapshots", "f".repeat(40));
    mkdirSync(snap, { recursive: true });
    try {
      symlinkSync(path.join("..", "..", "blobs", sha), path.join(snap, "ggml-base.en-q8_0.bin"));
    } catch {
      ctx.skip(); // no symlink rights here
    }
    const [model] = findCachedSpeechModels({ env: {}, home: root, dirs: [cache], entries: [whisper] });
    expect(model).toMatchObject({ complete: true, bytes: 300 });
    expect(await removeSpeechModel(model!, cache)).toBe(310);
    expect(existsSync(repoDir)).toBe(false);
  });
});

describe("removeSpeechModel with huggingface_hub's shared blob store", () => {
  /** Kokoro laid out as downloadRepoFiles lays it with the store on: snapshot → repo blob → store file. */
  function sharedKokoro(otherRepoKeepsIt: boolean): { model: CachedSpeechModel; store: string } | undefined {
    const e = entry("audiocpp:Kokoro-82M-GGUF:q8_0");
    const sha = speechCatalogFiles(e.id)[0]!.sha256;
    const xet = "9".repeat(64);
    const storeFile = path.join(cache, "blobs", "99", xet);
    mkdirSync(path.dirname(storeFile), { recursive: true });
    writeFileSync(path.join(cache, "blobs", ".huggingface-shared-blobs"), "1\n");
    writeFileSync(storeFile, Buffer.alloc(2000));
    const repos = ["models--audio-cpp--audio.cpp-gguf", ...(otherRepoKeepsIt ? ["models--someone--kokoro"] : [])];
    writeFileSync(`${storeFile}.refs`, repos.map((r) => `${r}/blobs/${sha}\n`).join(""));
    try {
      for (const r of repos) {
        mkdirSync(path.join(cache, r, "blobs"), { recursive: true });
        symlinkSync(path.join("..", "..", "blobs", "99", xet), path.join(cache, r, "blobs", sha));
      }
      const snap = path.join(cache, repos[0]!, "snapshots", "a".repeat(40), "Kokoro-82M-GGUF");
      mkdirSync(snap, { recursive: true });
      symlinkSync(path.join("..", "..", "..", "blobs", sha), path.join(snap, "kokoro-82m-q8_0.gguf"));
    } catch {
      return undefined; // no symlink rights here
    }
    writeFileSync(path.join(cache, repos[0]!, "blobs", `${sha}.xet.json`), "{}");
    const model = findCachedSpeechModels({ env: {}, home: root, dirs: [cache], entries: [e] })[0]!;
    return { model, store: storeFile };
  }

  it("collects the store file when no other repo links to it, after the links farm lets go of it", async (ctx) => {
    const laid = sharedKokoro(false);
    if (laid === undefined) return ctx.skip();
    expect(laid.model).toMatchObject({ complete: true, bytes: 2000 });
    linkSpeechModel(laid.model, store);
    expect(statSync(laid.store).nlink).toBe(2);
    // The store file and its chunk record ("{}").
    expect(await removeSpeechModel(laid.model, cache, { directory: store })).toBe(2002);
    expect(existsSync(laid.store)).toBe(false);
    expect(existsSync(`${laid.store}.refs`)).toBe(false);
    expect(existsSync(path.join(cache, "models--audio-cpp--audio.cpp-gguf"))).toBe(false);
    expect(existsSync(path.join(store, "links", "audiocpp-Kokoro-82M-GGUF-q8_0"))).toBe(false);
  });

  it("keeps the store file another repo still links to, and frees only its chunk record", async (ctx) => {
    const laid = sharedKokoro(true);
    if (laid === undefined) return ctx.skip();
    // Only its chunk record ("{}").
    expect(await removeSpeechModel(laid.model, cache)).toBe(2);
    expect(existsSync(laid.store)).toBe(true);
    expect(readFileSync(`${laid.store}.refs`, "utf8")).toBe(`models--someone--kokoro/blobs/${speechCatalogFiles("audiocpp:Kokoro-82M-GGUF:q8_0")[0]!.sha256}\n`);
  });
});

describe("speechRouteFor", () => {
  const cached = (e: SpeechModelEntry): CachedSpeechModel => findCachedSpeechModels({ env: {}, home: root, dirs: [cache], entries: [e] })[0]!;

  it("serves whisper on a secret request path, with --no-gpu only when asked", () => {
    const e = entry("whisper:small-q8_0");
    cacheModel(e);
    const model = cached(e);
    const route = speechRouteFor({ kind: "whisper", path: "/bin/whisper-server", backend: "cuda" }, model, { port: 18555, task: "transcribe", directory: store, threads: 6 });
    const secret = /\/([0-9a-f]{32})$/.exec(route.baseURL)![1]!;
    expect(route).toMatchObject({ kind: "whisper", model: model.path, entry: e.id, baseURL: `http://127.0.0.1:18555/${secret}` });
    expect(route.serve.args).toEqual(["-m", model.path, "--host", "127.0.0.1", "--port", "18555", "--request-path", `/${secret}`, "-t", "6"]);
    const cpu = speechRouteFor({ kind: "whisper", path: "/bin/whisper-server" }, model, { port: 18555, task: "transcribe", directory: store, gpu: false });
    expect(cpu.serve.args).toContain("-ng");
    expect(() => speechRouteFor({ kind: "audiocpp", path: "/bin/audiocpp_server" }, model, { port: 1, task: "transcribe", directory: store })).toThrow(/is a whisper model/);
    expect(() => speechRouteFor({ kind: "whisper", path: "/bin/whisper-server" }, model, { port: 1, task: "speak", directory: store })).toThrow(/cannot speak/);
  });

  it("serves audio.cpp from hard links in the store, with a config, a home and Studio's CUDA folders", () => {
    const e = entry("audiocpp:PocketTTS-GGUF:english-q8_0");
    const snap = cacheModel(e);
    const model = cached(e);
    const route = speechRouteFor({ kind: "audiocpp", path: "/a/audiocpp_server", backend: "cuda", pathDirs: ["/torch/lib"], espeak: true }, model, { port: 18556, task: "speak", directory: store, threads: 8 });
    const farm = path.join(store, "links", "audiocpp-PocketTTS-GGUF-english-q8_0");
    const served = path.join(farm, "pocket-tts-english-q8_0.gguf");
    expect(statSync(served).ino).toBe(statSync(path.join(snap, "PocketTTS-GGUF", "english", "pocket-tts-english-q8_0.gguf")).ino);
    expect(existsSync(path.join(farm, "embeddings", "alba.safetensors"))).toBe(true);
    expect(route).toMatchObject({ kind: "audiocpp", baseURL: "http://127.0.0.1:18556", voice: "alba", serve: { command: "/a/audiocpp_server", path: ["/torch/lib"] } });
    expect(route.modelId).toMatch(/^speech-[0-9a-f]{12}$/);
    expect(route.serve.args).toEqual(["--config", path.join(store, "run", "audiocpp-speak", "server.json"), "--no-ui", "--threads", "8"]);
    expect(route.serve.config).toEqual({
      host: "127.0.0.1",
      port: 18556,
      backend: "cuda",
      lazy_load: false,
      max_loaded_models: 1,
      busy_timeout_ms: 0,
      models: [{ id: route.modelId, family: "pocket_tts", path: served, task: "tts", mode: "offline" }],
    });
    expect(route.serve.cwd).toBe(path.join(store, "home"));
    expect(route.serve.env).toEqual({ HOME: route.serve.cwd, USERPROFILE: route.serve.cwd, APPDATA: route.serve.cwd, LOCALAPPDATA: route.serve.cwd });
    // Linking again leaves the same files.
    expect(linkSpeechModel(model, store)).toBe(served);
    const named = speechRouteFor({ kind: "audiocpp", path: "/a/audiocpp_server", espeak: true }, model, { port: 1, task: "speak", directory: store, name: "kokoro-82m" });
    expect(named.serve.args[1]).toBe(path.join(store, "run", "audiocpp-kokoro-82m", "server.json"));
    const cpu = speechRouteFor({ kind: "audiocpp", path: "/a/audiocpp_server", backend: "cuda" }, model, { port: 1, task: "speak", directory: store, gpu: false, voice: "alba" });
    expect((cpu.serve.config as { backend: string }).backend).toBe("cpu");
  });

  it("refuses an eSpeak voice on a server without eSpeak's data", () => {
    const e = entry("audiocpp:Kokoro-82M-GGUF:q8_0");
    cacheModel(e);
    expect(() => speechRouteFor({ kind: "audiocpp", path: "/a/audiocpp_server", espeak: false }, cached(e), { port: 1, task: "speak", directory: store })).toThrow(/needs eSpeak-ng's data/);
  });
});


