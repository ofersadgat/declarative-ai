/**
 * `@declarative-ai/llm/engines` — llama.cpp engines on this machine: what the machine is, which prebuilt
 * builds run on it, installing and choosing one, the `llama-server`s other programs put here, the GGUFs
 * already in Hugging Face's cache, finding a GGUF on Hugging Face's hub and downloading a quant of it into
 * that cache — natively over Xet, reusing chunks already here, into huggingface_hub's shared blob store —
 * (or removing one), a GGUF's shape from its header, and the arguments a `local` route serves
 * one with (from a remembered `ServeProfile`). See `types.ts` for the contract and why each piece is where
 * it is. Node only.
 */
export * from "./types.js";
export { detectMachine, nodeEngineRunner, parseNvidiaSmi } from "./hardware.js";
export { listEngineBuilds, parseEngineRelease, chooseEngineBuilds, buildLabel, type GithubRelease, type UnslothManifest } from "./builds.js";
export { EngineStore, tarExtract, profileKey, type EngineStoreOptions } from "./store.js";
export { findEngines, probeEngine, parseBuildInfo, type FindEnginesOptions, type EngineProbe } from "./found.js";
export { findCachedGgufs, huggingFaceCacheDirs, huggingFaceCacheDir, quantOf, modelFit, type FindCachedOptions } from "./hfCache.js";
export { modelFolders, findFolderGgufs, typedCounts, extraModelPaths, type ModelFoldersOptions } from "./modelFolders.js";
export { hubToken, hubEndpoint, freeBytes, searchHub, readHubRepo, readRepoFiles, type ReadHubRepoOptions, type RepoFiles } from "./hub.js";
export { downloadQuant, downloadRepoFiles, removeCachedGguf, type DownloadSeams } from "./download.js";
export {
  XetClient,
  XetUnavailable,
  forgetXetTokens,
  xetFetchRange,
  decodeChunks,
  lz4FrameDecode,
  bg4Regroup,
  parseReconstruction,
  type XetTerm,
  type XetFetch,
  type XetReconstruction,
  type XetAccess,
  type XetClientOptions,
} from "./xet.js";
export {
  sharedBlobsEnabled,
  isSharedBlobsDir,
  sharedBlobPath,
  sharedBlobTarget,
  readValidManifestReferences,
  sweepSharedBlob,
} from "./sharedBlobs.js";
export {
  servingArgs,
  engineFlags,
  engineCapabilities,
  capabilitiesFromHelp,
  draftTypeOf,
  cleanProfile,
  freePort,
  localRouteFor,
  type ServingOptions,
  type ServedModel,
  type LocalRouteServe,
} from "./serve.js";
export { readGgufInfo, kvCacheBytes, kvTypeBytes } from "./ggufInfo.js";
// Speech: whisper.cpp's and audio.cpp's servers, their models in Hugging Face's cache, and routes to them.
export * from "./speechTypes.js";
export {
  SPEECH_ENGINE_REPOS,
  AUDIOCPP_CUDA_LIBRARIES,
  parseWhisperRelease,
  parseAudioCppRelease,
  listSpeechEngineBuilds,
  chooseSpeechEngineBuilds,
  speechBuildLabel,
  studioCudaFolders,
  type AudioCppShaIndex,
  type AudioCppManifest,
  type ListSpeechBuildsOptions,
  type ChooseSpeechBuildsOptions,
} from "./speechBuilds.js";
export { SpeechEngineStore, SPEECH_SERVER_NAMES, speechFolderNameFor, type SpeechEngineStoreOptions, type SpeechEngineInUse } from "./speechStore.js";
export { findSpeechEngines, probeSpeechEngine, hasEspeakData, type FindSpeechEnginesOptions, type SpeechEngineProbe } from "./speechFound.js";
export {
  speechModelCatalog,
  speechModelEntry,
  speechCatalogFiles,
  speechEntryFolder,
  speechEntryPath,
  findCachedSpeechModels,
  downloadSpeechModel,
  removeSpeechModel,
  type SpeechCatalogFile,
  type FindCachedSpeechOptions,
  type DownloadSpeechModelOptions,
  type DownloadRepoFilesLike,
} from "./speechModels.js";
export { speechRouteFor, speechMissing, linkSpeechModel, audioCppHome, type SpeechRouteOptions, type SpeechRouteEngine } from "./speechRoute.js";
export { createSpeechRouter, type SpeechRouterOptions, type SpeechRouterWithStatus } from "./speechRouter.js";
export { readWav, resample, encodeWav16, wavTo16kMono, wavDurationMs, type PcmAudio } from "./speechWav.js";
