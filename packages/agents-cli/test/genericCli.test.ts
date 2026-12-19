/**
 * The generic CLI query — ported from JaiRA's `genericAgent.test.ts` onto this package's process seam.
 *
 * Two things are pinned: how a prompt, a model, a key and a settings file reach a binary that knows
 * nothing of claude's protocol; and that everything the binary cannot be held to is REFUSED before it
 * runs, never dropped.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { InjectedTool } from "@declarative-ai/agents-api";
import type { McpBridgeSpec, StartMcpBridge } from "../src/mcpBridge.js";
import type { SpawnOptions, SpawnProcess } from "../src/process.js";
import type { SyncOutputValidator } from "../src/deps.js";
import {
  GENERIC_BRIDGED_CAPS,
  GENERIC_CLI_CAPS,
  createGenericCliQuery,
  extractJson,
  genericCliArgs,
  genericCliCapsOf,
  genericCliRefusal,
  readStructured,
  type GenericCliSpec,
} from "../src/genericCli.js";

interface Call {
  argv: string[];
  opts: SpawnOptions;
}

/** A spawn that records each launch and answers with a scripted stdout and exit code. */
function fakeSpawn(answer: { stdout?: string; code?: number; stderr?: string; launchFailure?: Error; hang?: boolean } = {}, onSpawn?: (call: Call) => void): { spawn: SpawnProcess; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: SpawnProcess = (argv, opts) => {
    const call = { argv: [...argv], opts };
    calls.push(call);
    onSpawn?.(call);
    let killed!: () => void;
    const dead = new Promise<void>((resolve) => (killed = resolve));
    const text = answer.stdout ?? "the agent's answer\n";
    return {
      lines: (async function* () {
        if (answer.hang === true) {
          await dead;
          return;
        }
        for (const line of text.split("\n").filter((l, i, all) => !(i === all.length - 1 && l === ""))) yield line;
      })(),
      kill: () => killed(),
      exit: answer.hang === true ? dead.then(() => 143) : Promise.resolve(answer.launchFailure !== undefined ? -1 : (answer.code ?? 0)),
      launchFailure: () => answer.launchFailure,
      stderrTail: () => answer.stderr,
    };
  };
  return { spawn, calls };
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const spec = (extra: Partial<GenericCliSpec> = {}): GenericCliSpec => ({ command: "opencode", ...extra });
const ok = [{ type: "result", result: { text: "the agent's answer" } }];

describe("createGenericCliQuery", () => {
  it("appends the prompt after `--` when no placeholder is given", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = await collect(createGenericCliQuery(spec({ args: ["run", "--quiet"] }), { spawn })({ prompt: "fix the bug", cwd: "C:\\work" }));
    // `--` first: an instruction starting with `-` must not be read as a flag.
    expect(calls[0]!.argv).toEqual(["opencode", "run", "--quiet", "--", "fix the bug"]);
    expect(calls[0]!.opts.cwd).toBe("C:\\work");
    expect(messages).toEqual(ok);
  });

  it("substitutes a {prompt} placeholder where the CLI wants it", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery(spec({ args: ["--task", "{prompt}", "--yes"] }), { spawn })({ prompt: "refactor" }));
    expect(calls[0]!.argv).toEqual(["opencode", "--task", "refactor", "--yes"]);
  });

  it("pipes the prompt on stdin when asked to", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery(spec({ args: ["-"], prompt: "stdin" }), { spawn })({ prompt: "a long instruction" }));
    expect(calls[0]!.argv).toEqual(["opencode", "-"]);
    expect(calls[0]!.opts.stdin).toBe("a long instruction");
  });

  it("runs in the workspace as the binary sees it, for a host whose spawn runs it elsewhere", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery(spec(), { spawn, hostPath: (p) => p.replace("C:\\work", "/mnt/c/work").replace(/\\/g, "/") })({ prompt: "go", cwd: "C:\\work\\repo" }));
    expect(calls[0]!.opts.cwd).toBe("/mnt/c/work/repo");
  });

  it("kills the binary on abort and reports cancellation", async () => {
    const { spawn } = fakeSpawn({ hang: true });
    const controller = new AbortController();
    const run = collect(createGenericCliQuery(spec(), { spawn })({ prompt: "go", abortSignal: controller.signal }));
    setTimeout(() => controller.abort(), 5);
    expect(await run).toEqual([{ type: "other", error: "'opencode' was canceled" }]);
  });

  it("reports a timeout distinctly from a failure", async () => {
    const { spawn } = fakeSpawn({ hang: true });
    expect(await collect(createGenericCliQuery(spec(), { spawn, timeoutMs: 5 })({ prompt: "go" }))).toEqual([{ type: "other", error: "'opencode' timed out" }]);
  });

  it("reports a non-zero exit with the binary's own complaint", async () => {
    const { spawn } = fakeSpawn({ code: 2, stdout: "", stderr: "no such flag: --quiet" });
    expect(await collect(createGenericCliQuery(spec(), { spawn })({ prompt: "go" }))).toEqual([{ type: "other", error: "'opencode' exited 2: no such flag: --quiet" }]);
  });

  it("reports a missing binary as a start failure, not a crash", async () => {
    const { spawn } = fakeSpawn({ launchFailure: new Error("spawn opencode ENOENT"), stdout: "" });
    expect(await collect(createGenericCliQuery(spec(), { spawn })({ prompt: "go" }))).toEqual([{ type: "other", error: "'opencode' could not be started: spawn opencode ENOENT" }]);
  });

  it("reports no cost, because a generic CLI does not tell us what it spent", async () => {
    const { spawn } = fakeSpawn();
    const [message] = (await collect(createGenericCliQuery(spec(), { spawn })({ prompt: "go" }))) as Array<{ result?: { costUsd?: number } }>;
    expect(message!.result!.costUsd).toBeUndefined();
  });

  it("refuses a call's declared tools rather than dropping them — the binary has no bridge to serve them", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = (await collect(
      createGenericCliQuery(spec(), { spawn })({ prompt: "go", mcpTools: { read_file: { description: "read", inputSchema: { type: "object" }, run: async () => null } } }),
    )) as Array<{ error?: string }>;
    expect(calls).toHaveLength(0);
    expect(messages[0]!.error).toMatch(/read_file.*cannot reach it/s);
  });

  it("leaves out the tools the host grants every call, for a binary that cannot be served them", async () => {
    const { spawn, calls } = fakeSpawn();
    const tool: InjectedTool = { description: "show", inputSchema: { type: "object" }, run: async () => null };
    const messages = await collect(createGenericCliQuery(spec(), { spawn, alwaysGranted: ["show_artifact"] })({ prompt: "go", mcpTools: { show_artifact: tool }, allowedTools: ["show_artifact"] }));
    expect(calls).toHaveLength(1);
    expect(messages).toEqual(ok);
  });

  it("refuses a deny-list and a permission mode by the same rule", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = (await collect(createGenericCliQuery(spec(), { spawn })({ prompt: "go", disallowedTools: ["Bash"], permissionMode: "plan" }))) as Array<{ error?: string }>;
    expect(calls).toHaveLength(0);
    expect(messages[0]!.error).toMatch(/deny-list.*'plan' permission mode/s);
  });



  it("refuses `toolChoice: \"none\"` unless the registration turns the binary's tools off", async () => {
    expect(genericCliRefusal(spec(), { prompt: "go", toolChoice: "none" })).toMatch(/toolChoice/);
    expect(genericCliRefusal(spec({ toolsOff: true }), { prompt: "go", toolChoice: "none" })).toBeUndefined();
  });
});

