import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmdQuote, nodeCommandRunner, spawnLine, windowsCommand } from "../src/commands.js";

describe("nodeCommandRunner", () => {
  it("gives a program that exits without reading its input its own result, not a broken pipe", async () => {
    const result = await nodeCommandRunner.run(process.execPath, ["-e", "process.exit(3)"], { stdin: "x".repeat(8 * 1024 * 1024) });
    expect(result.code).toBe(3);
  });

  it("throws ENOENT for a program that is not there, on every system", async () => {
    await expect(nodeCommandRunner.run("no-such-program-anywhere-1f3a", ["--version"])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform !== "win32")("runs a batch file on Windows (npm.cmd and the like), its arguments as given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tools-setup-cmd-"));
    try {
      writeFileSync(join(dir, "echoes.cmd"), "@echo off\r\necho [%~1] [%~2]\r\n");
      const bare = await nodeCommandRunner.run("echoes", ["two words", "x=y"], { env: { PATH: `${dir};${process.env["PATH"] ?? ""}` } });
      expect(bare.code).toBe(0);
      expect(bare.stdout.trim()).toBe("[two words] [x=y]");
      const full = await nodeCommandRunner.run(join(dir, "echoes.cmd"), ["x"]);
      expect(full.stdout.trim()).toBe("[x] []");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("starting a command on Windows", () => {
  it("quotes for cmd.exe only what needs it", () => {
    expect(cmdQuote("install")).toBe("install");
    expect(cmdQuote("@anthropic-ai/claude-code")).toBe("@anthropic-ai/claude-code");
    expect(cmdQuote("C:\\Program Files\\x")).toBe('"C:\\Program Files\\x"');
    expect(cmdQuote('say "hi"')).toBe('"say ""hi"""');
    expect(cmdQuote("a&b")).toBe('"a&b"');
  });

  it("runs an .exe itself and anything else through cmd.exe; elsewhere, the program itself", () => {
    expect(spawnLine("C:\\bin\\git.exe", ["--version"], true)).toEqual({ file: "C:\\bin\\git.exe", args: ["--version"], verbatim: false });
    expect(spawnLine("C:\\nodejs\\npm.cmd", ["install", "-g", "x y"], true, "C:\\Windows\\cmd.exe")).toEqual({
      file: "C:\\Windows\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\nodejs\\npm.cmd install -g "x y""'],
      verbatim: true,
    });
    expect(spawnLine("npm", ["install"], false)).toEqual({ file: "npm", args: ["install"], verbatim: false });
  });

  it("finds a bare command as cmd.exe would: each PATH folder, each PATHEXT, in order", () => {
    const here = new Set(["C:\\b\\npm.cmd", "C:\\c\\npm.exe", "C:\\a\\git.exe"]);
    const env = { PATH: "C:\\a;C:\\b;C:\\c", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const exists = (path: string): boolean => here.has(path);
    expect(windowsCommand("npm", env, exists)).toBe("C:\\b\\npm.cmd");
    expect(windowsCommand("git", env, exists)).toBe("C:\\a\\git.exe");
    expect(windowsCommand("npm.exe", env, exists)).toBe("C:\\c\\npm.exe");
    expect(windowsCommand("claude", env, exists)).toBeUndefined();
    expect(windowsCommand("D:\\tools\\claude.cmd", env, exists)).toBe("D:\\tools\\claude.cmd");
  });
});
