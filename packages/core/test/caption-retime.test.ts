import { describe, expect, it } from "vitest";
import {
  CAPTION_TIMES_VERSION,
  coverageSatisfies,
  displayTimesOf,
  retimePlan,
  retimeWords,
  type CaptionTimesFile,
} from "../src/caption-retime";
import { buildCaptionLines } from "../src/captions";
import { TimeMap } from "../src/timemap";
import type { Segment, Word } from "../src/schema";

const w = (text: string, start: number, end: number): Word => ({ text, start, end });
const keep = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "keep" });
const cut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "silence" } as Segment);

/** Source 0..10, silence 4..6 removed: two kept spans. */
const map = new TimeMap([keep(0, 4), cut(4, 6), keep(6, 10)]);

/** Whisper's transcript: "your AI agent" collapsed at 2.0, the rest fine. */
const transcript: Word[] = [
  w("so", 0.2, 0.5),
  w("spin", 0.5, 1.9),
  w("your", 1.9, 1.91),
  w("AI", 1.91, 1.92),
  w("agent", 1.92, 1.93),
  w("then", 6.5, 6.8),
  w("more", 6.8, 7.2),
];

/** The cut's decode, already back on source time: evenly spoken. */
const decoded: Word[] = [
  w("so", 0.2, 0.45),
  w("spin", 0.5, 0.9),
  w("your", 1.0, 1.3),
  w("AI", 1.35, 1.6),
  w("agent", 1.65, 2.1),
  w("then", 6.5, 6.8),
  w("more", 6.8, 7.2),
];

describe("retimeWords", () => {
  it("takes the cut decode's times for matched words", () => {
    const r = retimeWords(transcript, map, decoded);
    const t = displayTimesOf(r.times);
    expect(t.get(2)).toEqual({ start: 1.0, end: 1.3 });
    expect(t.get(4)).toEqual({ start: 1.65, end: 2.1 });
    expect(r.kept).toBe(0);
  });

  it("skips words the cut removed", () => {
    const words = [...transcript.slice(0, 2), w("um", 4.5, 4.8), ...transcript.slice(2)];
    const r = retimeWords(words, map, decoded);
    expect(r.times.map((x) => x.i)).not.toContain(2);
  });

  it("refuses a time in removed material (falls back to the stamp)", () => {
    // The decode put "then" inside the removed silence.
    const bad = decoded.map((d) => (d.text === "then" ? w("then", 4.2, 4.6) : d));
    const r = retimeWords(transcript, map, bad);
    expect(displayTimesOf(r.times).has(5)).toBe(false);
    expect(r.kept).toBeGreaterThan(0);
  });

  it("moves a word into another kept span when the decode says so (the stamp was wrong)", () => {
    // Whisper stamped "agent" past the cut, in the second span; the cut's
    // decode hears it before the cut.
    const words = [w("so", 0.2, 0.5), w("agent", 6.0, 6.1), w("then", 6.5, 6.8)];
    const r = retimeWords(words, map, [w("so", 0.2, 0.5), w("agent", 3.5, 3.9), w("then", 6.5, 6.8)]);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 3.5, end: 3.9 });
  });

  it("clamps a retimed end to its span", () => {
    const words = [w("so", 0.2, 0.5), w("long", 3.0, 3.2)];
    const r = retimeWords(words, map, [w("so", 0.2, 0.5), w("long", 3.6, 4.4)]);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 3.6, end: 4 });
  });

  it("measures the shift on screen: a stamp pushed across a removed silence is still retimed", () => {
    // Source 0..20 with 5..15 removed. Whisper stamped "late" at 15.2 (past
    // the cut, 10 s off in source); on screen that is only 0.2 s from 4.9.
    const gap = new TimeMap([keep(0, 5), cut(5, 15), keep(15, 20)]);
    const words = [w("so", 1, 1.4), w("late", 15.2, 15.5), w("next", 16, 16.4)];
    const r = retimeWords(words, gap, [w("so", 1, 1.4), w("late", 4.5, 4.9), w("next", 16, 16.4)]);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 4.5, end: 4.9 });
  });

  it("refuses a shift beyond MAX_RETIME_SHIFT_SEC", () => {
    const far = new TimeMap([keep(0, 20)]);
    const words = [w("hello", 1, 1.4), w("world", 1.4, 1.8)];
    const r = retimeWords(words, far, [w("hello", 1, 1.4), w("world", 9, 9.4)]);
    expect(displayTimesOf(r.times).has(1)).toBe(false);
  });
});

describe("coverageSatisfies", () => {
  const file: CaptionTimesFile = {
    version: CAPTION_TIMES_VERSION,
    model: "small.en",
    coverage: map.spans.map((s) => ({ srcIn: s.srcIn, srcOut: s.srcOut })),
    decoded: [],
  };

  it("reuses the decode after a cut that only REMOVES material", () => {
    const recut = new TimeMap([keep(0, 2), cut(2, 3), keep(3, 4), cut(4, 6), keep(6, 10)]);
    expect(coverageSatisfies(file, recut, "small.en")).toBe(true);
  });

  it("re-runs when material the decode never heard is restored", () => {
    expect(coverageSatisfies(file, new TimeMap([keep(0, 10)]), "small.en")).toBe(false);
  });

  it("re-runs on a different model or file version", () => {
    expect(coverageSatisfies(file, map, "base.en")).toBe(false);
    expect(coverageSatisfies({ ...file, version: 1 }, map, "small.en")).toBe(false);
  });
});

describe("retimePlan", () => {
  it("is the kept spans back to back, unpadded", () => {
    expect(retimePlan(map, 10)).toEqual([
      { srcStart: 0, srcEnd: 4, dstStart: 0 },
      { srcStart: 6, srcEnd: 10, dstStart: 4 },
    ]);
  });
});

describe("buildCaptionLines with displayTimes", () => {
  it("shows words at the retimed times but keeps srcStart as the transcript stamp", () => {
    const displayTimes = displayTimesOf(retimeWords(transcript, map, decoded).times);
    const lines = buildCaptionLines({ language: "en", words: transcript }, map, { displayTimes });
    const words = lines.flatMap((l) => l.words);
    const agent = words.find((x) => x.text === "agent")!;
    expect(agent.start).toBeCloseTo(1.65, 6);
    expect(agent.srcStart).toBe(1.92); // the §137 key does not move
  });

  it("is byte-identical without displayTimes", () => {
    const a = buildCaptionLines({ language: "en", words: transcript }, map);
    const b = buildCaptionLines({ language: "en", words: transcript }, map, {});
    expect(a).toEqual(b);
  });
});
