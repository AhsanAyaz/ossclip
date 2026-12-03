import { describe, expect, it } from "vitest";
import {
  CutCheckSchema,
  LONG_PAUSE_SEC,
  MAX_CAPTION_SPOTS,
  captionDifferences,
  cutCheck,
  edgeLevelsDb,
  formatCutCheck,
  joinsOnSpeech,
  measuredPauses,
  pausesInCut,
  spokenForm,
  type CutCheck,
} from "../src/cut-check";
import { DIGITAL_SILENCE_DB } from "../src/analyze";
import { TimeMap } from "../src/timemap";
import type { Segment, Word } from "../src/schema";

const keep = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "keep" });
const cut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "silence" });
const w = (text: string, start: number, end: number): Word => ({ text, start, end });

const RATE = 16000;

/** 0..1 s of a half-scale 500 Hz sine (exactly 15 periods per 30 ms window), then 1..2 s of digital silence. */
function sineThenSilence(): Int16Array {
  const out = new Int16Array(RATE * 2);
  for (let i = 0; i < RATE; i++) out[i] = Math.round(16384 * Math.sin((2 * Math.PI * 500 * i) / RATE));
  return out;
}

describe("edgeLevelsDb", () => {
  it("reads a half-scale sine at about -9 dBFS and digital silence as the stand-in", () => {
    const [loud, quiet] = edgeLevelsDb(sineThenSilence(), RATE, [0.5, 1.5]);
    // Half scale → -6 dB, and a sine's RMS sits 3 dB under its peak.
    expect(loud!).toBeCloseTo(-9.03, 1);
    expect(quiet).toBe(DIGITAL_SILENCE_DB);
  });

  it("clips the window at the ends of the audio instead of reading past them", () => {
    const [start, end] = edgeLevelsDb(sineThenSilence(), RATE, [0, 2]);
    expect(start!).toBeCloseTo(-9.03, 0);
    expect(end).toBe(DIGITAL_SILENCE_DB);
    expect(edgeLevelsDb(sineThenSilence(), RATE, [5])).toEqual([DIGITAL_SILENCE_DB]);
  });

  it("measures only the window: an edge 30 ms into the silence is silent", () => {
    expect(edgeLevelsDb(sineThenSilence(), RATE, [1.03])).toEqual([DIGITAL_SILENCE_DB]);
  });
});

describe("joinsOnSpeech", () => {
  // Kept 0..1 and 2..3 and 4..5: four interior edges (1, 2, 3, 4), and the
  // outer edges 0 and 5 are never joins.
  const map = new TimeMap([keep(0, 1), cut(1, 2), keep(2, 3), cut(3, 4), keep(4, 5)]);
  const levels = new Map([[0, -10], [1, -20], [2, -50], [3, -50], [4, -50], [5, -10]]);

  it("finds a join whose edge is louder than the silence threshold, and only that one", () => {
    const found = joinsOnSpeech(map, (t) => levels.get(t)!, -35);
    expect(found).toEqual([{ outSec: 1, srcSec: 1, levelDb: -20 }]);
  });

  it("reports both sides of a join that lands on speech on both", () => {
    const found = joinsOnSpeech(map, (t) => (t === 3 || t === 4 ? -15 : -60), -35);
    expect(found).toEqual([
      { outSec: 2, srcSec: 3, levelDb: -15 },
      { outSec: 2, srcSec: 4, levelDb: -15 },
    ]);
  });

  it("has nothing to say about a single kept span", () => {
    expect(joinsOnSpeech(new TimeMap([keep(0, 5)]), () => 0, -35)).toEqual([]);
  });
});

