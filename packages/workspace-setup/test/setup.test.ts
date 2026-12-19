/**
 * The setup file: reading it (JSON and YAML, every problem with its path), the machine's own `.local`
 * over the committed one, and a target planned for one machine — `target` steps opened, `on` kept,
 * `first` decided.
 */
import { describe, expect, it } from "vitest";
import {
  mergeSetupFiles,
  onFits,
  parseSetupText,
  planSetupTarget,
  readSetupValue,
  fillTemplate,
  templateNames,
  templateParts,
  repositorySourceOf,
  repositoryUrlOf,
  setupFormatOf,
  setupMachineOf,
  setupOsTag,
  setupSchema,
  stepKindOf,
  useFileOf,
  type SetupFile,
  type SetupMachine,
  type UseStep,
} from "../src/index.js";

const ATLAS = {
  version: 1,
  default: [
    { target: "node" },
    { install: "vips" },
    { run: "brew bundle", on: ["macos"] },
    { bring: ".env*.local" },
    { run: "pnpm install", again: ["pnpm-lock.yaml"] },
  ],
  node: [
    { install: "node", version: ".nvmrc" },
    { install: "pnpm", version: "package.json" },
  ],
  environment: [{ first: [{ use: "compose", file: "compose.dev.yml", when: "open" }, { install: "postgres", version: 16 }] }],
  gpu: { on: ["cuda"], steps: [{ install: "cuda", version: "12.4" }] },
};

function read(value: unknown): SetupFile {
  const result = readSetupValue(value);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.file;
}

const LINUX: SetupMachine = { name: "build-01", tags: ["linux", "x64", "ci"] };
const MAC: SetupMachine = { name: "mac-air", tags: ["mac", "arm64"] };

