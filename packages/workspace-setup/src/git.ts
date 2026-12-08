/**
 * Git, as a setup runs it: run on the machine through the host's {@link CommandRunner}, never
 * prompting (`GIT_TERMINAL_PROMPT=0`), with a failure said as git's own first line that gives a reason —
 * not its progress, and not the advice it closes with.
 */
import { mkdir, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "./commands.js";

/** What a long git command says as it goes, for the person watching. */
export type GitOutput = (text: string) => void;

export interface GitOptions {
  /** Runs git on the machine. */
  exec: CommandRunner;
  onOutput?: GitOutput;
  abortSignal?: AbortSignal;
  /** Laid over git's environment: a forge's credentials as `GIT_CONFIG_*`, never in a URL. */
  env?: Record<string, string>;
}

/** Something a workspace's files or git could not do, said for a person. */
export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly result?: CommandResult,
  ) {
    super(message);
  }
}

/** One git command; its result whatever it is. */
export async function runGit(args: string[], cwd: string | undefined, options: GitOptions, extra: Partial<CommandOptions> = {}): Promise<CommandResult> {
  const env = { GIT_TERMINAL_PROMPT: "0", ...(options.env ?? {}), ...(extra.env ?? {}) };
  return options.exec.run("git", args, {
    ...(cwd !== undefined ? { cwd } : {}),
    env,
    stdin: extra.stdin ?? "",
    ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
    ...(extra.onOutput !== undefined ? { onOutput: extra.onOutput } : {}),
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
  });
}

/** One git command that must succeed: its output, or a {@link WorkspaceError} saying why, as `what` failed. */
export async function runGitOk(args: string[], cwd: string | undefined, options: GitOptions, what: string, extra: Partial<CommandOptions> = {}): Promise<string> {
  const result = await runGit(args, cwd, options, extra);
  if (result.aborted === true) throw new WorkspaceError(`Stopped while ${what}.`, result);
  if (result.code !== 0) throw new WorkspaceError(`${what[0]!.toUpperCase()}${what.slice(1)} failed: ${gitReason(result.stderr || result.stdout) ?? `git exited ${String(result.code)}`}`, result);
  return result.stdout;
}

/** What git says beside the reason: the step it began, its progress, and the advice it closes with. */
const NOT_A_REASON = [/^Cloning into /, /^warning: /, /\d+%/, /^Please make sure you have the correct access rights$/, /^and the repository exists\.$/];

/**
 * Why git failed, in its own first line that says so. `Host key verification failed.` comes before
 * `fatal: Could not read from remote repository.` and the advice after it, and the advice's last line,
 * `and the repository exists.`, is no reason at all.
 */
export function gitReason(text: string): string | undefined {
  const lines = text
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.find((line) => !NOT_A_REASON.some((rx) => rx.test(line))) ?? lines.pop();
}

/** Lines git prints while it works (`Receiving objects: 45%`), passed on as they come. */
export function streamingTo(options: GitOptions): Partial<CommandOptions> {
  if (options.onOutput === undefined) return {};
  const say = options.onOutput;
  return { onOutput: (_stream, chunk) => say(chunk) };
}

export async function isEmptyOrMissing(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0;
  } catch {
    return true;
  }
}

/** `git clone` `url` into `dir` (which must be missing or empty), at `branch` when given. */
export async function cloneRepository(request: { url: string; dir: string; branch?: string }, options: GitOptions): Promise<void> {
  if (!(await isEmptyOrMissing(request.dir))) throw new WorkspaceError(`${request.dir} is already there and not empty.`);
  await mkdir(dirname(request.dir), { recursive: true });
  options.onOutput?.(`$ git clone ${request.branch !== undefined ? `--branch ${request.branch} ` : ""}${request.url} ${request.dir}\n`);
  await runGitOk(["clone", "--progress", ...(request.branch !== undefined ? ["--branch", request.branch] : []), request.url, request.dir], undefined, options, "cloning", streamingTo(options));
}

/** A gitignore-style pattern as a test on a path: one without a `/` matches a name at any depth. */
export function patternTest(pattern: string): (path: string) => boolean {
  const anchored = pattern.includes("/");
  const body = pattern.replace(/^\//, "").replace(/\/$/, "");
  let re = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "*") {
      if (body[i + 1] === "*") {
        re += ".*";
        i++;
        if (body[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const rx = new RegExp(`^${re}$`);
  return (path) => (anchored ? rx.test(path) : rx.test(path.split("/").pop()!));
}
