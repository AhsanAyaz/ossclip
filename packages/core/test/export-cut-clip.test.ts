import { describe, expect, it } from "vitest";
import {
  cutClipArgs,
  cutClipFilter,
  cutClipPieces,
  cutClipWords,
  cutClipWordsFile,
  type CutClipPiece,
} from "../src/export-cut-clip";
import type { KeptSpan } from "../src/timemap";

/**
 * `--format cut-clip`: the cut as a plain video plus a word-timing sidecar on
 * the CLIP's own clock. Pure halves only here; the ffmpeg run is
 * apps/cli/test/analyze.test.ts's behavioural test.
 */

const FPS = 30;
const f = (n: number) => n / FPS;

/**
 * Three kept spans at 30 fps: A and C are real pieces, B is a sliver that
 * snaps to ONE frame and must be dropped. Edges are deliberately off-grid.
 */
const SPANS: KeptSpan[] = [
  { srcIn: 0.51, srcOut: 2.02, outIn: 0, outOut: 1.51 }, // → frames 15..61
  { srcIn: 2.99, srcOut: 3.02, outIn: 1.51, outOut: 1.54 }, // → frames 90..91: 1 frame
  { srcIn: 4.0, srcOut: 5.0, outIn: 1.54, outOut: 2.54 }, // → frames 120..150
];

describe("cutClipPieces", () => {
  it("snaps every edge to a source frame and lays the pieces end to end", () => {
    const { pieces, durationSec } = cutClipPieces(SPANS, FPS);
    expect(pieces).toHaveLength(2);
    expect(pieces[0]!.srcIn).toBeCloseTo(f(15), 12);
    expect(pieces[0]!.srcOut).toBeCloseTo(f(61), 12);
    expect(pieces[0]!.at).toBe(0);
    expect(pieces[1]!.srcIn).toBeCloseTo(f(120), 12);
    expect(pieces[1]!.srcOut).toBeCloseTo(f(150), 12);
    // `at` is the running start on the clip clock: piece A's 46 frames.
    expect(pieces[1]!.at).toBeCloseTo(f(46), 12);
    expect(durationSec).toBeCloseTo(f(76), 12);
  });

  it("drops a piece shorter than 2 frames after snapping", () => {
    const { pieces } = cutClipPieces(SPANS, FPS);
    // B (2.99–3.02 s) is one frame on the grid — gone, not a 33 ms flash.
    expect(pieces.some((p) => p.srcIn > 2.5 && p.srcIn < 3.5)).toBe(false);
    // Exactly two frames survives.
    const two = cutClipPieces([{ srcIn: f(10), srcOut: f(12), outIn: 0, outOut: f(2) }], FPS);
    expect(two.pieces).toHaveLength(1);
    expect(two.durationSec).toBeCloseTo(f(2), 12);
  });

  it("never starts a piece before the previous one ends", () => {
    // 1.01 snaps to frame 30, but the previous piece ends on frame 31.
    const { pieces, durationSec } = cutClipPieces(
      [
        { srcIn: 0, srcOut: 1.02, outIn: 0, outOut: 1.02 },
        { srcIn: 1.01, srcOut: 2, outIn: 1.02, outOut: 2.01 },
      ],
      FPS,
    );
    expect(pieces[1]!.srcIn).toBeCloseTo(pieces[0]!.srcOut, 12);
    expect(pieces[1]!.srcIn).toBeCloseTo(f(31), 12);
    expect(pieces[1]!.at).toBeCloseTo(f(31), 12);
    expect(durationSec).toBeCloseTo(f(60), 12);
  });

  it("whole-frame lengths at a fractional rate too (29.97)", () => {
    const fps = 30000 / 1001;
    const { pieces } = cutClipPieces(
      [
        { srcIn: 1.234, srcOut: 3.456, outIn: 0, outOut: 2.222 },
        { srcIn: 7.89, srcOut: 9.01, outIn: 2.222, outOut: 3.342 },
      ],
      fps,
    );
    for (const p of pieces) {
      const frames = (p.srcOut - p.srcIn) * fps;
      expect(Math.abs(frames - Math.round(frames))).toBeLessThan(1e-9);
    }
  });

  it("no spans → an empty clip", () => {
    expect(cutClipPieces([], FPS)).toEqual({ pieces: [], durationSec: 0 });
  });
});

