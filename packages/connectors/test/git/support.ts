/**
 * What the connector tests stand on in place of a host: connections as a host would configure them,
 * a secret store over a plain map, the marker the recorded comments carry, and a command line that
 * answers from a script.
 *
 * The fixtures were recorded by JaiRA, the connector's first host, so the comment marker and the
 * GitHub App here are JaiRA's: a host's words for "its own" and its app, injected as any host's are.
 */
import type { CliRun, CredentialLookup, ForgeConnection, ForgeConnections } from "../../src/git/index.js";

/** The two connections a host typically starts with, named for their provider. */
export const BUILTIN_FORGES: Record<string, ForgeConnection> = {
  gitlab: { provider: "gitlab", host: "gitlab.com", credential: "GITLAB_TOKEN" },
  github: { provider: "github", host: "github.com", credential: "GITHUB_TOKEN" },
};

/** The built-ins with `overrides` laid over them, field by field: what a host's settings layer does. */
export function connections(overrides: { forges?: Record<string, Partial<ForgeConnection>> } = {}): ForgeConnections {
  const forges: Record<string, ForgeConnection> = structuredClone(BUILTIN_FORGES);
  for (const [name, spec] of Object.entries(overrides.forges ?? {})) forges[name] = { ...(forges[name] ?? {}), ...spec } as ForgeConnection;
  return { forges };
}

/** A secret store over a map: every hit is from the `environment`. */
export function envSecrets(env: Record<string, string>): CredentialLookup<"environment"> {
  return {
    lookup: (name) => (env[name] !== undefined ? { source: "environment", value: env[name]! } : undefined),
  };
}

/** The recorded comments' marker: a body that ENDS with it is the host's own words. */
export const isOwn = (body: string): boolean => /<!--\s*jaira:comment\b([^>]*)-->\s*$/.test(body);

/** The recorded reply the host posted, signed - so it is the host's own (`own`) whoever's account posted it. */
export const SIGNED_FIX = "\u{1F916} claude-opus-5-5 \u00B7 via JaiRA\n\nFixed in the next push.\n\n<!-- jaira:comment model=claude-opus-5-5 task=t-review -->";

/** A comment signed the way the recorded ones are. */
export function signed(body: string, model = "claude-opus-5-5", task = "t-review"): string {
  return `\u{1F916} ${model} \u00B7 via JaiRA\n\n${body}\n\n<!-- jaira:comment model=${model} task=${task} -->`;
}

/** The GitHub App the built-in github.com connection signs in through, when it names no app of its own. */
export function hostGithubApp(connection: ForgeConnection): string | undefined {
  return connection.provider === "github" && connection.host === "github.com" && connection.oauthClientId === undefined ? "jairaapp" : undefined;
}

export interface Ran {
  command: string;
  args: readonly string[];
  options: Parameters<CliRun>[2];
}

/** What one endpoint answers: a status, headers and a body, as `--include` prints them. */
export type Answer = { status: number; headers?: Record<string, string>; body?: string | Uint8Array };

/** A command line signed in, answering by endpoint; or signed out (`out`), or not installed (`missing`). */
export function fakeCli(answers: Record<string, Record<string, Answer>>, state: Partial<Record<"gh" | "glab", "out" | "missing">> = {}): { run: CliRun; ran: Ran[] } {
  const ran: Ran[] = [];
  const run: CliRun = async (command, args, options) => {
    ran.push({ command, args, options });
    const done = (code: number, stdout: Uint8Array, stderr: string) => ({ code, stdout, stderr, timedOut: false });
    if (state[command as "gh" | "glab"] === "missing") throw new Error(`failed to run '${command}': spawn ${command} ENOENT`);
    if (state[command as "gh" | "glab"] === "out") {
      return command === "gh"
        ? done(4, new Uint8Array(), "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n")
        : done(1, new Uint8Array(), "glab: no token found for gitlab.com. Run `glab auth login` to authenticate.\n");
    }
    const endpoint = args[args.length - 1]!;
    const answer = answers[command]?.[endpoint] ?? { status: 404, body: '{"message":"Not Found"}' };
    const head = `HTTP/2.0 ${answer.status} X\n${Object.entries(answer.headers ?? {})
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("")}\r\n`;
    const body = typeof answer.body === "string" ? new TextEncoder().encode(answer.body) : (answer.body ?? new Uint8Array());
    const out = new Uint8Array([...new TextEncoder().encode(head), ...body]);
    return done(answer.status >= 200 && answer.status < 300 ? 0 : 1, out, answer.status >= 300 ? `${command}: HTTP ${answer.status}\n` : "");
  };
  return { run, ran };
}