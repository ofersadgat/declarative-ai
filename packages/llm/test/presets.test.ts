/**
 * A preset's model (`presets.ts`): what a preset's `model` may hold, what a model field naming a preset
 * means, and the choices — `first-available` and `most-left` — as pure functions over an availability
 * predicate. From JaiRA's `presetModels.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  chooseFirstAvailable,
  chooseMostLeft,
  keptCandidate,
  modelFamilyOf,
  parsePresetModel,
  presetModelSummary,
  presetNameRefusal,
  resolveModelField,
  shortModelName,
  type ModelAvailability,
} from "../src/presets.js";

/** A fake machine: what it can run, and why it cannot run the rest. */
const machine =
  (runs: Record<string, string>, why: Record<string, string> = {}) =>
  (model: string): ModelAvailability =>
    runs[model] !== undefined ? { available: true, route: runs[model]! } : { available: false, why: why[model] ?? "not here" };

describe("a preset's model, parsed", () => {
  it("is a model id, or candidates and a rule", () => {
    expect(parsePresetModel("claude-cli/opus", "m")).toBe("claude-cli/opus");
    expect(parsePresetModel({ candidates: ["a-1", "b-2"], choose: "first-available" }, "m")).toEqual({ candidates: ["a-1", "b-2"], choose: "first-available" });
    expect(parsePresetModel({ candidates: ["a-1"], choose: "most-left" }, "m")).toEqual({ candidates: ["a-1"], choose: "most-left" });
  });

  it("refuses what would quietly never choose — and names the field", () => {
    expect(() => parsePresetModel("", "m")).toThrow("m must be a model id");
    expect(() => parsePresetModel({ candidates: [], choose: "first-available" }, "m")).toThrow("m.candidates must be a non-empty list");
    expect(() => parsePresetModel({ candidates: ["a-1", ""], choose: "first-available" }, "m")).toThrow("m.candidates[1] must be a model id");
    expect(() => parsePresetModel({ candidates: ["a-1"], choose: "most-budget-left" }, "m")).toThrow('m.choose must be "first-available" or "most-left"');
    expect(() => parsePresetModel({ candidates: ["a-1"] }, "m")).toThrow("m.choose");
    expect(() => parsePresetModel({ candidates: ["a-1"], choose: "first-available", pick: 1 }, "m")).toThrow("m.pick is not a field");
  });
});

describe("a preset's name", () => {
  it("is one word no model id can be, so a model field naming it is never ambiguous", () => {
    for (const name of ["simple", "coder", "planner", "fast_cheap", "Review2"]) expect(presetNameRefusal(name)).toBeUndefined();
    for (const name of ["claude-opus-5-5", "gpt.fast", "claude-cli/opus", "ollama:llama3", "my-preset"]) {
      expect(presetNameRefusal(name)).toContain("a preset's name is a word");
    }
    expect(presetNameRefusal("o3")).toContain("reads as a model id of the openai family");
    expect(presetNameRefusal("gpt5")).toContain("openai");
    expect(presetNameRefusal("default")).toContain("its own model");
    // A host with families of its own says so.
    expect(presetNameRefusal("phi4", (m) => (m.startsWith("phi") ? "microsoft" : undefined))).toContain("microsoft");
  });

  it("in a model field means that preset's model — and anything else is a model id", () => {
    const presets = { simple: { model: { candidates: ["claude-haiku-4-5", "gpt-5.6-luna"], choose: "first-available" } }, bare: { temperature: 0 } };
    expect(resolveModelField("simple", presets)).toEqual({ model: { candidates: ["claude-haiku-4-5", "gpt-5.6-luna"], choose: "first-available" }, preset: "simple" });
    expect(resolveModelField("claude-sonnet-5", presets)).toEqual({ model: "claude-sonnet-5" });
    expect(resolveModelField("simple", undefined)).toEqual({ model: "simple" });
    expect(resolveModelField("bare", presets)).toEqual({ presetless: "bare" });
  });
});

describe("a model's family", () => {
  it("is read off its name, less its route", () => {
    expect(modelFamilyOf("claude-sonnet-5")).toBe("anthropic");
    expect(modelFamilyOf("openrouter/openai/gpt-5")).toBe("openai");
    expect(modelFamilyOf("o3")).toBe("openai");
    expect(modelFamilyOf("phi4")).toBeUndefined();
  });
});

