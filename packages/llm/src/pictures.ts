/**
 * ONE picture call: words, and pictures to start from, in; a picture out. It is the same
 * {@link LlmCallDefinition} a text call is, with `outputModalities: ["image"]`, and it answers with the same
 * {@link LlmCallResult}, its pictures in `value.files`. So whatever wraps a text call (sessions, budgets,
 * memory, records) wraps this one.
 *
 * A {@link PictureSource} makes it. The two here speak HTTP themselves: the AI SDK's image models drop what
 * the provider says it charged, and always send a `response_format` that OpenAI's refuse.
 *
 * NOTHING IS ASKED TWICE once a provider may have charged for it. A picture costs cents, and one whose answer
 * was lost on the way was still made. Only a refusal that made nothing is left for a retry to try again.
 */
import { classifyError, CREDIT_EXHAUSTED_CODE, describeError, isCreditExhausted, isRateLimit, retryAfterMs, type JsonValue } from "@declarative-ai/json";
import { createLogger } from "@declarative-ai/log";
import type { FilePart, ImagePart, ModelMessage } from "ai";
import type { FileInput, GeneratedFile } from "./files.js";
import { PICTURE_SETTING_KEYS, type LlmCallDefinition, type PictureSettingKey } from "./llmConfig.js";
import { ModelInfo, type PicturePrice } from "./model-catalog.js";
import type { LlmCallResult, LlmFailure, LlmMetrics, TokenCounts } from "./output.js";
import type { ModelRouter } from "./router.js";

const log = createLogger("engine.providers.pictures", { tag: "llm" });

/** A call that asks for a picture, and nothing but one. */
export const wantsPicture = (def: Pick<LlmCallDefinition, "outputModalities">): boolean => def.outputModalities?.length === 1 && def.outputModalities[0] === "image";

/** How a picture is to be, as far as its model takes it. `seed` is the call's own. */
export type PictureSettings = { [K in PictureSettingKey]?: string } & { seed?: number };

/** A picture to start from: a `data:` address, or one the provider can fetch. */
export type PictureUrl = string;

export interface PictureRequest {
  /** The provider's own name for the model. */
  model: string;
  prompt: string;
  from: readonly PictureUrl[];
  settings: PictureSettings;
  /** Sent as they are, over everything else. */
  options?: Readonly<Record<string, JsonValue>>;
}

export interface PictureRun {
  signal: AbortSignal;
  /** How far it is, from 0 to 1, for a source that knows. */
  onProgress?: (done: number) => void;
}

export interface PictureAnswer {
  files: GeneratedFile[];
  /** What the provider says it charged, in USD. */
  costUsd?: number;
  tokens?: PictureTokens;
  /** The provider's own account of it. */
  rawUsage?: JsonValue;
}

export interface PictureTokens {
  input?: number;
  /** Of `input`, how many were the pictures it started from. */
  inputPictures?: number;
  output?: number;
}

/**
 * Whatever makes pictures: a provider, or an engine on this machine. It may take minutes, and stops when
 * `signal` says so. It throws what went wrong; an HTTP refusal carries its `statusCode`.
 */
export interface PictureSource {
  make(request: PictureRequest, run: PictureRun): Promise<PictureAnswer>;
}

// --- The call ----------------------------------------------------------------

export interface PictureEnvironment {
  modelRouter: ModelRouter;
  abortSignal?: AbortSignal;
}

