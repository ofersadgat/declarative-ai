/** Aliases, families and stacks of them (`names/`): reading, laying over, choosing, fitting. */
import { describe, expect, it } from "vitest";
import { isSubschema } from "../../validate/src/subtype.js";
import { chooseFirstAvailable, chooseMostLeft } from "../src/presets.js";
import {
  movedBy,
  conditionHolds, everyModel, grownStack, nameProblems, nameRefusal, parseNames, countedMentions, readMentions, resolveNames, splitField, splitNames, stackText, workflowFit, fillInputs, readAnswer, readInputs, readOutput, movedNames, namesOver, restartAliases, tryNames,
  type Facts, type Names, type NamesConfig, type Piece, type Resolved, type WorkflowSignature,
} from "../src/names/index.js";

const config = parseNames({
  aliases: {
    everyday: { from: "claude-sonnet-5-6" },
    opus_deep: { from: "claude-opus-5-6", set: { reasoning: { effort: "high" }, maxOutputTokens: 64000 } },
    checker: { from: { type: "text" }, set: { system: "You check claims.", prompt: "Check this: {{text}}", permissions: "read-only" } },
    brief: { from: { type: "text" }, set: { system: "Be brief." } },
    careful: { from: "opus_deep/checker", set: { temperature: 0 } },
    local_coder: { from: "ollama/qwen3-coder" },
    illustrate: { from: { workflow: "docs/illustrate" }, type: "image", inputs: { subject: { from: "text" }, style: { value: "flat" } }, output: ".outputs.pictures[0]" },
    image_final: { from: "openai/gpt-image-2" },
  },
  families: {
    text: { type: "text", lines: [{ when: { left: "everyday", under: 10 }, then: "local_coder" }, { then: "everyday" }] },
    coder: {
      type: "text",
      lines: [
        { when: { tokens: { over: 200000 } }, then: "gemini-3-pro" },
        { when: { askedBy: "workflow" }, then: [{ when: { online: false }, then: "local_coder" }, { then: "opus_deep/brief" }] },
        { then: "opus_deep" },
      ],
    },
    image: { type: "image", lines: [{ when: { gpu: "busy" }, then: "image_final" }, { then: "illustrate" }] },
  },
});

const names: Names = {
  ...config,
  agents: { reviewer: { set: { system: "You review.", tools: ["read"] }, model: "claude-haiku-4-5" } },
  permissionSets: ["read-only", "base/deny-all"],
  workflows: ["docs/illustrate", "docs/summarize"],
  routes: ["claude-cli", "openrouter", "ollama", "openai"],
  models: ["claude-cli/claude-opus-5-6", "claude-cli/claude-sonnet-5-6", "ollama/qwen3-coder", "openai/gpt-image-2", "gpt-5.5"],
  shorts: { opus: "claude-cli/claude-opus-5-6" },
  typeOf: (model) => (model.includes("gpt-image") ? "image" : undefined),
};

const pieces = (written: string): Piece[] => {
  const split = splitNames(written, names);
  if ("unknown" in split) throw new Error(`unknown ${split.unknown}`);
  return split.pieces;
};
const kinds = (written: string): string => pieces(written).map((piece) => `${piece.kind}:${piece.name}`).join(" ");
const resolved = (written: string | undefined, facts: Facts = {}, more = {}): Resolved => {
  const out = resolveNames(written, names, { facts, ...more });
  if ("refused" in out) throw new Error(out.refused);
  return out;
};
const refused = (written: string | undefined, facts: Facts = {}, more = {}, using = names): string => {
  const out = resolveNames(written, using, { facts, ...more });
  return "refused" in out ? out.refused : `it came to ${out.model}`;
};

