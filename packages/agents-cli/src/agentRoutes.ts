/**
 * Every coding-agent CLI this package can run, as MODEL ROUTES — one registry, so an app builds its
 * `PromptRouterExecutor` routes with one call rather than naming each CLI.
 *
 * A route key is the prefix a model id carries (`gemini-cli/gemini-3-pro`, `codex-cli/default`): the same
 * words JaiRA's settings already use, so a model id written in one app means the same in another. Each
 * route has two MODES:
 *
 *  - **agent** — the CLI with its own loop and tools, the call's tools served over the bridge where the
 *    transport can be (claude, codex, a generic CLI with an `mcp` block);
 *  - **prompt** — the CLI as a model behind a prompt: answer the text, act on nothing. For a host whose
 *    prompts carry text from elsewhere (a pasted source, a merge request's diff), where a CLI with tools
 *    of its own could be asked by that text to act on the machine.
 *
 * Not every CLI can switch its tools off. {@link PromptSafety} says how far each prompt mode goes, and
 * {@link AgentCliRoute.prompt} says it in words an app can show: codex refuses `toolChoice: "none"`, so its
 * prompt mode is its `read-only` sandbox instead — no writes, reads still possible — and says so.
 */
import { AgentExecutor, type AgentExecutorOptions } from "@declarative-ai/agents-api";
import type { ExecHandle, ExecServices, InlineFamily, Operation, ResolvedValue, RuntimeCapabilities } from "@declarative-ai/exec";
import { AGENT_ROUTE_KEYS, AGENT_ROUTE_PROMPTS, type AgentRouteKey, type CatalogSource, type LlmMetrics, type PromptSafety, promptSafetyAtLeast } from "@declarative-ai/llm";
import { AgentCliExecutor, AgentCliPromptExecutor, AgentCodexExecutor, CLI_PROMPT_CAPS, type AgentCodexExecutorOptions } from "./cliExecutor.js";
import { CODEX_CAPS } from "./codexRuntime.js";
import type { CodexSandbox } from "./codexQuery.js";
import type { ConnectMcpServer } from "./mcpProxy.js";
import { GENERIC_CLI_CAPS, GENERIC_STRUCTURED_OUTPUT, bridgesOnly, createGenericCliQuery, genericCliCapsOf, type GenericCliQueryOptions, type GenericCliSpec } from "./genericCli.js";
import type { StartMcpBridge } from "./mcpBridge.js";
import type { SpawnProcess } from "./process.js";
import { claudeModelsSource, codexModelsSource, openCodeModelsSource, type AgentModelsProbeOptions } from "./agentModels.js";

// --- the generic CLI as an executor -------------------------------------------------------------------

export interface AgentGenericCliExecutorOptions extends AgentExecutorOptions, GenericCliQueryOptions {
  /** How the binary is started. */
  spec: GenericCliSpec;
}

/**
 * A generic CLI ({@link GenericCliSpec}) as an `Executor`: the agent hierarchy's shared behaviour over
 * {@link createGenericCliQuery}, under the capability record its registration earns
 * ({@link genericCliCapsOf}). There is no approval channel, so none is built
 * (`approvalCallback: false`); a bridged binary has no claude built-ins to deny up front.
 */
export class AgentGenericCliExecutor extends AgentExecutor {
  static override readonly kind: string = "agent-generic-cli";

  private get generic(): AgentGenericCliExecutorOptions {
    return this.agent as AgentGenericCliExecutorOptions;
  }

  constructor(options: AgentGenericCliExecutorOptions) {
    super({
      label: options.spec.name ?? options.spec.command,
      ...(bridgesOnly(options.spec) || options.spec.toolsOff === true ? { mutatingNativeTools: [] } : {}),
      ...options,
      capabilities: options.capabilities ?? genericCliCapsOf(options.spec),
      approvalCallback: false,
    });
  }

