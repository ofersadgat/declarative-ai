import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectMachine, nodeEngineRunner, parseNvidiaSmi } from "../../src/engines/hardware.js";
import type { EngineRunner } from "../../src/engines/types.js";

/**
 * What the machine is, from the programs that know: every program is a scripted runner here, so each
 * machine (an RTX box with an iGPU, an AMD Linux box with ROCm, a Mac, one with nothing) is a test,
 * not a piece of hardware. The default runner is exercised once against `node` itself.
 */

const NEW_BANNER = `Sat Dec 19 21:19:41 2026
+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 621.24                 KMD Version: 621.24        CUDA UMD Version: 13.5     |
+-----------------------------------------+------------------------+----------------------+`;
const OLD_BANNER = `+---------------------------------------------------------------------------------------+
| NVIDIA-SMI 550.54.14              Driver Version: 550.54.14    CUDA Version: 12.4     |
|-----------------------------------------+------------------------+----------------------+`;
const RTX = "0, NVIDIA GeForce RTX 4090, 24564, 19664, 8.9, 621.24\n";

type Script = Record<string, { code?: number; stdout?: string; stderr?: string } | "missing">;

/** A runner that answers by program name (and, for nvidia-smi, by whether it was given a query). */
function scripted(script: Script): EngineRunner & { calls: string[] } {
  const calls: string[] = [];
  const run = (async (command: string, args: readonly string[]) => {
    const key = command === "nvidia-smi" ? (args.length > 0 ? "nvidia-smi query" : "nvidia-smi") : command;
    calls.push(key);
    const answer = script[key];
    if (answer === undefined || answer === "missing") throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
  }) as EngineRunner & { calls: string[] };
  run.calls = calls;
  return run;
}

const memory = { totalmem: () => 128 * 2 ** 30, freemem: () => 90 * 2 ** 30 };

describe("parseNvidiaSmi", () => {
  it("reads the query's fields, in MiB, and the driver's CUDA off the newer banner", () => {
    expect(parseNvidiaSmi(RTX, NEW_BANNER)).toEqual([
      {
        vendor: "nvidia",
        name: "NVIDIA GeForce RTX 4090",
        memoryBytes: 24564 * 2 ** 20,
        freeBytes: 19664 * 2 ** 20,
        computeCapability: "8.9",
        driver: "621.24",
        cudaVersion: "13.5",
      },
    ]);
  });

  it("reads the older banner's `CUDA Version`, and leaves [N/A] fields unknown", () => {
    const [gpu] = parseNvidiaSmi("0, Tesla P40, [N/A], [N/A], 6.1, [N/A]\n", OLD_BANNER);
    expect(gpu).toEqual({ vendor: "nvidia", name: "Tesla P40", computeCapability: "6.1", driver: "550.54.14", cudaVersion: "12.4" });
  });

  it("lists every GPU, and nothing for a line that is not one", () => {
    const two = parseNvidiaSmi(`${RTX}1, NVIDIA RTX A6000, 49140, 48000, 8.6, 621.24\r\n\r\n`);
    expect(two.map((g) => g.name)).toEqual(["NVIDIA GeForce RTX 4090", "NVIDIA RTX A6000"]);
    expect(two[0]?.cudaVersion).toBeUndefined(); // no banner, no CUDA
    expect(parseNvidiaSmi("No devices were found\n")).toEqual([]);
  });
});

