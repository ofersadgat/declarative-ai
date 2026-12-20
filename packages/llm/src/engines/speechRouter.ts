/**
 * THE SPEECH ROUTER — calls the `speech.transcribe` and `speech.speak` routes, starting each one's server
 * on its first call, stopping it after a while without one, and stopping everything it started on
 * `close()`.
 *
 * Starting is `ManagedServer`'s (localServer.ts): spawn, poll until ready, kill on failure. What is
 * speech's own:
 *
 *  - **A port is checked before each start.** The route's port was free when the route was written; if
 *    something else holds it now, the server starts on a free one instead (whisper's `--port`, audio.cpp's
 *    config), rather than "adopting" a stranger that answers 404 to everything.
 *  - **audio.cpp's config is written before each start**, with a model id made up for that start, and the
 *    server is trusted only once `/health` says ok AND `/v1/models` lists that id.
 *  - **Audio goes as 16 kHz mono 16-bit WAV**, whatever the caller recorded (`wavTo16kMono`).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import { ManagedServer, type SpawnServer } from "../localServer.js";
import { freePort } from "./serve.js";
import { wavTo16kMono } from "./speechWav.js";
import type { SpeakOptions, SpeechConfig, SpeechRoute, SpeechRouter, SpeechTask, TranscribeOptions, Transcript } from "./speechTypes.js";

const log = createLogger("engine.engines.speechRouter");

export interface SpeechRouterOptions {
  fetch?: typeof globalThis.fetch;
  /** Launch seam (tests, a custom launcher). Defaults to `node:child_process`. */
  spawn?: SpawnServer;
}

const DEFAULT_IDLE_STOP_MS = 5 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 120_000;

/** Whether something accepts connections on 127.0.0.1:`port` now. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (used: boolean) => {
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function errorOf(res: Response, what: string): Promise<Error> {
  const text = await res.text().catch(() => "");
  let message: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    const e = body.error;
    message = typeof e === "string" ? e : typeof (e as { message?: unknown } | undefined)?.message === "string" ? (e as { message: string }).message : typeof body.message === "string" ? body.message : undefined;
  } catch {
    message = text.trim().slice(0, 300) || undefined;
  }
  return new Error(`${what} failed (HTTP ${res.status})${message !== undefined ? `: ${message}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One route's server: started on demand, stopped when idle or closed. */
