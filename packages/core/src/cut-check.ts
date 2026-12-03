/**
 * The cut check — measurements every produce prints and saves (pure half; the
 * I/O is in apps/cli/src/produce.ts, the wav reader in apps/cli/src/wav.ts).
 *
 * ATS take, 2026-12-03: a cut shipped with clipped words, 0.4–0.7 s
 * hesitations and wrong caption words, and nothing reported any of it — each
 * was found by measuring by hand. These are three of those measurements, made
 * on every run:
 *
 *  1. joins on speech — a cut edge where the source is louder than the take's
 *     own silence threshold lands on a word, not between words;
 *  2. long pauses the cut kept, on the OUTPUT clock, as the viewer hears them;
 *  3. captions the cut's second listen (caption-retime.ts) disagrees with.
 *
 * It WARNS. It never fails a run and never changes the cut: a loud edge may be
 * a breath, a long pause may be a deliberate beat, and for a caption spot it
 * cannot know which listen is right. It says where to look.
 */
import { z } from "zod";
import { DIGITAL_SILENCE_DB } from "./analyze";
import type { Span, Word } from "./schema";
import type { TimeMap } from "./timemap";

/**
 * A pause at or above this is listed. On the ATS take the 0.4–0.7 s
 * mid-sentence hesitations the cut kept read as "the speaker stops and starts
 * again"; under that they read as phrasing.
 */
export const LONG_PAUSE_SEC = 0.45;

/**
 * Half the window an edge's level is read over: 30 ms centred on the edge —
 * short enough that a word 30 ms away does not count, long enough to hold a
 * few periods of the lowest voice.
 */
export const EDGE_HALF_WINDOW_SEC = 0.015;

/**
 * At most this many caption spots are printed, then "… and N more". The full
 * list is always in cut-check.json.
 */
export const MAX_CAPTION_SPOTS = 12;

/** Two output instants this close are the same instant (a join's two sides). */
const TOUCH_EPS = 1e-6;

/**
 * RMS level in dBFS of 16-bit samples in `[t − half, t + half]` around each
 * time, the window clipped to the audio. A window with no samples, or only
 * zeros, reads as `DIGITAL_SILENCE_DB` — the stand-in analyze.ts gives a
 * window astats measures as `-inf`, so the two read silence alike.
 */
export function edgeLevelsDb(
  samples: Int16Array,
  sampleRate: number,
  timesSec: readonly number[],
  halfWindowSec: number = EDGE_HALF_WINDOW_SEC,
): number[] {
  return timesSec.map((t) => {
    const lo = Math.max(0, Math.round((t - halfWindowSec) * sampleRate));
    const hi = Math.min(samples.length, Math.round((t + halfWindowSec) * sampleRate));
    if (hi <= lo) return DIGITAL_SILENCE_DB;
    let sum = 0;
    for (let i = lo; i < hi; i++) {
      const v = samples[i]! / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / (hi - lo));
    return rms > 0 ? Math.max(DIGITAL_SILENCE_DB, 20 * Math.log10(rms)) : DIGITAL_SILENCE_DB;
  });
}

export interface JoinOnSpeech {
  /** Where the join plays, output clock. */
  outSec: number;
  /** The edge, source clock: the `srcOut` before the join or the `srcIn` after it. */
  srcSec: number;
  levelDb: number;
}

/**
 * The interior edges of the kept spans whose level is above `thresholdDb` —
 * the threshold the silence detection itself used, so "louder than silence"
 * means what it meant when the cut was made. Both sides of a join are
 * measured: a cut can leave the tail of one word or the head of the next.
 * The first span's start and the last span's end are not joins.
 */
export function joinsOnSpeech(
  map: TimeMap,
  edgeDb: (tSrc: number) => number,
  thresholdDb: number,
): JoinOnSpeech[] {
  const found: JoinOnSpeech[] = [];
  const spans = map.spans;
  for (let k = 0; k < spans.length - 1; k++) {
    const before = spans[k]!;
    const after = spans[k + 1]!;
    for (const srcSec of [before.srcOut, after.srcIn]) {
      const levelDb = edgeDb(srcSec);
      if (levelDb > thresholdDb) found.push({ outSec: before.outOut, srcSec, levelDb });
    }
  }
  return found;
}

export interface PauseInCut {
  /** Where the pause starts, output clock. */
  outSec: number;
  durationSec: number;
}

