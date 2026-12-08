/**
 * The files a setup step writes, against real git: a repository brought at a ref (cloned, moved, or its
 * files written into a folder that is there), kept out of the workspace's changes; what remove takes;
 * a file written from data or a secret; and patterns read the way .gitignore reads them.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCommandRunner } from "../src/commands.js";
import { checkoutRepository, excludeFromWorkspace, removeMatching, writeSetupFile } from "../src/files.js";
import { cloneRepository, patternTest } from "../src/git.js";
import { isolateGit } from "./rig.js";

isolateGit();

const exec = nodeCommandRunner;
const made: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-setup-files-"));
  made.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** A bare "forge" repository with one commit on main, and a working clone of it. */
function forgeAndClone(): { bare: string; work: string } {
  const root = scratch();
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "hello\n");
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n.env*.local\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "first");
  const bare = join(root, "forge.git");
  git(root, "clone", "-q", "--bare", seed, bare);
  const work = join(root, "work");
  git(root, "clone", "-q", bare, work);
  return { bare, work };
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("making a workspace from a forge", { timeout: 90_000 }, () => {
  it("clones into a new folder and refuses one that is not empty", async () => {
    const { bare } = forgeAndClone();
    const target = join(scratch(), "nested", "atlas");
    const said: string[] = [];
    await cloneRepository({ url: bare, dir: target, branch: "main" }, { exec, onOutput: (t) => said.push(t) });
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("hello\n");
    expect(said.join("")).toContain("git clone --branch main");
    await expect(cloneRepository({ url: bare, dir: target }, { exec })).rejects.toThrow(/not empty/);
  });
});


describe("patterns", { timeout: 90_000 }, () => {

  it("matches patterns the way .gitignore does", () => {
    expect(patternTest(".env*.local")("apps/web/.env.local")).toBe(true);
    expect(patternTest("/config/*.json")("config/a.json")).toBe(true);
    expect(patternTest("/config/*.json")("x/config/a.json")).toBe(false);
    expect(patternTest("secrets/**")("secrets/a/b.pem")).toBe(true);
  });
});



/** A bare repository with two commits on main, the first tagged v1, the second v2; and their commits. */
function sdkForge(): { bare: string; first: string; second: string } {
  const root = scratch();
  const seed = join(root, "sdk");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "sdk.txt"), "one\n");
  mkdirSync(join(seed, "lib"));
  writeFileSync(join(seed, "lib", "a.js"), "a\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "one");
  git(seed, "tag", "v1");
  const first = git(seed, "rev-parse", "HEAD");
  writeFileSync(join(seed, "sdk.txt"), "two\n");
  git(seed, "commit", "-q", "-am", "two");
  git(seed, "tag", "v2");
  const second = git(seed, "rev-parse", "HEAD");
  const bare = join(root, "sdk.git");
  git(root, "clone", "-q", "--bare", seed, bare);
  return { bare, first, second };
}

