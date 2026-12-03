import { describe, expect, it } from "vitest";
import { analyze } from "../src/analyze";
import {
  applyCleanupChoices,
  buildCutlist,
  cleanupVetoable,
  dismissedRemovals,
  vetoedRemovals,
} from "../src/cutlist";
import { subtractRangesFromCutlist } from "../src/recut";
import { TimeMap } from "../src/timemap";
import type { Segment, Span, Transcript, Word } from "../src/schema";

/** Build words back-to-back with given (text, duration, gapAfter) triples. */
function makeWords(triples: Array<[string, number, number]>, leadIn = 0): Word[] {
  const words: Word[] = [];
  let t = leadIn;
  for (const [text, dur, gap] of triples) {
    words.push({ text, start: t, end: t + dur });
    t += dur + gap;
  }
  return words;
}

/** Acoustic silences that mirror the transcript gaps exactly (ideal detector). */
function silencesFromGaps(words: Word[], duration: number, leadIn: number): Span[] {
  const spans: Span[] = [];
  if (leadIn > 0) spans.push({ start: 0, end: words[0]!.start });
  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    if (b.start - a.end > 0.05) spans.push({ start: a.end, end: b.start });
  }
  const last = words[words.length - 1]!;
  if (duration - last.end > 0.05) spans.push({ start: last.end, end: duration });
  return spans;
}

function setup(triples: Array<[string, number, number]>, opts: { leadIn?: number; tail?: number } = {}) {
  const leadIn = opts.leadIn ?? 0;
  const words = makeWords(triples, leadIn);
  const duration = words[words.length - 1]!.end + (opts.tail ?? 0);
  const transcript: Transcript = { language: "en", words };
  const silences = silencesFromGaps(words, duration, leadIn);
  const analysis = analyze(transcript, silences, duration);
  return { transcript, analysis, duration };
}

describe("buildCutlist", () => {
  it("exact level keeps everything", () => {
    const { transcript, analysis, duration } = setup([
      ["hello", 0.3, 0.1],
      ["world", 0.3, 0],
    ]);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "exact" });
    expect(cutlist).toEqual([{ srcIn: 0, srcOut: duration, kind: "keep" }]);
  });

  it("tightens a long mid-take pause at standard level", () => {
    const { transcript, analysis, duration } = setup([
      ["before", 0.4, 1.6], // 1.6 s pause — well above the 0.7 s threshold
      ["after", 0.4, 0],
    ]);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals).toHaveLength(1);
    const r = removals[0]!;
    expect(r.reason).toBe("silence");
    // Resulting gap should be ≈ tightenTo (0.22 s).
    const map = new TimeMap(cutlist);
    const removed = duration - map.outputDuration;
    expect(removed).toBeCloseTo(1.6 - 0.22, 5);
  });

  it("tight closes the hesitations aggressive leaves in", () => {
    // ATS take, 2026-12-03: eleven 0.3–0.7 s hesitations ("which … is sort
    // of") survived standard and six survived aggressive (pauseMin 0.5) —
    // the speaker "stops and then continues". A reel wants them closed.
    const { transcript, analysis, duration } = setup([
      ["which", 0.3, 0.4],
      ["is", 0.3, 0],
    ]);
    const agg = buildCutlist({ transcript, analysis, duration, level: "aggressive" });
    const tight = buildCutlist({ transcript, analysis, duration, level: "tight" });
    expect(agg.filter((s) => s.kind === "remove")).toHaveLength(0);
    const removed = tight.filter((s) => s.kind === "remove");
    expect(removed).toHaveLength(1);
    expect(removed[0]!.reason).toBe("pause");
    // 0.18 s of the pause is left: enough for the word's release and the next attack.
    expect(new TimeMap(tight).outputDuration).toBeCloseTo(duration - (0.4 - 0.18), 6);
  });

  it("leaves short pauses alone at standard, cuts them at aggressive", () => {
    const { transcript, analysis, duration } = setup([
      ["a", 0.3, 0.6], // 0.6 s pause: below standard's 0.7, above aggressive's 0.5
      ["b", 0.3, 0],
    ]);
    const std = buildCutlist({ transcript, analysis, duration, level: "standard" });
    expect(std.filter((s) => s.kind === "remove")).toHaveLength(0);
    const agg = buildCutlist({ transcript, analysis, duration, level: "aggressive" });
    expect(agg.filter((s) => s.kind === "remove")).toHaveLength(1);
  });

  it("removes standalone fillers at standard but not at light", () => {
    const { transcript, analysis, duration } = setup([
      ["so", 0.2, 0.1],
      ["um", 0.3, 0.1],
      ["anyway", 0.4, 0],
    ]);
    expect(analysis.fillers).toHaveLength(1);
    const std = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const fillerCuts = std.filter((s) => s.kind === "remove" && s.reason === "filler");
    expect(fillerCuts).toHaveLength(1);
    const light = buildCutlist({ transcript, analysis, duration, level: "light" });
    expect(light.filter((s) => s.reason === "filler")).toHaveLength(0);
  });

  it("filler cuts never bite into neighboring words", () => {
    const { transcript, analysis, duration } = setup([
      ["tight", 0.3, 0.05],
      ["um", 0.25, 0.05],
      ["squeeze", 0.3, 0],
    ]);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const words = transcript.words;
    for (const r of cutlist.filter((s) => s.kind === "remove")) {
      for (const w of [words[0]!, words[2]!]) {
        const overlap = Math.min(r.srcOut, w.end) - Math.max(r.srcIn, w.start);
        expect(overlap).toBeLessThanOrEqual(0);
      }
    }
  });

  it("trims leading dead air to a fast start", () => {
    const { transcript, analysis, duration } = setup([["hello", 0.3, 0.1], ["there", 0.3, 0]], {
      leadIn: 2.0,
    });
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const firstSeg = cutlist[0]!;
    expect(firstSeg.kind).toBe("remove");
    const map = new TimeMap(cutlist);
    // First word should now start ≈ LEAD_KEEP (0.25 s) into the output.
    expect(map.toOutput(2.0)).toBeLessThanOrEqual(0.26);
  });

  it("trims trailing dead air", () => {
    const { transcript, analysis, duration } = setup([["bye", 0.3, 0]], { tail: 3.0 });
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const lastSeg = cutlist[cutlist.length - 1]!;
    expect(lastSeg.kind).toBe("remove");
    const map = new TimeMap(cutlist);
    expect(map.outputDuration).toBeCloseTo(0.3 + 0.35, 3);
  });

  it("cutlist is always a full, non-overlapping partition", () => {
    const { transcript, analysis, duration } = setup(
      [
        ["one", 0.3, 1.5],
        ["um", 0.2, 0.9],
        ["two", 0.3, 0.05],
        ["three", 0.3, 2.2],
        ["four", 0.3, 0],
      ],
      { leadIn: 1.0, tail: 2.0 },
    );
    for (const level of ["light", "standard", "aggressive"] as const) {
      const cutlist = buildCutlist({ transcript, analysis, duration, level });
      let cursor = 0;
      for (const s of cutlist) {
        expect(s.srcIn).toBeCloseTo(cursor, 6);
        expect(s.srcOut).toBeGreaterThan(s.srcIn);
        cursor = s.srcOut;
      }
      expect(cursor).toBeCloseTo(duration, 6);
    }
  });

  it("falls back to keep-everything when analysis would delete the whole take", () => {
    const transcript: Transcript = { language: "en", words: [] };
    const duration = 10;
    const analysis = analyze(transcript, [{ start: 0, end: duration }], duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "aggressive" });
    expect(cutlist).toEqual([{ srcIn: 0, srcOut: duration, kind: "keep" }]);
  });
});

