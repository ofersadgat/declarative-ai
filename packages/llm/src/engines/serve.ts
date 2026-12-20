/**
 * HOW ONE IS SERVED — the `llama-server` arguments a `local` route's `serve` block starts it with.
 *
 * Placement is left to llama.cpp unless the person chooses otherwise: `--fit on` measures the free GPU
 * and system memory at start and chooses the layers to offload, the experts to keep on the CPU and (with
 * no `-c`) the context, so no guess made here about a model's size can be worse than the binary's own
 * measurement. What this module adds is the rest: the model, where it listens, the name it answers to,
 * the chat template (`--jinja`, which tool calls need), flash attention, and whatever a `ServeProfile`
 * chooses (the context, the KV cache's type, manual placement, a drafter…).
 *
 * A build is not always new: one found on the machine may predate a flag. {@link engineCapabilities}
 * reads the binary's own `--help` (its options, and the values it lists for the ones that take a
 * choice), and {@link servingArgs} leaves out what it does not list, so an older `llama-server` starts
 * with fewer options rather than refusing an unknown one.
 */
import { createServer } from "node:net";
import { createLogger } from "@declarative-ai/log";
import { pathEnv } from "../localServer.js";
import { nodeEngineRunner } from "./hardware.js";
import type { EngineCapabilities, EngineRunner, ServeProfile } from "./types.js";

export { pathEnv };

const log = createLogger("engine.providers.engines.serve");

export interface ServingOptions {
  port: number;
  /** Where it listens. Default `127.0.0.1`: a local route is this machine's, not the network's. */
  host?: string;
  /** The context, in tokens. Absent: `--fit` chooses the largest that fits beside the weights. `profile.contextSize` wins. */
  contextSize?: number;
  /** The options this binary lists (from {@link engineFlags}); absent, every option is assumed. */
  flags?: ReadonlySet<string>;
  /** What this binary accepts, options and their values (from {@link engineCapabilities}). `flags`, when given, wins for the options. */
  capabilities?: EngineCapabilities;
  /** How the person chose to serve it. Absent or empty: the defaults (`--fit on`, flash attention on). */
  profile?: ServeProfile;
}

/** The model to serve: its first part, its vision projector, the name it answers to, its drafters. */
export interface ServedModel {
  path: string;
  mmproj?: string;
  alias: string;
  /** Drafters in its snapshot (`CachedGguf.drafters`): offered, never used unless `profile.draft` names one. */
  drafters?: string[];
}

/** KV cache types that need no flash attention for V (a quantised V cache does). */
const UNQUANTISED_KV = new Set(["f16", "bf16", "f32"]);

/**
 * The `--spec-type` a drafter is for, from its file name: `dspark-…` → `draft-dspark`, `mtp-…` →
 * `draft-mtp`, anything else a plain draft model (`draft-simple`).
 */
export function draftTypeOf(drafterPath: string): string {
  const name = (drafterPath.split(/[\\/]/).pop() ?? drafterPath).toLowerCase();
  if (name.startsWith("dspark-")) return "draft-dspark";
  if (name.startsWith("mtp-")) return "draft-mtp";
  return "draft-simple";
}

/**
 * The arguments to serve `model` with:
 * `-m <path> --host 127.0.0.1 --port <port> --alias <alias> --jinja --fit on --flash-attn on`, then
 * `--mmproj <file>` for a vision projector and `-c <n>` when a context is asked for, then what the
 * `profile` chooses (see {@link ServeProfile}): the KV cache's type, the load mode, slots, threads,
 * batch sizes, a drafter, and its extra arguments last.
 *
 * Given `flags` (or `capabilities`), an option the binary does not list is left out, and a value it
 * does not list for an option that takes a choice (`--cache-type-k`, `--load-mode`, `--spec-type`,
 * `--flash-attn`) is left out too; `-m`, `--host` and `--port` are always kept, since a server without
 * them is no use to the route. `--flash-attn on` goes with `--fit`: builds before flash attention took a
 * value read `--flash-attn` as a switch and `on` as a stray argument, and every build with `--fit` is
 * newer than that change, while a build without it already chooses flash attention itself (or predates
 * it). A build without `--load-mode` is given its older switches (`--mlock`, `--no-mmap`).
 */
