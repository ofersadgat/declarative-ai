/**
 * A coding-agent CLI that has no adapter of its own — gemini, agy, muse, grok, opencode, or any other binary that
 * takes an instruction and answers — driven by an ARGV TEMPLATE over the same `AgentQuery` seam the
 * claude and codex transports use. Moved here from JaiRA's `genericAgent.ts` so every app runs the same
 * binaries the same way.
 *
 * What the `claude` transport cannot serve these with is its protocol: `--output-format stream-json`,
 * `--permission-prompt-tool` and the stream parsing are claude's. What IS reusable is the seam, so a
 * registration (a {@link GenericCliSpec}) says how this binary is started and the query reads its
 * stdout back as the answer.
 *
 * **Policy-weak, and says so.** A generic binary offers no permission callback and no reliable
 * pre-approval flags, so nothing here can gate the commands it runs: {@link GENERIC_CLI_CAPS} declares
 * `policyEnforcement: "none"`. Declaring anything stronger would be pretending uniformity.
 *
 * **Unless its registration says how to serve it.** A binary that can be pointed at an MCP server and
 * have its own tools switched off is given an `mcp` block: each run stands up the tool bridge codex
 * uses, hands the binary its address through `{mcpUrl}` / `{mcpConfig}`, and serves the tools the call
 * holds there, every call gated before it runs. With `builtinsOff` stated, it is held to a permission
 * set as codex is ({@link GENERIC_BRIDGED_CAPS}).
 *
 * **And a settings file of its own.** `settings` writes a JSON file per run, named to the binary through
 * `{settingsFile}` — the channel a PROMPT mode turns a binary's tools off through when it has no flag for
 * it (gemini's `tools.core`, opencode's permission rules). See `agentRoutes.ts`.
 *
 * **Structured output, through the prompt.** None of these binaries has a schema channel (gemini's
 * `--output-format json` and opencode's `--format json` wrap the answer in an envelope of their own; they
 * do not constrain it). So a call that asks for a shape has the JSON Schema written into its prompt with
 * an instruction to answer with that JSON alone, and the answer is read back: fences and prose around it
 * stripped, parsed, checked against the schema with the call's validator, and returned on
 * `result.structured` as codex and claude return theirs. An answer that does not parse or validate is
 * asked for again with the errors named ({@link GenericCliQueryOptions.schemaRepairs}, once by default),
 * then REFUSED with the reason — never handed back as prose. `structuredOutput` stays `false` in the
 * capability record, because that field means a NATIVE constraint; {@link GENERIC_STRUCTURED_OUTPUT}
 * names the mode.
 */
import { DELEGATED_CAPS, type AgentQuery, type AgentQueryOptions, type AgentStreamMessage } from "@declarative-ai/agents-api";
import type { RuntimeCapabilities } from "@declarative-ai/exec";
import type { JsonValue, SchemaDocument, SyncOutputValidator } from "./deps.js";
import { defaultStartMcpBridge, type McpBridge, type StartMcpBridge } from "./mcpBridge.js";
import { defaultSpawn, type SpawnProcess } from "./process.js";

/** Where the prompt is substituted when the argv template names it; otherwise it is appended after `--`. */
export const PROMPT_PLACEHOLDER = "{prompt}";
/**
 * Where a requested MODEL is substituted, for a binary that takes one. A placeholder rather than a
 * generated `--model` flag, because there is no generic spelling: one CLI wants `--model`, another `-m`.
 */
export const MODEL_PLACEHOLDER = "{model}";
/** The tool bridge's URL (it carries the run's secret) — inside `mcp.args`, `mcp.env` or `mcp.config`. */
export const MCP_URL_PLACEHOLDER = "{mcpUrl}";
/** The path of the file written from `mcp.config` for the run. */
export const MCP_CONFIG_PLACEHOLDER = "{mcpConfig}";
/** The path of the file written from `settings.content` for the run — in `args`, `env` or `mcp`. */
export const SETTINGS_FILE_PLACEHOLDER = "{settingsFile}";
/** The bridge config file's name when the registration names none. */
export const MCP_CONFIG_FILE = "agent-mcp.json";

