import { z } from "zod/v4";
import { ColorGradeSchema } from "./color-grade";
import {
  HexColorSchema,
  LayoutSchema,
  SceneAnchorSchema,
  SceneComponentIdSchema,
  ThemeOverrideSchema,
  ThemeSchema,
  defaultTheme,
  type SceneAnchor,
  type SceneCue,
  type SceneComponentId,
  type Theme,
} from "./scene-schema";
import {
  OverlayEntrySnapshotSchema,
  OverlayPlacementSchema,
  OverlayRectSchema,
  RemovalReasonSchema,
  type OverlayEntrySnapshot,
  type OverlayPlacement,
  type ProductionSfx,
  type Word,
} from "./schema";
import type { TimeMap } from "./timemap";
import { resolveOverlayCues } from "./overlay-cues";
import { SCENE_REGISTRY, clipSpeed, resolveSceneProps } from "./scene-registry";
import { ITEM_LEAD_SEC, maxCueSec, wordOutputStart } from "./assemble";
import { resolveItemWords, revealItemTexts, type RevealItem } from "./reveal-match";
import { keepsBoxAcross } from "./framing";
import { AddedSceneSchema, isAddedKey } from "./added-scenes";
import { normalizeTakeLooks } from "./take-looks";
import {
  captionKeyFor,
  CaptionThemeIdSchema,
  type CaptionLine,
  type CaptionThemeId,
  type CaptionWord,
} from "./captions";

export { captionKeyFor, type CaptionThemeId };

/**
 * The user's edit layer (SPEC: direct manipulation).
 *
 * Kept in its OWN file, never in production.json: that document is derived and
 * every `produce` run overwrites it, so a user layer stored there would
 * evaporate on the next run. Separation is what lets the producer re-roll
 * `props` while hand edits survive — the merge rule from BRAINSTORM §4.6.
 */

export const ElementTransformSchema = z.object({
  dx: z.number().optional(),
  dy: z.number().optional(),
  scale: z.number().positive().optional(),
  /**
   * The element is deleted — SOFTLY (PLAN Task 2, one level down from
   * `SceneOverrideSchema.hidden` below): `editStyle`
   * (packages/scenes/src/editable.ts) suppresses it at the one chokepoint
   * every component's leaf renders its edit style through, so no
   * per-component change is needed and the remaining siblings close the
   * gap on their own — the same delete semantics a whole SCENE gets,
   * scoped to one of its elements. The backing array
   * (`props.messages`/`lines`/`nodes`/`items`) is never touched — ids are
   * positional, so hiding `message-1` can't renumber `message-2` out from
   * under its own edits.
   */
  hidden: z.boolean().optional(),
});
export type ElementTransform = z.infer<typeof ElementTransformSchema>;

/**
 * A pinned scene window, in one of two clocks — the last unconverted
 * old-clock field in the doc (source-anchoring audit, 2026-08-26).
 *
 *   {startSec, endSec} — LEGACY: absolute OUTPUT seconds on the clock of the
 *     LAST RENDER. Semantics unchanged, and it stays in
 *     `remapOverridesThroughRecut`'s hands: a re-cut moves those numbers.
 *   {srcStart, srcEnd} — SOURCE seconds, the §155 principle ("key on the
 *     property the disruption cannot move") that `cuts[].src`,
 *     `cleanup.kept`, `splits[].src` and the caption keys already anchor on.
 *     RECUT-IMMUNE by construction: the remap passes it through untouched,
 *     and it is resolved onto whichever clock is in hand by
 *     `resolveTimingPin`.
 *
 * The same DELIBERATE divergence `SplitSchema.src` claims applies here: the
 * editor MAY write the src shape. A cut is a RANGE over props the editor did
 * not compute; a pinned window is a pair of POINTS on a clock the editor
 * holds exactly — the drag preview's own clock, converted at the gesture
 * (`previewClockMappers.toSourceSec` under a live veto,
 * `mapFromKeptSpans(spans).toSource` otherwise). That gesture-time
 * conversion IS the fix: with a veto live, the preview seconds spoke the
 * LIVE clock while `timing` spoke the last render's, so a dragged block was
 * stored seconds from where it was dropped and snapped back (or vanished) on
 * the next derive.
 *
 * No third shape and no dual-write: one of these is authoritative, and a
 * doc that recorded both would need a rule for which clock wins after a
 * re-cut moved only one of them.
 */
export const SceneTimingSchema = z.union([
  z.object({
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
  }),
  // `.finite()` stated rather than assumed, `SplitSchema`'s reasoning: an
  // overflowing literal (`1e400`) parses to Infinity, and a non-finite
  // source second would resolve through `TimeMap` into a window nothing can
  // render.
  z
    .object({
      srcStart: z.number().finite().nonnegative(),
      srcEnd: z.number().finite().nonnegative(),
    })
    // Ordered, because unlike the legacy arm there is no downstream clamp
    // that could rescue it: `resolveTimingPin` maps both edges through the
    // same map, so an inverted pair stays inverted and reaches `SceneLayer`,
    // which assumes increasing windows.
    .refine((t) => t.srcEnd > t.srcStart, { message: "srcEnd must be after srcStart" }),
]);
export type SceneTiming = z.infer<typeof SceneTimingSchema>;

/** The src-anchored arm of `SceneTimingSchema` — a guard, so no consumer
 * re-derives the discriminant (and gets it subtly wrong on a doc where a
 * legacy entry happens to carry an extra key). */
export function isSrcTiming(timing: SceneTiming): timing is { srcStart: number; srcEnd: number } {
  return "srcStart" in timing;
}

export const SceneOverrideSchema = z.object({
  /** Merged over the producer's props, key by key. */
  props: z.record(z.string(), z.unknown()).default({}),
  /** Per-element nudges, keyed by the component's `data-edit-id`. */
  elements: z.record(z.string(), ElementTransformSchema).default({}),
  /**
   * An absolute window. Setting this PINS the scene: it stops tracking the
   * words it was anchored to, which is why the UI has to say so out loud.
   * `SceneTimingSchema` above owns which clock the numbers speak.
   */
  timing: SceneTimingSchema.optional(),
  /**
   * Component/layout swaps (design spec Scope: v1 in-scope). Optional — most
   * scenes never touch these — and validated against the same enums the
   * producer itself is constrained to, so an override can't name a component
   * or layout that doesn't exist in the registry.
   */
  component: SceneComponentIdSchema.optional(),
  layout: LayoutSchema.optional(),
  /**
   * How the VIDEO sits inside this scene's slot, when the automatic
   * face-aware crop gets it wrong.
   *
   * The motivating case: a `pip-bubble` fed a portrait canvas is cover-cropped
   * width-first, which puts the head at ~120% of the circle's diameter — and
   * that ratio is fixed no matter how large the bubble is, so no constant can
   * fix it. Zooming out inside a round mask would leave crescent gaps, so the
   * automatic path leaves it and this is the escape hatch: `scale` below 1
   * shows more of the source (the gap fills with the stage backdrop), `dy`
   * nudges the crop up or down.
   *
   * Deliberately per SCENE, not global: it is a property of one layout meeting
   * one moment's framing, which is exactly what the editor is for.
   */
  video: z
    .object({
      scale: z.number().positive().max(4).optional(),
      dy: z.number().optional(),
      dx: z.number().optional(),
      /** `false` switches the automatic idle-zoom layer off for this scene. */
      autoZoom: z.boolean().optional(),
      /**
       * Audio gain for this window's footage, 1 = as recorded (field report
       * 2026-08-31: one concatenated clip was recorded quieter than the
       * rest). Lives inside `video` on purpose — it is a property of this
       * window's playback, and the key already merges per scene, inherits
       * across split halves, and has patch/clear plumbing. Except a flagged
       * take half (take-framing-identity P1): it inherits no `video` at all,
       * `volume` included — the piece's `volume` is copied onto the half when
       * the split is flagged instead (⌘B, or produce's legacy migration), so
       * muting the root afterwards leaves the other pieces audible. 0 mutes. Above 1
       * amplifies — in the render via allowAmplificationDuringRender, and in
       * the preview via the Player's own WebAudio gain (Remotion ≥4.0.5xx,
       * use-amplification). Max 4: a field clip arrived quiet enough that 2x
       * did not reach its neighbours (2026-08-31); past 4x you are boosting
       * noise floor, not speech.
       */
      volume: z.number().min(0).max(4).optional(),
    })
    .optional(),
  /**
   * The pip bubble's mask roundness and placement (R14 §52) — mirrors
   * `SceneCueSchema.pip`, validated here because this is the hand-editable
   * layer. Per scene like `video`: it is one bubble meeting one moment's
   * staging. Ignored unless the scene's resolved layout is `pip-bubble`, so
   * it survives a layout round-trip instead of bending other layouts.
   */
  pip: z
    .object({
      cornerRadius: z.number().min(0).max(1).optional(),
      x: z.number().min(0).max(1).optional(),
      y: z.number().min(0).max(1).optional(),
    })
    .optional(),
  /**
   * Vertical centre for this scene's captions (R15 §56). NOT part of the
   * top-level `captions` key — that one is the caption TEXT retype map,
   * keyed per word; position is a property of the SCENE, where the timeline
   * selection can address it and "apply to all" can fan it out.
   */
  captionY: z.number().min(0).max(1).optional(),
  /** Caption size multiplier (R16 §64) — same per-scene, fan-out-able shape
   * as `captionY`, and the same reasoning for living on the scene. */
  captionScale: z.number().min(0.2).max(3).optional(),
  /**
   * Background colour behind this graphic when its layout paints the solid
   * backdrop (backdrop-color §1). Hex only, parsed not coerced: the swatch
   * writes `#rrggbb`, and a hand-edited `red` must fail loudly rather than
   * render some other colour. Stored whatever the layout (call 4); split
   * halves inherit it through `effectiveOverride` like `captionScale`.
   */
  backdropColor: HexColorSchema.optional(),
  /**
   * The graphic slot, reshaped by hand (PLAN 2026-07-31 Task 2) — frame
   * fractions like every other rect. Validated HERE even though
   * `SceneCueSchema.graphicRect` is not: this one is hand-editable user
   * data, and §35's lesson is that validators are the constraint. The
   * renderer additionally clamps into the platform-safe area at draw time.
   */
  graphicRect: z
    .object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0.08).max(1),
      h: z.number().min(0.05).max(1),
    })
    .optional(),
  /**
   * The word range of the cue this edit was made against, stamped by the
   * editor at save time (stampSceneAnchors). This is the edit's IDENTITY
   * across a re-plan: ids are positional (`scene-${i}`) and a re-plan can
   * hand an id to a different moment — matching on the anchor instead is
   * what stops that edit landing there silently (handoff-edit-anchoring).
   * Optional: docs written before this field keep id-only behaviour, the
   * same no-retroactive-protection posture §137 took for captions.
   */
  anchor: SceneAnchorSchema.optional(),
  /**
   * The scene is deleted — SOFTLY (PLAN 2026-07-30 Task C): the cue drops
   * from the render (`dropHiddenCues`) and its window becomes a plain take,
   * but the plan still has the scene and the timeline shows a restorable
   * ghost. Restore DELETES this key rather than writing `false`, matching
   * `clearVideo`/`clearTiming`: an explicit `hidden: false` would still be
   * an override with nothing to say.
   */
  hidden: z.boolean().optional(),
  /**
   * Word timing for a list graphic's items (graphic-editor-modal §2).
   * PRESENT is the switch, even with every pin null: absent, the graphic
   * renders exactly as before this key existed (AG1). One entry per item,
   * in item order: null is auto (matched from its text on every resolve,
   * never stored, so an edited text re-finds its word, G3); a pin is the
   * chosen word's SOURCE start, recut-immune like `splits[].src`, plus the
   * item's text when pinned, so a pin whose item has since changed is
   * recognised and dropped to auto instead of landing on the wrong item.
   * `component` names what the pins were made for: a swap turns them all
   * auto, and the marker stays so swapping back restores them (§3 step 2).
   * A plain string, not the component enum, `AddedSceneSchema`'s reasoning:
   * a component that leaves the registry must not fail the parse of the
   * whole doc. Resolved by `resolveItemTimings`. Named apart from
   * BulletList's own `props.items`.
   */
  itemPins: z
    .object({
      component: z.string(),
      pins: z.array(
        z.union([
          z.null(),
          z.object({
            // `.finite()` stated, `SplitSchema`'s reasoning (`1e400`).
            src: z.number().finite().nonnegative(),
            text: z.string(),
          }),
        ]),
      ),
    })
    .optional(),
});
export type SceneOverride = z.infer<typeof SceneOverrideSchema>;

/**
 * One retyped caption word (PLAN 2026-07-29 Task 7, scope (a) — decided with
 * the author: 1:1 in-place retype, timing untouched).
 *
 * Keyed by the word's SOURCE time since §137 (`captionKeyFor` below — the
 * original positional key is what a user cut broke), GUARDED by the text that
 * was there when the edit was made — the same verification-anchor pattern as
 * `AppliedRepair.heard` (§17). Captions are derived (repaired transcript
 * through the TimeMap), so a changed cleanup level or repair set can still
 * re-word the stream under an anchor that survived; the guard means a stale
 * edit is DROPPED WITH A LOG rather than silently landing on the wrong word.
 */
export const CaptionEditSchema = z.object({
  /** The replacement text. */
  text: z.string().min(1).max(80),
  /** The word this edit replaced — the stale-index guard. */
  was: z.string(),
});
export type CaptionEdit = z.infer<typeof CaptionEditSchema>;

/**
 * A free-text rewrite of a contiguous caption word RUN (2026-08-18) — the one
 * deliberate relaxation of the 1:1 retype contract, for range edits only.
 * Single-word retype (`CaptionEditSchema` above) is untouched, and
 * `transcript.words` is NEVER spliced — scene anchors are raw indices into it
 * — so everything happens on the derived `CaptionLine[]`
 * (`applyCaptionRangeEdits` below).
 *
 * Endpoints are anchored by §137 source-time keys (`captionKeyFor`), so a
 * user cut elsewhere cannot shift the run. `was` is the NFC-normalized,
 * space-joined BASE text of the run — the `captionEditWas` base-truth rule,
 * run-wide: the reducer scrubs every per-word retype inside the interval in
 * the same commit that stores the entry, so the run `applyCaptionRangeEdits`
 * reads at apply time IS the base run, and a live (post-retype) join would
 * fail the guard forever. A WHOLE-RUN stale guard: if any word in the run is
 * re-worded or cut later, the entire edit is reported dropped, never
 * partially guessed at. Identity is the `(fromKey, toKey)`
 * pair — retyping the run back to its `was` DELETES the entry (the
 * clearVideo/`patchCaption` rule). An array like `cuts`, `.default([])` so
 * every pre-existing overrides.json parses byte-identically. NEVER
 * legacy-keyed: the field postdates §137, so `migrateCaptionKeys` must not
 * process it — there are no positional range edits to upgrade.
 */
export const CaptionRangeEditSchema = z.object({
  fromKey: z.string().regex(/^w\d+$/),
  toKey: z.string().regex(/^w\d+$/),
  text: z.string().min(1).max(400),
  was: z.string(),
});
export type CaptionRangeEdit = z.infer<typeof CaptionRangeEditSchema>;

/**
 * The `was` a caption edit should store (R15 §59). The FIRST edit's `was` is
 * the base truth (the word as transcribed); every later re-edit of the same
 * index sees the LIVE (already-edited) text, and storing that as `was` would
 * make `applyCaptionEdits`' stale-guard drop the edit against the base lines.
 * Preserving the existing entry's `was` keeps the guard anchored to the base
 * — and makes "retyped back to the original" detectable, which is when the
 * override should clear entirely.
 */
export function captionEditWas(
  captions: Record<string, CaptionEdit>,
  key: string,
  seen: string,
): string {
  return captions[key]?.was ?? seen;
}

/**
 * The `was` a RANGE edit should store — `captionEditWas` for the
 * `(fromKey, toKey)` pair. The first edit's `was` is the base truth; a
 * re-edit of the SAME run (its endpoints are re-minted verbatim, see
 * `applyCaptionRangeEdits`' srcStart minting) sees the LIVE, already-rewritten
 * text, and storing that as `was` would stale the guard against the base
 * lines the next apply runs on. Preserving the existing pair's `was` keeps
 * the guard anchored to the base — and makes "retyped back to the original"
 * detectable, which is when the entry should clear entirely.
 */
export function captionRangeEditWas(
  rangeEdits: readonly CaptionRangeEdit[],
  fromKey: string,
  toKey: string,
  seen: string,
): string {
  return rangeEdits.find((e) => e.fromKey === fromKey && e.toKey === toKey)?.was ?? seen;
}

/**
 * The id a pre-§137 split gets when it is upgraded: the output milliseconds of
 * whatever `at` the file holds NOW.
 *
 * Load-bearing for the migration — a saved doc hiding `scene-0@600` should
 * still match that half after the upgrade — but ONLY for a doc that has not
 * already been through a re-anchoring produce run, and the distinction is not
 * cosmetic (final review, Important 3). `at` is the one thing a re-cut moves,
 * so on a doc the §137 bug already damaged this reproduces the CURRENT time,
 * not the original: the field workdir's live `overrides.json` holds
 * `splits: [0]`, mints id `"0"`, and its saved `scene-0@600` matches nothing.
 * There is no better derivation available — the original ms is genuinely gone
 * from a re-anchored file, and nothing on disk records it — so the honest
 * statement is that a doc damaged BEFORE this fix landed cannot recover its
 * split-half overrides, and only `overrides.json.bak` can (which is why
 * `produce`'s write gate must not spend it; final review, Critical 2).
 */
export function legacySplitId(at: number): string {
  return String(Math.round(at * 1000));
}

export const SplitSchema = z.union([
  // `.finite()` is stated rather than assumed. JSON has no Infinity literal
  // but an overflowing one (`1e400`) parses to it, and a non-finite `at`
  // would derive `id: "Infinity"` — one shared name for every such split,
  // the same garbage-derived-key failure `captionKeyFor` refuses for caption
  // words. zod v4's `z.number()` already rejects non-finite where v3's did
  // not, so this is a requirement written down at the site instead of a
  // default that has already changed once underneath this file.
  //
  // `src` (cut-review rework, 2026-08-26) is the split's SOURCE second — the
  // §155 principle ("key on the property the disruption cannot move")
  // applied to splits, the way `cuts[].src`, `cleanup.kept` and the caption
  // keys already anchor. `src` itself is recut-immune — no re-cut ever
  // rewrites it. `at` is "output time on the last render's clock"
  // (split-positions-by-source D1): `remapOverridesThroughRecut` moves it
  // through every re-cut, three ways (R8-1) — unchanged while `src` sits in
  // removed material, re-derived from `src` on the run that restores it,
  // `remapPoint` otherwise. Each split then cuts in exactly ONE pass (D2):
  // pass 1 cuts graphics at `at`, and a split that landed there (and whose
  // piece survived, R8-4) never cuts again; every other split cuts its take
  // at `toOutput(src)`. After both passes produce's `reconcileSplitAnchors`
  // (R7-4, R8-3) writes the anchor that did NOT cut onto the one that did —
  // `src` for a graphic split, `at` for a take split, never `at` into or out
  // of a graphic window — so the two stop disagreeing. Three shapes, all
  // meaningful:
  //   {at}       — legacy doc; produce backfills `src` once via priorMap.
  //   {at, src}  — a normal ⌘B: the editor dual-writes both.
  //   {src}      — ⌘B INSIDE revived material (a kept cleanup removal): no
  //                old-clock image exists, and none is invented.
  //
  // DELIBERATE divergence from the `cuts[].src` editor-never-writes rule:
  // the editor MAY write `splits[].src`. A cut is a RANGE drawn on props the
  // editor did not compute, resolvable only against produce's priorMap; a
  // split is a POINT on a clock the editor itself holds exactly —
  // `newMap.toSource(liveSec)` under a live veto (`livePreviewMap` builds
  // that very map client-side), `mapFromKeptSpans(spans).toSource` otherwise.
  z
    .object({
      at: z.number().finite().nonnegative().optional(),
      src: z.number().finite().nonnegative().optional(),
      id: z.string().min(1),
      // The take half this split makes OWNS its framing (take-framing-identity
      // P1): `effectiveOverride` stops layering the root's `video`/`pip` under
      // it, so reframing one piece of a split take never moves another. Set
      // by the editor's ⌘B on a plain take, which copies the framing the
      // piece had at that moment onto it first, so the flag changes nothing
      // on screen when it is written. Absent on every older split, which
      // keeps inheriting exactly as before. Ignored on graphic halves.
      ownFraming: z.boolean().optional(),
    })
    .refine((s) => s.at !== undefined || s.src !== undefined, {
      message: "a split needs `at` or `src`",
    }),
  // Legacy: a bare number, upgraded in place so every overrides.json written
  // before §137 parses and keeps its split-half overrides attached.
  z
    .number()
    .finite()
    .nonnegative()
    // `src: undefined` spelled out so both union arms share one output
    // shape — consumers read `s.src` without narrowing the arm first.
    // `ownFraming` likewise (take-framing-identity P1): a pre-§137 split
    // predates the flag, so its half inherits its root's framing as it
    // always did.
    .transform((at) => ({
      at: at as number | undefined,
      src: undefined as number | undefined,
      id: legacySplitId(at),
      ownFraming: undefined as boolean | undefined,
    })),
]);
export type Split = z.infer<typeof SplitSchema>;

/** A split resolved onto ONE clock — what `splitCues` actually consumes.
 * `resolveSplitPoints` (src-aware, needs a TimeMap) and `atSplitPoints`
 * (old-clock, no map needed) both produce this. */
export interface ResolvedSplitPoint {
  at: number;
  id: string;
}

/** The splits that carry an `at` — fresh on the last render's clock, since
 * `remapOverridesThroughRecut` moves every one through each re-cut
 * (split-positions-by-source D1) — at that `at`. A src-only split is NOT
 * here by definition; it applies via `resolveSplitPoints` on the clock the
 * map defines. The graphic pass reads it through `pass1SplitPoints`, which
 * also skips the inert ones. */
export function atSplitPoints(splits: readonly Split[]): ResolvedSplitPoint[] {
  return splits.flatMap((s) => (s.at !== undefined ? [{ at: s.at, id: s.id }] : []));
}

/**
 * The graphic pass's points (split-positions-by-source R8-2): `atSplitPoints`
 * minus every split whose `src` is in material `map` removes. Such a split
 * is INERT this run in BOTH passes (R7-3) — the remap leaves its `at`
 * untouched while `src` is gone (R8-1 row 1), so that `at` would cut a
 * graphic at a moment whose footage is not even playing; pass 2 already
 * skips it with `resolveSplitPoints`' inert report, the one report it gets.
 * No map (an unrendered workdir in the editor) filters nothing: there is no
 * clock to call anything removed on. One helper for produce's pass 1, the
 * editor's graphic pass and `ghosts.ts`, so the three cannot disagree about
 * which splits a graphic sees.
 */
export function pass1SplitPoints(splits: readonly Split[], map: TimeMap | null): ResolvedSplitPoint[] {
  const live = map === null ? splits : splits.filter((s) => s.src === undefined || map.toOutput(s.src) !== null);
  return atSplitPoints(live);
}

