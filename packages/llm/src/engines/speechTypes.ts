/**
 * Phase 4: speech engines — speech to text (dictation) and text to speech (reading aloud) on this
 * machine, as Local engines does for llama.cpp: find what is installed, install a prebuilt build,
 * download a model into Hugging Face's cache, and serve it on a route the app calls.
 *
 * Two engines:
 * - whisper.cpp's `whisper-server` (MIT), speech to text. Installed from ggml-org/whisper.cpp's nightly
 *   `bNNNN` releases (Windows: `whisper-bin-x64.zip` for the CPU, `whisper-bin-win-cuda-12.4.0-x64.zip`
 *   with its CUDA runtime inside; Linux: the CPU tarball; macOS: none, a Homebrew `whisper-server` is
 *   found instead). Unsloth's own whisper builds are not installed: they need the exact llama.cpp they
 *   were paired with. One found in `~/.unsloth/whisper.cpp` is used as found.
 * - audio.cpp's `audiocpp_server` (Apache-2.0), speech to text and text to speech. Installed from
 *   unslothai/audio.cpp's releases (each checked against the release's sha256 index), which link
 *   eSpeak-ng (GPL-3.0-or-later) in, with its data beside the binary: it is downloaded on this machine
 *   when asked, never shipped in an installer. Unsloth Studio's own install (`~/.unsloth/audio.cpp`)
 *   is found and used as it is; its CUDA build takes the CUDA runtime from Studio's `torch/lib`.
 *
 * Neither server has authentication: whisper-server is started with a secret `--request-path`, and
 * audio.cpp with a model id made up for each start, which `/v1/models` must list before it is trusted.
 */
import type { EngineAsset, EngineBackend, EngineOs, EngineArch, MachineInfo, DownloadProgress } from "./types.js";

export type SpeechEngineKind = "whisper" | "audiocpp";
export type SpeechTask = "transcribe" | "speak";

/** A prebuilt speech engine build. Like `EngineBuild`, for the two speech servers. */
export interface SpeechEngineBuild {
  /** `${kind}:${source}:${tag}:${os}-${arch}-${flavor}`. */
  id: string;
  kind: SpeechEngineKind;
  /** `ggml-org/whisper.cpp`, `unslothai/audio.cpp`. */
  repo: string;
  tag: string;
  os: EngineOs;
  arch: EngineArch;
  backend: EngineBackend;
  /** `cuda-12.4.0`, `cuda13`, `vulkan`, `cpu`, `cpu-portable`. */
  flavor: string;
  /** The binaries first, then companions (audio.cpp's CUDA runtime archive, when nothing here has it). */
  assets: EngineAsset[];
  sizeBytes: number;
  publishedAt?: string;
  /** audio.cpp's builds link eSpeak-ng (GPL-3.0-or-later): said beside the Install button. */
  espeak?: boolean;
  /**
   * A CUDA build: the runtime line it was built with (`13.0.2`, whisper's `12.4.0`), and (audio.cpp's,
   * from the release manifest) the lowest compute capability it has kernels for, `75` for 7.5, and the
   * highest when it carries no PTX for newer cards. Choosing needs it: Windows arm64's CUDA 13 build
   * covers only 12.x cards.
   */
  cuda?: { version: string; minSm?: number; maxSm?: number };
}

export interface SpeechEngineChoice {
  build: SpeechEngineBuild;
  /** One recommended per kind, first. */
  recommended: boolean;
  why: string;
}

/** A speech server on this machine: the app's own install, Unsloth Studio's, or one on the PATH. */
export interface FoundSpeechEngine {
  kind: SpeechEngineKind;
  path: string;
  /** `named`: nobody's usual place; the path a person gave, for as long as it is the one in use. */
  origin: "store" | "unsloth" | "path" | "homebrew" | "named";
  /** `audio.cpp v0.9.8-mr3-acemusic-unsloth.1`, `whisper.cpp b5907`. */
  version?: string;
  backend?: EngineBackend;
  /** It answers `--version` (or `--help`). False with `detail`: a missing CUDA DLL, typically. */
  runs: boolean;
  detail?: string;
  /** Folders put ahead of the PATH when it starts (Studio's `torch/lib` for its CUDA build). */
  pathDirs?: string[];
  /** audio.cpp: eSpeak-ng's data is beside it, so the voices that need it (Kokoro, Piper, Kitten) work. */
  espeak?: boolean;
  /** The store's id, for `origin: "store"`. */
  id?: string;
}

/** What the store keeps of an install (`speech/<id>/engine.json`). */
export interface InstalledSpeechEngine {
  id: string;
  build: SpeechEngineBuild;
  dir: string;
  server: string;
  installedAt: string;
}

/**
 * A speech model the apps offer: a curated list, since a speech model is a file (whisper) or a
 * folder of files (an audio.cpp package) with a family the server must be told, not a GGUF to search for.
 */