describe("reading a stack", () => {
  it("splits by the longest name there is, so names may hold slashes", () => {
    expect(kinds("opus_deep/checker")).toBe("alias:opus_deep alias:checker");
    expect(kinds("docs/illustrate")).toBe("workflow:docs/illustrate");
    expect(kinds("opus_deep/base/deny-all")).toBe("alias:opus_deep permissions:base/deny-all");
    expect(kinds("coder/reviewer/read-only")).toBe("family:coder agent:reviewer permissions:read-only");
  });

  it("reads a route and the model after it as that model on that route", () => {
    expect(pieces("claude-cli/claude-opus-5-6")).toEqual([{ kind: "model", name: "claude-cli/claude-opus-5-6", id: "claude-opus-5-6", route: "claude-cli" }]);
    expect(pieces("openrouter/gpt-5.5/checker")).toEqual([{ kind: "model", name: "openrouter/gpt-5.5", id: "gpt-5.5", route: "openrouter" }, { kind: "alias", name: "checker" }]);
    expect(pieces("openrouter/openai/gpt-5.5")).toMatchObject([{ kind: "model", id: "openai/gpt-5.5", route: "openrouter" }]);
    expect(pieces("openrouter/opus_deep")).toMatchObject([{ kind: "route" }, { kind: "alias" }]);
    expect(pieces("opus")).toEqual([{ kind: "model", name: "opus", id: "claude-opus-5-6", route: "claude-cli" }]);
    expect(pieces("openrouter")).toEqual([{ kind: "route", name: "openrouter" }]);
  });

  it("does not mind case, and keeps a name as it is spelled", () => expect(stackText(pieces("Opus_Deep/CHECKER"))).toBe("opus_deep/checker"));

  it("says which piece is no name, and the near one", () => {
    expect(splitNames("opus_deep/cheker", names)).toEqual({ unknown: "cheker", near: "checker" });
    expect(splitNames("zzzzzz", names)).toEqual({ unknown: "zzzzzz" });
    expect(splitNames("opus_deep//checker", names)).toMatchObject({ unknown: "" });
  });

  it("lets a model field hold a model nothing has heard of, with names after it", () => {
    expect(splitField("ollama/my-own:7b", names)).toEqual({ pieces: [{ kind: "model", name: "ollama/my-own:7b", id: "my-own:7b", route: "ollama" }] });
    expect(splitField("openrouter/acme/newest-1/checker", names)).toMatchObject({ pieces: [{ kind: "model", id: "acme/newest-1", route: "openrouter" }, { kind: "alias", name: "checker" }] });
    expect(splitField("acme/claude-next", { ...names, models: undefined })).toEqual({ pieces: [{ kind: "model", name: "acme/claude-next", id: "acme/claude-next" }] });
    expect(splitField("brand-new-model", names)).toMatchObject({ pieces: [{ kind: "model", id: "brand-new-model" }] });
    expect(splitField("opus_deep/cheker", names)).toEqual({ unknown: "cheker", near: "checker" });
  });
});

describe("a new name", () => {
  it("is a word, and no other name's", () => {
    for (const good of ["planner", "fast_2"]) expect(nameRefusal(good, names)).toBeUndefined();
    expect(nameRefusal("", names)).toContain("needs a name");
    expect(nameRefusal("my-name", names)).toContain("a name is a word");
    expect(nameRefusal("default", names)).toContain("own model");
    expect(nameRefusal("Checker", names)).toBe("'checker' is already an alias");
    expect(nameRefusal("coder", names)).toBe("'coder' is already a family");
    expect(nameRefusal("reviewer", names)).toBe("'reviewer' is already an agent");
    expect(nameRefusal("openrouter", names)).toBe("'openrouter' is already a route");
    expect(nameRefusal("opus", names)).toContain("reads as a model");
    expect(nameRefusal("o3", names)).toContain("reads as a model");
  });
  it("may not begin a name that holds a slash", () => expect(nameRefusal("docs", names)).toContain("docs/illustrate"));
});

describe("settings, read strictly", () => {
  const fails = (raw: object, words: string): void => expect(() => parseNames(raw)).toThrow(words);
  it("name the field at fault", () => {
    fails({ aliases: { a: {} } }, "config.models.aliases.a.from must be a name");
    fails({ aliases: { a: { from: "x", sett: {} } } }, "aliases.a.sett is not a field");
    fails({ aliases: { a: { from: "x", output: ".outputs.y" } } }, "aliases.a.output is not a field");
    fails({ aliases: { a: { from: { type: "video" } } } }, "aliases.a.from.type must be one of text, image");
    fails({ aliases: { a: { from: { workflow: "w" } } } }, "aliases.a.type must be one of");
    fails({ aliases: { a: { from: "x", set: { model: "y" } } } }, "aliases.a.set.model is not a setting");
    fails({ aliases: { "a-b": { from: "x" } } }, "aliases.a-b: a name is a word");
    fails({ aliases: { a: { from: "x" } }, families: { a: { type: "text", lines: [{ then: "x" }] } } }, "'a' is already an alias");
    fails({ families: { f: { type: "text", lines: [] } } }, "families.f.lines must be a list of lines");
    fails({ families: { f: { type: "text", lines: [{ then: "x" }, { then: "y" }] } } }, "lines[0] has no 'when'");
    fails({ families: { f: { type: "text", lines: [{ when: { gpu: "free" }, then: "x" }] } } }, "lines[0] is the last line");
    fails({ families: { f: { type: "text", lines: [{ when: { gpu: "free", online: true }, then: "x" }, { then: "y" }] } } }, "several things go in 'all'");
    fails({ families: { f: { type: "text", lines: [{ when: { left: "x" }, then: "x" }, { then: "y" }] } } }, "one of under, over, moreThan");
  });
  it("refuse what comes back to itself, through lines and through what a line asks about", () => {
    fails({ aliases: { a: { from: "b/c" }, b: { from: "a" } } }, "a → b → a comes back to itself");
    fails({ families: { f: { type: "text", lines: [{ when: { canAnswer: "f" }, then: "x" }, { then: "y" }] } } }, "f → f comes back to itself");
  });
});

describe("an alias in two settings layers", () => {
  const over = { models: { aliases: { a: { from: "y" }, b: { set: { seed: 2 } } } } };
  const merged = { other: 1, models: { aliases: { a: { from: "y", set: { seed: 1 } }, b: { from: "x", set: { seed: 2 } } } } };
  it("is the stronger layer's whole when that one says where it starts, and is added to otherwise", () => {
    expect(restartAliases(merged, over)).toEqual({ other: 1, models: { aliases: { a: { from: "y" }, b: { from: "x", set: { seed: 2 } } } } });
    expect(restartAliases(merged, undefined)).toBe(merged);
  });
});

