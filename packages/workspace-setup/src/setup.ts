/**
 * A workspace's setup file — `setup.json`, or `setup.yaml`, in a folder the host chooses (JaiRA keeps it in
 * `.jaira/`) — read as named TARGETS, and a target planned for one machine as the flat list of things
 * that machine has to do.
 *
 * ## What the file says
 *
 * `version` is the file's format (this code reads 1). Every other key is a target: a list of steps,
 * or `{ on, steps }` to keep the whole target to some machines. `default` is what a new workspace
 * runs; any other target runs when a step names it (`{ "target": "node" }`) or a workflow asks for
 * it as its environment.
 *
 * A step does exactly one thing, named by its one kind key:
 *
 * - `install` — a tool or a package, at an optional `version` (a version, or a file that holds one:
 *   `.nvmrc`, `.python-version`, `package.json` for its `packageManager`). The tool installer decides
 *   HOW on each machine, going through whatever installed it there before.
 * - `target` — runs another target of the file.
 * - `use` — hands over to something that already describes setup, with that thing's settings in
 *   their own fields: `{ "use": "github", "file": ".github/workflows/ci.yml", "job": "build",
 *   "through": "Build deps" }`. {@link USE_KINDS} lists what is understood and which fields each takes.
 * - `run` — a command, in the workspace (or `cwd` under it).
 * - `bring` — files git ignores (`.env*.local`), copied from a machine that has them, to the same
 *   paths. Or, when `from` is a git repository (`https://github.com/acme/sdk.git#v2.1.0`, its ref after
 *   `#`: a commit, a tag or a branch), that repository at that ref, put where `bring` names: a missing
 *   or empty folder becomes its checkout, and a folder that is already there — the workspace itself,
 *   `"."` — has the repository's files written into it. With `history: "none"` it brings the files at the ref
 *   and none of the history: where they make a workspace of their own, the folder becomes a new
 *   repository with one commit, `base`, and no remote. Or what the step itself says, to the one
 *   file `bring` names: `data` as it is, a `data_template` with each `${NAME}` filled from the
 *   machine's secrets, or `env`, one variable's value as the whole file.
 * - `remove` — files and folders of the workspace, by pattern, removed: the same on every machine,
 *   with no shell.
 * - `first` — alternatives; the first one this machine can do is the one that runs.
 *
 * And any step may say `on` (machine tags — `macos`, `linux`, `windows`, `wsl`, an architecture, a
 * tag of the person's — or machine names; any one matching is enough), `when: "open"` (each time the
 * workspace opens, rather than once when it is made), `again` (files whose change after a pull runs
 * it again), `check` (a command that succeeds when the step is already done) and `optional` (its
 * failure does not stop what follows).
 *
 * ## `.local`
 *
 * `setup.local.json` (or `.yaml`) sits beside it, uncommitted, for one machine: a target it
 * names REPLACES the committed one of that name, and a new name adds a target. Nothing finer — a
 * merge of step lists would need every step to have an identity, and a replaced target is easy to
 * read in one place.
 *
 * ## Failures are values
 *
 * As in `structured.ts`: a broken file is the moment a person most needs to be told where, so parsing
 * returns every problem with the path to it (`default[2].use`) rather than throwing at the first.
 */
import { parseDocument, type TextSpot } from "./parse.js";

/** The format version this code reads and writes. */
export const SETUP_FORMAT_VERSION = 1;

/** The target a new workspace runs. */
export const DEFAULT_TARGET = "default";

/**
 * The target a workflow's task runs on its machine before it starts, when the workflow's root state
 * names none with its `setup` key (`environment` is already a state key, for operation defaults).
 */
export const ENVIRONMENT_TARGET = "environment";

/** Keys at the top of the file that are not targets. `$schema` lets an editor find the schema. */
const RESERVED_KEYS = new Set(["version", "$schema"]);

/** What a step may say besides what it does. */
export interface SetupStepCommon {
  /** Machine tags or names, any one of which lets the step run there. Absent: every machine. */
  on?: string[];
  /** `open`: each time the workspace opens. Absent: once, when the workspace is made. */
  when?: "open";
  /** Files, relative to the workspace, whose change after a pull runs the step again. */
  again?: string[];
  /** A command that succeeds when the step is already done; the step is skipped then. */
  check?: string;
  /** Its failure is reported and the setup goes on. */
  optional?: boolean;
}

export interface InstallStep extends SetupStepCommon {
  install: string;
  /** A version (`22`, `22.11`, `>=9`), or a file that holds one. Absent: any version. */
  version?: string;
}

export interface TargetStep extends SetupStepCommon {
  target: string;
}

export interface RunStep extends SetupStepCommon {
  run: string;
  /** A folder under the workspace to run it in. */
  cwd?: string;
  env?: Record<string, string>;
}

export interface BringStep extends SetupStepCommon {
  /**
   * Patterns of files git ignores, relative to the workspace. With a repository `from`: the one folder
   * it goes in, relative to the workspace (`.` is the workspace itself, `../lib` beside it).
   */
  bring: string[];
  /**
   * The machine to bring them from — absent: the one the code came from, else the one that changed
   * them last — or a git repository, at the ref after its `#` ({@link repositorySourceOf}).
   */
  from?: string;
  /**
   * With a repository `from`: bring the files at the ref and none of the history. Where they make a
   * workspace of their own — a missing or empty folder, or one with no `.git` — the folder becomes a
   * NEW repository with one commit, `base`, and no remote, so `git diff base` is everything done in it
   * since. An agent benchmark wants this: a workspace at a commit that cannot see what came after it.
   */
  history?: "none";
  /** Text written, as it is, to the one file `bring` names. */
  data?: string;
  /**
   * Text written to the one file `bring` names, each `${NAME}` in it filled from this machine's
   * secrets ({@link templateParts}); `$${` is a literal `${`.
   */
  data_template?: string;
  /** A variable whose value, from this machine's secrets, is the whole of the one file `bring` names. */
  env?: string;
}

