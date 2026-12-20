// A stand-in for whisper-server and audiocpp_server, started by the speech router tests as the
// "command" (node fakeSpeechServer.mjs <kind> <the server's own arguments>). It answers the endpoints
// the router uses, the way the real servers do, and reports what it was sent.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";

const [kind, ...args] = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

let port;
let requestPath = "";
let modelId;
if (kind === "whisper") {
  port = Number(arg("--port"));
  requestPath = arg("--request-path") ?? "";
} else {
  const config = JSON.parse(readFileSync(arg("--config"), "utf8"));
  port = config.port;
  modelId = config.models[0].id;
}
const loadingUntil = Date.now() + Number(process.env.FAKE_LOADING_MS ?? 300);
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, `${process.pid}\n`, { flag: "a" });

/** The WAV inside a multipart body: its rate and channel count. */
function wavInfo(body) {
  const at = body.indexOf(Buffer.from("RIFF"));
  if (at < 0) return undefined;
  const fmt = body.indexOf(Buffer.from("fmt "), at);
  return { channels: body.readUInt16LE(fmt + 10), rate: body.readUInt32LE(fmt + 12), bits: body.readUInt16LE(fmt + 22) };
}
function field(body, name) {
  const m = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(body.toString("latin1"));
  return m?.[1];
}
function wav(seconds, rate) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  return b;
}

const json = (res, status, value) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = req.url ?? "";
    if (kind === "whisper") {
      if (!url.startsWith(`${requestPath}/`)) return json(res, 404, { error: "not found" });
      const rest = url.slice(requestPath.length);
      if (rest === "/health") return Date.now() < loadingUntil ? json(res, 503, { status: "loading model" }) : json(res, 200, { status: "ok" });
      if (rest === "/inference" && req.method === "POST") {
        const info = wavInfo(body);
        if (info === undefined) return json(res, 200, { error: "FFmpeg conversion failed." });
        return json(res, 200, { text: ` heard ${info.rate} Hz ${info.channels} channel ${info.bits} bit, language ${field(body, "language")}, prompt ${field(body, "prompt") ?? "-"}\n` });
      }
      return json(res, 404, { error: "not found" });
    }
    if (url === "/health") return json(res, 200, { status: "ok", backend: "cpu", models: 1 });
    if (url === "/v1/models") return json(res, 200, { object: "list", data: Date.now() < loadingUntil ? [] : [{ id: modelId, object: "model" }] });
    if (url === "/v1/audio/transcriptions" && req.method === "POST") {
      if (field(body, "model") !== modelId) return json(res, 400, { error: { message: `unknown model ${field(body, "model")}`, type: "invalid_request_error" } });
      const info = wavInfo(body);
      return json(res, 200, { text: `audio.cpp heard ${info.rate} Hz ${info.channels} channel`, timing: { total_ms: 5 } });
    }
    if (url === "/v1/audio/speech" && req.method === "POST") {
      const request = JSON.parse(body.toString("utf8"));
      if (request.model !== modelId) return json(res, 400, { error: { message: `unknown model ${request.model}`, type: "invalid_request_error" } });
      if (request.voice === "nobody") return json(res, 400, { error: { message: "unknown voice nobody", type: "invalid_request_error" } });
      res.writeHead(200, { "content-type": "audio/wav", "x-fake-voice": String(request.voice) });
      return res.end(wav(Math.max(0.1, request.input.length / 20), 24000));
    }
    return json(res, 404, { error: { message: "not found" } });
  });
}).listen(port, "127.0.0.1");