describe("laying one over another", () => {
  it("takes each field from the last that sets it, and says which", () => {
    const out = resolved("opus_deep/checker");
    expect(out.model).toBe("claude-opus-5-6");
    expect(out.set).toEqual({ reasoning: { effort: "high" }, maxOutputTokens: 64000, system: "You check claims.", prompt: "Check this: {{text}}", permissions: "read-only" });
    expect(out.from).toMatchObject({ model: "opus_deep", reasoning: "opus_deep", system: "checker", permissions: "checker" });
    expect(resolved("opus_deep/checker/brief").set["system"]).toBe("Be brief.");
    expect(resolved("checker/base/deny-all").set["permissions"]).toBe("base/deny-all");
  });
  it("names an alias for all that comes through it", () => expect(resolved("careful")).toMatchObject({ model: "claude-opus-5-6", set: { temperature: 0, system: "You check claims." }, from: { model: "careful" } }));
  it("keeps route and model apart", () => {
    expect(resolved("opus/openrouter").model).toBe("openrouter/claude-opus-5-6");
    expect(resolved("opus/gpt-5.5").model).toBe("gpt-5.5");
    expect(resolved("opus/openrouter/gpt-5.5").model).toBe("openrouter/gpt-5.5");
    expect(resolved("openrouter").model).toBe("openrouter/default");
  });
  it("leaves the conversation's model alone when a name sets none", () => {
    expect(resolved("checker", {}, { over: { model: "claude-cli/claude-opus-5-6" } }).model).toBe("claude-cli/claude-opus-5-6");
    expect(resolved("openrouter", {}, { over: { model: "claude-cli/claude-opus-5-6" } }).model).toBe("openrouter/claude-opus-5-6");
  });
  it("asks the family of the type when nothing names a model, under what was said", () => {
    expect(resolved("checker")).toMatchObject({ model: "claude-sonnet-5-6", set: { system: "You check claims." }, picks: [{ family: "text", line: [2] }] });
    expect(resolved(undefined).model).toBe("claude-sonnet-5-6");
    expect(refused(undefined, {}, { type: "speak" })).toContain("there is no family called 'speak'");
  });
  it("asks an agent's own model only when nothing else names one", () => {
    expect(resolved("reviewer")).toMatchObject({ model: "claude-haiku-4-5", from: { model: "reviewer" } });
    expect(resolved("reviewer/opus_deep").model).toBe("claude-opus-5-6");
    expect(resolved("opus_deep/reviewer")).toMatchObject({ model: "claude-opus-5-6", set: { system: "You review." } });
  });
});

describe("a family's lines", () => {
  it("are read in order, and the first that holds answers", () => {
    const out = resolved("coder", { tokens: 300000 });
    expect(out.model).toBe("gemini-3-pro");
    expect(out.picks).toEqual([{ family: "coder", line: [1], then: "gemini-3-pro", passed: [] }]);
  });
  it("may hold lists, and say why each line before did not hold", () => {
    const out = resolved("coder", { tokens: 10, askedBy: { kind: "workflow" } });
    expect(out.picks[0]).toMatchObject({ line: [2, 2], then: "opus_deep/brief" });
    expect(out.picks[0]!.passed).toEqual([
      { line: [1], why: "10 tokens go in, and the line is for over 200000" },
      { line: [2, 1], why: "whether this machine is online is not known", unknown: true },
    ]);
  });
  it("never hold on something unknown", () => expect(resolved("coder").picks[0]!.passed.every((line) => line.unknown)).toBe(true));
  it("read what an account has left", () => {
    const left = (model: string): number | null => (model.includes("sonnet") ? 4 : null);
    expect(resolved(undefined, { left }).model).toBe("ollama/qwen3-coder");
  });
  it("do not go on past a model that can't answer: that is an error, naming the line", () => {
    const canAnswer = (model: string) => (model.includes("sonnet") ? { available: false as const, why: "signed out" } : { available: true as const, route: "x" });
    expect(refused("text", { canAnswer })).toBe("line 2 of 'text' chose everyday, and claude-sonnet-5-6 can't answer here: signed out");
    expect(refused("everyday", { canAnswer })).toBe("'everyday' is claude-sonnet-5-6, and claude-sonnet-5-6 can't answer here: signed out");
    expect(resolved("everyday", { canAnswer }, { check: "none" }).model).toBe("claude-sonnet-5-6");
    expect(resolved("everyday/opus_deep", { canAnswer }).model).toBe("claude-opus-5-6");
  });
  it("refuse one of another kind, where it is used and on the page", () => {
    const mixed: Names = { ...names, families: { ...names.families, odd: { type: "text", lines: [{ then: "image_final" }] }, gone: { type: "text", lines: [{ then: "docs/illustrate" }] }, typo: { type: "text", lines: [{ then: "opus_dep" }] } } };
    expect(refused("odd", {}, {}, mixed)).toContain("text in, an image out; the family is a conversation in, text out");
    expect(refused("image", {}, { type: "text" })).toContain("this asks for a conversation in, text out");
    expect(nameProblems(mixed).map((p) => [p.name, p.line])).toEqual([["odd", [1]], ["gone", [1]], ["typo", [1]]]);
    expect(nameProblems(names)).toEqual([]);
  });
  it("may come to a workflow, with what its inputs are", () => {
    expect(resolved("image", { gpu: "free" })).toMatchObject({ type: "image", workflow: { name: "docs/illustrate", alias: "illustrate", doc: { output: ".outputs.pictures[0]" } } });
    expect(resolved("image", { gpu: "busy" }).model).toBe("openai/gpt-image-2");
  });
});

