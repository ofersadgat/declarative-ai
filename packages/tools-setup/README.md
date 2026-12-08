# @declarative-ai/tools-setup

Installing the tools a machine needs the way it already installs them.

A tool put there by Homebrew is updated by Homebrew, one npm installed by npm, a Node.js a version manager keeps by that version manager — so the way is read off where the binary lives rather than guessed. A tool that is not there is installed the recommended way for the machine, or through an install menu when its installer needs something first ("npm — needs Node.js: fnm, nvm, mise").

```bash
npm i @declarative-ai/tools-setup
```

## What is in it

- `catalog` — each tool by each installer's name for it (`TOOL_PACKAGES`, `GIT_CLI_PACKAGES`, `toolPackageOf`).
- `locate` — where a binary is and which installers are here: file checks on this machine, or one `sh` inside a guest (a WSL distro, a container).
- `origin` — how a tool got where it is.
- `plan` — what installs, updates or brings it to a version from here (`installPlans`, `toolPlans`, `managerPlan`), each as the command a person would type.
- `runPlan` — running one, its output streamed (`runPlan`, `runInstall`).
- `version` — what a tool says it is, and whether that is what was asked (`runVersion`, `versionSatisfies`).
- `tool` — a request for a tool at a version: `checkTool` looks, `ensureTool` installs.
- `chain` — the install menu, step by step (`installChoicesOf`, `shownChoices`, `runChoice`).
- `shellEnv` — the PATH and variables the person's own terminal has, which a GUI process may not.

## Ports

Programs run through a `CommandRunner` the host hands in, already bound to where the tool is; `guest: true` says that is a Linux machine reached only through a command (a WSL distro, a container), so it is looked at with `sh` rather than this process's file system. `nodeCommandRunner` is one over `child_process`.

## Where it sits

It depends on nothing else in the workspace, and on nothing outside it.

## Documentation

- [README](https://github.com/ofersadgat/declarative-ai#readme) — the package graph and how the pieces compose

## License

MIT
