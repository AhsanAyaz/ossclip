/**
 * A WAV reader for the one format the workdir holds: `audio.wav`, 16 kHz mono
 * 16-bit PCM (extractAudio). The cut check (cut-check.ts) reads its samples to
 * measure the level at each cut edge.
 *
 * The RIFF chunks are walked rather than a 44-byte header assumed: ffmpeg
 * writes a `LIST` chunk before `data`, and a reader that skips 44 bytes would
 * read that metadata as samples. Any other format is refused by name — read
 * as 16-bit mono it would yield levels that look plausible and are wrong.
 */
import { readFile } from "node:fs/promises";

export interface Wav16Mono {
  sampleRate: number;
  samples: Int16Array;
}

/** The pure half: a RIFF/WAVE buffer → its samples. */
export function parseWav16Mono(buf: Buffer): Wav16Mono {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  let sampleRate: number | null = null;
  let at = 12;
  while (at + 8 <= buf.length) {
    const id = buf.toString("ascii", at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length) throw new Error("wav fmt chunk is truncated");
      const format = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const bits = buf.readUInt16LE(body + 14);
      // 0xFFFE (WAVE_FORMAT_EXTENSIBLE) can wrap PCM too, but ffmpeg writes
      // plain PCM for 16-bit mono; anything else is not the workdir's file.
      if (format !== 1) throw new Error(`wav is not PCM (format ${format})`);
      if (channels !== 1) throw new Error(`wav is not mono (${channels} channels)`);
      if (bits !== 16) throw new Error(`wav is not 16-bit (${bits}-bit)`);
      sampleRate = buf.readUInt32LE(body + 4);
    } else if (id === "data") {
      if (sampleRate === null) throw new Error("wav data chunk comes before its fmt chunk");
      // A size past the end (a header never patched — 0xFFFFFFFF from a
      // stream) reads what is there.
      const end = Math.min(buf.length, body + size);
      const count = Math.floor((end - body) / 2);
      // Copied, not viewed: an Int16Array view needs a 2-byte-aligned offset,
      // which a Buffer from the pool does not promise.
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = buf.readInt16LE(body + i * 2);
      return { sampleRate, samples };
    }
    // Chunks are padded to an even length.
    at = body + size + (size % 2);
  }
  throw new Error("wav has no data chunk");
}

/** The I/O half. */
export async function readWav16Mono(path: string): Promise<Wav16Mono> {
  return parseWav16Mono(await readFile(path));
}
