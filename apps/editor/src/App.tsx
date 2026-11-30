import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Player, type PlayerRef } from "@remotion/player";
import { transportReduce, type TransportKey } from "./transport";
import type { AnyZodObject } from "remotion";
import { ProductionComposition, safeAreaFor, type ProductionCompProps } from "@ossclip/renderer/composition";
import { overlayGeometryFor, overlaysWithoutRoom } from "@ossclip/scenes";
import {
  applyCaptionEdits,
  applyCaptionRangeEdits,
  applyCaptionWordHides,
  applyCaptionLineTiming,
  applyOverrides,
  dropHiddenCues,
  splitThenDropHidden,
  fillPlainCues,
  splitCues,
  atSplitPoints,
  pass1SplitPoints,
  survivingLandings,
  resolveSplitPoints,
  resolveSrcTimingPins,
  carveKeptTakes,
  applyTakeLooks,
  dismissedRemovals,
  vetoedRemovals,
  resolveTheme,
  defaultTheme,
  cutRangeToOldClock,
  livePreviewMap,
  mapFromKeptSpans,
  mapsClose,
  previewClockMappers,
  retimeForPreview,
  sceneKeyRoot,
  sceneStartSeconds,
  type AppliedCaptionEdits,
  type LivePreviewClocks,
  type TimeMap,
  type CaptionKeyMigration,
  type OverlayEntrySnapshot,
  type OverlayRect,
  type OverlayPlacement,
  type OverrideDoc,
  type SceneCue,
  type Segment,
  type Theme,
} from "@ossclip/core/browser";
import { unseenRefusal, useEdits } from "./useEdits";
import { pieceRanges, pieceSelection, revalidateSelection, selectedPiece, withVideoPreview } from "./takeLookTarget";
import {
  applyWindowsOnLastRenderClock,
  rebuildCaptionTrack,
  type LiveCaptionTrack,
} from "./liveCaptionTrack";
import {
  nearestSfxWord,
  sfxLaneMarkers,
  sfxWordAnchors,
  type SfxLibrarySound,
  type SfxPlan,
  type SfxWordAnchor,
} from "./sfxLane";
import {
  overlayLaneMarkers,
  overlayPreview,
  overlaySeekSec,
  overlaySoundKey,
  suggestionChips,
  type OverlayPlan,
  type OverlayTrayRequest,
} from "./overlayLane";
import { OverlayTray } from "./OverlayTray";
import { LogoSuggestionPopover } from "./LogoSuggestionPopover";
import { matchSummary } from "./overlayTrayModel";
import { Overlay, type GraphicPreview, type Selection, type VideoPreview } from "./Overlay";
import { OverlayImageBox, type OverlayImageBoxHandle, type OverlayRectPreview } from "./OverlayImageBox";
import { Inspector, type RunInfo } from "./Inspector";
import { EMPTY_LUT_MENU, liveGradeSpec, type LutMenu } from "./colorPanel";
import { withMediaClipSrc } from "./clipMedia";
import { useBundledFonts } from "./bundledFonts";
import { Timeline } from "./Timeline";
import { TranscriptPanel } from "./TranscriptPanel";
import { ShortcutsModal } from "./ShortcutsModal";
import { DeleteSceneModal } from "./DeleteSceneModal";
import { graphicDeleteFor, type DeletePlan } from "./deleteScene";
import {
  addGraphicCheck,
  addBaseIds,
  addPreviewCue,
  addedSkippedRows,
  previewBaseCues,
  previewDropCovered,
  type AddGraphicCheck,
  type AddGraphicWord,
} from "./addedGraphics";
import { GraphicEditorModal } from "./GraphicEditorModal";
import { editModalInput, graphicModalStale, previousGraphicEndSec } from "./graphicEditorModel";
import { previewItemRoots, previewItemTimings } from "./itemTimingPreview";
import { DeleteWordsModal } from "./DeleteWordsModal";
import type { DeleteWordsPlan } from "./deleteWords";
import { ProjectPicker } from "./ProjectPicker";
import { RenderModal } from "./RenderModal";
import { ThumbnailPanel } from "./ThumbnailPanel";
import { CleanupPanel } from "./CleanupPanel";
import { YoutubePanel } from "./YoutubePanel";
import { CoverPanel } from "./CoverPanel";
import { PublishPanel } from "./PublishPanel";
import { StoryboardPanel } from "./StoryboardPanel";
import { storyboardBusyTitle, storyboardButtonState, type StoryboardButtonState } from "./storyboardModel";
import { useStoryboardJobWatch } from "./useStoryboardJobWatch";
import {
  formatElapsed,
  pinnedInfoLines,
  renderCompleteReload,
  renderProgress,
  resumedRenderStateApplies,
  resumeRenderState,
  type RenderState,
} from "./renderStatus";
import { onSaveEffect } from "./save";
import { ghostCues as computeGhostCues } from "./ghosts";
import { editorTakeClipStarts } from "./takeClipStarts";
import {
  anchorCaptionLines,
  droppedEditNotices,
  droppedHideNotices,
  droppedRangeNotices,
  droppedLineTimingNotices,
  migrateLoadedDoc,
  migrationLossNotices,
  renderLossNotices,
  sourceKeyedCaptionEdits,
  vanishedCaptionEdits,
} from "./captionAnchors";

/**
 * `<Player>`'s generics require `Props extends Record<string, unknown>`, and
 * a plain `interface` (like `ProductionCompProps`) has no index signature, so
 * TS's generic-constraint check rejects it outright ("Index signature for
 * type 'string' is missing") even though every property IS a string key.
 * Intersecting with `Record<string, unknown>` gives the type checker an
 * actual index signature to see, without changing the runtime shape.
 */
type PlayerProductionProps = ProductionCompProps & Record<string, unknown>;

/**
 * The Transcript panel's clock mapping when its lines were REBUILT on the
 * player's own clock (cut-review rework phase 2): there is nothing to convert,
 * so both directions are the identity.
 *
 * MODULE scope, not an inline arrow: the panel's playhead effect depends on
 * `fromPlayerSec`, and a fresh function per render would tear down and re-add
 * the player's `frameupdate` listener on every keystroke in the editor.
 */
const identitySec = (sec: number): number => sec;

/**
 * The raw `render-props.json` shape the server hands back. `sceneCues` and
 * `theme` there are already override-applied (`produce` bakes the CURRENT
 * `overrides.json` into them before writing, so the actual render matches
 * what was on screen when it ran) — but that means using them as the base
 * for a SECOND round of `applyOverrides` merges the user's edits onto their
 * own already-merged output, which is add-only: a reset/un-pin/undo has
 * nothing to fall back TO and renders as if it never happened. `produce`
 * additionally writes the PRISTINE, pre-override cues/theme under these two
 * keys so the editor always has a clean base to re-apply the CURRENT
 * override doc to, however it's changed since the last `produce` run.
 * Optional so older workdirs (produced before this existed) still load —
 * they just fall back to the old (occasionally-lying) behaviour.
 */
type RawRenderProps = PlayerProductionProps & {
  baseSceneCues?: SceneCue[];
  baseTheme?: Theme;
  /** Pre-edit caption lines, mirroring `baseSceneCues` — the base the caption
   * retype layer merges onto (merging onto already-edited lines would trip
   * every edit's own stale-guard). */
  baseCaptionLines?: PlayerProductionProps["captionLines"];
  /** The flag-only part of the captions switch: true only when the last
   * produce was typed with `--no-captions`. The baked `captionsHidden` in
   * these props is the RESOLVED value (flag OR override doc) — the same
   * already-merged shape the pristine bases above exist to escape — so the
   * live memo recomposes from this plus the CURRENT doc instead: an
   * un-toggle can take a doc-sourced hide back, while a flag-sourced hide
   * stays hidden in the preview exactly as the command.json pin will render
   * it. */
  captionsHiddenByFlag?: boolean;
  /** Added graphics the last produce run skipped or dropped, with the reason
   * (editor-added-graphics §2) — omitted when there are none. The preview
   * leaves these out (they have no cue to build) and the Inspector lists
   * them with Remove (§7). */
  addedSceneIssues?: { id: string; reason: string }[];
  /** The clip starts produce's take fill numbered `take-N` from — span
   * starts plus kept cleanup ranges' output edges (take-framing-identity
   * P0). Always written by an upgraded produce; absent on older props, where
   * `editorTakeClipStarts` falls back to the span starts. */
  takeClipStarts?: number[];
};

/**
 * The one gate every `render-props.json` the editor accepts passes through
 * (§137). Caption edits are keyed by the word's SOURCE start, and this file
 * predates that field — so a workdir produced before the change loads with
 * words nothing can address: `applyCaptionEdits` skips them and a retype
 * appears to work, then silently reverts. `anchorCaptionLines` recovers the
 * anchor from the file's own `spans` (and declines to invent one when there
 * are none — see its doc comment).
 *
 * Applied at the FETCH, not in the `live` memo below, deliberately: the memo
 * is not the only reader — the Transcript panel takes the same lines
 * (`baseCaptionLines ?? captionLines`) straight off `renderProps`, and a
 * repair applied in one place and not the other is how the two panes would
 * disagree about which word an edit belongs to.
 */
const anchored = (props: RawRenderProps): RawRenderProps => ({
  ...props,
  ...anchorCaptionLines(props),
});

/**
 * The DURABLE half of the disclosure for a caption edit the migration could
 * not place (§137 Task 6 review, Important 5).
 *
 * The banner is dismissible and the editor's Save writes `overrides.json` with
 * no `.bak` (`edit.ts`'s PUT handler, unlike produce's own write), so a
 * dismissed banner used to be the ONLY record of an edit that the next ⌘S then
 * deleted from disk for good. `migrateLoadedDoc` no longer strips those edits
 * from the doc, which is what actually closed that (final review, Important
 * 5) — a save round-trips them now. This stays regardless: the console keeps
 * the raw entry, ORIGINAL KEY AND REASON INCLUDED, which is what someone would
 * need to place it by hand, and it survives the banner being dismissed.
 *
 * Not `setError`: this is not fatal, and the banner is the user-facing half.
 */
const reportCaptionMigrationLoss = (unresolved: CaptionKeyMigration["unresolved"]): void => {
  const lines = migrationLossNotices(unresolved);
  unresolved.forEach((u, i) => {
    console.warn(`ossclip §137: dropped caption edit ${JSON.stringify(u)} — ${lines[i]}`);
  });
};

