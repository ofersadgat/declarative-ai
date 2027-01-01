/** One picture call, against a stand-in for each provider: what is sent, what it cost, and what is never asked twice. */
import { describe, expect, it, vi } from "vitest";
import { createModelRouter, executeLlmCall, makeOpenRouterPictureSource, mediaTypeOf, openAiPictures, openRouterPictures, parseOpenRouterPicturePrices, parseOpenRouterPictures, pictureSize, type LlmCallDefinition, type LlmCallResult, type LlmFailure, type ModelRouter } from "../src/index.js";
import { modelRouterOptions, parseModelsConfig } from "../src/models-config.js";

/** A PNG's first bytes: 3 wide, 2 high. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2]);
const B64 = Buffer.from(PNG).toString("base64");

type Answer = { status?: number; body: unknown } | Error;
/** A provider that answers in turn and keeps what it was sent. */
function provider(route: "openrouter" | "openai", ...answers: Answer[]) {
  const sent: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    sent.push({ url, body: init.body === undefined ? {} : (JSON.parse(init.body as string) as Record<string, unknown>), headers: (init.headers ?? {}) as Record<string, string> });
    const next = answers.shift() ?? new Error("asked once too often");
    if (next instanceof Error) throw next;
    return next.body instanceof Uint8Array ? new Response(next.body as never, { status: next.status ?? 200 }) : new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof globalThis.fetch;
  const source = (route === "openrouter" ? openRouterPictures : openAiPictures)({ baseURL: "https://there/v1", apiKey: "k", fetch });
  const modelRouter = { picturesFrom: () => source } as unknown as ModelRouter;
  return { sent, ask: async (def: Partial<LlmCallDefinition>) => (await executeLlmCall({ model: "openrouter/some/model", outputModalities: ["image"], ...def } as LlmCallDefinition, { modelRouter })) as LlmCallResult & { error?: LlmFailure } };
}
const made = (usage?: unknown): Answer => ({ body: { data: [{ b64_json: B64 }], ...(usage !== undefined ? { usage } : {}) } });

describe("a picture call", () => {
  it("asks OpenRouter in its own words, and costs what it says", async () => {
    const { ask, sent } = provider("openrouter", made({ cost: 0.039, prompt_tokens: 5, completion_tokens: 1290 }));
    const out = await ask({ prompt: "a red fox", aspectRatio: "16:9", outputFormat: "png", seed: 7 });
    expect(out.error).toBeUndefined();
    expect(out.value).toMatchObject({ finishReason: "stop", files: [{ mediaType: "image/png", bytes: PNG }] });
    expect(out.metrics).toMatchObject({ costUsd: 0.039, costSource: "provider", inputTokens: 5, outputTokens: 1290 });
    expect(sent).toMatchObject([{ url: "https://there/v1/images", headers: { authorization: "Bearer k" }, body: { model: "some/model", prompt: "a red fox", aspect_ratio: "16:9", output_format: "png", seed: 7 } }]);
  });
  it("asks OpenAI at the edits address once it is given a picture, and is costed off the price list", async () => {
    const { ask, sent } = provider("openai", made({ input_tokens: 1100, input_tokens_details: { image_tokens: 1000, text_tokens: 100 }, output_tokens: 2000 }));
    const out = await ask({ model: "openai/gpt-image-2", prompt: "make it night", size: "1024x1024", attachments: [{ mediaType: "image/png", data: PNG }] });
    expect(sent[0]!.url).toBe("https://there/v1/images/edits");
    expect(sent[0]!.body).toEqual({ model: "gpt-image-2", prompt: "make it night", size: "1024x1024", images: [{ image_url: `data:image/png;base64,${B64}` }] });
    expect(out.metrics.costSource).toBe("table");
    expect(out.metrics.costUsd).toBeCloseTo((1000 * 8 + 100 * 5 + 2000 * 30) / 1e6, 6);
  });
  it("says it does not know a cost nobody told it", async () => {
    const out = await provider("openrouter", made()).ask({ prompt: "x" });
    expect(out.metrics).toMatchObject({ costSource: "unknown" });
  });
  it("is made from what was asked last, and not from the conversation before it", async () => {
    const { ask, sent } = provider("openrouter", made());
    await ask({ messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "a fox" }], system: "In watercolour." });
    expect(sent[0]!.body["prompt"]).toBe("In watercolour.\n\na fox");
  });
  it("reads a picture given as an address, without the key", async () => {
    const { ask, sent } = provider("openrouter", { body: { data: [{ url: "https://elsewhere/a.png" }] } }, { body: PNG });
    expect((await ask({ prompt: "x" })).value?.files?.[0]?.bytes).toEqual(PNG);
    expect(sent[1]).toMatchObject({ url: "https://elsewhere/a.png", headers: {} });
  });
});

