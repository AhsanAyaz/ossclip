import { z } from "zod/v4";
import { CaptionChoreographySchema, CaptionThemeIdSchema } from "./captions";
import { ShotIdSchema } from "./draw/shot-record";

/** A single transcribed word, in SOURCE time (seconds). */
export const WordSchema = z.object({
  text: z.string(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  conf: z.number().min(0).max(1).optional(),
});
export type Word = z.infer<typeof WordSchema>;

export const TranscriptSchema = z.object({
  language: z.string().default("en"),
  words: z.array(WordSchema),
});
export type Transcript = z.infer<typeof TranscriptSchema>;

export const CleanupLevelSchema = z.enum(["exact", "light", "standard", "aggressive", "tight"]);
export type CleanupLevel = z.infer<typeof CleanupLevelSchema>;

export const RemovalReasonSchema = z.enum(["silence", "pause", "filler", "retake", "user", "clip"]);
export type RemovalReason = z.infer<typeof RemovalReasonSchema>;

/**
 * One span of the source timeline. The cutlist is a full partition of
 * [0, source duration]: every instant is either kept or removed, with a reason.
 */
export const SegmentSchema = z.object({
  srcIn: z.number().nonnegative(),
  srcOut: z.number().nonnegative(),
  kind: z.enum(["keep", "remove"]),
  reason: RemovalReasonSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type Segment = z.infer<typeof SegmentSchema>;

export const SpanSchema = z.object({
  start: z.number(),
  end: z.number(),
});
export type Span = z.infer<typeof SpanSchema>;

export const AnalysisSchema = z.object({
  /** Acoustic silences (ffmpeg silencedetect), source time. */
  silences: z.array(SpanSchema),
  /** Inter-word transcript gaps, incl. leading/trailing dead air. */
  gaps: z.array(SpanSchema),
  /**
   * Regions containing no audible speech, after transcript veto — the
   * candidate pool every silence/pause cut is drawn from.
   */
  cuttable: z.array(SpanSchema),
  /**
   * Sub-silence pauses from the RMS series (≥120 ms, below speech − 10 dB):
   * too short to cut, but they are where phrases actually break. `silences`
   * has a 0.35 s floor and `gaps` is empty on `-ml 1` output, so this is the
   * only dense phrase signal the pipeline has (FINDINGS §18).
   */
  breaths: z.array(SpanSchema).default([]),
  /** Standalone filler interjections (um, uh, …). */
  fillers: z.array(
    z.object({
      wordIndex: z.number().int(),
      text: z.string(),
      start: z.number(),
      end: z.number(),
    }),
  ),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

export const ProbeSchema = z.object({
  duration: z.number().positive(),
  /**
   * DISPLAYED dimensions, after the rotation matrix (R27 §119) — not the raw
   * stream's. A phone/camera writes a portrait take as a landscape stream plus
   * a 90° display matrix, and ffmpeg's filter chain auto-rotates, so the raw
   * numbers disagree with every measurement taken through ffmpeg.
   */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  hasAudio: z.boolean(),
  /**
   * The stream's rotation in degrees (0/90/180/270), recorded so a workdir says
   * why its geometry is what it is. Optional: pre-§119 `production.json` files
   * predate it and must still parse.
   */
  rotation: z.number().int().optional(),
  /** The first audio stream's sample rate in Hz. Optional: older
   * production.json files predate it, and a silent source has none. */
  audioSampleRate: z.number().int().positive().optional(),
});
export type Probe = z.infer<typeof ProbeSchema>;

export const RenderSettingsSchema = z.object({
  width: z.number().int().positive().default(1080),
  height: z.number().int().positive().default(1920),
  fps: z.number().positive().default(30),
});
export type RenderSettings = z.infer<typeof RenderSettingsSchema>;

import { SceneSchema, ThemeSchema } from "./scene-schema";

/**
 * The sound-effect plan as `production.json` STORES it: the level it was
 * planned at plus the surviving placements.
 *
 * Restated here rather than imported from `producer/sfx.ts` on purpose, and
 * the duplication is load-bearing: this module is in the EDITOR's runtime
 * graph (browser.ts → overrides.ts → `RemovalReasonSchema`), while
 * `producer/sfx.ts` reaches `beats.ts` → `cover.ts` → `node:child_process`.
 * Importing the model-facing schema here would drag the whole producer — and
 * node — into the Remotion/editor bundle. The two shapes are pinned equal by
 * a test (`sfx-production-slot.test.ts`), which is what keeps this from
 * becoming a silent second truth: the model-facing one caps `rationale` on the
 * way IN (R27 §123's `cappedText`), and by the time a placement is stored the
 * cap has already been applied.
 */
export const ProductionSfxSchema = z.object({
  level: z.enum(["subtle", "normal", "meme"]),
  placements: z.array(
    z.object({
      soundId: z.string(),
      /** Index into the REPAIRED transcript — word indices, never seconds. */
      word: z.number().int().nonnegative(),
      /**
       * The scene whose ENTRANCE this sound marks, when it has one
       * (2026-08-29). Optional and absent-means-speech-synced, so every plan
       * written before the field parses byte-identically. `word` above stays
       * required beside it — it is the fallback when the scene is deleted or
       * re-planned away (`SfxPlacementSchema` owns the full argument).
       */
      sceneId: z.string().optional(),
      gain: z.number().min(0).max(2).optional(),
      rationale: z.string().optional(),
    }),
  ),
});
export type ProductionSfx = z.infer<typeof ProductionSfxSchema>;

/**
 * One library entry as a PROJECT remembers it (overlay-library spec
 * §Placement schema, "Snapshot"): the metadata a render needs, copied out of
 * `~/.ossclip/library/library.json` at the moment the entry was placed. The
 * file itself is snapshotted beside it into `<workdir>/library/<id>.<ext>`,
 * which is why `ext` is here and the library's own `file` name is not — a
 * render must never depend on the library folder again (spec anti-goals).
 *
 * Restated here rather than derived from `overlay-library.ts`'s entry schema
 * for the `ProductionSfxSchema` reason: that module is node-only (fs all the
 * way down), and this one is in the editor's runtime graph.
 *
 * `kind` is a LABEL only (ruling R8): whether the renderer animates the file
 * is decided by `ext`, never by `kind`, so a mislabelled entry cannot turn a
 * GIF still or feed a PNG to the GIF decoder.
 */
export const OverlayEntrySnapshotSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1),
  names: z.array(z.string().min(1)).min(1),
  kind: z.enum(["logo", "image", "gif"]),
  ext: z.enum(["png", "jpg", "webp", "svg", "gif"]),
  look: z.enum(["overlay", "card"]).optional(),
  /** An sfx sound id, or `null` for silent. Absent means the `pop` default. */
  sound: z.string().min(1).nullable().optional(),
});
export type OverlayEntrySnapshot = z.infer<typeof OverlayEntrySnapshotSchema>;

/**
 * One overlay on the timeline, WORD-indexed like an sfx placement so it
 * survives recuts (spec §Placement schema). The id is stable —
 * `${entryId}@${word}` for a match — because it is the key the user's
 * override layer is stored under: a removed match stays removed on
 * re-produce only because the re-match mints the same id. `@` is allowed
 * here for exactly that reason; a USER-added id may not contain one
 * (`OverrideDocSchema.overlays.added`).
 *
 * Every per-placement field is optional and absent means "the entry's
 * default" (look → entry.look ?? "overlay", duration → 1.5s overlay / 2.0s
 * card, sound → entry.sound ?? "pop"); `resolveOverlayCues` owns the fallbacks.
 */
/**
 * A hand-placed overlay box (overlay-transform): frame fractions, the
 * graphicRect convention. Set only by the editor's move/resize handles; the
 * renderer then draws the image there, contain-fit, and stops dodging the
 * captions — a box the user put somewhere is where it goes. Validated here
 * because it is hand-editable user data (§35); the minimums keep a resize
 * from collapsing an image into an unclickable speck.
 */
export const OverlayRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.02).max(1),
  h: z.number().min(0.02).max(1),
});
export type OverlayRect = z.infer<typeof OverlayRectSchema>;