describe("pausesInCut", () => {
  it("measures a silence inside one piece on the output clock", () => {
    const map = new TimeMap([keep(0, 2), cut(2, 3), keep(3, 6)]);
    expect(pausesInCut(map, [{ start: 4, end: 4.5 }], 0, 6)).toEqual([{ outSec: 3, durationSec: 0.5 }]);
  });

  it("sums silence kept on both sides of a join into one pause", () => {
    // 0.2 s of silence before the cut and 0.3 s after it: back to back on
    // screen, the viewer hears one 0.5 s pause.
    const map = new TimeMap([keep(0, 2), cut(2, 3), keep(3, 6)]);
    const silences = [{ start: 1.8, end: 2.5 }, { start: 2.7, end: 3.3 }];
    const [p] = pausesInCut(map, silences, 0, 6);
    expect(p!.outSec).toBeCloseTo(1.8, 9);
    expect(p!.durationSec).toBeCloseTo(0.5, 9);
  });

  it("does not join silences that a scrap of sound separates", () => {
    const map = new TimeMap([keep(0, 2), cut(2, 3), keep(3, 6)]);
    const silences = [{ start: 1.8, end: 1.95 }, { start: 3, end: 3.3 }];
    expect(pausesInCut(map, silences, 0, 6)).toHaveLength(2);
  });

  it("leaves out the lead-in before the first word and the tail after the last", () => {
    const map = new TimeMap([keep(0, 10)]);
    const silences = [{ start: 0, end: 1 }, { start: 4, end: 4.6 }, { start: 9, end: 10 }];
    expect(pausesInCut(map, silences, 1, 9)).toEqual([{ outSec: 4, durationSec: expect.closeTo(0.6, 9) }]);
  });

  it("clips a silence that runs into the first word to the word", () => {
    const map = new TimeMap([keep(0, 10)]);
    expect(pausesInCut(map, [{ start: 0.2, end: 1.5 }], 1, 9)).toEqual([
      { outSec: 1, durationSec: expect.closeTo(0.5, 9) },
    ]);
  });

  it("ignores silence the cut removed", () => {
    const map = new TimeMap([keep(0, 2), cut(2, 3), keep(3, 6)]);
    expect(pausesInCut(map, [{ start: 2, end: 3 }], 0, 6)).toEqual([]);
  });
});

describe("cutCheck", () => {
  const segs = [keep(0, 2), cut(2, 3), keep(3, 10)];
  const map = new TimeMap(segs);
  const words = [w("hello", 0.2, 0.6), w("there", 1.0, 1.4), w("slopes", 3.4, 3.9), w("end", 8.5, 9)];

  it("lists long pauses only, but always the longest", () => {
    const check = cutCheck({
      map,
      words,
      silences: [{ start: 1.5, end: 1.8 }, { start: 5, end: 5 + LONG_PAUSE_SEC }, { start: 6, end: 6.2 }],
      thresholdDb: -35,
      edgeDb: () => -60,
      captions: null,
    });
    expect(check.longPauses).toEqual([{ outSec: 4, durationSec: expect.closeTo(LONG_PAUSE_SEC, 9) }]);
    expect(check.longestPauseSec).toBeCloseTo(LONG_PAUSE_SEC, 9);

    const short = cutCheck({
      map,
      words,
      silences: [{ start: 1.5, end: 1.8 }],
      thresholdDb: -35,
      edgeDb: () => -60,
      captions: null,
    });
    expect(short.longPauses).toEqual([]);
    expect(short.longestPauseSec).toBeCloseTo(0.3, 9);
  });

  it("places caption spots on the output clock and parses against its schema", () => {
    const check = cutCheck({
      map,
      words,
      silences: [],
      thresholdDb: -35,
      edgeDb: (t) => (t === 2 ? -20 : -60),
      captions: { unheard: [2], uncaptioned: [w("Generic", 3.1, 3.3)] },
    });
    expect(check.joinsOnSpeech).toEqual([{ outSec: 2, srcSec: 2, levelDb: -20 }]);
    expect(check.captionsUnheard).toEqual([{ text: "slopes", outSec: expect.closeTo(2.4, 9) }]);
    expect(check.captionsUncaptioned).toEqual([{ text: "Generic", outSec: expect.closeTo(2.1, 9) }]);
    // 0.3 s apart on screen: one spot, both sides quoted.
    expect(check.captionSpots).toEqual([{ outSec: expect.closeTo(2.1, 9), caption: "slopes", heard: "Generic" }]);
    expect(CutCheckSchema.parse(JSON.parse(JSON.stringify(check)))).toEqual(check);
  });

  it("reports a blooper marker the second listen still hears, apart from the caption spots", () => {
    const check = cutCheck({
      map,
      words,
      silences: [],
      thresholdDb: -35,
      edgeDb: () => -60,
      captions: { unheard: [], uncaptioned: [w("blooper", 3.1, 3.3), w("Generic", 5, 5.3)] },
      isMarker: (text) => text === "blooper",
    });
    expect(check.markerHeard).toEqual([{ text: "blooper", outSec: expect.closeTo(2.1, 9) }]);
    expect(check.captionsUncaptioned!.map((s) => s.text)).toEqual(["Generic"]);
    expect(check.captionSpots).toEqual([{ outSec: expect.closeTo(4, 9), caption: null, heard: "Generic" }]);
    const lines = formatCutCheck(check);
    expect(lines[0]).toMatch(/^▸ check: 1 blooper marker still in the cut · 0 joins on speech/);
    expect(lines[1]).toBe(
      '    0:02.1  "blooper" is still said here — a discarded take\'s marker the cut did not remove',
    );
  });

  it("has no marker finding without a marker in use", () => {
    const check = cutCheck({
      map,
      words,
      silences: [],
      thresholdDb: -35,
      edgeDb: () => -60,
      captions: { unheard: [], uncaptioned: [w("blooper", 3.1, 3.3)] },
    });
    expect(check.markerHeard).toEqual([]);
    expect(check.captionsUncaptioned!.map((s) => s.text)).toEqual(["blooper"]);
  });

  it("says the captions were not checked when there was no second listen", () => {
    const check = cutCheck({ map, words, silences: [], thresholdDb: -35, edgeDb: () => -60, captions: null });
    expect(check.captionsUnheard).toBeNull();
    expect(check.captionsUncaptioned).toBeNull();
    expect(check.captionSpots).toBeNull();
  });

  it("measures pauses on the samples when it has them, not on the silence list", () => {
    // Kept 0..2 and 3..10. Quiet at 1.0–1.3 that the silence list (0.35 s
    // minimum) never saw, and quiet on both sides of the join: 1.9–2.0 and
    // 3.0–3.25 play back to back as one 0.35 s pause.
    const audio = toneWithQuiet(10, [[1.0, 1.3], [1.9, 2.0], [3.0, 3.25]]);
    const check = cutCheck({
      map,
      words,
      silences: [],
      thresholdDb: -35,
      edgeDb: () => -60,
      captions: null,
      audio: { samples: audio, sampleRate: RATE },
    });
    expect(check.longestPauseSec).toBeCloseTo(0.35, 6);
    expect(check.longPauses).toEqual([]);
  });
});