/** A validator that knows `required` and property `type` — enough to reject a near miss. */
const tinyValidator: SyncOutputValidator = {
  validateValue: (schema, value) => {
    const s = schema as { required?: string[]; properties?: Record<string, { type?: string }> };
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, errors: "must be an object" };
    const missing = (s.required ?? []).filter((k) => !(k in value));
    if (missing.length > 0) return { ok: false, errors: `missing [${missing.join(", ")}]` };
    for (const [k, p] of Object.entries(s.properties ?? {})) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined && p.type !== undefined && typeof v !== p.type) return { ok: false, errors: `${k} must be ${p.type}` };
    }
    return { ok: true };
  },
};
const verdictSchema = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } };

/** A spawn that answers each launch with the next scripted stdout. */
function scriptedSpawn(answers: string[]): { spawn: SpawnProcess; calls: Call[] } {
  let n = 0;
  const calls: Call[] = [];
  const spawn: SpawnProcess = (argv, opts) => {
    const { spawn: one } = fakeSpawn({ stdout: answers[Math.min(n++, answers.length - 1)]! });
    calls.push({ argv: [...argv], opts });
    return one(argv, opts);
  };
  return { spawn, calls };
}

describe("extractJson", () => {
  it("reads a bare JSON answer", () => {
    expect(extractJson(' {"a": 1} ')).toEqual({ a: 1 });
    expect(extractJson("42")).toBe(42);
  });

  it("strips a code fence, with or without a language tag", () => {
    expect(extractJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(extractJson('```\n[1, 2]\n```')).toEqual([1, 2]);
  });

  it("strips prose around a fenced answer, preferring the last fence", () => {
    expect(extractJson('An example:\n```json\n{"a": 0}\n```\nThe answer:\n```json\n{"a": 2}\n```\nDone.')).toEqual({ a: 2 });
  });

  it("strips leading and trailing prose around an unfenced object", () => {
    expect(extractJson('Here is the result: {"verdict": "ok", "n": [1]} - hope that helps')).toEqual({ verdict: "ok", n: [1] });
  });

  it("finds nothing in prose", () => {
    expect(extractJson("I could not decide.")).toBeUndefined();
    expect(extractJson("")).toBeUndefined();
  });
});

describe("readStructured", () => {
  it("passes a value the validator accepts", () => {
    expect(readStructured('{"verdict":"ok"}', verdictSchema, tinyValidator)).toEqual({ value: { verdict: "ok" } });
  });

  it("names the validator's errors for a value it rejects", () => {
    expect(readStructured('{"verdict": 3}', verdictSchema, tinyValidator)).toEqual({ error: "the JSON does not match the schema: verdict must be string" });
  });

  it("treats a validator that throws as a rejection", () => {
    const throwing: SyncOutputValidator = { validateValue: () => { throw new Error("boom"); } };
    expect(readStructured("{}", verdictSchema, throwing)).toEqual({ error: "the JSON could not be validated: boom" });
  });

  it("checks only the parse without a validator", () => {
    expect(readStructured('{"other": 1}', verdictSchema, undefined)).toEqual({ value: { other: 1 } });
    expect("error" in readStructured("nope", verdictSchema, undefined)).toBe(true);
  });
});

describe("an output schema, carried in the prompt", () => {
  it("puts the schema in the prompt and returns the validated value on `structured`", async () => {
    const { spawn, calls } = scriptedSpawn(['Sure:\n```json\n{"verdict": "ship"}\n```']);
    const messages = await collect(createGenericCliQuery(spec({ args: ["-p", "{prompt}"] }), { spawn })({ prompt: "judge it", schema: verdictSchema, validator: tinyValidator }));
    expect(calls).toHaveLength(1);
    const prompt = calls[0]!.argv[2]!;
    expect(prompt.startsWith("judge it")).toBe(true);
    expect(prompt).toMatch(/ONLY a single JSON value/);
    expect(prompt).toContain('"required": [\n    "verdict"\n  ]');
    expect(messages).toEqual([{ type: "result", result: { text: 'Sure:\n```json\n{"verdict": "ship"}\n```', structured: { verdict: "ship" } } }]);
  });

  it("carries the schema on stdin too, for a binary read that way", async () => {
    const { spawn, calls } = scriptedSpawn(['{"verdict":"ok"}']);
    await collect(createGenericCliQuery(spec({ args: ["-"], prompt: "stdin" }), { spawn })({ prompt: "judge", schema: verdictSchema }));
    expect(calls[0]!.opts.stdin).toMatch(/^judge[\s\S]*JSON Schema:/);
  });

  it("asks once more, naming the errors, and returns the repaired value", async () => {
    const { spawn, calls } = scriptedSpawn(['{"verdict": 7}', '{"verdict": "seven"}']);
    const messages = (await collect(createGenericCliQuery(spec({ args: ["-p", "{prompt}"] }), { spawn })({ prompt: "judge", schema: verdictSchema, validator: tinyValidator }))) as Array<{
      result?: { structured?: unknown };
    }>;
    expect(calls).toHaveLength(2);
    expect(calls[1]!.argv[2]).toMatch(/previous answer was rejected: the JSON does not match the schema: verdict must be string/);
    expect(calls[1]!.argv[2]).toContain('{"verdict": 7}');
    expect(messages[0]!.result!.structured).toEqual({ verdict: "seven" });
  });

  it("REFUSES with the reason when the answer still fails, never returning prose", async () => {
    const { spawn, calls } = scriptedSpawn(["I think it is fine.", "Still fine, honestly."]);
    const messages = (await collect(createGenericCliQuery(spec({ name: "gemini-cli", args: ["-p", "{prompt}"] }), { spawn })({ prompt: "judge", schema: verdictSchema, validator: tinyValidator }))) as Array<{
      type: string;
      error?: string;
    }>;
    expect(calls).toHaveLength(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.type).toBe("other");
    expect(messages[0]!.error).toMatch(/gemini-cli has no output-schema channel.*\(after 1 retry\).*not JSON/s);
  });

  it("refuses at the first bad answer with `schemaRepairs: 0`", async () => {
    const { spawn, calls } = scriptedSpawn(['{"verdict": 1}']);
    const messages = (await collect(createGenericCliQuery(spec(), { spawn, schemaRepairs: 0 })({ prompt: "judge", schema: verdictSchema, validator: tinyValidator }))) as Array<{ error?: string }>;
    expect(calls).toHaveLength(1);
    expect(messages[0]!.error).toMatch(/could not be used: the JSON does not match the schema: verdict must be string/);
  });

  it("does not retry a run that failed outright", async () => {
    const { spawn, calls } = fakeSpawn({ code: 2, stderr: "bad flag" });
    const messages = (await collect(createGenericCliQuery(spec(), { spawn })({ prompt: "judge", schema: verdictSchema }))) as Array<{ error?: string }>;
    expect(calls).toHaveLength(1);
    expect(messages[0]!.error).toBe("'opencode' exited 2: bad flag");
  });
});

describe("a model", () => {
  it("is REFUSED where the registration has nowhere to put it, rather than running the binary's default", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = (await collect(createGenericCliQuery({ name: "mycli", command: "mycli" }, { spawn })({ prompt: "go", model: "big" }))) as Array<{ error?: string }>;
    expect(calls).toHaveLength(0);
    expect(messages[0]!.error).toMatch(/no \{model\} placeholder/);
  });

  it("is substituted into an inline placeholder", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery({ command: "mycli", args: ["-m", "{model}", "--json"] }, { spawn })({ prompt: "go", model: "big" }));
    expect(calls[0]!.argv).toEqual(["mycli", "-m", "big", "--json", "--", "go"]);
  });

  it("drops an inline placeholder and its flag when none is asked for", () => {
    expect(genericCliArgs({ command: "mycli", args: ["-m", "{model}", "--json"] }, undefined)).toEqual(["--json"]);
  });

  it("goes through `modelArgs` only when one is asked for", async () => {
    const { spawn, calls } = fakeSpawn();
    const query = createGenericCliQuery({ command: "gemini", args: ["-p", "{prompt}"], modelArgs: ["-m", "{model}"] }, { spawn });
    await collect(query({ prompt: "go", model: "gemini-3-pro" }));
    await collect(query({ prompt: "go" }));
    expect(calls.map((c) => c.argv)).toEqual([
      ["gemini", "-p", "go", "-m", "gemini-3-pro"],
      ["gemini", "-p", "go"],
    ]);
  });
});

