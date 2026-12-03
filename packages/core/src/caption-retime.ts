/**
 * Post-cut caption retiming — the pure half (AMA reel, 2026-11-30).
 *
 * Whisper's word stamps are unreliable on short takes: on a 9.4 s take it put
 * "your AI agent, you wipe-coded the entire" inside 0.04 s, and on another it
 * stretched six words to make room for a collapse later on. Captions froze
 * and then flashed a phrase, up to 2 s off the voice — 52 of 206 words more
 * than 0.5 s out. No whisper flag fixed it (`-sow`, `--dtw`, a silence-removed
 * decode of the take), and no local heuristic over the stamps did either.
 *
 * What did: decoding the CUT audio — every kept span back to back — and
 * matching that decode's words onto the transcript. On the cut, whisper hears
 * speech in its real context with the dead air already gone, and its stamps
 * matched the waveform everywhere it was checked.
 *
 * Three rules shape this module:
 *
 *  1. Times live on the SOURCE clock (decoded on the cut, then mapped back
 *     through the same plan). A later cut that only REMOVES material needs no
 *     new decode — every surviving word already has a source time and maps
 *     through the new cut like any caption does. Only material the pass never
 *     heard (a kept chip, a restored cut) forces a re-run: `coverageSatisfies`.
 *
 *  2. DISPLAY times only. A word keeps its transcript `start` as its identity
 *     (`srcStart`, the `w<ms>` key every caption override is filed under,
 *     §137), and transcript.json is never rewritten: the cleanup cutlist is
 *     computed from those stamps, so retiming them would move the user's cut
 *     out from under them on the next produce.
 *
 *  3. A new time must land in KEPT material — in removed material the word
 *     would drop out of the captions, so it falls back to the transcript's
 *     stamp. It may land in a different kept span than the transcript's
 *     stamp did: that stamp is what is being corrected (whisper put "memory"
 *     past a cut). Order cannot break — alignRestamp's LCS is monotone.
 */
import { spreadCrammedWords } from "./caption-spread";
import type { Segment, Span, Word } from "./schema";
import type { KeptSpan, TimeMap } from "./timemap";
import { alignPairs, alignRestamp, normalizeAlignToken } from "./restamp";
import { compressionPlan, type CompressionSegment } from "./transcribe/speech-windows";

/** 4: decode words across a join are filed where most of the word is (`remapWords`' `straddle`). */
export const CAPTION_TIMES_VERSION = 4;

/** One word's display time, source clock; `i` indexes `transcript.words`. */
export interface CaptionTime {
  i: number;
  start: number;
  end: number;
}

/**
 * `<workdir>/caption-times.json`: the RAW decode of the cut, on the source
 * clock — not the aligned result. Alignment is pure and instant, so it runs
 * fresh every produce against the current transcript and cut: a transcript
 * repair or a changed matching rule never reuses stale times, and only audio
 * the decode never heard costs another whisper run.
 */
export interface CaptionTimesFile {
  version: number;
  /** The whisper model that decoded the cut. */
  model: string;
  /** Source ranges the decode heard. */
  coverage: Array<{ srcIn: number; srcOut: number }>;
  /** The decode's words, remapped to source time (`remapWords`). */
  decoded: Word[];
}

/**
 * Past this ON SCREEN (output clock), a "correction" is a mismatch, not a
 * retime: the worst real drift measured was 2.05 s, and the LCS can still pair a common word ("you", "the")
 * with the wrong occurrence across a long gap.
 */
export const MAX_RETIME_SHIFT_SEC = 4;

/**
 * The cut audio's segments, on compressArgs' 10 ms grid. No padding: the
 * decode must hear exactly what the viewer hears, or it will time words the
 * render no longer plays.
 */
export function retimePlan(map: TimeMap, durationSec: number): CompressionSegment[] {
  return compressionPlan(
    map.spans.map((s) => ({ startSec: s.srcIn, endSec: s.srcOut })),
    durationSec,
    { padSec: 0 },
  );
}

