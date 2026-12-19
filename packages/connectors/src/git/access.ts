/**
 * A connection becomes a provider, and a connection is CHECKED.
 *
 * The state of a connection is OBSERVED, never assumed. A token that is named and found proves
 * nothing; what proves something is the host saying who the token belongs to, so that is what is asked.
 *
 * What is the host's and not the connector's comes in through {@link ForgeOptions}: the secret store
 * (`secrets`), how the forge's command line is run (`cli.run`), which comments are the app's own
 * (`isOwn`), the `User-Agent`, and which GitHub App a connection signs in through (`githubApp`).
 */
import { cliForgeHttp, ForgeCliUnavailable, type ForgeCliOptions } from "./cli.js";
import { connectionForHost, githubAppInstallUrl, type CredentialLookup, type ForgeCheck, type ForgeConnection, type ForgeConnections, type ForgeGithubApp } from "./connections.js";
import { GitHubProvider } from "./github.js";
import { GitLabProvider } from "./gitlab.js";
import { ForgeError, NoForgeConnection, fetchForgeHttp, type ForgeHttp } from "./http.js";
import { FORGE_CLIS, FORGE_LABELS, type ForgeProvider } from "./model.js";

/** How a provider is built, beyond where and as whom: what the host decides. */
export interface ForgeProviderSettings {
  /** The transport. Injected by every test; the platform `fetch` otherwise. */
  http?: ForgeHttp;
  now?: () => number;
  /**
   * Whether a comment's body is the app's own words (it carries the app's marker): `own` on what is
   * read. Absent: nothing is the app's.
   */
  isOwn?: (body: string) => boolean;
  /** Sent as `User-Agent`. Default `declarative-ai`. */
  userAgent?: string;
}

export interface ForgeOptions<S extends string = string> extends ForgeProviderSettings {
  /** The host's secret store: a connection's `credential` is looked up here. */
  secrets: CredentialLookup<S>;
  /**
   * Where a sign-in through the browser WROTE the token under a secret name, if one did - what makes
   * a check say `via: "oauth"`. Only while the chain still finds that name there: a token found
   * anywhere else is some other token, and is `token`.
   */
  signedIn?: (credential: string) => S | undefined;
  /**
   * The forge's own command line (`gh`, `glab`), for a connection no token is stored for: the same
   * provider, its requests sent through the command line as whoever it is signed in as. Absent: a
   * connection with no token has no way in.
   */
  cli?: ForgeCliOptions;
  /**
   * The GitHub App a connection signs in through, by the name in its URL (`github.com/apps/<name>`),
   * when it does: a sign-in through it sees only the repositories the app is INSTALLED on, so a check
   * of an oauth sign-in says where it is installed. Absent: no connection signs in through an app.
   */
  githubApp?: (connection: ForgeConnection) => string | undefined;
  /**
   * Where, in the host's own words, a connection is set up and a token is looked for - what a refusal's
   * sentence points at. Default: "the forge connections", and "in the secret store".
   */
  places?: { connections?: string; secrets?: string };
}

/** How a provider reaches its forge: with a token over the API, or through the forge's command line. */
export type ForgeWay = { token: string } | { cli: ForgeCliOptions };

/**
 * The provider for a connection, given the token's value or the command line to go through. The only
 * place a provider is constructed: the same class either way, only its transport differs.
 */