export function servingArgs(model: ServedModel, options: ServingOptions): string[] {
  const flags = options.flags ?? (options.capabilities !== undefined ? new Set(options.capabilities.flags) : undefined);
  const values = options.capabilities?.values ?? {};
  const profile = options.profile ?? {};
  const has = (...names: string[]): boolean => flags === undefined || names.some((n) => flags.has(n));
  /** Whether the binary takes `value` for `option`: yes when it lists no values for it. */
  const takes = (option: string, value: string): boolean => {
    const listed = values[option];
    if (listed === undefined || listed.length === 0) return true;
    const ok = listed.includes(value);
    if (!ok) log.warn("the engine does not list this value; leaving it out", { option, value, listed });
    return ok;
  };

  const args = ["-m", model.path, "--host", options.host ?? "127.0.0.1", "--port", String(options.port)];
  if (has("--alias", "-a")) args.push("--alias", model.alias);
  if (has("--jinja")) args.push("--jinja");

  const fit = has("--fit", "-fit");
  const placement = profile.placement ?? { mode: "fit" as const };
  if (placement.mode === "fit") {
    if (fit) {
      args.push("--fit", "on");
      if (placement.fitTargetMiB !== undefined && has("--fit-target", "-fitt")) args.push("--fit-target", String(Math.round(placement.fitTargetMiB)));
    }
  } else {
    if (fit) args.push("--fit", "off");
    if (placement.gpuLayers !== undefined && has("-ngl", "--gpu-layers", "--n-gpu-layers")) {
      // "all" is a word only builds about as new as --fit read; before, every layer was asked for with a number past any model's.
      const layers = placement.gpuLayers === "all" ? (fit ? "all" : "999") : String(placement.gpuLayers);
      args.push("-ngl", layers);
    }
    if (placement.cpuMoeLayers === "all") {
      if (has("--cpu-moe", "-cmoe")) args.push("--cpu-moe");
    } else if (placement.cpuMoeLayers !== undefined && has("--n-cpu-moe", "-ncmoe")) {
      args.push("--n-cpu-moe", String(placement.cpuMoeLayers));
    }
  }

  // Flash attention takes a value only in builds about as new as --fit (see above); with no list of its
  // values to go by, that is the test.
  const faTakesValue = values["--flash-attn"] !== undefined ? values["--flash-attn"].length > 0 : fit;
  const flashAttention = profile.flashAttention ?? (fit ? "on" : undefined);
  if (flashAttention !== undefined && faTakesValue && has("--flash-attn", "-fa") && takes("--flash-attn", flashAttention)) {
    args.push("--flash-attn", flashAttention);
  }

  if (model.mmproj !== undefined && profile.vision !== false && has("--mmproj", "-mm")) args.push("--mmproj", model.mmproj);
  const contextSize = profile.contextSize ?? options.contextSize;
  if (contextSize !== undefined && has("-c", "--ctx-size")) args.push("-c", String(contextSize));

  if (profile.kvCacheType !== undefined && has("-ctk", "--cache-type-k") && takes("--cache-type-k", profile.kvCacheType)) {
    args.push("-ctk", profile.kvCacheType);
    // A quantised V cache needs flash attention; with it off, only K is quantised.
    const vOk = UNQUANTISED_KV.has(profile.kvCacheType) || profile.flashAttention !== "off";
    if (vOk && has("-ctv", "--cache-type-v")) args.push("-ctv", profile.kvCacheType);
  }

  if (profile.loadMode !== undefined) {
    if (has("--load-mode", "-lm")) {
      if (takes("--load-mode", profile.loadMode)) args.push("--load-mode", profile.loadMode);
    } else if (profile.loadMode === "mlock" || profile.loadMode === "mmap+mlock") {
      // Older builds: memory-mapped is their default, and --mlock keeps it in memory.
      if (has("--mlock")) args.push("--mlock");
    } else if (profile.loadMode === "none") {
      if (has("--no-mmap")) args.push("--no-mmap");
    } else if (profile.loadMode !== "mmap" && profile.loadMode !== "auto") {
      log.warn("this engine has no --load-mode; leaving the load mode out", { loadMode: profile.loadMode });
    }
  }

  if (profile.parallel !== undefined && has("-np", "--parallel")) args.push("-np", String(profile.parallel));
  if (profile.threads !== undefined && has("-t", "--threads")) args.push("-t", String(profile.threads));
  if (profile.batchSize !== undefined && has("-b", "--batch-size")) args.push("-b", String(profile.batchSize));
  if (profile.ubatchSize !== undefined && has("-ub", "--ubatch-size")) args.push("-ub", String(profile.ubatchSize));

  const draft = profile.draft;
  if (draft !== undefined && draft.model.length > 0 && has("-md", "--model-draft", "--spec-draft-model")) {
    args.push("-md", draft.model);
    const type = draft.type ?? draftTypeOf(draft.model);
    if (has("--spec-type") && takes("--spec-type", type)) args.push("--spec-type", type);
    if (draft.maxTokens !== undefined) {
      if (has("--spec-draft-n-max")) args.push("--spec-draft-n-max", String(draft.maxTokens));
      else if (has("--draft-max", "--draft", "--draft-n")) args.push("--draft-max", String(draft.maxTokens));
    }
  }

  if (profile.extraArgs !== undefined) args.push(...profile.extraArgs);
  return args;
}