/**
 * Resolve every split onto the clock `map` defines. `src` wins when present
 * (the authoritative anchor); a src whose `toOutput` is null sits inside
 * material the CURRENT cut removes — the split is INERT this run, skipped
 * with a report, never clamped to a seam (`cleanup.kept`'s inert-entry
 * posture: the doc keeps it, and it wakes up when that material is kept
 * again). A src-less split passes its `at` through — meaningful only when
 * `map` IS the clock `at` speaks, which is produce's situation after
 * `remapOverridesThroughRecut` re-anchored it, and the editor's on the old
 * clock. Pass 2 only (split-positions-by-source D2): callers hand it the
 * splits that did not land in the graphic pass.
 */
export function resolveSplitPoints(
  splits: readonly Split[],
  map: TimeMap,
): { points: ResolvedSplitPoint[]; reports: string[] } {
  const points: ResolvedSplitPoint[] = [];
  const reports: string[] = [];
  for (const s of splits) {
    if (s.src !== undefined) {
      const at = map.toOutput(s.src);
      if (at === null) {
        reports.push(
          `split "${s.id}" sits in removed material (source ${s.src.toFixed(3)}s) — ` +
            `inert until that material is kept again`,
        );
        continue;
      }
      points.push({ at, id: s.id });
    } else if (s.at !== undefined) {
      points.push({ at: s.at, id: s.id });
    }
  }
  return { points, reports };
}

/**
 * A split id that no split in `existing` already holds.
 *
 * Uniqueness is load-bearing (§137): the id is the ONLY thing tying an
 * override to a split half — `splitCues` names the half `${rootId}@${id}` and
 * `dropHiddenCues` filters on that exact string — so two splits sharing an id
 * mint two cues with one name, and deleting one half deletes both, as does
 * any framing or timing edit on it.
 *
 * Decoupling `id` from `at` is what made this reachable. While the id was
 * recomputed from the time, two ids could only collide if two splits sat
 * within 0.5ms of each other, which `SPLIT_MIN_PIECE_SEC` forbids. Now a
 * split minted at 1.2s and re-anchored to 0.6s by a re-cut still holds
 * `"1200"`, so ⌘B at 1.2s again asks for an id that is taken — and
 * `addSplit`'s dedupe cannot see it, because that compares `at` and 0.6 is
 * nowhere near 1.2.
 *
 * The suffix is a COUNTER, deliberately, not a nonce or a timestamp: this
 * value is persisted in the user's `overrides.json` and names a cue, so it
 * has to be reproducible from the doc alone.
 */
export function mintSplitId(at: number, existing: readonly Split[]): string {
  const base = legacySplitId(at);
  const taken = new Set(existing.map((s) => s.id));
  if (!taken.has(base)) return base;
  // Starts at 2 so the first collision reads as "the second `1200`".
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The key an SFX edit is stored under: `${soundId}@${word}` of the PLANNED
 * placement it edits.
 *
 * Content-derived, not positional, for §137's reason applied to a track of
 * instants: an index into `production.json`'s `sfx.placements` is exactly the
 * key a re-plan renumbers, and the placement a user muted would come back as
 * the placement after it. The pair (which sound, which word) IS the identity
 * of a placement — the plan cannot hold two of them (`normalizeSfxPlan`'s
 * spacing pass drops the second effect within 1.5s, and two placements on one
 * word are 0s apart) — so the key survives a re-plan whenever the placement
 * itself does, and stales exactly when it does not.
 *
 * `@` is the separator the split-half namespace already uses (`splitCues`),
 * and it is why an ADDED placement's id may not contain one (see
 * `SfxAddedPlacementSchema`): the two namespaces share this record's
 * vocabulary in the editor, and one spelling must never read as the other.
 */
export function sfxPlacementKey(placement: { soundId: string; word: number }): string {
  return `${placement.soundId}@${placement.word}`;
}

/**
 * One edited planned placement. Every field is optional and ABSENT MEANS
 * "as planned" — this is a patch over the plan, not a replacement for it, so
 * a user who only dragged a marker stores `{word}` and still inherits a later
 * re-plan's gain for that sound.
 *
 * `muted` NEGATES a planned placement rather than deleting the entry (the
 * plan's own record is in production.json and produce rewrites it every run,
 * so there is nothing to delete there): the placement drops out of the render
 * and the editor still has something to show as a restorable ghost, the
 * `SceneOverrideSchema.hidden` contract. Restore DELETES the key rather than
 * writing `muted: false` — an override with nothing to say (the
 * clearVideo/restoreScene rule).
 *
 * `gain` shares the sound library's own 0–2 range (`SfxSoundSchema.gain`), and
 * the two multiply at resolve time (`resolveSfxCues` does the ONE
 * multiplication).
 */
export const SfxPlacementEditSchema = z.object({
  /** Retimed to another transcript word — word indices, never seconds. */
  word: z.number().int().nonnegative().optional(),
  /** Swapped for another sound in the library. */
  soundId: z.string().min(1).optional(),
  gain: z.number().min(0).max(2).optional(),
  muted: z.boolean().optional(),
});
export type SfxPlacementEdit = z.infer<typeof SfxPlacementEditSchema>;

/**
 * A placement the USER added, which the model never planned.
 *
 * It carries its own `id` because it has no plan entry to be keyed against:
 * `${soundId}@${word}` would re-key itself the moment the user dragged or
 * swapped it, and an array index would renumber on every delete —
 * `mintSplitId`'s reasoning, and the id is a persisted name for the same
 * reason (it must be reproducible from the doc alone, so it is minted once and
 * never recomputed).
 *
 * The pattern forbids `@` deliberately: `sfxPlacementKey` builds planned keys
 * with it, and an added id that could spell one would let a stale-key report
 * name something that is not a plan key at all — the kept-takes rule ("minting
 * `@` names here would collide with the split-id namespace"). It also forbids
 * `/`, `.` and everything else that could read as a path: this id is a NAME,
 * and nothing may ever resolve a file against it.
 *
 * Uniqueness is the minter's job, not the schema's: nothing in this module
 * indexes by the id (an added placement is a plain array entry here), so a
 * duplicate costs the editor a confused selection, and REFUSING the document
 * would cost the user their whole edit layer — produce throws on an invalid
 * overrides.json by design.
 */
export const SfxAddedPlacementSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  soundId: z.string().min(1),
  word: z.number().int().nonnegative(),
  gain: z.number().min(0).max(2).optional(),
});
export type SfxAddedPlacement = z.infer<typeof SfxAddedPlacementSchema>;

/**
 * The eleven tokens `ThemeSchema` had before the explainer roles. Every
 * overrides.json saved before §161 carries ALL of them, because the old
 * `ThemeSchema.partial()` filled each default in on parse and every save
 * wrote the parsed doc back.
 */
const ORIGINAL_THEME_KEYS = [
  "bg",
  "fg",
  "accent",
  "muted",
  "success",
  "cardBg",
  "cardBorder",
  "danger",
  "radiusPx",
  "fontDisplay",
  "fontMono",
] as const satisfies readonly (keyof Theme)[];

/**
 * Heals a legacy default-filled overrides `theme` back to the keys the user
 * set (§161). Those files hold the factory palette for every key, and laid
 * over a configured base (the config theme, `--look explainer`) they replace
 * it with the defaults on every run, so the fix to the schema alone would
 * not reach a project that already has an overrides.json.
 *
 * The signature is "all eleven original keys present": the editor's theme
 * panel only ever patches a handful, so a theme carrying every one of them
 * was filled, not written. On a match, every key whose value equals the
 * factory default is dropped (it was filled, or it is a no-op over a default
 * base); a key that differs is the user's edit and stays. Below the
 * signature the theme is returned untouched, defaults and all, because a
 * hand-written `accent: "#FFE14D"` over an explainer base is a real choice.
 *
 * The one case this gets wrong: a user who set all eleven keys by hand, some
 * to exactly the factory value, under a non-default base. Those keys now fall
 * through to the base. Accepted because it needs every key written by hand
 * (no tool writes that shape on purpose) and some of them chosen to equal the
 * factory value precisely, while the alternative, leaving filled files alone,
 * breaks the configured theme for every project saved before §161.
 */
export function stripFilledThemeDefaults(theme: Partial<Theme>): Partial<Theme> {
  if (!ORIGINAL_THEME_KEYS.every((key) => Object.hasOwn(theme, key))) return theme;
  return Object.fromEntries(
    Object.entries(theme).filter(
      ([key, value]) => value !== defaultTheme[key as keyof Theme],
    ),
  ) as Partial<Theme>;
}

/**
 * One stored take look as parsed, before `normalizeTakeLooks` (see
 * `OverrideDocSchema.takeLooks`). The look is `SceneOverrideSchema`'s own
 * five fields, so a take look is valid exactly when the same values on a
 * scene would be — no second copy of their limits. Lives here, not in
 * take-looks.ts, which imports this module for types only (R6-8).
 */
const TakeLookEntryInputSchema = z.object({
  srcIn: z.number(),
  srcOut: z.number(),
  look: SceneOverrideSchema.pick({ video: true, pip: true, layout: true, captionY: true, captionScale: true }),
});

export const OverrideDocSchema = z.object({
  /**
   * Global style tokens — the look is a system, so these are not per-element.
   * Only the keys the user set (`ThemeOverrideSchema`, no defaults), so
   * `resolveTheme` lays them over the configured base instead of replacing it
   * (§161). The heal runs here, in the schema, because every reader of
   * overrides.json (produce, the edit server, and through it the editor)
   * parses with this schema, so none of them can see a filled legacy theme.
   */
  theme: ThemeOverrideSchema.transform(stripFilledThemeDefaults).default({}),
  /**
   * Optional per-project caption theme preset (`default`, `founder`, `punch`,
   * `boxed`, `minimal`). Wins over `--caption-theme` and `~/.ossclip/config.json`.
   */
  captionTheme: CaptionThemeIdSchema.optional(),
  /**
   * Doc-global color grade — the `ColorGradeSchema` shape, or `false` for
   * "explicitly no grade on this project". Doc-global like `theme`: a grade
   * is one decision about the whole output, not a per-scene key. Optional
   * with NO default (the `captionsHidden` rule) so every overrides.json
   * written before the key existed parses byte-identically — but UNLIKE
   * `captionsHidden`, an explicit `false` is meaningful and kept: it
   * disables a config-level default grade for this one project, which
   * deleting the key cannot express (absent means "let the flag, then the
   * config, decide" — `resolveProductionColorGrade` in produce.ts owns that
   * precedence). Schema-valid is not yet USABLE: an unknown preset id passes
   * here (the schema cannot list what exists without going stale) and is
   * caught by `resolveColorGrade` at the consumer, where it warns and falls
   * through to the next layer instead of failing the whole doc. Timeless —
   * no seconds anywhere — so `remapOverridesThroughRecut`'s `...doc` spreads
   * carry it through a recut untouched.
   */
  colorGrade: z.union([ColorGradeSchema, z.literal(false)]).optional(),
  /**
   * Captions OFF for the whole video. Doc-global like `theme`, deliberately
   * NOT a per-scene key: visibility is one decision about the output —
   * `captionY`/`captionScale` (per scene, above) style captions, this one
   * removes the track. Optional with NO default so every overrides.json
   * written before the key existed parses byte-identically; absent means
   * visible, and the editor DELETES the key rather than writing `false`
   * (the clearVideo/restoreScene rule — an explicit false is still an
   * override with nothing to say). Produce ORs this with `--no-captions`
   * (`resolveCaptionsHidden`, apps/cli/src/produce.ts): either surface can
   * hide, neither can force captions back on over the other.
   */
  captionsHidden: z.boolean().optional(),
  /**
   * Global graphics OFF switch (2026-11-30): leaves out every graphic cue and
   * image overlay in the preview AND the render, so the author can see the
   * talking head behind them. The `captionsHidden` rule: optional with no
   * default, absent means visible, and the editor DELETES the key rather than
   * writing false. Applied in ProductionComposition (renderer), never by
   * deleting scenes — switching it back on restores every graphic as it was.
   */
  graphicsHidden: z.boolean().optional(),
  scenes: z.record(z.string(), SceneOverrideSchema).default({}),
  /** Retyped caption words, keyed by the word's source time (§137). */
  captions: z.record(z.string(), CaptionEditSchema).default({}),
  /**
   * Per-word caption HIDES ("delete word from captions") — non-destructive:
   * the word stays in the transcript and in the video's audio; only the
   * rendered caption drops it. Keyed by the word's source time
   * (`captionKeyFor`, §137) like `captions` above, so a user cut never
   * shifts a hide onto a different word. `was` is the LIVE (post-retype)
   * text at hide time — hides apply AFTER retypes (`applyCaptionLayers`
   * below) — the same stale-guard contract as `CaptionEditSchema.was`:
   * a re-derived stream under a surviving anchor drops the hide WITH A
   * REPORT rather than deleting the wrong word. Restore DELETES the key
   * (the restoreScene/captionsHidden rule — an entry with nothing to say is
   * still an override), and `.default({})` keeps every pre-existing
   * overrides.json parsing byte-identically. This field NEVER existed in
   * the legacy positional-key era, so `migrateCaptionKeys` must NOT process
   * it — there are no legacy hides to upgrade.
   */
  captionWordsHidden: z.record(z.string(), z.object({ was: z.string() })).default({}),
  /**
   * Multi-word free-text rewrites — see `CaptionRangeEditSchema` for the
   * whole contract (endpoint anchoring, the whole-run `was` guard, identity
   * by pair, why it is never legacy-keyed). Applied between per-word retypes
   * and hides (`applyCaptionLayers`).
   */
  captionRangeEdits: z.array(CaptionRangeEditSchema).default([]),
  /**
   * Per-LINE caption TIMING nudges — "when does this caption appear, and when
   * does it leave". Stored as DELTAS against the DERIVED window (`lead` moves
   * the line's OPENING seam, `tail` its CLOSING seam), keyed by the LINE's
   * FIRST WORD's SOURCE time (`captionKeyFor`, §137). Deltas over source keys
   * make the record recut-immune for free: a recut rebuilds every derived
   * `start`/`end` through the new TimeMap and the deltas simply re-apply on
   * top — zero work in `remapOverridesThroughRecut`, the same property every
   * other caption record leans on (captions.ts:14-20: `srcStart` is the one
   * field a re-cut cannot move). Restore DELETES the key, and a patch whose
   * deltas are both under 1ms in magnitude also deletes (the clearVideo/
   * patchCaption clear-override rule — a nudge of nothing is still an
   * override). `.default({})` keeps every pre-existing overrides.json parsing
   * byte-identically, and the field NEVER existed in the legacy
   * positional-key era, so `migrateCaptionKeys` must not process it.
   *
   * PER LINE, NOT PER WORD, and that is the whole point of the field. It
   * replaces `captionWordTiming` (deleted 2026-08-18), which stored the same
   * shape against individual WORDS and was measured to be MATHEMATICALLY
   * INERT: on a live workdir (117 lines / 301 words) 116/116 inter-line gaps
   * were exactly 0.0, 184/184 intra-line word boundaries exactly 0.0,
   * `line.start === words[0].start` 117/117 and `line.end === lastWord.end`
   * 117/117 — `transcribe.ts` chains words (`next.start = w.end`) and
   * `captions.ts:203-213`'s hold pass clamps each line's end to the next
   * line's start, so the caption stream is a GAP-FREE PARTITION. A per-word
   * clamp of `[max(lineStart, prevEnd), min(lineEnd, nextStart)]` therefore
   * collapsed to exactly `[w.start, w.end]` for EVERY word: the user dragged,
   * every stored delta came back zero, and the reducer's sub-ms rule deleted
   * them again. Do not reintroduce word-level clamping against a packed
   * stream. Word stamps also only drive the karaoke highlight INSIDE a line's
   * `<Sequence>` window (CaptionTrack.tsx:228-229, 387) — "when a caption
   * appears" IS `line.start`/`line.end`, so timing has to move LINE windows.
   * The ±30s range is per SEAM, which is why it is wider than the old
   * per-word ±10s: a line may be dragged well clear of its neighbours, and
   * `applyCaptionLineTiming`'s sweep — not the schema — is what keeps seams
   * ordered and inside the track.
   */
  captionLineTiming: z
    .record(
      z.string(),
      z.object({
        lead: z.number().min(-30).max(30),
        tail: z.number().min(-30).max(30),
      }),
    )
    .default({}),
  /**
   * Per-LINE caption display WINDOWS — "show this caption from HERE to HERE",
   * an ABSOLUTE span in SOURCE seconds, keyed by the LINE's FIRST WORD's
   * SOURCE time (`captionKeyFor`, §137) like `captionLineTiming` above.
   * Written by the editor's audio-first timing tool, which does all of its
   * arithmetic against the waveform — SOURCE audio, the one clock a re-cut
   * cannot move — so what the user heard while dragging is literally what is
   * stored. Applied by `applyCaptionLineWindows` AFTER the nudge layer, which
   * is what makes a window the LAST word on a line it is stored for.
   *
   * ABSOLUTE, NOT A DELTA, and that is the difference from `captionLineTiming`
   * rather than a duplication of it. A nudge asks the derived window to move a
   * bit and therefore has to be interpreted against whatever the derivation
   * produced this run; a window states the answer. That is why this record
   * needs NO SWEEP, NO COINCIDENCE RULE AND NO NEIGHBOUR WRITES: the sweep in
   * `applyCaptionLineTiming` exists to keep SEAM edits ordered, and an
   * absolute window is not a seam edit — the user placed it against the audio
   * and only the user gets to say two captions may not share a moment.
   * OVERLAP IS THEREFORE LEGAL here (the renderer mounts overlapping
   * `<Sequence>`s happily, `CaptionTrack.tsx`); the editor TINTS a conflict
   * instead of resolving it, because the neighbour it would have to move is
   * material the user may be about to place too.
   *
   * Recut-immune BY CONSTRUCTION — both the key and the value are source
   * seconds, so there is nothing in this record for `remapOverridesThroughRecut`
   * to re-anchor and it deliberately has no entry there (the `splits[].src`
   * property, and the reason the deltas above need none either). It DOES get
   * re-keyed by `rekeyCaptionRecords` when a range re-transcription moves the
   * stamps under it (Phase A): the KEY names a word whose stamp moved, and the
   * value is a window the user placed against audio that did not.
   *
   * The floor and the ordering are the schema's, not a clamp: a window
   * narrower than `MIN_CAPTION_SEC` is a delete wearing a timing gesture's
   * clothes (the constant's own docstring) and an inverted one would mirror
   * the line's word order through `scaleWordsIntoWindow`. The layer clamps
   * once more in OUTPUT seconds anyway, because a cut INSIDE the window can
   * narrow it however wide the source span was. `.default({})` keeps every
   * pre-existing overrides.json parsing byte-identically, and the field never
   * existed in the legacy positional-key era, so `migrateCaptionKeys` must not
   * process it.
   */
  captionLineWindows: z
    .record(
      z.string(),
      z
        .object({ srcStart: z.number(), srcEnd: z.number() })
        // The message states the floor literally rather than interpolating
        // the constant: this schema is built at module load, `MIN_CAPTION_SEC`
        // is declared further down, and a template literal here would read it
        // in its temporal dead zone (the refine CALLBACK runs at parse time,
        // long after, so it may name it).
        .refine((w) => w.srcEnd - w.srcStart >= MIN_CAPTION_SEC, {
          message: "caption window must be at least 50ms (MIN_CAPTION_SEC) wide, ordered start → end",
        }),
    )
    .default({}),
  /**
   * Scene split points (R16 §61 — Cmd/Ctrl+B at the playhead). Since the
   * cut-review rework (2026-08-26) `src` — SOURCE seconds — is the
   * authoritative anchor when present (recut-immune, the `cleanup.kept`
   * trick; see SplitSchema for the three shapes and the editor-may-write-src
   * divergence). `at` is the output second on the last render's clock,
   * moved through every re-cut by `remapOverridesThroughRecut`: the anchor
   * a graphic split cuts at, and the only one a src-less legacy entry has
   * (split-positions-by-source D1, D2). `id` is minted once when the split is
   * created and NEVER recomputed (§137). The split half is named
   * `${rootId}@${id}`, so re-anchoring cannot rename the half out from under
   * a `hidden` (or any other) override on it — the bug that resurrected a
   * deleted scene in the field case.
   *
   * Time-anchored rather than scene-anchored on purpose: a re-plan can
   * rename or move scenes, and WHERE to cut is a decision about a MOMENT of
   * the footage. Applied by `splitCues` (over `resolveSplitPoints` /
   * `atSplitPoints`) after the plain fill, so a split lands on graphic cues
   * and takes alike.
   */
  splits: z.array(SplitSchema).default([]),
  /**
   * User cuts — ranges of the OUTPUT to remove, in the output seconds of the
   * CURRENT render-props (what the user saw when they cut) (PLAN 2026-08-04
   * Task 4). Optional-with-default like `splits` above, so an `overrides.json`
   * written before this field existed still parses unchanged. Consumed by
   * `produce.ts` (subtracted from the automatic cutlist's keep-spans) and by
   * `recut.ts`'s `remapOverridesThroughRecut`, which re-anchors every OTHER
   * absolute-output-seconds value in this doc through the resulting re-cut —
   * see that module's docstring for why a bare "shift everything after the
   * cut point" is not the actual rule.
   *
   * `src` (review fix wave, PLAN 2026-08-04 Task 4): a cut's `startSec`/
   * `endSec` alone are meaningless without knowing WHICH render-props they
   * were drawn against — a bare output-seconds pair has no faithful
   * representation once its own cut has happened (Task 4b's Bug A: remapping
   * it through the very recut it caused collapses it to a zero-width point).
   * `src` is the cut's resolved SOURCE-time range, computed once — the first
   * produce run that sees a `src`-less cut resolves it against the
   * render-props the user was looking at, and the write-back records it here
   * — and used directly, unconverted, on every run after that. `startSec`/
   * `endSec` are left exactly as the user drew them even once `src` exists:
   * a historical record of what render-props they were looking at, never
   * authoritative again once `src` is present.
   *
   * The editor MAY write `src` (cut-review rework, 2026-08-26 — the same
   * divergence `SplitSchema` documents for `splits[].src`, and it retires
   * this field's original editor-never-writes-src rule). The premise behind
   * that rule was that only produce can resolve a cut's source range; that
   * died with the client-side clock: `livePreviewMap`/`previewClockMappers`
   * (retime-preview.ts) build the SAME `TimeMap` over the render-props' own
   * `spans` that produce would resolve through, so the writer converts its
   * window at the gesture and stores the answer. Produce then consumes it
   * VERBATIM (`resolveCutSourceRanges`, recut.ts) — the arriving `src` wins,
   * exactly as it does for a src produce itself resolved — and the priorMap
   * fallback stays for legacy src-less entries, which is what keeps every
   * overrides.json written before this reading identically.
   *
   * Three shapes, all meaningful:
   *   {startSec, endSec}      — legacy/no-mapper: marked-only, produce
   *                             resolves `src` on the next run.
   *   {startSec, endSec, src} — the editor's normal write: the record plus
   *                             the anchor, resolved at write time.
   *   The record may be CLAMPED (or absent-in-spirit) when the window sits
   *   in revived material with no old-clock image — historical, never
   *   authoritative once `src` exists, so a clamped record is honest.
   *
   * `src` present also means LIVE-APPLIED in the editor: the preview
   * subtracts those ranges and genuinely stops playing the material
   * (retime-preview.ts's module doc). The rest of the original rule stands:
   * if a cut's range is ever edited/moved (not currently exposed, but the
   * rule holds for any future gesture that would), its `src` is DELETED
   * rather than carried forward, so the next produce re-resolves it against
   * the render-props current at that point rather than an anchor drawn for a
   * range that no longer means the same thing; Restore removes the WHOLE
   * entry, `src` included — there is no "not cut" state for one array entry
   * to hold.
   */
  cuts: z
    .array(
      z.object({
        startSec: z.number().nonnegative(),
        endSec: z.number().nonnegative(),
        src: z
          .object({ startSec: z.number().nonnegative(), endSec: z.number().nonnegative() })
          .optional(),
      }),
    )
    .default([]),
  /**
   * The user's VETO over the automatic cutlist (cut review step 3). `cuts`
   * above is the user ADDING a removal; this is the user DECLINING one the
   * pipeline proposed — opposite directions, deliberately not merged.
   * Consumed by `applyCleanupChoices` (cutlist.ts, which owns the matching
   * semantics), in produce and in the editor alike.
   *
   * `reasons` are the category master switches ("keep all pauses"). Only
   * `false` is ever WRITTEN — a `true` entry restates the default, and the
   * editor DELETES the key instead (the `hidden`/`captionsHidden` rule: an
   * override with nothing to say). A `true` on disk is still parsed and
   * means default, tolerantly. `user` and `clip` keys parse but are inert
   * (`cleanupVetoable`): declining your own cut is Restore on the cut, and
   * "keeping" the --clip window's removal would silently un-clip the video.
   *
   * `kept` are individual vetoes, in SOURCE seconds — and that anchoring is
   * the whole trick, same as `cuts[].src` above: a bare output-seconds pair
   * is meaningless once its own re-cut has happened, while source time is
   * stable across every re-cut. This layer is therefore RECUT-IMMUNE BY
   * CONSTRUCTION and — unlike `splits` and `scenes[*].timing` — needs NO
   * entry in `remapOverridesThroughRecut`. Matching against the (possibly
   * re-produced) cutlist is by OVERLAP, never float equality of endpoints;
   * `vetoedRemovals` (cutlist.ts) states why.
   *
   * Optional-with-default like `splits`/`cuts`, so every overrides.json
   * written before the key existed parses byte-identically; absent means
   * today's behaviour exactly.
   */
  cleanup: z
    .object({
      reasons: z.partialRecord(RemovalReasonSchema, z.boolean()).default({}),
      kept: z
        .array(z.object({ srcIn: z.number().nonnegative(), srcOut: z.number().nonnegative() }))
        .default([]),
      /**
       * DISMISSED proposals ("not a retake", cut-review rework 2026-08-26) —
       * the user says the classification itself was wrong: the marker leaves
       * the lane, the material is ordinary footage, and the state survives
       * re-produce (buildCutlist re-proposes, the overlap match suppresses).
       * SOURCE seconds and overlap-matched exactly like `kept` — recut-immune
       * by construction. Distinct from `kept` on purpose: a veto says "remove
       * proposed, I decline it (this once)", a dismissal says "there was
       * nothing to remove"; `vetoedRemovals` must not paint a dismissed
       * marker as "kept · retake". One state per range: the editor's dismiss
       * action deletes any overlapping `kept` entry. `user`/`clip` spans are
       * never dismissible (`cleanupVetoable`). Optional-with-default like
       * `kept` — absent parses byte-identically to today.
       */
      dismissed: z
        .array(z.object({ srcIn: z.number().nonnegative(), srcOut: z.number().nonnegative() }))
        .default([]),
    })
    .default({ reasons: {}, kept: [], dismissed: [] }),
  /**
   * The user's layer over the `--sfx` placement plan (2026-08-29): retime,
   * swap, gain and mute on what the model planned, plus placements of the
   * user's own. Applied by `applySfxOverrides` in produce, between loading the
   * plan and resolving it to cues.
   *
   * ONE record, in overrides.json, and deliberately NOT a `sfx-reviewed.json`
   * beside `scenes-reviewed.json`: scene review needed its own file because it
   * predates the override doc, and SFX has this doc from day one. So there is
   * exactly one write path (the editor's `PUT /api/overrides`) and exactly one
   * thing a render replays.
   *
   * Optional with NO default, the `captionsHidden` rule: every overrides.json
   * written before this key existed parses byte-identically, and a project
   * that never touched a sound effect grows no key. Absent means "the plan, as
   * planned".
   *
   * RECUT-IMMUNE BY CONSTRUCTION, so it deliberately has no entry in
   * `remapOverridesThroughRecut` (the `cleanup.kept`/`captionLineWindows`
   * property): every value in here is a WORD INDEX or an id, and
   * `transcript.words` is never spliced — a re-cut moves output seconds, which
   * this record does not hold. The output instant is re-derived through the
   * new TimeMap on every run (`resolveSfxCues`).
   */
  sfx: z
    .object({
      /** Keyed by `sfxPlacementKey` — see `SfxPlacementEditSchema`. */
      edits: z.record(z.string(), SfxPlacementEditSchema).default({}),
      added: z.array(SfxAddedPlacementSchema).default([]),
    })
    .optional(),
  /**
   * The user's layer over the matched overlay plan (overlay-library spec
   * §Placement schema): the `sfx` slot's shape — `edits` keyed by placement
   * id, the user's own placements in `added` — plus `entries`, the snapshots
   * of library items the TRAY placed (spec "Snapshot": matched entries are
   * snapshotted into production.json, tray-added ones here, because produce
   * rewrites production.json every run and a tray pick must outlive that).
   * Applied by `applyOverlayOverrides`.
   *
   * Edits are keyed by the placement's own id, which for a match is the
   * stable `${entryId}@${word}`: a `removed: true` therefore survives a
   * re-produce that re-matches the same first mention. A key matching
   * nothing is reported as a stale key, never silently dropped — unless it
   * is a removal, which is a tombstone by design (ruling R17,
   * `applyOverlayOverrides`).
   *
   * Optional with NO default (the `sfx` / `captionsHidden` rule): every
   * overrides.json written before this key parses byte-identically, and a
   * project that never touched an overlay grows no key.
   *
   * Recut-immune by construction for the `sfx` reason — word indices and ids
   * only, no seconds — so it has no entry in `remapOverridesThroughRecut`.
   */
  overlays: z
    .object({
      edits: z
        .record(
          z.string(),
          z.object({
            entryId: z.string().optional(),
            word: z.number().int().nonnegative().optional(),
            look: z.enum(["overlay", "card"]).optional(),
            durationSec: z.number().min(0.5).max(6).optional(),
            sound: z.string().min(1).nullable().optional(),
            rect: OverlayRectSchema.optional(),
            removed: z.boolean().optional(),
          }),
        )
        .default({}),
      // No `@` in a user-added id: `@` is the matched-id separator, and an
      // added id that could spell `gde@3` would let one edit key address two
      // placements (the `SfxAddedPlacementSchema` reasoning).
      added: z.array(OverlayPlacementSchema.extend({ id: z.string().regex(/^[A-Za-z0-9_-]+$/) })).default([]),
      entries: z.array(OverlayEntrySnapshotSchema).default([]),
      // Suggestion ids the author skipped for this video (logo-finder spec
      // §Stored shape). Ids are name slugs, so a skip survives a recut.
      // `.optional()`, NOT `.default([])` like its siblings: a default would
      // materialize `skippedSuggestions: []` on parse, and the editor saves
      // the parsed slot back whole (`withOverlays`), so every project that
      // already has an overlays slot would grow the key on its next save
      // without the author ever touching a suggestion. Absent means [].
      skippedSuggestions: z.array(z.string()).optional(),
    })
    .optional(),
  /**
   * Template graphics the author added in the editor (editor-added-graphics
   * §1). Produce converts them to scenes before assembly on every run
   * (`addedSceneToScene`), so no sync run or Render can lose them (AG1).
   * The entry shape is loose on purpose — see `AddedSceneSchema`: one stale
   * entry must not fail the parse every reader of this file makes (AG3).
   *
   * Optional with NO default (the `sfx` / `captionsHidden` rule), and the
   * editor writes it through `withAddedScenes`, which deletes an empty
   * list, so a project that never added a graphic grows no key.
   *
   * Recut-immune by construction: source seconds only, which a re-cut does
   * not move, so it has no entry in `remapOverridesThroughRecut`.
   */
  addedScenes: z.array(AddedSceneSchema).optional(),
  /**
   * Take looks attached to SOURCE time (take-looks-by-source L1): `video`,
   * `pip`, `layout`, `captionY` and `captionScale` for whatever take piece
   * plays that footage, resolved by `applyTakeLooks` — instead of under the
   * positional `take-*` keys in `scenes`, which a cut in front, a graphic
   * change or a kept range renumbered onto other footage.
   *
   * PRESENT, even `[]`, is the "migrated" marker (L3); absent is a legacy doc,
   * for which both pipelines skip the look pass and behave exactly as before.
   * So it is optional with NO default — a default would migrate every doc on
   * parse — the `sfx`/`captionsHidden` rule for a second reason.
   *
   * Normalized, never rejected (S9): one bad entry must not fail the parse
   * every reader of this file makes (the `addedScenes` reasoning). Each item
   * is checked on its own against the look fields' own schema — a look value
   * out of range drops its entry — and `normalizeTakeLooks` then drops
   * non-finite, inverted and empty entries, sorts, resolves overlaps (the
   * later entry wins) and coalesces equal neighbours.
   *
   * Recut-immune by construction: source seconds only, so it has no entry in
   * `remapOverridesThroughRecut` (the `cleanup.kept` property).
   */
  takeLooks: z
    .array(z.unknown())
    .transform((raw) =>
      normalizeTakeLooks(
        raw.flatMap((item) => {
          const parsed = TakeLookEntryInputSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        }),
      ),
    )
    .optional(),
});
export type OverrideDoc = z.infer<typeof OverrideDocSchema>;