/** The old `first-available` and `most-left` presets, said as lines: step 3 rewrites them this way. */
describe("conditions stand in for the preset rules", () => {
  const ids = ["a-1", "b-2", "c-3"];
  const family = (lines: object[]): Names => ({ ...parseNames({ families: { f: { type: "text", lines } } }), models: ids });
  const moved = (choose: string, rest = {}) => movedNames({ presets: { f: { model: { candidates: ids, choose }, ...rest } } });
  const first = family(moved("first-available").families["f"]!.lines);
  const most = family(moved("most-left").families["f"]!.lines);
  it("keep a preset's name and its settings, and are valid settings themselves", () => {
    expect(moved("most-left", { temperature: 0 })).toEqual({
      aliases: { f_a_1: { from: "a-1", set: { temperature: 0 } }, f_b_2: { from: "b-2", set: { temperature: 0 } }, f_c_3: { from: "c-3", set: { temperature: 0 } } },
      families: { f: { type: "text", lines: [{ when: { left: "f_c_3", moreThan: ["f_a_1", "f_b_2"] }, then: "f_c_3" }, { when: { left: "f_b_2", moreThan: "f_a_1" }, then: "f_b_2" }, { then: "f_a_1" }] } },
    });
    expect(movedNames({ presets: { one: { model: "x-1", seed: 1 }, none: { seed: 2 } } }).aliases).toEqual({ one: { from: "x-1", set: { seed: 1 } }, none: { from: { type: "text" }, set: { seed: 2 } } });
    expect(movedNames({ presets: { f: { model: "x-1" } } }, { aliases: { f: { from: "y-2" } } }).aliases["f"]).toEqual({ from: "y-2" });
    expect(() => parseNames(moved("most-left", { temperature: 0 }))).not.toThrow();
  });
  it("say every one that was tried, when none can answer", () => {
    const out = resolveNames("f", first, { facts: { canAnswer: (model) => ({ available: false, why: `no ${model}` }) } });
    expect("refused" in out && out.refused).toBe("line 3 of 'f' chose c-3, and c-3 can't answer here: no c-3. Before it, a-1 can't answer here: no a-1; b-2 can't answer here: no b-2");
  });
  it("for every reading of three accounts", () => {
    const readings = [null, 0, 20, 60, "off"] as const;
    for (const a of readings) for (const b of readings) for (const c of readings) {
      const all: Record<string, (typeof readings)[number]> = { "a-1": a, "b-2": b, "c-3": c };
      const canAnswer = (model: string) => (all[model] === "off" ? { available: false as const, why: "off" } : { available: true as const, route: "r" });
      const left = (model: string): number | null => (typeof all[model] === "number" ? (all[model] as number) : null);
      for (const [using, old] of [[first, chooseFirstAvailable(ids, canAnswer)], [most, chooseMostLeft(ids, canAnswer, left)]] as const) {
        const now = resolveNames("f", using, { facts: { canAnswer, left } });
        expect("refused" in now ? "none" : now.model, JSON.stringify(all)).toBe("refused" in old ? "none" : old.model);
      }
    }
  });
  it("says a comparison nobody can make is unknown", () => expect(conditionHolds({ left: "a-1", moreThan: "b-2" }, {}, first)).toMatchObject({ holds: false, unknown: true }));
});