/**
 * How a generic CLI is pointed at the tool bridge for a run. The bridge's address exists only once the
 * run starts, so the binary is told it through placeholders: `{mcpUrl}` is the bridge's URL, `{mcpConfig}`
 * the path of the file written from {@link config}. Either may stand anywhere inside a string of `args`,
 * `env` or `config`.
 */
export interface GenericCliMcp {
  /** Arguments added for the run, after the template's `args` and before an appended prompt. */
  args?: string[];
  /** Variables set for the run, over the registration's own `env`. */
  env?: Record<string, string>;
  /** A config file written for the run, removed after it: this value as JSON, placeholders filled. */
  config?: JsonValue;
  /** The file's name, for a binary that reads it by extension. Default {@link MCP_CONFIG_FILE}. */
  configName?: string;
  /**
   * The statement that, started so, the binary has none of its own tools: it reads, writes and runs
   * commands only through the ones served. Nothing here can check it. Stated, the agent is held to a
   * permission set as codex is, every call put to the gate at the bridge.
   */
  builtinsOff?: boolean;
}

/** One generic CLI: how it is started, and how it is handed a prompt, a model, a key and tools. */
export interface GenericCliSpec {
  /** The route / registry name. Used in messages; the registry keys routes by it. */
  name?: string;
  /** The executable. */
  command: string;
  /** argv template. A literal {@link PROMPT_PLACEHOLDER} element is replaced by the instruction; with none the prompt is appended after `--`. */
  args?: string[];
  /**
   * Arguments that carry a requested model — `["-m", "{model}"]` — added after `args` only when a model
   * was asked for. A model asked of a registration with neither this nor an inline {@link MODEL_PLACEHOLDER} is REFUSED.
   */
  modelArgs?: string[];
  /** How the instruction reaches the binary. Default: as an argument. */
  prompt?: "argument" | "stdin";
  /** Extra environment for the child process. Placeholders ({@link SETTINGS_FILE_PLACEHOLDER}) are filled. */
  env?: Record<string, string>;
  /** The variable the binary reads its API key from, looked up through `secret` as each run starts. */
  credential?: string;
  /**
   * The binary signs itself in, and reads {@link credential} only instead of that: a key that is kept is
   * handed to it, and one that is not refuses nothing (it runs on its own sign-in). Absent, the key was
   * NAMED for this registration, and a run without it is refused.
   */
  credentialOptional?: boolean;
  /** How this binary is handed tools over MCP. Absent, it keeps its own and can be served nothing. */
  mcp?: GenericCliMcp;
  /** A JSON settings file written per run (private folder, removed after), its path filled into {@link SETTINGS_FILE_PLACEHOLDER}. */
  settings?: { name: string; content: JsonValue };
  /**
   * The statement that, started so, the binary has NO tools at all — what lets `toolChoice: "none"` be
   * honoured rather than refused. Like `builtinsOff`, a claim about the binary nothing here can check.
   */
  toolsOff?: boolean;
  /**
   * `"own"`: the binary is started in an empty folder made for the run (removed after), not in the call's
   * working directory. For a binary that reads a project's settings from where it is started and has no
   * way to be told not to (grok starts the MCP servers a `.grok/config.toml` there names): a prompt mode
   * answers from its prompt alone, so the folder it stands in is nothing to it.
   */
  cwd?: "own";
}

/**
 * Honest capabilities for a generic binary. `policyEnforcement: "none"`: no callback reaches
 * `ctx.approve` and there is no flag vocabulary to translate a deny list into. `structuredOutput: false`:
 * there is no NATIVE schema channel — a schema is carried in the prompt and the answer checked after
 * ({@link GENERIC_STRUCTURED_OUTPUT}), which is weaker than a constrained decode and so not declared as one.
 */
export const GENERIC_CLI_CAPS: RuntimeCapabilities = {
  ...DELEGATED_CAPS,
  policyEnforcement: "none",
  interactive: false,
  streaming: false,
  structuredOutput: false,
};

/**
 * How a generic CLI serves an output schema: `"prompt"` — the schema is written into the instruction and
 * the answer parsed and validated after, not constrained while it is produced (claude and codex: native).
 */
export const GENERIC_STRUCTURED_OUTPUT = "prompt" as const;

