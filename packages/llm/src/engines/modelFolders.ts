/**
 * MODEL FOLDERS — everywhere on this machine models are kept: Hugging Face's cache, the folders other
 * apps keep theirs in (LM Studio, Unsloth Studio, ComfyUI and what its `extra_model_paths.yaml` points
 * at), and the ones a person named. Another app's folder is READ: nothing here writes, moves or removes
 * a file in one, so a model it downloaded is used where it is rather than fetched again.
 *
 * Two layouts hold text models. Hugging Face's (`models--<owner>--<name>/snapshots/…`) is hfCache.ts's,
 * and a folder of a person's own may be one. Every other folder is plain: GGUFs in folders, `<owner>/<name>/`
 * as LM Studio has them or however a person put them, told apart by their names.
 *
 * ComfyUI's folders are typed (`checkpoints`, `loras`, `vae`…): what is in one is a model for pictures or
 * a part of one, never a text model to serve, even where it is a GGUF.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { quantOf, SHARD } from "./ggufFiles.js";
import { findCachedGgufs, ggufModels, huggingFaceCacheDir, huggingFaceCacheDirs, walk } from "./hfCache.js";
import type { CachedGguf, ModelFolder } from "./types.js";

export interface ModelFoldersOptions {
  env: Record<string, string | undefined>;
  home: string;
  /** Folders the person named to load from. */
  added?: readonly string[];
  /** The folder new models are installed into, when it is not Hugging Face's cache: always loaded from too. */
  install?: string;
  platform?: NodeJS.Platform;
}

/** How deep under a plain folder GGUFs are looked for: `<owner>/<name>/<quant>/`, and one more. */
const PLAIN_DEPTH = 4;

/** What ComfyUI calls each type, where an older name means the same folder. */
const TYPE_NAMES: Readonly<Record<string, string>> = { unet: "diffusion_models", clip: "text_encoders", t2i_adapter: "controlnet" };
/** ComfyUI's own types, by the folder each has under `models`. */
const COMFY_TYPES = [
  "checkpoints", "diffusion_models", "diffusers", "text_encoders", "vae", "vae_approx", "clip_vision", "audio_encoders", "loras", "controlnet", "style_models", "embeddings",
  "hypernetworks", "gligen", "photomaker", "model_patches", "upscale_models", "latent_upscale_models", "background_removal", "frame_interpolation", "geometry_estimation", "optical_flow", "detection", "classifiers",
];
/** What holds a model's weights. */
const WEIGHTS = /\.(safetensors|sft|ckpt|pt|pt2|bin|pth|pkl|gguf|onnx)$/i;

/** Every model folder, in the order they are read: a model in two of them is the first one's. */
export function modelFolders(options: ModelFoldersOptions): ModelFolder[] {
  const { env, home } = options;
  const platform = options.platform ?? process.platform;
  const out: ModelFolder[] = [];
  const seen = new Set<string>();
  const add = (folder: Omit<ModelFolder, "exists">, always = false): void => {
    const exists = isDir(folder.path);
    const key = keyOf(folder.path, platform);
    if ((!exists && !always) || seen.has(key)) return;
    seen.add(key);
    out.push({ ...folder, exists });
  };

  const caches = huggingFaceCacheDirs(env, home);
  for (const dir of caches.length > 0 ? caches : [huggingFaceCacheDir(env, home)]) add({ path: dir, owner: "huggingface", label: "Hugging Face cache", installable: true }, true);
  for (const dir of lmStudioFolders(home)) add({ path: dir, owner: "lmstudio", label: "LM Studio", installable: false });
  add({ path: path.join(home, ".unsloth", "studio", "exports"), owner: "unsloth", label: "Unsloth Studio", installable: false });
  for (const base of comfyBases(env, home, platform)) {
    add({ path: path.join(base, "models"), owner: "comfyui", label: "ComfyUI", installable: false, types: comfyTypes(path.join(base, "models")) });
    for (const file of ["extra_model_paths.yaml", "extra_models_config.yaml"]) for (const each of extraModelPaths(path.join(base, file))) add(each);
  }
  for (const file of comfyConfigs(env, home, platform)) for (const each of extraModelPaths(file)) add(each);
  for (const dir of [...(options.install !== undefined ? [options.install] : []), ...(options.added ?? [])]) {
    const full = homed(dir, home);
    add({ path: full, owner: "added", label: full, installable: true }, true);
  }
  const chosen = options.install === undefined ? undefined : keyOf(homed(options.install, home), platform);
  const forNew = out.find((folder) => folder.installable && (chosen === undefined || keyOf(folder.path, platform) === chosen));
  if (forNew !== undefined) forNew.forNew = true;
  return out;
}