/** Make the picture `def` asks for. Never throws: what went wrong is in the result. */
export async function executePictureCall(def: LlmCallDefinition, env: PictureEnvironment, timeoutMs: number): Promise<LlmCallResult<never>> {
  const refuse = (reason: string): LlmCallResult<never> => ({
    error: { classification: "permanent", reason },
    value: { finishReason: "error", model: def.model },
    // Nothing was sent, so nothing was charged.
    metrics: { durationMs: 0, costUsd: 0, costSource: "table" },
  });
  let request: PictureRequest;
  let source: PictureSource;
  try {
    request = pictureRequest(def);
    if (env.modelRouter.picturesFrom === undefined) return refuse(`${def.model} can't be asked for a picture here`);
    source = env.modelRouter.picturesFrom(def.model);
  } catch (e) {
    return refuse((e as Error).message);
  }
  const started = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = env.abortSignal === undefined ? timeout : AbortSignal.any([env.abortSignal, timeout]);
  log.debug("picture call", { model: def.model, from: request.from.length });
  try {
    signal.throwIfAborted();
    const answer = await source.make(request, { signal });
    const metrics = metricsOf(def.model, answer, Date.now() - started);
    if (answer.files.length === 0) {
      return { error: { classification: "permanent", reason: `${def.model} answered, and there was no picture in it` }, value: { finishReason: "error", model: def.model }, metrics };
    }
    return { value: { files: answer.files, finishReason: "stop", model: def.model }, metrics };
  } catch (e) {
    return {
      error: failureOf(e, def.model, env.abortSignal?.aborted === true),
      value: { finishReason: env.abortSignal?.aborted === true ? "aborted" : "error", model: def.model },
      metrics: { durationMs: Date.now() - started, costUsd: 0, costSource: "unknown" },
    };
  }
}

/** What a provider is asked, or why `def` can't be asked of one. */
function pictureRequest(def: LlmCallDefinition): PictureRequest {
  const model = def.model.slice(def.model.indexOf("/") + 1);
  const ability = ModelInfo.instance.pictures(def.model);
  const { words, files } = lastAsked(def);
  const from = files.map(pictureUrl);
  const most = ability?.from?.max;
  const least = ability?.from?.min ?? 0;
  if (from.length > 0 && ability !== undefined && ability.from === undefined) throw new Error(`${def.model} makes a picture from words, and can't be given one to start from`);
  if (most !== undefined && from.length > most) throw new Error(`${def.model} starts from ${most === 1 ? "one picture" : `up to ${most} pictures`}, and was given ${from.length}`);
  if (from.length < least) throw new Error(`${def.model} needs a picture to start from`);
  const prompt = [systemText(def), words].filter((part) => part.trim() !== "").join("\n\n");
  if (prompt === "" && from.length === 0) throw new Error("nothing says what the picture is to be");

  const settings: PictureSettings = {};
  const wrong: string[] = [];
  for (const key of PICTURE_SETTING_KEYS) {
    const value = def[key];
    if (value === undefined) continue;
    const refused = refusalOf(ability?.parameters, key, value);
    if (refused !== undefined) wrong.push(refused);
    else settings[key] = value;
  }
  if (wrong.length > 0) throw new Error(`${def.model} takes ${wrong.join("; ")}`);
  // A seed is a wish, as it is to a text model: where it is not taken, it is not sent.
  if (def.seed !== undefined && refusalOf(ability?.parameters, "seed", def.seed) === undefined) settings.seed = def.seed;
  const route = def.model.slice(0, def.model.indexOf("/"));
  const options = def.providerOptions?.[route];
  return { model, prompt, from, settings, ...(options !== undefined ? { options } : {}) };
}

/** Why a model does not take a setting, as the end of "… takes". A model nothing is known of takes anything. */
function refusalOf(parameters: Readonly<Record<string, unknown>> | undefined, key: string, value: unknown): string | undefined {
  if (parameters === undefined) return undefined;
  const all = parameters["properties"] as Record<string, { enum?: readonly unknown[] }> | undefined;
  const one = all?.[key];
  if (one === undefined) return `no '${key}'`;
  return one.enum === undefined || one.enum.includes(value) ? undefined : `${one.enum.join(", ")} for '${key}', not '${String(value)}'`;
}

function systemText(def: LlmCallDefinition): string {
  const { system } = def;
  if (system === undefined) return "";
  return typeof system === "string" ? system : [system].flat().map((message) => message.content).join("\n");
}

