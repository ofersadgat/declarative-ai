/**
 * Running a program where a tool is looked for and installed — this machine, or a guest the host
 * reaches through a command (a WSL distro, a container). The host hands one in, so the process layer —
 * how a child is spawned, killed, recorded, and where — stays the host's.
 */
import { spawn } from "node:child_process";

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

/**
 * A {@link CommandRunner} over Node's `child_process`, for a host that has no process layer of its own
 * (and for tests). No shell: `command` is the program itself.
 */
export const nodeCommandRunner: CommandRunner = {
  run: (command, args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      const timer = options.timeoutMs !== undefined ? setTimeout(() => ((timedOut = true), child.kill()), options.timeoutMs) : undefined;
      const onAbort = (): void => {
        aborted = true;
        child.kill();
      };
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