/**
 * Where a `bring` takes what it puts in the workspace: a machine's ignored files, a repository, or
 * what the step itself says — `data` as it is, a `data_template` filled in, or one variable's value.
 */
export type BringSource = "machine" | "repository" | "data" | "template" | "env";

export function bringSourceOf(step: BringStep): BringSource {
  if (step.data !== undefined) return "data";
  if (step.data_template !== undefined) return "template";
  if (step.env !== undefined) return "env";
  return repositorySourceOf(step.from) !== undefined ? "repository" : "machine";
}

/** A variable's name, as `env` and a template's `${NAME}` take one. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A template read: its literal text and the variables between, in order; or what is wrong with it. */
export type TemplateRead = { ok: true; parts: (string | { name: string })[] } | { ok: false; message: string };

/** Read a `data_template`: `${NAME}` is a variable, `$${` a literal `${`, any other `$` itself. */
export function templateParts(text: string): TemplateRead {
  const parts: (string | { name: string })[] = [];
  let literal = "";
  let at = 0;
  while (at < text.length) {
    if (text.startsWith("$${", at)) {
      literal += "${";
      at += 3;
    } else if (text.startsWith("${", at)) {
      const end = text.indexOf("}", at + 2);
      const name = end < 0 ? undefined : text.slice(at + 2, end);
      if (name === undefined) return { ok: false, message: "A '${' here is not closed; write $${ for a '${' of its own." };
      if (!VARIABLE_NAME.test(name)) return { ok: false, message: `\${${name}} is not a variable's name: letters, digits and '_', not starting with a digit.` };
      if (literal !== "") parts.push(literal);
      literal = "";
      parts.push({ name });
      at = end + 1;
    } else {
      literal += text[at]!;
      at++;
    }
  }
  if (literal !== "") parts.push(literal);
  return { ok: true, parts };
}

/** The variables a template names, each once, in the order they first appear. */
export function templateNames(text: string): string[] {
  const read = templateParts(text);
  if (!read.ok) return [];
  return [...new Set(read.parts.flatMap((part) => (typeof part === "string" ? [] : [part.name])))];
}

/** A template filled in from `value`; the names that have none, when any lack one. */
export function fillTemplate(text: string, value: (name: string) => string | undefined): { ok: true; text: string } | { ok: false; missing: string[] } {
  const read = templateParts(text);
  if (!read.ok) throw new Error(read.message);
  const missing = templateNames(text).filter((name) => value(name) === undefined);
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, text: read.parts.map((part) => (typeof part === "string" ? part : value(part.name)!)).join("") };
}

export interface RemoveStep extends SetupStepCommon {
  /** Patterns of files and folders, relative to the workspace, as `bring` writes them. */
  remove: string[];
}

export interface FirstStep extends SetupStepCommon {
  first: SetupStep[];
}

export interface UseStep extends SetupStepCommon {
  use: UseKind;
  /** The kind's own fields, checked against {@link USE_KINDS}. */
  fields: Record<string, string | string[]>;
}

export type SetupStep = InstallStep | TargetStep | RunStep | BringStep | RemoveStep | FirstStep | UseStep;

export interface SetupTarget {
  /** Machine tags or names the whole target is kept to. */
  on?: string[];
  steps: SetupStep[];
}

export interface SetupFile {
  version: number;
  targets: Record<string, SetupTarget>;
}

/** One field a `use` kind takes: a single string, or a list of them. */
interface UseField {
  kind: "string" | "list";
  /** What it means, for the schema and for the person reading a refusal. */
  about: string;
  /** Allowed values, when there are only a few. */
  values?: readonly string[];
}

interface UseKindSpec {
  about: string;
  fields: Record<string, UseField>;
  /** The fields that must be present. */
  required?: readonly string[];
  /** The file it reads when `file` is not given. */
  defaultFile?: string;
}

const FILE = (about: string): UseField => ({ kind: "string", about });

/**
 * What `use` hands over to. A version manager or an environment tool reads its usual file unless
 * `file` names another; a CI kind takes one PART of a CI file, not a whole job.
 */
