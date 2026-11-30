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
import type { Word } from "./schema";
import type { TimeMap } from "./timemap";
import { alignRestamp } from "./restamp";
import { compressionPlan, type CompressionSegment } from "./transcribe/speech-windows";

export const CAPTION_TIMES_VERSION = 3;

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

export interface RetimeResult {
  times: CaptionTime[];
  /** Words that kept the transcript's stamp, for the produce report. */
  kept: number;
  reports: string[];
}

/**
 * Match `decoded` (the cut's decode, already remapped to SOURCE time by
 * `remapWords`) onto the transcript words the cut keeps, and return display
 * times for the ones that can take them (rule 3 above). Text and order come
 * from the transcript; only times come from the decode — `alignRestamp`'s
 * count- and text-preserving contract.
 */
export function retimeWords(
  words: readonly Word[],
  map: TimeMap,
  decoded: readonly Word[],
): RetimeResult {
  const keptIdx: number[] = [];
  for (let i = 0; i < words.length; i++) if (map.mapWord(words[i]!) !== null) keptIdx.push(i);
  if (keptIdx.length === 0) return { times: [], kept: 0, reports: [] };
  const aligned = alignRestamp(keptIdx.map((i) => words[i]!), decoded, 0);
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
    const start = next.start;
    const span = map.toOutput(start) === null ? null : map.spanOf(start);
    const end = span ? Math.min(next.end, span.srcOut) : next.end;
    const ok =
      span !== null &&
      start < span.srcOut &&
      end > start &&
      // On SCREEN, not on the source clock: a stamp whisper pushed across a
      // removed silence is seconds off in source time yet only the
      // silence-free distance off on screen ("lives" 40.67 → 34.68 s source,
      // 1.5 s on screen, AMA reel).
      Math.abs(map.toOutput(start)! - map.mapWord(orig)!.start) <= MAX_RETIME_SHIFT_SEC;
    if (!ok) {
      kept++;
      continue;
    }
    times.push({ i, start, end });
  }
  return { times, kept, reports: aligned.reports };
}

/** The display-time lookup `buildCaptionLines` takes, from a file's times. */
export function displayTimesOf(times: readonly CaptionTime[]): Map<number, { start: number; end: number }> {
  return new Map(times.map((t) => [t.i, { start: t.start, end: t.end }]));
}
