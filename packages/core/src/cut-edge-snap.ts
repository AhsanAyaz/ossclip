/**
 * Moves the two edges of a whole-take cut (a marked blooper, a collapsed
 * retake) off the words and into the quiet between them.
 *
 * Those cuts get their edges from the transcript: the start is a word's
 * stamped start, the end a word's stamped end stretched to the end of the
 * silence after it (blooper.ts). Neither is where the audio is quiet. On the
 * ATS take (2026-12-03) six of the eighteen edges played on a word:
 *  - five ENDS sat exactly on the end of the silence — the instant the level
 *    crosses the threshold, which is the next word's attack already under way.
 *    The cuts made by hand on the same take ended 0.11–0.13 s earlier;
 *  - one START sat on a stamp 0.34 s late ("resumes." stamped to 24.59, the
 *    real gap before "Well" at 24.22–24.30), so the cut began inside the
 *    discarded attempt's first word.
 * A pause cut never has this problem: its edges are measured silence plus a
 * pad (cutlist.ts). This gives a take cut the same footing, reading the gap
 * off the samples because the silence list only knows gaps of 0.35 s and up,
 * and the gap between two words is a few hundredths.
 *
 * Pure: samples in, seconds out. The wav is read by the caller.
 */
import { DIGITAL_SILENCE_DB } from "./analyze";
import type { Word } from "./schema";

/** Level resolution. A gap between words can be 30 ms; 10 ms resolves it. */
export const SNAP_HOP_SEC = 0.01;

/**
 * How far from the stamped edge a gap may be and still be taken. The two
 * measured stamp errors this exists for are 0.34 s (above) and 0.4 s (the
 * 2026-08-16 incident, blooper.ts). Wider would reach past a short word into
 * the next gap.
 */
export const SNAP_REACH_SEC = 0.4;

/** A dip shorter than this is a stop consonant's closure, not a gap. */
const MIN_GAP_SEC = 0.03;

/**
 * A gap's length and depth stop counting past these, so a two-second pause
 * 0.3 s away does not outweigh the real 80 ms gap at the stamp by sheer size.
 */
const GAP_LENGTH_CAP_SEC = 0.15;
const GAP_DEPTH_CAP_DB = 20;

/**
 * Distance at which a gap counts for half. Stamps are usually within a few
 * hundredths, so the gap at the stamp should win unless the one further off
 * is far longer and deeper — which is what a stamp error looks like.
 */
const HALF_WEIGHT_SEC = 0.15;

/**
 * With no gap in reach the speaker ran the words together. The edge may then
 * move to the quietest 30 ms within this distance, and only for this much
 * gain — otherwise it stays where the transcript put it.
 */
const FALLBACK_REACH_SEC = 0.15;
const FALLBACK_MIN_GAIN_DB = 6;

/**
 * How much of a long pause beside the cut an edge may take. The cut needs
 * its edge in the quiet, not the pause removed: pauses belong to the pause
 * rule (cutlist.ts), which closes them or keeps them by the cleanup level
 * and labels them `silence`. The first version started every cut a pad after
 * the pause OPENED, so a 12.7 s pause before an ATS blooper became part of
 * the `retake` removal — and caption-retime.ts reads a word stamped more
 * than a second inside a retake as thrown away, where inside a silence it is
 * only mis-stamped. Half a second closes an ordinary between-sentence gap
 * outright and stays inside that second.
 */
const MAX_INTO_PAUSE_SEC = 0.5;

/**
 * Clearance from the word on the REMOVED side of the gap: the gap ends where
 * the level crosses the threshold, which is that word already starting.
 */
const REMOVED_SIDE_GUARD_SEC = 0.02;

export interface TakeCut {
  startSec: number;
  endSec: number;
}

export interface SnapOptions {
  /** The level silence was detected at; at or under it is "quiet". */
  thresholdDb: number;
  /** Quiet kept after the last word before the cut, and before the first after it. */
  padInSec: number;
  padOutSec: number;
  /**
   * The start never moves before this and the end never past this — the
   * stamped start of the last kept word before the cut and the stamped end of
   * the first kept word after it, so a snap can shave a kept word but never
   * swallow one.
   */
  minStartSec?: number;
  maxEndSec?: number;
}