export const USE_KINDS = {
  devcontainer: {
    about: "A Dev Container: on the machine, its features become installs and its lifecycle commands become steps; in its container, the workspace's commands run inside it.",
    fields: {
      file: FILE("The devcontainer.json to read."),
      in: { kind: "string", about: "Where it runs: on the machine itself (the default), or inside its container on that machine (Mac and Linux), the workspace mounted at the same path.", values: ["machine", "container"] },
    },
    defaultFile: ".devcontainer/devcontainer.json",
  },
  github: {
    about: "Part of a GitHub Actions workflow job, or a composite action: setup actions become installs, run lines become steps.",
    fields: {
      file: FILE("A workflow file, or a composite action's folder (.github/actions/setup)."),
      job: FILE("The job, in a workflow file."),
      from: FILE("The first step to take, by name or id."),
      through: FILE("The last step to take, by name or id."),
      skip: { kind: "list", about: "Steps to leave out, by name or id." },
    },
    required: ["file"],
  },
  gitlab: {
    about: "Part of a GitLab CI job — a hidden one like .setup too: its before_script, script, or both.",
    fields: {
      file: FILE("The CI file."),
      job: FILE("The job, hidden or not."),
      part: { kind: "string", about: "Which of the job's scripts.", values: ["before_script", "script", "both"] },
    },
    required: ["job"],
    defaultFile: ".gitlab-ci.yml",
  },
  docker: {
    about: "A container on the machine (Mac and Linux), from an image or a Dockerfile, with the workspace mounted at the same path: the steps after it and the commands run for the workspace run inside it.",
    fields: { image: FILE("The image."), file: FILE("A Dockerfile to build it from (its folder is the build context).") },
  },
  compose: {
    about: "Services to start with Docker Compose.",
    fields: { file: FILE("The compose file."), services: { kind: "list", about: "The services; all of them when absent." } },
    defaultFile: "compose.yaml",
  },
  nvm: { about: "Node through nvm.", fields: { file: FILE("The file holding the version.") }, defaultFile: ".nvmrc" },
  fnm: { about: "Node through fnm.", fields: { file: FILE("The file holding the version.") }, defaultFile: ".node-version" },
  pyenv: { about: "Python through pyenv.", fields: { file: FILE("The file holding the version.") }, defaultFile: ".python-version" },
  rbenv: { about: "Ruby through rbenv.", fields: { file: FILE("The file holding the version.") }, defaultFile: ".ruby-version" },
  rustup: { about: "Rust through rustup.", fields: { file: FILE("The toolchain file.") }, defaultFile: "rust-toolchain.toml" },
  mise: { about: "Every tool mise's file lists.", fields: { file: FILE("The mise file.") }, defaultFile: "mise.toml" },
  asdf: { about: "Every tool asdf's file lists.", fields: { file: FILE("The tool-versions file.") }, defaultFile: ".tool-versions" },
  uv: { about: "A Python environment made by uv.", fields: { file: FILE("The project file.") }, defaultFile: "pyproject.toml" },
  poetry: { about: "A Python environment made by Poetry.", fields: { file: FILE("The project file.") }, defaultFile: "pyproject.toml" },
  venv: { about: "A Python venv with a requirements file installed.", fields: { file: FILE("The requirements file.") }, defaultFile: "requirements.txt" },
  conda: { about: "A conda environment.", fields: { file: FILE("The environment file.") }, defaultFile: "environment.yml" },
  bundler: { about: "Ruby gems through Bundler.", fields: { file: FILE("The Gemfile.") }, defaultFile: "Gemfile" },
  nix: { about: "A Nix development shell.", fields: { file: FILE("The flake or shell file.") }, defaultFile: "flake.nix" },
  devbox: { about: "A Devbox environment.", fields: { file: FILE("The devbox file.") }, defaultFile: "devbox.json" },
  shell: {
    about: "A script.",
    fields: { file: FILE("The script."), args: { kind: "list", about: "Its arguments." } },
    required: ["file"],
  },
  make: { about: "A make rule.", fields: { rule: FILE("The rule."), file: FILE("The makefile.") }, required: ["rule"] },
  just: { about: "A just recipe.", fields: { recipe: FILE("The recipe."), file: FILE("The justfile.") }, required: ["recipe"] },
  npm: { about: "A package.json script, through the project's package manager.", fields: { script: FILE("The script.") }, required: ["script"] },
} as const satisfies Record<string, UseKindSpec>;

export type UseKind = keyof typeof USE_KINDS;

export function isUseKind(value: string): value is UseKind {
  return Object.prototype.hasOwnProperty.call(USE_KINDS, value);
}

/** The file a `use` step reads: its `file`, else its kind's usual one. */
export function useFileOf(step: UseStep): string | undefined {
  const file = step.fields["file"];
  if (typeof file === "string") return file;
  const spec: UseKindSpec = USE_KINDS[step.use];
  return spec.defaultFile;
}

/** Which kind of step this is. */
export type SetupStepKind = "install" | "target" | "use" | "run" | "bring" | "remove" | "first";

export function stepKindOf(step: SetupStep): SetupStepKind {
  if ("install" in step) return "install";
  if ("target" in step) return "target";
  if ("use" in step) return "use";
  if ("run" in step) return "run";
  if ("bring" in step) return "bring";
  if ("remove" in step) return "remove";
  return "first";
}

/** A git repository a `bring` takes from, and the ref after its `#`. */
export interface RepositorySource {
  url: string;
  /** A commit, a tag or a branch. Absent: the repository's default branch. */
  ref?: string;
}

/**
 * The repository a `bring` step's `from` names, or undefined when it names a machine. A repository is
 * a URL (`https://`, `ssh://`, `git://`, `file://`), an scp-like address (`git@github.com:acme/sdk.git`)
 * or anything ending in `.git`; what follows its last `#` is the ref.
 */
export function repositorySourceOf(from: string | undefined): RepositorySource | undefined {
  if (from === undefined) return undefined;
  const text = from.trim();
  const hash = text.lastIndexOf("#");
  const url = hash >= 0 ? text.slice(0, hash) : text;
  const ref = hash >= 0 ? text.slice(hash + 1).trim() : undefined;
  const isRepository = /^(https?|ssh|git|file):\/\//i.test(url) || /^[\w.-]+@[\w.-]+:/.test(url) || /\.git\/?$/i.test(url);
  if (!isRepository) return undefined;
  return { url, ...(ref !== undefined && ref !== "" ? { ref } : {}) };
}

/**
 * A CI file's name for another repository (`org/lib`, `gitlab.com/org/lib`) as a URL to clone: GitHub's
 * when no host leads it.
 */
