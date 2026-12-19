/**
 * A connection to a forge, as configuration and as what checking it found: the host-facing half of the
 * connector, with no behaviour that needs Node. Browser-safe, like `./model`, so a settings page can
 * name a connection and draw its check.
 *
 * A connection NAMES its token and never holds it: the value is looked up through the host's secret
 * store at the moment it is needed ({@link CredentialLookup}, the port a host supplies).
 */
import { normalizeHost, type ForgeIdentity, type ForgeProviderKind } from "./model.js";

/** One connection: `{ provider, host, credential }`, one per host. */
export interface ForgeConnection {
  provider: ForgeProviderKind;
  /** The host as a git remote spells it - `gitlab.com`, `git.example.org`. Lower-cased, no scheme. */
  host: string;
  /** The secret's NAME. Absent: the connection cannot call the API (GitLab can still push-to-open). */
  credential?: string;
  /** `false` turns the connection off without deleting it. Absent means on. */
  enabled?: boolean;
  /**
   * Where the API is, when it is not where the provider's convention puts it.
   *
   * Absent is right for gitlab.com, github.com, a self-hosted GitLab (`https://<host>/api/v4`) and a
   * GitHub Enterprise Server (`https://<host>/api/v3`). It exists for a host behind a path prefix or
   * a different port, which the git remote's host alone cannot say.
   */
  apiUrl?: string;
  /**
   * The client ID of the OAuth app a sign-in through the browser goes through (RFC 8628's device
   * flow) - an app registered on THIS host. Only the ID: a device flow is a public client, so there
   * is no secret to name.
   */
  oauthClientId?: string;
}

/** Connections by NAME - a name and not the host, because a host has dots and a config path splits on them. */
export interface ForgeConnections<C extends ForgeConnection = ForgeConnection> {
  forges: Record<string, C>;
}

/** The connection a host picks - the enabled one naming it, else none. */
export function connectionForHost<C extends ForgeConnection>(integrations: ForgeConnections<C>, host: string): { name: string; connection: C } | undefined {
  const wanted = normalizeHost(host);
  for (const [name, connection] of Object.entries(integrations.forges)) {
    if (connection.host === wanted && connection.enabled !== false) return { name, connection };
  }
  return undefined;
}

// --- the credential port ------------------------------------------------------------------------------

/** Where a secret came from - deliberately WITHOUT the value. `S` is the host's own names for its sources. */
export interface CredentialOrigin<S extends string = string> {
  source: S;
  /** The file that supplied it, when one did. */
  file?: string;
}

/** A secret found: its value, and where. */
export interface CredentialHit<S extends string = string> extends CredentialOrigin<S> {
  value: string;
}

/**
 * The host's secret store, as the connector sees it: a token by NAME, or nothing. The one port a
 * connection's token is read through; the value is held in memory for the call and never written.
 */
export interface CredentialLookup<S extends string = string> {
  lookup(name: string): CredentialHit<S> | undefined;
}

// --- a connection's check -------------------------------------------------------------------------

/** What a connection's check found, with who the token is. */
export interface ForgeCheck<S extends string = string> {
  /** The connection's name in {@link ForgeConnections.forges}. */
  name: string;
  provider: ForgeProviderKind;
  host: string;
  status: "ok" | "failed" | "unconfigured" | "disabled";
  /** One line, addressed to the user: what was found, or why it could not be. */
  detail: string;
  /** What would fix a `failed` or `unconfigured` connection, in one imperative line. */
  fix?: string;
  identity?: ForgeIdentity;
  /** Where the named token resolved from - never the value. */
  credential?: CredentialOrigin<S>;
  /** Set when the connection names a token and nothing in the chain supplies it. */
  credentialMissing?: string;
  /**
   * How the token in use got there: `oauth` when a sign-in through the browser stored it - and it is
   * still the one the chain finds - `token` for one pasted, or put in a file by hand. Absent while no
   * token resolves - except `cli`: no token is stored, and the forge's own command line (`gh`, `glab`)
   * is signed in, so the connection goes through it.
   */
  via?: "oauth" | "token" | "cli";
  /**
   * A sign-in through a GitHub App: the app, and whether its install on the signed-in account covers
   * every repository. The token sees only what the app is installed on, so a repository the install
   * leaves out answers 404 though the sign-in works.
   */
  githubApp?: ForgeGithubApp;
  /**
   * The connection goes through the forge's command line (`gh`, `glab`), which is installed and no
   * longer signed in to the host - what it said. The check is `unconfigured` (there is no way in), and
   * one that worked before is a sign-in LOST.
   */
  signedOut?: string;
}

/** A GitHub App sign-in's install on the signed-in account - see {@link ForgeCheck.githubApp}. */
export interface ForgeGithubApp {
  /** The app, by the name in its URL. */
  app: string;
  /**
   * `all`: installed on the account for every repository, new ones included. `selected`: installed on
   * the repositories picked, so one created later is not seen until it is picked too. `missing`: not
   * installed on the account, so none of its repositories is seen. `unknown`: the installs could not be
   * read, so nothing is said about them.
   */
  install: "all" | "selected" | "missing" | "unknown";
  /** Where the install is made, or its repositories chosen: the install's own settings when there is one. */
  url: string;
}

/** The page where a GitHub App is installed on an account, and an install's repositories are chosen. */
export function githubAppInstallUrl(app: string, host = "github.com"): string {
  return `https://${host}/apps/${app}/installations/new`;
}