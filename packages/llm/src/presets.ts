/**
 * A preset's MODEL — which model a call that picks the preset runs on, and how it is chosen
 * (`@declarative-ai/llm/presets`: pure, with no imports, so a browser or native client can read
 * presets too). Nothing runs a preset any more: `./names` took its place, and `movedNames` there says an
 * old block as names. What is left is what a settings page that still writes presets (topodiff's) reads.
 *
 * A preset's `model` is one of two things:
 *
 *  - **a model id** — `"claude-sonnet-5"`, `"claude-cli/opus"` — used as a call's own `model` is;
 *  - **candidates and a rule** — `{ "candidates": [...], "choose": … }` — one of the candidates this
 *    machine can reach answers, picked by the rule:
 *    - `first-available` — the first in the list;
 *    - `most-left` — the one whose account has the most allowance left in the window its next call
 *      would hit first. No reading ranks after a figure and before an account known to be spent;
 *      among equals the list's order decides — so with no readings at all it IS `first-available`.
 *
 * ## When the choice is made, and how long it holds
 *
 * When a SESSION is created: the first call of a conversation chooses, and every later call in the
 * same conversation keeps that model — a conversation that started on Opus does not continue on GPT-5
 * because a CLI was signed out halfway through. A resumed session reads the choice off its record
 * ({@link keptCandidate}), and the next NEW session chooses again.
 *
 * ## A preset's name where a model goes
 *
 * A model field may name a preset: a value that is EXACTLY the name of a configured preset means that
 * preset's model — its model only. That can only be unambiguous if a preset's name can never be read
 * as a model id, so {@link presetNameRefusal} refuses every name that could: one with a dash, a slash,
 * a dot or a colon (every model id has at least one, save the few a family claims — `o3` — which are
 * refused by family), and `default`, the word a route reads as "its own default".
 */

/** The rules a candidate list may be chosen from by. See the module comment. */
export const PRESET_CHOICES = ["first-available", "most-left"] as const;
export type PresetChoice = (typeof PRESET_CHOICES)[number];

/** A candidate list: the ids to try, in order, and how one is picked. */
export interface PresetCandidates {
  candidates: string[];
  choose: PresetChoice;
}

/** What a preset's `model` may hold. */
export type PresetModel = string | PresetCandidates;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The family (vendor) a BARE model id belongs to — `claude-sonnet-5` → `anthropic` — by prefix over the
 * families that exist; `undefined` for a name nothing here recognizes. A route prefix is dropped.
 */
export function modelFamilyOf(model: string): string | undefined {
  const bare = (model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model).toLowerCase();
  if (bare.startsWith("claude")) return "anthropic";
  if (bare.startsWith("gpt") || bare.startsWith("codex") || /^o[1-9]/.test(bare)) return "openai";
  if (bare.startsWith("gemini") || bare.startsWith("palm")) return "google";
  if (bare.startsWith("llama")) return "meta";
  if (bare.startsWith("mistral") || bare.startsWith("mixtral") || bare.startsWith("magistral")) return "mistral";
  if (bare.startsWith("deepseek")) return "deepseek";
  if (bare.startsWith("grok")) return "xai";
  if (bare.startsWith("qwen")) return "qwen";
  return undefined;
}

/**
 * Why `name` cannot be a preset's name, or `undefined` when it can — the rule that keeps a preset's
 * name and a model id from ever being the same string (see the module comment). A host checks it where
 * presets are parsed and where a person names a new one, so the two agree.
 */
export function presetNameRefusal(name: string, familyOf: (model: string) => string | undefined = modelFamilyOf): string | undefined {
  if (name.length === 0) return "a preset needs a name";
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    return "a preset's name is a word — letters, digits and _, starting with a letter — so it can never be read as a model id, which always has a - / . or :";
  }
  if (name === "default") return "'default' is what a route calls its own model, so it cannot also be a preset";
  const family = familyOf(name);
  if (family !== undefined) return `'${name}' reads as a model id of the ${family} family, so a model field naming it would be ambiguous`;
  return undefined;
}

/**
 * Parse one preset's `model`, strictly — `at` is the path, for the message. Strict about what is
 * PRESENT: a misspelt rule is a preset that quietly never chooses, and a candidate list with an empty
 * id is a candidate that can never answer.
 */
export function parsePresetModel(value: unknown, at: string): PresetModel {
  if (typeof value === "string") {
    if (value.trim().length === 0) throw new Error(`${at} must be a model id, or { candidates, choose }`);
    return value;
  }
  if (!isRecord(value)) throw new Error(`${at} must be a model id, or { "candidates": [...], "choose": "first-available" }`);
  for (const key of Object.keys(value)) {
    if (key !== "candidates" && key !== "choose") throw new Error(`${at}.${key} is not a field (candidates, choose)`);
  }
  const candidates = value["candidates"];
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error(`${at}.candidates must be a non-empty list of model ids`);
  candidates.forEach((id, i) => {
    if (typeof id !== "string" || id.trim().length === 0) throw new Error(`${at}.candidates[${i}] must be a model id`);
  });
  const choose = value["choose"];
  if (!PRESET_CHOICES.includes(choose as PresetChoice)) {
    throw new Error(`${at}.choose must be ${PRESET_CHOICES.map((c) => `"${c}"`).join(" or ")}`);
  }
  return { candidates: candidates as string[], choose: choose as PresetChoice };
}

/** The model ids a preset model names, in order — one for a plain id. */
export function candidatesOf(model: PresetModel): string[] {
  return typeof model === "string" ? [model] : [...model.candidates];
}