export const OverlayPlacementSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_@-]+$/),
  entryId: z.string(),
  word: z.number().int().nonnegative(),
  look: z.enum(["overlay", "card"]).optional(),
  durationSec: z.number().min(0.5).max(6).optional(),
  sound: z.string().min(1).nullable().optional(),
  rect: OverlayRectSchema.optional(),
  source: z.enum(["match", "user"]),
  /**
   * The logo suggestion this placement was picked from (logo-finder spec
   * §Stored shape). What hides the suggestion's chip is this id, NOT a name
   * check, so a pick saved under an edited name ("Gemini" for "Google
   * Gemini") still hides it (`visibleSuggestions`). Optional and absent on
   * every placement that predates the finder, so old files parse unchanged.
   */
  fromSuggestion: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
});
export type OverlayPlacement = z.infer<typeof OverlayPlacementSchema>;

/**
 * One fetched logo candidate for a suggestion (logo-finder spec §Step 2).
 * `file` is WORKDIR-relative and pinned by the regex to
 * `logo-candidates/<suggestionId>/<n>.<ext>`: production.json is hand-editable,
 * and the candidate file is served and copied into the library by id, so a
 * `../` or absolute path here must fail to parse rather than reach the fs.
 * One digit for `n` because there are at most 4 candidates per name.
 */