describe("a settings layer moved to names", () => {
  // What ships, as the layers above it find it.
  const shipped = parseNames({
    aliases: { coder_opus: { from: "claude-opus-5-6", set: { reasoning: { effort: "high" } } }, mine: { from: "x-1", set: { seed: 1 } } },
    families: { coder: { type: "text", lines: [{ when: { canAnswer: "coder_opus" }, then: "coder_opus" }, { then: "gpt-6.2-sol" }] }, text: { type: "text", lines: [{ then: "coder" }] } },
  });
  const moved = (old: Parameters<typeof movedNames>[0], own = {}) => {
    const out = movedNames(old, own, shipped);
    const all = namesOver(shipped, out);
    expect(() => parseNames(all), JSON.stringify(out)).not.toThrow();
    return { out, all };
  };
  it("lays settings with no model over whatever answers to the name below", () => {
    const { out } = moved({ presets: { coder: { temperature: 0 }, mine: { topK: 3 } } });
    expect(out).toEqual({
      aliases: { coder_opus: { set: { temperature: 0 } }, coder_gpt_6_2_sol: { from: "gpt-6.2-sol", set: { temperature: 0 } }, mine: { set: { topK: 3 } } },
      families: { coder: { type: "text", lines: [{ when: { canAnswer: "coder_opus" }, then: "coder_opus" }, { then: "coder_gpt_6_2_sol" }] } },
    });
  });
  it("keeps a name the kind it has below, with the settings it had there", () => {
    const { out, all } = moved({ presets: { coder: { model: "claude-sonnet-5-6" }, mine: { model: { candidates: ["a-1", "b-2"], choose: "first-available" } } } });
    expect(out.families["coder"]).toEqual({ type: "text", lines: [{ then: "coder_sonnet" }] });
    expect(all.aliases["coder_sonnet"]).toEqual({ from: "claude-sonnet-5-6", set: { reasoning: { effort: "high" } } });
    expect(out.aliases["mine"]).toEqual({ from: "mine_models" });
    expect(all.aliases[all.families["mine_models"]!.lines[1]!.then as string]).toEqual({ from: "b-2", set: { seed: 1 } });
  });
  it("uses the alias there is when it says the same", () => {
    expect(moved({ presets: { coder: { model: { candidates: ["claude-opus-5-6"], choose: "most-left" } } } }).out).toEqual({ aliases: {}, families: { coder: { type: "text", lines: [{ then: "coder_opus" }] } } });
  });
  it("makes the settings of a call that names nothing an alias, which the text family asks", () => {
    expect(moved({ defaults: { model: "coder", temperature: 0.2 } }).out).toEqual({ aliases: { everyday: { from: "coder", set: { temperature: 0.2 } } }, families: { text: { type: "text", lines: [{ then: "everyday" }] } } });
    // With no model they go over what answers.
    expect(moved({ defaults: { temperature: 0.2 } }).out).toEqual({ aliases: { text_coder: { from: "coder", set: { temperature: 0.2 } } }, families: { text: { type: "text", lines: [{ then: "text_coder" }] } } });
    expect(movedNames({ defaults: { seed: 1 } })).toEqual({ aliases: { everyday: { from: { type: "text" }, set: { seed: 1 } } }, families: {} });
  });
  it("keeps what answered first in front, unless a default model beat it", () => {
    expect(moved({ first: ["local/qwen"] }).out.families["text"]!.lines).toEqual([{ when: { canAnswer: "local/qwen" }, then: "local/qwen" }, { then: "coder" }]);
    expect(moved({ first: ["local/qwen"], defaults: { model: "x-1" } }).out.families["text"]!.lines).toEqual([{ then: "everyday" }]);
    const under = namesOver(shipped, movedNames({ defaults: { model: "x-1" } }, {}, shipped));
    expect(movedNames({ first: ["local/qwen"] }, {}, under)).toEqual({ aliases: {}, families: {} });
  });
  it("takes out what a null takes out of the names below", () => {
    const under: NamesConfig = { aliases: { deep: { from: "a-1", set: { reasoning: { effort: "high" }, seed: 1 } } }, families: { careful: { type: "text", lines: [{ when: { canAnswer: "deep" }, then: "deep" }, { then: "b-2" }] } } };
    expect(movedNames({ presets: { careful: { reasoning: null, temperature: 0.4 } } }, {}, under).aliases).toEqual({ deep: { from: "a-1", set: { seed: 1, temperature: 0.4 } }, careful_b_2: { from: "b-2", set: { temperature: 0.4 } } });
    expect(movedNames({ presets: { careful: { model: "c-3", reasoning: null } } }, {}, under)).toMatchObject({ aliases: { careful_c_3: { from: "c-3", set: { seed: 1 } } }, families: { careful: { lines: [{ then: "careful_c_3" }] } } });
  });
  it("renames a preset called what a route is, which its models' ids start with", () => {
    const out = movedNames({ presets: { local: { model: "local/qwen", seed: 1 } }, defaults: { model: "local" }, reserved: ["local"] });
    expect(out).toEqual({ aliases: { local_model: { from: "local/qwen", set: { seed: 1 } }, everyday: { from: "local_model" } }, families: { text: { type: "text", lines: [{ then: "everyday" }] } } });
    expect(() => parseNames(out)).not.toThrow();
  });
  it("leaves what the layer already says as names, and changes nothing twice", () => {
    const own = { families: { coder: { type: "text" as const, lines: [{ then: "a-1" }] } } };
    expect(moved({ presets: { coder: { model: "b-2" } } }, own).out).toEqual({ aliases: {}, ...own });
    const once = moved({ presets: { coder: { model: "b-2", seed: 1 } } }).out;
    expect(movedNames({}, once, shipped)).toEqual(once);
  });
});

