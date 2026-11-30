import { describe, expect, it } from "vitest";
import { MIN_PIECE_SEC, planTakeTrim, touchingCut } from "../src/takeTrim";

/** A take on the preview clock 10..20, whose source starts at 30 (so 40 at its end). */
const take = { startSec: 10, endSec: 20 };
const base = { take, takeSrcStart: 30 };
const userCut = (s: number, e: number) => ({ startSec: 0, endSec: 0, src: { startSec: s, endSec: e } });

describe("planTakeTrim (take trim handles, 2026-11-30)", () => {
  it("end edge inward with no cut beside it adds a source-anchored cut for the trimmed tail", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 19.2, cuts: [] });
    expect(r.endSec).toBe(19.2);
    expect(r.plan).toEqual({ kind: "add", startSec: 19.2, endSec: 20, src: { startSec: 39.2, endSec: 40 } });
  });

  it("start edge inward adds a cut for the trimmed head", () => {
    const r = planTakeTrim({ ...base, edge: "start", wantSec: 10.5, cuts: [] });
    expect(r.plan).toEqual({ kind: "add", startSec: 10, endSec: 10.5, src: { startSec: 30, endSec: 30.5 } });
  });

  it("end edge inward next to the user's cut GROWS that cut instead of adding one", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 19, cuts: [userCut(40, 45)] });
    expect(r.plan).toEqual({ kind: "resize", index: 0, src: { startSec: 39, endSec: 45 } });
  });

  it("finds the cut across an absorbed scrap (its stored start up to TOUCH_SEC past the edge)", () => {
    expect(touchingCut([userCut(40.22, 45)], "end", 40)).toBe(0);
    expect(touchingCut([userCut(40.5, 45)], "end", 40)).toBeNull();
  });

  it("end edge outward SHRINKS the user's cut — the 'mid-flight' fix as a gesture", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 20.25, cuts: [userCut(40, 45)] });
    expect(r.endSec).toBe(20.25);
    expect(r.plan).toEqual({ kind: "resize", index: 0, src: { startSec: 40.25, endSec: 45 } });
  });

  it("outward past the cut's end clamps there and restores the whole cut", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 30, cuts: [userCut(40, 45)] });
    expect(r.endSec).toBe(25);
    expect(r.plan).toEqual({ kind: "remove", index: 0 });
  });

  it("outward with no user cut beside the edge does nothing (an automatic removal is the chips' job)", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 21, cuts: [] });
    expect(r.endSec).toBe(20);
    expect(r.plan).toBeNull();
  });

  it("inward never leaves less than MIN_PIECE_SEC of the take", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 5, cuts: [] });
    expect(r.endSec).toBeCloseTo(10 + MIN_PIECE_SEC, 9);
  });

  it("start edge outward shrinks a cut that ends at the take's start", () => {
    const r = planTakeTrim({ ...base, edge: "start", wantSec: 9.5, cuts: [userCut(25, 30)] });
    expect(r.plan).toEqual({ kind: "resize", index: 0, src: { startSec: 25, endSec: 29.5 } });
  });

  it("ignores legacy cuts with no source range", () => {
    const r = planTakeTrim({ ...base, edge: "end", wantSec: 19, cuts: [{ startSec: 20, endSec: 25 }] });
    expect(r.plan?.kind).toBe("add");
  });
});
