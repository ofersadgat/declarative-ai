/**
 * Git itself, as both apps run it: one command in a repository, its remotes read as forges, and the
 * environment that signs a push or a clone in as a forge account without configuring anything.
 */
import { execFile } from "node:child_process";
import { FORGE_CLIS, parseRemoteUrl, providerOfHost, type ForgeProviderKind, type RemoteLocation } from "./model.js";

/** Git said no: its own words, from stderr, when it said any. */
export class GitError extends Error {}

export interface RunGitOptions {
  /** Default 64 MiB. A large merge request's whole patch wants more. */
  maxBuffer?: number;
  timeoutMs?: number;
  /** Laid over the process's environment. */
  env?: Record<string, string>;
}

/**
 * `git -C <repo> <args>`, stdout as text. Paths are written as they are (`core.quotePath=false`), so
 * what is parsed does not depend on the person's own config.
 */
export function runGit(repo: string, args: readonly string[], options: RunGitOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repo, "-c", "core.quotePath=false", ...args],
      {
        maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        ...(options.env !== undefined ? { env: { ...process.env, ...options.env } } : {}),
      },
      (cause, stdout, stderr) => {
        if (cause === null) resolve(stdout);
        else reject(new GitError(stderr.trim() !== "" ? stderr.trim() : `git ${args[0] ?? ""} failed in ${repo}`));
      },
    );
  });
}

/** A remote of a repository, with where it points when that is a forge's project. */
export interface GitRemote extends Partial<RemoteLocation> {
  name: string;
  url: string;
  /** The forge its host's name says, when it says one (see {@link providerOfHost}). */
  provider?: ForgeProviderKind;
}

/** The remotes `git remote -v` lists, by their fetch URL, `origin` first. */
export function parseRemotes(output: string): GitRemote[] {
  const found = new Map<string, GitRemote>();
  for (const line of output.split(/\r?\n/)) {
    const parts = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
    if (parts === null) continue;
    const [, name, url] = parts as unknown as [string, string, string];
    const location = parseRemoteUrl(url);
    const provider = location !== undefined ? providerOfHost(location.host) : undefined;
    found.set(name, { name, url, ...(location ?? {}), ...(provider !== undefined ? { provider } : {}) });
  }
  return [...found.values()].sort((a, b) => Number(b.name === "origin") - Number(a.name === "origin"));
}

export async function gitRemotes(repo: string): Promise<GitRemote[]> {
  return parseRemotes(await runGit(repo, ["remote", "-v"]));
}

/**
 * A token, as git takes it for one push or fetch over https: an `Authorization` header on the url's
 * origin, through `GIT_CONFIG_COUNT`/`KEY`/`VALUE`, so it is on no command line and in no config file.
 * Basic with the user each forge documents for a token (GitHub `x-access-token`, GitLab `oauth2`),
 * which both take from a personal token and an OAuth one alike.
 */
export function tokenGitEnv(provider: ForgeProviderKind, token: string, url: string): Record<string, string> {
  const user = provider === "github" ? "x-access-token" : "oauth2";
  const { protocol, host } = new URL(url);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${protocol}//${host}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`,
  };
}

/**
 * Git's sign-in for `url` through the forge's command line: `gh` or `glab` as git's credential helper
 * for that host (`gh auth git-credential`, `glab auth git-credential`), so an https clone is the
 * account the command line is signed in as. The host's list of helpers is emptied first, so it is the
 * command line that answers and not a helper that opens a window of its own. Environment only.
 */
export function cliGitEnv(provider: ForgeProviderKind, url: string): Record<string, string> {
  const { protocol, host } = new URL(url);
  const key = `credential.${protocol}//${host}.helper`;
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: `!${FORGE_CLIS[provider]} auth git-credential`,
  };
}
