/**
 * SPEECH MODELS — the curated list the apps offer, which of them are in Hugging Face's cache, and
 * downloading one into that cache (or removing one).
 *
 * A curated list rather than a search: a speech model is a file (whisper's `ggml-*.bin`) or a package of
 * files (an audio.cpp GGUF, with PocketTTS's voice states beside it) that the server must be told the
 * FAMILY of, which nothing on the hub says. The sizes and checksums are the hub's, recorded when the list
 * was written (a test checks them against a recorded listing); a download reads the repo's real list and
 * fetches whatever `main` is at, so a newer upload is fetched as it is.
 *
 * Everything goes through Hugging Face's own cache layout, so a model Unsloth Studio downloaded
 * (`audio-cpp/audio.cpp-gguf`, `ggerganov/whisper.cpp`) is found here, and one downloaded here is one
 * Studio finds.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { downloadRepoFiles } from "./download.js";
import { huggingFaceCacheDirs } from "./hfCache.js";
import { checkRepoId, repoFolderName } from "./hub.js";
import { safeFileName } from "./assets.js";
import { sharedBlobTarget, sweepSharedBlob } from "./sharedBlobs.js";
import { CHUNK_RECORD_SUFFIX } from "./xetDownload.js";
import type { DownloadedFiles, DownloadFilesOptions } from "./types.js";
import type { HubOptions } from "./types.js";
import type { CachedSpeechModel, SpeechDownloadProgress, SpeechModelEntry } from "./speechTypes.js";

/** One file of a catalog entry, as the hub listed it when the catalog was written. */
export interface SpeechCatalogFile {
  path: string;
  size: number;
  sha256: string;
}

type Row = Omit<SpeechModelEntry, "files" | "sizeBytes"> & { files: SpeechCatalogFile[] };

const WHISPER_REPO = "ggerganov/whisper.cpp";
const AUDIO_REPO = "audio-cpp/audio.cpp-gguf";
const MULTI = "English and 98 other languages";

function whisper(name: string, label: string, note: string, file: SpeechCatalogFile, extra: Partial<Row> = {}): Row {
  return {
    id: `whisper:${name}`,
    kind: "whisper",
    tasks: ["transcribe"],
    label,
    note,
    repo: WHISPER_REPO,
    files: [file],
    languages: /\.en/.test(name) ? "English" : MULTI,
    ...extra,
  };
}

const KOKORO_VOICES = [
  "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
  "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa",
  "bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
  "ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi", "if_sara", "im_nicola",
  "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo", "pf_dora", "pm_alex", "pm_santa",
  "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
];