/** Grid slack: retimePlan floors/ceils span edges to 10 ms. */
const COVER_EPS = 0.011;

/**
 * Whether a cached decode still answers for this cut: same model, and every
 * kept span inside what the decode heard. A cut that only removes material
 * passes; anything restored fails, and the decode re-runs.
 */
export function coverageSatisfies(file: CaptionTimesFile, map: TimeMap, model: string): boolean {
  if (file.version !== CAPTION_TIMES_VERSION || file.model !== model) return false;
  return map.spans.every((s) =>
    file.coverage.some((c) => c.srcIn <= s.srcIn + COVER_EPS && c.srcOut >= s.srcOut - COVER_EPS),
  );
}

/**
 * Whether the cached decode heard EXACTLY this cut, not a larger earlier one.
 * A reused decode times every surviving word correctly, but it cannot settle
 * a doubtful one (`retimeWords`): it stamped "of them." in a scrap of silence
 * a later trim removed, so the words read as cut away although the speaker
 * says them a moment earlier, in audio that is still there (ATS take). Only a
 * decode of the audio as it now is can answer "is this word still heard".
 */
export function coverageIsExact(file: CaptionTimesFile, map: TimeMap): boolean {
  return (
    file.coverage.length === map.spans.length &&
    map.spans.every((s, k) => {
      const c = file.coverage[k]!;
      return Math.abs(c.srcIn - s.srcIn) <= COVER_EPS && Math.abs(c.srcOut - s.srcOut) <= COVER_EPS;
    })
  );
}

export interface RetimeResult {
  times: CaptionTime[];
  /** Words that kept the transcript's stamp, for the produce report. */
  kept: number;
  /**
   * `transcript.words` indices that map into kept time by their stamp but that
   * the cut does not leave audible — `buildCaptionLines`' `hiddenWords`.
   * Always empty without the cutlist.
   */
  hidden: number[];
  /** Words the stamps alone would have dropped, shown at the decode's time. */
  restored: number;
  /** Words re-laid over their stretch of speech (caption-spread.ts); 0 without `silences`. */
  spread: number;
  /**
   * Doubtful words the decode had no word for. With a decode of exactly this
   * cut that is the answer (they are not heard); with a reused one it is a
   * reason to decode again (`coverageIsExact`).
   */
  unsettled: number;
  /**
   * Where the two listens disagree — "listen here" spots for the cut check
   * (cut-check.ts), not errors: neither listen is known to be right (ATS
   * take near 1:25: the transcript has "slopes", the cut's decode "slops").
   *
   * `unheard`: `transcript.words` indices that ARE captioned (sure words, and
   * restored ones — a restored word is heard by definition) that the decode
   * has no matching word for.
   */
  unheard: number[];
  /**
   * Decode words in kept audio (`placeStamp`) that no transcript word claimed
   * in either pass, source clock — speech the captions never show. One from
   * audio a later trim removed is not listed: the viewer does not hear it.
   * Words taken into the captions (`added`) are not listed either.
   */
  uncaptioned: Word[];
  /**
   * Words only the cut's decode heard that are captioned anyway
   * (`addedWordsOf`), source clock, each after `transcript.words[after]` —
   * `buildCaptionLines`' `addedWords`. Always empty without the cutlist.
   */
  added: AddedWord[];
  reports: string[];
}

/** A caption word that is not in the transcript, shown after word `after`. */
export interface AddedWord {
  after: number;
  text: string;
  start: number;
  end: number;
}

/**
 * The longest run of decode-only words that is taken into the captions. The
 * transcript losing a word or two after a pause is routine; a longer run
 * with no transcript counterpart is rarer than a decode that has started
 * inventing, and is left for the cut check to list.
 */
export const MAX_ADDED_RUN = 4;