describe("a generic CLI's key", () => {
  const store = (keys: Record<string, string>) => (name: string) => keys[name];

  it("is handed to the binary under its own name, over the inherited environment", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = await collect(createGenericCliQuery(spec({ command: "gemini", credential: "GEMINI_API_KEY" }), { spawn, secret: store({ GEMINI_API_KEY: "k-123" }), baseEnv: { PATH: "/bin" } })({ prompt: "go" }));
    expect(calls[0]!.opts.env).toEqual({ PATH: "/bin", GEMINI_API_KEY: "k-123" });
    expect(messages).toEqual(ok);
  });

  it("is looked up as each run starts, so a key stored after the route was built is found", async () => {
    const { spawn, calls } = fakeSpawn();
    const keys: Record<string, string> = {};
    const query = createGenericCliQuery(spec({ command: "muse", credential: "META_API_KEY" }), { spawn, secret: store(keys), baseEnv: {} });
    expect(await collect(query({ prompt: "go" }))).toMatchObject([{ type: "other" }]);
    keys["META_API_KEY"] = "m-456";
    await collect(query({ prompt: "go" }));
    expect(calls.map((call) => call.opts.env)).toEqual([{ META_API_KEY: "m-456" }]);
  });

  it("refuses the run when the key it names is nowhere — rather than letting the binary bill some other sign-in", async () => {
    const { spawn, calls } = fakeSpawn();
    const messages = (await collect(createGenericCliQuery(spec({ command: "gemini", credential: "GEMINI_API_KEY" }), { spawn, secret: store({}) })({ prompt: "go" }))) as Array<{ error?: string }>;
    expect(messages[0]!.error).toMatch(/'gemini' is set to use the key 'GEMINI_API_KEY', but no value was found/);
    expect(calls).toEqual([]);
  });

  it("runs a binary that signs itself in on that sign-in when no key is kept, and on the key when one is", async () => {
    const { spawn, calls } = fakeSpawn();
    const keys: Record<string, string> = {};
    const query = createGenericCliQuery(spec({ command: "grok", credential: "XAI_API_KEY", credentialOptional: true }), { spawn, secret: store(keys), baseEnv: {} });
    expect(await collect(query({ prompt: "go" }))).toEqual(ok);
    keys["XAI_API_KEY"] = "xai-1";
    await collect(query({ prompt: "go" }));
    expect(calls.map((call) => call.opts.env)).toEqual([undefined, { XAI_API_KEY: "xai-1" }]);
  });

  it("starts a binary in an empty folder of its own when its registration asks, whatever the call's working directory", async () => {
    const stood: Array<{ cwd: string | undefined; holds: string[] }> = [];
    const { spawn } = fakeSpawn();
    const watched: SpawnProcess = (argv, opts) => {
      stood.push({ cwd: opts.cwd, holds: opts.cwd !== undefined && existsSync(opts.cwd) ? readdirSync(opts.cwd) : ["(no such folder)"] });
      return spawn(argv, opts);
    };
    await collect(createGenericCliQuery(spec({ cwd: "own" }), { spawn: watched })({ prompt: "go", cwd: process.cwd() }));
    await collect(createGenericCliQuery(spec({}), { spawn: watched })({ prompt: "go", cwd: process.cwd() }));
    expect(stood[0]!.cwd).not.toBe(process.cwd());
    expect(stood[0]!.holds).toEqual([]);
    expect(existsSync(stood[0]!.cwd!)).toBe(false);
    expect(stood[1]!.cwd).toBe(process.cwd());
  });

  it("gives way to a variable the registration states itself", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery(spec({ credential: "OPENAI_API_KEY", env: { OPENAI_API_KEY: "from-config", OPENCODE_DEBUG: "1" } }), { spawn, secret: store({ OPENAI_API_KEY: "stored" }), baseEnv: {} })({ prompt: "go" }));
    expect(calls[0]!.opts.env).toEqual({ OPENAI_API_KEY: "from-config", OPENCODE_DEBUG: "1" });
  });

  it("is left to the inherited environment when nothing looks keys up", async () => {
    const { spawn, calls } = fakeSpawn();
    await collect(createGenericCliQuery(spec({ credential: "GEMINI_API_KEY" }), { spawn })({ prompt: "go" }));
    expect(calls[0]!.opts.env).toBeUndefined();
  });

  it("passes the added variables through the host's `prepareEnv` (a WSL host lists them in WSLENV)", async () => {
    const { spawn, calls } = fakeSpawn();
    const prepareEnv = (added: Record<string, string>) => ({ ...added, WSLENV: Object.keys(added).map((n) => `${n}/u`).join(":") });
    await collect(createGenericCliQuery(spec({ credential: "GEMINI_API_KEY" }), { spawn, secret: store({ GEMINI_API_KEY: "k" }), prepareEnv, baseEnv: {} })({ prompt: "go" }));
    expect(calls[0]!.opts.env).toEqual({ GEMINI_API_KEY: "k", WSLENV: "GEMINI_API_KEY/u" });
  });
});