  protected override query() {
    const o = this.generic;
    if (o.query !== undefined) return o.query;
    const { spec, spawn, timeoutMs, secret, startBridge, alwaysGranted, hostPath, prepareEnv, baseEnv, schemaRepairs } = o;
    return createGenericCliQuery(spec, {
      ...(spawn !== undefined ? { spawn } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(secret !== undefined ? { secret } : {}),
      ...(startBridge !== undefined ? { startBridge } : {}),
      ...(alwaysGranted !== undefined ? { alwaysGranted } : {}),
      ...(hostPath !== undefined ? { hostPath } : {}),
      ...(prepareEnv !== undefined ? { prepareEnv } : {}),
      ...(baseEnv !== undefined ? { baseEnv } : {}),
      ...(schemaRepairs !== undefined ? { schemaRepairs } : {}),
    });
  }
}

// --- prompt modes -------------------------------------------------------------------------------------

/**
 * How far a route's PROMPT mode keeps the CLI from acting (`tools-off`, `read-only-sandbox`,
 * `unenforced`): `@declarative-ai/llm`'s, beside the route keys and each route's prompt promise
 * (`AGENT_ROUTE_PROMPTS`), so a page that cannot load this package says the same.
 */
export { PROMPT_SAFETY_ORDER, promptSafetyAtLeast, type PromptSafety } from "@declarative-ai/llm";

/** A prompt run's record where nothing acts: memoizable, read-only, no session to resume or fork. */
const promptCaps = (base: RuntimeCapabilities): RuntimeCapabilities => ({ ...base, memoizable: true, mutatesWorkspace: false, readOnly: true, sessionResume: false, sessionFork: false });

/** codex as a prompt: its `read-only` sandbox. Nothing written, so memoizable and read-only like a prompt. */
export const CODEX_PROMPT_CAPS: RuntimeCapabilities = promptCaps(CODEX_CAPS);
/** A generic CLI started with no tools ({@link GenericCliSpec.toolsOff}). */
export const GENERIC_PROMPT_CAPS: RuntimeCapabilities = promptCaps({ ...GENERIC_CLI_CAPS, policyEnforcement: "config" });
/** A generic CLI whose tools could not be switched off: as weak as the agent, with no session either. */
export const GENERIC_UNENFORCED_PROMPT_CAPS: RuntimeCapabilities = { ...GENERIC_CLI_CAPS, sessionResume: false, sessionFork: false };

/** A prompt op's config with `toolChoice` set to `choice`, or removed when `choice` is undefined. */
function withToolChoice(op: Operation<InlineFamily>, choice: "none" | undefined): Operation<InlineFamily> {
  if (op.kind !== "prompt") return op;
  const config = op.config !== null && typeof op.config === "object" && !Array.isArray(op.config) ? { ...(op.config as Record<string, unknown>) } : {};
  if (choice === undefined) delete config["toolChoice"];
  else config["toolChoice"] = choice;
  return { ...op, config } as Operation<InlineFamily>;
}

/** The services a prompt run gets: none of the call's tools — a prompt mode serves nothing. */
const toolless = (ctx: ExecServices): ExecServices => ({ ...ctx, tools: {} }) as ExecServices;

export type AgentCodexPromptExecutorOptions = Omit<AgentCodexExecutorOptions, "sandbox" | "injectTools" | "capabilities" | "permissionMode">;


/**
 * `codex exec` as a model behind a prompt — as far as codex goes. It has no way to run with its tools off
 * (`toolChoice: "none"` is refused by the transport), so this is the safest mode it has: the `read-only`
 * sandbox (pinned as `permissionMode: "plan"`, which is nothing but that sandbox on this transport), none
 * of the call's tools served, and `toolChoice` dropped — the route's {@link PromptSafety} says
 * `read-only-sandbox`, so the drop is declared rather than silent.
 */
export class AgentCodexPromptExecutor extends AgentCodexExecutor {
  /** What this mode keeps the CLI from: see {@link PromptSafety}. */
  readonly promptSafety: PromptSafety = "read-only-sandbox";

  constructor(options: AgentCodexPromptExecutorOptions = {}) {
    super({ ...options, sandbox: "read-only", permissionMode: "plan", injectTools: false, capabilities: CODEX_PROMPT_CAPS });
  }

  override start(op: Operation<InlineFamily>, ctx: ExecServices): ExecHandle<ResolvedValue, LlmMetrics> {
    if (op.kind !== "prompt") return super.start(op, ctx);
    return super.start(withToolChoice(op, undefined), toolless(ctx));
  }
}

/**
 * A generic CLI as a model behind a prompt, started from its route's PROMPT spec: none of the call's
 * tools served, and `toolChoice: "none"` where the spec turns the binary's tools off — dropped where it
 * cannot, which its {@link PromptSafety} (`unenforced`) declares.
 */
export class AgentGenericCliPromptExecutor extends AgentGenericCliExecutor {
  readonly promptSafety: PromptSafety;