/**
 * The decode words no transcript word claimed that the viewer still hears,
 * placed (`placeStamp`) so their times are in kept audio.
 */
function uncaptionedOf(map: TimeMap, decoded: readonly Word[], taken: ReadonlySet<number>): Word[] {
  const out: Word[] = [];
  for (let j = 0; j < decoded.length; j++) {
    if (taken.has(j)) continue;
    const d = decoded[j]!;
    const placed = placeStamp(map, d.start, d.end);
    if (placed === null) continue;
    out.push({ text: d.text, start: placed.start, end: placed.end });
  }
  return out;
}

/**
 * Removals that throw SPEECH away. A `silence`/`pause` removal holds no
 * audible speech by construction (analyze.ts' inverted rule), so a word
 * stamped inside one is mis-stamped and still audible in kept audio; a word
 * inside one of these is gone unless the cut's decode proves otherwise. A
 * removal with no reason is read as speech — the cautious side.
 */
const SILENT_REASONS: ReadonlySet<string> = new Set(["silence", "pause"]);

/**
 * How far (source seconds) from kept audio a word caught by a speech removal
 * may be stamped and still be a candidate for restoring. Whisper's stamps
 * drift at a cut edge by more than a word: on the ATS take "page." sat 0.34 s
 * and "of" 0.54 s past a hand trim, both spoken in kept audio. About three
 * words of speech; a word deeper in a retake than this is the retake's own.
 * The reach only nominates — the decode still has to hold an unclaimed word
 * of the same text, between the sure neighbours, near where it would land.
 */
export const DOUBT_REACH_SEC = 1;

/**
 * How far ON SCREEN a claimed decode word may sit from where the stamp would
 * land. Tighter than `MAX_RETIME_SHIFT_SEC`: this pass adds a word the stamps
 * say is not there, so a wrong pairing invents a caption rather than
 * mis-timing one.
 */
export const CLAIM_REACH_SEC = 1.5;

/**
 * Where a decode stamp shows, source clock, or null when its start is not in
 * kept audio. The end is clamped to the start's span, so a word never
 * straddles removed material. A start within the decode's 10 ms grid slack
 * BEFORE a span (`retimePlan` floors span starts; a word filed at the start
 * of a piece sits on that floor) is that span's start, not removed material.
 */
function placeStamp(map: TimeMap, start: number, end: number): { start: number; end: number; span: KeptSpan } | null {
  let at = start;
  if (map.toOutput(at) === null) {
    const next = map.spans.find((sp) => sp.srcIn > at);
    if (next === undefined || next.srcIn - at > COVER_EPS) return null;
    at = next.srcIn;
  }
  const span = map.spanOf(at);
  if (span === null) return null;
  return { start: at, end: Math.min(end, span.srcOut), span };
}

type Standing = "sure" | "doubtful" | "gone";

/**
 * Whether the cut leaves a word audible, as far as stamps and removal reasons
 * can say. `sure` words are captioned as before; `doubtful` ones are captioned
 * only if the cut's decode has an unclaimed word for them.
 */
function standingOf(word: Word, map: TimeMap, removals: readonly Segment[]): Standing {
  const mid = (word.start + word.end) / 2;
  const length = word.end - word.start;
  if (length <= 0) {
    if (map.toOutput(mid) !== null) return "sure";
  } else {
    // By how much of the stamp survives, not by its midpoint: a 0.17 s pause
    // trim inside a 0.63 s "slopes" puts the midpoint in the trim and leaves
    // 73 % of the word playing.
    let keptSec = 0;
    for (const sp of map.spans) keptSec += Math.max(0, Math.min(word.end, sp.srcOut) - Math.max(word.start, sp.srcIn));
    if (keptSec / length >= 0.5) return "sure";
  }
  const speech = removals.some(
    (s) =>
      s.kind === "remove" &&
      !SILENT_REASONS.has(s.reason ?? "") &&
      // The removal holding the midpoint (a collapsed stamp overlaps nothing
      // strictly), or any the stamp strictly overlaps.
      ((mid >= s.srcIn && mid <= s.srcOut) || (s.srcIn < word.end && s.srcOut > word.start)),
  );
  if (!speech) return map.mapWord(word) !== null ? "sure" : "doubtful";
  let dist = Infinity;
  for (const sp of map.spans) {
    dist = Math.min(dist, word.end < sp.srcIn ? sp.srcIn - word.end : word.start > sp.srcOut ? word.start - sp.srcOut : 0);
  }
  return dist <= DOUBT_REACH_SEC ? "doubtful" : "gone";
}