/** A generic CLI whose own tools are off and that is pointed at the bridge (`mcp.builtinsOff`): codex's record, for codex's reason. */
export const GENERIC_BRIDGED_CAPS: RuntimeCapabilities = { ...GENERIC_CLI_CAPS, policyEnforcement: "config" };

/** Does this registration say the binary has none of its own tools, only the ones served? */
export function bridgesOnly(spec: GenericCliSpec): boolean {
  return spec.mcp?.builtinsOff === true;
}

/** The registration without its bridge: how a call that holds no permission set is run (the binary keeps its own tools). */
export function unbridged(spec: GenericCliSpec): GenericCliSpec {
  const { mcp: _bridge, ...rest } = spec;
  return rest;
}

/** A generic CLI's capability record — {@link GENERIC_CLI_CAPS} or {@link GENERIC_BRIDGED_CAPS}. */
export function genericCliCapsOf(spec: GenericCliSpec): RuntimeCapabilities {
  return bridgesOnly(spec) ? GENERIC_BRIDGED_CAPS : GENERIC_CLI_CAPS;
}

export interface GenericCliQueryOptions {
  /** The process seam. Default: `node:child_process` ({@link defaultSpawn}). A host that runs agents elsewhere (a WSL distro) supplies its own. */
  spawn?: SpawnProcess;
  /** Cap a runaway agent. Absent ⇒ no limit. */
  timeoutMs?: number;
  /** Look a named secret up, for {@link GenericCliSpec.credential}. Absent, the key is left to the inherited environment. */
  secret?: (name: string) => string | undefined;
  /** The bridge seam, for a registration with `mcp`. Default: upstream's per-run bridge. */
  startBridge?: StartMcpBridge;
  /**
   * Tools the HOST grants every call whatever it says, left out for a binary that cannot be served them
   * (no `mcp`): leaving them out takes a means away and restricts nothing, where refusing over them
   * would refuse every call.
   */
  alwaysGranted?: readonly string[];
  /** A path as the binary sees it — the cwd and a written file's path, for a host whose spawn runs the binary elsewhere (a WSL distro). Default: unchanged. */
  hostPath?: (path: string) => string;
  /** The variables ADDED for the run, adjusted before they reach the spawn (a host that must list them in `WSLENV`). */
  prepareEnv?: (added: Record<string, string>) => Record<string, string>;
  /** The environment the added variables are laid over. Default `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * For a call with an output schema: how many more times the binary is asked when its answer does not
   * parse or validate, each time told what was wrong. Default {@link DEFAULT_SCHEMA_REPAIRS}; `0` refuses
   * at the first bad answer.
   */
  schemaRepairs?: number;
}

/** One repair: a model that answered in prose or a near-miss shape usually corrects itself when told why. */
export const DEFAULT_SCHEMA_REPAIRS = 1;

/**
 * The instruction with the schema put into it — the only channel a generic CLI has for a shape. The
 * schema is shown verbatim, and the instruction is explicit that NOTHING but the JSON may be answered.
 */
export function schemaPrompt(prompt: string, schema: JsonValue): string {
  return (
    `${prompt}\n\n---\n` +
    "Answer with ONLY a single JSON value that conforms to the JSON Schema below: no prose before or after it, " +
    "no Markdown code fence, no comments. Your entire reply must parse as JSON.\n\n" +
    `JSON Schema:\n${JSON.stringify(schema, null, 2)}\n`
  );
}

/** The instruction asked again after a rejected answer: what was wrong, and the answer that was. */
export function schemaRepairPrompt(prompt: string, schema: JsonValue, previous: string, errors: string): string {
  const shown = previous.length > 4000 ? `${previous.slice(0, 4000)}\n[…truncated]` : previous;
  return (
    `${schemaPrompt(prompt, schema)}\n---\nYour previous answer was rejected: ${errors}\n\nPrevious answer:\n${shown}\n\n` +
    "Return ONLY corrected JSON matching the schema."
  );
}

/**
 * The JSON value in a model's answer, or `undefined` when there is none.
 *
 * Tolerant of what a model does to JSON it was told to produce — the same tolerance codex's reading has,
 * one step further: the whole answer; else each fenced block, the last first (an example before the
 * answer is commoner than after it); else the span from the first `{`/`[` to the last `}`/`]`, which is
 * the JSON with a sentence of prose either side.
 */