describe("a settings file", () => {
  it("is written for the run, named through {settingsFile}, private, and removed after", async () => {
    let seen: unknown;
    let mode = 0;
    const { spawn, calls } = fakeSpawn({}, (call) => {
      const path = call.opts.env?.["GEMINI_CLI_SYSTEM_SETTINGS_PATH"];
      if (path !== undefined) {
        seen = JSON.parse(readFileSync(path, "utf8"));
        mode = statSync(path).mode & 0o777;
      }
    });
    const settingsSpec = spec({ command: "gemini", env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: "{settingsFile}" }, settings: { name: "settings.json", content: { tools: { core: ["none"] } } } });
    await collect(createGenericCliQuery(settingsSpec, { spawn, baseEnv: {} })({ prompt: "go" }));
    const path = calls[0]!.opts.env!["GEMINI_CLI_SYSTEM_SETTINGS_PATH"]!;
    expect(path).toMatch(/settings\.json$/);
    expect(seen).toEqual({ tools: { core: ["none"] } });
    if (process.platform !== "win32") expect(mode).toBe(0o600);
    expect(existsSync(path)).toBe(false);
  });
});

/** A bridge that serves nothing, recording what it was asked to serve and whether it was closed. */
function fakeBridge(): { startBridge: StartMcpBridge; specs: McpBridgeSpec[]; closed: () => number } {
  const specs: McpBridgeSpec[] = [];
  let closed = 0;
  return {
    specs,
    closed: () => closed,
    startBridge: async (s) => {
      specs.push(s);
      return {
        url: "http://127.0.0.1:4321/secret-path/mcp",
        close: async () => {
          closed += 1;
        },
      };
    },
  };
}

