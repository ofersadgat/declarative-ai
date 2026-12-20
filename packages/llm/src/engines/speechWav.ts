/**
 * WAV — reading a WAV file a microphone or a speech server wrote, and making the one the speech
 * servers want: 16 kHz, mono, 16-bit PCM. Pure: bytes in, bytes out.
 *
 * Read: PCM at 8, 16, 24 or 32 bits, IEEE float at 32 or 64, plain or WAVE_FORMAT_EXTENSIBLE, any rate
 * and any number of channels (averaged into one). Resampled by linear interpolation after a box filter
 * as wide as the step when going down, which keeps speech's band clean without a dependency.
 */

export interface PcmAudio {
  sampleRate: number;
  channels: number;
  /** Samples in [-1, 1], one array per channel. */
  data: Float32Array[];
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

function ascii(bytes: Uint8Array, at: number, length: number): string {
  let s = "";
  for (let i = 0; i < length; i++) s += String.fromCharCode(bytes[at + i] ?? 0);
  return s;
}

/** A WAV file's samples, as floats per channel. Throws naming what it is not. */
export function readWav(wav: Uint8Array): PcmAudio {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (wav.byteLength < 12 || ascii(wav, 0, 4) !== "RIFF" || ascii(wav, 8, 4) !== "WAVE") throw new Error("the audio is not a WAV file (no RIFF/WAVE header)");
  let format: { tag: number; channels: number; rate: number; bits: number; block: number } | undefined;
  let data: { at: number; length: number } | undefined;
  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const id = ascii(wav, at, 4);
    let size = view.getUint32(at + 4, true);
    const body = at + 8;
    // A streaming writer leaves the data chunk's size at 0 or 0xFFFFFFFF: it runs to the end.
    if (id === "data" && (size === 0 || size === 0xffffffff || body + size > wav.byteLength)) size = wav.byteLength - body;
    if (id === "fmt ") {
      if (size < 16) throw new Error("the WAV file's format chunk is too short");
      let tag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const rate = view.getUint32(body + 4, true);
      const block = view.getUint16(body + 12, true);
      const bits = view.getUint16(body + 14, true);
      if (tag === FORMAT_EXTENSIBLE && size >= 40) tag = view.getUint16(body + 24, true);
      format = { tag, channels, rate, bits, block };
    } else if (id === "data") {
      data = { at: body, length: size };
      if (format !== undefined) break;
    }
    at = body + size + (size % 2);
  }
  if (format === undefined) throw new Error("the WAV file has no format chunk");
  if (data === undefined) throw new Error("the WAV file has no data chunk");
  const { tag, channels, rate, bits } = format;
  if (channels < 1 || rate < 1) throw new Error(`the WAV file says ${channels} channels at ${rate} Hz`);
  const bytesPer = bits / 8;
  const readSample = ((): ((offset: number) => number) => {
    if (tag === FORMAT_PCM) {
      if (bits === 8) return (o) => (view.getUint8(o) - 128) / 128;
      if (bits === 16) return (o) => view.getInt16(o, true) / 32768;
      if (bits === 24) return (o) => ((view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getInt8(o + 2) << 16)) / 8388608);
      if (bits === 32) return (o) => view.getInt32(o, true) / 2147483648;
    }
    if (tag === FORMAT_FLOAT) {
      if (bits === 32) return (o) => view.getFloat32(o, true);
      if (bits === 64) return (o) => view.getFloat64(o, true);
    }
    throw new Error(`WAV format ${tag} at ${bits} bits is not read here (16-bit PCM or 32-bit float is)`);
  })();
  const block = format.block > 0 ? format.block : channels * bytesPer;
  const frames = Math.floor(data.length / block);
  const out: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    const base = data.at + f * block;
    for (let c = 0; c < channels; c++) {
      const v = readSample(base + c * bytesPer);
      out[c]![f] = v > 1 ? 1 : v < -1 ? -1 : v;
    }
  }
  return { sampleRate: rate, channels, data: out };
}

/** One channel at `to` Hz from samples at `from` Hz. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const ratio = from / to;
  const length = Math.max(0, Math.floor(samples.length / ratio));
  const out = new Float32Array(length);
  if (ratio > 1) {
    // Down: each output sample averages the input span it stands for (a box filter), then interpolates.
    const half = ratio / 2;
    const prefix = new Float64Array(samples.length + 1);
    for (let i = 0; i < samples.length; i++) prefix[i + 1] = prefix[i]! + samples[i]!;
    const area = (x: number): number => {
      // The integral of the sample-and-hold signal from 0 to x.
      const clamped = Math.max(0, Math.min(samples.length, x));
      const whole = Math.floor(clamped);
      return prefix[whole]! + (whole < samples.length ? samples[whole]! * (clamped - whole) : 0);
    };
    for (let i = 0; i < length; i++) {
      const centre = (i + 0.5) * ratio;
      const a = centre - half;
      const b = centre + half;
      const lo = Math.max(0, a);
      const hi = Math.min(samples.length, b);
      out[i] = hi > lo ? (area(hi) - area(lo)) / (hi - lo) : 0;
    }
    return out;
  }
  for (let i = 0; i < length; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const t = x - j;
    const a = samples[j] ?? 0;
    const b = samples[j + 1] ?? a;
    out[i] = a + (b - a) * t;
  }
  return out;
}

/** A 16-bit PCM WAV file of one channel. */
export function encodeWav16(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const write = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, FORMAT_PCM, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), true);
  }
  return bytes;
}

/**
 * Any WAV this reads, as 16 kHz mono 16-bit PCM: the channels averaged, the rate converted. A file that
 * already is that is re-written with a plain header (no extra chunks), its samples unchanged.
 */
export function wavTo16kMono(wav: Uint8Array): Uint8Array {
  const audio = readWav(wav);
  const frames = audio.data[0]?.length ?? 0;
  let mono: Float32Array;
  if (audio.channels === 1) mono = audio.data[0]!;
  else {
    mono = new Float32Array(frames);
    for (const channel of audio.data) for (let i = 0; i < frames; i++) mono[i]! += channel[i]! / audio.channels;
  }
  return encodeWav16(resample(mono, audio.sampleRate, 16_000), 16_000);
}

/** How long a WAV file plays, in milliseconds. */
export function wavDurationMs(wav: Uint8Array): number {
  const audio = readWav(wav);
  return ((audio.data[0]?.length ?? 0) / audio.sampleRate) * 1000;
}