/** The options whose choices {@link engineCapabilities} reads, by their long name. */
const CHOICE_OPTIONS = ["--cache-type-k", "--load-mode", "--spec-type", "--flash-attn"] as const;

/**
 * The choices one option's help lists, from its option column and its description (the lines under it):
 * `[on|off|auto]` or `{a,b}` or a bare `a,b,c` list after the option's name; an `allowed values: a, b, …`
 * line; or a `- name: …` list, one per line.
 */
function choicesIn(option: string, head: string, text: string): string[] {
  // In the option column: the argument after the option's own name.
  const after = head.slice(head.indexOf(option) + option.length).trim().split(/\s+/)[0] ?? "";
  const bracketed = /^[[{<]([^\]}>]+)[\]}>]$/.exec(after);
  if (bracketed !== null) return bracketed[1]!.split(/[|,]/).map((v) => v.trim()).filter((v) => v.length > 0);
  if (/^[a-z0-9][\w+.-]*(?:,[a-z0-9][\w+.-]*)+$/.test(after)) return after.split(",");
  const allowed = /allowed values:\s*((?:[\w+.-]+\s*,\s*)*[\w+.-]+)/.exec(text);
  if (allowed !== null) return allowed[1]!.split(",").map((v) => v.trim());
  const listed = [...text.matchAll(/(?:^|\n)\s*-\s+([\w+.-]+):/g)].map((m) => m[1]!);
  return listed;
}

/**
 * What `<server> --help` says it accepts: every option, long and short (`--fit`, `-fit`, `--n-cpu-moe`,
 * `-ncmoe`), and the values it lists for `--cache-type-k`, `--load-mode`, `--spec-type` and
 * `--flash-attn` (an option it lists without values — `--flash-attn` as a switch, in older builds — has
 * an empty list; one it does not have, none). `pathDirs` go ahead of the PATH, as they will when it
 * serves: a build that cannot find its libraries may not print its help either. A binary that cannot be
 * started rejects; one that prints nothing gives no options.
 */
export async function engineCapabilities(server: string, options: { run?: EngineRunner; pathDirs?: string[] } = {}): Promise<EngineCapabilities> {
  const run = options.run ?? nodeEngineRunner;
  const env = options.pathDirs !== undefined && options.pathDirs.length > 0 ? pathEnv(options.pathDirs) : undefined;
  const out = await run(server, ["--help"], { timeoutMs: 15_000, ...(env !== undefined ? { env } : {}) });
  const capabilities = capabilitiesFromHelp(`${out.stdout}\n${out.stderr}`);
  if (capabilities.flags.length === 0) log.warn("llama-server listed no options", { server, code: out.code });
  return capabilities;
}

