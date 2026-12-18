/**
 * Running a project's setup on this machine, and saying beforehand what running it would take.
 *
 * The plan comes from {@link planSetupTarget} — the setup file's target opened for this machine. Each step runs in order, its output streamed; a step with a `check` that already succeeds
 * is skipped; a failing step stops what follows unless it is `optional`. A `use` step is read out of
 * the file it names (`delegates.ts`) and its steps run in its place.
 *
 * Three moments run a plan, each a different part of it:
 * - `create` — the workspace was just made: every step.
 * - `open` — the workspace is opened again: the `when: "open"` steps (and the start commands a `use`
 *   step's file marks so, like a Dev Container's `postStartCommand`).
 * - `again` — a pull changed files: the steps whose `again` names one of them.
 *
 * What it takes from the machine are ports — a shell, the tool installer, Bring, a checkout, a
 * container, the machine's secrets — so the host wires them and a test can stand in for them. The
 * host's shell knows how a line runs in each {@link Place}: natively, in WSL, or in the workspace's
 * container through `docker exec`.
 *
 * A container step (`use: docker`, or `use: devcontainer` with `in: container`) brings the workspace's
 * container up through the container port, which the host remembers; the steps after it run inside —
 * `run` lines in the container's place, `install` through the installer as it works inside a Linux
 * machine (`container.ts`).
 */
import {
  devcontainerPart,
  devcontainerShapeOf,
  githubPart,
  gitlabPart,
  isVersionFile,
  bringSourceOf,
  fillTemplate,
  repositorySourceOf,
  templateNames,
  repositoryUrlOf,
  simpleUsePart,
  useFileOf,
  versionFromFile,
  type DelegateRead,
  type BringStep,
  type DelegatedStep,
  type PlannedStep,
  type SetupStepNeed,
  type UseStep,
} from "./index.js";
import type { CommandRunner } from "./commands.js";
import { containerRefusal, type ContainerOutcome, type ContainerPlace, type ContainerRequest } from "./container.js";
import { removeMatching, writeSetupFile } from "./files.js";
import { patternTest } from "./git.js";

/** Where a step's commands run: on the machine (natively or in WSL — the host knows which), or in the workspace's container. */
export type Place = "machine" | ContainerPlace;

/** How a shell line came out: a failure says why, as a person reads it (`exited 3: no such file`). */
export type ShellOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Run one command line, as a person would type it, in `place` — the host's shell for it (PowerShell
 * on Windows, `sh` elsewhere and in a container, `bash` in WSL). `cwd` is absolute. `pathFirst` are
 * folders a tool was installed in off the PATH, to put first on the machine's own. `onOutput` absent:
 * quiet (a `check`).
 */
export type SetupShell = (
  line: string,
  at: {
    place: Place;
    cwd: string;
    env?: Record<string, string>;
    pathFirst: readonly string[];
    abortSignal?: AbortSignal;
    onOutput?: (text: string) => void;
  },
) => Promise<ShellOutcome>;

/** What a tool request comes to on this machine, as the installer answers it. */
export interface ToolRequestLike {
  tool: string;
  version?: string;
  through?: string;
}

export interface ToolCheckLike {
  known: boolean;
  satisfied: boolean;
  found?: { path: string; version?: string };
  plan?: { method: string; display: string; needsPassword?: boolean };
}

export type ToolEnsureLike =
  | { ok: true; already: boolean; version?: string; path?: string; onPath?: boolean }
  | { ok: false; reason: string; needsPassword?: boolean; command?: string };

/** The tool installer, as the setup uses it: checking for a tool, and installing it when it is not there. */
export interface SetupToolPort {
  check(request: ToolRequestLike): Promise<ToolCheckLike>;
  ensure(request: ToolRequestLike, onOutput: (text: string) => void): Promise<ToolEnsureLike>;
}

/**
 * Bringing a workspace's container up, as the setup uses it — `containerPort` (in `./container`) over
 * docker and the Dev Containers CLI on this machine, or the host's own.
 */
