import { describe, expect, it } from "vitest";
import type { SpeechRoute } from "../src/engines/speechTypes.js";
import { speechModelCatalog } from "../src/engines/speechModels.js";
import { movedSpeech, nameProblems, parseNames, resolveNames, speechAnswers, speechCall, speechNameFor, speechOn, speechOptions, speechTaskOf, speechUsed, typeOfStack, withSpeech, type Names } from "../src/names/index.js";

const whisper: SpeechRoute = { kind: "whisper", model: "C:/hub/ggml-small-q8_0.bin", entry: "whisper:small-q8_0", baseURL: "http://127.0.0.1:1/x", serve: { command: "w", args: [] } };
const kokoro: SpeechRoute = {
  kind: "audiocpp",
  model: "C:/hub/kokoro-82m-q8_0.gguf",
  entry: "audiocpp:Kokoro-82M-GGUF:q8_0",
  baseURL: "http://127.0.0.1:2",
  modelId: "s",
  serve: { command: "a", args: ["--config", "c"], config: { models: [{ task: "tts" }] } },
};
const piper: SpeechRoute = { ...kokoro, entry: "audiocpp:Piper-TTS-GGUF:en-us-lessac-medium", model: "C:/hub/piper.gguf" };
const speech = { "whisper-small": whisper, "kokoro-82m": kokoro };
const here = (names: Names = {}): Names => withSpeech({ routes: ["anthropic", "claude-cli"], ...names }, speech);
const facts = { canAnswer: (model: string) => speechAnswers(model, speech) ?? ({ available: true, route: "claude-cli" } as const) };

