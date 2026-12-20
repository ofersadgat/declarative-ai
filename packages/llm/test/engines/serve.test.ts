import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { capabilitiesFromHelp, draftTypeOf, engineCapabilities, engineFlags, freePort, localRouteFor, pathEnv, servingArgs } from "../../src/engines/serve.js";
import type { EngineCapabilities, EngineRunner } from "../../src/engines/types.js";

/**
 * The arguments a model is served with, and the `--help` they are checked against: lines copied from
 * a real `llama-server --help`, so the parser is held to the format the binary prints.
 */

const HELP = `----- common params -----

-h,    --help, --usage                  print usage and exit
--version                               show version and build info
-c,    --ctx-size N                     size of the prompt context (default: 0, 0 = loaded from model)
                                        (env: LLAMA_ARG_CTX_SIZE)
-Cr,   --cpu-range lo-hi                range of CPUs for affinity. Complements --cpu-mask
--swa-full                              use full-size SWA cache (default: false)
                                        [(more
                                        info)](https://github.com/ggml-org/llama.cpp/pull/13194#issuecomment-2868343055)
-fa,   --flash-attn [on|off|auto]       set Flash Attention use ('on', 'off', or 'auto', default: 'auto')
-fit,  --fit [on|off]                   whether to adjust unset arguments to fit in device memory
-ncmoe, --n-cpu-moe N                   keep the Mixture of Experts (MoE) weights of the first N layers in the CPU
--mmproj-offload, --no-mmproj-offload   whether to enable GPU offloading for multimodal projector (default: enabled)
-mm,   --mmproj FILE                    path to a multimodal projector file. see tools/mtmd/README.md
-m,    --model FNAME                    model path to load
-a,    --alias STRING                   set alias for model name (to be used by REST API)
--host HOST                             ip address to listen, or bind to an UNIX socket if the address ends
                                        with .sock (default: 127.0.0.1)
--port PORT                             port to listen (default: 8080)
--jinja, --no-jinja                     whether to use jinja template engine for chat (default: enabled)
`;

const MODEL = { path: "C:/hf/DeepSeek-00001-of-00005.gguf", alias: "DeepSeek-V4.1-Flash-1017-UD-IQ1_S" };

describe("servingArgs", () => {
  it("serves the model on loopback, by its alias, with jinja, --fit and flash attention, and no -c", () => {
    expect(servingArgs(MODEL, { port: 8123 })).toEqual([
      "-m", MODEL.path, "--host", "127.0.0.1", "--port", "8123", "--alias", MODEL.alias, "--jinja", "--fit", "on", "--flash-attn", "on",
    ]);
  });

  it("adds the vision projector and a context only when they are given", () => {
    const args = servingArgs({ ...MODEL, mmproj: "C:/hf/mmproj-F16.gguf" }, { port: 1, host: "0.0.0.0", contextSize: 32768 });
    expect(args.slice(0, 4)).toEqual(["-m", MODEL.path, "--host", "0.0.0.0"]);
    expect(args.slice(-4)).toEqual(["--mmproj", "C:/hf/mmproj-F16.gguf", "-c", "32768"]);
  });

  it("leaves out what an older binary does not list, keeping -m, --host and --port", () => {
    // A build from before --fit: flash attention was a switch then, so `--flash-attn on` goes too.
    const old = new Set(["-m", "--model", "--host", "--port", "-a", "--alias", "-fa", "--flash-attn", "-c", "--ctx-size"]);
    expect(servingArgs(MODEL, { port: 9, flags: old, contextSize: 4096 })).toEqual(["-m", MODEL.path, "--host", "127.0.0.1", "--port", "9", "--alias", MODEL.alias, "-c", "4096"]);
    expect(servingArgs(MODEL, { port: 9, flags: new Set() })).toEqual(["-m", MODEL.path, "--host", "127.0.0.1", "--port", "9"]);
  });
});

