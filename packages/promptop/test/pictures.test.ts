/** A prompt op that asks for a picture, or is given one: in a step, and in a message somebody typed. */
import { describe, expect, it } from "vitest";
import { type ExecServices, type InlineFamily, type PromptOp, type ResolvedSession } from "@declarative-ai/exec";
import { ModelInfo, type FileKeeper, type LlmCallDefinition, type LlmCallResult } from "@declarative-ai/llm";
import { parseNames, type Names, typeFor } from "@declarative-ai/llm/names";
import { applyNames, PromptExecutor, withNames, type NamesOptions } from "../src/index.js";
import { promptOp } from "./fakes.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const PICTURE = { name: "picture", kind: "blob", schema: { type: "string", contentMediaType: "image/*" } } as const;
const ref = (name: string) => ({ artifact: true as const, name, format: "image/png", path: `/kept/${name}`, hash: "h" });
const given = (value: unknown) => ({ from: { kind: "blob", schema: PICTURE.schema, binding: { json: value } } }) as unknown as PromptOp<InlineFamily>["input"];

function keeper() {
  const files = new Map<string, Uint8Array>([["/kept/old.png", PNG]]);
  const keep: FileKeeper = {
    keep: async (file) => {
      const path = `/kept/${files.size}.png`;
      files.set(path, file.bytes);
      return { name: `${files.size - 1}.png`, mediaType: file.mediaType, path, hash: "abc", size: file.bytes.length };
    },
    read: async (path) => files.get(path) ?? Promise.reject(new Error(`no ${path}`)),
    words: (all) => all.map((file) => `[picture ${file.path}]`).join(""),
  };
  return { files, keep };
}
function executor(answer: LlmCallResult = { value: { files: [{ mediaType: "image/png", bytes: PNG }], finishReason: "stop", model: "openai/gpt-image-2" }, metrics: { durationMs: 1, costUsd: 0.04, costSource: "provider" } }) {
  const seen: LlmCallDefinition[] = [];
  return { seen, leaf: new PromptExecutor({ runner: async (def) => (seen.push(def), answer) }) };
}
const ask = (over: Partial<PromptOp<InlineFamily>> = {}) => promptOp({ system: undefined, user: "a fox", config: { model: "openai/gpt-image-2" }, output: PICTURE, ...over });

describe("a step that asks for a picture", () => {
  it("asks for nothing else, and gives a reference to where it is kept, with its bytes nowhere in the record", async () => {
    const { seen, leaf } = executor();
    const { keep } = keeper();
    const out = await leaf.start(ask(), { files: keep, returnRecord: true }).result;
    expect(seen[0]!.outputModalities).toEqual(["image"]);
    expect(seen[0]!.schema).toBeUndefined();
    expect(out).toMatchObject({ value: { artifact: true, name: "1.png", format: "image/png", path: "/kept/1.png", hash: "abc" }, metrics: { costUsd: 0.04 } });
    const record = (out as { record?: unknown }).record;
    expect(record).toMatchObject({ kept: [{ path: "/kept/1.png", size: 4 }], entries: [{ role: "assistant", content: "[picture /kept/1.png]" }] });
    expect(record).not.toHaveProperty("files");
  });
  it("gives the bytes where nothing keeps files", async () => expect(await executor().leaf.start(ask(), {}).result).toMatchObject({ value: PNG }));
  it("fails, with what it cost, when it can't be kept", async () => {
    const out = await executor().leaf.start(ask(), { files: { ...keeper().keep, keep: () => Promise.reject(new Error("the disk is full")) } }).result;
    expect(out).toMatchObject({ error: { classification: "permanent", reason: expect.stringContaining("the disk is full") as string }, metrics: { costUsd: 0.04 } });
  });
  it("sends the pictures it is given, and refuses one that is gone", async () => {
    const { seen, leaf } = executor();
    const files = keeper().keep;
    await leaf.start(ask({ input: given(ref("old.png")) }), { files }).result;
    expect(seen[0]!.attachments).toEqual([{ mediaType: "image/png", filename: "old.png", data: PNG }]);
    expect(await leaf.start(ask({ input: given(ref("gone.png")) }), { files }).result).toMatchObject({ error: { reason: expect.stringContaining("could not be read: no /kept/gone.png") as string }, metrics: { costUsd: 0 } });
    expect(seen).toHaveLength(1);
  });
  it("is neither given nor measured against the conversation it is in, which has it from then on", async () => {
    const { seen, leaf } = executor();
    const session = { id: "s", mode: "append" } as unknown as ResolvedSession;
    Object.defineProperty(session, "messages", { value: () => Promise.reject(new Error("read for nothing")), enumerable: false });
    const out = (await leaf.start(ask(), { files: keeper().keep, returnRecord: true, session } as ExecServices).result) as { record?: { entries: unknown[] } };
    expect(seen[0]!.messages).toBeUndefined();
    expect(out.record?.entries).toMatchObject([{ role: "user" }, { role: "assistant" }]);
  });
});

describe("a text model given a picture", () => {
  const text = (model: string) => ask({ config: { model }, output: { name: "output", kind: "text" }, input: given(ref("old.png")) });
  it("is sent it, unless it can't see", async () => {
    const answer: LlmCallResult = { value: { value: "a fox", finishReason: "stop" }, metrics: { durationMs: 1, costUsd: 0, costSource: "table" } };
    const { seen, leaf } = executor(answer);
    const blind = ModelInfo.instance.list().find((row) => row.modalities?.input !== undefined && !row.modalities.input.includes("image"))!;
    expect(await leaf.start(text("anthropic/claude-opus-5-6"), { files: keeper().keep }).result).toMatchObject({ value: "a fox" });
    expect(seen[0]!.attachments).toHaveLength(1);
    expect(await leaf.start(text(`${blind.route}/${blind.model}`), { files: keeper().keep }).result).toMatchObject({ error: { reason: expect.stringContaining("can't see pictures, and one was sent with this") as string } });
  });
});

describe("pictures by name", () => {
  const names: Names = {
    ...parseNames({
      aliases: { draw: { from: "openai/gpt-image-2", set: { quality: "high", system: "In ink." } }, four: { from: { workflow: "art/four" }, type: "image", output: ".outputs.pictures[0]" }, wrong: { from: "draw", inputs: { picture: { default: "words" } } } },
      families: { image: { type: "image", lines: [{ then: "draw" }] }, image_edit: { type: "image_edit", lines: [{ then: "draw" }] }, text: { type: "text", lines: [{ then: "anthropic/claude-opus-5-6" }] } },
    }),
    routes: ["openai", "anthropic"],
    workflows: ["art/four"],
    typeOf: (model, wanted) => (model.includes("gpt-image") ? typeFor({ pictures: { parameters: {}, from: { min: 0, max: 9 } } }, wanted) : undefined),
  };
  const options = (more: Partial<NamesOptions> = {}): NamesOptions => ({ names: () => names, ...more });
  const applied = (op: PromptOp<InlineFamily>, more: Partial<NamesOptions> = {}) => {
    const out = applyNames(op, options(more));
    if ("refused" in out) throw new Error(out.refused);
    return out.op;
  };
  const chat = (user: string) => promptOp({ user, system: "You are a helpful agent.", config: { model: "anthropic/claude-opus-5-6", temperature: 1 }, output: { name: "output", kind: "text" } });

  it("are what a step that names nothing asks, by what it is given", () => {
    expect(applied(ask({ config: {} })).config).toMatchObject({ model: "openai/gpt-image-2", quality: "high" });
    expect(applyNames(ask({ config: {}, input: given(ref("old.png")) }), options())).toMatchObject({ asked: "image_edit" });
    expect(() => applied(ask({ config: {} }), { names: () => ({ ...names, families: {} }), fallback: "anthropic/claude-opus-5-6" })).toThrow("there is no family called 'image'");
    expect(() => applied(ask({ config: { model: "text" } }))).toThrow("this asks for text in, an image out");
  });
  it("answer one typed message, with nothing of the conversation's said to them", () => {
    const op = applied(chat("@image a red fox"), { typed: () => true });
    expect(op).toMatchObject({ user: "a red fox", system: "In ink.", config: { model: "openai/gpt-image-2", quality: "high" }, output: { kind: "blob" } });
    expect(op.config).not.toHaveProperty("temperature");
    expect(applied(chat("a red fox"), { typed: () => true })).toMatchObject({ config: { model: "anthropic/claude-opus-5-6" }, output: { kind: "text" } });
    expect(() => applied(chat("@image @text a red fox"), { typed: () => true })).toThrow("'image' makes a picture, and is asked by itself");
  });
  it("start from what was sent, else from the conversation's last picture, else say what is missing", () => {
    const evaluate = (expression: string): unknown => (expression === ".session.images[-1]" ? ref("last.png") : undefined);
    const pictures = (more: Partial<NamesOptions>): unknown => (applied(chat("@image_edit make it night"), { typed: () => true, ...more }).input as Record<string, { binding: { json: unknown } }>)["pictures"]?.binding.json;
    expect(pictures({ evaluate, messagePictures: () => [ref("sent.png")] })).toEqual([ref("sent.png")]);
    expect(pictures({ evaluate })).toEqual([ref("last.png")]);
    expect(() => pictures({})).toThrow("'image_edit' changes a picture, and there is none to change");
    expect(() => applied(chat("@wrong x"), { typed: () => true })).toThrow("is not a picture");
  });
  it("go with a message to the model that answers it", () => {
    expect(applied(chat("what is this?"), { typed: () => true, messagePictures: () => [ref("sent.png")] }).input).toHaveProperty("pictures");
  });
  it("can be a workflow's answer", async () => {
    const asked: unknown[] = [];
    const { leaf } = executor();
    const run = withNames(options({ workflows: { signatureOf: () => ({ inputs: { subject: { schema: { type: "string" }, required: true } }, outputs: { pictures: { schema: { type: "array", items: PICTURE.schema } } } }), run: async (one) => (asked.push(one), { outputs: { pictures: [ref("one.png"), ref("two.png")] } }), evaluate: (_, scope) => ((scope as { outputs: { pictures: unknown[] } }).outputs.pictures[0]) } }), leaf as never);
    expect(await run.start(ask({ config: { model: "four" } }), {}).result).toMatchObject({ value: ref("one.png") });
    expect(asked).toMatchObject([{ workflow: "art/four", inputs: { subject: "a fox" } }]);
  });
});