/**
 * R27 §127. Lead and tail used to be identified by comparing the silence to a
 * word stamp, and whisper's `-ml 1` stamps stretch to fill gaps. On a real
 * take the first word was stamped 0.00-0.53 across silence that plainly starts
 * at 0.00, so `pause.end <= first.start` was false; the opening dead air fell
 * through to the interior rule, was shorter than `pauseMin`, and survived. The
 * tail failed the same way by a 0.07s overlap, leaving the speaker on screen
 * looking down after the last word.
 */
describe("lead and tail are decided by position in the file (§127)", () => {
  /** The measured shape of the real failure: stamps that cover the silence. */
  const stretched = (duration: number) => {
    const words: Word[] = [
      { text: "Video", start: 0, end: 0.53 }, // stamp covers the 0-0.53 silence
      { text: "editing", start: 0.53, end: 1.1 },
      { text: "is", start: 1.1, end: 1.4 },
      { text: "hard.", start: 1.4, end: duration - 0.53 },
    ];
    const transcript: Transcript = { language: "en", words };
    // Real dead air at both ends, overlapping those stretched stamps.
    const silences: Span[] = [
      { start: 0, end: 0.53 },
      { start: duration - 0.6, end: duration },
    ];
    // Levels, as the CLI supplies them: this is what lets `analyze` override
    // its own veto when a word is stamped over measurably dead air.
    const windowSec = 0.1;
    const windowsDb = Array.from({ length: Math.ceil(duration / windowSec) }, (_, i) => {
      const t = i * windowSec;
      return t < 0.53 || t >= duration - 0.6 ? -58 : -14;
    });
    return {
      transcript,
      analysis: analyze(transcript, silences, duration, { windowsDb, windowSec, speechDb: -14 }),
      duration,
    };
  };

  it("trims opening dead air even when the first word's stamp covers it", () => {
    const { transcript, analysis, duration } = stretched(10);
    const cut = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const lead = cut.find((s) => s.kind === "remove" && s.srcIn === 0);
    expect(lead, "opening silence was not cut").toBeDefined();
    // Speech starts at 0.53; LEAD_KEEP = 0.25 of run-up survives.
    expect(lead!.srcOut).toBeCloseTo(0.28, 2);
  });

  it("trims trailing dead air even when the last stamp bleeds into it", () => {
    const { transcript, analysis, duration } = stretched(10);
    const cut = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const tail = cut.find((s) => s.kind === "remove" && Math.abs(s.srcOut - duration) < 1e-6);
    expect(tail, "trailing silence was not cut").toBeDefined();
    // TAIL_KEEP = 0.35 past where speech actually stops.
    expect(tail!.srcIn).toBeCloseTo(duration - 0.6 + 0.35, 2);
  });

  it("aggressive breathes less at the ends than standard", () => {
    // A short that LOOPS shows every frame of post-speech dead air on repeat,
    // so "cut harder" has to reach the ends too — the fixed keeps were the one
    // thing --cleanup aggressive could not tighten.
    const tailStart = (level: "light" | "standard" | "aggressive"): number => {
      const { transcript, analysis, duration } = stretched(10);
      const cut = buildCutlist({ transcript, analysis, duration, level });
      return cut.find((s) => s.kind === "remove" && Math.abs(s.srcOut - duration) < 1e-6)!.srcIn;
    };
    expect(tailStart("aggressive")).toBeLessThan(tailStart("standard"));
    expect(tailStart("standard")).toBeLessThan(tailStart("light"));
  });

  it("cuts both ends regardless of cleanup level, since neither is a 'pause'", () => {
    // The bug's real sting: these are shorter than `standard`'s 0.7s pauseMin,
    // so misclassifying them as interior pauses silently kept them.
    for (const level of ["light", "standard", "aggressive"] as const) {
      const { transcript, analysis, duration } = stretched(10);
      const cut = buildCutlist({ transcript, analysis, duration, level });
      const removals = cut.filter((s) => s.kind === "remove");
      expect(removals.length, `${level} kept the ends`).toBeGreaterThanOrEqual(2);
    }
  });

  it("still leaves the take alone when there is no dead air at either end", () => {
    const { transcript, analysis, duration } = setup([["a", 0.4, 0], ["b", 0.4, 0]]);
    const cut = buildCutlist({ transcript, analysis, duration, level: "standard" });
    expect(cut).toEqual([{ srcIn: 0, srcOut: duration, kind: "keep" }]);
  });
});