/** A half-scale 500 Hz sine with digital silence in the given [start, end) stretches. */
function toneWithQuiet(totalSec: number, quiet: ReadonlyArray<readonly [number, number]>): Int16Array {
  const out = new Int16Array(Math.round(RATE * totalSec));
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    out[i] = quiet.some(([a, b]) => t >= a - 1e-9 && t < b - 1e-9)
      ? 0
      : Math.round(16384 * Math.sin((2 * Math.PI * 500 * i) / RATE));
  }
  return out;
}

describe("measuredPauses", () => {
  const map = new TimeMap([keep(0, 2), cut(2, 4), keep(4, 10)]);

  it("joins the quiet on the two sides of a cut, on the output clock", () => {
    const audio = toneWithQuiet(10, [[1.9, 2.0], [4.0, 4.25], [6.0, 6.5]]);
    const pauses = measuredPauses(map, audio, RATE, -35, 0, 10);
    expect(pauses).toHaveLength(2);
    expect(pauses[0]!.outSec).toBeCloseTo(1.9, 6);
    expect(pauses[0]!.durationSec).toBeCloseTo(0.35, 6);
    // 6.0 source is 4.0 on screen: two seconds were cut before it.
    expect(pauses[1]!.outSec).toBeCloseTo(4.0, 6);
    expect(pauses[1]!.durationSec).toBeCloseTo(0.5, 6);
  });

  it("does not count the lead-in before the first word or the tail after the last", () => {
    const audio = toneWithQuiet(10, [[0, 0.5], [9.5, 10]]);
    expect(measuredPauses(map, audio, RATE, -35, 0.5, 9.5)).toEqual([]);
  });
});

