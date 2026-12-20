/**
 * HOW ONE IS SERVED — the `llama-server` arguments a `local` route's `serve` block starts it with.
 *
 * Placement is left to llama.cpp: `--fit on` measures the free GPU and system memory at start and
 * chooses the layers to offload, the experts to keep on the CPU and (with no `-c`) the context, so no
 * guess made here about a model's size can be worse than the binary's own measurement. What this module
 * adds is the rest: the model, where it listens, the name it answers to, the chat template (`--jinja`,
 * which tool calls need), and flash attention.
 *
 * A build is not always new: one found on the machine may predate a flag. {@link engineFlags} reads
 * the binary's own `--help`, and {@link servingArgs} leaves out what it does not list, so an older
 * `llama-server` starts with fewer options rather than refusing an unknown one.
 */
import { createServer } from "node:net";
import { createLogger } from "@declarative-ai/log";
import { pathEnv } from "../localServer.js";
import { nodeEngineRunner } from "./hardware.js";
import type { EngineRunner } from "./types.js";

export { pathEnv };

const log = createLogger("engine.providers.engines.serve");

export interface ServingOptions {
  port: number;
  /** Where it listens. Default `127.0.0.1`: a local route is this machine's, not the network's. */
  host?: string;
  /** The context, in tokens. Absent: `--fit` chooses the largest that fits beside the weights. */
  contextSize?: number;
  /** The options this binary lists (from {@link engineFlags}); absent, every option is assumed. */
  flags?: ReadonlySet<string>;
}

/**
 * The arguments to serve `model` with:
 * `-m <path> --host 127.0.0.1 --port <port> --alias <alias> --jinja --fit on --flash-attn on`, then
 * `--mmproj <file>` for a vision projector and `-c <n>` when a context is asked for.
 *
 * Given `flags`, an option the binary does not list is left out; `-m`, `--host` and `--port` are always
 * kept, since a server without them is no use to the route. `--flash-attn on` goes with `--fit`: builds
 * before flash attention took a value read `--flash-attn` as a switch and `on` as a stray argument,
 * and every build with `--fit` is newer than that change, while a build without it already chooses
 * flash attention itself (or predates it).
 */
export function servingArgs(model: { path: string; mmproj?: string; alias: string }, options: ServingOptions): string[] {
  const flags = options.flags;
  const has = (...names: string[]): boolean => flags === undefined || names.some((n) => flags.has(n));
  const args = ["-m", model.path, "--host", options.host ?? "127.0.0.1", "--port", String(options.port)];
  if (has("--alias", "-a")) args.push("--alias", model.alias);
  if (has("--jinja")) args.push("--jinja");
  const fit = has("--fit", "-fit");
  if (fit) args.push("--fit", "on");
  if (fit && has("--flash-attn", "-fa")) args.push("--flash-attn", "on");
  if (model.mmproj !== undefined && has("--mmproj", "-mm")) args.push("--mmproj", model.mmproj);
  if (options.contextSize !== undefined && has("-c", "--ctx-size")) args.push("-c", String(options.contextSize));
  return args;
}

/** The option tokens on one `--help` line: `-fit,  --fit [on|off]` → `-fit`, `--fit`. Only the line's
 *  option column is read (what comes before the description), so an option a description mentions is
 *  not taken for one the binary has. */
function optionsOnLine(line: string): string[] {
  if (!/^-/.test(line)) return [];
  // Columns are separated by two or more spaces; a comma ends a name that another name follows.
  const columns = line.trimEnd().split(/\s{2,}/);
  let head = columns[0] ?? "";
  for (let i = 1; i < columns.length && /,$/.test(head); i++) head += ` ${columns[i] ?? ""}`;
  const tokens: string[] = [];
  for (const m of head.matchAll(/(?:^|[\s,])(--?[A-Za-z0-9][\w-]*)/g)) if (m[1] !== undefined) tokens.push(m[1]);
  return tokens;
}

/**
 * Every option `<server> --help` lists, long and short (`--fit`, `-fit`, `--n-cpu-moe`, `-ncmoe`),
 * for {@link servingArgs} to check against. `pathDirs` go ahead of the PATH, as they will when it
 * serves: a build that cannot find its libraries may not print its help either. A binary that cannot
 * be started rejects; one that prints nothing gives an empty set.
 */
export async function engineFlags(server: string, options: { run?: EngineRunner; pathDirs?: string[] } = {}): Promise<Set<string>> {
  const run = options.run ?? nodeEngineRunner;
  const env = options.pathDirs !== undefined && options.pathDirs.length > 0 ? pathEnv(options.pathDirs) : undefined;
  const out = await run(server, ["--help"], { timeoutMs: 15_000, ...(env !== undefined ? { env } : {}) });
  const flags = new Set<string>();
  for (const line of `${out.stdout}\n${out.stderr}`.split(/\r?\n/)) for (const token of optionsOnLine(line)) flags.add(token);
  if (flags.size === 0) log.warn("llama-server listed no options", { server, code: out.code });
  return flags;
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
  serve: { command: string; args: string[]; readyTimeoutMs: number; path?: string[] };
}

/** Twenty minutes: a 200 GB model memory-mapped from disk can take minutes to answer the first time,
 *  and a route that gave up first would kill a server that was about to be ready. */
const READY_TIMEOUT_MS = 20 * 60_000;

/**
 * The `local` route's `baseURL` and `serve` block for one engine serving one model. The URL is always
 * the loopback address, even for a server listening on every interface, since it is this machine that
 * calls it; `path` carries the engine's `pathDirs` (the CUDA runtime a build does not bundle).
 */
export function localRouteFor(
  engine: { path: string; pathDirs?: string[] },
  model: { path: string; mmproj?: string; alias: string },
  options: ServingOptions,
): LocalRouteServe {
  const host = options.host === undefined || options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const serve: LocalRouteServe["serve"] = { command: engine.path, args: servingArgs(model, options), readyTimeoutMs: READY_TIMEOUT_MS };
  if (engine.pathDirs !== undefined && engine.pathDirs.length > 0) serve.path = [...engine.pathDirs];
  return { baseURL: `http://${urlHost}:${options.port}/v1`, serve };
}