export interface SetupContainerPort {
  /** Make the container a step names, or start the one made before; where the workspace's commands run after it. */
  up(request: ContainerRequest, io: { onOutput: (text: string) => void; abortSignal?: AbortSignal }): Promise<ContainerOutcome>;
  /** The workspace's commands run in `place` from now on: the host remembers it. */
  use(place: ContainerPlace): void | Promise<void>;
  /** The installer for commands that run in `place` — the machine's, or the container's once it is up. */
  tools(place: Place): SetupToolPort;
}

export type SetupPhase = "create" | "open" | "again";

export interface SetupStepEvent {
  index: number;
  label: string;
  status: "running" | "done" | "skipped" | "failed";
  detail?: string;
}

export interface SetupStepResult {
  label: string;
  status: "done" | "skipped" | "failed";
  detail?: string;
}

export interface SetupRunResult {
  ok: boolean;
  steps: SetupStepResult[];
  /** Why it stopped, when it did. */
  reason?: string;
}

/** What reading a plan needs: its files. */
export interface SetupReadContext {
  /** A file of the checkout by its path from the root, or undefined when it is not there. */
  readFile(path: string): Promise<string | undefined>;
  /** Where its commands run, for the few kinds that differ (a venv's paths). */
  os: "mac" | "linux" | "windows" | "wsl";
  /**
   * A variable's value from this machine's secrets — the keychain, the `.env` files, the environment —
   * for a `bring` that writes one. Absent: such a step cannot be looked at beforehand, and fails.
   */
  secret?(name: string): string | undefined;
}

export interface SetupRunContext extends SetupReadContext {
  /** The workspace's root on this machine. */
  dir: string;
  /** Where its commands run as it starts: the machine, or the container a setup brought up before. Absent: the machine. */
  place?: Place;
  /** Runs a command line in a place. */
  shell: SetupShell;
  /** Runs git on the machine, for the files a step writes. */
  exec: CommandRunner;
  tools: SetupToolPort;
  /** Copy files git ignores into the workspace from the machine that has them; the number brought. */
  bring(request: { patterns: string[]; from?: string }): Promise<number>;
  /**
   * Put a repository at a ref in a folder relative to the workspace — a `bring` from a repository, or a
   * CI part's second checkout — and say what it came to. `history: "none"` (a bring's own, never a CI
   * part's): the files at the ref and none of the history, a workspace of their own a new repository
   * with one commit, `base` (as `checkoutRepository` does it).
   */
  checkout(request: { url: string; ref?: string; path: string; history?: "none" }): Promise<string>;
  /**
   * The workspace's container, for a container step; absent, such a step fails saying why. Once one is
   * up, `place` and `tools` are the container's for the steps that follow.
   */
  container?: SetupContainerPort;
  onOutput(text: string): void;
  onStep?(event: SetupStepEvent): void;
  abortSignal?: AbortSignal;
  /** Laid over every command's environment. */
  env?: Record<string, string>;
  /** Folders put first on the PATH of every command (filled as tools off the PATH are installed). */
  pathFirst?: string[];
}

