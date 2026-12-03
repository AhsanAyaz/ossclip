/**
 * Caption words whose times are crammed — several words stamped inside a few
 * hundredths of a second — spread back over the speech they belong to.
 *
 * Third recording run through the reel path, 2026-12-03 (a 47 s take): the
 * opening sentence, "Did you know you can tell Claude how many subagents to
 * use when you're giving it some prompt?", is 18 words over 4.0 s of speech.
 * The transcript stamped the last ten of them inside 0.4 s; the cut's own
 * decode — the second listen every other caption time comes from — did the
 * same, and put the first eight inside 1.3 s for good measure. The captions
 * raced ahead of the voice, sat on "how" for 1.5 s, then showed three lines
 * for 0.09–0.15 s each. Both listens are whisper; where its word clock slips
 * it slips in both.
 *
 * What is still known there is which words are said and, from the measured
 * silences, where the stretch of speech they are in begins and ends. So a
 * stretch that contains an impossible burst is re-timed whole: from the other
 * listen where that one timed the same words sanely (`SpreadWord.alt`), and
 * otherwise by laying the words across the stretch in proportion to their
 * length. The second is a guess, and a good one: a speaker's pace inside one
 * breath is near enough even that a three-word caption line lands within a
 * syllable or two of its words. A stretch with no impossible burst is left
 * exactly as it was.
 *
 * Pure: times in, times out.
 */
import type { Span } from "./schema";
import type { TimeMap } from "./timemap";

/** This many word starts… */
const BURST_WORDS = 4;
/**
 * …inside this many seconds is not speech: thirteen words a second, twice the
 * fastest burst a person manages. Real fast delivery ("do you know it") keeps
 * four starts about half a second apart.
 */
const BURST_WINDOW_SEC = 0.3;

/**
 * A silence's end this close to a stretch's first word is where the stretch
 * really starts: the first word after a pause is the one stamp whisper tends
 * to get right, so anything further off is left to the stamp.
 */
const START_SNAP_SEC = 0.5;

/** Under this much audio per word the words cannot have been said here at all. */
const MIN_SEC_PER_WORD = 0.1;

/** A word's share of its stretch: its letters, a short word still taking a beat. */
function weightOf(text: string): number {
  return Math.max(2, text.replace(/[^\p{L}\p{N}]/gu, "").length);
}

export interface SpreadWord {
  text: string;
  /** Source clock. */
  start: number;
  end: number;
  /**
   * The same word's time by the OTHER listen, when it has one in kept audio.
   * A crammed stretch whose words all have one, and whose other times hold no
   * burst, takes those instead of being laid out by length: on the ATS take
   * the cut's decode put "submitting resumes is completely wrong." inside
   * 0.18 s while the transcript had timed all five words properly.
   */
  alt?: { start: number; end: number };
}

/** Whether `starts` hold `BURST_WORDS` word starts inside `BURST_WINDOW_SEC`. */
function hasBurst(starts: readonly number[]): boolean {
  for (let k = 0; k + BURST_WORDS - 1 < starts.length; k++) {
    if (starts[k + BURST_WORDS - 1]! - starts[k]! < BURST_WINDOW_SEC) return true;
  }
  return false;
}

/** Under this much room per word an out-of-order group is left as it is. */
const MIN_SEC_PER_WORD_REORDER = 0.05;

/**
 * `words` (caption order, source clock) with every crammed stretch re-laid,
 * and how many words moved. A stretch is the run of consecutive words inside
 * one kept span with no measured silence between them.
 *
 * A stretch without a burst can still be out of ORDER: a later word timed
 * before an earlier one. Blender take, 2026-12-03 — the cut's decode dropped
 * the first two words of the cut, "The people", and timed the third, "on",
 * where the first is said; the two unheard words kept their own stamps, so
 * the first caption line ran "The people on" for 0.1 s with "on" ahead of
 * both. There only the words caught in the tangle are re-laid, between the
 * well-timed words on either side of them; the rest of the stretch keeps the
 * times it has.
 */
