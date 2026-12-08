/**
 * `@declarative-ai/workspace-setup` — how a workspace is made ready on a machine, as a file of named
 * targets: reading and checking it, planning a target for one machine, the CI files, Dev Containers
 * and version files it reuses, and the setup found in a checkout that has no file.
 *
 * This entry is pure and runs anywhere, a browser included. Running a plan on a machine — commands,
 * files, git, containers — is `@declarative-ai/workspace-setup/run`.
 */
export * from "./parse.js";
export * from "./setup.js";
export * from "./delegates.js";
export * from "./infer.js";
export * from "./needs.js";