/** {@link engineCapabilities} from help text already read. */
export function capabilitiesFromHelp(help: string): EngineCapabilities {
  const flags = new Set<string>();
  const values: Record<string, string[]> = {};
  // One block per option line: its option column, and its description with the indented lines under it.
  const blocks: { tokens: string[]; head: string; text: string }[] = [];
  for (const line of help.split(/\r?\n/)) {
    const tokens = optionsOnLine(line);
    if (tokens.length > 0) {
      for (const token of tokens) flags.add(token);
      const { head, rest } = optionColumn(line);
      blocks.push({ tokens, head, text: rest });
    } else if (/^\s/.test(line) && blocks.length > 0) {
      blocks[blocks.length - 1]!.text += `\n${line}`;
    } else if (line.trim().length > 0) {
      blocks.push({ tokens: [], head: "", text: "" }); // a section heading ends the block before it
    }
  }
  for (const option of CHOICE_OPTIONS) {
    const block = blocks.find((b) => b.tokens.includes(option));
    if (block !== undefined) values[option] = choicesIn(option, block.head, block.text);
  }
  return { flags: [...flags], values };
}

/** A `--help` line's option column (what comes before the description) and the rest. Columns are
 *  separated by two or more spaces; a comma ends a name that another name follows. */
function optionColumn(line: string): { head: string; rest: string } {
  const columns = line.trimEnd().split(/\s{2,}/);
  let head = columns[0] ?? "";
  let i = 1;
  for (; i < columns.length && /,$/.test(head); i++) head += ` ${columns[i] ?? ""}`;
  return { head, rest: columns.slice(i).join("  ") };
}

/** The option tokens on one `--help` line: `-fit,  --fit [on|off]` → `-fit`, `--fit`. Only the line's
 *  option column is read (what comes before the description), so an option a description mentions is
 *  not taken for one the binary has. */
function optionsOnLine(line: string): string[] {
  if (!/^-/.test(line)) return [];
  const { head } = optionColumn(line);
  const tokens: string[] = [];
  for (const m of head.matchAll(/(?:^|[\s,])(--?[A-Za-z0-9][\w-]*)/g)) if (m[1] !== undefined) tokens.push(m[1]);
  return tokens;
}

/**
 * Every option `<server> --help` lists, long and short, for {@link servingArgs} to check against:
 * {@link engineCapabilities}' `flags` as a set.
 */
export async function engineFlags(server: string, options: { run?: EngineRunner; pathDirs?: string[] } = {}): Promise<Set<string>> {
  return new Set((await engineCapabilities(server, options)).flags);
}

/** A TCP port nothing is listening on now, by asking the OS for one. Another process could take it
 *  before the server binds it; the window is short and the route's readiness check reports it. */
export function freePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : undefined;
      server.close(() => (port === undefined ? reject(new Error("the OS gave no port")) : resolve(port)));
    });
  });
}

/** What a `local` route needs to start an engine on a model: its `baseURL` and its `serve` block. */
export interface LocalRouteServe {
  baseURL: string;
  /** `profile`: what the arguments were made from, kept beside them so the page shows what runs (the router ignores it). */
  serve: { command: string; args: string[]; readyTimeoutMs: number; path?: string[]; profile?: ServeProfile };
}

/** Twenty minutes: a 200 GB model memory-mapped from disk can take minutes to answer the first time,
 *  and a route that gave up first would kill a server that was about to be ready. */
const READY_TIMEOUT_MS = 20 * 60_000;

/** A profile with its unset fields dropped; undefined when nothing is set. */
export function cleanProfile(profile: ServeProfile | undefined): ServeProfile | undefined {
  if (profile === undefined) return undefined;
  const clean = JSON.parse(JSON.stringify(profile)) as ServeProfile;
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/**
 * The `local` route's `baseURL` and `serve` block for one engine serving one model. The URL is always
 * the loopback address, even for a server listening on every interface, since it is this machine that
 * calls it; `path` carries the engine's `pathDirs` (the CUDA runtime a build does not bundle); `profile`,
 * when anything in it is set, is the person's choices the arguments were made from.
 */
export function localRouteFor(engine: { path: string; pathDirs?: string[] }, model: ServedModel, options: ServingOptions): LocalRouteServe {
  const host = options.host === undefined || options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const serve: LocalRouteServe["serve"] = { command: engine.path, args: servingArgs(model, options), readyTimeoutMs: READY_TIMEOUT_MS };
  if (engine.pathDirs !== undefined && engine.pathDirs.length > 0) serve.path = [...engine.pathDirs];
  const profile = cleanProfile(options.profile);
  if (profile !== undefined) serve.profile = profile;
  return { baseURL: `http://${urlHost}:${options.port}/v1`, serve };
}