describe("detectMachine", () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it("Windows: the RTX card from nvidia-smi, the iGPU from WMI, the RTX card not listed twice", async () => {
    const wmi = JSON.stringify([
      { Name: "Intel(R) UHD Graphics 770", AdapterCompatibility: "Intel Corporation" },
      { Name: "NVIDIA GeForce RTX 4090", AdapterCompatibility: "NVIDIA" },
      { Name: "Microsoft Basic Display Adapter", AdapterCompatibility: "(Standard display types)" },
      { Name: "Microsoft Remote Display Adapter", AdapterCompatibility: "Microsoft" },
    ]);
    const run = scripted({ "nvidia-smi query": { stdout: RTX }, "nvidia-smi": { stdout: NEW_BANNER }, powershell: { stdout: wmi } });
    const machine = await detectMachine({ run, platform: "win32", arch: "x64", ...memory });
    expect(machine.os).toBe("windows");
    expect(machine.arch).toBe("x64");
    expect(machine.memoryBytes).toBe(128 * 2 ** 30);
    expect(machine.freeMemoryBytes).toBe(90 * 2 ** 30);
    expect(machine.gpus.map((g) => [g.vendor, g.name])).toEqual([
      ["nvidia", "NVIDIA GeForce RTX 4090"],
      ["intel", "Intel(R) UHD Graphics 770"],
    ]);
    expect(machine.gpus[0]).toMatchObject({ computeCapability: "8.9", cudaVersion: "13.5" });
    expect(machine.gpus[1]?.memoryBytes).toBeUndefined(); // WMI's 4 GB cap is never reported
    expect(machine.notes).toEqual([]);
  });

  it("Windows without nvidia-smi: an AMD card from WMI (one object, not an array), and a note", async () => {
    const run = scripted({ "nvidia-smi query": "missing", powershell: { stdout: JSON.stringify({ Name: "AMD Radeon RX 7900 XTX", AdapterCompatibility: "Advanced Micro Devices, Inc." }) } });
    const machine = await detectMachine({ run, platform: "win32", arch: "x64", ...memory });
    expect(machine.gpus).toEqual([{ vendor: "amd", name: "AMD Radeon RX 7900 XTX" }]);
    expect(machine.notes).toEqual(["nvidia-smi is not installed, so no NVIDIA driver was found"]);
  });

  it("an NVIDIA card WMI sees but nvidia-smi cannot describe is still listed, with a note", async () => {
    const run = scripted({
      "nvidia-smi query": { code: 9, stderr: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.\n" },
      powershell: { stdout: JSON.stringify([{ Name: "NVIDIA GeForce GTX 1080", AdapterCompatibility: "NVIDIA" }]) },
    });
    const machine = await detectMachine({ run, platform: "win32", arch: "x64", ...memory });
    expect(machine.gpus).toEqual([{ vendor: "nvidia", name: "NVIDIA GeForce GTX 1080" }]);
    expect(machine.notes[0]).toMatch(/nvidia-smi could not list the GPUs: NVIDIA-SMI has failed/);
    expect(machine.notes[1]).toMatch(/driver may be missing/);
  });

  it("never throws: no program answering is a machine with no GPUs and a note for each", async () => {
    const machine = await detectMachine({ run: scripted({}), platform: "win32", arch: "arm64", ...memory });
    expect(machine).toMatchObject({ os: "windows", arch: "arm64", gpus: [] });
    expect(machine.notes).toHaveLength(2);
  });

  it("Linux: AMD from the DRM cards with its memory, rocminfo's gfx target and name; NVIDIA's card not twice", async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "drm-"));
    const card = (name: string, vendor: string, vram?: number): void => {
      mkdirSync(path.join(tmp!, name, "device"), { recursive: true });
      writeFileSync(path.join(tmp!, name, "device", "vendor"), `${vendor}\n`);
      if (vram !== undefined) writeFileSync(path.join(tmp!, name, "device", "mem_info_vram_total"), `${vram}\n`);
    };
    card("card0", "0x1002", 24 * 2 ** 30);
    card("card1", "0x10de");
    mkdirSync(path.join(tmp, "card0-DP-1")); // a connector, not a card
    mkdirSync(path.join(tmp, "renderD128"));
    const rocminfo = [
      "*******",
      "Agent 1",
      "*******",
      "  Name:                    AMD Ryzen 9 7950X 16-Core Processor",
      "  Marketing Name:          AMD Ryzen 9 7950X 16-Core Processor",
      "*******",
      "Agent 2",
      "*******",
      "  Name:                    gfx1100",
      "  Marketing Name:          Radeon RX 7900 XTX",
      "  ISA Info:",
      "    ISA 1",
      "      Name:                    amdgcn-amd-amdhsa--gfx1100",
    ].join("\n");
    const run = scripted({ "nvidia-smi query": { stdout: "0, NVIDIA GeForce RTX 3060, 12288, 12000, 8.6, 550.54\n" }, "nvidia-smi": { stdout: OLD_BANNER }, rocminfo: { stdout: rocminfo } });
    const machine = await detectMachine({ run, platform: "linux", arch: "x64", drmDir: tmp, ...memory });
    expect(machine.os).toBe("linux");
    expect(machine.gpus).toEqual([
      expect.objectContaining({ vendor: "nvidia", name: "NVIDIA GeForce RTX 3060", cudaVersion: "12.4" }),
      { vendor: "amd", name: "Radeon RX 7900 XTX", memoryBytes: 24 * 2 ** 30, gfx: "gfx1100" },
    ]);
    expect(machine.notes).toEqual([]);
  });

  it("Linux without ROCm or NVIDIA's driver: generic names, and notes saying what is unknown", async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "drm-"));
    for (const [name, vendor] of [["card0", "0x8086"], ["card1", "0x1002"]] as const) {
      mkdirSync(path.join(tmp, name, "device"), { recursive: true });
      writeFileSync(path.join(tmp, name, "device", "vendor"), vendor);
    }
    const machine = await detectMachine({ run: scripted({}), platform: "linux", arch: "arm64", drmDir: tmp, ...memory });
    expect(machine.gpus).toEqual([
      { vendor: "intel", name: "Intel GPU (card0)" },
      { vendor: "amd", name: "AMD GPU (card1)" },
    ]);
    expect(machine.notes.some((n) => /rocminfo is not installed/.test(n))).toBe(true);
  });

  it("Apple silicon: one apple GPU sharing the machine's memory, and nvidia-smi never asked", async () => {
    const run = scripted({ sysctl: { stdout: "Apple M2 Max\n" } });
    const machine = await detectMachine({ run, platform: "darwin", arch: "arm64", ...memory });
    expect(machine).toMatchObject({ os: "macos", arch: "arm64", gpus: [{ vendor: "apple", name: "Apple M2 Max" }], notes: [] });
    expect(machine.gpus[0]?.memoryBytes).toBeUndefined();
    expect(run.calls).toEqual(["sysctl"]);
  });

  it("an Intel Mac has no GPU llama.cpp uses, and says so", async () => {
    const machine = await detectMachine({ run: scripted({}), platform: "darwin", arch: "x64", ...memory });
    expect(machine.gpus).toEqual([]);
    expect(machine.notes[0]).toMatch(/Intel Mac/);
  });
});

describe("nodeEngineRunner", () => {
  it("resolves any exit with what was printed, passes env over the parent's, and rejects a missing program", async () => {
    const ok = await nodeEngineRunner(process.execPath, ["-e", "process.stdout.write(process.env.ENGINE_TEST ?? 'none'); process.stderr.write('e'); process.exit(3)"], {
      env: { ENGINE_TEST: "set" },
    });
    expect(ok).toEqual({ code: 3, stdout: "set", stderr: "e" });
    await expect(nodeEngineRunner("definitely-not-a-program-here", [])).rejects.toMatchObject({ code: "ENOENT" });
  });
});