describe("captionDifferences", () => {
  it("pairs what the captions show with what was heard at the same spot", () => {
    expect(
      captionDifferences(
        [{ text: "slopes", outSec: 85.36 }],
        [{ text: "slops", outSec: 85.14 }],
      ),
    ).toEqual([{ outSec: 85.14, caption: "slopes", heard: "slops" }]);
  });

  it("drops a spot where both listens say the same thing in different spelling", () => {
    // Every one of these was a line in the ATS take's first check.
    expect(
      captionDifferences(
        [
          { text: "I", outSec: 6.47 },
          { text: "am", outSec: 6.54 },
          { text: "going", outSec: 55.29 },
          { text: "to", outSec: 55.44 },
          { text: "two-page", outSec: 60.98 },
          { text: "one", outSec: 90.53 },
          { text: "is", outSec: 90.68 },
        ],
        [
          { text: "I'm", outSec: 6.47 },
          { text: "gonna", outSec: 55.04 },
          { text: "two", outSec: 61.14 },
          { text: "page", outSec: 61.35 },
          { text: "one's", outSec: 90.17 },
        ],
      ),
    ).toEqual([]);
  });

  it("keeps a different word, and a word only one listen has", () => {
    expect(
      captionDifferences(
        [{ text: "and", outSec: 16.58 }, { text: "resumes", outSec: 132.49 }],
        [{ text: "An", outSec: 16.95 }, { text: "resume", outSec: 132.13 }, { text: "is", outSec: 132.4 }, { text: "Comment", outSec: 140 }],
      ),
    ).toEqual([
      { outSec: 16.58, caption: "and", heard: "An" },
      { outSec: 132.13, caption: "resumes", heard: "resume is" },
      { outSec: 140, caption: null, heard: "Comment" },
    ]);
  });

  it("groups a skipped sentence into one spot", () => {
    const sentence = ["this", "whole", "line", "went", "unheard"].map((text, k) => ({ text, outSec: 10 + k * 0.3 }));
    expect(captionDifferences(sentence, [])).toEqual([
      { outSec: 10, caption: "this whole line went unheard", heard: null },
    ]);
  });
});

describe("spokenForm", () => {
  it("reads contractions, hyphens and case alike, and different words differently", () => {
    expect(spokenForm("I'm")).toBe(spokenForm("I am"));
    expect(spokenForm("It’s")).toBe(spokenForm("it is"));
    expect(spokenForm("don't")).toBe(spokenForm("do not"));
    expect(spokenForm("Two-page")).toBe(spokenForm("two page"));
    expect(spokenForm("slopes")).not.toBe(spokenForm("slops"));
    expect(spokenForm("An")).not.toBe(spokenForm("and"));
  });
});

describe("formatCutCheck", () => {
  const base: CutCheck = {
    joinsOnSpeech: [],
    longPauses: [],
    longestPauseSec: 0.35,
    captionsUnheard: [{ text: "slopes", outSec: 85.6 }],
    captionsUncaptioned: [{ text: "Generic", outSec: 84.94 }],
    captionSpots: [
      { outSec: 84.94, caption: null, heard: "Generic" },
      { outSec: 85.6, caption: "slopes", heard: "slops" },
      { outSec: 90, caption: "of them", heard: null },
    ],
    markerHeard: [],
  };

  it("prints the summary and one m:ss.s line per spot, in output order", () => {
    expect(formatCutCheck(base)).toEqual([
      "▸ check: 0 joins on speech · longest pause 0.35 s · 3 caption spots to listen to",
      '    1:24.9  heard "Generic" — not in the captions',
      '    1:25.6  caption "slopes" — the second listen heard "slops"',
      '    1:30.0  caption "of them" — the second listen did not hear it',
    ]);
  });

  it("lists joins on speech and long pauses with their measurements", () => {
    const lines = formatCutCheck({
      ...base,
      joinsOnSpeech: [{ outSec: 4.96, srcSec: 7.3, levelDb: -21.04 }],
      longPauses: [{ outSec: 61, durationSec: 0.62 }],
      longestPauseSec: 0.62,
      captionsUnheard: [],
      captionsUncaptioned: [],
      captionSpots: [],
    });
    expect(lines).toEqual([
      "▸ check: 1 join on speech · 1 pause of 0.45 s or more · longest pause 0.62 s · 0 caption spots to listen to",
      "    0:05.0  join on speech (-21.0 dB)",
      "    1:01.0  pause 0.62 s",
    ]);
  });

  it("says when the captions were not checked, and when no pause was kept", () => {
    expect(
      formatCutCheck({
        ...base,
        longestPauseSec: 0,
        captionsUnheard: null,
        captionsUncaptioned: null,
        captionSpots: null,
      }),
    ).toEqual(["▸ check: 0 joins on speech · no pause kept · captions not checked (no second listen)"]);
  });

  it(`prints at most ${MAX_CAPTION_SPOTS} caption spots and counts the rest`, () => {
    const many = Array.from({ length: 15 }, (_, k) => ({ outSec: k, caption: `w${k}`, heard: null }));
    const lines = formatCutCheck({ ...base, captionSpots: many });
    expect(lines[0]).toContain("15 caption spots to listen to");
    expect(lines).toHaveLength(1 + MAX_CAPTION_SPOTS + 1);
    expect(lines[MAX_CAPTION_SPOTS]).toBe('    0:11.0  caption "w11" — the second listen did not hear it');
    expect(lines.at(-1)).toBe("    … and 3 more");
  });
});
