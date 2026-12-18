# @declarative-ai/workspace-setup

How a workspace is made ready on a machine: a setup file of named targets, planned for one machine, and run through ports the host supplies.

A setup file (`setup.json` or `setup.yaml`, in a folder the host chooses) names TARGETS, each a list of steps:

- `install` a tool, at a version given or read from a file (`.nvmrc`, `package.json`'s `packageManager`, ...)
- `run` a command line, with an optional `check` that skips it, `cwd`, `env`, `optional`
- `bring` files git ignores from a machine that has them; a repository at a ref (`from: "<url>#<ref>"`), into the folder `bring` names (`"."` is the workspace root), or with `history: "none"` its files at the ref and none of the history (a workspace of their own becomes a new repository with one commit, `base`, and no remote); or a file written from `data`, `data_template` (`${NAME}` filled in from the machine's secrets) or `env` (one variable as the whole file)
- `remove` files by `.gitignore`-style patterns, the same on every machine
- `use` what the project already has: part of a GitHub or GitLab CI job, a Dev Container, a version file, a compose file; `use: docker` or a Dev Container with `in: container` runs the steps after it inside the workspace's container
- `target` another target's steps, opened in place

Steps are kept to machines with `on` (`linux`, `mac`, `windows`, `wsl`, a machine's name or tag), and to moments with `when: "open"` (each time the workspace opens) and `again` (after a pull changes the files it names). A machine's own `setup.local.json` lies over the committed one.

```bash
npm i @declarative-ai/workspace-setup
```

## Entries

- `@declarative-ai/workspace-setup` — the format: reading and checking a setup file (`readSetupValue`, `parseSetupText`), planning a target for a machine (`planSetupTarget`), reading the CI files and Dev Containers a `use` step names, inferring a first setup from a checkout (`inferSetup`), and how ready a plan is (`readinessOf`). No `node:*`: it runs in a browser.
- `@declarative-ai/workspace-setup/run` — Node only: `runSetup` and `needsOf` over a `SetupRunContext`, the files a step writes (a repository checked out at a ref, `remove`, a file written from data or a secret), and a workspace's container through docker or the Dev Containers CLI (`containerPort`, `ensureContainer`).

## Ports

The runner takes from the host what differs between hosts:

- `shell(line, { place, cwd, env, pathFirst, onOutput })` runs a command line on the machine or in the workspace's container (`Place`) — PowerShell, `sh`, `bash` in WSL, `docker exec` are the host's to choose.
- `exec`, a `CommandRunner`, runs git, docker and the Dev Containers CLI on the machine (`nodeCommandRunner` is one over `child_process`).
- `tools` checks for and installs a tool; `bring` copies ignored files; `checkout` puts a repository at a ref; `container` brings the workspace's container up and remembers it; `secret(name)` reads a variable from the machine's secrets.

## Where it sits

It depends on nothing else in the workspace; `yaml` and `jsonc-parser` read the files.

## Documentation

- [README](https://github.com/ofersadgat/declarative-ai#readme) — the package graph and how the pieces compose

## License

MIT
