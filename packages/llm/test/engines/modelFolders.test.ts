/** Where models are on a machine: Hugging Face's cache, other apps' folders, and a person's own. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extraModelPaths, findFolderGgufs, modelFolders, typedCounts } from "../../src/engines/index.js";

let home: string;
beforeEach(() => void (home = mkdtempSync(path.join(tmpdir(), "folders-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));
const put = (file: string, text = "GGUF"): string => {
  const full = path.join(home, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
};
const look = (options: { added?: string[]; install?: string } = {}) => modelFolders({ env: {}, home, platform: "linux", ...options });
const brief = (options?: { added?: string[]; install?: string }) => findFolderGgufs(look(options)).map((model) => [model.label, path.relative(home, model.folder!).split(path.sep).join("/")]);

describe("the folders", () => {
  it("are Hugging Face's, there or not, and the other apps' that are there", () => {
    expect(look()).toEqual([{ path: path.join(home, ".cache", "huggingface", "hub"), owner: "huggingface", label: "Hugging Face cache", installable: true, exists: false, forNew: true }]);
    put(".lmstudio/models/a/b/b-Q4_K_M.gguf");
    put(".unsloth/studio/exports/support/support-Q8_0.gguf");
    expect(look().map((folder) => [folder.owner, folder.installable])).toEqual([["huggingface", true], ["lmstudio", false], ["unsloth", false]]);
  });

  it("are the person's own too, there or not, each once", () => {
    const forNew = (options: { added?: string[]; install?: string }): string[] => look(options).filter((folder) => folder.forNew === true).map((folder) => folder.path);
    expect(forNew({ added: ["~/mine"], install: "~/new" })).toEqual([path.join(home, "new")]);
    expect(forNew({ added: ["~/mine"], install: path.join(home, ".cache", "huggingface", "hub") })).toEqual([path.join(home, ".cache", "huggingface", "hub")]);
    expect(look({ added: ["~/mine", path.join(home, "mine")], install: "~/new" }).slice(1).map((folder) => [folder.path, folder.owner, folder.exists])).toEqual([[path.join(home, "new"), "added", false], [path.join(home, "mine"), "added", false]]);
  });

  it("are where LM Studio's own settings put them", () => {
    put(".lmstudio/settings.json", JSON.stringify({ downloadsFolder: path.join(home, "big") }));
    put("big/owner/name-GGUF/name-Q4_K_M.gguf");
    expect(brief()).toEqual([["name · Q4_K_M", "big"]]);
  });
});

describe("the text models in them", () => {
  it("are told apart by folder and name, with the projector beside each and a split one whole", () => {
    put(".lmstudio/models/lms/Qwen4-35B-GGUF/Qwen4-35B-Q4_K_M.gguf");
    const eyes = put(".lmstudio/models/lms/Qwen4-35B-GGUF/mmproj-Qwen4-35B-BF16.gguf");
    for (const n of [1, 2]) put(`.lmstudio/models/lms/Big-GGUF/UD-IQ1_S/Big-UD-IQ1_S-0000${n}-of-00002.gguf`);
    const models = findFolderGgufs(look());
    expect(models.map(({ repo, label, parts, complete }) => ({ repo, label, parts, complete }))).toEqual([
      { repo: "lms/Big-GGUF", label: "Big · UD-IQ1_S", parts: 2, complete: true },
      { repo: "lms/Qwen4-35B-GGUF", label: "Qwen4-35B · Q4_K_M", parts: 1, complete: true },
    ]);
    expect(models[1]!.mmproj).toBe(eyes);
  });

  it("may be several in one folder, each called what its file is", () => {
    for (const file of ["gemma-3-Q4_K_M.gguf", "phi-5-Q8_0.gguf", "phi-5-Q4_K_M.gguf", "mmproj-gemma-3-F16.gguf"]) put(`mine/${file}`);
    const models = findFolderGgufs(look({ added: ["~/mine"] }));
    expect(models.map((model) => [model.label, model.mmproj !== undefined])).toEqual([["gemma-3 · Q4_K_M", true], ["phi-5 · Q4_K_M", false], ["phi-5 · Q8_0", false]]);
  });

  it("may be in Hugging Face's layout in a folder of the person's own, and are found once", () => {
    put("mine/models--org--Small-GGUF/snapshots/abc/Small-Q4_K_M.gguf");
    put("mine/loose-Q8_0.gguf");
    expect(brief({ added: ["~/mine"], install: "~/mine" })).toEqual([["Small · Q4_K_M", "mine"], ["loose · Q8_0", "mine"]]);
  });
});

describe("ComfyUI's", () => {
  it("folders are typed, and a GGUF in one is no text model", () => {
    put("ComfyUI/models/checkpoints/sdxl.safetensors");
    put("ComfyUI/models/loras/style/a.safetensors");
    put("ComfyUI/models/clip/t5-Q8_0.gguf");
    put("ComfyUI/models/loras/put_loras_here");
    const comfy = look().find((folder) => folder.owner === "comfyui")!;
    expect(typedCounts(comfy)).toEqual({ checkpoints: 1, loras: 1, text_encoders: 1 });
    expect(findFolderGgufs(look())).toEqual([]);
  });

  it("extra paths are read, one folder for each section", () => {
    put("forge/models/Stable-diffusion/x.safetensors");
    put("forge/models/Lora/l.safetensors");
    put("forge/models/LyCORIS/m.safetensors");
    const file = put(
      "ComfyUI/extra_model_paths.yaml",
      `# comment\na111:\n    base_path: ${path.join(home, "forge")}\n\n    checkpoints: models/Stable-diffusion # them\n    configs: models/Stable-diffusion\n    loras: |\n         models/Lora\n         models/LyCORIS\n#comfyui:\n#     base_path: nowhere\nother:\n  is_default: true\n  unet: "more/unet"\n`,
    );
    const [webui, other] = extraModelPaths(file);
    expect(webui).toMatchObject({ owner: "webui", label: "Stable Diffusion WebUI", path: path.join(home, "forge", "models"), exists: true, installable: false });
    expect(typedCounts(webui!)).toEqual({ checkpoints: 1, loras: 2 });
    expect(other).toMatchObject({ owner: "comfyui", types: { diffusion_models: [path.join(home, "ComfyUI", "more", "unet")] } });
    expect(extraModelPaths(path.join(home, "none.yaml"))).toEqual([]);
  });
});