/**
 * Match `decoded` (the cut's decode, already remapped to SOURCE time by
 * `remapWords`) onto the transcript words the cut keeps, and return display
 * times for the ones that can take them (rule 3 above). Text and order come
 * from the transcript; only times come from the decode — `alignRestamp`'s
 * count- and text-preserving contract.
 *
 * With `removals` (the cutlist the map was built from) the decode also
 * settles WHICH words are captioned at a cut edge, where a stamp cannot
 * (ATS take, 2026-12-03 — eight words missing and three strays in 136 s):
 *  - "For" collapsed to 0.02 s inside a removed silence: by its stamp the cut
 *    removed it, yet it is spoken in the next span. Dropped.
 *  - A retake's "true." stamped 0.08 s past a hand-placed cut: by its stamp
 *    it is kept, yet the cut threw it away. Shipped as "true. true.".
 * Such `doubtful` words (`standingOf`) are held out of the first alignment
 * and then offered the decode words it left unclaimed, between their sure
 * neighbours' matches: a claim shows the word at the decode's time; no claim
 * hides it. Without `removals` nothing is doubtful and the result is what it
 * always was.
 */
export function retimeWords(
  words: readonly Word[],
  map: TimeMap,
  decoded: readonly Word[],
  removals?: readonly Segment[],
  opts: {
    /**
     * Decode words that must never become captions — the blooper marker. A
     * marker the decode hears in the cut is a marker the cut failed to remove
     * (ATS take: one "blooper" the transcript had no word for); captioning it
     * would dress the mistake up. It stays in `uncaptioned` for the cut check.
     */
    neverAdd?: (text: string) => boolean;
    /**
     * `analysis.silences`. With them, words both listens crammed into an
     * impossible burst are spread over their stretch of speech
     * (caption-spread.ts); without, times are left as the listens gave them.
     */
    silences?: readonly Span[];
  } = {},
): RetimeResult {
  const keptIdx: number[] = [];
  const doubtful: number[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (removals === undefined) {
      if (map.mapWord(word) !== null) keptIdx.push(i);
      continue;
    }
    const standing = standingOf(word, map, removals);
    if (standing === "sure") keptIdx.push(i);
    else if (standing === "doubtful") doubtful.push(i);
  }
  if (keptIdx.length === 0) {
    return {
      times: [],
      kept: 0,
      hidden: [],
      restored: 0,
      spread: 0,
      unsettled: 0,
      unheard: [],
      uncaptioned: uncaptionedOf(map, decoded, new Set()),
      added: [],
      reports: [],
    };
  }
  const keptWords = keptIdx.map((i) => words[i]!);
  const aligned = alignRestamp(keptWords, decoded, 0);
  // The first pass's pairing, as alignRestamp made it: transcript index →
  // decode index for the sure words, and the decode words they claimed.
  const pairs = alignPairs(keptWords, decoded);
  const matchOf = new Map<number, number>(pairs.map(([k, j]) => [keptIdx[k]!, j]));
  const taken = new Set<number>(pairs.map(([, j]) => j));
  const unheard = keptIdx.filter((i) => !matchOf.has(i));
  const times: CaptionTime[] = [];
  let kept = 0;
  for (let k = 0; k < keptIdx.length; k++) {
    const i = keptIdx[k]!;
    const orig = words[i]!;
    const next = aligned.words[k]!;
    // The kept span the NEW start lands in — not the transcript's: the
    // transcript's span is the very thing that can be wrong (AMA reel:
    // whisper stamped "memory" past a cut, in the next span; the cut's decode
    // put it back before the cut, where it is spoken). The end is clamped to
    // that span so a word never straddles removed material.
    const placed = placeStamp(map, next.start, next.end);
    const ok =
      placed !== null &&
      placed.start < placed.span.srcOut &&
      placed.end > placed.start &&
      // On SCREEN, not on the source clock: a stamp whisper pushed across a
      // removed silence is seconds off in source time yet only the
      // silence-free distance off on screen ("lives" 40.67 → 34.68 s source,
      // 1.5 s on screen, AMA reel).
      Math.abs(map.toOutput(placed.start)! - map.mapWord(orig)!.start) <= MAX_RETIME_SHIFT_SEC;
    if (!ok) {
      kept++;
      continue;
    }
    times.push({ i, start: placed.start, end: placed.end });
  }

  const hidden: number[] = [];
  let restored = 0;
  let unsettled = 0;
  if (doubtful.length > 0) {
    // `matchOf` and `taken` (above) carry the sure words' matches; a claim
    // below adds to `taken`, so `uncaptioned` sees both passes.
    const matched = [...matchOf.keys()].sort((a, b) => a - b);
    let floor = 0; // claims are monotone too: a later word never takes an earlier decode word
    for (const i of doubtful) {
      const word = words[i]!;
      let lo = floor;
      let hi = decoded.length - 1;
      for (const m of matched) {
        if (m < i) lo = Math.max(lo, matchOf.get(m)! + 1);
        else {
          hi = matchOf.get(m)! - 1;
          break;
        }
      }
      const token = normalizeAlignToken(word.text);
      const at = map.toOutputClamped((word.start + word.end) / 2);
      let best = -1;
      let bestDist = Infinity;
      for (let j = lo; j <= hi; j++) {
        if (taken.has(j)) continue;
        const d = decoded[j]!;
        if (normalizeAlignToken(d.text) !== token) continue;
        const where = placeStamp(map, d.start, d.end);
        if (where === null) continue; // heard in an earlier cut, removed since
        const dist = Math.abs(map.toOutput(where.start)! - at);
        if (dist <= CLAIM_REACH_SEC && dist < bestDist) {
          best = j;
          bestDist = dist;
        }
      }
      const placed = best < 0 ? null : placeStamp(map, decoded[best]!.start, decoded[best]!.end);
      if (placed === null || placed.end <= placed.start) {
        unsettled++;
        if (map.mapWord(word) !== null) hidden.push(i);
        continue;
      }
      taken.add(best);
      matchOf.set(i, best);
      floor = best + 1;
      times.push({ i, start: placed.start, end: placed.end });
      restored++;
    }
  }
  let added: Array<AddedWord & { decodeIndex: number }> = [];
  if (removals !== undefined) {
    for (const i of doubledAcrossCut(words, keptIdx, matchOf)) hidden.push(i);
    const gone = new Set(hidden);
    // Captioned = sure and not hidden, or restored (a restored word has a match).
    const shown = new Set<number>(keptIdx.filter((i) => !gone.has(i)));
    for (const i of doubtful) if (matchOf.has(i)) shown.add(i);
    added = addedWordsOf(map, decoded, matchOf, shown, opts.neverAdd);
    for (const a of added) taken.add(a.decodeIndex);
  }
  const hiddenSet = new Set(hidden);
  let spread = 0;
  if (removals !== undefined && opts.silences !== undefined) {
    // Every captioned word in caption order, at the time it would show: the
    // decode's where it has one, else the transcript's own stamp.
    const timeAt = new Map(times.map((t, k) => [t.i, k]));
    const captioned = [...keptIdx.filter((i) => !hiddenSet.has(i)), ...doubtful.filter((i) => matchOf.has(i))].sort(
      (a, b) => a - b,
    );
    type Item = {
      text: string;
      start: number;
      end: number;
      alt?: { start: number; end: number };
      word?: number;
      add?: number;
    };
    const items: Item[] = [];
    const addedAfter = new Map<number, number[]>();
    added.forEach((a, k) => addedAfter.set(a.after, [...(addedAfter.get(a.after) ?? []), k]));
    for (const i of captioned) {
      const k = timeAt.get(i);
      const own = placeStamp(map, words[i]!.start, words[i]!.end);
      const at = k !== undefined ? times[k]! : own;
      if (at !== null) {
        items.push({
          text: words[i]!.text,
          start: at.start,
          end: at.end,
          // The transcript's own stamp is the other listen whenever the
          // decode's time is the one in use.
          ...(k !== undefined && own !== null && own.end > own.start
            ? { alt: { start: own.start, end: own.end } }
            : {}),
          word: i,
        });
      }
      for (const a of addedAfter.get(i) ?? []) {
        items.push({ text: added[a]!.text, start: added[a]!.start, end: added[a]!.end, add: a });
      }
    }
    const laid = spreadCrammedWords(items, map, opts.silences);
    spread = laid.moved;
    laid.words.forEach((w, k) => {
      const item = items[k]!;
      if (w.start === item.start && w.end === item.end) return;
      if (item.add !== undefined) {
        added[item.add] = { ...added[item.add]!, start: w.start, end: w.end };
      } else if (item.word !== undefined) {
        const at = timeAt.get(item.word);
        if (at !== undefined) times[at] = { i: item.word, start: w.start, end: w.end };
        else times.push({ i: item.word, start: w.start, end: w.end });
      }
    });
  }
  return {
    times,
    kept,
    hidden,
    restored,
    spread,
    unsettled,
    // A hidden word is not captioned, so it is not a spot to listen at.
    unheard: unheard.filter((i) => !hiddenSet.has(i)),
    uncaptioned: uncaptionedOf(map, decoded, taken),
    added: added.map(({ after, text, start, end }) => ({ after, text, start, end })),
    reports: aligned.reports,
  };
}

