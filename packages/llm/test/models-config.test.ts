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
});