describe("first-available", () => {
  it("takes the first candidate that can run here, and says where it runs", () => {
    const coder = ["claude-opus-5-5", "gpt-5.6-terra"];
    expect(chooseFirstAvailable(coder, machine({ "claude-opus-5-5": "claude-cli", "gpt-5.6-terra": "codex-cli" }))).toEqual({ model: "claude-opus-5-5", route: "claude-cli", index: 0 });
    expect(chooseFirstAvailable(coder, machine({ "gpt-5.6-terra": "codex-cli" }))).toEqual({ model: "gpt-5.6-terra", route: "codex-cli", index: 1 });
  });

  it("asks only as far as the first that can", () => {
    const asked: string[] = [];
    chooseFirstAvailable(["a-1", "b-2", "c-3"], (model) => {
      asked.push(model);
      return model === "b-2" ? { available: true, route: "r" } : { available: false, why: "no" };
    });
    expect(asked).toEqual(["a-1", "b-2"]);
  });

  it("refuses naming EVERY candidate and why, when none can run", () => {
    const outcome = chooseFirstAvailable(
      ["claude-fable-5-1", "gpt-5.6-sol"],
      machine({}, { "claude-fable-5-1": "claude-cli is not signed in", "gpt-5.6-sol": "nothing here serves openai models" }),
      "planner",
    );
    expect(outcome).toEqual({
      refused: "none of the candidates of preset 'planner' is available here — claude-fable-5-1: claude-cli is not signed in; gpt-5.6-sol: nothing here serves openai models",
      unavailable: [
        { model: "claude-fable-5-1", why: "claude-cli is not signed in" },
        { model: "gpt-5.6-sol", why: "nothing here serves openai models" },
      ],
    });
  });
});

describe("most-left", () => {
  const both = machine({ "claude-opus-5-5": "claude-cli", "gpt-5.6-terra": "codex-cli" });
  const coder = ["claude-opus-5-5", "gpt-5.6-terra"];

  it("takes the candidate with the most allowance left", () => {
    expect(chooseMostLeft(coder, both, (m) => (m === "claude-opus-5-5" ? 10 : 70))).toMatchObject({ model: "gpt-5.6-terra" });
  });

  it("ranks a figure over not knowing, and not knowing over an account known to be spent", () => {
    expect(chooseMostLeft(coder, both, (m) => (m === "claude-opus-5-5" ? null : 5))).toMatchObject({ model: "gpt-5.6-terra" });
    expect(chooseMostLeft(coder, both, (m) => (m === "claude-opus-5-5" ? 0 : null))).toMatchObject({ model: "gpt-5.6-terra" });
  });

  it("is first-available with no readings, and refuses the same way", () => {
    expect(chooseMostLeft(coder, both, () => null)).toEqual({ model: "claude-opus-5-5", route: "claude-cli", index: 0 });
    expect(chooseMostLeft(coder, machine({}), () => 50)).toMatchObject({ refused: expect.stringContaining("none of the candidates") });
  });
});

describe("a session keeping its choice", () => {
  it("matches what the record says answered — under its route, or as a dated snapshot — and nothing looser", () => {
    const simple = ["claude-haiku-4-5", "gpt-5.6-luna"];
    expect(keptCandidate(simple, "claude-cli/claude-haiku-4-5")).toBe("claude-haiku-4-5");
    expect(keptCandidate(simple, "anthropic/claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(keptCandidate(simple, "codex-cli/gpt-5.6-luna")).toBe("gpt-5.6-luna");
    expect(keptCandidate(["gpt-5"], "gpt-5-mini")).toBeUndefined();
    expect(keptCandidate(simple, "claude-cli/claude-sonnet-5")).toBeUndefined();
    expect(keptCandidate(simple, undefined)).toBeUndefined();
  });
});

describe("saying it", () => {
  it("shortens a Claude family id to the family, and leaves the rest as they are", () => {
    expect(shortModelName("claude-opus-5-5")).toBe("opus");
    expect(shortModelName("claude-cli/claude-haiku-4-5")).toBe("haiku");
    expect(shortModelName("gpt-5")).toBe("gpt-5");
    expect(shortModelName("openrouter/openai/gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("summarises a candidate list as its rule and its names", () => {
    expect(presetModelSummary({ candidates: ["claude-opus-5-5", "gpt-5.6-terra"], choose: "first-available" })).toBe("first available: opus · gpt-5.6-terra");
    expect(presetModelSummary({ candidates: ["claude-opus-5-5"], choose: "most-left" })).toBe("most left: opus");
    expect(presetModelSummary("claude-cli/opus")).toBe("claude-cli/opus");
    expect(presetModelSummary(undefined)).toBe("not set");
  });
});
