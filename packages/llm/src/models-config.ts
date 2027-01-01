/**
 * The `models` block of an app's settings: how each route prefix is REACHED, and the named presets.
 * Read the same way by every app on declarative-ai (JaiRA's settings, topodiff's), and turned into the
 * router's options by {@link modelRouterOptions}.
 *
 * ```json
 * "models": {
 *   "routes": {
 *     "anthropic": { "credential": "ANTHROPIC_API_KEY" },
 *     "local": { "baseURL": "http://localhost:11434/v1" },
 *     "embedded": { "weights": { "qwen3": { "modelPath": "~/models/qwen3.gguf" } } }
 *   },
 *   "presets": { "coder": { "model": ["claude-cli/sonnet", "local/qwen3"] } }
 * }
 * ```
 *
 * Pure, with no imports but types and the preset rules, so a settings page can parse it too.
 */
import type { EmbeddedModelConfig } from "./embedded.js";
import type { SpeechConfig, SpeechRoute } from "./engines/speechTypes.js";
import { parseNames } from "./names/parse.js";
import type { AliasDoc, FamilyDoc } from "./names/types.js";
import { candidatesOf, parsePresetModel, presetNameRefusal } from "./presets.js";
import type { LocalServerConfig, ModelRouterOptions } from "./router.js";

/** One route's settings, keyed by its prefix in {@link ModelsConfig.routes}. */
export interface RouteSettings {
  /** Off without deleting it, so a route can be parked rather than retyped later. */
  enabled?: boolean;
  /**
   * The SECRET this route's key is looked up under: a name, never a key. Settings files are committed
   * source, and a key written into one is a key in everyone's checkout.
   */
  credential?: string;
  /** `local`: the OpenAI-compatible server's base URL, version path included. `openai`: a gateway in front of it. */
  baseURL?: string;
  /** `local` only: extra request headers. */
  headers?: Record<string, string>;
  /** `local` only: whether the server can honour a full `response_format: json_schema` (a ceiling). Default true. */
  supportsStructuredOutputs?: boolean;
  /** `local` only: how to START the server when nothing answers `baseURL`. Absent: it is expected to be running. */
  serve?: LocalServerSpec;
  /** `embedded` only: provider-native model id → the weights to load for it. */
  weights?: Record<string, EmbeddedWeights>;
}

export interface LocalServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Folders put ahead of the PATH the server is started with: where a build finds a CUDA runtime it does not bundle. */
  path?: string[];
  /** Polled until it answers. Defaults to `${baseURL}/models`. */
  readyUrl?: string;
  readyTimeoutMs?: number;
  /**
   * How the arguments were chosen (an engines `ServeProfile`), kept beside them so a page can show and
   * edit what runs. Kept as it is written, unchecked; the router never reads it.
   */
  profile?: Record<string, unknown>;
}

export interface EmbeddedWeights {
  /** Filesystem path to the GGUF. For a split model, the FIRST part. */
  modelPath: string;
  contextSize?: number;
  gpuLayers?: number | "auto" | "max";
  sequences?: number;
}

export interface ModelsConfig {
  /** How each route prefix is reached. Absent is the ordinary case: the SDKs read their own variables. */
  routes?: Record<string, RouteSettings>;
  /** Named prompt-op configurations; a preset's `model` is a model id, or candidates and a rule (`./presets`). */
  presets?: Record<string, Record<string, unknown>>;
  /** A start and what is set over it, by name (`./names`). */
  aliases?: Record<string, AliasDoc>;
  /** Lines that choose between names, by name; the ones named after a type are its defaults. */
  families?: Record<string, FamilyDoc>;
  /**
   * Speech on this machine: the servers that turn speech into text or read text aloud, by the name each is
   * asked as (`speech/<name>`), as `speechRouteFor` (`@declarative-ai/llm/engines`) writes them. Checked
   * field by field and kept as written; `serve.config` (audio.cpp's server config) is kept unchecked.
   */
  speech?: SpeechConfig;
  /** Where models are read from besides the folders found by themselves, and where new ones go. */
  folders?: ModelFoldersSetting;
}

/** Folders of models a person added (`load`), and the one new models are put in (`install`); each a whole path, or `~/…`. */
export interface ModelFoldersSetting {
  load?: string[];
  install?: string;
}

