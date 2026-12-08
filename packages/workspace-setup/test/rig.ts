/**
 * What the tests run the setup with: a real shell on this machine, and stand-ins that record what
 * they were asked — a shell that runs nothing, and programs (docker, the Dev Containers CLI) that
 * answer as a test says.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/commands.js";
import type { Place, SetupShell, ShellOutcome } from "../src/runner.js";

function lastLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop();
}

/** This machine's own shell — `cmd` on Windows, `sh` elsewhere — for the machine's place only. */
export const localShell: SetupShell = (line, at) =>
  new Promise<ShellOutcome>((resolve) => {
    if (at.place !== "machine") {
      resolve({ ok: false, reason: "the test shell runs on the machine only" });
      return;
    }
    const [file, args] = process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", line]] : ["/bin/sh", ["-c", line]];
    const child = spawn(file, args, { cwd: at.cwd, env: { ...process.env, ...(at.env ?? {}) }, windowsHide: true, windowsVerbatimArguments: process.platform === "win32" });
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => at.onOutput?.(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => ((stderr += chunk), at.onOutput?.(chunk)));
    child.on("error", (error) => resolve({ ok: false, reason: error.message }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true });
      else {
        const last = lastLine(stderr);
        resolve({ ok: false, reason: `exited ${String(code)}${last !== undefined ? `: ${last}` : ""}` });
      }
    });
  });

export interface ShellCall {
  line: string;
  place: Place;
  cwd: string;
}

/** A shell that runs nothing and records each line, where and in which folder it was asked to run. */
export function recordingShell(): SetupShell & { calls: ShellCall[] } {
  const calls: ShellCall[] = [];
  const shell = (async (line, at) => {
    calls.push({ line, place: at.place, cwd: at.cwd });
    return { ok: true };
  }) as SetupShell & { calls: ShellCall[] };
  shell.calls = calls;
  return shell;
}

export interface CommandCall {
  command: string;
  args: readonly string[];
  cwd?: string;
}

/**
 * Programs that answer as `answer` says: undefined is a program that is not there (it throws, as a
 * spawn of a missing one does).
 */
export function answeringCommands(
  answer: (command: string, args: readonly string[], options?: CommandOptions) => Partial<CommandResult> | undefined,
): CommandRunner & { calls: CommandCall[] } {
  const calls: CommandCall[] = [];
  return {
    calls,
    run: (command, args, options) => {
      calls.push({ command, args, ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}) });
      const given = answer(command, args, options);
      if (given === undefined) return Promise.reject(new Error(`spawn ${command} ENOENT`));
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...given });
    },
  };
}

/**
 * Git as the tests expect it, whatever this machine's configuration says: Git for Windows' system file
 * turns `core.autocrlf` on (every cloned file would come back with CRLF endings), and a machine with no
 * identity refuses a test's commits. No system or global file is read; the one global file is this.
 */
export function isolateGit(): void {
  const dir = mkdtempSync(join(tmpdir(), "workspace-setup-git-"));
  const file = join(dir, "gitconfig");
  writeFileSync(file, "[core]\n\tautocrlf = false\n[user]\n\tname = tests\n\temail = tests@example.invalid\n", "utf8");
  process.env["GIT_CONFIG_GLOBAL"] = file;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
}