  constructor(options: Omit<AgentGenericCliExecutorOptions, "injectTools" | "capabilities">) {
    const off = options.spec.toolsOff === true;
    super({ ...options, injectTools: false, mutatingNativeTools: [], capabilities: off ? GENERIC_PROMPT_CAPS : GENERIC_UNENFORCED_PROMPT_CAPS });
    this.promptSafety = off ? "tools-off" : "unenforced";
  }

  override start(op: Operation<InlineFamily>, ctx: ExecServices): ExecHandle<ResolvedValue, LlmMetrics> {
    if (op.kind !== "prompt") return super.start(op, ctx);
    return super.start(withToolChoice(op, this.promptSafety === "tools-off" ? "none" : undefined), toolless(ctx));
  }
}

// --- the registry -------------------------------------------------------------------------------------

/** Every route key, in the order an app offers them: `@declarative-ai/llm`'s `AGENT_ROUTE_KEYS` (JaiRA's registry names). */
export const AGENT_CLI_ROUTE_KEYS = AGENT_ROUTE_KEYS;
export type AgentCliRouteKey = AgentRouteKey;

/** Is `key` one of {@link AGENT_CLI_ROUTE_KEYS}? */
export function isAgentCliRouteKey(key: string): key is AgentCliRouteKey {
  return (AGENT_CLI_ROUTE_KEYS as readonly string[]).includes(key);
}

/** One route: what it runs, what each mode can promise, and where its models are listed. */
export interface AgentCliRoute {
  key: AgentCliRouteKey;
  /** What a person reads. */
  title: string;
  /** The binary, by default. */
  command: string;
  /** Which transport drives it. */
  transport: "claude" | "codex" | "generic";
  /** The variable the binary reads an API key from, when it takes one (it may sign itself in instead). */
  credential?: string;
  agent: {
    /** What the agent mode can enforce of a policy: a mid-run callback, an up-front configuration, or nothing. */
    policyEnforcement: "callback" | "config" | "none";
    /** Whether the call's tools can be served to it (over the MCP bridge). */
    servesTools: boolean;
    /** A generic CLI's agent-mode registration. */
    spec?: GenericCliSpec;
  };
  prompt: {
    safety: PromptSafety;
    /** Can the CLI's own tools be switched off entirely? */
    toolsCanBeDisabled: boolean;
    /** The sandbox the prompt mode runs in, when that is what it has instead. */
    sandbox?: CodexSandbox;
    /** One line for a person choosing a model: what the prompt mode does and does not prevent. */
    note: string;
    /** A generic CLI's prompt-mode registration. */
    spec?: GenericCliSpec;
  };
  models: {
    /** `probe`: the binary is asked ({@link agentCliModelsSource}); `none`: it lists nothing, any id is passed as asked. */
    listing: "probe" | "none";
    /** How a model reaches the binary, or why none can. */
    note: string;
  };
}

/** A setting a run-time file holds: gemini's system settings, which it merges after the person's and the workspace's. */
const GEMINI_NO_TOOLS = { tools: { core: ["declarative_ai_no_tools"] } };
/** opencode's agent that may call nothing: every permission denied, its own and any MCP server's. */
const OPENCODE_ANSWER_AGENT = "answer-only";
/**
 * grok held to answering, from xAI's documentation of Grok Build (docs.x.ai/build, read 2026-12-19).
 * OBSERVED (grok 2.0.25 on Windows, signed out): it takes every argument below and stops only at "Not
 * signed in"; and `grok inspect --json` lists an MCP server planted in a folder's `.grok/config.toml` or
 * `.mcp.json` when started there, and none in an empty folder. An answer from it has not been seen yet.
 *
 *  - `--permission-mode dontAsk` denies, without asking, every tool call no allow rule matches, and this
 *    passes no allow rule;
 *  - a `--deny` rule for each kind of tool its rules can name (its own tools, and `MCPTool` for any MCP
 *    server's), because a deny outranks an allow and the person's own `~/.grok/config.toml` may hold
 *    allow rules;
 *  - planning, subagents, memory, web search, web fetch and its file-writing tool switched off besides;
 *  - {@link GenericCliSpec.cwd} `"own"`, because it reads `.grok/config.toml` (and `.mcp.json`) from
 *    where it is started up to the git root, would start the MCP servers named there, and has no flag
 *    that skips them.
 *
 * Its sandbox (`--sandbox`) is not asked for: it is Landlock's and Seatbelt's, and nothing says what the
 * flag does on Windows.
 */
const GROK_DENIED = ["Bash", "Edit", "Read", "Grep", "WebFetch", "WebSearch", "MCPTool"];
const GROK_ANSWER_ARGS = [
  "--permission-mode",
  "dontAsk",
  ...GROK_DENIED.flatMap((tool) => ["--deny", tool]),
  "--no-plan",
  "--no-subagents",
  "--no-memory",
  "--disable-web-search",
  "--rules",
  "Answer from this prompt alone. Every tool call is denied here, so call none.",
  "--output-format",
  "plain",
  "-p",
  "{prompt}",
];
/** No update is looked for as a run starts, and the tools its variables switch off are off. */
const GROK_ANSWER_ENV = { GROK_DISABLE_AUTOUPDATER: "1", GROK_WEB_FETCH: "0", GROK_WRITE_FILE: "0", GROK_SUBAGENTS: "0", GROK_MEMORY: "0" };

export const AGENT_CLI_ROUTES: Readonly<Record<AgentCliRouteKey, AgentCliRoute>> = {
  "claude-cli": {
    key: "claude-cli",
    title: "Claude (cli)",
    command: "claude",
    transport: "claude",
    agent: { policyEnforcement: "callback", servesTools: true },
    prompt: { ...AGENT_ROUTE_PROMPTS["claude-cli"] },
    models: { listing: "probe", note: "claude's own model menu (initialize); passed as --model" },
  },
  "codex-cli": {
    key: "codex-cli",
    title: "Codex (cli)",
    command: "codex",
    transport: "codex",
    credential: "OPENAI_API_KEY",
    agent: { policyEnforcement: "config", servesTools: true },
    prompt: { ...AGENT_ROUTE_PROMPTS["codex-cli"], sandbox: "read-only" },
    models: { listing: "probe", note: "codex app-server model/list; passed as -m" },
  },
  "gemini-cli": {
    key: "gemini-cli",
    title: "Gemini (cli)",
    command: "gemini",
    transport: "generic",
    credential: "GEMINI_API_KEY",
    agent: {
      policyEnforcement: "config",
      servesTools: true,
      spec: {
        name: "gemini-cli",
        command: "gemini",
        args: ["--approval-mode", "auto_edit", "-p", "{prompt}"],
        modelArgs: ["-m", "{model}"],
        credential: "GEMINI_API_KEY",
        credentialOptional: true,
        mcp: {
          args: ["--allowed-mcp-server-names", "dai"],
          env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: "{mcpConfig}" },
          config: { mcpServers: { dai: { httpUrl: "{mcpUrl}", trust: true, timeout: 86400000 } }, tools: { core: ["mcp_dai_*"] } },
          configName: "settings.json",
          builtinsOff: true,
        },
      },
    },
    prompt: {
      ...AGENT_ROUTE_PROMPTS["gemini-cli"],
      spec: {
        name: "gemini-cli",
        command: "gemini",
        // No server answers to this name, so none of the person's or an extension's is started.
        args: ["--approval-mode", "default", "--allowed-mcp-server-names", "declarative-ai-none", "-p", "{prompt}"],
        modelArgs: ["-m", "{model}"],
        credential: "GEMINI_API_KEY",
        credentialOptional: true,
        env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: "{settingsFile}" },
        settings: { name: "settings.json", content: GEMINI_NO_TOOLS },
        toolsOff: true,
      },
    },
    models: { listing: "none", note: "gemini lists no models; an id is passed as -m" },
  },
  "antigravity-cli": {
    key: "antigravity-cli",
    title: "Antigravity (cli)",
    command: "agy",
    transport: "generic",
    credential: "GEMINI_API_KEY",
    agent: {
      policyEnforcement: "none",
      servesTools: false,
      spec: { name: "antigravity-cli", command: "agy", args: ["--mode", "accept-edits", "-p", "{prompt}"], credential: "GEMINI_API_KEY", credentialOptional: true },
    },
    prompt: {
      ...AGENT_ROUTE_PROMPTS["antigravity-cli"],
      spec: { name: "antigravity-cli", command: "agy", args: ["-p", "{prompt}"], credential: "GEMINI_API_KEY", credentialOptional: true },
    },
    models: { listing: "none", note: "agy lists no models and takes none here; it runs its own default" },
  },
  "muse-code": {
    key: "muse-code",
    title: "Muse Code",
    command: "muse",
    transport: "generic",
    credential: "META_API_KEY",
    agent: {
      policyEnforcement: "none",
      servesTools: false,
      spec: { name: "muse-code", command: "muse", args: ["exec", "--approval-mode", "never"], credential: "META_API_KEY", credentialOptional: true },
    },
    prompt: {
      ...AGENT_ROUTE_PROMPTS["muse-code"],
      spec: { name: "muse-code", command: "muse", args: ["exec", "--approval-mode", "never"], credential: "META_API_KEY", credentialOptional: true },
    },
    models: { listing: "none", note: "muse lists no models and takes none here; it runs its own default" },
  },
  "grok-cli": {
    key: "grok-cli",
    title: "Grok (cli)",
    command: "grok",
    transport: "generic",
    credential: "XAI_API_KEY",
    agent: {
      // Its own loop and tools, file edits accepted and what it would ask about declined (nobody is there
      // to ask). It can be served nothing yet: grok takes MCP servers from its settings files, not from a
      // flag, and its ACP mode (`grok agent stdio`), which takes them per session, has no transport here.
      policyEnforcement: "none",
      servesTools: false,
      spec: {
        name: "grok-cli",
        command: "grok",
        args: ["--permission-mode", "acceptEdits", "--output-format", "plain", "-p", "{prompt}"],
        modelArgs: ["-m", "{model}"],
        credential: "XAI_API_KEY",
        credentialOptional: true,
        env: { GROK_DISABLE_AUTOUPDATER: "1" },
      },
    },
    prompt: {
      ...AGENT_ROUTE_PROMPTS["grok-cli"],
      spec: {
        name: "grok-cli",
        command: "grok",
        args: GROK_ANSWER_ARGS,
        modelArgs: ["-m", "{model}"],
        credential: "XAI_API_KEY",
        credentialOptional: true,
        env: GROK_ANSWER_ENV,
        cwd: "own",
        toolsOff: true,
      },
    },
    models: { listing: "none", note: "`grok models` lists them, in a form not read here yet; an id is passed as -m" },
  },
  opencode: {
    key: "opencode",
    title: "OpenCode",
    command: "opencode",
    transport: "generic",
    agent: {
      policyEnforcement: "config",
      servesTools: true,
      spec: {
        name: "opencode",
        command: "opencode",
        args: ["run"],
        modelArgs: ["-m", "{model}"],
        mcp: {
          args: ["--agent", "dai"],
          env: { OPENCODE_CONFIG: "{mcpConfig}", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PERMISSION: '{"*":"deny","dai_*":"allow"}' },
          config: {
            $schema: "https://opencode.ai/config.json",
            mcp: { dai: { type: "remote", url: "{mcpUrl}", oauth: false, timeout: 86400000 } },
            agent: { dai: { mode: "primary", description: "Works only through the tools it is served.", permission: { "*": "deny", "dai_*": "allow" } } },
          },
          configName: "opencode.json",
          builtinsOff: true,
        },
      },
    },
    prompt: {
      ...AGENT_ROUTE_PROMPTS["opencode"],
      spec: {
        name: "opencode",
        command: "opencode",
        args: ["run", "--agent", OPENCODE_ANSWER_AGENT],
        modelArgs: ["-m", "{model}"],
        env: { OPENCODE_CONFIG: "{settingsFile}", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PERMISSION: '{"*":"deny"}' },
        settings: {
          name: "opencode.json",
          content: {
            $schema: "https://opencode.ai/config.json",
            agent: { [OPENCODE_ANSWER_AGENT]: { mode: "primary", description: "Answers from the prompt alone; may call no tool.", permission: { "*": "deny" } } },
          },
        },
        toolsOff: true,
      },
    },
    models: { listing: "probe", note: "`opencode models` (provider/model ids); passed as -m" },
  },
};

