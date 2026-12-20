import { describe, expect, it } from "vitest";
import { encodeWav16, readWav, resample, wavDurationMs, wavTo16kMono } from "../../src/engines/speechWav.js";

/** A WAV header and data, written field by field, for any format. */
function wav(opts: { tag?: number; channels: number; rate: number; bits: number; frames: number; sample: (frame: number, channel: number) => number; extensible?: boolean; extraChunk?: boolean }): Uint8Array {
  const bytesPer = opts.bits / 8;
  const block = bytesPer * opts.channels;
  const fmtSize = opts.extensible ? 40 : 16;
  const extra = opts.extraChunk ? 8 + 4 : 0;
  const b = Buffer.alloc(12 + 8 + fmtSize + extra + 8 + opts.frames * block);
  let at = 0;
  b.write("RIFF", at);
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVE", 8);
  at = 12;
  b.write("fmt ", at);
  b.writeUInt32LE(fmtSize, at + 4);
  b.writeUInt16LE(opts.extensible ? 0xfffe : (opts.tag ?? 1), at + 8);
  b.writeUInt16LE(opts.channels, at + 10);
  b.writeUInt32LE(opts.rate, at + 12);
  b.writeUInt32LE(opts.rate * block, at + 16);
  b.writeUInt16LE(block, at + 20);
  b.writeUInt16LE(opts.bits, at + 22);
  if (opts.extensible) {
    b.writeUInt16LE(22, at + 24);
    b.writeUInt16LE(opts.bits, at + 26);
    b.writeUInt32LE(0, at + 28);
    b.writeUInt16LE(opts.tag ?? 1, at + 32);
  }
  at += 8 + fmtSize;
  if (opts.extraChunk) {
    b.write("LIST", at);
    b.writeUInt32LE(4, at + 4);
    b.write("INFO", at + 8);
    at += 12;
  }
  b.write("data", at);
  b.writeUInt32LE(opts.frames * block, at + 4);
  at += 8;
  for (let f = 0; f < opts.frames; f++) {
    for (let c = 0; c < opts.channels; c++) {
      const v = opts.sample(f, c);
      const o = at + f * block + c * bytesPer;
      if ((opts.tag ?? 1) === 3) {
        if (opts.bits === 32) b.writeFloatLE(v, o);
        else b.writeDoubleLE(v, o);
      } else if (opts.bits === 16) b.writeInt16LE(Math.round(v * 32767), o);
      else if (opts.bits === 24) b.writeIntLE(Math.round(v * 8388607), o, 3);
      else if (opts.bits === 32) b.writeInt32LE(Math.round(v * 2147483647), o);
      else if (opts.bits === 8) b.writeUInt8(Math.round(v * 127 + 128), o);
    }
  }
  return new Uint8Array(b);
}

const sine = (hz: number, rate: number, amp = 0.5) => (f: number) => amp * Math.sin((2 * Math.PI * hz * f) / rate);
const rms = (a: Float32Array) => Math.sqrt(a.reduce((n, v) => n + v * v, 0) / a.length);

describe("wavTo16kMono", () => {
  it("turns 44.1 kHz stereo float into 16 kHz mono 16-bit with the length and level kept", () => {
    const input = wav({ tag: 3, channels: 2, rate: 44_100, bits: 32, frames: 44_100, sample: (f, c) => (c === 0 ? sine(440, 44_100)(f) : sine(440, 44_100)(f)) });
    const out = readWav(wavTo16kMono(input));
    expect(out.sampleRate).toBe(16_000);
    expect(out.channels).toBe(1);
    expect(out.data[0]!.length).toBe(16_000);
    expect(rms(out.data[0]!)).toBeCloseTo(0.5 / Math.SQRT2, 1);
  });

  it("averages the channels", () => {
    const input = wav({ channels: 2, rate: 16_000, bits: 16, frames: 100, sample: (_f, c) => (c === 0 ? 0.5 : -0.5) });
    const out = readWav(wavTo16kMono(input));
    expect(Math.max(...out.data[0]!.map(Math.abs))).toBeLessThan(0.001);
  });

  it("reads 8, 24 and 32-bit PCM, 64-bit float, WAVE_FORMAT_EXTENSIBLE and chunks before the data", () => {
    for (const [bits, tag] of [[8, 1], [24, 1], [32, 1], [64, 3]] as const) {
      const out = readWav(wavTo16kMono(wav({ tag, channels: 1, rate: 8_000, bits, frames: 800, sample: sine(200, 8_000) })));
      expect(out.data[0]!.length).toBe(1600);
      expect(rms(out.data[0]!)).toBeCloseTo(0.5 / Math.SQRT2, 1);
    }
    const ext = readWav(wavTo16kMono(wav({ channels: 2, rate: 48_000, bits: 24, frames: 4800, sample: sine(300, 48_000), extensible: true, extraChunk: true })));
    expect(ext.data[0]!.length).toBe(1600);
  });

  it("keeps 16 kHz mono 16-bit samples exactly", () => {
    const samples = new Float32Array(500).map((_, i) => Math.round(Math.sin(i / 7) * 16000) / 32768);
    const input = encodeWav16(samples, 16_000);
    expect(Buffer.from(wavTo16kMono(input)).equals(Buffer.from(input))).toBe(true);
  });

  it("refuses what is not a WAV it reads", () => {
    expect(() => wavTo16kMono(new TextEncoder().encode("ID3 not a wav at all"))).toThrow(/not a WAV/);
    expect(() => wavTo16kMono(wav({ tag: 6, channels: 1, rate: 8000, bits: 8, frames: 10, sample: () => 0 }))).toThrow(/format 6/);
  });
});

describe("resample and duration", () => {
  it("filters a tone above the new Nyquist rate out when going down", () => {
    // 7 kHz at 48 kHz is kept at 16 kHz (Nyquist 8 kHz); 12 kHz would fold to 4 kHz without the filter.
    const tone = (hz: number) => new Float32Array(48_000).map((_, i) => Math.sin((2 * Math.PI * hz * i) / 48_000));
    expect(rms(resample(tone(12_000), 48_000, 16_000))).toBeLessThan(0.25);
    expect(rms(resample(tone(1_000), 48_000, 16_000))).toBeGreaterThan(0.65);
  });

  it("says how long a file plays", () => {
    expect(wavDurationMs(encodeWav16(new Float32Array(24_000), 24_000))).toBe(1000);
  });
});
