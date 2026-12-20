import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SpeechEngineStore, speechFolderNameFor } from "../../src/engines/speechStore.js";
import type { SpeechEngineBuild } from "../../src/engines/speechTypes.js";
import type { EngineProgress } from "../../src/engines/types.js";

/**
 * The speech store against a real HTTP origin, with a stand-in unpacker: an "archive" is JSON naming the
 * files it holds, so whisper's `Release/` folder and audio.cpp's flat bundle with its runtime beside are
 * laid out exactly.
 */

let archives: Record<string, Buffer> = {};
let server: Server;
let origin: string;
let dir: string;

const archive = (files: Record<string, string>): Buffer => Buffer.from(JSON.stringify(files).padEnd(4_000, " "));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fakeExtract = async (file: string, into: string): Promise<void> => {
  for (const [rel, content] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)) {
    mkdirSync(path.dirname(path.join(into, rel)), { recursive: true });
    writeFileSync(path.join(into, rel), content);
  }
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = archives[req.url ?? ""];
    if (body === undefined) return void res.writeHead(404).end();
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(from > 0 ? 206 : 200, { "content-length": String(body.length - from) });
    res.end(body.subarray(from));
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
  dir = path.join(process.env.TEMP ?? "/tmp", `dai-speech-store-${Math.random().toString(36).slice(2)}`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function build(kind: SpeechEngineBuild["kind"], flavor: string, files: Record<string, string>[], opts: { tag?: string; noSha?: boolean; badSha?: boolean } = {}): SpeechEngineBuild {
  const tag = opts.tag ?? (kind === "whisper" ? "b5907" : "v0.9.8-mr3-acemusic-unsloth.1");
  const assets = files.map((f, i) => {
    const name = `${kind}-${flavor}-${tag}-${i}.zip`;
    const body = archive(f);
    archives[`/${name}`] = body;
    return { name, url: `${origin}/${name}`, size: body.length, ...(opts.noSha ? {} : { sha256: opts.badSha ? "0".repeat(64) : sha(body) }) };
  });
  return {
    id: `${kind}:${kind === "whisper" ? "ggml-org" : "unsloth"}:${tag}:windows-x64-${flavor}`,
    kind,
    repo: kind === "whisper" ? "ggml-org/whisper.cpp" : "unslothai/audio.cpp",
    tag,
    os: "windows",
    arch: "x64",
    backend: /cuda/.test(flavor) ? "cuda" : "cpu",
    flavor,
    assets,
    sizeBytes: assets.reduce((n, a) => n + a.size, 0),
  };
}

const store = (onProgress?: (p: EngineProgress) => void) => new SpeechEngineStore({ directory: dir, extract: fakeExtract, ...(onProgress !== undefined ? { onProgress } : {}) });

describe("SpeechEngineStore", () => {
  it("installs whisper from a zip with a Release folder, and makes it the whisper engine in use", async () => {
    const progress: EngineProgress[] = [];
    const s = store((p) => progress.push(p));
    const engine = await s.install(build("whisper", "cpu", [{ "Release/whisper-server.exe": "srv", "Release/whisper.dll": "dll" }]));
    expect(engine.id).toBe("whisper-ggml-org-b5907-windows-x64-cpu");
    expect(engine.server).toBe(path.join(dir, engine.id, "Release", "whisper-server.exe"));
    expect(readFileSync(engine.server, "utf8")).toBe("srv");
    expect(s.installed().map((e) => e.id)).toEqual([engine.id]);
    expect(s.inUse("whisper")).toEqual({ kind: "store", id: engine.id });
    expect(s.inUse("audiocpp")).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(dir, "speech.json"), "utf8"))).toEqual({ inUse: { whisper: { kind: "store", id: engine.id } } });
    expect(progress.map((p) => p.phase)).toEqual(expect.arrayContaining(["download", "verify", "extract"]));
    // Downloads are cleared away; the staging folder is gone.
    expect(readdirSync(path.join(dir, ".downloads"))).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith(".staging"))).toEqual([]);
  });

  it("puts audio.cpp's CUDA runtime beside its server, and keeps each kind's choice apart", async () => {
    const s = store();
    const whisper = await s.install(build("whisper", "cpu", [{ "whisper-server.exe": "w" }]));
    const audio = await s.install(build("audiocpp", "cuda13", [{ "audiocpp_server.exe": "a", "espeak-ng-data.bin": "e" }, { "cudart64_13.dll": "rt", "cublas64_13.dll": "b" }]));
    expect(existsSync(path.join(audio.dir, "cudart64_13.dll"))).toBe(true);
    expect(s.inUse("audiocpp")).toEqual({ kind: "store", id: audio.id });
    expect(s.inUse("whisper")).toEqual({ kind: "store", id: whisper.id });
    expect(() => s.use("whisper", { kind: "store", id: audio.id })).toThrow(/is a audiocpp engine/);
    expect(() => s.use("whisper", { kind: "store", id: "nope" })).toThrow(/no speech engine "nope"/);
    s.use("whisper", { kind: "external", path: "C:/tools/whisper-server.exe" });
    expect(s.inUse("whisper")).toEqual({ kind: "external", path: "C:/tools/whisper-server.exe" });
    s.remove(audio.id);
    expect(s.inUse("audiocpp")).toBeUndefined();
    expect(s.inUse("whisper")).toEqual({ kind: "external", path: "C:/tools/whisper-server.exe" });
    s.clearUse("whisper");
    expect(s.inUse("whisper")).toBeUndefined();
  });

  it("refuses a file that is not what its release published, and an audio.cpp file no index vouches for", async () => {
    const s = store();
    await expect(s.install(build("whisper", "cpu", [{ "whisper-server.exe": "w" }], { badSha: true }))).rejects.toThrow(/is not the file its release published/);
    await expect(s.install(build("audiocpp", "cpu", [{ "audiocpp_server.exe": "a" }], { noSha: true }))).rejects.toThrow(/sha256 index does not cover/);
    await expect(s.install(build("whisper", "cpu", [{ "whisper-cli.exe": "w" }]))).rejects.toThrow(/without whisper-server in it/);
    expect(s.installed()).toEqual([]);
  });

  it("coalesces concurrent installs, and keeps only the newest of a kind and accelerator", async () => {
    const s = store();
    const b = build("whisper", "cpu", [{ "whisper-server.exe": "w" }]);
    const [one, two] = await Promise.all([s.install(b), s.install(b)]);
    expect(one).toEqual(two);
    s.use("whisper", { kind: "external", path: "/elsewhere/whisper-server" });
    const newer = await s.install(build("whisper", "cpu", [{ "whisper-server.exe": "w2" }], { tag: "b6000" }));
    expect(s.installed().map((e) => e.id)).toEqual([newer.id]);
    expect(speechFolderNameFor(newer.build)).toBe("whisper-ggml-org-b6000-windows-x64-cpu");
  });
});