describe("what a picture call refuses before it is sent", () => {
  const refusal = async (def: Partial<LlmCallDefinition>): Promise<string> => {
    const { ask, sent } = provider("openai");
    const out = await ask(def);
    expect(sent).toEqual([]);
    expect(out.metrics).toMatchObject({ costUsd: 0, costSource: "table" });
    return out.error?.reason ?? "it was sent";
  };
  it("a setting its model does not take, and a value it does not", async () => {
    expect(await refusal({ model: "openai/gpt-image-2", prompt: "x", aspectRatio: "1:1" })).toContain("openai/gpt-image-2 takes no 'aspectRatio'");
    expect(await refusal({ model: "openai/gpt-image-2", prompt: "x", quality: "best" })).toMatch(/takes .*high.* for 'quality', not 'best'/);
  });
  it("more pictures than its model takes, none of what it needs, and what is no picture", async () => {
    const one = { mediaType: "image/png", data: PNG };
    expect(await refusal({ model: "openai/gpt-image-2", prompt: "x", attachments: Array.from({ length: 50 }, () => one) })).toMatch(/starts from up to \d+ pictures, and was given 50/);
    expect(await refusal({ prompt: "x", attachments: [{ mediaType: "application/pdf", filename: "a.pdf", data: PNG }] })).toContain("a.pdf is application/pdf");
    expect(await refusal({ prompt: " " })).toContain("nothing says what the picture is to be");
  });
});

describe("a picture that may have been made", () => {
  it("is not asked for again", async () => {
    for (const answer of [{ status: 500, body: { error: { message: "internal" } } }, new Error("socket hang up"), { status: 502, body: {} }] as Answer[]) {
      const { ask, sent } = provider("openrouter", answer);
      const out = await ask({ prompt: "x" });
      expect(out.error).toMatchObject({ classification: "permanent", reason: expect.stringContaining("It was not asked again") as string });
      expect(out.metrics.costSource).toBe("unknown");
      expect(sent).toHaveLength(1);
    }
  });
  it("is not asked for again when its address can't be read, whatever that says", async () => {
    for (const lost of [{ status: 503, body: {} }, { status: 404, body: {} }, Object.assign(new Error("connect"), { code: "ECONNREFUSED" })] as Answer[]) {
      const out = await provider("openrouter", { body: { data: [{ url: "https://elsewhere/a.png" }] } }, lost).ask({ prompt: "x" });
      expect(out.error).toMatchObject({ classification: "permanent", reason: expect.stringContaining("the picture was made, and could not be fetched") as string });
    }
  });
  it("is left for a retry only where nothing was made", async () => {
    const busy = await provider("openrouter", { status: 429, body: { error: { message: "slow down" } } }).ask({ prompt: "x" });
    expect(busy.error).toMatchObject({ classification: "network-retriable", reason: expect.stringContaining("slow down") as string, rateLimited: true });
    const away = await provider("openrouter", Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("no"), { code: "ECONNREFUSED" }) })).ask({ prompt: "x" });
    expect(away.error?.classification).toBe("network-retriable");
  });
  it("gives a refusal in the provider's own words", async () => {
    const out = await provider("openai", { status: 400, body: { error: { message: "Your request was rejected by the safety system." } } }).ask({ prompt: "x" });
    expect(out.error?.classification).toBe("permanent");
    expect(out.error?.reason).toContain("rejected by the safety system");
  });
  it("is a failure, with its cost, when the answer holds no picture", async () => {
    const out = await provider("openrouter", { body: { data: [], usage: { cost: 0.02 } } }).ask({ prompt: "x" });
    expect(out.error?.reason).toContain("there was no picture in it");
    expect(out.metrics.costUsd).toBe(0.02);
  });
});

