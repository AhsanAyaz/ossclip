import type { SceneCue } from "@ossclip/core/browser";

/**
 * The graphics OFF switch's gate (`graphicsHidden`, 2026-11-30), pure so the
 * back-compat polarity is testable without a browser: only a literal `true`
 * hides — a pre-feature render-props.json (no key) and anything malformed
 * keep their graphics, the `showCaptions` posture. Hidden means plain takes
 * only, and no image overlays.
 */
export function graphicsOff(graphicsHidden: unknown): boolean {
  return graphicsHidden === true;
}

export function visibleSceneCues<C extends Pick<SceneCue, "kind">>(cues: readonly C[], graphicsHidden: unknown): readonly C[] {
  return graphicsOff(graphicsHidden) ? cues.filter((c) => c.kind === "plain") : cues;
}