describe("speech by name", () => {
  it("calls each model of the catalog by a name of its own", () => {
    const names = speechModelCatalog().reduce<Record<string, SpeechRoute>>((so, entry) => ({ ...so, [speechNameFor({ entry: entry.id, model: "x" }, so)]: { ...kokoro, entry: entry.id } }), {});
    expect(Object.keys(names)).toHaveLength(speechModelCatalog().length);
    expect(Object.keys(names)).toEqual(expect.arrayContaining(["whisper-small", "whisper-small.en", "whisper-large-v3-turbo", "whisper-large-v3-turbo-q8_0", "kokoro-82m", "piper-tts-en-us-lessac-medium", "moonshine-streaming-tiny", "supertonic-3"]));
    expect(speechNameFor({ entry: kokoro.entry, model: "elsewhere" }, { heart: kokoro })).toBe("heart");
    expect(speechNameFor({ model: "D:\\mine\\My Voice.gguf" })).toBe("my-voice");
  });

  it("asks a served model as any other, and knows what each does", () => {
    expect([speechTaskOf(whisper), speechTaskOf(kokoro), speechTaskOf({ ...kokoro, serve: { ...kokoro.serve, config: { models: [{ task: "asr" }] } } })]).toEqual(["transcribe", "speak", "transcribe"]);
    const names = here({ aliases: { narrator: { from: "speech/kokoro-82m", set: { voice: "af_heart", speed: 1.1 } } }, families: { speak: { type: "speak", lines: [{ then: "narrator" }] } } });
    expect(typeOfStack("narrator", names)).toBe("speak");
    expect(resolveNames(undefined, names, { type: "speak", facts })).toMatchObject({ model: "speech/kokoro-82m", set: { voice: "af_heart", speed: 1.1 }, type: "speak" });
    expect(resolveNames("narrator", names, { type: "text", facts })).toMatchObject({ refused: "'narrator' is text in, sound out; this asks for a conversation in, text out" });
    expect(resolveNames(undefined, names, { type: "transcribe", facts })).toMatchObject({ refused: expect.stringContaining("no family called 'transcribe'") });
    expect(resolveNames("speech/whisper-tiny", names, { type: "transcribe", facts })).toMatchObject({ refused: expect.stringContaining("no speech model is called 'whisper-tiny' here") });
    expect(resolveNames("gpt-image-2", names, { type: "image" })).toMatchObject({ model: "gpt-image-2" });
    expect(resolveNames("claude-opus-5-6", names, { type: "speak", facts })).toMatchObject({ refused: expect.stringContaining("this asks for text in, sound out") });
    expect(speechAnswers("speech/kokoro-82m", speech, () => "its file is gone")).toEqual({ available: false, why: "its file is gone" });
    expect(speechAnswers("claude-opus-5-6", speech)).toBeUndefined();
    expect(nameProblems({ ...names, families: { transcribe: { type: "transcribe", lines: [{ then: "narrator" }] } } })[0]?.why).toContain("'narrator' is text in, sound out");
  });

  it("says which model a call asks and how, or why none can be", () => {
    const names = here({ aliases: { narrator: { from: "speech/kokoro-82m", set: { voice: "af_heart", speed: 1.1 } }, long: { from: "narrator", set: { voice: "am_adam" } } }, families: { speak: { type: "speak", lines: [{ when: { tokens: { over: 10 } }, then: "long" }, { then: "narrator" }] } } });
    expect(speechCall("speak", { text: "Short." }, names, facts)).toEqual({ options: { route: "kokoro-82m", voice: "af_heart", speed: 1.1 } });
    expect(speechCall("speak", { text: "word ".repeat(40) }, names, facts)).toEqual({ options: { route: "kokoro-82m", voice: "am_adam", speed: 1.1 } });
    expect(speechCall("speak", { model: "long", own: { voice: "bf_emma" } }, names, facts)).toMatchObject({ options: { voice: "bf_emma" } });
    expect(speechCall("transcribe", {}, names, facts)).toMatchObject({ unset: true });
    expect(speechCall("transcribe", { model: "narrator" }, names, facts)).toEqual({ refused: expect.stringContaining("this asks for sound in, text out") });
  });

  it("switches a family between two voices of one model", () => {
    const names = here({
      aliases: { narrator: { from: "speech/kokoro-82m", set: { voice: "af_heart" } }, brisk: { from: "narrator", set: { voice: "am_adam", speed: 1.4 } } },
      families: { speak: { type: "speak", lines: [{ when: { tokens: { over: 200 } }, then: "brisk" }, { then: "narrator" }] } },
    });
    const said = (tokens: number) => {
      const out = resolveNames(undefined, names, { type: "speak", facts: { ...facts, tokens } });
      return "refused" in out ? out.refused : speechOptions(out.set);
    };
    expect([said(20), said(500)]).toEqual([{ voice: "af_heart" }, { voice: "am_adam", speed: 1.4 }]);
    expect(speechUsed("speak", names)).toEqual({ models: ["kokoro-82m"], lines: 2 });
    expect(speechOptions({ voice: "af_heart", speed: 1.1 }, { voice: "am_adam", language: undefined })).toEqual({ voice: "am_adam", speed: 1.1 });
  });

  it("puts a model on a task without losing what another is set to", () => {
    expect(speechOn("transcribe", "whisper-small", here())).toEqual({ aliases: { dictation: { from: "speech/whisper-small" } }, families: { transcribe: { type: "transcribe", lines: [{ then: "dictation" }] } } });
    const narrator = { from: "speech/kokoro-82m", set: { voice: "af_heart", speed: 1.1 } };
    const names = here({ aliases: { narrator }, families: { speak: { type: "speak", lines: [{ when: { tokens: { over: 9 } }, then: "narrator" }, { then: "narrator" }] } } });
    // Another voice for the one that answers: its alias, and nothing else of it.
    expect(speechOn("speak", "kokoro-82m", names, "am_adam")).toEqual({ aliases: { narrator: { from: "speech/kokoro-82m", set: { voice: "am_adam", speed: 1.1 } } } });
    expect(speechOn("speak", "kokoro-82m", names, "af_heart")).toEqual({});
    // Another model: an alias of its own, on the last line.
    expect(speechOn("speak", "piper", names)).toEqual({
      aliases: { narrator_piper: { from: "speech/piper" } },
      families: { speak: { type: "speak", lines: [{ when: { tokens: { over: 9 } }, then: "narrator" }, { then: "narrator_piper" }] } },
    });
    // And back: the alias there is.
    const back = here({ aliases: { narrator, narrator_piper: { from: "speech/piper" } }, families: { speak: { type: "speak", lines: [{ then: "narrator_piper" }] } } });
    expect(speechOn("speak", "kokoro-82m", back, "af_heart")).toEqual({ families: { speak: { type: "speak", lines: [{ then: "narrator" }] } } });
  });

  it("moves a server for each task to names, its voice onto an alias", () => {
    const moved = movedSpeech({ transcribe: whisper, speak: { ...kokoro, voice: "am_adam" } }, { aliases: { quick: { from: "claude-haiku-5-5" } } });
    expect(moved).toEqual({
      speech: { "whisper-small": whisper, "kokoro-82m": { ...kokoro, voice: "am_adam" } },
      aliases: { quick: { from: "claude-haiku-5-5" }, dictation: { from: "speech/whisper-small" }, narrator: { from: "speech/kokoro-82m", set: { voice: "am_adam" } } },
      families: { transcribe: { type: "transcribe", lines: [{ then: "dictation" }] }, speak: { type: "speak", lines: [{ then: "narrator" }] } },
    });
    expect(() => parseNames({ aliases: moved.aliases, families: moved.families })).not.toThrow();
    // A layer over another that reads aloud with another model keeps its own, and leaves the one below alone.
    const over = movedSpeech({ speak: { ...piper, voice: "lessac" } }, {}, { aliases: moved.aliases, families: moved.families });
    expect(over.aliases).toEqual({ narrator_piper_tts_en_us_lessac_medium: { from: "speech/piper-tts-en-us-lessac-medium", set: { voice: "lessac" } } });
    expect(over.families).toEqual({ speak: { type: "speak", lines: [{ then: "narrator_piper_tts_en_us_lessac_medium" }] } });
    // A name somebody has already is not taken; what is no route is left out.
    expect(movedSpeech({ transcribe: whisper, speak: null }, { aliases: { dictation: { from: { type: "text" } } } }).aliases).toEqual({ dictation: { from: { type: "text" } }, dictation_whisper_small: { from: "speech/whisper-small" } });
  });
});