export const App: React.FC = () => {
  const edits = useEdits();
  // Finding 2, PLAN 2026-08-04 Task 4c fix wave: `beginRenderPoll` below is a
  // STABLE `useCallback` (created once at mount) that needs to read the
  // LIVE `edits.dirty` at the moment a render finishes, not whatever it was
  // when the callback was created — the exact stale-closure shape R16 §73
  // already burned this file on once (the ⌘+scroll zoom listener that read
  // a ref for the same reason). Updated every render, read only inside the
  // poll's success branch.
  const editsDirtyRef = useRef(edits.dirty);
  editsDirtyRef.current = edits.dirty;
  // Shown once, after a Render, ONLY when it discarded local edits made
  // while it ran (Finding 2's decided resolution: reload from produce's own
  // write-back unconditionally, but say so out loud when that reload threw
  // something away rather than silently losing it).
  const [dirtyDiscardedNotice, setDirtyDiscardedNotice] = useState(false);
  // A Save (button or ⌘S) that landed while a render was running (Finding 1,
  // PLAN 2026-08-04 fix wave; scoped re-review). Dismissible and non-fatal —
  // `onSaveEffect`'s own doc comment (save.ts) has the full reasoning for why
  // this must never go through `setError`, which is the FATAL, full-screen
  // view below with no dismiss and no state reset.
  const [saveBlockedNotice, setSaveBlockedNotice] = useState(false);
  // A render that REFUSED to start — the /api/render 400 (custom out inside
  // the folder input, 2026-08-18 field cascade), a 409/412, or the pre-start
  // save failing. The `saveBlockedNotice` posture, and for its reason: a
  // refusal is routine and the editor must stay usable after it, so this is
  // a dismissible banner, never `setError`'s FATAL full-screen view. A
  // banner rather than an inline RenderModal error because the plain Render
  // button hits this path too, with no modal open to show anything in.
  const [renderRefusedNotice, setRenderRefusedNotice] = useState<string | null>(null);
  // A gesture the OLD clock cannot express (cut review step 4 follow-up,
  // WRITE direction): a ⌘B split or a cut aimed at REVIVED material — a
  // vetoed pause the last render cut away, so the moment has no old-clock
  // preimage for the doc's own time slots (`splits[].at`,
  // `cuts[].startSec/endSec` both speak the last render's output seconds).
  // Refused OUT LOUD rather than silently clamped to the seam — relocating a
  // user's split unasked is the silent-overwrite class the override doc
  // fights. Same posture as the two notices above, and for the same reason:
  // routine, dismissible, never `setError`'s fatal full-screen view.
  const [clockRefusedNotice, setClockRefusedNotice] = useState<string | null>(null);
  // Caption edits the §137 key migration could not place when this doc was
  // loaded. They are NOT in the doc any more (the migration reports rather
  // than guesses), so this state is the only record of them — set on every
  // load, including the reload a finished render triggers, so it never
  // describes the previous project.
  const [captionMigrationLoss, setCaptionMigrationLoss] = useState<
    CaptionKeyMigration["unresolved"]
  >([]);
  // Caption edits that were in the doc before a render and are not in the one
  // it reloaded (final review, Important 4). Separate state from the migration
  // losses above because it is a different event with a different sentence,
  // but rendered through the SAME banner: one place on screen answers "what
  // happened to my retypes?".
  const [renderCaptionLoss, setRenderCaptionLoss] = useState<string[]>([]);
  // The live caption map, for the render-completion diff. A ref for the same
  // reason `editsDirtyRef` above is one: `beginRenderPoll` is a stable
  // `useCallback` created at mount, so reading `edits.doc` through its closure
  // would compare the reloaded doc against the doc as it was when the editor
  // STARTED — the R16 §73 stale-closure shape this file has been burned on.
  const captionsRef = useRef(edits.doc.captions);
  captionsRef.current = edits.doc.captions;
  // The drop notice the user has dismissed, as the exact list they dismissed
  // (see `showDropNotice` below for why it is not a boolean). Persisted per
  // browser (field report 2026-08-31: a refresh brought every dismissed
  // notice back) — the signature IS the dismissal, so a later DIFFERENT drop
  // list still raises the banner; storage failing just means session-only
  // dismissal, the old behavior.
  const [dismissedDrops, setDismissedDropsState] = useState<string | null>(() => {
    try {
      return localStorage.getItem("ossclip-dismissed-drops");
    } catch {
      return null;
    }
  });
  const setDismissedDrops = useCallback((sig: string | null) => {
    setDismissedDropsState(sig);
    try {
      if (sig === null) localStorage.removeItem("ossclip-dismissed-drops");
      else localStorage.setItem("ossclip-dismissed-drops", sig);
    } catch {
      // Blocked storage — the dismissal still holds for this session.
    }
  }, []);
  // Same persistence for the caption-migration banner — its lines are
  // recomputed from the doc on every load, so a state-only dismissal
  // resurfaced on refresh.
  const [dismissedMigration, setDismissedMigrationState] = useState<string | null>(() => {
    try {
      return localStorage.getItem("ossclip-dismissed-migration");
    } catch {
      return null;
    }
  });
  const setDismissedMigration = useCallback((sig: string) => {
    setDismissedMigrationState(sig);
    try {
      localStorage.setItem("ossclip-dismissed-migration", sig);
    } catch {
      // Blocked storage — session-only dismissal, the old behavior.
    }
  }, []);
  const [renderProps, setRenderProps] = useState<RawRenderProps | null>(null);
  // Run provenance/cost for the Inspector's no-selection view (R21 §104).
  const [runInfo, setRunInfo] = useState<RunInfo | null>(null);
  // Produce's labeled cutlist PROPOSAL (cut review steps 2+3) — read-only
  // display data, fetched per project open like `runInfo` above, NOT part of
  // `edits`: it is the pipeline's record of what it PROPOSED to remove; the
  // user's response to it lives in `edits.doc.cleanup` (the veto layer), and
  // the two only meet through `applyCleanupChoices`/`vetoedRemovals` — the
  // same pure functions produce renders with. Timeline draws it as
  // reason-coloured seams; CleanupPanel derives its per-reason checkboxes.
  const [cleanupCutlist, setCleanupCutlist] = useState<Segment[]>([]);
  // The full transcript, SOURCE-timed words (cut-review rework follow-up):
  // the live memo rebuilds the caption track over revived material with
  // produce's own buildCaptionLines, and render-props' captionLines only
  // cover what the last render kept. Null until loaded / when absent —
  // captions over revived material then stay absent, never a crash.
  const [transcriptDoc, setTranscriptDoc] = useState<{
    language: string;
    words: { text: string; start: number; end: number }[];
  } | null>(null);
  /**
   * The sound-effect plan and the word space it is written in (Phase 4,
   * 2026-08-29) — `/api/sfx/plan`, read-only display data fetched per project
   * open like `cleanupCutlist` above. The user's response to it lives in
   * `edits.doc.sfx`, and the two only meet in `sfxLaneMarkers`, the editor's
   * side of the merge `applySfxOverrides` renders with.
   *
   * `words` is deliberately NOT `transcriptDoc` above: that one is
   * transcript.json, the RAW words produce wrote before it repaired anything,
   * and a placement's `word` indexes the REPAIRED array (the route's header
   * owns the whole argument). Two word lists, two index spaces, and mixing
   * them would put every marker on the wrong word.
   */
  const [sfxPlan, setSfxPlan] = useState<{
    sfx: SfxPlan | null;
    words: { text: string; start: number; end: number }[] | null;
  }>({ sfx: null, words: null });
  /** `/api/sfx/library` — the swap dropdown's and palette's options. */
  const [sfxLibrary, setSfxLibrary] = useState<SfxLibrarySound[]>([]);
  /** `/api/luts` — the Color section's .cube menu plus the config default
   * grade. Machine-global like the sfx library, refreshed on each project
   * load for the same edit-config-while-open reason. */
  const [lutMenu, setLutMenu] = useState<LutMenu>(EMPTY_LUT_MENU);
  /** The selected SFX marker's doc key. Its own state, not `selection`: a
   * marker is not a scene cue and has no `sceneId` to borrow — the two
   * namespaces stay exclusive through `selectScene`/`selectSfx` below. */
  const [sfxSelection, setSfxSelection] = useState<string | null>(null);
  /**
   * The overlay plan and its word space (overlay-library spec §Editor) —
   * `/api/overlays/plan`, the `sfxPlan` pairing: production.json's matched
   * placements plus the REPAIRED words they index. The user's layer is
   * `edits.doc.overlays`; the two meet only in `overlayLaneMarkers` /
   * `overlayPreview`, through the resolver produce renders with.
   */
  const [overlayPlan, setOverlayPlan] = useState<{
    overlays: OverlayPlan | null;
    words: { text: string; start: number; end: number }[] | null;
  }>({ overlays: null, words: null });
  /** The selected overlay chip's placement id — the third selection
   * namespace, exclusive with scenes and sfx (`selectOverlay` below). */
  const [overlaySelection, setOverlaySelection] = useState<string | null>(null);
  /**
   * What the overlay tray is open for, or null when closed. The tray itself
   * is Task 8: every entry point here (the lane and transcript "Add
   * logo/image here…" menus, the Inspector's "Swap image…") already speaks
   * `OverlayTrayRequest` through `openOverlayTray`, so the tray plugs in by
   * rendering from this state and nothing upstream changes.
   */
  const [overlayTray, setOverlayTray] = useState<OverlayTrayRequest | null>(null);
  const openOverlayTray = useCallback((req: OverlayTrayRequest) => setOverlayTray(req), []);
  /** The open logo suggestion popover: which chip, and the chip's on-screen
   * box it opens beside (logo-finder spec §Editor). */
  const [logoPopover, setLogoPopover] = useState<{ id: string; left: number; top: number } | null>(null);
  /**
   * One range re-decode in flight at a time, client side (Phase A,
   * 2026-08-26). The server single-flights too (409), but a chip that fires
   * a doomed request is a request whose failure the user then reads about
   * for nothing — and a ref, not state, because nothing renders from it.
   */
  const retranscribeBusy = useRef(false);
  /**
   * Re-decode the source range a keep/dismissal just revived, and move the
   * caption records onto the corrected stamps.
   *
   * FIRE-AND-FORGET on purpose: the veto is already committed and the
   * preview already plays the revived material — the re-stamp is an
   * improvement that lands when it lands. Every failure path is a
   * `console.warn` and nothing else: the editor keeps working on the old
   * stamps, which is exactly what it did before this endpoint existed.
   *
   * The re-key is dispatched BEFORE the transcript refetch, and both are
   * needed: the mapping moves the user's caption EDITS onto the new anchors,
   * and the refetched transcript is what the live caption memo re-derives
   * the line windows from (`rebuildCaptionTrack`).
   */
  const retranscribeRange = useCallback(
    (srcIn: number, srcOut: number): void => {
      if (retranscribeBusy.current) return;
      retranscribeBusy.current = true;
      void (async () => {
        try {
          const res = await fetch("/api/retranscribe-range", {
            method: "POST",
            body: JSON.stringify({ srcIn, srcOut }),
          });
          const body = (await res.json()) as {
            ok?: boolean;
            error?: string;
            mapping?: { fromMs: number; toMs: number }[];
            reports?: string[];
          };
          if (!body.ok) {
            console.warn(`re-transcribe failed: ${body.error ?? res.status}`);
            return;
          }
          for (const line of body.reports ?? []) console.warn(`re-transcribe: ${line}`);
          // Empty mapping is a no-op in the reducer (no undo step) — dispatch
          // unconditionally rather than restating that rule here.
          edits.rekeyCaptionKeys(body.mapping ?? []);
          const fresh = await fetch("/api/transcript");
          const doc = (await fresh.json()) as {
            transcript?: { language?: string; words?: { text: string; start: number; end: number }[] } | null;
          };
          const t = doc.transcript;
          if (t && Array.isArray(t.words)) {
            setTranscriptDoc({
              language: typeof t.language === "string" ? t.language : "en",
              words: t.words,
            });
          }
        } catch (err) {
          console.warn(`re-transcribe failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          retranscribeBusy.current = false;
        }
      })();
    },
    [edits],
  );
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  // Sidebar width (field report 2026-08-31): user-draggable, persisted as a
  // per-browser convenience. Guarded read — storage can throw or be empty.
  const [sidebarW, setSidebarW] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem("ossclip-sidebar-w"));
      return Number.isFinite(v) && v >= 220 && v <= 560 ? v : 260;
    } catch {
      return 260;
    }
  });
  /**
   * ONE selection at a time across the two namespaces (Phase 4): picking a
   * scene or an element drops the SFX marker, and picking a marker drops the
   * scene. The Inspector shows exactly one panel, so two live selections would
   * leave a stale one silently winning it — and the marker panel is the first
   * branch, so a forgotten marker key would shadow every scene the user
   * selected afterwards.
   */
  const selectScene = useCallback((sel: Selection | null) => {
    setSelection(sel);
    setSfxSelection(null);
    setOverlaySelection(null);
  }, []);
  const selectSfx = useCallback((key: string | null) => {
    setSfxSelection(key);
    if (key !== null) {
      setSelection(null);
      setOverlaySelection(null);
    }
  }, []);
  // The overlay chip's half of the same rule — three namespaces, one panel.
  const selectOverlay = useCallback((id: string | null) => {
    setOverlaySelection(id);
    if (id !== null) {
      setSelection(null);
      setSfxSelection(null);
    }
  }, []);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  // A live, uncommitted framing tweak (PLAN Task B3): the stage drag and the
  // Inspector's zoom slider both write it, the live memo applies it last, and
  // it clears the moment the real patch lands in the edit layer.
  const [videoPreview, setVideoPreview] = useState<VideoPreview | null>(null);
  // Open project (R17 §83): the picker shows when a bare `ossclip edit` has
  // no workdir yet (required — there is nothing behind it) or when the top
  // bar's Open button raises it to switch. `required` is derived: no loaded
  // production means nothing to dismiss back to.
  const [showPicker, setShowPicker] = useState(false);
  const [recentProjects, setRecentProjects] = useState<string[]>([]);
  const [workdirPath, setWorkdirPath] = useState<string | null>(null);
  /** The workdir the LAST `/api/production` load ran against — a ref, not
   * state, because `loadProduction` has to read it inside its own async body
   * before the render that a `setState` would schedule. It exists solely so
   * the render-status resume can tell a mount from a project SWITCH
   * (`resumedRenderStateApplies`). */
  const loadedWorkdirRef = useRef<string | null>(null);
  // Render-from-the-editor (R11 Task 4): whether the server has a recorded
  // invocation to replay, and the in-flight run's state while it does.
  const [canRender, setCanRender] = useState(false);
  // A stored script in production.json (§163): the Inspector names the three
  // backdrops only in a 16:9 script project. Server-derived, like canRender,
  // because the record lives in production.json, which the page never reads.
  const [scriptProject, setScriptProject] = useState(false);
  // A storyboard project (`/api/production`'s `storyboardProject`, §169):
  // its approved shots are clip scenes, and the §163 backdrop choice is
  // offered for them as for a script project's (design §8).
  const [storyboardProject, setStoryboardProject] = useState(false);
  // The state shape lives in renderStatus.ts beside `resumeRenderState`,
  // which rebuilds it after a page reload — one definition, not a drifting
  // inline copy (2026-08-18).
  const [render, setRender] = useState<RenderState | null>(null);
  const [showRenderModal, setShowRenderModal] = useState(false);
  const [defaultOutPath, setDefaultOutPath] = useState<string | undefined>();
  const renderPollRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (renderPollRef.current !== null) window.clearInterval(renderPollRef.current);
    },
    [],
  );
  // Same lifecycle for the graphic-box transform (R11 Task 2).
  const [graphicPreview, setGraphicPreview] = useState<GraphicPreview | null>(null);
  /** A library overlay mid-drag (overlay-transform) — `graphicPreview`'s
   * lifecycle, applied to the overlay cues the Player draws. */
  const [overlayRectPreview, setOverlayRectPreview] = useState<OverlayRectPreview | null>(null);
  const overlayImageBoxRef = useRef<OverlayImageBoxHandle>(null);
  const stageRef = useRef<HTMLDivElement>(null!);
  const playerRef = useRef<PlayerRef>(null);
  // The preview fills the stage area (R15 §55a): its size derives from the
  // container, not a constant — 380px was chosen when every clip was a 9:16
  // sliver, and left a landscape preview 214px tall on a 2000px window.
  const stageAreaRef = useRef<HTMLDivElement | null>(null);
  const stageResizeObsRef = useRef<ResizeObserver | null>(null);
  const [stageAvail, setStageAvail] = useState<{ w: number; h: number } | null>(null);
  // The stage area node, as STATE (R16 §73): the area does not exist until
  // the production has loaded (the loading/error returns render without it),
  // so anything attaching to it must re-run when it actually mounts. The
  // §55a ResizeObserver learned this through a callback ref; the view-zoom
  // wheel listener below still hung off a mount-time effect that ran against
  // null — which is why ⌘+scroll on the preview NEVER worked.
  const [stageAreaEl, setStageAreaEl] = useState<HTMLDivElement | null>(null);
  const stageAreaRefCb = useCallback((el: HTMLDivElement | null) => {
    stageAreaRef.current = el;
    setStageAreaEl(el);
    stageResizeObsRef.current?.disconnect();
    stageResizeObsRef.current = null;
    if (!el) return;
    const measure = () =>
      setStageAvail({
        w: Math.max(0, el.clientWidth - STAGE_PAD * 2),
        h: Math.max(0, el.clientHeight - STAGE_PAD * 2),
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    stageResizeObsRef.current = ro;
  }, []);
  // View zoom (§55b) — a LOOKING control, never an EDIT: it changes the
  // Player's actual rendered width inside the scrolling stage area, so the
  // Player's own getScale() stays the one true page-px-per-composition-px
  // factor and every drag/handle keeps landing where it is dropped. (A CSS
  // transform on top of the Player would silently break that mapping.)
  const [viewZoom, setViewZoom] = useState(1);
  const viewZoomRef = useRef(viewZoom);
  viewZoomRef.current = viewZoom;
  const viewAnchorRef = useRef<{
    prev: number;
    ax: number;
    ay: number;
    sl: number;
    st: number;
  } | null>(null);
  const applyViewZoom = useCallback((next: number, anchor?: { x: number; y: number }) => {
    const el = stageAreaRef.current;
    // Below 1 is allowed (R17 §82): shrinking under the fitted size gives
    // room to see the whole frame small and pan/arrange around it.
    const clamped = Math.min(8, Math.max(0.25, next));
    const prev = viewZoomRef.current;
    if (el && clamped !== prev) {
      const r = el.getBoundingClientRect();
      viewAnchorRef.current = {
        prev,
        ax: (anchor?.x ?? r.left + r.width / 2) - r.left,
        ay: (anchor?.y ?? r.top + r.height / 2) - r.top,
        sl: el.scrollLeft,
        st: el.scrollTop,
      };
    }
    setViewZoom(clamped);
  }, []);
  // Applied AFTER the wider player has rendered — scrollLeft set before that
  // clamps against the old content size (the R14 §53 lesson, same shape).
  useLayoutEffect(() => {
    const el = stageAreaRef.current;
    const a = viewAnchorRef.current;
    if (!el || !a) return;
    viewAnchorRef.current = null;
    const ratio = viewZoom / a.prev;
    el.scrollLeft = (a.sl + a.ax) * ratio - a.ax;
    el.scrollTop = (a.st + a.ay) * ratio - a.ay;
  }, [viewZoom]);
  // Ctrl/cmd+wheel zooms the VIEW about the cursor — the same gesture the
  // timeline already owns, and native+non-passive for the same reason (a
  // passive listener cannot preventDefault the browser's pinch-zoom).
  // Depends on the ELEMENT STATE, not the ref (§73): keyed on the ref, this
  // ran once during the loading screen, attached to nothing, and the
  // shortcut was dead in every session.
  useEffect(() => {
    const el = stageAreaEl;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      applyViewZoom(viewZoomRef.current * Math.exp(-e.deltaY * 0.01), {
        x: e.clientX,
        y: e.clientY,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [stageAreaEl, applyViewZoom]);
  // Alt-drag (or middle-drag) pans the magnified view. The Overlay ignores
  // Alt/middle presses entirely, so the split with EDIT drags is a modifier,
  // not a guess — a plain drag still edits, and only a plain drag does.
  const viewPanRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const pan = viewPanRef.current;
      const el = stageAreaRef.current;
      if (!pan || !el) return;
      el.scrollLeft = pan.sl - (e.clientX - pan.x);
      el.scrollTop = pan.st - (e.clientY - pan.y);
    };
    const onUp = () => {
      viewPanRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);
  // The transcript view (R15 §59) — a panel, toggled from the top bar. Its
  // width is draggable via the divider (R16 §65) and remembered across
  // sessions; the stage's ResizeObserver refits the preview as it moves.
  const [showTranscript, setShowTranscript] = useState(false);
  const [transcriptWidth, setTranscriptWidth] = useState(() => {
    const stored = Number(window.localStorage.getItem(TRANSCRIPT_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? clampTranscriptWidth(stored) : 300;
  });
  const dividerDragRef = useRef<{ startX: number; startW: number } | null>(null);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = dividerDragRef.current;
      if (!drag) return;
      setTranscriptWidth(clampTranscriptWidth(drag.startW + (e.clientX - drag.startX)));
    };
    const onUp = () => {
      if (!dividerDragRef.current) return;
      dividerDragRef.current = null;
      setTranscriptWidth((w) => {
        window.localStorage.setItem(TRANSCRIPT_WIDTH_KEY, String(w));
        return w;
      });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);
  // The keybinds reference (R16 §63) — "?" or the top-bar button.
  const [showShortcuts, setShowShortcuts] = useState(false);
  // The AI thumbnail panel (2026-08-17). Not part of useEdits/overrides on
  // purpose: the thumbnail round-trips through the workdir's approval file
  // (thumbnail-concept-approved.json — the contract the CLI's thumbnailStep
  // honors on replay), not overrides.json, so the panel talks to its own
  // endpoints and owns no doc state (see ThumbnailPanel.tsx).
  const [showThumbnail, setShowThumbnail] = useState(false);
  // The SEO pack panel (2026-08-17) — the same approval-file posture, aimed
  // at youtube-pack-approved.json (see YoutubePanel.tsx). Both panels open
  // from the ONE "YouTube ▾" top-bar menu; the menu renders even when both
  // are unavailable — each panel explains its own state, which is simpler
  // than the top bar second-guessing two availability calls.
  const [showYoutubeSeo, setShowYoutubeSeo] = useState(false);
  const [showYoutubeMenu, setShowYoutubeMenu] = useState(false);
  // The cover panel (2026-08-19) — same posture again, aimed at the workdir's
  // cover.json (see CoverPanel.tsx). Its OWN top-bar button, deliberately not
  // an item in the YouTube menu: a cover is written on every produce whether
  // or not --youtube ran, and filing it under YouTube would tell users it
  // belongs to a feature they may never turn on.
  const [showCover, setShowCover] = useState(false);
  // The publish panel (2026-08-26) — server-owned state like the three
  // panels above (see PublishPanel.tsx / /api/publish in edit.ts). Its own
  // top-bar button, not a YouTube-menu item: it posts to EVERY connected
  // platform, and filing it under YouTube would say otherwise.
  const [showPublish, setShowPublish] = useState(false);
  // The cleanup review panel (cut review step 3) — UNLIKE the three panels
  // above it edits the overrides doc (cleanup.reasons through useEdits), so
  // undo/redo/dirty/save all apply to its checkboxes; only the open/closed
  // state lives here.
  const [showCleanup, setShowCleanup] = useState(false);
  // The storyboard's plan table (storyboard design §10; §168) — server-owned
  // like the publish panel (storyboard.json, not overrides.json). Its button
  // exists only for a project that has a storyboard (`storyboardButtonState`),
  // fetched per project open.
  const [showStoryboard, setShowStoryboard] = useState(false);
  /**
   * The open graphic editor (graphic-editor-modal §5). An add carries what
   * the press captured — the words, App's verdict on them (the overlap
   * refusal is decided once, there) and the panel's `done` — and an edit the
   * root id it opened (a split half opens its root). Everything else the
   * modal reads is derived live from the memo below, so a word list that
   * arrives while it is open places its items.
   */
  const [graphicModal, setGraphicModal] = useState<
    | {
        mode: "add";
        words: AddGraphicWord[];
        check: AddGraphicCheck;
        baseIds: string[];
        done: (added: boolean) => void;
      }
    | { mode: "edit"; rootId: string; opener: HTMLElement | null }
    | null
  >(null);
  const [storyboardButton, setStoryboardButton] = useState<StoryboardButtonState>({ kind: "hidden" });
  /**
   * The last transcript selection, as source starts, for the storyboard's
   * "Add shot from selection" and "Use selection". Not cleared when the
   * transcript drops its own on a click-away (`reason === "away"`): pressing
   * the Storyboard button is a click outside the transcript, which drops its
   * selection (the click-away rule, field report 2026-08-31), so the
   * selection the author made for the table would be gone by the time the
   * table opens. Cleared when the author clears it — Escape, the bar's ✕, a
   * click on empty transcript space, clicking the one selected word again,
   * the storyboard's own Clear — because a selection that only a project load
   * could drop held the table on a word clicked once to seek, for good
   * (2026-11-21: "Selected in the transcript: “has”"). Replaced by the next
   * selection, and dropped on a project load with every other selection.
   */
  const [transcriptSelection, setTranscriptSelection] = useState<{ srcStart: number }[] | null>(null);
  const onTranscriptSelection = useCallback((words: { srcStart: number }[] | null, reason?: "away") => {
    if (words === null || words.length === 0) {
      if (reason !== "away") setTranscriptSelection(null);
      return;
    }
    setTranscriptSelection((prev) =>
      prev !== null && prev.length === words.length && prev.every((w, i) => w.srcStart === words[i]!.srcStart)
        ? prev
        : words,
    );
  }, []);
  useEffect(() => {
    if (!showYoutubeMenu) return;
    // Esc closes the menu the way it closes the panels (capture-phase, so
    // the app-level shortcuts under it never see the press).
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setShowYoutubeMenu(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [showYoutubeMenu]);
  // The pending Delete/Backspace confirmation (§139), or null. The PLAN is
  // held, not the scene id: it was computed against the doc at the moment the
  // key was pressed, and re-deriving it on every render would let an
  // undo landing behind the open dialog change which options it is offering.
  const [deletePlan, setDeletePlan] = useState<DeletePlan | null>(null);
  // The transcript's pending word-delete confirmation (§59b revisited) —
  // the PLAN is held for the same reason as `deletePlan` above: it was
  // computed against the doc at the gesture, and re-deriving it per render
  // would let an undo behind the open dialog change its options.
  const [deleteWordsPlan, setDeleteWordsPlan] = useState<DeleteWordsPlan | null>(null);
  // Render log visibility (R17 §84): the status row always shows; the pinned
  // lines and the scrollable tail collapse behind the chevron.
  const [logsOpen, setLogsOpen] = useState(true);

  // J/K/L transport (PLAN Task 2): the reducer owns the ladder; this owns the
  // side effects. `playing` is the Player's own event-mirrored state, so the
  // reducer always sees the transport as it actually is.
  const onTransport = useCallback(
    (key: TransportKey) => {
      const next = transportReduce({ rate, playing }, key);
      setRate(next.rate);
      const player = playerRef.current;
      if (!player) return;
      if (next.playing && !playing) player.play();
      if (!next.playing && playing) player.pause();
    },
    [rate, playing],
  );

  // Mirror the Player's transport state onto the stage as `data-playing`.
  // This is the PLAYER's intent, straight from its own play/pause events —
  // the honest observable for "did that click/keystroke toggle playback",
  // independent of whether the environment's browser can even decode the
  // preview media (the e2e's headless Chromium ships no H.264).
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    player.addEventListener("play", onPlay);
    player.addEventListener("pause", onPause);
    return () => {
      player.removeEventListener("play", onPlay);
      player.removeEventListener("pause", onPause);
    };
    // Re-attach once the Player has mounted (playerRef fills after the first
    // render that has props).
  });

  // The poll loop, shared by the Render button and the mount-time resume
  // (R16 §60): one interval, guarded so a double start can't stack two.
  const beginRenderPoll = useCallback(() => {
    if (renderPollRef.current !== null) return;
    const poll = window.setInterval(() => {
      void (async () => {
        try {
          const s = await fetch("/api/render/status");
          const body = (await s.json()) as {
            running: boolean;
            exitCode: number | null;
            lines?: string[];
            startedAt?: number | null;
            cancelled?: boolean;
          };
          if (body.running || body.exitCode === null) {
            // The server's spawn stamp wins — it survives a page reload,
            // where an optimistic Date.now() would restart at 0:00.
            setRender((prev) => ({
              running: body.running,
              lines: body.lines ?? [],
              startedAt: body.startedAt ?? prev?.startedAt,
            }));
            return;
          }
          if (renderPollRef.current !== null) {
            window.clearInterval(renderPollRef.current);
            renderPollRef.current = null;
          }
          if (body.exitCode === 0) {
            const p = await fetch("/api/production");
            const prod = (await p.json()) as {
              renderProps: RawRenderProps;
              overrides?: OverrideDoc;
              canRender?: boolean;
              scriptProject?: boolean;
              storyboardProject?: boolean;
            };
            const props = anchored(prod.renderProps);
            setRenderProps(props);
            setCanRender(Boolean(prod.canRender));
            setScriptProject(prod.scriptProject === true);
            setStoryboardProject(prod.storyboardProject === true);
            // Finding 2, PLAN 2026-08-04 Task 4c fix wave — see
            // `renderCompleteReload`'s own doc comment (renderStatus.ts) for
            // the full reasoning; this is the thin I/O wrapper around that
            // pure decision. `edits.load` is the SAME reload path
            // mount/project-switch already use.
            const reload = renderCompleteReload(prod.overrides, editsDirtyRef.current);
            if (reload.load) {
              // §137: the doc `produce` just wrote back can still be
              // positionally keyed — a produce that migrated nothing writes
              // back only its cut/split re-anchoring — so this reload needs
              // the same migration the mount path does, against the props it
              // just re-read.
              const before = captionsRef.current;
              const migrated = migrateLoadedDoc(reload.load, props);
              edits.load(migrated.doc);
              reportCaptionMigrationLoss(migrated.unresolved);
              setCaptionMigrationLoss(migrated.unresolved);
              // The one moment the editor adopts a doc it did not write
              // (final review, Important 4). The run log survives below now
              // (2026-08-18), but a produce-dropped retype is still buried
              // mid-scroll in it, and the doc arriving here is already clean
              // — so `unresolved` and `dropped` are both empty and a missing
              // retype would otherwise vanish from the transcript with
              // nothing said. Diffed by CONTENT, so a successful re-key is
              // not mistaken for a loss.
              const lost = renderLossNotices(vanishedCaptionEdits(before, migrated.doc.captions));
              // Durable alongside the banner, exactly like the migration
              // losses: the banner is dismissible, a console line is not.
              for (const l of lost) console.warn(`ossclip §137: ${l}`);
              setRenderCaptionLoss(lost);
            } else {
              // No doc came back, so nothing was migrated — and a list left
              // over from the PREVIOUS load would now be describing a doc the
              // editor no longer holds (§137 Task 6 review, Minor 6).
              setCaptionMigrationLoss([]);
              setRenderCaptionLoss([]);
            }
            if (reload.notifyDiscard) setDirtyDiscardedNotice(true);
            // The panel STAYS, flipped to the success row (2026-08-18):
            // `setRender(null)` here dropped the run log — provider, cost,
            // any §137 drop it named — the instant the render landed.
            // `finishedAt` stamps the elapsed clock's END; rendering it from
            // Date.now() would keep counting long after the run stopped.
            setRender((prev) => ({
              running: false,
              lines: body.lines ?? [],
              succeeded: true,
              startedAt: body.startedAt ?? prev?.startedAt,
              finishedAt: Date.now(),
            }));
            // The user asked for the output's folder to open when the render
            // lands. Fire-and-forget: a 404/412 (nothing recorded, file
            // moved) is silently fine — reveal is a courtesy, not a step.
            // LIVE completions only, structurally: the reload-resumed
            // terminal state never enters this poll branch (`resumed`'s doc,
            // renderStatus.ts).
            void fetch("/api/reveal-output", { method: "POST" }).catch(() => {});
          } else {
            setRender({
              running: false,
              lines: body.lines ?? [],
              failed: body.exitCode,
              cancelled: body.cancelled,
            });
          }
        } catch {
          // Bundled fix (PLAN 2026-08-04 fix wave, scoped re-review — same
          // root as the Save guard above): this used to claim "keep
          // polling; the interval survives" unconditionally, but the
          // interval is cleared ABOVE the moment an exit is detected — a
          // tick that gets that far and then throws (the follow-up
          // `fetch("/api/production")`, not the render-status check just
          // above it) lands here with NO interval left running. Left
          // alone, `render` stuck at whatever the last successful tick
          // reported (`{running: true}`) used to just be a stale progress
          // panel; now that Save refuses while `render?.running`, it is a
          // PERMANENT save lockout with no way out but a reload that
          // discards the in-memory doc — exactly the failure mode the
          // guard above exists to prevent, reintroduced by a different
          // route. `edit.ts`'s `renderExit` keeps reporting the same
          // completed exit code until the NEXT render starts, so simply
          // starting a new interval is a safe, self-healing retry: the
          // very next tick re-derives the same branch and tries the
          // reload again. When the interval is STILL running (the
          // render-status fetch itself threw), this really is the
          // transient case the old comment described, and doing nothing
          // is correct — the next tick retries on its own.
          if (renderPollRef.current === null) beginRenderPoll();
        }
      })();
    }, 1000);
    renderPollRef.current = poll;
    // `edits.load` closes over the mount-time hook object, same as
    // `loadProduction`'s identical pattern below — it only ever dispatches
    // through the reducer's stable `dispatch`, so the stale closure is
    // harmless and this callback can stay referentially stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The storyboard job is followed here, not in its panel: the panel can
  // close while an approve runs, and the sync run that follows it must still
  // reach the render poll so the timeline reloads (§169).
  const storyboardJob = useStoryboardJobWatch(beginRenderPoll);


  // The production load, shared by mount and every project switch (R17 §83).
  const loadProduction = useCallback(async (): Promise<void> => {
    const res = await fetch("/api/production");
    if (!res.ok) throw new Error(`GET /api/production failed: ${res.status}`);
    const body = (await res.json()) as {
      renderProps?: RawRenderProps;
      overrides?: OverrideDoc;
      canRender?: boolean;
      scriptProject?: boolean;
      storyboardProject?: boolean;
      defaultOutPath?: string;
      workdir?: string;
      noWorkdir?: boolean;
      recent?: string[];
    };
    if (body.defaultOutPath) setDefaultOutPath(body.defaultOutPath);
    setRecentProjects(body.recent ?? []);
    if (body.noWorkdir) {
      // Bare `ossclip edit` (R17 §83): no project open — the picker IS the
      // page until one is chosen. Any migration loss on screen belongs to the
      // project being left, so it goes with it (§137 Task 6 review, Minor 6).
      setCaptionMigrationLoss([]);
      setRenderCaptionLoss([]);
      setShowPicker(true);
      return;
    }
    const props = anchored(body.renderProps!);
    setRenderProps(props);
    const prevWorkdir = loadedWorkdirRef.current;
    const nextWorkdir = body.workdir ?? null;
    loadedWorkdirRef.current = nextWorkdir;
    setWorkdirPath(nextWorkdir);
    setCanRender(Boolean(body.canRender));
    setScriptProject(body.scriptProject === true);
    setStoryboardProject(body.storyboardProject === true);
    // §137: a doc saved before this change keys caption edits by POSITION,
    // which any cut shifts — every one of them would silently revert on
    // screen. Upgraded here, against the just-anchored lines, because this is
    // the only place both halves exist at once (`migrateLoadedDoc`'s comment
    // has the full ordering argument, and why the server cannot do it).
    const migrated = migrateLoadedDoc(body.overrides!, props);
    edits.load(migrated.doc);
    reportCaptionMigrationLoss(migrated.unresolved);
    setCaptionMigrationLoss(migrated.unresolved);
    // A render-loss list belongs to the doc that was on screen when that
    // render finished; a fresh load (mount, or a project switch) is a
    // different doc, so it goes with the old one — same rule as the line
    // above (§137 Task 6 review, Minor 6).
    setRenderCaptionLoss([]);
    // Best-effort — the panel simply omits the section when this fails.
    void fetch("/api/usage")
      .then(async (r) => setRunInfo(r.ok ? ((await r.json()) as RunInfo) : null))
      .catch(() => setRunInfo(null));
    // Same posture for the labeled cutlist (cut review step 2): best-effort,
    // and any failure — endpoint missing, corrupt file — degrades to "no
    // removal seams", never an error state. The server already drops
    // individually-bad spans through SegmentSchema, so this trusts the shape.
    void fetch("/api/cleanup")
      .then(async (r) =>
        setCleanupCutlist(
          r.ok ? (((await r.json()) as { cutlist?: Segment[] }).cutlist ?? []) : [],
        ),
      )
      .catch(() => setCleanupCutlist([]));
    void fetch("/api/transcript")
      .then(async (r) => {
        const body = r.ok
          ? ((await r.json()) as {
              transcript?: {
                language?: string;
                words?: { text: string; start: number; end: number }[];
              } | null;
            })
          : { transcript: null };
        const t = body.transcript;
        setTranscriptDoc(
          t && Array.isArray(t.words)
            ? { language: typeof t.language === "string" ? t.language : "en", words: t.words }
            : null,
        );
      })
      .catch(() => setTranscriptDoc(null));
    void fetch("/api/storyboard")
      .then(async (r) => setStoryboardButton(storyboardButtonState(r.status, await r.json().catch(() => null))))
      .catch(() => setStoryboardButton({ kind: "hidden" }));
    setTranscriptSelection(null);
    // The SFX plan + its word space, and the sound library (Phase 4). The
    // /api/cleanup posture throughout: any failure degrades to "no lane, no
    // palette" — the server already answers `{sfx: null, words: null}` for a
    // production with no plan (or none it can honestly reconstruct the word
    // space for), so this only has to survive the request itself.
    void fetch("/api/sfx/plan")
      .then(async (r) =>
        setSfxPlan(
          r.ok
            ? ((await r.json()) as {
                sfx: SfxPlan | null;
                words: { text: string; start: number; end: number }[] | null;
              })
            : { sfx: null, words: null },
        ),
      )
      .catch(() => setSfxPlan({ sfx: null, words: null }));
    void fetch("/api/sfx/library")
      .then(async (r) =>
        setSfxLibrary(r.ok ? (((await r.json()) as { sounds?: SfxLibrarySound[] }).sounds ?? []) : []),
      )
      .catch(() => setSfxLibrary([]));
    // The overlay plan + its word space — `/api/sfx/plan`'s posture: any
    // failure is "no plan, no words", which draws no lane rather than chips
    // on the wrong words.
    void fetch("/api/overlays/plan")
      .then(async (r) =>
        setOverlayPlan(
          r.ok
            ? ((await r.json()) as {
                overlays: OverlayPlan | null;
                words: { text: string; start: number; end: number }[] | null;
              })
            : { overlays: null, words: null },
        ),
      )
      .catch(() => setOverlayPlan({ overlays: null, words: null }));
    // The Color panel's menu — the sfx-library posture: any failure degrades
    // to the empty menu (presets and Off still work with no server help).
    void fetch("/api/luts")
      .then(async (r) => setLutMenu(r.ok ? ((await r.json()) as LutMenu) : EMPTY_LUT_MENU))
      .catch(() => setLutMenu(EMPTY_LUT_MENU));
    // A marker key belongs to the project that was open when it was picked
    // (the §137 Task 6 review's Minor 6 rule, applied to this selection).
    setSfxSelection(null);
    setOverlaySelection(null);
    setOverlayTray(null);
    setLogoPopover(null);
    // Resume a render already in flight (R16 §60): a refresh used to
    // orphan the panel — the child kept rendering server-side with no
    // progress, no logs, and no way to cancel it from the UI. Since
    // 2026-08-18 a FINISHED run comes back too: the server keeps the last
    // run's ring buffer until the next render starts, and only restoring
    // the running case meant the reload you did to check on a render
    // reported nothing at all once it had ended. That ring buffer is exactly
    // why the resume must be refused on a project SWITCH — it outlives the
    // project it belongs to (`resumedRenderStateApplies` has the field case).
    const s = await fetch("/api/render/status");
    const status = (await s.json()) as {
      running: boolean;
      exitCode: number | null;
      lines?: string[];
      startedAt?: number | null;
      cancelled?: boolean;
    };
    const resumed = resumedRenderStateApplies(prevWorkdir, nextWorkdir)
      ? resumeRenderState(status)
      : null;
    if (resumed) {
      setRender(resumed);
      if (resumed.running) beginRenderPoll();
      // A terminal restore lands COLLAPSED: the row already summarizes the
      // outcome, and greeting a reload with a wall of an old run's log
      // would bury the editor it came back for. The chevron reopens it.
      else setLogsOpen(false);
    }
    // `edits.load` closes over the mount-time hook object, but it only
    // dispatches — the reducer instance is stable, so the stale closure is
    // harmless and the callback can stay referentially stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [beginRenderPoll]);

  useEffect(() => {
    void loadProduction().catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
    // Load once on mount; the edit layer is applied live via `live` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switch/open a project (R17 §83): POST the path, then reset everything
  // that belonged to the OLD project and load the new one. Returns an error
  // string for the picker to show, or null on success.
  const openProject = useCallback(
    async (path: string): Promise<string | null> => {
      // Switching abandons unsaved edits — the new overrides replace the doc
      // wholesale, so say so while there is still a way back.
      if (
        edits.dirty &&
        !window.confirm("Unsaved edits will be lost — switch projects anyway?")
      ) {
        return null;
      }
      try {
        const res = await fetch("/api/workdir", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path }),
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) return body.error ?? `open failed: ${res.status}`;
        setSelection(null);
        setVideoPreview(null);
        setGraphicPreview(null);
        setRender(null);
        setViewZoom(1);
        setRenderProps(null);
        setShowPicker(false);
        await loadProduction();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [edits.dirty, loadProduction],
  );

  // The retyped caption words, applied once (§137). Hoisted out of the `live`
  // memo below because `dropped` has to LEAVE this function: the old code
  // called `applyCaptionEdits(...).lines` inline and discarded the report,
  // which is precisely why an edit that could not be anchored just reverted
  // in front of the user with nothing said.
  const appliedCaptions = useMemo<AppliedCaptionEdits>(() => {
    // Nothing loaded yet is not "every edit is stale" — reporting against no
    // lines at all would flash a drop notice for the whole doc between the
    // fetch and the first render.
    if (!renderProps) return { lines: [], dropped: [] };
    const base = renderProps.baseCaptionLines ?? renderProps.captionLines ?? [];
    // SOURCE-KEYED ONLY. The doc keeps the edits the load-time migration could
    // not place (final review, Important 5) and their keys are POSITIONS,
    // which address no word — passing them here would report each one as "no
    // word in this cut sits at that moment any more" on every render, which is
    // both the wrong diagnosis and a second banner for something the migration
    // notice already named.
    return applyCaptionEdits(base, sourceKeyedCaptionEdits(edits.doc.captions));
  }, [renderProps, edits.doc.captions]);

  // The RANGE layer, on top of the per-word retypes — `applyCaptionLayers`'
  // order, still composed manually here (the legacy-key filtering above is
  // why the composer can't be handed the doc whole). This intermediate —
  // post-range, PRE-hide — is what the Transcript panel renders when no live
  // clock is up (since the cut-review rework a rebuilt track's own
  // intermediate takes over — `rebuildCaptionTrack`): range edits
  // change word COUNT, so a panel fed pre-range lines would have flat
  // indices and text that diverge from the run the user just typed, while a
  // hidden word must still render struck-through (the pre-hide rule below).
  const appliedCaptionRanges = useMemo<AppliedCaptionEdits>(() => {
    // The same null-props guard as `appliedCaptions`, for the same reason:
    // nothing loaded yet is not "every rewrite is stale" — during a project
    // switch the OLD doc is still in state while `renderProps` is null, and
    // running the layer against zero lines would report every entry
    // `found: null`: a false whole-doc drop-banner flash.
    if (!renderProps) return { lines: [], dropped: [] };
    return applyCaptionRangeEdits(appliedCaptions.lines, edits.doc.captionRangeEdits);
  }, [renderProps, appliedCaptions, edits.doc.captionRangeEdits]);

  // The hide layer, applied ON TOP of the rewritten lines — `applyCaptionLayers`'
  // one authoritative order (edits → ranges → hides), composed manually here
  // rather than through the composer for two reasons: the edits layer must be
  // the SOURCE-KEYED subset (the legacy-key filtering `appliedCaptions`
  // explains above, which a doc handed whole to the composer would bypass),
  // and the transcript needs the intermediate PRE-hide lines, which the
  // composer does not return. The order itself is load-bearing: a hide's
  // `was` records the LIVE post-retype text the user saw when they deleted
  // the word, so hides run after retypes or every hide on a retyped word
  // would stale against the base text.
  const appliedCaptionHides = useMemo<AppliedCaptionEdits>(() => {
    // `appliedCaptionRanges`' null-props guard, one layer down — a hide
    // reported against no lines at all is the same false drop flash.
    if (!renderProps) return { lines: [], dropped: [] };
    return applyCaptionWordHides(appliedCaptionRanges.lines, edits.doc.captionWordsHidden);
  }, [renderProps, appliedCaptionRanges, edits.doc.captionWordsHidden]);

  // The LINE TIMING layer, LAST — `applyCaptionLayers`' order (edits → ranges
  // → hides → line timing): it moves the SEAMS between surviving lines, so it
  // runs on the post-hide lines (a hide can re-base a line's window or remove
  // the line outright). The Transcript panel keeps receiving the post-range/
  // PRE-hide lines above; it reads `edits.doc.captionLineTiming` itself for
  // the timing UI, so this memo feeds only the Player and the drop banner —
  // and only while no rebuilt track has taken over both (the live memo's
  // `transcript`, cut-review rework phase 2); the doc-read timing UI is
  // clock-agnostic either way, its keys being source-anchored.
  const appliedCaptionTiming = useMemo<AppliedCaptionEdits>(() => {
    // The same null-props guard as the three layers above, for the same
    // reason: nothing loaded yet is not "every nudge is stale" — reporting
    // against zero lines would flash a false whole-doc drop banner.
    if (!renderProps) return { lines: [], dropped: [] };
    return applyCaptionLineTiming(appliedCaptionHides.lines, edits.doc.captionLineTiming);
  }, [renderProps, appliedCaptionHides, edits.doc.captionLineTiming]);

  // The WINDOW layer, LAST OF ALL — `applyCaptionLayers`' full order at last
  // (edits → ranges → hides → timing → windows; 2026-08-26 carry-over): this
  // chain used to stop one layer short, so on a workdir too old to rebuild
  // the track a PLACED caption previewed at its derived position and rendered
  // at its window. `applyWindowsOnLastRenderClock` owns the clock conversion
  // (the props file's own `spans`) and the no-clock degrade.
  const appliedCaptionWindows = useMemo<AppliedCaptionEdits>(() => {
    // The same null-props guard as the four layers above, for the same
    // reason: nothing loaded yet is not "every placement is stale".
    if (!renderProps) return { lines: [], dropped: [] };
    return applyWindowsOnLastRenderClock(
      appliedCaptionTiming.lines,
      edits.doc.captionLineWindows,
      renderProps.spans ?? [],
    );
  }, [renderProps, appliedCaptionTiming, edits.doc.captionLineWindows]);

  // Both halves of what the user is owed about caption edits: the ones the
  // load-time key migration could not place (an event, held in state) and the
  // ones that do not fit the lines on screen (a live property of the doc).
  const migrationLossLines = useMemo(
    () => migrationLossNotices(captionMigrationLoss),
    [captionMigrationLoss],
  );
  // The live clock (cut review step 4): non-null exactly when the user's
  // cleanup vetoes actually change the timeline — `livePreviewMap` owns the
  // gate (empty choices, a veto already baked into these render-props, and a
  // degenerate proposal all answer null), and null means the `live` memo
  // below hands its props through UNTOUCHED, the regression anchor. The
  // clocks are produce's own functions end to end (`applyCleanupChoices` +
  // `subtractRangesFromCutlist` + `TimeMap`), so the preview's re-cut and
  // the next render's cannot drift.
  const liveRecut = useMemo<LivePreviewClocks | null>(() => {
    if (!renderProps) return null;
    return livePreviewMap(
      cleanupCutlist,
      edits.doc.cleanup,
      edits.doc.cuts,
      renderProps.spans ?? [],
    );
  }, [renderProps, cleanupCutlist, edits.doc.cleanup, edits.doc.cuts]);

  // The two clocks as POINT mappers (step 4 follow-up): `retimeForPreview`
  // below moves the player's PROPS onto the new clock in one batch, but three
  // surfaces still spoke single instants against the OLD one — the
  // transcript's word times, the ghost cues' windows, and the cover panel's
  // playhead — each offset by exactly the revived seconds before it while a
  // veto was live. One derivation, threaded as plain functions, so no
  // consumer learns the recut machinery; identity (literally `(sec) => sec`)
  // whenever `liveRecut` is null, the same regression anchor as the memo
  // below — a session with no veto computes bit-identical values to before.
  const clock = useMemo(() => {
    // The identity case still needs live-output → SOURCE for ⌘B's
    // `splits[].src` dual-write (SplitSchema's anchor): with no veto live
    // the player's clock IS the last render's, and its spans define the
    // conversion exactly. Guarded — malformed spans degrade to at-only
    // splits, never a thrown clock.
    let identityToSource: ((sec: number) => number) | undefined;
    try {
      const spans = renderProps?.spans ?? [];
      if (spans.length > 0) {
        const m = mapFromKeptSpans(spans);
        identityToSource = (sec: number) => m.toSource(sec);
      }
    } catch {
      identityToSource = undefined;
    }
    return previewClockMappers(liveRecut, { identityToSource });
  }, [liveRecut, renderProps]);

  // DECIDE (PLAN 2026-08-04 Task 4c, revised by cut review step 4 and again
  // by the cut-review rework, 2026-08-26): both original refusals are now
  // spent. "The editor has no client-side TimeMap to rebuild a post-cut
  // version from" died at step 4 — `livePreviewMap` above builds exactly
  // that. "User cuts stay marked-not-applied because a fresh cut's `src` is
  // produce's alone to resolve" died with the schema rule it cited: the cut
  // writers resolve `src` at the gesture off `clock` above, and
  // `livePreviewMap` SUBTRACTS every src-carrying entry, so a cut the user
  // just made genuinely stops playing here. Only LEGACY src-less entries are
  // still marked-not-applied (the struck band, effective on the next
  // produce/Render) — nothing in the editor writes one any more unless no
  // source mapper exists at all. "A second EDL implementation in the
  // browser" stays refused, and always will: the live clock is the SAME
  // `applyCleanupChoices`/`TimeMap`/`remapPoint` produce runs, imported from
  // core, one implementation with two callers.
  // `transcript` is present exactly when the caption track was REBUILT on the
  // live clock (cut-review rework phase 2) — and it is the one signal that
  // decides which clock the Transcript panel's word times speak, so the panel
  // wiring and the `cutWords` write below both route on its presence, never
  // on a second, re-derived predicate that could disagree with this memo.
  const liveRetimed = useMemo<{
    props: PlayerProductionProps;
    reports: string[];
    transcript?: LiveCaptionTrack;
    /** New added graphics the preview could not show (§7) — the Inspector's
     * list joins these with render-props' `addedSceneIssues`. */
    addedSkipped: { id: string; reason: string }[];
    /** The graphic-only base AFTER the added-graphics reconcile — what
     * `ghostCues` below must read too (editor-added-graphics §4). */
    previewBase: SceneCue[];
    /** The last render's clock, the one the preview times a fresh add on —
     * null means a new add cannot preview yet (§4). */
    oldClock: TimeMap | null;
    /** The clock `props.sceneCues` ends up on: the live re-cut's when a
     * cleanup veto is live, else the old one. The add gesture measures its
     * window here, against those cues (§5). */
    cueClock: TimeMap | null;
  } | null>(() => {
    if (!renderProps) return null;
    // The LAST RENDER's clock, from its own spans. Declared here (it used to
    // sit just above its single use at the bottom of this memo) because the
    // override passes below now need it too — malformed spans degrade to
    // `null`, never a thrown clock, the `identityToSource` guard's rule.
    const spansMap = (): TimeMap | null => {
      try {
        const spans = renderProps.spans ?? [];
        return spans.length > 0 ? mapFromKeptSpans(spans) : null;
      } catch {
        return null;
      }
    };
    // Always merge onto the PRISTINE base, never onto `renderProps.sceneCues`/
    // `theme` themselves — those are what `produce` actually rendered (its
    // own override-applied output), and merging the CURRENT override doc
    // onto an already-merged base can only ever add, never take back
    // something the user just reset/un-pinned/undid.
    // The base MUST be graphic-only (`baseSceneCues` is written that way):
    // the fill below derives the plain takes fresh each render, and feeding
    // an already-filled list back in would treat the old takes as occupied
    // windows. Old workdirs' `sceneCues` fallback predates the fill, so it
    // is graphic-only too.
    const producedCues = (renderProps.baseSceneCues ?? renderProps.sceneCues ?? []).filter(
      (c) => c.kind !== "plain",
    );
    const baseTheme = renderProps.baseTheme ?? renderProps.theme ?? defaultTheme;
    // The clock THESE cues are on — one derivation, four uses below.
    const oldClockMap = spansMap();
    // Added graphics reconciled into the base BEFORE any override pass
    // (editor-added-graphics §4): a baked `added-` cue whose entry was undone
    // or deleted leaves, and an add made since the last run joins, timed on
    // this same old clock — so the pins, overrides, splits and fill below
    // treat it exactly as they will after the next run makes it a base cue.
    // Graphic-only in, graphic-only out: the fill still runs after.
    const addedPreview = previewBaseCues({
      baseCues: producedCues,
      added: edits.doc.addedScenes ?? [],
      issueIds: new Set((renderProps.addedSceneIssues ?? []).map((i) => i.id)),
      words: sfxPlan.words,
      map: oldClockMap,
      // The frame produce lays the add out for (fix-wave I2) — the same
      // width/height test `finishOnClock`'s caption rebuild reads below.
      landscape: (renderProps.settings?.width ?? 1080) > (renderProps.settings?.height ?? 1920),
      scriptProject,
    });
    const baseCues = addedPreview.cues;
    // Src-anchored pins resolved onto that clock BEFORE the merge
    // (`resolveSrcTimingPins` owns why this is a pre-pass and not a `map`
    // argument on `applyOverrides`). Old-clock here, deliberately: these two
    // passes reason on the last render's cue windows, and `retimeForPreview`
    // below moves the whole merged result onto the live clock in one batch —
    // resolving live here would double-apply the veto's revived seconds.
    // A pin whose material only EXISTS on the live clock (dropped inside
    // revived footage) is inert in this pass and lands in `finishOnClock`'s
    // pass instead, which is why these reports are NOT surfaced: on that
    // path the pin does apply, and "pin inert" would be a lie about the
    // frame the user is looking at.
    const oldClockDoc = oldClockMap ? resolveSrcTimingPins(edits.doc, oldClockMap).doc : edits.doc;
    const { cues: graphicCues } = applyOverrides(baseCues, oldClockDoc);
    // Word-timed list items (graphic-editor-modal §4): the roots come from
    // THIS list, the last one before the split — `finishOnClock` resolves on
    // split cues, where a root may be two halves or (a hidden root half)
    // only its second. Windows from stored source data, the same on any
    // clock; a legacy timing pin read through the old clock it was written
    // on, a src pin tested on the live one. The raw `edits.doc`, not
    // `oldClockDoc`, whose src pins already read as output seconds.
    // item-timing-parity.test.ts proves these two helpers match produce on
    // its model of this memo; that the calls sit HERE and on both exits of
    // `finishOnClock` is kept by hand-mirroring that model (the memo itself
    // is not under test), so move one, move the other.
    const itemRoots = previewItemRoots(
      graphicCues,
      edits.doc,
      sfxPlan.words,
      oldClockMap,
      liveRecut?.newMap ?? oldClockMap,
    );
    // Same sequence as `produce.ts`: overrides → split, then drop the deleted
    // scenes → fill the gaps with plain takes (a deleted scene's window
    // becomes an editable take — Task C's payoff for doing A first) → a
    // SECOND override pass so framing edits on take-* ids land on the cues
    // the fill just created. The second pass is a no-op on graphic cues (same
    // component ⇒ no swap ⇒ the prop merge is idempotent) — do not
    // "simplify" it away.
    // `splitThenDropHidden`, not a bare `dropHiddenCues`: applying a stored
    // split (R16 §61) BEFORE dropping hidden cues is what lets a hidden ROOT
    // id (a deleted split half) match only its OWN post-split segment,
    // instead of erasing the whole pre-split window — including the half a
    // split was about to carve off — before the split ever ran (PLAN
    // 2026-08-04 Task 1, bug 3: deleting one split half used to delete both).
    // Produce's pass 1, the graphic pass (split-positions-by-source D2, D3):
    // each split at its `at`, which the last produce left fresh on this
    // clock (D1), minus the ones inert on it (`pass1SplitPoints`, R8-2) —
    // the points produce's pass 1 cut, on the clock it cut them on.
    const { cues: shownCues, landedHost: graphicLandedHost } = splitThenDropHidden(
      graphicCues,
      edits.doc,
      pass1SplitPoints(edits.doc.splits, oldClockMap),
    );
    // An added graphic a visible plan graphic now covers gives way, here at
    // the hidden drop as in produce (fix-wave I1, AG2), so the preview drops
    // the block the render will — and lists it as not shown, with the reason.
    // The one spot: the `dropHiddenCues` after the fill and the one in
    // `finishOnClock` only catch split halves that pass made — neither
    // re-runs the overlap test.
    const covered = previewDropCovered(shownCues);
    const visibleCues = covered.cues;
    // A graphic landing counts only while a piece it cut is shown, after
    // both drops, as in produce (R7-2, R8-4); every other split is the take
    // passes' to cut.
    const graphicLanded = survivingLandings(graphicLandedHost, visibleCues);
    // The removals the carve below revives — hoisted out of `finishOnClock`
    // (D3), because the take pass must know them too. Produce splits AFTER
    // its carve, so a split whose `src` sits in one meets the carved block's
    // edges, not the uncarved take's, and the margin test can answer
    // differently on the two (FE Loop's 20752 is margin-skipped against the
    // block). So it waits for the post-carve pass, which cuts the carved
    // blocks as produce does (R7-6). Closed containment, `carveKeptTakes`'
    // own.
    const keptRanges = vetoedRemovals(cleanupCutlist, edits.doc.cleanup).map((seg) => ({
      srcIn: seg.srcIn,
      srcOut: seg.srcOut,
    }));
    const dismissedRanges = dismissedRemovals(cleanupCutlist, edits.doc.cleanup).map((seg) => ({
      srcIn: seg.srcIn,
      srcOut: seg.srcOut,
      dismissed: true,
    }));
    const carvedRanges = [...keptRanges, ...dismissedRanges];
    const inCarvedRange = (src: number) => carvedRanges.some((r) => src >= r.srcIn && src <= r.srcOut);
    // The two sets the take passes cut: on an old clock no split is in
    // both, and neither holds a graphic landing (D2: a split cuts once).
    // With no old clock (an unrendered workdir) nothing can be resolved or
    // called carved, so the take pass keeps today's rule — every `at`, the
    // graphic landings re-cut on their own joints as a no-op — and the
    // post-carve set is the src-only splits alone (R7-6).
    const takePassSplits =
      oldClockMap === null
        ? edits.doc.splits
        : edits.doc.splits.filter(
            (s) =>
              s.at !== undefined && !graphicLanded.has(s.id) && (s.src === undefined || !inCarvedRange(s.src)),
          );
    const postCarveSplits = edits.doc.splits.filter(
      (s) =>
        s.src !== undefined &&
        !graphicLanded.has(s.id) &&
        (s.at === undefined || (oldClockMap !== null && inCarvedRange(s.src))),
    );
    const filled = fillPlainCues(visibleCues, {
      outputDurationSec: renderProps.outputDurationSec,
      // Produce's own list when it wrote one (take-framing-identity P0), so
      // the editor's take ids are the render's once a range is kept.
      clipStarts: editorTakeClipStarts(renderProps),
    });
    // User splits (R16 §61) — after the fill so TAKES split like scenes did
    // above. Graphic-pass landings are excluded from this set outright
    // (split-positions-by-source D2), so a split cuts here only if it did
    // not cut a graphic above. Before the final pass so edits on the
    // `id@<split id>` halves land (the suffix is the split's minted id, §137).
    // The extra dropHiddenCues below catches halves of a TAKE
    // the user deleted, whose id did not exist until the fill just ran.
    // Produce's pass 2, on the old clock (split-positions-by-source D3):
    // `takePassSplits` — not landed on a graphic, not in a carved range — at
    // `toOutput(src)`, where produce cuts them. Cutting them at `at`, as this
    // did, showed a split where the render made none whenever the two
    // anchors disagreed. Its inert reports are not surfaced: produce prints
    // the same line for the same split on every run. Src-only and
    // carved-range splits apply in `finishOnClock`'s pass below.
    const splitted = splitCues(
      filled,
      oldClockMap !== null
        ? resolveSplitPoints(takePassSplits, oldClockMap).points
        : atSplitPoints(takePassSplits),
    );
    // `oldClockDoc` again — same clock as pass 1 (a split does not move time).
    const { cues: mergedCues } = applyOverrides(splitted, oldClockDoc);
    const { cues: shownTakes } = dropHiddenCues(mergedCues, edits.doc);
    // Take looks from SOURCE time (take-looks-by-source L2, B8), on the last
    // render's clock — the clock these cues are on — after the hidden drop
    // and before the stage previews, so a mid-drag preview shows over the
    // look. Only for a migrated doc: a legacy one keeps its id-keyed look
    // fields exactly as the pass above merged them (N1). With no old-clock
    // map (an unrendered workdir) nothing can be placed, so the takes show
    // without looks; a migrated doc always has a prior render, because
    // produce migrated it while writing one (N4). Produce runs this pass at
    // the same step (produce.ts, after `applyOverrides(split`).
    const cues =
      edits.doc.takeLooks !== undefined && oldClockMap !== null
        ? applyTakeLooks(shownTakes, edits.doc.takeLooks, oldClockMap)
        : shownTakes;
    // The framing preview applies LAST, onto the fully-merged cue, so what
    // the Player shows mid-gesture is exactly what committing would store.
    //
    // Run TWICE (field report 2026-09-18): here, and again at the end of
    // `finishOnClock` once the carve has minted the `take-kept-*` blocks. A
    // carved block does not exist in this list, so the preview patch matched
    // NOTHING for it — and the zoom slider is a CONTROLLED input reading
    // `cue.video.scale` back out of these cues, so mid-drag it snapped to 1×
    // and its pointerup committed that 1 over the user's framing. (The
    // number fields kept working, which is what made it look like "framing
    // is broken on a kept take" rather than "the slider is dead".) Idempotent
    // by construction — same id, same patch — so the second pass costs the
    // ordinary path nothing.
    //
    // `map` is the clock `list` is on: a look-mode preview names its piece
    // by source extent (take-looks-by-source R4-S1, R7-1), resolved here on
    // each pass's own clock — `withVideoPreview` owns the rule.
    const withStagePreviews = (list: readonly SceneCue[], map: TimeMap | null): SceneCue[] => {
      let out = withVideoPreview(list, videoPreview, map);
      if (graphicPreview) {
        out = out.map((c) =>
          c.id === graphicPreview.sceneId ? { ...c, graphicRect: graphicPreview.rect } : c,
        );
      }
      return out;
    };
    const previewed = withStagePreviews(cues, oldClockMap);
    const effectiveCaptionTheme =
      edits.doc.captionTheme ?? renderProps.baseCaptionTheme ?? renderProps.captionTheme;
    const base: PlayerProductionProps = {
      ...renderProps,
      sceneCues: previewed,
      // POST-window lines (post-timing until 2026-08-26, post-hide until
      // 2026-08-18): a caption-only word hide, timing nudge or window
      // placement previews instantly, unlike the cuts this memo refuses to
      // apply (the DECIDE note above) — all reshape nothing but the caption
      // stream itself, no EDL, no re-cut, so the browser can show exactly
      // what produce will render.
      captionLines: appliedCaptionWindows.lines,
      theme: resolveTheme(baseTheme, edits.doc),
      captionTheme: effectiveCaptionTheme,
      // Recomposed, never inherited from the spread above: the baked
      // `captionsHidden` has the LAST-saved doc merged in (add-only — an
      // un-toggle would have nothing to take it back), so the CURRENT doc
      // is OR-ed with the flag-only part instead. Same OR as produce's
      // `resolveCaptionsHidden`, with `captionsHiddenByFlag` standing in
      // for the flag (see RawRenderProps).
      captionsHidden:
        renderProps.captionsHiddenByFlag === true || edits.doc.captionsHidden === true,
      // The CURRENT doc only (no flag layer): the switch flips the preview
      // the moment it is clicked, and the next Render bakes the same value.
      graphicsHidden: edits.doc.graphicsHidden === true,
      // Recomposed like captionsHidden above, never inherited from the
      // spread: the baked spec is the LAST render's grade, and the doc's
      // three-way key (absent/false/object) has its own say now —
      // `liveGradeSpec` (colorPanel.ts) owns the mapping, including why a
      // .cube selection previews as NO grade rather than a fake one.
      colorGrade: liveGradeSpec(edits.doc.colorGrade, renderProps.colorGrade),
      videoFileName: `/media/${renderProps.videoFileName}`,
      // NO sfx track inside the Player (field report 2026-09-18). The editor
      // has its own sound preview — `useSfxPreview`, off the LANE, so it
      // honours a mute or a drag this session and the "♪ sfx on" toggle —
      // and the composition's `SfxTrack` was a second, worse copy of it:
      // its `soundFile` is a workdir-relative `sfx/<id>.mp3` that resolves to
      // `/sfx/…` in the browser and 404s, and every cue the playhead passed
      // held one of the Player's FIVE shared audio tags. The sixth cue threw
      // "Tried to simultaneously mount 6 <Html5Audio /> tags", the error
      // boundary replaced the stage with a warning triangle, and the preview
      // stayed dead — earlier takes included — until a reload. Dropping the
      // key here is what the editor wants anyway; the RENDER still mixes the
      // track (and now bounds each cue's Sequence, scenes' SfxTrack).
      sfxCues: undefined,

      // The `--cover-in-video` overlay, re-pointed at the server's `/media/`
      // mount exactly like the video above: produce stages the image into the
      // WORKDIR as well as the render's public dir precisely so this URL
      // resolves (see the staging block in produce.ts), and `staticFile()`
      // leaves an already-rooted path alone (ProductionComposition's rule).
      // Kept a conditional spread rather than an unconditional rewrite so a
      // props file with no overlay — the default — stays byte-for-byte the
      // object the Player got before this feature existed.
      //
      // No existence probe, because the state it would guard against cannot
      // arise: the prop and the staged copy are written by the SAME produce
      // block into the SAME directory `render-props.json` itself lives in, so
      // a workdir that has the key has the file. Only a hand-deleted image
      // breaks it, and then Remotion's `<Img>` reports a load failure rather
      // than silently drawing nothing — which is the honest reading of a
      // workdir someone edited underneath the editor, and costs the RENDER
      // nothing (it re-stages from the current cover on every run).
      ...(renderProps.coverInVideo
        ? {
            coverInVideo: {
              ...renderProps.coverInVideo,
              fileName: `/media/${renderProps.coverInVideo.fileName}`,
            },
          }
        : {}),
    };
    // Cut review step 4, LAST — a final transform over the fully-merged
    // props, so every layer above (overrides, splits, fill, captions,
    // previews) keeps reasoning on the old clock it was written against and
    // only the finished result moves. `liveRecut === null` returns `base` as
    // built — identical in content to what this memo produced before step 4
    // existed, the regression anchor. When a veto is live, every output-timed
    // field remaps old-output → source → new-output (`retimeForPreview`'s
    // doc comment owns the field list and the punch/zoom reasoning), so the
    // player genuinely plays the revived material.
    // Cut-review rework (2026-08-26): the shared tail for both branches —
    // carve kept/dismissed removals into first-class `take-kept-*` blocks
    // (`carveKeptTakes`) and apply `postCarveSplits` (`resolveSplitPoints`:
    // src-only splits, minted by ⌘B inside revived material, and the splits
    // whose `src` is in a carved range — split-positions-by-source D3,
    // R7-6), on whichever clock the branch is on: the live map under a veto,
    // the spans-backed map once a veto is BAKED into the render
    // (livePreviewMap answers null then, but the doc's kept/dismissed ranges
    // and src splits are still live edits to show). Nothing to do → the
    // props pass through untouched, the regression anchor both branches held
    // before this existed.
    const finishOnClock = (
      props: PlayerProductionProps,
      priorReports: string[],
      clockMap: TimeMap | null,
    ): { props: PlayerProductionProps; reports: string[]; transcript?: LiveCaptionTrack } => {
      const ranges = carvedRanges;
      // The caption rebuild's OWN trigger (cut-review rework phase 2), wider
      // than the carve's: any clock change invalidates the retimed lines, and
      // a LIVE user cut (`liveRecut !== null` with no veto and no split)
      // changes the clock while adding neither a range nor a split point —
      // its removed material survives in `props.captionLines` only as words
      // `remapPoint` clamped to zero width at the seam. Rebuilding from the
      // transcript on this clock is the honest rendering of both directions
      // (revived material gains its words, cut material loses them).
      // `liveRecut === null` + no ranges is the no-live-edit path, which must
      // stay byte-identical: no rebuild, and the early return below is the
      // one this function has always taken.
      const rebuildCaptions = transcriptDoc !== null && (ranges.length > 0 || liveRecut !== null);
      if (clockMap === null || (ranges.length === 0 && postCarveSplits.length === 0 && !rebuildCaptions)) {
        // The ordinary session lands here too (no veto, no live-only split),
        // so list items resolve on this exit as well as the main one (§4) —
        // G2 before any veto. No marked root, or no clock or word list, hands
        // back the SAME `props`: this exit's byte-identical promise above.
        // No hidden drop here, unlike the main path: with no post-carve
        // split nothing below has minted a half since the old-clock drop
        // (r8 m6).
        const items = previewItemTimings(props, edits.doc, itemRoots, sfxPlan.words, clockMap);
        return {
          props: items.props,
          reports: items.notes.length > 0 ? [...priorReports, ...items.notes] : priorReports,
        };
      }
      const carved = carveKeptTakes(props.sceneCues ?? [], ranges, clockMap);
      const resolved = resolveSplitPoints(postCarveSplits, clockMap);
      const splitted2 = splitCues(carved.cues, resolved.points);
      // One more override pass so framing edits on `take-kept-*` (and on
      // src-split halves) preview live — idempotent on already-merged cues,
      // the memo's own documented property.
      // Src pins resolved on THIS clock (`clockMap`), which is the clock
      // `splitted2` is on: the live map under a veto, the spans map
      // otherwise. A cue the passes above already pinned is skipped by
      // `applyOverrides` itself (R16 §68's already-pinned guard), so this is
      // the pass that catches exactly the pins with no old-clock image —
      // one dropped inside revived material, or onto a `take-kept-*` block
      // that did not exist until `carveKeptTakes` ran a moment ago. These
      // reports DO surface: this clock is the one the user is watching.
      const pinned = resolveSrcTimingPins(edits.doc, clockMap);
      const { cues: overridden } = applyOverrides(splitted2, pinned.doc);
      // The look pass again, on THIS clock (take-looks-by-source L2, B8):
      // the carve just minted `take-kept-*` blocks and src-only halves the
      // old-clock pass never saw, and under a live cut a piece's footage is
      // this clock's, not the last render's. SET semantics, so the framing a
      // carve copied from its host does not survive (S14). Before the item
      // times and the stage previews, as on the old-clock path; legacy docs
      // skip it (N1).
      const merged =
        edits.doc.takeLooks !== undefined
          ? applyTakeLooks(overridden, edits.doc.takeLooks, clockMap)
          : overridden;
      // Item times AFTER that pass (§4), so a src timing pin that resolves
      // only on this clock has applied and a half's own swap has happened —
      // produce resolves after its second pass for the same reason — and
      // before the stage previews, which only ever patch framing.
      const items = previewItemTimings({ sceneCues: merged }, edits.doc, itemRoots, sfxPlan.words, clockMap);
      // A deleted half of a split this pass cut drops HERE, as produce's
      // final `dropHiddenCues` drops it — after the item times, in produce's
      // order (split-positions-by-source R7-6, R8-5): the half did not exist
      // when the old-clock drop ran, so without this a hidden carved-range
      // half showed in the preview and not in the render.
      const { cues: shownFinal } = dropHiddenCues(items.props.sceneCues, edits.doc);
      // The stage preview, re-applied on the cues the Inspector actually
      // reads — see `withStagePreviews` for the slider that died without it.
      const finalCues = withStagePreviews(shownFinal, clockMap);
      // Captions over the REVIVED material (field report 2026-08-26): the
      // retimed captionLines only cover words the LAST RENDER kept — the
      // revived stretch's words exist nowhere in render-props. Rebuild the
      // whole track from the transcript on this clock with produce's own
      // builder + packing matrix (one implementation, two callers), then
      // re-run the caption edit layers — their keys are source-anchored
      // (§137), so every retype/hide/nudge lands on the rebuilt lines too.
      // No transcript on disk → the retimed lines stand (captions over the
      // revived stretch stay absent, said by the endpoint's own leniency).
      // Phase 2: the chain's INTERMEDIATE stops leave with it — the Transcript
      // panel is fed three of them (`rebuildCaptionTrack`'s doc comment owns
      // the why), and the panel is the surface that could not see revived
      // words at all.
      let captionLines = props.captionLines;
      let transcript: LiveCaptionTrack | undefined;
      // `transcriptDoc !== null` is `rebuildCaptions`' own first term, repeated
      // for the narrowing TS cannot carry through a boolean.
      if (rebuildCaptions && transcriptDoc !== null) {
        transcript = rebuildCaptionTrack(transcriptDoc, clockMap, edits.doc, {
          breakpoints: finalCues
            .filter((c) => c.kind !== "plain")
            .flatMap((c) => [c.startSec, c.endSec]),
          landscape:
            (renderProps.settings?.width ?? 1080) > (renderProps.settings?.height ?? 1920),
          choreography: renderProps.captionChoreography,
        });
        captionLines = transcript.lines;
      }
      return {
        props: { ...props, sceneCues: finalCues, captionLines },
        reports: [...priorReports, ...carved.reports, ...resolved.reports, ...pinned.reports, ...items.notes],
        transcript,
      };
    };
    const added = {
      addedSkipped: [...addedPreview.skipped, ...covered.skipped],
      previewBase: baseCues,
      oldClock: oldClockMap,
      cueClock: liveRecut ? liveRecut.newMap : oldClockMap,
    };
    if (!liveRecut) return { ...finishOnClock(base, [], oldClockMap), ...added };
    const { fields, reports } = retimeForPreview(base, liveRecut.oldMap, liveRecut.newMap);
    return { ...finishOnClock({ ...base, ...fields }, reports, liveRecut.newMap), ...added };
  }, [renderProps, edits.doc, videoPreview, graphicPreview, appliedCaptionWindows, liveRecut, cleanupCutlist, transcriptDoc, sfxPlan.words, scriptProject]);
  const live = liveRetimed === null ? null : liveRetimed.props;
  // ONE boolean for the two surfaces that must agree about which clock the
  // Transcript panel speaks (cut-review rework phase 2): the panel wiring
  // below and the `cutWords` write in the DeleteWordsModal. Two independently
  // re-derived predicates here is how a delete would resolve `src` on a clock
  // the plan's window was never measured in — off by exactly the revived (or
  // cut) seconds, silently, since nothing downstream can tell.
  const liveTranscript = liveRetimed?.transcript;
  // The Inspector's "not shown" list (editor-added-graphics §7): what produce
  // reported plus what the preview just skipped, filtered to the doc so a
  // Remove takes its row away before any run rewrites render-props — and a
  // reported row whose graphic the preview now shows leaves too (the author
  // fixed it live; the live preview wins, fix-wave ruling 5).
  const addedSkipped = useMemo(
    () =>
      addedSkippedRows(
        edits.doc.addedScenes ?? [],
        renderProps?.addedSceneIssues ?? [],
        liveRetimed?.addedSkipped ?? [],
        (liveRetimed?.props.sceneCues ?? []).map((c) => c.id),
      ),
    [edits.doc.addedScenes, renderProps, liveRetimed],
  );

  /**
   * The transcript bar's Graphic… (editor-added-graphics §5,
   * graphic-editor-modal §5): the overlap verdict against what the author
   * sees, taken once at the press, and the graphic editor opened over it.
   *
   * The cues are `live.sceneCues` — overrides, hides and pins applied, the
   * list on screen — and the window is measured on THEIR clock (`cueClock`).
   * The panel's word times are on the lines' clock, which is the old one
   * unless the track was rebuilt live, so the no-clock fallback maps them
   * with the panel's own seek mapping (the `toPlayerSec` it is handed below).
   *
   * "After the next Render" when either input `previewBaseCues` needs is
   * missing — the clock or the repaired word list — since then the add is
   * stored but no block can appear yet.
   *
   * `baseIds` is the base the live memo reconciles (`baseSceneCues`, or the
   * old `sceneCues` fallback) plus the ids the run reported in
   * `addedSceneIssues` (`addBaseIds`): an id a past run baked in or reported
   * must never be minted again, or the add would preview that old cue or
   * inherit that old reason (§1, fix-wave I3).
   */
  const requestAddGraphic = useCallback(
    (words: AddGraphicWord[], done: (added: boolean) => void): void => {
      const check = addGraphicCheck({
        words,
        cues: liveRetimed?.props.sceneCues ?? [],
        clock: liveRetimed?.cueClock ?? null,
        toPlayerSec: liveRetimed?.transcript ? identitySec : clock.toLive,
        deferred: (liveRetimed?.oldClock ?? null) === null || sfxPlan.words === null,
      });
      // The stage stops while the modal is open: its preview plays the
      // block on its own Player, with sound, and two voices at once is noise.
      playerRef.current?.pause();
      setGraphicModal({ mode: "add", words, check, baseIds: addBaseIds(renderProps), done });
    },
    [liveRetimed, clock, sfxPlan.words, renderProps],
  );

  /** The Inspector's "Edit text & timing…" (§5): the ROOT opens, so a split
   * half edits the graphic both halves draw. Focus goes back to the button
   * that opened it when the modal closes. */
  const openGraphicEditor = useCallback((sceneId: string) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Paused, as for an add: the preview carries the sound now.
    playerRef.current?.pause();
    setGraphicModal({ mode: "edit", rootId: sceneKeyRoot(sceneId), opener });
  }, []);
  // An edit's inputs, derived from the live memo (`editModalInput`), so the
  // modal opens on what the stage draws. Memoized: the modal's rows and
  // preview re-derive from these, and App re-renders for unrelated state.
  const graphicEditInput = useMemo(
    () =>
      graphicModal?.mode === "edit" && liveRetimed !== null
        ? editModalInput({
            rootId: graphicModal.rootId,
            cues: liveRetimed.props.sceneCues ?? [],
            base: liveRetimed.previewBase,
            doc: edits.doc,
            words: sfxPlan.words,
            pinMap: liveRetimed.oldClock,
            liveMap: liveRetimed.cueClock,
          })
        : null,
    [graphicModal, liveRetimed, edits.doc, sfxPlan.words],
  );
  // A modal with nothing to show closes itself (`graphicModalStale`): no
  // live memo, or an edit whose root is gone or has no form. An add tells
  // the panel (`done(false)`), so its hold on the selection is released and
  // nothing pops up later when the memo arrives.
  useEffect(() => {
    if (graphicModal === null) return;
    if (!graphicModalStale(graphicModal.mode, liveRetimed !== null, graphicEditInput !== null)) return;
    setGraphicModal(null);
    if (graphicModal.mode === "add") graphicModal.done(false);
  }, [graphicModal, liveRetimed, graphicEditInput]);
  /** The Inspector's "Edit text & timing…" shows only when the ROOT it opens
   * is one the modal can edit — a half swapped to a card over a terminal
   * root is not (`editModalInput`, the very test the open makes). */
  const canEditGraphic = useCallback(
    (sceneId: string): boolean =>
      liveRetimed !== null &&
      editModalInput({
        rootId: sceneKeyRoot(sceneId),
        cues: liveRetimed.props.sceneCues ?? [],
        base: liveRetimed.previewBase,
        doc: edits.doc,
        words: null,
        pinMap: null,
        liveMap: null,
      }) !== null,
    [liveRetimed, edits.doc],
  );

  // BELOW the live memo since phase 2, not above with the caption layers it
  // mostly reads: the REBUILT track's timing layer reports here too, and a
  // `useMemo` factory runs during render, so reading `liveRetimed` from above
  // its own declaration is a TDZ crash, not a stale value.
  const droppedEditLines = useMemo(
    // All three caption layers' reports through the one dismissible banner —
    // a range rewrite or hide that could not land is the same silent-revert
    // failure §137 removed for retypes, each with its own phrasing because
    // the fix gesture differs (retype / re-select and Edit / re-select and
    // hide).
    () => {
      const lines = [
        ...droppedEditNotices(appliedCaptions.dropped),
        ...droppedRangeNotices(appliedCaptionRanges.dropped),
        ...droppedHideNotices(appliedCaptionHides.dropped),
        ...droppedLineTimingNotices(appliedCaptionTiming.dropped),
        // The window layer's reports, same channel and phrasing as the
        // nudges — the rebuilt track already merges its window drops into
        // `dropped` below, so this only adds the fallback chain's own.
        ...droppedLineTimingNotices(appliedCaptionWindows.dropped),
      ];
      // The rebuilt track's own dropped nudges (cut-review rework phase 2).
      // A live clock re-PACKS the caption lines, so a stored nudge's key can
      // stop being any line's first word even though its word is still on
      // screen — the notice then says "no longer exists", which is true of
      // the CAPTION the nudge addressed if not of the word. Dropping it with
      // a report beats dropping it silently (§137's rule), and re-anchoring
      // a nudge across a re-pack is a design question nobody has answered.
      // Appended, never merged: the old-clock chain above still feeds the
      // Player's fallback lines, and only the entries it did NOT already
      // print are added, so a nudge lost on both tracks is said once.
      for (const line of droppedLineTimingNotices(liveRetimed?.transcript?.dropped ?? [])) {
        if (!lines.includes(line)) lines.push(line);
      }
      return lines;
    },
    [
      appliedCaptions,
      appliedCaptionRanges,
      appliedCaptionHides,
      appliedCaptionTiming,
      appliedCaptionWindows,
      liveRetimed,
    ],
  );
  // The SFX lane's data (Phase 4), BELOW the live memo for the same reason
  // `droppedEditLines` is: it reads `liveRecut`, and a memo factory runs
  // during render, so reading it from above its declaration is a TDZ crash.
  //
  // The clock is the one the RULER draws — `liveRecut.newMap` while a veto or
  // a live cut is in play, the render-props spans otherwise — because a marker
  // is placed against the timeline the user is looking at. Malformed spans
  // degrade to no map (the `identityToSource` guard's never-throw rule), which
  // yields no anchors and an empty lane rather than a wall of markers at zero.
  //
  // ONE memo for the clock, shared with the overlay lane below: a chip and a
  // diamond on the same word must sit at the same instant.
  const rulerMap = useMemo<TimeMap | null>(() => {
    const map: TimeMap | null = liveRecut?.newMap ?? null;
    if (map !== null) return map;
    try {
      const spans = renderProps?.spans ?? [];
      return spans.length > 0 ? mapFromKeptSpans(spans) : null;
    } catch {
      return null;
    }
  }, [liveRecut, renderProps]);
  // "Is this source second played" on the clock `clock.toSourceSec` inverts
  // (the live map under a veto, the spans' without one: `rulerMap`'s two
  // arms are exactly `previewClockMappers`'), so a pin a drag or a speed
  // resize writes is rounded onto the kept side and resolves (`pinTiming`).
  const pinKeptSrc = useMemo(
    () => (rulerMap === null ? undefined : (src: number): boolean => rulerMap.toOutput(src) !== null),
    [rulerMap],
  );
  const sfxWords = useMemo<SfxWordAnchor[]>(() => {
    const words = sfxPlan.words;
    if (words === null || words.length === 0) return [];
    return sfxWordAnchors(words, rulerMap);
  }, [sfxPlan, rulerMap]);
  /**
   * Scene id → its LIVE start second, for the scene-anchored markers
   * (2026-08-29).
   *
   * `live.sceneCues` is the list the player is actually drawing — this
   * session's moves, trims, splits and deletes already merged by the live
   * memo — so a diamond follows its graphic AS the user drags it, not after
   * the next produce. Produce builds the same map from ITS final cue list
   * with the same function (`sceneStartSeconds`); two derivations of "where
   * does scene-3 start" is how the preview and the render would disagree.
   */
  const sfxSceneStarts = useMemo(
    () => sceneStartSeconds(live?.sceneCues ?? []),
    [live],
  );
  const sfxMarkers = useMemo(
    // `sfx: null` (no plan) yields no markers AND no lane — the Timeline prop
    // is null in that case, which is a different fact from an empty array
    // (see its prop doc).
    () => sfxLaneMarkers(sfxPlan.sfx, edits.doc.sfx, sfxWords, sfxSceneStarts),
    [sfxPlan.sfx, edits.doc.sfx, sfxWords, sfxSceneStarts],
  );
  // The selected marker, resolved off the SAME list the lane draws: a key
  // whose placement a re-plan (or a delete) removed simply resolves to null
  // and the panel falls back — no stale marker can be edited into a doc entry
  // nothing draws.
  const selectedSfx = useMemo(
    () => sfxMarkers.find((m) => m.key === sfxSelection) ?? null,
    [sfxMarkers, sfxSelection],
  );
  // The overlay lane (overlay-library spec §Editor), on the ruler's clock.
  // `/api/overlays/plan`'s words are the SAME repaired space as the sfx ones,
  // fetched separately because the sfx route answers `words: null` for a
  // production with no sfx plan, and overlays need none.
  const overlayWords = useMemo<SfxWordAnchor[]>(
    () => (overlayPlan.words === null ? [] : sfxWordAnchors(overlayPlan.words, rulerMap)),
    [overlayPlan.words, rulerMap],
  );
  const overlayMarkers = useMemo(
    () =>
      overlayPlan.words === null
        ? []
        : overlayLaneMarkers(overlayPlan.overlays, edits.doc.overlays, overlayPlan.words, rulerMap),
    [overlayPlan, edits.doc.overlays, rulerMap],
  );
  // The logo finder's chips (logo-finder spec §Editor), on the same clock.
  // Lane-only by construction: nothing below feeds them into `playerProps`,
  // so an unpicked suggestion renders nothing and preview matches render.
  const logoChips = useMemo(
    () =>
      overlayPlan.words === null
        ? []
        : suggestionChips(overlayPlan.overlays?.suggestions ?? [], edits.doc.overlays, overlayPlan.words, rulerMap),
    [overlayPlan, edits.doc.overlays, rulerMap],
  );
  // Off the drawn list (`selectedOverlay`'s rule): a chip no longer drawn has no popover.
  const openLogoChip = useMemo(
    () => (logoPopover === null ? null : (logoChips.find((c) => c.id === logoPopover.id) ?? null)),
    [logoChips, logoPopover],
  );
  // A chip that vanished some other way (a cut with no later mention) drops
  // the popover state too, so an undo that brings the chip back does not
  // spring its popover open again unasked.
  useEffect(() => {
    if (logoPopover !== null && openLogoChip === null) setLogoPopover(null);
  }, [logoPopover, openLogoChip]);
  // Resolved off the SAME list the lane draws (`selectedSfx`'s rule): a chip
  // the resolver dropped, or a delete spliced, resolves to null.
  const selectedOverlay = useMemo(
    () => overlayMarkers.find((m) => m.id === overlaySelection) ?? null,
    [overlayMarkers, overlaySelection],
  );
  // The live preview: cues for the Player's OverlayTrack, pops for the lane's
  // sound preview — rebuilt on every doc change, so a drag, look switch or
  // delete previews before any render exists.
  const overlayLive = useMemo(
    () =>
      overlayPlan.words === null
        ? { cues: [], sounds: [] }
        : overlayPreview(overlayPlan.overlays, edits.doc.overlays, overlayPlan.words, rulerMap, sfxLibrary),
    [overlayPlan, edits.doc.overlays, rulerMap, sfxLibrary],
  );
  // ALWAYS recomposed, never inherited from `live`: render-props' baked
  // `overlayCues` are the last render's, with `library/…` paths relative to
  // the render's public dir that 404 under the editor — the `sfxCues: undefined`
  // reasoning, except here the editor has a working replacement. Absent when
  // empty so a project with no overlays hands the Player the props it got
  // before this feature existed.
  const overlayCuesLive = useMemo(() => {
    const p = overlayRectPreview;
    return p ? overlayLive.cues.map((c) => (c.id === p.id ? { ...c, rect: p.rect } : c)) : overlayLive.cues;
  }, [overlayLive, overlayRectPreview]);
  // The overlays produce will drop for want of room beside the captions
  // (final review I3), measured with the composition's own geometry, so the
  // preview hides the same logos and silences the same pops the render will.
  const overlayNoRoom = useMemo(() => {
    if (live === null || overlayCuesLive.length === 0) return new Set<string>();
    const frame = { width: live.settings.width, height: live.settings.height };
    const geometry = overlayGeometryFor({
      captionLines: live.captionLines,
      sceneCues: live.sceneCues,
      sourceTextRegions: live.sourceTextRegions ?? [],
      captionsHidden: live.captionsHidden,
      frame,
      captionTheme: live.captionTheme,
      face: live.face,
      watermark: live.watermark === true,
    });
    return overlaysWithoutRoom(overlayCuesLive, geometry, frame, live.settings.fps);
  }, [live, overlayCuesLive]);
  const overlaySoundsLive = useMemo(
    () =>
      overlayNoRoom.size === 0
        ? overlayLive.sounds
        : overlayLive.sounds.filter((s) => ![...overlayNoRoom].some((id) => s.key === overlaySoundKey(id))),
    [overlayLive, overlayNoRoom],
  );
  const playerProps = useMemo<PlayerProductionProps | null>(() => {
    if (live === null) return null;
    const { overlayCues: _baked, ...baked } = live;
    // Clip cues' `src` re-pointed at `/media/`, the `videoFileName` rewrite's
    // reason — here, on the Player's props alone, so the Inspector and the
    // timeline (which read `live`) keep the stored path (`withMediaClipSrc`).
    const sceneCues = withMediaClipSrc(baked.sceneCues);
    const rest = sceneCues === baked.sceneCues ? baked : { ...baked, sceneCues };
    const overlayCues = overlayCuesLive.filter((c) => !overlayNoRoom.has(c.id));
    if (overlayCues.length === 0) return rest;
    return { ...rest, overlayCues };
  }, [live, overlayCuesLive, overlayNoRoom]);
  // The explainer look's faces for the Player, from the workdir over
  // `/media/` (bundledFonts.ts has why the composition's own load cannot
  // reach them here). Off the LIVE theme, so it follows what the stage draws.
  useBundledFonts(live?.theme ?? {});
  /**
   * A lane click on an object (a sound diamond, an overlay chip) selects it
   * AND parks the playhead on it (overlay-transform field request): an
   * overlay selected while the playhead is elsewhere is not on the stage,
   * so there is nothing to see or drag. Scenes keep select-only — their
   * block click is the long-standing "select, don't seek" rule (field report
   * 2026-08-07), and the ruler stays the seek surface for them.
   */
  const seekToSec = useCallback(
    (sec: number) => {
      const player = playerRef.current;
      const fps = live?.settings.fps;
      if (!player || !fps) return;
      player.seekTo(Math.max(0, Math.round(sec * fps)));
    },
    [live?.settings.fps],
  );
  const selectSfxAndSeek = useCallback(
    (key: string | null) => {
      selectSfx(key);
      const m = key === null ? undefined : sfxMarkers?.find((x) => x.key === key);
      if (m) seekToSec(m.atSec);
    },
    [selectSfx, sfxMarkers, seekToSec],
  );
  const selectOverlayAndSeek = useCallback(
    (id: string | null) => {
      selectOverlay(id);
      const m = id === null ? undefined : overlayMarkers.find((x) => x.id === id);
      if (m) seekToSec(overlaySeekSec(m));
    },
    [selectOverlay, overlayMarkers, seekToSec],
  );
  /** A press on a library overlay's picture: select it and grab it. */
  const onOverlayPress = useCallback(
    (id: string, x: number, y: number) => {
      selectOverlay(id);
      overlayImageBoxRef.current?.beginMove(id, x, y);
    },
    [selectOverlay],
  );
  const commitOverlayRect = useCallback(
    (id: string, rect: OverlayRect) => edits.patchOverlay(id, { rect }),
    [edits],
  );
  /** "Add logo/image here…" at an OUTPUT second (the lane, or a transcript
   * word mapped onto the player clock): snapped to a kept word through the
   * lane's own anchors, then the tray opens in add mode. No kept word at all
   * (nothing to anchor to) opens nothing. */
  const addOverlayAt = useCallback(
    (sec: number) => {
      const word = nearestSfxWord(overlayWords, sec);
      if (word !== null) openOverlayTray({ mode: "add", word });
    },
    [overlayWords, openOverlayTray],
  );
  /** A tray pick, staged by the server: placed at the word (add) or swapped
   * into the placement (swap) — both one reducer commit, so ⌘Z takes it back. */
  const onOverlayStaged = useCallback(
    (entry: OverlayEntrySnapshot) => {
      if (overlayTray === null) return;
      // `fromSuggestion` rides along from a chip's "Paste my own", so the
      // pasted logo hides its chip as a "Use this" pick does (plan ruling).
      if (overlayTray.mode === "add") edits.addOverlay(entry, overlayTray.word, "user", overlayTray.fromSuggestion);
      else edits.swapOverlay(overlayTray.id, entry);
      setOverlayTray(null);
    },
    [overlayTray, edits],
  );
  const closeOverlayTray = useCallback(() => setOverlayTray(null), []);
  const openLogoSuggestion = useCallback(
    (id: string, anchor: { left: number; top: number }) => setLogoPopover({ id, ...anchor }),
    [],
  );
  const closeLogoPopover = useCallback(() => setLogoPopover(null), []);
  /**
   * "Find library matches" (spec §Editor): the server matches the library
   * against THIS page's layer — unsaved edits included, so a just-removed
   * match is not re-added — and returns placements the reducer stores in one
   * undo step. Resolves to the sentence the lane header shows; a refusal
   * resolves too (as the server's own words), because it is a report, not a
   * crash. JSON content-type or the server answers 415 (ruling R14).
   */
  const findOverlayMatches = useCallback(async (): Promise<string> => {
    try {
      const res = await fetch("/api/overlays/match", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ overlays: edits.doc.overlays }),
      });
      const body = (await res.json().catch(() => null)) as
        | {
            error?: string;
            placements: OverlayPlacement[];
            entries: OverlayEntrySnapshot[];
            skipped: number;
            dropped: { entryId: string; word: number; reason: string }[];
          }
        | null;
      if (!res.ok || body === null) return `could not match: ${body?.error ?? `request failed (${res.status})`}`;
      edits.addOverlayMatches(body.placements, body.entries);
      return matchSummary(body);
    } catch (e) {
      return `could not match: ${e instanceof Error ? e.message : String(e)}`;
    }
  }, [edits]);
  // The dismissal is aimed at ONE list, not at the notice forever: a later,
  // DIFFERENT drop raises it again. Held as the dismissed list itself rather
  // than a boolean for exactly that (§137 Task 6 review, Important 4 — a
  // `duplicate-anchor` entry cannot be cleared by retyping, so a
  // non-dismissible banner can strand a user permanently).
  const dropNoticeSignature = droppedEditLines.join("\n");
  const showDropNotice = droppedEditLines.length > 0 && dropNoticeSignature !== dismissedDrops;
  // Durable alongside the banner, same reasoning as the migration losses: the
  // banner can be dismissed, the log cannot. Keyed on the signature so it says
  // each distinct set once rather than on every render.
  useEffect(() => {
    if (droppedEditLines.length === 0) return;
    for (const line of droppedEditLines) console.warn(`ossclip §137: ${line}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropNoticeSignature]);

  // Feed the live cue list to the edit layer so `save()` can stamp each scene
  // override with its cue's anchor (handoff-edit-anchoring). THIS list, not
  // the raw base cues, because it includes split halves — the `id@<split id>`
  // cues are what the user's edits address — and it is exactly what the user
  // is looking at, which is the identity a stamp must record (never the disk's
  // possibly-newer plan; stampSceneAnchors' doc comment has the why).
  const liveCues = live?.sceneCues;
  useEffect(() => {
    if (liveCues) edits.syncCues(liveCues);
    // `liveCues` is a fresh array whenever `edits.doc` changes, so this still
    // re-runs per edit — harmless, `syncCues` only writes a stable ref. What
    // depending on the cues alone (not the fresh-every-render `edits` object)
    // prevents is re-running on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCues]);

  // A retime report means a stored moment fell inside a NEWLY re-cut region
  // and was snapped to the nearest kept edge, or a scene cue collapsed to
  // nothing and was dropped — `remapPoint`'s "nothing moves without saying
  // so" rule, honoured here in the console the way the §137 drop log is. Two
  // shapes reach it since the cut-review rework: a retracted veto against
  // already-vetoed render props (the original), and a LIVE user cut removing
  // material that stored moments sat in (`cuts[].src` — expect one report
  // per word when a long take is cut; noisy, not wrong). Keyed on the joined
  // signature so each distinct set is said once, not on every render.
  const retimeReportSignature = (liveRetimed?.reports ?? []).join("\n");
  useEffect(() => {
    if (!liveRetimed || liveRetimed.reports.length === 0) return;
    for (const line of liveRetimed.reports) console.warn(`ossclip cut preview: ${line}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retimeReportSignature]);

  // Playhead continuity across a clock change (cut review step 4): the
  // player's current frame is an OLD-clock output time the moment a veto
  // toggles — past a revived pause it names a different source instant, and
  // it can even exceed the new duration when a veto is retracted. Mapping it
  // through the same old → source → new path the props took keeps the user's
  // position on the SAME MATERIAL instead of jumping wildly — the difference
  // between "preview" and "glitch". The ref pairs the map with the
  // renderProps it belongs to: a project switch or a render-complete reload
  // is a NEW timeline, not a re-cut of the old one, and must not seek.
  const playheadClockRef = useRef<{ props: RawRenderProps; map: TimeMap } | null>(null);
  useEffect(() => {
    if (!renderProps) {
      playheadClockRef.current = null;
      return;
    }
    const nextMap = liveRecut ? liveRecut.newMap : mapFromKeptSpans(renderProps.spans ?? []);
    const prev = playheadClockRef.current;
    playheadClockRef.current = { props: renderProps, map: nextMap };
    if (!prev || prev.props !== renderProps) return;
    // The same float-tolerant "did it actually change" as `livePreviewMap`'s
    // identity gate — a re-derived but equal map must not seek the player.
    if (mapsClose(prev.map, nextMap, 1e-6)) return;
    const player = playerRef.current;
    if (!player) return;
    const fps = renderProps.settings.fps;
    const src = prev.map.toSource(player.getCurrentFrame() / fps);
    // A playhead inside a re-cut region snaps to the nearest kept edge —
    // `toOutputClamped`'s documented role, the same fallback `remapPoint`
    // gives the props themselves.
    const out = nextMap.toOutput(src) ?? nextMap.toOutputClamped(src);
    player.seekTo(Math.round(out * fps));
  }, [liveRecut, renderProps]);

  const onSave = (): void => {
    // Finding 1, PLAN 2026-08-04 fix wave final review (scoped re-review
    // fixed a regression here — see `onSaveEffect`'s own doc comment,
    // save.ts, for the full reasoning): this is the thin I/O wrapper both
    // the Save button and ⌘S (Overlay.tsx) go through. `onBlocked` is a
    // dismissible notice, NEVER `setError` — that path is FATAL (the
    // full-screen view below).
    onSaveEffect({
      dirty: edits.dirty,
      renderRunning: render?.running === true,
      save: edits.save,
      onBlocked: () => setSaveBlockedNotice(true),
      onSaveError: (message) => setError(message),
    });
  };

  // Render (R11 Task 4.4): save first when dirty — a render of unsaved edits
  // is the trap worth designing out — then POST and poll. On success the new
  // renderProps swap in while the CURRENT override doc, undo history and
  // selection are all KEPT (no edits.load — the server's doc is exactly what
  // was just saved). On failure the log panel stays up with the tail.
  const onRender = useCallback(
    async (customOut?: string, replan?: boolean): Promise<void> => {
      try {
        if (edits.dirty) await edits.save();
        const res = await fetch("/api/render", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // `replan` asks the server for a FRESH LLM plan; without it the
          // render pins the plan on screen, so a re-render reproduces what
          // was reviewed instead of renumbering scenes and orphaning edits
          // (renderReplayArgs, 2026-08-29).
          body: JSON.stringify({
            ...(customOut ? { out: customOut } : {}),
            ...(replan === true ? { replan: true } : {}),
          }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `render failed to start: ${res.status}`);
        }
        setRender({ running: true, lines: [], startedAt: Date.now() });
        // A NEW run opens its own log (§147). The collapse above this in
        // loadProduction is applied BY THE APP to a restored terminal run, and
        // without this it silently governed the next run too: click Render and
        // you got a spinner with no output, collapsed on behalf of a finished
        // run you had already dismissed. Collapse is per-run state, exactly as
        // the restore path's own comment argues — a fresh run is a fresh
        // context, and the chevron is still there to fold it away again.
        setLogsOpen(true);
        setRenderRefusedNotice(null);
        beginRenderPoll();
      } catch (err) {
        // Non-fatal by design (2026-08-18): the 400 the render endpoint
        // returns for an out inside the folder input used to route through
        // `setError` — the FATAL full-screen view — turning a refusal that
        // exists to PROTECT the project into a dead editor. The notice's own
        // doc comment (by its useState above) has the banner-vs-modal call.
        setRenderRefusedNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [edits, beginRenderPoll],
  );

  // Deleted scenes, at their override-applied timing — the Timeline draws
  // them as restorable ghosts (PLAN Task C5), and selecting one resolves to
  // this list so the Inspector can offer Restore even though the live cues
  // no longer contain it.
  const ghostCues = useMemo<SceneCue[]>(() => {
    if (!renderProps || !liveRetimed) return [];
    // The live memo's base, added graphics reconciled (editor-added-graphics
    // §4), never the raw `baseSceneCues`: an added graphic no run has baked
    // yet exists only there, so a hidden half of it found no cue to ghost and
    // its take showed no Restore — ⌘Z was the only way back. Same list the
    // preview merges onto, so a ghost and the block it restores agree.
    const baseCues = liveRetimed.previewBase;
    // Finding 2, PLAN 2026-08-04 fix wave final review: `ghostCues`'s own
    // doc comment (ghosts.ts) has the full reasoning — this used to filter
    // for `hidden` on the PRE-split cues, so a hidden `id@<split id>` half (a
    // sanctioned gesture since Task 1) never matched anything and had no
    // ghost, no Restore, no way back but hand-editing overrides.json.
    // `clock.toLive` (step 4 follow-up): the base cues are old-clock times,
    // and the Timeline draws these bands on the live (possibly re-cut)
    // timeline — unmapped, every ghost past a revived pause sat the revived
    // seconds off its true window.
    // `liveRetimed.oldClock`, the clock the base cues are on, so the ghosts
    // are cut by the graphic pass's points and an inert split cuts none
    // (split-positions-by-source R8-2) — App's `clock` mapper is a
    // different object (r8 m1, m21).
    return computeGhostCues(baseCues, edits.doc, clock.toLive, liveRetimed.oldClock);
  }, [renderProps, liveRetimed, edits.doc, clock]);

  // Look mode (take-looks-by-source L3 marker): a migrated doc. Every
  // extent behaviour below is gated on it (R6-4); a legacy doc keeps id
  // matching everywhere (R4-S11).
  const lookMode = edits.doc.takeLooks !== undefined;
  // The clock the live cues are on — the one a piece's source ranges are
  // read on, for selection, writes and previews alike (L4 "Clock", S5).
  const cueClock = liveRetimed?.cueClock ?? null;

  const selectedCue = useMemo(
    () =>
      selection
        ? // A look-mode take selection names its piece by source extent:
          // carved lead and tail share an id, so an id match would hand the
          // Inspector the lead's values while the tail is selected (R4-B1).
          // Null when nothing plays that footage — never the lead silently.
          lookMode && selection.pieceExtent !== undefined
          ? selectedPiece(live?.sceneCues ?? [], selection, cueClock)
          : live?.sceneCues.find((c) => c.id === selection.sceneId) ??
            ghostCues.find((c) => c.id === selection.sceneId) ??
            null
        : null,
    [live, selection, ghostCues, lookMode, cueClock],
  );

  // Revalidation (take-looks-by-source R6-1, R7-1): whenever the live cues
  // or their clock move — a reload, a render, a live cut, keep, undo, ⌘B —
  // re-point a look-mode selection at the piece playing its footage (id and
  // hull, so the header, the writes and the previews follow it), or clear
  // it when no piece does. Functional, so it never reads a stale selection;
  // `revalidateSelection` hands the same object back when nothing moved.
  // Skipped while there are no live cues (a project loading): clearing then
  // would drop a selection the next memo could resolve. `liveCues` is the
  // save-stamp effect's own handle on the same list.
  useEffect(() => {
    if (!lookMode || liveCues === undefined) return;
    setSelection((prev) => (prev === null ? prev : revalidateSelection(prev, liveCues, cueClock)));
  }, [liveCues, cueClock, lookMode]);

  // A deleted scene is no longer selectable (field report 2026-08-31): its
  // window belongs to the take `fillPlainCues` minted, and edits keyed to
  // the DELETED id land nowhere the player reads — the Inspector's sliders
  // moved and nothing changed on stage. So a selection resolving to a hidden
  // scene remaps to the live cue covering its window (the take), where the
  // same controls actually work; Restore rides that take's panel. Runs for a
  // fresh delete (selection was on the scene when the modal committed) and
  // for a stale selection restored from any earlier state.
  useEffect(() => {
    if (!selection || !live) return;
    if (edits.doc.scenes[selection.sceneId]?.hidden !== true) return;
    const ghost = ghostCues.find((c) => c.id === selection.sceneId);
    const mid = ghost ? (ghost.startSec + ghost.endSec) / 2 : null;
    const covering =
      mid !== null
        ? live.sceneCues.find((c) => c.startSec <= mid && mid < c.endSec)
        : undefined;
    // In look mode the covering take is selected by its footage (R4-S2), so
    // a tail covering the deleted scene is not resolved back to its lead.
    setSelection(
      covering
        ? lookMode
          ? pieceSelection(covering, cueClock)
          : { sceneId: covering.id, elementId: null }
        : null,
    );
  }, [selection, live, edits.doc.scenes, ghostCues, lookMode, cueClock]);

  // A refused write (take-looks-by-source R4-S4, R6-5) shows in the
  // clock-refused notice, once per refusal: `seq` tells a new refusal from
  // a re-render of the old one, even when the message repeats.
  const shownRefusalSeq = useRef(0);
  useEffect(() => {
    const message = unseenRefusal(edits.lastRefusal, shownRefusalSeq.current);
    if (message === null) return;
    shownRefusalSeq.current = edits.lastRefusal!.seq;
    setClockRefusedNotice(message);
  }, [edits.lastRefusal]);

  // Every `load` drops the stage previews (take-looks-by-source R4-S3): a
  // preview names a piece of the doc it was made on, and a scrub left
  // showing over a reloaded doc would preview a look nothing will commit.
  useEffect(() => {
    setVideoPreview(null);
    setGraphicPreview(null);
  }, [edits.loadCount]);

  // "Apply to all" in look mode (R4-S5, R6-6): one source-range list per
  // plain cue on screen, on the clock those cues are on. None without a
  // clock — the Inspector then applies the graphic part only and says so.
  const allTakeRanges = useMemo(
    () =>
      lookMode && live && cueClock !== null
        ? live.sceneCues.filter((c) => c.kind === "plain").map((c) => pieceRanges(c, cueClock))
        : [],
    [lookMode, live, cueClock],
  );

  // The words the selected cue is on screen FOR — "tracking transcript" as a
  // checkable fact rather than a claim (PLAN Task 6). Captions are the words
  // in output time, so the cue's window selects exactly its anchor text.
  const anchorText = useMemo(() => {
    if (!selectedCue || !live) return undefined;
    const words = live.captionLines
      .filter((l) => l.start < selectedCue.endSec && l.end > selectedCue.startSec)
      .flatMap((l) => l.words)
      .filter((w) => w.start < selectedCue.endSec && w.end > selectedCue.startSec)
      .map((w) => w.text);
    if (words.length === 0) return undefined;
    const joined = words.join(" ");
    return joined.length > 90 ? `${joined.slice(0, 90)}…` : joined;
  }, [selectedCue, live]);

  if (error) {
    return (
      <div style={shell}>
        <div style={{ padding: 24, color: "#FF5C5C", fontFamily: "ui-monospace, monospace" }}>
          Couldn't load the production: {error}
        </div>
      </div>
    );
  }

  if (!live) {
    // No production yet. Either a bare `ossclip edit` waiting on a project
    // choice (the picker is the page — nothing behind it to dismiss to), or
    // the ordinary load in flight.
    return (
      <div style={shell}>
        {showPicker ? (
          <ProjectPicker
            recent={recentProjects}
            required
            onOpen={openProject}
            onClose={() => {}}
          />
        ) : (
          <div style={{ padding: 24, color: "#9A9AA3" }}>Loading production…</div>
        )}
      </div>
    );
  }

  const aspect = live.settings.width / live.settings.height;
  // Fit to the available box, aspect-preserving, then magnified by the view
  // zoom. The floor keeps the preview usable while the window is being
  // dragged around; before the first measurement the old constant stands in.
  const fitW = stageAvail
    ? Math.max(220, Math.min(stageAvail.w, stageAvail.h * aspect))
    : 380;
  const playerW = Math.round(fitW * viewZoom);

  // ONE toggle, rendered inside whichever status row is up (2026-08-18): it
  // used to live inside the `render.running` row only, so a finished run's
  // log — the state that most needs re-reading — had no way open. The three
  // rows are mutually exclusive, so the testid stays unique for the e2e.
  const renderLogsToggle = (
    <button
      data-testid="render-logs-toggle"
      style={{ ...ghostButton, padding: "2px 8px" }}
      onClick={() => setLogsOpen((v) => !v)}
      title={logsOpen ? "Collapse the log" : "Expand the log"}
    >
      {logsOpen ? "▾ logs" : "▸ logs"}
    </button>
  );

  // The graphic editor (graphic-editor-modal §5), wired to the live memo:
  // its words and clock are the stage's (`sfxPlan.words`, `cueClock`), its
  // preview a second Player playing the one cue (G5), and its commit one
  // reducer step — `addScene` with its `scenes` patch, or `patchProps` with
  // the Save's timing, pins and cleared keys — or nothing at all when Save
  // has nothing to say (§6).
  let graphicEditor: React.ReactNode = null;
  if (graphicModal !== null && liveRetimed !== null) {
    const liveMap = liveRetimed.cueClock;
    const fps = live.settings.fps;
    const previewBase = playerProps ?? live;
    const renderPreview = (args: { cue: SceneCue; playerRef: React.RefObject<PlayerRef> }): React.ReactNode => (
      <GraphicPreviewPlayer cue={args.cue} base={previewBase} playerRef={args.playerRef} />
    );
    if (graphicModal.mode === "add") {
      const { check, words, baseIds, done } = graphicModal;
      const close = (added: boolean): void => {
        setGraphicModal(null);
        done(added);
      };
      graphicEditor = (
        <GraphicEditorModal
          key="add"
          mode="add"
          words={sfxPlan.words}
          liveMap={liveMap}
          // The selection's source span, the span the entry will store (§5):
          // the modal, the timeline and produce time items in one window.
          window={check.span}
          fps={fps}
          prevGraphicEndSec={previousGraphicEndSec(live.sceneCues, check.at.startSec, null)}
          renderPreview={renderPreview}
          selectionText={words.map((w) => w.text).join(" ")}
          selectionWordCount={words.length}
          check={check}
          previewFor={(component, props) =>
            addPreviewCue({
              component,
              props,
              span: check.span,
              words: sfxPlan.words,
              map: liveMap,
              landscape: live.settings.width > live.settings.height,
              scriptProject,
            })
          }
          onAdd={(component, save) => {
            const id = edits.addScene({
              component,
              props: save.props,
              ...check.span,
              baseIds,
              scenePatch: {
                ...(save.itemPins !== undefined ? { itemPins: save.itemPins } : {}),
                ...(save.timing !== undefined ? { timing: save.timing } : {}),
              },
            });
            // The new block is selected at once (the reducer holds no
            // selection); when it cannot preview yet the Inspector shows its
            // no-selection view until it can.
            selectScene({ sceneId: id, elementId: null });
            close(true);
          }}
          onClose={() => close(false)}
        />
      );
    } else if (graphicEditInput !== null) {
      const { rootId, opener } = graphicModal;
      const close = (): void => {
        setGraphicModal(null);
        opener?.focus({ preventScroll: true });
      };
      graphicEditor = (
        <GraphicEditorModal
          key={`edit-${rootId}`}
          mode="edit"
          sceneId={rootId}
          component={graphicEditInput.component}
          props={graphicEditInput.props}
          itemPins={graphicEditInput.itemPins}
          timing={graphicEditInput.timing}
          ownReveal={graphicEditInput.ownReveal}
          liveCue={graphicEditInput.liveCue}
          words={sfxPlan.words}
          liveMap={liveMap}
          window={graphicEditInput.window}
          fps={fps}
          prevGraphicEndSec={previousGraphicEndSec(live.sceneCues, graphicEditInput.liveCue.startSec, rootId)}
          renderPreview={renderPreview}
          onSave={(save) => {
            edits.patchProps(rootId, save.props, {
              clearKeys: save.clearKeys,
              ...(save.itemPins !== undefined ? { itemPins: save.itemPins } : {}),
              ...(save.timing !== undefined ? { timing: save.timing } : {}),
            });
            close();
          }}
          onClose={close}
        />
      );
    }
  }

  return (
    <div style={shell}>
      <div style={topBar}>
        <span style={wordmark}>ossclip</span>
        {workdirPath ? (
          // Which project is open — the answer to "wait, which video is
          // this?" once switching exists. Last two segments, because the
          // default workdir is always literally named `.ossclip`.
          <span data-testid="workdir-label" style={workdirLabel} title={workdirPath}>
            {workdirPath.split("/").filter(Boolean).slice(-2).join("/")}
          </span>
        ) : null}
        <div style={{ display: "flex", gap: 8 }}>
          {/* The file menu, sized to what it holds (R17 §83): one action.
              Opens/switches the project without restarting the server. */}
          <button
            data-testid="open-button"
            style={ghostButton}
            onClick={() => setShowPicker(true)}
            title={
              workdirPath
                ? `Open another project — currently ${workdirPath}`
                : "Open another project"
            }
          >
            Open
          </button>
          {/* Undo/redo as icons (R17 §80) — the pair every editor's toolbar
              has, ⌘Z / ⌘⇧Z on the keyboard. */}
          <button
            data-testid="undo-button"
            style={ghostButton}
            onClick={() => edits.undo()}
            disabled={!edits.canUndo}
            title="Undo (⌘Z)"
            aria-label="Undo"
          >
            <UndoIcon />
          </button>
          <button
            data-testid="redo-button"
            style={ghostButton}
            onClick={() => edits.redo()}
            disabled={!edits.canRedo}
            title="Redo (⌘⇧Z)"
            aria-label="Redo"
          >
            <RedoIcon />
          </button>
          <button
            data-testid="transcript-toggle"
            style={{ ...ghostButton, ...(showTranscript ? { borderColor: "#5b8cff" } : {}) }}
            onClick={() => setShowTranscript((v) => !v)}
            title="Find and retype caption words across the whole transcript"
          >
            Transcript
          </button>
          <button
            data-testid="cover-button"
            style={{ ...ghostButton, ...(showCover ? { borderColor: "#5b8cff" } : {}) }}
            onClick={() => setShowCover(true)}
            title="Retype the cover headline or re-cut its frame — seconds, no re-render"
          >
            Cover
          </button>
          {/* Cut review step 3 — the Cover button precedent: its own top-bar
              button, not a menu item, because reviewing the cut is a
              first-class pass over every produce run. */}
          <button
            data-testid="cleanup-button"
            style={{ ...ghostButton, ...(showCleanup ? { borderColor: "#5b8cff" } : {}) }}
            onClick={() => setShowCleanup(true)}
            title="Review what produce removed — keep whole categories; the preview plays your choices immediately"
          >
            Cleanup
          </button>
          {storyboardButton.kind !== "hidden" ? (
            <button
              data-testid="storyboard-open"
              style={{
                ...ghostButton,
                ...(showStoryboard ? { borderColor: "#5b8cff" } : {}),
                ...(storyboardButton.kind === "error" ? { borderColor: "#FF5C5C", color: "#FF5C5C" } : {}),
              }}
              onClick={() => setShowStoryboard(true)}
              title={
                storyboardButton.kind === "error"
                  ? `storyboard.json could not be read: ${storyboardButton.message}`
                  : storyboardJob.job !== null
                    ? storyboardBusyTitle(storyboardJob.job)
                    : "The planned shots: drop, reword, move or add them, or plan again"
              }
            >
              {storyboardJob.job !== null ? (
                // The job outlives the panel (§169): the button says so.
                <>
                  <style>{"@keyframes ossclip-spin { to { transform: rotate(360deg) } }"}</style>
                  <span
                    data-testid="storyboard-open-busy"
                    style={{ ...spinner, display: "inline-block", verticalAlign: "-1px", marginRight: 6 }}
                    aria-hidden
                  />
                </>
              ) : null}
              Storyboard
            </button>
          ) : null}
          {/* One menu for the --youtube extras (2026-08-17): the thumbnail
              and the SEO pack are two panels over one feature, and two
              top-bar buttons were the bar's first scaling failure. */}
          <div style={{ position: "relative" }}>
            <button
              data-testid="youtube-menu"
              style={{
                ...ghostButton,
                ...(showYoutubeMenu || showThumbnail || showYoutubeSeo
                  ? { borderColor: "#5b8cff" }
                  : {}),
              }}
              onClick={() => setShowYoutubeMenu((v) => !v)}
              title="AI thumbnail and SEO metadata for the YouTube upload"
              aria-haspopup="menu"
              aria-expanded={showYoutubeMenu}
            >
              YouTube ▾
            </button>
            {showYoutubeMenu ? (
              <>
                {/* Click-away closer UNDER the menu — the RenderModal
                    backdrop idea without the dimming, since this is a menu,
                    not a dialog. */}
                <div style={menuBackdrop} onMouseDown={() => setShowYoutubeMenu(false)} />
                <div style={menuPopover} role="menu">
                  <button
                    data-testid="youtube-menu-thumbnail"
                    style={menuItem}
                    role="menuitem"
                    onClick={() => {
                      setShowYoutubeMenu(false);
                      setShowThumbnail(true);
                    }}
                  >
                    Thumbnail
                  </button>
                  <button
                    data-testid="youtube-menu-seo"
                    style={menuItem}
                    role="menuitem"
                    onClick={() => {
                      setShowYoutubeMenu(false);
                      setShowYoutubeSeo(true);
                    }}
                  >
                    SEO metadata
                  </button>
                </div>
              </>
            ) : null}
          </div>
          <button
            data-testid="publish-button"
            style={{ ...ghostButton, ...(showPublish ? { borderColor: "#5b8cff" } : {}) }}
            onClick={() => setShowPublish(true)}
            title="Push the finished render to your social accounts via your Postiz instance"
          >
            Publish
          </button>
          <button
            style={{ ...ghostButton, ...(edits.dirty ? primaryButton : {}) }}
            onClick={onSave}
            // Finding 1, PLAN 2026-08-04 fix wave final review: belt-and-
            // braces alongside `onSave`'s own guard (save.ts) — a render in
            // flight means produce already wrote its src-resolved
            // overrides.json for THIS render, and a Save now would PUT the
            // stale pre-render doc back over it.
            disabled={!edits.dirty || render?.running === true}
            title={
              render?.running === true
                ? "Can't save while a render is running"
                : undefined
            }
          >
            Save
          </button>
          <div style={{ display: "inline-flex", alignItems: "center" }}>
            <button
              data-testid="render-button"
              style={{
                ...ghostButton,
                borderTopRightRadius: 0,
                borderBottomRightRadius: 0,
                borderRight: "none",
              }}
              onClick={() => void onRender()}
              disabled={!canRender || render?.running === true}
              title={
                canRender
                  ? // R12: say what this actually does — it REPLAYS the last
                    // completed produce (command.json), so pipeline-level flags
                    // (source fit, cleanup, provider) come from that run; your
                    // saved edits are re-applied on top.
                    "Saves if needed, then replays the last completed produce command — " +
                    "pipeline flags come from that run; your saved edits apply on top"
                  : "No command.json in this workdir — run `ossclip produce` once in a " +
                    "terminal; it records the invocation and Render replays it"
              }
            >
              {render?.running ? "Rendering…" : "Render"}
            </button>
            <button
              data-testid="render-destination-button"
              style={{
                ...ghostButton,
                borderTopLeftRadius: 0,
                borderBottomLeftRadius: 0,
                padding: "7px 8px",
              }}
              onClick={() => setShowRenderModal(true)}
              disabled={!canRender || render?.running === true}
              title="Choose export file destination (Browse…)"
            >
              ▾
            </button>
          </div>
        </div>
        <span
          style={{ ...statusText, color: edits.dirty ? "#FFE14D" : "#5FBF77" }}
          {...(edits.dirty ? { "data-testid": "dirty" } : {})}
        >
          {edits.dirty ? "● Unsaved changes" : "✓ Saved"}
        </span>
        <button
          data-testid="shortcuts-button"
          style={{ ...ghostButton, padding: "7px 10px" }}
          onClick={() => setShowShortcuts((v) => !v)}
          title="Keyboard shortcuts (?)"
        >
          ?
        </button>
      </div>
      {showShortcuts ? <ShortcutsModal onClose={() => setShowShortcuts(false)} /> : null}
      {showThumbnail ? <ThumbnailPanel onClose={() => setShowThumbnail(false)} /> : null}
      {showCleanup ? (
        <CleanupPanel
          cutlist={cleanupCutlist}
          edits={edits}
          onClose={() => setShowCleanup(false)}
        />
      ) : null}
      {showYoutubeSeo ? <YoutubePanel onClose={() => setShowYoutubeSeo(false)} /> : null}
      {showPublish ? <PublishPanel onClose={() => setShowPublish(false)} /> : null}
      {showStoryboard ? (
        <StoryboardPanel
          // Approve is refused while the doc is unsaved (Review Focus 4), and
          // a sync run the server starts is followed by the render poll, so
          // the clip scene produce writes is reloaded when it ends (§169).
          dirty={edits.dirty}
          onReplayStarted={beginRenderPoll}
          onJobStarted={storyboardJob.watch}
          words={transcriptDoc?.words ?? null}
          // The ruler's clock, the one the player plays: a cut made in the
          // editor shows in the table before any render (§168).
          map={rulerMap}
          selection={transcriptSelection}
          onClearSelection={() => setTranscriptSelection(null)}
          onSeek={seekToSec}
          onClose={() => setShowStoryboard(false)}
        />
      ) : null}
      {showCover ? (
        <CoverPanel
          onClose={() => setShowCover(false)}
          // A GETTER, read on click: App does not re-render per frame, so a
          // number prop would freeze at whatever the playhead was when the
          // panel opened. Mapped through `clock.fromLive` — the REVERSE
          // direction of every other surface's mapping, deliberately: the
          // server extracts the `--from final` frame from the FINISHED
          // RENDERED mp4 (cover.ts seeks `timeSec` into it), and that file's
          // timeline is the OLD clock — the last render's own output time —
          // while a live veto puts the player on the new one. Unmapped, the
          // grabbed frame sat exactly the revived seconds early; a playhead
          // INSIDE revived material has no frame in that mp4 at all and
          // clamps to the nearest kept edge (`fromLive`'s doc). `--from
          // source` instead seeks the ORIGINAL take in SOURCE seconds; the
          // panel has always sent last-render output seconds for that case
          // too (its prop doc), and `fromLive` preserves exactly that value —
          // the pre-existing source-case semantics are unchanged. Identity
          // when no veto is live, so the seconds go through untouched — see
          // CoverPanel's prop doc.
          //
          // The clamp rides back as `snapped` rather than staying private to
          // this call: inside revived material `fromLive` returns the seam,
          // and a cover silently cut from the seam frame is §156's "same wrong
          // frame every time" one clock further in. `hasOldClockPreimage` is
          // `fromLive`'s own guard, asked on the SAME live instant `t` — hence
          // computing `t` once — so the verdict describes the very number
          // being handed over. The panel says it; nothing refuses.
          playheadSec={() => {
            const t = (playerRef.current?.getCurrentFrame() ?? 0) / live.settings.fps;
            return { sec: clock.fromLive(t), snapped: !clock.hasOldClockPreimage(t) };
          }}
        />
      ) : null}
      {showRenderModal ? (
        <RenderModal
          defaultOutPath={defaultOutPath}
          onCancel={() => setShowRenderModal(false)}
          onConfirm={(customOut, replan) => {
            setShowRenderModal(false);
            void onRender(customOut, replan);
          }}
        />
      ) : null}
      {overlayTray !== null ? (
        <OverlayTray request={overlayTray} onStaged={onOverlayStaged} onClose={closeOverlayTray} />
      ) : null}
      {logoPopover !== null && openLogoChip !== null ? (
        <LogoSuggestionPopover
          // Keyed by chip, so opening another starts from ITS name and first candidate.
          key={openLogoChip.id}
          chip={openLogoChip}
          anchor={logoPopover}
          // Each answer closes the popover explicitly: the chip-lookup close
          // alone would re-open it on the ⌘Z that brings the chip back.
          onPicked={(entry) => {
            edits.addOverlay(entry, openLogoChip.word, "user", openLogoChip.id);
            setLogoPopover(null);
          }}
          onSkip={() => {
            edits.skipSuggestion(openLogoChip.id);
            setLogoPopover(null);
          }}
          onPasteOwn={(name) => {
            setLogoPopover(null);
            openOverlayTray({ mode: "add", word: openLogoChip.word, name, fromSuggestion: openLogoChip.id });
          }}
          onClose={closeLogoPopover}
        />
      ) : null}
      {graphicEditor}
      {deletePlan ? (
        <DeleteSceneModal
          plan={deletePlan}
          onCancel={() => setDeletePlan(null)}
          onConfirm={(target) => {
            // Both arms are ordinary reducer commits, so ⌘Z takes either
            // back — the modal adds friction, not a second edit mechanism.
            if (target === "graphic") {
              // The Inspector button's routing (`graphicDeleteFor`): an added
              // graphic's root is removed, a half is hidden (§6).
              const del = graphicDeleteFor(deletePlan.sceneId);
              if (del.kind === "removeAdded") {
                edits.removeAddedScene(del.id);
                // Removed, not ghosted — the hidden-scene remap never fires
                // for it, so a selection on the block (or a half of it) would
                // be left naming nothing (§6).
                if (selection !== null && sceneKeyRoot(selection.sceneId) === del.id) selectScene(null);
              } else edits.hideScene(del.sceneId);
            } else {
              // The plan's window came off a retimed cue — the LIVE clock —
              // but a `cuts[]` entry's `startSec`/`endSec` speak the LAST
              // RENDER's output seconds (the `OverrideDocSchema.cuts`
              // contract), so it converts here, at the write boundary,
              // exactly as the Inspector's own "Delete this chunk" does
              // (same helpers in the same order, so neither the verdict nor
              // the src anchor can drift between the two).
              // Identity when no veto is live — the values pass untouched.
              const range = cutRangeToOldClock(clock, deletePlan.startSec, deletePlan.endSec);
              if (clock.toSourceSec !== null) {
                // Dual-write (cut-review rework) — Inspector's button owns
                // the full argument: `src` is authoritative and live-applied,
                // the old-clock pair is the historical record (clamped when
                // the window has no old-clock extent, which is exactly the
                // delete-inside-revived-material case this unblocks).
                const toSource = clock.toSourceSec;
                const src = {
                  startSec: Math.round(toSource(deletePlan.startSec) * 1000) / 1000,
                  endSec: Math.round(toSource(deletePlan.endSec) * 1000) / 1000,
                };
                const record =
                  range.kind === "degenerate"
                    ? {
                        startSec: clock.fromLive(deletePlan.startSec),
                        endSec: clock.fromLive(deletePlan.endSec),
                      }
                    : { startSec: range.startSec, endSec: range.endSec };
                edits.cutChunk(record.startSec, record.endSec, src);
              } else if (range.kind === "degenerate") {
                setClockRefusedNotice(
                  "Can't cut this window: it isn't in the last render yet — render once (or re-remove the pause) to cut it.",
                );
              } else {
                // The no-mapper fallback, pre-rework verbatim: a window that
                // merely shrinks at a revived edge proceeds and says so — the
                // console, the retime reports' own channel (this gesture has
                // no quieter one today).
                if (range.kind === "shrunk") console.warn(`ossclip cut preview: ${range.report}`);
                edits.cutChunk(range.startSec, range.endSec);
              }
            }
            setDeletePlan(null);
          }}
        />
      ) : null}
      {deleteWordsPlan ? (
        <DeleteWordsModal
          plan={deleteWordsPlan}
          onCancel={() => setDeleteWordsPlan(null)}
          onConfirm={(target) => {
            // Ordinary reducer commits both ways, so ⌘Z takes either back —
            // the DeleteSceneModal rule: friction, not a second edit
            // mechanism. `cutWords` is ONE commit for hide + cut, so the
            // whole gesture is one undo step.
            if (target === "caption") edits.hideCaptionWords(deleteWordsPlan.words);
            else {
              // WHICH CLOCK the plan's window speaks decides both halves of
              // this write, and the answer is `liveTranscript` — the exact
              // value that chose the panel's streams a few hundred lines
              // below, shared so the two cannot disagree.
              //
              // Rebuilt streams (phase 2): the words are on the PLAYER's
              // clock, so `toSourceSec` resolves the anchor and the
              // historical `cuts[].startSec/endSec` record has to be mapped
              // BACK with `fromLive` — clamping inside revived material,
              // which is fine: `src` is authoritative the moment it exists
              // (OverrideDocSchema.cuts), the pair is the record.
              //
              // Old-clock streams: `oldToSourceSec`, NOT `toSourceSec` — the
              // live clock would resolve a source instant exactly the revived
              // seconds off — and the record passes through UNCHANGED,
              // already being old-clock (which is why this writer never
              // needed `cutRangeToOldClock`).
              //
              // Null mapper (no spans, no live map) → today's bare,
              // marked-only write, either way.
              const toSource = liveTranscript ? clock.toSourceSec : clock.oldToSourceSec;
              const round = (sec: number): number => Math.round(sec * 1000) / 1000;
              const src =
                toSource === null
                  ? undefined
                  : {
                      startSec: round(toSource(deleteWordsPlan.startSec)),
                      endSec: round(toSource(deleteWordsPlan.endSec)),
                    };
              const record = liveTranscript
                ? {
                    startSec: round(clock.fromLive(deleteWordsPlan.startSec)),
                    endSec: round(clock.fromLive(deleteWordsPlan.endSec)),
                  }
                : { startSec: deleteWordsPlan.startSec, endSec: deleteWordsPlan.endSec };
              edits.cutWords(deleteWordsPlan.words, record.startSec, record.endSec, src);
            }
            setDeleteWordsPlan(null);
          }}
        />
      ) : null}
      {showPicker ? (
        <ProjectPicker
          recent={recentProjects}
          required={false}
          onOpen={openProject}
          onClose={() => setShowPicker(false)}
        />
      ) : null}
      {render ? (
        <div
          data-testid="render-log"
          style={{
            ...renderLog,
            borderColor: render.failed !== undefined ? "#FF5C5C" : "#2A2A33",
          }}
        >
          {render.failed !== undefined ? (
            <div
              style={{
                color: render.cancelled ? "#9A9AA3" : "#FF5C5C",
                marginBottom: 4,
              }}
              data-testid={render.cancelled ? "render-cancelled" : "render-failed"}
            >
              {render.cancelled ? "render cancelled" : `render failed (exit ${render.failed})`}
              <button
                style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
                onClick={() => setRender(null)}
              >
                Dismiss
              </button>
              <span style={{ marginLeft: 6 }}>{renderLogsToggle}</span>
            </div>
          ) : null}
          {render.succeeded ? (
            // The success row (2026-08-18): the run's log — provider, cost,
            // anything §137 dropped — stays readable until dismissed instead
            // of vanishing the instant the render lands. Elapsed only when
            // this page WATCHED the run end (`finishedAt`); a reload-resumed
            // success has no honest end stamp and shows none.
            <div data-testid="render-succeeded" style={renderStatusRow}>
              <span style={{ color: "#5FBF77" }}>
                ✓ done
                {render.startedAt != null && render.finishedAt !== undefined
                  ? ` · ${formatElapsed(render.startedAt, render.finishedAt)}`
                  : ""}
              </span>
              <button
                data-testid="render-open-folder"
                style={{ ...ghostButton, padding: "2px 8px" }}
                onClick={() => void fetch("/api/reveal-output", { method: "POST" }).catch(() => {})}
                title="Reveal the rendered file in your file manager"
              >
                Open folder
              </button>
              <button
                style={{ ...ghostButton, padding: "2px 8px" }}
                onClick={() => setRender(null)}
              >
                Dismiss
              </button>
              {renderLogsToggle}
            </div>
          ) : null}
          {render.running ? (
            // Liveness that doesn't depend on new log lines arriving (R13):
            // the render's 10% steps can be minutes apart, and a panel that
            // only moves when they land reads as stuck. The spinner animates
            // regardless; elapsed ticks with the 1s poll; the bar appears
            // once the render phase starts printing percentages.
            <div data-testid="render-status" style={renderStatusRow}>
              <style>{"@keyframes ossclip-spin { to { transform: rotate(360deg) } }"}</style>
              <span style={spinner} aria-hidden />
              <span style={{ color: "#EDEDF2" }}>
                rendering
                {render.startedAt != null
                  ? ` · ${formatElapsed(render.startedAt, Date.now())}`
                  : ""}
                {renderProgress(render.lines) !== null
                  ? ` · ${renderProgress(render.lines)}%`
                  : ""}
              </span>
              {renderProgress(render.lines) !== null ? (
                <div style={progressOuter}>
                  <div
                    data-testid="render-progress-bar"
                    style={{ ...progressInner, width: `${renderProgress(render.lines)}%` }}
                  />
                </div>
              ) : null}
              {/* The way out (R16 §60): kill the replayed child. The poll
                  sees the exit and the panel reports "cancelled", not a
                  dressed-up failure. */}
              <button
                data-testid="render-cancel"
                style={{ ...ghostButton, padding: "2px 8px" }}
                onClick={() => void fetch("/api/render/cancel", { method: "POST" })}
              >
                Cancel
              </button>
              {renderLogsToggle}
            </div>
          ) : null}
          {logsOpen ? (
            <>
              {/* Provider + token/cost lines pinned above the tail (R13):
                  they print early and would scroll away long before anyone
                  wonders what this run cost. Only lines the run actually
                  printed — a cached replay has no cost to report. */}
              {pinnedInfoLines(render.lines).map((l) => (
                <div key={l} data-testid="render-pinned" style={{ color: "#C9C9D4" }}>
                  {l}
                </div>
              ))}
              <LogTail lines={render.lines} />
            </>
          ) : null}
        </div>
      ) : null}
      {dirtyDiscardedNotice ? (
        // Finding 2's honest-copy requirement (PLAN 2026-08-04 Task 4c fix
        // wave): this only ever shows when the reload above actually threw
        // something away, so it says exactly that rather than being a
        // routine "we refreshed" banner nobody needs to read.
        <div data-testid="reanchor-notice" style={reanchorNotice}>
          Render re-anchored your saved cuts and splits — edits made while it
          ran were dropped, not merged, to avoid overwriting that anchor.
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => setDirtyDiscardedNotice(false)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {(migrationLossLines.length > 0 || renderCaptionLoss.length > 0) &&
      [...migrationLossLines, ...renderCaptionLoss].join("\n") !== dismissedMigration ? (
        // §137: caption edits this project's older, position-keyed
        // overrides.json could not be matched to a word in the current cut,
        // and (final review, Important 4) any retype that did not come back
        // from a completed render. DISMISSIBLE, like the two notices around
        // it, because both report one-time events — nothing the user does
        // here re-runs the load migration or the render.
        <div data-testid="caption-migration-notice" style={reanchorNotice}>
          {/* Index keys: two edits can produce the SAME sentence (the same
              word retyped at two moments), and a duplicated React key would
              drop one of the lines the user is being told about. */}
          {[...migrationLossLines, ...renderCaptionLoss].map((l, i) => (
            <div key={i}>{l}</div>
          ))}
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => {
              // Signature-persisted like the drop notice below (field report
              // 2026-08-31): the load migration re-runs on every refresh, so
              // clearing the arrays alone brought the banner straight back.
              setDismissedMigration([...migrationLossLines, ...renderCaptionLoss].join("\n"));
              setCaptionMigrationLoss([]);
              setRenderCaptionLoss([]);
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {showDropNotice ? (
        // §137, the field case: `applyCaptionEdits`' drop report used to be
        // discarded here, so a retype that could not land just reverted with
        // nothing said. Dismissible — an earlier cut of this was not, on the
        // theory that the list clears itself once the doc stops holding an
        // unplaceable edit, which is false for `duplicate-anchor`: retyping
        // mints the same key and the second word still carries it, so the
        // entry comes back forever and only deleting the edit ends it (§137
        // Task 6 review, Important 4). The dismissal covers THIS list only —
        // a different drop raises the notice again — and `console.warn` keeps
        // a record either way.
        <div data-testid="caption-dropped-notice" style={reanchorNotice}>
          {/* Index keys — see the note in the notice above. */}
          {droppedEditLines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => setDismissedDrops(dropNoticeSignature)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {saveBlockedNotice ? (
        // Finding 1's scoped re-review fix (PLAN 2026-08-04 fix wave):
        // dismissible and non-fatal, same chrome as `dirtyDiscardedNotice`
        // above — a render in flight is routine, not an app-breaking error,
        // and `onSaveEffect`'s doc comment (save.ts) explains why this must
        // never route through `setError` instead.
        <div data-testid="save-blocked-notice" style={reanchorNotice}>
          Can't save while a render is running — it's writing its own
          overrides.json right now. Wait for it to finish (or cancel it)
          before saving.
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => setSaveBlockedNotice(false)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {renderRefusedNotice !== null ? (
        // A render that refused to start (2026-08-18) — same chrome and same
        // non-fatal posture as the save-blocked notice above; the useState's
        // doc comment has the reasoning.
        <div data-testid="render-refused-notice" style={reanchorNotice}>
          Render didn't start: {renderRefusedNotice}
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => setRenderRefusedNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {clockRefusedNotice !== null ? (
        // A split/cut aimed at revived material (step 4 follow-up) — same
        // chrome and same non-fatal posture as the render refusal above; the
        // useState's doc comment has the reasoning.
        <div data-testid="clock-refused-notice" style={reanchorNotice}>
          {clockRefusedNotice}
          <button
            style={{ ...ghostButton, marginLeft: 10, padding: "2px 8px" }}
            onClick={() => setClockRefusedNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      <div style={mainRow}>
        {showTranscript ? (
          <>
            <TranscriptPanel
              // THREE streams, one chain, two possible sources for it
              // (cut-review rework phase 2, the field bug: a word inside
              // material the last render cut away existed in NO stream here,
              // so it could not be retyped, hidden or deleted). When the live
              // memo rebuilt the track on the player's clock, its stops are
              // the panel's — same layers, same order, same source-anchored
              // keys, just packed over material render-props never had.
              // Otherwise the old-clock chain below, bit-identical to before.
              baseLines={
                liveTranscript
                  ? liveTranscript.baseLines
                  : (renderProps?.baseCaptionLines ?? renderProps?.captionLines ?? [])
              }
              // POST-range, PRE-hide lines, deliberately not
              // `live.captionLines` (post-hide) and no longer the edits-only
              // set: range edits change word COUNT, so the panel must see
              // them or its flat indices and text diverge from what the user
              // just typed. A hidden word still renders — struck-through,
              // ready to select and Restore — and the panel derives which
              // words are hidden from `edits.doc.captionWordsHidden` itself.
              liveLines={liveTranscript ? liveTranscript.liveLines : appliedCaptionRanges.lines}
              // The POST-hide lines the TIMING layer runs on, alongside the
              // pre-hide ones the panel renders: `applyCaptionLineTiming`
              // keys every entry by the SURVIVING line's first word, so a
              // nudge captured against the pre-hide stream could be keyed to
              // a hidden word core never sees (`postHideLineIndices`).
              timingLines={liveTranscript ? liveTranscript.timingLines : appliedCaptionHides.lines}
              fps={live.settings.fps}
              playerRef={playerRef}
              edits={edits}
              onDeleteWords={setDeleteWordsPlan}
              width={transcriptWidth}
              // `/media/*` resolves against the CURRENT workdir, so the
              // waveform cache is keyed by it (`loadSourceAudio`).
              workdir={workdirPath}
              // Step 4 follow-up: the panel's lines are pre-retime (old
              // clock) BY DESIGN — see the liveLines comment above — so its
              // seeks and playhead reads convert at the boundary instead.
              // Identity when no veto is live (the panel's own prop doc).
              // Phase 2: REBUILT lines are already on the player's clock, so
              // converting them would move every word by the revived seconds
              // a second time — the identity is the whole point of feeding
              // the live streams, and it must be routed on the SAME boolean
              // the streams are (`liveTranscript`), never re-derived.
              toPlayerSec={liveTranscript ? identitySec : clock.toLive}
              fromPlayerSec={liveTranscript ? identitySec : clock.fromLive}
              // Overlay adds need a word space to anchor to.
              onAddOverlayAt={overlayPlan.words === null ? undefined : addOverlayAt}
              onSelectionChange={onTranscriptSelection}
              onAddGraphic={requestAddGraphic}
            />
            {/* The pane ↔ stage divider (R16 §65). preventDefault keeps the
                press from starting a text selection across the transcript. */}
            <div
              data-testid="transcript-divider"
              style={divider}
              title="Drag to resize the transcript pane"
              onMouseDown={(e) => {
                e.preventDefault();
                dividerDragRef.current = { startX: e.clientX, startW: transcriptWidth };
              }}
            />
          </>
        ) : null}
        <div style={stageWrap}>
          <div
            ref={stageAreaRefCb}
            style={stageArea}
            onMouseDown={(e) => {
              // Click-away deselects (field report 2026-08-31): a press on
              // the empty dark area AROUND the player clears the selection —
              // presses inside the stage keep their existing meanings
              // (element select, pan), so this only fires when the target is
              // outside the stage subtree. Same gesture as every canvas app.
              if (
                e.button === 0 &&
                !e.altKey &&
                !(e.target as HTMLElement).closest?.('[data-testid="stage"]')
              ) {
                selectScene(null);
              }
              // View pan (§55b): Alt-drag or middle-drag moves the camera.
              // preventDefault kills the browser's middle-click autoscroll;
              // the Overlay ignores these presses, so no edit can start.
              if (e.altKey || e.button === 1) {
                e.preventDefault();
                const el = stageAreaRef.current;
                if (el) {
                  viewPanRef.current = {
                    x: e.clientX,
                    y: e.clientY,
                    sl: el.scrollLeft,
                    st: el.scrollTop,
                  };
                }
              }
            }}
          >
            <div style={{ margin: "auto", padding: STAGE_PAD }}>
          <div
            ref={stageRef}
            data-testid="stage"
            data-playing={playing ? "true" : "false"}
            data-rate={rate}
            style={{ position: "relative", display: "inline-block" }}
          >
            <Player<AnyZodObject, PlayerProductionProps>
              ref={playerRef}
              component={ProductionComposition}
              inputProps={playerProps ?? live}
              durationInFrames={Math.max(1, Math.round(live.outputDurationSec * live.settings.fps))}
              fps={live.settings.fps}
              compositionWidth={live.settings.width}
              compositionHeight={live.settings.height}
              style={{ width: playerW }}
              controls
              // The frame is a canvas, not a play button (PLAN Task 1).
              // Remotion defaults clickToPlay to `controls`, which is right
              // for a viewer and wrong for an editor: playback is explicit —
              // the transport bar, SPACE, or J/K/L.
              clickToPlay={false}
              // Signed rate; negative genuinely plays backwards on this
              // Remotion version (measured — see transport.ts).
              playbackRate={rate}
            />
            <Overlay
              stageRef={stageRef}
              selection={selection}
              onSelect={selectScene}
              edits={edits}
              onSave={onSave}
              settings={live.settings}
              cues={live.sceneCues}
              playerRef={playerRef}
              cue={selectedCue}
              onTransport={onTransport}
              onVideoPreview={setVideoPreview}
              onGraphicPreview={setGraphicPreview}
              onToggleHelp={() => setShowShortcuts((v) => !v)}
              onRequestDelete={setDeletePlan}
              // ⌘B's write boundary (step 4 follow-up): the playhead is on
              // the live clock, `splits[].at` on the old — the Overlay prop
              // docs own the argument; identity when no veto is live.
              fromLive={clock.fromLive}
              hasOldClockPreimage={clock.hasOldClockPreimage}
              toSourceSec={clock.toSourceSec}
              onClockRefused={setClockRefusedNotice}
              onOverlayPress={onOverlayPress}
              // The live cues' clock — a take piece's footage is read on it
              // (take-looks-by-source L4 "Clock").
              cueClock={cueClock}
            />
            <OverlayImageBox
              ref={overlayImageBoxRef}
              stageRef={stageRef}
              playerRef={playerRef}
              settings={live.settings}
              safeArea={safeAreaFor(live.settings)}
              selectedId={overlaySelection}
              onPreview={setOverlayRectPreview}
              onCommit={commitOverlayRect}
            />
            {/* The rate, visible and mouse-reachable (PLAN Task 2.4): a rate
                only reachable by keyboard is a rate users lose track of.
                Clicking cycles the forward ladder; J/K/L drive it too. */}
            <button
              data-testid="rate-chip"
              onClick={() => onTransport("L")}
              title="Playback rate — click to speed up (J/K/L on the keyboard)"
              style={rateChip}
            >
              {rate < 0 ? `◂◂ ${Math.abs(rate)}×` : `${rate}×`}
            </button>
          </div>
            </div>
          </div>
          {/* View zoom (§55b) — pinned to the stage AREA, not the scrolled
              content, so it stays reachable while magnified. */}
          <div style={viewZoomBar}>
            <button
              data-testid="view-zoom-out"
              style={viewZoomButton}
              onClick={() => applyViewZoom(viewZoom / 2)}
              disabled={viewZoom <= 0.25}
              title="Zoom the preview out — below 100% shrinks under the fitted size"
            >
              −
            </button>
            <span data-testid="view-zoom-level" style={viewZoomLabel}>
              {Math.round(viewZoom * 100)}%
            </span>
            <button
              data-testid="view-zoom-in"
              style={viewZoomButton}
              onClick={() => applyViewZoom(viewZoom * 2)}
              disabled={viewZoom >= 8}
              title="Zoom the preview in — a viewing magnifier, it never edits the video"
            >
              +
            </button>
            <button
              data-testid="view-zoom-fit"
              style={{ ...viewZoomButton, width: "auto", padding: "0 8px" }}
              onClick={() => applyViewZoom(1)}
              disabled={Math.abs(viewZoom - 1) < 1e-3}
              title="Fit the preview to the window"
            >
              fit
            </button>
            <span style={viewZoomHint}>⌥-drag pans</span>
          </div>
        </div>
        <div
          data-testid="sidebar"
          style={{ ...sidebar, width: sidebarW, position: "relative" }}
          onMouseDown={(e) => {
            // Click-away in the panel too (field report 2026-08-31): only a
            // press on the container's OWN empty run (below the last
            // section) clears — anything inside a section belongs to its
            // controls.
            if (e.target === e.currentTarget) selectScene(null);
          }}
        >
          {/* Resize handle (field report 2026-08-31): drag the panel's left
              edge. Width persists per browser as a convenience; failure to
              read/write storage silently keeps the default. */}
          <div
            data-testid="sidebar-resize"
            onPointerDown={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              const onMove = (ev: PointerEvent): void => {
                const w = Math.min(560, Math.max(220, window.innerWidth - ev.clientX));
                setSidebarW(w);
              };
              const onUp = (ev: PointerEvent): void => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                try {
                  const w = Math.min(560, Math.max(220, window.innerWidth - ev.clientX));
                  localStorage.setItem("ossclip-sidebar-w", String(w));
                } catch {
                  // Storage unavailable (private window, blocked) — width
                  // just resets next session.
                }
              };
              window.addEventListener("pointermove", onMove);
              window.addEventListener("pointerup", onUp);
            }}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              bottom: 0,
              width: 6,
              cursor: "col-resize",
              zIndex: 4,
            }}
          />
          <Inspector
            selection={selection}
            cue={selectedCue}
            frame={{ width: live.settings.width, height: live.settings.height }}
            allSceneIds={live.sceneCues.map((c) => c.id)}
            allTakeRanges={allTakeRanges}
            cueClock={cueClock}
            edits={edits}
            onSelect={selectScene}
            resolvedTheme={live.theme}
            anchorText={anchorText}
            onVideoPreview={setVideoPreview}
            runInfo={runInfo}
            captionsHiddenByFlag={renderProps?.captionsHiddenByFlag === true}
            scriptProject={scriptProject}
            storyboardProject={storyboardProject}
            face={live.face ?? null}
            baseCaptionTheme={renderProps?.baseCaptionTheme ?? renderProps?.captionTheme}
            // "Delete this chunk"'s write boundary (step 4 follow-up): the
            // cue window is on the live clock, the entry's own seconds on the
            // old one, and `src` (cut-review rework) on SOURCE time — the
            // Inspector prop docs own the argument; identity/null when no
            // veto is live and the render-props carry no usable spans.
            fromLive={clock.fromLive}
            hasOldClockPreimage={clock.hasOldClockPreimage}
            toSourceSec={clock.toSourceSec}
            sourceKept={pinKeptSrc}
            onClockRefused={setClockRefusedNotice}
            // The SFX panel (Phase 4). `sfxEnabled` is the lane's own
            // visibility signal — a production with no plan gets no palette,
            // because produce would drop what it added (the prop's doc).
            sfxMarker={selectedSfx}
            overlayMarker={selectedOverlay}
            overlayNoRoom={selectedOverlay !== null && overlayNoRoom.has(selectedOverlay.id)}
            onOpenOverlayTray={openOverlayTray}
            onAddOverlayAtPlayhead={
              overlayPlan.words === null
                ? undefined
                : () => {
                    // Read at the click, the sfxWordAtPlayhead idiom.
                    const t = (playerRef.current?.getCurrentFrame() ?? 0) / live.settings.fps;
                    const word = nearestSfxWord(overlayWords, t);
                    if (word === null) return false;
                    openOverlayTray({ mode: "add", word });
                    return true;
                  }
            }
            sfxLibrary={sfxLibrary}
            sfxEnabled={sfxPlan.sfx !== null}
            lutMenu={lutMenu}
            // Deleted scenes at their live windows: the plain take covering
            // one offers its Restore (field report 2026-08-31 — the ghost
            // block is gone from the timeline, the take IS the selection).
            deletedScenes={ghostCues}
            addedSkipped={addedSkipped}
            onEditGraphic={openGraphicEditor}
            canEditGraphic={canEditGraphic}
            playheadSec={() => (playerRef.current?.getCurrentFrame() ?? 0) / live.settings.fps}
            // The Timeline's own two props below: a clip's speed resizes a
            // pinned block within the limits an edge drag has.
            sceneCues={live.sceneCues}
            outputDurationSec={live.outputDurationSec}
            sfxWordAtPlayhead={() => {
              // Read at the CLICK, off the player (the CoverPanel's
              // `playheadSec` idiom), and resolved through the same anchors
              // the lane draws — so "at the playhead" means the word the
              // marker would actually appear over.
              const t = (playerRef.current?.getCurrentFrame() ?? 0) / live.settings.fps;
              return nearestSfxWord(sfxWords, t);
            }}
          />
        </div>
      </div>
      <Timeline
        cues={live.sceneCues}
        cuts={edits.doc.cuts}
        // The CURRENT render-props' spans (PLAN 2026-08-04 Task 4c fix
        // wave, review finding 1) — Timeline needs these to place an
        // ALREADY-APPLIED cut's seam marker at its true position via
        // `sourceToOutputClamped`; a NOT-YET-APPLIED cut's struck band
        // doesn't consume them at all.
        spans={live.spans ?? []}
        // Produce's labeled removals (cut review step 2) — the seams also
        // place through `spans`, same lookup as an applied cut's.
        cleanup={cleanupCutlist}
        durationSec={live.outputDurationSec}
        fps={live.settings.fps}
        playerRef={playerRef}
        selection={selection}
        onSelect={selectScene}
        edits={edits}
        // Look-mode selection resolves pieces on this clock (R6-4).
        cueClock={cueClock}
        // The revived-range hook (Phase A): Timeline calls this AFTER the
        // keep/dismiss dispatch, and only when material came BACK — see
        // `onRevived`'s docstring for why a re-remove must not fire it.
        onRevived={retranscribeRange}
        videoSrc={live.videoFileName}
        // The struck band's DISPLAY half (step 4 follow-up): a fresh cut's
        // doc window is old-clock, this ruler is the live one — the Timeline
        // prop doc owns the argument; identity when no veto is live.
        toLive={clock.toLive}
        // The pin's own conversion (source-anchoring audit, 2026-08-26): a
        // drag commit stores SOURCE seconds, so the block stays where it was
        // dropped across the next re-cut. Same mapper ⌘B's `splits[].src`
        // resolves through — one clock, both anchors.
        pinSourceSec={clock.toSourceSec}
        pinKeptSrc={pinKeptSrc}
        // The sound lane (Phase 4): NULL when this production has no plan, so
        // the row is not drawn at all — an empty array would draw an empty
        // lane, which is a different (and real) state (the prop's doc).
        sfxMarkers={sfxPlan.sfx === null ? null : sfxMarkers}
        sfxWords={sfxWords}
        sfxSelected={sfxSelection}
        onSelectSfx={selectSfxAndSeek}
        // The overlay lane: drawn whenever there is a word space, plan or
        // not — produce applies the overlay layer unconditionally, so a
        // tray add on a project that matched nothing still renders.
        overlayMarkers={overlayPlan.words === null ? null : overlayMarkers}
        overlayWords={overlayWords}
        overlaySelected={overlaySelection}
        onSelectOverlay={selectOverlayAndSeek}
        overlaySounds={overlaySoundsLive}
        onAddOverlayAt={overlayPlan.words === null ? undefined : addOverlayAt}
        onFindOverlayMatches={overlayPlan.words === null ? undefined : findOverlayMatches}
        suggestionChips={logoChips}
        onOpenSuggestion={openLogoSuggestion}
        toSourceSec={(outSec) => {
          // Output→source through the spans (R20 §97) — the filmstrip frame
          // must be the source second actually playing there, not the raw
          // output second, or every thumbnail past the first cut is wrong.
          for (const sp of live.spans ?? []) {
            if (outSec >= sp.outIn && outSec < sp.outOut) return sp.srcIn + (outSec - sp.outIn);
          }
          return (live.spans ?? [])[0]?.srcIn ?? outSec;
        }}
      />
    </div>
  );
};

/**
 * The graphic editor's preview (graphic-editor-modal §5, G5): a second
 * Player, the stage's composition with ONE cue — the modal's — over the stage
 * background and captions, limited to the block and looping. The stage's own
 * props (`playerProps`, clip sources already on `/media/`) minus every other
 * graphic and the overlay images, so what plays is the block alone, as the
 * render will draw it.
 */
const GraphicPreviewPlayer: React.FC<{
  cue: SceneCue;
  base: PlayerProductionProps;
  playerRef: React.RefObject<PlayerRef>;
}> = ({ cue, base, playerRef }) => {
  const fps = base.settings.fps;
  const total = Math.max(2, Math.round(base.outputDurationSec * fps));
  // In and out inside the composition, in before out: the Player throws on
  // anything else, and a block flush with the video's end rounds past it.
  const inFrame = Math.min(Math.max(0, Math.floor(cue.startSec * fps)), total - 2);
  const outFrame = Math.min(Math.max(inFrame + 1, Math.ceil(cue.endSec * fps)), total - 1);
  const inputProps = useMemo<PlayerProductionProps>(() => {
    const { overlayCues: _images, ...rest } = base;
    return { ...rest, sceneCues: withMediaClipSrc([cue]) };
  }, [base, cue]);
  return (
    <Player<AnyZodObject, PlayerProductionProps>
      ref={playerRef}
      component={ProductionComposition}
      inputProps={inputProps}
      durationInFrames={total}
      fps={fps}
      compositionWidth={base.settings.width}
      compositionHeight={base.settings.height}
      style={{ width: "100%" }}
      controls
      loop
      inFrame={inFrame}
      outFrame={outFrame}
      initialFrame={inFrame}
      clickToPlay={false}
    />
  );
};

/**
 * The render log tail (R17 §84): the FULL captured stream in its own scroll
 * box, stuck to the bottom while new lines arrive — until the user scrolls
 * up to read, which un-sticks it (scrolling back down re-arms the stick).
 */
const LogTail: React.FC<{ lines: string[] }> = ({ lines }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={ref}
      data-testid="render-tail"
      onScroll={(e) => {
        const el = e.currentTarget;
        stickRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
      }}
      style={{ maxHeight: 220, overflowY: "auto" }}
    >
      {lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
};

/** Curved-arrow undo/redo glyphs — inline SVG so they inherit the button's
 * disabled color like text would. */
const UndoIcon: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ display: "block" }}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </svg>
);

const RedoIcon: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ display: "block" }}>
    <path d="m15 14 5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  </svg>
);

const shell: React.CSSProperties = {
  fontFamily: "'Inter', system-ui, sans-serif",
  background: "#0B0B0E",
  color: "#EDEDF2",
  // HEIGHT, not minHeight: the editor is an app frame, not a document. With
  // minHeight, a tall Inspector panel stretched the whole page and pushed
  // the timeline below the fold — the sidebar's own overflowY:auto only
  // scrolls when this row is actually height-capped (found when R11 Task
  // 2's Graphic-box section made the scene panel taller than the viewport).
  height: "100vh",
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
};

const topBar: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 14,
  padding: "10px 20px",
  borderBottom: "1px solid #1E1E24",
  background: "#111116",
};

const wordmark: React.CSSProperties = {
  fontWeight: 800,
  fontSize: 14,
  letterSpacing: "0.02em",
  color: "#FFE14D",
  marginRight: 8,
};

const workdirLabel: React.CSSProperties = {
  fontSize: 12,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  color: "#6a6a75",
  maxWidth: 260,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const statusText: React.CSSProperties = {
  fontSize: 12,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  marginLeft: "auto",
  // One line always (§168): "● Unsaved changes" wrapping made the bar 14 px
  // taller, which shrank the stage mid-drag — the dragged element landed
  // short of the pointer. The workdir label takes the squeeze instead.
  whiteSpace: "nowrap",
};

const ghostButton: React.CSSProperties = {
  // A label never wraps: a two-line button grows the top bar (see statusText).
  whiteSpace: "nowrap",
  fontSize: 12,
  fontWeight: 600,
  color: "#EDEDF2",
  background: "#1A1A21",
  border: "1px solid #2A2A33",
  borderRadius: 6,
  padding: "7px 12px",
  cursor: "pointer",
};

const primaryButton: React.CSSProperties = {
  background: "#FFE14D",
  color: "#0B0B0E",
  border: "1px solid #FFE14D",
};

// The "YouTube ▾" menu chrome. zIndex above the transparent click-away
// layer, both above the stage but below the modal backdrops (40) so an open
// panel always covers a stale menu.
const menuBackdrop: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 30,
};

const menuPopover: React.CSSProperties = {
  position: "absolute",
  top: "calc(100% + 4px)",
  left: 0,
  zIndex: 31,
  minWidth: 150,
  background: "#1A1A21",
  border: "1px solid #2A2A33",
  borderRadius: 6,
  padding: 4,
  boxShadow: "0 10px 24px rgba(0,0,0,0.5)",
  display: "flex",
  flexDirection: "column",
};

const menuItem: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "#EDEDF2",
  background: "transparent",
  border: "none",
  borderRadius: 4,
  padding: "8px 10px",
  cursor: "pointer",
  textAlign: "left",
};

const mainRow: React.CSSProperties = {
  display: "flex",
  flex: 1,
  minHeight: 0,
};

/** Breathing room around the preview; the fit math subtracts it per side. */
const STAGE_PAD = 32;

/** Transcript pane width bounds and its cross-session memory (R16 §65). */
const TRANSCRIPT_WIDTH_KEY = "ossclip.transcriptWidth";
const clampTranscriptWidth = (w: number): number => Math.min(640, Math.max(220, w));

const divider: React.CSSProperties = {
  width: 5,
  flexShrink: 0,
  cursor: "col-resize",
  background: "#1E1E24",
  // A slim but honest grab target — the border look stays, the hit area is
  // the full 5px strip.
  borderLeft: "1px solid #2A2A33",
};

const stageWrap: React.CSSProperties = {
  position: "relative",
  flex: 1,
  minWidth: 0,
};

/**
 * The preview's scroll viewport (§55b). Centering comes from the inner
 * wrapper's `margin: auto`, NOT from justify/align center — a centred flex
 * child that overflows its scroller puts its start edge outside the
 * scrollable range, which is exactly the part a magnified inspection needs
 * to reach.
 */
const stageArea: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  overflow: "auto",
};

const viewZoomBar: React.CSSProperties = {
  position: "absolute",
  top: 10,
  left: 10,
  zIndex: 6,
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 6px",
  background: "rgba(17,17,22,0.85)",
  border: "1px solid #2A2A33",
  borderRadius: 6,
};

const viewZoomButton: React.CSSProperties = {
  width: 22,
  height: 18,
  fontSize: 12,
  lineHeight: 1,
  color: "#EDEDF2",
  background: "#1A1A21",
  border: "1px solid #2A2A33",
  borderRadius: 4,
  cursor: "pointer",
  padding: 0,
};

const viewZoomLabel: React.CSSProperties = {
  fontSize: 10,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  color: "#9A9AA3",
  minWidth: 34,
  textAlign: "center",
};

const viewZoomHint: React.CSSProperties = {
  fontSize: 10,
  color: "#55555f",
  userSelect: "none",
};

const sidebar: React.CSSProperties = {
  // Width comes from state (user-resizable, field report 2026-08-31); 260 is
  // the historical default applied there.
  flexShrink: 0,
  borderLeft: "1px solid #1E1E24",
  background: "#111116",
  overflowY: "auto",
};

const renderLog: React.CSSProperties = {
  fontSize: 11,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  color: "#9A9AA3",
  background: "#0F0F14",
  borderBottom: "1px solid #2A2A33",
  padding: "6px 20px",
  // The TAIL scrolls itself (R17 §84) — the panel no longer clips it.
  whiteSpace: "pre-wrap",
  flexShrink: 0,
};

/** The Finding 2 discard notice (PLAN 2026-08-04 Task 4c fix wave) — same
 * chrome family as `renderLog` (monospace, dark panel, a bottom border) so
 * it reads as part of the same status-reporting language, not a foreign
 * alert box; yellow text because this is informational, not an error. */
const reanchorNotice: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  fontSize: 12,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  color: "#FFE14D",
  background: "#0F0F14",
  borderBottom: "1px solid #2A2A33",
  padding: "6px 20px",
  flexShrink: 0,
};

const renderStatusRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  marginBottom: 4,
};

const spinner: React.CSSProperties = {
  width: 12,
  height: 12,
  flexShrink: 0,
  border: "2px solid #2A2A33",
  borderTopColor: "#FFE14D",
  borderRadius: "50%",
  animation: "ossclip-spin 0.8s linear infinite",
};

const progressOuter: React.CSSProperties = {
  flex: 1,
  maxWidth: 260,
  height: 4,
  background: "#1E1E24",
  borderRadius: 2,
  overflow: "hidden",
};

const progressInner: React.CSSProperties = {
  height: "100%",
  background: "#FFE14D",
  borderRadius: 2,
  transition: "width 0.6s ease",
};

const rateChip: React.CSSProperties = {
  position: "absolute",
  top: 8,
  right: 8,
  zIndex: 5,
  fontSize: 11,
  fontWeight: 700,
  fontFamily: "ui-monospace, 'SF Mono', monospace",
  color: "#FFE14D",
  background: "rgba(11,11,14,0.75)",
  border: "1px solid #2A2A33",
  borderRadius: 6,
  padding: "3px 8px",
  cursor: "pointer",
};