export const emptyOverrideDoc = (): OverrideDoc => OverrideDocSchema.parse({});

export interface AppliedOverrides {
  cues: SceneCue[];
  /** Scene ids the document mentions that the current plan no longer has. */
  orphans: string[];
}

/**
 * Merge the user's layer onto assembled cues.
 *
 * Orphans are REPORTED rather than dropped quietly: after a re-plan, edits
 * pointing at scenes that no longer exist are the user's lost work, and
 * silence would make it look like the editor forgot them.
 */
/**
 * The component and props for a scene whose COMPONENT the user just swapped.
 *
 * The producer's `cue.props` were written for the OLD component and are not
 * merged in here at all — they were shaped for a different schema (a
 * `StatCard`'s `value`/`label` mean nothing to a `FlowDiagram`) and passing
 * them through would either fail validation or silently satisfy it with
 * garbage. Falling back to the NEW component's `defaultProps` — same base
 * `resolveSceneProps` always starts from — renders something coherent
 * instead.
 *
 * REFUSED, the scene's own component and props handed back, when either side
 * is LLM-unfillable (`plannerSelectable: false` — ClipScene, explainer plan
 * Task 7). The script-only cards are fillable and swap freely (§161, plan
 * decision 5). A clip has a
 * file and a length, a card has copy, and neither has the other's props:
 * swapping a clip out throws the clip away for a default card, and swapping
 * one in has nothing to play — ClipScene's `defaultProps` are empty because
 * there is no honest default clip, so the fallback below would come back null
 * (the old "can never return null" claim stopped being true the day the clip
 * joined the registry). The editor never offers the swap (the Inspector hides
 * the control on a clip and lists `scriptComponentIds()` only); this is the
 * floor for a hand-edited overrides.json.
 */
export function resolveSwappedProps(
  cue: Pick<SceneCue, "component" | "props">,
  to: SceneComponentId,
  propsOverride: Record<string, unknown>,
): Pick<SceneCue, "component" | "props"> {
  const planner = (id: SceneComponentId) => SCENE_REGISTRY[id].plannerSelectable !== false;
  if (!planner(to) || (cue.component !== undefined && !planner(cue.component))) {
    return { component: cue.component, props: cue.props };
  }
  return {
    component: to,
    props:
      resolveSceneProps(to, {}, propsOverride) ??
      // The override didn't fit the new schema at all — fall back to the
      // registry's OWN defaults with nothing layered on top, run back through
      // `resolveSceneProps` (rather than the raw `defaultProps` object) so
      // zod-defaulted fields (e.g. `emphasizeLast`) are filled in the same
      // way every other resolved cue's props are. Every swappable component's
      // `defaultProps` validate on their own — the planner nine and the
      // script-only cards, which the swap offers too (plan decision 5); the
      // registry is built on that invariant, by test, and the refusal above
      // keeps ClipScene out — so this cannot itself return null.
      resolveSceneProps(to, {}, {})!,
  };
}

/**
 * A plain take, or a piece of one: the key every take-framing-identity rule
 * keys on. `take-N` and `take-N-k` are what `fillPlainCues` mints; a kept
 * cleanup block (`take-kept-*`) is out of scope (its pieces are a different
 * ordinal space), and a parked key (`#orphaned`) is bookkeeping that matches
 * no cue, so it is never a half.
 */
export function isPlainTakeKey(key: string): boolean {
  return plainTakeOrdinal(key) !== null;
}

/**
 * The one parse of a plain take key (take-framing-identity): the root's clip
 * index `n` and its per-clip piece `k`, read from the text before the first
 * `@`. `k` is 0 for a bare `take-N` — `fillPlainCues`' own per-clip ordinal,
 * whose first piece keeps the bare name — so ordering by `(n, k)` puts
 * `take-2` before `take-2-1` before `take-2-10`, and `take-2` before
 * `take-10`. Null for anything `isPlainTakeKey` rejects; that predicate is
 * this function's non-null, so the two cannot drift.
 */
export function plainTakeOrdinal(key: string): { n: number; k: number } | null {
  if (isParkedOverrideKey(key)) return null;
  const m = /^take-(\d+)(?:-(\d+))?$/.exec(splitRootId(key));
  if (!m) return null;
  return { n: Number(m[1]), k: m[2] === undefined ? 0 : Number(m[2]) };
}

/**
 * A key that names a take PIECE whose look comes from source time in a
 * migrated doc (take-looks-by-source R4-S4, R7-5): a plain take or its half
 * (`plainTakeOrdinal`), or a kept cleanup block or its half (`take-kept-<ms>`,
 * which `isPlainTakeKey` leaves out on purpose — its ids are a different
 * ordinal space). Never a parked key: `#orphaned` is bookkeeping that names no
 * piece. Migration (L3) reads look fields off these keys, and in look mode the
 * editor refuses the id-keyed look actions on them, so a write cannot land
 * on a key nothing reads any more.
 */
export function isLookPieceKey(id: string): boolean {
  return !isParkedOverrideKey(id) && (plainTakeOrdinal(id) !== null || /^take-kept-\d+$/.test(splitRootId(id)));
}

/** The ids of the splits whose take halves own their framing
 * (take-framing-identity P1) — built once per `applyOverrides` call and
 * handed to `effectiveOverride`. */
export function ownFramingSplitIds(splits: readonly Split[]): Set<string> {
  return new Set(splits.filter((s) => s.ownFraming === true).map((s) => s.id));
}

/** A plain take HALF whose split owns its framing (take-framing-identity
 * P1) — the one predicate `effectiveOverride` and `applyOverrides` both ask,
 * so the layer that stops inheriting framing and the merge that stops
 * keeping a carried copy of it cannot disagree about which cues they mean. */
function ownsTakeFraming(id: string, ownFraming: ReadonlySet<string> | undefined): boolean {
  const at = id.indexOf("@");
  return ownFraming !== undefined && at !== -1 && isPlainTakeKey(id) && ownFraming.has(id.slice(at + 1));
}

/**
 * The override entry a cue resolves against: its own, layered over its split
 * ROOT's (R16 §68). A split half is still the same scene — captions scaled
 * on the original must render scaled on both halves — so `id@<split id>`
 * inherits everything from `id` (the suffix is the split's own minted id since
 * §137, not a time), with two exceptions that describe the WHOLE original
 * rather than a piece of it: `timing` (the root's absolute window would undo
 * the split) and `hidden` (deleting the original is not deleting one half).
 * The half's OWN entry wins key by key, and the record-shaped keys merge
 * field-wise so nudging one field on a half doesn't drop the rest of what it
 * inherited.
 *
 * A third exception, for take halves only (take-framing-identity P1): when
 * `id` is a plain take key and its split's id is in `ownFraming`, the half
 * inherits neither `video` nor `pip` — as whole objects, `volume` and
 * `autoZoom` included. Framing is the one edit that is about a PIECE of a
 * take, not the scene: inheriting it is what made reframing the first piece
 * move every later half that had no value of its own. The editor's ⌘B
 * copies the piece's framing onto the half before flagging it, so the
 * resolved framing is unchanged at the moment the flag is written. Graphic
 * halves ignore the flag: their framing is the scene's, and overrides apply
 * to them before their split (`produce.ts`'s first pass). Everything else
 * still inherits (R16 §68).
 *
 * Exported (take-framing-identity P1) for the editor's ⌘B, which copies a
 * piece's framing from this layer — never from the cue's resolved `video`.
 */
export function effectiveOverride(
  scenes: Record<string, SceneOverride>,
  id: string,
  ownFraming?: ReadonlySet<string>,
): SceneOverride | undefined {
  const own = scenes[id];
  const at = id.indexOf("@");
  if (at === -1) return own;
  const root = scenes[id.slice(0, at)];
  if (!root) return own;
  const ownsFraming = ownsTakeFraming(id, ownFraming);
  const { timing: _timing, hidden: _hidden, ...inherited } = root;
  const { video: _video, pip: _pip, ...unframed } = inherited;
  const base: Omit<SceneOverride, "timing" | "hidden"> = ownsFraming ? unframed : inherited;
  if (!own) return { ...base, props: { ...base.props }, elements: { ...base.elements } };
  return {
    ...base,
    ...own,
    props: { ...base.props, ...own.props },
    elements: { ...base.elements, ...own.elements },
    ...(base.video || own.video ? { video: { ...base.video, ...own.video } } : {}),
    ...(base.pip || own.pip ? { pip: { ...base.pip, ...own.pip } } : {}),
  };
}

/**
 * A pinned window resolved onto the clock `map` defines — `resolveSplitPoints`'
 * posture, for windows instead of points.
 *
 * A LEGACY entry passes through verbatim and needs no map at all: its numbers
 * are already output seconds, meaningful exactly when `map` IS that clock
 * (produce's situation after `remapOverridesThroughRecut` re-anchored them,
 * and the editor's pass-1). A SRC entry maps both edges; `null` on EITHER
 * means the material this pin names is removed on this clock, so the pin is
 * INERT this run — never half-resolved and never clamped onto a seam, the
 * `cleanup.kept`/`resolveSplitPoints` inert-entry posture: the doc keeps the
 * entry and it wakes up when that material is kept again.
 */
export function resolveTimingPin(
  timing: SceneTiming,
  map: TimeMap,
): { startSec: number; endSec: number } | null {
  if (!isSrcTiming(timing)) return { startSec: timing.startSec, endSec: timing.endSec };
  const startSec = map.toOutput(timing.srcStart);
  const endSec = map.toOutput(timing.srcEnd);
  if (startSec === null || endSec === null) return null;
  return { startSec, endSec };
}

/**
 * Resolve every SRC-anchored pin in `doc` onto the clock `map` defines,
 * leaving a doc whose `timing` entries are all output-clock — what
 * `applyOverrides` (and, downstream of it, `reclampPinnedTiming`) consumes.
 *
 * A PRE-PASS rather than a `map` parameter on `applyOverrides` deliberately:
 * that function is called four times across two callers, on three different
 * clocks, and an optional map would let a src pin silently no-op wherever the
 * argument was forgotten. This shape makes the clock an explicit decision at
 * every call site — the caller states which cue list, and therefore which
 * clock, it is about to merge onto.
 *
 * The returned doc is for THAT merge only and must never be written back:
 * persisting the resolved numbers would spend the source anchor and put the
 * pin back on an old clock, which is the whole bug this schema arm fixes.
 * Docs with no src pin get the SAME object back, so a session that has never
 * written one computes bit-identical values to before this existed.
 */
export function resolveSrcTimingPins(
  doc: OverrideDoc,
  map: TimeMap,
): { doc: OverrideDoc; reports: string[] } {
  const pinned = Object.keys(doc.scenes).filter((id) => {
    const t = doc.scenes[id]?.timing;
    return t !== undefined && isSrcTiming(t);
  });
  if (pinned.length === 0) return { doc, reports: [] };
  const reports: string[] = [];
  const scenes = { ...doc.scenes };
  for (const id of pinned) {
    const scene = scenes[id]!;
    const window = resolveTimingPin(scene.timing!, map);
    if (window === null) {
      // The pin LEAVES this doc rather than being carried unresolved: an
      // unresolved src entry reaching `applyOverrides` is ignored there
      // anyway, and dropping it here is what makes that ignoring provable
      // rather than incidental.
      const { timing: _inert, ...rest } = scene;
      scenes[id] = rest;
      reports.push(`pinned timing for "${id}" is not in this cut — pin inert`);
      continue;
    }
    scenes[id] = { ...scene, timing: window };
  }
  return { doc: { ...doc, scenes }, reports };
}