export const LogoCandidateSchema = z.object({
  file: z.string().regex(/^logo-candidates\/[a-z0-9-]+\/[0-9]\.(png|jpg|webp|svg|gif)$/),
  source: z.enum(["header", "icon", "manifest", "og"]),
  width: z.number().optional(),
  height: z.number().optional(),
});
export type LogoCandidate = z.infer<typeof LogoCandidateSchema>;

/**
 * A spoken name the overlay library lacks, flagged by the LLM during produce
 * (logo-finder spec §Stored shape). The editor draws it as a dashed chip; it
 * is never a placement, so it never reaches the player props.
 *
 * `id` is the slug of the NAME (`suggestionIdFor`), not of the word, so a
 * skip keyed by it survives a recut that moves the first kept mention.
 */
export const LogoSuggestionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1).max(80),
  /** Transcript word index of the first kept mention — never seconds. */
  word: z.number().int().nonnegative(),
  /** Absent when the LLM gave none or it was invalid. */
  domain: z.string().optional(),
  // At most 4 candidates per name (logo-finder plan Global Constraints).
  candidates: z.array(LogoCandidateSchema).max(4),
  /** Why there are no candidates ("site timed out", "no logo found"). */
  note: z.string().optional(),
});
export type LogoSuggestion = z.infer<typeof LogoSuggestionSchema>;

/** The matched overlay plan `production.json` stores: snapshots + placements. */
export const ProductionOverlaysSchema = z.object({
  entries: z.array(OverlayEntrySnapshotSchema),
  placements: z.array(OverlayPlacementSchema),
  /**
   * The logo finder's flags (logo-finder spec §Stored shape). Optional with
   * no default so every production.json written before the finder parses
   * unchanged; at most 8 per video (plan Global Constraints).
   */
  suggestions: z.array(LogoSuggestionSchema).max(8).optional(),
});
export type ProductionOverlays = z.infer<typeof ProductionOverlaysSchema>;

/**
 * The `--script` a production was planned from (explainer spec §1.6, §158).
 *
 * The TEXT, not just the path: the editor's Re-plan must work after the
 * script file was moved or deleted (plan Review Focus 5), so the project
 * carries its own copy and Re-plan plans from that. `sourcePath` is where
 * the text came from — `clip:` paths are relative to ITS folder, and a
 * re-plan resolves them there, not against the workdir copy. `clips` records
 * which project WebM each `clip:` path was imported as, so a re-plan whose
 * source clip has since gone keeps the WebM it already has instead of failing:
 * the WebM's name hashes the source's size and mtime, which cannot be
 * recomputed for a file that no longer exists.
 *
 * Optional with no default: a run without `--script` writes a production.json
 * byte-identical to what it always wrote (G6).
 */
export const ProductionScriptSchema = z.object({
  text: z.string(),
  sourcePath: z.string().optional(),
  clips: z
    .array(
      z.object({
        /** The `clip:` path exactly as the script writes it. */
        path: z.string().min(1),
        /** The imported WebM, relative to the workdir (`clips/<hash>.webm`). */
        src: z.string().min(1),
        durationSec: z.number().positive(),
      }),
    )
    .optional(),
  /**
   * Set when this project's scenes were planned with the script retake pass
   * running (FINDINGS §166; script-guided-retakes design §1, G6). A `--scenes`
   * replay repeats the pass only when it is set: a project planned before
   * the pass has no field, and adding cuts under scenes reviewed without them
   * would change the cutlist the author approved. A literal, not a boolean,
   * so a later revision of the pass can be told apart from this one.
   */
  retakePass: z.literal(1).optional(),
});
export type ProductionScript = z.infer<typeof ProductionScriptSchema>;