describe("engineFlags", () => {
  const runner = (stdout: string, seen: { args?: readonly string[]; env?: Record<string, string> } = {}): EngineRunner =>
    async (_command, args, options) => {
      seen.args = args;
      if (options?.env !== undefined) seen.env = options.env;
      return { code: 0, stdout, stderr: "" };
    };

  it("collects every long and short option, and nothing a description mentions", async () => {
    const flags = await engineFlags("llama-server", { run: runner(HELP) });
    for (const f of ["-h", "--help", "--usage", "--version", "-c", "--ctx-size", "-fit", "--fit", "-ncmoe", "--n-cpu-moe", "--jinja", "--no-jinja", "--host", "--port", "--mmproj-offload", "--no-mmproj-offload", "-mm", "--mmproj", "-fa", "--flash-attn", "-a", "--alias", "-Cr", "--cpu-range"]) {
      expect(flags, f).toContain(f);
    }
    expect(flags).not.toContain("--cpu-mask"); // only in a description
    expect(flags).not.toContain("-hi");
    expect(servingArgs(MODEL, { port: 1, flags })).toEqual(servingArgs(MODEL, { port: 1 }));
  });

  it("asks with --help, with the engine's folders ahead of the PATH", async () => {
    const seen: { args?: readonly string[]; env?: Record<string, string> } = {};
    await engineFlags("llama-server", { run: runner(HELP, seen), pathDirs: ["C:/torch/lib"] });
    expect(seen.args).toEqual(["--help"]);
    const [key, value] = Object.entries(seen.env ?? {})[0] ?? [];
    expect(key?.toUpperCase()).toBe("PATH");
    expect(value?.startsWith(`C:/torch/lib${process.platform === "win32" ? ";" : ":"}`)).toBe(true);
  });
});

describe("pathEnv", () => {
  it("puts the folders first and keeps the key the environment already spells", () => {
    const sep = process.platform === "win32" ? ";" : ":";
    // On Linux the folders go ahead of LD_LIBRARY_PATH too, where a server's shared libraries are found.
    const libs = (value: string) => (process.platform === "linux" ? { LD_LIBRARY_PATH: value } : {});
    expect(pathEnv(["/a", "/b"], { PATH: "/usr/bin" })).toEqual({ PATH: `/a${sep}/b${sep}/usr/bin`, ...libs("/a:/b") });
    expect(pathEnv(["/a"], {})).toEqual({ PATH: "/a", ...libs("/a") });
    if (process.platform === "win32") expect(pathEnv(["C:\\x"], { Path: "C:\\Windows" })).toEqual({ Path: "C:\\x;C:\\Windows" });
  });
});

