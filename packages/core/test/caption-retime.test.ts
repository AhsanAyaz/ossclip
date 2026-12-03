import { describe, expect, it } from "vitest";
import {
  CAPTION_TIMES_VERSION,
  MAX_ADDED_RUN,
  coverageIsExact,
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

  it("takes a decode stamp sitting on the 10 ms grid just outside a span's start", () => {
    // retimePlan floors span starts to 10 ms, so a decode word filed at the
    // start of a piece (remapWords, straddle: majority) can sit up to 10 ms
    // before the span the map knows. It is in the cut; it must not read as
    // removed (ATS take: 14 words fell back to their stamps, 2 were lost).
    const fine = new TimeMap([keep(0, 4), cut(4, 6.006), keep(6.006, 10)]);
    const words = [w("year.", 3.2, 3.9), w("Now", 6.1, 6.3), w("the", 6.3, 6.5)];
    const r = retimeWords(words, fine, [w("year", 3.2, 3.9), w("now", 6.0, 6.15), w("the", 6.2, 6.4)]);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 6.006, end: 6.15 });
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

describe("retimeWords with the cutlist (which words the cut really leaves audible)", () => {
  const userCut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "user" });

  it("restores a word whisper stamped inside a removed silence when the cut's decode hears it", () => {
    // ATS take, 2026-12-03: "For" collapsed to 6.35–6.37, inside the silence
    // removed at 6.30–10.25; it is spoken at 10.3, with "those of you".
    const segs = [keep(0, 6.3), cut(6.3, 10.25), keep(10.25, 20)];
    const words = [w("wrong.", 5.9, 6.35), w("For", 6.35, 6.37), w("those", 10.37, 10.6)];
    const heard = [w("wrong", 5.9, 6.2), w("for", 10.27, 10.36), w("those", 10.37, 10.6)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 10.27, end: 10.36 });
    expect(r.restored).toBe(1);
    expect(r.hidden).toEqual([]);
    const lines = buildCaptionLines({ language: "en", words }, new TimeMap(segs), {
      displayTimes: displayTimesOf(r.times),
      hiddenWords: new Set(r.hidden),
    });
    expect(lines.flatMap((l) => l.words).map((x) => x.text)).toEqual(["wrong.", "For", "those"]);
  });

  it("hides a word that only pokes out of a user cut when the decode does not hear it", () => {
    // Same take: the retake's "true." is stamped 55.30–55.60 and the hand cut
    // ends at 55.52, so 0.08 s of its stamp is kept — and "true. true." shipped.
    const segs = [keep(0, 28.55), userCut(28.55, 55.52), keep(55.52, 60)];
    const words = [w("really", 27.6, 27.98), w("true.", 27.98, 28.44), w("true.", 55.3, 55.6), w("And", 55.6, 55.8)];
    const heard = [w("really", 27.6, 27.95), w("true", 28.0, 28.4), w("and", 55.6, 55.8)];
    const tm = new TimeMap(segs);
    const r = retimeWords(words, tm, heard, segs);
    expect(r.hidden).toEqual([2]);
    const lines = buildCaptionLines({ language: "en", words }, tm, {
      displayTimes: displayTimesOf(r.times),
      hiddenWords: new Set(r.hidden),
    });
    expect(lines.flatMap((l) => l.words).map((x) => x.text)).toEqual(["really", "true.", "And"]);
  });

  it("keeps a word next to a user cut when the decode hears it in kept audio", () => {
    // "page." stamped 179.22–179.52, wholly inside a hand trim; it is spoken
    // at 178.6, before the trim.
    const segs = [keep(170, 178.88), userCut(178.88, 179.6), keep(179.6, 190)];
    const words = [w("single", 178.39, 178.6), w("page.", 179.22, 179.52), w("But", 185.68, 185.9)];
    const heard = [w("single", 178.3, 178.5), w("page", 178.5, 178.8), w("but", 185.68, 185.9)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(displayTimesOf(r.times).get(1)).toEqual({ start: 178.5, end: 178.8 });
    expect(r.restored).toBe(1);
  });

  it("never restores a word from deep inside a user cut", () => {
    // A retake's own "page" must not claim a decode word just because the
    // transcript mis-heard the kept one.
    const segs = [keep(0, 10), userCut(10, 30), keep(30, 40)];
    const words = [w("one", 9, 9.4), w("paid", 9.4, 9.8), w("page", 20, 20.4), w("but", 30.2, 30.5)];
    const heard = [w("one", 9, 9.4), w("page", 9.4, 9.8), w("but", 30.2, 30.5)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(displayTimesOf(r.times).has(2)).toBe(false);
    expect(r.restored).toBe(0);
  });

  it("still shows a word clipped by a silence cut when the decode misses it", () => {
    // A silence removal holds no speech, so a word straddling its edge is
    // audible in the kept part whatever the decode made of it.
    const segs = [keep(0, 5.3), cut(5.3, 8), keep(8, 12)];
    const words = [w("so", 1, 1.4), w("long", 5.0, 6.0), w("next", 8.2, 8.6)];
    const r = retimeWords(words, new TimeMap(segs), [w("so", 1, 1.4), w("next", 8.2, 8.6)], segs);
    expect(r.hidden).toEqual([]);
  });

  it("keeps a word a hand trim only nicks, whatever the decode calls it", () => {
    // "slopes" 249.98–250.61 with a 0.17 s pause trim inside its stamp: 73 %
    // of it is kept, and the decode spelling it "slops" must not hide it.
    const segs = [keep(240, 250.286), userCut(250.286, 250.457), keep(250.457, 260)];
    const words = [w("AI", 249.73, 249.98), w("slopes", 249.98, 250.61), w("fail", 250.61, 251.17)];
    const heard = [w("AI", 249.96, 250.15), w("slops", 250.15, 250.63), w("fail", 250.63, 251.02)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(r.hidden).toEqual([]);
    expect(r.unsettled).toBe(0);
  });

  it("counts the doubtful words the decode could not settle", () => {
    const segs = [keep(0, 28.55), userCut(28.55, 55.52), keep(55.52, 60)];
    const words = [w("really", 27.6, 27.98), w("true.", 27.98, 28.44), w("true.", 55.3, 55.6), w("And", 55.6, 55.8)];
    const heard = [w("really", 27.6, 27.95), w("true", 28.0, 28.4), w("and", 55.6, 55.8)];
    expect(retimeWords(words, new TimeMap(segs), heard, segs).unsettled).toBe(1);
  });

  it("without the cutlist behaves exactly as before", () => {
    const r = retimeWords(transcript, map, decoded);
    expect(r.hidden).toEqual([]);
    expect(r.restored).toBe(0);
  });
});

describe("retimeWords: where the two listens disagree (unheard / uncaptioned)", () => {
  const userCut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "user" });

  it("lists a captioned word the decode has no match for, and decode words nobody claimed", () => {
    // ATS take near 1:25: the cut's decode heard "Generic" before "AI" and
    // spelt "slopes" as "slops".
    const words = [w("AI", 249.73, 249.98), w("slopes", 249.98, 250.61), w("fail", 250.61, 251.17)];
    const heard = [w("Generic", 249.4, 249.7), w("AI", 249.96, 250.15), w("slops", 250.15, 250.63), w("fail", 250.63, 251.02)];
    const tm = new TimeMap([keep(240, 260)]);
    for (const removals of [undefined, [keep(240, 260)]]) {
      const r = retimeWords(words, tm, heard, removals);
      expect(r.unheard).toEqual([1]);
      expect(r.uncaptioned.map((x) => x.text)).toEqual(["Generic", "slops"]);
      expect(r.uncaptioned[0]).toEqual({ text: "Generic", start: 249.4, end: 249.7 });
    }
  });

  it("is empty when the two listens agree, with or without the cutlist", () => {
    expect(retimeWords(transcript, map, decoded).unheard).toEqual([]);
    expect(retimeWords(transcript, map, decoded).uncaptioned).toEqual([]);
    const segs = [keep(0, 4), cut(4, 6), keep(6, 10)];
    const r = retimeWords(transcript, map, decoded, segs);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([]);
  });

  it("does not list a decode word in removed material, nor a word the cut threw away", () => {
    // The decode (of an earlier, larger cut) still holds "um" at 4.5, now
    // removed; the transcript's own "um" there is not captioned either.
    const words = [...transcript.slice(0, 5), w("um", 4.5, 4.8), ...transcript.slice(5)];
    const heard = [...decoded.slice(0, 5), w("um", 4.5, 4.8), ...decoded.slice(5)];
    const r = retimeWords(words, map, heard);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([]);
  });

  it("a restored word is heard, and its decode word is claimed", () => {
    const segs = [keep(0, 6.3), cut(6.3, 10.25), keep(10.25, 20)];
    const words = [w("wrong.", 5.9, 6.35), w("For", 6.35, 6.37), w("those", 10.37, 10.6)];
    const heard = [w("wrong", 5.9, 6.2), w("for", 10.27, 10.36), w("those", 10.37, 10.6)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(r.restored).toBe(1);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([]);
  });

  it("a doubtful word left hidden is not listed as unheard (it is not captioned)", () => {
    const segs = [keep(0, 28.55), userCut(28.55, 55.52), keep(55.52, 60)];
    const words = [w("really", 27.6, 27.98), w("true.", 27.98, 28.44), w("true.", 55.3, 55.6), w("And", 55.6, 55.8)];
    const heard = [w("really", 27.6, 27.95), w("true", 28.0, 28.4), w("and", 55.6, 55.8)];
    const r = retimeWords(words, new TimeMap(segs), heard, segs);
    expect(r.hidden).toEqual([2]);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([]);
  });

  it("lists every decode word as uncaptioned when the cut keeps no transcript word", () => {
    const r = retimeWords([w("gone", 4.5, 4.8)], map, [w("hello", 1, 1.4)]);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([w("hello", 1, 1.4)]);
  });
});

