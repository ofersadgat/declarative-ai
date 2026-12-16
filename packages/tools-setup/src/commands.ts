/**
 * Running a program where a tool is looked for and installed — this machine, or a guest the host
 * reaches through a command (a WSL distro, a container). The host hands one in, so the process layer —
 * how a child is spawned, killed, recorded, and where — stays the host's.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { win32 } from "node:path";

export interface CommandOptions {
  cwd?: string;
  /** Laid over the environment. */
  env?: Record<string, string>;
  stdin?: string;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  /** Output as it comes. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface CommandResult {
  /** The exit code; null when it was ended by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
  aborted?: boolean;
  timedOut?: boolean;
}

/**
 * Runs `command` with `args` on the machine itself — not inside a workspace's container — and answers
 * when it ends. A program that cannot be started throws.
 */
export interface CommandRunner {
  run(command: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult>;
}

const WINDOWS = process.platform === "win32";

/**
 * One argument as `cmd.exe` reads it: bare when it is safe, else in double quotes, quotes doubled —
 * `=` and `,` among them, which a batch file's `%1` splits on.
 */
export function cmdQuote(arg: string): string {
  return /^[\w\-.:\\/@+]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/**
 * How a command line is started: the program itself, or — on Windows, for anything but an `.exe` or
 * `.com` — `cmd.exe /d /s /c "…"`, each argument quoted for it. A batch file (`npm.cmd`, an
 * npm-installed `claude.cmd`) is run only by `cmd.exe`, and Node refuses to start one directly.
 */
export function spawnLine(command: string, args: readonly string[], windows = WINDOWS, comSpec: string | undefined = process.env["ComSpec"]): { file: string; args: string[]; verbatim: boolean } {
  if (!windows || /\.(exe|com)$/i.test(command)) return { file: command, args: [...args], verbatim: false };
  return { file: comSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${[command, ...args].map(cmdQuote).join(" ")}"`], verbatim: true };
}

/**
 * Where a bare command is on Windows, the way `cmd.exe` would find it (each PATH folder, each PATHEXT):
 * undefined when it is nowhere, so a missing program is a spawn's ENOENT, as everywhere else, rather than
 * `cmd.exe`'s "is not recognized". A command with a folder in it is taken as it is.
 */
export function windowsCommand(command: string, env: Readonly<Record<string, string | undefined>> = process.env, exists: (path: string) => boolean = isFile): string | undefined {
  if (/[\\/]/.test(command)) return command;
  const exts = (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const named = exts.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()));
  for (const dir of (env["PATH"] ?? env["Path"] ?? "").split(";").filter(Boolean)) {
    for (const name of named ? [command] : exts.map((ext) => command + ext.toLowerCase())) {
      // win32.join, so the path is a Windows one wherever this runs (CI tests it on Linux).
      const path = win32.join(dir, name);
      if (exists(path)) return path;
    }
  }
  return undefined;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    // Unreadable: not one to run.
    return false;
  }
}

/** The error a spawn of a program that is not there throws, as Node's own. */
function notFound(command: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT", errno: -4058, syscall: `spawn ${command}`, path: command });
}

/** Ends a child and everything it started: on Windows its whole tree, since ending `cmd.exe` alone would leave an installer going. */
function end(pid: number | undefined, kill: () => void): void {
  if (WINDOWS && pid !== undefined) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else kill();
}

/**
 * A {@link CommandRunner} over Node's `child_process`, for a host that has no process layer of its own
 * (and for tests). No shell on macOS and Linux: `command` is the program itself. On Windows a bare
 * command is looked up as `cmd.exe` would (PATH × PATHEXT) — a missing one throws ENOENT, as elsewhere —
 * and anything but an `.exe` (`npm.cmd`, `claude.cmd`) is run through `cmd.exe`, its arguments quoted
 * for it; a run given up on (timed out, aborted) ends its whole process tree.
 */
export const nodeCommandRunner: CommandRunner = {
  run: (command, args, options = {}) =>
    new Promise((resolve, reject) => {
      const env = { ...process.env, ...(options.env ?? {}) };
      const found = WINDOWS ? windowsCommand(command, env) : command;
      if (found === undefined) return reject(notFound(command));
      const line = spawnLine(found, args);
      const child = spawn(line.file, line.args, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: line.verbatim,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      const stop = (): void => end(child.pid, () => child.kill());
      const timer = options.timeoutMs !== undefined ? setTimeout(() => ((timedOut = true), stop()), options.timeoutMs) : undefined;
      const onAbort = (): void => {
        aborted = true;
        stop();
      };
      if (options.abortSignal?.aborted === true) onAbort();
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => ((stdout += chunk), options.onOutput?.("stdout", chunk)));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => ((stderr += chunk), options.onOutput?.("stderr", chunk)));
      child.on("error", (error) => {
        if (timer !== undefined) clearTimeout(timer);
        options.abortSignal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.on("close", (code) => {
        if (timer !== undefined) clearTimeout(timer);
        options.abortSignal?.removeEventListener("abort", onAbort);
        resolve({ code, stdout, stderr, ...(aborted ? { aborted } : {}), ...(timedOut ? { timedOut } : {}) });
      });
      // A program that exits without reading its input closes the pipe first; the write then fails
      // with EPIPE, which is not the program failing.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.stdin ?? "");
    }),
};
