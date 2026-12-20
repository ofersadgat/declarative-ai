/**
 * WHAT IS THIS MACHINE — the GPUs, their memory and compute capability, the CUDA the driver supports,
 * and the memory beside them: everything {@link chooseEngineBuilds} needs to say which build runs here.
 *
 * Every question is asked of a program the machine already has (`nvidia-smi`, PowerShell's WMI,
 * `rocminfo`) or of a file the kernel already writes (`/sys/class/drm`), through the injectable
 * {@link EngineRunner}, so every answer is testable without the hardware. Nothing here throws for a
 * question that cannot be asked: a missing `nvidia-smi` is an ordinary machine without an NVIDIA
 * driver, and it becomes a line in `notes` that a page can show beside the result.
 */
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "@declarative-ai/log";
import type { EngineArch, EngineOs, EngineRunner, GpuInfo, MachineInfo } from "./types.js";

const log = createLogger("engine.providers.engines.hardware");

/**
 * The default {@link EngineRunner}: `execFile`, never a shell, so an argument is never re-parsed.
 *
 * A non-zero exit, a timeout and an over-long output all RESOLVE, with whatever was printed: the
 * callers read a failing program's stderr as the reason it failed, and only a program that could not
 * be started at all (ENOENT, EACCES) rejects, which is how a caller tells "not installed" from
 * "installed and unhappy".
 */
export const nodeEngineRunner: EngineRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: options?.timeoutMs ?? 15_000,
        encoding: "utf8",
        ...(options?.env !== undefined ? { env: { ...process.env, ...options.env } } : {}),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        // A string code other than the buffer cap is the OS refusing to start it (ENOENT, EACCES):
        // there is no output to hand back, and "not here" is the caller's to decide.
        if (typeof code === "string" && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(error);
          return;
        }
        resolve({ code: typeof code === "number" ? code : null, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

/** The query `parseNvidiaSmi` reads, in the order it reads it. */
const NVIDIA_QUERY = ["--query-gpu=index,name,memory.total,memory.free,compute_cap,driver_version", "--format=csv,noheader,nounits"];

const MiB = 1024 * 1024;

/** A CSV field as nvidia-smi prints it, with its "not available" spellings read as unknown. */
function field(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (v === undefined || v.length === 0 || /^\[?N\/A\]?$/i.test(v) || /^\[Not Supported\]$/i.test(v)) return undefined;
  return v;
}

function mib(value: string | undefined): number | undefined {
  const v = field(value);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * MiB) : undefined;
}

/**
 * The GPUs `nvidia-smi --query-gpu=index,name,memory.total,memory.free,compute_cap,driver_version
 * --format=csv,noheader,nounits` lists, one per line (`0, NVIDIA GeForce RTX 4090, 24564, 19664, 8.9,
 * 621.24`, memory in MiB).
 *
 * The driver's CUDA is not a query field, so it is read off plain `nvidia-smi`'s banner (`header`),
 * which prints it two ways: `CUDA Version: 12.4` on older drivers, `CUDA UMD Version: 13.5` on newer
 * ones. It is the newest CUDA runtime the driver can run, which is what decides between a build's
 * CUDA 12 and CUDA 13 binaries.
 */
export function parseNvidiaSmi(csv: string, header?: string): GpuInfo[] {
  const cuda = header === undefined ? undefined : /CUDA(?:\s+UMD)?\s+Version:\s*([\d.]+)/i.exec(header)?.[1];
  const bannerDriver = header === undefined ? undefined : (/Driver Version:\s*([\d.]+)/i.exec(header) ?? /NVIDIA-SMI\s+([\d.]+)/i.exec(header))?.[1];
  const gpus: GpuInfo[] = [];
  for (const line of csv.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const parts = line.split(",").map((p) => p.trim());
    // A line that is not six fields is nvidia-smi saying something else ("No devices were found").
    if (parts.length < 6) continue;
    const [, rawName, total, free, compute, driver] = parts;
    const name = field(rawName);
    if (name === undefined) continue;
    const gpu: GpuInfo = { vendor: "nvidia", name };
    const memoryBytes = mib(total);
    if (memoryBytes !== undefined) gpu.memoryBytes = memoryBytes;
    const freeBytes = mib(free);
    if (freeBytes !== undefined) gpu.freeBytes = freeBytes;
    const cc = field(compute);
    if (cc !== undefined) gpu.computeCapability = cc;
    const drv = field(driver) ?? bannerDriver;
    if (drv !== undefined) gpu.driver = drv;
    if (cuda !== undefined) gpu.cudaVersion = cuda;
    gpus.push(gpu);
  }
  return gpus;
}

/** The first line of a failing program's complaint, for a note. */
function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
}