describe("retimeWords: a phrase the transcript doubles across a cut", () => {
  const userCut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "user" });
  // ATS take with the new intro: the discarded attempt's "And similarly," was
  // stamped BEFORE the long silence, on audio the cut keeps; the rest of the
  // attempt is in the user cut. The cut plays "And similarly," once.
  const segs = [keep(140, 143.69), cut(143.69, 156.19), userCut(156.19, 162.76), keep(162.76, 170)];
  const tm = new TimeMap(segs);
  const words = [
    w("matching.", 142.89, 143.51),
    w("And", 143.51, 143.68),
    w("similarly,", 143.68, 143.69),
    w("when", 156.72, 156.92),
    w("you", 156.92, 157.07),
    w("put", 157.07, 157.24),
    w("blooper.", 160.7, 161.2),
    w("And", 164.04, 164.58),
    w("similarly,", 164.58, 164.62),
    w("when", 164.62, 164.64),
    w("you", 164.64, 164.66),
    w("have", 164.66, 164.68),
  ];
  const heard = [
    w("matching.", 143.15, 143.69),
    w("And", 162.76, 162.91),
    w("similarly,", 162.91, 163.47),
    w("when", 163.47, 163.67),
    w("you", 163.67, 163.81),
    w("have", 163.81, 164.01),
  ];

  it("hides the copy the cut's decode did not hear", () => {
    const r = retimeWords(words, tm, heard, segs);
    // One "And similarly," is captioned, whichever copy the alignment kept.
    const shownText = words.filter((x, i) => tm.mapWord(x) !== null && !r.hidden.includes(i)).map((x) => x.text);
    expect(shownText).toEqual(["matching.", "And", "similarly,", "when", "you", "have"]);
    expect(r.unheard).toEqual([]);
    expect(r.uncaptioned).toEqual([]);
  });

  it("ships one copy through buildCaptionLines", () => {
    const r = retimeWords(words, tm, heard, segs);
    const lines = buildCaptionLines({ language: "en", words }, tm, {
      displayTimes: displayTimesOf(r.times),
      hiddenWords: new Set(r.hidden),
    });
    expect(lines.flatMap((l) => l.words.map((x) => x.text)).join(" ")).toBe("matching. And similarly, when you have");
  });

  it("leaves a repeat said in one breath alone: no cut between the copies", () => {
    const one = [keep(0, 10)];
    const said = [w("very,", 1, 1.3), w("very", 1.3, 1.6), w("good", 1.6, 2)];
    const r = retimeWords(said, new TimeMap(one), [w("very", 1.3, 1.6), w("good", 1.6, 2)], one);
    expect(r.hidden).toEqual([]);
    // Still captioned, and still a spot to listen at.
    expect(r.unheard).toHaveLength(1);
  });

  it("does not hide an unheard word that only resembles nothing across the cut", () => {
    const r = retimeWords(
      [w("fine.", 142.9, 143.5), w("Right", 143.5, 143.68), w("so", 164.0, 164.3), w("then", 164.3, 164.6)],
      tm,
      [w("fine.", 142.9, 143.5), w("so", 164.0, 164.3), w("then", 164.3, 164.6)],
      segs,
    );
    expect(r.hidden).toEqual([]);
    expect(r.unheard).toEqual([1]);
  });
});