export function repositoryUrlOf(repository: string): string {
  if (repositorySourceOf(repository) !== undefined) return repository;
  const parts = repository.split("/");
  const host = parts.length > 2 && /^[\w.-]+\.[a-z]{2,}$/i.test(parts[0]!) ? parts[0]! : "github.com";
  const project = host === parts[0] ? parts.slice(1).join("/") : repository;
  return `https://${host}/${project}.git`;
}

/**
 * What is wrong with a path a step names, if anything. A `pattern` is gitignore's kind, relative to the
 * workspace (a leading `/` anchors it there), with no `..`. A `folder` a repository goes in is relative,
 * and `..` may lead it, to put it beside the workspace as CI's `../lib`.
 */
function pathProblem(path: string, as: "pattern" | "folder"): string | undefined {
  if (/^([a-z]:|~)/i.test(path) || (as === "folder" && /^[\\/]/.test(path))) return "A path here is relative to the workspace.";
  const parts = path.replace(/\\/g, "/").split("/");
  if (as === "pattern" && parts.includes("..")) return "A path here stays inside the workspace: no '..'.";
  const first = parts.findIndex((part) => part !== "..");
  if (as === "folder" && parts.slice(first < 0 ? parts.length : first).includes("..")) return "'..' may only lead the path, to put it beside the workspace.";
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

/** One thing wrong with a file, and where. */
export interface SetupProblem {
  /** `default[2].use`, `node`, `(file)` — where in the document. */
  path: string;
  message: string;
  /** Where in the text, when the parser itself refused it. */
  spot?: TextSpot;
}

export type SetupRead = { ok: true; file: SetupFile } | { ok: false; problems: SetupProblem[] };

export type SetupFormat = "json" | "yaml";

/** `setup.json` → json, `setup.yaml`/`.yml` → yaml. */
export function setupFormatOf(fileName: string): SetupFormat | undefined {
  if (/\.json$/i.test(fileName)) return "json";
  if (/\.ya?ml$/i.test(fileName)) return "yaml";
  return undefined;
}

/** The names the committed file and the machine's own may have, in the order they are looked for. */
export const SETUP_FILE_NAMES = ["setup.json", "setup.yaml", "setup.yml"] as const;
export const SETUP_LOCAL_FILE_NAMES = ["setup.local.json", "setup.local.yaml", "setup.local.yml"] as const;

/** Parse and check the text of a setup file. */
export function parseSetupText(text: string, format: SetupFormat): SetupRead {
  const parsed = parseDocument(text, format);
  if (!parsed.ok) return { ok: false, problems: [{ path: "(file)", message: parsed.message, ...(parsed.spot ? { spot: parsed.spot } : {}) }] };
  return readSetupValue(parsed.value);
}

const COMMON_KEYS = ["on", "when", "again", "check", "optional"] as const;
const KIND_KEYS = ["install", "target", "use", "run", "bring", "remove", "first"] as const;

/** Check an already-parsed value as a setup file. */
export function readSetupValue(value: unknown): SetupRead {
  const problems: SetupProblem[] = [];
  if (!isRecord(value)) return { ok: false, problems: [{ path: "(file)", message: "A setup file is an object of targets." }] };
  const version = value["version"];
  if (version === undefined) problems.push({ path: "version", message: `Say which format the file is in: "version": ${SETUP_FORMAT_VERSION}.` });
  else if (version !== SETUP_FORMAT_VERSION)
    problems.push({ path: "version", message: `This reads version ${SETUP_FORMAT_VERSION} of the setup file, not ${JSON.stringify(version)}.` });

  const targets: Record<string, SetupTarget> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (RESERVED_KEYS.has(name)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      problems.push({ path: name, message: "A target's name is letters, digits, '.', '_' and '-', starting with a letter or digit." });
      continue;
    }
    const target = readTarget(raw, name, problems);
    if (target) targets[name] = target;
  }
  for (const [name, target] of Object.entries(targets)) checkTargetRefs(target.steps, name, targets, problems);
  for (const cycle of targetCycles(targets)) problems.push({ path: cycle[0]!, message: `These targets run each other in a circle: ${cycle.join(" → ")}.` });
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, file: { version: SETUP_FORMAT_VERSION, targets } };
}

function readTarget(raw: unknown, path: string, problems: SetupProblem[]): SetupTarget | undefined {
  if (Array.isArray(raw)) return { steps: readSteps(raw, path, problems) };
  if (isRecord(raw)) {
    for (const key of Object.keys(raw))
      if (key !== "on" && key !== "steps") problems.push({ path: `${path}.${key}`, message: 'A target is a list of steps, or { "on": [...], "steps": [...] }.' });
    const steps = raw["steps"];
    if (!Array.isArray(steps)) {
      problems.push({ path: `${path}.steps`, message: "A target needs its steps." });
      return undefined;
    }
    const on = readStringList(raw["on"], `${path}.on`, problems);
    return { ...(on ? { on } : {}), steps: readSteps(steps, `${path}.steps`, problems) };
  }
  problems.push({ path, message: 'A target is a list of steps, or { "on": [...], "steps": [...] }.' });
  return undefined;
}

/** Where each step that was read stood in the document, for problems found after reading (an unknown target). */
const stepPaths = new WeakMap<SetupStep, string>();

function readSteps(raw: unknown[], path: string, problems: SetupProblem[]): SetupStep[] {
  const steps: SetupStep[] = [];
  raw.forEach((one, index) => {
    const step = readStep(one, `${path}[${index}]`, problems);
    if (step) {
      stepPaths.set(step, `${path}[${index}]`);
      steps.push(step);
    }
  });
  return steps;
}