/**
 * Sure words the cut's decode did not hear that repeat, word for word, the
 * heard words on the other side of a cut — the opening of a discarded attempt
 * whose stamps landed on kept audio.
 *
 * ATS take with the new intro, 2026-12-03: "…matching. And similarly, [long
 * silence] when you put software developer there … blooper. And similarly,
 * when you have…". The whole first attempt was said AFTER the silence, but
 * whisper stamped its first two words before it, on audio the cut keeps. By
 * their stamps both "And similarly," are kept; the cut plays one, the decode
 * hears one, and the captions showed "And similarly, And similarly,". A
 * retake opens with the words of the attempt it replaces, so this is the
 * shape a mis-stamped retake opening always has: an unheard run, a cut, and
 * the same words heard.
 *
 * Both directions are checked because the alignment hands the one heard copy
 * to whichever transcript copy comes first; either may be the unheard one.
 * Without a cut between the copies nothing is hidden: "very, very" said in
 * one breath is the speaker's, whatever the decode made of it.
 */
function doubledAcrossCut(
  words: readonly Word[],
  keptIdx: readonly number[],
  matchOf: ReadonlyMap<number, number>,
): number[] {
  const out: number[] = [];
  const heard = (k: number): boolean => matchOf.has(keptIdx[k]!);
  const token = (k: number): string => normalizeAlignToken(words[keptIdx[k]!]!.text);
  let k = 0;
  while (k < keptIdx.length) {
    if (heard(k)) {
      k++;
      continue;
    }
    let e = k;
    while (e + 1 < keptIdx.length && !heard(e + 1) && keptIdx[e + 1] === keptIdx[e]! + 1) e++;
    const n = e - k + 1;
    const repeats = (from: number): boolean => {
      for (let m = 0; m < n; m++) {
        const t = token(k + m);
        if (t === "" || !heard(from + m) || token(from + m) !== t) return false;
      }
      return true;
    };
    const cutBefore = k - n >= 0 && keptIdx[k]! - keptIdx[k - 1]! > 1;
    const cutAfter = e + n < keptIdx.length && keptIdx[e + 1]! - keptIdx[e]! > 1;
    if ((cutBefore && repeats(k - n)) || (cutAfter && repeats(e + 1))) {
      for (let m = k; m <= e; m++) out.push(keptIdx[m]!);
    }
    k = e + 1;
  }
  return out;
}