/**
 * The approved storyboard shots a production was planned with (storyboard
 * design §9, "The storyboard record in production.json"; §169), beside the
 * script record and shaped for the same three readers: `produce` builds one
 * clip scene per shot from it on a replay, `ossclip kit` finds a shot clip's
 * ProRes original through `clip` (it knew only the script record's clips
 * before), and the §163 backdrop rule treats a project carrying it as a
 * script project. `storyboard.json` stays the author's record; this is the
 * copy the production was built from, so a pinned replay does not depend on
 * the storyboard file still saying the same thing.
 *
 * Word indices are raw transcript indices, as the shot's are. `clip` and
 * `src` are workdir-relative (the original under `storyboard/<id>/`, the
 * VP9 preview copy under `clips/`). Optional with no default: a run without
 * `--storyboard` writes a production.json byte-identical to what it always
 * wrote (plan Global Constraints).
 */
export const ProductionStoryboardSchema = z.object({
  shots: z.array(
    z.object({
      id: ShotIdSchema,
      startWord: z.number().int().nonnegative(),
      endWord: z.number().int().nonnegative(),
      clip: z.string().min(1),
      src: z.string().min(1),
      durationSec: z.number().positive(),
    }),
  ),
});
export type ProductionStoryboard = z.infer<typeof ProductionStoryboardSchema>;

