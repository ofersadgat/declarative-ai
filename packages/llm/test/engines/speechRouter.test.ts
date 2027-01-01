import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpeechRouter, type SpeechRouterWithStatus } from "../../src/engines/speechRouter.js";
import { encodeWav16, readWav } from "../../src/engines/speechWav.js";
import { freePort } from "../../src/engines/serve.js";
import type { SpeechRoute } from "../../src/engines/speechTypes.js";

/**
 * The speech router against real processes: a small node server (fixtures/fakeSpeechServer.mjs) started
 * as the route's command, answering the endpoints whisper-server and audiocpp_server answer, the way they
 * answer them (whisper 503 while loading; audio.cpp's `/v1/models` empty until the model is in).
 */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fakeSpeechServer.mjs");
let dir: string;
let routers: SpeechRouterWithStatus[] = [];
let blockers: Server[] = [];

beforeEach(() => {
  dir = path.join(process.env.TEMP ?? "/tmp", `dai-speech-router-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
});
afterEach(async () => {
  await Promise.all(routers.map((r) => r.close()));
  routers = [];
  for (const b of blockers) {
    b.closeAllConnections();
    await new Promise<void>((r) => b.close(() => r()));
  }
  blockers = [];
  rmSync(dir, { recursive: true, force: true });
});

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

async function whisperRoute(extra: Partial<SpeechRoute["serve"]> = {}): Promise<SpeechRoute> {
  const port = await freePort();
  const secret = "0123456789abcdef0123456789abcdef";
  return {
    kind: "whisper",
    model: "/models/ggml-small-q8_0.bin",
    entry: "whisper:small-q8_0",
    baseURL: `http://127.0.0.1:${port}/${secret}`,
    serve: {
      command: process.execPath,
      args: [FAKE, "whisper", "-m", "/models/ggml-small-q8_0.bin", "--host", "127.0.0.1", "--port", String(port), "--request-path", `/${secret}`, "-t", "4"],
      readyTimeoutMs: 15_000,
      ...extra,
    },
  };
}

async function audioRoute(task: "transcribe" | "speak", extra: Partial<SpeechRoute["serve"]> = {}, name: string = task): Promise<SpeechRoute> {
  const port = await freePort();
  const config = path.join(dir, "run", `audiocpp-${name}`, "server.json");
  return {
    kind: "audiocpp",
    model: "/models/kokoro-82m-q8_0.gguf",
    baseURL: `http://127.0.0.1:${port}`,
    modelId: "speech-written",
    ...(task === "speak" ? { voice: "af_heart" } : {}),
    serve: {
      command: process.execPath,
      args: [FAKE, "audiocpp", "--config", config, "--no-ui", "--threads", "4"],
      cwd: path.join(dir, "home"),
      env: { FAKE_LOADING_MS: "300" },
      config: {
        host: "127.0.0.1",
        port,
        backend: "cpu",
        lazy_load: false,
        max_loaded_models: 1,
        busy_timeout_ms: 0,
        models: [{ id: "speech-written", family: task === "speak" ? "kokoro_tts" : "qwen3_asr", path: "/x.gguf", task: task === "speak" ? "tts" : "asr", mode: "offline" }],
      },
      readyTimeoutMs: 15_000,
      ...extra,
    },
  };
}

/** A 44.1 kHz stereo float WAV: what a browser's recorder might hand over. */
function stereoFloatWav(seconds: number): Uint8Array {
  const rate = 44_100;
  const frames = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + frames * 8);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + frames * 8, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 8, 28);
  b.writeUInt16LE(8, 32);
  b.writeUInt16LE(32, 34);
  b.write("data", 36);
  b.writeUInt32LE(frames * 8, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * 300 * i) / rate) * 0.5;
    b.writeFloatLE(v, 44 + i * 8);
    b.writeFloatLE(v, 48 + i * 8);
  }
  return new Uint8Array(b);
}

const router = (...args: Parameters<typeof createSpeechRouter>) => {
  const r = createSpeechRouter(...args);
  routers.push(r);
  return r;
};

