/**
 * A workspace's container, with no Docker: programs that answer as each test says stand in for docker
 * and the Dev Containers CLI. Making one from an image, a Dockerfile or a Dev Container (and using one
 * again), keeping one up, and the setup's container port over them.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  containerNameFor,
  containerPort,
  containerRefusal,
  devcontainerUp,
  dockerUp,
  ensureContainer,
  inspectContainer,
  parseDevcontainerUp,
  type ContainerIo,
} from "../src/container.js";
import { answeringCommands } from "./rig.js";

/**
 * A workspace runs in a container on a Mac or a Linux machine only: what such a host does with its own
 * paths is not something a Windows host can be asked to show, so those cases are left to those hosts.
 */
const POSIX_HOST = process.platform !== "win32";
const BOX = { container: "workspace-1a2b3c4d" } as const;
const NO_SUCH = { code: 1, stderr: "Error: No such object: workspace-1a2b3c4d\n" };

describe("where a container can run", () => {
  it("is refused on a Windows host, and from inside WSL", () => {
    expect(containerRefusal("win32")).toMatch(/Mac or a Linux/);
    expect(containerRefusal("linux", true)).toMatch(/WSL/);
    expect(containerRefusal("darwin")).toBeUndefined();
    expect(containerRefusal("linux")).toBeUndefined();
  });
});

describe("making a workspace's container", () => {
  const spot = { dir: "/w/app", mounts: ["/w/.worktrees/app"] };
  const io = (exec: ReturnType<typeof answeringCommands>, platform = "linux"): ContainerIo => ({ exec, platform, makeDir: () => undefined });
  const name = containerNameFor("/w/app");

  it("names it after the folder, with the prefix the host gives", () => {
    expect(name).toMatch(/^workspace-[0-9a-f]{8}$/);
    expect(containerNameFor("/w/app")).toBe(name);
    expect(containerNameFor("/w/other")).not.toBe(name);
    expect(containerNameFor("/w/app", "jaira")).toBe(name.replace(/^workspace/, "jaira"));
  });

  it("runs an image with the workspace and the other folders at their own paths", async () => {
    const exec = answeringCommands((_command, args) => (args[0] === "inspect" ? NO_SUCH : { stdout: "f00d\n" }));
    const up = await dockerUp(spot, { kind: "docker", image: "node:22" }, io(exec));
    expect(up).toEqual({ ok: true, place: { container: name, from: "docker" }, made: true });
    expect(exec.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      `docker inspect --type container --format {{.State.Running}}\t{{.Config.Image}}\t{{.Name}} ${name}`,
      `docker run -d --name ${name} --init -v /w/app:/w/app -v /w/.worktrees/app:/w/.worktrees/app -w /w/app node:22 sleep infinity`,
    ]);
  });

  it("names its container with the host's prefix", async () => {
    const exec = answeringCommands((_command, args) => (args[0] === "inspect" ? NO_SUCH : {}));
    const up = await dockerUp({ ...spot, prefix: "jaira" }, { kind: "docker", image: "node:22" }, io(exec));
    expect(up).toMatchObject({ ok: true, place: { container: containerNameFor("/w/app", "jaira") } });
  });

  it.runIf(POSIX_HOST)("builds a Dockerfile in its own folder, tagged with the container's name", async () => {
    const exec = answeringCommands((_command, args) => (args[0] === "inspect" ? NO_SUCH : {}));
    const up = await dockerUp(spot, { kind: "docker", file: ".devcontainer/Dockerfile" }, io(exec));
    expect(up.ok).toBe(true);
    expect(exec.calls[0]!.args).toEqual(["build", "-t", name, "-f", "/w/app/.devcontainer/Dockerfile", "/w/app/.devcontainer"]);
    expect(exec.calls.at(-1)!.args.slice(-3)).toEqual([name, "sleep", "infinity"]);
  });

  it("uses the container again: as it is when up, started when stopped, made again from another image", async () => {
    const running = answeringCommands(() => ({ stdout: `true\tnode:22\t/${name}\n` }));
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(running))).toMatchObject({ ok: true, made: false });
    expect(running.calls).toHaveLength(1);

    const stopped = answeringCommands((_command, args) => (args[0] === "inspect" ? { stdout: `false\tnode:22\t/${name}\n` } : {}));
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(stopped))).toMatchObject({ ok: true, made: false });
    expect(stopped.calls.map((call) => call.args[0])).toEqual(["inspect", "start"]);

    const other = answeringCommands((_command, args) => (args[0] === "inspect" ? { stdout: `true\tnode:20\t/${name}\n` } : {}));
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(other))).toMatchObject({ ok: true, made: true });
    expect(other.calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual(["inspect --type", "rm -f", "run -d"]);
  });

  it("says what is wrong: no image, no Docker, Docker not running, a Windows host, WSL", async () => {
    const none = answeringCommands(() => ({}));
    expect(await dockerUp(spot, { kind: "docker" }, io(none))).toMatchObject({ ok: false, reason: expect.stringMatching(/needs an image/) });
    const missing = answeringCommands(() => undefined);
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(missing))).toMatchObject({ ok: false, reason: expect.stringMatching(/Docker is not on this machine/) });
    const down = answeringCommands(() => ({ code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n" }));
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(down))).toMatchObject({ ok: false, reason: expect.stringMatching(/not running/) });
    const windows = answeringCommands(() => ({}));
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, io(windows, "win32"))).toMatchObject({ ok: false, reason: expect.stringMatching(/Mac or a Linux/) });
    expect(windows.calls).toHaveLength(0);
    expect(await dockerUp(spot, { kind: "docker", image: "node:22" }, { ...io(windows), wsl: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/WSL/) });
  });
});