export function applyOverrides(cues: readonly SceneCue[], doc: OverrideDoc): AppliedOverrides {
  const ids = new Set(cues.map((c) => c.id));
  const orphans = Object.keys(doc.scenes).filter((id) => !ids.has(id));
  // Once per call, for both merges below (take-framing-identity P1): the two
  // must agree on which halves own their framing, or the speed retime would
  // read a different entry from the one the merge applied.
  const ownFraming = ownFramingSplitIds(doc.splits);
  const out = cues.map((cue) => {
    const o = effectiveOverride(doc.scenes, cue.id, ownFraming);
    // A flagged take half's `video`/`pip` come ONLY from its own entry — a
    // copy the cue arrived carrying is dropped, not kept (take-framing-identity
    // P1; final review I-1). The editor's post-carve pass (`finishOnClock`)
    // splits src-only splits on cues this function already merged, so the
    // new half arrives as a copy of its FRAMED root; keeping that copy when
    // the half has no framing of its own previewed the root's framing on a
    // piece produce renders unframed — produce splits the unmerged fill cues.
    // Plain fill takes carry no `video`/`pip` of their own (`fill.ts`), so
    // in produce this drops nothing and its output is unchanged.
    const ownsFraming = ownsTakeFraming(cue.id, ownFraming);
    if (!o) return ownsFraming ? withoutFraming(cue) : cue;
    // A refused swap (a non-planner component on either side) comes back as
    // the cue's own component: it is then no swap at all, and the entry's
    // other edits — a clip's `muted`, its framing — still apply below.
    const swap =
      o.component !== undefined && o.component !== cue.component
        ? resolveSwappedProps(cue, o.component, o.props)
        : undefined;
    const swapped = swap !== undefined && swap.component !== cue.component;
    const component = swapped ? swap.component : cue.component;
    const props = swapped ? swap.props : { ...cue.props, ...o.props };
    // A rect `routeAroundSourceText` baked into the base cue (or the 16:9
    // script placement planned, §161) was computed FOR that cue's original
    // layout — under a layout override it would silently keep winning over
    // the new layout's slot, parking the graphic where the OLD layout
    // needed it. Same reason the editor's `patchLayout`
    // drops the override rect on a swap. A hand-set `o.graphicRect` is the
    // user's own placement and still wins below. Except between two
    // backdrops (§163, `keepsBoxAcross`): there the box is where the graphic
    // belongs whatever is behind it, and dropping it sent a §161 terminal
    // from its large centred box to the backdrop's small slot.
    const rectStale =
      o.layout !== undefined && o.layout !== cue.layout && !keepsBoxAcross(cue.layout, o.layout);
    const { graphicRect: _staleRouted, ...cueSansRoutedRect } = cue;
    const base: SceneCue = rectStale ? cueSansRoutedRect : cue;
    // A pin is the user's absolute window and wins over the entry word
    // (reveal-timing final review I-3): the preview must not re-derive a
    // pinned start from `entryAtSec`. Same guard as the pin itself below.
    const pins = o.timing !== undefined && !isSrcTiming(o.timing) && !cue.pinned;
    const { entryAtSec: _pinnedEntry, ...baseSansEntry } = base;
    const spreadBase = pins ? baseSansEntry : base;
    const merged: SceneCue = {
      ...(ownsFraming ? withoutFraming(spreadBase) : spreadBase),
      component,
      layout: o.layout ?? cue.layout,
      props,
      ...(Object.keys(o.elements).length > 0 ? { elements: o.elements } : {}),
      ...(o.video ? { video: o.video } : {}),
      ...(o.pip ? { pip: o.pip } : {}),
      ...(o.captionY !== undefined ? { captionY: o.captionY } : {}),
      ...(o.captionScale !== undefined ? { captionScale: o.captionScale } : {}),
      // Same form as captionScale, so an untouched scene carries no key and
      // a legacy doc renders byte for byte (backdrop-color §1).
      ...(o.backdropColor !== undefined ? { backdropColor: o.backdropColor } : {}),
      // After ...cue, so a hand-set rect WINS over one routeAroundSourceText
      // baked into the base cues.
      ...(o.graphicRect ? { graphicRect: o.graphicRect } : {}),
      // Never onto an ALREADY-pinned cue (R16 §68): the second override pass
      // runs after `splitCues`, and re-applying a pinned scene's original
      // window to its first half — which kept the scene's id — would undo
      // the cut and overlap the second half. An unsplit pinned cue skips a
      // byte-identical re-application; a not-yet-pinned cue pins as before.
      // A SRC-anchored pin is NOT applied here: this function has no map, and
      // the numbers it would need depend on which clock `cues` is on. The
      // caller resolves them first (`resolveSrcTimingPins`, above) — reaching
      // this branch with a src entry means no pre-pass ran, and doing nothing
      // is the only honest answer available (guessing an output window from a
      // source second is exactly the old-clock lie this arm removes).
      // A clip's pin is read capped at its played length (`maxCueSec`, on the
      // MERGED props so a speed edit in the same entry counts): a pin an older
      // edge drag stored longer than the clip is the window the live retime
      // already drew, so produce renders what the preview showed. The stored
      // doc keeps the author's numbers; only the read is capped.
      ...(pins && o.timing && !isSrcTiming(o.timing)
        ? {
            startSec: o.timing.startSec,
            endSec: cappedEndSec({ component, props }, o.timing.startSec, o.timing.endSec),
            pinned: true,
          }
        : {}),
    };
    return swapped ? withSwappedReveal(merged) : merged;
  });
  // A clip's speed edit changes how long the clip plays, and the window has
  // to follow it (a faster clip's slot shrinks, the speaker shows after it):
  // the prop merge above runs AFTER assembly, so nothing else re-derives
  // `endSec`. A second pass over `out` rather than inside the map, because
  // the neighbour that limits a slowed clip is the neighbour as merged —
  // a pin may just have moved it. Done here, once, so produce and the
  // editor's memo get the same window.
  const retimed = out.map((merged, i) => {
    const cue = cues[i]!;
    const o = effectiveOverride(doc.scenes, cue.id, ownFraming);
    if (!o) return merged;
    const nextStartSec = out
      .filter((c) => c !== merged && c.startSec > merged.startSec)
      .reduce<number | undefined>((lo, c) => (lo === undefined || c.startSec < lo ? c.startSec : lo), undefined);
    const endSec = clipSpeedEndSec({
      cue,
      merged,
      setsSpeed: "speed" in o.props,
      // Any timing entry, a src one included: a pin is the author's own
      // window and stays as dragged (read capped at the clip's length,
      // above). `cue.pinned` too — an earlier pass already applied that
      // window.
      pinned: o.timing !== undefined || cue.pinned === true,
      nextStartSec,
    });
    return endSec === merged.endSec ? merged : { ...merged, endSec };
  });
  return { cues: retimed, orphans };
}

/** `cue` minus its `video`/`pip` — the SAME object when it has neither, so
 * produce's unframed fill halves pass through `applyOverrides` untouched. */
function withoutFraming<T extends Pick<SceneCue, "video" | "pip">>(cue: T): T {
  if (cue.video === undefined && cue.pip === undefined) return cue;
  const { video: _video, pip: _pip, ...rest } = cue;
  return rest as T;
}

/** `endSec`, held to `startSec` plus the cue's longest length (`maxCueSec`);
 * unchanged for a cue with no fixed length. */
function cappedEndSec(
  cue: Pick<SceneCue, "component" | "props">,
  startSec: number,
  endSec: number,
): number {
  const max = maxCueSec(cue);
  return max === undefined ? endSec : Math.min(endSec, startSec + max);
}

/**
 * The window end a ClipScene's speed override gives it: `startSec` plus the
 * clip's longest length (`maxCueSec`: `durationSec / speed`, capped as
 * `assembleScenes` caps a clip at `MAX_SCENE_SEC` from the start) and cut
 * at the next scene's start less the gap the timing clamps keep
 * (`PINNED_GAP_SEC`, `reclampPinnedTiming`). `merged.endSec` unchanged when
 * the rule does not apply.
 *
 * Applies only when every one of these holds:
 * - the cue is a ClipScene before and after the merge (a stray `speed` on a
 *   card means nothing; ClipScene never swaps, `resolveSwappedProps`);
 * - the override itself sets `speed` (a `muted` edit must not re-time);
 * - nothing pins the window (`pinned`);
 * - it is not a split half: a half's window is a piece of the clip, never
 *   the clip's whole length;
 * - the merged speed differs from the cue's own pre-override speed. This is
 *   what keeps a no-op edit from re-lengthening a clip assembly already cut
 *   at 15s or at the video's end, and what makes the second override pass
 *   (produce.ts and App.tsx both run one) leave the first pass's window be:
 *   by then the cue's own props carry the merged speed.
 *
 * The output's end is not applied: `applyOverrides` has no clock, and
 * `resolveSrcTimingPins` documents why it takes no map. A slowed LAST clip
 * can therefore run past the video's end; `fillPlainCues` adds no take past
 * a cue, and no frame past the composition's end is ever rendered.
 *
 * The neighbour cut only limits growth: a slowed clip whose neighbour
 * already overlaps it keeps the window it had, rather than being cut below
 * it — or below its own start, which no window may be.
 */
export function clipSpeedEndSec(input: {
  /** The cue before this override. */
  cue: SceneCue;
  /** The cue after the merge: its props carry the override's speed. */
  merged: SceneCue;
  setsSpeed: boolean;
  pinned: boolean;
  nextStartSec: number | undefined;
}): number {
  const { cue, merged } = input;
  if (cue.component !== "ClipScene" || merged.component !== "ClipScene") return merged.endSec;
  if (!input.setsSpeed || input.pinned || splitRootId(cue.id) !== cue.id) return merged.endSec;
  if (merged.props === undefined || clipSpeed(merged.props) === clipSpeed(cue.props)) return merged.endSec;
  const max = maxCueSec(merged);
  if (max === undefined) return merged.endSec;
  const wanted = merged.startSec + max;
  const hi =
    input.nextStartSec === undefined ? Number.POSITIVE_INFINITY : input.nextStartSec - PINNED_GAP_SEC;
  return Math.min(wanted, Math.max(hi, merged.endSec));
}

/**
 * A component swap re-sizes the cue's item times (reveal-timing final review
 * M-2). The matched times belong to the OLD component's items — kept, item i
 * of the new component would ride a word that is not its text. All-null, at
 * the NEW component's rendered count, keeps the cue a new plan so the items
 * pace (spec §7); a new component that does not stagger carries no reveal,
 * the same rule `assembleScenes` applies. A legacy cue (no `reveal`) stays
 * legacy. `entryAtSec` is kept: the swap does not move where the graphic
 * enters, and the start is still that word's.
 *
 * A swap TO BulletList drops `reveal` (graphic-editor-modal §1, AG1): before
 * BulletList had reveal items this swap already came out without one, so
 * the swapped list rendered on its 7-frame stagger, and an all-null reveal
 * would now put it on the paced path instead.
 */
function withSwappedReveal(cue: SceneCue): SceneCue {
  if (!cue.reveal || cue.component === undefined || cue.props === undefined) return cue;
  const { reveal: _stale, ...rest } = cue;
  if (cue.component === "BulletList") return rest;
  const count = revealItemTexts(cue.component, cue.props)?.length ?? 0;
  if (count === 0) return rest;
  return { ...rest, reveal: { itemAtSec: Array.from({ length: count }, () => null) } };
}

/**
 * The components whose items can land on words (graphic-editor-modal
 * Terms, "Covered components"). Not TerminalMock: it reveals per window,
 * and windows are not editable in the modal. Not PhoneDemo: its pills are
 * not in the add form. Exported for the modal, which writes `itemPins`
 * only for these (§6).
 */
export const ITEM_TIMING_COMPONENTS = [
  "BulletList",
  "FlowDiagram",
  "StrikethroughReveal",
  "ChatMock",
  "CardRow",
] as const satisfies readonly SceneComponentId[];
type ItemTimingComponent = (typeof ITEM_TIMING_COMPONENTS)[number];

function isItemTimingComponent(component: string): component is ItemTimingComponent {
  return (ITEM_TIMING_COMPONENTS as readonly string[]).includes(component);
}

/**
 * What `resolveItemTimings` needs to know about one root (§3, §4): its
 * component and merged props as the UNSPLIT list has them, and its block
 * window. `window` null is rule 4 of the window: the graphic is skipped
 * with a note.
 */
export type ItemTimingRoot = {
  component: string;
  props: Record<string, unknown>;
  window: { srcStart: number; srcEnd: number } | null;
};

/**
 * A root's block window in SOURCE seconds (graphic-editor-modal Terms,
 * "Block window"), from stored source data only, never from the cue's
 * output times: `minScene`, the 15 s cap, gaps and seams put a cue's ends
 * in different places on different clocks, and a window read off them would
 * hand the editor and produce different words. In this order:
 *
 * 1. The root's timing pin, by form. A src pin is its stored span, but only
 *    where `resolveTimingPin(pin, liveMap)` is non-null: an inert pin does
 *    not move the graphic on that clock, so it must not narrow its words
 *    either. A legacy pin's numbers are output seconds on the clock they
 *    were written for (the editor's old clock; produce's run map once
 *    `remapOverridesThroughRecut` has re-anchored them), so they convert
 *    with THAT clock's `toSource`, passed as `pinMap`. Read from the raw
 *    doc, never a `resolveSrcTimingPins` result: there a src pin has
 *    already become output seconds and would read as a legacy one.
 * 2. An added graphic: its entry's span, the one the add stored.
 * 3. A plan cue: its first anchor word's source start to its last anchor
 *    word's source end. Indices are into `words`, the run's transcript list
 *    in both pipelines (Terms).
 * 4. Otherwise none.
 *
 * Half-open `[srcStart, srcEnd)`, as `resolveItemWords` reads it.
 */
export function blockWindow(
  rootCue: SceneCue,
  doc: OverrideDoc,
  words: readonly Word[],
  pinMap: TimeMap,
  liveMap: TimeMap,
): { srcStart: number; srcEnd: number } | null {
  const timing = doc.scenes[rootCue.id]?.timing;
  if (timing !== undefined) {
    if (!isSrcTiming(timing)) {
      // Produce converts the re-anchored numbers through the run map, the
      // editor the stored ones through its old clock: the same source second
      // up to float noise, which matters only for a word starting exactly on
      // a pin edge.
      return { srcStart: pinMap.toSource(timing.startSec), srcEnd: pinMap.toSource(timing.endSec) };
    }
    if (resolveTimingPin(timing, liveMap) !== null) {
      return { srcStart: timing.srcStart, srcEnd: timing.srcEnd };
    }
  }
  // The first entry with the id, produce's rule for a repeated id (fix-wave M1).
  const added = doc.addedScenes?.find((e) => e.id === rootCue.id);
  if (added !== undefined) return { srcStart: added.srcStart, srcEnd: added.srcEnd };
  const anchor = rootCue.anchor;
  const first = anchor ? words[anchor.startWord] : undefined;
  const last = anchor ? words[anchor.endWord] : undefined;
  if (first === undefined || last === undefined) return null;
  return { srcStart: first.start, srcEnd: last.end };
}

/** The root ids whose own entry carries the marker. A split half's own
 * `itemPins` is not a root's (§3 works per root; the modal opens the root
 * from a half, §5). */
function itemTimingRootIds(doc: OverrideDoc): string[] {
  return Object.keys(doc.scenes).filter(
    (id) => doc.scenes[id]?.itemPins !== undefined && splitRootId(id) === id,
  );
}

/**
 * The `roots` argument of `resolveItemTimings`, taken from an UNSPLIT cue
 * list (§4): one entry per marked root id present in `cues`, with that
 * cue's component and merged props and its `blockWindow`. Produce's call
 * (both maps the run's) and the editor's call at its first `applyOverrides`
 * (`pinMap` the old clock, `liveMap` the live one) are this one function, so
 * the two cannot build their roots differently.
 */
export function itemTimingRoots(
  cues: readonly SceneCue[],
  doc: OverrideDoc,
  words: readonly Word[],
  pinMap: TimeMap,
  liveMap: TimeMap,
): Map<string, ItemTimingRoot> {
  const roots = new Map<string, ItemTimingRoot>();
  for (const id of itemTimingRootIds(doc)) {
    const cue = cues.find((c) => c.id === id);
    if (cue === undefined || cue.component === undefined) continue;
    roots.set(id, {
      component: cue.component,
      props: cue.props ?? {},
      window: blockWindow(cue, doc, words, pinMap, liveMap),
    });
  }
  return roots;
}

/** An item's text as a pin stores it (Terms, "Item"): CardRow's `[text,
 * sub]` alternatives joined with " · ", the one line the modal shows.
 * Exported for the modal, whose Save writes each pinned row's current text
 * (§6): the stale-text check below compares against exactly this join, so
 * a second copy that joined differently would turn every saved CardRow pin
 * auto on the next resolve. */
export function itemPinText(item: RevealItem): string {
  return typeof item === "string" ? item : item.join(" · ");
}

/**
 * Every item's time on the live clock for each root with word timing on
 * (graphic-editor-modal §3). List-level because step 5 needs the override
 * merge (`effectiveOverride`) per cue, which was private to this module
 * when this was written (it is exported since take-framing-identity P1, for
 * the editor's ⌘B framing copy). It reads only `props` there, so the
 * split's `ownFraming` set is not needed.
 *
 * For each root id whose own entry has `itemPins` and whose root component
 * is covered:
 * 1. texts from the root's merged props (a split half's own text edit does
 *    not re-time items, call 5);
 * 2. stale pins become auto with a note: all of them when the component or
 *    the count differs, one when its stored text differs. Only a pin that
 *    was set is reported: an all-auto marker has nothing to lose;
 * 3. `resolveItemWords` over the block words on `map`;
 * 4. every cue with that root id AND the root's component gets
 *    `reveal.itemAtSec`, the word time less `ITEM_LEAD_SEC` floored at 0
 *    (assembly's rule, `plannedCue`). A half its own override swapped is
 *    left as `withSwappedReveal` made it;
 * 5. `props.reveal = "synced"` only with a bounding pin (pinned or cut) and
 *    no `reveal` in that cue's own effective override, so the author's own
 *    choice always wins and auto-only lists keep the renderer's decision;
 * 6. nothing else: `startSec`, `endSec` and `entryAtSec` are the cue's.
 *
 * `roots`: built by `itemTimingRoots` from the UNSPLIT list at the first
 * `applyOverrides`, and the resolve run after the LAST one, in produce and
 * the editor alike (§4). Resolved before the split, a half's own swap met a
 * resolved `reveal` in produce and none in the editor, so a reveal-less
 * root's swapped half rendered paced in one and staggered in the other
 * (item-timing-parity.test.ts). Required, with no derive-from-`cues`
 * default: both real callers pass a list that is already split, where a
 * default would read the root off its first half, and a hide on the root
 * id (`splitThenDropHidden`) removes that half while the other still needs
 * the root's times. `doc` is the RAW doc (see
 * `blockWindow`); `map` is the live clock the cues are on.
 *
 * A doc with no marker, or nothing to write, returns the very same `cues`
 * array: a project without `itemPins` costs nothing and renders byte-equal
 * (AG1).
 */
export function resolveItemTimings(
  cues: SceneCue[],
  doc: OverrideDoc,
  words: readonly Word[],
  map: TimeMap,
  roots: ReadonlyMap<string, ItemTimingRoot>,
): { cues: SceneCue[]; notes: string[] } {
  const ids = itemTimingRootIds(doc);
  if (ids.length === 0) return { cues, notes: [] };
  const notes: string[] = [];
  const allWords = words.map((w) => ({ text: w.text, srcStart: w.start }));
  // Once per call, not per root: `mapWord` walks the spans.
  const wordTimes = words.map((w) => wordOutputStart(w, map));
  const timed = new Map<string, { component: string; itemAtSec: (number | null)[]; bounded: boolean }>();

  for (const id of ids) {
    const root = roots.get(id);
    if (root === undefined || !isItemTimingComponent(root.component)) continue;
    if (root.window === null) {
      notes.push(`scene "${id}": no block window to time its items in — item timing skipped`);
      continue;
    }
    const texts = revealItemTexts(root.component, root.props) ?? [];
    const stored = doc.scenes[id]!.itemPins!;
    const anyPin = stored.pins.some((p) => p !== null);
    let pins: ({ src: number; text: string } | null)[];
    if (stored.component !== root.component) {
      if (anyPin) {
        notes.push(
          `scene "${id}": its item pins were made for ${stored.component}, not ${root.component} — ` +
            `every item is matched by its text`,
        );
      }
      pins = texts.map(() => null);
    } else if (stored.pins.length !== texts.length) {
      if (anyPin) {
        notes.push(
          `scene "${id}": ${stored.pins.length} item pins for ${texts.length} items — ` +
            `every item is matched by its text`,
        );
      }
      pins = texts.map(() => null);
    } else {
      pins = stored.pins.map((p, k) => {
        if (p === null || p.text === itemPinText(texts[k]!)) return p;
        notes.push(`scene "${id}" item ${k + 1}: its text changed since it was pinned`);
        return null;
      });
    }
    const resolved = resolveItemWords(texts, allWords, root.window, (i) => wordTimes[i] !== null, pins);
    notes.push(...resolved.notes.map((n) => `scene "${id}" ${n}`));
    timed.set(id, {
      component: root.component,
      itemAtSec: resolved.items.map((item) => {
        const at = item.word === null ? null : (wordTimes[item.word] ?? null);
        return at === null ? null : Math.max(0, at - ITEM_LEAD_SEC);
      }),
      bounded: resolved.items.some((item) => item.state === "pinned" || item.state === "cut"),
    });
  }

  if (timed.size === 0) return { cues, notes };
  const out = cues.map((cue) => {
    const t = timed.get(splitRootId(cue.id));
    if (t === undefined || cue.component !== t.component) return cue;
    const ownProps = effectiveOverride(doc.scenes, cue.id)?.props ?? {};
    const synced = t.bounded && !("reveal" in ownProps);
    return {
      ...cue,
      ...(synced ? { props: { ...cue.props, reveal: "synced" } } : {}),
      reveal: { ...cue.reveal, itemAtSec: t.itemAtSec },
    };
  });
  return { cues: out, notes };
}

/**
 * A split half shorter than this is a slip, not an edit — the split is
 * ignored rather than minting an unusably thin cue. Exported so the editor
 * can refuse the keystroke up front instead of silently no-opping.
 */
export const SPLIT_MIN_PIECE_SEC = 0.3;

/** How far a split's would-be second cut must sit from its pass-1 cut before
 * produce names it in a `cuts only … now` note (split-positions-by-source D5). */
export const DOUBLE_CUT_NOTE_SEC = 0.3;

/**
 * Cut cues at the stored split points (R16 §61).
 *
 * Both halves keep everything but their window; the half STARTING at the
 * split takes the id `${rootId}@${split.id}` — named by the split's OWN
 * minted id (§137), so edits on it stay attached while the split exists,
 * survive further splits of the same original cue, and are reported as
 * orphans (never misapplied) if the split is removed. The id used to be
 * recomputed from the split's CURRENT start time, which meant a re-cut
 * re-anchoring `at` renamed the half and orphaned every override on it —
 * the field case where a deleted scene came back after a 0.6s cut.
 * Runs AFTER `fillPlainCues` so takes split like scenes do, and
 * BEFORE the final override pass so the halves' own edits (framing, timing,
 * elements) land on them. A split that misses every cue — after a re-plan
 * moved the material — is skipped; the time stays in the doc, harmless.
 * NOTE for graphic halves: the second half re-enters through its component's
 * intro animation (a Sequence restarts at its own frame 0) — acceptable for
 * the feature's real use, cutting takes and re-timing halves.
 */
export function splitCues(
  cues: readonly SceneCue[],
  splits: readonly ResolvedSplitPoint[],
): SceneCue[] {
  return splitCuesWithLanding(cues, splits).cues;
}

/**
 * `splitCues`, also reporting where each split LANDED (take-framing-identity
 * P2): split id → the root id of the cue it actually cut. A take half's key
 * follows its root's ordinal, so after a cut in front the half the render
 * makes can sit under a different root than the one its edit was keyed to;
 * `rekeyTakeHalves` reads this map to move the edit onto the piece the
 * render really has. The root, never the host cue's own id — a second split
 * inside `take-0@3000` still names its piece `take-0@<id>`. A split the
 * margin test skips or that misses every cue is absent: it made no piece, so
 * there is nothing to re-key it to.
 *
 * `landedHost` is the same map with the host cue's OWN id — the piece the
 * split actually cut, which for a chained split is `root@other`
 * (split-positions-by-source R9-1). A second map rather than a changed
 * `landed`: `rekeyTakeHalves` builds `${root}@${sid}` from `landed` and
 * would mint `take-3@5000@sid` from a host id. `survivingLandings` needs
 * the host, because after fc1 cuts `shot-s1`, fc2's halves are
 * `shot-s1@fc1` and `shot-s1@fc2` — testing the root `shot-s1` would count
 * fc2 as landed with both of its halves hidden (R7 S4).
 */