export function forgeProvider(connection: ForgeConnection, way: string | ForgeWay, options: ForgeProviderSettings = {}): ForgeProvider {
  const chosen: ForgeWay = typeof way === "string" ? { token: way } : way;
  const built = {
    host: connection.host,
    // Through the command line there is no token here: it signs the request, and drops the header.
    token: "token" in chosen ? chosen.token : "",
    http: "cli" in chosen ? cliForgeHttp(connection.provider, connection.host, chosen.cli) : (options.http ?? fetchForgeHttp),
    ...(connection.apiUrl !== undefined ? { apiUrl: connection.apiUrl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    // The app's own words are the ones carrying its marker - not the token's account, which is the person's.
    ...(options.isOwn !== undefined ? { isOwn: options.isOwn } : {}),
    ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
  };
  return connection.provider === "gitlab" ? new GitLabProvider(built) : new GitHubProvider(built);
}

/**
 * The provider a git remote's HOST picks, with its token resolved.
 *
 * Refuses rather than returning something half-working. GitLab with no token can still push and open
 * (push options need only git credentials) but cannot WATCH, and a request nobody hears is worse than
 * no request - so a caller that needs a provider gets one that can do everything, or a reason.
 */
export function forgeForHost<C extends ForgeConnection, S extends string>(integrations: ForgeConnections<C>, host: string, options: ForgeOptions<S>): ForgeProvider {
  return forgeAccess(integrations, host, options).provider;
}

/**
 * What {@link forgeForHost} finds, with the token's VALUE beside the provider - for a caller that
 * hands the token to something other than the provider (git, for a push). Held in memory for the call
 * and never written anywhere.
 */
export interface ForgeAccess<C extends ForgeConnection = ForgeConnection> {
  name: string;
  connection: C;
  provider: ForgeProvider;
  /** Absent when the provider goes through the forge's command line: git then signs in as it already does. */
  token?: string;
  /** How the provider reaches the forge. */
  via: "token" | "cli";
}

export function forgeAccess<C extends ForgeConnection, S extends string>(integrations: ForgeConnections<C>, host: string, options: ForgeOptions<S>): ForgeAccess<C> {
  const found = connectionForHost(integrations, host);
  const connections = options.places?.connections ?? "the forge connections";
  if (found === undefined) {
    throw new NoForgeConnection(`no connection is set up for ${host} — add one under ${connections}`);
  }
  const { name, connection } = found;
  const hit = connection.credential !== undefined ? options.secrets.lookup(connection.credential) : undefined;
  if (hit !== undefined) return { name, connection, provider: forgeProvider(connection, hit.value, options), token: hit.value, via: "token" };
  // No token: the forge's command line, when there is one to go through. Whether it is signed in is
  // found out by the first request, which says so in a sentence (`ForgeCliUnavailable`).
  if (options.cli !== undefined) return { name, connection, provider: forgeProvider(connection, { cli: options.cli }, options), via: "cli" };
  if (connection.credential === undefined) {
    throw new NoForgeConnection(`the ${name} connection names no token — store one under ${connections}`);
  }
  throw new NoForgeConnection(`the ${name} connection's token ${connection.credential} is not stored ${options.places?.secrets ?? "in the secret store"}`);
}

/** What a token needs, said once per provider - the `fix` line of a refused one. */
const TOKEN_NEEDS: Record<ForgeConnection["provider"], string> = {
  gitlab: "replace the token; it needs the `api` scope to open and read merge requests",
  github: "replace the token; it needs the `repo` scope to open and read pull requests",
};

/** Check one connection by asking its host who the token is. Never throws: a failure IS the result. */
export async function checkForge<S extends string>(name: string, connection: ForgeConnection, options: ForgeOptions<S>): Promise<ForgeCheck<S>> {
  const base = { name, provider: connection.provider, host: connection.host };
  if (connection.enabled === false) return { ...base, status: "disabled", detail: "turned off" };
  const hit = connection.credential !== undefined ? options.secrets.lookup(connection.credential) : undefined;
  if (hit === undefined) {
    const none: ForgeCheck<S> =
      connection.credential === undefined
        ? { ...base, status: "unconfigured", detail: "no token is named", fix: "store a token below" }
        : { ...base, status: "unconfigured", detail: `no token stored under ${connection.credential}`, fix: "store a token below", credentialMissing: connection.credential };
    return options.cli !== undefined ? checkForgeCli(base, connection, options.cli, none) : none;
  }
  const credential = { source: hit.source, ...(hit.file !== undefined ? { file: hit.file } : {}) };
  const via = connection.credential !== undefined && options.signedIn?.(connection.credential) === hit.source ? ("oauth" as const) : ("token" as const);
  try {
    const provider = forgeProvider(connection, hit.value, options);
    const identity = await provider.whoami();
    // A classic GitHub token says what it may do. One that can sign in and cannot touch a repository
    // would pass this check and fail at the first push - so it fails here, where the fix is a sentence.
    if (connection.provider === "github" && identity.scopes !== undefined && !identity.scopes.includes("repo")) {
      return {
        ...base,
        status: "failed",
        detail: `signed in as @${identity.login}, but the token lacks the repo scope`,
        fix: TOKEN_NEEDS.github,
        identity,
        credential,
        via,
      };
    }
    const githubApp = via === "oauth" ? await githubAppInstallOf(connection, provider, identity.login, options.githubApp) : undefined;
    return { ...base, status: "ok", detail: `signed in as @${identity.login}`, identity, credential, via, ...(githubApp !== undefined ? { githubApp } : {}) };
  } catch (error) {
    if (error instanceof ForgeError && (error.status === 401 || error.status === 403)) {
      // A token from a sign-in is not replaced by hand - the sign-in that made it is done again.
      const fix = via === "oauth" ? "sign in again" : TOKEN_NEEDS[connection.provider];
      return { ...base, status: "failed", detail: `the token was refused (${error.status})`, fix, credential, via };
    }
    const label = FORGE_LABELS[connection.provider].name;
    const why = error instanceof ForgeError ? `${label} answered ${error.status}` : (error as Error).message;
    return { ...base, status: "failed", detail: `could not reach ${connection.host} — ${why}`, fix: "check the host and the network, then re-check", credential, via };
  }
}

/**
 * Where the GitHub App a connection signs in through is installed on the signed-in account: for every
 * repository or for those picked, or not at all. Never throws. Undefined when the connection does not
 * sign in through an app, or the token is not the app's (`/user/installations` refuses it with 403: a
 * token pasted over the sign-in's). An install on an organisation is not looked for: whether the person
 * may install there is the organisation's.
 */
async function githubAppInstallOf(
  connection: ForgeConnection,
  provider: ForgeProvider,
  login: string,
  appOf: ForgeOptions["githubApp"],
): Promise<ForgeGithubApp | undefined> {
  const app = appOf?.(connection);
  if (app === undefined || !(provider instanceof GitHubProvider)) return undefined;
  const install = githubAppInstallUrl(app, connection.host);
  try {
    const own = (await provider.appInstallations()).find((one) => one.account.toLowerCase() === login.toLowerCase());
    if (own === undefined) return { app, install: "missing", url: install };
    return { app, install: own.selection, url: own.url !== "" ? own.url : install };
  } catch (error) {
    if (error instanceof ForgeError && error.status === 403) return undefined;
    return { app, install: "unknown", url: install };
  }
}

/**
 * A connection with no token, checked through its forge's command line: who it is signed in as there.
 * Not installed, or not signed in to the host, leaves the connection as it was without one (`none`); a
 * command line that is signed in and answers otherwise is a failed connection, said why.
 */
async function checkForgeCli<S extends string>(base: Pick<ForgeCheck, "name" | "provider" | "host">, connection: ForgeConnection, cli: ForgeCliOptions, none: ForgeCheck<S>): Promise<ForgeCheck<S>> {
  const program = FORGE_CLIS[connection.provider];
  try {
    const identity = await forgeProvider(connection, { cli }).whoami();
    if (connection.provider === "github" && identity.scopes !== undefined && !identity.scopes.includes("repo")) {
      return { ...base, status: "failed", detail: `signed in to ${program} as @${identity.login}, but without the repo scope`, fix: `run \`gh auth refresh --hostname ${connection.host} --scopes repo\``, identity, via: "cli" };
    }
    return { ...base, status: "ok", detail: `signed in as @${identity.login} through ${program}`, identity, via: "cli" };
  } catch (error) {
    // Installed and signed out: a sign-in lost, if it ever worked (`ForgeCheck.signedOut`); not installed is no way in at all.
    if (error instanceof ForgeCliUnavailable) {
      if (error.reason !== "signed-out") return none;
      return { ...none, detail: error.message, fix: `sign in again — here, or \`${program} auth login --hostname ${connection.host}\` in a terminal`, signedOut: error.message };
    }
    const why = error instanceof ForgeError && error.status > 0 ? `${FORGE_LABELS[connection.provider].name} answered ${error.status}` : (error as Error).message;
    return { ...base, status: "failed", detail: `${program} could not reach ${connection.host} — ${why}`, fix: "check the host and the network, then re-check", via: "cli" };
  }
}

/** Every connection, checked side by side - one slow host does not hold the others' answers back. */
export function checkForges<C extends ForgeConnection, S extends string>(integrations: ForgeConnections<C>, options: ForgeOptions<S>): Promise<ForgeCheck<S>[]> {
  return Promise.all(Object.entries(integrations.forges).map(([name, connection]) => checkForge(name, connection, options)));
}