/** The words and the pictures of what was asked LAST: a picture model is given no conversation. */
function lastAsked(def: LlmCallDefinition): { words: string; files: FileInput[] } {
  const files: FileInput[] = [...(def.attachments ?? [])];
  const turns: ModelMessage[] = [...(def.messages ?? []), ...(Array.isArray(def.prompt) ? def.prompt : [])];
  const last = turns.filter((turn) => turn.role === "user").pop();
  const words: string[] = typeof def.prompt === "string" ? [def.prompt] : [];
  if (words.length === 0 && last !== undefined) {
    if (typeof last.content === "string") words.push(last.content);
    else {
      for (const part of last.content) {
        if (part.type === "text") words.push(part.text);
        else if (part.type === "image" || part.type === "file") files.push(fileOf(part as ImagePart | FilePart));
      }
    }
  }
  const other = files.find((file) => !file.mediaType.startsWith("image"));
  if (other !== undefined) throw new Error(`a picture is made from words and pictures, and ${other.filename ?? "what is attached"} is ${other.mediaType}`);
  return { words: words.join("\n"), files };
}

function fileOf(part: ImagePart | FilePart): FileInput {
  const held = part.type === "image" ? part.image : part.data;
  const mediaType = part.mediaType ?? "image/png";
  if (held instanceof URL) return { mediaType, data: { url: held.href } };
  if (typeof held === "string") return { mediaType, data: /^(https?|data):/.test(held) ? { url: held } : { base64: held } };
  return { mediaType, data: held instanceof Uint8Array ? held : new Uint8Array(held as ArrayBuffer) };
}

function pictureUrl(file: FileInput): PictureUrl {
  if (!(file.data instanceof Uint8Array) && "url" in file.data) return file.data.url;
  const base64 = file.data instanceof Uint8Array ? Buffer.from(file.data).toString("base64") : file.data.base64;
  return `data:${file.mediaType};base64,${base64}`;
}

// --- What went wrong ---------------------------------------------------------

/** Codes of a request that reached nobody: trying again charges nothing twice. */
const NEVER_ARRIVED = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT)\b/;

function failureOf(error: unknown, model: string, stopped: boolean): LlmFailure {
  const reason = describeError(error);
  if (isCreditExhausted(error)) return { classification: "out-of-credits", reason, code: CREDIT_EXHAUSTED_CODE, detail: { route: model.slice(0, model.indexOf("/")) } as never };
  const classification = classifyError(error);
  // A stop is the caller's, and is told from a failure by whoever asked for it.
  if (classification === "permanent" || stopped) return { classification, reason };
  const status = (error as { statusCode?: number }).statusCode;
  const nothingMade = status !== undefined ? status === 429 || status === 503 : NEVER_ARRIVED.test(causes(error));
  if (nothingMade) return { classification, reason, retryAfterMs: retryAfterMs(error), rateLimited: isRateLimit(error) };
  return { classification: "permanent", reason: `${reason}. It was not asked again: it may have been made, and charged for.` };
}

const causes = (error: unknown, depth = 0): string => {
  const it = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined;
  return it === undefined || it === null || depth > 5 ? "" : `${String(it.code ?? "")} ${String(it.message ?? "")} ${causes(it.cause, depth + 1)}`;
};

// --- What it cost ------------------------------------------------------------

function metricsOf(model: string, answer: PictureAnswer, durationMs: number): LlmMetrics {
  const { tokens, costUsd } = answer;
  const counts: TokenCounts = { ...(tokens?.input !== undefined ? { inputTokens: tokens.input } : {}), ...(tokens?.output !== undefined ? { outputTokens: tokens.output } : {}) };
  const raw = answer.rawUsage !== undefined ? { rawUsage: answer.rawUsage } : {};
  if (costUsd !== undefined) return { durationMs, costUsd, costSource: "provider", ...counts, ...raw };
  if (model.startsWith("local/")) return { durationMs, costUsd: 0, costSource: "table", ...counts, ...raw };
  const listed = tokens === undefined ? undefined : costOfTokens(ModelInfo.instance.pictures(model)?.prices, tokens);
  return { durationMs, costUsd: listed ?? 0, costSource: listed === undefined ? "unknown" : "table", ...counts, ...raw };
}

