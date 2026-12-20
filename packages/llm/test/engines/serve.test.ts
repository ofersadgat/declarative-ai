import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { engineFlags, freePort, localRouteFor, pathEnv, servingArgs } from "../../src/engines/serve.js";
import type { EngineRunner } from "../../src/engines/types.js";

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
    expect(pathEnv(["/a", "/b"], { PATH: "/usr/bin" })).toEqual({ PATH: `/a${sep}/b${sep}/usr/bin` });
    expect(pathEnv(["/a"], {})).toEqual({ PATH: "/a" });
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