describe("createSpeechRouter", () => {
  it("starts whisper on the first call, waits out its loading, and sends 16 kHz mono 16-bit audio", { timeout: 30_000 }, async () => {
    const route = await whisperRoute();
    const port = Number(new URL(route.baseURL).port);
    const r = router({ transcribe: route });
    expect(r.tasks).toEqual(["transcribe"]);
    expect(r.running()).toEqual([]);
    expect(await portOpen(port)).toBe(false);
    const transcript = await r.transcribe(stereoFloatWav(0.5), { prompt: "Inklings" });
    expect(transcript.text).toBe("heard 16000 Hz 1 channel 16 bit, language auto, prompt Inklings");
    expect(transcript.ms).toBeGreaterThanOrEqual(0);
    expect(r.running()).toEqual(["transcribe"]);
    const again = await r.transcribe(encodeWav16(new Float32Array(1600), 16_000), { language: "en" });
    expect(again.text).toContain("language en");
    await r.close();
    expect(r.running()).toEqual([]);
    expect(await portOpen(port)).toBe(false);
  });

  it("stops a server after idleStopMs without a call, and starts it again on the next", { timeout: 30_000 }, async () => {
    const route = await audioRoute("transcribe", { idleStopMs: 300 });
    const r = router({ transcribe: route });
    const first = await r.transcribe(encodeWav16(new Float32Array(8000), 8_000));
    expect(first.text).toBe("audio.cpp heard 16000 Hz 1 channel");
    const configFile = route.serve.args[route.serve.args.indexOf("--config") + 1]!;
    const firstId = (JSON.parse(readFileSync(configFile, "utf8")) as { models: { id: string }[] }).models[0]!.id;
    expect(firstId).toMatch(/^speech-[0-9a-f]{12}$/);
    expect(firstId).not.toBe("speech-written");
    await new Promise((res) => setTimeout(res, 900));
    expect(r.running()).toEqual([]);
    expect(await portOpen(Number(new URL(route.baseURL).port))).toBe(false);
    await r.transcribe(encodeWav16(new Float32Array(1600), 16_000));
    const secondId = (JSON.parse(readFileSync(configFile, "utf8")) as { models: { id: string }[] }).models[0]!.id;
    // A model id made up for each start.
    expect(secondId).not.toBe(firstId);
  });

  it("speaks through audio.cpp with the route's voice unless the caller names one, and reports the server's error", { timeout: 30_000 }, async () => {
    const r = router({ speak: await audioRoute("speak") });
    const wav = await r.speak("Hello from Inklings.");
    const audio = readWav(wav);
    expect(audio.sampleRate).toBe(24_000);
    expect(audio.data[0]!.length).toBeGreaterThan(0);
    await expect(r.speak("Hello", { voice: "nobody" })).rejects.toThrow(/speaking failed \(HTTP 400\): unknown voice nobody/);
    await expect(r.transcribe(new Uint8Array(10))).rejects.toThrow(/no speech model is called 'transcribe' here/);
  });

  it("serves several models by name, each with a server of its own", { timeout: 30_000 }, async () => {
    const r = router({ "kokoro-82m": await audioRoute("speak", {}, "kokoro-82m"), piper: await audioRoute("speak", {}, "piper"), "qwen3-asr-0.6b": await audioRoute("transcribe", {}, "qwen3-asr-0.6b") });
    expect(r.tasks).toEqual(["transcribe", "speak"]);
    await r.speak("Hello", { route: "piper", voice: "af_bella" });
    expect(r.running()).toEqual(["piper"]);
    await Promise.all([r.speak("Hello", { route: "kokoro-82m" }), r.transcribe(encodeWav16(new Float32Array(1600), 16_000), { route: "qwen3-asr-0.6b" })]);
    expect(r.running()).toEqual(["kokoro-82m", "piper", "qwen3-asr-0.6b"]);
    await expect(r.speak("Hello", { route: "qwen3-asr-0.6b" })).rejects.toThrow(/'qwen3-asr-0.6b' does not read aloud/);
    await expect(r.speak("Hello", { route: "supertonic" })).rejects.toThrow(/no speech model is called 'supertonic'/);
  });

  it("starts on another port when the route's port is taken by something else", { timeout: 30_000 }, async () => {
    const route = await whisperRoute();
    const taken = Number(new URL(route.baseURL).port);
    const blocker = createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((res) => blocker.listen(taken, "127.0.0.1", res));
    blockers.push(blocker);
    const r = router({ transcribe: route });
    const t = await r.transcribe(encodeWav16(new Float32Array(1600), 16_000));
    expect(t.text).toContain("heard 16000 Hz");
    expect((blocker.address() as AddressInfo).port).toBe(taken);
  });

  it("fails a start that never becomes ready, and kills what it started", { timeout: 30_000 }, async () => {
    const route = await audioRoute("transcribe", { readyTimeoutMs: 1500, env: { FAKE_LOADING_MS: "60000" } });
    const r = router({ transcribe: route });
    await expect(r.transcribe(encodeWav16(new Float32Array(1600), 16_000))).rejects.toThrow(/did not become ready/);
    expect(r.running()).toEqual([]);
    await new Promise((res) => setTimeout(res, 300));
    expect(await portOpen(Number(new URL(route.baseURL).port))).toBe(false);
  });

  it("refuses a whisper speak route and calls after close", async () => {
    const r = router({ speak: await whisperRoute() });
    await expect(r.speak("hi")).rejects.toThrow(/'speak' does not read aloud/);
    await r.close();
    const s = router({ transcribe: await whisperRoute() });
    await s.close();
    await expect(s.transcribe(encodeWav16(new Float32Array(10), 16_000))).rejects.toThrow(/closed/);
  });
});