const ROWS: Row[] = [
  // --- whisper.cpp: speech to text ---
  whisper("small-q8_0", "Whisper small (q8_0)", "Good for dictation in English and 98 other languages; quick on the processor", { path: "ggml-small-q8_0.bin", size: 264464607, sha256: "49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f" }, { recommended: true }),
  whisper("small.en-q8_0", "Whisper small, English (q8_0)", "English only, a little more accurate in English than the multilingual small", { path: "ggml-small.en-q8_0.bin", size: 264477561, sha256: "67a179f608ea6114bd3fdb9060e762b588a3fb3bd00c4387971be4d177958067" }),
  whisper("large-v3-turbo-q5_0", "Whisper large-v3 turbo (q5_0)", "The best for dictation with a GPU: near large-v3's accuracy, several times faster", { path: "ggml-large-v3-turbo-q5_0.bin", size: 574041195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" }),
  whisper("large-v3-turbo-q8_0", "Whisper large-v3 turbo (q8_0)", "large-v3 turbo at higher precision; wants a GPU", { path: "ggml-large-v3-turbo-q8_0.bin", size: 874188075, sha256: "317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1" }),
  whisper("large-v3-turbo", "Whisper large-v3 turbo", "large-v3 turbo unquantized (F16); wants a GPU", { path: "ggml-large-v3-turbo.bin", size: 1624555275, sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69" }),
  whisper("large-v3-q5_0", "Whisper large-v3 (q5_0)", "The most accurate whisper, and the slowest; wants a GPU", { path: "ggml-large-v3-q5_0.bin", size: 1081140203, sha256: "d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1" }),
  whisper("medium-q8_0", "Whisper medium (q8_0)", "More accurate than small, slower; best with a GPU", { path: "ggml-medium-q8_0.bin", size: 823369779, sha256: "42a1ffcbe4167d224232443396968db4d02d4e8e87e213d3ee2e03095dea6502" }),
  whisper("medium.en-q8_0", "Whisper medium, English (q8_0)", "English only; more accurate than small, slower", { path: "ggml-medium.en-q8_0.bin", size: 823382461, sha256: "43fa2cd084de5a04399a896a9a7a786064e221365c01700cea4666005218f11c" }),
  whisper("base-q8_0", "Whisper base (q8_0)", "Small and fast; fine for clear speech", { path: "ggml-base-q8_0.bin", size: 81768585, sha256: "c577b9a86e7e048a0b7eada054f4dd79a56bbfa911fbdacf900ac5b567cbb7d9" }),
  whisper("base.en-q8_0", "Whisper base, English (q8_0)", "English only; small and fast, fine for clear speech", { path: "ggml-base.en-q8_0.bin", size: 81781811, sha256: "a4d4a0768075e13cfd7e19df3ae2dbc4a68d37d36a7dad45e8410c9a34f8c87e" }),
  whisper("tiny-q8_0", "Whisper tiny (q8_0)", "The smallest and fastest; makes mistakes", { path: "ggml-tiny-q8_0.bin", size: 43537433, sha256: "c2085835d3f50733e2ff6e4b41ae8a2b8d8110461e18821b09a15c40c42d1cca" }),
  whisper("tiny.en-q8_0", "Whisper tiny, English (q8_0)", "English only; the smallest and fastest, makes mistakes", { path: "ggml-tiny.en-q8_0.bin", size: 43550795, sha256: "5bc2b3860aa151a4c6e7bb095e1fcce7cf12c7b020ca08dcec0c6d018bb7dd94" }),

  // --- audio.cpp: speech to text ---
  {
    id: "audiocpp:Qwen3-ASR-0.6B-GGUF:q8_0",
    kind: "audiocpp",
    tasks: ["transcribe"],
    label: "Qwen3-ASR 0.6B (q8_0)",
    note: "Accurate dictation in 30 languages and Chinese dialects; best with a GPU",
    repo: AUDIO_REPO,
    files: [{ path: "Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf", size: 1151279968, sha256: "5c53bbb9a6b2ade85c16c290c560658ca18b78a23c323378528f1f945683fcbe" }],
    family: "qwen3_asr",
    entry: "Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf",
    languages: "Chinese, English, Cantonese and 28 more",
    recommended: true,
  },
  {
    id: "audiocpp:Parakeet-TDT-0.6B-v3-GGUF:q8_0",
    kind: "audiocpp",
    tasks: ["transcribe"],
    label: "Parakeet-TDT 0.6B v3 (q8_0)",
    note: "NVIDIA's fast, accurate transcription in 25 European languages",
    repo: AUDIO_REPO,
    files: [{ path: "Parakeet-TDT-0.6B-v3-GGUF/parakeet-tdt-0.6b-v3-q8_0.gguf", size: 915735472, sha256: "50d4acd0c99b71cd16a8521c3ffc14aa95fc7363b85df8e7cb5dae0c6c5c1b06" }],
    family: "parakeet_tdt",
    entry: "Parakeet-TDT-0.6B-v3-GGUF/parakeet-tdt-0.6b-v3-q8_0.gguf",
    languages: "25 European languages",
  },
  {
    id: "audiocpp:Canary-180M-Flash-GGUF:q8_0",
    kind: "audiocpp",
    tasks: ["transcribe"],
    label: "Canary 180M Flash (q8_0)",
    note: "Small and quick, in English, German, Spanish and French",
    repo: AUDIO_REPO,
    files: [{ path: "Canary-180M-Flash-GGUF/canary-180m-flash-q8_0.gguf", size: 249496928, sha256: "fa751a543aa0db02ce6f0487ed836f95255f09a34db021cd4c280ed301089517" }],
    family: "canary_asr",
    entry: "Canary-180M-Flash-GGUF/canary-180m-flash-q8_0.gguf",
    languages: "English, German, Spanish, French",
  },
  {
    id: "audiocpp:Moonshine-Streaming-GGUF:tiny-q8_0",
    kind: "audiocpp",
    tasks: ["transcribe"],
    label: "Moonshine tiny (q8_0)",
    note: "Tiny and very fast English transcription; makes mistakes",
    repo: AUDIO_REPO,
    files: [{ path: "Moonshine-Streaming-GGUF/moonshine-streaming-tiny-q8_0.gguf", size: 60409088, sha256: "0f795f14924dbfe40d2ee0e220382c9b23cd9e89064c6ffb97e236d81f1d7020" }],
    family: "moonshine_asr",
    entry: "Moonshine-Streaming-GGUF/moonshine-streaming-tiny-q8_0.gguf",
    languages: "English",
  },
  {
    id: "audiocpp:Moonshine-Streaming-GGUF:small-q8_0",
    kind: "audiocpp",
    tasks: ["transcribe"],
    label: "Moonshine small (q8_0)",
    note: "Fast English transcription, more accurate than tiny",
    repo: AUDIO_REPO,
    files: [{ path: "Moonshine-Streaming-GGUF/moonshine-streaming-small-q8_0.gguf", size: 300622464, sha256: "98731a08788a6dacc5dc56f32f36153f3373629adc7163ac83498a2702f210a9" }],
    family: "moonshine_asr",
    entry: "Moonshine-Streaming-GGUF/moonshine-streaming-small-q8_0.gguf",
    languages: "English",
  },

  // --- audio.cpp: text to speech ---
  {
    id: "audiocpp:Kokoro-82M-GGUF:q8_0",
    kind: "audiocpp",
    tasks: ["speak"],
    label: "Kokoro 82M (q8_0)",
    note: "Natural reading voices, fast even on the processor; 54 voices in 9 languages",
    repo: AUDIO_REPO,
    files: [{ path: "Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf", size: 189550976, sha256: "9a4ca6176460cdc8c7845b804c0bbe85a4791ee3ffff568a3fdadbb708c63f47" }],
    family: "kokoro_tts",
    entry: "Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf",
    voices: KOKORO_VOICES,
    needsEspeak: true,
    languages: "English (US, UK), Spanish, French, Hindi, Italian, Japanese, Portuguese, Chinese",
    recommended: true,
  },
  {
    id: "audiocpp:Piper-TTS-GGUF:en-us-lessac-medium",
    kind: "audiocpp",
    tasks: ["speak"],
    label: "Piper, Lessac (US English)",
    note: "One clear US English voice; small and fast",
    repo: AUDIO_REPO,
    files: [{ path: "Piper-TTS-GGUF/piper-en-us-lessac-medium-orig.gguf", size: 62662016, sha256: "12432fab389024e7f839fbc0d989afba46e74bf0d2fa75495642b3ae44a4b093" }],
    family: "piper_tts",
    entry: "Piper-TTS-GGUF/piper-en-us-lessac-medium-orig.gguf",
    needsEspeak: true,
    languages: "English (US)",
  },
  {
    id: "audiocpp:KittenTTS-GGUF:mini-0.8",
    kind: "audiocpp",
    tasks: ["speak"],
    label: "KittenTTS mini 0.8",
    note: "Eight expressive English voices",
    repo: AUDIO_REPO,
    files: [{ path: "KittenTTS-GGUF/kitten-tts-mini-0.8-orig.gguf", size: 302167648, sha256: "485a50101b6c16e98c842f231780789d54136ffb07a6cacb33dc0735103274d7" }],
    family: "kitten_tts",
    entry: "KittenTTS-GGUF/kitten-tts-mini-0.8-orig.gguf",
    voices: ["Leo", "Bella", "Jasper", "Luna", "Bruno", "Rosie", "Hugo", "Kiki"],
    needsEspeak: true,
    languages: "English",
  },
  {
    id: "audiocpp:Supertonic-3-GGUF:orig",
    kind: "audiocpp",
    tasks: ["speak"],
    label: "Supertonic 3",
    note: "Ten voices in 31 languages, without eSpeak",
    repo: AUDIO_REPO,
    files: [{ path: "Supertonic-3-GGUF/supertonic-3-orig.gguf", size: 454076228, sha256: "ceede06706a11590dd055220152b44c37a5fb8ac33bb61e19a334e5258901b09" }],
    family: "supertonic",
    entry: "Supertonic-3-GGUF/supertonic-3-orig.gguf",
    voices: ["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"],
    languages: "31 languages",
  },
  {
    id: "audiocpp:PocketTTS-GGUF:english-q8_0",
    kind: "audiocpp",
    tasks: ["speak"],
    label: "PocketTTS English (q8_0)",
    note: "Kyutai's small English voice model, with the Alba voice",
    repo: AUDIO_REPO,
    files: [
      { path: "PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf", size: 127867968, sha256: "3f71cf6a51f93c2f2e554e98970a3f49fb9a98d0c64bed5a815e65be3d2ff588" },
      { path: "PocketTTS-GGUF/english/embeddings/alba.safetensors", size: 6194424, sha256: "69c32db63ca56843d994f81f343f62e0bf2d73f7e4c9bc73e44bb1110b1d8845" },
    ],
    family: "pocket_tts",
    entry: "PocketTTS-GGUF/english/pocket-tts-english-q8_0.gguf",
    voices: ["alba"],
    languages: "English",
  },
];

/** The curated speech models, each task's recommended ones first within their kind. A fresh copy. */
export function speechModelCatalog(): SpeechModelEntry[] {
  return ROWS.map((row) => {
    const entry: SpeechModelEntry = { ...row, tasks: [...row.tasks], files: row.files.map((f) => f.path), sizeBytes: row.files.reduce((n, f) => n + f.size, 0) };
    if (row.voices !== undefined) entry.voices = [...row.voices];
    return entry;
  });
}

/** A catalog entry by id, or undefined. */
export function speechModelEntry(id: string): SpeechModelEntry | undefined {
  return speechModelCatalog().find((e) => e.id === id);
}

/** An entry's files as the hub listed them (sizes, checksums), for a catalog id; empty for an unknown one. */
export function speechCatalogFiles(id: string): SpeechCatalogFile[] {
  return (ROWS.find((r) => r.id === id)?.files ?? []).map((f) => ({ ...f }));
}

/** A folder name for an entry (`audiocpp-Kokoro-82M-GGUF-q8_0`): its links folder, for one. */
export function speechEntryFolder(entry: Pick<SpeechModelEntry, "id">): string {
  return safeFileName(entry.id.replace(/:/g, "-"));
}

/** The file (or folder) a server is pointed at, repo-relative: audio.cpp's `entry`, whisper's one file. */
export function speechEntryPath(entry: SpeechModelEntry): string {
  const p = entry.entry ?? entry.files[0];
  if (p === undefined) throw new Error(`${entry.id} names no file`);
  return p;
}

// --- the cache ---

export interface FindCachedSpeechOptions {
  env: Record<string, string | undefined>;
  home: string;
  /** Cache folders to read instead of the ones `huggingFaceCacheDirs` finds (tests). */
  dirs?: string[];
  /** Entries to look for. Default: the catalog. */
  entries?: SpeechModelEntry[];
}

function fileSize(file: string): number | undefined {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0 ? st.size : undefined;
  } catch {
    return undefined;
  }
}

function snapshotsOf(repoDir: string): { revision: string; dir: string }[] {
  const snapshotsDir = path.join(repoDir, "snapshots");
  let names: string[];
  try {
    names = readdirSync(snapshotsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  let main: string | undefined;
  try {
    main = readFileSync(path.join(repoDir, "refs", "main"), "utf8").trim();
  } catch {
    main = undefined;
  }
  const mtime = (name: string) => {
    try {
      return statSync(path.join(snapshotsDir, name)).mtimeMs;
    } catch {
      return 0;
    }
  };
  return names
    .sort((a, b) => (a === main ? -1 : b === main ? 1 : mtime(b) - mtime(a)))
    .map((revision) => ({ revision, dir: path.join(snapshotsDir, revision) }));
}

/**
 * The catalog's models in Hugging Face's cache: complete ones (every file in one snapshot, `refs/main`'s
 * first) and partly downloaded ones (`complete: false`, what is there). An entry with nothing there is not
 * listed. Never throws.
 */
export function findCachedSpeechModels(options: FindCachedSpeechOptions): CachedSpeechModel[] {
  const dirs = options.dirs ?? huggingFaceCacheDirs(options.env, options.home);
  const entries = options.entries ?? speechModelCatalog();
  const out: CachedSpeechModel[] = [];
  for (const entry of entries) {
    let best: CachedSpeechModel | undefined;
    for (const cache of dirs) {
      for (const snap of snapshotsOf(path.join(cache, repoFolderName(entry.repo)))) {
        let bytes = 0;
        let present = 0;
        for (const file of entry.files) {
          const size = fileSize(path.join(snap.dir, ...file.split("/")));
          if (size !== undefined) {
            bytes += size;
            present++;
          }
        }
        if (present === 0) continue;
        const complete = present === entry.files.length;
        const found: CachedSpeechModel = {
          entry,
          complete,
          bytes,
          revision: snap.revision,
          cacheDir: cache,
          ...(complete ? { path: path.join(snap.dir, ...speechEntryPath(entry).split("/")) } : {}),
        };
        if (best === undefined || (complete && !best.complete) || (complete === best.complete && bytes > best.bytes)) best = found;
        if (best.complete) break;
      }
      if (best?.complete) break;
    }
    if (best !== undefined) out.push(best);
  }
  return out;
}

// --- downloading ---

/** What `downloadRepoFiles` (download.ts) takes and returns: the files of one repo, into the cache. */
export type DownloadRepoFilesLike = (options: DownloadFilesOptions) => Promise<DownloadedFiles>;

export interface DownloadSpeechModelOptions extends HubOptions {
  entry: SpeechModelEntry;
  /** The `hub` folder to download into: `huggingFaceCacheDir(env, home)`. */
  cacheDir: string;
  onProgress?: (progress: SpeechDownloadProgress) => void;
  signal?: AbortSignal;
  connections?: number;
  /** The repo-files downloader. Defaults to download.ts's `downloadRepoFiles`. */
  download?: DownloadRepoFilesLike;
}

/**
 * Download a catalog model's files into Hugging Face's cache (resumable, checked, through the hub's
 * ordinary layout) and return it as found there.
 */
export async function downloadSpeechModel(options: DownloadSpeechModelOptions): Promise<CachedSpeechModel> {
  const { entry } = options;
  checkRepoId(entry.repo);
  if (entry.files.length === 0) throw new Error(`${entry.id} names no file to download`);
  const download = options.download ?? downloadRepoFiles;
  const result = await download({
    repo: entry.repo,
    ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
    paths: [...entry.files],
    cacheDir: options.cacheDir,
    label: entry.id,
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.connections !== undefined ? { connections: options.connections } : {}),
    ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  const entryPath = speechEntryPath(entry);
  const main = result.files.find((f) => f.path === entryPath);
  const missing = entry.files.filter((f) => !result.files.some((r) => r.path === f));
  if (missing.length > 0) throw new Error(`downloading ${entry.label} did not fetch ${missing.join(", ")}`);
  const snapshot = path.join(options.cacheDir, repoFolderName(entry.repo), "snapshots", result.revision);
  return {
    entry,
    complete: true,
    bytes: result.files.reduce((n, f) => n + f.size, 0),
    path: main?.localPath ?? path.join(snapshot, ...entryPath.split("/")),
    revision: result.revision,
  };
}

// --- removing ---

function safeReaddir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function removeEmptyDirs(dir: string, stop: string): void {
  let current = dir;
  while (path.resolve(current) !== path.resolve(stop) && current.startsWith(stop)) {
    if (safeReaddir(current).length > 0) return;
    rmSync(current, { recursive: true, force: true });
    current = path.dirname(current);
  }
}

const sameKey = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * Remove a cached speech model: its files in its snapshot, the blobs they were (when no other snapshot
 * still links to them; a repo such as `audio-cpp/audio.cpp-gguf` holds many models, and only this one's
 * go), its unfinished downloads, folders left empty, and the repo folder when nothing is left. With
 * `directory` (the speech store), its links farm folder too: a hardlink there would keep the bytes on
 * disk. A blob that links into huggingface_hub's shared blob store (`<cacheDir>/blobs/<xx>/<xet hash>`)
 * is removed as a link, and the store file is collected only when no link points at it any more (as
 * `removeCachedGguf` does). Nothing else outside the repo's cache folder (and that links folder) is touched. Returns the bytes freed.
 */
export async function removeSpeechModel(model: CachedSpeechModel, cacheDir: string, options: { directory?: string } = {}): Promise<number> {
  const { entry } = model;
  checkRepoId(entry.repo);
  const revision = model.revision;
  if (revision === undefined || !/^[A-Za-z0-9._-]+$/.test(revision) || revision.startsWith(".")) throw new Error(`"${revision ?? ""}" is not a revision`);
  const repoDir = path.resolve(cacheDir, repoFolderName(entry.repo));
  const snapshotDir = path.join(repoDir, "snapshots", revision);
  const blobsDir = path.join(repoDir, "blobs");
  let freed = 0;
  const unlink = (p: string) => {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) return;
    rmSync(p, { force: true });
    // A file with other hard links frees nothing until the last one goes.
    if (st.isFile() && st.nlink <= 1) freed += st.size;
  };

  // The links farm first: its hard links share the bytes of the files below, which free only with the last link.
  if (options.directory !== undefined) {
    // Hard links to (or copies of) its files: the bytes go with the last link.
    const links = path.join(options.directory, "links", speechEntryFolder(entry));
    const walk = (dir: string) => {
      for (const e of safeReaddir(dir)) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else unlink(full);
      }
    };
    walk(links);
    rmSync(links, { recursive: true, force: true });
  }

  const blobs = new Set<string>(speechCatalogFiles(entry.id).map((f) => path.join(blobsDir, f.sha256)));
  for (const rel of entry.files) {
    const parts = rel.split("/");
    if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes(":") || p.includes("\\"))) throw new Error(`${rel} is not a file in a snapshot`);
    const file = path.join(snapshotDir, ...parts);
    try {
      if (lstatSync(file).isSymbolicLink()) {
        const target = path.resolve(path.dirname(file), readlinkSync(file));
        if (sameKey(path.dirname(target)) === sameKey(blobsDir)) blobs.add(target);
      }
    } catch {
      // not there
    }
    unlink(file);
    removeEmptyDirs(path.dirname(file), path.join(repoDir, "snapshots"));
  }

  // Blobs no snapshot links to any more, and this model's unfinished downloads.
  const linked = new Set<string>();
  const collect = (dir: string) => {
    for (const e of safeReaddir(dir)) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) collect(full);
      else if (e.isSymbolicLink()) {
        try {
          linked.add(sameKey(path.resolve(dir, readlinkSync(full))));
        } catch {
          // unreadable link
        }
      }
    }
  };
  collect(path.join(repoDir, "snapshots"));
  // A blob that is a link into huggingface_hub's shared store goes as a link; the store file it read is
  // then collected the way huggingface_hub collects it (kept while another repo's link points at it).
  const stored = new Map<string, string>();
  for (const blob of blobs) {
    if (!linked.has(sameKey(blob))) {
      const target = sharedBlobTarget(blob, cacheDir);
      if (target !== undefined) stored.set(sameKey(target), target);
      unlink(blob);
      unlink(`${blob}${CHUNK_RECORD_SUFFIX}`);
    }
    for (const suffix of [".incomplete", ".partial", ".partial.json"]) unlink(`${blob}${suffix}`);
  }
  // Chunk records of blobs that are gone (this model's, or ones an earlier removal left).
  for (const e of safeReaddir(blobsDir)) {
    if (e.name.endsWith(CHUNK_RECORD_SUFFIX) && !existsSync(path.join(blobsDir, e.name.slice(0, -CHUNK_RECORD_SUFFIX.length)))) unlink(path.join(blobsDir, e.name));
  }
  for (const target of stored.values()) {
    let shared = false;
    try {
      shared = lstatSync(target).nlink > 1;
    } catch {
      // gone
    }
    const swept = sweepSharedBlob(target, cacheDir);
    if (!shared) freed += swept;
  }
  if (existsSync(blobsDir) && safeReaddir(blobsDir).length === 0) rmSync(blobsDir, { recursive: true, force: true });
  const left = (dir: string) => safeReaddir(dir).length > 0;
  if (!left(path.join(repoDir, "snapshots")) && !left(blobsDir)) rmSync(repoDir, { recursive: true, force: true });

  return freed;
}
