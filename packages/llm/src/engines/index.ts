/**
 * `@declarative-ai/llm/engines` — llama.cpp engines on this machine: what the machine is, which prebuilt
 * builds run on it, installing and choosing one, the `llama-server`s other programs put here, the GGUFs
 * already in Hugging Face's cache, and the arguments a `local` route serves one with. See `types.ts` for
 * the contract and why each piece is where it is. Node only.
 */
export * from "./types.js";
export { detectMachine, nodeEngineRunner, parseNvidiaSmi } from "./hardware.js";
export { listEngineBuilds, parseEngineRelease, chooseEngineBuilds, buildLabel, type GithubRelease, type UnslothManifest } from "./builds.js";
export { EngineStore, tarExtract, type EngineStoreOptions } from "./store.js";
export { findEngines, probeEngine, parseBuildInfo, type FindEnginesOptions, type EngineProbe } from "./found.js";
export { findCachedGgufs, huggingFaceCacheDirs, quantOf, modelFit, type FindCachedOptions } from "./hfCache.js";
export { servingArgs, engineFlags, freePort, localRouteFor, type ServingOptions, type LocalRouteServe } from "./serve.js";
