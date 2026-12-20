/**
 * `@declarative-ai/llm/engines` — llama.cpp engines on this machine: what the machine is, which prebuilt
 * builds run on it, installing and choosing one, the `llama-server`s other programs put here, the GGUFs
 * already in Hugging Face's cache, finding a GGUF on Hugging Face's hub and downloading a quant of it into
 * that cache (or removing one), a GGUF's shape from its header, and the arguments a `local` route serves
 * one with (from a remembered `ServeProfile`). See `types.ts` for the contract and why each piece is where
 * it is. Node only.
 */
export * from "./types.js";
export { detectMachine, nodeEngineRunner, parseNvidiaSmi } from "./hardware.js";
export { listEngineBuilds, parseEngineRelease, chooseEngineBuilds, buildLabel, type GithubRelease, type UnslothManifest } from "./builds.js";
export { EngineStore, tarExtract, profileKey, type EngineStoreOptions } from "./store.js";
export { findEngines, probeEngine, parseBuildInfo, type FindEnginesOptions, type EngineProbe } from "./found.js";
export { findCachedGgufs, huggingFaceCacheDirs, huggingFaceCacheDir, quantOf, modelFit, type FindCachedOptions } from "./hfCache.js";
export { hubToken, hubEndpoint, searchHub, readHubRepo, type ReadHubRepoOptions } from "./hub.js";
export { downloadQuant, removeCachedGguf, type DownloadSeams } from "./download.js";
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
