/**
 * A second host: the smallest app that runs a workflow's own code on declarative-ai alone — the
 * approval store in a JSON file, the module pair, the freeze and the snapshot store from hw, and a UI
 * function read by hw-ui — with nothing of JaiRA's. What JaiRA does with a database, a simulation
 * overlay and a window, this does with a scratch folder; if it works here, the generic half is whole.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvalsPending,
  buildUserModules,
  canonicalModulePath,
  ensureSnapshot,
  fileApprovals,
  freezeForRun,
  loadBundle,
  requirePathFor,
  snapshotModules,
  type Vfs,
} from "@declarative-ai/hw";
import { uiFunctionIndex } from "@declarative-ai/hw-ui/node";

/** The disk, as hw reads it. */
const diskVfs: Vfs = {
  list: (dir) => (existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : []),
  read: (path) => (existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : undefined),
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "second-host-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("a second host", () => {
  it("asks before running a module, runs it once approved, and pins what it ran", async () => {
    const functions = join(home, "functions");
    mkdirSync(functions, { recursive: true });
    const file = canonicalModulePath(join(functions, "score.ts"));
    writeFileSync(file, "export function score(x: number): number { return x * 2; }\n");
    const approvals = fileApprovals({ file: join(home, "approvals.json"), key: () => Buffer.from("this host's own key") });
    const searchPath = [canonicalModulePath(functions)];
    const context = { vfs: diskVfs, approvals, searchPath, requirePath: requirePathFor(searchPath), roots: {} };

    // Nobody has agreed to it: the gated index does not see it, and the host is told what to ask.
    let modules = await buildUserModules(context);
    expect(modules.symbols(searchPath[0]!, ["score"]).found).toBe(false);
    expect(modules.openSymbols(searchPath[0]!, ["score"]).found).toBe(true);
    const pending = await approvalsPending(modules, [file]);
    expect(pending.map((p) => p.file)).toEqual([file]);
    await expect(freezeForRun(modules, [file])).rejects.toThrow();

    // Approved, and rebuilt: it resolves, and a run freezes it.
    approvals.approve(file, pending[0]!.hash);
    modules = await buildUserModules(context);
    expect(modules.symbols(searchPath[0]!, ["score"])).toMatchObject({ found: true, file });
    const frozen = await freezeForRun(modules, [file]);
    expect([...frozen.hashes.keys()]).toEqual([file]);

    // The run's snapshot keeps the emitted code it ran.
    const bundle = loadBundle({ s: { operation: { function: "score", args: {} } } }, "s");
    const snapshot = await ensureSnapshot(join(home, "snapshots"), bundle, { modules: frozen.emitted });
    expect([...snapshotModules(join(home, "snapshots"), snapshot.hash).keys()]).toEqual([file]);

    // An edit after the approval is a new question, not a silent change.
    writeFileSync(file, "export function score(x: number): number { return x * 3; }\n");
    modules = await buildUserModules(context);
    expect((await approvalsPending(modules, [file]))[0]).toMatchObject({ file, previousHash: pending[0]!.hash });
  });

  it("finds a workflow's own component beside its functions", () => {
    const functions = join(home, "functions");
    mkdirSync(functions, { recursive: true });
    writeFileSync(join(functions, "Hello.tsx"), `export function hello({ who }: { who: string }) { return <b>hello {who}</b>; }\n`);
    const index = uiFunctionIndex([canonicalModulePath(functions)]);
    expect([...index.byName.keys()]).toEqual(["hello"]);
  });
});
