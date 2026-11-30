import { describe, expect, it } from "vitest";
import { absorbKeepIslands, applyUserCuts, MIN_KEEP_ISLAND_SEC } from "../src/recut";
import { OverrideDocSchema } from "../src/overrides";
import { TimeMap } from "../src/timemap";
import type { Segment } from "../src/schema";

const keep = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "keep" });
const silence = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "silence", confidence: 0.9 });
const user = (srcIn: number, srcOut: number): Segment => ({ srcIn, srcOut, kind: "remove", reason: "user", confidence: 1 });

describe("absorbKeepIslands (AMA reel 1:03, 2026-11-30)", () => {
  it("a 0.22 s keep between a silence cut and a user cut joins the user's cut", () => {
    const r = absorbKeepIslands([keep(112.9, 119.14), silence(119.14, 128.11), keep(128.11, 128.333), user(128.333, 135.384), keep(136.44, 140.4)]);
    expect(r.cutlist[2]).toEqual(user(128.11, 128.333));
    expect(r.absorbed).toEqual([keep(128.11, 128.333)]);
  });

  it("leaves an island between two AUTOMATIC removals alone (cleanup's business)", () => {
    const list = [keep(0, 5), silence(5, 6), keep(6, 6.2), silence(6.2, 7), keep(7, 10)];
    expect(absorbKeepIslands(list)).toEqual({ cutlist: list, absorbed: [] });
  });

  it("leaves a keep at MIN_KEEP_ISLAND_SEC or longer, and keeps at the edges", () => {
    const list = [keep(0, 0.1), user(0.1, 2), keep(2, 2 + MIN_KEEP_ISLAND_SEC), user(2.3, 3), keep(3, 3.1)];
    expect(absorbKeepIslands(list).absorbed).toEqual([]);
  });

  it("applyUserCuts absorbs the island the user's cut leaves, and says so", () => {
    const cutlist = [keep(0, 10), silence(10, 12), keep(12, 20)];
    // The user's cut starts 0.2 s after the silence ends — whisper's late stamp.
    const doc = OverrideDocSchema.parse({ cuts: [{ startSec: 10.2, endSec: 13, src: { startSec: 12.2, endSec: 15 } }] });
    const r = applyUserCuts(doc, cutlist, new TimeMap(cutlist), null);
    expect(r.map.toOutput(12.1)).toBeNull();
    expect(r.reports.some((l) => /kept scrap 12\.000–12\.200s/.test(l))).toBe(true);
  });
});
