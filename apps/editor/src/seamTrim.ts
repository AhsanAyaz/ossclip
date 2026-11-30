/**
 * Trim handles on CUT SEAMS (2026-11-30) — the pure decision half; Timeline.tsx
 * owns the gesture. takeTrim.ts edits a cut from the take beside it, but a
 * take block only exists where no graphic covers the window, so a cut under
 * a graphic (AMA reel: "mid-flight" under shot s2) had no handle at all —
 * only the all-or-nothing Restore click. The seam itself is always drawn, so
 * its two grips are the handle that works everywhere:
 *
 *  - START grip moves the cut's source start. Left cuts more of the material
 *    before the seam; right brings the head of the cut back.
 *  - END grip moves the cut's source end. Right cuts more of what follows;
 *    left brings the tail of the cut back.
 *
 * The drag delta is on the preview clock, which is linear in source inside
 * the kept span beside the seam, so "cut more" is exact. "Bring back" moves
 * the cut's own source edge by the same amount; if an automatic removal sits
 * inside that range, the preview grows by less — the cut still moves where
 * the user put the grip, which is what the stored source edge means.
 */
import type { KeptSpan } from "@ossclip/core/browser";

export const SEAM_MIN_PIECE_SEC = 0.3;

export interface SeamTrimInput {
  side: "start" | "end";
  /** The cut's index in `doc.cuts`, and its source range. */
  index: number;
  src: { startSec: number; endSec: number };
  /** The CURRENT clock's kept spans (the seam is placed on them). */
  spans: readonly KeptSpan[];
  /** Pointer travel since mousedown, preview seconds. */
  deltaSec: number;
}

export type SeamTrimPlan =
  | { kind: "resize"; index: number; src: { startSec: number; endSec: number } }
  | { kind: "remove"; index: number };

export interface SeamTrimResult {
  /** The delta after clamping: negative = grip moved left. */
  deltaSec: number;
  /** "cut" removes more material, "restore" brings some back. */
  mode: "cut" | "restore" | null;
  plan: SeamTrimPlan | null;
}

const round3 = (s: number): number => Math.round(s * 1000) / 1000;

export function planSeamTrim(a: SeamTrimInput): SeamTrimResult {
  const { src, side } = a;
  const none: SeamTrimResult = { deltaSec: 0, mode: null, plan: null };
  if (!(src.endSec > src.startSec)) return none;
  const cutLen = src.endSec - src.startSec;
  let d = a.deltaSec;

  if (side === "start") {
    if (d < 0) {
      // Cut more: eat into the kept span that plays right before the seam,
      // leaving at least a usable piece of it.
      const prev = [...a.spans].reverse().find((s) => s.srcIn < src.startSec - 1e-6);
      if (prev === undefined) return none;
      const anchor = Math.min(src.startSec, prev.srcOut);
      const room = Math.max(0, anchor - prev.srcIn - SEAM_MIN_PIECE_SEC);
      d = Math.max(d, -room);
      if (d > -0.005) return none;
      return {
        deltaSec: d,
        mode: "cut",
        plan: { kind: "resize", index: a.index, src: { startSec: round3(anchor + d), endSec: src.endSec } },
      };
    }
    d = Math.min(d, cutLen);
    if (d < 0.005) return none;
    const startSec = round3(src.startSec + d);
    if (src.endSec - startSec < SEAM_MIN_PIECE_SEC) {
      return { deltaSec: d, mode: "restore", plan: { kind: "remove", index: a.index } };
    }
    return { deltaSec: d, mode: "restore", plan: { kind: "resize", index: a.index, src: { startSec, endSec: src.endSec } } };
  }

  if (d > 0) {
    const next = a.spans.find((s) => s.srcOut > src.endSec + 1e-6);
    if (next === undefined) return none;
    const anchor = Math.max(src.endSec, next.srcIn);
    const room = Math.max(0, next.srcOut - anchor - SEAM_MIN_PIECE_SEC);
    d = Math.min(d, room);
    if (d < 0.005) return none;
    return {
      deltaSec: d,
      mode: "cut",
      plan: { kind: "resize", index: a.index, src: { startSec: src.startSec, endSec: round3(anchor + d) } },
    };
  }
  d = Math.max(d, -cutLen);
  if (d > -0.005) return none;
  const endSec = round3(src.endSec + d);
  if (endSec - src.startSec < SEAM_MIN_PIECE_SEC) {
    return { deltaSec: d, mode: "restore", plan: { kind: "remove", index: a.index } };
  }
  return { deltaSec: d, mode: "restore", plan: { kind: "resize", index: a.index, src: { startSec: src.startSec, endSec } } };
}