/** One hop's RMS level in dBFS; digital silence reads as analyze.ts reads it. */
function hopDb(samples: Int16Array, sampleRate: number, hop: number): number {
  const lo = Math.round(hop * SNAP_HOP_SEC * sampleRate);
  const hi = Math.min(samples.length, Math.round((hop + 1) * SNAP_HOP_SEC * sampleRate));
  if (lo < 0 || hi <= lo) return Number.NaN;
  let sum = 0;
  for (let i = lo; i < hi; i++) {
    const v = samples[i]! / 32768;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / (hi - lo));
  return rms > 0 ? Math.max(DIGITAL_SILENCE_DB, 20 * Math.log10(rms)) : DIGITAL_SILENCE_DB;
}

interface Gap {
  /** Source seconds, [start, end). */
  start: number;
  end: number;
  meanDepthDb: number;
}

/**
 * Where one edge should sit. `side` says which way the kept audio lies:
 * "start" keeps what is BEFORE the edge (so the edge goes just after the gap
 * opens), "end" keeps what is AFTER it (just before the gap closes).
 * `[floorSec, ceilSec]` bounds the answer.
 */
function snapEdge(
  samples: Int16Array,
  sampleRate: number,
  edgeSec: number,
  side: "start" | "end",
  floorSec: number,
  ceilSec: number,
  opts: SnapOptions,
): number {
  if (!(ceilSec > floorSec)) return edgeSec;
  const totalHops = Math.floor(samples.length / (SNAP_HOP_SEC * sampleRate));
  if (totalHops <= 0) return edgeSec;
  const cache = new Map<number, number>();
  const db = (hop: number): number => {
    if (hop < 0 || hop >= totalHops) return Number.NaN;
    let v = cache.get(hop);
    if (v === undefined) {
      v = hopDb(samples, sampleRate, hop);
      cache.set(hop, v);
    }
    return v;
  };
  const quiet = (hop: number): boolean => db(hop) <= opts.thresholdDb;

  const first = Math.max(0, Math.floor((edgeSec - SNAP_REACH_SEC) / SNAP_HOP_SEC));
  const last = Math.min(totalHops - 1, Math.ceil((edgeSec + SNAP_REACH_SEC) / SNAP_HOP_SEC) - 1);

  // Every quiet run touching the reach window, measured to its true extent:
  // the pad is laid from the run's own edge, and a pause that begins before
  // the window still begins where it begins.
  const gaps: Gap[] = [];
  let hop = first;
  while (hop <= last) {
    if (!quiet(hop)) {
      hop++;
      continue;
    }
    let a = hop;
    while (a > 0 && quiet(a - 1)) a--;
    let b = hop;
    while (b + 1 < totalHops && quiet(b + 1)) b++;
    // Depth is read over the part nearest the edge, up to the cap — a long
    // pause is judged by the same stretch a short gap is.
    const capHops = Math.round(GAP_LENGTH_CAP_SEC / SNAP_HOP_SEC);
    const edgeHop = Math.round(edgeSec / SNAP_HOP_SEC);
    const from = Math.max(a, Math.min(edgeHop - Math.floor(capHops / 2), b - capHops + 1));
    const to = Math.min(b, from + capHops - 1);
    let depth = 0;
    for (let k = from; k <= to; k++) depth += Math.min(GAP_DEPTH_CAP_DB, opts.thresholdDb - db(k));
    gaps.push({
      start: a * SNAP_HOP_SEC,
      end: (b + 1) * SNAP_HOP_SEC,
      meanDepthDb: depth / (to - from + 1),
    });
    hop = b + 1;
  }

  // Inside the gap, a pad clear of the word that is KEPT, a guard clear of
  // the one that is removed, and from there as near the stamped edge as it
  // gets — but no more than MAX_INTO_PAUSE_SEC into a long pause.
  const place = (g: Gap): number => {
    const len = g.end - g.start;
    if (side === "start") {
      const lo = g.start + Math.min(opts.padInSec, len / 2);
      const hi = Math.max(lo, g.end - REMOVED_SIDE_GUARD_SEC);
      return Math.max(lo, Math.min(edgeSec, hi) - MAX_INTO_PAUSE_SEC);
    }
    const hi = g.end - Math.min(opts.padOutSec, len / 2);
    const lo = Math.min(hi, g.start + REMOVED_SIDE_GUARD_SEC);
    return Math.min(hi, Math.max(edgeSec, lo) + MAX_INTO_PAUSE_SEC);
  };

  let best: number | null = null;
  let bestScore = 0;
  for (const g of gaps) {
    const len = g.end - g.start;
    if (len < MIN_GAP_SEC - 1e-9) continue;
    const at = place(g);
    if (at < floorSec || at > ceilSec) continue;
    const dist = edgeSec < g.start ? g.start - edgeSec : edgeSec > g.end ? edgeSec - g.end : 0;
    if (dist > SNAP_REACH_SEC) continue;
    const size = (Math.min(len, GAP_LENGTH_CAP_SEC) / SNAP_HOP_SEC) * g.meanDepthDb;
    const weight = 1 / (1 + (dist / HALF_WEIGHT_SEC) ** 2);
    const score = size * weight;
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
  }
  if (best !== null) return best;

  // No gap: the least-bad instant close by, if it is clearly quieter.
  const smooth = (h: number): number => {
    const vals = [db(h - 1), db(h), db(h + 1)].filter((v) => Number.isFinite(v));
    if (vals.length === 0) return Number.NaN;
    // Mean of power, not of dB: one loud hop must not hide behind two quiet ones.
    const power = vals.reduce((acc, v) => acc + 10 ** (v / 10), 0) / vals.length;
    return 10 * Math.log10(power);
  };
  const edgeHop = Math.min(totalHops - 1, Math.max(0, Math.round(edgeSec / SNAP_HOP_SEC)));
  const here = smooth(edgeHop);
  if (!Number.isFinite(here)) return edgeSec;
  const reachHops = Math.round(FALLBACK_REACH_SEC / SNAP_HOP_SEC);
  let quietest = edgeHop;
  let quietestDb = here;
  for (let h = edgeHop - reachHops; h <= edgeHop + reachHops; h++) {
    const at = (h + 0.5) * SNAP_HOP_SEC;
    if (h < 0 || h >= totalHops || at < floorSec || at > ceilSec) continue;
    const v = smooth(h);
    if (Number.isFinite(v) && v < quietestDb) {
      quietest = h;
      quietestDb = v;
    }
  }
  if (here - quietestDb < FALLBACK_MIN_GAIN_DB) return edgeSec;
  return (quietest + 0.5) * SNAP_HOP_SEC;
}