/** How a step reads in a plan or a log. */
export function setupStepLabel(step: PlannedStep | DelegatedStep): string {
  if ("install" in step) return `Install ${step.install}${step.version !== undefined ? ` ${step.version}` : ""}`;
  if ("run" in step) return step.run.split("\n")[0]!;
  if ("bring" in step) {
    const file = step.bring[0]!;
    switch (bringSourceOf(step)) {
      case "data":
        return `Write ${file}`;
      case "template":
        return `Write ${file} with ${templateNames(step.data_template!).join(", ") || "no variables"}`;
      case "env":
        return `Write ${file} from ${step.env!}`;
      default:
        break;
    }
    const repository = repositorySourceOf(step.from);
    if (repository === undefined) return `Bring ${step.bring.join(", ")}`;
    const into = step.bring[0] === "." || step.bring[0] === "./" ? "the workspace" : step.bring[0]!;
    return `Bring ${repository.url}${repository.ref !== undefined ? ` at ${repository.ref}` : ""} into ${into}${step.history === "none" ? " without its history" : ""}`;
  }
  if ("remove" in step) return `Remove ${step.remove.join(", ")}`;
  if ("clone" in step) return `Clone ${step.clone} into ${step.path}`;
  const file = useFileOf(step) ?? (typeof step.fields["image"] === "string" ? step.fields["image"] : undefined);
  const job = typeof step.fields["job"] === "string" ? `#${step.fields["job"]}` : "";
  const inside = step.use === "devcontainer" && step.fields["in"] === "container" ? ", in its container" : "";
  return `Use ${step.use}${file !== undefined ? ` (${file}${job}${inside})` : ""}`;
}

/** Which of a plan's steps a moment runs. */
export function stepsFor(steps: readonly PlannedStep[], phase: SetupPhase, changed: readonly string[] = []): PlannedStep[] {
  if (phase === "create") return [...steps];
  if (phase === "open") return steps.filter((step) => step.when === "open" || "use" in step);
  return steps.filter((step) => (step.again ?? []).some((pattern) => changed.some(patternTest(pattern))));
}

/** A step that brings the workspace's container up: `use: docker`, or `use: devcontainer` with `in: container`. */
export function isContainerStep(step: PlannedStep | UseStep): boolean {
  return "use" in step && (step.use === "docker" || (step.use === "devcontainer" && step.fields["in"] === "container"));
}

/** A Dev Container from a compose file mounts the workspace where its compose file says: not at its own path. */
const COMPOSE_IN_CONTAINER =
  "a Dev Container made from a compose file mounts the workspace where the compose file says, and the setup needs it at its own path — run it on the machine (leave out in: container), or name an image or a Dockerfile.";

const NEEDS_CLI =
  'it builds its container from a Dockerfile, which takes the Dev Containers CLI — put { "install": "devcontainer" } before this step.';

