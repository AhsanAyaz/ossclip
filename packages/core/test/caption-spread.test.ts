import { describe, expect, it } from "vitest";
import { spreadCrammedWords, type SpreadWord } from "../src/caption-spread";
import { retimeWords } from "../src/caption-retime";
import { TimeMap } from "../src/timemap";
import type { Segment, Word } from "../src/schema";

const keep = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "keep" });
const cut = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "silence" });
const w = (text: string, start: number, end: number): Word => ({ text, start, end });

describe("spreadCrammedWords", () => {
  // One kept piece 0..10; speech 1.0–5.0, a pause, speech from 5.5.
  const map = new TimeMap([keep(0, 10)]);
  const silences = [{ start: 0, end: 1.0 }, { start: 5.0, end: 5.5 }];

  /** The 47 s take's shape: the first words slow, the rest inside 0.2 s. */
  const crammed: SpreadWord[] = [
    w("Did", 1.0, 1.3),
    w("you", 1.3, 1.9),
    w("know", 1.9, 4.6),
    w("how", 4.6, 4.62),
    w("many", 4.62, 4.64),
    w("agents", 4.64, 4.69),
    w("to", 4.69, 4.7),
    w("use?", 4.7, 4.75),
    w("By", 5.5, 5.7),
    w("default", 5.7, 6.2),
  ];

  it("lays a stretch that holds an impossible burst across its speech, by word length", () => {
    const { words, moved } = spreadCrammedWords(crammed, map, silences);
    const stretch = words.slice(0, 8);
    // From the end of the pause before it to the start of the pause after it.
    expect(stretch[0]!.start).toBeCloseTo(1.0, 6);
    expect(stretch[7]!.end).toBeCloseTo(5.0, 6);
    // Contiguous and in order.
    for (let k = 1; k < stretch.length; k++) expect(stretch[k]!.start).toBeCloseTo(stretch[k - 1]!.end, 6);
    // Longer words get more of it: "agents" (6 letters) twice "Did" (3).
    const len = (k: number): number => stretch[k]!.end - stretch[k]!.start;
    expect(len(5)).toBeCloseTo(len(0) * 2, 6);
    // No line of it flashes by any more.
    for (let k = 0; k < stretch.length; k++) expect(len(k)).toBeGreaterThan(0.25);
    expect(moved).toBe(8);
  });

  it("leaves the stretch after the pause exactly as it was", () => {
    const { words } = spreadCrammedWords(crammed, map, silences);
    expect(words.slice(8)).toEqual(crammed.slice(8));
  });

  it("leaves fast but possible speech alone", () => {
    // Four starts 0.15 s apart: quick, and real.
    const quick = [w("do", 1.0, 1.15), w("you", 1.15, 1.3), w("know", 1.3, 1.45), w("it", 1.45, 1.6), w("now", 1.6, 2)];
    expect(spreadCrammedWords(quick, map, silences)).toEqual({ words: quick, moved: 0 });
  });

  it("takes the other listen's times when those are sane", () => {
    const withAlt: SpreadWord[] = [
      { ...w("when", 3.99, 5.8), alt: { start: 3.97, end: 4.18 } },
      { ...w("submitting", 5.8, 5.83), alt: { start: 4.18, end: 4.69 } },
      { ...w("resumes", 5.83, 5.88), alt: { start: 4.69, end: 5.1 } },
      { ...w("is", 5.88, 5.93), alt: { start: 5.1, end: 5.42 } },
      { ...w("wrong.", 5.93, 5.98), alt: { start: 5.42, end: 5.87 } },
    ];
    const { words, moved } = spreadCrammedWords(withAlt, new TimeMap([keep(0, 10)]), []);
    expect(words.map((x) => [x.start, x.end])).toEqual(withAlt.map((x) => [x.alt!.start, x.alt!.end]));
    expect(moved).toBe(5);
  });

  it("lays the words out when the other listen is crammed too, or misses a word", () => {
    const bothBad: SpreadWord[] = crammed.slice(0, 8).map((x) => ({ ...x, alt: { start: x.start, end: x.end } }));
    const laid = spreadCrammedWords(bothBad, map, silences).words;
    expect(laid[7]!.end).toBeCloseTo(5.0, 6);
    const oneMissing: SpreadWord[] = crammed.slice(0, 8).map((x, k) => (k === 2 ? x : { ...x, alt: { start: 1 + k * 0.5, end: 1.5 + k * 0.5 } }));
    expect(spreadCrammedWords(oneMissing, map, silences).words[7]!.end).toBeCloseTo(5.0, 6);
  });

  it("never lays words across a cut: each kept piece is its own stretch", () => {
    // 4.0–6.0 removed. The burst is in the second piece only.
    const cutMap = new TimeMap([keep(0, 4), cut(4, 6), keep(6, 10)]);
    const words: SpreadWord[] = [
      w("fine", 3.0, 3.4),
      w("here", 3.4, 3.9),
      w("then", 6.0, 6.02),
      w("all", 6.02, 6.04),
      w("at", 6.04, 6.06),
      w("once", 6.06, 6.08),
    ];
    const out = spreadCrammedWords(words, cutMap, []).words;
    expect(out.slice(0, 2)).toEqual(words.slice(0, 2));
    expect(out[2]!.start).toBeCloseTo(6.0, 6);
    expect(out[5]!.end).toBeCloseTo(10, 6);
  });

  it("untangles words timed out of order, and only those", () => {
    // The cut starts at 8.04. The decode missed "The people" (they keep their
    // own stamps) and timed "on" where "The" is said.
    const cutMap = new TimeMap([cut(0, 8.04), keep(8.04, 12)]);
    const words: SpreadWord[] = [
      w("The", 8.08, 8.29),
      w("people", 8.29, 8.72),
      w("on", 8.07, 8.18),
      w("the", 8.18, 8.39),
      w("internet", 8.39, 9.04),
      w("are", 9.04, 9.21),
    ];
    const { words: laid, moved } = spreadCrammedWords(words, cutMap, [{ start: 5.11, end: 7.73 }]);
    // The four tangled words, in order, from the start of the piece to "internet".
    expect(laid[0]!.start).toBeCloseTo(8.04, 6);
    for (let k = 1; k < 4; k++) expect(laid[k]!.start).toBeCloseTo(laid[k - 1]!.end, 6);
    expect(laid[3]!.end).toBeCloseTo(8.39, 6);
    // The well-timed words after them are not touched.
    expect(laid.slice(4)).toEqual(words.slice(4));
    expect(moved).toBe(4);
  });

  it("does not pretend when there is no audio to lay the words on", () => {
    // Eight words stamped into a 0.3 s kept scrap: they were not said here.
    const scrap = new TimeMap([keep(0, 0.3)]);
    const words = Array.from({ length: 8 }, (_, k) => w(`w${k}`, k * 0.01, k * 0.01 + 0.01));
    expect(spreadCrammedWords(words, scrap, [])).toEqual({ words, moved: 0 });
  });
});

describe("retimeWords with silences", () => {
  it("spreads a burst both listens agree on, and reports how many words moved", () => {
    const segs = [keep(0, 10)];
    const tm = new TimeMap(segs);
    const silences = [{ start: 0, end: 1.0 }, { start: 5.0, end: 5.5 }];
    const words = [
      w("Did", 1.0, 1.3),
      w("you", 1.3, 1.9),
      w("know", 1.9, 4.6),
      w("how", 4.6, 4.62),
      w("many", 4.62, 4.64),
      w("agents", 4.64, 4.69),
      w("to", 4.69, 4.7),
      w("use?", 4.7, 4.75),
    ];
    const plain = retimeWords(words, tm, words, segs);
    expect(plain.spread).toBe(0);
    const r = retimeWords(words, tm, words, segs, { silences });
    expect(r.spread).toBe(8);
    const use = r.times.find((t) => t.i === 7)!;
    expect(use.end).toBeCloseTo(5.0, 6);
    expect(use.end - use.start).toBeGreaterThan(0.25);
  });
});