export function splitCuesWithLanding(
  cues: readonly SceneCue[],
  splits: readonly ResolvedSplitPoint[],
): { cues: SceneCue[]; landed: Map<string, string>; landedHost: Map<string, string> } {
  const out = [...cues];
  const landed = new Map<string, string>();
  const landedHost = new Map<string, string>();
  for (const s of [...splits].sort((a, b) => a.at - b.at)) {
    const i = out.findIndex(
      (c) => s.at >= c.startSec + SPLIT_MIN_PIECE_SEC && s.at <= c.endSec - SPLIT_MIN_PIECE_SEC,
    );
    if (i === -1) continue;
    const cue = out[i]!;
    landed.set(s.id, splitRootId(cue.id));
    landedHost.set(s.id, cue.id);
    // Derive from the ROOT id, not the (possibly already-split) cue id:
    // `take-0@6000`, never `take-0@3000@6000` — so a half's id depends only
    // on the original cue and the split that made it, and adding an EARLIER
    // split cannot rename later halves out from under their edits.
    out.splice(
      i,
      1,
      { ...cue, endSec: s.at },
      // The suffix comes from the SPLIT's own id, not from `s.at` — that is
      // the §137 fix. The second half starts AT the split, not on the entry
      // word, so it drops `entryAtSec` — kept, the live preview would
      // re-derive its start from the first half's word (reveal-timing final
      // review I-3).
      { ...secondHalfBase(cue), id: `${cue.id.split("@")[0]}@${s.id}`, startSec: s.at },
    );
  }
  return { cues: out, landed, landedHost };
}

function secondHalfBase(cue: SceneCue): SceneCue {
  const { entryAtSec: _firstHalfEntry, ...rest } = cue;
  return rest;
}

export interface DropHiddenResult {
  cues: SceneCue[];
  /** Ids the edit layer hid, in cue order — for the console and the ghosts. */
  hidden: string[];
}

/**
 * Drop the cues the user deleted. A separate pass rather than a branch in
 * `applyOverrides`, deliberately: that function's 1:1 contract (every cue in
 * → every cue out) is load-bearing for its callers and much of its test
 * suite, and hiding is the one edit that breaks it. Runs immediately after
 * it, in `produce.ts` and the editor's live memo alike — BEFORE the plain
 * fill, so a deleted scene's window becomes an editable take on both sides.
 */
export function dropHiddenCues(cues: readonly SceneCue[], doc: OverrideDoc): DropHiddenResult {
  const hidden: string[] = [];
  const out = cues.filter((cue) => {
    if (doc.scenes[cue.id]?.hidden !== true) return true;
    hidden.push(cue.id);
    return false;
  });
  return { cues: out, hidden };
}

/**
 * Split at the stored split points BEFORE dropping hidden cues (PLAN
 * 2026-08-04 Task 1, bug 3).
 *
 * `dropHiddenCues` matches by the EXACT id the user deleted, and a split
 * root's `hidden` is meant to apply only to "the root's own post-split
 * segment (the half that still carries the bare id)" per `effectiveOverride`
 * above — but `produce.ts` and the editor's live memo both called
 * `dropHiddenCues` on the ROOT cues, before `splitCues` had run. That erased
 * the ENTIRE pre-split window (both halves at once); the plain fill then
 * covered it with one take, and the later `splitCues` call cut that PLAIN
 * take into two plain pieces — killing the graphic on the half the user
 * never asked to delete (field case: `scene-6` deleted, `scene-6@36400` died
 * with it). Splitting first means a hidden root id only ever matches the
 * post-split cue that kept the bare id, exactly the exception
 * `effectiveOverride` already promises. Safe to call again after the fill's
 * own `splitCues` pass — re-splitting at a boundary that already exists is a
 * no-op (the split point sits exactly on the joint, so neither piece's
 * window contains it).
 */
export function splitThenDropHidden(
  cues: readonly SceneCue[],
  doc: OverrideDoc,
  // The graphic pass's points: `pass1SplitPoints(doc.splits, map)` in
  // produce and the editor (split-positions-by-source R8-2), so an inert
  // split cuts nothing. Default: every `at` entry, unfiltered — src-only
  // splits have no `at` and are correctly absent.
  points: readonly ResolvedSplitPoint[] = atSplitPoints(doc.splits),
): SplitDropResult {
  const split = splitCuesWithLanding(cues, points);
  return { ...dropHiddenCues(split.cues, doc), landed: split.landed, landedHost: split.landedHost };
}

/** `splitThenDropHidden`'s result: the drop, plus where each split landed
 * (split-positions-by-source R8-4, R9-1). Both maps are taken BEFORE the
 * hidden drop — a landing whose pieces were all hidden still landed here,
 * and `survivingLandings` is what decides whether it counts. */
export type SplitDropResult = DropHiddenResult & {
  /** Split id → the ROOT id of the cue it cut (`splitCuesWithLanding`). */
  landed: Map<string, string>;
  /** Split id → the id of the piece it actually cut. */
  landedHost: Map<string, string>;
};

/**
 * The graphic-pass landings that still count after the hidden drop and the
 * overlap drop (split-positions-by-source R7-2, R8-4): a split stays
 * "landed" only while its host piece (`landedHost`'s id) or the half it made
 * (`${root}@${sid}`) is in `shown`. Every other split goes to pass 2 and
 * cuts its take at `toOutput(src)` — the reason this exists: a split whose
 * graphic halves are both hidden made nothing anyone sees, and treating it
 * as landed would leave the take under them uncut (r6 B2). `shown` is the
 * list after BOTH drops — produce's `visibleCues`, the editor's
 * `covered.cues` — since an added graphic dropped for overlap is just as
 * gone as a hidden one.
 */
export function survivingLandings(
  landedHost: ReadonlyMap<string, string>,
  shown: readonly SceneCue[],
): Set<string> {
  const ids = new Set(shown.map((c) => c.id));
  const out = new Set<string>();
  for (const [sid, host] of landedHost) {
    if (ids.has(host) || ids.has(`${splitRootId(host)}@${sid}`)) out.add(sid);
  }
  return out;
}

/**
 * The one-time change, said out loud (split-positions-by-source D5, R7-1):
 * for each split that landed in the graphic pass and survived, dry-run
 * where pass 2 WOULD have cut it — `toOutput(src)` on `pass2Input`, the
 * filled and carved list pass 2 receives — and name it when that is a
 * different cut. Before this design produce cut such a split twice, once at
 * its stale `at` and again at `src`, minting two cues of one name; now it
 * cuts only the graphic. `G` is the root of the piece pass 1 cut
 * (`splitRootId(host)`, R9-1), `H` the root of the cue the dry run lands on,
 * of any kind. Fires only for splits whose anchors had drifted apart, and
 * once: `reconcileSplitAnchors` then writes `src` onto `at`, so the next
 * run's dry-run point sits on the joint pass 1 made and lands nowhere.
 *
 * The 0.3 s test is the design's stated bar. The landing margin almost
 * always implies it — a point within 0.3 s of the joint pass 1 made at `at`
 * cannot clear the margin of the cue on either side of that joint — but it
 * is stated, not assumed (r8 m5), for a list whose joint moved (a re-clamped
 * pin).
 */
export function doubleCutNotes(
  splits: readonly Split[],
  pass1Surviving: ReadonlySet<string>,
  landedHost: ReadonlyMap<string, string>,
  pass2Input: readonly SceneCue[],
  map: TimeMap,
): string[] {
  const landedInPass1 = splits.filter((s) => pass1Surviving.has(s.id));
  const { points } = resolveSplitPoints(landedInPass1, map);
  const dry = splitCuesWithLanding(pass2Input, points);
  const notes: string[] = [];
  for (const s of landedInPass1) {
    const host = landedHost.get(s.id);
    const wouldHave = dry.landed.get(s.id);
    const point = points.find((p) => p.id === s.id);
    if (host === undefined || wouldHave === undefined || point === undefined || s.at === undefined) continue;
    // Same 0.3 s as the landing margin, but named on its own: the note's
    // threshold must not move if the margin does (split-positions review M2).
    if (Math.abs(point.at - s.at) <= DOUBLE_CUT_NOTE_SEC) continue;
    notes.push(`split ${s.id} cuts only ${splitRootId(host)} now (it used to cut ${wouldHave} too)`);
  }
  return notes;
}

/**
 * Stamp every scene override with the anchor of the cue it currently targets
 * — the edit's identity across a re-plan (see SceneOverrideSchema.anchor).
 * Called by the EDITOR at save time, from the cues in its memory, never from
 * render-props.json on disk: after a mid-session re-render the disk can
 * describe a newer plan than the one the user is looking at, and stamping
 * from it would record the wrong identity — the misapply this exists to stop.
 * Cues without an anchor (plain takes, pre-anchor render-props) stamp nothing.
 *
 * RE-stamps on every save, deliberately: the cue on screen is always the
 * freshest truth about what the user is editing, so a stale stamp from an
 * earlier plan is overwritten rather than preserved. A split half's cue
 * carries its root's anchor verbatim (`splitCues` spreads the root cue), so
 * the `id@<split id>` entry stamps through the same by-id lookup as its root.
 *
 * `doc` must have been through `OverrideDocSchema` — the `captionEditsToKeep`
 * rule: a literal `"__proto__"` key surviving `JSON.parse` as an own property
 * would assign through the prototype in the record rebuild below.
 */
export function stampSceneAnchors(doc: OverrideDoc, cues: readonly SceneCue[]): OverrideDoc {
  const anchorById = new Map<string, SceneAnchor>();
  for (const c of cues) {
    if (c.anchor) anchorById.set(c.id, c.anchor);
  }
  const scenes: Record<string, SceneOverride> = {};
  for (const [id, entry] of Object.entries(doc.scenes)) {
    const anchor = anchorById.get(id);
    scenes[id] = anchor ? { ...entry, anchor } : entry;
  }
  return { ...doc, scenes };
}

/** Shared word count of two anchors — inclusive word-index ranges, so
 * touching at a single word counts as 1 and disjoint ranges go ≤ 0. */
const wordOverlap = (a: SceneAnchor, b: SceneAnchor): number =>
  Math.min(a.endWord, b.endWord) - Math.max(a.startWord, b.startWord) + 1;

/**
 * The inert suffix a misapply-blocked edit is parked under. `#` never
 * appears in a cue id (`scene-${i}`, `take-*`, split halves use `@`), so a
 * parked key matches no cue and the edit sits harmless — data and anchor
 * intact — until a later plan brings its words back and rescues it.
 */
const PARKED_SUFFIX = "#orphaned";

/** The one exported spelling of the parked-key convention: produce's orphan
 * warning must ask this, never re-spell the literal, or the two sides drift. */
export function isParkedOverrideKey(key: string): boolean {
  return key.endsWith(PARKED_SUFFIX);
}

/** The key a parked entry was parked FROM — what the user's warning should
 * name, since the suffix is bookkeeping, not something they ever typed. */
export function parkedOverrideBaseKey(key: string): string {
  return isParkedOverrideKey(key) ? key.slice(0, -PARKED_SUFFIX.length) : key;
}

/** The key an entry parks under — the builder half of the same convention,
 * for callers outside this file (`rekeyTakeHalves`), so the suffix has one
 * spelling. `parkedOverrideBaseKey(parkedOverrideKey(k)) === k`. */
export function parkedOverrideKey(base: string): string {
  return `${base}${PARKED_SUFFIX}`;
}

export interface SceneRemapResult {
  doc: OverrideDoc;
  /** Human sentences for produce to print — one per re-keyed, parked, or blocked entry. */
  notes: string[];
}

/**
 * Re-key scene overrides onto the cues that carry their WORDS — the
 * produce-side counterpart of `stampSceneAnchors` above
 * (handoff-edit-anchoring; §137 is the caption-side precedent).
 *
 * Ids are positional (`scene-${i}`) and a re-plan renumbers them freely: in
 * the two plan pairs measured for this change, 8/11 and 2/10 ids moved while
 * every anchor still found its moment at 100% overlap — and in the field,
 * `scene-4` was a TerminalMock over words 85..116 in one plan and a
 * FlowDiagram over words 47..57 in the next. An edit keyed by id alone lands
 * on that impostor silently. So the stored anchor, not the key, is the
 * edit's identity: an entry whose id still means the same moment (any word
 * overlap) is untouched; one whose words moved follows them to their new id;
 * one whose words are GONE while its id points at a different moment is
 * parked under `${key}#orphaned` rather than left to join the impostor. A
 * parked entry's root id is historical, not a claim on today's cue, so it
 * skips the id-agreement shortcut and matches purely by anchor. A parked
 * entry whose words are STILL gone stays quiet on later runs; one whose
 * words are back while its target key is held re-parks and re-notes on
 * EVERY run — deliberately, because that collision is actionable.
 *
 * Anchor-less (pre-migration) entries pass through byte-identical with no
 * note — the same no-retroactive-protection posture §137 took for captions.
 * Total on any parsed doc: conflicts resolve deterministically (kept entries
 * are immovable; contending re-keys go to the larger overlap; an occupied
 * park slot keeps its incumbent), never a throw.
 *
 * Runs on the post-fill, PRE-`splitCues` cue list, so a split-half key
 * (`id@splitId`) re-keys by its ROOT and keeps its suffix — the half cue it
 * must match only exists after `splitCues` runs. `doc` must have been
 * through `OverrideDocSchema` — the `captionEditsToKeep` rule: a literal
 * `"__proto__"` key surviving `JSON.parse` as an own property would assign
 * through the prototype in the record rebuild below.
 */
export function remapSceneOverrides(
  doc: OverrideDoc,
  cues: readonly SceneCue[],
): SceneRemapResult {
  // Anchor-bearing root cues only. Plain fill takes carry no anchor by
  // construction, and the `@` filter guards against a caller passing a
  // POST-split list — a half carries its root's anchor verbatim
  // (`splitCues` spreads the root cue), and matching a half's id here would
  // mint double-suffixed keys like `scene-1@2000@abc`.
  //
  // Added graphics are never a TARGET (editor-added-graphics §3): an added
  // cue sits on words the plan also spoke over, so a planned id's orphaned
  // edits would otherwise re-key onto the author's graphic — another scene's
  // props and timing dressing a block it never was.
  const anchored = cues.filter(
    (c): c is SceneCue & { anchor: SceneAnchor } =>
      c.anchor !== undefined && !c.id.includes("@") && !isAddedKey(c.id),
  );
  const notes: string[] = [];
  const scenes: Record<string, SceneOverride> = {};
  interface Claim {
    key: string;
    entry: SceneOverride;
    /** Where this entry lands if it loses its target: `${baseKey}#orphaned`. */
    parkKey: string;
    ov: number;
  }
  /** Entries headed for a park slot, with the sentence explaining why. */
  const parks: Array<{ key: string; entry: SceneOverride; parkKey: string; note: string }> = [];
  /** Re-keying entries, grouped by the key they want — collisions resolve below. */
  const rekeys = new Map<string, Claim[]>();

  for (const [key, entry] of Object.entries(doc.scenes)) {
    if (isAddedKey(key)) {
      // Never MOVED either (editor-added-graphics §3). The anchor logic below
      // exists because planned ids are positional and a re-plan renumbers
      // them; an added id is minted once by the editor and never reused, so
      // the key itself is the identity. A missing cue means the entry was
      // skipped or dropped this run and its edits wait for it; a cue whose
      // words moved is still the same graphic, re-anchored from its source
      // span — parking it would strand every edit the author made to it.
      scenes[key] = entry;
      continue;
    }
    const stored = entry.anchor;
    if (!stored) {
      // Pre-migration entry: exactly today's id-only behaviour, silently.
      scenes[key] = entry;
      continue;
    }
    const isParked = key.endsWith(PARKED_SUFFIX);
    const baseKey = isParked ? key.slice(0, -PARKED_SUFFIX.length) : key;
    const at = baseKey.indexOf("@");
    const rootId = at === -1 ? baseKey : baseKey.slice(0, at);
    const parkKey = `${baseKey}${PARKED_SUFFIX}`;
    const current = anchored.find((c) => c.id === rootId);
    if (!isParked && current && wordOverlap(stored, current.anchor) > 0) {
      scenes[key] = entry; // the id still means the same moment
      continue;
    }
    // Id missing, pointing at a different moment, or historical (parked):
    // follow the anchor.
    const best = anchored
      .map((c) => ({ c, ov: wordOverlap(stored, c.anchor) }))
      .filter((x) => x.ov > 0)
      // Larger overlap first; on a tie, the cue whose id matches the stored
      // root (reachable only for parked entries — an unparked id match with
      // overlap was kept above), then the earlier cue.
      .sort(
        (a, b) =>
          b.ov - a.ov ||
          Number(b.c.id === rootId) - Number(a.c.id === rootId) ||
          a.c.startSec - b.c.startSec,
      )[0];
    if (!best) {
      if (!isParked && current) {
        // The words are gone AND the id now belongs to a different moment.
        // Leaving the entry under `key` would join the impostor — the exact
        // silent misapply this pass exists to prevent. Park it.
        parks.push({
          key,
          entry,
          parkKey,
          note: `edit for ${key} parked — its words left the plan, and ${rootId} now shows a different moment`,
        });
      } else {
        // The old id matches nothing (or the entry is already parked):
        // today's orphan path — `applyOverrides` reports it, nothing can
        // misapply, so no note either.
        scenes[key] = entry;
      }
      continue;
    }
    const newKey = at === -1 ? best.c.id : `${best.c.id}${baseKey.slice(at)}`;
    const list = rekeys.get(newKey) ?? [];
    list.push({ key, entry, parkKey, ov: best.ov });
    rekeys.set(newKey, list);
  }

  for (const [newKey, contenders] of rekeys) {
    if (scenes[newKey] !== undefined) {
      // Kept entries are immovable: an anchor-less one must behave exactly
      // as today, and an id-plus-anchor match is the strongest claim there
      // is. A re-keyer arriving at a held key parks instead of evicting.
      for (const c of contenders) {
        parks.push({
          key: c.key,
          entry: c.entry,
          parkKey: c.parkKey,
          note: `edit for ${c.key} parked — ${newKey} already carries its own edit`,
        });
      }
      continue;
    }
    // Two entries re-keying onto one cue: the larger overlap wins, the loser
    // parks, both get a sentence. On an exact tie, doc order — deterministic,
    // and as good as any claim two different stored anchors can make on the
    // same cue. (`sort` is stable, so equal overlaps keep insertion order.)
    const [winner, ...losers] = [...contenders].sort((a, b) => b.ov - a.ov);
    scenes[newKey] = winner!.entry;
    notes.push(
      winner!.key.endsWith(PARKED_SUFFIX)
        ? `edit for ${winner!.key} rescued to ${newKey} — its words are back in the plan`
        : `edit for ${winner!.key} re-keyed to ${newKey} — the plan renumbered, its words moved there`,
    );
    for (const l of losers) {
      parks.push({
        key: l.key,
        entry: l.entry,
        parkKey: l.parkKey,
        note: `edit for ${l.key} parked — the edit from ${winner!.key} overlaps ${newKey}'s words more (${winner!.ov} vs ${l.ov})`,
      });
    }
  }

  for (const p of parks) {
    if (scenes[p.parkKey] !== undefined) {
      // Doubly-pathological: the slot already holds a still-parked edit for
      // the same base key (edit → re-plan parks it → edit again → re-plan
      // again). One inert slot, two edits — keep the incumbent, like every
      // other hold, and say the loss out loud rather than overwriting
      // silently.
      notes.push(`edit for ${p.key} dropped — ${p.parkKey} already holds an earlier parked edit`);
      continue;
    }
    scenes[p.parkKey] = p.entry;
    notes.push(p.note);
  }

  return { doc: { ...doc, scenes }, notes };
}

/**
 * A caption edit's key: the word's source start, quantised to milliseconds
 * (§137). Positional indices were the original design and a user cut breaks
 * them — removing one word shifts every later index, so the `was` guard below
 * fires on every edit and the user's retypes vanish into the report nobody
 * printed. Source time is the one property of a word that a re-cut cannot
 * move.
 *
 * THROWS on a non-finite `srcStart` rather than minting `wNaN`. The type
 * promises a number and `captions.ts:33-39` says outright that the promise is
 * a lie at the render-props boundary — the editor loads that file as an
 * unvalidated cast, so a pre-§137 workdir yields words with the field absent.
 * `w${Math.round(NaN * 1000)}` is `"wNaN"` for EVERY word: one shared anchor
 * for a whole video, under which a single stored edit would rewrite every word
 * in it. That is the failure this whole change exists to prevent, arriving
 * silently. Parse, never coerce — and a loud throw is the parse here, since a
 * missing anchor has no honest fallback. `backfillSrcStart` (Task 6's load
 * path) is what keeps legacy files from reaching this.
 */
// captionKeyFor is imported and re-exported from ./captions above so
// captions.ts and overrides.ts share the single definition without a cycle.

/** A pre-§137 key: a bare non-negative integer, i.e. a caption-word position. */
export function isLegacyCaptionKey(key: string): boolean {
  return /^\d+$/.test(key);
}

/**
 * The anchor a word carries, or null when it carries none.
 *
 * `captionKeyFor` THROWS on a non-finite `srcStart` and should: reaching it
 * with one is a programmer error. A word that simply has no `srcStart` is a
 * DATA condition, not a programmer error — the render-props boundary is an
 * unvalidated cast (`captions.ts:33-39`), so a pre-§137 workdir loads with the
 * field absent on every word (the editor's own e2e fixture is exactly that,
 * preserved on purpose). The editor calls `applyCaptionEdits` inside a
 * render-time `useMemo` with no error boundary above it, so a throw down there
 * white-screens the whole editor over a file that merely predates the field
 * (§137 review). Distinguishing the two here keeps the parse loud where it
 * means something and turns the boundary case into "this word can carry no
 * edit" — the edits that then find no home are REPORTED (`found: null` /
 * `unresolved`), which is the honest answer. `backfillSrcStart` on the load
 * path is what makes these words anchorable again.
 *
 * PUBLIC since §137 Task 5, deliberately: the editor needs the same verdict
 * before it writes an edit, and a second copy of "is this word anchorable"
 * living in `apps/editor` is how the two would drift apart. Every caller that
 * holds a word it did not itself construct should come through here rather
 * than calling `captionKeyFor` — a `useEdits` retype runs in a React event
 * handler with no error boundary above it, so a throw there is a crash on any
 * pre-§137 workdir, not a caught parse failure.
 */
export function captionAnchorOf(word: CaptionWord | undefined): string | null {
  if (!word || !Number.isFinite(word.srcStart)) return null;
  return captionKeyFor(word.srcStart);
}

