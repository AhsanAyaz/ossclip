import { describe, expect, it } from "vitest";
import { graphicsOff, visibleSceneCues } from "../src/graphics-visibility";

describe("graphicsHidden (ProductionComposition's graphics gate, 2026-11-30)", () => {
  const cues = [
    { id: "take-0", kind: "plain" as const },
    { id: "shot-s1", kind: undefined },
    { id: "take-1", kind: "plain" as const },
  ];

  it("a pre-feature render-props.json keeps its graphics", () => {
    const old = JSON.parse('{"videoFileName":"take.mp4"}') as { graphicsHidden?: boolean };
    expect(graphicsOff(old.graphicsHidden)).toBe(false);
    expect(visibleSceneCues(cues, old.graphicsHidden)).toBe(cues);
  });

  it("only a literal true hides — malformed falls back to visible", () => {
    expect(graphicsOff(true)).toBe(true);
    for (const v of [false, undefined, "yes", 1]) expect(graphicsOff(v)).toBe(false);
  });

  it("hidden keeps the plain takes, in order, and drops every graphic", () => {
    expect(visibleSceneCues(cues, true).map((c) => c.id)).toEqual(["take-0", "take-1"]);
  });
});