async function nvidiaGpus(run: EngineRunner, notes: string[]): Promise<GpuInfo[]> {
  let query: Awaited<ReturnType<EngineRunner>>;
  try {
    query = await run("nvidia-smi", NVIDIA_QUERY);
  } catch {
    notes.push("nvidia-smi is not installed, so no NVIDIA driver was found");
    return [];
  }
  if (query.code !== 0) {
    const why = firstLine(query.stderr) || firstLine(query.stdout) || `exit ${String(query.code)}`;
    notes.push(`nvidia-smi could not list the GPUs: ${why}`);
    return [];
  }
  // The banner only adds the driver's CUDA; without it the GPUs are still worth reporting.
  let header: string | undefined;
  try {
    const banner = await run("nvidia-smi", []);
    header = banner.stdout;
  } catch {
    header = undefined;
  }
  const gpus = parseNvidiaSmi(query.stdout, header);
  if (gpus.length > 0 && gpus.every((g) => g.cudaVersion === undefined)) notes.push("nvidia-smi did not say which CUDA its driver supports");
  return gpus;
}

type Vendor = GpuInfo["vendor"];

/** WMI's `AdapterCompatibility` (or, failing that, the adapter's name) to a vendor. */
function windowsVendor(compat: string, name: string): Vendor | "skip" {
  const text = `${compat} ${name}`;
  // Microsoft's basic and remote display adapters are not GPUs anything can run on.
  if (/Microsoft|Standard display types|Remote Display|Basic Display|Hyper-V|Parsec|Virtual Display|Meta Virtual/i.test(text)) return "skip";
  if (/NVIDIA/i.test(text)) return "nvidia";
  if (/Advanced Micro Devices|\bAMD\b|\bATI\b|Radeon/i.test(text)) return "amd";
  if (/Intel/i.test(text)) return "intel";
  return "other";
}

const WMI_SCRIPT = "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility | ConvertTo-Json";

/**
 * Windows' other GPUs, from WMI. `AdapterRAM` is deliberately not read: it is a 32-bit field that
 * stops at 4 GB, so a 24 GB card would be reported as 4 GB and sized as one.
 */
async function windowsGpus(run: EngineRunner, notes: string[], haveNvidia: boolean): Promise<GpuInfo[]> {
  let out: Awaited<ReturnType<EngineRunner>>;
  try {
    out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", WMI_SCRIPT]);
  } catch {
    notes.push("PowerShell could not be started, so the other GPUs were not asked for");
    return [];
  }
  if (out.code !== 0 || out.stdout.trim().length === 0) {
    notes.push(`Windows did not list its display adapters${out.stderr.trim() ? `: ${firstLine(out.stderr)}` : ""}`);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    notes.push("Windows' list of display adapters could not be read");
    return [];
  }
  // ConvertTo-Json writes one adapter as an object and several as an array.
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const gpus: GpuInfo[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const name = typeof r["Name"] === "string" ? r["Name"].trim() : "";
    const compat = typeof r["AdapterCompatibility"] === "string" ? r["AdapterCompatibility"] : "";
    if (name.length === 0) continue;
    const vendor = windowsVendor(compat, name);
    if (vendor === "skip") continue;
    // nvidia-smi already said everything about its GPUs, and more than WMI can.
    if (vendor === "nvidia" && haveNvidia) continue;
    if (vendor === "nvidia") notes.push(`${name} is here but nvidia-smi did not describe it: its driver may be missing`);
    gpus.push({ vendor, name });
  }
  return gpus;
}

const PCI_VENDORS: Record<string, Vendor> = { "0x1002": "amd", "0x8086": "intel", "0x10de": "nvidia" };

/** The gfx targets and marketing names of `rocminfo`'s GPU agents, in its order. */
function parseRocminfo(text: string): { gfx: string; name?: string }[] {
  const agents: { gfx: string; name?: string }[] = [];
  // Each agent is a block; a GPU agent's `Name:` is its gfx target, and its `Marketing Name:` follows.
  for (const block of text.split(/\*{5,}\s*\r?\nAgent \d+/)) {
    const gfx = /^\s*Name:\s*(gfx[0-9a-f]+)\s*$/im.exec(block)?.[1];
    if (gfx === undefined) continue;
    const name = /^\s*Marketing Name:\s*(.+?)\s*$/im.exec(block)?.[1];
    agents.push(name !== undefined && name.length > 0 ? { gfx, name } : { gfx });
  }
  return agents;
}

/**
 * Linux's other GPUs, from the PCI vendor id the kernel writes for each DRM card. The names are
 * generic: the kernel does not keep a marketing name, and `lspci` is not always installed. An AMD
 * card's memory is there (`mem_info_vram_total`, amdgpu writes it), and `rocminfo`, where ROCm is
 * installed, says its gfx target, which decides which of Unsloth's ROCm builds has kernels for it.
 */