/**
 * Findings §124. A 0.37s wordless sliver survived a real cleanup run between
 * two `silence` removals: the acoustic detector split one continuous 9.76s
 * dead-air stretch into two silences (a ~150ms transient inside it), and the
 * merge condition only asked `hasProtectedWordInside` when the resulting
 * keep-gap was already under MIN_KEEP — so a wordless gap that cleared
 * MIN_KEEP (0.37s > 0.25s) was never asked the question and shipped as a
 * `keep`, despite holding zero transcript words and sitting between two
 * `silence` cuts.
 */
describe("wordless slivers between removals fold in regardless of MIN_KEEP (§124)", () => {
  /**
   * Two acoustic silences with a small non-silent island between them, inside
   * one continuous transcript gap that holds zero words — the exact shape of
   * the field bug. `island` is the raw acoustic gap between the two silence
   * spans; standard-level tightening (pad 0.088s in, 0.132s out) turns it into
   * the surviving keep-gap the merge step must decide about.
   */
  function twoSilencesWithIsland(island: number) {
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "after", start: 20, end: 20.3 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 20.3;
    // Silence spans deliberately NOT contiguous — mirrors `silencedetect`
    // finding two spans, not one, per §124's evidence chain.
    const silences: Span[] = [
      { start: 0.4, end: 9 },
      { start: 9 + island, end: 20 },
    ];
    const analysis = analyze(transcript, silences, duration);
    return { transcript, analysis, duration };
  }

  it("folds a wordless gap wider than MIN_KEEP into one continuous removal", () => {
    // island=0.4 -> post-tighten keep-gap = 0.62s (> MIN_KEEP's 0.25s, well
    // under standard's pauseMin of 0.7s) — same order of magnitude as the
    // field's 0.37s sliver, deliberately kept above MIN_KEEP to pin the bug.
    const { transcript, analysis, duration } = twoSilencesWithIsland(0.4);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "the two silences must merge into one removal, no keep sliver between them").toHaveLength(1);
    expect(removals[0]!.reason).toBe("silence");
  });

  it("still leaves a short gap alone when a protected word sits inside it", () => {
    // Two filler cuts bracketing a real word ("no") in a window under
    // MIN_KEEP — the paired guard: word protection must still beat the
    // length gate, exactly as before this fix (unchanged behavior).
    const words: Word[] = [
      { text: "um", start: 0, end: 0.2 },
      { text: "no", start: 0.22, end: 0.24 },
      { text: "um", start: 0.26, end: 0.46 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 0.46;
    const analysis = analyze(transcript, [], duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const kept = cutlist.filter((s) => s.kind === "keep");
    const survivor = kept.find((s) => s.srcIn > 0 && s.srcIn < 0.46 && s.srcOut - s.srcIn < 0.25);
    expect(survivor, "the sliver holding the real word 'no' must survive as its own keep").toBeDefined();
  });

  it("does NOT fold a wordless gap longer than the level's pauseMin", () => {
    // island=1.4 -> post-tighten keep-gap = 1.62s, above standard's 0.7s
    // pauseMin. If this whole gap were genuinely silent, the interior-pause
    // branch above would already have cut it as its own removal (a `pauseDur
    // > pauseMin` silence is the only case that branch doesn't `continue`
    // past) — so a wordless-per-transcript gap this long, surviving as bare
    // space between two OTHER removals, means the acoustic detector measured
    // real audio there and declined to call it silence. Folding it anyway,
    // on the transcript's word-count alone, would eat that live content.
    // Pins the outer sanity bound decided in Task 6's report (§124's fix
    // task, judgment point (a)).
    const { transcript, analysis, duration } = twoSilencesWithIsland(1.4);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "a >pauseMin wordless gap must stay a separate keep, not fold away").toHaveLength(2);
  });

  it("folds a gap that lands exactly on the pauseMin boundary (inclusive)", () => {
    // Aggressive level (pauseMin=0.5, tightenTo=0.18) hits the boundary with
    // exact float equality: island=0.32 -> pad-in 0.072, pad-out 0.108 ->
    // post-tighten gap = 9.392 - 8.892 = 0.5 === policy.pauseMin exactly.
    // The merge condition is `gap <= pauseMin`, so equality must still fold.
    const { transcript, analysis, duration } = twoSilencesWithIsland(0.32);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "aggressive" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "a gap exactly at pauseMin must still fold (inclusive boundary)").toHaveLength(1);
  });

  it("chains a fold across three removals with two consecutive wordless gaps", () => {
    // before/silence/silence/silence/after — the same wordless-transcript-gap
    // shape as the field bug, but the acoustic detector split it into THREE
    // silences (two transient islands) instead of two. Both post-tighten
    // gaps (0.52s and 0.42s) are wordless and under standard's 0.7s pauseMin,
    // so the merge loop must chain both folds into a single removal, not
    // stop after merging only the first pair.
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "after", start: 30, end: 30.3 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 30.3;
    const silences: Span[] = [
      { start: 0.4, end: 9 },
      { start: 9.3, end: 18 },
      { start: 18.2, end: 30 },
    ];
    const analysis = analyze(transcript, silences, duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "all three silences must chain into one removal, not stop at the first merge").toHaveLength(1);
    expect(removals[0]!.reason).toBe("silence");
  });
});