describe("retimeWords: words only the cut's decode heard (added)", () => {
  const segs = [keep(0, 400)];
  const tm = new TimeMap(segs);

  it("adds the word the transcript lost after a pause, between two agreed words", () => {
    // "…get your resumes fixed. [pause] Comment hired in the…" — the reel's
    // own keyword, missing from the transcript.
    const words = [w("resumes", 370.82, 371.28), w("fixed.", 371.28, 371.78), w("hired", 374.97, 375.28), w("in", 375.28, 375.42)];
    const heard = [
      w("resumes", 370.95, 371.44),
      w("fixed.", 371.44, 371.92),
      w("Comment", 374.89, 375.24),
      w("hired", 375.36, 375.54),
      w("in", 375.54, 375.66),
    ];
    const r = retimeWords(words, tm, heard, segs);
    expect(r.added).toEqual([{ after: 1, text: "Comment", start: 374.89, end: 375.24 }]);
    expect(r.uncaptioned).toEqual([]);
    const lines = buildCaptionLines({ language: "en", words }, tm, {
      displayTimes: displayTimesOf(r.times),
      addedWords: r.added,
    });
    const shown = lines.flatMap((l) => l.words);
    expect(shown.map((x) => x.text)).toEqual(["resumes", "fixed.", "Comment", "hired", "in"]);
    const comment = shown[2]!;
    expect(comment.start).toBeCloseTo(374.89, 6);
    expect(comment.srcStart).toBe(374.89);
  });

  it("does not add where the transcript has its own word: that is a second opinion", () => {
    const words = [w("AI", 249.73, 249.98), w("slopes", 249.98, 250.61), w("fail", 250.61, 251.17)];
    const heard = [w("AI", 249.96, 250.15), w("slops", 250.15, 250.63), w("fail", 250.63, 251.02)];
    const r = retimeWords(words, tm, heard, segs);
    expect(r.added).toEqual([]);
    expect(r.uncaptioned.map((x) => x.text)).toEqual(["slops"]);
  });

  it("needs an agreed word on both sides", () => {
    const words = [w("AI", 249.73, 249.98), w("fail", 250.61, 251.17)];
    const before = retimeWords(words, tm, [w("Generic", 249.4, 249.7), w("AI", 249.96, 250.15), w("fail", 250.63, 251.02)], segs);
    expect(before.added).toEqual([]);
    const after = retimeWords(words, tm, [w("AI", 249.96, 250.15), w("fail", 250.63, 251.02), w("badly", 251.1, 251.4)], segs);
    expect(after.added).toEqual([]);
  });

  it("leaves a run longer than the cap for the cut check", () => {
    const words = [w("one", 1, 1.2), w("two", 9, 9.2)];
    const extra = Array.from({ length: MAX_ADDED_RUN + 1 }, (_, k) => w(`x${k}`, 2 + k, 2.5 + k));
    const r = retimeWords(words, tm, [w("one", 1, 1.2), ...extra, w("two", 9, 9.2)], segs);
    expect(r.added).toEqual([]);
    expect(r.uncaptioned).toHaveLength(MAX_ADDED_RUN + 1);
  });

  it("does not add a decode that echoes its neighbour", () => {
    const words = [w("you", 1, 1.2), w("know", 1.2, 1.5), w("that", 2.5, 2.8)];
    const heard = [w("you", 1, 1.2), w("know", 1.2, 1.5), w("you", 1.6, 1.8), w("know", 1.8, 2.1), w("that", 2.5, 2.8)];
    expect(retimeWords(words, tm, heard, segs).added).toEqual([]);
  });

  it("does not add a word the decode timed in removed audio", () => {
    const cutSegs = [keep(0, 4), cut(4, 6), keep(6, 10)];
    const words = [w("one", 3, 3.4), w("two", 6.5, 6.9)];
    const r = retimeWords(words, new TimeMap(cutSegs), [w("one", 3, 3.4), w("uh", 4.5, 4.9), w("two", 6.5, 6.9)], cutSegs);
    expect(r.added).toEqual([]);
  });

  it("never adds a word the caller rules out — the blooper marker", () => {
    // The cut left a spoken "blooper" in; the decode hears it between two
    // agreed words. A caption for it would dress the mistake up.
    const words = [w("resume.", 215.5, 215.93), w("And", 229.08, 229.24), w("the", 229.24, 229.32)];
    const heard = [w("resume", 215.5, 215.93), w("blooper", 227.71, 228.08), w("and", 228.62, 228.67), w("the", 228.67, 228.88)];
    const open = retimeWords(words, tm, heard, segs);
    expect(open.added.map((a) => a.text)).toEqual(["blooper"]);
    const ruled = retimeWords(words, tm, heard, segs, { neverAdd: (text) => text === "blooper" });
    expect(ruled.added).toEqual([]);
    // Still reported: the cut check is where it gets named.
    expect(ruled.uncaptioned.map((x) => x.text)).toEqual(["blooper"]);
  });

  it("adds nothing without the cutlist", () => {
    const words = [w("fixed.", 371.28, 371.78), w("hired", 374.97, 375.28)];
    const heard = [w("fixed.", 371.44, 371.92), w("Comment", 374.89, 375.24), w("hired", 375.36, 375.54)];
    const r = retimeWords(words, tm, heard);
    expect(r.added).toEqual([]);
    expect(r.uncaptioned.map((x) => x.text)).toEqual(["Comment"]);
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

  it("tells a decode of exactly this cut from one of an earlier, larger cut", () => {
    const file: CaptionTimesFile = {
      version: CAPTION_TIMES_VERSION,
      model: "small.en",
      coverage: [{ srcIn: 0, srcOut: 4 }, { srcIn: 6, srcOut: 10 }],
      decoded: [],
    };
    expect(coverageIsExact(file, map)).toBe(true);
    // The same decode after a trim: still usable, no longer exact.
    const trimmed = new TimeMap([keep(0, 3), cut(3, 6), keep(6, 10)]);
    expect(coverageSatisfies(file, trimmed, "small.en")).toBe(true);
    expect(coverageIsExact(file, trimmed)).toBe(false);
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