/**
 * The cut with both edges moved into the nearest real gap. An edge with no
 * gap in reach, and nothing clearly quieter close by, is returned unchanged.
 * Neither edge crosses the cut's own midpoint, so a short cut cannot invert.
 */
export function snapTakeCut<T extends TakeCut>(
  cut: T,
  samples: Int16Array,
  sampleRate: number,
  opts: SnapOptions,
): T {
  if (!(cut.endSec > cut.startSec) || samples.length === 0 || !(sampleRate > 0)) return cut;
  const mid = (cut.startSec + cut.endSec) / 2;
  const startSec = snapEdge(
    samples,
    sampleRate,
    cut.startSec,
    "start",
    // A bound later than the edge itself is a mis-stamped neighbour, not a
    // limit: "Well," after one ATS blooper was stamped 3.2 s before it was
    // said, and as a ceiling it froze the edge on the word's attack. Moving
    // an edge further INTO its own cut can never swallow a kept word.
    Math.max(0, Math.min(opts.minStartSec ?? 0, cut.startSec)),
    mid,
    opts,
  );
  const endSec = snapEdge(
    samples,
    sampleRate,
    cut.endSec,
    "end",
    mid,
    Math.min(samples.length / sampleRate, Math.max(opts.maxEndSec ?? Number.POSITIVE_INFINITY, cut.endSec)),
    opts,
  );
  return { ...cut, startSec, endSec };
}

/** A take cut that knows which transcript words it removes. */
export interface WordedTakeCut extends TakeCut {
  startWord: number;
  endWord: number;
}

/**
 * `snapTakeCut` over a detector's spans, each bounded by its neighbours in
 * `words` — the transcript the spans index. `moved` counts the edges that
 * ended up somewhere else, for the run's log line.
 */
export function snapTakeCuts<T extends WordedTakeCut>(
  cuts: readonly T[],
  words: readonly Word[],
  samples: Int16Array,
  sampleRate: number,
  opts: Pick<SnapOptions, "thresholdDb" | "padInSec" | "padOutSec">,
): { cuts: T[]; moved: number } {
  let moved = 0;
  const out = cuts.map((cut) => {
    const prev = words[cut.startWord - 1];
    const next = words[cut.endWord + 1];
    const snapped = snapTakeCut(cut, samples, sampleRate, {
      ...opts,
      ...(prev ? { minStartSec: prev.start } : {}),
      ...(next ? { maxEndSec: next.end } : {}),
    });
    if (Math.abs(snapped.startSec - cut.startSec) > 1e-6) moved++;
    if (Math.abs(snapped.endSec - cut.endSec) > 1e-6) moved++;
    return snapped;
  });
  return { cuts: out, moved };
}