/** What `tokens` come to, or nothing where the list does not say what one of them costs. */
function costOfTokens(prices: readonly PicturePrice[] | undefined, tokens: PictureTokens): number | undefined {
  const each = (of: string): number | undefined => prices?.find((price) => price.of === of && price.per === "token")?.usd;
  const out = each("output_image");
  if (out === undefined || tokens.output === undefined) return undefined;
  const pictures = tokens.inputPictures ?? 0;
  const words = (tokens.input ?? 0) - pictures;
  const perPicture = each("input_image");
  const perWord = each("input_text") ?? perPicture;
  if ((pictures > 0 && perPicture === undefined) || (words > 0 && perWord === undefined)) return undefined;
  return tokens.output * out + pictures * (perPicture ?? 0) + words * (perWord ?? 0);
}

// --- The providers -----------------------------------------------------------

export interface PictureEndpoint {
  /** With its version path, as the route's own. */
  baseURL: string;
  apiKey?: string;
  headers?: Readonly<Record<string, string>>;
  fetch?: typeof globalThis.fetch;
}

/** A refusal, carrying what `classifyError` reads. It has no name of its own: a person is told the provider's words. */
class PictureError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly responseHeaders: Record<string, string>,
    readonly responseBody: string,
  ) {
    super(message);
  }
}

