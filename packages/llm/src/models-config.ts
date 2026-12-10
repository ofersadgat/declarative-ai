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
  /** Polled until it answers. Defaults to `${baseURL}/models`. */
  readyUrl?: string;
  readyTimeoutMs?: number;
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
}

/** The route prefixes the `routes` block may configure. */
export const MODEL_ROUTE_KEYS = ["anthropic", "openai", "openrouter", "local", "embedded"] as const;

/** Which of a route's fields belong to it, so a misplaced one is refused rather than ignored. */
export const ROUTE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["enabled", "credential"],
  openai: ["enabled", "credential", "baseURL"],
  openrouter: ["enabled", "credential"],
  local: ["enabled", "credential", "baseURL", "headers", "supportsStructuredOutputs", "serve"],
  embedded: ["enabled", "weights"],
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
    if (serve["readyUrl"] !== undefined) {
      if (typeof serve["readyUrl"] !== "string") throw new Error(`${where}.serve.readyUrl must be a string`);
      spec.readyUrl = serve["readyUrl"];
    }
    if (serve["readyTimeoutMs"] !== undefined) {
      if (typeof serve["readyTimeoutMs"] !== "number") throw new Error(`${where}.serve.readyTimeoutMs must be a number`);
      spec.readyTimeoutMs = serve["readyTimeoutMs"];
    }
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
  return models;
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