/**
 * How far either side of the stored index the migration will look for `was`
 * (§137).
 *
 * A JUDGEMENT, not a measurement — stated because this is the constant that
 * decides how much of a user's saved work the one-shot upgrade recovers, and
 * it shipped with a *what* comment and no *why* (final review, Important 2).
 * The trade runs in both directions at once: every extra word the scan
 * considers is another chance that a common word (`the`, `it`) matches by
 * coincidence, and the ambiguity rule below turns a coincidence into a
 * REFUSAL. So widening this recovers more far-drifted edits and refuses more
 * near ones; it is not a free "more is better" dial. Eight words is on the
 * order of two or three seconds of speech — comfortably past the field case (a
 * 0.6s trim moved every stored index by one) while still short enough that the
 * window usually holds a given word once.
 *
 * The bound is affordable only because being past it is no longer a LOSS. Such
 * an edit is reported `out-of-range` — the word is still on screen, merely too
 * far from where the edit was stored to be sure it is the same one — and both
 * migration callers carry it through into the doc they keep, so a later run
 * against a different cut can still place it. Deleting it was the final
 * review's Critical 1.
 *
 * THE TWO MIGRATION PATHS SEE DIFFERENT DRIFT, which is what makes the value
 * user-visible rather than internal. The editor migrates against the LAST
 * run's `render-props.json`, and its live preview deliberately never applies
 * `doc.cuts` (`App.tsx`) — so the positions the doc stored and the positions
 * it resolves against are the same ones: drift 0, every legacy edit exact-hits
 * and shows as applied. `produce` migrates against lines built AFTER the
 * user's new cut, so its drift is the number of caption words that cut
 * removed. A cut removing more than this many words therefore shows every
 * retype in the preview and reports them `out-of-range` in the render. Closing
 * that gap would mean re-implementing the EDL in the browser, which is the one
 * thing `App.tsx`'s live memo exists to avoid, so the divergence is STATED
 * rather than fixed — and `out-of-range` plus the write-back's preservation
 * rule is what keeps it a message instead of vanished work.
 *
 * Exported so the report lines can name the bound they hit, and so the
 * boundary tests are written against the constant rather than against `8`.
 */
export const MIGRATION_SEARCH_RADIUS = 8;

/**
 * WHY an edit could not be migrated. Reported rather than folded into one
 * message (§137 Task 6 review, Minor 7): each cause needs something different
 * from the user, and blaming the cut for all of them sends someone looking for
 * a word that is still sitting on screen.
 *  - `not-found`: no word here says `was` any more — a cut removed it, or a
 *    re-plan rewrote it.
 *  - `out-of-range`: a word here DOES say `was`, but only past
 *    `MIGRATION_SEARCH_RADIUS` from the stored index. Split out of
 *    `not-found` (final review, Important 2): the two are the same silence to
 *    the code and opposite advice to the user — one word is gone, the other is
 *    sitting on screen untouched, and telling that user "the cut removed it"
 *    sends them to redo work they can still see.
 *  - `ambiguous`: several words nearby say `was` and the search cannot tell
 *    which one the user meant.
 *  - `unanchorable`: the word IS here, but carries no source time to key on —
 *    a render-props.json with no usable `spans` to backfill from.
 *  - `collision`: two legacy edits resolved to the same word; neither can be
 *    trusted over the other.
 *  - `superseded`: a legacy edit resolved onto a word an already-source-keyed
 *    edit holds. The CURRENT-format edit wins and is kept; this is the older
 *    duplicate being retired, not a loss of the live edit.
 */
export type CaptionMigrationReason =
  | "not-found"
  | "out-of-range"
  | "ambiguous"
  | "unanchorable"
  | "collision"
  | "superseded";

export interface CaptionKeyMigration {
  edits: Record<string, CaptionEdit>;
  /**
   * Edits the migration would not commit — reported, never guessed at. Keyed
   * by their ORIGINAL doc key, which is the only name the user's file knows
   * them by, and carrying WHY (see `CaptionMigrationReason`).
   */
  unresolved: Array<{ key: string; was: string; reason: CaptionMigrationReason }>;
}

/**
 * An answer from `resolveCaptionAnchor`: an anchor, or why there is none.
 * `collision`/`superseded` are excluded because they are not properties of one
 * edit at all — they need the other claims to be visible first.
 */
type AnchorClaim =
  | { to: string }
  | { to: null; reason: Exclude<CaptionMigrationReason, "collision" | "superseded"> };

/**
 * Where one stored edit wants to land, or why it cannot land anywhere.
 *
 * Split out of `migrateCaptionKeys` so every edit can be resolved BEFORE any
 * of them is written: a collision is only visible once both claims exist, and
 * a function that writes as it goes cannot see the second claim coming.
 */
function resolveCaptionAnchor(
  key: string,
  edit: CaptionEdit,
  words: readonly CaptionWord[],
): AnchorClaim {
  // Already a source key (or something that is not a position at all) — the
  // doc's own key stands, and the collision check downstream still applies.
  if (!isLegacyCaptionKey(key)) return { to: key };
  const at = Number(key);
  // The record confirming itself — see `migrateCaptionKeys` for why this
  // wins ahead of the ambiguity rule rather than through it. A confirmed
  // position that carries no anchor resolves to NOTHING rather than falling
  // through to the search: the record already named the word, and letting the
  // search then pick a same-text word elsewhere would rewrite one the user
  // did not edit.
  if (words[at]?.text === edit.was) return anchorOrUnanchorable(words[at]);
  const matches: number[] = [];
  for (let d = 1; d <= MIGRATION_SEARCH_RADIUS; d++) {
    for (const i of [at - d, at + d]) {
      if (words[i]?.text === edit.was) matches.push(i);
    }
  }
  // Ambiguity is judged on the TEXT matches, before anchors are considered —
  // an unanchorable candidate still means the search could not tell two words
  // apart, so it must not silently narrow the field to one.
  if (matches.length === 0) {
    // Nothing WITHIN the radius — but that is two different facts, and they
    // owe the user opposite advice (final review, Important 2). A full scan
    // (only ever on the failure path, so it costs nothing on a healthy doc)
    // separates "the cut removed this word" from "the word is right there,
    // further from the stored index than the search is willing to trust". The
    // second is not re-anchored — past the radius the position record has been
    // proven wrong by too much for a lone text match to stand in for it — but
    // it is REPORTED as what it is, and the callers keep the edit in the doc
    // so a later run can still place it.
    const elsewhere = words.some((w) => w.text === edit.was);
    return { to: null, reason: elsewhere ? "out-of-range" : "not-found" };
  }
  if (matches.length > 1) return { to: null, reason: "ambiguous" };
  return anchorOrUnanchorable(words[matches[0]!]);
}

/** The word was FOUND; whether it can be keyed on is a separate question. */
function anchorOrUnanchorable(word: CaptionWord | undefined): AnchorClaim {
  const anchor = captionAnchorOf(word);
  return anchor === null ? { to: null, reason: "unanchorable" } : { to: anchor };
}

/**
 * Upgrade pre-§137 positional keys to source-time keys.
 *
 * Position first, and an exact position hit WINS OUTRIGHT — it is not a
 * guess. The stored index is the position the editor recorded when the user
 * made the edit, and `was` matching the word now sitting there is that record
 * confirming itself: two independent facts agreeing. The same word appearing
 * elsewhere nearby weakens neither, so the ambiguity rule below deliberately
 * does NOT gate this branch (ruling on the §137 plan, task 2: folding the
 * exact hit into the candidate scan makes a confirmed record lose to an
 * unrelated coincidence, and a doc that never drifted at all would stop
 * migrating because the user happened to edit a repeated word — that breaks
 * "every existing overrides.json keeps working" for a case where we have the
 * answer).
 *
 * When the word at that position is NOT the edit's `was`, the position has
 * been PROVEN wrong (a cut removed words before it), so search outward for
 * the `was`: that recovers the field case rather than discarding work the
 * user already did. Ambiguity gates that search alone — two candidates a
 * search genuinely cannot tell apart are reported instead, because a wrong
 * anchor silently rewrites the wrong word, which is worse than an edit the
 * user has to redo.
 *
 * TWO LEGACY EDITS RESOLVING TO THE SAME WORD are that same ambiguity one
 * level up, and both go to `unresolved` — the output is a Record, so writing as
 * we went would have the second edit silently overwrite the first and report
 * nothing, which is the very bug this task was opened for. It is not a corner
 * case:
 *  - an outward search can land on the word another edit exact-hit (`the cat
 *    sat on a mat`, edits at "0" and "5", both `was: "the"`);
 *  - two words can share a `srcStart` outright — `backfillSrcStart`
 *    (`captions.ts:44-50`) maps seam preimages and cut-clamped words onto the
 *    same source instant BY DESIGN, so duplicate keys are manufactured, not
 *    float trivia.
 * Neither edit is guessed at, both are named, and the user can re-apply the
 * one they meant.
 *
 * A LEGACY EDIT COLLIDING WITH AN ALREADY-SOURCE-KEYED ONE is NOT that case,
 * and refusing both was a real bug (§137 Task 6 review, Important 3): a doc
 * holding both key spaces at once — `{"0": …, "w6000": …}` over one word — is
 * the normal shape of any project edited before and after this change, and
 * treating it as an unbreakable tie DELETED the newer, current-format edit
 * whose anchor was never in doubt. The source-keyed edit WINS: it is the one
 * the editor wrote most recently, it names its word directly rather than by a
 * position something may have shifted, and it is the format everything else
 * reads. Only the legacy claim is retired, reported as `superseded`. (There
 * can be at most one source-keyed claimant per anchor: such a claim resolves
 * to its own key, and a Record cannot hold one key twice.)
 */
export function migrateCaptionKeys(
  edits: Record<string, CaptionEdit>,
  lines: readonly CaptionLine[],
): CaptionKeyMigration {
  const words = lines.flatMap((l) => l.words);
  const out: Record<string, CaptionEdit> = {};
  const unresolved: CaptionKeyMigration["unresolved"] = [];

  // Resolve every edit first, write second — see the collision paragraph.
  const claims = Object.entries(edits).map(([key, edit]) => ({
    key,
    edit,
    legacy: isLegacyCaptionKey(key),
    claim: resolveCaptionAnchor(key, edit, words),
  }));
  type Claim = (typeof claims)[number];
  const claimants = new Map<string, Claim[]>();
  for (const c of claims) {
    if (c.claim.to === null) continue;
    const rivals = claimants.get(c.claim.to);
    if (rivals) rivals.push(c);
    else claimants.set(c.claim.to, [c]);
  }

  for (const c of claims) {
    if (c.claim.to === null) {
      unresolved.push({ key: c.key, was: c.edit.was, reason: c.claim.reason });
      continue;
    }
    const rivals = claimants.get(c.claim.to)!;
    // Identity, not `.key` — the winner has to be THIS claim object, or a
    // second claimant would write itself in over the one that already won.
    const winner = rivals.length === 1 ? rivals[0]! : rivals.find((r) => !r.legacy);
    if (winner === c) {
      out[c.claim.to] = c.edit;
      continue;
    }
    unresolved.push({
      key: c.key,
      was: c.edit.was,
      // `winner` undefined means every claimant was legacy: a genuine tie.
      reason: winner === undefined ? "collision" : "superseded",
    });
  }
  return { edits: out, unresolved };
}

/**
 * The caption map to KEEP after a migration: everything it placed, plus every
 * edit it would not place, left exactly as the user's file holds it.
 *
 * `migration.edits` alone is what both callers wrote back at first, and it is
 * a DELETE (final review, Critical 1): an edit produce cannot anchor this run
 * may well be anchorable the next one — a different cut, re-planned lines, or
 * simply a `MIGRATION_SEARCH_RADIUS` the drift no longer exceeds — and
 * dropping it forecloses that, permanently, on a run the user only asked to
 * render. Nobody asked for a delete. An unresolved key left in the doc costs
 * nothing: it addresses no word, so it applies to nothing, and it is reported
 * by name on every run. That was the pre-§137 status quo for a stale key and
 * it is the right one.
 *
 * `superseded` is the ONE retirement, and it is not a loss: a newer
 * source-keyed edit already covers that word (see `migrateCaptionKeys`), so
 * keeping the older legacy duplicate would re-report the same collision on
 * every run forever with nothing the user could do about it.
 *
 * Preserved keys cannot collide with placed ones — a preserved key is legacy
 * (`/^\d+$/`, since a source key always resolves to itself and wins its
 * anchor) and a placed key is always `w<ms>`. `before` must have been through
 * `OverrideDocSchema`, for the `"__proto__"` reason `migrateCaptionKeys`
 * states.
 */
export function captionEditsToKeep(
  before: Record<string, CaptionEdit>,
  migration: CaptionKeyMigration,
): Record<string, CaptionEdit> {
  const out: Record<string, CaptionEdit> = { ...migration.edits };
  for (const u of migration.unresolved) {
    if (u.reason === "superseded") continue;
    const edit = before[u.key];
    // Unreachable — `unresolved` is built from `before`'s own entries — but
    // this is user data on its way back to disk, and a lookup that came back
    // undefined must not be written into a map typed as `CaptionEdit`.
    if (edit !== undefined) out[u.key] = edit;
  }
  return out;
}

export interface AppliedCaptionEdits {
  lines: CaptionLine[];
  /**
   * Edits that did not apply. `found: null` means no word carries that source
   * anchor any more (a cut removed it); a string means the word is there but
   * says something else (a re-plan changed it).
   *
   * `reason` is present ONLY for the third case — a SECOND word carrying an
   * anchor an earlier word already claimed, which is not a stale edit at all
   * (the edit may well have applied, to the first word). Written only when it
   * has something to say, the same rule the override doc's own optional keys
   * follow; absent means the ordinary stale report `found` already
   * distinguishes. A key can therefore appear in this array more than once.
   */
  dropped: Array<{
    key: string;
    expected: string;
    found: string | null;
    reason?: "duplicate-anchor";
  }>;
}

/**
 * Apply retyped caption words. Text only, never timing — the stamps drive the
 * kinetic highlight and the 1:1 constraint is what keeps scene anchors and
 * §21's copy/caption agreement intact.
 *
 * Keyed by source time since §137, so a user cut earlier in the video no
 * longer shifts every later edit onto the wrong word. An edit that does not
 * apply is REPORTED — callers must surface `dropped`; the editor discarding it
 * is what made this failure invisible in the field case.
 *
 * AT MOST ONE WORD per edit — the first carrying the key, and the guard's
 * verdict on that word is final. Keys are millisecond-quantised, so two words
 * CAN share one (`captions.ts:44-50`: backfilled seam preimages and
 * cut-clamped words land on the same source instant by design, and rounding
 * closes sub-millisecond gaps besides). A plain `.map()` rewrites every word
 * that matches — fanning one retype out onto a word the user never touched,
 * which is exactly the "wrong anchor silently rewrites the wrong word" the
 * migration's ambiguity rule refuses to commit, and a breach of the 1:1
 * in-place retype contract above. Later claimants are reported with
 * `reason: "duplicate-anchor"` and left alone rather than edited.
 */
export function applyCaptionEdits(
  lines: readonly CaptionLine[],
  edits: Record<string, CaptionEdit>,
): AppliedCaptionEdits {
  const dropped: AppliedCaptionEdits["dropped"] = [];
  if (Object.keys(edits).length === 0) return { lines: [...lines], dropped };

  const seen = new Set<string>();
  const out = lines.map((line) => ({
    ...line,
    words: line.words.map((w) => {
      // No anchor, no edit — a pre-§137 word cannot be addressed, and this is
      // the boundary that must not throw (see `captionAnchorOf`). The stored
      // edits then fall out of the sweep below as `found: null`.
      const key = captionAnchorOf(w);
      if (key === null) return w;
      const edit = edits[key];
      if (!edit) return w;
      // An earlier word already answered for this anchor — whichever way it
      // answered. Applying here too would fan one retype onto a second word;
      // re-running the guard here would let an edit be applied AND reported
      // dropped for the same key.
      if (seen.has(key)) {
        dropped.push({ key, expected: edit.was, found: w.text, reason: "duplicate-anchor" });
        return w;
      }
      seen.add(key);
      if (w.text !== edit.was) {
        dropped.push({ key, expected: edit.was, found: w.text });
        return w;
      }
      return { ...w, text: edit.text };
    }),
  }));

  // An anchor no word carries any more — the cut removed the word the user
  // edited. Silence here is exactly the field case, so say it.
  for (const [key, edit] of Object.entries(edits)) {
    if (!seen.has(key)) dropped.push({ key, expected: edit.was, found: null });
  }
  return { lines: out, dropped };
}

/**
 * Re-time replacement tokens over ONE line's stretch of a rewritten run —
 * `repair.ts`'s `retime` model (producer/repair.ts:137-154), restated here
 * for CaptionWords: stamps distributed across the window weighted by token
 * length + 1, strictly increasing, the last token's `end` pinned to the
 * window end so the run never leaks past the span it replaced. The measured
 * window edges (first run word's start, last run word's end) are kept;
 * only the interior boundaries are interpolated — interpolated boundaries
 * are a guess, and `retime`'s comment is explicit that a guess must never
 * displace a measurement, which is why the equal-count fast path in
 * `applyCaptionRangeEdits` below bypasses this entirely.
 */
function retimeCaptionTokens(
  tokens: readonly string[],
  windowStart: number,
  windowEnd: number,
  srcStarts: readonly number[],
): CaptionWord[] {
  const weights = tokens.map((t) => t.length + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  const out: CaptionWord[] = [];
  let cursor = windowStart;
  for (let i = 0; i < tokens.length; i++) {
    const share = ((windowEnd - windowStart) * weights[i]!) / total;
    const end = i === tokens.length - 1 ? windowEnd : cursor + share;
    out.push({ text: tokens[i]!, start: cursor, end, srcStart: srcStarts[i]! });
    cursor = end;
  }
  return out;
}

/**
 * Apply the free-text RANGE rewrites (`captionRangeEdits`) — the one layer
 * allowed to change word COUNT, which is why it exists at all: everything it
 * reshapes is the derived `CaptionLine[]`, never `transcript.words` (scene
 * anchors are raw indices into that array — splicing it is the forbidden
 * operation this whole edit family is built around).
 *
 * Same reporting shape as `applyCaptionEdits`; drop `key`s are the COMPOSITE
 * `${fromKey}..${toKey}` — the pair is the entry's identity, and either half
 * alone names only an endpoint. Each entry drops AT MOST ONCE (unlike the
 * per-word layers, where one key can be reported per extra claimant), which
 * is what lets `reconcileCaptionEdits` count applied entries by subtraction.
 *
 * Locating: `fromKey`'s first claimant across the flat word order (the
 * per-word first-claimant rule — ms-quantised keys CAN collide,
 * captions.ts:44-50), then a FORWARD walk to `toKey`; a missing endpoint, or
 * a `toKey` that only occurs before `fromKey`, is `found: null`. An entry
 * whose pair was already applied, or whose `fromKey` an earlier range edit's
 * run consumed, is `duplicate-anchor` — reachable only in a hand-edited doc,
 * since the reducer scrubs overlapping entries at creation, and reported
 * rather than guessed at like every other collision in this file.
 *
 * The whole-run stale guard: the run's live texts, NFC-normalized and
 * space-joined, must equal `was` byte for byte, or the WHOLE edit drops with
 * the joined text as `found` — never a partial rewrite of the words that
 * still match (a half-applied rewrite reads as garbage, and there is no
 * per-word truth to fall back on once the counts differ).
 *
 * Retiming across lines: the run may span several lines, and their `start`/
 * `end` WINDOWS are deliberately not re-packed — Sequence windows and
 * `buildCaptionLines`' breakpoint semantics stay exactly as produced.
 * Replacement tokens are distributed across the affected lines
 * proportionally to each line's share of the run's summed word duration,
 * rounded by largest remainder (deterministic — earlier line wins a tie) so
 * every token lands somewhere and the totals match. Within a line the stamps
 * follow `retimeCaptionTokens` above; a token count equal to the run's word
 * count skips all of it and keeps the measured per-word stamps AND srcStarts
 * verbatim (measured ASR boundaries beat interpolation — `retime`'s rule).
 * A line allotted zero tokens loses its run words, and if that empties it
 * the line is omitted (the `applyCaptionWordHides` rule — no zero-word
 * Sequence).
 *
 * srcStart minting for count-changed runs: linear across `[fromSrc, toSrc]`
 * (the endpoints' own source starts), endpoints re-minted verbatim — which
 * is what lets the user select a rewritten run again and edit it (its
 * endpoints still answer to the same pair). Strictly increasing whenever the
 * span is non-degenerate; when the span is too short for 1ms-distinct
 * quantised keys (`captionKeyFor` rounds to ms), later words SHARE quantised
 * keys — an accepted, documented duplicate-anchor case the existing
 * machinery reports if a per-word edit ever targets one.
 */
export function applyCaptionRangeEdits(
  lines: readonly CaptionLine[],
  rangeEdits: readonly CaptionRangeEdit[],
): AppliedCaptionEdits {
  const dropped: AppliedCaptionEdits["dropped"] = [];
  if (rangeEdits.length === 0) return { lines: [...lines], dropped };

  let out: CaptionLine[] = [...lines];
  const seenPairs = new Set<string>();
  const consumed = new Set<string>();

  for (const entry of rangeEdits) {
    const key = `${entry.fromKey}..${entry.toKey}`;
    // Flatten the CURRENT lines — edits apply sequentially, so a later entry
    // addresses the stream as the earlier ones left it (that is how a
    // re-minted endpoint stays addressable at all).
    const flat: Array<{ line: number; word: number; w: CaptionWord }> = [];
    for (let li = 0; li < out.length; li++) {
      for (let wi = 0; wi < out[li]!.words.length; wi++) {
        flat.push({ line: li, word: wi, w: out[li]!.words[wi]! });
      }
    }
    const fromIdx = flat.findIndex((f) => captionAnchorOf(f.w) === entry.fromKey);
    if (seenPairs.has(key) || consumed.has(entry.fromKey)) {
      dropped.push({
        key,
        expected: entry.was,
        found: fromIdx === -1 ? null : flat[fromIdx]!.w.text,
        reason: "duplicate-anchor",
      });
      continue;
    }
    if (fromIdx === -1) {
      dropped.push({ key, expected: entry.was, found: null });
      continue;
    }
    // FORWARD only: a toKey sitting before fromKey is a run that crosses a
    // gap the stream no longer bridges — `found: null`, never a guess.
    let toIdx = -1;
    for (let i = fromIdx; i < flat.length; i++) {
      if (captionAnchorOf(flat[i]!.w) === entry.toKey) {
        toIdx = i;
        break;
      }
    }
    if (toIdx === -1) {
      dropped.push({ key, expected: entry.was, found: null });
      continue;
    }
    const run = flat.slice(fromIdx, toIdx + 1);
    const joined = run
      .map((f) => f.w.text)
      .join(" ")
      .normalize("NFC");
    if (joined !== entry.was.normalize("NFC")) {
      dropped.push({ key, expected: entry.was, found: joined });
      continue;
    }
    const tokens = entry.text.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      // Defensive: zod's min(1) admits a whitespace-only string, and a run
      // rewritten to NOTHING is a delete, which is the hide layer's job —
      // treated as a stale-style drop rather than silently emptying the run.
      dropped.push({ key, expected: entry.was, found: joined });
      continue;
    }
    seenPairs.add(key);
    for (const f of run) {
      const a = captionAnchorOf(f.w);
      if (a !== null) consumed.add(a);
    }

    if (tokens.length === run.length) {
      // Equal count: keep the measured stamps AND srcStarts verbatim —
      // `retime`'s fast path, for its reason (measured ASR onsets beat any
      // interpolation, and verbatim srcStarts keep every anchor addressable).
      const replaced = new Map(run.map((f, i) => [`${f.line}:${f.word}`, tokens[i]!]));
      out = out.map((line, li) => ({
        ...line,
        words: line.words.map((w, wi) => {
          const text = replaced.get(`${li}:${wi}`);
          return text === undefined ? w : { ...w, text };
        }),
      }));
      continue;
    }

    // Count changed: distribute tokens across the affected lines by each
    // line's share of the run's total duration, largest-remainder rounded.
    const lineOrder: number[] = [];
    const runByLine = new Map<number, { first: number; last: number; words: CaptionWord[] }>();
    for (const f of run) {
      const seg = runByLine.get(f.line);
      if (seg) {
        seg.last = f.word;
        seg.words.push(f.w);
      } else {
        lineOrder.push(f.line);
        runByLine.set(f.line, { first: f.word, last: f.word, words: [f.w] });
      }
    }
    const shares = lineOrder.map((li) =>
      runByLine.get(li)!.words.reduce((a, w) => a + (w.end - w.start), 0),
    );
    const totalShare = shares.reduce((a, b) => a + b, 0);
    // Zero total duration (every run word zero-width) has no proportion to
    // honor — fall back to equal weights so the rounding below still lands
    // every token somewhere deterministic.
    const weights = totalShare > 0 ? shares : shares.map(() => 1);
    const weightTotal = totalShare > 0 ? totalShare : shares.length;
    const quotas = weights.map((s) => (tokens.length * s) / weightTotal);
    const counts = quotas.map((q) => Math.floor(q));
    let leftover = tokens.length - counts.reduce((a, b) => a + b, 0);
    // Largest remainder first; ties break to the EARLIER line — stated so
    // the distribution is reproducible from the doc alone, like every other
    // persisted derivation in this file.
    const byRemainder = quotas
      .map((q, i) => ({ i, rem: q - Math.floor(q) }))
      .sort((a, b) => b.rem - a.rem || a.i - b.i);
    for (let k = 0; leftover > 0; k = (k + 1) % byRemainder.length) {
      counts[byRemainder[k]!.i]!++;
      leftover--;
    }

    const fromSrc = run[0]!.w.srcStart;
    const toSrc = run[run.length - 1]!.w.srcStart;
    const srcStarts = tokens.map((_, j) =>
      tokens.length === 1 ? fromSrc : fromSrc + ((toSrc - fromSrc) * j) / (tokens.length - 1),
    );

    let tokenCursor = 0;
    const next: CaptionLine[] = [];
    for (let li = 0; li < out.length; li++) {
      const line = out[li]!;
      const seg = runByLine.get(li);
      if (!seg) {
        next.push(line);
        continue;
      }
      const n = counts[lineOrder.indexOf(li)]!;
      const lineTokens = tokens.slice(tokenCursor, tokenCursor + n);
      const lineSrcs = srcStarts.slice(tokenCursor, tokenCursor + n);
      tokenCursor += n;
      const minted =
        n === 0
          ? []
          : retimeCaptionTokens(
              lineTokens,
              seg.words[0]!.start,
              seg.words[seg.words.length - 1]!.end,
              lineSrcs,
            );
      const words = [...line.words.slice(0, seg.first), ...minted, ...line.words.slice(seg.last + 1)];
      // Window untouched (the no-re-pack rule above); an emptied line is
      // omitted, same as `applyCaptionWordHides`.
      if (words.length === 0) continue;
      next.push({ ...line, words });
    }
    out = next;
  }
  return { lines: out, dropped };
}

