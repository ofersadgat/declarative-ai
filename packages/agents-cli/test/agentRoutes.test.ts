/**
 * The one registry of agent-CLI routes: what each route's prompt mode can promise, that an app's
 * routes come from one call, and that each prompt mode really starts its binary the way it says.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
    expect([...AGENT_CLI_ROUTE_KEYS]).toEqual(["claude-cli", "codex-cli", "gemini-cli", "antigravity-cli", "muse-code", "grok-cli", "opencode"]);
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
      "grok-cli": "tools-off",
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
    expect(Object.keys(agentCliRoutes({ mode: "prompt" }))).toEqual(["claude-cli", "codex-cli", "gemini-cli", "grok-cli", "opencode"]);
    expect(Object.keys(agentCliRoutes({ mode: "prompt", minimumPromptSafety: "tools-off" }))).toEqual(["claude-cli", "gemini-cli", "grok-cli", "opencode"]);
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
    expect(agentCliPromptCaps("grok-cli")).toBe(GENERIC_PROMPT_CAPS);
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
    // grok can be served nothing yet, so its agent mode is held to nothing and says so.
    expect(agent["grok-cli"].capabilities).toEqual(GENERIC_CLI_CAPS);
    expect(AGENT_CLI_ROUTES["grok-cli"].agent.servesTools).toBe(false);
  });

  it("lists models where the binary can be asked, and says where it cannot", () => {
    expect(agentCliModelSources().map((source) => source.name)).toEqual(["claude-cli-models", "codex-cli-models", "opencode-models"]);
    expect(AGENT_CLI_ROUTES["gemini-cli"].models.listing).toBe("none");
    expect(AGENT_CLI_ROUTES["grok-cli"].models.listing).toBe("none");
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

  it("grok: every tool call denied whatever its own settings allow, in a folder of its own, the model as -m", async () => {
    const { spawn, calls } = fakeSpawn();
    const stood: { cwd: string; holds: string[] }[] = [];
    const watched: SpawnProcess = (argv, opts) => {
      stood.push({ cwd: opts.cwd!, holds: readdirSync(opts.cwd!) });
      return spawn(argv, opts);
    };
    const route = createAgentCliRouteExecutor("grok-cli", "prompt", { spawn: watched });
    const result = await route.start(op("grok-cli/grok-build", { toolChoice: "none" }), withTools).result;
    expect(isOk(result) && result.value).toBe("an answer");
    const argv = calls[0]!.argv;
    expect(argv.slice(0, 3)).toEqual(["grok", "--permission-mode", "dontAsk"]);
    // A deny outranks an allow, so one for each kind of tool: the person's own allow rules cannot let a call through.
    for (const tool of ["Bash", "Edit", "Read", "Grep", "WebFetch", "WebSearch", "MCPTool"]) expect(argv[argv.indexOf(tool) - 1]).toBe("--deny");
    expect(argv).not.toContain("--allow");
    expect(argv).not.toContain("--always-approve");
    expect(argv).toEqual(expect.arrayContaining(["--no-plan", "--no-subagents", "--no-memory", "--disable-web-search"]));
    expect(argv[argv.indexOf("-p") + 1]).toContain("go");
    expect(argv.slice(-2)).toEqual(["-m", "grok-build"]);
    expect(calls[0]!.opts.env).toMatchObject({ GROK_DISABLE_AUTOUPDATER: "1", GROK_WEB_FETCH: "0", GROK_WRITE_FILE: "0" });
    // Where it stood: an empty folder made for the run, so no `.grok/config.toml` was there to name an MCP server, and gone after.
    expect(stood[0]!.holds).toEqual([]);
    expect(existsSync(stood[0]!.cwd)).toBe(false);
  });

  it("grok: on its own sign-in when no key is kept, and on the key when one is", async () => {
    const signedIn = fakeSpawn();
    const own = await createAgentCliRouteExecutor("grok-cli", "prompt", { spawn: signedIn.spawn, secret: () => undefined }).start(op("grok-cli/default"), {}).result;
    expect(isOk(own)).toBe(true);
    expect(signedIn.calls[0]!.argv).not.toContain("-m");
    expect(signedIn.calls[0]!.opts.env?.["XAI_API_KEY"]).toBe(process.env["XAI_API_KEY"]);
    const keyed = fakeSpawn();
    await createAgentCliRouteExecutor("grok-cli", "prompt", { spawn: keyed.spawn, secret: (name) => (name === "XAI_API_KEY" ? "xai-kept" : undefined) }).start(op("grok-cli/default"), {}).result;
    expect(keyed.calls[0]!.opts.env?.["XAI_API_KEY"]).toBe("xai-kept");
  });

  it("grok: as an agent it accepts edits and can be served nothing, so a call with tools is refused, not run without them", async () => {
    const { spawn, calls } = fakeSpawn();
    const route = createAgentCliRouteExecutor("grok-cli", "agent", { spawn });
    const plain = await route.start(op("grok-cli/default"), {}).result;
    expect(isOk(plain)).toBe(true);
    expect(calls[0]!.argv.slice(0, 3)).toEqual(["grok", "--permission-mode", "acceptEdits"]);
    const served = await route.start(op("grok-cli/default"), withTools).result;
    expect(isOk(served)).toBe(false);
    expect(calls).toHaveLength(1);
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