/** The route a key names, or `undefined` for one this package does not know. */
export function agentCliRoute(key: string): AgentCliRoute | undefined {
  return isAgentCliRouteKey(key) ? AGENT_CLI_ROUTES[key] : undefined;
}

/** The seams and settings every route's executor is built with. */
export interface AgentCliRouteOptions {
  /** The process seam for every CLI. Default: `node:child_process`. */
  spawn?: SpawnProcess;
  /** The bridge seam. Default: upstream's per-run bridge. */
  startBridge?: StartMcpBridge;
  /** How codex's bridge connects to a host MCP server it proxies. */
  connectMcpServer?: ConnectMcpServer;
  /** Look a named secret up — a generic CLI's key ({@link AgentCliRoute.credential}). */
  secret?: (name: string) => string | undefined;
  /** Cap a generic CLI's run. */
  timeoutMs?: number;
  /** A binary other than the default, per route. */
  commands?: Partial<Record<AgentCliRouteKey, string>>;
  /** Changes to a generic route's registration, per route and mode — laid over the built-in spec. */
  specs?: Partial<Record<AgentCliRouteKey, { agent?: Partial<GenericCliSpec>; prompt?: Partial<GenericCliSpec> }>>;
  /** codex's sandbox in AGENT mode (prompt mode is always `read-only`). */
  codexSandbox?: CodexSandbox;
  /** For a generic CLI: see {@link GenericCliQueryOptions}. */
  alwaysGranted?: readonly string[];
  hostPath?: (path: string) => string;
  prepareEnv?: (added: Record<string, string>) => Record<string, string>;
}