/**
 * Decode words to caption although the transcript does not have them: a run
 * of at most `MAX_ADDED_RUN` words the decode heard in kept audio, between
 * two decode words that matched captioned transcript words with NO captioned
 * word between those two.
 *
 * ATS take, 2026-12-03: the transcript lost the first word after a pause
 * three times in 137 s — "Generic", "And", and "Comment", the reel's own
 * call-to-action keyword — and each time the cut's decode had it, between
 * words both listens agree on. Each was typed in by hand.
 *
 * "No captioned word between" is what makes it an addition and not a second
 * opinion: where the transcript has its own unmatched word at that spot
 * ("slopes" against the decode's "slops", "I am" against "I'm") the two
 * listens differ about a word that IS captioned, neither is known to be
 * right, and the transcript stands (the cut check lists the spot). A decode
 * that echoes its own neighbours ("you know you know") is a loop, not speech.
 */
function addedWordsOf(
  map: TimeMap,
  decoded: readonly Word[],
  matchOf: ReadonlyMap<number, number>,
  shown: ReadonlySet<number>,
  neverAdd?: (text: string) => boolean,
): Array<AddedWord & { decodeIndex: number }> {
  const owner = new Map<number, number>();
  for (const [i, j] of matchOf) if (shown.has(i)) owner.set(j, i);
  const shownSorted = [...shown].sort((a, b) => a - b);
  const token = (j: number): string => normalizeAlignToken(decoded[j]?.text ?? "");
  const out: Array<AddedWord & { decodeIndex: number }> = [];
  let j = 0;
  while (j < decoded.length) {
    if (owner.has(j)) {
      j++;
      continue;
    }
    let e = j;
    while (e + 1 < decoded.length && !owner.has(e + 1)) e++;
    const n = e - j + 1;
    const before = owner.get(j - 1);
    const after = owner.get(e + 1);
    const run = e;
    j = e + 1;
    if (before === undefined || after === undefined || after <= before || n > MAX_ADDED_RUN) continue;
    if (shownSorted.some((i) => i > before && i < after)) continue;
    const first = run - n + 1;
    const echoes = (from: number): boolean => {
      for (let m = 0; m < n; m++) if (token(first + m) === "" || token(from + m) !== token(first + m)) return false;
      return true;
    };
    if ((first - n >= 0 && echoes(first - n)) || (run + n < decoded.length && echoes(run + 1))) continue;
    const placed = [];
    for (let m = first; m <= run; m++) {
      const d = decoded[m]!;
      if (neverAdd?.(d.text)) break;
      const at = placeStamp(map, d.start, d.end);
      if (at === null || at.end <= at.start) break;
      placed.push({ after: before, text: d.text, start: at.start, end: at.end, decodeIndex: m });
    }
    // All of the run or none: half a phrase is worse than a listed spot.
    if (placed.length === n) out.push(...placed);
  }
  return out;
}

/** The display-time lookup `buildCaptionLines` takes, from a file's times. */
export function displayTimesOf(times: readonly CaptionTime[]): Map<number, { start: number; end: number }> {
  return new Map(times.map((t) => [t.i, { start: t.start, end: t.end }]));
}