describe("where a picture can be asked", () => {
  it("is the two providers and a server of one's own, with a key where one is needed", () => {
    const router = createModelRouter({ skipDispatcher: true, openRouterApiKey: "k", openAiApiKey: "" });
    expect(() => router.picturesFrom!("openrouter/a/b")).not.toThrow();
    expect(() => router.picturesFrom!("openai/gpt-image-2")).toThrow("the openai route has no key");
    expect(() => router.picturesFrom!("anthropic/claude-opus-5-6")).toThrow("answers in text, and can't make a picture");
  });
  it("is where the settings point OpenRouter", () => {
    const models = parseModelsConfig({ routes: { openrouter: { baseURL: "http://127.0.0.1:9/v1" } } });
    expect(modelRouterOptions(models).openRouterBaseURL).toBe("http://127.0.0.1:9/v1");
  });
});

describe("the picture models OpenRouter lists", () => {
  const LIST = JSON.stringify({ data: [
    { id: "openai/gpt-image-9", name: "OpenAI: GPT Image 9", created: 1, architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] }, supported_parameters: { aspect_ratio: { type: "enum", values: ["1:1"] }, quality: { type: "enum", values: ["low", "high"] }, n: { type: "range", min: 1, max: 10 }, input_references: { type: "range", min: 0, max: 16 } } },
    { id: "a/words-only", supported_parameters: { seed: { type: "boolean" } } },
    { id: "a/says-nothing" },
  ] });
  const PRICES = JSON.stringify({ endpoints: [{ pricing: [{ billable: "output_image", unit: "token", cost_usd: 0.00003 }, { billable: "broken" }] }] });
  it("say what they take, and how many pictures they start from", () => {
    const rows = parseOpenRouterPictures(LIST);
    expect(rows.map((row) => row.model)).toEqual(["openai/gpt-image-9", "a/words-only"]);
    expect(rows[0]!.pictures).toEqual({ parameters: { type: "object", additionalProperties: false, properties: { aspectRatio: { enum: ["1:1"] }, quality: { enum: ["low", "high"] } } }, from: { min: 0, max: 16 } });
    expect(rows[1]!.pictures?.from).toBeUndefined();
    expect(parseOpenRouterPictures("not json")).toEqual([]);
  });
  it("come with their prices, and with OpenAI's own as OpenAI's route takes them", async () => {
    expect(parseOpenRouterPicturePrices(PRICES)).toEqual([{ of: "output_image", per: "token", usd: 0.00003 }]);
    const rows = await makeOpenRouterPictureSource(async (url) => {
      if (url.endsWith("words-only/endpoints")) throw new Error("away");
      return url.endsWith("/endpoints") ? PRICES : LIST;
    }, "https://list").fetchRows();
    expect(rows.map((row) => `${row.route}/${row.model}`)).toEqual(["openrouter/openai/gpt-image-9", "openrouter/a/words-only", "openai/gpt-image-9"]);
    expect(rows[2]!.pictures).toMatchObject({ prices: [{ usd: 0.00003 }], parameters: { properties: { size: {}, quality: {} } } });
    expect(rows[2]!.pictures!.parameters["properties"]).not.toHaveProperty("aspectRatio");
  });
});

describe("a picture's bytes", () => {
  it("say what they are and how big", () => {
    expect(mediaTypeOf(PNG)).toBe("image/png");
    expect(pictureSize(PNG)).toEqual({ width: 3, height: 2 });
    expect(pictureSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xc0, 0, 11, 8, 0, 5, 0, 9]))).toEqual({ width: 9, height: 5 });
    expect(pictureSize(PNG.subarray(0, 10))).toBeUndefined();
    expect(mediaTypeOf(new TextEncoder().encode('<?xml version="1.0"?><svg/>'))).toBe("image/svg+xml");
    expect(mediaTypeOf(new Uint8Array([1, 2]))).toBeUndefined();
  });
});