/**
 * The coding agents' CLI routes (`claude-cli/sonnet`, `codex-cli/default`): each runs a binary that signs
 * itself in, so the `routes` block can turn one off or name the key it reads, and nothing else. The same
 * keys, in the same order, as `@declarative-ai/agents-cli`'s `AGENT_CLI_ROUTE_KEYS` (which depends on
 * this package, so the list lives here and that one must match it).
 */
export const AGENT_ROUTE_KEYS = ["claude-cli", "codex-cli", "gemini-cli", "antigravity-cli", "muse-code", "grok-cli", "opencode"] as const;
export type AgentRouteKey = (typeof AGENT_ROUTE_KEYS)[number];

/**
 * How far an agent route's PROMPT mode (the CLI as a model behind a prompt) keeps it from acting,
 * strongest first:
 *
 *  - `tools-off` — started with no tools at all (claude's `--tools ""`, gemini's empty core-tool list,
 *    opencode's and grok's deny-everything rules): it can only answer;
 *  - `read-only-sandbox` — its tools cannot be switched off, so it runs in a sandbox that cannot write
 *    (codex's `read-only`): it can still READ the machine and run read-only commands;
 *  - `unenforced` — neither is known to be possible: it keeps its own tools under its own defaults.
 */
export type PromptSafety = "tools-off" | "read-only-sandbox" | "unenforced";

/** {@link PromptSafety}, strongest first. */
export const PROMPT_SAFETY_ORDER: readonly PromptSafety[] = ["tools-off", "read-only-sandbox", "unenforced"];

/** Does `safety` reach at least `minimum`? */
export function promptSafetyAtLeast(safety: PromptSafety, minimum: PromptSafety): boolean {
  return PROMPT_SAFETY_ORDER.indexOf(safety) <= PROMPT_SAFETY_ORDER.indexOf(minimum);
}

/** What an agent route's prompt mode can promise, as data and as a line a person reads. */
export interface AgentRoutePrompt {
  safety: PromptSafety;
  /** Can the CLI's own tools be switched off entirely? */
  toolsCanBeDisabled: boolean;
  /** One line for a person choosing a model: what the prompt mode does and does not prevent. */
  note: string;
}

/**
 * Each agent route's prompt mode, as `@declarative-ai/agents-cli`'s `AGENT_CLI_ROUTES[key].prompt` runs
 * it (that registry spreads these, so the two cannot drift). Kept here, beside the keys, so a page that
 * only draws the routes (a renderer, which cannot load the CLIs' process code) says the same.
 */
export const AGENT_ROUTE_PROMPTS: Readonly<Record<AgentRouteKey, AgentRoutePrompt>> = {
  "claude-cli": { safety: "tools-off", toolsCanBeDisabled: true, note: 'Runs your signed-in claude command with its tools switched off (`--tools ""`).' },
  "codex-cli": {
    safety: "read-only-sandbox",
    toolsCanBeDisabled: false,
    note: "codex cannot switch its tools off; it runs in its read-only sandbox instead, so it cannot write but can still read files and run read-only commands.",
  },
  "gemini-cli": { safety: "tools-off", toolsCanBeDisabled: true, note: "Runs gemini with no built-in tools (an empty core-tool list in its system settings) and no MCP servers." },
  "antigravity-cli": {
    safety: "unenforced",
    toolsCanBeDisabled: false,
    note: "agy's tools cannot be switched off here. Run without accepting edits, a headless run declines what it would ask about, but it keeps its own tools and can read.",
  },
  "muse-code": {
    safety: "unenforced",
    toolsCanBeDisabled: false,
    note: "muse's tools cannot be switched off here; it runs in its own sandbox without asking, and what that sandbox allows is not known here.",
  },
  "grok-cli": {
    safety: "tools-off",
    toolsCanBeDisabled: true,
    note: "Runs grok with every tool call denied (its own tools' and any MCP server's), in an empty folder of its own so that no project's grok settings are read.",
  },
  opencode: { safety: "tools-off", toolsCanBeDisabled: true, note: "Runs opencode as an agent whose every tool call is denied, with the repository's own opencode settings ignored." },
};

/** The route prefixes the `routes` block may configure: the model APIs, a local server, embedded weights, and every agent's CLI. */
export const MODEL_ROUTE_KEYS = ["anthropic", "openai", "openrouter", "local", "embedded", ...AGENT_ROUTE_KEYS] as const;

