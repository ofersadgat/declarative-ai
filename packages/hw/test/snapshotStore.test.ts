import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSnapshot, loadBundle, loadSnapshot, pinnedSnapshot, snapshotHash, snapshotModules, snapshotUiFunctions, type StateDef } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const files: Record<string, StateDef> = {
  s: { operation: { function: "go", args: {} }, children: { work: { state: "lib/w" } }, transitions: [{ to: "work", when: ".operation.output.go" }] },
  "lib/w": { operation: { function: "work", args: {} } },
};

describe("the snapshot store", () => {
  it("writes a bundle under its hash once, and reads back the same bundle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-snapshots-"));
    dirs.push(dir);
    const bundle = loadBundle(files, "s");
    const first = await ensureSnapshot(dir, bundle);
    expect(first.hash).toBe(snapshotHash(bundle));
    expect(first.created).toBe(true);
    const again = await ensureSnapshot(dir, loadBundle(files, "s"));
    expect(again).toMatchObject({ hash: first.hash, created: false });
    const back = loadSnapshot(dir, first.hash);
    expect(snapshotHash(back)).toBe(first.hash);
    expect(Object.keys(back.states).sort()).toEqual(Object.keys(bundle.states).sort());
    expect(pinnedSnapshot(dir, first.hash)).toBe(pinnedSnapshot(dir, first.hash));
    expect(snapshotModules(dir, first.hash).size).toBe(0);
    expect(snapshotUiFunctions(dir, first.hash).size).toBe(0);
  });

  it("refuses a hash it does not hold", () => {
    const dir = mkdtempSync(join(tmpdir(), "hw-snapshots-"));
    dirs.push(dir);
    expect(() => loadSnapshot(dir, "nope")).toThrow(/not found/);
  });
});