describe("a Dev Container through its CLI", () => {
  const spot = { dir: "/w/app", mounts: ["/w/.worktrees/app"] };
  const text = '{ "build": { "dockerfile": "Dockerfile" }, "remoteUser": "node", "postCreateCommand": "pnpm install" }';

  it.runIf(POSIX_HOST)("hands devcontainer up the project's file laid over at the workspace's own path, and reads the container it made", async () => {
    let override: unknown;
    const exec = answeringCommands((command, args) => {
      if (command === "/opt/bin/devcontainer") {
        override = JSON.parse(readFileSync(args[args.indexOf("--override-config") + 1]!, "utf8"));
        return { stderr: "[1 ms] Start: Run: docker build …\n", stdout: '[2 ms] a log line\n{"outcome":"success","containerId":"0123abcd","remoteUser":"node","remoteWorkspaceFolder":"/w/app"}\n' };
      }
      if (args[0] === "inspect") return { stdout: "true\tvsc-app-123\t/eager_turing\n" };
      return undefined;
    });
    const up = await devcontainerUp(spot, { kind: "devcontainer", file: ".devcontainer/devcontainer.json", text, cli: "/opt/bin/devcontainer" }, { exec, platform: "darwin", makeDir: () => undefined });
    expect(up).toEqual({ ok: true, place: { container: "eager_turing", user: "node", from: "devcontainer" }, made: true });
    expect(exec.calls[0]!.args.slice(0, 5)).toEqual(["up", "--workspace-folder", "/w/app", "--config", "/w/app/.devcontainer/devcontainer.json"]);
    expect(override).toEqual({
      build: { dockerfile: "/w/app/.devcontainer/Dockerfile", context: "/w/app/.devcontainer" },
      remoteUser: "node",
      postCreateCommand: "pnpm install",
      workspaceMount: "source=/w/app,target=/w/app,type=bind",
      workspaceFolder: "/w/app",
      mounts: ["source=/w/.worktrees/app,target=/w/.worktrees/app,type=bind"],
    });
    // The CLI ran the lifecycle commands: nothing here ran them again.
    expect(exec.calls.map((one) => one.command)).toEqual(["/opt/bin/devcontainer", "docker"]);
  });

  it("says why it did not come up, and refuses a workspace put anywhere but its own path", async () => {
    const failed = answeringCommands(() => ({ code: 1, stdout: '{"outcome":"error","message":"Command failed: docker build","description":"…"}\n' }));
    expect(await devcontainerUp(spot, { kind: "devcontainer", file: ".devcontainer/devcontainer.json", text, cli: "devcontainer" }, { exec: failed, platform: "linux", makeDir: () => undefined })).toEqual({
      ok: false,
      reason: "devcontainer up did not make the container: Command failed: docker build",
    });
    const elsewhere = answeringCommands(() => ({ stdout: '{"outcome":"success","containerId":"c1","remoteWorkspaceFolder":"/workspaces/app"}\n' }));
    expect(await devcontainerUp(spot, { kind: "devcontainer", file: ".devcontainer/devcontainer.json", text, cli: "devcontainer" }, { exec: elsewhere, platform: "linux", makeDir: () => undefined })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/at \/workspaces\/app, not at its own path \/w\/app/),
    });
  });

  it("reads the CLI's answer from its last JSON line", () => {
    expect(parseDevcontainerUp('log\n{"outcome":"success","containerId":"abc","remoteUser":"vscode"}\n')).toEqual({ outcome: "success", containerId: "abc", remoteUser: "vscode" });
    expect(parseDevcontainerUp("{not json\n")).toBeUndefined();
  });
});

describe("keeping it up", () => {
  const io = (exec: ReturnType<typeof answeringCommands>): ContainerIo => ({ exec, platform: "linux" });

  it("starts a stopped container, leaves a running one, and says when one is gone", async () => {
    const running = answeringCommands(() => ({ stdout: "true\tnode:22\t/workspace-1a2b3c4d\n" }));
    expect(await ensureContainer(BOX, io(running))).toEqual({ ok: true, started: false });
    const stopped = answeringCommands((_command, args) => (args[0] === "inspect" ? { stdout: "false\tnode:22\t/workspace-1a2b3c4d\n" } : {}));
    expect(await ensureContainer(BOX, io(stopped))).toEqual({ ok: true, started: true });
    expect(stopped.calls.at(-1)!.args).toEqual(["start", "workspace-1a2b3c4d"]);
    const gone = answeringCommands(() => NO_SUCH);
    expect(await ensureContainer(BOX, io(gone))).toMatchObject({ ok: false, reason: expect.stringMatching(/is gone — run the project's setup again/) });
    expect(await inspectContainer("workspace-1a2b3c4d", io(gone))).toEqual({ ok: true, state: "none" });
  });

  it("answers the setup's port: up through docker, the record and the installer the host gives", async () => {
    const recorded: unknown[] = [];
    const exec = answeringCommands((_command, args) => (args[0] === "inspect" ? NO_SUCH : {}));
    const port = containerPort({
      dir: "/w/app",
      prefix: "jaira",
      exec,
      platform: "linux",
      makeDir: () => undefined,
      record: (place) => void recorded.push(place),
      tools: () => ({ check: async () => ({ known: true, satisfied: true }), ensure: async () => ({ ok: true, already: true }) }),
    });
    const up = await port.up({ kind: "docker", image: "alpine:3" }, { onOutput: () => undefined });
    if (!up.ok) throw new Error(up.reason);
    await port.use(up.place);
    expect(recorded).toEqual([{ container: containerNameFor("/w/app", "jaira"), from: "docker" }]);
  });
});