/** Which of a route's fields belong to it, so a misplaced one is refused rather than ignored. */
export const ROUTE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["enabled", "credential"],
  openai: ["enabled", "credential", "baseURL"],
  openrouter: ["enabled", "credential", "baseURL"],
  local: ["enabled", "credential", "baseURL", "headers", "supportsStructuredOutputs", "serve"],
  embedded: ["enabled", "weights"],
  ...Object.fromEntries(AGENT_ROUTE_KEYS.map((key) => [key, ["enabled", "credential"]])),
};

/**
 * The environment variable a remote route's key is read from when it names no credential: the provider
 * SDKs' own, so its presence is the difference between a route that works and one that fails.
 */
export const ROUTE_ENV_VAR: Readonly<Record<string, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

/** Enabled unless settings say otherwise: an app that configures nothing gets every route. */
export function isRouteEnabled(route: RouteSettings | undefined): boolean {
  return route?.enabled !== false;
}

function plainObject(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function stringMap(value: unknown, where: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(plainObject(value, where))) {
    if (typeof entry !== "string") throw new Error(`${where}.${key} must be a string`);
    out[key] = entry;
  }
  return out;
}

/**
 * Parse one route block. A field the route does not have is an ERROR rather than dropped: a `baseURL`
 * under `anthropic` is somebody configuring an endpoint that will never be consulted, and a refused save
 * that names the field is far easier to trace than "why is it still calling the public API?".
 */
export function parseRouteSettings(value: unknown, key: string, where = `config.models.routes.${key}`): RouteSettings {
  const raw = plainObject(value, where);
  const allowed = ROUTE_FIELDS[key];
  if (allowed === undefined) throw new Error(`${where} names an unknown route — expected one of ${MODEL_ROUTE_KEYS.join(", ")}`);
  for (const field of Object.keys(raw)) {
    if (!allowed.includes(field)) throw new Error(`${where}.${field} is not a setting the '${key}' route has — it takes ${allowed.join(", ")}`);
  }
  const route: RouteSettings = {};
  if (raw["enabled"] !== undefined) {
    if (typeof raw["enabled"] !== "boolean") throw new Error(`${where}.enabled must be a boolean`);
    route.enabled = raw["enabled"];
  }
  if (raw["credential"] !== undefined) {
    const name = raw["credential"];
    if (typeof name !== "string" || name.length === 0) throw new Error(`${where}.credential must be a non-empty string`);
    if (/\s/.test(name)) {
      throw new Error(
        `${where}.credential '${name}' looks like a secret VALUE — it must NAME a secret (like ANTHROPIC_API_KEY), which is then resolved from the keychain, a .env file, or the environment`,
      );
    }
    route.credential = name;
  }
  if (raw["baseURL"] !== undefined) {
    if (typeof raw["baseURL"] !== "string" || raw["baseURL"].length === 0) throw new Error(`${where}.baseURL must be a non-empty string`);
    route.baseURL = raw["baseURL"];
  }
  if (raw["headers"] !== undefined) route.headers = stringMap(raw["headers"], `${where}.headers`);
  if (raw["supportsStructuredOutputs"] !== undefined) {
    if (typeof raw["supportsStructuredOutputs"] !== "boolean") throw new Error(`${where}.supportsStructuredOutputs must be a boolean`);
    route.supportsStructuredOutputs = raw["supportsStructuredOutputs"];
  }
  if (raw["serve"] !== undefined) {
    const serve = plainObject(raw["serve"], `${where}.serve`);
    if (typeof serve["command"] !== "string" || serve["command"].length === 0) throw new Error(`${where}.serve.command must be a non-empty string`);
    const spec: LocalServerSpec = { command: serve["command"] };
    if (serve["args"] !== undefined) {
      if (!Array.isArray(serve["args"]) || serve["args"].some((a) => typeof a !== "string")) throw new Error(`${where}.serve.args must be an array of strings`);
      spec.args = serve["args"] as string[];
    }
    if (serve["env"] !== undefined) spec.env = stringMap(serve["env"], `${where}.serve.env`);
    if (serve["path"] !== undefined) {
      if (!Array.isArray(serve["path"]) || serve["path"].some((a) => typeof a !== "string")) throw new Error(`${where}.serve.path must be an array of strings`);
      spec.path = serve["path"] as string[];
    }
    if (serve["readyUrl"] !== undefined) {
      if (typeof serve["readyUrl"] !== "string") throw new Error(`${where}.serve.readyUrl must be a string`);
      spec.readyUrl = serve["readyUrl"];
    }
    if (serve["readyTimeoutMs"] !== undefined) {
      if (typeof serve["readyTimeoutMs"] !== "number") throw new Error(`${where}.serve.readyTimeoutMs must be a number`);
      spec.readyTimeoutMs = serve["readyTimeoutMs"];
    }
    if (serve["profile"] !== undefined) spec.profile = plainObject(serve["profile"], `${where}.serve.profile`);
    route.serve = spec;
  }
  if (raw["weights"] !== undefined) {
    const weights: Record<string, EmbeddedWeights> = {};
    for (const [id, entry] of Object.entries(plainObject(raw["weights"], `${where}.weights`))) {
      const w = plainObject(entry, `${where}.weights.${id}`);
      if (typeof w["modelPath"] !== "string" || w["modelPath"].length === 0) throw new Error(`${where}.weights.${id}.modelPath must be a non-empty string`);
      weights[id] = {
        modelPath: w["modelPath"],
        ...(typeof w["contextSize"] === "number" ? { contextSize: w["contextSize"] } : {}),
        ...(w["gpuLayers"] !== undefined ? { gpuLayers: w["gpuLayers"] as number | "auto" | "max" } : {}),
        ...(typeof w["sequences"] === "number" ? { sequences: w["sequences"] } : {}),
      };
    }
    route.weights = weights;
  }
  return route;
}