describe("every model a name may come to", () => {
  it("reads all its lines, with what is laid over them", () => {
    expect(everyModel("coder", names)).toEqual({ models: ["gemini-3-pro", "ollama/qwen3-coder", "claude-opus-5-6"], workflows: [] });
    expect(everyModel("coder/openrouter", names)).toEqual({ models: ["openrouter/gemini-3-pro", "openrouter/qwen3-coder", "openrouter/claude-opus-5-6"], workflows: [] });
    expect(everyModel("checker", names)).toEqual({ models: [], workflows: [] });
    const both = { ...names, families: { ...names.families, either: { type: "text" as const, lines: [{ when: { gpu: "free" as const }, then: "drawn_by_hand" }, { then: "claude-opus-5-6" }] } }, aliases: { ...names.aliases, drawn_by_hand: { from: { workflow: "docs/draw" }, type: "text" as const } } };
    expect(everyModel("either", both)).toEqual({ models: ["claude-opus-5-6"], workflows: ["docs/draw"] });
    expect(everyModel("opus_deep/cheker", names)).toEqual({ refused: "nothing here is called 'cheker' (in 'opus_deep/cheker'); did you mean 'checker'?" });
  });
});

describe("a conversation's stack", () => {
  const grown = (under: string, over: string): string => stackText(grownStack(under === "" ? [] : pieces(under), pieces(over), names));
  it("drops what a later name has wholly replaced, and nothing else", () => {
    expect(grown("checker", "brief")).toBe("checker/brief");
    expect(grown("brief", "checker")).toBe("checker");
    expect(grown("opus", "gpt-5.5")).toBe("gpt-5.5");
    expect(grown("opus", "openrouter")).toBe("opus/openrouter");
    expect(grown("read-only", "base/deny-all")).toBe("base/deny-all");
    expect(grown("opus_deep", "opus")).toBe("opus_deep/claude-opus-5-6".replace("claude-opus-5-6", "opus"));
    expect(grown("coder", "opus")).toBe("coder/opus");
  });
  it("does not grow with the same names moved to again and again", () => {
    let stack = "opus_deep";
    for (let i = 0; i < 20; i++) stack = grown(stack, i % 2 === 0 ? "checker" : "opus_deep");
    expect(stack).toBe("checker/opus_deep");
  });
});

describe("the @s of a message", () => {
  const read = (text: string, place?: "start" | "anywhere") => {
    const { mentions, rest } = readMentions(text, names, place);
    return [mentions.map((one) => ("unknown" in one ? `?${one.unknown}` : stackText(one.pieces))), rest];
  };
  it("count at the start, several asking several", () => {
    expect(read("@opus_deep/checker is this so?")).toEqual([["opus_deep/checker"], "is this so?"]);
    expect(read("@opus, @gpt-5.5 look")).toEqual([["opus", "gpt-5.5"], "look"]);
    expect(read("@opus: look. ask @coder")).toEqual([["opus"], "look. ask @coder"]);
    expect(read("look @opus")).toEqual([[], "look @opus"]);
    expect(read("@gpt-5.5.")).toEqual([["gpt-5.5"], "."]);
    expect(read("@gemini-notes.md what is this?")[0]).toEqual(["?gemini-notes.md"]);
    expect(read("me@x.com")).toEqual([[], "me@x.com"]);
    expect(read("@ nobody")).toEqual([[], "@ nobody"]);
  });
  it("leave the message whole when one is no name here", () => {
    expect(read("@cheker is this so?")).toEqual([["?cheker"], "@cheker is this so?"]);
    expect(readMentions("@cheker hi", names).mentions[0]).toMatchObject({ near: "checker", from: 0, to: 7 });
  });
  it("count anywhere when the setting says so", () => {
    expect(read("@opus look, then (@coder) and me@opus", "anywhere")).toEqual([["opus", "coder"], "look, then (@coder) and me@opus"]);
    expect(read("what does @checker, say", "anywhere")[0]).toEqual(["checker"]);
  });
});

describe("a workflow standing for a type", () => {
  const picture = { type: "string", contentMediaType: "image/png" };
  const workflow: WorkflowSignature = {
    inputs: { subject: { schema: { type: "string" }, required: true }, style: { schema: { type: "string", enum: ["flat", "ink"] } }, count: { schema: { type: "integer" }, required: true } },
    outputs: { pictures: { schema: { type: "array", items: picture } }, notes: { schema: { type: "string" } } },
  };
  const why = (inputs: object, output?: string, type: "image" | "text" | "image_edit" = "image"): string[] =>
    workflowFit({ inputs: inputs as never, ...(output !== undefined ? { output } : {}) }, type, workflow, isSubschema).problems.map((p) => `${"input" in p ? p.input : p.output}: ${p.why}`);
  const good = { subject: { from: "text" }, count: { value: 1 } };
  it("fits when its inputs are bound and one output is the answer", () => {
    expect(why(good, ".outputs.pictures[0]")).toEqual([]);
    expect(why(good, ".outputs.notes", "text")).toEqual([]);
    expect(why(good, "first(.outputs.pictures)")).toEqual([]);
  });
  it("says what does not fit, in words", () => {
    expect(why({ subject: { from: "text" } }, ".outputs.pictures[0]")).toEqual(["count: it needs a value, and nothing gives it one"]);
    expect(why({ ...good, style: { value: "oil" } }, ".outputs.pictures[0]")[0]).toContain('style: it can\'t be "oil"');
    expect(why({ ...good, style: { from: "text" } }, ".outputs.pictures[0]")[0]).toContain("style: it does not take just any text");
    expect(why({ ...good, tone: { value: 1 } }, ".outputs.pictures[0]")).toEqual(["tone: the workflow has no such input"]);
    expect(why({ subject: { value: "a cat" }, count: { value: 1 } }, ".outputs.pictures[0]")[0]).toContain("no input gets the message");
    expect(why(good, ".outputs.pictures")).toEqual([".outputs.pictures: it is a list; .outputs.pictures[0] is the first of it"]);
    expect(why(good, ".outputs.notes")).toEqual([".outputs.notes: it gives text, and the answer has to be a picture"]);
    expect(why(good, ".outputs.gone")[0]).toContain("no such thing");
    expect(why(good)[0]).toContain("say which is the answer");
    expect(why(good, ".outputs.pictures[0]", "image_edit")).toEqual([": no input gets the picture"]);
  });
});