describe("cutClipWords", () => {
  const { pieces, durationSec } = cutClipPieces(SPANS, FPS);
  const at1 = f(46); // piece C's start on the clip clock

  it("maps output-clock words to the clip clock, across a join and into a snapped-away gap", () => {
    const words = cutClipWords(
      [
        { words: [{ text: "inside", start: 1.0, end: 1.3 }] },
        {
          words: [
            // Starts in A, ends in C: crosses the join (and the dropped B).
            { text: "across", start: 1.45, end: 1.6 },
            // Wholly inside B, whose piece was dropped: lands on C's start.
            { text: "gap", start: 1.52, end: 1.53 },
            { text: "after", start: 1.6, end: 2.0 },
          ],
        },
      ],
      SPANS,
      pieces,
      durationSec,
    );
    expect(words.map((w) => w.text)).toEqual(["inside", "across", "gap", "after"]);
    // out 1.0 → src 1.51 → clip 1.51 - 0.5 = 1.01
    expect(words[0]).toEqual({ text: "inside", start: 1.01, end: 1.31 });
    // out 1.45 → src 1.96 → clip 1.46; out 1.6 → src 4.06 → clip at1 + 0.06
    expect(words[1]!.start).toBe(1.46);
    expect(words[1]!.end).toBe(Math.round((at1 + 0.06) * 1000) / 1000);
    // src 3.0–3.01 fell between pieces → the next piece's `at`, then the
    // minimum length.
    expect(words[2]!.start).toBe(Math.round(at1 * 1000) / 1000);
    expect(words[2]!.end).toBeCloseTo(words[2]!.start + 0.02, 9);
    expect(words[3]).toEqual({
      text: "after",
      start: Math.round((at1 + 0.06) * 1000) / 1000,
      end: Math.round((at1 + 0.46) * 1000) / 1000,
    });
  });

  it("keeps starts non-decreasing, every word at least 20 ms, nothing past the clip", () => {
    const words = cutClipWords(
      [
        {
          words: [
            { text: "a", start: 1.2, end: 1.3 },
            // A transcript stamp that runs backwards must not reorder the clip.
            { text: "b", start: 1.1, end: 1.15 },
            // Zero-length.
            { text: "c", start: 1.4, end: 1.4 },
            // Past the last span on the output clock.
            { text: "d", start: 9, end: 9.5 },
          ],
        },
      ],
      SPANS,
      pieces,
      durationSec,
    );
    expect(words.map((w) => w.text)).toEqual(["a", "b", "c", "d"]);
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      expect(w.end - w.start).toBeGreaterThanOrEqual(0.02 - 1e-9);
      expect(w.end).toBeLessThanOrEqual(Math.round(durationSec * 1000) / 1000);
      if (i > 0) expect(w.start).toBeGreaterThanOrEqual(words[i - 1]!.start);
      // 3 decimals.
      expect(Math.round(w.start * 1000) / 1000).toBe(w.start);
      expect(Math.round(w.end * 1000) / 1000).toBe(w.end);
    }
    expect(words[1]!.start).toBe(words[0]!.start);
  });

  it("text is passed through unchanged, no word dropped", () => {
    const lines = [{ words: [{ text: "  Hello,", start: 0, end: 0.1 }, { text: "wörld!", start: 5, end: 6 }] }];
    expect(cutClipWords(lines, SPANS, pieces, durationSec).map((w) => w.text)).toEqual(["  Hello,", "wörld!"]);
  });
});