export function spreadCrammedWords(
  words: readonly SpreadWord[],
  map: TimeMap,
  silences: readonly Span[],
): { words: SpreadWord[]; moved: number } {
  const out = words.map((w) => ({ ...w }));
  const sorted = [...silences].sort((a, b) => a.start - b.start);
  const mid = (s: Span): number => (s.start + s.end) / 2;
  const silenceBetween = (a: number, b: number): boolean => sorted.some((s) => mid(s) > a && mid(s) < b);
  let moved = 0;
  /** Lay `out[lo..hi]` across `[a0, a1]` by word length. */
  const lay = (lo: number, hi: number, a0: number, a1: number): void => {
    let total = 0;
    for (let k = lo; k <= hi; k++) total += weightOf(out[k]!.text);
    let done = 0;
    for (let k = lo; k <= hi; k++) {
      const start = a0 + ((a1 - a0) * done) / total;
      done += weightOf(out[k]!.text);
      const end = a0 + ((a1 - a0) * done) / total;
      if (Math.abs(start - out[k]!.start) > 1e-6 || Math.abs(end - out[k]!.end) > 1e-6) moved++;
      out[k] = { ...out[k]!, start, end };
    }
  };
  let from = 0;
  while (from < out.length) {
    const span = map.spanOf(out[from]!.start);
    let to = from;
    while (
      to + 1 < out.length &&
      span !== null &&
      map.spanOf(out[to + 1]!.start) === span &&
      !silenceBetween(out[to]!.start, out[to + 1]!.start)
    ) {
      to++;
    }
    if (span === null) {
      from = to + 1;
      continue;
    }
    const n = to - from + 1;
    const stretch = out.slice(from, to + 1);
    const starts = stretch.map((w) => w.start);
    const first = Math.min(...starts);
    const last = Math.max(...starts);
    // Where the stretch starts: the end of the pause before it when that is
    // close, else the first word's own stamp.
    const before = sorted.filter((s) => mid(s) <= first || (s.start <= first && s.end >= first)).pop();
    let a0 = before !== undefined && Math.abs(before.end - first) <= START_SNAP_SEC ? before.end : first;
    a0 = Math.min(Math.max(a0, span.srcIn), span.srcOut);
    // Where it ends: the next pause, or the end of the kept piece.
    const after = sorted.find((s) => mid(s) > last);
    const a1 = Math.min(after !== undefined ? Math.max(after.start, last) : span.srcOut, span.srcOut);

    // Out of order is settled first and on its own: a tangle's times bunch
    // together and would read as a burst, and laying the whole stretch out
    // by length would throw away the well-timed words after it.
    const ordered = starts.every((t, k) => k === 0 || t >= starts[k - 1]! - 1e-9);
    if (ordered && hasBurst(starts)) {
      // The other listen's times, if it has the whole stretch, in order, in
      // this same kept piece, and without a burst of its own.
      const alts = stretch.map((w) => w.alt);
      const altsUsable =
        alts.every((a) => a !== undefined && map.spanOf(a.start) === span) &&
        alts.every((a, k) => k === 0 || a!.start >= alts[k - 1]!.start) &&
        !hasBurst(alts.map((a) => a!.start));
      if (altsUsable) {
        for (let k = from; k <= to; k++) {
          const a = out[k]!.alt!;
          if (Math.abs(a.start - out[k]!.start) > 1e-6 || Math.abs(a.end - out[k]!.end) > 1e-6) moved++;
          out[k] = { ...out[k]!, start: a.start, end: a.end };
        }
      } else if (a1 - a0 >= n * MIN_SEC_PER_WORD) {
        lay(from, to, a0, a1);
      }
    } else if (!ordered) {
      // Each tangle — a word timed before the one ahead of it, and
      // every word that sits between the two times — is laid between its
      // well-timed neighbours.
      let k = from + 1;
      while (k <= to) {
        if (out[k]!.start >= out[k - 1]!.start - 1e-9) {
          k++;
          continue;
        }
        const ahead = out[k - 1]!.start;
        let r1 = k;
        while (r1 + 1 <= to && out[r1 + 1]!.start < ahead) r1++;
        let earliest = Infinity;
        for (let m = k; m <= r1; m++) earliest = Math.min(earliest, out[m]!.start);
        let r0 = k - 1;
        while (r0 - 1 >= from && out[r0 - 1]!.start > earliest) r0--;
        const lo = r0 > from ? Math.max(out[r0 - 1]!.end, out[r0 - 1]!.start) : a0;
        const hi = r1 < to ? out[r1 + 1]!.start : a1;
        if (hi - lo >= (r1 - r0 + 1) * MIN_SEC_PER_WORD_REORDER) lay(r0, r1, lo, hi);
        k = r1 + 1;
      }
    }
    from = to + 1;
  }
  return { words: out, moved };
}
