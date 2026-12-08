/**
 * `@declarative-ai/workspace-setup/run` — running a setup plan on a machine (Node only): the runner and
 * what it would take beforehand, the files its steps write, git for a repository a step brings, and a
 * workspace's container. Everything machine-specific — how a command line runs, how a tool is
 * installed, where secrets come from — is the host's, handed in as ports.
 */
export * from "./commands.js";
export * from "./git.js";
export * from "./files.js";
export * from "./container.js";
export * from "./runner.js";