function fieldOf(step: UseStep, name: string): string | undefined {
  const value = step.fields[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The steps a `use` step comes to, read from its file. */
export async function delegatedOf(step: UseStep, ctx: SetupReadContext): Promise<DelegateRead> {
  const file = useFileOf(step);
  switch (step.use) {
    case "github": {
      const path = file!;
      const text = (await ctx.readFile(path)) ?? (await ctx.readFile(`${path.replace(/\/$/, "")}/action.yml`)) ?? (await ctx.readFile(`${path.replace(/\/$/, "")}/action.yaml`));
      if (text === undefined) return { ok: false, problems: [{ path: "file", message: `${path} is not in the checkout.` }] };
      return githubPart(text, step, { action: !/\.ya?ml$/.test(path) || /(^|\/)action\.ya?ml$/.test(path) });
    }
    case "gitlab": {
      const text = await ctx.readFile(file ?? ".gitlab-ci.yml");
      if (text === undefined) return { ok: false, problems: [{ path: "file", message: `${file ?? ".gitlab-ci.yml"} is not in the checkout.` }] };
      return gitlabPart(text, step);
    }
    case "devcontainer": {
      // In its container or on the machine, its features and lifecycle commands are what it comes to;
      // a container step brings the container up first (`runContainerStep`).
      const text = await ctx.readFile(file ?? ".devcontainer/devcontainer.json");
      if (text === undefined) return { ok: false, problems: [{ path: "file", message: `${file ?? ".devcontainer/devcontainer.json"} is not in the checkout.` }] };
      return devcontainerPart(text);
    }
    default: {
      const fileText = file !== undefined ? await ctx.readFile(file) : undefined;
      const packageManager = step.use === "npm" ? await packageManagerIn(ctx) : undefined;
      return simpleUsePart(step, { ...(fileText !== undefined ? { fileText } : {}), ...(packageManager ? { packageManager } : {}), os: ctx.os });
    }
  }
}

async function packageManagerIn(ctx: SetupReadContext): Promise<"npm" | "pnpm" | "yarn" | "bun"> {
  const pkg = await ctx.readFile("package.json");
  const declared = pkg ? /"packageManager"\s*:\s*"(npm|pnpm|yarn|bun)@/.exec(pkg)?.[1] : undefined;
  if (declared === "npm" || declared === "pnpm" || declared === "yarn" || declared === "bun") return declared;
  if ((await ctx.readFile("pnpm-lock.yaml")) !== undefined) return "pnpm";
  if ((await ctx.readFile("yarn.lock")) !== undefined) return "yarn";
  if ((await ctx.readFile("bun.lock")) !== undefined) return "bun";
  return "npm";
}

/** An `install` step's version, read from the file it names when it names one. */
export async function versionWanted(step: { install: string; version?: string }, ctx: SetupReadContext): Promise<string | undefined> {
  if (step.version === undefined) return undefined;
  if (!isVersionFile(step.version)) return step.version;
  const text = await ctx.readFile(step.version);
  return text === undefined ? undefined : versionFromFile(step.version, text, step.install);
}

// ---------------------------------------------------------------------------------------------
// Before running: what it would take
// ---------------------------------------------------------------------------------------------

/** Say, step by step, what running `steps` would take here — looking only, never installing or running. */
export async function needsOf(steps: readonly PlannedStep[], ctx: SetupReadContext & { tools: Pick<SetupToolPort, "check"> }): Promise<SetupStepNeed[]> {
  const out: SetupStepNeed[] = [];
  // Tools an earlier step installs: a container step after `install: docker` is not refused for want of it.
  const installing = new Set<string>();
  const tool = async (req: ToolRequestLike, label: string, source: string | undefined): Promise<void> => {
    const check = await ctx.tools.check(req);
    const base = { label, ...(source !== undefined ? { source } : {}) };
    if (check.satisfied) out.push({ ...base, status: "there", ...(check.found?.version ? { detail: check.found.version } : {}) });
    else if (!check.known && check.found === undefined) out.push({ ...base, status: "cannot", detail: `the installer does not know how to install ${req.tool}` });
    else if (check.plan?.needsPassword === true) out.push({ ...base, status: "password", detail: check.plan.display });
    else if (check.plan !== undefined) out.push({ ...base, status: "installs", detail: check.plan.display });
    else out.push({ ...base, status: "cannot", detail: `nothing on this machine installs ${req.tool}${req.version ? ` ${req.version}` : ""}` });
  };
  for (const step of steps) {
    if ("install" in step) {
      installing.add(step.install.trim().toLowerCase());
      const version = await versionWanted(step, ctx);
      await tool({ tool: step.install, ...(version !== undefined ? { version } : {}) }, setupStepLabel({ ...step, ...(version !== undefined ? { version } : {}) }), step.version !== undefined && isVersionFile(step.version) ? step.version : undefined);
    } else if ("run" in step || "remove" in step) out.push({ label: setupStepLabel(step), status: "runs" });
    else if ("bring" in step) out.push(bringNeed(step, ctx));
    else if (isContainerStep(step)) out.push(await containerNeed(step, ctx, installing));
    else {
      const read = await delegatedOf(step, ctx);
      const source = `${useFileOf(step) ?? step.use}`;
      if (!read.ok) {
        out.push({ label: setupStepLabel(step), status: "cannot", detail: read.problems[0]!.message, source });
        continue;
      }
      for (const inner of read.part.steps) {
        const innerSource = `${source} · ${inner.from}`;
        if ("install" in inner)
          await tool({ tool: inner.install, ...(inner.version !== undefined ? { version: inner.version } : {}), ...(inner.through ? { through: inner.through } : {}) }, setupStepLabel(inner), innerSource);
        else out.push({ label: setupStepLabel(inner), status: "runs", source: innerSource });
      }
      for (const c of read.part.cannot) out.push({ label: c.from, status: "cannot", detail: c.why, source });
    }
  }
  return out;
}

/** What a `bring` would take: a machine's files copied, a repository cloned, or a file written — whose variables must be there. */
function bringNeed(step: BringStep & { via: string[] }, ctx: SetupReadContext): SetupStepNeed {
  const label = setupStepLabel(step);
  const source = bringSourceOf(step);
  if (source === "machine") return { label, status: "brings" };
  if (source === "repository") return { label, status: "writes", detail: step.history === "none" ? "fetches the commit, no history" : "clones" };
  if (source === "data") return { label, status: "writes" };
  const names = source === "env" ? [step.env!] : templateNames(step.data_template!);
  const missing = ctx.secret === undefined ? [] : names.filter((name) => ctx.secret!(name) === undefined);
  if (missing.length > 0) return { label, status: "cannot", detail: missingWords(missing) };
  return { label, status: "writes" };
}

function missingWords(names: readonly string[]): string {
  return `${names.join(", ")} ${names.length === 1 ? "is" : "are"} not set on this machine — in Settings, a .env, or its environment`;
}

/** What a `bring` that writes says, its variables filled in; why it cannot, when one is missing. */
function writtenText(step: BringStep, ctx: SetupRunContext): { ok: true; text: string; secret: boolean } | { ok: false; reason: string } {
  if (step.data !== undefined) return { ok: true, text: step.data, secret: false };
  const lookup = ctx.secret;
  if (lookup === undefined) return { ok: false, reason: "nothing here can look up this machine's secrets." };
  if (step.env !== undefined) {
    const value = lookup(step.env);
    return value === undefined ? { ok: false, reason: missingWords([step.env]) } : { ok: true, text: value, secret: true };
  }
  const filled = fillTemplate(step.data_template!, (name) => lookup(name));
  if (!filled.ok) return { ok: false, reason: missingWords(filled.missing) };
  // A template that names no variable holds nothing secret.
  return { ok: true, text: filled.text, secret: templateNames(step.data_template!).length > 0 };
}

/**
 * What a container step would take: a Mac or Linux machine, Docker, and — for a Dev Container that
 * builds its image — the Dev Containers CLI. Runs, when they are there (or an earlier step installs
 * them); what runs inside cannot be looked at before the container is.
 */
async function containerNeed(step: UseStep & { via: string[] }, ctx: SetupReadContext & { tools: Pick<SetupToolPort, "check"> }, installing: ReadonlySet<string>): Promise<SetupStepNeed> {
  const label = setupStepLabel(step);
  const source = useFileOf(step) ?? `use ${step.use}`;
  const cannot = (detail: string): SetupStepNeed => ({ label, status: "cannot", detail, source });
  const refused = ctx.os === "windows" ? containerRefusal("win32") : ctx.os === "wsl" ? containerRefusal("linux", true) : undefined;
  if (refused !== undefined) return cannot(refused);
  let detail: string;
  if (step.use === "docker") {
    const image = fieldOf(step, "image");
    const file = fieldOf(step, "file");
    if (image === undefined && file === undefined) return cannot("use docker needs an image, or a file (a Dockerfile) to build one from.");
    detail = file !== undefined ? `builds ${file} and runs the workspace inside` : `runs the workspace inside ${image}`;
  } else {
    const path = useFileOf(step)!;
    const text = await ctx.readFile(path);
    if (text === undefined) return cannot(`${path} is not in the checkout.`);
    const read = devcontainerShapeOf(text);
    if (!read.ok) return cannot(read.problems[0]!.message);
    if (read.shape.compose) return cannot(COMPOSE_IN_CONTAINER);
    const cli = installing.has("devcontainer") || (await ctx.tools.check({ tool: "devcontainer" })).satisfied;
    if (!cli && (read.shape.builds || read.shape.image === undefined)) return cannot(NEEDS_CLI);
    detail = cli ? "devcontainer up: the workspace runs in its container, its features and lifecycle commands inside" : `runs the workspace inside ${read.shape.image}, its lifecycle commands inside`;
  }
  if (!installing.has("docker") && !installing.has("docker-desktop") && !(await ctx.tools.check({ tool: "docker" })).satisfied)
    return cannot('Docker is not on this machine — install it (Docker Desktop on a Mac), or put { "install": "docker" } before this step.');
  return { label, status: "runs", detail, source };
}

// ---------------------------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------------------------

/** Run the steps of `phase`, in order, on this machine. */
export async function runSetup(steps: readonly PlannedStep[], ctx: SetupRunContext, phase: SetupPhase = "create", changed: readonly string[] = []): Promise<SetupRunResult> {
  const chosen = stepsFor(steps, phase, changed);
  // A tool found or installed where the PATH does not reach (an nvm version, a keg-only formula): its
  // folder goes first on the PATH of the commands that follow it.
  ctx = { ...ctx, pathFirst: [...(ctx.pathFirst ?? [])] };
  const results: SetupStepResult[] = [];
  for (const [index, step] of chosen.entries()) {
    const label = setupStepLabel(step);
    if (ctx.abortSignal?.aborted === true) return { ok: false, steps: results, reason: "Stopped." };
    ctx.onStep?.({ index, label, status: "running" });
    ctx.onOutput(`\n▸ ${label}\n`);
    let outcome: SetupStepResult;
    try {
      if (step.check !== undefined && (await shell(step.check, ctx, undefined, undefined, true)).ok) {
        outcome = { label, status: "skipped", detail: "already done" };
      } else {
        outcome = await runOne(step, label, ctx, phase);
      }
    } catch (error) {
      outcome = { label, status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    results.push(outcome);
    ctx.onStep?.({ index, label, status: outcome.status, ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}) });
    if (outcome.status === "failed" && step.optional !== true) return { ok: false, steps: results, reason: `${label}: ${outcome.detail ?? "failed"}` };
    if (outcome.status === "failed") ctx.onOutput(`(optional — going on)\n`);
  }
  return { ok: true, steps: results };
}

async function runOne(step: PlannedStep, label: string, ctx: SetupRunContext, phase: SetupPhase): Promise<SetupStepResult> {
  if ("install" in step) {
    const version = await versionWanted(step, ctx);
    if (step.version !== undefined && isVersionFile(step.version) && version === undefined) ctx.onOutput(`${step.version} holds no version for ${step.install}; installing any.\n`);
    return ensure({ tool: step.install, ...(version !== undefined ? { version } : {}) }, label, ctx);
  }
  if ("run" in step) {
    const result = await shell(step.run, ctx, step.cwd, step.env);
    return result.ok ? { label, status: "done" } : { label, status: "failed", detail: result.reason };
  }
  if ("remove" in step) {
    const removed = await removeMatching(ctx.dir, step.remove);
    for (const path of removed) ctx.onOutput(`  removed ${path}\n`);
    return { label, status: "done", detail: removed.length === 0 ? "nothing matched" : `${removed.length} removed` };
  }
  if ("bring" in step) {
    const source = bringSourceOf(step);
    if (source === "data" || source === "template" || source === "env") {
      const written = writtenText(step, ctx);
      if (!written.ok) return { label, status: "failed", detail: written.reason };
      // The text is never said: it may hold a secret.
      await writeSetupFile(ctx.dir, step.bring[0]!, written.text, { exec: ctx.exec, secret: written.secret });
      return { label, status: "done", detail: written.secret ? "written, kept to this machine" : "written" };
    }
    const repository = repositorySourceOf(step.from);
    if (repository !== undefined) {
      const said = await ctx.checkout({ url: repository.url, ...(repository.ref !== undefined ? { ref: repository.ref } : {}), path: step.bring[0]!, ...(step.history !== undefined ? { history: step.history } : {}) });
      return { label, status: "done", detail: said };
    }
    const count = await ctx.bring({ patterns: step.bring, ...(step.from !== undefined ? { from: step.from } : {}) });
    return { label, status: "done", detail: count === 0 ? "nothing matched" : `${count} file${count === 1 ? "" : "s"}` };
  }
  if (isContainerStep(step)) return runContainerStep(step, label, ctx, phase);
  const read = await delegatedOf(step, ctx);
  if (!read.ok) return { label, status: "failed", detail: read.problems.map((p) => p.message).join(" ") };
  for (const skip of read.part.skipped) ctx.onOutput(`  skipped ${skip.from} — ${skip.why}\n`);
  for (const no of read.part.cannot) ctx.onOutput(`  cannot run ${no.from} here — ${no.why}\n`);
  const failed = await runParts(read.part.steps, step, ctx, phase);
  return failed !== undefined ? { label, status: "failed", detail: failed } : { label, status: "done" };
}

/** What a `use` step came to, in order — on opening, only what starts each time. Why the first that failed did, or undefined. */
async function runParts(steps: readonly DelegatedStep[], step: PlannedStep, ctx: SetupRunContext, phase: SetupPhase): Promise<string | undefined> {
  for (const inner of steps) {
    if (phase === "open" && !("run" in inner && inner.when === "open") && step.when !== "open") continue;
    const innerLabel = setupStepLabel(inner);
    ctx.onOutput(`  ▸ ${innerLabel}\n`);
    let r: SetupStepResult;
    if ("install" in inner) r = await ensure({ tool: inner.install, ...(inner.version !== undefined ? { version: inner.version } : {}), ...(inner.through ? { through: inner.through } : {}) }, innerLabel, ctx);
    else if ("clone" in inner) {
      const said = await ctx.checkout({ url: repositoryUrlOf(inner.clone), ...(inner.ref !== undefined ? { ref: inner.ref } : {}), path: inner.path });
      r = { label: innerLabel, status: "done", detail: said };
    } else {
      const result = await shell(inner.run, ctx, inner.cwd, inner.env);
      r = result.ok ? { label: innerLabel, status: "done" } : { label: innerLabel, status: "failed", detail: result.reason };
    }
    if (r.status === "failed") return `${innerLabel}: ${r.detail ?? "failed"}`;
  }
  return undefined;
}

/**
 * A container step: the workspace's container brought up (made, or started again), the workspace's
 * settings on this machine told so, and every step after it run inside — `ctx` is the run's own, so
 * its environment and installer change for what follows.
 *
 * A Dev Container goes through the Dev Containers CLI when the machine has it, which makes the
 * container and runs the features and lifecycle commands itself. Without it, one that names only an
 * image is made as `use: docker` makes one, its `initializeCommand` run on the machine before and the
 * rest of what it comes to (features as installs, lifecycle commands as runs) run inside after.
 */
async function runContainerStep(step: UseStep & { via: string[] }, label: string, ctx: SetupRunContext, phase: SetupPhase): Promise<SetupStepResult> {
  const failed = (detail: string): SetupStepResult => ({ label, status: "failed", detail });
  const port = ctx.container;
  if (port === undefined) return failed("nothing here can bring a container up for this workspace.");
  const io = { onOutput: ctx.onOutput, ...(ctx.abortSignal !== undefined ? { abortSignal: ctx.abortSignal } : {}) };
  // The machine's own, whichever place the steps before this one ran in.
  const machine: Place = "machine";
  let up: ContainerOutcome;
  let inside: DelegatedStep[] = [];
  if (step.use === "docker") {
    const image = fieldOf(step, "image");
    const file = fieldOf(step, "file");
    up = await port.up({ kind: "docker", ...(image !== undefined ? { image } : {}), ...(file !== undefined ? { file } : {}) }, io);
  } else {
    const path = useFileOf(step)!;
    const text = await ctx.readFile(path);
    if (text === undefined) return failed(`${path} is not in the checkout.`);
    const read = devcontainerShapeOf(text);
    if (!read.ok) return failed(read.problems.map((p) => p.message).join(" "));
    if (read.shape.compose) return failed(COMPOSE_IN_CONTAINER);
    const cli = await port.tools(machine).check({ tool: "devcontainer" });
    if (cli.satisfied && cli.found !== undefined) {
      up = await port.up({ kind: "devcontainer", file: path, text, cli: cli.found.path }, io);
    } else if (read.shape.image !== undefined && !read.shape.builds) {
      const part = devcontainerPart(text);
      if (!part.ok) return failed(part.problems.map((p) => p.message).join(" "));
      for (const skip of part.part.skipped) ctx.onOutput(`  skipped ${skip.from} — ${skip.why}\n`);
      const before = part.part.steps.filter((one) => one.from.startsWith("initializeCommand"));
      inside = part.part.steps.filter((one) => !one.from.startsWith("initializeCommand"));
      // `initializeCommand` is the machine's, before the container is made.
      if (phase === "create") {
        const onMachine: SetupRunContext = { ...ctx, place: machine, tools: port.tools(machine) };
        const wrong = await runParts(before, step, onMachine, phase);
        if (wrong !== undefined) return failed(wrong);
      }
      ctx.onOutput("  the Dev Containers CLI is not on this machine: the container is made with docker, its lifecycle commands run inside\n");
      up = await port.up({ kind: "docker", image: read.shape.image, ...(read.shape.user !== undefined ? { user: read.shape.user } : {}), env: read.shape.containerEnv, from: "devcontainer" }, io);
    } else return failed(NEEDS_CLI);
  }
  if (!up.ok) return failed(up.reason);
  await port.use(up.place);
  ctx.place = up.place;
  ctx.tools = port.tools(up.place);
  ctx.os = "linux";
  ctx.onOutput(`  the workspace's commands run in ${up.place.container} from here on\n`);
  const wrong = await runParts(inside, step, ctx, phase);
  if (wrong !== undefined) return failed(wrong);
  return { label, status: "done", detail: `in ${up.place.container}` };
}

async function ensure(request: ToolRequestLike, label: string, ctx: SetupRunContext): Promise<SetupStepResult> {
  const result = await ctx.tools.ensure(request, ctx.onOutput);
  if (result.ok) {
    if (result.onPath === false && result.path !== undefined) {
      const folder = result.path.replace(/[\\/][^\\/]*$/, "");
      if (folder !== "" && !(ctx.pathFirst ?? []).includes(folder)) ctx.pathFirst?.push(folder);
    }
    return { label, status: result.already ? "skipped" : "done", ...(result.already ? { detail: "already there" } : {}) };
  }
  // The installer's reason already says what to run where, when a password is needed there.
  return { label, status: "failed", detail: result.reason };
}

/** One command line in the workspace, through the host's shell for the place it runs in, its output streamed. */
async function shell(
  line: string,
  ctx: SetupRunContext,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
  quiet = false,
): Promise<ShellOutcome> {
  if (!quiet) ctx.onOutput(`$ ${line}\n`);
  return ctx.shell(line, {
    place: ctx.place ?? "machine",
    cwd: cwd === undefined || cwd === "." ? ctx.dir : joinUnder(ctx.dir, cwd),
    ...(ctx.env !== undefined || env !== undefined ? { env: { ...(ctx.env ?? {}), ...(env ?? {}) } } : {}),
    pathFirst: ctx.pathFirst ?? [],
    ...(ctx.abortSignal !== undefined ? { abortSignal: ctx.abortSignal } : {}),
    ...(quiet ? {} : { onOutput: ctx.onOutput }),
  });
}

/** A folder relative to the workspace — a CI part's `../sibling` included — on this machine's separators. */
function joinUnder(root: string, rel: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const parts = root.split(/[\\/]/);
  for (const part of rel.split(/[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join(sep);
}
