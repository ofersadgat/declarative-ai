import { describe, expect, it } from "vitest";
import { AGENT_ROUTE_KEYS, modelRouterOptions, parseModelsConfig } from "@declarative-ai/llm/models-config";

describe("the models block", () => {
  it("parses routes and presets, and refuses a field a route does not have", () => {
    const models = parseModelsConfig({
      routes: { local: { baseURL: "http://localhost:11434/v1", headers: { "x-a": "1" } }, openai: { baseURL: "https://gw.example/v1" } },
      presets: { coder: { model: { candidates: ["claude-cli/sonnet", "local/qwen3"], choose: "first-available" } } },
    });
    expect(models.routes?.["local"]).toEqual({ baseURL: "http://localhost:11434/v1", headers: { "x-a": "1" } });
    expect(models.presets?.["coder"]).toEqual({ model: { candidates: ["claude-cli/sonnet", "local/qwen3"], choose: "first-available" } });
    expect(() => parseModelsConfig({ routes: { anthropic: { baseURL: "x" } } })).toThrow(/config\.models\.routes\.anthropic\.baseURL is not a setting/);
    expect(() => parseModelsConfig({ routes: { nowhere: {} } })).toThrow(/unknown route/);
    // Every agent's CLI route may be turned off, or name the key it reads; nothing else.
    for (const key of AGENT_ROUTE_KEYS) expect(parseModelsConfig({ routes: { [key]: { enabled: false } } }).routes?.[key]).toEqual({ enabled: false });
    expect(parseModelsConfig({ routes: { "codex-cli": { credential: "OPENAI_API_KEY" } } }).routes?.["codex-cli"]).toEqual({ credential: "OPENAI_API_KEY" });
    expect(() => parseModelsConfig({ routes: { "gemini-cli": { baseURL: "x" } } })).toThrow(/is not a setting the 'gemini-cli' route has/);
    expect(() => parseModelsConfig({ routes: { anthropic: { credential: "sk ant" } } })).toThrow(/looks like a secret VALUE/);
    expect(() => parseModelsConfig({ presets: { a: { model: "b" }, b: {} } })).toThrow(/names the preset 'b'/);
    expect(() => parseModelsConfig({ routes: 3 }, "settings.models")).toThrow("settings.models.routes must be an object");
  });

  it("reads the folders models are in, each a whole path", () => {
    const folders = { load: ["D:\\models", "/srv/models", "~/models"], install: "E:/new" };
    expect(parseModelsConfig({ folders })).toEqual({ folders });
    expect(() => parseModelsConfig({ folders: { load: ["models"] } })).toThrow("config.models.folders.load[0] must be a folder's whole path");
    expect(() => parseModelsConfig({ folders: { load: "D:\\models" } })).toThrow("must be a list");
    expect(() => parseModelsConfig({ folders: { from: "x" } })).toThrow("folders.from is not a setting");
  });

  it("turns routes into the router's options, with keys from the app's secrets", () => {
    const secrets: Record<string, string> = { ANTHROPIC_API_KEY: "a-key", OPENROUTER_API_KEY: "or-key", LOCAL_KEY: "l-key" };
    const lookup = (name: string): string | undefined => secrets[name];
    const options = modelRouterOptions(
      {
        routes: {
          openrouter: { enabled: false },
          local: { baseURL: "http://localhost:1234/v1", credential: "LOCAL_KEY" },
          embedded: { weights: { qwen3: { modelPath: "/m/q.gguf", gpuLayers: "auto" } } },
        },
      },
      lookup,
    );
    expect(options.anthropicApiKey).toBe("a-key");
    expect(options.openRouterApiKey).toBeUndefined();
    expect(options.local).toEqual({ baseURL: "http://localhost:1234/v1", apiKey: "l-key" });
    const embedded = options.embedded as (id: string) => unknown;
    expect(embedded("qwen3")).toEqual({ modelPath: "/m/q.gguf", gpuLayers: "auto" });
    expect(embedded("other")).toBeUndefined();
    expect(modelRouterOptions({ routes: { openai: { baseURL: "https://gw/v1" } } }).openAiBaseURL).toBe("https://gw/v1");
  });

  it("a local route's serve block takes the folders put ahead of the server's PATH, and hands them to the router", () => {
    const serve = { command: "C:/engines/llama-server.exe", args: ["-m", "m.gguf"], path: ["C:/torch/lib", "C:/cuda/bin"], readyTimeoutMs: 1_200_000 };
    const models = parseModelsConfig({ routes: { local: { baseURL: "http://127.0.0.1:8123/v1", serve } } });
    expect(models.routes?.["local"]?.serve).toEqual(serve);
    expect((modelRouterOptions(models).local as { serve?: unknown } | undefined)?.serve).toEqual(serve);
    expect(() => parseModelsConfig({ routes: { local: { baseURL: "x", serve: { command: "s", path: "C:/torch/lib" } } } })).toThrow(
      "config.models.routes.local.serve.path must be an array of strings",
    );
    expect(() => parseModelsConfig({ routes: { local: { baseURL: "x", serve: { command: "s", path: [3] } } } })).toThrow(/serve\.path must be an array of strings/);
  });

  it("a local route's serve block keeps its profile as written, and the router is not handed it", () => {
    const profile = { contextSize: 32768, kvCacheType: "q8_0", placement: { mode: "manual", gpuLayers: "all", cpuMoeLayers: 30 }, draft: { model: "C:/hf/dspark.gguf" }, future: [1, "x"] };
    const serve = { command: "llama-server", args: ["-m", "m.gguf", "-c", "32768"], readyTimeoutMs: 1_200_000, profile };
    const models = parseModelsConfig({ routes: { local: { baseURL: "http://127.0.0.1:8123/v1", serve } } });
    expect(models.routes?.["local"]?.serve).toEqual(serve);
    // Round trip: what is parsed, written out and parsed again is the same.
    expect(parseModelsConfig(JSON.parse(JSON.stringify(models)))).toEqual(models);
    const routed = (modelRouterOptions(models).local as { serve?: Record<string, unknown> } | undefined)?.serve;
    expect(routed).toEqual({ command: "llama-server", args: ["-m", "m.gguf", "-c", "32768"], readyTimeoutMs: 1_200_000 });
    expect(() => parseModelsConfig({ routes: { local: { baseURL: "x", serve: { command: "s", profile: "big" } } } })).toThrow(
      "config.models.routes.local.serve.profile must be an object",
    );
    expect(() => parseModelsConfig({ routes: { local: { baseURL: "x", serve: { command: "s", profile: [] } } } })).toThrow(/serve\.profile must be an object/);
  });
});