describe("trying a message", () => {
  const names: Names = { aliases: { deep: { from: "cli/opus", set: { seed: 1 } } }, families: { text: { type: "text", lines: [{ when: { canAnswer: "a-1" }, then: "a-1" }, { then: "deep" }] } }, routes: ["cli"], models: ["a-1"] };
  const facts: Facts = { canAnswer: (model) => (model.startsWith("cli/") ? { available: true, route: "cli" } : { available: false, why: "no key" }) };
  it("says what it would be sent as, through what, and why", () => {
    expect(tryNames("hello", names, facts, () => "The CLI")).toMatchObject({ asked: "text", model: "opus", through: "The CLI", set: { seed: 1 }, from: { model: "deep", seed: "deep" }, text: "hello", picks: [{ family: "text", line: [2] }] });
    expect(tryNames("@a-1 hello", names, facts)).toMatchObject({ asked: "a-1", refused: expect.stringContaining("no key"), text: "hello" });
    expect(tryNames("@draw a fox", { ...names, aliases: { ...names.aliases, draw: { from: { workflow: "docs/illustrate" }, type: "image" } } }, facts)).toMatchObject({ workflow: "docs/illustrate", alias: "draw", text: "a fox" });
    expect(tryNames("@deeep hello", names, facts)).toMatchObject({ refused: expect.stringContaining("did you mean 'deep'"), text: "@deeep hello" });
  });
});

it("an alias may be called what the model it asks is called, after its route", () => {
  const mine = parseNames({ aliases: { mine: { from: "local/mine" } } });
  expect(resolveNames("mine", { ...mine, routes: ["local"] })).toMatchObject({ model: "local/mine" });
  expect(() => parseNames({ aliases: { a: { from: "b" }, b: { from: "a" } } })).toThrow("comes back to itself");
  const hidden = { ...parseNames({ aliases: { a: { from: "read-only/a" } } }), permissionSets: ["read-only"] };
  expect(resolveNames("a", hidden)).toMatchObject({ refused: expect.stringContaining("comes back to itself") });
});

describe("an @ in a conversation", () => {
  const names: Names = {
    ...parseNames({
      aliases: {
        deep: { from: "claude-opus-5-6", set: { reasoning: { effort: "high" } } },
        checker: { from: { type: "text" }, set: { system: "You check.", permissions: "read-only" } },
      },
      families: { text: { type: "text", lines: [{ then: "deep" }] } },
    }),
    permissionSets: ["read-only", "open"],
    routes: ["local"],
  };
  const at = (under: string | undefined, text: string) => {
    const first = readMentions(text, names).mentions[0]!;
    return movedBy(under, "pieces" in first ? first.pieces : [], names);
  };
  it("is laid over what the conversation asks, and says only what it names", () => {
    expect(at("deep", "@checker hi")).toEqual({ model: "deep/checker", permissions: { set: "read-only", from: "checker" }, says: ["system", "permissions"] });
    expect(at("deep/checker", "@local/qwen hi")).toEqual({ model: "deep/checker/local/qwen", says: ["model"] });
    expect(at(undefined, "@checker hi")).toMatchObject({ model: "checker" });
  });
  it("takes the place of the start before it where it is one, and leaves what was laid over that", () => {
    const more: Names = { ...names, aliases: { ...names.aliases, quick: { from: "gpt-6-luna" } } };
    const on = (under: string, text: string) => movedBy(under, (readMentions(text, more).mentions[0] as unknown as { pieces: [] }).pieces, more);
    expect(on("deep/checker", "@quick hi")).toMatchObject({ model: "checker/quick" });
    expect(on("text", "@quick hi")).toMatchObject({ model: "quick" });
    expect(on("quick", "@text hi")).toMatchObject({ model: "text" });
  });
  it("gives a permission set to the conversation, not to its model", () => {
    expect(at("deep", "@open hi")).toEqual({ model: "deep", permissions: { set: "open", from: "open" }, says: ["permissions"] });
    expect(at(undefined, "@deep/open hi")).toMatchObject({ model: "deep", permissions: { set: "open", from: "open" } });
    expect(at(undefined, "@open hi")).not.toHaveProperty("model");
  });
});