export interface SpeechModelEntry {
  /** `whisper:small-q8_0`, `audiocpp:Kokoro-82M-GGUF:q8_0`. Stable: what a download or `use` names. */
  id: string;
  kind: SpeechEngineKind;
  tasks: SpeechTask[];
  /** `Whisper small (q8_0)`, `Kokoro 82M`. */
  label: string;
  /** One line: "Good for dictation in English and 98 other languages; fast on a GPU". */
  note: string;
  repo: string;
  revision?: string;
  /** The repo files it takes, repo-relative. A folder package lists every file. */
  files: string[];
  sizeBytes: number;
  /** audio.cpp's `family` for its config (`kokoro_tts`, `qwen3_asr`); absent for whisper. */
  family?: string;
  /** audio.cpp: the file or folder the server's config points at, repo-relative (a folder for a multi-file package). */
  entry?: string;
  /** Text to speech: its voices, the default first. */
  voices?: string[];
  /** Needs eSpeak-ng's data beside the server (Kokoro, Piper, KittenTTS). */
  needsEspeak?: boolean;
  languages?: string;
  /** Offered first for its task. */
  recommended?: boolean;
}

/** A speech model in Hugging Face's cache: an entry whose files are all there. */
export interface CachedSpeechModel {
  entry: SpeechModelEntry;
  /** Every file there, complete. */
  complete: boolean;
  /** What is there of it. */
  bytes: number;
  /** The local path the server is pointed at: the file, or the snapshot folder of a package. */
  path?: string;
  /** The snapshot it is in. */
  revision?: string;
  /** The cache folder it is in. */
  cacheDir?: string;
}

/**
 * What a speech route is, as the settings file keeps it (`speech.<name>` in the models config): the
 * server to start and how to call it. Written by `speechRouteFor`; read by
 * `createSpeechRouter`.
 */
export interface SpeechRoute {
  kind: SpeechEngineKind;
  /** The cache path of the model (a file, or a package folder): what Settings says is served. */
  model: string;
  /** The entry's id, when it came from the catalog. */
  entry?: string;
  /** `http://127.0.0.1:<port>` (whisper: with the secret request path). */
  baseURL: string;
  /** audio.cpp: the model id the config names and `/v1/models` must list. */
  modelId?: string;
  /** Text to speech: the voice to use when the caller names none. */
  voice?: string;
  serve: {
    command: string;
    args: string[];
    /** Folders ahead of the PATH. */
    path?: string[];
    /**
     * The folder it is started in. audio.cpp: a short folder of the store's, also its home (HOME,
     * USERPROFILE, APPDATA and LOCALAPPDATA point there, see `env`), where eSpeak-ng unpacks its data;
     * eSpeak's path buffer is short, so it is kept under 150 characters.
     */
    cwd?: string;
    /** Environment set over the app's for it (audio.cpp: its home, above). */
    env?: Record<string, string>;
    /** audio.cpp: the server config written before it starts (`--config <file>`), as JSON. */
    config?: Record<string, unknown>;
    readyTimeoutMs?: number;
    /** Stop it after this long without a call. Default 5 minutes. */
    idleStopMs?: number;
  };
}

/**
 * The served speech models by name, each asked for as `speech/<name>` (`../names/speech.ts`). One called
 * `transcribe` or `speak` is what a call that names none asks.
 */
export type SpeechConfig = Partial<Record<string, SpeechRoute>>;

export interface TranscribeOptions {
  /** Which speech model, by its name in the config. Left out: the one called `transcribe`. */
  route?: string;
  /** ISO code, or absent for the model to tell. */
  language?: string;
  /** Words to expect (names in the book). */
  prompt?: string;
  signal?: AbortSignal;
}

export interface Transcript {
  text: string;
  language?: string;
  /** Milliseconds the server took. */
  ms?: number;
}

export interface SpeakOptions {
  /** Which speech model, by its name in the config. Left out: the one called `speak`. */
  route?: string;
  voice?: string;
  speed?: number;
  language?: string;
  signal?: AbortSignal;
}

/** Calls the speech routes, starting each one's server on its first call and stopping it when idle or closed. */
export interface SpeechRouter {
  /** `audio`: WAV (16-bit PCM; any rate, mono or stereo: it is converted to 16 kHz mono before sending). */
  transcribe(audio: Uint8Array, options?: TranscribeOptions): Promise<Transcript>;
  /** WAV bytes. */
  speak(text: string, options?: SpeakOptions): Promise<Uint8Array>;
  /** What the speech models here do, among them all. */
  readonly tasks: SpeechTask[];
  close(): Promise<void>;
}

export interface SpeechLookOptions {
  /** The app's speech store (`~/.inklings/engines/speech`). */
  directory: string;
  home: string;
  env: Record<string, string | undefined>;
  machine?: MachineInfo;
  fetch?: typeof globalThis.fetch;
}

export type SpeechDownloadProgress = DownloadProgress;