/** A route's generic spec for `mode`, with the caller's command and changes laid over it. */
export function agentCliSpecOf(key: AgentCliRouteKey, mode: "prompt" | "agent", options: Pick<AgentCliRouteOptions, "commands" | "specs"> = {}): GenericCliSpec | undefined {
  const base = mode === "prompt" ? AGENT_CLI_ROUTES[key].prompt.spec : AGENT_CLI_ROUTES[key].agent.spec;
  if (base === undefined) return undefined;
  const command = options.commands?.[key];
  return { ...base, ...(command !== undefined ? { command } : {}), ...(options.specs?.[key]?.[mode] ?? {}) };
}

/** One route's executor in `mode`. */
export function createAgentCliRouteExecutor(key: AgentCliRouteKey, mode: "prompt" | "agent", options: AgentCliRouteOptions = {}): AgentExecutor {
  const route = AGENT_CLI_ROUTES[key];
  const command = options.commands?.[key];
  const common = {
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    ...(options.startBridge !== undefined ? { startBridge: options.startBridge } : {}),
    ...(command !== undefined ? { command } : {}),
  };
  if (route.transport === "claude") return mode === "prompt" ? new AgentCliPromptExecutor({ ...common }) : new AgentCliExecutor({ ...common });
  if (route.transport === "codex") {
    const codex = { ...common, ...(options.connectMcpServer !== undefined ? { connectMcpServer: options.connectMcpServer } : {}) };
    if (mode === "prompt") return new AgentCodexPromptExecutor(codex);
    return new AgentCodexExecutor({ ...codex, ...(options.codexSandbox !== undefined ? { sandbox: options.codexSandbox } : {}) });
  }
  const spec = agentCliSpecOf(key, mode, options)!;
  const generic = {
    spec,
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    ...(options.startBridge !== undefined ? { startBridge: options.startBridge } : {}),
    ...(options.secret !== undefined ? { secret: options.secret } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.alwaysGranted !== undefined ? { alwaysGranted: options.alwaysGranted } : {}),
    ...(options.hostPath !== undefined ? { hostPath: options.hostPath } : {}),
    ...(options.prepareEnv !== undefined ? { prepareEnv: options.prepareEnv } : {}),
  };
  return mode === "prompt" ? new AgentGenericCliPromptExecutor(generic) : new AgentGenericCliExecutor(generic);
}