/** A preset's `model`, when it states one that parses — for readers of a document that was already validated. */
export function presetModelOf(preset: unknown): PresetModel | undefined {
  if (!isRecord(preset) || preset["model"] === undefined) return undefined;
  try {
    return parsePresetModel(preset["model"], "model");
  } catch {
    return undefined;
  }
}

/**
 * What a MODEL FIELD's value means: a model id, or — when it is exactly the name of a configured
 * preset — that preset's model. `presetless` is the preset named but stating no model: nothing to
 * resolve to, and not a model id either, so the caller says so rather than sending a preset's name to a
 * router as if it were a model.
 */
export function resolveModelField(value: string, presets: Record<string, unknown> | undefined): { model: PresetModel; preset?: string } | { presetless: string } {
  if (presets === undefined || !Object.prototype.hasOwnProperty.call(presets, value)) return { model: value };
  const model = presetModelOf(presets[value]);
  return model === undefined ? { presetless: value } : { model, preset: value };
}

/** Whether a route can take a call right now — the host's probe, as far as it has one. */
export type RouteHealth = (route: string) => { ok: true } | { ok: false; why: string };

/** Can this machine run a model id, and through which route — or why not, in words for a person. */
export type ModelAvailability = { available: true; route: string } | { available: false; why: string };

/** What a choice came to: the candidate and where it runs, or why none could. */
export type PresetChoiceOutcome = { model: string; route: string; index: number } | { refused: string; unavailable: Array<{ model: string; why: string }> };

/**
 * `first-available`: the first candidate this machine can run. Pure over an availability predicate (a
 * host's routes and probes, or a test's answer). When nothing is available the refusal names EVERY
 * candidate and why — "none of these is available" with nothing after it is a message a person can do
 * nothing with.
 */
export function chooseFirstAvailable(candidates: readonly string[], availability: (model: string) => ModelAvailability, preset?: string): PresetChoiceOutcome {
  const unavailable: Array<{ model: string; why: string }> = [];
  for (const [index, model] of candidates.entries()) {
    const answer = availability(model);
    if (answer.available) return { model, route: answer.route, index };
    unavailable.push({ model, why: answer.why });
  }
  const whose = preset === undefined ? "the candidates" : `the candidates of preset '${preset}'`;
  return {
    refused:
      candidates.length === 0
        ? `${whose} name no model to choose from`
        : `none of ${whose} is available here — ${unavailable.map((u) => `${u.model}: ${u.why}`).join("; ")}`,
    unavailable,
  };
}

/**
 * `most-left`: of the candidates this machine can run, the one with the most allowance LEFT (0–100) in
 * the window its next call would hit first. `left` answers `null` when nothing is known about the
 * candidate's account. Allowance left ranks first, then not knowing, then an account known to be spent;
 * among equals the list's order decides. Every candidate spent is not a refusal here: the call goes out,
 * is refused for the limit, and waits for the reset like any other.
 */
export function chooseMostLeft(
  candidates: readonly string[],
  availability: (model: string) => ModelAvailability,
  left: (model: string, route: string) => number | null,
  preset?: string,
): PresetChoiceOutcome {
  let best: { model: string; route: string; index: number; score: number } | undefined;
  const unavailable: Array<{ model: string; why: string }> = [];
  for (const [index, model] of candidates.entries()) {
    const answer = availability(model);
    if (!answer.available) {
      unavailable.push({ model, why: answer.why });
      continue;
    }
    const figure = left(model, answer.route);
    // Allowance left beats not knowing, and not knowing beats knowing there is none.
    const score = figure === null ? -1 : figure <= 0 ? -2 : figure;
    if (best === undefined || score > best.score) best = { model, route: answer.route, index, score };
  }
  if (best !== undefined) return { model: best.model, route: best.route, index: best.index };
  return chooseFirstAvailable(candidates, availability, preset);
}

/**
 * Which candidate a RECORDED model is, if any — how a resumed session keeps the model it started on.
 * The record holds what the transport REPORTED, under the route it ran on (`claude-cli/claude-opus-5-5`)
 * or as a dated snapshot of the id asked for (`claude-haiku-4-5-20251001`). So the route is dropped and a
 * candidate matches exactly, or as the stem of a dated id. Nothing looser: `gpt-5` is not `gpt-5-mini`.
 */
export function keptCandidate(candidates: readonly string[], recorded: string | undefined): string | undefined {
  if (recorded === undefined || recorded.length === 0) return undefined;
  const bare = (id: string): string => (id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id);
  const was = bare(recorded);
  const exact = candidates.find((c) => bare(c) === was);
  if (exact !== undefined) return exact;
  return candidates.find((c) => {
    const stem = bare(c);
    return was.startsWith(`${stem}-`) && /^\d{6,}$/.test(was.slice(stem.length + 1));
  });
}

/**
 * A model id as a person says it — `claude-opus-5-5` → `opus`, `claude-cli/claude-haiku-4-5` → `haiku`;
 * anything that is not a Claude family id is itself, less its route.
 */
export function shortModelName(id: string): string {
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  const claude = /^claude-([a-z]+)(?:-|$)/.exec(bare);
  return claude !== null ? claude[1]! : bare;
}

/** One line for a preset's model: `first available: opus · gpt-5.6-terra`. */
export function presetModelSummary(model: PresetModel | undefined): string {
  if (model === undefined) return "not set";
  if (typeof model === "string") return model;
  return `${model.choose === "most-left" ? "most left" : "first available"}: ${model.candidates.map(shortModelName).join(" · ")}`;
}