function readStep(raw: unknown, path: string, problems: SetupProblem[]): SetupStep | undefined {
  if (!isRecord(raw)) {
    problems.push({ path, message: "A step is an object: { \"run\": \"...\" }, { \"install\": \"node\" }, …" });
    return undefined;
  }
  const kinds = KIND_KEYS.filter((key) => key in raw);
  if (kinds.length === 0) {
    problems.push({ path, message: `A step says what it does with one of ${KIND_KEYS.join(", ")}.` });
    return undefined;
  }
  // `use` owns every other key as its fields, so a field named like a kind (make's old "target") is not a second kind.
  const kind = kinds.includes("use") ? "use" : kinds[0]!;
  if (kind !== "use" && kinds.length > 1) {
    problems.push({ path, message: `A step does one thing; this one says ${kinds.join(" and ")}.` });
    return undefined;
  }
  const common = readCommon(raw, path, problems);
  const own = (allowed: readonly string[]): void => {
    for (const key of Object.keys(raw))
      if (!allowed.includes(key) && !(COMMON_KEYS as readonly string[]).includes(key))
        problems.push({ path: `${path}.${key}`, message: `A ${kind} step has no "${key}".` });
  };
  switch (kind) {
    case "install": {
      own(["install", "version"]);
      const install = readString(raw["install"], `${path}.install`, problems);
      const version = raw["version"] === undefined ? undefined : readVersion(raw["version"], `${path}.version`, problems);
      return install === undefined ? undefined : { ...common, install, ...(version !== undefined ? { version } : {}) };
    }
    case "target": {
      own(["target"]);
      const target = readString(raw["target"], `${path}.target`, problems);
      return target === undefined ? undefined : { ...common, target };
    }
    case "run": {
      own(["run", "cwd", "env"]);
      const run = readString(raw["run"], `${path}.run`, problems);
      const cwd = raw["cwd"] === undefined ? undefined : readString(raw["cwd"], `${path}.cwd`, problems);
      const env = raw["env"] === undefined ? undefined : readEnv(raw["env"], `${path}.env`, problems);
      return run === undefined ? undefined : { ...common, run, ...(cwd !== undefined ? { cwd } : {}), ...(env ? { env } : {}) };
    }
    case "bring": {
      own(["bring", "from", "history", "data", "data_template", "env"]);
      const bring = typeof raw["bring"] === "string" ? [raw["bring"]] : readStringList(raw["bring"], `${path}.bring`, problems);
      const from = raw["from"] === undefined ? undefined : readString(raw["from"], `${path}.from`, problems);
      if (bring && bring.length === 0) problems.push({ path: `${path}.bring`, message: "Say which files to bring." });
      if (bring === undefined || bring.length === 0) return undefined;
      const history = raw["history"] === undefined ? undefined : readHistory(raw["history"], `${path}.history`, problems);
      const writes = (["data", "data_template", "env"] as const).filter((key) => raw[key] !== undefined);
      if (writes.length > 0) {
        if (raw["history"] !== undefined) problems.push({ path: `${path}.history`, message: `history is for a bring from a repository; one that writes ${writes[0]} has none.` });
        return readWrite(raw, path, common, bring, writes, problems);
      }
      if (repositorySourceOf(from) !== undefined) {
        if (/#\s*$/.test(from!)) problems.push({ path: `${path}.from`, message: "Say the ref after '#' — a commit, a tag or a branch — or leave the '#' out for the default branch." });
        if (bring.length !== 1) {
          problems.push({ path: `${path}.bring`, message: 'From a repository, bring names the one folder it goes in ("." for the workspace itself).' });
          return undefined;
        }
        const wrong = pathProblem(bring[0]!, "folder");
        if (wrong !== undefined) problems.push({ path: `${path}.bring`, message: wrong });
      } else {
        if (raw["history"] !== undefined) problems.push({ path: `${path}.history`, message: "history needs a repository in from (https://github.com/acme/sdk.git#v2.1.0); a machine's files have none." });
        for (const [n, one] of bring.entries()) {
          const wrong = pathProblem(one, "pattern");
          if (wrong !== undefined) problems.push({ path: `${path}.bring[${n}]`, message: wrong });
        }
      }
      return { ...common, bring, ...(from !== undefined ? { from } : {}), ...(history !== undefined && repositorySourceOf(from) !== undefined ? { history } : {}) };
    }
    case "remove": {
      own(["remove"]);
      const remove = typeof raw["remove"] === "string" ? [raw["remove"]] : readStringList(raw["remove"], `${path}.remove`, problems);
      if (remove === undefined) return undefined;
      if (remove.length === 0) {
        problems.push({ path: `${path}.remove`, message: "Say which files to remove." });
        return undefined;
      }
      for (const [n, one] of remove.entries()) {
        const at = `${path}.remove[${n}]`;
        const wrong = pathProblem(one, "pattern");
        if (wrong !== undefined) problems.push({ path: at, message: wrong });
        const bare = one.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
        if (bare === "" || bare === "." || /^[*/]+$/.test(bare)) problems.push({ path: at, message: "remove takes some of what is in the workspace, not all of it." });
        if (bare.split("/").includes(".git")) problems.push({ path: at, message: "remove leaves .git alone." });
      }
      return { ...common, remove };
    }
    case "first": {
      own(["first"]);
      const first = raw["first"];
      if (!Array.isArray(first) || first.length === 0) {
        problems.push({ path: `${path}.first`, message: "first takes a list of alternatives." });
        return undefined;
      }
      return { ...common, first: readSteps(first, `${path}.first`, problems) };
    }
    case "use":
      return readUse(raw, path, common, problems);
  }
}

/** A bring's `history`: "none", the one value there is. */
function readHistory(raw: unknown, path: string, problems: SetupProblem[]): "none" | undefined {
  if (raw === "none") return "none";
  problems.push({ path, message: 'history is "none" (the files at the ref, none of its history), or left out for a checkout.' });
  return undefined;
}

/** A `bring` that writes what the step says — `data`, `data_template` or `env` — to the one file it names. */
function readWrite(
  raw: Record<string, unknown>,
  path: string,
  common: SetupStepCommon,
  bring: string[],
  writes: readonly ("data" | "data_template" | "env")[],
  problems: SetupProblem[],
): BringStep | undefined {
  if (writes.length > 1) {
    problems.push({ path, message: `A bring writes one of data, data_template or env; this one says ${writes.join(" and ")}.` });
    return undefined;
  }
  if (raw["from"] !== undefined) problems.push({ path: `${path}.from`, message: `A bring that writes ${writes[0]} takes nothing from elsewhere: leave out from.` });
  if (bring.length !== 1) {
    problems.push({ path: `${path}.bring`, message: `With ${writes[0]}, bring names the one file it writes.` });
    return undefined;
  }
  const file = bring[0]!;
  const wrong = pathProblem(file, "pattern");
  const bare = file.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
  if (wrong !== undefined) problems.push({ path: `${path}.bring`, message: wrong });
  else if (bare === "" || bare === "." || bare.endsWith("/") || /[*?[]/.test(bare)) problems.push({ path: `${path}.bring`, message: `With ${writes[0]}, bring names a file, not a pattern or a folder.` });
  else if (bare.split("/").includes(".git")) problems.push({ path: `${path}.bring`, message: "bring leaves .git alone." });
  const key = writes[0]!;
  const value = raw[key];
  if (typeof value !== "string") {
    problems.push({ path: `${path}.${key}`, message: "This should be some text." });
    return undefined;
  }
  if (key === "data_template") {
    const read = templateParts(value);
    if (!read.ok) problems.push({ path: `${path}.data_template`, message: read.message });
  }
  if (key === "env" && !VARIABLE_NAME.test(value)) problems.push({ path: `${path}.env`, message: "env names a variable: letters, digits and '_', not starting with a digit." });
  return { ...common, bring, [key]: value };
}

function readUse(raw: Record<string, unknown>, path: string, common: SetupStepCommon, problems: SetupProblem[]): UseStep | undefined {
  const use = raw["use"];
  if (typeof use !== "string" || !isUseKind(use)) {
    problems.push({ path: `${path}.use`, message: `use takes one of ${Object.keys(USE_KINDS).join(", ")}.` });
    return undefined;
  }
  const spec: UseKindSpec = USE_KINDS[use];
  const fields: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "use" || (COMMON_KEYS as readonly string[]).includes(key)) continue;
    const field = spec.fields[key];
    if (!field) {
      const known = Object.keys(spec.fields);
      problems.push({ path: `${path}.${key}`, message: `use "${use}" has no "${key}"${known.length ? `; it takes ${known.join(", ")}` : ""}.` });
      continue;
    }
    if (field.kind === "list") {
      const list = typeof value === "string" ? [value] : readStringList(value, `${path}.${key}`, problems);
      if (list) fields[key] = list;
      continue;
    }
    const text = readString(value, `${path}.${key}`, problems);
    if (text === undefined) continue;
    if (field.values && !field.values.includes(text)) {
      problems.push({ path: `${path}.${key}`, message: `"${key}" is one of ${field.values.join(", ")}.` });
      continue;
    }
    fields[key] = text;
  }
  for (const key of spec.required ?? []) if (!(key in raw)) problems.push({ path: `${path}.${key}`, message: `use "${use}" needs "${key}".` });
  return { ...common, use, fields };
}

