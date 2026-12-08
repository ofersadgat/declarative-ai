/**
 * What a setup's steps do to a workspace's files, the same on every machine and with no shell:
 * `remove` by pattern, `bring` from a repository at a ref, and `bring` writing a file it says.
 */
import { cp, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import { cloneRepository, isEmptyOrMissing, patternTest, runGit, runGitOk, streamingTo, WorkspaceError, type GitOptions } from "./git.js";

/**
 * Remove what `patterns` match under `dir` — gitignore's kind of pattern, as Bring takes — with no
 * shell, so a setup says it once for every machine. A folder that matches goes whole; `.git` is never
 * looked in or touched. The paths removed, relative to `dir`.
 */
export async function removeMatching(dir: string, patterns: readonly string[]): Promise<string[]> {
  // `./dist` is `/dist`: the workspace's own, not a `dist` at any depth.
  const tests = patterns.map((pattern) => patternTest(pattern.replace(/\\/g, "/").replace(/^\.\//, "/")));
  const removed: string[] = [];
  // Only as deep as a pattern can reach: `dist` or `a/b/*.log` names its depth; `**` or a bare name reaches any.
  const depthOf = (pattern: string): number => {
    const body = pattern.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
    // Anchored as `patternTest` anchors: any `/` in it.
    if (body.includes("**") || !pattern.replace(/\\/g, "/").includes("/")) return Infinity;
    return body.split("/").length;
  };
  const deepest = Math.max(...patterns.map(depthOf));
  const visit = async (folder: string, depth: number): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(folder, entry.name);
      const path = relative(dir, full).split(sep).join("/");
      if (tests.some((test) => test(path))) {
        await rm(full, { recursive: true, force: true, maxRetries: 3 });
        removed.push(path);
      } else if (entry.isDirectory() && !entry.isSymbolicLink() && depth + 1 < deepest) {
        await visit(full, depth + 1);
      }
    }
  };
  await visit(dir, 0);
  return removed.sort();
}




export interface RepositoryCheckout {
  /**
   * `cloned`: the folder was missing or empty and is now its checkout · `moved`: it was already a
   * checkout of the repository and now stands at the ref · `already`: it already stood there ·
   * `written`: the folder held something else (the workspace itself), and the repository's files at the
   * ref were written into it.
   */
  made: "cloned" | "moved" | "already" | "written";
  /** The commit it stands at. */
  head: string;
  /** For `written`: how many files. */
  files?: number;
}

/**
 * Put `url` at `ref` in `dir`. A missing or empty folder is cloned into; a checkout of the same
 * repository is moved to the ref, refused when it has changes of its own; any other folder that is
 * there has the repository's files at the ref written into it, over what is there — its own `.git`, if
 * it has one, is not the repository's and is left as it is.
 */
export async function checkoutRepository(
  request: { url: string; ref?: string; dir: string; sameRepository: (remote: string) => boolean },
  options: GitOptions,
): Promise<RepositoryCheckout> {
  const { url, ref, dir } = request;
  if (await isEmptyOrMissing(dir)) {
    await cloneRepository({ url, dir }, options);
    if (ref !== undefined) await moveTo(dir, ref, options);
    return { made: "cloned", head: await headOf(dir, options) };
  }
  const top = await runGit(["rev-parse", "--show-toplevel"], dir, options);
  const origin = await runGit(["remote", "get-url", "origin"], dir, options);
  const ownCheckout = top.code === 0 && samePathText(top.stdout.trim(), dir) && origin.code === 0 && request.sameRepository(origin.stdout.trim());
  if (ownCheckout) {
    if (ref === undefined) return { made: "already", head: await headOf(dir, options) };
    const before = await headOf(dir, options);
    const changes = (await runGitOk(["status", "--porcelain", "--untracked-files=no"], dir, options, "reading its changes")).trim();
    if (changes !== "") {
      const at = await runGit(["rev-parse", `${ref}^{commit}`], dir, options);
      if (at.code === 0 && at.stdout.trim() === before) return { made: "already", head: before };
      throw new WorkspaceError(`${dir} has changes of its own; it was left at ${before.slice(0, 12)} rather than moved to ${ref}.`);
    }
    await moveTo(dir, ref, options);
    const head = await headOf(dir, options);
    return { made: head === before ? "already" : "moved", head };
  }
  // Something else is there — the workspace itself, say: the repository's files are written into it.
  const scratch = await mkdtemp(join(tmpdir(), "workspace-setup-bring-"));
  try {
    const copy = join(scratch, "repo");
    await cloneRepository({ url, dir: copy }, options);
    if (ref !== undefined) await moveTo(copy, ref, options);
    const head = await headOf(copy, options);
    const files = await copyTree(copy, dir);
    options.onOutput?.(`Wrote ${files} file${files === 1 ? "" : "s"} of ${url} at ${head.slice(0, 12)} into ${dir}.\n`);
    return { made: "written", head, files };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Check out `ref` — a branch, a tag, or a commit — fetching it first when the clone does not have it. */
async function moveTo(dir: string, ref: string, options: GitOptions): Promise<void> {
  options.onOutput?.(`$ git checkout ${ref}\n`);
  const tried = await runGit(["checkout", "--quiet", ref], dir, options);
  if (tried.code === 0) return;
  // A commit no branch or tag reaches, or a ref the clone did not fetch (a pull request's).
  await runGitOk(["fetch", "--quiet", "origin", ref], dir, options, `fetching ${ref}`, streamingTo(options));
  await runGitOk(["checkout", "--quiet", "--detach", "FETCH_HEAD"], dir, options, `checking out ${ref}`);
}

async function headOf(dir: string, options: GitOptions): Promise<string> {
  return (await runGitOk(["rev-parse", "HEAD"], dir, options, "reading where it stands")).trim();
}

function samePathText(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** Copy every file under `from` but its `.git` into `to`, over what is there; how many. */
async function copyTree(from: string, to: string): Promise<number> {
  let count = 0;
  const visit = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (folder === from && entry.name === ".git") continue;
      const source = join(folder, entry.name);
      const target = join(to, relative(from, source));
      if (entry.isDirectory()) {
        await mkdir(target, { recursive: true });
        await visit(source);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        await mkdir(dirname(target), { recursive: true });
        await cp(source, target, { force: true, verbatimSymlinks: true });
        count++;
      }
    }
  };
  await visit(from);
  return count;
}

/**
 * Keep `path` out of the workspace's own changes, on this machine only: a line in `.git/info/exclude`,
 * unless git ignores it already. Nothing when `dir` is not a git checkout or `path` is not under it.
 */
export async function excludeFromWorkspace(dir: string, path: string, options: GitOptions, as: "folder" | "file" = "folder"): Promise<void> {
  const rel = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (rel === "" || rel === "." || rel.split("/")[0] === "..") return;
  const ignored = await runGit(["check-ignore", "--quiet", rel], dir, options);
  if (ignored.code === 0) return;
  const gitDir = await runGit(["rev-parse", "--git-path", "info/exclude"], dir, options);
  if (gitDir.code !== 0) return;
  const file = resolvePath(dir, gitDir.stdout.trim());
  const text = await readFile(file, "utf8").catch(() => "");
  const line = as === "folder" ? `/${rel}/` : `/${rel}`;
  if (text.split(/\r?\n/).includes(line)) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`);
}

/**
 * A setup's `bring` that writes what it says to one file of the workspace, replacing what is there. A
 * `secret` one — its text holds a value from the machine's secrets — is readable by its owner alone
 * (on Mac and Linux) and kept out of the workspace's changes on this machine, so it is never committed
 * by mistake.
 */
export async function writeSetupFile(dir: string, path: string, text: string, options: GitOptions & { secret: boolean }): Promise<void> {
  const rel = path.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
  if (rel === "" || rel.split("/").some((part) => part === ".." || part === ".git")) throw new WorkspaceError(`Refusing to write ${path} there.`);
  const target = join(dir, ...rel.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text, options.secret ? { mode: 0o600 } : {});
  if (options.secret && process.platform !== "win32") await chmod(target, 0o600);
  if (options.secret) await excludeFromWorkspace(dir, rel, options, "file").catch(() => undefined);
}
