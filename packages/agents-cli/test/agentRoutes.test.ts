/**
 * The one registry of agent-CLI routes: what each route's prompt mode can promise, that an app's
 * routes come from one call, and that each prompt mode really starts its binary the way it says.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { isOk, promptOp, type ExecServices } from "@declarative-ai/exec";
import type { AgentQuery, AgentQueryOptions } from "@declarative-ai/agents-api";
import { AgentCliExecutor, AgentCliPromptExecutor, AgentCodexExecutor, CLI_PROMPT_CAPS } from "../src/cliExecutor.js";
import { GENERIC_BRIDGED_CAPS, GENERIC_CLI_CAPS } from "../src/genericCli.js";
import { openCodeModelRows, probeOpenCodeModels } from "../src/agentModels.js";
import { AGENT_ROUTE_KEYS, AGENT_ROUTE_PROMPTS } from "@declarative-ai/llm/models-config";
import type { SpawnOptions, SpawnProcess } from "../src/process.js";
import {
  AGENT_CLI_ROUTES,
  AGENT_CLI_ROUTE_KEYS,
  AgentCodexPromptExecutor,
  AgentGenericCliExecutor,
  AgentGenericCliPromptExecutor,
  CODEX_PROMPT_CAPS,
  GENERIC_PROMPT_CAPS,
  GENERIC_UNENFORCED_PROMPT_CAPS,
  agentCliModelSources,
  agentCliPromptCaps,
  agentCliRoute,
  agentCliRoutes,
  createAgentCliRouteExecutor,
  promptSafetyAtLeast,
} from "../src/agentRoutes.js";

interface Call {
  argv: string[];
  opts: SpawnOptions;
  settings?: unknown;
}

/** A spawn that records each launch (and the settings file it was pointed at, read while it "runs"). */
function fakeSpawn(stdout = "an answer"): { spawn: SpawnProcess; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: SpawnProcess = (argv, opts) => {
    const path = opts.env?.["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] ?? opts.env?.["OPENCODE_CONFIG"];
    calls.push({ argv: [...argv], opts, ...(path !== undefined ? { settings: JSON.parse(readFileSync(path, "utf8")) } : {}) });
    return {
      lines: (async function* () {
        yield* stdout.split("\n");
      })(),
      kill: () => {},
      exit: Promise.resolve(0),
    };
  };
  return { spawn, calls };
}

const op = (model: string, extra: Record<string, unknown> = {}) => promptOp({ user: "go", config: { model, ...extra } as never, output: { schema: { type: "string" } } });
const withTools = { tools: { read_file: { description: "read", inputSchema: { type: "object" }, execute: async () => "x" } } } as unknown as ExecServices;

describe("the registry", () => {
  it("keys routes by the names JaiRA's settings already use", () => {
    expect([...AGENT_CLI_ROUTE_KEYS]).toEqual(["claude-cli", "codex-cli", "gemini-cli", "antigravity-cli", "muse-code", "opencode"]);
    for (const key of AGENT_CLI_ROUTE_KEYS) expect(AGENT_CLI_ROUTES[key].key).toBe(key);
    expect(agentCliRoute("gemini-cli")?.command).toBe("gemini");
    expect(agentCliRoute("anthropic")).toBeUndefined();
  });

  it("says which prompt modes switch tools off, and which have only a sandbox or nothing", () => {
    const safety = Object.fromEntries(AGENT_CLI_ROUTE_KEYS.map((key) => [key, AGENT_CLI_ROUTES[key].prompt.safety]));
    expect(safety).toEqual({
      "claude-cli": "tools-off",
      "codex-cli": "read-only-sandbox",
      "gemini-cli": "tools-off",
      "antigravity-cli": "unenforced",
      "muse-code": "unenforced",
      opencode: "tools-off",
    });
    expect(AGENT_CLI_ROUTES["codex-cli"].prompt.toolsCanBeDisabled).toBe(false);
    expect(AGENT_CLI_ROUTES["codex-cli"].prompt.sandbox).toBe("read-only");
    expect(promptSafetyAtLeast("read-only-sandbox", "tools-off")).toBe(false);
    expect(promptSafetyAtLeast("tools-off", "read-only-sandbox")).toBe(true);
  });

  it("is llm's keys and prompt promises, which the executors keep", () => {
    // llm holds them so a page that cannot load this package (the framework's routes) says the same.
    expect(AGENT_CLI_ROUTE_KEYS).toEqual(AGENT_ROUTE_KEYS);
    for (const key of AGENT_CLI_ROUTE_KEYS) {
      const { safety, toolsCanBeDisabled, note } = AGENT_CLI_ROUTES[key].prompt;
      expect({ safety, toolsCanBeDisabled, note }).toEqual(AGENT_ROUTE_PROMPTS[key]);
      // What each prompt mode really is, built: a generic CLI's spec turns its tools off exactly when it says it can.
      const built = createAgentCliRouteExecutor(key, "prompt") as unknown as { promptSafety?: string };
      if (built.promptSafety !== undefined) expect(built.promptSafety).toBe(safety);
      expect(toolsCanBeDisabled).toBe(safety === "tools-off");
    }
  });

  it("builds an app's prompt routes in one call, leaving out what does not reach the safety asked for", () => {
    expect(Object.keys(agentCliRoutes({ mode: "prompt" }))).toEqual(["claude-cli", "codex-cli", "gemini-cli", "opencode"]);
    expect(Object.keys(agentCliRoutes({ mode: "prompt", minimumPromptSafety: "tools-off" }))).toEqual(["claude-cli", "gemini-cli", "opencode"]);
    expect(Object.keys(agentCliRoutes({ mode: "prompt", minimumPromptSafety: "unenforced" }))).toEqual([...AGENT_CLI_ROUTE_KEYS]);
    expect(Object.keys(agentCliRoutes({ mode: "agent" }))).toEqual([...AGENT_CLI_ROUTE_KEYS]);
    expect(Object.keys(agentCliRoutes({ mode: "agent", include: ["claude-cli", "opencode"], available: (key) => key !== "opencode" }))).toEqual(["claude-cli"]);
  });

  it("builds each route's executor for its transport and mode, under the record the mode earns", () => {
    const prompt = agentCliRoutes({ mode: "prompt", minimumPromptSafety: "unenforced" });
    expect(prompt["claude-cli"]).toBeInstanceOf(AgentCliPromptExecutor);
    expect(prompt["codex-cli"]).toBeInstanceOf(AgentCodexPromptExecutor);
    expect(prompt["gemini-cli"]).toBeInstanceOf(AgentGenericCliPromptExecutor);
    for (const key of AGENT_CLI_ROUTE_KEYS) expect(prompt[key].capabilities).toEqual(agentCliPromptCaps(key));
    expect(agentCliPromptCaps("claude-cli")).toBe(CLI_PROMPT_CAPS);
    expect(agentCliPromptCaps("codex-cli")).toBe(CODEX_PROMPT_CAPS);
    expect(agentCliPromptCaps("opencode")).toBe(GENERIC_PROMPT_CAPS);
    expect(agentCliPromptCaps("muse-code")).toBe(GENERIC_UNENFORCED_PROMPT_CAPS);
    expect(CODEX_PROMPT_CAPS.readOnly && CODEX_PROMPT_CAPS.memoizable && !CODEX_PROMPT_CAPS.mutatesWorkspace).toBe(true);
    expect(GENERIC_UNENFORCED_PROMPT_CAPS.policyEnforcement).toBe("none");

    const agent = agentCliRoutes({ mode: "agent" });
    expect(agent["claude-cli"]).toBeInstanceOf(AgentCliExecutor);
    expect(agent["codex-cli"]).toBeInstanceOf(AgentCodexExecutor);
    expect(agent["gemini-cli"]).toBeInstanceOf(AgentGenericCliExecutor);
    expect(agent["gemini-cli"].capabilities).toEqual(GENERIC_BRIDGED_CAPS);
    expect(agent["opencode"].capabilities).toEqual(GENERIC_BRIDGED_CAPS);
    expect(agent["muse-code"].capabilities).toEqual(GENERIC_CLI_CAPS);
  });

  it("lists models where the binary can be asked, and says where it cannot", () => {
    expect(agentCliModelSources().map((source) => source.name)).toEqual(["claude-cli-models", "codex-cli-models", "opencode-models"]);
    expect(AGENT_CLI_ROUTES["gemini-cli"].models.listing).toBe("none");
  });
});

describe("prompt modes, as started", () => {
  it("gemini: no core tools, no MCP server, the model as -m — and the call's tools not served", async () => {
    const { spawn, calls } = fakeSpawn();
    const route = createAgentCliRouteExecutor("gemini-cli", "prompt", { spawn });
    const result = await route.start(op("gemini-cli/gemini-3-pro", { toolChoice: "auto" }), withTools).result;
    expect(isOk(result) && result.value).toBe("an answer");
    const argv = calls[0]!.argv;
    expect(argv.slice(0, 5)).toEqual(["gemini", "--approval-mode", "default", "--allowed-mcp-server-names", "declarative-ai-none"]);
    expect(argv.slice(-2)).toEqual(["-m", "gemini-3-pro"]);
    expect(argv[5]).toBe("-p");
    expect(calls[0]!.settings).toEqual({ tools: { core: ["declarative_ai_no_tools"] } });
  });

  it("gemini: its own default when the route names none", async () => {
    const { spawn, calls } = fakeSpawn();
    await createAgentCliRouteExecutor("gemini-cli", "prompt", { spawn }).start(op("gemini-cli/default"), {}).result;
    expect(calls[0]!.argv).not.toContain("-m");
  });

  it("opencode: an agent of ours whose every permission is denied, the repository's settings ignored", async () => {
    const { spawn, calls } = fakeSpawn();
    const result = await createAgentCliRouteExecutor("opencode", "prompt", { spawn }).start(op("opencode/anthropic/claude-sonnet-4-5"), withTools).result;
    expect(isOk(result)).toBe(true);
    expect(calls[0]!.argv.slice(0, 6)).toEqual(["opencode", "run", "--agent", "answer-only", "-m", "anthropic/claude-sonnet-4-5"]);
    expect(calls[0]!.opts.env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PERMISSION: '{"*":"deny"}' });
    expect(calls[0]!.settings).toMatchObject({ agent: { "answer-only": { permission: { "*": "deny" } } } });
  });

  it("agy: runs without accepting edits, `toolChoice: \"none\"` dropped as its record declares, not refused", async () => {
    const { spawn, calls } = fakeSpawn();
    const result = await createAgentCliRouteExecutor("antigravity-cli", "prompt", { spawn }).start(op("antigravity-cli/default", { toolChoice: "none" }), {}).result;
    expect(isOk(result)).toBe(true);
    expect(calls[0]!.argv[0]).toBe("agy");
    expect(calls[0]!.argv).not.toContain("accept-edits");
  });

  it("codex: the read-only sandbox, none of the call's tools, and no `toolChoice` for the transport to refuse", async () => {
    let seen: AgentQueryOptions | undefined;
    const query: AgentQuery = async function* (opts) {
      seen = opts;
      yield { type: "result", result: { text: "ok" } };
    };
    const route = new AgentCodexPromptExecutor({ query });
    expect(route.promptSafety).toBe("read-only-sandbox");
    const result = await route.start(op("codex-cli/default", { toolChoice: "none" }), withTools).result;
    expect(isOk(result)).toBe(true);
    expect(seen?.permissionMode).toBe("plan");
    expect(seen?.toolChoice).toBeUndefined();
    expect(Object.keys(seen?.mcpTools ?? {})).toEqual([]);
    expect(seen?.allowedTools ?? []).toEqual([]);
  });

  it("a command other than the default reaches the binary", async () => {
    const { spawn, calls } = fakeSpawn();
    await createAgentCliRouteExecutor("opencode", "prompt", { spawn, commands: { opencode: "/opt/opencode" } }).start(op("opencode/default"), {}).result;
    expect(calls[0]!.argv[0]).toBe("/opt/opencode");
  });
});

describe("opencode's model list", () => {
  it("reads one provider/model per line, skipping what is not an id", () => {
    const rows = openCodeModelRows("\u001b[1mModels\u001b[0m\nanthropic/claude-sonnet-4-5\nopenai/gpt-5.1\n\nanthropic/claude-sonnet-4-5\n");
    expect(rows.map((row) => `${row.route}/${row.model}`)).toEqual(["opencode/anthropic/claude-sonnet-4-5", "opencode/openai/gpt-5.1"]);
    expect(rows[0]).toMatchObject({ provider: "anthropic", label: "claude-sonnet-4-5", canonicalId: "claude-sonnet-4-5" });
  });

  it("asks `opencode models` and sends no prompt", async () => {
    const { spawn, calls } = fakeSpawn("google/gemini-3-pro");
    const rows = await probeOpenCodeModels({ spawn });
    expect(calls[0]!.argv).toEqual(["opencode", "models"]);
    expect(rows.map((row) => row.model)).toEqual(["google/gemini-3-pro"]);
  });
});