function readCommon(raw: Record<string, unknown>, path: string, problems: SetupProblem[]): SetupStepCommon {
  const common: SetupStepCommon = {};
  const on = readStringList(raw["on"], `${path}.on`, problems);
  if (on) common.on = on;
  if (raw["when"] !== undefined) {
    if (raw["when"] === "open") common.when = "open";
    else problems.push({ path: `${path}.when`, message: 'when is "open" (each time the workspace opens), or left out (once, when it is made).' });
  }
  const again = typeof raw["again"] === "string" ? [raw["again"]] : readStringList(raw["again"], `${path}.again`, problems);
  if (again) common.again = again;
  if (raw["check"] !== undefined) {
    const check = readString(raw["check"], `${path}.check`, problems);
    if (check !== undefined) common.check = check;
  }
  if (raw["optional"] !== undefined) {
    if (typeof raw["optional"] === "boolean") {
      if (raw["optional"]) common.optional = true;
    } else problems.push({ path: `${path}.optional`, message: "optional is true or false." });
  }
  return common;
}

function readString(value: unknown, path: string, problems: SetupProblem[]): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  problems.push({ path, message: "This should be some text." });
  return undefined;
}

/** A version may be written as a number in YAML or JSON (`22`); it is kept as the text it was. */
function readVersion(value: unknown, path: string, problems: SetupProblem[]): string | undefined {
  if (typeof value === "number") return String(value);
  return readString(value, path, problems);
}

function readStringList(value: unknown, path: string, problems: SetupProblem[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((one) => typeof one === "string")) return value as string[];
  problems.push({ path, message: "This should be a list of text." });
  return undefined;
}

function readEnv(value: unknown, path: string, problems: SetupProblem[]): Record<string, string> | undefined {
  if (isRecord(value) && Object.values(value).every((one) => typeof one === "string")) return value as Record<string, string>;
  problems.push({ path, message: "env is an object of names to text." });
  return undefined;
}