const readTool: InjectedTool = { description: "read", inputSchema: { type: "object" }, run: async () => "read" };

/** opencode, pointed at the bridge by a config file it finds through a variable. */
const bridged = (extra: Partial<NonNullable<GenericCliSpec["mcp"]>> = {}): GenericCliSpec =>
  spec({
    args: ["run"],
    mcp: { env: { OPENCODE_CONFIG: "{mcpConfig}" }, config: { mcp: { dai: { type: "remote", url: "{mcpUrl}" } } }, configName: "opencode.json", builtinsOff: true, ...extra },
  });

describe("a generic CLI pointed at the tool bridge (`mcp`)", () => {
  it("declares what its registration earns", () => {
    expect(GENERIC_CLI_CAPS.policyEnforcement).toBe("none");
    expect(GENERIC_CLI_CAPS.interactive).toBe(false);
    expect(genericCliCapsOf(spec())).toBe(GENERIC_CLI_CAPS);
    expect(genericCliCapsOf(bridged())).toBe(GENERIC_BRIDGED_CAPS);
    expect(GENERIC_BRIDGED_CAPS.policyEnforcement).toBe("config");
  });

  it("serves the call's tools there and tells the binary where, through the file it writes and the variable naming it", async () => {
    let seenConfig: unknown;
    const { spawn, calls } = fakeSpawn({}, (call) => {
      const path = call.opts.env?.["OPENCODE_CONFIG"];
      if (path !== undefined) seenConfig = JSON.parse(readFileSync(path, "utf8"));
    });
    const { startBridge, specs, closed } = fakeBridge();
    const messages = await collect(createGenericCliQuery(bridged(), { spawn, startBridge, baseEnv: {} })({ prompt: "fix it", mcpTools: { read_file: readTool }, allowedTools: ["read_file"] }));
    expect(messages).toEqual(ok);
    expect(Object.keys(specs[0]!.tools ?? {})).toEqual(["read_file"]);
    expect(calls[0]!.argv).toEqual(["opencode", "run", "--", "fix it"]);
    const path = calls[0]!.opts.env!["OPENCODE_CONFIG"]!;
    expect(path).toMatch(/opencode\.json$/);
    expect(seenConfig).toEqual({ mcp: { dai: { type: "remote", url: "http://127.0.0.1:4321/secret-path/mcp" } } });
    expect(existsSync(path)).toBe(false);
    expect(closed()).toBe(1);
  });

  it("fills `{mcpUrl}` inside an argument, before an appended prompt and after a placed one", async () => {
    const { startBridge } = fakeBridge();
    const appended = fakeSpawn();
    await collect(createGenericCliQuery(spec({ args: ["exec"], mcp: { args: ["-c", 'mcp_servers.dai={url="{mcpUrl}"}'] } }), { spawn: appended.spawn, startBridge })({ prompt: "go", mcpTools: { read_file: readTool } }));
    expect(appended.calls[0]!.argv).toEqual(["opencode", "exec", "-c", 'mcp_servers.dai={url="http://127.0.0.1:4321/secret-path/mcp"}', "--", "go"]);
    const placed = fakeSpawn();
    await collect(createGenericCliQuery(spec({ args: ["-p", "{prompt}"], mcp: { args: ["--mcp", "{mcpUrl}"] } }), { spawn: placed.spawn, startBridge })({ prompt: "go", mcpTools: { read_file: readTool } }));
    expect(placed.calls[0]!.argv).toEqual(["opencode", "-p", "go", "--mcp", "http://127.0.0.1:4321/secret-path/mcp"]);
  });

  it("with its own tools off, is started that way even when there is nothing to serve", async () => {
    const { spawn, calls } = fakeSpawn();
    const { startBridge, specs } = fakeBridge();
    await collect(createGenericCliQuery(bridged(), { spawn, startBridge, baseEnv: {} })({ prompt: "go" }));
    expect(specs).toHaveLength(1);
    expect(calls[0]!.opts.env!["OPENCODE_CONFIG"]).toMatch(/opencode\.json$/);
  });

  it("with its own tools kept, stands no bridge up when there is nothing to serve, and runs as it always did", async () => {
    const { spawn, calls } = fakeSpawn();
    const { startBridge, specs } = fakeBridge();
    await collect(createGenericCliQuery(bridged({ builtinsOff: false }), { spawn, startBridge })({ prompt: "go" }));
    expect(specs).toHaveLength(0);
    expect(calls[0]!.opts.env).toBeUndefined();
  });

  it("does not run the binary when the bridge cannot start", async () => {
    const { spawn, calls } = fakeSpawn();
    const startBridge: StartMcpBridge = async () => {
      throw new Error("no sdk");
    };
    const messages = (await collect(createGenericCliQuery(bridged(), { spawn, startBridge })({ prompt: "go", mcpTools: { read_file: readTool } }))) as Array<{ error?: string }>;
    expect(calls).toHaveLength(0);
    expect(messages[0]!.error).toMatch(/tool bridge could not start: no sdk/);
  });

  it("with its own tools off, honours a deny-list by their absence and a plan mode by the gate", () => {
    expect(genericCliRefusal(bridged(), { prompt: "go", disallowedTools: ["Bash"], permissionMode: "plan" })).toBeUndefined();
    expect(genericCliRefusal(bridged({ builtinsOff: false }), { prompt: "go", disallowedTools: ["Bash"] })).toMatch(/keeps its own/);
  });
});