const SPEECH_ROUTE_FIELDS = ["kind", "model", "entry", "baseURL", "modelId", "voice", "serve"] as const;
const SPEECH_SERVE_FIELDS = ["command", "args", "path", "cwd", "env", "config", "readyTimeoutMs", "idleStopMs"] as const;

function stringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((a) => typeof a !== "string")) throw new Error(`${where} must be an array of strings`);
  return [...(value as string[])];
}

/**
 * Parse one speech route (`models.speech.<name>`). Like `routes.local.serve`: each field's
 * type is checked and a field it does not have is refused; what passes is kept as written.
 */
export function parseSpeechRoute(value: unknown, where: string): SpeechRoute {
  const raw = plainObject(value, where);
  for (const field of Object.keys(raw)) {
    if (!(SPEECH_ROUTE_FIELDS as readonly string[]).includes(field)) throw new Error(`${where}.${field} is not a speech route setting — it takes ${SPEECH_ROUTE_FIELDS.join(", ")}`);
  }
  if (raw["kind"] !== "whisper" && raw["kind"] !== "audiocpp") throw new Error(`${where}.kind must be "whisper" or "audiocpp"`);
  const str = (key: string, required: boolean): string | undefined => {
    const v = raw[key];
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string" || v.length === 0) throw new Error(`${where}.${key} must be a non-empty string`);
    return v;
  };
  const model = str("model", true)!;
  const baseURL = str("baseURL", true)!;
  if (!/^https?:\/\//.test(baseURL)) throw new Error(`${where}.baseURL must be an http(s) URL`);
  const entry = str("entry", false);
  const modelId = str("modelId", false);
  const voice = str("voice", false);
  if (raw["kind"] === "audiocpp" && modelId === undefined) throw new Error(`${where}.modelId is required for an audio.cpp route`);

  const at = `${where}.serve`;
  const serve = plainObject(raw["serve"], at);
  for (const field of Object.keys(serve)) {
    if (!(SPEECH_SERVE_FIELDS as readonly string[]).includes(field)) throw new Error(`${at}.${field} is not a speech serve setting — it takes ${SPEECH_SERVE_FIELDS.join(", ")}`);
  }
  if (typeof serve["command"] !== "string" || serve["command"].length === 0) throw new Error(`${at}.command must be a non-empty string`);
  const spec: SpeechRoute["serve"] = { command: serve["command"], args: stringArray(serve["args"], `${at}.args`) };
  if (serve["path"] !== undefined) spec.path = stringArray(serve["path"], `${at}.path`);
  if (serve["cwd"] !== undefined) {
    if (typeof serve["cwd"] !== "string" || serve["cwd"].length === 0) throw new Error(`${at}.cwd must be a non-empty string`);
    spec.cwd = serve["cwd"];
  }
  if (serve["env"] !== undefined) spec.env = stringMap(serve["env"], `${at}.env`);
  if (serve["config"] !== undefined) spec.config = plainObject(serve["config"], `${at}.config`);
  for (const key of ["readyTimeoutMs", "idleStopMs"] as const) {
    if (serve[key] === undefined) continue;
    const n = serve[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error(`${at}.${key} must be a non-negative number`);
    spec[key] = n;
  }
  if (raw["kind"] === "audiocpp") {
    if (!spec.args.includes("--config")) throw new Error(`${at}.args must name the server config (--config <file>) for an audio.cpp route`);
    if (spec.config === undefined) throw new Error(`${at}.config is required for an audio.cpp route`);
  }
  return {
    kind: raw["kind"],
    model,
    ...(entry !== undefined ? { entry } : {}),
    baseURL,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(voice !== undefined ? { voice } : {}),
    serve: spec,
  };
}

/** Parse `models.speech`: speech routes by name. One called `speak` must be able to. */
export function parseSpeechConfig(value: unknown, where = "config.models.speech"): SpeechConfig {
  const raw = plainObject(value, where);
  const speech: SpeechConfig = {};
  for (const key of Object.keys(raw)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) throw new Error(`${where}.${key} is not a speech model's name — letters, digits, '.', '_' and '-'`);
    if (raw[key] === undefined) continue;
    const route = parseSpeechRoute(raw[key], `${where}.${key}`);
    if (key === "speak" && route.kind !== "audiocpp") throw new Error(`${where}.speak must be an audio.cpp route: whisper.cpp cannot speak`);
    speech[key] = route;
  }
  return speech;
}

/** Parse the `models` block: how each route is reached, and the named presets. Throws naming the field. */
export function parseModelsConfig(value: unknown, where = "config.models"): ModelsConfig {
  if (value === undefined) return {};
  const raw = plainObject(value, where);
  const models: ModelsConfig = {};
  if (raw["routes"] !== undefined) {
    const routes: Record<string, RouteSettings> = {};
    for (const [key, entry] of Object.entries(plainObject(raw["routes"], `${where}.routes`))) routes[key] = parseRouteSettings(entry, key, `${where}.routes.${key}`);
    models.routes = routes;
  }
  if (raw["presets"] !== undefined) {
    const presets: Record<string, Record<string, unknown>> = {};
    const block = plainObject(raw["presets"], `${where}.presets`);
    for (const [name, entry] of Object.entries(block)) {
      const at = `${where}.presets.${name}`;
      // The name first: a preset spelled like a model id would make every model field that names it ambiguous.
      const badName = presetNameRefusal(name);
      if (badName !== undefined) throw new Error(`${at}: ${badName}`);
      const preset = plainObject(entry, at);
      presets[name] = preset;
      if (preset["model"] === undefined) continue;
      // A candidate is a MODEL: one naming another preset would be a preset of presets, which nothing resolves.
      for (const id of candidatesOf(parsePresetModel(preset["model"], `${at}.model`))) {
        if (Object.prototype.hasOwnProperty.call(block, id)) throw new Error(`${at}.model names the preset '${id}' — a preset's model is a model id, not another preset`);
      }
    }
    models.presets = presets;
  }
  Object.assign(models, parseNames(raw, where));
  if (raw["speech"] !== undefined) models.speech = parseSpeechConfig(raw["speech"], `${where}.speech`);
  if (raw["folders"] !== undefined) models.folders = parseModelFolders(raw["folders"], `${where}.folders`);
  return models;
}

function parseModelFolders(value: unknown, where: string): ModelFoldersSetting {
  const { load, install, ...other } = plainObject(value, where);
  const [unknown] = Object.keys(other);
  if (unknown !== undefined) throw new Error(`${where}.${unknown} is not a setting of model folders: it has load and install`);
  const path = (one: unknown, at: string): string => {
    if (typeof one !== "string" || !/^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/])/.test(one)) throw new Error(`${at} must be a folder's whole path`);
    return one;
  };
  if (load !== undefined && !Array.isArray(load)) throw new Error(`${where}.load must be a list of folders`);
  return {
    ...(load !== undefined ? { load: load.map((one, i) => path(one, `${where}.load[${i}]`)) } : {}),
    ...(install !== undefined ? { install: path(install, `${where}.install`) } : {}),
  };
}