function checkTargetRefs(steps: SetupStep[], path: string, targets: Record<string, SetupTarget>, problems: SetupProblem[]): void {
  steps.forEach((step, index) => {
    const at = stepPaths.get(step) ?? `${path}[${index}]`;
    if ("target" in step && !(step.target in targets)) problems.push({ path: `${at}.target`, message: `There is no target "${step.target}" in the file.` });
    if ("first" in step) checkTargetRefs(step.first, `${at}.first`, targets, problems);
  });
}

/** Targets that end up running themselves, each cycle once. */
function targetCycles(targets: Record<string, SetupTarget>): string[][] {
  const named = (steps: SetupStep[]): string[] =>
    steps.flatMap((step) => ("target" in step ? [step.target] : "first" in step ? named(step.first) : []));
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const walk = (name: string, trail: string[]): void => {
    const at = trail.indexOf(name);
    if (at >= 0) {
      const cycle = [...trail.slice(at), name];
      const key = [...cycle.slice(0, -1)].sort().join(",");
      if (!seen.has(key)) {
        seen.add(key);
        cycles.push(cycle);
      }
      return;
    }
    const target = targets[name];
    if (!target) return;
    for (const next of named(target.steps)) walk(next, [...trail, name]);
  };
  for (const name of Object.keys(targets)) walk(name, []);
  return cycles;
}

/** The machine's own file over the committed one: a target it names replaces that target; a new one is added. */
export function mergeSetupFiles(committed: SetupFile | undefined, local: SetupFile | undefined): SetupFile | undefined {
  if (!committed) return local;
  if (!local) return committed;
  return { version: committed.version, targets: { ...committed.targets, ...local.targets } };
}

// ---------------------------------------------------------------------------------------------
// Planning a target for one machine
// ---------------------------------------------------------------------------------------------

/** What a step's `on` is matched against. */
export interface SetupMachine {
  /** The machine's name, as `on` may name it. */
  name: string;
  /** Its tags, the operating system's among them (`mac`, `linux`, `windows`, or `wsl` where commands run in WSL). */
  tags: readonly string[];
}

/** A step that does something, as it will run on one machine, and which targets led to it. */
export type PlannedStep = Exclude<SetupStep, TargetStep | FirstStep> & {
  /** The targets this step came through, outermost first: `["default", "node"]`. */
  via: string[];
};

export type SetupPlan = { ok: true; steps: PlannedStep[] } | { ok: false; problems: SetupProblem[] };

export interface PlanOptions {
  /**
   * Whether this machine can do a run of steps — what picks a `first` alternative. The planner
   * itself only knows `on`; what is installed, and what can be installed, is the caller's to say.
   * Absent: every alternative whose `on` fits can be done.
   */
  canDo?: (steps: PlannedStep[]) => boolean;
}

/** Other names a person may write for an operating-system tag; the machine's own tag is the value. */
const OS_ALIASES: Record<string, string> = { macos: "mac", darwin: "mac", osx: "mac", win: "windows", win32: "windows" };

function tagKey(tag: string): string {
  const lower = tag.toLowerCase();
  return OS_ALIASES[lower] ?? lower;
}

/** Whether `on` lets a step run on this machine. Tags and names are compared without case, and `macos` is `mac`. */
export function onFits(on: readonly string[] | undefined, machine: SetupMachine): boolean {
  if (!on || on.length === 0) return true;
  const mine = new Set([machine.name.toLowerCase(), ...machine.tags.map(tagKey)]);
  return on.some((one) => mine.has(one.toLowerCase()) || mine.has(tagKey(one)));
}

/** The steps `target` comes to on `machine`, every `target` step opened and every `first` decided. */
export function planSetupTarget(file: SetupFile, target: string, machine: SetupMachine, options: PlanOptions = {}): SetupPlan {
  const problems: SetupProblem[] = [];
  const root = file.targets[target];
  if (!root) return { ok: false, problems: [{ path: target, message: `There is no target "${target}" in the file.` }] };
  if (!onFits(root.on, machine)) return { ok: true, steps: [] };
  const steps = expand(root.steps, [target], target, file, machine, options, problems);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, steps };
}

function expand(
  steps: SetupStep[],
  via: string[],
  path: string,
  file: SetupFile,
  machine: SetupMachine,
  options: PlanOptions,
  problems: SetupProblem[],
): PlannedStep[] {
  const out: PlannedStep[] = [];
  steps.forEach((step, index) => {
    const at = `${path}[${index}]`;
    if (!onFits(step.on, machine)) return;
    if ("target" in step) {
      const next = file.targets[step.target];
      if (!next) {
        problems.push({ path: `${at}.target`, message: `There is no target "${step.target}" in the file.` });
        return;
      }
      if (via.includes(step.target)) {
        problems.push({ path: `${at}.target`, message: `${[...via, step.target].join(" → ")} runs itself.` });
        return;
      }
      if (!onFits(next.on, machine)) return;
      out.push(...inherit(expand(next.steps, [...via, step.target], step.target, file, machine, options, problems), step));
      return;
    }
    if ("first" in step) {
      for (const [n, alternative] of step.first.entries()) {
        if (!onFits(alternative.on, machine)) continue;
        const scratch: SetupProblem[] = [];
        const planned = expand([alternative], via, `${at}.first[${n}]`, file, machine, options, scratch);
        if (scratch.length > 0) {
          problems.push(...scratch);
          return;
        }
        if (options.canDo && !options.canDo(planned)) continue;
        out.push(...inherit(planned, step));
        return;
      }
      if (!step.optional)
        problems.push({ path: `${at}.first`, message: `Nothing in this first can be done on ${machine.name}.` });
      return;
    }
    out.push({ ...step, via: [...via] } as PlannedStep);
  });
  return out;
}