describe("freePort", () => {
  it("hands back a port that can be listened on", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe("localRouteFor", () => {
  it("is the route's baseURL and serve block: the engine, the arguments, 20 minutes to be ready, its PATH folders", () => {
    const route = localRouteFor({ path: "C:/engines/b13526/llama-server.exe", pathDirs: ["C:/torch/lib"] }, MODEL, { port: 8123, host: "0.0.0.0" });
    expect(route).toEqual({
      baseURL: "http://127.0.0.1:8123/v1",
      serve: {
        command: "C:/engines/b13526/llama-server.exe",
        args: servingArgs(MODEL, { port: 8123, host: "0.0.0.0" }),
        readyTimeoutMs: 20 * 60_000,
        path: ["C:/torch/lib"],
      },
    });
    expect(localRouteFor({ path: "llama-server" }, MODEL, { port: 1 }).serve).not.toHaveProperty("path");
  });
});

/** Parts of `llama-server --help` from Unsloth Studio's build (llama.cpp with --load-mode, --spec-type's
 *  drafter types, --fit), as it prints them. */
const UNSLOTH_HELP = `----- common params -----

-h,    --help, --usage                  print usage and exit
--version                               show version and build info
-cl,   --cache-list                     show list of models in cache
--completion-bash                       print source-able bash completion script for llama.cpp
-t,    --threads N                      number of CPU threads to use during generation (default: -1)
                                        (env: LLAMA_ARG_THREADS)
-tb,   --threads-batch N                number of threads to use during batch and prompt processing (default:
                                        same as --threads)
-c,    --ctx-size N                     size of the prompt context (default: 0, 0 = loaded from model)
                                        (env: LLAMA_ARG_CTX_SIZE)
-b,    --batch-size N                   logical maximum batch size (default: 2048)
                                        (env: LLAMA_ARG_BATCH)
-ub,   --ubatch-size N                  physical maximum batch size (default: 512, MoE models without
                                        sliding-window attention with --fit: up to n_batch (max 4096) in free
                                        memory)
                                        (env: LLAMA_ARG_UBATCH)
-fa,   --flash-attn [on|off|auto]       set Flash Attention use ('on', 'off', or 'auto', default: 'auto')
                                        (env: LLAMA_ARG_FLASH_ATTN)
-ctk,  --cache-type-k TYPE              KV cache data type for K
                                        allowed values: f32, f16, bf16, f8_e4m3, q8_0, q4_0, q4_1, iq4_nl,
                                        q5_0, q5_1
                                        (default: f16)
                                        (env: LLAMA_ARG_CACHE_TYPE_K)
-ctv,  --cache-type-v TYPE              KV cache data type for V
                                        allowed values: f32, f16, bf16, f8_e4m3, q8_0, q4_0, q4_1, iq4_nl,
                                        q5_0, q5_1
                                        (default: f16)
                                        (env: LLAMA_ARG_CACHE_TYPE_V)
--rpc SERVERS                           comma-separated list of RPC servers (host:port)
                                        (env: LLAMA_ARG_RPC)
-lm,   --load-mode MODE                 model loading mode (default: auto)
                                        - auto: mmap, unless a device does not support it
                                        - none: no special loading mode
                                        - mmap: memory-map model (if mmap disabled, slower load but may reduce
                                        pageouts if not using mlock)
                                        - mlock: force system to keep model in RAM rather than swapping or
                                        compressing
                                        - mmap+mlock: mmap + force system to keep model in RAM rather than
                                        swapping or compressing
                                        - dio: use DirectIO if available
                                        
                                        (env: LLAMA_ARG_LOAD_MODE)
-cmoe, --cpu-moe                        keep all Mixture of Experts (MoE) weights in the CPU
                                        (env: LLAMA_ARG_CPU_MOE)
-ncmoe, --n-cpu-moe N                   keep the Mixture of Experts (MoE) weights of the first N layers in the
                                        CPU
                                        (env: LLAMA_ARG_N_CPU_MOE)
-ngl,  --gpu-layers, --n-gpu-layers N   max. number of layers to store in VRAM, either an exact number,
                                        'auto', or 'all' (default: auto)
                                        (env: LLAMA_ARG_N_GPU_LAYERS)
-fit,  --fit [on|off]                   whether to adjust unset arguments to fit in device memory ('on' or
                                        'off', default: 'on')
                                        (env: LLAMA_ARG_FIT)
-fitt, --fit-target MiB0,MiB1,MiB2,...
                                        target margin per device for --fit, comma-separated list of values,
                                        single value is broadcast across all devices, default: 1024
                                        (env: LLAMA_ARG_FIT_TARGET)
-m,    --model FNAME                    model path to load
                                        (env: LLAMA_ARG_MODEL)

----- example-specific params -----

--spec-draft-n-max N                    number of tokens to draft for speculative decoding (default: 3)
                                        (env: LLAMA_ARG_SPEC_DRAFT_N_MAX)
--spec-draft-model, -md, --model-draft FNAME
                                        draft model for speculative decoding (default: unused)
                                        (env: LLAMA_ARG_SPEC_DRAFT_MODEL)
--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dspark,draft-dflash2,draft-lilicorr,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache
                                        comma-separated list of types of speculative decoding to use (default:
                                        none)
                                        
                                        (env: LLAMA_ARG_SPEC_TYPE)
--draft, --draft-n, --draft-max N       the argument has been removed. use --spec-draft-n-max or
                                        --spec-ngram-mod-n-max
                                        (env: LLAMA_ARG_DRAFT_MAX)
-np,   --parallel N                     number of server slots (default: -1, -1 = auto)
                                        (env: LLAMA_ARG_N_PARALLEL)
-mm,   --mmproj FILE                    path to a multimodal projector file. see tools/mtmd/README.md
                                        note: if -hf is used, this argument can be omitted
                                        (env: LLAMA_ARG_MMPROJ)
-a,    --alias STRING                   set model name aliases, comma-separated (to be used by API)
                                        (env: LLAMA_ARG_ALIAS)
--tags STRING                           set model tags, comma-separated (informational, not used for routing)
                                        (env: LLAMA_ARG_TAGS)
--embd-normalize N                      normalisation for embeddings (default: 2) (-1=none, 0=max absolute
                                        int16, 1=taxicab, 2=euclidean, >2=p-norm)
--host HOST                             IP addresses to listen on, comma-separated, or UNIX socket paths
                                        ending in .sock; with multiple TCP addresses, :: binds IPv6 only;
                                        overlapping addresses result in undefined behavior (default:
                                        127.0.0.1)
                                        (env: LLAMA_ARG_HOST)
--port PORT                             port to listen (default: 9931)
                                        (env: LLAMA_ARG_PORT)
--reuse-port                            allow multiple sockets to bind to the same port (default: disabled)
--jinja, --no-jinja                     whether to use jinja template engine for chat (default: enabled)
                                        (env: LLAMA_ARG_JINJA)
`;

/** An older build: no --fit, --load-mode or --spec-type; flash attention a switch; --mlock and --no-mmap. */
const OLD_HELP = `-m,    --model FNAME                    model path
-a,    --alias STRING                   set alias for model name (to be used by REST API)
--host HOST                             ip address to listen (default: 127.0.0.1)
--port PORT                             port to listen (default: 8080)
-c,    --ctx-size N                     size of the prompt context (default: 4096, 0 = loaded from model)
-fa,   --flash-attn                     enable Flash Attention (default: disabled)
-ctk,  --cache-type-k TYPE              KV cache data type for K
                                        allowed values: f32, f16, bf16, q8_0, q4_0, q4_1, iq4_nl, q5_0, q5_1
                                        (default: f16)
-ctv,  --cache-type-v TYPE              KV cache data type for V
                                        allowed values: f32, f16, bf16, q8_0, q4_0, q4_1, iq4_nl, q5_0, q5_1
                                        (default: f16)
--mlock                                 force system to keep model in RAM rather than swapping or compressing
--no-mmap                               do not memory-map model (slower load but may reduce pageouts if not
                                        using mlock)
-ngl,  --gpu-layers, --n-gpu-layers N   number of layers to store in VRAM
-md,   --model-draft FNAME              draft model for speculative decoding (default: unused)
--draft-max, --draft, --draft-n N       number of tokens to draft for speculative decoding (default: 16)
-np,   --parallel N                     number of parallel sequences to decode (default: 1)
`;

const DSPARK = "C:/hf/dspark-DeepSeek-V4.1-Flash-1017-Q8_0.gguf";

describe("engineCapabilities", () => {
  it("reads the options and the values Unsloth's build lists for the ones that take a choice", async () => {
    const caps = await engineCapabilities("llama-server", { run: async () => ({ code: 0, stdout: UNSLOTH_HELP, stderr: "" }) });
    for (const f of ["--fit", "-fitt", "--fit-target", "-lm", "--load-mode", "--spec-type", "-md", "--model-draft", "--spec-draft-model", "--spec-draft-n-max", "-cmoe", "--cpu-moe", "-ncmoe", "-ngl", "--gpu-layers", "--n-gpu-layers", "-ctk", "-ctv", "-np", "-t", "-b", "-ub", "--draft-max"]) {
      expect(caps.flags, f).toContain(f);
    }
    expect(caps.flags).not.toContain("--spec-ngram-mod-n-max"); // only in a description
    expect(caps.values).toEqual({
      "--cache-type-k": ["f32", "f16", "bf16", "f8_e4m3", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1"],
      "--load-mode": ["auto", "none", "mmap", "mlock", "mmap+mlock", "dio"],
      "--spec-type": ["none", "draft-simple", "draft-eagle3", "draft-mtp", "draft-dflash", "draft-dspark", "draft-dflash2", "draft-lilicorr", "ngram-simple", "ngram-map-k", "ngram-map-k4v", "ngram-mod", "ngram-cache"],
      "--flash-attn": ["on", "off", "auto"],
    });
    expect([...(await engineFlags("llama-server", { run: async () => ({ code: 0, stdout: UNSLOTH_HELP, stderr: "" }) }))].sort()).toEqual([...caps.flags].sort());
  });

  it("lists flash attention without values where it is a switch, and leaves out what an old build lacks", () => {
    const caps = capabilitiesFromHelp(OLD_HELP);
    expect(caps.values["--flash-attn"]).toEqual([]);
    expect(caps.values["--cache-type-k"]).toEqual(["f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1"]);
    expect(caps.values).not.toHaveProperty("--load-mode");
    expect(caps.values).not.toHaveProperty("--spec-type");
    expect(caps.flags).toContain("--mlock");
  });
});

describe("servingArgs with a profile", () => {
  const caps: EngineCapabilities = capabilitiesFromHelp(UNSLOTH_HELP);
  const old: EngineCapabilities = capabilitiesFromHelp(OLD_HELP);
  const base = ["-m", MODEL.path, "--host", "127.0.0.1", "--port", "1", "--alias", MODEL.alias, "--jinja"];
  const serve = (profile: Parameters<typeof servingArgs>[1]["profile"], capabilities: EngineCapabilities | undefined = caps, model: Parameters<typeof servingArgs>[0] = MODEL) =>
    servingArgs(model, { port: 1, ...(capabilities !== undefined ? { capabilities } : {}), ...(profile !== undefined ? { profile } : {}) });

  it("is the phase-1 default with no profile or an empty one", () => {
    expect(serve(undefined)).toEqual([...base, "--fit", "on", "--flash-attn", "on"]);
    expect(serve({})).toEqual(serve(undefined));
    expect(serve({}, undefined)).toEqual(servingArgs(MODEL, { port: 1 }));
  });

  it("sets the context, and the KV cache's type for K and V", () => {
    expect(serve({ contextSize: 32768, kvCacheType: "q8_0" })).toEqual([...base, "--fit", "on", "--flash-attn", "on", "-c", "32768", "-ctk", "q8_0", "-ctv", "q8_0"]);
    // The profile's context wins over the option's.
    expect(servingArgs(MODEL, { port: 1, contextSize: 4096, profile: { contextSize: 8192 } })).toContain("8192");
  });

  it("keeps V unquantised when flash attention is off, and leaves out a cache type the engine does not list", () => {
    const off = serve({ kvCacheType: "q4_0", flashAttention: "off" });
    expect(off).toEqual([...base, "--fit", "on", "--flash-attn", "off", "-ctk", "q4_0"]);
    expect(serve({ kvCacheType: "bf16", flashAttention: "off" })).toEqual([...base, "--fit", "on", "--flash-attn", "off", "-ctk", "bf16", "-ctv", "bf16"]);
    expect(serve({ kvCacheType: "q3_k" })).not.toContain("-ctk");
    expect(serve({ kvCacheType: "f8_e4m3" }, old)).not.toContain("-ctk"); // older builds have no f8 cache
  });

  it("places by fit with a target, or by hand with layers and experts", () => {
    expect(serve({ placement: { mode: "fit", fitTargetMiB: 2048 } })).toEqual([...base, "--fit", "on", "--fit-target", "2048", "--flash-attn", "on"]);
    expect(serve({ placement: { mode: "manual", gpuLayers: "all", cpuMoeLayers: 30 } })).toEqual([...base, "--fit", "off", "-ngl", "all", "--n-cpu-moe", "30", "--flash-attn", "on"]);
    expect(serve({ placement: { mode: "manual", gpuLayers: 20, cpuMoeLayers: "all" }, flashAttention: "auto" })).toEqual([...base, "--fit", "off", "-ngl", "20", "--cpu-moe", "--flash-attn", "auto"]);
  });

  it("chooses the load mode, with --mlock and --no-mmap for a build without --load-mode", () => {
    expect(serve({ loadMode: "mmap+mlock" })).toEqual([...base, "--fit", "on", "--flash-attn", "on", "--load-mode", "mmap+mlock"]);
    expect(serve({ loadMode: "sideways" })).not.toContain("--load-mode");
    const oldBase = ["-m", MODEL.path, "--host", "127.0.0.1", "--port", "1", "--alias", MODEL.alias];
    expect(serve({ loadMode: "mlock" }, old)).toEqual([...oldBase, "--mlock"]);
    expect(serve({ loadMode: "mmap+mlock" }, old)).toEqual([...oldBase, "--mlock"]);
    expect(serve({ loadMode: "none" }, old)).toEqual([...oldBase, "--no-mmap"]);
    expect(serve({ loadMode: "mmap" }, old)).toEqual(oldBase);
    expect(serve({ loadMode: "dio" }, old)).toEqual(oldBase);
  });

  it("gives an old build no --fit, no flash-attention value, and every layer as a number", () => {
    const oldBase = ["-m", MODEL.path, "--host", "127.0.0.1", "--port", "1", "--alias", MODEL.alias];
    expect(serve({ placement: { mode: "manual", gpuLayers: "all", cpuMoeLayers: 4 }, flashAttention: "on", contextSize: 4096 }, old)).toEqual([...oldBase, "-ngl", "999", "-c", "4096"]);
    expect(serve({ placement: { mode: "fit", fitTargetMiB: 512 } }, old)).toEqual(oldBase);
  });

  it("sets slots, threads and batch sizes", () => {
    expect(serve({ parallel: 2, threads: 16, batchSize: 4096, ubatchSize: 1024 }).slice(-8)).toEqual(["-np", "2", "-t", "16", "-b", "4096", "-ub", "1024"]);
    expect(serve({ threads: 16, batchSize: 4096 }, old)).not.toContain("-t");
  });

  it("serves the projector unless vision is off", () => {
    const withMmproj = { ...MODEL, mmproj: "C:/hf/mmproj-F16.gguf" };
    expect(serve({}, caps, withMmproj)).toContain("--mmproj");
    expect(serve({ vision: false }, caps, withMmproj)).not.toContain("--mmproj");
  });

  it("drafts with the drafter, its type read off its name, and how many tokens", () => {
    expect(serve({ draft: { model: DSPARK, maxTokens: 4 } }).slice(-6)).toEqual(["-md", DSPARK, "--spec-type", "draft-dspark", "--spec-draft-n-max", "4"]);
    expect(serve({ draft: { model: "C:/hf/mtp-Qwen.gguf", type: "draft-eagle3" } }).slice(-4)).toEqual(["-md", "C:/hf/mtp-Qwen.gguf", "--spec-type", "draft-eagle3"]);
    // A type the engine does not list is left out; the drafter stays.
    expect(serve({ draft: { model: DSPARK, type: "draft-telepathy" } }).slice(-2)).toEqual(["-md", DSPARK]);
    // An old build: no --spec-type; --draft-max for the count.
    expect(serve({ draft: { model: "C:/hf/Qwen3-0.6B-Q8_0.gguf", maxTokens: 8 } }, old).slice(-4)).toEqual(["-md", "C:/hf/Qwen3-0.6B-Q8_0.gguf", "--draft-max", "8"]);
  });

  it("puts extra arguments last, verbatim", () => {
    expect(serve({ extraArgs: ["--swa-full", "--top-k", "20"], contextSize: 2048 }).slice(-5)).toEqual(["-c", "2048", "--swa-full", "--top-k", "20"]);
  });

  it("checks against `flags` when given, as before", () => {
    const flags = new Set(["-m", "--host", "--port", "-c"]);
    expect(servingArgs(MODEL, { port: 1, flags, capabilities: caps, profile: { contextSize: 1024, kvCacheType: "q8_0" } })).toEqual(["-m", MODEL.path, "--host", "127.0.0.1", "--port", "1", "-c", "1024"]);
  });
});

describe("draftTypeOf", () => {
  it("reads a drafter's type off its name", () => {
    expect(draftTypeOf(DSPARK)).toBe("draft-dspark");
    expect(draftTypeOf("C:\\hf\\MTP-GLM-4.7-Q8_0.gguf")).toBe("draft-mtp");
    expect(draftTypeOf("/hf/Qwen3-0.6B-draft.gguf")).toBe("draft-simple");
  });
});

describe("localRouteFor with a profile", () => {
  it("writes the profile beside the arguments, and nothing when it is empty", () => {
    const profile = { contextSize: 32768, kvCacheType: "q8_0", draft: { model: DSPARK } };
    const route = localRouteFor({ path: "llama-server" }, MODEL, { port: 1, profile });
    expect(route.serve.profile).toEqual(profile);
    expect(route.serve.args).toEqual(servingArgs(MODEL, { port: 1, profile }));
    expect(localRouteFor({ path: "llama-server" }, MODEL, { port: 1, profile: {} }).serve).not.toHaveProperty("profile");
    expect(localRouteFor({ path: "llama-server" }, MODEL, { port: 1, profile: { contextSize: undefined } }).serve).not.toHaveProperty("profile");
  });
});
