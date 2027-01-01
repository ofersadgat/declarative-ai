/** Pictures by name: models that do several things, lists, and what an input starts from when nothing is sent. */
import { describe, expect, it } from "vitest";
import { fillInputs, nameProblems, parseNames, readOutput, resolveNames, seesPictures, typeFor, typeOfStack, workflowFit, type Names, type WorkflowSignature } from "../src/names/index.js";

const config = parseNames({
  aliases: {
    draw: { from: "openai/gpt-image-2", set: { quality: "high" } },
    night: { from: "draw", inputs: { picture: { default: { $expr: ".session.images[-1]" } } } },
    set_of_four: { from: { workflow: "art/four" }, inputs: { subject: { from: "text" } }, type: "image[]" },
    first: { from: { workflow: "art/four" }, inputs: { subject: { from: "text" } }, type: "image", output: ".outputs.pictures[0]" },
  },
  families: {
    image: { type: "image", lines: [{ then: "both" }] },
    image_edit: { type: "image_edit", lines: [{ then: "draw" }] },
    text: { type: "text", lines: [{ then: "anthropic/claude-opus-5-6" }] },
  },
});
const names: Names = {
  ...config,
  routes: ["openai", "openrouter", "anthropic"],
  models: ["openai/gpt-image-2", "openrouter/google/both", "anthropic/claude-opus-5-6"],
  shorts: { both: "openrouter/google/both" },
  workflows: ["art/four"],
  typeOf: (model, wanted) =>
    model.includes("gpt-image") ? typeFor({ modalities: { output: ["image"] }, pictures: { parameters: {}, from: { min: 0, max: 16 } } }, wanted)
    : model.includes("both") ? typeFor({ modalities: { output: ["text", "image"] }, pictures: { parameters: {} } }, wanted)
    : undefined,
};
const FITS = () => ({ ok: true });
const PICTURE = { type: "string", contentMediaType: "image/png" };
const FOUR: WorkflowSignature = { inputs: { subject: { schema: { type: "string" }, required: true } }, outputs: { pictures: { schema: { type: "array", items: PICTURE } } } };

describe("a model that does several things", () => {
  it("is what it is asked for, where it does that", () => {
    expect(resolveNames("both", names, { type: "image" })).toMatchObject({ model: "openrouter/google/both", type: "image" });
    expect(resolveNames("both", names, { type: "text" })).toMatchObject({ type: "text" });
    expect(resolveNames("both", names)).toMatchObject({ type: "image" });
    expect(typeOfStack("both", names)).toBe("image");
    expect(resolveNames("both", names, { type: "image_edit" })).toMatchObject({ refused: expect.stringContaining("this asks for text and an image in") as string });
    expect(resolveNames("draw", names, { type: "image_edit" })).toMatchObject({ type: "image_edit", set: { quality: "high" } });
  });
  it("is what its family is for inside one, whatever asks the family", () => expect(resolveNames("image", names)).toMatchObject({ model: "openrouter/google/both", type: "image" }));
  it("is refused where a route makes no pictures", () => expect(resolveNames("anthropic/claude-opus-5-6", names, { type: "image" })).toMatchObject({ refused: expect.stringContaining("is a conversation in, text out") as string }));
  it("is told from its row: what it writes, makes and sees", () => {
    expect(typeFor(undefined, "image")).toBeUndefined();
    expect(typeFor({ pictures: { parameters: {}, from: { min: 1, max: 1 } } })).toBe("image_edit");
    expect(seesPictures({ modalities: { input: ["text"] } })).toBe(false);
    expect(seesPictures({})).toBeUndefined();
  });
});

describe("a list of pictures", () => {
  it("is a type of its own, which a workflow gives and a model does not", () => {
    expect(typeOfStack("set_of_four", names)).toBe("image[]");
    expect(resolveNames("set_of_four", names, { type: "image" })).toMatchObject({ refused: expect.stringContaining("a list of images out") as string });
    expect(resolveNames("openrouter/x/unknown", names, { type: "image[]" })).toMatchObject({ refused: expect.stringContaining("text in, an image out") as string });
  });
  it("fits a workflow that gives one, and its first is one picture", () => {
    expect(readOutput(FOUR, "image", true)).toBe(".outputs.pictures");
    expect(workflowFit(names.aliases!["set_of_four"]!, "image[]", FOUR, FITS).problems).toEqual([]);
    expect(workflowFit(names.aliases!["first"]!, "image", FOUR, FITS).problems).toEqual([]);
    const one: WorkflowSignature = { ...FOUR, outputs: { picture: { schema: PICTURE } } };
    expect(workflowFit({ inputs: { subject: { from: "text" } }, output: ".outputs.picture" }, "image[]", one, FITS).problems).toMatchObject([{ output: ".outputs.picture", why: expect.stringContaining("list of pictures") as string }]);
  });
});

describe("what an input is when nothing is sent", () => {
  it("is said by an alias, for the picture a model starts from", () => {
    expect(resolveNames("night", names, { type: "image_edit" })).toMatchObject({ picture: { default: { $expr: ".session.images[-1]" }, from: "night" } });
    expect(resolveNames("draw", names)).not.toHaveProperty("picture");
  });
  it("is read strictly", () => {
    const bad = (inputs: unknown) => () => parseNames({ aliases: { a: { from: "x", inputs } } });
    expect(bad({ picture: {} })).toThrow('must say its "default"');
    expect(bad({ words: { default: 1 } })).toThrow("words");
    expect(bad({ picture: { default: { $expr: 3 } } })).toThrow();
    expect(nameProblems(config).filter((one) => one.name === "night")).toEqual([]);
  });
  it("fills a workflow's input: what was sent first, then the default, evaluated", () => {
    const signature: WorkflowSignature = { inputs: { change: { schema: { type: "string" }, required: true }, from: { schema: PICTURE, required: true }, also: { schema: { type: "array", items: PICTURE }, required: false } }, outputs: {} };
    const doc = { from: { workflow: "w" }, inputs: { change: { from: "text" }, from: { from: "files", default: { $expr: "session.images[-1]" } }, also: { from: "files", default: { $expr: ".session.images[-1]" } } } } as const;
    const evaluate = (expression: string) => (expression === ".session.images[-1]" ? "last" : undefined);
    expect(fillInputs(doc, signature, { text: "night", pictures: ["sent"], evaluate }).inputs).toEqual({ change: "night", from: "sent", also: ["sent"] });
    expect(fillInputs(doc, signature, { text: "night", pictures: [], evaluate })).toMatchObject({ inputs: { from: "last", also: ["last"] }, from: { from: "default" }, missing: [] });
    expect(fillInputs(doc, signature, { text: "night", pictures: [] }).missing).toEqual(["from"]);
  });
});