export function extractJson(text: string): JsonValue | undefined {
  const trimmed = text.trim();
  const candidates: string[] = [];
  if (trimmed.length > 0) candidates.push(trimmed);
  const fences = [...trimmed.matchAll(/```[^\n`]*\n?([\s\S]*?)```/g)].map((m) => (m[1] ?? "").trim()).filter((c) => c.length > 0);
  candidates.push(...fences.reverse());
  const start = trimmed.search(/[{[]/);
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as JsonValue;
    } catch {
      // Try the next shape.
    }
  }
  return undefined;
}

/**
 * The answer read as the value `schema` asked for: parsed ({@link extractJson}) and, with a validator,
 * validated — or why not. Without a validator only the parse is checked here; the engine validates the
 * slots it fills either way. A validator that THROWS is a rejection, not a pass.
 */
export function readStructured(text: string, schema: JsonValue, validator: SyncOutputValidator | undefined): { value: JsonValue } | { error: string } {
  const value = extractJson(text);
  if (value === undefined) return { error: "the answer is not JSON (no JSON value could be read from it)" };
  if (validator !== undefined && schema !== null && typeof schema === "object" && !Array.isArray(schema)) {
    try {
      const verdict = validator.validateValue(schema as SchemaDocument, value);
      if (!verdict.ok) return { error: `the JSON does not match the schema: ${verdict.errors ?? "invalid"}` };
    } catch (e) {
      return { error: `the JSON could not be validated: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  return { value };
}

/**
 * What this run asks for that the binary cannot be held to — `undefined` to go ahead.
 *
 * Without `mcp` the binary can be served nothing and told nothing, so every policy option is refused.
 * With it, the tools are served over the bridge and each call gated there, so the tools and a
 * pre-approval of them travel. With its own tools off as well, a denied name is honoured by its absence,
 * and a permission mode of `plan` or `default` by the gate. `toolChoice: "none"` is honoured only by a
 * registration that states `toolsOff`.
 */
export function genericCliRefusal(spec: GenericCliSpec, opts: AgentQueryOptions): string | undefined {
  const served = new Set(Object.keys(opts.mcpTools ?? {}));
  const bridged = spec.mcp !== undefined;
  const only = bridgesOnly(spec) || spec.toolsOff === true;
  const preApproved = (opts.allowedTools ?? []).filter((name) => !(bridged && served.has(name)));
  const denied = only ? [] : (opts.disallowedTools ?? []);
  const mode = opts.permissionMode;
  const unenforceable = [
    ...(!bridged && served.size > 0 ? [`its declared tools [${[...served].join(", ")}]`] : []),
    ...(preApproved.length > 0 ? [`a pre-approval of [${preApproved.join(", ")}]`] : []),
    ...(denied.length > 0 ? [`a tool deny-list [${denied.join(", ")}]`] : []),
    ...(mode !== undefined && !(only && (mode === "plan" || mode === "default")) ? [`the '${mode}' permission mode`] : []),
    ...(opts.toolChoice === "none" && spec.toolsOff !== true ? ['`toolChoice: "none"` (its own tools cannot be switched off)'] : []),
  ];
  if (unenforceable.length === 0) return undefined;
  return bridged
    ? `'${spec.command}' is served tools over MCP but keeps its own, so this call's ${unenforceable.join(", ")} cannot reach it — ` +
        "turn its own tools off and say so in its registration (mcp.builtinsOff), run the call on claude-cli or codex-cli, or drop the restriction"
    : `'${spec.command}' is a generic CLI with no tool bridge and no permission flags, so this call's ` +
        `${unenforceable.join(", ")} cannot reach it — give its registration an mcp block, run the call on claude-cli or codex-cli, ` +
        "which serve declared tools over MCP and honour the policy, or drop the restriction";
}

/** Every placeholder in `text`, filled. */
function fill(text: string, values: Record<string, string | undefined>): string {
  let out = text;
  for (const [key, value] of Object.entries(values)) if (value !== undefined) out = out.split(key).join(value);
  return out;
}

/** A JSON value with every string in it filled — keys too, for a binary that names a server by its URL. */
function fillJson(value: JsonValue, values: Record<string, string | undefined>): JsonValue {
  if (typeof value === "string") return fill(value, values);
  if (Array.isArray(value)) return value.map((item) => fillJson(item, values));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [fill(key, values), fillJson(item as JsonValue, values)]));
  }
  return value;
}