class RouteRunner {
  private server: ManagedServer | undefined;
  private starting: Promise<{ baseURL: string; modelId?: string }> | undefined;
  private live: { baseURL: string; modelId?: string } | undefined;
  private active = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    readonly task: SpeechTask,
    readonly route: SpeechRoute,
    private readonly options: SpeechRouterOptions,
  ) {}

  private get fetchImpl(): typeof globalThis.fetch {
    return this.options.fetch ?? globalThis.fetch;
  }

  /** Run `fn` against a ready server, keeping it from going idle meanwhile. */
  async use<T>(fn: (at: { baseURL: string; modelId?: string }) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("the speech router is closed");
    this.active++;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    try {
      const at = await this.ensure();
      try {
        return await fn(at);
      } catch (error) {
        // The server went away under the call (it crashed, or was killed): the next call starts it again.
        if (error instanceof TypeError && this.live !== undefined) {
          log.warn("a speech server stopped answering; it is restarted on the next call", { task: this.task, error: String(error) });
          await this.stop();
        }
        throw error;
      }
    } finally {
      this.active--;
      this.scheduleIdle();
    }
  }

  private scheduleIdle(): void {
    if (this.active > 0 || this.closed || this.live === undefined) return;
    const ms = this.route.serve.idleStopMs ?? DEFAULT_IDLE_STOP_MS;
    if (!(ms > 0)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === 0) void this.stop();
    }, ms);
    this.idleTimer.unref?.();
  }

  private ensure(): Promise<{ baseURL: string; modelId?: string }> {
    if (this.live !== undefined) return Promise.resolve(this.live);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<{ baseURL: string; modelId?: string }> {
    const route = this.route;
    const url = new URL(route.baseURL);
    let port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0 || (await portInUse(port))) {
      const taken = port;
      port = await freePort();
      log.debug("a speech route's port is taken; starting on another", { task: this.task, taken, port });
    }
    url.port = String(port);
    const baseURL = url.toString().replace(/\/$/, "");
    let args = [...route.serve.args];
    let modelId: string | undefined;

    if (route.kind === "whisper") {
      const at = args.indexOf("--port");
      if (at >= 0 && at + 1 < args.length) args[at + 1] = String(port);
      else args = [...args, "--port", String(port)];
    } else {
      const configAt = args.indexOf("--config");
      const file = configAt >= 0 ? args[configAt + 1] : undefined;
      if (file === undefined) throw new Error("an audio.cpp route must start with --config <file>");
      const config = structuredClone(route.serve.config ?? {}) as Record<string, unknown>;
      const models = Array.isArray(config["models"]) ? (config["models"] as Record<string, unknown>[]) : [];
      if (models.length === 0) throw new Error("an audio.cpp route's config names no model");
      modelId = `speech-${randomBytes(6).toString("hex")}`;
      models[0] = { ...models[0], id: modelId };
      config["models"] = models;
      config["port"] = port;
      config["host"] = "127.0.0.1";
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    }
    if (route.serve.cwd !== undefined) mkdirSync(route.serve.cwd, { recursive: true });

    const readyTimeoutMs = route.serve.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const deadline = Date.now() + readyTimeoutMs;
    const server = new ManagedServer(
      {
        command: route.serve.command,
        args,
        ...(route.serve.cwd !== undefined ? { cwd: route.serve.cwd } : {}),
        ...(route.serve.env !== undefined ? { env: route.serve.env } : {}),
        ...(route.serve.path !== undefined ? { path: route.serve.path } : {}),
        readyUrl: `${baseURL}/health`,
        readyTimeoutMs,
        pollIntervalMs: 200,
        ...(this.options.spawn !== undefined ? { spawn: this.options.spawn } : {}),
      },
      baseURL,
      this.fetchImpl,
    );
    this.server = server;
    try {
      await server.ensureReady();
      // Something answered /health: make sure it is the server this route started, and ready.
      for (;;) {
        const ok = await this.verify(baseURL, modelId).catch(() => false);
        if (ok) break;
        if (Date.now() >= deadline) throw new Error(`the ${route.kind === "whisper" ? "whisper" : "audio.cpp"} server on port ${port} did not become ready within ${readyTimeoutMs} ms`);
        await sleep(200);
      }
    } catch (error) {
      await server.close();
      this.server = undefined;
      throw error;
    }
    if (this.closed) {
      await server.close();
      this.server = undefined;
      throw new Error("the speech router is closed");
    }
    this.live = { baseURL, ...(modelId !== undefined ? { modelId } : {}) };
    log.debug("speech server ready", { task: this.task, kind: route.kind, port });
    return this.live;
  }

  private async verify(baseURL: string, modelId: string | undefined): Promise<boolean> {
    const health = await this.fetchImpl(`${baseURL}/health`, { signal: AbortSignal.timeout(2000) });
    const body = (await health.json().catch(() => undefined)) as { status?: unknown } | undefined;
    if (health.status !== 200 || body?.status !== "ok") return false;
    if (this.route.kind === "whisper") return true;
    const models = await this.fetchImpl(`${baseURL}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (!models.ok) return false;
    const list = (await models.json()) as { data?: { id?: unknown }[] };
    return Array.isArray(list.data) && list.data.some((m) => m.id === modelId);
  }

  async stop(): Promise<void> {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const server = this.server;
    this.server = undefined;
    this.live = undefined;
    if (server !== undefined) await server.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.starting?.catch(() => undefined);
    await this.stop();
  }

  /** Whether a server is up now (tests, a status line). */
  get running(): boolean {
    return this.live !== undefined;
  }
}

/** A speech router with a look at its servers, for a status line and tests. */
export interface SpeechRouterWithStatus extends SpeechRouter {
  /** The tasks whose server is running now. */
  running(): SpeechTask[];
}

/**
 * A router over `config`'s routes. Nothing starts until a call: `transcribe` starts the transcribe
 * route's server, `speak` the speak route's (one server when both routes are the same audio.cpp
 * process is not attempted: each route is its own).
 */
export function createSpeechRouter(config: SpeechConfig, options: SpeechRouterOptions = {}): SpeechRouterWithStatus {
  const runners: Partial<Record<SpeechTask, RouteRunner>> = {};
  if (config.transcribe !== undefined) runners.transcribe = new RouteRunner("transcribe", config.transcribe, options);
  if (config.speak !== undefined) runners.speak = new RouteRunner("speak", config.speak, options);
  const fetchImpl = (): typeof globalThis.fetch => options.fetch ?? globalThis.fetch;

  return {
    get tasks(): SpeechTask[] {
      return (["transcribe", "speak"] as SpeechTask[]).filter((t) => runners[t] !== undefined);
    },

    running(): SpeechTask[] {
      return (["transcribe", "speak"] as SpeechTask[]).filter((t) => runners[t]?.running === true);
    },

    async transcribe(audio: Uint8Array, opts: TranscribeOptions = {}): Promise<Transcript> {
      const runner = runners.transcribe;
      if (runner === undefined) throw new Error("no speech-to-text route is set (models.speech.transcribe)");
      const wav = wavTo16kMono(audio);
      return runner.use(async ({ baseURL, modelId }) => {
        const form = new FormData();
        const file = new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" });
        const started = Date.now();
        let res: Response;
        if (runner.route.kind === "whisper") {
          form.append("file", file, "audio.wav");
          form.append("temperature", "0.0");
          form.append("response_format", "json");
          form.append("language", opts.language ?? "auto");
          if (opts.prompt !== undefined && opts.prompt.length > 0) form.append("prompt", opts.prompt);
          res = await fetchImpl()(`${baseURL}/inference`, { method: "POST", body: form, ...(opts.signal !== undefined ? { signal: opts.signal } : {}) });
        } else {
          form.append("model", modelId ?? "");
          form.append("file", file, "audio.wav");
          if (opts.language !== undefined) form.append("language", opts.language);
          if (opts.prompt !== undefined && opts.prompt.length > 0) form.append("prompt", opts.prompt);
          res = await fetchImpl()(`${baseURL}/v1/audio/transcriptions`, { method: "POST", body: form, ...(opts.signal !== undefined ? { signal: opts.signal } : {}) });
        }
        if (!res.ok) throw await errorOf(res, "transcribing");
        const body = (await res.json()) as { text?: unknown; error?: unknown; language?: unknown };
        if (typeof body.text !== "string") {
          const e = body.error;
          throw new Error(`transcribing failed: ${typeof e === "string" ? e : typeof (e as { message?: unknown })?.message === "string" ? (e as { message: string }).message : "the server answered no text"}`);
        }
        return {
          text: body.text.replace(/\s+/g, " ").trim(),
          ...(typeof body.language === "string" ? { language: body.language } : {}),
          ms: Date.now() - started,
        };
      });
    },

    async speak(text: string, opts: SpeakOptions = {}): Promise<Uint8Array> {
      const runner = runners.speak;
      if (runner === undefined) throw new Error("no text-to-speech route is set (models.speech.speak)");
      if (runner.route.kind !== "audiocpp") throw new Error("whisper.cpp cannot speak: the speak route must be audio.cpp's");
      if (text.trim().length === 0) throw new Error("there is no text to speak");
      return runner.use(async ({ baseURL, modelId }) => {
        const voice = opts.voice ?? runner.route.voice;
        const res = await fetchImpl()(`${baseURL}/v1/audio/speech`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: modelId,
            input: text,
            ...(voice !== undefined ? { voice } : {}),
            ...(opts.language !== undefined ? { language: opts.language } : {}),
            ...(opts.speed !== undefined ? { speed: opts.speed } : {}),
          }),
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
        if (!res.ok) throw await errorOf(res, "speaking");
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== "RIFF") {
          throw new Error(`speaking failed: the server answered ${res.headers.get("content-type") ?? "something"} that is not a WAV file`);
        }
        return bytes;
      });
    },

    async close(): Promise<void> {
      await Promise.all(Object.values(runners).map((r) => r?.close()));
    },
  };
}