/** A `target` or `first` step's own `when`, `again` and `optional` pass to the steps it opens into. */
function inherit(steps: PlannedStep[], from: SetupStepCommon): PlannedStep[] {
  return steps.map((step) => ({
    ...step,
    ...(from.when && !step.when ? { when: from.when } : {}),
    ...(from.again && !step.again ? { again: from.again } : {}),
    ...(from.optional && !step.optional ? { optional: true } : {}),
  }));
}

/**
 * The operating-system tag a setup step matches, from where its commands run: the machine's own OS
 * tag (`mac`, `linux`, `windows`), except that a Windows machine whose commands run in WSL is `wsl` —
 * its own tag, matching neither `windows` nor `linux`; `["linux", "wsl"]` says either.
 */
export function setupOsTag(os: "windows" | "mac" | "linux", wsl = false): "mac" | "linux" | "windows" | "wsl" {
  if (os === "windows") return wsl ? "wsl" : "windows";
  return os;
}

/** The tags a machine's setup steps are matched against: its OS tag (as {@link setupOsTag}), its architecture, and its person's tags. */
export function setupMachineOf(machine: { label: string; os: "windows" | "mac" | "linux"; tags: readonly string[]; arch?: string }, wsl = false): SetupMachine {
  const tags = [setupOsTag(machine.os, wsl), ...(machine.arch ? [machine.arch] : []), ...machine.tags];
  return { name: machine.label, tags: [...new Set(tags)] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------
// The schema an editor holds the file to
// ---------------------------------------------------------------------------------------------

/** The setup file as JSON Schema (draft-07), for the editor's checking and completion. */
export function setupSchema(): Record<string, unknown> {
  const text = { type: "string" };
  const list = { type: "array", items: text };
  const textOrList = { oneOf: [text, list] };
  const common = {
    on: { ...list, description: "machine tags (mac, linux, windows, wsl, an architecture, your own) or machine names; any one fits" },
    when: { const: "open", description: "each time the workspace opens; left out: once, when it is made" },
    again: { ...textOrList, description: "files whose change after a pull runs this step again" },
    check: { ...text, description: "a command that succeeds when this step is already done" },
    optional: { type: "boolean", description: "its failure does not stop what follows" },
  };
  const step = (kind: string, own: Record<string, unknown>, required: string[], description: string): Record<string, unknown> => ({
    type: "object",
    description,
    properties: { ...own, ...common },
    required: [kind, ...required],
    additionalProperties: false,
  });
  const uses = Object.entries(USE_KINDS).map(([kind, spec]) => {
    const fields: Record<string, unknown> = {};
    for (const [name, field] of Object.entries((spec as UseKindSpec).fields)) {
      fields[name] = field.kind === "list" ? { ...textOrList, description: field.about } : { ...text, ...(field.values ? { enum: [...field.values] } : {}), description: field.about };
    }
    return step("use", { use: { const: kind, description: (spec as UseKindSpec).about }, ...fields }, [...((spec as UseKindSpec).required ?? [])], (spec as UseKindSpec).about);
  });
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "Project setup",
    description: "How a workspace of this project is set up on a machine: named targets of steps (decision 0027).",
    type: "object",
    properties: {
      $schema: text,
      version: { const: SETUP_FORMAT_VERSION, description: "the file's format" },
    },
    required: ["version"],
    additionalProperties: { $ref: "#/definitions/target" },
    definitions: {
      target: {
        description: "a list of steps, or { on, steps } to keep the whole target to some machines",
        oneOf: [
          { type: "array", items: { $ref: "#/definitions/step" } },
          { type: "object", properties: { on: common.on, steps: { type: "array", items: { $ref: "#/definitions/step" } } }, required: ["steps"], additionalProperties: false },
        ],
      },
      step: {
        oneOf: [
          step("install", { install: { ...text, description: "a tool or a package" }, version: { oneOf: [text, { type: "number" }], description: "a version, or a file that holds one (.nvmrc, package.json)" } }, [], "install a tool or a package"),
          step("target", { target: { ...text, description: "another target of this file" } }, [], "run another target"),
          step("run", { run: text, cwd: { ...text, description: "a folder under the workspace" }, env: { type: "object", additionalProperties: text } }, [], "run a command in the workspace"),
          step(
            "bring",
            {
              bring: { ...textOrList, description: 'patterns of files git ignores; from a repository, the folder it goes in ("." is the workspace)' },
              from: { ...text, description: "the machine to bring them from, or a git repository with its ref after '#' (https://github.com/acme/sdk.git#v2.1.0)" },
              history: {
                const: "none",
                description: "with a repository from: the files at the ref and none of the history; a workspace of its own becomes a new repository with one commit, base, and no remote",
              },
              data: { ...text, description: "text written, as it is, to the one file bring names" },
              data_template: { ...text, description: "text written to the one file bring names, each ${NAME} filled from this machine's secrets ($${ is a literal ${)" },
              env: { ...text, description: "a variable whose value, from this machine's secrets, is the whole of the one file bring names" },
            },
            [],
            "copy files git ignores from a machine that has them, put a git repository at a ref in a folder, or write a file",
          ),
          step("remove", { remove: { ...textOrList, description: "patterns of files and folders in the workspace" } }, [], "remove files and folders from the workspace, the same on every machine"),
          step("first", { first: { type: "array", minItems: 1, items: { $ref: "#/definitions/step" } } }, [], "the first alternative this machine can do"),
          ...uses,
        ],
      },
    },
  };
}