/** A call's options less the tools the host grants every call, for a binary that cannot be served them. */
function withoutAlwaysGranted(opts: AgentQueryOptions, granted: readonly string[]): AgentQueryOptions {
  if (granted.length === 0) return opts;
  const set = new Set(granted);
  const tools = Object.fromEntries(Object.entries(opts.mcpTools ?? {}).filter(([name]) => !set.has(name)));
  const allowed = opts.allowedTools?.filter((name) => !set.has(name));
  return { ...opts, mcpTools: tools, ...(allowed !== undefined ? { allowedTools: allowed } : {}) };
}

/**
 * The argv the template comes to for this model: an inline {@link MODEL_PLACEHOLDER} filled (or, with no
 * model, dropped together with the flag before it), and `modelArgs` added only when a model was asked for.
 */
export function genericCliArgs(spec: GenericCliSpec, model: string | undefined): string[] {
  const out: string[] = [];
  for (const arg of spec.args ?? []) {
    if (arg !== MODEL_PLACEHOLDER) out.push(arg);
    else if (model !== undefined) out.push(model);
    else if (out.length > 0 && out[out.length - 1]!.startsWith("-")) out.pop();
  }
  if (model !== undefined && spec.modelArgs !== undefined) out.push(...spec.modelArgs.map((arg) => arg.split(MODEL_PLACEHOLDER).join(model)));
  return out;
}

/** Can this registration put a requested model anywhere? */
export function genericCliTakesModel(spec: GenericCliSpec): boolean {
  return (spec.args ?? []).includes(MODEL_PLACEHOLDER) || (spec.modelArgs ?? []).some((arg) => arg.includes(MODEL_PLACEHOLDER));
}

/**
 * Build an `AgentQuery` that drives a generic CLI.
 *
 * The prompt reaches the binary one of two ways, because CLIs differ: as an argument (the `{prompt}`
 * placeholder, or appended after `--`), or on stdin. Never through a shell string — an instruction is
 * workflow data, and the spawn passes argv without a shell.
 */
