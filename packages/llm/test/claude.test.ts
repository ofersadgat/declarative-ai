import { describe, expect, it } from "vitest";
import { DEFAULT_MODELS } from "../src/model-catalog.js";
import { CLAUDE_VERSIONS, claudeModelFor, claudeShorts, readMentions, resolveNames, splitNames, type Names } from "../src/names/index.js";

const order = (version: string): number => version.split("-").reduce((sum, part, i) => sum + Number(part) / 100 ** i, 0);

describe("Claude's short names", () => {
  it("are the catalog's families and versions, newest first", () => {
    const found: Record<string, string[]> = {};
    for (const row of DEFAULT_MODELS) {
      const name = row.route === "anthropic" ? /^claude-([a-z]+)-(\d+(?:-\d)?)$/.exec(row.model) : null;
      if (name !== null && !(found[name[1]!] ??= []).includes(name[2]!)) found[name[1]!]!.push(name[2]!);
    }
    for (const versions of Object.values(found)) versions.sort((a, b) => order(b) - order(a));
    expect(CLAUDE_VERSIONS).toEqual(found);
  });

  it("are spelled as each route takes them", () => {
    const newest = CLAUDE_VERSIONS["opus"]![0]!;
    expect(claudeModelFor("claude-cli", "opus")).toBe("opus");
    expect(claudeModelFor("claude-cli", "opus-5.5")).toBe("claude-opus-5-5");
    expect(claudeModelFor("anthropic", "opus")).toBe(`claude-opus-${newest}`);
    expect(claudeModelFor("openrouter", "claude-opus-5-5")).toBe("anthropic/claude-opus-5.5");
    expect(claudeModelFor("anthropic", "claude-3-7-sonnet-latest")).toBe("claude-3-7-sonnet-latest");
    expect(claudeModelFor("openai", "opus")).toBe("opus");
  });

  it("are read in a stack, alone and after a route", () => {
    const names: Names = { routes: ["claude-cli", "anthropic", "openrouter"], shorts: claudeShorts("claude-cli"), agents: { editor: { set: {} } } };
    const model = (written: string): unknown => {
      const out = resolveNames(written, names);
      return "refused" in out ? out.refused : out.model;
    };
    expect(model("editor/opus")).toBe("claude-cli/opus");
    expect(model("editor/opus-5.5")).toBe("claude-cli/claude-opus-5-5");
    expect(model("anthropic/haiku-5.5")).toBe("anthropic/claude-haiku-5-5");
    expect(model("openrouter/opus-5.5")).toBe("openrouter/anthropic/claude-opus-5.5");
    expect(model("claude-cli/sonnet[1m]")).toBe("claude-cli/sonnet[1m]");
    expect(splitNames("editor/opus-4.9", names)).toHaveProperty("unknown", "opus-4.9");
    expect(readMentions("@claude-cli/sonnet[1m]: look", names).mentions[0]).toMatchObject({ written: "claude-cli/sonnet[1m]" });
  });
});