/**
 * Drop hidden caption words (the `captionWordsHidden` layer). Same reporting
 * shape as `applyCaptionEdits` — callers must surface `dropped` for the same
 * reason: a hide that silently fails looks like the editor forgot it.
 *
 * Runs on the DERIVED `CaptionLine[]`, never on `transcript.words` — scene
 * anchors are raw word INDICES into the transcript, so splicing a word out of
 * it would shift every later anchor onto the wrong word: the forbidden
 * operation this whole layer exists to avoid. The transcript stays intact;
 * only the rendered caption stream loses the word.
 *
 * Line WINDOWS are recomputed here, deliberately: `buildCaptionLines` derives
 * `start` from the first word and `end` from the last word plus a hold (its
 * hold/breakpoint clamp loop, then `enforceLineDwell`), so hiding a boundary
 * word would otherwise leave the
 * line lingering on screen over silence — up for the hidden first word's
 * duration, or held past the hidden last word's end. A hidden FIRST word moves
 * `start` to the first survivor; a hidden LAST word re-bases the packer's hold
 * delta onto whichever word is now last (clamped so the line never ends before
 * its own last word); middle hides leave the window alone. A line whose words
 * are ALL hidden is omitted entirely, so the downstream CaptionTrack emits no
 * Sequence for it.
 *
 * `was` is the LIVE (post-retype) text at hide time — hides apply AFTER
 * retypes (`applyCaptionLayers` below) — so un-retyping a word under a hide
 * stales the hide, and it is REPORTED rather than guessed at. Same
 * first-claimant rule as `applyCaptionEdits`: ms-quantised keys CAN collide
 * (`captions.ts:44-50` manufactures duplicates by design), and one hide must
 * remove one word, not every word sharing its instant.
 */
export function applyCaptionWordHides(
  lines: readonly CaptionLine[],
  hides: Record<string, { was: string }>,
): AppliedCaptionEdits {
  const dropped: AppliedCaptionEdits["dropped"] = [];
  if (Object.keys(hides).length === 0) return { lines: [...lines], dropped };

  const seen = new Set<string>();
  const out: CaptionLine[] = [];
  for (const line of lines) {
    const kept: CaptionWord[] = [];
    for (const w of line.words) {
      // No anchor, no hide — same boundary rule as `applyCaptionEdits`: a
      // pre-§137 word cannot be addressed, and the stored hides then fall out
      // of the sweep below as `found: null`.
      const key = captionAnchorOf(w);
      const hide = key === null ? undefined : hides[key];
      if (key === null || !hide) {
        kept.push(w);
        continue;
      }
      // An earlier word already answered for this anchor — whichever way it
      // answered. Hiding here too would fan one delete onto a second word.
      if (seen.has(key)) {
        dropped.push({ key, expected: hide.was, found: w.text, reason: "duplicate-anchor" });
        kept.push(w);
        continue;
      }
      seen.add(key);
      if (w.text !== hide.was) {
        dropped.push({ key, expected: hide.was, found: w.text });
        kept.push(w);
        continue;
      }
      // Matched: the word is dropped from the line.
    }
    if (kept.length === line.words.length) {
      out.push(line);
      continue;
    }
    // Every word hidden — the line goes with them, rather than a zero-word
    // line the CaptionTrack would still mount a Sequence for.
    if (kept.length === 0) continue;
    const lastOriginal = line.words[line.words.length - 1]!;
    const firstKept = kept[0]!;
    const lastKept = kept[kept.length - 1]!;
    const start = firstKept === line.words[0] ? line.start : firstKept.start;
    // The packer's hold delta (`buildCaptionLines`) rides on whichever word
    // is now last; clamped so the line never ends before its own last word
    // (the delta can be negative when the hold was clamped to outputDuration).
    const end =
      lastKept === lastOriginal
        ? line.end
        : Math.max(lastKept.end, lastKept.end + (line.end - lastOriginal.end));
    out.push({ ...line, words: kept, start, end });
  }

  // An anchor no word carries any more — a later cut removed the word the
  // user hid. Silence here is the field-case failure mode, so say it.
  for (const [key, hide] of Object.entries(hides)) {
    if (!seen.has(key)) dropped.push({ key, expected: hide.was, found: null });
  }
  return { lines: out, dropped };
}

/**
 * The floor a caption's window may shrink to. A caption nobody can read is a
 * delete wearing a timing nudge's clothes — deletes are the hide layer's
 * gesture, with its own guard and report. Also the minimum WIDTH of every
 * line's window, which is what keeps §115 (`packages/scenes/src/frames.ts`)
 * true: 50ms is more than one frame at any fps this renders at, so two
 * adjacent windows can never round onto the same frame.
 *
 * (Was `MIN_TIMED_WORD_SEC`, the same 0.05 measured against a WORD, until the
 * per-word layer was found inert — see `captionLineTiming`'s docstring.)
 *
 * Exported for the EDITOR's drag bounds (`captionDragBounds`,
 * apps/editor/src/TranscriptPanel.tsx): the popover has to stop a drag exactly
 * where this sweep would, and a second copy of the floor in the browser is how
 * the two would drift apart.
 */
export const MIN_CAPTION_SEC = 0.05;

/**
 * Re-time a line's words from one window onto another, PROPORTIONALLY — the
 * arithmetic that keeps the karaoke highlight in sync when a line's
 * `<Sequence>` window moves under it (`CaptionTrack.tsx:228-229, 387` reads
 * the word stamps INSIDE the window; a window moved without them would light
 * the wrong words up, or none).
 *
 * The source is the WINDOW, not the words' own span: on the packed stream
 * both are the same interval (`line.start === words[0].start` and
 * `line.end === lastWord.end`, measured 117/117 — `captionLineTiming`'s
 * docstring), and on a line that DOES carry lead-in or hold (the hide layer
 * can re-base either edge) mapping the window preserves that slack instead of
 * stretching the words over it.
 *
 * Pure and exported so a caller previewing a drag and the apply pass below
 * share ONE piece of arithmetic (the openCommand/openInBrowser split).
 * Identity when the source window is degenerate — a zero-width or inverted
 * span has no ratio to scale by, and `0/0` would put NaN stamps in the render
 * props. The caller owns `toStart < toEnd`; a target handed backwards would
 * mirror the word order, which `applyCaptionLineTiming`'s edge sweep makes
 * unreachable.
 */
export function scaleWordsIntoWindow(
  words: readonly CaptionWord[],
  fromStart: number,
  fromEnd: number,
  toStart: number,
  toEnd: number,
): CaptionWord[] {
  const span = fromEnd - fromStart;
  if (!(span > 0)) return words.map((w) => ({ ...w }));
  const ratio = (toEnd - toStart) / span;
  const at = (t: number): number => toStart + (t - fromStart) * ratio;
  return words.map((w) => ({ ...w, start: at(w.start), end: at(w.end) }));
}

/**
 * Apply per-LINE caption TIMING nudges (`captionLineTiming`) — the LAST
 * layer, after hides, because it must operate on the SURVIVING lines: a hide
 * can move a line's window (or remove the line entirely), and a nudge stored
 * on a line the hides emptied has no window to move (it falls out of the
 * sweep as `found: null`, like every other orphaned caption record).
 *
 * EDGES, NOT ONE SHARED SEAM. Each line owns its `[start, end]` pair, and a
 * line's END and the next line's START are two separate numbers here — even
 * though on a real transcript they are always equal, because the packer chains
 * words (`transcribe.ts`: `next.start = w.end`) and clamps each line's end to
 * the next line's start (`buildCaptionLines`), giving inter-line gaps of
 * exactly zero (measured 116/116, see `captionLineTiming`). A nudge CLOSES the
 * two onto one value only when they were already COINCIDENT: that is what
 * makes a lead on the packed stream move both sides of the boundary, one edit
 * and two windows, exactly as before.
 *
 * They are two numbers because GAPS ARE REAL: `applyCaptionWordHides` re-bases
 * a line's window onto its surviving words, `MAX_CAPTION_WORD_LEAD_SEC`
 * (`captions.ts`) clamps a word's display start, and an overrides.json
 * can be hand-edited. (Citations here name the constant or function
 * deliberately — the line numbers they used to carry went stale the first
 * time `captions.ts` grew a constant.) This code
 * used to hold ONE `seams` array whose interior entry was read off the later
 * line's start, conflating the two: with lines `[0,2] [2,4] [5,6]`, a
 * lead-only drag of the middle line (`{lead: -0.05, tail: 0}`, exactly what
 * the editor writes) rebuilt the UNTOUCHED third caption as `[4,6]` — a full
 * second early, its words stretched 2x by `scaleWordsIntoWindow`, with no drop
 * reported (review 2026-08-19).
 *
 * The edge model still protects §115 (`packages/scenes/src/frames.ts:1-21` —
 * no two lines may share a frame) BY CONSTRUCTION, which is what the old "LINE
 * WINDOWS NEVER CHANGE" rule existed for: the sweep below leaves the edges
 * ORDERED (`start_0 <= end_0 <= start_1 <= ... <= end_n-1`) with every window
 * at least `MIN_CAPTION_SEC` wide, and ordered non-overlapping windows at
 * least 50ms wide cannot round onto a shared frame.
 *
 * THE SWEEP, forward: every edge is clamped into the track's ORIGINAL outer
 * bounds, no line may open before the previous line CLOSED, and no window may
 * be narrower than `MIN_CAPTION_SEC`. A backward pass then pulls lines left if
 * a track too short to hold every line at the floor made the forward pass run
 * into the end. Ordering is enforced against the NEIGHBOUR'S OWN edge, never a
 * derived seam: a nudge that runs past it is BLOCKED there rather than pushing
 * it, so a gap gets consumed but no untouched caption ever moves. (A nudge
 * takes time FROM a neighbour only through the coincidence rule above — the
 * packed case, where the two share the boundary being dragged.) The outer
 * bounds never GROW: a caption must not appear before the first caption of the
 * track or linger past the last, where there is no output left to show it
 * over.
 *
 * BOTH SIDES OF ONE BOUNDARY: line i's `tail` and line i+1's `lead` address
 * the same coincident boundary. The LATER line's `lead` wins,
 * deterministically — the UI writes both sides of a drag consistently, so this
 * only decides hand-edited docs, and a stated winner beats an
 * order-of-iteration accident. (A stored `lead: 0` still claims its edge; an
 * entry the user cleared is DELETED from the doc, not written as zeros.)
 *
 * Lines whose window the sweep did not move are returned VERBATIM — including
 * their word stamps — so a nudge on one caption cannot perturb the rest of
 * the track. The ones that did move (the nudged line AND, on a coincident
 * boundary, its neighbour) have their words scaled into the new window by
 * `scaleWordsIntoWindow`.
 *
 * DELIBERATELY NO `was` GUARD, unlike `captionWordsHidden`: timing is
 * text-orthogonal — a retype under a timing nudge changes what the caption
 * says, not when it is said, and staleness on text would drop nudges the user
 * never un-meant. `expected` in the drop reports is therefore always `""`
 * (the record stores no text to expect). Same first-claimant rule as every
 * per-word layer: ms-quantised anchors CAN collide (captions.ts:44-50), and
 * one nudge must move one line.
 */
export function applyCaptionLineTiming(
  lines: readonly CaptionLine[],
  timing: Record<string, { lead: number; tail: number }>,
): AppliedCaptionEdits {
  const dropped: AppliedCaptionEdits["dropped"] = [];
  const n = lines.length;
  // NO LINES is not "no nudges to report": every stored key is an anchor that
  // no line starts on, which is exactly the `found: null` case the sweep at
  // the bottom exists to say out loud, and what this function's own docstring
  // promises. `applyCaptionEdits` and `applyCaptionWordHides` never took this
  // shortcut either. The editor's false-banner guard lives at the CALLER
  // (`App.tsx`: `if (!renderProps) return { lines: [], dropped: [] }`), where
  // "nothing loaded yet" is distinguishable from "this cut has no captions" —
  // silence here instead let produce report nudges as applied that never were.
  if (n === 0) {
    for (const key of Object.keys(timing)) dropped.push({ key, expected: "", found: null });
    return { lines: [], dropped };
  }
  if (Object.keys(timing).length === 0) return { lines: [...lines], dropped };

  // One `[start, end]` pair PER LINE — never a shared seam array (see the
  // docstring: the conflation moved untouched captions on a gapped stream).
  const starts = lines.map((l) => l.start);
  const ends = lines.map((l) => l.end);

  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    const line = lines[i]!;
    // No anchor, no nudge — the same boundary rule as `applyCaptionEdits`: a
    // pre-§137 word cannot be addressed, and the stored nudges then fall out
    // of the sweep below as `found: null`.
    const key = captionAnchorOf(line.words[0]);
    const entry = key === null ? undefined : timing[key];
    if (key === null || !entry) continue;
    // An earlier line already answered for this anchor — nudging here too
    // would fan one nudge onto a second line.
    if (seen.has(key)) {
      dropped.push({ key, expected: "", found: line.words[0]!.text, reason: "duplicate-anchor" });
      continue;
    }
    seen.add(key);
    // Deltas ride on the line's OWN edges, so a gapped stream moves the edge
    // the user dragged rather than the neighbour's. Tail first, then lead:
    // lines are visited in order, so line i+1's lead lands on a shared
    // boundary AFTER line i's tail — the documented "later lead wins".
    ends[i] = line.end + entry.tail;
    // COINCIDENCE, tested against the ORIGINAL edges: only a boundary the two
    // lines already SHARED travels with the nudge (the packed stream, where
    // every one of them is shared). Across a gap the neighbour stays where it
    // is — the sweep below still stops the moved edge from crossing it.
    // Assigning the same number, not recomputing it, keeps the two exactly
    // equal: a float `+ delta` computed twice can differ in the last bit, and
    // an unequal pair is an overlap the sweep would then have to fix.
    if (i + 1 < n && lines[i + 1]!.start === line.end) starts[i + 1] = ends[i]!;
    starts[i] = line.start + entry.lead;
    if (i > 0 && lines[i - 1]!.end === line.start) ends[i - 1] = starts[i]!;
  }

  const lo = lines[0]!.start;
  const hi = lines[n - 1]!.end;
  // Forward: into the track's bounds, never opening before the previous line
  // CLOSED (its own edge, not a derived seam), never narrower than the floor.
  for (let i = 0; i < n; i++) {
    const floor = i === 0 ? lo : Math.max(lo, ends[i - 1]!);
    starts[i] = Math.min(Math.max(starts[i]!, floor), hi);
    ends[i] = Math.min(Math.max(ends[i]!, starts[i]! + MIN_CAPTION_SEC), hi);
  }
  // The forward pass caps at `hi`, so a track with less room than
  // `n * MIN_CAPTION_SEC` can leave the last lines piled on the end. Pull them
  // back (never before `lo`) so the edges stay ordered.
  for (let i = n - 1; i >= 0; i--) {
    const ceil = i === n - 1 ? hi : Math.min(hi, starts[i + 1]!);
    ends[i] = Math.max(Math.min(ends[i]!, ceil), lo);
    starts[i] = Math.max(Math.min(starts[i]!, ends[i]! - MIN_CAPTION_SEC), lo);
  }

  const out = lines.map((line, i) => {
    const start = starts[i]!;
    const end = ends[i]!;
    // Neither edge moved: VERBATIM, same reference and same word stamps.
    if (start === line.start && end === line.end) return line;
    return {
      ...line,
      start,
      end,
      words: scaleWordsIntoWindow(line.words, line.start, line.end, start, end),
    };
  });

  // An anchor no line starts on any more — a later cut removed the word the
  // line was keyed to, or a hide emptied the line. Silence here is the
  // field-case failure mode, so say it.
  for (const key of Object.keys(timing)) {
    if (!seen.has(key)) dropped.push({ key, expected: "", found: null });
  }
  return { lines: out, dropped };
}

/**
 * Apply per-LINE caption display WINDOWS (`captionLineWindows`) — the LAST
 * layer of all, after the nudges, because a window is the user's FINAL answer
 * about when a caption is on screen: it is stated absolutely, so anything that
 * ran before it (a derived window, a nudge on top of that window) is exactly
 * what it is overriding. A line carrying both records therefore shows its
 * window, and the nudge is inert rather than compounded — the audio-first tool
 * that writes windows replaced the nudge popover, so the pair only coexists on
 * docs edited across the change.
 *
 * SOURCE SECONDS IN, OUTPUT SECONDS OUT. The window is stored against the
 * waveform's clock (`captionLineWindows`' docstring: the one clock a re-cut
 * cannot move) and the caption track speaks output seconds, so each edge goes
 * through `map.toOutputClamped` — the same conversion `buildCaptionLines` uses
 * for the derived windows this replaces, with the same documented behaviour on
 * material that was cut: the edge lands on the nearest KEPT edge rather than
 * disappearing. A window whose material was removed ENTIRELY collapses both
 * edges onto one instant and comes back out at the floor below, sitting on the
 * seam: the user's window is kept and made visible, not silently dropped,
 * because the cut is the thing they are more likely to be about to undo.
 *
 * NO SWEEP, DELIBERATELY — see the field's docstring. Windows may overlap;
 * ordering against neighbours is not this layer's business, and every line
 * whose key carries no entry comes back VERBATIM (same reference, same word
 * stamps) so one placed caption cannot perturb the rest of the track. The
 * MIN_CAPTION_SEC floor is the ONE clamp, applied in output seconds because a
 * cut inside the window can narrow it however wide the source span was.
 *
 * Words are re-stamped into the new window by `scaleWordsIntoWindow` — the
 * karaoke highlight reads word stamps INSIDE the line's `<Sequence>`
 * (`CaptionTrack.tsx`), so a window moved without them lights the wrong words
 * or none.
 *
 * Same reporting contract as every other per-line layer: an anchor no line
 * starts on is `found: null` (a cut removed the word, or a hide emptied the
 * line), a second claimant is `duplicate-anchor`, and `expected` is always
 * `""` because timing is text-orthogonal (`applyCaptionLineTiming`'s no-`was`
 * reasoning applies unchanged).
 */
export function applyCaptionLineWindows(
  lines: readonly CaptionLine[],
  windows: Record<string, { srcStart: number; srcEnd: number }>,
  map: TimeMap,
): AppliedCaptionEdits {
  const dropped: AppliedCaptionEdits["dropped"] = [];
  // NO LINES is not "no windows to report" — `applyCaptionLineTiming`'s own
  // note owns the why (silence here let produce report placements that never
  // happened); the editor's false-banner guard lives at the caller.
  if (lines.length === 0) {
    for (const key of Object.keys(windows)) dropped.push({ key, expected: "", found: null });
    return { lines: [], dropped };
  }
  if (Object.keys(windows).length === 0) return { lines: [...lines], dropped };

  const seen = new Set<string>();
  const out = lines.map((line) => {
    // No anchor, no window — the same boundary rule as `applyCaptionEdits`: a
    // pre-§137 word cannot be addressed, and the stored windows then fall out
    // of the sweep below as `found: null`.
    const key = captionAnchorOf(line.words[0]);
    const entry = key === null ? undefined : windows[key];
    if (key === null || !entry) return line;
    // An earlier line already answered for this anchor — placing here too
    // would fan one window onto a second line (captions.ts:44-50: ms-quantised
    // anchors CAN collide).
    if (seen.has(key)) {
      dropped.push({ key, expected: "", found: line.words[0]!.text, reason: "duplicate-anchor" });
      return line;
    }
    seen.add(key);
    const start = map.toOutputClamped(entry.srcStart);
    const end = Math.max(map.toOutputClamped(entry.srcEnd), start + MIN_CAPTION_SEC);
    if (start === line.start && end === line.end) return line;
    return {
      ...line,
      start,
      end,
      words: scaleWordsIntoWindow(line.words, line.start, line.end, start, end),
    };
  });

  for (const key of Object.keys(windows)) {
    if (!seen.has(key)) dropped.push({ key, expected: "", found: null });
  }
  return { lines: out, dropped };
}

export interface AppliedCaptionLayers {
  lines: CaptionLine[];
  /** Every layer's drop reports, tagged with which layer refused them. */
  dropped: Array<
    AppliedCaptionEdits["dropped"][number] & {
      layer: "edit" | "range" | "hide" | "timing" | "window";
    }
  >;
}