export function createGenericCliQuery(spec: GenericCliSpec, options: GenericCliQueryOptions = {}): AgentQuery {
  const label = spec.name ?? spec.command;
  return async function* genericCliQuery(asked): AsyncIterable<AgentStreamMessage> {
    const opts = spec.mcp !== undefined ? asked : withoutAlwaysGranted(asked, options.alwaysGranted ?? []);
    const refusal = genericCliRefusal(spec, opts);
    if (refusal !== undefined) {
      yield { type: "other", error: refusal };
      return;
    }
    // A model this template has nowhere to put is REFUSED: running the binary's default while the caller
    // believes it asked for something else is silent and expensive.
    if (opts.model !== undefined && !genericCliTakesModel(spec)) {
      yield {
        type: "other",
        error:
          `'${spec.command}' was asked for the model '${opts.model}', but its configured arguments have no ` +
          `${MODEL_PLACEHOLDER} placeholder to put it in — add one (e.g. modelArgs: ["-m", "${MODEL_PLACEHOLDER}"]), or ` +
          `name the route without a model (\`${label}/default\`) so it uses its own default`,
      };
      return;
    }
    // The key, handed to the binary under its own name — which is the variable it reads. A key named and
    // not found REFUSES the run: run without it, the binary would fall back to whatever sign-in it has,
    // and the person who stored a key would be billed somewhere they did not choose. A registration whose
    // binary signs itself in by default (`credentialOptional`) named no key: none kept is its own sign-in.
    let key: Record<string, string> = {};
    if (spec.credential !== undefined && options.secret !== undefined) {
      const value = options.secret(spec.credential);
      if (value !== undefined && value.length > 0) key = { [spec.credential]: value };
      else if (spec.credentialOptional !== true) {
        yield {
          type: "other",
          error: `'${spec.command}' is set to use the key '${spec.credential}', but no value was found for it — store one, or clear the key so the binary signs itself in`,
        };
        return;
      }
    }
    const hostPath = options.hostPath ?? ((path: string) => path);
    const mcp = spec.mcp;
    const served = opts.mcpTools ?? {};
    let bridge: McpBridge | undefined;
    const dirs: string[] = [];
    try {
      const fs = await import("node:fs/promises");
      const os = await import("node:os");
      const nodePath = await import("node:path");
      /** A JSON file in a folder of its own, readable by this user alone, removed when the run ends. */
      const writePrivate = async (name: string, content: JsonValue, values: Record<string, string | undefined>, placeholder: string): Promise<string> => {
        const dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), "agent-cli-"));
        dirs.push(dir);
        const file = nodePath.join(dir, name);
        const seen = hostPath(file);
        await fs.writeFile(file, `${JSON.stringify(fillJson(content, { ...values, [placeholder]: seen }), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        return seen;
      };
      const values: Record<string, string | undefined> = {};
      // A folder of its own to run in: nothing of any project's is there to be read.
      let ownCwd: string | undefined;
      if (spec.cwd === "own") {
        const dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), "agent-cli-cwd-"));
        dirs.push(dir);
        ownCwd = hostPath(dir);
      }
      if (spec.settings !== undefined) values[SETTINGS_FILE_PLACEHOLDER] = await writePrivate(spec.settings.name, spec.settings.content, {}, SETTINGS_FILE_PLACEHOLDER);
      let extraArgs: string[] = [];
      let extraEnv: Record<string, string> = {};
      // The bridge: always when the binary's own tools are off (the same arguments turn them off, so a run
      // with nothing to serve still gets them), otherwise only when there are tools to serve.
      if (mcp !== undefined && (bridgesOnly(spec) || Object.keys(served).length > 0)) {
        try {
          bridge = await (options.startBridge ?? defaultStartMcpBridge)({
            tools: served,
            ...(opts.validator !== undefined ? { validator: opts.validator } : {}),
          });
        } catch (e) {
          yield { type: "other", error: `the agent's tool bridge could not start: ${e instanceof Error ? e.message : String(e)}` };
          return;
        }
        values[MCP_URL_PLACEHOLDER] = bridge.url;
        if (mcp.config !== undefined) values[MCP_CONFIG_PLACEHOLDER] = await writePrivate(mcp.configName ?? MCP_CONFIG_FILE, mcp.config, values, MCP_CONFIG_PLACEHOLDER);
        extraArgs = (mcp.args ?? []).map((arg) => fill(arg, values));
        extraEnv = Object.fromEntries(Object.entries(mcp.env ?? {}).map(([name, value]) => [name, fill(value, values)]));
      }
      const viaStdin = spec.prompt === "stdin";
      const filled = genericCliArgs(spec, opts.model).map((arg) => (arg === PROMPT_PLACEHOLDER ? arg : fill(arg, values)));
      const argsFor = (prompt: string): string[] =>
        filled.includes(PROMPT_PLACEHOLDER)
          ? [...filled.map((arg) => (arg === PROMPT_PLACEHOLDER ? prompt : arg)), ...extraArgs]
          : viaStdin
            ? [...filled, ...extraArgs]
            : // `--` first: an instruction beginning with `-` must not be read as a flag.
              [...filled, ...extraArgs, "--", prompt];
      // The registration's own `env` outranks the key: a variable stated there is stated on purpose. The
      // bridge's outrank both, being where this run's tools are.
      const ownEnv = Object.fromEntries(Object.entries(spec.env ?? {}).map(([name, value]) => [name, fill(value, values)]));
      const added = { ...key, ...ownEnv, ...extraEnv };
      const prepared = options.prepareEnv !== undefined ? options.prepareEnv(added) : added;
      const env = Object.keys(prepared).length > 0 ? { ...(options.baseEnv ?? process.env), ...prepared } : undefined;
      const run = (prompt: string): Promise<GenericRunOutcome> => runGenericCli(spec, argsFor(prompt), env, opts, options, viaStdin ? prompt : undefined, ownCwd ?? (opts.cwd !== undefined ? hostPath(opts.cwd) : undefined));
      // No cost is reported: a generic CLI does not say what it spent, and inventing a number would corrupt a roll-up.
      const schema = opts.schema;
      if (schema === undefined) {
        const outcome = await run(opts.prompt);
        yield "error" in outcome ? { type: "other", error: outcome.error } : { type: "result", result: { text: outcome.text } };
        return;
      }
      // A shape asked of a binary with no schema channel: carried in the prompt, read back and checked,
      // asked again with the errors named, and REFUSED — never answered with prose — when it still fails.
      const repairs = Math.max(0, options.schemaRepairs ?? DEFAULT_SCHEMA_REPAIRS);
      let prompt = schemaPrompt(opts.prompt, schema);
      for (let attempt = 0; ; attempt++) {
        const outcome = await run(prompt);
        if ("error" in outcome) {
          yield { type: "other", error: outcome.error };
          return;
        }
        const read = readStructured(outcome.text, schema, opts.validator);
        if ("value" in read) {
          yield { type: "result", result: { text: outcome.text, structured: read.value } };
          return;
        }
        if (attempt >= repairs) {
          yield {
            type: "other",
            error:
              `${label} has no output-schema channel, so the schema was put in its prompt, and its answer ` +
              `${attempt > 0 ? `(after ${attempt} ${attempt === 1 ? "retry" : "retries"}) ` : ""}could not be used: ${read.error}`,
          };
          return;
        }
        prompt = schemaRepairPrompt(opts.prompt, schema, outcome.text, read.error);
      }
    } finally {
      await bridge?.close().catch(() => undefined);
      if (dirs.length > 0) {
        const fs = await import("node:fs/promises");
        for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  };
}