describe("§124's fold does not eat a filler light promises to keep (fix wave final review)", () => {
  it("does not fold a lone filler between two silences at light, where removeFillers is false", () => {
    // Two acoustic silences, each independently longer than light's 1.2s
    // pauseMin (so both become their own removal via the interior-pause
    // branch), bracketing a single spoken "um" that neither silence span
    // overlaps — the field shape "…[pause] um [pause]…". At `light`,
    // `removeFillers` is false: the filler is never scheduled for removal at
    // all, so the §124 wordless-gap fold (widened by Task 6 to reach up to
    // `pauseMin`, 1.2s here) must not treat the gap holding it as wordless.
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "um", start: 2.0, end: 2.2 },
      { text: "after", start: 4.0, end: 4.3 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 4.3;
    const silences: Span[] = [
      { start: 0.4, end: 1.9 }, // duration 1.5s > light's pauseMin (1.2s)
      { start: 2.3, end: 3.9 }, // duration 1.6s > light's pauseMin (1.2s)
    ];
    const analysis = analyze(transcript, silences, duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "light" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(
      removals,
      "the two silences must stay separate removals — folding them merges away the kept 'um'",
    ).toHaveLength(2);
    const survivor = cutlist.find(
      (s) => s.kind === "keep" && s.srcIn <= 2.0 && s.srcOut >= 2.2,
    );
    expect(
      survivor,
      "the kept sliver holding 'um' must survive — light's contract is removeFillers: false",
    ).toBeDefined();
  });

  it("still folds the same wordless-gap shape at standard, where the filler IS removed anyway", () => {
    // Same acoustic geometry, standard level: `removeFillers` is true, so
    // "um" gets its own filler removal and the whole stretch collapses to
    // one continuous cut — regression guard that the light-only carve-out
    // above doesn't change already-correct behavior at other levels.
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "um", start: 2.0, end: 2.2 },
      { text: "after", start: 4.0, end: 4.3 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 4.3;
    const silences: Span[] = [
      { start: 0.4, end: 1.9 },
      { start: 2.3, end: 3.9 },
    ];
    const analysis = analyze(transcript, silences, duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals).toHaveLength(1);
  });
});

/**
 * 2026-08-16 incident, the sliver half: after the marker-terminated blooper
 * cut, whisper's debris "And" (670.0–670.4) survived as a 0.4s worded keep
 * between the retake cut and the silence cut that followed —
 * `hasProtectedWordInside` (correctly) blocks the wordless fold, so the
 * one-word shard of an abandoned sentence shipped as a choppy blip.
 * MIN_KEEP_AFTER_RETAKE (0.35) licenses the fold ONLY when a flanking
 * removal is a `retake` cut; silence/silence worded gaps keep the full §124
 * protection.
 */
describe("wordless audio wedged after a take cut (MAX_WORDLESS_AFTER_TAKE_CUT, 2026-12-03)", () => {
  /**
   * The ATS shape: a retake cut ends at 4.0, something audible the transcript
   * has no word for (a spoken "blooper") runs to `debrisEnd`, then a pause
   * the pause rule cuts, then the good take.
   */
  function unstampedAfterRetake(debrisEnd: number, extra: Word[] = []) {
    const words: Word[] = [
      { text: "keep", start: 0, end: 0.4 },
      { text: "Wrong", start: 1.0, end: 1.4 },
      { text: "take.", start: 1.4, end: 1.8 },
      ...extra,
      { text: "good", start: 7.0, end: 7.4 },
      { text: "after.", start: 7.4, end: 7.8 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 7.8;
    const silences: Span[] = [{ start: debrisEnd, end: 6.9 }];
    const analysis = analyze(transcript, silences, duration);
    const retakes = [{ startWord: 1, endWord: 2, startSec: 1.0, endSec: 4.0 }];
    return { transcript, analysis, duration, retakes };
  }
  const removed = (cutlist: Segment[]) => cutlist.filter((s) => s.kind === "remove");

  it("folds 0.39 s of unstamped audio between a retake cut and a pause cut, at every level that cuts", () => {
    // 4.0–4.39 has no word. `tight` folds wordless gaps to 0.3 s and the
    // worded-sliver rule stops at 0.35 s: without the take-cut rule it ships.
    for (const level of ["light", "standard", "aggressive", "tight"] as const) {
      const { transcript, analysis, duration, retakes } = unstampedAfterRetake(4.3);
      const cutlist = buildCutlist({ transcript, analysis, duration, level, retakes });
      expect(removed(cutlist), level).toHaveLength(1);
      expect(removed(cutlist)[0]!.srcIn, level).toBeCloseTo(1.0, 6);
      expect(removed(cutlist)[0]!.srcOut, level).toBeGreaterThan(6);
    }
  });

  it("folds for a spoken-marker cut exactly as for an inferred retake", () => {
    const { transcript, analysis, duration, retakes } = unstampedAfterRetake(4.3);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "tight", bloops: retakes });
    expect(removed(cutlist)).toHaveLength(1);
  });

  it("still folds after the take cut merged with a LONGER silence and reads `silence`", () => {
    // 0.4–1.0 is silence before the wrong take; make that pause long enough
    // to outweigh the take cut so the merged removal's reason flips.
    const words: Word[] = [
      { text: "keep", start: 0, end: 0.4 },
      { text: "Wrong", start: 9.0, end: 9.4 },
      { text: "take.", start: 9.4, end: 9.8 },
      { text: "good", start: 13.0, end: 13.4 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 13.4;
    const silences: Span[] = [{ start: 0.4, end: 9.0 }, { start: 10.6, end: 12.9 }];
    const analysis = analyze(transcript, silences, duration);
    const retakes = [{ startWord: 1, endWord: 2, startSec: 9.0, endSec: 10.2 }];
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "tight", retakes });
    // One removal from just after "keep" to just before "good": the 0.4 s of
    // unstamped audio at 10.2–10.6 went with it.
    expect(removed(cutlist)).toHaveLength(1);
    expect(removed(cutlist)[0]!.reason).toBe("silence");
  });

  it("keeps wordless audio longer than a second: that is not a dropped marker", () => {
    const { transcript, analysis, duration, retakes } = unstampedAfterRetake(5.3);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "tight", retakes });
    expect(removed(cutlist)).toHaveLength(2);
  });

  it("keeps the gap when the transcript has a word in it", () => {
    const said: Word = { text: "Honestly", start: 4.0, end: 4.6 };
    const { transcript, analysis, duration, retakes } = unstampedAfterRetake(4.6, [said]);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "tight", retakes });
    expect(new TimeMap(cutlist).mapWord(said)).not.toBeNull();
  });

  it("PIN: the same wordless gap between two SILENCE cuts is kept — a breath, a laugh", () => {
    const words: Word[] = [
      { text: "keep", start: 0, end: 0.4 },
      { text: "good", start: 7.0, end: 7.4 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 7.4;
    const silences: Span[] = [{ start: 0.4, end: 4.0 }, { start: 4.5, end: 6.9 }];
    const analysis = analyze(transcript, silences, duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "tight" });
    expect(removed(cutlist)).toHaveLength(2);
  });
});

