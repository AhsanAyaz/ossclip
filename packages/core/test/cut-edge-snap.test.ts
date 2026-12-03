import { describe, expect, it } from "vitest";
import { SNAP_REACH_SEC, snapTakeCut, snapTakeCuts } from "../src/cut-edge-snap";
import { joinPads } from "../src/cutlist";
import type { Word } from "../src/schema";

const RATE = 16000;
const OPTS = { thresholdDb: -35, padInSec: 0.07, padOutSec: 0.1 };

/**
 * Audio of `totalSec` that is a half-scale 500 Hz sine (about -9 dBFS)
 * everywhere except the given [start, end) stretches, which are digital
 * silence — speech with gaps, as far as a level reader can tell.
 */
function speechWithGaps(totalSec: number, gaps: ReadonlyArray<readonly [number, number]>): Int16Array {
  const out = new Int16Array(Math.round(RATE * totalSec));
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const silent = gaps.some(([a, b]) => t >= a - 1e-9 && t < b - 1e-9);
    out[i] = silent ? 0 : Math.round(16384 * Math.sin((2 * Math.PI * 500 * i) / RATE));
  }
  return out;
}

const w = (text: string, start: number, end: number): Word => ({ text, start, end });

describe("snapTakeCut", () => {
  it("pulls an end that sits on the next word's attack back to a pre-roll inside the silence", () => {
    // The ATS shape: the cut ends exactly where the silence does (5.0), which
    // is where the next word starts. It should end padOut before that.
    const audio = speechWithGaps(8, [[1.0, 1.5], [4.0, 5.0]]);
    const out = snapTakeCut({ startSec: 1.5, endSec: 5.0 }, audio, RATE, OPTS);
    expect(out.endSec).toBeCloseTo(4.9, 6);
  });

  it("moves a start stamped mid-word back to the short gap the stamp missed", () => {
    // "resumes. | Well": the real 80 ms gap is at 2.22–2.30, the stamp says
    // 2.59 — inside the discarded attempt's first word.
    const audio = speechWithGaps(8, [[2.22, 2.3], [5.0, 6.0]]);
    const out = snapTakeCut({ startSec: 2.59, endSec: 6.0 }, audio, RATE, OPTS);
    // Half the gap, because the gap is shorter than two pads.
    expect(out.startSec).toBeCloseTo(2.26, 6);
    expect(out.endSec).toBeCloseTo(5.9, 6);
  });

  it("closes an ordinary gap before the cut down to the pad", () => {
    // 0.4 s between sentences, the stamp at its end: the cut starts a pad
    // after the gap opens, so the join plays padIn + padOut of quiet.
    const audio = speechWithGaps(10, [[3.6, 4.0], [7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 4.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(out.startSec).toBeCloseTo(3.67, 6);
  });

  it("takes only half a second of a long pause: the rest is the pause rule's", () => {
    const audio = speechWithGaps(10, [[2.0, 4.0], [7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 4.0, endSec: 8.0 }, audio, RATE, OPTS);
    // 20 ms clear of the removed word, then 0.5 s back.
    expect(out.startSec).toBeCloseTo(3.48, 6);
    // Mirrored: an end stamped where a long pause opens moves 0.5 s into it.
    const late = speechWithGaps(10, [[1.0, 1.5], [4.0, 7.0]]);
    expect(snapTakeCut({ startSec: 1.5, endSec: 4.0 }, late, RATE, OPTS).endSec).toBeCloseTo(4.52, 6);
  });

  it("prefers the small gap at the stamp over a long pause further off", () => {
    // Stamp at 3.0 with a 40 ms gap right there; a one-second pause opens
    // 0.3 s later. Taking the pause would leave the attempt's first word in.
    const audio = speechWithGaps(10, [[2.98, 3.02], [3.3, 4.3], [7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(out.startSec).toBeCloseTo(3.0, 6);
  });

  it("ignores a dip too short to be a gap between words", () => {
    // 20 ms of quiet is a stop consonant; the real gap is the 60 ms one.
    const audio = speechWithGaps(10, [[2.95, 2.97], [3.2, 3.26], [7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(out.startSec).toBeCloseTo(3.23, 6);
  });

  it("leaves an edge alone when nothing in reach is quiet", () => {
    const audio = speechWithGaps(10, [[7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(out.startSec).toBe(3.0);
  });

  it("does not reach past the reach for a gap", () => {
    const far = 3.0 - SNAP_REACH_SEC - 0.2;
    const audio = speechWithGaps(10, [[far, far + 0.1], [7.0, 8.0]]);
    const out = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(out.startSec).toBe(3.0);
  });

  it("never moves the start before the previous kept word's stamped start", () => {
    // The only gap is before a short kept word ("so", 2.8–3.0); taking it
    // would cut the word. The bound refuses it.
    const audio = speechWithGaps(10, [[2.7, 2.8], [7.0, 8.0]]);
    const free = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, OPTS);
    expect(free.startSec).toBeCloseTo(2.75, 6);
    const bound = snapTakeCut({ startSec: 3.0, endSec: 8.0 }, audio, RATE, { ...OPTS, minStartSec: 2.8 });
    expect(bound.startSec).toBe(3.0);
  });

  it("treats a neighbour stamped inside the cut as no bound at all", () => {
    // "Well," after an ATS blooper was stamped 3.2 s before it was said; as
    // a ceiling on the end it would freeze the edge on the word's attack.
    const audio = speechWithGaps(8, [[4.0, 5.0]]);
    const out = snapTakeCut({ startSec: 1.5, endSec: 5.0 }, audio, RATE, { ...OPTS, maxEndSec: 1.8 });
    expect(out.endSec).toBeCloseTo(4.9, 6);
  });

  it("keeps a short cut the right way round", () => {
    // One long silence around a 0.2 s cut: both edges want the same gap.
    const audio = speechWithGaps(6, [[2.0, 4.0]]);
    const out = snapTakeCut({ startSec: 2.9, endSec: 3.1 }, audio, RATE, OPTS);
    expect(out.startSec).toBeLessThanOrEqual(3.0);
    expect(out.endSec).toBeGreaterThanOrEqual(3.0);
  });

  it("returns the cut untouched without audio", () => {
    const cut = { startSec: 1, endSec: 2 };
    expect(snapTakeCut(cut, new Int16Array(0), RATE, OPTS)).toBe(cut);
  });
});

describe("snapTakeCuts", () => {
  it("bounds each cut by its neighbours in the transcript and counts moved edges", () => {
    const audio = speechWithGaps(10, [[2.7, 2.8], [4.0, 5.0]]);
    const words = [w("so", 2.8, 3.0), w("bad", 3.0, 3.6), w("blooper.", 3.6, 4.0), w("good", 5.0, 5.5)];
    const cuts = [{ startWord: 1, endWord: 2, startSec: 3.0, endSec: 5.0, markers: 1 }];
    const out = snapTakeCuts(cuts, words, audio, RATE, OPTS);
    // Start stays (the only gap is before the kept "so"); end takes its pre-roll.
    expect(out.cuts[0]!.startSec).toBe(3.0);
    expect(out.cuts[0]!.endSec).toBeCloseTo(4.9, 6);
    expect(out.moved).toBe(1);
    // Everything else on the span rides along.
    expect(out.cuts[0]!.markers).toBe(1);
  });
});

describe("joinPads", () => {
  it("is the pause rule's own residual gap, split 40/60, never under the floors", () => {
    expect(joinPads("tight")).toEqual({ padInSec: 0.18 * 0.4, padOutSec: 0.18 * 0.6 });
    expect(joinPads("light")).toEqual({ padInSec: 0.3 * 0.4, padOutSec: 0.3 * 0.6 });
    expect(joinPads("exact")).toEqual({ padInSec: 0.06, padOutSec: 0.1 });
  });
});