/** Every text model in these folders, each saying which (`folder`). One file is one model, however many folders reach it. Never throws. */
export function findFolderGgufs(folders: readonly ModelFolder[]): CachedGguf[] {
  const out: CachedGguf[] = [];
  const seen = new Set<string>();
  const caches = folders.filter((folder) => folder.installable && folder.exists);
  const take = (models: readonly CachedGguf[], folder: string): void => {
    for (const model of models) {
      const key = keyOf(model.path, process.platform);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...model, folder });
    }
  };
  // Together: a repo in two caches is the first one's.
  const cached = findCachedGgufs({ env: {}, home: "", dirs: caches.map((folder) => folder.path) });
  for (const folder of folders) {
    if (!folder.exists || folder.types !== undefined) continue;
    if (folder.installable) take(cached.filter((model) => inside(model.path, folder.path)), folder.path);
    if (folder.owner !== "huggingface") take(plainGgufs(folder.path), folder.path);
  }
  return out;
}

/** The text models in a plain folder: GGUFs told apart by the folder they are in and what their names start with. */
export function plainGgufs(root: string): CachedGguf[] {
  const homes = new Map<string, string[]>();
  for (const file of walkPlain(root)) {
    const dir = path.dirname(file);
    // A quant in a folder of its own (`UD-IQ1_S/`) is the model's above it.
    const own = dir !== root && quantOf(path.basename(dir)) !== undefined && baseOf(path.basename(dir)) === "" ? path.dirname(dir) : dir;
    homes.set(own, [...(homes.get(own) ?? []), file]);
  }
  const out: CachedGguf[] = [];
  for (const [dir, files] of homes) {
    const beside = files.filter((file) => /^mmproj/i.test(path.basename(file)));
    const models = new Map<string, string[]>();
    for (const file of files) {
      if (beside.includes(file)) continue;
      const base = baseOf(path.basename(file));
      models.set(base.toLowerCase(), [...(models.get(base.toLowerCase()) ?? []), file]);
    }
    const under = path.relative(root, dir).split(path.sep).filter((part) => part !== "");
    for (const [base, own] of models) {
      // A folder of one model is that model's; of several, each is called what its own file is.
      const name = baseOf(path.basename(own[0]!));
      const repo = under.length >= 2 && models.size === 1 ? under.slice(-2).join("/") : name;
      const projectors = models.size === 1 ? beside : beside.filter((file) => path.basename(file).toLowerCase().includes(base));
      out.push(...ggufModels(dir, [...own, ...projectors], repo, ""));
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** How many files of each type a typed folder holds, the types with none left out. */
export function typedCounts(folder: Pick<ModelFolder, "types">): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [type, dirs] of Object.entries(folder.types ?? {})) {
    const n = dirs.reduce((sum, dir) => sum + countWeights(dir, 3), 0);
    if (n > 0) out[type] = n;
  }
  return out;
}

/** What a ComfyUI `extra_model_paths.yaml` points at, a folder for each of its sections. A file not there, or not one, is none. */
export function extraModelPaths(file: string): ModelFolder[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: ModelFolder[] = [];
  for (const [name, said] of Object.entries(sectionsOf(text))) {
    const base = said["base_path"]?.[0];
    const from = base !== undefined ? path.resolve(path.dirname(file), base) : path.dirname(file);
    const types: Record<string, string[]> = {};
    for (const [key, dirs] of Object.entries(said)) {
      if (key === "base_path" || key === "is_default" || key === "custom_nodes" || key === "configs") continue;
      const type = TYPE_NAMES[key] ?? key;
      types[type] = [...(types[type] ?? []), ...dirs.map((dir) => path.resolve(from, dir))];
    }
    if (Object.keys(types).length === 0) continue;
    const webui = /a111|webui|forge|automatic/i.test(name);
    out.push({ path: webui && isDir(path.join(from, "models")) ? path.join(from, "models") : from, owner: webui ? "webui" : "comfyui", label: webui ? "Stable Diffusion WebUI" : "ComfyUI", exists: isDir(from), installable: false, types });
  }
  return out;
}

/** The sections of ComfyUI's file: names over `key: value` lines, a value of several lines after `|`. Nothing else of YAML is in it. */
function sectionsOf(text: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  let section: Record<string, string[]> | undefined;
  let several: { into: string[]; indent: number } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (several !== undefined && indent > several.indent) {
      several.into.push(unquoted(line.trim()));
      continue;
    }
    several = undefined;
    const match = /^([^:\s][^:]*):(?:\s+(.*))?$/.exec(line.trim());
    if (match === null) continue;
    const value = (match[2] ?? "").trim();
    if (indent === 0) {
      section = out[unquoted(match[1]!)] = {};
    } else if (section !== undefined) {
      const into: string[] = (section[match[1]!.trim()] = []);
      if (/^[|>][+-]?$/.test(value)) several = { into, indent };
      else if (value !== "") into.push(unquoted(value));
    }
  }
  return out;
}