describe("worded sliver fold next to a retake cut (MIN_KEEP_AFTER_RETAKE, 2026-08-16)", () => {
  /** Retake cut, debris word, then an acoustic pause — the incident's shape. */
  function retakeThenSilence(debris: Word) {
    const words: Word[] = [
      { text: "keep", start: 0, end: 0.4 },
      { text: "Wrong", start: 1.0, end: 1.4 },
      { text: "take", start: 1.4, end: 1.8 },
      debris,
      { text: "good", start: 5.7, end: 6.1 },
      { text: "after.", start: 6.1, end: 6.5 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 6.5;
    const silences: Span[] = [{ start: debris.end, end: 5.6 }];
    const analysis = analyze(transcript, silences, duration);
    const retakes = [{ startWord: 1, endWord: 2, startSec: 1.0, endSec: 4.0 }];
    return { transcript, analysis, duration, retakes };
  }

  it("folds a worded gap ≤0.35s when the earlier flank is a retake cut — the debris word goes", () => {
    // Debris "And" 4.0–4.25; silence removal starts 4.25+0.088=4.338, so the
    // worded keep-gap after the retake cut's 4.0 end is 0.338s ≤ 0.35.
    const debris: Word = { text: "And", start: 4.0, end: 4.25 };
    const { transcript, analysis, duration, retakes } = retakeThenSilence(debris);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard", retakes });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "retake cut and silence cut must fold across the debris word").toHaveLength(1);
    const map = new TimeMap(cutlist);
    expect(map.mapWord(debris), "the debris word is inside the folded cut").toBeNull();
    expect(map.mapWord(transcript.words[4]!), "the good take survives").not.toBeNull();
  });

  it("keeps a worded gap LONGER than 0.35s even next to a retake cut", () => {
    // Same geometry, debris stretched to 4.0–4.5: gap 4.0→4.588 = 0.588s.
    // Past the cap, a worded gap is content again, retake flank or not.
    const debris: Word = { text: "And", start: 4.0, end: 4.5 };
    const { transcript, analysis, duration, retakes } = retakeThenSilence(debris);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard", retakes });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals).toHaveLength(2);
    const map = new TimeMap(cutlist);
    expect(map.mapWord(debris)).not.toBeNull();
  });

  it("folds when the retake cut is the LATER flank too", () => {
    // Mirrored order: silence removal first, then the retake cut, worded
    // 0.28s gap ("So" debris) between them — the `r.reason` arm.
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "So", start: 2.0, end: 2.1 },
      { text: "Wrong", start: 2.15, end: 2.6 },
      { text: "take", start: 2.6, end: 3.0 },
      { text: "after.", start: 6.0, end: 6.4 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 6.4;
    const silences: Span[] = [{ start: 0.4, end: 2.0 }];
    const analysis = analyze(transcript, silences, duration);
    const retakes = [{ startWord: 2, endWord: 3, startSec: 2.15, endSec: 5.0 }];
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard", retakes });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals).toHaveLength(1);
    const map = new TimeMap(cutlist);
    expect(map.mapWord(words[1]!), "the debris 'So' folds into the cut").toBeNull();
  });

  it("PIN: a worded gap between two SILENCE removals never folds, whatever its length", () => {
    // The §124-adjacent protection this fold must not erode: "no" sits in a
    // 0.35s worded gap between two silence cuts — no retake flank, no
    // license, the word survives.
    const words: Word[] = [
      { text: "before", start: 0, end: 0.4 },
      { text: "no", start: 4.02, end: 4.11 },
      { text: "after", start: 8.0, end: 8.4 },
    ];
    const transcript: Transcript = { language: "en", words };
    const duration = 8.4;
    const silences: Span[] = [
      { start: 0.4, end: 4.0 },
      { start: 4.13, end: 8.0 },
    ];
    const analysis = analyze(transcript, silences, duration);
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard" });
    const removals = cutlist.filter((s) => s.kind === "remove");
    expect(removals, "silence/silence worded gaps stay protected").toHaveLength(2);
    const map = new TimeMap(cutlist);
    expect(map.mapWord(words[1]!)).not.toBeNull();
  });
});

describe("retake confidence plumbing (exact-prefix restart, 2026-08-16)", () => {
  const words: Word[] = [
    { text: "keep", start: 0, end: 0.4 },
    { text: "Wrong", start: 1.0, end: 1.4 },
    { text: "take.", start: 1.4, end: 1.8 },
    { text: "after.", start: 4.0, end: 4.4 },
  ];
  const transcript: Transcript = { language: "en", words };
  const duration = 4.4;
  const analysis = analyze(transcript, [], duration);
  const span = { startWord: 1, endWord: 2, startSec: 1.0, endSec: 1.8 };

  it("defaults an entry without confidence to 0.9 — the pre-existing behavior", () => {
    const cutlist = buildCutlist({ transcript, analysis, duration, level: "standard", retakes: [span] });
    const retake = cutlist.find((s) => s.kind === "remove" && s.reason === "retake");
    expect(retake?.confidence).toBe(0.9);
  });

  it("honors a supplied confidence — 0.85 for an exact-prefix restart cut", () => {
    const cutlist = buildCutlist({
      transcript,
      analysis,
      duration,
      level: "standard",
      retakes: [{ ...span, confidence: 0.85 }],
    });
    const retake = cutlist.find((s) => s.kind === "remove" && s.reason === "retake");
    expect(retake?.confidence).toBe(0.85);
  });
});

describe("applyCleanupChoices (the cleanup veto layer, cut review step 3)", () => {
  /** A canonical proposal: keeps and removals of every vetoable reason plus
   * a user cut and a clip bound, hand-built so each srcIn/srcOut is exact. */
  const proposal: Segment[] = [
    { srcIn: 0, srcOut: 2, kind: "remove", reason: "clip", confidence: 1 },
    { srcIn: 2, srcOut: 8, kind: "keep" },
    { srcIn: 8, srcOut: 11, kind: "remove", reason: "pause", confidence: 0.9 },
    { srcIn: 11, srcOut: 14, kind: "keep" },
    { srcIn: 14, srcOut: 14.5, kind: "remove", reason: "filler", confidence: 0.8 },
    { srcIn: 14.5, srcOut: 18, kind: "keep" },
    { srcIn: 18, srcOut: 19, kind: "remove", reason: "user", confidence: 1 },
    { srcIn: 19, srcOut: 22, kind: "keep" },
    { srcIn: 22, srcOut: 23, kind: "remove", reason: "pause", confidence: 0.9 },
    { srcIn: 23, srcOut: 25, kind: "keep" },
  ];

  /** The invariant the task pins explicitly: the result is still a full
   * partition of the input's range — contiguous, monotonic, no overlaps —
   * and TimeMap's own constructor checks accept it. */
  const expectPartition = (segments: Segment[], srcIn: number, srcOut: number): void => {
    expect(segments[0]!.srcIn).toBe(srcIn);
    expect(segments[segments.length - 1]!.srcOut).toBe(srcOut);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      expect(seg.srcOut).toBeGreaterThanOrEqual(seg.srcIn);
      if (i > 0) expect(seg.srcIn).toBe(segments[i - 1]!.srcOut);
    }
    // The constructor throws on overlap/inversion — building one IS the check.
    expect(() => new TimeMap(segments)).not.toThrow();
  };

  it("undefined and empty choices return the input content unchanged — the regression anchor", () => {
    expect(applyCleanupChoices(proposal, undefined)).toEqual(proposal);
    expect(applyCleanupChoices(proposal, {})).toEqual(proposal);
    expect(applyCleanupChoices(proposal, { reasons: {}, kept: [] })).toEqual(proposal);
    // A tolerated on-disk `true` is the default, not a veto (schema comment).
    expect(applyCleanupChoices(proposal, { reasons: { pause: true } })).toEqual(proposal);
  });

  it("a disabled reason re-keeps exactly its spans, and adjacent keeps merge", () => {
    const out = applyCleanupChoices(proposal, { reasons: { pause: false } });
    // BOTH pause removals gone; their material is back inside merged keeps.
    expect(out.filter((s) => s.kind === "remove" && s.reason === "pause")).toEqual([]);
    expect(out).toContainEqual({ srcIn: 2, srcOut: 14, kind: "keep" });
    expect(out).toContainEqual({ srcIn: 19, srcOut: 25, kind: "keep" });
    // Everything NOT vetoed is untouched — filler, user, clip all still cut.
    expect(out.filter((s) => s.kind === "remove").map((s) => s.reason)).toEqual([
      "clip",
      "filler",
      "user",
    ]);
    expectPartition(out, 0, 25);
    // The restored time shows up in the map: 4s of pauses came back.
    expect(new TimeMap(out).outputDuration).toBeCloseTo(new TimeMap(proposal).outputDuration + 4, 6);
  });

  it("an individual veto matches by OVERLAP, not endpoint equality — a re-produce can shift a boundary", () => {
    // The veto was written against the 8..11 pause; the boundary then drifted
    // a frame (8.033). An exact-match veto would silently stop matching —
    // the failure mode the overlap rule exists to prevent.
    const drifted = proposal.map((s) =>
      s.srcIn === 8 ? { ...s, srcIn: 8.033 } : s.srcIn === 2 ? { ...s, srcOut: 8.033 } : s,
    );
    const out = applyCleanupChoices(drifted, { kept: [{ srcIn: 8, srcOut: 11 }] });
    expect(out).toContainEqual({ srcIn: 2, srcOut: 14, kind: "keep" });
    expectPartition(out, 0, 25);
  });

  it("a PARTIAL overlap re-keeps the WHOLE removal span — a removal is one decision, not divisible", () => {
    const out = applyCleanupChoices(proposal, { kept: [{ srcIn: 10.9, srcOut: 11.05 }] });
    // The whole 8..11 pause is back, not just the 0.1s the veto touched.
    expect(out).toContainEqual({ srcIn: 2, srcOut: 14, kind: "keep" });
    // The 22..23 pause it never touched is untouched.
    expect(out).toContainEqual(proposal[8]);
    expectPartition(out, 0, 25);
  });

  it("never touches user or clip spans — neither the category switch nor a kept range", () => {
    const out = applyCleanupChoices(proposal, {
      // Inert by contract: declining your own cut is Restore on the cut, and
      // "keeping" the --clip window's removal would un-clip the video.
      reasons: { user: false, clip: false },
      kept: [
        { srcIn: 18, srcOut: 19 },
        { srcIn: 0, srcOut: 2 },
      ],
    });
    expect(out).toEqual(proposal);
  });

  it("vetoedRemovals names exactly the spans applyCleanupChoices re-keeps — one predicate, both answers", () => {
    const choices = { reasons: { filler: false as const }, kept: [{ srcIn: 8, srcOut: 11 }] };
    const vetoed = vetoedRemovals(proposal, choices);
    expect(vetoed).toEqual([proposal[2], proposal[4]]);
    const out = applyCleanupChoices(proposal, choices);
    for (const seg of vetoed) {
      // Each vetoed span's midpoint is now inside a keep.
      const mid = (seg.srcIn + seg.srcOut) / 2;
      const holder = out.find((s) => s.srcIn <= mid && mid < s.srcOut);
      expect(holder?.kind).toBe("keep");
    }
  });

  it("user cuts subtract AFTER choices — a user cut over a vetoed pause still cuts (produce's ordering)", () => {
    // The exact sequence produce runs: proposal -> applyCleanupChoices ->
    // subtractRangesFromCutlist(resolved user src ranges). An explicit user
    // action outranks a veto.
    const resolved = applyCleanupChoices(proposal, { reasons: { pause: false } });
    const out = subtractRangesFromCutlist(resolved, [{ start: 9, end: 10 }]);
    // The vetoed pause's material is back EXCEPT where the user cut it.
    expect(out).toContainEqual({ srcIn: 2, srcOut: 9, kind: "keep" });
    expect(out).toContainEqual({ srcIn: 9, srcOut: 10, kind: "remove", reason: "user", confidence: 1 });
    expect(out).toContainEqual({ srcIn: 10, srcOut: 14, kind: "keep" });
    expectPartition(out, 0, 25);
  });

  it("cleanupVetoable is the one spelling of what can be declined", () => {
    expect(cleanupVetoable("silence")).toBe(true);
    expect(cleanupVetoable("pause")).toBe(true);
    expect(cleanupVetoable("filler")).toBe(true);
    expect(cleanupVetoable("retake")).toBe(true);
    expect(cleanupVetoable(undefined)).toBe(true);
    expect(cleanupVetoable("user")).toBe(false);
    expect(cleanupVetoable("clip")).toBe(false);
  });
});

describe("dismissedRemovals + the applyCleanupChoices union (cut-review rework, 2026-08-26)", () => {
  const proposal: Segment[] = [
    { srcIn: 0, srcOut: 5, kind: "keep" },
    { srcIn: 5, srcOut: 7, kind: "remove", reason: "retake", confidence: 0.9 },
    { srcIn: 7, srcOut: 12, kind: "keep" },
    { srcIn: 12, srcOut: 13, kind: "remove", reason: "pause", confidence: 0.9 },
    { srcIn: 13, srcOut: 20, kind: "keep" },
  ];

  it("matches by overlap, never float equality — a shifted re-proposal stays dismissed", () => {
    const hit = dismissedRemovals(proposal, { dismissed: [{ srcIn: 5.4, srcOut: 5.5 }] });
    expect(hit).toHaveLength(1);
    expect(hit[0]!.reason).toBe("retake");
  });

  it("is NOT part of vetoedRemovals — a dismissal must never read as \"kept · retake\"", () => {
    const choices = { dismissed: [{ srcIn: 5, srcOut: 7 }] };
    expect(vetoedRemovals(proposal, choices)).toEqual([]);
    expect(dismissedRemovals(proposal, choices)).toHaveLength(1);
  });

  it("applyCleanupChoices re-keeps the union of vetoed and dismissed", () => {
    const out = applyCleanupChoices(proposal, {
      kept: [{ srcIn: 12, srcOut: 13 }],
      dismissed: [{ srcIn: 5, srcOut: 7 }],
    });
    // Both removals became keeps and merged with their neighbours: one span.
    expect(out).toEqual([{ srcIn: 0, srcOut: 20, kind: "keep" }]);
  });

  it("user/clip spans are never dismissible — cleanupVetoable's contract", () => {
    const withUser: Segment[] = [
      { srcIn: 0, srcOut: 5, kind: "keep" },
      { srcIn: 5, srcOut: 6, kind: "remove", reason: "user", confidence: 1 },
      { srcIn: 6, srcOut: 10, kind: "keep" },
    ];
    expect(dismissedRemovals(withUser, { dismissed: [{ srcIn: 5, srcOut: 6 }] })).toEqual([]);
  });
});

describe("subtractRangesFromCutlist absorbs sub-frame keep slivers (§ADK crash, 2026-08-31)", () => {
  // The real numbers from the crash: the delete gesture rounds `src` to 3
  // decimals (App.tsx write boundary), the cutlist keeps full float
  // precision, and the honest set difference left keep slivers of 0.000125s.
  // EdlVideo rounds both ends of such a span to the SAME frame and Remotion
  // throws "trimAfter must be greater than trimBefore" — the player blanks.
  const cutlist: Segment[] = [
    { srcIn: 0, srcOut: 3.9701880000000003, kind: "keep" },
    { srcIn: 3.9701880000000003, srcOut: 4.884438, kind: "remove", reason: "silence", confidence: 0.9 },
    { srcIn: 4.884438, srcOut: 6.659125, kind: "keep" },
    { srcIn: 6.659125, srcOut: 7.71825, kind: "remove", reason: "silence", confidence: 0.9 },
    { srcIn: 7.71825, srcOut: 94.58, kind: "keep" },
  ];

  const expectNoKeepSlivers = (segments: Segment[]): void => {
    for (const seg of segments) {
      if (seg.kind === "keep") expect(seg.srcOut - seg.srcIn).toBeGreaterThan(0.002);
    }
  };

  it("a rounded user cut leaves no sub-frame keep sliver (the ADK repro)", () => {
    const out = subtractRangesFromCutlist(cutlist, [{ start: 3.97, end: 6.659 }]);
    expectNoKeepSlivers(out);
    // Still a full partition — TimeMap accepts it, nothing lost.
    expect(out[0]!.srcIn).toBe(0);
    expect(out[out.length - 1]!.srcOut).toBe(94.58);
    for (let i = 1; i < out.length; i++) expect(out[i]!.srcIn).toBe(out[i - 1]!.srcOut);
    expect(() => new TimeMap(out)).not.toThrow();
    // The sliver's material is REMOVED (it joined the user cut), not kept.
    const holder = out.find((s) => s.srcIn <= 6.6591 && 6.6591 < s.srcOut);
    expect(holder?.kind).toBe("remove");
  });

  it("a sliver at the START of a keep segment is absorbed too", () => {
    // Cut begins a hair after a keep boundary: [4.8845..6.659125] leaves
    // a 62µs head sliver at 4.884438.
    const out = subtractRangesFromCutlist(cutlist, [{ start: 4.8845, end: 6.659125 }]);
    expectNoKeepSlivers(out);
    expect(() => new TimeMap(out)).not.toThrow();
  });

  it("a legitimate short keep well above the epsilon survives", () => {
    const out = subtractRangesFromCutlist(cutlist, [{ start: 4.884438, end: 6.5 }]);
    expect(out).toContainEqual({ srcIn: 6.5, srcOut: 6.659125, kind: "keep" });
  });
});