/** What a run to completion came to. */
export interface RunToEndOutcome {
  code: number;
  stdout: string;
  stderr?: string;
  launchFailure?: Error;
  timedOut: boolean;
  aborted: boolean;
}

/** Start `argv`, read its stdout to the end, and settle with its exit — under a timeout and an abort signal. */
export async function runToEnd(
  spawn: SpawnProcess,
  argv: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RunToEndOutcome> {
  if (opts.signal?.aborted === true) return { code: -1, stdout: "", timedOut: false, aborted: true };
  const child = spawn(argv, {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  let timedOut = false;
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    child.kill();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    opts.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, opts.timeoutMs)
      : undefined;
  const out: string[] = [];
  try {
    for await (const line of child.lines) out.push(line);
    const code = await child.exit;
    const launchFailure = child.launchFailure?.();
    const stderr = child.stderrTail?.();
    return { code, stdout: out.join("\n"), ...(stderr !== undefined ? { stderr } : {}), ...(launchFailure !== undefined ? { launchFailure } : {}), timedOut, aborted };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** A generic run's answer, or why there is none. */
type GenericRunOutcome = { text: string } | { error: string };

/** Start the binary and read its answer — the part of a generic run after its arguments are known. */
async function runGenericCli(
  spec: GenericCliSpec,
  args: string[],
  env: NodeJS.ProcessEnv | undefined,
  opts: AgentQueryOptions,
  options: GenericCliQueryOptions,
  stdin: string | undefined,
  /** Where it is started, as the binary sees the path: the call's working directory, or the run's own folder. */
  cwd: string | undefined,
): Promise<GenericRunOutcome> {
  let result: RunToEndOutcome;
  try {
    const spawn = options.spawn ?? (await defaultSpawn());
    result = await runToEnd(spawn, [spec.command, ...args], {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(opts.abortSignal !== undefined ? { signal: opts.abortSignal } : {}),
    });
  } catch (e) {
    return { error: `'${spec.command}' could not be started: ${(e as Error).message}` };
  }
  if (result.aborted) return { error: `'${spec.command}' was canceled` };
  if (result.timedOut) return { error: `'${spec.command}' timed out` };
  // A failure to START — usually the binary is not installed.
  if (result.launchFailure !== undefined) return { error: `'${spec.command}' could not be started: ${result.launchFailure.message}` };
  if (result.code !== 0) {
    const detail = (result.stderr ?? result.stdout).trim();
    return { error: `'${spec.command}' exited ${result.code}${detail ? `: ${detail}` : ""}` };
  }
  return { text: result.stdout.trim() };
}