export interface AgentCliRoutesOptions extends AgentCliRouteOptions {
  /** `prompt`: answer with no tools (or the safest mode the CLI has); `agent`: the CLI with its own loop. */
  mode: "prompt" | "agent";
  /** Which routes. Default: all of {@link AGENT_CLI_ROUTE_KEYS}. */
  include?: readonly AgentCliRouteKey[];
  /**
   * PROMPT mode: leave out a route whose prompt mode does not reach this ({@link PromptSafety}). Default
   * `read-only-sandbox` — codex's sandbox is in, a CLI that keeps its own tools unenforced is out unless
   * asked for with `"unenforced"`.
   */
  minimumPromptSafety?: PromptSafety;
  /** Leave out a route this says is not available here (its binary is missing, it is switched off). */
  available?: (key: AgentCliRouteKey) => boolean;
}

/**
 * The routes for a `PromptRouterExecutor`, keyed by route — one call for every CLI:
 *
 * ```ts
 * new PromptRouterExecutor({ routes: agentCliRoutes({ mode: "prompt" }), fallback: provider })
 * ```
 */
export function agentCliRoutes(options: AgentCliRoutesOptions): Record<AgentCliRouteKey, AgentExecutor> {
  const minimum = options.minimumPromptSafety ?? "read-only-sandbox";
  const routes: Partial<Record<AgentCliRouteKey, AgentExecutor>> = {};
  for (const key of options.include ?? AGENT_CLI_ROUTE_KEYS) {
    if (options.mode === "prompt" && !promptSafetyAtLeast(AGENT_CLI_ROUTES[key].prompt.safety, minimum)) continue;
    if (options.available !== undefined && !options.available(key)) continue;
    routes[key] = createAgentCliRouteExecutor(key, options.mode, options);
  }
  return routes as Record<AgentCliRouteKey, AgentExecutor>;
}