const TWO: CutClipPiece[] = [
  { srcIn: 0.5, srcOut: 2, at: 0 },
  { srcIn: 4, srcOut: 5, at: 1.5 },
];

describe("cutClipFilter", () => {
  it("trims video and audio per piece, fades each audio edge 8 ms, concats", () => {
    expect(cutClipFilter(TWO, { hasAudio: true })).toBe(
      "[0:v]trim=start=0.5:end=2,setpts=PTS-STARTPTS[v0];" +
        "[0:a]atrim=start=0.5:end=2,asetpts=PTS-STARTPTS," +
        "afade=t=in:st=0:d=0.008,afade=t=out:st=1.492:d=0.008[a0];" +
        "[0:v]trim=start=4:end=5,setpts=PTS-STARTPTS[v1];" +
        "[0:a]atrim=start=4:end=5,asetpts=PTS-STARTPTS," +
        "afade=t=in:st=0:d=0.008,afade=t=out:st=0.992:d=0.008[a1];" +
        "[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]",
    );
  });

  it("video only when the source has no audio", () => {
    expect(cutClipFilter(TWO, { hasAudio: false })).toBe(
      "[0:v]trim=start=0.5:end=2,setpts=PTS-STARTPTS[v0];" +
        "[0:v]trim=start=4:end=5,setpts=PTS-STARTPTS[v1];" +
        "[v0][v1]concat=n=2:v=1:a=0[v]",
    );
  });

  it("frame-snapped edges are written at microsecond precision (ffmpeg's own)", () => {
    const filter = cutClipFilter([{ srcIn: f(1), srcOut: f(4), at: 0 }], { hasAudio: false });
    expect(filter).toContain("trim=start=0.033333:end=0.133333,");
  });
});

describe("cutClipArgs", () => {
  const base = { input: "/in.mp4", outPath: "/out.cut.mp4", fps: 30, filterScriptPath: "/work/cut-clip.filter" };

  it("passes a short graph inline, maps both streams, encodes at the source rate", () => {
    const filter = cutClipFilter(TWO, { hasAudio: true });
    const { args, script } = cutClipArgs({ ...base, filter, hasAudio: true });
    expect(script).toBeUndefined();
    expect(args).toEqual([
      "-hide_banner",
      "-i", "/in.mp4",
      "-filter_complex", filter,
      "-map", "[v]",
      "-map", "[a]",
      "-r", "30",
      "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
      "-movflags", "+faststart",
      "-y", "/out.cut.mp4",
    ]);
  });

  it("no [a] map without audio", () => {
    const { args } = cutClipArgs({ ...base, filter: cutClipFilter(TWO, { hasAudio: false }), hasAudio: false });
    expect(args).not.toContain("[a]");
    expect(args.filter((a) => a === "-map")).toHaveLength(1);
  });

  it("a graph of 30000 characters or more goes to a file read with -/filter_complex", () => {
    const filter = "x".repeat(30_000);
    const { args, script } = cutClipArgs({ ...base, filter, hasAudio: true });
    expect(script).toEqual({ path: "/work/cut-clip.filter", text: filter });
    expect(args).toContain("-/filter_complex");
    expect(args[args.indexOf("-/filter_complex") + 1]).toBe("/work/cut-clip.filter");
    expect(args).not.toContain("-filter_complex");
    expect(args).not.toContain(filter);
    // One under the line stays inline.
    const inline = cutClipArgs({ ...base, filter: "x".repeat(29_999), hasAudio: true });
    expect(inline.script).toBeUndefined();
    expect(inline.args).toContain("-filter_complex");
  });
});

describe("cutClipWordsFile", () => {
  it("is the documented sidecar shape", () => {
    const words = [{ text: "hi", start: 0, end: 0.2 }];
    expect(cutClipWordsFile({ clipBasename: "ats.cut.mp4", durationSec: 1.5, words })).toEqual({
      source: "ats.cut.mp4",
      transcriber: "ossclip",
      duration: 1.5,
      words,
    });
  });
});
