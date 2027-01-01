import { describe, expect, it } from "vitest";
import { parseModelsConfig, parseSpeechConfig } from "../src/models-config.js";

const whisper = {
  kind: "whisper",
  model: "C:/hub/models--ggerganov--whisper.cpp/snapshots/abc/ggml-small-q8_0.bin",
  entry: "whisper:small-q8_0",
  baseURL: "http://127.0.0.1:18555/0123456789abcdef0123456789abcdef",
  serve: {
    command: "C:/speech/whisper/whisper-server.exe",
    args: ["-m", "x.bin", "--port", "18555", "--request-path", "/0123456789abcdef0123456789abcdef"],
    readyTimeoutMs: 120000,
    idleStopMs: 300000,
  },
};

const kokoro = {
  kind: "audiocpp",
  model: "C:/hub/models--audio-cpp--audio.cpp-gguf/snapshots/abc/Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf",
  entry: "audiocpp:Kokoro-82M-GGUF:q8_0",
  baseURL: "http://127.0.0.1:18556",
  modelId: "speech-0123456789ab",
  voice: "af_heart",
  serve: {
    command: "C:/Users/me/.unsloth/audio.cpp/audiocpp_server.exe",
    args: ["--config", "C:/speech/run/audiocpp-speak/server.json", "--no-ui", "--threads", "8"],
    path: ["C:/torch/lib"],
    cwd: "C:/speech/home",
    env: { HOME: "C:/speech/home" },
    config: { host: "127.0.0.1", port: 18556, backend: "cuda", models: [{ id: "speech-0123456789ab", family: "kokoro_tts", path: "C:/speech/links/k/kokoro-82m-q8_0.gguf", task: "tts", mode: "offline" }], extra: { kept: true } },
  },
};

describe("models.speech", () => {
  it("parses routes by name and keeps them as written", () => {
    const speech = { "whisper-small.en": whisper, "kokoro-82m": kokoro, listen: whisper };
    expect(parseModelsConfig({ speech }).speech).toEqual(speech);
    const old = { transcribe: whisper, speak: kokoro };
    expect(parseModelsConfig({ speech: old }).speech).toEqual(old);
    expect(parseModelsConfig({}).speech).toBeUndefined();
  });

  it("refuses what is not a speech route, naming the field", () => {
    expect(() => parseSpeechConfig({ "a/b": whisper })).toThrow(/config\.models\.speech\.a\/b is not a speech model's name/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, port: 1 } })).toThrow(/transcribe\.port is not a speech route setting/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, kind: "vosk" } })).toThrow(/kind must be "whisper" or "audiocpp"/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, baseURL: "127.0.0.1:1" } })).toThrow(/baseURL must be an http/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, serve: { ...whisper.serve, args: "-m x" } } })).toThrow(/serve\.args must be an array of strings/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, serve: { ...whisper.serve, idleStopMs: -1 } } })).toThrow(/idleStopMs must be a non-negative number/);
    expect(() => parseSpeechConfig({ transcribe: { ...whisper, serve: { ...whisper.serve, profile: {} } } })).toThrow(/serve\.profile is not a speech serve setting/);
    const { modelId: _m, ...noId } = kokoro;
    expect(() => parseSpeechConfig({ speak: noId })).toThrow(/modelId is required for an audio\.cpp route/);
    expect(() => parseSpeechConfig({ speak: { ...kokoro, serve: { ...kokoro.serve, args: ["--no-ui"] } } })).toThrow(/--config <file>/);
    expect(() => parseSpeechConfig({ speak: whisper })).toThrow(/whisper\.cpp cannot speak/);
    expect(() => parseModelsConfig({ speech: [] })).toThrow(/config\.models\.speech must be an object/);
  });
});