/**
 * The measured silence that survives in the cut, on the OUTPUT clock, sorted.
 *
 * Silence kept at the end of one piece and at the start of the next is ONE
 * pause: the viewer hears them back to back, and a 0.2 s + 0.3 s pair is a
 * 0.5 s stop however the cut is split. The lead-in before the first kept word
 * (`firstWordSrc`) and the tail after the last (`lastWordSrc`) are not pauses
 * — nothing is interrupted.
 *
 * Not export-markers.ts' `keptPauses`: that lists cuttable SOURCE regions no
 * removal touches, one marker each, for an NLE. This measures what plays.
 */
export function pausesInCut(
  map: TimeMap,
  silences: readonly Span[],
  firstWordSrc: number,
  lastWordSrc: number,
): PauseInCut[] {
  const pieces: Array<[number, number]> = [];
  for (const s of silences) {
    for (const sp of map.spans) {
      const a = Math.max(s.start, sp.srcIn);
      const b = Math.min(s.end, sp.srcOut);
      if (b > a) pieces.push([sp.outIn + (a - sp.srcIn), sp.outIn + (b - sp.srcIn)]);
    }
  }
  pieces.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const p of pieces) {
    const last = merged[merged.length - 1];
    if (last && p[0] <= last[1] + TOUCH_EPS) last[1] = Math.max(last[1], p[1]);
    else merged.push([p[0], p[1]]);
  }
  const from = map.toOutputClamped(firstWordSrc);
  const to = map.toOutputClamped(lastWordSrc);
  const out: PauseInCut[] = [];
  for (const [a, b] of merged) {
    const start = Math.max(a, from);
    const end = Math.min(b, to);
    if (end > start) out.push({ outSec: start, durationSec: end - start });
  }
  return out;
}

/** Resolution of the measured pause: a 10 ms level window. */
const PAUSE_HOP_SEC = 0.01;

/**
 * The quiet that plays in the cut, measured on the samples: every stretch of
 * the kept audio at or under `thresholdDb`, on the OUTPUT clock, quiet on the
 * two sides of a join counted as one stretch.
 *
 * `pausesInCut` reads the silence list, and that list starts at 0.35 s
 * (silencedetect's minimum): on the ATS take the check printed "longest pause
 * 0.18 s" over a cut whose audio holds 0.30–0.45 s stops, because a click or
 * a breath had kept each of them off the list. The viewer hears the stop
 * either way, so this is what the check reports when it has the samples.
 */
export function measuredPauses(
  map: TimeMap,
  samples: Int16Array,
  sampleRate: number,
  thresholdDb: number,
  firstWordSrc: number,
  lastWordSrc: number,
): PauseInCut[] {
  const from = map.toOutputClamped(firstWordSrc);
  const to = map.toOutputClamped(lastWordSrc);
  const out: PauseInCut[] = [];
  let runStart = 0;
  let runLen = 0;
  const flush = (): void => {
    if (runLen > 0) {
      const start = Math.max(runStart, from);
      const end = Math.min(runStart + runLen, to);
      // Summed hop lengths carry float dust; a "pause" of 1e-16 s is none.
      if (end - start > 1e-6) out.push({ outSec: start, durationSec: end - start });
    }
    runLen = 0;
  };
  for (const sp of map.spans) {
    const hops = Math.max(1, Math.round((sp.srcOut - sp.srcIn) / PAUSE_HOP_SEC));
    const hopSec = (sp.srcOut - sp.srcIn) / hops;
    const centres = Array.from({ length: hops }, (_, k) => sp.srcIn + (k + 0.5) * hopSec);
    const levels = edgeLevelsDb(samples, sampleRate, centres, hopSec / 2);
    for (let k = 0; k < hops; k++) {
      if (levels[k]! <= thresholdDb) {
        if (runLen === 0) runStart = sp.outIn + k * hopSec;
        runLen += hopSec;
      } else flush();
    }
    // No flush at the end of a span: the next one plays straight after.
  }
  flush();
  return out;
}

const CaptionSpotSchema = z.object({ text: z.string(), outSec: z.number() });
export type CaptionSpot = z.infer<typeof CaptionSpotSchema>;

/**
 * One place where the two listens differ: what the captions show there, what
 * the second listen heard there, either of which may be nothing.
 */
const CaptionDifferenceSchema = z.object({
  outSec: z.number(),
  caption: z.string().nullable(),
  heard: z.string().nullable(),
});
export type CaptionDifference = z.infer<typeof CaptionDifferenceSchema>;

/**
 * Unheard captions and uncaptioned words this close on screen are one
 * difference: "I am" at 6.47/6.54 s and "I'm" at 6.47 s are the same spot.
 */
const SAME_SPOT_SEC = 0.8;

