/**
 * The git connector (GitHub and GitLab), for Node: the model, the transport (a token over `fetch`, or the
 * signed-in `gh`/`glab` command line), a provider per forge, connections and their checks, the
 * browser sign-in (RFC 8628 device flow), and git's credentials for a push.
 * `@declarative-ai/connectors/git/model` alone is browser-safe.
 */
export * from "./model.js";
export * from "./http.js";
export * from "./cli.js";
export { GitHubProvider, GITHUB_PULL_PIPELINES_QUERY, GITHUB_READ_QUERY, GITHUB_REPLY_MUTATION, GITHUB_RESOLVE_MUTATION } from "./github.js";
export { GitLabProvider } from "./gitlab.js";
export * from "./git.js";
export * from "./access.js";
export * from "./deviceFlow.js";