const unquoted = (value: string): string => value.replace(/^(["'])(.*)\1$/, "$2");

/** Where LM Studio keeps models: its own home's `models`, or the folder its settings name. */
function lmStudioFolders(home: string): string[] {
  const pointed = readText(path.join(home, ".lmstudio-home-pointer"))?.trim();
  const out: string[] = [];
  for (const base of [...(pointed !== undefined && pointed !== "" ? [pointed] : []), path.join(home, ".lmstudio"), path.join(home, ".cache", "lm-studio")]) {
    const chosen = jsonOf(path.join(base, "settings.json"))?.["downloadsFolder"];
    if (typeof chosen === "string" && chosen !== "") out.push(chosen);
    out.push(path.join(base, "models"));
  }
  return out;
}

/** Where Comfy Desktop keeps its own settings. */
const comfySettings = (env: Record<string, string | undefined>, home: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? path.join(env["APPDATA"] ?? path.join(home, "AppData", "Roaming"), "ComfyUI") : platform === "darwin" ? path.join(home, "Library", "Application Support", "ComfyUI") : path.join(env["XDG_CONFIG_HOME"] ?? path.join(home, ".config"), "ComfyUI");

const comfyConfigs = (env: Record<string, string | undefined>, home: string, platform: NodeJS.Platform): string[] => [path.join(comfySettings(env, home, platform), "extra_models_config.yaml")];

/** The ComfyUI installs: the one a variable names, Comfy Desktop's, and the folders people unpack it in. */
function comfyBases(env: Record<string, string | undefined>, home: string, platform: NodeJS.Platform): string[] {
  const desktop = jsonOf(path.join(comfySettings(env, home, platform), "config.json"))?.["basePath"];
  return [
    ...(env["COMFYUI_PATH"] ? [env["COMFYUI_PATH"]] : []),
    ...(typeof desktop === "string" && desktop !== "" ? [desktop] : []),
    path.join(home, "ComfyUI"),
    path.join(home, "Documents", "ComfyUI"),
  ].filter((dir) => isDir(path.join(dir, "models")));
}

/** ComfyUI's own types under a `models` folder, an older folder's name counted as the newer's. */
function comfyTypes(models: string): Record<string, string[]> {
  const types: Record<string, string[]> = Object.fromEntries(COMFY_TYPES.map((type) => [type, [path.join(models, type)]]));
  for (const [old, type] of Object.entries(TYPE_NAMES)) types[type]?.push(path.join(models, old));
  return types;
}

/** Every GGUF under a plain folder, but for what Hugging Face's layout keeps under it. */
function walkPlain(root: string): string[] {
  const out: string[] = [];
  for (const entry of entriesOf(root)) {
    const full = path.join(root, entry);
    if (/^(models|datasets|spaces)--/.test(entry) || entry.startsWith(".")) continue;
    if (isDir(full)) out.push(...(entry === "blobs" ? [] : walk(full, PLAIN_DEPTH - 1)));
    else if (/\.gguf$/i.test(entry)) out.push(full);
  }
  return out;
}

function countWeights(dir: string, depth: number): number {
  let n = 0;
  for (const entry of entriesOf(dir)) {
    const full = path.join(dir, entry);
    if (WEIGHTS.test(entry)) n++;
    else if (depth > 0 && isDir(full)) n += countWeights(full, depth - 1);
  }
  return n;
}

/** What a GGUF's name says before its quant and its part: `Qwen4-35B-A3B` of `Qwen4-35B-A3B-Q4_K_M-00001-of-00002.gguf`. */
function baseOf(file: string): string {
  const stem = SHARD.exec(file)?.[1] ?? file.replace(/\.gguf$/i, "");
  const quant = quantOf(file.endsWith(".gguf") ? file : `${file}.gguf`);
  if (quant === undefined) return stem;
  const at = stem.toUpperCase().lastIndexOf(quant);
  return at < 0 ? stem : stem.slice(0, at).replace(/[-_.\s]+$/, "");
}

const homed = (dir: string, home: string): string => path.resolve(dir === "~" || /^~[\\/]/.test(dir) ? path.join(home, dir.slice(1)) : dir);
const keyOf = (file: string, platform: NodeJS.Platform): string => {
  const full = path.resolve(file);
  return platform === "win32" ? full.toLowerCase() : full;
};
const inside = (file: string, dir: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const isDir = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};
const entriesOf = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};
const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};
const jsonOf = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readText(file) ?? "") as Record<string, unknown>;
  } catch {
    return undefined;
  }
};