describe("a setup's bring from a repository", { timeout: 90_000 }, () => {
  const same = (bare: string) => (remote: string) => remote === bare;

  it("clones a missing folder at a commit, moves it to a tag, and leaves it where it already stands", async () => {
    const { bare, first, second } = sdkForge();
    const dir = join(scratch(), "vendor", "sdk");
    const cloned = await checkoutRepository({ url: bare, ref: first, dir, sameRepository: same(bare) }, { exec });
    expect(cloned).toEqual({ made: "cloned", head: first });
    expect(readFileSync(join(dir, "sdk.txt"), "utf8")).toBe("one\n");
    const moved = await checkoutRepository({ url: bare, ref: "v2", dir, sameRepository: same(bare) }, { exec });
    expect(moved).toEqual({ made: "moved", head: second });
    expect(readFileSync(join(dir, "sdk.txt"), "utf8")).toBe("two\n");
    expect(await checkoutRepository({ url: bare, ref: "v2", dir, sameRepository: same(bare) }, { exec })).toEqual({ made: "already", head: second });
  });

  it("refuses to move a checkout that has changes of its own", async () => {
    const { bare, first } = sdkForge();
    const dir = join(scratch(), "sdk");
    await checkoutRepository({ url: bare, dir, sameRepository: same(bare) }, { exec });
    writeFileSync(join(dir, "sdk.txt"), "mine\n");
    await expect(checkoutRepository({ url: bare, ref: first, dir, sameRepository: same(bare) }, { exec })).rejects.toThrow(/changes of its own/);
    expect(readFileSync(join(dir, "sdk.txt"), "utf8")).toBe("mine\n");
  });

  it("writes the repository's files at the ref into a folder that is already there — the workspace itself — leaving its own git alone", async () => {
    const { bare, first } = sdkForge();
    const { work } = forgeAndClone();
    const head = git(work, "rev-parse", "HEAD");
    const remote = git(work, "remote", "get-url", "origin");
    writeFileSync(join(work, "sdk.txt"), "the workspace's\n");
    const written = await checkoutRepository({ url: bare, ref: first, dir: work, sameRepository: same(bare) }, { exec });
    expect(written).toEqual({ made: "written", head: first, files: 2 });
    expect(readFileSync(join(work, "sdk.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(work, "lib", "a.js"), "utf8")).toBe("a\n");
    expect(readFileSync(join(work, "README.md"), "utf8")).toBe("hello\n");
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(git(work, "remote", "get-url", "origin")).toBe(remote);
  });

  it("keeps a checkout made inside the workspace out of the workspace's changes, on this machine only", async () => {
    const { bare } = sdkForge();
    const { work } = forgeAndClone();
    await checkoutRepository({ url: bare, dir: join(work, "vendor", "sdk"), sameRepository: same(bare) }, { exec });
    expect(git(work, "status", "--porcelain")).toContain("vendor/");
    await excludeFromWorkspace(work, "vendor/sdk", { exec });
    await excludeFromWorkspace(work, "vendor/sdk", { exec });
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(work, ".git", "info", "exclude"), "utf8").match(/\/vendor\/sdk\//g)).toHaveLength(1);
    expect(git(work, "ls-files", ".gitignore")).toBe(".gitignore");
    expect(readFileSync(join(work, ".gitignore"), "utf8")).not.toContain("vendor");
  });
});

describe("a setup's remove", { timeout: 90_000 }, () => {
  it("removes what the patterns match — a folder whole, a name at any depth, an anchored path — and never .git", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    const files = ["dist/app.js", "dist/deep/x.js", "a.log", "src/b.log", "src/keep.ts", "build/out", "src/build/out", "notes/.git/keep"];
    for (const file of files) {
      mkdirSync(join(dir, ...file.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(dir, ...file.split("/")), "x");
    }
    const removed = await removeMatching(dir, ["dist", "*.log", "./build"]);
    expect(removed).toEqual(["a.log", "build", "dist", "src/b.log"]);
    expect(existsSync(join(dir, "src", "keep.ts"))).toBe(true);
    expect(existsSync(join(dir, "src", "build", "out"))).toBe(true);
    expect(existsSync(join(dir, ".git", "HEAD"))).toBe(true);
    expect(await removeMatching(dir, ["*.log"])).toEqual([]);
    expect(await removeMatching(dir, [".git", "HEAD"])).toEqual([]);
  });
});

describe("a setup's bring that writes a file", { timeout: 90_000 }, () => {
  it("keeps a file holding a secret out of the workspace's changes, and leaves a plain one as a change", async () => {
    const { work } = forgeAndClone();
    await writeSetupFile(work, "config/.npmrc", "token", { exec, secret: true });
    await writeSetupFile(work, "./notes.txt", "plain", { exec, secret: false });
    expect(readFileSync(join(work, "config", ".npmrc"), "utf8")).toBe("token");
    expect(git(work, "status", "--porcelain")).toBe("?? notes.txt");
    expect(readFileSync(join(work, ".git", "info", "exclude"), "utf8")).toContain("/config/.npmrc\n");
    await expect(writeSetupFile(work, ".git/config", "x", { exec, secret: false })).rejects.toThrow(/Refusing/);
  });
});