async function linuxGpus(run: EngineRunner, notes: string[], haveNvidia: boolean, drmDir: string): Promise<GpuInfo[]> {
  let cards: string[];
  try {
    cards = (await readdir(drmDir)).filter((c) => /^card\d+$/.test(c)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
  } catch {
    notes.push(`${drmDir} could not be read, so the GPUs other than NVIDIA's were not looked for`);
    return [];
  }
  const gpus: GpuInfo[] = [];
  for (const card of cards) {
    const device = path.join(drmDir, card, "device");
    let vendorId: string;
    try {
      vendorId = (await readFile(path.join(device, "vendor"), "utf8")).trim().toLowerCase();
    } catch {
      continue;
    }
    const vendor = PCI_VENDORS[vendorId];
    if (vendor === undefined) continue;
    if (vendor === "nvidia" && haveNvidia) continue;
    const label = vendor === "amd" ? "AMD GPU" : vendor === "intel" ? "Intel GPU" : "NVIDIA GPU";
    const gpu: GpuInfo = { vendor, name: `${label} (${card})` };
    if (vendor === "amd") {
      try {
        const vram = Number((await readFile(path.join(device, "mem_info_vram_total"), "utf8")).trim());
        if (Number.isFinite(vram) && vram > 0) gpu.memoryBytes = vram;
      } catch {
        // Not amdgpu, or an older kernel: the memory stays unknown.
      }
    }
    if (vendor === "nvidia") notes.push(`${gpu.name} is here but nvidia-smi did not describe it: its driver may be missing`);
    gpus.push(gpu);
  }
  const amd = gpus.filter((g) => g.vendor === "amd");
  if (amd.length > 0) {
    try {
      const out = await run("rocminfo", []);
      const agents = parseRocminfo(out.stdout);
      // rocminfo and the DRM cards both list in PCI order, which is as close to a join as there is.
      amd.forEach((gpu, i) => {
        const agent = agents[i];
        if (agent === undefined) return;
        gpu.gfx = agent.gfx;
        if (agent.name !== undefined) gpu.name = agent.name;
      });
      if (agents.length === 0) notes.push("rocminfo listed no GPU agents, so the AMD GPU's gfx target is unknown");
    } catch {
      notes.push("rocminfo is not installed, so the AMD GPU's gfx target is unknown");
    }
  }
  return gpus;
}

/** The Apple chip's name (`Apple M2 Max`), for the page; "Apple silicon" when it cannot be asked. */
async function appleChip(run: EngineRunner): Promise<string> {
  try {
    const out = await run("sysctl", ["-n", "machdep.cpu.brand_string"]);
    const name = out.stdout.trim();
    if (out.code === 0 && name.length > 0) return name;
  } catch {
    // sysctl is always there on macOS; a test or a sandbox may not have it.
  }
  return "Apple silicon";
}

function engineOs(platform: NodeJS.Platform, notes: string[]): EngineOs {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform !== "linux") notes.push(`${platform} is not a platform llama.cpp publishes builds for; it is treated as Linux`);
  return "linux";
}

function engineArch(arch: string, notes: string[]): EngineArch {
  if (arch === "arm64") return "arm64";
  if (arch !== "x64") notes.push(`${arch} processors have no prebuilt llama.cpp builds; they are treated as x64`);
  return "x64";
}

export interface DetectMachineOptions {
  run?: EngineRunner;
  platform?: NodeJS.Platform;
  arch?: string;
  totalmem?: () => number;
  freemem?: () => number;
  /** Where Linux's DRM cards are listed. Default `/sys/class/drm`; a test points it at a folder of its own. */
  drmDir?: string;
}

/**
 * What this machine is, as far as choosing and sizing an engine goes. Never throws: whatever could
 * not be asked is a line in `notes`, and the rest is still answered.
 *
 * NVIDIA's GPUs come from `nvidia-smi`, which alone knows their compute capability and the driver's
 * CUDA; the other vendors' from WMI (Windows) or the DRM cards (Linux), with an NVIDIA GPU those list
 * left out when `nvidia-smi` already described it. Apple silicon is one GPU sharing the machine's
 * memory, so its `memoryBytes` is left out: the machine's is the GPU's.
 */
export async function detectMachine(options: DetectMachineOptions = {}): Promise<MachineInfo> {
  const run = options.run ?? nodeEngineRunner;
  const notes: string[] = [];
  const platform = options.platform ?? process.platform;
  const machine: MachineInfo = {
    os: engineOs(platform, notes),
    arch: engineArch(options.arch ?? process.arch, notes),
    gpus: [],
    memoryBytes: (options.totalmem ?? os.totalmem)(),
    freeMemoryBytes: (options.freemem ?? os.freemem)(),
    notes,
  };

  if (machine.os === "macos") {
    if (machine.arch === "arm64") machine.gpus.push({ vendor: "apple", name: await appleChip(run) });
    else notes.push("An Intel Mac's GPU is not used by llama.cpp's builds; it runs on the processor");
  } else {
    const nvidia = await nvidiaGpus(run, notes);
    machine.gpus.push(...nvidia);
    const others =
      machine.os === "windows"
        ? await windowsGpus(run, notes, nvidia.length > 0)
        : await linuxGpus(run, notes, nvidia.length > 0, options.drmDir ?? "/sys/class/drm");
    machine.gpus.push(...others);
  }
  log.debug("detected machine", { os: machine.os, arch: machine.arch, gpus: machine.gpus.map((g) => g.name), notes });
  return machine;
}
