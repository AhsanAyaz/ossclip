import { describe, expect, it } from "vitest";
import { planSeamTrim } from "../src/seamTrim";

// Source 0..30; the user's cut removed 10..12. Kept spans on the preview clock:
// 0..10 → 0..10, 12..30 → 10..28.
const spans = [
  { srcIn: 0, srcOut: 10, outIn: 0, outOut: 10 },
  { srcIn: 12, srcOut: 30, outIn: 10, outOut: 28 },
];
const base = { index: 3, src: { startSec: 10, endSec: 12 }, spans };

describe("planSeamTrim (cut seam handles, 2026-11-30)", () => {
  it("start grip left cuts more of what plays before the seam", () => {
    const r = planSeamTrim({ ...base, side: "start", deltaSec: -0.5 });
    expect(r.mode).toBe("cut");
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 9.5, endSec: 12 } });
  });

  it("start grip right brings the head of the cut back", () => {
    const r = planSeamTrim({ ...base, side: "start", deltaSec: 0.4 });
    expect(r.mode).toBe("restore");
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 10.4, endSec: 12 } });
  });

  it("end grip left brings the tail back — 'mid-flight' under a graphic", () => {
    const r = planSeamTrim({ ...base, side: "end", deltaSec: -0.25 });
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 10, endSec: 11.75 } });
  });

  it("end grip right cuts more of what follows", () => {
    const r = planSeamTrim({ ...base, side: "end", deltaSec: 1 });
    expect(r.mode).toBe("cut");
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 10, endSec: 13 } });
  });

  it("restoring all but a sliver restores the whole cut", () => {
    expect(planSeamTrim({ ...base, side: "start", deltaSec: 1.8 }).plan).toEqual({ kind: "remove", index: 3 });
    expect(planSeamTrim({ ...base, side: "end", deltaSec: -5 }).plan).toEqual({ kind: "remove", index: 3 });
  });

  it("cutting more leaves at least a usable piece of the neighbouring span", () => {
    const r = planSeamTrim({ ...base, side: "start", deltaSec: -50 });
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 0.3, endSec: 12 } });
    const e = planSeamTrim({ ...base, side: "end", deltaSec: 50 });
    expect(e.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 10, endSec: 29.7 } });
  });

  it("cutting more across an automatic removal starts from the kept material", () => {
    // An automatic silence removed 9..10 too: the material before the seam ends at 9.
    const gap = [
      { srcIn: 0, srcOut: 9, outIn: 0, outOut: 9 },
      { srcIn: 12, srcOut: 30, outIn: 9, outOut: 27 },
    ];
    const r = planSeamTrim({ ...base, spans: gap, side: "start", deltaSec: -0.5 });
    expect(r.plan).toEqual({ kind: "resize", index: 3, src: { startSec: 8.5, endSec: 12 } });
  });

  it("no neighbour, no cut-more; a tiny move is no edit", () => {
    expect(planSeamTrim({ ...base, spans: [spans[1]!], side: "start", deltaSec: -1 }).plan).toBeNull();
    expect(planSeamTrim({ ...base, side: "end", deltaSec: 0.001 }).plan).toBeNull();
  });
});