/**
 * The caption edit layers, composed in their ONE authoritative order — the
 * single chokepoint both the editor preview and produce consume, so the two
 * can never disagree about caption content.
 *
 * Per-word edits → RANGE edits → hides → LINE TIMING. Edits BEFORE hides is the
 * `was` contract: a hide's `was` records the LIVE text the user saw when they
 * deleted the word, which is the post-retype text — running hides first
 * would stale every hide sitting on a retyped word. Range edits sit between
 * the two, but the order barely earns the word: the reducer's creation-time
 * scrubbing (`useEdits`' `patchCaptionRange`) removes every per-word edit
 * and hide inside a new range's interval, so a LIVE range edit never
 * coexists with either inside its own words — the order only matters for
 * hand-edited docs, where the layers' own guards report rather than guess.
 * Timing runs LAST because it must see the surviving LINES: the hide layer
 * re-bases a line's window onto its surviving words and drops a line whose
 * words are all hidden, and a nudge on a line that no longer exists has no
 * window to move (`applyCaptionLineTiming`). Drop reports carry which layer
 * refused them, since "the retype missed", "the rewrite missed" and "the
 * delete missed" send the user to different gestures.
 *
 * WINDOWS run after the nudges, last of all — `applyCaptionLineWindows` owns
 * the why (an absolute answer overrides a relative one, never compounds with
 * it). That layer is the reason this composer takes a `map`: a window is
 * stored in SOURCE seconds and the caption track speaks output seconds, so
 * placing one needs the same cutlist the lines were built through. Required,
 * not optional — a caller without a map would silently skip the layer, which
 * is how the editor preview and the render would come to disagree about when
 * a caption is on screen (the one thing this chokepoint exists to prevent).
 */
export function applyCaptionLayers(
  lines: readonly CaptionLine[],
  doc: OverrideDoc,
  map: TimeMap,
): AppliedCaptionLayers {
  const edited = applyCaptionEdits(lines, doc.captions);
  const ranged = applyCaptionRangeEdits(edited.lines, doc.captionRangeEdits);
  const hidden = applyCaptionWordHides(ranged.lines, doc.captionWordsHidden);
  const timed = applyCaptionLineTiming(hidden.lines, doc.captionLineTiming);
  const windowed = applyCaptionLineWindows(timed.lines, doc.captionLineWindows, map);
  return {
    lines: windowed.lines,
    dropped: [
      ...edited.dropped.map((d) => ({ ...d, layer: "edit" as const })),
      ...ranged.dropped.map((d) => ({ ...d, layer: "range" as const })),
      ...hidden.dropped.map((d) => ({ ...d, layer: "hide" as const })),
      ...timed.dropped.map((d) => ({ ...d, layer: "timing" as const })),
      ...windowed.dropped.map((d) => ({ ...d, layer: "window" as const })),
    ],
  };
}

/** Theme tokens the user set, over whatever the production already had. */
export function resolveTheme(base: Theme, doc: OverrideDoc): Theme {
  return ThemeSchema.parse({ ...base, ...doc.theme });
}

export function setElementTransform(
  doc: OverrideDoc,
  sceneId: string,
  elementId: string,
  patch: ElementTransform,
): OverrideDoc {
  const scene = doc.scenes[sceneId] ?? SceneOverrideSchema.parse({});
  return {
    ...doc,
    scenes: {
      ...doc.scenes,
      [sceneId]: {
        ...scene,
        elements: { ...scene.elements, [elementId]: { ...scene.elements[elementId], ...patch } },
      },
    },
  };
}

/** Reset: DELETE the entry, so "reset" stays distinct from "nudged to 0,0". */
export function clearElementTransform(
  doc: OverrideDoc,
  sceneId: string,
  elementId: string,
): OverrideDoc {
  const scene = doc.scenes[sceneId];
  if (!scene) return doc;
  const { [elementId]: _removed, ...rest } = scene.elements;
  return { ...doc, scenes: { ...doc.scenes, [sceneId]: { ...scene, elements: rest } } };
}

/**
 * Un-hide ONE element: DELETE only the `hidden` key (PLAN Task 2), so a
 * nudge/scale made before the delete survives the restore — the
 * element-level mirror of `restoreScene`'s "delete the key, don't write a
 * false-ish value" rule below. `clearElementTransform` above stays the FULL
 * reset (nudges included); this is the narrower "bring it back as it was"
 * gesture the element panel's Restore button offers.
 */
export function restoreElement(
  doc: OverrideDoc,
  sceneId: string,
  elementId: string,
): OverrideDoc {
  const scene = doc.scenes[sceneId];
  const entry = scene?.elements[elementId];
  if (!scene || !entry?.hidden) return doc;
  const { hidden: _dropped, ...rest } = entry;
  // `elements` merges per ID, not per FIELD (`effectiveOverride` above:
  // `elements: { ...base.elements, ...own.elements }` replaces a shared id
  // WHOLESALE, unlike `video`/`pip`, which merge field by field). Review
  // fix wave, PLAN Task 2: a half whose own entry was ONLY `{hidden:true}`
  // would otherwise be left with the empty leftover `{}` once `hidden` is
  // stripped — and that empty object still wins the wholesale merge,
  // permanently shadowing whatever nudge the split ROOT had for this id,
  // even though "restore keeps nudges" is exactly this function's promise.
  // Dropping the key entirely once nothing but `hidden` was ever on it lets
  // the root's own entry (if any) show through again — same "delete rather
  // than leave an inert key" instinct as clearVideo/clearTiming.
  const { [elementId]: _own, ...withoutEntry } = scene.elements;
  const elements =
    Object.keys(rest).length > 0 ? { ...scene.elements, [elementId]: rest } : withoutEntry;
  return {
    ...doc,
    scenes: { ...doc.scenes, [sceneId]: { ...scene, elements } },
  };
}

/**
 * Un-pin: DELETE the `timing` override so the scene goes back to tracking its
 * word anchors. Distinct from setting a timing that happens to match the
 * derived one — this removes the override entirely.
 */
export function clearTiming(doc: OverrideDoc, sceneId: string): OverrideDoc {
  const scene = doc.scenes[sceneId];
  if (!scene || !scene.timing) return doc;
  const { timing: _removed, ...rest } = scene;
  return { ...doc, scenes: { ...doc.scenes, [sceneId]: rest } };
}

/**
 * Reset the hand-set graphic box: DELETE the key so the cue falls back to
 * its layout slot (or the routed rect), distinct from a rect that happens
 * to equal the default.
 */
export function clearGraphicRect(doc: OverrideDoc, sceneId: string): OverrideDoc {
  const scene = doc.scenes[sceneId];
  if (!scene || !scene.graphicRect) return doc;
  const { graphicRect: _removed, ...rest } = scene;
  return { ...doc, scenes: { ...doc.scenes, [sceneId]: rest } };
}

/** Same floor `assembleScenes` enforces — a pinned scene re-clamped past this
 * would be as unrenderable as one the assembler produced. */
const MIN_PINNED_SCENE_SEC = 1.2;
const PINNED_GAP_SEC = 0.05;

export interface ReclampResult {
  cues: SceneCue[];
  /** Ids whose pinned timing had to move to stop overlapping a neighbour. */
  adjusted: string[];
}

/**
 * The scene a cue id belongs to, stripping a split half's `@<split id>`
 * suffix. That suffix is opaque since §137 — a minted id, not a time — so the
 * `@` is the only thing this can key on; it is the
 * same idiom `splitCues` itself uses to derive a later half's id from its
 * root, and the same one `effectiveOverride` above inlines to find a half's
 * root entry. Two cues sharing a root are the SAME scene, cut in two.
 *
 * Exported (PLAN Task 2 review fix) for the editor's own use: a hidden
 * ELEMENT on a split half can be inherited from the root (`elements`
 * merges per id in `effectiveOverride`, and `elements` is NOT in that
 * function's inheritance-exclusion list the way `timing`/`hidden` are) —
 * Inspector.tsx's per-row Restore has to know whether the `hidden` it's
 * offering to undo lives on the half's own doc entry or the root's, and
 * this is the same root-id derivation either side of that decision needs.
 */
export function splitRootId(id: string): string {
  const at = id.indexOf("@");
  return at === -1 ? id : id.slice(0, at);
}

/**
 * Re-clamp every PINNED cue's absolute timing against its current neighbours
 * in the array, in order.
 *
 * A pin freezes a scene's timing at whatever the neighbours' timing was the
 * moment it was set — but a re-plan (a `--cleanup` level change, a re-run
 * after new source material) can move those neighbours, leaving the pinned
 * cue's frozen window overlapping one of them or the whole array out of
 * time order. That reaches `SceneLayer` and `buildCaptionLines`'
 * `breakpoints`, both of which assume non-overlapping, increasing windows.
 * The editor already clamps a pinned nudge against its neighbours at DRAG
 * time (`apps/editor/src/timing.ts`'s `clampTiming`) — this is the same
 * clamp, re-run here because a re-plan can invalidate a clamp that was
 * correct when it was made without the user touching anything.
 */
export function reclampPinnedTiming(cues: readonly SceneCue[]): ReclampResult {
  const out = cues.map((c) => ({ ...c }));
  const adjusted: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const cue = out[i]!;
    if (!cue.pinned) continue;
    const prev = out[i - 1];
    const next = out[i + 1];
    // Two adjacent pinned cues that are split halves of the SAME scene are
    // not independent neighbours (PLAN 2026-08-04 Task 1 follow-up, found in
    // review): `splitThenDropHidden` now runs `splitCues` before this
    // function, so a pinned+split scene reaches here as two entries, both
    // still `pinned: true`, with an EXACT boundary (`left.endSec ===
    // right.startSec`) that `splitCues` already cut. Applying the usual
    // `PINNED_GAP_SEC` buffer between them would carve a sliver out of the
    // seam that `fillPlainCues` then fills with a spurious plain take
    // spliced between the two halves — bug 3 again, one layer up, even
    // though the cue array itself looks correctly split.
    const prevIsSibling = prev?.pinned === true && splitRootId(prev.id) === splitRootId(cue.id);
    const nextIsSibling = next?.pinned === true && splitRootId(next.id) === splitRootId(cue.id);
    const lo = prev ? prev.endSec + (prevIsSibling ? 0 : PINNED_GAP_SEC) : 0;
    const hi = next
      ? next.startSec - (nextIsSibling ? 0 : PINNED_GAP_SEC)
      : Number.POSITIVE_INFINITY;
    // The floor never makes a clip longer than it plays (`maxCueSec`): 4 s at
    // 4x is 1 s, and flooring it to 1.2 s was a held last frame the editor
    // does not draw. The clip wins, as it does in assembly. No cap is needed
    // here beyond that — `applyOverrides` already read the pin capped, and
    // nothing below lengthens a window except the floor.
    const max = maxCueSec(cue);
    const floor = max === undefined ? MIN_PINNED_SCENE_SEC : Math.min(MIN_PINNED_SCENE_SEC, max);
    let s = Math.min(Math.max(cue.startSec, lo), Math.max(lo, hi - floor));
    let e = Math.max(Math.min(cue.endSec, hi), s + floor);
    if (e > hi) {
      e = hi;
      s = Math.max(lo, e - floor);
    }
    if (s !== cue.startSec || e !== cue.endSec) {
      out[i] = { ...cue, startSec: s, endSec: e };
      adjusted.push(cue.id);
    }
  }
  return { cues: out, adjusted };
}

/** A placement as `production.json` stores it — the editor-safe shape
 * (`ProductionSfxSchema`), never the producer's: this module is in the
 * EDITOR's runtime graph and `producer/sfx.ts` reaches node:child_process
 * (schema.ts's ProductionSfxSchema docstring has the whole argument). */
export type SfxPlannedPlacement = ProductionSfx["placements"][number];

export interface AppliedSfxOverrides {
  /** The plan the resolver should place — edits applied, mutes removed, the
   * user's own placements appended. */
  placements: SfxPlannedPlacement[];
  /**
   * Edit keys that matched no planned placement. `"stale key"` is the re-plan
   * case: the placement the user edited is not in the plan any more, so their
   * work on it is lost and saying so is the whole point (the `was`-guard
   * posture — `applyCaptionEdits` reports rather than guessing at a nearby
   * word, and the field failure §137 pins was a DROP nobody printed).
   * `"duplicate key"` is a second placement answering to a key an earlier one
   * already claimed: the edit applied, to the first, and the later one is left
   * as planned rather than edited twice (`applyCaptionEdits`'
   * `duplicate-anchor` rule).
   *
   * A plain TS union rather than a zod enum, unlike `SfxDropReasonSchema`:
   * these reasons are computed here and printed, never written to a file and
   * read back, so there is no boundary for a parse to guard.
   */
  dropped: Array<{ key: string; reason: "stale key" | "duplicate key" }>;
}

/**
 * The user's SFX layer over a placement plan (`OverrideDocSchema.sfx`).
 *
 * Applied in produce between loading the plan and `resolveSfxCues`, so the
 * resolver's word→output arithmetic, its cut-word drops and its gain product
 * all run over what the USER approved rather than what the model wrote. The
 * plan itself is never rewritten: `production.json` keeps the model's
 * placements, which is what the edit keys are derived from — folding the edits
 * into the stored plan would re-key every one of them on the next run and
 * stale the user's whole layer (the same reason `cuts[].startSec` is left as
 * the user drew it).
 *
 * Deliberately does NOT re-run the spacing or density passes
 * (`normalizeSfxPlan`): those price the MODEL's plan, and a user who drags two
 * effects together or adds a ninth to a `subtle` video has said what they want
 * — an explicit user action outranks a deterministic budget, exactly as a user
 * cut outranks a cleanup veto in produce. The resolver's own drops (unknown
 * sound, missing file, cut word) still apply, because those are about whether
 * the effect can be PLAYED at all.
 *
 * Pure: no filesystem, no library — an edit naming a sound that does not exist
 * is the resolver's "unknown sound", reported there with every other one.
 */
export function applySfxOverrides(
  planned: readonly SfxPlannedPlacement[],
  sfx: OverrideDoc["sfx"],
): AppliedSfxOverrides {
  const dropped: AppliedSfxOverrides["dropped"] = [];
  if (sfx === undefined) return { placements: [...planned], dropped };

  const claimed = new Set<string>();
  const placements: SfxPlannedPlacement[] = [];
  for (const p of planned) {
    const key = sfxPlacementKey(p);
    const edit = sfx.edits[key];
    if (edit === undefined) {
      placements.push(p);
      continue;
    }
    if (claimed.has(key)) {
      dropped.push({ key, reason: "duplicate key" });
      placements.push(p);
      continue;
    }
    claimed.add(key);
    // A mute keeps the ENTRY (the editor draws a restorable ghost from it) and
    // removes the PLACEMENT — `SceneOverrideSchema.hidden`'s contract for a
    // track of instants.
    if (edit.muted === true) continue;
    const retimed = edit.word !== undefined;
    const next: SfxPlannedPlacement = {
      ...p,
      ...(edit.soundId !== undefined ? { soundId: edit.soundId } : {}),
      ...(retimed ? { word: edit.word! } : {}),
      ...(edit.gain !== undefined ? { gain: edit.gain } : {}),
    };
    // An explicit retime BREAKS the scene link (2026-08-29). `sceneId` says
    // "fire when this graphic enters" — an intent the MODEL inferred — and a
    // user dragging the marker onto a word says "fire HERE". An explicit user
    // position outranks an inferred sync, the same doctrine that lets a user
    // cut outrank a cleanup veto and a user's own placement outrank the
    // density budget above. Without this the marker would snap back to the
    // graphic on the next render and the drag would look like it never
    // happened.
    //
    // It is also why `sfxPlacementKey` stays `${soundId}@${word}` and never
    // takes `sceneId` into it: the key has to survive the link being cut, and
    // a re-plan that keeps the sound and the word keeps the edit regardless of
    // whether it re-linked the scene.
    if (retimed) delete next.sceneId;
    placements.push(next);
  }
  for (const key of Object.keys(sfx.edits)) {
    if (!claimed.has(key)) dropped.push({ key, reason: "stale key" });
  }

  // The user's own placements, appended as plain placements: past this
  // function an added effect is indistinguishable from a planned one, which is
  // what makes the resolver, the stager and the accounting need no idea the
  // override layer exists. The `id` does not travel — it names the doc entry
  // the editor edits, and nothing downstream addresses a placement by name.
  //
  // No `sceneId` either, and `SfxAddedPlacementSchema` has no field for one:
  // the user chose this word themselves, which is the same explicit-position
  // fact the retime above cuts the link for.
  for (const add of sfx.added) {
    placements.push({
      soundId: add.soundId,
      word: add.word,
      ...(add.gain !== undefined ? { gain: add.gain } : {}),
    });
  }

  // Word order, stable: a retimed or added placement would otherwise sit where
  // the model happened to put it, and the plan handed to the resolver is also
  // what the accounting indexes into (`SfxValidationIssue.placement`) — a
  // human reading a warning against production.json should meet the same order
  // `normalizeSfxPlan` left the plan in.
  return {
    placements: placements
      .map((p, i) => ({ p, i }))
      .sort((a, b) => a.p.word - b.p.word || a.i - b.i)
      .map((e) => e.p),
    dropped,
  };
}

export interface AppliedOverlayOverrides {
  /** Plan snapshots with the layer's merged over them by id. */
  entries: OverlayEntrySnapshot[];
  /** Plan placements, edited and minus removals, then the user's own. */
  placements: OverlayPlacement[];
  /**
   * Edit keys that addressed no placement — the re-plan case where the match
   * the user edited is gone (a different first mention, or the entry left
   * the library). Reported, the `applySfxOverrides` posture: the user's work
   * on it is lost and saying so is the point.
   */
  dropped: { key: string; reason: "stale key" }[];
}

/**
 * The user's overlay layer over the matched plan (`OverrideDocSchema.overlays`).
 *
 * Entries: the layer's snapshots WIN over the plan's with the same id —
 * a tray swap re-snapshots an entry (new art, new ext), and the plan's copy
 * is whatever produce matched before the swap. Merged in place so the plan's
 * order holds; new ids append.
 *
 * Placements: each plan placement takes the edit keyed by its id; the user's
 * own `added` placements are appended and take an edit keyed by THEIR id too,
 * so the editor has one way to patch any overlay whoever placed it. A removed
 * placement is dropped here — unlike an sfx mute there is no ghost to draw
 * from it downstream, the editor reads the doc for that. The plan is never
 * rewritten (the `applySfxOverrides` reason: folding edits in would re-key
 * them on the next run).
 *
 * Pure: an `entryId` naming nothing is the resolver's "unknown entry".
 */
export function applyOverlayOverrides(
  plan: { entries: OverlayEntrySnapshot[]; placements: OverlayPlacement[] } | undefined,
  layer: OverrideDoc["overlays"],
): AppliedOverlayOverrides {
  const entries = [...(plan?.entries ?? [])];
  for (const e of layer?.entries ?? []) {
    const at = entries.findIndex((x) => x.id === e.id);
    if (at === -1) entries.push(e);
    else entries[at] = e;
  }
  const edits = layer?.edits ?? {};
  const used = new Set<string>();
  const placements: OverlayPlacement[] = [];
  for (const p of [...(plan?.placements ?? []), ...(layer?.added ?? [])]) {
    const edit = edits[p.id];
    if (edit === undefined) {
      placements.push(p);
      continue;
    }
    used.add(p.id);
    if (edit.removed === true) continue;
    placements.push({
      ...p,
      ...(edit.entryId !== undefined ? { entryId: edit.entryId } : {}),
      ...(edit.word !== undefined ? { word: edit.word } : {}),
      ...(edit.look !== undefined ? { look: edit.look } : {}),
      ...(edit.durationSec !== undefined ? { durationSec: edit.durationSec } : {}),
      // `null` is a value here (silent), so presence is `!== undefined`, never `??`.
      ...(edit.sound !== undefined ? { sound: edit.sound } : {}),
      ...(edit.rect !== undefined ? { rect: edit.rect } : {}),
    });
  }
  // A `removed: true` addressing nothing is a TOMBSTONE, not lost work
  // (ruling R17): the editor writes `edits["<entryId>@<word>"] = {removed}`
  // when the user deletes a Find-matches placement out of `added`, precisely
  // so that a later fresh produce does not re-match it — and the key then
  // addresses nothing by design. Reporting it would print a "re-match dropped
  // it" ⚠ on every run for an edit that is doing its job; a removal of
  // something that is not there loses the user nothing either way.
  const dropped: AppliedOverlayOverrides["dropped"] = Object.entries(edits)
    .filter(([key, edit]) => !used.has(key) && edit.removed !== true)
    .map(([key]) => ({ key, reason: "stale key" as const }));
  return { entries, placements, dropped };
}

/**
 * What a library re-match must leave alone (ruling R17), computed ONCE for
 * both callers — a fresh `produce` and the edit server's "Find library
 * matches" — because two copies is how a re-produce came to stack a second
 * GDE logo onto the one Find-matches had already put in `added` (final
 * review I1):
 *
 * - `skipEntryIds`: every entry a placement in the plan or the layer ever
 *   named, before AND after edits — a placed entry, a removed one (its
 *   placement still sits in plan/added, only the edit hides it), the entry a
 *   swap replaced (re-adding the old logo on the same word would undo the
 *   user) — plus the entry of every removal keyed by a match id nothing
 *   addresses: a removal that outlived a re-produce, or the tombstone the
 *   editor writes when a Find-matches placement is deleted from `added`.
 * - `occupiedStarts`: OUTPUT-time starts of the overlays already on the
 *   timeline (spec §Matching, "Overlap with another overlay"). With a map
 *   they come from THE resolver, so a placement whose word was cut counts
 *   where it actually plays (fall-forward and all); without one (an
 *   unrendered workdir) every word is kept and its own start is the answer.
 *
 * `plan` is the matched plan the re-match would ADD to. A fresh produce is
 * re-deriving its plan, so it passes none — skipping the old plan's entries
 * would mean nothing ever re-matched.
 */
export function overlayRematchGuards(
  plan: { entries: OverlayEntrySnapshot[]; placements: OverlayPlacement[] } | undefined,
  layer: OverrideDoc["overlays"],
  words: readonly Word[],
  map?: TimeMap,
): { skipEntryIds: Set<string>; occupiedStarts: number[] } {
  const applied = applyOverlayOverrides(plan, layer);
  const skipEntryIds = new Set<string>();
  for (const p of [...(plan?.placements ?? []), ...(layer?.added ?? [])]) skipEntryIds.add(p.entryId);
  for (const p of applied.placements) skipEntryIds.add(p.entryId);
  for (const [key, edit] of Object.entries(layer?.edits ?? {})) {
    if (edit.removed === true && key.includes("@")) skipEntryIds.add(key.slice(0, key.lastIndexOf("@")));
  }

  const occupiedStarts: number[] = [];
  if (map) {
    for (const c of resolveOverlayCues(applied, words, map, map.outputDuration).cues) occupiedStarts.push(c.atSec);
  } else {
    for (const p of applied.placements) {
      const w = words[p.word];
      if (w) occupiedStarts.push(w.start);
    }
  }
  return { skipEntryIds, occupiedStarts };
}
