import { describe, expect, it } from "vitest";
import { sfxSceneIds, storyboardSfxSheet } from "../src/producer/sfx";

const shot = (startWord: number, endWord: number, idea: string, kept = true) => ({ startWord, endWord, idea, kept });

describe("storyboardSfxSheet (sfx on storyboard runs, 2026-11-30)", () => {
  it("one talking-head moment per kept shot, in word order", () => {
    const sheet = storyboardSfxSheet([shot(42, 74, "envelopes fly"), shot(31, 41, "a robot"), shot(80, 90, "gone", false)], "AMA reel")!;
    expect(sheet.hook).toBe("AMA reel");
    expect(sheet.moments.map((m) => [m.startWord, m.endWord, m.sceneKind])).toEqual([
      [31, 41, "none"],
      [42, 74, "none"],
    ]);
    expect(sheet.moments[0]!.purpose).toBe("drawn animation enters: a robot");
  });

  it("offers no scene-N ids — a storyboard never mints them", () => {
    expect(sfxSceneIds(storyboardSfxSheet([shot(1, 5, "x")])!)).toEqual([]);
  });

  it("caps long ideas to the beat-sheet limits", () => {
    const m = storyboardSfxSheet([shot(1, 5, "a".repeat(300))])!.moments[0]!;
    expect(m.purpose.length).toBeLessThanOrEqual(100);
    expect(m.onScreenCopy.length).toBeLessThanOrEqual(60);
  });

  it("null with no kept shot", () => {
    expect(storyboardSfxSheet([shot(1, 5, "x", false)])).toBeNull();
  });
});
