import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseWav16Mono, readWav16Mono } from "../src/wav";

/** A RIFF/WAVE buffer; `extra` chunks go between `fmt ` and `data`. */
function wav(opts: {
  samples: number[];
  rate?: number;
  channels?: number;
  bits?: number;
  format?: number;
  extra?: Array<{ id: string; body: Buffer }>;
  fmtExtraBytes?: number;
}): Buffer {
  const { rate = 16000, channels = 1, bits = 16, format = 1, extra = [], fmtExtraBytes = 0 } = opts;
  const chunk = (id: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.write(id, 0, "ascii");
    head.writeUInt32LE(body.length, 4);
    // RIFF pads odd-sized chunks to an even boundary.
    return Buffer.concat([head, body, body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const fmt = Buffer.alloc(16 + fmtExtraBytes);
  fmt.writeUInt16LE(format, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE((rate * channels * bits) / 8, 8);
  fmt.writeUInt16LE((channels * bits) / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  const data = Buffer.alloc(opts.samples.length * 2);
  opts.samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const body = Buffer.concat([
    Buffer.from("WAVE", "ascii"),
    chunk("fmt ", fmt),
    ...extra.map((e) => chunk(e.id, e.body)),
    chunk("data", data),
  ]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe("parseWav16Mono", () => {
  it("reads the plain 44-byte-header layout", () => {
    const r = parseWav16Mono(wav({ samples: [0, 1, -1, 32767, -32768] }));
    expect(r.sampleRate).toBe(16000);
    expect([...r.samples]).toEqual([0, 1, -1, 32767, -32768]);
  });

  it("finds the data chunk after an extra chunk (ffmpeg writes LIST) and an odd-sized one", () => {
    const r = parseWav16Mono(
      wav({
        samples: [5, -6, 7],
        fmtExtraBytes: 2,
        extra: [
          { id: "LIST", body: Buffer.from("INFOISFT\x05\x00\x00\x00Lavf\x00", "binary") },
          { id: "junk", body: Buffer.from("abc", "ascii") },
        ],
      }),
    );
    expect([...r.samples]).toEqual([5, -6, 7]);
  });

  it("reads samples from an odd byte offset without misaligning them", () => {
    // An odd-sized chunk padded to even keeps `data` aligned, but a Buffer
    // slice of a pooled allocation need not be — the reader must not care.
    const buf = wav({ samples: [1000, -1000] });
    const shifted = Buffer.concat([Buffer.alloc(1), buf]).subarray(1);
    expect([...parseWav16Mono(shifted).samples]).toEqual([1000, -1000]);
  });

  it("refuses anything that is not 16-bit mono PCM, by name", () => {
    expect(() => parseWav16Mono(wav({ samples: [0], channels: 2 }))).toThrow(/mono/);
    expect(() => parseWav16Mono(wav({ samples: [0], bits: 24 }))).toThrow(/16-bit/);
    expect(() => parseWav16Mono(wav({ samples: [0], format: 3 }))).toThrow(/PCM/);
    expect(() => parseWav16Mono(Buffer.from("not a wav file at all"))).toThrow(/RIFF/);
  });

  it("refuses a file with no data chunk", () => {
    const buf = wav({ samples: [] });
    // Rename the data chunk so nothing answers to it.
    const at = buf.indexOf("data");
    buf.write("dat_", at, "ascii");
    expect(() => parseWav16Mono(buf)).toThrow(/data chunk/);
  });
});

describe("readWav16Mono", () => {
  it("reads a file from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ossclip-wav-"));
    try {
      const path = join(dir, "audio.wav");
      writeFileSync(path, wav({ samples: [3, 2, 1] }));
      expect([...(await readWav16Mono(path)).samples]).toEqual([3, 2, 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
