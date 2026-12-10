import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalGate,
  canonicalModulePath,
  fileApprovals,
  isBuiltInModule,
  moduleHash,
  trustingBuiltIn,
  userFunctionRefsOf,
  watchingForUnapproved,
  type Approvals,
  type UserModules,
  type Vfs,
  type WorkflowBundle,
} from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hw-approvals-"));
  dirs.push(dir);
  return dir;
}

/** A filesystem of the given files, by canonical path. */
function memoryVfs(files: Record<string, string>): Vfs {
  const byPath = new Map(Object.entries(files).map(([path, text]) => [canonicalModulePath(path), text]));
  return { list: () => [], read: (path) => byPath.get(canonicalModulePath(path)) };
}

describe("the file approval store", () => {
  const key = () => Buffer.from("a machine key of some length");

  it("approves, lists and revokes by canonical path", () => {
    const store = fileApprovals({ file: join(scratch(), "approvals.json"), key });
    store.approve("/work/fn.ts", "h1");
    expect(store.approved("/work/fn.ts")).toBe("h1");
    expect([...store.all()]).toEqual([[canonicalModulePath("/work/fn.ts"), "h1"]]);
    store.revoke("/work/fn.ts");
    expect(store.approved("/work/fn.ts")).toBeUndefined();
  });

  it("does not trust an entry written without the key", () => {
    const file = join(scratch(), "approvals.json");
    const store = fileApprovals({ file, key });
    store.approve("/work/fn.ts", "h1");
    const entries = JSON.parse(readFileSync(file, "utf8")) as Record<string, { hash: string; mac: string }>;
    // Point a valid approval at other bytes: the signature covers the path and the hash together.
    entries[canonicalModulePath("/work/fn.ts")]!.hash = "h2";
    writeFileSync(file, JSON.stringify(entries));
    expect(store.approved("/work/fn.ts")).toBeUndefined();
    expect(store.unverified()).toEqual([canonicalModulePath("/work/fn.ts")]);
  });

  it("never asks for the key while it is empty", () => {
    const store = fileApprovals({
      file: join(scratch(), "none.json"),
      key: () => {
        throw new Error("no key here");
      },
    });
    expect(store.approved("/work/fn.ts")).toBeUndefined();
    expect(store.all().size).toBe(0);
  });
});

describe("the gate", () => {
  const approvals = (map: Record<string, string>): Approvals => ({
    approved: (file) => map[canonicalModulePath(file)],
    approve: () => undefined,
    revoke: () => undefined,
    all: () => new Map(),
    unverified: () => [],
    close: () => undefined,
  });

  it("lets a module run only when approved and unchanged since", () => {
    const vfs = memoryVfs({ "/work/a.ts": "export const a = 1;", "/work/b.ts": "export const b = 2;" });
    const gate = approvalGate(approvals({ [canonicalModulePath("/work/a.ts")]: moduleHash("export const a = 1;"), [canonicalModulePath("/work/b.ts")]: "stale" }), vfs);
    expect(gate("/work/a.ts")).toBe(true);
    expect(gate("/work/b.ts")).toBe(false);
    expect(gate("/work/missing.ts")).toBe(false);
  });

  it("trusts the built-in layer by location only", () => {
    const vfs = memoryVfs({ "/app/builtin/fn.ts": "x", "/app/builtin-evil/fn.ts": "y" });
    const store = trustingBuiltIn(approvals({}), "/app/builtin", vfs);
    expect(isBuiltInModule("/app/builtin/fn.ts", "/app/builtin")).toBe(true);
    expect(store.approved("/app/builtin/fn.ts")).toBe(moduleHash("x"));
    expect(store.approved("/app/builtin-evil/fn.ts")).toBeUndefined();
  });
});

describe("what a bundle reaches, and what the gate withheld", () => {
  it("reads each user function a bundle calls, once", () => {
    const bundle = { states: { a: { op: { functionRef: "user:/work/fn.ts#confidence.score" } }, b: [{ functionRef: "user:/work/fn.ts#confidence.score" }, { functionRef: "user:<body>/x#y" }] } } as unknown as WorkflowBundle;
    expect(userFunctionRefsOf(bundle)).toEqual([{ ref: "user:/work/fn.ts#confidence.score", file: "/work/fn.ts", property: ["confidence", "score"] }]);
  });

  it("tells an unapproved module from a typo, and a shadowed miss from a block", () => {
    const declared: Record<string, string> = { "confidence.score": "/work/fn.ts", "text.trim": "/work/text.ts" };
    const modules = {
      symbols: (dir: string, symbol: readonly string[]) => (dir === "/base" && symbol.join(".") === "text.trim" ? { found: true, file: "/base/text.ts" } : { found: false }),
      openSymbols: (_dir: string, symbol: readonly string[]) => {
        const file = declared[symbol.join(".")];
        return file !== undefined ? { found: true, file } : { found: false };
      },
    } as unknown as UserModules;
    const watch = watchingForUnapproved(modules);
    watch.symbols("/work", ["confidence", "score"]);
    watch.symbols("/work", ["confidence", "nope"]);
    watch.symbols("/work", ["text", "trim"]);
    watch.symbols("/base", ["text", "trim"]);
    expect(watch.withheld()).toEqual([{ symbol: "confidence.score", file: canonicalModulePath("/work/fn.ts") }]);
  });
});
