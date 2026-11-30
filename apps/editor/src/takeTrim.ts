/**
 * Trim handles on TAKES (2026-11-30) — the pure decision half; Timeline.tsx
 * owns the gesture. A take is "what is left between the cuts", so it has no
 * edges of its own to store: trimming one EDITS THE CUT beside it.
 *
 *  - Inward (the take gets shorter): the material between the old and new
 *    edge is cut. If one of the user's own source-anchored cuts already
 *    touches that edge, it GROWS (one decision stays one entry, and its
 *    "Restore cut" seam keeps meaning the whole thing); otherwise a new
 *    source-anchored cut is added.
 *  - Outward (the take gets longer): only into one of the user's cuts, which
 *    SHRINKS — and goes away entirely if nothing of it is left. An automatic
 *    removal is not resized here: a "kept" veto restores a whole removal,
 *    never part of one, and the lane chips already do that.
 *
 * Every write is on the SOURCE clock (`src`), so a trim survives later cuts
 * the way every source-anchored cut does (retime-preview.ts). A take never
 * straddles a cut (fill.ts), so inside one the source second is its source
 * start plus the offset — exact, not an approximation.
 */
import type { OverrideDoc } from "@ossclip/core/browser";

type UserCut = OverrideDoc["cuts"][number];

/** A user cut whose edge is within this of the take's edge touches it: the
 * absorbed-scrap rule (recut.ts MIN_KEEP_ISLAND_SEC) can leave up to that
 * much between a cut's stored start and where the take now ends. */
export const TOUCH_SEC = 0.31;
/** The least a trimmed take keeps, and the least a shrunk cut keeps before
 * it is removed instead (the editor's split floor, SPLIT_MIN_PIECE_SEC). */
export const MIN_PIECE_SEC = 0.3;

export interface TakeTrimInput {
  edge: "start" | "end";
  /** The take on the preview clock. */
  take: { startSec: number; endSec: number };
  /** Source second of the take's start (the take is linear in source). */
  takeSrcStart: number;
  /** Where the pointer wants the dragged edge, preview clock. */
  wantSec: number;
  cuts: readonly UserCut[];
}

export type TakeTrimPlan =
  | { kind: "add"; startSec: number; endSec: number; src: { startSec: number; endSec: number } }
  | { kind: "resize"; index: number; src: { startSec: number; endSec: number } }
  | { kind: "remove"; index: number };

export interface TakeTrimResult {
  /** The take's edges as the drag shows them (clamped). */
  startSec: number;
  endSec: number;
  plan: TakeTrimPlan | null;
}

const round3 = (s: number): number => Math.round(s * 1000) / 1000;

/** The user cut that touches the take's edge, by index into `cuts`. */
export function touchingCut(
  cuts: readonly UserCut[],
  edge: "start" | "end",
  edgeSrc: number,
): number | null {
  let best: number | null = null;
  let bestGap = Infinity;
  cuts.forEach((c, i) => {
    if (c.src === undefined || !(c.src.endSec > c.src.startSec)) return;
    // End edge: a cut starting at or just after it. Start edge: one ending
    // at or just before it.
    const gap = edge === "end" ? c.src.startSec - edgeSrc : edgeSrc - c.src.endSec;
    if (gap >= -0.002 && gap <= TOUCH_SEC && gap < bestGap) {
      best = i;
      bestGap = gap;
    }
  });
  return best;
}

export function planTakeTrim(a: TakeTrimInput): TakeTrimResult {
  const { take, edge } = a;
  const srcAt = (out: number): number => a.takeSrcStart + (out - take.startSec);
  const edgeOut = edge === "end" ? take.endSec : take.startSec;
  const edgeSrc = srcAt(edgeOut);
  const touch = touchingCut(a.cuts, edge, edgeSrc);
  const cut = touch === null ? undefined : a.cuts[touch];

  // How far the edge may go. Inward: keep MIN_PIECE_SEC of the take.
  // Outward: only into a touching user cut, at most all of it.
  let want = a.wantSec;
  if (edge === "end") {
    const minOut = take.startSec + MIN_PIECE_SEC;
    const maxOut = cut?.src ? take.endSec + (cut.src.endSec - edgeSrc) : take.endSec;
    want = Math.min(Math.max(want, minOut), maxOut);
  } else {
    const maxOut = take.endSec - MIN_PIECE_SEC;
    const minOut = cut?.src ? take.startSec - (edgeSrc - cut.src.startSec) : take.startSec;
    want = Math.min(Math.max(want, minOut), maxOut);
  }
  const shown =
    edge === "end" ? { startSec: take.startSec, endSec: want } : { startSec: want, endSec: take.endSec };
  if (Math.abs(want - edgeOut) < 0.005) return { ...shown, plan: null };

  const newSrc = round3(srcAt(want));
  if (cut?.src && touch !== null) {
    const src = edge === "end" ? { startSec: newSrc, endSec: cut.src.endSec } : { startSec: cut.src.startSec, endSec: newSrc };
    // Shrunk below a usable piece: the cut goes (Restore, not a sliver).
    if (src.endSec - src.startSec < MIN_PIECE_SEC) return { ...shown, plan: { kind: "remove", index: touch } };
    return { ...shown, plan: { kind: "resize", index: touch, src } };
  }
  // No cut beside this edge: only inward is possible (clamped above).
  const src =
    edge === "end"
      ? { startSec: newSrc, endSec: round3(edgeSrc) }
      : { startSec: round3(edgeSrc), endSec: newSrc };
  if (!(src.endSec > src.startSec)) return { ...shown, plan: null };
  const out = edge === "end" ? { startSec: want, endSec: take.endSec } : { startSec: take.startSec, endSec: want };
  return { ...shown, plan: { kind: "add", ...out, src } };
}