/** The catalog source that lists a route's models, or `undefined` for a CLI that lists none. */
export function agentCliModelsSource(key: AgentCliRouteKey, options: Omit<AgentModelsProbeOptions, "route"> = {}): CatalogSource | undefined {
  const probe = { ...options, route: key, command: options.command ?? AGENT_CLI_ROUTES[key].command };
  if (key === "claude-cli") return claudeModelsSource(probe);
  if (key === "codex-cli") return codexModelsSource(probe);
  if (key === "opencode") return openCodeModelsSource(probe);
  return undefined;
}

/** Every listing source among `include` (default: all routes) — for `refreshModelCatalog`. */
export function agentCliModelSources(options: Omit<AgentModelsProbeOptions, "route" | "command"> & { include?: readonly AgentCliRouteKey[]; commands?: Partial<Record<AgentCliRouteKey, string>> } = {}): CatalogSource[] {
  const { include, commands, ...probe } = options;
  const out: CatalogSource[] = [];
  for (const key of include ?? AGENT_CLI_ROUTE_KEYS) {
    const command = commands?.[key];
    const source = agentCliModelsSource(key, { ...probe, ...(command !== undefined ? { command } : {}) });
    if (source !== undefined) out.push(source);
  }
  return out;
}

/** The prompt record a route's prompt mode runs under — what an app can read without building it. */
/**
 * How a route serves an output schema: `native` — the CLI constrains its answer itself (claude's
 * `--json-schema`, codex's `--output-schema`); `prompt` — a generic CLI with no such channel, given the
 * schema in its instruction and its answer parsed and validated after ({@link GENERIC_STRUCTURED_OUTPUT}).
 */
export function agentCliStructuredOutput(key: AgentCliRouteKey): "native" | typeof GENERIC_STRUCTURED_OUTPUT {
  return AGENT_CLI_ROUTES[key].transport === "generic" ? GENERIC_STRUCTURED_OUTPUT : "native";
}

export function agentCliPromptCaps(key: AgentCliRouteKey): RuntimeCapabilities {
  const route = AGENT_CLI_ROUTES[key];
  if (route.transport === "claude") return CLI_PROMPT_CAPS;
  if (route.transport === "codex") return CODEX_PROMPT_CAPS;
  return route.prompt.safety === "tools-off" ? GENERIC_PROMPT_CAPS : GENERIC_UNENFORCED_PROMPT_CAPS;
}