describe("reading a setup file", () => {
  it("reads targets, steps and use fields, keeping a numeric version as text", () => {
    const file = read(ATLAS);
    expect(Object.keys(file.targets)).toEqual(["default", "node", "environment", "gpu"]);
    expect(file.targets["default"]!.steps.map(stepKindOf)).toEqual(["target", "install", "run", "bring", "run"]);
    expect(file.targets["default"]!.steps[3]).toEqual({ bring: [".env*.local"] });
    const first = file.targets["environment"]!.steps[0]!;
    expect("first" in first && first.first[0]).toEqual({ use: "compose", fields: { file: "compose.dev.yml" }, when: "open" });
    expect("first" in first && first.first[1]).toEqual({ install: "postgres", version: "16" });
    expect(file.targets["gpu"]!.on).toEqual(["cuda"]);
  });

  it("reads the same file written as YAML", () => {
    const yaml = [
      "version: 1",
      "default:",
      "  - target: node",
      "  - run: pnpm install",
      "    again: [pnpm-lock.yaml]",
      "node:",
      "  - install: node",
      "    version: .nvmrc",
    ].join("\n");
    const result = parseSetupText(yaml, "yaml");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.file.targets["node"]!.steps).toEqual([{ install: "node", version: ".nvmrc" }]);
  });

  it("accepts comments in the JSON form and says where the text is broken", () => {
    expect(parseSetupText('{ "version": 1, // ok\n "default": [] }', "json").ok).toBe(true);
    const broken = parseSetupText('{ "version": 1, "default": [ }', "json");
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.problems[0]!.path).toBe("(file)");
  });

  it("names every problem with its path", () => {
    const result = readSetupValue({
      version: 2,
      default: [{ run: "x", install: "y" }, { use: "githb" }, { use: "github", job: "build" }, { target: "nope" }, { run: "x", when: "later" }],
      "bad name": [],
      odd: { on: ["linux"] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.problems.map((p) => p.path);
    expect(paths).toEqual(
      expect.arrayContaining(["version", "default[0]", "default[1].use", "default[2].file", "default[3].target", "default[4].when", "bad name", "odd.steps"]),
    );
  });

  it("refuses a field a use kind does not take, and a value outside its choices", () => {
    const result = readSetupValue({ version: 1, default: [{ use: "devcontainer", in: "cloud" }, { use: "nvm", job: "x" }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.map((p) => p.path)).toEqual(["default[0].in", "default[1].job"]);
  });

  it("lets a use kind's own fields share a name with nothing else", () => {
    const file = read({ version: 1, default: [{ use: "make", rule: "setup" }, { use: "github", file: "ci.yml", job: "build", skip: "Deploy" }] });
    expect(file.targets["default"]!.steps).toEqual([
      { use: "make", fields: { rule: "setup" } },
      { use: "github", fields: { file: "ci.yml", job: "build", skip: ["Deploy"] } },
    ]);
  });

  it("finds targets that run each other in a circle", () => {
    const result = readSetupValue({ version: 1, a: [{ target: "b" }], b: [{ first: [{ target: "a" }] }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.some((p) => p.message.includes("circle"))).toBe(true);
  });

  it("knows a file's format by its name and a use step's file by its kind", () => {
    expect(setupFormatOf("setup.json")).toBe("json");
    expect(setupFormatOf("setup.local.yml")).toBe("yaml");
    expect(setupFormatOf("setup.toml")).toBeUndefined();
    const nvm: UseStep = { use: "nvm", fields: {} };
    expect(useFileOf(nvm)).toBe(".nvmrc");
    expect(useFileOf({ use: "nvm", fields: { file: ".node-version" } })).toBe(".node-version");
  });
});

describe("the machine's own file", () => {
  it("replaces a target it names and adds the ones it does not", () => {
    const committed = read(ATLAS);
    const local = read({ version: 1, environment: [{ run: "pg_ctl start", when: "open" }], mine: [{ run: "echo hi" }] });
    const merged = mergeSetupFiles(committed, local)!;
    expect(merged.targets["environment"]!.steps).toEqual([{ run: "pg_ctl start", when: "open" }]);
    expect(merged.targets["mine"]).toBeDefined();
    expect(merged.targets["default"]).toEqual(committed.targets["default"]);
    expect(mergeSetupFiles(undefined, local)).toBe(local);
    expect(mergeSetupFiles(committed, undefined)).toBe(committed);
  });
});

describe("planning a target for a machine", () => {
  it("opens target steps, keeps on, and remembers which targets a step came through", () => {
    const file = read(ATLAS);
    const linux = planSetupTarget(file, "default", LINUX);
    expect(linux.ok && linux.steps.map((s) => [stepKindOf(s), s.via.join(">")])).toEqual([
      ["install", "default>node"],
      ["install", "default>node"],
      ["install", "default"],
      ["bring", "default"],
      ["run", "default"],
    ]);
    const mac = planSetupTarget(file, "default", MAC);
    expect(mac.ok && mac.steps.some((s) => "run" in s && s.run === "brew bundle")).toBe(true);
  });

  it("matches on by tag or by machine name, without case", () => {
    expect(onFits(["LINUX"], LINUX)).toBe(true);
    expect(onFits(["build-01"], LINUX)).toBe(true);
    expect(onFits(["macos", "wsl"], LINUX)).toBe(false);
    expect(onFits(undefined, LINUX)).toBe(true);
  });

  it("keeps a whole target to its machines", () => {
    const file = read(ATLAS);
    expect(planSetupTarget(file, "gpu", LINUX)).toEqual({ ok: true, steps: [] });
    const gpu = planSetupTarget(file, "gpu", { name: "gpu-box", tags: ["linux", "cuda"] });
    expect(gpu.ok && gpu.steps.length).toBe(1);
  });

  it("takes the first alternative the machine can do, and passes a first step's when on", () => {
    const file = read(ATLAS);
    const withDocker = planSetupTarget(file, "environment", LINUX, { canDo: () => true });
    expect(withDocker.ok && withDocker.steps).toEqual([{ use: "compose", fields: { file: "compose.dev.yml" }, when: "open", via: ["environment"] }]);
    const noDocker = planSetupTarget(file, "environment", LINUX, { canDo: (steps) => !steps.some((s) => "use" in s && s.use === "compose") });
    expect(noDocker.ok && noDocker.steps).toEqual([{ install: "postgres", version: "16", via: ["environment"] }]);
  });

  it("says so when nothing in a first can be done, unless the step is optional", () => {
    const file = read({ version: 1, default: [{ first: [{ run: "a", on: ["windows"] }] }], soft: [{ first: [{ run: "a", on: ["windows"] }], optional: true }] });
    const hard = planSetupTarget(file, "default", LINUX);
    expect(hard.ok).toBe(false);
    expect(planSetupTarget(file, "soft", LINUX)).toEqual({ ok: true, steps: [] });
    expect(planSetupTarget(file, "missing", LINUX).ok).toBe(false);
  });

  it("tags where commands run: WSL is its own, not linux and not windows; macos is mac", () => {
    expect(setupOsTag("mac")).toBe("mac");
    expect(setupOsTag("linux")).toBe("linux");
    expect(setupOsTag("windows")).toBe("windows");
    expect(setupOsTag("windows", true)).toBe("wsl");
    const wsl = setupMachineOf({ label: "win-desk", os: "windows", tags: ["gpu"], arch: "x64" }, true);
    expect(wsl).toEqual({ name: "win-desk", tags: ["wsl", "x64", "gpu"] });
    expect(onFits(["linux"], wsl)).toBe(false);
    expect(onFits(["linux", "wsl"], wsl)).toBe(true);
    expect(onFits(["macos"], MAC)).toBe(true);
  });
});

describe("bring from a repository, and remove", () => {
  it("reads a repository from, its ref after '#', and tells a machine apart", () => {
    expect(repositorySourceOf("https://github.com/acme/sdk.git#a1b2c3d")).toEqual({ url: "https://github.com/acme/sdk.git", ref: "a1b2c3d" });
    expect(repositorySourceOf("git@gitlab.com:acme/sdk.git#v2.1.0")).toEqual({ url: "git@gitlab.com:acme/sdk.git", ref: "v2.1.0" });
    expect(repositorySourceOf("file:///srv/sdk")).toEqual({ url: "file:///srv/sdk" });
    expect(repositorySourceOf("mac-air")).toBeUndefined();
    expect(repositorySourceOf(undefined)).toBeUndefined();
    expect(repositoryUrlOf("org/lib")).toBe("https://github.com/org/lib.git");
    expect(repositoryUrlOf("gitlab.com/org/lib")).toBe("https://gitlab.com/org/lib.git");
  });

  it("takes one folder for a repository — the workspace, inside it, or beside it — and patterns for a remove", () => {
    const file = read({
      version: 1,
      default: [
        { bring: ".", from: "https://github.com/acme/template.git#main" },
        { bring: "vendor/sdk", from: "https://github.com/acme/sdk.git#a1b2c3d" },
        { bring: "../lib", from: "git@github.com:acme/lib.git" },
        { remove: ["dist", "*.tmp"] },
        { remove: "/build" },
      ],
    });
    expect(file.targets["default"]!.steps.map(stepKindOf)).toEqual(["bring", "bring", "bring", "remove", "remove"]);
    expect(file.targets["default"]!.steps[4]).toEqual({ remove: ["/build"] });
  });

  it("says what is wrong with a repository's folder or a remove's patterns", () => {
    const result = readSetupValue({
      version: 1,
      default: [
        { bring: ["a", "b"], from: "https://github.com/acme/sdk.git" },
        { bring: "/abs", from: "https://github.com/acme/sdk.git#" },
        { bring: "x/../../y", from: "https://github.com/acme/sdk.git" },
        { bring: "../.env", from: "mac-air" },
        { remove: "." },
        { remove: ["**"] },
        { remove: ".git/hooks" },
        { remove: "../elsewhere" },
        { remove: [] },
      ],
    });
    expect(result.ok).toBe(false);
    const paths = result.ok ? [] : result.problems.map((p) => p.path);
    expect(paths).toEqual([
      "default[0].bring",
      "default[1].from",
      "default[1].bring",
      "default[2].bring",
      "default[3].bring[0]",
      "default[4].remove[0]",
      "default[5].remove[0]",
      "default[6].remove[0]",
      "default[7].remove[0]",
      "default[8].remove",
    ]);
  });
});

describe("bring from a repository without its history", () => {
  it("reads history none on a repository bring, and the schema has it", () => {
    const file = read({ version: 1, default: [{ bring: "task", from: "https://github.com/acme/sdk.git#a1b2c3d", history: "none" }] });
    expect(file.targets["default"]!.steps).toEqual([{ bring: ["task"], from: "https://github.com/acme/sdk.git#a1b2c3d", history: "none" }]);
    const schema = JSON.stringify(setupSchema());
    expect(schema).toContain('"history":{"const":"none"');
  });

  it("says what is wrong with a history", () => {
    const result = readSetupValue({
      version: 1,
      default: [
        { bring: "task", from: "https://github.com/acme/sdk.git#a1b2c3d", history: "all" },
        { bring: ".env", from: "mac-air", history: "none" },
        { bring: ".env.local", history: "none" },
        { bring: ".env", data: "x", history: "none" },
      ],
    });
    expect(result.ok).toBe(false);
    const problems = result.ok ? [] : result.problems;
    expect(problems.map((p) => p.path)).toEqual(["default[0].history", "default[1].history", "default[2].history", "default[3].history"]);
    expect(problems[0]!.message).toContain('history is "none"');
    expect(problems[1]!.message).toContain("needs a repository in from");
  });
});

describe("bring that writes a file", () => {
  it("reads data as it is, a data_template's variables, and env's one name", () => {
    const file = read({
      version: 1,
      default: [
        { bring: ".env.local", data: "PORT=3000\nCOST=${HOME}$5\n" },
        { bring: ".npmrc", data_template: "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n" },
        { bring: ".secrets/token", env: "DEPLOY_TOKEN" },
        { bring: "empty.txt", data: "" },
      ],
    });
    expect(file.targets["default"]!.steps).toEqual([
      { bring: [".env.local"], data: "PORT=3000\nCOST=${HOME}$5\n" },
      { bring: [".npmrc"], data_template: "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n" },
      { bring: [".secrets/token"], env: "DEPLOY_TOKEN" },
      { bring: ["empty.txt"], data: "" },
    ]);
  });

  it("fills a template's variables, keeps $${ as a literal and any other $ as itself, and names what is missing", () => {
    const text = "A=${ONE} B=${TWO} C=${ONE} literal=$${ONE} cost=$5 $";
    expect(templateNames(text)).toEqual(["ONE", "TWO"]);
    const values: Record<string, string> = { ONE: "1", TWO: "2" };
    expect(fillTemplate(text, (n) => values[n])).toEqual({ ok: true, text: "A=1 B=2 C=1 literal=${ONE} cost=$5 $" });
    expect(fillTemplate(text, (n) => (n === "ONE" ? "1" : undefined))).toEqual({ ok: false, missing: ["TWO"] });
    expect(templateParts("x ${nope").ok).toBe(false);
    expect(templateParts("x ${2BAD}").ok).toBe(false);
  });

  it("says what is wrong with a write", () => {
    const result = readSetupValue({
      version: 1,
      default: [
        { bring: "a", data: "x", env: "B" },
        { bring: ["a", "b"], data: "x" },
        { bring: "*.env", data: "x" },
        { bring: "../out", data: "x" },
        { bring: "a", data_template: "${not closed" },
        { bring: "a", env: "not a name" },
        { bring: "a", data: 3 },
        { bring: "a", data: "x", from: "mac-air" },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems.map((p) => p.path)).toEqual([
      "default[0]",
      "default[1].bring",
      "default[2].bring",
      "default[3].bring",
      "default[4].data_template",
      "default[5].env",
      "default[6].data",
      "default[7].from",
    ]);
  });
});