/** The single source of truth for a production. Every pipeline stage is a pure function over this. */
export const ProductionSchema = z.object({
  version: z.literal(1),
  /**
   * The cover headline this project's plan generated (beat sheet coverText,
   * else hook, through `coverHeadline`). Carried forward by a replay, because
   * a `--scenes` render has no beat sheet: without it, a `--review` project —
   * whose only render IS the editor's replay — shipped every cover bare
   * (field report 2026-11-07). Absent when no plan ever made one.
   */
  coverHeadline: z.string().optional(),
  source: z.object({
    path: z.string(),
    probe: ProbeSchema,
    audioPath: z.string().optional(),
    mezzaninePath: z.string().optional(),
    /** Measured face box (FINDINGS §13) — a property of the source; null = no face found. */
    face: z
      .object({
        centerXFrac: z.number(),
        centerYFrac: z.number(),
        sizeFrac: z.number(),
        framesSampled: z.number().int(),
        framesDetected: z.number().int(),
      })
      .nullable()
      .optional(),
  }),
  cleanup: CleanupLevelSchema,
  /** User intent for the producer brain ("educational video about agents…"). */
  intent: z.string().optional(),
  /**
   * The RAW ASR transcript. `analysis` and `cutlist` index into this array,
   * so it must stay the untouched one — see `repairs` for the corrections
   * applied downstream (FINDINGS §17).
   */
  transcript: TranscriptSchema.optional(),
  /**
   * Mishearing corrections applied before captions, scene copy and grounding.
   * Kept as a diff rather than a second transcript so the production stays
   * reproducible: `applyRepairs(transcript, repairs.filter(r => r.applied))`
   * reconstructs what was rendered — a FALLBACK only: `captionWords` below
   * takes precedence wherever it is recorded, and the replay is not exact
   * for a `--clip` window starting inside a split repair (a time-sliced raw
   * list re-splits the word; clip-edge-repair.test.ts).
   */
  repairs: z
    .array(
      z.object({
        startWord: z.number().int(),
        endWord: z.number().int(),
        heard: z.string(),
        correction: z.string(),
        applied: z.boolean(),
        rejected: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * The exact words the captions were built from — `transcript` after the
   * repairs, the on-screen-copy reconcile and dictionary casing, in the same
   * (clip-sliced) index space `sfx`/`overlays` placements count. SOURCE
   * seconds. The `repairs` diff alone could not say this (2026-11-08 audit):
   * a replay re-decides gates the user overrode, the copy repairs index the
   * repaired space, and casing is recorded nowhere — so the editor showed and
   * keyed caption edits on words the render never had, and those edits were
   * dropped as stale. Absent when no word's text or stamps changed
   * (byte-identical to a pre-field production.json), and on projects written
   * before it.
   */
  captionWords: z.array(WordSchema).optional(),
  analysis: AnalysisSchema.optional(),
  /**
   * What this run ACTUALLY cut — post cleanup-choices, post user cuts. Every
   * consumer that treats the cutlist as the applied truth (`formatCutReport`,
   * the four NLE exporters, `analyze`'s marker count) reads this one, which
   * is why it stays the resolved list rather than the proposal: recording the
   * proposal here would make each of them re-apply the choices or lie.
   */
  cutlist: z.array(SegmentSchema).optional(),
  /**
   * The automatic PROPOSAL (cut review step 3) — `buildCutlist`'s output
   * before `applyCleanupChoices` vetoes and before user cuts subtract. Kept
   * alongside because the resolution is lossy: a vetoed removal merges into
   * a plain keep, so `cutlist` alone cannot tell the editor which categories
   * the user declined — its checkboxes and seams re-derive the veto state
   * from THIS list + `overrides.json`'s `cleanup`, through the same
   * `applyCleanupChoices` produce ran. Optional: pre-step-3 files predate it
   * and must still parse (readers fall back to `cutlist`, which back then
   * WAS the proposal plus user cuts).
   */
  cutlistProposed: z.array(SegmentSchema).optional(),
  /**
   * Present on a `--clip` run (R19 §93): the target and the resolved window.
   * `startWord`/`endWord` are indices into the PRE-slice repaired transcript
   * (the space selection ran in); the seconds are source time and stay
   * meaningful against the sliced `transcript` stored above.
   */
  clip: z
    .object({
      targetSec: z.number().positive(),
      startWord: z.number().int().nonnegative(),
      endWord: z.number().int().nonnegative(),
      startSec: z.number().nonnegative(),
      endSec: z.number().nonnegative(),
      reason: z.string(),
    })
    .optional(),
  scenes: z.array(SceneSchema).optional(),
  /**
   * The `--sfx` placement plan (level + word-anchored placements), post
   * `normalizeSfxPlan`. Optional and absent-means-no-sound-design, so every
   * pre-feature `production.json` parses unchanged — and so a run without the
   * flag writes a file byte-identical to what it always wrote.
   *
   * WORDS, not seconds, like every other anchor in this file: the cutlist can
   * change under a re-render, and a second-stamped placement would drift off
   * the moment it does (the resolver re-derives output time through the
   * TimeMap, `resolveSfxCues`).
   */
  sfx: ProductionSfxSchema.optional(),
  /**
   * The matched overlay plan (overlay-library spec §Placement schema), beside
   * `sfx` and shaped like it: word-indexed placements plus the entry
   * snapshots they render from. Optional with absent-means-no-overlays, so a
   * production without a library writes `production.json` byte-identical to
   * what it always wrote (plan Global Constraints, back-compat).
   */
  overlays: ProductionOverlaysSchema.optional(),
  /**
   * WHO planned this production (R16 §78). `usage.json` answers "what did
   * that cost", but it describes one run and a fully-cached re-run makes no
   * calls — so the provider that actually chose these scenes used to vanish
   * from the workdir. This travels with the artefact it explains.
   *
   * `cached: true` means this run made no LLM calls and the provider named
   * here is the one carried forward from the run that did.
   */
  producer: z
    .object({
      provider: z.string(),
      /** Models seen this run, editorial first — the tiering is visible. */
      models: z.array(z.string()).default([]),
      cached: z.boolean().default(false),
      at: z.string().optional(),
    })
    .optional(),
  theme: ThemeSchema.optional(),
  captionTheme: CaptionThemeIdSchema.optional(),
  captionChoreography: CaptionChoreographySchema.optional(),
  /** Present on a `--script` run and carried by its replays (`ProductionScriptSchema`). */
  script: ProductionScriptSchema.optional(),
  /** Present on a `--storyboard` run with an approved shot, and carried by its replays (`ProductionStoryboardSchema`). */
  storyboard: ProductionStoryboardSchema.optional(),
  render: RenderSettingsSchema,
});
export type Production = z.infer<typeof ProductionSchema>;