/** Spoken forms a recognizer writes either way. Longest first where one contains another. */
const SPOKEN_FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgonna\b/g, "going to"],
  [/\bwanna\b/g, "want to"],
  [/\bgotta\b/g, "got to"],
  [/\bcan't\b/g, "can not"],
  [/\bwon't\b/g, "will not"],
  [/n't\b/g, " not"],
  [/'re\b/g, " are"],
  [/'ve\b/g, " have"],
  [/'ll\b/g, " will"],
  [/'m\b/g, " am"],
  [/'s\b/g, " is"],
];

/**
 * What a phrase sounds like, for telling a different word from a different
 * spelling: case, punctuation, spaces and hyphens gone, contractions opened.
 * "I'm" and "I am", "gonna" and "going to", "two-page" and "two page" all
 * read alike; "slopes" and "slops" do not, and stay a difference.
 */
export function spokenForm(text: string): string {
  let t = text.toLowerCase().replace(/[’‘]/g, "'");
  for (const [from, to] of SPOKEN_FORMS) t = t.replace(from, to);
  return t.replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * The two lists as differences: neighbours on screen grouped into one spot,
 * and a spot where both listens say the same thing in different spelling
 * dropped — 9 of the 14 lines the first version printed for the ATS take
 * were "I am" / "I'm" and the like, and buried the three real ones.
 */
export function captionDifferences(
  unheard: readonly CaptionSpot[],
  uncaptioned: readonly CaptionSpot[],
): CaptionDifference[] {
  const items = [
    ...unheard.map((s) => ({ ...s, side: "caption" as const })),
    ...uncaptioned.map((s) => ({ ...s, side: "heard" as const })),
  ].sort((a, b) => a.outSec - b.outSec);
  const out: CaptionDifference[] = [];
  let group: typeof items = [];
  const flush = (): void => {
    if (group.length === 0) return;
    const text = (side: "caption" | "heard"): string | null => {
      const words = group.filter((g) => g.side === side).map((g) => g.text);
      return words.length > 0 ? words.join(" ") : null;
    };
    const caption = text("caption");
    const heard = text("heard");
    if (caption === null || heard === null || spokenForm(caption) !== spokenForm(heard)) {
      out.push({ outSec: group[0]!.outSec, caption, heard });
    }
    group = [];
  };
  for (const item of items) {
    if (group.length > 0 && item.outSec - group[group.length - 1]!.outSec > SAME_SPOT_SEC) flush();
    group.push(item);
  }
  flush();
  return out;
}

/**
 * `<workdir>/cut-check.json`. The caption lists are null when the caption
 * retime did not run: "not checked" must not read as "nothing found".
 */
export const CutCheckSchema = z.object({
  joinsOnSpeech: z.array(z.object({ outSec: z.number(), srcSec: z.number(), levelDb: z.number() })),
  /** Pauses of `LONG_PAUSE_SEC` or more. */
  longPauses: z.array(z.object({ outSec: z.number(), durationSec: z.number() })),
  /** The longest pause in the cut, listed or not; 0 when none was kept. */
  longestPauseSec: z.number().nonnegative(),
  /** Captioned words the second listen did not hear as written. */
  captionsUnheard: z.array(CaptionSpotSchema).nullable(),
  /** Words the second listen heard that no caption shows. */
  captionsUncaptioned: z.array(CaptionSpotSchema).nullable(),
  /** The two lists above as places to listen at (`captionDifferences`). */
  captionSpots: z.array(CaptionDifferenceSchema).nullable(),
  /**
   * Where the second listen heard the blooper marker in the finished cut —
   * a discarded take's marker the cut did not remove. Empty without a marker
   * or a second listen.
   */
  markerHeard: z.array(CaptionSpotSchema),
});
export type CutCheck = z.infer<typeof CutCheckSchema>;

export interface CutCheckInput {
  map: TimeMap;
  /** `transcript.words` — what `captions.unheard` indexes. */
  words: readonly Word[];
  /** `analysis.silences`, source clock. */
  silences: readonly Span[];
  /** The take's silence threshold (`LevelStats.thresholdDb`). */
  thresholdDb: number;
  /** Level at a source instant, dBFS (`edgeLevelsDb` over the take's audio). */
  edgeDb: (tSrc: number) => number;
  /** `RetimeResult`'s two lists; null when the caption retime did not run. */
  captions: { unheard: readonly number[]; uncaptioned: readonly Word[] } | null;
  /**
   * The take's samples. With them pauses are measured (`measuredPauses`);
   * without, they are read off `silences`, which misses any under 0.35 s.
   */
  audio?: { samples: Int16Array; sampleRate: number };
  /** Whether a heard word is the blooper marker (`isBloopMarker`); absent = no marker in use. */
  isMarker?: (text: string) => boolean;
}

export function cutCheck(input: CutCheckInput): CutCheck {
  const { map, words } = input;
  const kept = words.filter((w) => map.mapWord(w) !== null);
  const firstSrc = kept[0]?.start ?? 0;
  const lastSrc = kept[kept.length - 1]?.end ?? 0;
  const pauses =
    kept.length === 0
      ? []
      : input.audio
        ? measuredPauses(map, input.audio.samples, input.audio.sampleRate, input.thresholdDb, firstSrc, lastSrc)
        : pausesInCut(map, input.silences, firstSrc, lastSrc);
  const longestPauseSec = pauses.reduce((m, p) => Math.max(m, p.durationSec), 0);
  const c = input.captions;
  const captionsUnheard =
    c === null
      ? null
      : c.unheard.map((i) => {
          const w = words[i]!;
          return { text: w.text, outSec: map.mapWord(w)?.start ?? map.toOutputClamped(w.start) };
        });
  const heardOnly =
    c === null ? null : c.uncaptioned.map((w) => ({ text: w.text, outSec: map.toOutputClamped(w.start) }));
  // A marker the cut left in is its own finding, not a caption difference:
  // the fix is a cut, not a caption.
  const isMarker = input.isMarker;
  const markerHeard = heardOnly === null || !isMarker ? [] : heardOnly.filter((s) => isMarker(s.text));
  const captionsUncaptioned =
    heardOnly === null || !isMarker ? heardOnly : heardOnly.filter((s) => !isMarker(s.text));
  return {
    joinsOnSpeech: joinsOnSpeech(map, input.edgeDb, input.thresholdDb),
    longPauses: pauses.filter((p) => p.durationSec >= LONG_PAUSE_SEC),
    longestPauseSec,
    captionsUnheard,
    captionsUncaptioned,
    captionSpots:
      captionsUnheard === null || captionsUncaptioned === null
        ? null
        : captionDifferences(captionsUnheard, captionsUncaptioned),
    markerHeard,
  };
}

/** `m:ss.s`, rounded to the tenth first so 59.96 s reads 1:00.0, not 0:60.0. */
function clockOf(sec: number): string {
  const tenths = Math.round(Math.max(0, sec) * 10);
  const m = Math.floor(tenths / 600);
  const s = (tenths % 600) / 10;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The console / report.txt block: a one-line summary, then one indented line
 * per finding, at its output time.
 */
export function formatCutCheck(check: CutCheck): string[] {
  const summary = [plural(check.joinsOnSpeech.length, "join on speech", "joins on speech")];
  if (check.markerHeard.length > 0) {
    summary.unshift(plural(check.markerHeard.length, "blooper marker", "blooper markers") + " still in the cut");
  }
  if (check.longPauses.length > 0) {
    summary.push(plural(check.longPauses.length, "pause", "pauses") + ` of ${LONG_PAUSE_SEC} s or more`);
  }
  summary.push(check.longestPauseSec > 0 ? `longest pause ${check.longestPauseSec.toFixed(2)} s` : "no pause kept");
  const quote = (text: string): string => `"${text}"`;
  const spots =
    check.captionSpots === null
      ? null
      : check.captionSpots.map((d) => ({
          outSec: d.outSec,
          what:
            d.caption !== null && d.heard !== null
              ? `caption ${quote(d.caption)} — the second listen heard ${quote(d.heard)}`
              : d.caption !== null
                ? `caption ${quote(d.caption)} — the second listen did not hear it`
                : `heard ${quote(d.heard ?? "")} — not in the captions`,
        }));
  summary.push(
    spots === null
      ? "captions not checked (no second listen)"
      : plural(spots.length, "caption spot", "caption spots") + " to listen to",
  );

  const lines = [`▸ check: ${summary.join(" · ")}`];
  const at = (sec: number, what: string): string => `    ${clockOf(sec)}  ${what}`;
  for (const m of check.markerHeard) {
    lines.push(at(m.outSec, `"${m.text}" is still said here — a discarded take's marker the cut did not remove`));
  }
  for (const j of check.joinsOnSpeech) lines.push(at(j.outSec, `join on speech (${j.levelDb.toFixed(1)} dB)`));
  for (const p of check.longPauses) lines.push(at(p.outSec, `pause ${p.durationSec.toFixed(2)} s`));
  if (spots !== null) {
    // A sentence the decode skipped is one spot quoting the sentence — "did
    // not hear it" is the truthful report for all of it. The cap only keeps
    // the console readable; cut-check.json has every spot and both raw lists.
    for (const s of spots.slice(0, MAX_CAPTION_SPOTS)) lines.push(at(s.outSec, s.what));
    if (spots.length > MAX_CAPTION_SPOTS) lines.push(`    … and ${spots.length - MAX_CAPTION_SPOTS} more`);
  }
  return lines;
}