async function post(endpoint: PictureEndpoint, path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await (endpoint.fetch ?? fetch)(`${endpoint.baseURL.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(endpoint.apiKey !== undefined ? { authorization: `Bearer ${endpoint.apiKey}` } : {}), ...endpoint.headers },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let answer: Record<string, unknown> | undefined;
  try {
    answer = JSON.parse(text) as Record<string, unknown>;
  } catch {
    answer = undefined;
  }
  const said = (answer?.["error"] as { message?: unknown } | undefined)?.message;
  if (!response.ok || said !== undefined || answer === undefined) {
    const words = typeof said === "string" ? said : text.trim().slice(0, 300) || response.statusText;
    throw new PictureError(words, response.ok ? 502 : response.status, Object.fromEntries(response.headers), text);
  }
  return answer;
}

/** The pictures of an answer in OpenAI's shape, which OpenRouter's is too. */
async function filesIn(answer: Record<string, unknown>, endpoint: PictureEndpoint, signal: AbortSignal): Promise<GeneratedFile[]> {
  const files: GeneratedFile[] = [];
  const format = answer["output_format"];
  for (const one of (Array.isArray(answer["data"]) ? answer["data"] : []) as Array<{ b64_json?: unknown; url?: unknown; media_type?: unknown }>) {
    let bytes: Uint8Array;
    if (typeof one.b64_json === "string") bytes = new Uint8Array(Buffer.from(one.b64_json, "base64"));
    else if (typeof one.url === "string") {
      // No key goes with this: the address is the provider's to choose, and may be anybody's.
      bytes = await made(one.url, endpoint, signal);
    } else continue;
    const said = typeof one.media_type === "string" ? one.media_type : typeof format === "string" ? `image/${format === "svg" ? "svg+xml" : format}` : undefined;
    files.push({ mediaType: mediaTypeOf(bytes) ?? said ?? "image/png", bytes });
  }
  return files;
}

/** A picture's own address, read. Whatever goes wrong here is the end of it: it was made, and asking again would make another. */
async function made(url: string, endpoint: PictureEndpoint, signal: AbortSignal): Promise<Uint8Array> {
  try {
    const got = await (endpoint.fetch ?? fetch)(url, { signal });
    if (!got.ok) throw new Error(`HTTP ${got.status}`);
    return new Uint8Array(await got.arrayBuffer());
  } catch (e) {
    throw new PictureError(`the picture was made, and could not be fetched: ${describeError(e)}`, 502, {}, "");
  }
}

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** OpenRouter's own picture endpoint, which every picture model it lists answers at. */
export function openRouterPictures(endpoint: PictureEndpoint): PictureSource {
  return {
    make: async ({ model, prompt, from, settings, options }, { signal }) => {
      const { aspectRatio, outputFormat, ...same } = settings;
      const answer = await post(
        endpoint,
        "/images",
        {
          model,
          ...(prompt !== "" ? { prompt } : {}),
          ...same,
          ...(aspectRatio !== undefined ? { aspect_ratio: aspectRatio } : {}),
          ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
          ...(from.length > 0 ? { input_references: from.map((url) => ({ type: "image_url", image_url: { url } })) } : {}),
          ...options,
        },
        signal,
      );
      const usage = answer["usage"] as Record<string, unknown> | undefined;
      const costUsd = count(usage?.["cost"]);
      return {
        files: await filesIn(answer, endpoint, signal),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(usage !== undefined ? { tokens: { input: count(usage["prompt_tokens"]), output: count(usage["completion_tokens"]) }, rawUsage: usage as JsonValue } : {}),
      };
    },
  };
}

/** OpenAI's image endpoints, and any server that speaks them. */
export function openAiPictures(endpoint: PictureEndpoint): PictureSource {
  return {
    make: async ({ model, prompt, from, settings, options }, { signal }) => {
      const { outputFormat, aspectRatio, ...same } = settings;
      const answer = await post(
        endpoint,
        from.length > 0 ? "/images/edits" : "/images/generations",
        {
          model,
          prompt,
          ...same,
          ...(aspectRatio !== undefined ? { aspect_ratio: aspectRatio } : {}),
          ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
          ...(from.length > 0 ? { images: from.map((url) => ({ image_url: url })) } : {}),
          ...options,
        },
        signal,
      );
      const usage = answer["usage"] as Record<string, unknown> | undefined;
      const details = usage?.["input_tokens_details"] as Record<string, unknown> | undefined;
      return {
        files: await filesIn(answer, endpoint, signal),
        ...(usage !== undefined ? { tokens: { input: count(usage["input_tokens"]), inputPictures: count(details?.["image_tokens"]), output: count(usage["output_tokens"]) }, rawUsage: usage as JsonValue } : {}),
      };
    },
  };
}

// --- Bytes -------------------------------------------------------------------

const starts = (bytes: Uint8Array, text: string, at = 0): boolean => bytes.length >= at + text.length && [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0));

/** What kind of picture these bytes are, by how they begin. */
export function mediaTypeOf(bytes: Uint8Array): string | undefined {
  if (starts(bytes, "\x89PNG")) return "image/png";
  if (starts(bytes, "\xff\xd8\xff")) return "image/jpeg";
  if (starts(bytes, "GIF8")) return "image/gif";
  if (starts(bytes, "RIFF") && starts(bytes, "WEBP", 8)) return "image/webp";
  const head = new TextDecoder().decode(bytes.subarray(0, 400)).trimStart();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg")) ? "image/svg+xml" : undefined;
}

/** How big a picture is, in pixels, read off its first bytes. An SVG has no size of its own. */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    switch (mediaTypeOf(bytes)) {
      case "image/png":
        return { width: view.getUint32(16), height: view.getUint32(20) };
      case "image/gif":
        return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
      case "image/webp": {
        if (starts(bytes, "VP8X", 12)) return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8) };
        if (starts(bytes, "VP8L", 12)) {
          const packed = view.getUint32(21, true);
          return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
        }
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      }
      case "image/jpeg": {
        let at = 2;
        while (view.getUint8(at) === 0xff) {
          const marker = view.getUint8(at + 1);
          // A frame header: every SOF but the three in its range that are something else.
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
          at += 2 + view.getUint16(at + 2);
        }
        return undefined;
      }
      default:
        return undefined;
    }
  } catch {
    // Cut short.
    return undefined;
  }
}