/** A secret's value by name, from wherever the app keeps them (a keychain, `.env` files, the environment). */
export type SecretLookup = (name: string) => string | undefined;

/**
 * `models.routes` → the router's options, with credentials resolved through `secret`.
 *
 * A remote route naming no credential still asks `secret` for its conventional variable
 * ({@link ROUTE_ENV_VAR}): judging a route usable by one source (an app's secret chain) and serving it
 * from another (the SDK's `process.env`) is how a key in `.env.local` made a route look ready and fail on
 * its first call. A route turned OFF gets no key, while one nobody configured still finds its variable.
 */
export function modelRouterOptions(models: ModelsConfig = {}, secret?: SecretLookup): ModelRouterOptions {
  const routes = models.routes ?? {};
  const options: ModelRouterOptions = {};
  const keyFor = (route: RouteSettings | undefined): string | undefined => (route?.credential === undefined ? undefined : secret?.(route.credential));
  const remoteKeyFor = (key: string): string | undefined => {
    const route = routes[key];
    if (!isRouteEnabled(route)) return undefined;
    const name = route?.credential ?? ROUTE_ENV_VAR[key];
    return name === undefined ? undefined : secret?.(name);
  };

  const anthropicKey = remoteKeyFor("anthropic");
  if (anthropicKey !== undefined) options.anthropicApiKey = anthropicKey;
  const openai = isRouteEnabled(routes["openai"]) ? routes["openai"] : undefined;
  const openAiKey = remoteKeyFor("openai");
  if (openAiKey !== undefined) options.openAiApiKey = openAiKey;
  // Azure OpenAI and every gateway in front of it speak the same protocol: a base URL is configuration.
  if (openai?.baseURL !== undefined) options.openAiBaseURL = openai.baseURL;
  const openRouterKey = remoteKeyFor("openrouter");
  if (openRouterKey !== undefined) options.openRouterApiKey = openRouterKey;
  const openrouter = isRouteEnabled(routes["openrouter"]) ? routes["openrouter"] : undefined;
  if (openrouter?.baseURL !== undefined) options.openRouterBaseURL = openrouter.baseURL;

  const local = isRouteEnabled(routes["local"]) ? routes["local"] : undefined;
  if (local?.baseURL !== undefined) {
    const apiKey = keyFor(local);
    const server: LocalServerConfig = {
      baseURL: local.baseURL,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(local.headers !== undefined ? { headers: local.headers } : {}),
      ...(local.supportsStructuredOutputs !== undefined ? { supportsStructuredOutputs: local.supportsStructuredOutputs } : {}),
      ...(local.serve !== undefined
        ? {
            serve: {
              command: local.serve.command,
              ...(local.serve.args !== undefined ? { args: local.serve.args } : {}),
              ...(local.serve.env !== undefined ? { env: local.serve.env } : {}),
              ...(local.serve.path !== undefined ? { path: local.serve.path } : {}),
              ...(local.serve.readyUrl !== undefined ? { readyUrl: local.serve.readyUrl } : {}),
              ...(local.serve.readyTimeoutMs !== undefined ? { readyTimeoutMs: local.serve.readyTimeoutMs } : {}),
            },
          }
        : {}),
    };
    options.local = server;
  }

  const embedded = isRouteEnabled(routes["embedded"]) ? routes["embedded"] : undefined;
  if (embedded?.weights !== undefined) {
    const weights = embedded.weights;
    // A resolver, so each model id gets its own weights; `undefined` refuses an unconfigured id by name.
    options.embedded = (providerId: string): EmbeddedModelConfig | undefined => {
      const w = weights[providerId];
      return w === undefined
        ? undefined
        : {
            modelPath: w.modelPath,
            ...(w.contextSize !== undefined ? { contextSize: w.contextSize } : {}),
            ...(w.gpuLayers !== undefined ? { gpuLayers: w.gpuLayers } : {}),
            ...(w.sequences !== undefined ? { sequences: w.sequences } : {}),
          };
    };
  }
  return options;
}