describe("a workflow asked as a model is", () => {
  const notes: WorkflowSignature = {
    inputs: {
      since: { schema: { type: "string" } },
      request: { schema: { type: "string" }, required: true },
      audience: { schema: { type: "string", enum: ["users", "developers"] }, required: true },
      screenshots: { schema: { type: "array", items: { type: "string", contentMediaType: "image/png" } } },
    },
    outputs: { notes: { schema: { type: "string" } }, version: { schema: { type: "number" } } },
  };

  it("reads where a message goes from what it declares", () => {
    expect(readInputs(notes)).toEqual({ request: { from: "text" }, screenshots: { from: "files" } });
    expect(readInputs({ inputs: { tone: { schema: { type: "string" } } }, outputs: {} })).toEqual({ tone: { from: "text" } });
    expect(readInputs({ inputs: { on: { schema: { type: "boolean" }, required: true } }, outputs: {} })).toEqual({});
  });

  it("fills them, and says what it still needs", () => {
    expect(fillInputs(undefined, notes, { text: "the phone view" })).toEqual({ inputs: { request: "the phone view" }, from: { request: "text" }, missing: ["audience"] });
    expect(fillInputs(undefined, notes, { text: "x", files: ["a", "b"] }, { audience: "users" })).toEqual({
      inputs: { request: "x", audience: "users", screenshots: ["a", "b"] }, from: { request: "text", audience: "given", screenshots: "files" }, missing: [],
    });
  });

  it("is filled as its alias says, and what was asked for has the last word", () => {
    const alias = { inputs: { request: { from: "text" as const }, audience: { value: "users" }, since: { value: "the last tag" } } };
    expect(fillInputs(alias, notes, { text: "x" })).toMatchObject({ inputs: { request: "x", audience: "users", since: "the last tag" }, missing: [] });
    expect(fillInputs(alias, notes, { text: "x" }, { audience: "developers" }).inputs).toMatchObject({ audience: "developers" });
  });

  it("says when the words of a message go nowhere, and when there are none", () => {
    expect(fillInputs({ inputs: {} }, notes, { text: "x" })).toMatchObject({ textLost: true, missing: ["request", "audience"] });
    expect(fillInputs(undefined, notes, { text: "" }).missing).toEqual(["request", "audience"]);
  });

  it("finds the answer in what came back", () => {
    expect(readOutput(notes)).toBe(".outputs.notes");
    expect(readOutput({ inputs: {}, outputs: { a: {}, b: {} } })).toBeUndefined();
    const outputs = { notes: "done", pictures: [{ path: "a.png" }] };
    expect(readAnswer(".outputs.notes", outputs)).toBe("done");
    expect(readAnswer(".outputs.pictures[0].path", outputs)).toBe("a.png");
    expect(readAnswer(".outputs.pictures[4].path", outputs)).toBeUndefined();
    expect(readAnswer(undefined, outputs)).toBe(outputs);
    expect(() => readAnswer(".outputs.notes | trim", outputs)).toThrow("more than a path");
    expect(readAnswer(".outputs.notes | trim", outputs, (expression) => expression)).toBe(".outputs.notes | trim");
  });

  it("stands in a family as it is where the host says it fits", () => {
    const names = { workflows: ["docs/cover"], families: { image: { type: "image" as const, lines: [{ then: "docs/cover" }] } } };
    expect(nameProblems(names)[0]?.why).toContain("say which of its inputs");
    expect(nameProblems({ ...names, workflowFits: () => undefined })).toEqual([]);
    expect(nameProblems({ ...names, workflowFits: () => "it gives text" })[0]?.why).toBe("it gives text");
  });
});

describe("the @s of a message that count", () => {
  const here: Names = { aliases: { deep: { from: "claude-cli/opus" }, checker: { from: { type: "text" } } }, routes: ["claude-cli"], models: ["claude-cli/opus"] };
  const counted = (text: string, counts?: "start" | "anywhere", own?: number) => countedMentions(text, { ...here, ...(counts !== undefined ? { counts } : {}) }, own);

  it("are those it starts with, unless the names say anywhere", () => {
    expect(counted("ask @deep about it").mentions).toEqual([]);
    const { mentions, rest } = counted("@checker ask @deep about it", "anywhere");
    expect(mentions.map((one) => one.written)).toEqual(["checker", "deep"]);
    expect(rest).toBe("ask @deep about it");
  });

  it("further in, are never a person's, a file's or one in code, nor one in the files that go with it", () => {
    for (const text of ["cc @alice, please", "see @docs/notes.md", "see @deep/notes.md", "run `@deep` now", "me@deep is mail", "say\n```\n@deep\n```"]) expect(counted(text, "anywhere").mentions).toEqual([]);
    const own = "look at this";
    expect(counted(`${own}\n\nAttached: a.txt\n@deep hi`, "anywhere", own.length).mentions).toEqual([]);
  });

  it("further in, say what is wrong where a name goes on to none", () => {
    expect(counted("ask @deep/chekcer about it", "anywhere")).toMatchObject({ mentions: [{ unknown: "chekcer", near: "checker" }], rest: "ask @deep/chekcer about it" });
  });
});
