import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { checkEditRequest } from "./edit-origin";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import {
  OverrideDocSchema,
  THUMBNAIL_APPROVED_BASENAME,
  YOUTUBE_APPROVED_BASENAME,
  YoutubePackSchema,
  formatYoutubeMarkdown,
  trimTagsToLimit,
  type YoutubePack,
  ThumbnailConceptApprovedSchema,
  ThumbnailConceptSchema,
  appendUsageRun,
  // The SFX plan route's word-space derivation (Phase 4) — the repaired
  // transcript rebuilt from production.json's own stored pair, which is the
  // index space `production.sfx.placements[].word` counts in.
  replayStoredRepairs,
  type StoredRepair,
  ProductionSfxSchema,
  approvedOverlayText,
  buildThumbnailPrompt,
  captionCap,
  captionForProvider,
  checkDurationCaps,
  createPostizProvider,
  createProvider,
  encodeEta,
  formatUsageLine,
  generateCaptionRegen,
  generateYoutubePack,
  YOUTUBE_PROMPT_VERSION,
  deliveryEncodePlan,
  ensureDeliveryFile,
  PLATFORM_DURATION_CAPS_SEC,
  sizeCapBytesFor,
  probe,
  alignRestamp,
  emptyOverrideDoc,
  extractAudioSpan,
  // Static import is fine here: the @google/genai SDK load is LAZY inside
  // this function (core's near-zero-dep rule), so the server pays for it
  // only when a regenerate actually runs.
  generateThumbnailImage,
  loadConfig,
  // The SFX palette's one source of sounds (2026-08-29): the same loader
  // produce plans against, so the dropdown can never offer a sound a render
  // would not find.
  loadSfxLibrary,
  // …and the config gate that decides whether the bundled pack is part of it.
  // Resolved here too, not just in produce: an editor that offered stock sounds
  // the config excludes would let a user pick one the next render drops.
  resolveSfxBundledPack,
  // The Color panel's .cube menu (2026-08-30): the same loader produce's LUT
  // bake resolves against, the loadSfxLibrary rule for grades.
  loadLutLibrary,
  // …and the validator every grade layer goes through — the /api/luts payload
  // carries the CONFIG grade so the panel can label its "Default" entry, and
  // a malformed config value must read as "no default" there exactly as it
  // reads in produce (`resolveProductionColorGrade` falls through to off).
  resolveColorGrade,
  outInsideInputFolderMessage,
  outPathInsideInput,
  PORTRAIT_MIME_TYPES,
  portraitMimeType,
  readCoverProvenance,
  runWhisper,
  // The remote transcription backend (2026-09-01) — the span re-decode goes
  // through it whenever `whisperUrl` is configured.
  createOpenAiCompatibleProvider,
  type TranscribeRequest,
  type Transcript,
  SegmentSchema,
  spliceTranscript,
  TranscriptSchema,
  WordSchema,
  ungroundedTokens,
  whisperPromptFor,
  wordsInSpan,
  type ModelPrice,
  type Segment,
  thumbnailImageCacheName,
  type CoverProvenance,
  type GenerateThumbnailImageOptions,
  type ThumbnailConcept,
  type ThumbnailConceptApproved,
  LIBRARY_MAX_BYTES,
  LibraryAddError,
  imageSize,
  sniffImageFormat,
  type ImageFormat,
  ProductionOverlaysSchema,
  addLibraryEntry,
  loadOverlayLibrary,
  mapFromKeptSpans,
  livePreviewMap,
  TimeMap,
  type KeptSpan,
  matchLibrary,
  overlayRematchGuards,
  overlayStagedFile,
  userLibraryDir,
  type LoadedLibraryEntry,
  type Word,
  type Storyboard,
  type WordOutputTime,
  ShotIdSchema,
  shotLengthSec,
  shotSpokenLine,
  type LlmProvider,
  type ProviderName,
  type ShotApproval,
  versionIdea,
} from "@ossclip/core";
// Static, unlike the picker's `await import` above its call site: the picker
// drags in @ossclip/core's process runner and llm-detect, worth deferring off
// server startup — open.ts is node:child_process + node:path and pure command
// building, with nothing to defer.
import { loadEnvFiles } from "./env";
// The identity endpoint's one spelling, shared with the CLI-side probe in
// edit-port.ts (which imports only the TYPE of this module's server, so there
// is no cycle and nothing interactive rides in here).
import { EDIT_HEALTH_PATH, editHealthBody } from "./edit-health";
import { revealInFileManager } from "./open";
import {
  REVIEWED_SCENES_BASENAME,
  healRecordedProduceArgs,
  isStoryboardCommand,
  renderReplayArgs,
  reviewedScenesText,
  storyboardSyncArgs,
} from "./render-replay-args";
import { STORED_SCRIPT_BASENAME, replanScriptArgs, storedScriptFrom, storedStoryboardFrom } from "./script-mode";
// The plan table's rules (§168), kept out of this file so they are tested
// without a server; the storyboard routes below only gather their inputs.
import { STORYBOARD_FILE, loadStoryboard, saveStoryboard } from "./storyboard/storyboard-store";
import { StoryboardEditError, StoryboardEditSchema, applyStoryboardEdit } from "./storyboard/storyboard-edit";
import { drawnShots, liveCut, planAgain, type DrawnShot } from "./storyboard/plan-again";
// The draw-and-approve jobs (plan B2a Task 4; §169). Types only from the
// draw and approve modules: their live halves import @ossclip/renderer, which
// this server loads lazily (the cover.ts rule), so the defaults below
// `await import` them on first use.
import { JobBusyError, createJobRunner, type JobContext, type StoryboardJobKind } from "./storyboard/jobs";
import { shotDetail, type ShotDetail } from "./storyboard/shot-detail";
import { StoryboardProjectError, liveDrawProject } from "./storyboard/draw-project";
import { peekShot, loadShot, saveShot } from "./draw/shot-store";
import type { DrawArgs, DrawDeps, DrawProject, DrawRunResult } from "./draw/draw-command";
import type { ApproveArgs } from "./storyboard/approve";
// The recorded-invocation reads live in cover.ts (2026-08-19): `ossclip
// cover` needs the same out-resolution rule this server's thumbnail dest,
// youtube markdown and reveal endpoint derive from, and two spellings of it
// could disagree about which file a replay writes. cover.ts stays free of a
// static @ossclip/renderer import for exactly this reason.
import {
  CoverAtSecondsSchema,
  CoverFromSchema,
  RecordedCommandSchema,
  readRecordedCommand,
  recordedArtifactPath as recordedArtifactPathIn,
  recordedOutPath,
  regenerateCover,
  type CoverSeams,
  type RecordedCommand,
} from "./cover";
import { expandHome } from "./paths";
// The model-path and implied-language rules, from THE source doctor, setup and
// produce all resolve through — a second copy here would send a user to a
// model file the rest of the tool never looks for.
import { modelImpliedLanguage, whisperModelPath } from "./setup/manifest";
import { resolveWhisperBackend } from "./whisper-backend";
import {
  PORTRAIT_OVERRIDE_BASENAME,
  portraitExtensionForMime,
  portraitOverridePath,
  resolvePortrait,
  type ResolvedPortrait,
} from "./portrait-override";
import { lastFlagValue, thumbnailPanelState } from "./thumbnail-panel";
import { captionRegenProvider, recordedLlmModel } from "./caption-regen-panel";
import { binOnPath } from "./llm-detect";
import { fetchLibraryBytes } from "./library-fetch";
import { NO_SUCH_LOGO_CANDIDATE, logoCandidatePath } from "./logo-candidate-file";
import { snapshotEntry, stageOverlayFiles } from "./overlays";
import { warmFileCache, warmTargetFor } from "./warm-cache";
import {
  YOUTUBE_PRIVACIES,
  attachDeliveryMedia,
  buildPublishPosts,
  captionOverCapErrors,
  needsDefaultDelivery,
  postizUploadCapBytes,
  publishConfigured,
  publishReceiptPath,
  readPublishReceipt,
  sizeCapGroups,
} from "./publish";

/**
 * Where the built editor page lives (R18 §90b): `editor-dist/` inside this
 * package for an npm install (prepack copies the Vite build there so
 * `ossclip edit` works with no build step), else the monorepo sibling's
 * `dist/` for a clone. Null when neither exists — callers own the loud
 * error, and `ossclip doctor` reports it as a check.
 *
 * When BOTH exist, the newer index.html wins (§126): in a clone, a stale
 * `editor-dist/` left behind by a local prepack silently shadowed a fresh
 * `pnpm build` for a whole field session — the user reported a feature
 * missing that had shipped, because the server kept serving the old page.
 * In an npm install only `editor-dist/` exists, so the mtime tiebreak
 * never changes behavior there.
 */
export function resolveEditorPageDir(): string | null {
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const candidates = [join(pkgRoot, "editor-dist"), join(pkgRoot, "../editor/dist")]
    .filter((dir) => existsSync(join(dir, "index.html")))
    .sort(
      (a, b) =>
        statSync(join(b, "index.html")).mtimeMs - statSync(join(a, "index.html")).mtimeMs,
    );
  return candidates[0] ?? null;
}

/**
 * This package's version for `/api/health`, read from the manifest exactly as
 * `--version` does (R22 §113: never a literal, or it reports the number a
 * developer typed). Memoized because it sits on a request path, and
 * `undefined` when unreadable — the health body's `version` is optional
 * precisely so an odd install still identifies itself as ossclip.
 */
let cachedVersion: string | undefined | null = null;
function packageVersion(): string | undefined {
  if (cachedVersion === null) {
    try {
      cachedVersion = (
        JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
          version: string;
        }
      ).version;
    } catch {
      cachedVersion = undefined;
    }
  }
  return cachedVersion;
}

/**
 * The config keys `/api/retranscribe-range` needs. Spelled structurally
 * rather than as `OssclipConfig` so the `loadCfg` seam keeps accepting a test
 * stub that supplies only what a case is about — the same shape the youtube/
 * portrait keys above it are declared with.
 */
export interface RetranscribeConfig {
  ffmpegPath?: string;
  ffprobePath?: string;
  whisperPath?: string;
  model?: string;
  modelDir?: string;
  language?: unknown;
  dictionary?: unknown;
  /** The remote-backend pair (2026-09-01): a configured URL means this span
   *  is decoded by an OpenAI-compatible server instead of whisper.cpp, so the
   *  server must see the same two keys `resolveWhisperBackend` reads. */
  whisperUrl?: string;
  whisperRemoteModel?: string;
}

/**
 * The half of a range re-decode that is the same on BOTH backends: the
 * decoder bias. Extracted (2026-09-01) so the remote path shares these rules
 * verbatim instead of growing a second copy that drifts — the validation is
 * the load-bearing part, and it is unchanged from the local-only version.
 */
function retranscribeBias(cfg: RetranscribeConfig): { language?: string; prompt?: string } {
  const dict = Array.isArray(cfg.dictionary)
    && cfg.dictionary.length > 0
    && cfg.dictionary.every((t) => typeof t === "string" && t.trim().length > 0)
    ? (cfg.dictionary as string[]).map((t) => t.trim())
    : [];
  // `cfg.model` can be absent on the remote backend (a machine that never
  // installed a local model), and no model name implies no language.
  const language = typeof cfg.language === "string" && cfg.language.trim().length > 0
    ? cfg.language.trim()
    : cfg.model !== undefined
      ? modelImpliedLanguage(cfg.model)
      : undefined;
  const prompt = whisperPromptFor(dict);
  return {
    ...(language !== undefined ? { language } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

/**
 * How to spawn whisper for a range re-decode, or why we cannot.
 *
 * Pure — the `openCommand`/`openInBrowser` split — so the whole
 * config × missing-binary × malformed-dictionary matrix is testable without
 * whisper.cpp or a model on the runner.
 *
 * FROM THE CONFIG, not from the workdir's `transcript-key.json`, and that is
 * a knowing limitation: reading the key would mean importing produce.ts,
 * which statically pulls in @ossclip/renderer AND imports this module back
 * (a cycle), for a server whose whole point is to start instantly. The
 * failure when the two disagree is safe and REPORTED rather than silent: a
 * range re-decoded with a different model produces words that match nothing,
 * and `alignRestamp` answers "matched none — stamps left as they were".
 *
 * The dictionary is validated all-or-nothing, `validDictionary`'s rule
 * (produce.ts): a hand-edited list with a number in it biases whisper with a
 * vocabulary the user never reviewed, so the whole key is dropped instead.
 * Same for `language`: typeof+trim, never truthiness, never coerced.
 */
export function retranscribeSettings(
  cfg: RetranscribeConfig,
):
  | {
      tools: { ffmpegPath: string; ffprobePath: string };
      whisperPath: string;
      modelPath: string;
      language?: string;
      prompt?: string;
    }
  | { error: string } {
  if (!cfg.ffmpegPath || !cfg.ffprobePath || !cfg.whisperPath || !cfg.model || !cfg.modelDir) {
    return {
      error:
        "ffmpeg or whisper is not configured — run `ossclip doctor` to see what is missing, " +
        "then `ossclip setup` to install it.",
    };
  }
  return {
    tools: { ffmpegPath: cfg.ffmpegPath, ffprobePath: cfg.ffprobePath },
    whisperPath: cfg.whisperPath,
    modelPath: whisperModelPath(cfg.model, cfg.modelDir),
    ...retranscribeBias(cfg),
  };
}

/**
 * The same thing for the REMOTE backend (2026-09-01): no whisper binary and
 * no model file, because the point of remote is that neither is installed —
 * but ffmpeg still is, since the span is sliced out of `audio.wav` locally
 * before it is uploaded.
 *
 * Pure, like its local twin: the whole "remote configured but ffmpeg isn't"
 * corner is testable without a network.
 */
export function retranscribeRemoteSettings(
  cfg: RetranscribeConfig,
):
  | { tools: { ffmpegPath: string; ffprobePath: string }; language?: string; prompt?: string }
  | { error: string } {
  if (!cfg.ffmpegPath || !cfg.ffprobePath) {
    return {
      error:
        "ffmpeg is not configured — run `ossclip doctor` to see what is missing, " +
        "then `ossclip setup` to install it. (Remote transcription still slices the span locally.)",
    };
  }
  return {
    tools: { ffmpegPath: cfg.ffmpegPath, ffprobePath: cfg.ffprobePath },
    ...retranscribeBias(cfg),
  };
}

/**
 * The editor's backend: a handful of endpoints and a static file server,
 * deliberately dependency-free. It reads the workdir a `produce` run left
 * behind and owns exactly one file — `overrides.json`. The render endpoint
 * replays the invocation `produce` recorded, never anything a client sent.
 */

/** Ring-buffer cap for captured render output. */
const RENDER_LOG_LINES = 200;
export interface EditServer {
  url: string;
  close: () => void;
}

/** A workdir is exactly "a directory a produce run wrote its props into". */
const isWorkdir = (dir: string): boolean => existsSync(join(dir, "render-props.json"));

/** Where the recent-projects list lives — beside config.json. Overridable
 * for tests, which must not write into the runner's real home. */
const recentsPath = (dir?: string): string =>
  join(dir ?? join(homedir(), ".ossclip"), "recent-projects.json");

/** Recent workdirs, newest first, invalid entries filtered at READ time —
 * a deleted workdir silently drops off the list instead of 404ing a click. */
export async function readRecentProjects(recentDir?: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(recentsPath(recentDir), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string" && isWorkdir(p));
  } catch {
    return [];
  }
}

/**
 * Remember a workdir (R17 §83) — called by `produce` after a successful run
 * and by the edit server on every open, so the picker's "recent" list is the
 * projects you actually touched. Best-effort: a read-only home must never
 * fail a produce run over a convenience file.
 */
export async function recordRecentProject(dir: string, recentDir?: string): Promise<void> {
  try {
    const path = recentsPath(recentDir);
    await mkdir(dirname(path), { recursive: true });
    const existing = await readRecentProjects(recentDir);
    const next = [resolve(dir), ...existing.filter((p) => p !== resolve(dir))].slice(0, 12);
    await writeFile(path, JSON.stringify(next, null, 2));
  } catch {
    // Convenience only.
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".mp4": "video/mp4",
  // The caption timing editor's waveform fetches `/media/audio.wav` (produce
  // writes it into every workdir). `fetch` + `decodeAudioData` would accept
  // the octet-stream fallback, but a future `<audio>` element would not, so
  // the type is stated while the change is one line rather than a debugging
  // session.
  ".wav": "audio/wav",
  // The sound-effect preview (`/api/sfx/audio`) and the staged `sfx/` copies
  // the workdir serves over `/media/`: the starter pack is mono mp3, and an
  // `<audio>` element handed an octet-stream is exactly the sniffing-dependent
  // preview the `.jpg` note below refuses to rely on. Anything else a user
  // pack ships still falls back to octet-stream rather than being refused.
  ".mp3": "audio/mpeg",
  // The `--cover-in-video` overlay: produce stages the cover into the workdir
  // as well as the render's public dir, and the Player fetches it through
  // `/media/`. Browsers do sniff an image served as octet-stream, but a
  // preview that depends on sniffing is a preview that breaks the first time
  // something in front of it (a proxy, a stricter engine) declines to.
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  // The overlay library's other formats (overlay-library spec §Server
  // endpoints, "MIME table"): `/api/library/file` and the workdir's staged
  // `library/<id>.<ext>` copies over `/media/` are shown through `<img>` in the
  // tray and the Player, and an `<img>` handed an SVG as octet-stream does not
  // render it at all — sniffing never applies to SVG.
  // A `--script` project's clips (`clips/<hash>.webm`): the Player plays them
  // through a `<video>` over `/media/`, and a media element handed
  // octet-stream is the sniffing-dependent preview the `.jpg` note refuses.
  ".webm": "video/webm",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  // The explainer look's bundled faces (§161): produce stages them into the
  // workdir and the editor's preview registers them from `/media/fonts/…`.
  // Typed for the `.jpg` reason — a font load must not hinge on sniffing.
  ".woff2": "font/woff2",
};

/**
 * Headers for serving a library image (overlay-library Task 6 ruling). An SVG
 * is a document that can carry `<script>`: inside `<img>` it never runs, but
 * the same URL opened directly in a tab would run it on this server's origin
 * — the origin that can PUT overrides and start renders. `sandbox` makes a
 * directly-opened SVG an opaque-origin, script-less document; `nosniff` keeps
 * a browser from second-guessing the type we chose from the sniffed bytes.
 */
const IMAGE_SANDBOX_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
  "x-content-type-options": "nosniff",
} as const;

/**
 * Correct-by-construction containment check. `file.startsWith(parent)` is a
 * naive string-prefix test with no separator boundary: it's fooled both by
 * sibling directories that merely share a prefix (`/tmp/wd` vs
 * `/tmp/wd-evil/secret`) and — because `decodeURIComponent` runs AFTER a
 * prefix check would happen — by a `..%2Fsibling%2Ffile` request, whose
 * `%2F` survives WHATWG URL's dot-segment normalization as an opaque
 * segment and only becomes a real `..` once decoded. `path.relative` is
 * asked instead: `child` is inside `parent` iff the relative path from one
 * to the other never has to climb out with `..`.
 */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * A JSON request body, or why not. Bounded: past `maxBytes` the rest of the
 * body is DRAINED, not buffered — answering before the client has finished
 * sending would reset its connection, and the page would show a network
 * error instead of the 400's sentence. Malformed JSON is a 400 here, not the
 * catch-all 500 the older routes' inline `JSON.parse` falls into.
 */
async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  tooLarge = `request body is over the ${(maxBytes / (1024 * 1024)).toFixed(1)} MB limit`,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total <= maxBytes) chunks.push(c as Buffer);
  }
  if (total > maxBytes) return { ok: false, error: tooLarge };
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString() || "{}") };
  } catch {
    return { ok: false, error: "request body is not valid JSON" };
  }
}

/**
 * Whether a POST says it is JSON (`application/json`, any parameters). Ruling
 * R14: a cross-site page can send a "simple" `text/plain` POST to
 * 127.0.0.1:<port> with no CORS preflight, and without this check the
 * library-add routes would fetch a LAN URL for it, or copy a local image by
 * absolute path into the library. `application/json` is not a simple type,
 * so requiring it forces the preflight this server never answers.
 */
function isJsonRequest(req: IncomingMessage): boolean {
  return (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";
}

// ---- Storyboard job bodies (plan B2a Task 4; §169) -------------------------
// A shot id is parsed with `ShotIdSchema` before any path is built from it
// (Global Constraints: no endpoint takes a path).

/** The 409 every route that must not overlap a storyboard job answers with. */
const STORYBOARD_JOB_BUSY = "a storyboard job is running";

/** 1 to 40 shots (plan B2a Task 4). An id listed twice is refused, not merged: parsed, never coerced (CLAUDE.md). */
const StoryboardDrawBodySchema = z.object({
  ids: z
    .array(ShotIdSchema)
    .min(1)
    .max(40)
    .refine((ids) => new Set(ids).size === ids.length, { message: "a shot is listed twice" }),
});
/** 1 to 1000 characters once trimmed (plan B2a Task 4): every redraw of the idea carries every earlier note, so a note stays short. */
const StoryboardNoteBodySchema = z.object({ id: ShotIdSchema, text: z.string().trim().min(1).max(1000) });
const StoryboardShotBodySchema = z.object({ id: ShotIdSchema });
/**
 * Approve all, or a chosen few (2026-11-21): 1 to 50 shots, each listed once.
 * Strict, so a body carrying `id` beside `ids` is refused rather than read as
 * one of the two: which shots get approved must not be a guess.
 */
const StoryboardApproveIdsBodySchema = z
  .object({
    ids: z
      .array(ShotIdSchema)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, { message: "a shot is listed twice" }),
  })
  .strict();
const StoryboardDraftBodySchema = z.object({ id: ShotIdSchema, version: z.number().int().positive() });

/** A zod failure as one readable sentence for a 400 body. */
const zodMessage = (e: z.ZodError): string =>
  e.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");

/** production.json's `repairs` as the editor replays them — the fields
 * `replayStoredRepairs` reads, extra keys (`byUser`, `rejected`) tolerated. */
const StoredRepairsSchema = z.array(
  z.object({
    startWord: z.number().int().nonnegative(),
    endWord: z.number().int().nonnegative(),
    heard: z.string(),
    correction: z.string(),
    applied: z.boolean().optional(),
  }),
);

/**
 * `POST /api/library` (overlay-library spec §Server endpoints). The source is
 * exactly one of a URL, an absolute local path, a dropped file's base64, or
 * a logo candidate — and `mimeType` is required for the portrait-upload
 * shape's sake but NEVER trusted: the bytes are sniffed by `addLibraryEntry`.
 * A candidate is named by `(suggestion, n)` and never by path (logo-finder
 * Task 6 ruling): the server resolves the file from production.json, and
 * `strictObject` refuses a `file` the page tries to send along.
 */
const LibraryAddBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  aliases: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
  kind: z.enum(["logo", "image", "gif"]).optional(),
  source: z.union([
    z.strictObject({ url: z.string().min(1) }),
    z.strictObject({ path: z.string().min(1) }),
    z.strictObject({ data: z.string().min(1), mimeType: z.string() }),
    // At most 4 candidates per name (logo-finder plan Global Constraints).
    z.strictObject({ candidate: z.strictObject({ suggestion: z.string(), n: z.number().int().min(0).max(3) }) }),
  ]),
});

/**
 * `POST /api/library/preview`: a pasted URL or path, or a dropped file —
 * Add's sources minus the logo candidate, which the popover previews by id.
 */
const LibraryPreviewBodySchema = z.object({
  source: z.union([
    z.strictObject({ url: z.string().min(1) }),
    z.strictObject({ path: z.string().min(1) }),
    z.strictObject({ data: z.string().min(1), mimeType: z.string() }),
  ]),
});

/** The MIME a previewed image is handed back as, by its SNIFFED format. */
const IMAGE_FORMAT_MIME: Record<ImageFormat, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  gif: "image/gif",
};

/** Whether bytes start like an HTML document (after whitespace and a BOM). */
export function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 512)).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body");
}

/** `GET /api/logo-candidates/file`'s `n`: one digit 0–3, matched, never coerced. */
const CandidateIndexSchema = z.string().regex(/^[0-3]$/);

/** URL-add caps (plan Global Constraints, "Defaults"). */
const LIBRARY_FETCH_TIMEOUT_MS = 15_000;
const LIBRARY_FETCH_MAX_REDIRECTS = 5;
/**
 * The body cap for `POST /api/library`: a 20 MB file is ~26.7 MB of base64,
 * plus headroom for the name and JSON. The exact 20 MB check is still
 * `addLibraryEntry`'s, on the decoded bytes; this only stops an unbounded
 * body from being held in memory first.
 */
const LIBRARY_BODY_MAX_BYTES = Math.ceil((LIBRARY_MAX_BYTES * 4) / 3) + 64 * 1024;

/** Parse a `Range: bytes=start-end` header against a known file size, or
 * `undefined` if there's no header, it's malformed, or it's out of bounds. */
function parseRange(rangeHeader: string | undefined, size: number): { start: number; end: number } | undefined {
  const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader) : null;
  if (!match) return undefined;
  const start = match[1] ? Number.parseInt(match[1], 10) : 0;
  const end = match[2] ? Number.parseInt(match[2], 10) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= size) return undefined;
  return { start, end };
}

/**
 * Serve a file, honouring a `Range: bytes=...` request with 206 +
 * Content-Range when `supportsRange` is set (video seeking needs this);
 * otherwise a plain 200.
 *
 * Headers are written from the stream's `open` handler rather than upfront:
 * a read can still fail after `existsSync` was true (deleted mid-request,
 * permission change), and `createReadStream(...).pipe(res)` has no attached
 * `error` handler by default — an unhandled `error` event on a stream is
 * fatal to the whole process, not just this one request. Deferring the
 * headers means the common failure (open fails outright: ENOENT, EACCES)
 * can still turn into a clean 500 instead of a crash; a failure after open
 * succeeds (e.g. reading a directory) can only get the connection dropped,
 * since the 200 status line is already out the door by then.
 */
function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  contentType: string,
  supportsRange: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const stat = statSync(file);
  const range = supportsRange ? parseRange(req.headers.range, stat.size) : undefined;
  const stream = range ? createReadStream(file, { start: range.start, end: range.end }) : createReadStream(file);

  let headersSent = false;
  stream.once("open", () => {
    headersSent = true;
    if (range) {
      res.writeHead(206, {
        ...extraHeaders,
        "content-type": contentType,
        "content-range": `bytes ${range.start}-${range.end}/${stat.size}`,
        "accept-ranges": "bytes",
        "content-length": String(range.end - range.start + 1),
      });
    } else {
      res.writeHead(200, {
        ...extraHeaders,
        "content-type": contentType,
        ...(supportsRange ? { "accept-ranges": "bytes" } : {}),
        "content-length": String(stat.size),
      });
    }
  });
  stream.on("error", (err) => {
    if (!headersSent && !res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

export async function startEditServer(
  workdirArg?: string,
  opts: {
    port?: number;
    pageDir?: string;
    recentDir?: string;
    /** The image-generation seam (thumbnailStep's `generate` shape) — tests
     * inject a stub and never import @google/genai. */
    generateThumbnail?: (o: GenerateThumbnailImageOptions) => Promise<Uint8Array>;
    /** Config seam for the thumbnail panel — tests inject `() => ({})` so a
     * run never reads the runner's real ~/.ossclip/config.json (the
     * `recentDir` rule applied to reads). */
    loadCfg?: () => {
      youtube?: unknown;
      portrait?: unknown;
      thumbnailModel?: unknown;
      postizUrl?: string;
      /** The proxy upload ceiling — parsed at the consumer (`postizUploadCapBytes`). */
      postizMaxUploadMb?: unknown;
      /** produce's config fallback for `--audience` — the on-demand pack
       * generation reads it the same way (typeof, never truthiness). */
      audience?: unknown;
      /** The caption-regenerate spend report prices through the same table
       * produce does — absent in a stub, the defaults apply. */
      pricing?: Record<string, ModelPrice>;
      /** Whether the bundled starter pack feeds the SFX routes' library —
       * `unknown` because it is file-only and typed at the consumer
       * (`resolveSfxBundledPack`), the `audience` rule. */
      sfxBundledPack?: unknown;
      /** The config-level default grade the Color panel's "Default" entry
       * names — `unknown` because it is file-only and typed at the consumer
       * (`resolveColorGrade`), the `sfxBundledPack` rule. */
      colorGrade?: unknown;
    } & RetranscribeConfig;
    /** Env seam for the publish endpoints — tests inject their own so the
     * runner's real OSSCLIP_POSTIZ_API_KEY (or its absence) never decides a
     * test (the loadCfg rule applied to the environment). */
    publishEnv?: NodeJS.ProcessEnv;
    /** Fetch seam for the publish endpoints — tests stub Postiz instead of
     * needing an instance on the runner (createPostizProvider's fetchImpl). */
    publishFetch?: typeof fetch;
    /** The publish endpoints' two ffmpeg-family shell-outs (the sliceAudio/
     * runWhisper seam pattern) — tests stub a probe and a delivery encode
     * instead of needing ffmpeg/ffprobe and a real render on the runner. */
    probeVideo?: typeof probe;
    ensureDelivery?: typeof ensureDeliveryFile;
    /** File-manager reveal seam (the `generateThumbnail` pattern) — tests
     * observe the revealed path instead of popping a real Finder/Explorer
     * window on the runner. */
    reveal?: (path: string) => void;
    /** The caption-regenerate LLM seam (the `generateThumbnail` pattern for
     * text): tests inject a fake provider factory and never touch a model. */
    makeLlmProvider?: typeof createProvider;
    /**
     * The storyboard draw seam (plan B2a Task 4; §169), beside
     * `makeLlmProvider`: a draw, a redraw and a preview of one shot. The
     * default is `runDraw` with the live bundler, browser and type check;
     * a test passes `runDraw` with fakes, so no browser starts. The provider
     * comes in through `env.createProvider`, which is `makeLlmProvider`
     * (counted per call for the job's line), so a test's provider is the one
     * the draw calls.
     */
    storyboardDraw?: (
      args: DrawArgs,
      env: { createProvider: DrawDeps["createProvider"]; log: (line: string) => void },
    ) => Promise<DrawRunResult>;
    /**
     * The storyboard approve seam, the same split: the default renders the
     * clip with the live browser (`approveShot`, `liveApproveDeps`) and
     * cancels that render once `env.shouldStop()` turns true.
     */
    storyboardApprove?: (
      args: ApproveArgs,
      env: { shouldStop: () => boolean; log: (line: string) => void },
    ) => Promise<ShotApproval>;
    /**
     * The cover render seam, exactly like `generateThumbnail` above. Without
     * it `regenerateCover` lazily imports @ossclip/renderer and boots a
     * headless browser — which `edit-server.test.ts` must never do, and which
     * is also why cover.ts keeps that import lazy in the first place.
     */
    renderCover?: CoverSeams["renderCover"];
    /**
     * The two shell-outs `/api/retranscribe-range` makes — the
     * `generateThumbnail` seam pattern, twice: tests stub a decode instead of
     * needing ffmpeg, whisper.cpp and a multi-gigabyte model on the runner
     * (`edit-server.test.ts` must stay a unit test).
     */
    sliceAudio?: typeof extractAudioSpan;
    runWhisper?: typeof runWhisper;
    /**
     * The remote backend's half of the `runWhisper` seam (2026-09-01): with a
     * `whisperUrl` configured the span goes to an OpenAI-compatible server
     * instead of whisper.cpp, and a test must be able to observe that —
     * including the failure sentence — without a network or an API key.
     */
    transcribeRemote?: (wavPath: string, req: TranscribeRequest) => Promise<Transcript>;
    /**
     * The sound library the SFX routes serve (`loadCfg`'s rule applied to the
     * pack loader): tests inject a hand-written library over a tmp dir, so the
     * suite never depends on the bundled pack riding a given runner's checkout
     * — nor on whatever the developer happens to have in ~/.ossclip/sfx, which
     * the real loader merges in. It is called with the resolved `includeBundled`
     * (see `sfxLibrary` below), so a test can assert the config gate reached the
     * loader rather than only that the routes serve what they were handed.
     */
    loadSfx?: typeof loadSfxLibrary;
    /** The LUT library `/api/luts` serves — the `loadSfx` seam for grades:
     * tests inject a hand-written library instead of depending on whatever
     * the developer keeps in ~/.ossclip/luts. */
    loadLuts?: typeof loadLutLibrary;
    /**
     * The overlay library folder the `/api/library` and `/api/overlays/*`
     * routes read AND write (overlay-library plan Global Constraints, "Test
     * isolation"). A dir rather than a loader seam, unlike `loadSfx`, because
     * `POST /api/library` writes into it: a test must be able to point both
     * halves at one tmp folder and never touch ~/.ossclip/library.
     */
    libraryDir?: string;
    /** The URL-add download seam (`publishFetch`'s pattern): tests stub the
     * remote instead of needing a network. */
    libraryFetch?: typeof fetch;
  } = {},
): Promise<EditServer> {
  // MUTABLE since R17 §83: the server can start with no project (the page
  // shows a picker) and switch projects without restarting. Every workdir-
  // touching endpoint guards on null.
  let workdir: string | null = null;
  const propsPath = (): string => join(workdir!, "render-props.json");
  const overridesPath = (): string => join(workdir!, "overrides.json");
  const commandPath = (): string => join(workdir!, "command.json");
  let warmAbort: AbortController | null = null;
  const openWorkdir = async (dirArg: string): Promise<void> => {
    const dir = resolve(dirArg);
    if (!isWorkdir(dir)) {
      // Not "run produce there first" — the reported failure said that to a
      // user who HAD, because produce writes one level down into
      // .ossclip/<name>/ and this wanted that nested directory.
      // The layout is spelled with the host separator, as resolve-workdir.ts
      // does: hardcoded forward slashes here meant a Windows user met both
      // conventions from one product depending on which entry point they hit.
      throw new Error(
        `no render-props.json in ${dir} — produce writes into ` +
          `<video's folder>${sep}.ossclip${sep}<name>${sep}, and that nested folder ` +
          `is what edit opens`,
      );
    }
    workdir = dir;
    await recordRecentProject(dir, opts.recentDir);
    // Fire-and-forget page-cache warm-up of the video the Player is about
    // to seek into (warm-cache.ts has the measurements). A switch to another
    // project aborts the old sweep — its file is no longer the one playing.
    warmAbort?.abort();
    warmAbort = new AbortController();
    try {
      const target = warmTargetFor(dir, JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")));
      if (target !== null) void warmFileCache(target, warmAbort.signal);
    } catch {
      // A corrupt render-props is reported by the endpoints that need it;
      // the warm-up is a courtesy and says nothing.
    }
  };
  if (workdirArg !== undefined) await openWorkdir(workdirArg);

  // ---- AI thumbnail (editor panel, 2026-08-17) ----------------------------
  // The panel round-trips through the workdir's approval file
  // (thumbnail-concept-approved.json), NOT overrides.json: the approval file
  // is the contract thumbnailStep already honors on every CLI replay, so an
  // edit persisted there survives into future renders with zero new plumbing.
  const approvedConceptPath = (): string => join(workdir!, THUMBNAIL_APPROVED_BASENAME);
  // One image call at a time — it costs money, and a double-click must not
  // buy two.
  let thumbnailBusy = false;
  /** command.json's recorded invocation, or null when absent/corrupt — the
   * thumbnail panel degrades to the config fallback rather than 500ing.
   * Bound to the CURRENT workdir; the rule itself lives in cover.ts. */
  const readCommandRecord = (): Promise<RecordedCommand | null> => readRecordedCommand(workdir!);
  /** `<out><ext>` from the recorded out, or null when no out was ever
   * recorded. Shared by the thumbnail dest and the youtube markdown. */
  const recordedArtifactPath = (ext: string): Promise<string | null> =>
    recordedArtifactPathIn(workdir!, ext);
  const thumbnailDestPath = (): Promise<string | null> => recordedArtifactPath(".thumbnail.png");
  /** Newest workdir file passing `test`, by mtime — the cache fallbacks. */
  const newestWorkdirFile = async (test: (name: string) => boolean): Promise<string | null> => {
    const names = (await readdir(workdir!)).filter(test);
    const paths = names
      .map((n) => join(workdir!, n))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return paths[0] ?? null;
  };
  /** The image the panel shows: the destination copy when it exists, else
   * the newest workdir cache — a --no-render run (or a moved output) still
   * has the cache to show. */
  const currentThumbnailImage = async (): Promise<string | null> => {
    const dest = await thumbnailDestPath();
    if (dest !== null && existsSync(dest)) return dest;
    return newestWorkdirFile((n) => n.startsWith("thumbnail-") && n.endsWith(".png"));
  };
  /** The approved file, parsed — null when absent or corrupt (a corrupt
   * decision file must not brick the panel; the next regenerate atomically
   * replaces it). */
  const readApprovedConcept = async (): Promise<ThumbnailConceptApproved | null> => {
    if (!existsSync(approvedConceptPath())) return null;
    try {
      const parsed = ThumbnailConceptApprovedSchema.safeParse(
        JSON.parse(await readFile(approvedConceptPath(), "utf8")),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
  // ---- Cover regeneration (editor panel, 2026-08-19) ----------------------
  // The cover is written on EVERY produce, `--youtube` or not, so this is not
  // a YouTube-menu concern — it has its own top-bar button in the page. The
  // panel round-trips through the workdir's `cover.json`, which is the same
  // provenance `ossclip cover` reads and produce honours (`textSource:
  // "user"`), so an edit made here survives into future renders with no new
  // plumbing — the thumbnail block's approval-file contract, applied.
  //
  // One regeneration at a time: it can shell out to ffmpeg and it boots a
  // headless browser, and a double-click must not run two renders at the same
  // destination. `thumbnailBusy`'s rule, for the same reason.
  let coverBusy = false;
  /**
   * One range re-decode at a time (`/api/retranscribe-range`). whisper is a
   * CPU-bound spawn AND the endpoint read-modify-writes transcript.json, so
   * two in flight is both a stalled box and a lost splice — the second write
   * would be built on a transcript read before the first one landed.
   * `coverBusy`'s rule with a second reason on top.
   */
  let retranscribeBusy = false;
  /**
   * One caption regeneration at a time (`/api/publish/regenerate`) — an LLM
   * call costs money, and a double-click must not buy two. `thumbnailBusy`'s
   * rule, its own flag: a caption rewrite must not block a thumbnail.
   */
  let captionRegenBusy = false;
  /**
   * One pack generation at a time (`/api/youtube/generate`) — an LLM call
   * costs money, and a double-click must not buy two. `captionRegenBusy`'s
   * rule, its own flag: generating the pack must not block a caption rewrite
   * already in flight (they are different buttons in different panels).
   */
  let packGenBusy = false;
  /**
   * Where the in-flight publish is right now, for the panel's poll
   * (2026-08-29): the POST runs the delivery encode synchronously — minutes
   * of x264 behind one fetch — so `GET /api/publish/progress` reads this
   * instead of the panel staring at a static button. Null whenever no publish
   * is in flight; a POST's `finally` owns the reset so an error can't leave a
   * stale "encoding" behind. Per server instance like the busy flags above.
   */
  let publishProgress: {
    phase: "encoding" | "uploading";
    pct: number | null;
    etaSec: number | null;
    speed: number | null;
    /** The delivery file being encoded (from onStart) — a size-capped
     * publish runs two sequential encodes, and a bare pct that resets to 0
     * mid-publish looks like a hang unless the label names which file it
     * restarted for. Null before the first onStart and while uploading. */
    file: string | null;
  } | null = null;
  /** Where the JPEG lives right now: the destination the last cover used,
   * else `<recorded out>.cover.jpg`. Existence is the caller's check — a
   * recorded destination that was never rendered is a real state (the panel
   * shows a placeholder), not an error. */
  const currentCoverImage = async (provenance: CoverProvenance | null): Promise<string | null> => {
    if (provenance !== null && existsSync(provenance.out)) return provenance.out;
    const dest = await recordedArtifactPath(".cover.jpg");
    return dest !== null && existsSync(dest) ? dest : null;
  };
  /** mtime as the ts so the URL changes exactly when the file does — the
   * thumbnail imageUrl's own cache-busting rule (a regenerate REPLACES the
   * file behind this URL). */
  const coverImageUrl = (image: string | null): string | null =>
    image === null ? null : `/api/cover/image?ts=${Math.round(statSync(image).mtimeMs)}`;
  /** Where the Preview button's one-off render lands (handoff-cover-panel
   * §3): a fixed name IN the workdir — never a client-named path, and never
   * the canonical `.cover.jpg` a real Apply owns. Each preview overwrites the
   * last; the file is scratch, like the frame-sampler's cache. */
  const coverPreviewPath = (): string => join(workdir!, "cover-preview.jpg");

  // ---- Portrait override (editor face swap, 2026-08-17) -------------------
  // A per-project `portrait-override.<ext>` in the workdir that outranks the
  // pin and the config (portrait-override.ts has the precedence argument).
  // Decoded size cap for an uploaded portrait — generous for a headshot, but
  // a bound: this whole body is buffered in memory before the write.
  const PORTRAIT_MAX_BYTES = 15 * 1024 * 1024;
  /** The portrait a render would use right now — resolvePortrait is the same
   * helper thumbnailPanelState runs, so the portrait-image endpoint and the
   * DELETE response can never disagree with the panel state. */
  const resolveServerPortrait = async (): Promise<ResolvedPortrait | undefined> => {
    const cmd = await readCommandRecord();
    return resolvePortrait({
      overridePath: portraitOverridePath(workdir!),
      flagPortrait: lastFlagValue(cmd?.args ?? [], ["--portrait"]),
      cfgPortrait: (opts.loadCfg ?? loadConfig)().portrait,
    });
  };
  /** The GET/POST/DELETE responses' portrait block: where to fetch the
   * resolved portrait and which precedence level won — null when none
   * resolved or the resolved path points at nothing. mtime as the ts, the
   * thumbnail imageUrl's own cache-busting rule. */
  const portraitResponse = (resolved: ResolvedPortrait | undefined): { url: string; source: string } | null =>
    resolved !== undefined && existsSync(resolved.path)
      ? {
          url: `/api/thumbnail/portrait-image?ts=${Math.round(statSync(resolved.path).mtimeMs)}`,
          source: resolved.source,
        }
      : null;

  // ---- YouTube SEO pack (editor panel, 2026-08-17) ------------------------
  // The thumbnail block's approval-file contract applied to the pack: the
  // panel round-trips through youtube-pack-approved.json, which produce's Y2
  // block honors VERBATIM on every replay — an edit persisted there survives
  // into future renders with zero new plumbing.
  /**
   * The publish config, resolved FRESH per request — both halves of it.
   *
   * `loadConfig()` already re-read `config.json` every time, but the API key
   * came from the process env, which is populated once at CLI startup: a user
   * who set up Postiz while the editor was open got "not configured" until a
   * restart, with `postizUrl` live and the key stale (2026-08-27). Re-running
   * `loadEnvFiles` costs two small file reads on a button press and keeps the
   * documented precedence exactly — it never clobbers a key the real
   * environment already set, so a shell-provided key still wins.
   *
   * Skipped entirely when the caller injected `publishEnv` (tests own their
   * environment, and reading the developer's real `~/.ossclip/.env` into a
   * test would make the suite depend on the machine it runs on).
   */
  const resolvePublishConfig = (): ReturnType<typeof publishConfigured> => {
    if (opts.publishEnv === undefined) loadEnvFiles();
    return publishConfigured((opts.loadCfg ?? loadConfig)(), opts.publishEnv ?? process.env);
  };
  /** ffmpeg/ffprobe for the publish endpoints' probe + delivery encode —
   * from the same config read the rest of the panel resolves through. The
   * `?? "ffmpeg"` legs exist only for the narrowed `loadCfg` seam; the real
   * `loadConfig()` always fills both. */
  const publishTools = (): { ffmpegPath: string; ffprobePath: string } => {
    const cfg = (opts.loadCfg ?? loadConfig)();
    return { ffmpegPath: cfg.ffmpegPath ?? "ffmpeg", ffprobePath: cfg.ffprobePath ?? "ffprobe" };
  };
  /**
   * The sound library the SFX routes serve, loaded through the SAME config gate
   * produce's sfx step uses (`sfxBundledPack` → `resolveSfxBundledPack`). One
   * helper rather than the resolution inline at each route, because /library
   * and /audio must agree: a menu offering `pop` while /audio 404s it — or
   * worse, while the next render drops it — is the exact mismatch the gate
   * exists to avoid.
   *
   * Read per request, like every other `loadCfg` consumer here: the server
   * outlives config edits (R17 §83's mutable-workdir posture), and a user who
   * flips the key gets it on the next refresh instead of on a restart.
   *
   * The malformed-value warning is dropped on purpose — this is a request path
   * with no console the user is watching, and produce prints it on the run that
   * actually places effects. The loader's own issues DO reach the panel, which
   * is where a `~/.ossclip/sfx` author sees them.
   */
  const sfxLibrary = (): ReturnType<typeof loadSfxLibrary> =>
    (opts.loadSfx ?? loadSfxLibrary)({
      includeBundled: resolveSfxBundledPack((opts.loadCfg ?? loadConfig)().sfxBundledPack).include,
    });
  /**
   * The REPAIRED word space production.json's placements are counted in —
   * `/api/sfx/plan`'s derivation (its comment owns the full argument: why not
   * transcript.json, why no second clip slice), lifted out so the overlay
   * routes index the SAME array. An overlay placement is word-indexed exactly
   * like an sfx one (overlay-library spec §Placement schema), and two
   * derivations of "which word is 19" would be two chances to disagree.
   * SOURCE seconds; null when there is no usable transcript, or when a repair
   * produce applied no longer replays.
   */
  /** The user's dictionary, for the replay's structural guards. `dictionary`
   * is `unknown` on the config (file-only, validated at the consumer —
   * config.ts's posture), narrowed here the same way `retranscribeSettings`
   * (top of this file) narrows it. */
  const configDictionary = (): string[] | undefined => {
    const rawDict = (opts.loadCfg ?? loadConfig)().dictionary;
    return Array.isArray(rawDict) && rawDict.every((t) => typeof t === "string")
      ? (rawDict as string[])
      : undefined;
  };
  /** production.json's `repairs`, parsed (CLAUDE.md: never cast a file a user
   * can hand-edit). Null when present but malformed — a caller then trusts no
   * reconstruction rather than a guessed one. */
  const storedRepairs = (production: Record<string, unknown>): StoredRepair[] | null => {
    if (production.repairs === undefined) return [];
    const parsed = StoredRepairsSchema.safeParse(production.repairs);
    return parsed.success ? parsed.data : null;
  };
  /**
   * transcript.json with produce's applied repairs laid back on — what
   * /api/transcript serves (2026-11-08 field report). transcript.json is RAW:
   * produce writes it straight off whisper and repairs only in memory, so the
   * Transcript panel and the live caption track (rebuilt from these words on
   * every --review recut) showed "Cloud" where the video says "Claude", and a
   * user's confirmed picks looked lost.
   *
   * transcript.json, not production.json's transcript, stays the base: it is
   * the file /api/retranscribe-range re-stamps, and a re-stamp must show up
   * here. The stored repairs index production.json's transcript, which a
   * `--clip` run sliced, so the offset is found by locating that transcript's
   * first word in this one. Repairs are display-only on this route (caption
   * keys are source-anchored, §137), so one that no longer locates — its range
   * was re-transcribed — just shows the raw words; nothing indexes this array.
   * Any piece missing or unreadable serves the raw words, the old behaviour.
   */
  const withStoredRepairs = async (dir: string, raw: unknown): Promise<unknown> => {
    const base = TranscriptSchema.safeParse(raw);
    if (!base.success) return raw;
    let production: Record<string, unknown>;
    try {
      production = JSON.parse(await readFile(join(dir, "production.json"), "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return raw;
    }
    const sliced = TranscriptSchema.safeParse(production.transcript);
    if (!sliced.success) return raw;
    const first = sliced.data.words[0];
    let offset = first
      ? base.data.words.findIndex((w) => w.start === first.start && w.text === first.text)
      : 0;
    // A re-stamp can move the first word's time; with no slice the spaces are
    // the same length and line up from zero.
    if (offset === -1 && sliced.data.words.length === base.data.words.length) offset = 0;
    if (offset === -1) return raw;
    // The render's own word list, when produce recorded one AND transcript.json
    // still holds exactly the raw words it was built from. A re-transcribed
    // range (new stamps) fails that check and falls through to the replay,
    // which keeps the new stamps — the replay's casing gap is the price.
    const caption = z.array(WordSchema).safeParse(production.captionWords);
    if (caption.success) {
      const span = base.data.words.slice(offset, offset + sliced.data.words.length);
      const unchanged =
        span.length === sliced.data.words.length &&
        span.every((w, i) => {
          const p = sliced.data.words[i]!;
          return w.text === p.text && w.start === p.start && w.end === p.end;
        });
      if (unchanged) {
        return {
          ...base.data,
          words: [
            ...base.data.words.slice(0, offset),
            ...caption.data,
            ...base.data.words.slice(offset + sliced.data.words.length),
          ],
        };
      }
    }
    const stored = storedRepairs(production);
    if (stored === null || !stored.some((r) => r.applied === true)) return raw;
    const dictionary = configDictionary();
    return replayStoredRepairs(base.data, stored, {
      offset,
      ...(dictionary !== undefined ? { dictionary } : {}),
    }).transcript;
  };
  const repairedWords = (production: Record<string, unknown>): Word[] | null => {
    // Recorded by produce since 2026-11-08: the placements' own word space,
    // verbatim — no replay to disagree with the render.
    const recorded = z.array(WordSchema).safeParse(production.captionWords);
    if (recorded.success) return recorded.data;
    const parsedTranscript = TranscriptSchema.safeParse(production.transcript);
    let words: Word[] | null = null;
    const stored = storedRepairs(production);
    if (parsedTranscript.success && stored !== null) {
      const applied = stored.filter((r) => r.applied === true);
      if (applied.length === 0) {
        words = parsedTranscript.data.words;
      } else {
        // Replayed as produce APPLIED them, not re-gated: re-deciding a
        // user-confirmed "Etan," → "n8n," refused it and hid the whole lane
        // (2026-11-08) — `replayStoredRepairs` owns the argument.
        const dictionary = configDictionary();
        const decided = replayStoredRepairs(
          parsedTranscript.data,
          applied,
          dictionary !== undefined ? { dictionary } : {},
        );
        // A repair that produce APPLIED but this replay refuses means the
        // reconstruction is not the array the placements were counted
        // against — and a refused splice can change the word count, so
        // every index after it would be off by one with nothing to say
        // so. Refuse the whole word list rather than serve a plausible
        // wrong one (§137's never-misapply rule): the lane hides, and no
        // gesture can write an index into the wrong space.
        words = decided.applied.every((r) => r.applied)
          ? decided.transcript.words
          : null;
      }
    }
    return words;
  };
  /**
   * The words the viewer HEARS, for the editor's LLM text calls (pack
   * generate, caption rewrite). Those read raw `transcript.json` — the whisper
   * cache of the WHOLE source: unrepaired, every retake and blooper, and on a
   * `--clip` project the entire take, so a 60s clip's titles described topics
   * from 20 minutes it never shows (2026-11-08 audit). Now: produce's repaired
   * words (`repairedWords`), minus what the last render's map cut. Spans
   * missing (never rendered) → every repaired word; production unusable →
   * the raw read, as before, rather than refusing a working legacy workdir.
   */
  /**
   * The clock the viewer will hear on the NEXT render: the last render's
   * spans, re-cut by the cleanup vetoes and user cuts saved in overrides.json
   * since — `livePreviewMap`, the exact clock the editor's live preview plays,
   * so a text call and the player can never disagree about what is cut. Before
   * this, the pack, caption rewrite and Find-matches all read the LAST
   * render's map, so a retake cut a minute ago still fed the model (2026-11-09
   * audit, finding 7). Null when nothing ever rendered (no spans): no cut is
   * known, and the callers treat every word as heard, as before. An
   * unreadable overrides.json or proposal degrades to the render's own map —
   * never a refusal, the lenient posture of every editor read.
   */
  const heardMap = async (dir: string): Promise<TimeMap | null> => {
    let spans: KeptSpan[] = [];
    try {
      const parsed = z
        .array(z.object({ srcIn: z.number(), srcOut: z.number(), outIn: z.number(), outOut: z.number() }))
        .safeParse(
          (JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")) as { spans?: unknown }).spans,
        );
      if (parsed.success) spans = parsed.data;
    } catch {
      return null;
    }
    if (spans.length === 0) return null;
    let proposal: Segment[] = [];
    try {
      const production = JSON.parse(await readFile(join(dir, "production.json"), "utf8")) as {
        cutlistProposed?: unknown;
      };
      if (Array.isArray(production.cutlistProposed)) {
        const parsed = z.array(SegmentSchema).safeParse(production.cutlistProposed);
        if (parsed.success) proposal = parsed.data;
      }
    } catch {
      // no proposal — livePreviewMap re-cuts the spans themselves
    }
    try {
      const doc = OverrideDocSchema.safeParse(
        JSON.parse(await readFile(join(dir, "overrides.json"), "utf8")),
      );
      if (doc.success) {
        const live = livePreviewMap(proposal, doc.data.cleanup, doc.data.cuts, spans);
        if (live) return live.newMap;
      }
    } catch {
      // no overrides — the render's own map
    }
    return mapFromKeptSpans(spans);
  };
  const heardWords = async (dir: string): Promise<{ text: string; end?: number }[]> => {
    let production: Record<string, unknown> | null = null;
    try {
      production = JSON.parse(await readFile(join(dir, "production.json"), "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      production = null;
    }
    const repaired = production !== null ? repairedWords(production) : null;
    if (repaired !== null && repaired.length > 0) {
      const map = await heardMap(dir);
      return map ? repaired.filter((w) => map.mapWord(w) !== null) : repaired;
    }
    try {
      const raw = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8")) as { words?: unknown };
      if (!Array.isArray(raw.words)) return [];
      return raw.words.flatMap((w) => {
        const o = w as { text?: unknown; end?: unknown } | null;
        if (typeof o?.text !== "string") return [];
        return [typeof o.end === "number" && Number.isFinite(o.end) ? { text: o.text, end: o.end } : { text: o.text }];
      });
    } catch {
      return [];
    }
  };
  /**
   * The live cut as indices into `words`, on `heardWords`' clock
   * (`heardMap`), with each kept word's output time and the runtime: "Plan
   * again" plans on the cut as the author edited it (storyboard design §2
   * "Which cut", §158; §168). Indices, not the kept words, because a shot is
   * anchored to transcript indices; the word-side rule is `liveCut`'s
   * (midpoint inside a kept span). Null when nothing ever rendered: with no
   * clock there are no output times for the limits to measure a shot by.
   */
  const heardCut = async (
    dir: string,
    words: readonly { start: number; end: number }[],
  ): Promise<{ cut: Set<number>; wordTimes: WordOutputTime[]; outputDurationSec: number } | null> => {
    const map = await heardMap(dir);
    return map === null ? null : { ...liveCut(words, map), outputDurationSec: map.outputDuration };
  };
  // ---- Storyboard state (plan Task 4; §168) -------------------------------
  /**
   * The words `/api/transcript` serves, parsed, so a shot's indices are
   * checked and planned against the list the editor's table reads them from.
   * For a storyboard project (no `--clip`) this is produce's planning word
   * space: the repaired words (`withStoredRepairs`). Null when there is no
   * usable transcript.
   */
  const servedWords = async (dir: string): Promise<Word[] | null> => {
    try {
      const raw = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8")) as { words?: unknown };
      if (!Array.isArray(raw.words)) return null;
      const parsed = TranscriptSchema.safeParse(await withStoredRepairs(dir, raw));
      return parsed.success ? parsed.data.words : null;
    } catch {
      return null;
    }
  };
  // ---- Overlay library (overlay-library spec §Server endpoints) -----------
  // Machine-global like the sfx library, so its routes need no workdir; the
  // folder is the injectable `libraryDir` (tests never touch ~/.ossclip).
  const libraryDir = (): string => opts.libraryDir ?? userLibraryDir();
  /** Read per request, the `sfxLibrary` rule: a file dropped into the folder
   * while the editor is up shows on the next refresh, not on a restart. */
  const overlayLibrary = (): LoadedLibraryEntry[] => loadOverlayLibrary(libraryDir()).entries;
  /**
   * What the page may know about an entry: METADATA only, the
   * `/api/sfx/library` rule. Neither `absPath` nor the library's own `file`
   * name leaves the server — the client addresses an entry by id through
   * `/api/library/file`, so no value the page holds can ever spell a path.
   */
  const libraryEntryMeta = (e: LoadedLibraryEntry) => ({
    id: e.id,
    names: e.names,
    kind: e.kind,
    ...(e.look !== undefined ? { look: e.look } : {}),
    // `null` (silent) is a value, so presence is `!== undefined`.
    ...(e.sound !== undefined ? { sound: e.sound } : {}),
    format: e.format,
  });
  /**
   * An error message with the library folder's absolute path folded out
   * (Task 6 ruling: never echo it). `addLibraryEntry`'s own messages are
   * written to be shown, but an fs error underneath one (`cannot read
   * library.json: EACCES … /Users/…/library/library.json`) carries the path,
   * and the 400 body is rendered in a page.
   */
  const scrubLibraryPath = (message: string): string =>
    [resolve(libraryDir()), libraryDir()].reduce((m, dir) => m.split(dir).join("<library>"), message);
  /**
   * The open workdir's file for a logo candidate, or null (logo-finder Task 6
   * ruling): production.json is read per request, `overlayLibrary`'s rule, so
   * a re-run produce's fresh candidates show without a restart. Unreadable,
   * corrupt or suggestion-less all mean "no such logo candidate"; a file
   * deleted since produce does too.
   */
  const logoCandidateFile = async (suggestion: string, n: number): Promise<string | null> => {
    if (!workdir) return null;
    let overlays: unknown;
    try {
      overlays = (JSON.parse(await readFile(join(workdir, "production.json"), "utf8")) as { overlays?: unknown })
        ?.overlays;
    } catch {
      return null;
    }
    const file = logoCandidatePath(overlays, workdir, suggestion, n);
    return file !== null && existsSync(file) ? file : null;
  };
  /** Whether a candidate path is still a regular file (final review Minor 2): a stat that throws means no. */
  const isCandidateFile = (file: string): boolean => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  /**
   * The library entry whose file holds exactly `bytes`, if any (logo-finder
   * Task 6 ruling, "content-hash reuse"): picking the same logo twice, from
   * any source, gives one entry rather than `firebase` and `firebase-2`.
   * Lazy and cheap: called only once the incoming bytes are known, a size
   * mismatch skips the read, and the first match stops the scan. An entry
   * whose file cannot be read is simply not a match.
   */
  const libraryEntryWithBytes = async (bytes: Uint8Array): Promise<LoadedLibraryEntry | undefined> => {
    const digest = createHash("sha1").update(bytes).digest("hex");
    for (const entry of overlayLibrary()) {
      try {
        if (statSync(entry.absPath).size !== bytes.byteLength) continue;
        if (createHash("sha1").update(await readFile(entry.absPath)).digest("hex") === digest) return entry;
      } catch {
        continue;
      }
    }
    return undefined;
  };
  /**
   * A tray source's bytes, shared by `POST /api/library` (Add) and
   * `POST /api/library/preview` so the preview runs exactly the checks Add
   * would: the same fetch caps, the same absolute-path and size-before-read
   * rules, the same candidate lookup. A refusal a person can act on is
   * `{ok:false}` (a 400); a fetch failure still throws `LibraryAddError`
   * for the caller's catch.
   */
  type SourceBytes = { ok: true; bytes: Uint8Array } | { ok: false; error: string };
  const librarySourceBytes = async (source: z.infer<typeof LibraryAddBodySchema>["source"]): Promise<SourceBytes> => {
    const refuse = (error: string): SourceBytes => ({ ok: false, error });
    const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
    const tooBig = (size: number): SourceBytes =>
      refuse(`file is ${mb(size)} MB; the limit is ${mb(LIBRARY_MAX_BYTES)} MB`);
    if ("url" in source) {
      const bytes = await fetchLibraryBytes(source.url, {
        fetch: opts.libraryFetch,
        maxBytes: LIBRARY_MAX_BYTES,
        timeoutMs: LIBRARY_FETCH_TIMEOUT_MS,
        maxRedirects: LIBRARY_FETCH_MAX_REDIRECTS,
      });
      return { ok: true, bytes };
    }
    if ("path" in source) {
      // Absolute only: a relative path would resolve against the server's
      // cwd, which the user cannot see from the page.
      if (!isAbsolute(source.path)) return refuse("the path must be absolute (e.g. /Users/you/logo.png)");
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(source.path);
      } catch {
        return refuse("no file at that path");
      }
      if (!st.isFile()) return refuse("that path is not a file");
      // Size BEFORE the read (plan review focus 4, "a 25 MB file"): the cap
      // exists so a mistaken pick of a video is refused without pulling
      // gigabytes into memory first.
      if (st.size > LIBRARY_MAX_BYTES) return tooBig(st.size);
      return { ok: true, bytes: await readFile(source.path) };
    }
    if ("candidate" in source) {
      // Resolved server-side from production.json, never from the body
      // (logo-finder Task 6 ruling). Size before the read, the path branch's
      // rule: produce caps a candidate at 5 MB, but the file on disk is
      // whatever is there now.
      const file = await logoCandidateFile(source.candidate.suggestion, source.candidate.n);
      if (file === null) return refuse(NO_SUCH_LOGO_CANDIDATE);
      // Final review Minor 2: the file passed `existsSync` but can be gone, a
      // directory or unreadable by the stat or the read. That fs error is not
      // a LibraryAddError, so the caller's catch would answer 500 with
      // `<workdir>/logo-candidates/...` in it, a path `scrubLibraryPath` does
      // not fold. To the page it is simply a candidate that is no longer there.
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(file);
      } catch {
        return refuse(NO_SUCH_LOGO_CANDIDATE);
      }
      if (!st.isFile()) return refuse(NO_SUCH_LOGO_CANDIDATE);
      if (st.size > LIBRARY_MAX_BYTES) return tooBig(st.size);
      try {
        return { ok: true, bytes: await readFile(file) };
      } catch {
        return refuse(NO_SUCH_LOGO_CANDIDATE);
      }
    }
    // Size after the decode is `addLibraryEntry`'s check; the body cap
    // already bounded what was buffered.
    return { ok: true, bytes: Buffer.from(source.data, "base64") };
  };
  const approvedPackPath = (): string => join(workdir!, YOUTUBE_APPROVED_BASENAME);
  /** The pack the panel shows: the approved file first (the user's
   * decision), else the newest valid `youtube-<key>.json` cache (what the
   * last produce generated), else null — the run never generated metadata.
   * Lenient reads throughout, the GET-path posture: a corrupt file is
   * skipped, never a 500. */
  const currentYoutubePack = async (): Promise<YoutubePack | null> => {
    const caches = (await readdir(workdir!))
      // The approved basename itself matches the `youtube-` prefix — exclude
      // it from the cache list so it can't be read twice with two postures.
      .filter(
        (n) => n.startsWith("youtube-") && n.endsWith(".json") && n !== YOUTUBE_APPROVED_BASENAME,
      )
      .map((n) => join(workdir!, n))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    const candidates = existsSync(approvedPackPath()) ? [approvedPackPath(), ...caches] : caches;
    for (const path of candidates) {
      try {
        const parsed = YoutubePackSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
        if (parsed.success) return parsed.data;
      } catch {
        // skip a corrupt file
      }
    }
    return null;
  };

  // One render at a time (R11 Task 4.2). The child is killed on server
  // close so a Ctrl-C on the edit server never orphans an ffmpeg.
  let renderChild: ChildProcess | null = null;
  let renderLines: string[] = [];
  let renderExit: number | null = null;
  // Spawn time, SERVER-side: the client derives its elapsed clock from this,
  // so a page reload mid-render still shows honest elapsed time rather than
  // restarting from zero.
  let renderStartedAt: number | null = null;
  // Whether the CURRENT run's end was a user cancel (R16 §60) — the child's
  // exit code alone can't say, and "render failed (exit 1)" after a
  // deliberate cancel reads as a bug.
  let renderCancelled = false;
  const pushLines = (chunk: Buffer): void => {
    for (const line of chunk.toString().split("\n")) {
      if (!line.trim()) continue;
      renderLines.push(line);
      if (renderLines.length > RENDER_LOG_LINES) renderLines.shift();
    }
  };

  /**
   * Starts one replay of the recorded command as THE render child: the
   * editor's Render, and the storyboard sync run (plan B2a Task 4; §169),
   * which shares it so `GET /api/render/status` reports it and Render
   * cannot start during it. Synchronous, so a caller's busy checks and this
   * spawn have no await between them.
   */
  const spawnRecordedRun = (cmd: RecordedCommand, args: readonly string[], dir: string): void => {
    renderLines = [];
    renderExit = null;
    renderStartedAt = Date.now();
    renderCancelled = false;
    const child = spawn(cmd.execPath, [...cmd.execArgv, cmd.script, ...args], {
      cwd: cmd.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Which workdir's command.json this replay came from (2026-08-18
      // field cascade, part 3): a re-keyed folder input makes produce
      // derive a DIFFERENT workdir, silently abandoning the overrides
      // saved here — produce compares against this and prints a loud ⚠
      // into the log tail (replayWorkdirWarning, produce.ts).
      //
      // INIT_CWD pinned to the recorded cwd (2026-11-30): produce resolves
      // its input against `INIT_CWD ?? cwd`, and an editor started through a
      // package manager (`pnpm ossclip edit` from a checkout) carries the
      // CHECKOUT's INIT_CWD — so the replay's `produce .` looked for clips in
      // the source tree ("no video files found directly inside …/ossclip")
      // and every storyboard sync run and Render failed.
      env: { ...process.env, INIT_CWD: cmd.cwd, OSSCLIP_REPLAY_WORKDIR: dir },
    });
    renderChild = child;
    child.stdout?.on("data", pushLines);
    child.stderr?.on("data", pushLines);
    child.on("error", (err) => {
      renderLines.push(`spawn failed: ${err.message}`);
      renderExit = 1;
      renderChild = null;
    });
    child.on("exit", (code) => {
      renderExit = code ?? 1;
      renderChild = null;
    });
  };

  // ---- Storyboard jobs (storyboard design §10; plan B2a Task 4; §169) -----
  /**
   * One job at a time (design §10, Global Constraints), held in memory: a
   * restarted server has none, and what an interrupted draw left is
   * discarded by the next `loadShot` (jobs.ts; Review Focus 2).
   */
  const storyboardJobs = createJobRunner(() => Date.now());
  const storyboardJobRunning = (): boolean => storyboardJobs.state().job !== null;
  /**
   * Why a new storyboard job cannot start now, or null. Plan again is a job
   * (§169), so the runner's one-job rule is the whole answer: a plan saves
   * the table it loaded, and never overlaps a draw or an approve.
   */
  const storyboardBusy = (): string | null => (storyboardJobRunning() ? STORYBOARD_JOB_BUSY : null);
  /** A gathered input, or the status and sentence the route answers instead. */
  type Gathered<T> = { ok: true; value: T } | { ok: false; code: number; error: string };
  const refused = (code: number, error: string): { ok: false; code: number; error: string } => ({ ok: false, code, error });
  /** The stored table: a broken file is a 500 naming it (the B1 rule), no file a 409. */
  const storyboardTable = (dir: string): Gathered<Storyboard> => {
    let sb: Storyboard | null;
    try {
      sb = loadStoryboard(dir);
    } catch (err) {
      return refused(500, err instanceof Error ? err.message : String(err));
    }
    if (sb === null) {
      return refused(409, "this project has no storyboard.json: plan one with `ossclip produce <video> --storyboard`");
    }
    return { ok: true, value: sb };
  };
  /** The shot, which must be in the table and kept: a dropped shot is not drawn or approved (design AG3). */
  const keptShot = (sb: Storyboard, id: string): Gathered<Storyboard["shots"][number]> => {
    const shot = sb.shots.find((s) => s.id === id);
    if (shot === undefined) return refused(400, `there is no shot ${id} in the storyboard`);
    if (!shot.kept) return refused(400, `shot ${id} is dropped: restore it first`);
    return { ok: true, value: shot };
  };
  /** The served words and the live cut, as "Plan again" reads them (§168): a shot's length and line are measured on it. */
  const storyboardCut = async (
    dir: string,
  ): Promise<Gathered<{ words: Word[]; clock: { cut: Set<number>; wordTimes: WordOutputTime[] } }>> => {
    const words = await servedWords(dir);
    if (words === null || words.length === 0) {
      return refused(412, "no transcript in this workdir — re-run `ossclip produce`.");
    }
    const clock = await heardCut(dir, words);
    if (clock === null) {
      return refused(412, "render-props.json has no kept spans to measure shots on — re-run `ossclip produce`.");
    }
    return { ok: true, value: { words, clock } };
  };
  /**
   * The frame and the theme as the editor shows them now, saved overrides
   * applied (`liveDrawProject`; §169). A missing or broken render-props.json
   * or overrides.json is a 412 naming the file: the shot cannot be drawn to
   * match a video whose settings are unknown.
   */
  const storyboardProject = async (dir: string): Promise<Gathered<DrawProject>> => {
    let propsText: string;
    try {
      propsText = await readFile(join(dir, "render-props.json"), "utf8");
    } catch {
      return refused(412, "no readable render-props.json in this workdir — re-run `ossclip produce`.");
    }
    const overridesFile = join(dir, "overrides.json");
    const overridesText = existsSync(overridesFile) ? await readFile(overridesFile, "utf8") : null;
    try {
      return { ok: true, value: liveDrawProject(propsText, overridesText) };
    } catch (err) {
      if (err instanceof StoryboardProjectError) return refused(412, err.message);
      throw err;
    }
  };
  /**
   * The provider "Plan again" would use: the pack generate's resolution,
   * verbatim. With it, the model the recorded command pins (`--llm-model`),
   * so a draw and a redraw use the model the plan did (`recordedLlmModel`).
   */
  const storyboardProviderName = async (dir: string): Promise<Gathered<{ name: ProviderName; model?: string }>> => {
    if (opts.publishEnv === undefined) loadEnvFiles();
    const env = opts.publishEnv ?? process.env;
    let usageLog: unknown = null;
    try {
      usageLog = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    } catch {
      // no log yet — the resolution falls through to the pin/detection
    }
    const cmd = await readRecordedCommand(dir);
    const resolved = captionRegenProvider({
      usageLog,
      commandArgs: cmd?.args ?? null,
      env,
      hasBin: (bin) => binOnPath(bin, env),
    });
    if (resolved.status === "unavailable") return refused(412, resolved.reason);
    const model = recordedLlmModel(cmd?.args ?? null);
    return { ok: true, value: { name: resolved.provider, ...(model !== undefined ? { model } : {}) } };
  };
  /**
   * The provider factory a job's draws get: the server's (`makeLlmProvider`),
   * each call counted on the job's line as it is made (design §10: "shows
   * the calls used so far"), and every provider kept in `made` so the job's
   * usage is appended at its end, including the calls of a draw that threw
   * after paying for them.
   */
  const jobProviderFactory =
    (ctx: JobContext, made: LlmProvider[]): DrawDeps["createProvider"] =>
    (name, model) => {
      const p = (opts.makeLlmProvider ?? createProvider)(name, model);
      made.push(p);
      return {
        name: p.name,
        get usage() {
          return p.usage;
        },
        complete: (req) => {
          ctx.addCalls(1);
          return p.complete(req);
        },
      };
    };
  /** One run entry per job (Global Constraints: each LLM call lands in usage.json), Plan again's one call included. */
  const appendJobUsage = async (dir: string, made: readonly LlmProvider[]): Promise<void> => {
    if (made.length === 0) return;
    const usagePath = join(dir, "usage.json");
    let usageLog: unknown = null;
    try {
      // Read at the job's end, not its start: a job runs for minutes, and
      // a log read before it would drop whatever else was appended since.
      usageLog = JSON.parse(await readFile(usagePath, "utf8"));
    } catch {
      // no log yet
    }
    const pricing = (opts.loadCfg ?? loadConfig)().pricing ?? {};
    const nextLog = appendUsageRun(
      usageLog,
      { at: new Date().toISOString(), records: made.flatMap((p) => [...p.usage]) },
      pricing,
    );
    const usageTmp = `${usagePath}.tmp`;
    await writeFile(usageTmp, JSON.stringify(nextLog, null, 2));
    await rename(usageTmp, usagePath);
  };
  const storyboardDraw =
    opts.storyboardDraw ??
    (async (args: DrawArgs, env: { createProvider: DrawDeps["createProvider"]; log: (line: string) => void }) => {
      const { runDraw, liveDrawDeps } = await import("./draw/draw-command");
      return runDraw(args, { ...liveDrawDeps(), createProvider: env.createProvider, log: env.log });
    });
  const storyboardApprove =
    opts.storyboardApprove ??
    (async (args: ApproveArgs, env: { shouldStop: () => boolean; log: (line: string) => void }) => {
      const [{ approveShot, liveApproveDeps }, { makeCancelSignal }] = await Promise.all([
        import("./storyboard/approve"),
        import("@ossclip/renderer"),
      ]);
      // Cancel reaches a clip render already under way: a ProRes render
      // takes minutes, and the runner only stops between shots.
      const { cancelSignal, cancel } = makeCancelSignal();
      const poll = setInterval(() => {
        if (env.shouldStop()) cancel();
      }, 500);
      try {
        return await approveShot({ ...args, cancelSignal }, { ...liveApproveDeps(), log: env.log });
      } finally {
        clearInterval(poll);
      }
    });
  /** Why a draw that returned ok false failed: the version's recorded error, as the shot view shows it. */
  const drawFailure = (dir: string, id: string, result: DrawRunResult): string => {
    if (result.stopped) return "stopped before it finished";
    const v = result.version === null ? undefined : peekShot(dir, id)?.versions.find((x) => x.n === result.version);
    return typeof v?.result === "object" ? v.result.failed : "the draw failed";
  };
  /**
   * The job's start, answered: a 202, or the 409 of a job that won the race.
   *
   * `after` runs once after the last shot, inside the runner's `finish`, so
   * it is done before the job reads as ended: Approve all's one sync run
   * (2026-11-21) is spawned after its last save and is the render child by
   * the time the editor sees the job end and hands off to its render poll.
   * Its throw is logged and the usage append still runs.
   */
  const startStoryboardJob = (
    dir: string,
    kind: StoryboardJobKind,
    ids: string[],
    each: (id: string, ctx: JobContext, made: LlmProvider[]) => Promise<{ ok: boolean; error?: string }>,
    after?: (ctx: JobContext) => Promise<void>,
  ): { code: number; body: unknown } => {
    const made: LlmProvider[] = [];
    let job: Promise<void>;
    try {
      job = storyboardJobs.start(
        kind,
        ids,
        (id, ctx) => each(id, ctx, made),
        async (ctx) => {
          if (after) {
            try {
              await after(ctx);
            } catch (err) {
              ctx.log(`✗ ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          await appendJobUsage(dir, made);
        },
      );
    } catch (err) {
      if (err instanceof JobBusyError) return { code: 409, body: { ok: false, error: STORYBOARD_JOB_BUSY } };
      throw err;
    }
    // The runner records every failure on the job; nothing is left to throw.
    void job.catch((err: unknown) => console.error(`storyboard job: ${err instanceof Error ? err.message : String(err)}`));
    return { code: 202, body: { ok: true } };
  };

  /**
   * Approve all, or the shots the author ticked (2026-11-21): one approve job
   * over `ids`, in order, then the sync run ONCE.
   *
   * The checks every shot shares (busy, render, table, cut, project,
   * command.json) answer before the job starts, as the one-shot route's do.
   * What is about one shot (kept, drawn, not all cut) is checked at its turn
   * and is that shot's `ok: false` (design G8: a bad shot never stops the
   * batch), against the table as it is then: the author may edit a later
   * shot while an earlier one renders, as during Draw all.
   *
   * Each approved shot updates the video right away (2026-11-30): the
   * timeline fills in as shots land instead of after the whole batch. The
   * once-at-the-end rule (2026-11-21) priced a sync run as a full produce;
   * with the caches warm it is a few seconds, against minutes for a shot's
   * clip render. Runs never overlap: a shot approved while one runs marks
   * the video `pending`, and the next shot — or `after`, which waits for the
   * running replay — spawns one more for everything approved since. So the
   * last run always replays the whole table, Cancel included: a shot already
   * approved is in storyboard.json, and a video not updated for it would
   * disagree with the table until a Render.
   */
  const startApproveShots = async (dir: string, ids: string[]): Promise<{ code: number; body: unknown }> => {
    const no = (code: number, error: string): { code: number; body: unknown } => ({ code, body: { ok: false, error } });
    const busy = storyboardBusy();
    if (busy !== null) return no(409, busy);
    if (renderChild) return no(409, "a render is running: approve once it has finished");
    const table = storyboardTable(dir);
    if (!table.ok) return no(table.code, table.error);
    const cut = await storyboardCut(dir);
    if (!cut.ok) return no(cut.code, cut.error);
    const project = await storyboardProject(dir);
    if (!project.ok) return no(project.code, project.error);
    if ((await readRecordedCommand(dir)) === null) {
      return no(412, "no usable command.json in this workdir, so the video cannot be updated — run `ossclip produce` once from the terminal");
    }
    const busyNow = storyboardBusy();
    if (busyNow !== null) return no(409, busyNow);
    if (renderChild) return no(409, "a render is running: approve once it has finished");
    const wordCount = cut.value.words.length;
    let approved = 0;
    // An approval the video has not been updated for yet.
    let pending = false;
    const syncNow = async (ctx: JobContext): Promise<void> => {
      if (renderChild) {
        pending = true;
        return;
      }
      const cmd = await readRecordedCommand(dir);
      // From the load to the spawn nothing awaits: the run replays the
      // table with every approval saved so far.
      const sb = loadStoryboard(dir);
      if (cmd === null || renderChild || sb === null) {
        if (renderChild) {
          pending = true;
          return;
        }
        const why = cmd === null ? "command.json is gone" : "storyboard.json is gone";
        ctx.log(`✗ approved, but the video was not updated: ${why}; press Render`);
        pending = false;
        return;
      }
      pending = false;
      spawnRecordedRun(cmd, storyboardSyncArgs(healRecordedProduceArgs(cmd.args), sb.assetsDir), dir);
      ctx.setSynced();
      ctx.log("▸ updating the video");
    };
    return startStoryboardJob(
      dir,
      "approve",
      ids,
      async (id, ctx) => {
        const sb = loadStoryboard(dir);
        if (sb === null) return { ok: false, error: "storyboard.json is gone" };
        const shot = keptShot(sb, id);
        if (!shot.ok) return { ok: false, error: shot.error };
        const h = peekShot(dir, id);
        if (h === null || h.draft === null) return { ok: false, error: `shot ${id} has no draft to approve: draw it first` };
        // The length the cut gives the shot now (design §8 step 1).
        const durationSec = shotLengthSec(shot.value, cut.value.clock.wordTimes);
        if (durationSec === null) return { ok: false, error: `every word of shot ${id} is cut: there is no moment to put its clip on` };
        // The assets folder the draft was drawn with, as the one-shot path.
        const approval = await storyboardApprove(
          {
            workdir: dir,
            shotId: id,
            durationSec,
            project: project.value,
            ...(h.assetsDir !== undefined ? { assetsDir: h.assetsDir } : {}),
          },
          { shouldStop: ctx.shouldStop, log: ctx.log },
        );
        // Read again after the render: an edit saved during it is kept.
        const current = loadStoryboard(dir);
        if (current === null) return { ok: false, error: "storyboard.json is gone: the approval was not saved" };
        saveStoryboard(dir, applyStoryboardEdit(current, { op: "approve", id, approval }, wordCount));
        approved += 1;
        ctx.log(`✓ ${id} approved: v${approval.version} at ${approval.durationSec} s`);
        await syncNow(ctx);
        return { ok: true };
      },
      async (ctx) => {
        if (approved === 0 || !pending) return;
        // The last shot landed while a replay ran: wait it out, then one
        // more run for everything since. The job reads as running until
        // then, so the editor's end-of-job hand-off follows THIS run.
        while (renderChild) await new Promise((r) => setTimeout(r, 250));
        await syncNow(ctx);
      },
    );
  };

  const server = createServer((req, res) => {
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    // Before every route, the page itself included (edit-origin.ts): another
    // website must not reach this server, by DNS rebinding or a cross-site
    // request.
    const verdict = checkEditRequest({ host: req.headers.host, origin: req.headers.origin });
    if (!verdict.ok) return send(403, { error: verdict.reason });

    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");

        if (url.pathname === EDIT_HEALTH_PATH && req.method === "GET") {
          // Who is on this port (edit-health.ts owns the contract). This is
          // what makes a second `ossclip edit` on the same project an ATTACH
          // instead of an EADDRINUSE stack, and it answers with the CURRENT
          // workdir — mutable since R17 §83, so a server whose project was
          // switched from the page identifies as the project it is serving now.
          return send(
            200,
            editHealthBody({ version: packageVersion(), workdir, pid: process.pid }),
          );
        }

        if (url.pathname === "/api/production" && req.method === "GET") {
          if (!workdir) {
            // Not an error — the picker state (R17 §83). Recents ride along
            // so the page needs no second request to draw it.
            return send(200, { noWorkdir: true, recent: await readRecentProjects(opts.recentDir) });
          }
          const renderProps = JSON.parse(await readFile(propsPath(), "utf8"));
          // Parsed, never cast — and that parse is also what makes the doc
          // safe to migrate downstream: a literal `"__proto__"` caption key
          // survives `JSON.parse` as an own property, and any later pass that
          // rebuilds the record would assign through it instead of keeping it.
          const overrides = existsSync(overridesPath())
            ? OverrideDocSchema.parse(JSON.parse(await readFile(overridesPath(), "utf8")))
            : emptyOverrideDoc();
          // §137 DECISION (Task 6): the pre-§137 caption-key migration does
          // NOT run here. It resolves a positional key by finding the word it
          // named and taking that word's source anchor — and these render
          // props are served exactly as they sit on disk, where a pre-§137
          // file's caption words have no `srcStart` at all. Every word would
          // answer "no anchor", every edit would land in `unresolved`, and the
          // migration would report total loss while doing nothing: a call that
          // passes its own tests and is inert in production.
          // Anchoring them here instead would mean a second copy of the "no
          // usable map, no repair" rule (`anchorCaptionLines`, apps/editor) in
          // this package — the CLI cannot import the editor's source, which it
          // only ever ships as a built `editor-dist/` — and that rule is
          // exactly the one §137 refuses to have two of. So the EDITOR owns
          // the repair, at the one point that holds anchored lines and the doc
          // at the same time (App.tsx's load path), and it loses no reach:
          // this endpoint has exactly one consumer.
          return send(200, {
            renderProps,
            overrides,
            workdir,
            videoFileName: renderProps.videoFileName,
            // Whether the Render button has a recorded invocation to replay.
            canRender: existsSync(commandPath()),
            defaultOutPath: (() => {
              try {
                if (existsSync(commandPath())) {
                  const cmd = JSON.parse(readFileSync(commandPath(), "utf8")) as { args?: string[] };
                  if (Array.isArray(cmd.args)) {
                    const idx = cmd.args.findIndex((a) => a === "-o" || a === "--out");
                    if (idx !== -1 && cmd.args[idx + 1]) return cmd.args[idx + 1];
                  }
                }
              } catch {
                // ignore
              }
              return undefined;
            })(),
            // Whether this is a script project (§163): the Inspector names
            // the three backdrops only there. Keyed on the STORED script, not
            // on `--script` in command.json — the editor's Render replays
            // without the flag and carries the record forward, and produce
            // writes the record only on a script-project run
            // (`isScriptProject`), so its presence is the answer.
            scriptProject: await (async () => {
              try {
                return (
                  storedScriptFrom(await readFile(join(workdir!, "production.json"), "utf8")) !==
                  undefined
                );
              } catch {
                return false; // no production.json: nothing stored
              }
            })(),
            // Whether this is a storyboard project (§169): the §163 backdrop
            // control shows for it as for a script project. `storyboard.json`
            // OR the record, never the recorded argv: a Render records its
            // own argv without `--storyboard` (plan B2a Task 4).
            storyboardProject:
              existsSync(join(workdir!, STORYBOARD_FILE)) ||
              (await (async () => {
                try {
                  return storedStoryboardFrom(await readFile(join(workdir!, "production.json"), "utf8")) !== undefined;
                } catch {
                  return false; // no production.json: nothing stored
                }
              })()),
            // Recents ride along here too, so the top bar's Open picker has
            // a list without a second endpoint.
            recent: await readRecentProjects(opts.recentDir),
          });
        }

        if (url.pathname === "/api/usage" && req.method === "GET") {
          // The run summary (R21 §104): what planned this video and what it
          // cost. Straight reads of the artefacts `produce` already writes —
          // usage.json carries per-run totals, production.json the producer
          // stamp and the clip window; the editor only has to display them.
          if (!workdir) return send(409, { error: "no workdir open" });
          const readJson = async (name: string): Promise<unknown> => {
            try {
              return JSON.parse(await readFile(join(workdir!, name), "utf8"));
            } catch {
              return null;
            }
          };
          const usage = await readJson("usage.json");
          const production = (await readJson("production.json")) as Record<string, unknown> | null;
          return send(200, {
            usage,
            production: production
              ? {
                  producer: production.producer ?? null,
                  clip: production.clip ?? null,
                  cleanup: production.cleanup ?? null,
                  intent: production.intent ?? null,
                  sourceDuration:
                    (production.source as { probe?: { duration?: number } } | undefined)?.probe
                      ?.duration ?? null,
                }
              : null,
          });
        }

        if (url.pathname === "/api/transcript" && req.method === "GET") {
          // The FULL transcript, source-timed words included (cut-review
          // rework follow-up): the editor rebuilds the caption track over
          // REVIVED material with produce's own `buildCaptionLines`, and
          // render-props' captionLines only cover what the last render kept
          // — the revived words exist nowhere else client-side. Lenient like
          // /api/cleanup: a missing or corrupt transcript.json degrades to
          // null (captions over revived material stay absent, never a 500).
          if (!workdir) return send(409, { error: "no workdir open" });
          try {
            const raw = JSON.parse(await readFile(join(workdir, "transcript.json"), "utf8")) as {
              language?: unknown;
              words?: unknown;
            };
            if (!Array.isArray(raw.words)) return send(200, { transcript: null });
            return send(200, { transcript: await withStoredRepairs(workdir, raw) });
          } catch {
            return send(200, { transcript: null });
          }
        }

        if (url.pathname === "/api/retranscribe-range" && req.method === "POST") {
          // Re-decode ONE source span and re-stamp the words already there
          // (Phase A, 2026-08-26): inside a kept retake whisper mis-POSITIONS
          // words — the caption says "has its" while the audio says "could
          // read 50 files" — because the first decode ran over material the
          // cut had removed. See restamp.ts for why the splice is
          // stamps-only.
          if (!workdir) return send(409, { error: "no workdir open" });
          if (retranscribeBusy) {
            return send(409, { error: "a re-transcription is already running" });
          }
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          // TWO steerable values, both times, and nothing else — the cover
          // regenerate rule: unknown keys are stripped by the parse, and an
          // ordered non-negative pair is checked HERE rather than trusted,
          // since an inverted range would slice a negative duration out of
          // ffmpeg (CLAUDE.md's parse-never-coerce).
          const parsed = z
            .object({ srcIn: z.number().nonnegative(), srcOut: z.number().nonnegative() })
            .refine((v) => v.srcOut > v.srcIn, { message: "srcOut must be after srcIn" })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          const { srcIn, srcOut } = parsed.data;
          // Every path server-derived, never from the body — the regenerate
          // endpoint's stance. `whisper-range` is a distinct outBase from
          // produce's `whisper`, so a range decode can never overwrite the
          // artefact of the full one.
          const dir = workdir;
          const tmpWav = join(dir, "whisper-range.wav");
          const outBase = join(dir, "whisper-range");
          retranscribeBusy = true;
          try {
            const audio = join(dir, "audio.wav");
            if (!existsSync(audio)) {
              return send(200, {
                ok: false,
                error: "this workdir has no audio.wav to re-decode — re-run `ossclip produce`.",
              });
            }
            const transcriptPath = join(dir, "transcript.json");
            if (!existsSync(transcriptPath)) {
              return send(200, {
                ok: false,
                error: "this workdir has no transcript.json to re-stamp — re-run `ossclip produce`.",
              });
            }
            const cfg = (opts.loadCfg ?? loadConfig)();
            // Which engine re-decodes the span, resolved HERE rather than in
            // retranscribeSettings (2026-09-01): the flag is a CLI thing and
            // there is no CLI in this loop, so a configured `whisperUrl` is
            // the whole switch. `undefined` as the flag can only answer ok —
            // only an explicit `--whisper-backend remote` with nothing
            // configured fails — so this is a narrowing, not a live branch.
            const backendPick = resolveWhisperBackend(undefined, cfg, process.env);
            if (!backendPick.ok) return send(200, { ok: false, error: backendPick.message });
            const backend = backendPick.backend;
            // One plan, two shapes: the local one needs a binary and a model
            // file on disk, the remote one needs neither. Both need ffmpeg —
            // the span is always sliced here.
            let plan: {
              tools: { ffmpegPath: string; ffprobePath: string };
              language?: string;
              prompt?: string;
              decode: (wavPath: string, req: TranscribeRequest) => Promise<Transcript>;
            };
            if (backend.kind === "remote") {
              const settings = retranscribeRemoteSettings(cfg);
              if ("error" in settings) return send(200, { ok: false, error: settings.error });
              const provider = createOpenAiCompatibleProvider({
                baseUrl: backend.baseUrl,
                model: backend.model,
                ...(backend.apiKey !== undefined ? { apiKey: backend.apiKey } : {}),
              });
              plan = {
                ...settings,
                // Uploaded AS-IS, no opus sidecar (produce's rule does not
                // apply): a span is seconds long, so its wav is far under any
                // upload cap and the encode would cost more than it saves.
                decode: opts.transcribeRemote ?? ((wavPath, r) => provider.transcribe(wavPath, r)),
              };
            } else {
              const settings = retranscribeSettings(cfg);
              if ("error" in settings) return send(200, { ok: false, error: settings.error });
              if (!existsSync(settings.modelPath)) {
                // The `--transcript`-only install: whisper was never needed to
                // make this project, so say what to run rather than 500ing.
                return send(200, {
                  ok: false,
                  error:
                    `whisper model not found at ${settings.modelPath} — run \`ossclip setup\` ` +
                    `to download it.`,
                });
              }
              plan = {
                ...settings,
                decode: (wavPath, r) =>
                  (opts.runWhisper ?? runWhisper)(
                    {
                      whisperPath: settings.whisperPath,
                      modelPath: settings.modelPath,
                      outBase,
                      ...(r.language !== undefined ? { language: r.language } : {}),
                      ...(r.prompt !== undefined ? { prompt: r.prompt } : {}),
                    },
                    wavPath,
                  ),
              };
            }
            // Parsed, not cast: this file is about to be rewritten, and a
            // truncated one must fail loudly here rather than become the new
            // transcript.
            const transcript = TranscriptSchema.parse(
              JSON.parse(await readFile(transcriptPath, "utf8")),
            );
            const range = wordsInSpan(transcript.words, srcIn, srcOut);
            if (range.to === range.from) {
              // Silence, or a range whose words all straddle its edges.
              // Nothing to re-stamp is a SUCCESS with an empty mapping — the
              // editor's no-op — not a failure the user has to read.
              return send(200, {
                ok: true,
                mapping: [],
                reports: ["no transcript words lie wholly inside that range"],
              });
            }
            await (opts.sliceAudio ?? extractAudioSpan)(
              plan.tools,
              audio,
              tmpWav,
              srcIn,
              srcOut - srcIn,
            );
            const fresh = await plan.decode(tmpWav, {
              ...(plan.language !== undefined ? { language: plan.language } : {}),
              ...(plan.prompt !== undefined ? { prompt: plan.prompt } : {}),
            });
            const restamped = alignRestamp(
              transcript.words.slice(range.from, range.to),
              fresh.words,
              srcIn,
            );
            const next = spliceTranscript(transcript, range, restamped.words);
            // Atomic, like the overrides write: produce may read this file at
            // any moment (its cache-reuse branch reads it verbatim and writes
            // back what it read), and a half-written transcript is worse than
            // a stale one.
            const tmp = `${transcriptPath}.tmp`;
            await writeFile(tmp, JSON.stringify(next, null, 2));
            await rename(tmp, transcriptPath);
            // `overrides.json` IS NOT TOUCHED HERE, on purpose: the doc is
            // client-owned — the editor holds unsaved edits and an undo stack
            // over it — so the caption RE-KEY rides back as `mapping` and is
            // applied by the `useEdits` reducer, one commit, one undo step.
            return send(200, { ok: true, mapping: restamped.mapping, reports: restamped.reports });
          } catch (err) {
            // 200 {ok:false}, the cover regenerate posture: a missing whisper
            // binary or a failed decode is a sentence the panel shows, not a
            // dead 500 — and the editor keeps working on the old stamps.
            const message = err instanceof Error ? err.message : String(err);
            return send(200, {
              ok: false,
              error: `${message} — run \`ossclip doctor\` if ffmpeg or whisper is the problem.`,
            });
          } finally {
            retranscribeBusy = false;
            // Both artefacts are per-request scratch. `.catch()` because a
            // decode that never got as far as writing one must not turn a
            // reported failure into an unhandled rejection.
            await unlink(tmpWav).catch(() => {});
            await unlink(`${outBase}.json`).catch(() => {});
          }
        }

        if (url.pathname === "/api/cleanup" && req.method === "GET") {
          // The labeled removals: since cut review step 3 this serves the
          // PROPOSAL (`cutlistProposed` — the automatic cutlist before the
          // user's cleanup vetoes and user cuts), because that is what the
          // editor's checkboxes and seams reason about: a DECLINED pause has
          // already merged into a plain keep in the resolved `cutlist`, so
          // serving that would make the veto invisible the moment it worked.
          // The fallback to `cutlist` keeps pre-step-3 workdirs drawing their
          // seams — back then the recorded cutlist WAS the proposal (plus
          // applied user cuts, whose seams the applied-cut restore marker
          // draws independently anyway). Same lenient-read posture as
          // /api/usage above: a missing or corrupt production.json degrades
          // to an empty cutlist, never a 500 — the timeline simply draws no
          // removal seams.
          if (!workdir) return send(409, { error: "no workdir open" });
          let cutlist: Segment[] = [];
          try {
            const production = JSON.parse(
              await readFile(join(workdir, "production.json"), "utf8"),
            ) as { cutlist?: unknown; cutlistProposed?: unknown };
            const source = Array.isArray(production.cutlistProposed)
              ? production.cutlistProposed
              : production.cutlist;
            if (Array.isArray(source)) {
              // Each span parses ALONE: a hand-edited production.json with
              // one bad span (a string srcIn, a negative time) drops that
              // span and keeps the rest, instead of either 500ing or letting
              // a NaN through to position a seam off-screen. zod parse, not
              // a cast — the house rule for anything a user can have edited.
              cutlist = source.flatMap((s) => {
                const parsed = SegmentSchema.safeParse(s);
                return parsed.success ? [parsed.data] : [];
              });
            }
          } catch {
            // degrade — same as /api/usage's readJson
          }
          return send(200, { cutlist });
        }

        if (url.pathname === "/api/workdir" && req.method === "POST") {
          // Open/switch the project (R17 §83). Refused mid-render: the
          // running child belongs to the CURRENT workdir, and its status
          // reporting against a switched one would lie.
          if (renderChild) return send(409, { error: "a render is running — cancel it first" });
          // A storyboard job writes into the CURRENT workdir until it ends
          // (§169); switching under it would leave its results nowhere the
          // page looks.
          if (storyboardJobRunning()) return send(409, { error: STORYBOARD_JOB_BUSY });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({ path: z.string().min(1) })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: "expected { path }" });
          try {
            await openWorkdir(parsed.data.path);
          } catch (err) {
            return send(400, { error: err instanceof Error ? err.message : String(err) });
          }
          return send(200, { ok: true, workdir });
        }

        if (url.pathname === "/api/pick-save-path" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          let defaultPath: string | undefined;
          try {
            const raw = Buffer.concat(chunks).toString();
            if (raw.trim()) {
              const body = JSON.parse(raw) as { defaultPath?: string };
              if (typeof body.defaultPath === "string") defaultPath = body.defaultPath;
            }
          } catch {
            // ignore
          }
          let startLoc = defaultPath;
          if (!startLoc && workdir) {
            startLoc = dirname(workdir);
          }
          const { pickPath, livePickerDeps } = await import("./interactive/picker");
          const picked = await pickPath("save", livePickerDeps(), startLoc);
          return send(200, { path: picked ?? null });
        }

        if (url.pathname === "/api/fs" && req.method === "GET") {
          // The picker's folder browser (R17 §83): directories only, with
          // "this one is a project" flagged. Local tool on a local loopback
          // — the same trust as typing the path as a CLI argument.
          // R21 §103: hidden directories are OMITTED — a dev home holds
          // dozens of dot-dirs, and listing them made the picker read as a
          // wall of noise — EXCEPT `.ossclip`, whose projects are the whole
          // point: its workdirs surface INLINE, so browsing ~/Downloads
          // shows the projects produced there without knowing the
          // convention directory exists.
          const dir = resolve(url.searchParams.get("dir") || homedir());
          try {
            const names = await readdir(dir, { withFileTypes: true });
            const entries: Array<{ name: string; path: string; isWorkdir: boolean }> = [];
            for (const d of names.filter((x) => x.isDirectory())) {
              if (d.name.startsWith(".")) {
                if (d.name !== ".ossclip") continue;
                try {
                  const inner = await readdir(join(dir, d.name), { withFileTypes: true });
                  for (const w of inner.filter((x) => x.isDirectory())) {
                    const path = join(dir, d.name, w.name);
                    if (isWorkdir(path)) {
                      entries.push({ name: `.ossclip/${w.name}`, path, isWorkdir: true });
                    }
                  }
                } catch {
                  // unreadable convention dir — nothing to surface
                }
                continue;
              }
              const path = join(dir, d.name);
              entries.push({ name: d.name, path, isWorkdir: isWorkdir(path) });
            }
            entries.sort((a, b) =>
              a.isWorkdir !== b.isWorkdir ? (a.isWorkdir ? -1 : 1) : a.name.localeCompare(b.name),
            );
            const parent = dirname(dir);
            return send(200, {
              dir,
              parent: parent === dir ? null : parent,
              isWorkdir: isWorkdir(dir),
              entries: entries.slice(0, 500),
            });
          } catch (err) {
            return send(400, { error: err instanceof Error ? err.message : String(err) });
          }
        }

        if (url.pathname === "/api/render" && req.method === "POST") {
          if (!workdir) return send(409, { error: "no workdir open" });
          if (renderChild) return send(409, { error: "a render is already running" });
          // Not during a storyboard job (§169; plan B2a Task 4 ruling): an
          // approve ends in the sync run, which needs the render child, and
          // a Render that held it would leave the approval out of the video.
          if (storyboardJobRunning()) return send(409, { error: STORYBOARD_JOB_BUSY });
          if (!existsSync(commandPath())) {
            return send(412, {
              error:
                "no command.json in this workdir — run `ossclip produce` once from " +
                "the terminal so the invocation is recorded, then Render can replay it",
            });
          }
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          let customOut: string | undefined;
          let replan = false;
          try {
            const raw = Buffer.concat(chunks).toString();
            if (raw.trim()) {
              const body = JSON.parse(raw) as { out?: string; replan?: boolean };
              if (typeof body.out === "string" && body.out.trim()) {
                customOut = body.out.trim();
              }
              // Opt back into a fresh LLM plan (renderReplayArgs' why).
              replan = body.replan === true;
            }
          } catch {
            // ignore
          }
          const parsed = RecordedCommandSchema.safeParse(
            JSON.parse(await readFile(commandPath(), "utf8")),
          );
          if (!parsed.success) return send(500, { error: `command.json is not valid: ${parsed.error.message}` });
          const cmd = parsed.data;
          // §129: heal legacy records at replay (healRecordedProduceArgs has
          // the why; shared with `ossclip kit`'s refresh, §162).
          let args = healRecordedProduceArgs(cmd.args);
          // 2026-08-18 field cascade: mirror produce's own inside-the-input
          // refusal at this boundary, so the failure is a 400 the page can
          // show instead of a spawned child dying in the log tail. The input
          // is derived from the RECORDED command only — the security stance
          // above: beyond the out path it already controls, nothing the
          // client sent may steer what this endpoint checks or touches.
          // args[1] after the §129 heal is the recorded input positional;
          // when a record put flags before the input, or the input no longer
          // stats, the gate stays open and produce's own refusal still
          // protects the replay.
          if (customOut !== undefined && args[1] !== undefined) {
            const inputAbs = resolve(cmd.cwd, expandHome(args[1]));
            let inputIsFolder = false;
            try {
              inputIsFolder = statSync(inputAbs).isDirectory();
            } catch {
              // input gone/unreadable — the replay will fail on its own terms
            }
            if (inputIsFolder && outPathInsideInput(resolve(cmd.cwd, expandHome(customOut)), inputAbs)) {
              return send(400, { error: outInsideInputFolderMessage(inputAbs) });
            }
          }
          if (customOut) {
            const filteredArgs: string[] = [];
            for (let i = 0; i < args.length; i++) {
              if (args[i] === "-o" || args[i] === "--out") {
                i++;
              } else {
                filteredArgs.push(args[i]!);
              }
            }
            filteredArgs.push("--out", customOut);
            args = filteredArgs;
          }
          // THE EDITOR IS THE AUTHORITY for a render started here: pin the
          // plan the user just reviewed (`production.json`'s scenes) instead
          // of letting `--produce` plan a fresh one that renumbers scenes and
          // orphans their edits (renderReplayArgs owns the full why). Written
          // to its own file rather than reusing `scenes-<key>.json`, which is
          // keyed to a beat sheet this render may no longer match.
          let scenesPath: string | undefined;
          if (!replan) {
            try {
              const reviewed = reviewedScenesText(
                await readFile(join(workdir!, "production.json"), "utf8"),
              );
              // A storyboard project with no approved shot has no scenes, and
              // replaying its recorded `--storyboard` would be a storyboard
              // run: no video (plan B2a Review Focus 5, §169). An EMPTY plan
              // is pinned instead, so the strip of `--storyboard` and
              // `--assets` runs and the video renders with no graphics and no
              // planning call. Any other command keeps the no-plan replay.
              const pin = reviewed ?? (isStoryboardCommand(args) ? "[]\n" : undefined);
              if (pin !== undefined) {
                scenesPath = join(workdir!, REVIEWED_SCENES_BASENAME);
                await writeFile(scenesPath, pin);
              }
            } catch {
              // No production.json, an old one without `scenes`, or an
              // unwritable workdir: replay the recorded command rather than
              // refuse to render (renderReplayArgs' no-plan case).
              scenesPath = undefined;
            }
          }
          args = renderReplayArgs(args, { scenesPath, replan });
          // Re-plan of a `--script` project plans from the script text the
          // PROJECT stored, not the file the recorded command names (plan
          // Review Focus 5): that file may have moved or been deleted since,
          // and a Render before this one recorded an argv without it at all.
          // The copy is written into the workdir, where produce recognises it
          // and still resolves `clip:` paths beside the original
          // (`scriptSourcePath`).
          if (replan) {
            let stored: ReturnType<typeof storedScriptFrom>;
            try {
              stored = storedScriptFrom(await readFile(join(workdir!, "production.json"), "utf8"));
            } catch {
              stored = undefined; // no production.json: replay what was recorded
            }
            if (stored !== undefined) {
              const copy = join(workdir!, STORED_SCRIPT_BASENAME);
              await writeFile(copy, stored.text);
              args = replanScriptArgs(args, copy);
            }
          }
          spawnRecordedRun(cmd, args, workdir!);
          return send(202, { ok: true });
        }

        if (url.pathname === "/api/render/cancel" && req.method === "POST") {
          // Kill the replayed child (R16 §60). The exit handler above still
          // runs and clears `renderChild`; the flag lets the status say
          // "cancelled" instead of dressing a deliberate stop as a failure.
          if (!renderChild) return send(409, { error: "no render is running" });
          renderCancelled = true;
          renderChild.kill();
          return send(202, { ok: true });
        }

        if (url.pathname === "/api/render/status" && req.method === "GET") {
          return send(200, {
            running: renderChild !== null,
            exitCode: renderExit,
            lines: renderLines,
            startedAt: renderStartedAt,
            cancelled: renderCancelled,
          });
        }

        if (url.pathname === "/api/reveal-output" && req.method === "POST") {
          // Show the finished render in the file manager (2026-08-18). The
          // path comes from command.json's recorded out and NOWHERE else —
          // the request body is deliberately never read. The security stance
          // at the top of this file: this server binds locally, but an
          // endpoint that reveals (and one day might do more to) a
          // client-named path is the same door as spawning a client-supplied
          // command.
          if (!workdir) return send(409, { error: "no workdir open" });
          const cmd = await readCommandRecord();
          const out = cmd === null ? null : recordedOutPath(cmd);
          if (out === null) {
            return send(412, { error: "no recorded output path in this workdir" });
          }
          if (!existsSync(out)) {
            // Recorded but not rendered yet (or moved since) — a 404 the
            // page treats as "nothing to show", not a failure.
            return send(404, { error: `no output at ${out} yet` });
          }
          (opts.reveal ?? revealInFileManager)(out);
          return send(200, { ok: true, path: out });
        }

        if (url.pathname === "/api/overrides" && req.method === "PUT") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = OverrideDocSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          // NO `.bak` HERE, and that is a decision, not an omission (final
          // review, Important 5). This write is safe without one only because
          // it ROUND-TRIPS: whatever the editor loaded, it saves back, plus
          // the change the user just made. §137 briefly broke that property —
          // `migrateLoadedDoc` stripped the caption edits the migration could
          // not place before `edits.load` (which also clears undo), so the
          // first save after opening a legacy project deleted them
          // permanently. The fix is in `migrateLoadedDoc`, which now keeps
          // them, rather than here.
          //
          // Adding produce's `.bak` to this handler was the other option and
          // is actively worse: `overrides.json.bak` is single-generation and
          // SHARED with produce's write, so a routine ⌘S would spend the one
          // the user's pre-cut save is sitting in — which on the §137 field
          // workdir is the only artefact their deleted split half can ever be
          // recovered from (`legacySplitId`). That is the review's own
          // Critical 2 reintroduced through the editor.
          //
          // Atomic: the producer may read this file at any moment, and a
          // half-written document would be worse than a stale one.
          const tmp = `${overridesPath()}.tmp`;
          await writeFile(tmp, JSON.stringify(parsed.data, null, 2));
          await rename(tmp, overridesPath());
          return send(200, { ok: true });
        }

        if (url.pathname === "/api/thumbnail" && req.method === "GET") {
          // The panel's one status call (2026-08-17): availability, the
          // concept to prefill, and where the current image is. All reads —
          // the panel owns no state on the server.
          if (!workdir) return send(409, { error: "no workdir open" });
          const cmd = await readCommandRecord();
          const approved = await readApprovedConcept();
          const approvedSkip = approved !== null && "skip" in approved;
          let concept: ThumbnailConcept | null = approved !== null && !("skip" in approved) ? approved : null;
          if (concept === null) {
            // No approval on file — prefill from the newest concept cache, so
            // the panel starts from what the last produce actually prompted
            // with. Opportunistic: a corrupt cache is skipped, never a 500.
            const names = (await readdir(workdir)).filter(
              (n) =>
                n.startsWith("thumbnail-concept-") &&
                n.endsWith(".json") &&
                n !== THUMBNAIL_APPROVED_BASENAME,
            );
            const byNewest = names
              .map((n) => join(workdir!, n))
              .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
            for (const cache of byNewest) {
              try {
                const parsed = ThumbnailConceptSchema.safeParse(
                  JSON.parse(await readFile(cache, "utf8")),
                );
                if (parsed.success) {
                  concept = parsed.data;
                  break;
                }
              } catch {
                // skip a corrupt cache file
              }
            }
          }
          const image = await currentThumbnailImage();
          const key = process.env.GEMINI_API_KEY;
          const state = thumbnailPanelState({
            commandArgs: cmd?.args ?? null,
            cfg: (opts.loadCfg ?? loadConfig)(),
            hasKey: key !== undefined && key !== "",
            approvedSkip,
            hasConcept: concept !== null,
            hasImage: image !== null,
            portraitExists: existsSync,
            ...(portraitOverridePath(workdir) !== null
              ? { overridePortraitPath: portraitOverridePath(workdir)! }
              : {}),
          });
          return send(200, {
            status: state.status,
            ...(state.reason !== undefined ? { reason: state.reason } : {}),
            concept,
            // mtime as the ts so the URL changes exactly when the file does —
            // the panel appends it verbatim and the browser cache stays out
            // of the way.
            imageUrl:
              image !== null
                ? `/api/thumbnail/image?ts=${Math.round(statSync(image).mtimeMs)}`
                : null,
            model: state.model,
            // The swap strip's state: which portrait a render would use and
            // where to preview it. Built from the SAME resolution the state
            // above ran, via portraitResponse's existence check.
            portrait: portraitResponse(
              state.portraitPath !== undefined && state.portraitSource !== undefined
                ? { path: state.portraitPath, source: state.portraitSource }
                : undefined,
            ),
          });
        }

        if (url.pathname === "/api/thumbnail/image" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const image = await currentThumbnailImage();
          if (image === null) return send(404, { error: "no thumbnail image" });
          // Whole-file read rather than sendFile: a thumbnail is ~1-2MB and
          // this response wants a no-store header — a regenerate REPLACES the
          // file behind a URL the panel busts with ?ts, and a cached 200
          // would show the old image against the new ts on some proxies.
          const bytes = await readFile(image);
          res.writeHead(200, {
            "content-type": "image/png",
            "cache-control": "no-store",
            "content-length": String(bytes.length),
          });
          res.end(bytes);
          return;
        }

        if (url.pathname === "/api/thumbnail/portrait-image" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const resolved = await resolveServerPortrait();
          if (resolved === undefined || !existsSync(resolved.path)) {
            return send(404, { error: "no portrait resolved for this project" });
          }
          // Whole-file read + no-store, the thumbnail image endpoint's exact
          // posture: a swap REPLACES the file behind a URL the panel busts
          // with ?ts, and a cached 200 would show the old face.
          const bytes = await readFile(resolved.path);
          res.writeHead(200, {
            "content-type": portraitMimeType(resolved.path) ?? "application/octet-stream",
            "cache-control": "no-store",
            "content-length": String(bytes.length),
          });
          res.end(bytes);
          return;
        }

        if (url.pathname === "/api/thumbnail/portrait" && req.method === "POST") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({ data: z.string().min(1), mimeType: z.string() })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: "expected { data: base64, mimeType }" });
          // The extension comes from the SAME table portraitMimeType reads,
          // so an accepted upload can never later be an "unsupported portrait
          // format" skip. The 400 names the accepted set — the exact-set
          // posture the CLI's own skip message uses.
          const ext = portraitExtensionForMime(parsed.data.mimeType);
          if (ext === undefined) {
            const accepted = [...new Set(Object.values(PORTRAIT_MIME_TYPES))].join(", ");
            return send(400, {
              error: `unsupported portrait mimeType "${parsed.data.mimeType}" — accepted: ${accepted}`,
            });
          }
          const bytes = Buffer.from(parsed.data.data, "base64");
          if (bytes.length === 0) return send(400, { error: "portrait data decoded to zero bytes" });
          if (bytes.length > PORTRAIT_MAX_BYTES) {
            return send(400, {
              error: `portrait too large (${(bytes.length / (1024 * 1024)).toFixed(1)}MB) — the override is capped at 15MB`,
            });
          }
          // ONE override, ever: drop any other-extension override BEFORE the
          // write, not after — in the between-window the resolution falls back
          // to the flag/config portrait, which beats portraitOverridePath's
          // table-order pick serving the STALE face next to the new one.
          for (const other of Object.keys(PORTRAIT_MIME_TYPES)) {
            if (other === ext) continue;
            const stale = join(workdir, `${PORTRAIT_OVERRIDE_BASENAME}.${other}`);
            if (existsSync(stale)) await unlink(stale);
          }
          // Atomic like the overrides write: a produce replay may resolve the
          // portrait at any moment, and half a face is worse than the old one.
          const dest = join(workdir, `${PORTRAIT_OVERRIDE_BASENAME}.${ext}`);
          const tmp = `${dest}.tmp`;
          await writeFile(tmp, bytes);
          await rename(tmp, dest);
          // No auto-regenerate: an image call costs money, and swap → edit
          // text → ONE Regenerate is the intended loop. The panel just
          // updates its strip from this response.
          return send(200, { ok: true, portrait: portraitResponse({ path: dest, source: "override" }) });
        }

        if (url.pathname === "/api/thumbnail/portrait" && req.method === "DELETE") {
          if (!workdir) return send(409, { error: "no workdir open" });
          // Every extension, not just the resolved one — a hand-copied second
          // override must not survive a "Use default".
          for (const ext of Object.keys(PORTRAIT_MIME_TYPES)) {
            const path = join(workdir, `${PORTRAIT_OVERRIDE_BASENAME}.${ext}`);
            if (existsSync(path)) await unlink(path);
          }
          // Respond with the re-resolved state — the flag/config fallback the
          // project now renders with, or null when there never was one.
          return send(200, { ok: true, portrait: portraitResponse(await resolveServerPortrait()) });
        }

        if (url.pathname === "/api/thumbnail/regenerate" && req.method === "POST") {
          if (!workdir) return send(409, { error: "no workdir open" });
          // An image call costs money — one at a time, a second is a 409
          // like a second render.
          if (thumbnailBusy) return send(409, { error: "a thumbnail generation is already running" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({ concept: ThumbnailConceptSchema })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          // The §35 word cap, thumbnailStep's exact treatment via the shared
          // helper — the capped text is what the approval file, the prompt
          // AND the image cache key all hold.
          const concept: ThumbnailConcept = {
            ...parsed.data.concept,
            overlayText: approvedOverlayText(parsed.data.concept.overlayText),
          };
          const cmd = await readCommandRecord();
          const key = process.env.GEMINI_API_KEY;
          const state = thumbnailPanelState({
            commandArgs: cmd?.args ?? null,
            cfg: (opts.loadCfg ?? loadConfig)(),
            hasKey: key !== undefined && key !== "",
            // Only availability matters here — a skip file does not block a
            // regenerate (writing the approved concept below REPLACES the
            // skip, which is exactly what the user is asking for), and the
            // has-concept/has-image distinction is a GET-only nicety.
            approvedSkip: false,
            hasConcept: true,
            hasImage: true,
            portraitExists: existsSync,
            // The swapped face rides the same resolution here as the GET —
            // regenerating with the config headshot after a swap would be
            // the panel lying about its own strip.
            ...(portraitOverridePath(workdir) !== null
              ? { overridePortraitPath: portraitOverridePath(workdir)! }
              : {}),
          });
          if (state.status === "unavailable") {
            // Precondition, not a generation failure — 412 like a render
            // without command.json.
            return send(412, {
              error:
                `thumbnail unavailable (${state.reason}) — it needs a produce run with ` +
                "--youtube, a portrait photo and GEMINI_API_KEY in the environment",
            });
          }
          const portraitPath = state.portraitPath!;
          const mimeType = portraitMimeType(portraitPath);
          if (mimeType === undefined) {
            return send(412, {
              error: `unsupported portrait format "${portraitPath}" — use png, jpg, jpeg or webp`,
            });
          }
          // Persist the edited concept BEFORE generating (the approval-file
          // contract): the edit is the user's decision, and it must survive
          // both a failed generation and every future CLI replay —
          // thumbnailStep reads this file verbatim and never asks a model
          // again. Atomic like the overrides write: produce may read it at
          // any moment.
          const tmp = `${approvedConceptPath()}.tmp`;
          await writeFile(tmp, JSON.stringify(concept, null, 2));
          await rename(tmp, approvedConceptPath());
          thumbnailBusy = true;
          try {
            const portraitBytes = await readFile(portraitPath);
            let bytes: Uint8Array;
            try {
              bytes = await (opts.generateThumbnail ?? generateThumbnailImage)({
                apiKey: key!,
                model: state.model,
                prompt: buildThumbnailPrompt(concept, true),
                portrait: { data: portraitBytes.toString("base64"), mimeType },
              });
            } catch (err) {
              // 200 with ok:false — the panel shows this inline, and the API
              // message rides VERBATIM (§132 posture: the model slug is
              // user-specified, its rejection is deterministic, no
              // paraphrase). The approved concept above is already on disk.
              return send(200, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            // The same cache name thumbnailStep would compute for this exact
            // concept, so a later produce replay is a cache hit, not a second
            // paid call — then the destination copy, when an out is recorded.
            const cache = join(
              workdir,
              thumbnailImageCacheName(
                state.model,
                concept,
                createHash("sha1").update(portraitBytes).digest("hex"),
              ),
            );
            await writeFile(cache, bytes);
            const dest = await thumbnailDestPath();
            if (dest !== null) await copyFile(cache, dest);
            return send(200, { ok: true, imageUrl: `/api/thumbnail/image?ts=${Date.now()}` });
          } finally {
            thumbnailBusy = false;
          }
        }

        if (url.pathname === "/api/youtube" && req.method === "GET") {
          // The SEO panel's one status call (2026-08-17): the pack to
          // prefill and where the markdown lands. All reads — the panel owns
          // no state on the server.
          if (!workdir) return send(409, { error: "no workdir open" });
          const pack = await currentYoutubePack();
          return send(200, {
            available: pack !== null,
            // no-pack is the ONE reason: the run never generated metadata
            // (no --youtube, no provider, or the call failed) — the panel
            // copy names the fix.
            ...(pack === null ? { reason: "no-pack" as const } : {}),
            pack,
            mdPath: await recordedArtifactPath(".youtube.md"),
          });
        }

        if (url.pathname === "/api/youtube" && req.method === "PUT") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({ pack: YoutubePackSchema })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          // generateYoutubePack's own post-parse guard applied to the edit:
          // the schema cannot express the 500-char joined cap, and dropping
          // tags from the end is cheaper than refusing the whole save.
          const pack: YoutubePack = {
            ...parsed.data.pack,
            tags: trimTagsToLimit(parsed.data.pack.tags),
          };
          // The approval-file contract (the thumbnail regenerate above): the
          // edit is the user's decision, and produce's Y2 block reads this
          // file verbatim instead of ever asking a model again. Atomic like
          // the overrides write — produce may read it at any moment.
          const tmp = `${approvedPackPath()}.tmp`;
          await writeFile(tmp, JSON.stringify(pack, null, 2));
          await rename(tmp, approvedPackPath());
          // Rewrite the paste-ready markdown NOW when the recorded out says
          // where it lives; skipped silently otherwise, with mdPath: null as
          // the response's note — the file regenerates on the next produce
          // from the approved pack anyway.
          const mdPath = await recordedArtifactPath(".youtube.md");
          if (mdPath !== null) await writeFile(mdPath, formatYoutubeMarkdown(pack));
          return send(200, { ok: true, mdPath });
        }

        if (url.pathname === "/api/youtube/generate" && req.method === "POST") {
          // Generate the pack ON DEMAND (2026-08-29): a render produced
          // without --youtube has no caption pack, and the publish modal
          // dead-ended on "run produce with --youtube" — a full re-produce
          // just to buy one LLM call. This writes the same CACHE file
          // produce's Y2 block would have, never the approved file: approval
          // stays the user's explicit act (PUT /api/youtube), and the user
          // still reviews the captions before anything sends.
          if (!workdir) return send(409, { error: "no workdir open" });
          // An LLM call costs money — one at a time, a second is a 409 like
          // a second caption rewrite.
          if (packGenBusy) {
            return send(409, { error: "a caption-pack generation is already running" });
          }
          // Lenient transcript read but a 412 when it yields nothing — the
          // /api/publish/regenerate posture, same reason: a pack with no
          // transcript would be invented metadata. The words joined raw is
          // the honest input the server has (regenerate made the same call);
          // produce's stamped transcript needs the cut map, which only a
          // produce run holds — the prompt tolerates plain text, the model
          // just gets no measured chapters worth trusting.
          // What the viewer hears (`heardWords`), not the whole-source cache.
          const words = await heardWords(workdir);
          let lastWordEnd: number | null = null;
          for (const w of words) {
            if (w.end !== undefined) lastWordEnd = Math.max(lastWordEnd ?? 0, w.end);
          }
          if (words.length === 0) {
            return send(412, {
              error:
                "no transcript in this workdir — the pack would have nothing to ground " +
                "against; re-run `ossclip produce`.",
            });
          }
          // The prompt's runtime ceiling: the output duration produce
          // measured (render-props.json), else the transcript's last word
          // end — source-clock, but the honest number available, and a
          // raw-text transcript gets no measured chapters anyway.
          let durationSec: number | null = null;
          try {
            const props = JSON.parse(await readFile(propsPath(), "utf8")) as {
              outputDurationSec?: unknown;
            };
            if (
              typeof props.outputDurationSec === "number" &&
              Number.isFinite(props.outputDurationSec) &&
              props.outputDurationSec > 0
            ) {
              durationSec = props.outputDurationSec;
            }
          } catch {
            // corrupt props — the transcript fallback below
          }
          if (durationSec === null && lastWordEnd !== null && lastWordEnd > 0) {
            durationSec = lastWordEnd;
          }
          if (durationSec === null) {
            return send(412, {
              error: "cannot determine the video's duration — re-run `ossclip produce`.",
            });
          }
          const cmd = await readCommandRecord();
          const cfg = (opts.loadCfg ?? loadConfig)();
          // The editorial steer produce would have used: the recorded flags
          // first, then produce's own defaults when a flag is absent —
          // intent has none, audience falls back to the config's `audience`
          // (produce.ts's typed read: typeof, never truthiness).
          const intent = lastFlagValue(cmd?.args ?? [], ["--intent"]);
          const audience =
            lastFlagValue(cmd?.args ?? [], ["--audience"]) ??
            (typeof cfg.audience === "string" ? cfg.audience : undefined);
          // hook/coverText come from the beat sheet in produce; a produce
          // run that planned left its sheet cached in the workdir. The
          // shipped cover headline (cover.json, possibly the user's own
          // words) backstops coverText. All optional — buildYoutubePrompt
          // omits absent lines, exactly as a no-beat-sheet produce does.
          let hook: string | undefined;
          let coverText: string | undefined;
          const beatCache = await newestWorkdirFile(
            (n) => n.startsWith("beatsheet-") && n.endsWith(".json"),
          );
          if (beatCache !== null) {
            try {
              const sheet = JSON.parse(await readFile(beatCache, "utf8")) as {
                hook?: unknown;
                coverText?: unknown;
              };
              if (typeof sheet.hook === "string" && sheet.hook.trim().length > 0) {
                hook = sheet.hook;
              }
              if (typeof sheet.coverText === "string" && sheet.coverText.trim().length > 0) {
                coverText = sheet.coverText;
              }
            } catch {
              // a corrupt cache loses a steer line, never the generation
            }
          }
          if (coverText === undefined) {
            const provenance = await readCoverProvenance(workdir);
            if (provenance !== null && provenance.text.trim().length > 0) {
              coverText = provenance.text;
            }
          }
          // Env fresh per press, then the caption regenerate's provider
          // resolution verbatim — the same "which LLM does this project
          // use" question with the same three-rung answer.
          if (opts.publishEnv === undefined) loadEnvFiles();
          const env = opts.publishEnv ?? process.env;
          const usagePath = join(workdir, "usage.json");
          let usageLog: unknown = null;
          try {
            usageLog = JSON.parse(await readFile(usagePath, "utf8"));
          } catch {
            // no log yet — the resolution falls through to the pin/detection
          }
          const resolved = captionRegenProvider({
            usageLog,
            commandArgs: cmd?.args ?? null,
            env,
            hasBin: (bin) => binOnPath(bin, env),
          });
          if (resolved.status === "unavailable") {
            return send(412, { error: resolved.reason });
          }
          const provider = (opts.makeLlmProvider ?? createProvider)(resolved.provider);
          packGenBusy = true;
          try {
            let pack: YoutubePack;
            try {
              pack = await generateYoutubePack(provider, {
                transcriptText: words.map((w) => w.text).join(" "),
                ...(intent !== undefined ? { intent } : {}),
                ...(hook !== undefined ? { hook } : {}),
                ...(coverText !== undefined ? { coverText } : {}),
                ...(audience !== undefined ? { audience } : {}),
                durationSec,
              });
            } catch (err) {
              // 200 with ok:false, the caption regenerate's posture: a
              // provider failure is a sentence the panel shows VERBATIM,
              // never a dead 500. Nothing is cached (§106).
              return send(200, { ok: false, error: err instanceof Error ? err.message : String(err) });
            }
            const pricing = cfg.pricing ?? {};
            // The spend is real, so it survives the session — the caption
            // regenerate's append, atomically.
            const nextLog = appendUsageRun(
              usageLog,
              { at: new Date().toISOString(), records: provider.usage },
              pricing,
            );
            const usageTmp = `${usagePath}.tmp`;
            await writeFile(usageTmp, JSON.stringify(nextLog, null, 2));
            await rename(usageTmp, usagePath);
            // A `youtube-<key>.json` cache, keyed on the provider asked like
            // produce's Y2 write — deliberately NOT produce's exact key: that
            // key hashes the cut map's spans and the stamped transcript,
            // which only a produce run holds, and matching it would falsely
            // claim cache identity with an answer built from different
            // inputs. mtime is what makes this pack current: both
            // currentYoutubePack and loadPublishPack sort caches newest
            // first. Atomic like the approved-pack write.
            const key = createHash("sha1")
              .update(
                JSON.stringify([
                  YOUTUBE_PROMPT_VERSION,
                  resolved.provider,
                  intent ?? "",
                  audience ?? "",
                  words.map((w) => w.text),
                ]),
              )
              .digest("hex")
              .slice(0, 8);
            const packPath = join(workdir, `youtube-${key}.json`);
            const packTmp = `${packPath}.tmp`;
            await writeFile(packTmp, JSON.stringify(pack, null, 2));
            await rename(packTmp, packPath);
            return send(200, { ok: true, usage: formatUsageLine(provider.usage, pricing) });
          } finally {
            packGenBusy = false;
          }
        }

        // ---- Storyboard (storyboard design §10; plan Task 4; §168) ---------
        // The plan table's three endpoints: read it, apply one author edit,
        // and "Plan again". The rules are in apps/cli/src/storyboard/ and
        // tested there; these routes only gather what the server alone can
        // derive (the served words, the live clock, the provider). A
        // `storyboard.json` that fails its schema is a 500 with
        // `StoryboardFileError`'s message, naming the file and the first
        // problem, and is never rewritten (Review Focus 4).
        if (url.pathname === "/api/storyboard" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          let sb: Storyboard | null;
          let drawn: Record<string, DrawnShot> = {};
          const detail: Record<string, ShotDetail> = {};
          try {
            sb = loadStoryboard(workdir);
            // A history that does not parse is an error here too, not "not
            // drawn": the table would show a drawn shot as a plain row.
            if (sb !== null) drawn = drawnShots(workdir, sb);
            // The shot view's data (§169), read through `peekShot` as
            // `drawn` is: a running draw's version is left alone.
            for (const s of sb?.shots ?? []) {
              const d = shotDetail(workdir, s.id);
              if (d !== null) detail[s.id] = d;
            }
          } catch (err) {
            return send(500, { error: err instanceof Error ? err.message : String(err) });
          }
          return send(200, { storyboard: sb, drawn, detail, job: storyboardJobs.state() });
        }

        if (url.pathname === "/api/storyboard/edit" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          const parsed = StoryboardEditSchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          // The count the editor's table indexes; no transcript is 0 words,
          // so a span edit is refused with that count in its message.
          const wordCount = (await servedWords(dir))?.length ?? 0;
          // Read before the busy check, the one await this edit may need: a
          // drop, restore or unapprove of an approved shot replays it.
          const cmd = await readRecordedCommand(dir);
          // From the busy check to the save nothing awaits, so a plan either
          // starts after this edit is on disk or this edit sees it running.
          // A plan job only: the plan saves the table it loaded plus the
          // merge, and an edit saved during the call would be overwritten by
          // it. A draw reads the table per shot, so the author may still
          // reword or drop a later shot while earlier ones draw.
          if (storyboardJobs.state().job?.kind === "plan") {
            return send(409, { ok: false, error: "Plan again is running: edit the table once it has finished" });
          }
          let sb: Storyboard | null;
          try {
            sb = loadStoryboard(dir);
          } catch (err) {
            return send(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          if (sb === null) return send(409, { ok: false, error: "this project has no storyboard.json to edit" });
          // A drop, restore or unapprove of an APPROVED shot changes what the
          // video holds, and only produce writes production.json, so it
          // starts the sync run (plan B2a Task 4; design §8 "The author
          // drops the shot"). Refused when that run cannot start: saved
          // without it, a later Render would pin the old scenes and carry
          // the shot's clip forward.
          const edit = parsed.data;
          const replays =
            (edit.op === "drop" || edit.op === "restore" || edit.op === "unapprove") &&
            sb.shots.find((s) => s.id === edit.id)?.approval !== undefined;
          if (replays) {
            if (storyboardJobRunning()) {
              return send(409, { ok: false, error: `${STORYBOARD_JOB_BUSY}: change an approved shot once it has finished` });
            }
            if (renderChild) {
              return send(409, { ok: false, error: "a render is running: change an approved shot once it has finished" });
            }
            if (cmd === null) {
              return send(412, {
                ok: false,
                error: "no usable command.json in this workdir, so the video cannot be updated — run `ossclip produce` once from the terminal",
              });
            }
          }
          let next: Storyboard;
          try {
            next = applyStoryboardEdit(sb, edit, wordCount);
          } catch (err) {
            if (err instanceof StoryboardEditError) return send(400, { ok: false, error: err.message });
            throw err;
          }
          saveStoryboard(dir, next);
          if (replays && cmd !== null) {
            spawnRecordedRun(cmd, storyboardSyncArgs(healRecordedProduceArgs(cmd.args), next.assetsDir), dir);
            return send(200, { ok: true, storyboard: next, replay: true });
          }
          return send(200, { ok: true, storyboard: next });
        }

        if (url.pathname === "/api/storyboard/plan" && req.method === "POST") {
          // A storyboard job of one unit (§169): 409 busy and 412 when an
          // input or the provider is missing, all answered before the job
          // starts; then a 202, and the call, its failure, its result and
          // its usage are the job's (`GET /api/storyboard/job`). As a
          // request held open for the call it lived in the panel, and a
          // closed panel lost both the loader and the result.
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          // Not during a draw or an approve, nor a second plan (§169;
          // Review Focus 5: a double-click must not buy two calls): the plan
          // saves the table it loaded, and a job saves an approval into it.
          if (storyboardJobRunning()) return send(409, { ok: false, error: STORYBOARD_JOB_BUSY });
          // Held for the whole job: a project switched from the page
          // mid-call must not receive this project's plan.
          const dir = workdir;
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          const words = await servedWords(dir);
          if (words === null || words.length === 0) {
            return send(412, { ok: false, error: "no transcript in this workdir — re-run `ossclip produce`." });
          }
          const clock = await heardCut(dir, words);
          if (clock === null) {
            return send(412, {
              ok: false,
              error: "render-props.json has no kept spans to measure shots on — re-run `ossclip produce`.",
            });
          }
          const frame = z
            .object({ settings: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }) })
            .safeParse(JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")));
          if (!frame.success) {
            return send(412, { ok: false, error: "render-props.json has no frame size — re-run `ossclip produce`." });
          }
          // The pack generate's provider resolution, verbatim.
          if (opts.publishEnv === undefined) loadEnvFiles();
          const env = opts.publishEnv ?? process.env;
          let usageLog: unknown = null;
          try {
            usageLog = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
          } catch {
            // no log yet — the resolution falls through to the pin/detection
          }
          const cmd = await readRecordedCommand(dir);
          const resolved = captionRegenProvider({
            usageLog,
            commandArgs: cmd?.args ?? null,
            env,
            hasBin: (bin) => binOnPath(bin, env),
          });
          if (resolved.status === "unavailable") return send(412, { ok: false, error: resolved.reason });
          // The recorded `--llm-model`, so a plan and its drawings share a model (§169).
          const model = recordedLlmModel(cmd?.args ?? null);
          const started = startStoryboardJob(dir, "plan", ["plan"], async (_id, ctx, made) => {
            // The table as it is when the job starts, not as the checks above
            // read it: they awaited, and an edit saved meanwhile would be
            // overwritten by the plan's save. Nothing awaits between the
            // job's start and this read, and from the start every edit is
            // refused, so the plan merges into exactly what is on disk.
            const current = storyboardTable(dir);
            if (!current.ok) return { ok: false, error: current.error };
            // Counted on the job's line and kept in `made`, so the job's end
            // appends this call's usage (`appendJobUsage`), as a draw's.
            const provider = jobProviderFactory(ctx, made)(resolved.provider, model);
            // A throw is the job's ok:false with its message (the runner
            // records it); `planAgain` saves last, so storyboard.json is as
            // it was.
            const result = await planAgain(
              {
                workdir: dir,
                storyboard: current.value,
                words,
                cut: clock.cut,
                wordTimes: clock.wordTimes,
                outputDurationSec: clock.outputDurationSec,
                frame: frame.data.settings,
                provider,
              },
              { log: ctx.log },
            );
            const pricing = (opts.loadCfg ?? loadConfig)().pricing ?? {};
            ctx.setPlan({ changes: result.changes, usage: formatUsageLine(provider.usage, pricing) });
            return { ok: true };
          });
          return send(started.code, started.body);
        }

        // ---- Storyboard jobs (storyboard design §6-§10; plan B2a Task 4; §169)
        // Draw, redraw, preview and approve, one job at a time, each started
        // with a 202 and followed through `GET /api/storyboard/job`. Every
        // input the server alone can derive (the live cut, the live theme,
        // the provider) is gathered and checked BEFORE the job starts, so
        // a missing one is a 412 the panel can show, not a failed shot. A
        // provider failure is the shot's `ok: false` in the job, never a 500
        // (Global Constraints). The work is runDraw's and approveShot's.
        if (url.pathname === "/api/storyboard/job" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          return send(200, storyboardJobs.state());
        }

        if (url.pathname === "/api/storyboard/cancel" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          // Ends the job after the shot it is on; a draw also stops before its
          // next LLM call (runDraw's `shouldStop`), and an approve's clip
          // render is cancelled.
          // Not a plan (§169): it is one call, which nothing can stop midway,
          // and `stopping` set under it would read as a stop that never came
          // while the plan still saves its table.
          if (storyboardJobs.state().job?.kind === "plan") {
            return send(409, { ok: false, error: "Plan again is one call and cannot be stopped" });
          }
          if (!storyboardJobs.stop()) return send(409, { ok: false, error: "no storyboard job is running" });
          return send(202, { ok: true });
        }

        if (url.pathname === "/api/storyboard/draw" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          const parsed = StoryboardDrawBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          const busy = storyboardBusy();
          if (busy !== null) return send(409, { ok: false, error: busy });
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          for (const id of parsed.data.ids) {
            const shot = keptShot(table.value, id);
            if (!shot.ok) return send(shot.code, { ok: false, error: shot.error });
          }
          const cut = await storyboardCut(dir);
          if (!cut.ok) return send(cut.code, { ok: false, error: cut.error });
          const project = await storyboardProject(dir);
          if (!project.ok) return send(project.code, { ok: false, error: project.error });
          const llm = await storyboardProviderName(dir);
          if (!llm.ok) return send(llm.code, { ok: false, error: llm.error });
          // Checked again: the gathering above awaited, and Plan again may
          // have started since. From here to the start nothing awaits.
          const busyNow = storyboardBusy();
          if (busyNow !== null) return send(409, { ok: false, error: busyNow });
          const { words, clock } = cut.value;
          const started = startStoryboardJob(dir, "draw", parsed.data.ids, async (id, ctx, made) => {
            // The table as it is when this shot's turn comes: the author may
            // reword or drop a later shot while earlier ones draw.
            const sb = loadStoryboard(dir);
            const shot = sb?.shots.find((s) => s.id === id);
            if (sb === null || shot === undefined || !shot.kept) {
              return { ok: false, error: `shot ${id} is no longer a kept shot of the storyboard` };
            }
            const h = peekShot(dir, id);
            const drawn = h !== null && h.draft !== null;
            // A drawn shot is drawn again only when its idea changed since
            // ("Draw again", design §10): a draft of this idea is the
            // author's to change with a note, and a second first draft
            // would pay for a drawing they did not ask for (AG3).
            if (drawn && versionIdea(h, h.draft!) === shot.idea) {
              ctx.log(`  ${id} is drawn from this idea already (draft v${h.draft}); skipped`);
              return { ok: true };
            }
            const durationSec = shotLengthSec(shot, clock.wordTimes);
            if (durationSec === null) return { ok: false, error: "every word of this shot is cut" };
            const result = await storyboardDraw(
              {
                workdir: dir,
                shot: id,
                llm: llm.value.name,
                ...(llm.value.model !== undefined ? { llmModel: llm.value.model } : {}),
                mode: {
                  kind: "idea",
                  idea: shot.idea,
                  spokenLine: shotSpokenLine(shot, words, (i) => !clock.cut.has(i)),
                  durationSec,
                  ...(sb.assetsDir !== undefined ? { assetsDir: sb.assetsDir } : {}),
                  ...(drawn ? { again: true as const } : {}),
                },
                shouldStop: ctx.shouldStop,
                project: project.value,
              },
              { createProvider: jobProviderFactory(ctx, made), log: ctx.log },
            );
            return result.ok ? { ok: true } : { ok: false, error: drawFailure(dir, id, result) };
          });
          return send(started.code, started.body);
        }

        if (url.pathname === "/api/storyboard/note" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          const parsed = StoryboardNoteBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          const busy = storyboardBusy();
          if (busy !== null) return send(409, { ok: false, error: busy });
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          const shot = keptShot(table.value, parsed.data.id);
          if (!shot.ok) return send(shot.code, { ok: false, error: shot.error });
          if (peekShot(dir, parsed.data.id)?.draft == null) {
            return send(409, { ok: false, error: `shot ${parsed.data.id} has no draft for a note to change: draw it first` });
          }
          const project = await storyboardProject(dir);
          if (!project.ok) return send(project.code, { ok: false, error: project.error });
          const llm = await storyboardProviderName(dir);
          if (!llm.ok) return send(llm.code, { ok: false, error: llm.error });
          const busyNow = storyboardBusy();
          if (busyNow !== null) return send(409, { ok: false, error: busyNow });
          const { id, text } = parsed.data;
          // A note redraws the draft only (design §6): the approved clip, if
          // any, stays in the video until the new draft is approved.
          const started = startStoryboardJob(dir, "redraw", [id], async (_id, ctx, made) => {
            const result = await storyboardDraw(
              { workdir: dir, shot: id, llm: llm.value.name, ...(llm.value.model !== undefined ? { llmModel: llm.value.model } : {}), mode: { kind: "note", text }, shouldStop: ctx.shouldStop, project: project.value },
              { createProvider: jobProviderFactory(ctx, made), log: ctx.log },
            );
            return result.ok ? { ok: true } : { ok: false, error: drawFailure(dir, id, result) };
          });
          return send(started.code, started.body);
        }

        if (url.pathname === "/api/storyboard/preview" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          const parsed = StoryboardShotBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          const busy = storyboardBusy();
          if (busy !== null) return send(409, { ok: false, error: busy });
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          const shot = keptShot(table.value, parsed.data.id);
          if (!shot.ok) return send(shot.code, { ok: false, error: shot.error });
          if (peekShot(dir, parsed.data.id)?.draft == null) {
            return send(409, { ok: false, error: `shot ${parsed.data.id} has no draft to preview: draw it first` });
          }
          const project = await storyboardProject(dir);
          if (!project.ok) return send(project.code, { ok: false, error: project.error });
          const busyNow = storyboardBusy();
          if (busyNow !== null) return send(409, { ok: false, error: busyNow });
          const { id } = parsed.data;
          // No LLM call (design §7), so no provider is resolved; the factory
          // is passed only because the seam's shape has one.
          const started = startStoryboardJob(dir, "preview", [id], async (_id, ctx, made) => {
            const result = await storyboardDraw(
              { workdir: dir, shot: id, mode: { kind: "preview" }, project: project.value },
              { createProvider: jobProviderFactory(ctx, made), log: ctx.log },
            );
            return result.ok ? { ok: true } : { ok: false, error: "the preview did not render" };
          });
          return send(started.code, started.body);
        }

        if (url.pathname === "/api/storyboard/draft" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          const parsed = StoryboardDraftBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          // A job writes this record (a draw sets its draft), so the two
          // never overlap; nothing awaits from here to the save.
          if (storyboardJobRunning()) return send(409, { ok: false, error: STORYBOARD_JOB_BUSY });
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          const { id, version } = parsed.data;
          if (!table.value.shots.some((s) => s.id === id)) {
            return send(400, { ok: false, error: `there is no shot ${id} in the storyboard` });
          }
          // `loadShot`, the writer's read: it discards what an interrupted
          // draw left before this record is written back (design §9).
          const h = loadShot(dir, id);
          const v = h?.versions.find((x) => x.n === version);
          if (h === null || v === undefined || v.result !== "ok") {
            return send(400, {
              ok: false,
              error: `shot ${id} has no version ${version} that passed its checks; only such a version can be the draft (design §6)`,
            });
          }
          saveShot(dir, { ...h, draft: version });
          return send(200, { ok: true });
        }

        if (url.pathname === "/api/storyboard/approve" && req.method === "POST") {
          if (!workdir) return send(409, { ok: false, error: "no workdir open" });
          const dir = workdir;
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { ok: false, error: body.error });
          // `{ids}` is Approve all (2026-11-21), its own route body below;
          // anything else is the one-shot `{id}` path, parsed as it always was.
          if (typeof body.value === "object" && body.value !== null && "ids" in body.value) {
            const many = StoryboardApproveIdsBodySchema.safeParse(body.value);
            if (!many.success) return send(400, { ok: false, error: zodMessage(many.error) });
            const answer = await startApproveShots(dir, many.data.ids);
            return send(answer.code, answer.body);
          }
          const parsed = StoryboardShotBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { ok: false, error: zodMessage(parsed.error) });
          const busy = storyboardBusy();
          if (busy !== null) return send(409, { ok: false, error: busy });
          // The approval ends in the sync run, which is the render child.
          if (renderChild) return send(409, { ok: false, error: "a render is running: approve once it has finished" });
          const table = storyboardTable(dir);
          if (!table.ok) return send(table.code, { ok: false, error: table.error });
          const shot = keptShot(table.value, parsed.data.id);
          if (!shot.ok) return send(shot.code, { ok: false, error: shot.error });
          const h = peekShot(dir, parsed.data.id);
          if (h === null || h.draft === null) {
            return send(409, { ok: false, error: `shot ${parsed.data.id} has no draft to approve: draw it first` });
          }
          const cut = await storyboardCut(dir);
          if (!cut.ok) return send(cut.code, { ok: false, error: cut.error });
          // The length the cut gives the shot now (design §8 step 1).
          const durationSec = shotLengthSec(shot.value, cut.value.clock.wordTimes);
          if (durationSec === null) {
            return send(409, { ok: false, error: `every word of shot ${parsed.data.id} is cut: there is no moment to put its clip on` });
          }
          const project = await storyboardProject(dir);
          if (!project.ok) return send(project.code, { ok: false, error: project.error });
          if ((await readRecordedCommand(dir)) === null) {
            return send(412, {
              ok: false,
              error: "no usable command.json in this workdir, so the video cannot be updated — run `ossclip produce` once from the terminal",
            });
          }
          const busyNow = storyboardBusy();
          if (busyNow !== null) return send(409, { ok: false, error: busyNow });
          if (renderChild) return send(409, { ok: false, error: "a render is running: approve once it has finished" });
          const { id } = parsed.data;
          const wordCount = cut.value.words.length;
          const started = startStoryboardJob(dir, "approve", [id], async (_id, ctx) => {
            // The assets folder the draft was drawn with, not the table's:
            // the clip must match the stills the author approved from.
            const approval = await storyboardApprove(
              {
                workdir: dir,
                shotId: id,
                durationSec,
                project: project.value,
                ...(h.assetsDir !== undefined ? { assetsDir: h.assetsDir } : {}),
              },
              { shouldStop: ctx.shouldStop, log: ctx.log },
            );
            const cmd = await readRecordedCommand(dir);
            // From the load to the spawn nothing awaits, so an edit saved
            // during the render is in the table this approval is saved into.
            const sb = loadStoryboard(dir);
            if (sb === null) return { ok: false, error: "storyboard.json is gone: the approval was not saved" };
            const next = applyStoryboardEdit(sb, { op: "approve", id, approval }, wordCount);
            saveStoryboard(dir, next);
            ctx.log(`✓ ${id} approved: v${approval.version} at ${approval.durationSec} s`);
            if (cmd === null || renderChild) {
              return {
                ok: false,
                error: `approved, but the video was not updated: ${cmd === null ? "command.json is gone" : "a render is running"}; press Render`,
              };
            }
            spawnRecordedRun(cmd, storyboardSyncArgs(healRecordedProduceArgs(cmd.args), next.assetsDir), dir);
            ctx.setSynced();
            ctx.log("▸ updating the video");
            return { ok: true };
          });
          return send(started.code, started.body);
        }

        // ---- Publish (2026-08-26) -----------------------------------------
        // The server's FIRST outbound-network endpoints, against the
        // roadmap's "replay-only by deliberate design" posture — allowed
        // because all three gates hold: they exist behaviorally only when the
        // user configured their own Postiz instance (unconfigured → a hint,
        // never a control), they fire only on an explicit button press, and
        // the API key never reaches the browser — the server (already running
        // in the user's shell env) does the upload.
        if (url.pathname === "/api/publish" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const configured = resolvePublishConfig();
          if (!configured.ok) {
            return send(200, { configured: false, reason: configured.message });
          }
          const cmd = await readCommandRecord();
          const out = cmd ? recordedOutPath(cmd) : null;
          const pack = await currentYoutubePack();
          // Pre-flight duration for the panel, read leniently (the
          // /api/cleanup posture): a missing ffprobe or an unreadable render
          // degrades to null — the panel loses the gray-out, never the modal —
          // and POST re-checks the caps authoritatively anyway.
          let durationSec: number | null = null;
          if (out !== null && existsSync(out)) {
            try {
              durationSec = (await (opts.probeVideo ?? probe)(publishTools(), out)).duration;
            } catch {
              // degrade — the caps still apply server-side on POST
            }
          }
          let integrations: Array<{
            id: string;
            provider: string;
            name: string;
            caption: string;
            durationCapSec: number | null;
            sizeCapBytes: number | null;
          }> = [];
          try {
            const provider = createPostizProvider({
              baseUrl: configured.baseUrl,
              apiKey: configured.apiKey,
              fetchImpl: opts.publishFetch,
            });
            const targets = await provider.listTargets();
            integrations = targets.map((t) => ({
              ...t,
              // The caption the publish WOULD use — authored-else-derived —
              // so the panel previews truth, not a guess of it.
              caption: pack !== null ? captionForProvider(pack, t.provider) : "",
              // Null = no cap (limits.ts: absence means unlimited) — the
              // panel grays out a channel only against a cap that exists.
              durationCapSec: PLATFORM_DURATION_CAPS_SEC[t.provider] ?? null,
              // The platform's upload byte ceiling, same posture: null means
              // uncapped, a number means this channel gets its own smaller
              // delivery encode (limits.ts: Instagram's ~100MB URL-fetch cap).
              // Includes the `postizMaxUploadMb` ceiling — a channel under it
              // gets its own smaller encode like any capped platform.
              sizeCapBytes:
                sizeCapBytesFor(
                  t.provider,
                  postizUploadCapBytes((opts.loadCfg ?? loadConfig)().postizMaxUploadMb).capBytes,
                ) ?? null,
            }));
          } catch (err) {
            return send(200, {
              configured: true,
              reachable: false,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
          return send(200, {
            configured: true,
            reachable: true,
            integrations,
            packAvailable: pack !== null,
            outPathExists: out !== null && existsSync(out),
            durationSec,
            receipt: await readPublishReceipt(workdir),
          });
        }

        if (url.pathname === "/api/publish" && req.method === "POST") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const configured = resolvePublishConfig();
          if (!configured.ok) return send(412, { error: configured.message });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({
              integrationIds: z.array(z.string()).min(1),
              // ISO-8601, validated as a real FUTURE instant below — zod can
              // say "string", only a clock can say "future".
              at: z.string().optional(),
              // Per-integration caption overrides typed in the panel; absent
              // ids fall back to the pack's authored-else-derived caption.
              captions: z.record(z.string(), z.string()).optional(),
              force: z.boolean().optional(),
              // What uploads (the CLI's --delivery): auto (default) builds
              // the cached delivery encode, master sends the untouched render.
              delivery: z.enum(["auto", "master"]).optional(),
              // YouTube's privacy status (the CLI's --youtube-privacy),
              // spelled ONCE — the flag's own value list, so the panel and
              // the CLI can never accept different words. Absent leaves
              // buildPostsPayload's safe private default alone: until this
              // rode along, every panel publish landed private with no way
              // to say otherwise, and two videos the user believed were
              // published sat private on the channel (2026-08-29).
              youtubePrivacy: z.enum(YOUTUBE_PRIVACIES).optional(),
            })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          let when: { kind: "now" } | { kind: "at"; iso: string } = { kind: "now" };
          if (parsed.data.at !== undefined) {
            const ms = Date.parse(parsed.data.at);
            if (Number.isNaN(ms)) return send(400, { error: `not an ISO-8601 time: "${parsed.data.at}"` });
            if (ms <= Date.now()) return send(400, { error: `schedule time already passed: "${parsed.data.at}"` });
            when = { kind: "at", iso: new Date(ms).toISOString() };
          }
          const cmd = await readCommandRecord();
          const out = cmd ? recordedOutPath(cmd) : null;
          if (out === null || !existsSync(out)) {
            return send(412, { error: "no finished render to publish — render first" });
          }
          const pack = await currentYoutubePack();
          if (pack === null) {
            return send(412, { error: "no YouTube pack — approve one in the SEO panel first" });
          }
          const receipt = await readPublishReceipt(workdir);
          if (receipt !== null && parsed.data.force !== true) {
            return send(412, {
              error: `already published on ${receipt.publishedAt} — pass force to publish again`,
              receipt,
            });
          }
          try {
            const provider = createPostizProvider({
              baseUrl: configured.baseUrl,
              apiKey: configured.apiKey,
              fetchImpl: opts.publishFetch,
            });
            const targets = await provider.listTargets();
            let picked = parsed.data.integrationIds.map((id) => {
              const hit = targets.find((t) => t.id === id);
              if (!hit) throw new Error(`no integration with id "${id}" in Postiz`);
              return hit;
            });
            // Same core helpers, same semantics as the CLI (checkDurationCaps
            // + ensureDeliveryFile — one spelling of the rules): drop the
            // channels this video can never land on, publish the rest, and
            // only when EVERY pick is over its cap refuse the whole request.
            const tools = publishTools();
            const masterProbe = await (opts.probeVideo ?? probe)(tools, out);
            const violations = checkDurationCaps(picked, masterProbe.duration);
            // Duration entries keep their original shape; size entries carry
            // a `reason` and the cap that doomed them — additive fields only,
            // so an older panel reading `dropped` keeps working.
            const dropped: Array<Record<string, unknown>> = violations.map((v) => ({
              id: v.target.id,
              provider: v.target.provider,
              name: v.target.name,
              capSec: v.capSec,
            }));
            if (violations.length > 0) {
              const over = new Set(violations.map((v) => v.target.id));
              picked = picked.filter((t) => !over.has(t.id));
              if (picked.length === 0) {
                return send(412, {
                  error:
                    `every picked channel refuses a ${Math.round(masterProbe.duration)}s video — ` +
                    "nothing to publish",
                  dropped,
                });
              }
            }
            // Size-cap pre-check with the pure plan (the CLI's semantics,
            // one spelling): an unattainable cap drops the channel BEFORE
            // any encode — ensureDeliveryFile THROWS on unattainable, and a
            // 502 with ffmpeg arithmetic in it is not a drop-and-continue.
            const masterSizeBytes = (await stat(out)).size;
            const src = {
              width: masterProbe.width,
              height: masterProbe.height,
              fps: masterProbe.fps,
              duration: masterProbe.duration,
              sizeBytes: masterSizeBytes,
            };
            // The proxy ceiling on the route to Postiz (`postizMaxUploadMb`)
            // caps every channel; a malformed value caps nothing and says so
            // in the server log rather than failing the publish.
            const uploadCap = postizUploadCapBytes((opts.loadCfg ?? loadConfig)().postizMaxUploadMb);
            if (uploadCap.warning !== null) console.log(uploadCap.warning);
            const uploadCapBytes = uploadCap.capBytes;
            let capGroups = sizeCapGroups(picked, uploadCapBytes);
            if (parsed.data.delivery !== "master") {
              for (const [capBytes, group] of capGroups) {
                const capped = deliveryEncodePlan(src, { sizeCapBytes: capBytes });
                if (capped !== null && "unattainable" in capped) {
                  for (const t of group) {
                    dropped.push({
                      id: t.id,
                      provider: t.provider,
                      name: t.name,
                      sizeCapBytes: capBytes,
                      reason: "size",
                    });
                  }
                  const over = new Set(group.map((t) => t.id));
                  picked = picked.filter((t) => !over.has(t.id));
                }
              }
              if (picked.length === 0) {
                return send(412, {
                  error:
                    `every picked channel's size cap is unattainable for a ` +
                    `${Math.round(masterProbe.duration)}s video — nothing to publish`,
                  dropped,
                });
              }
              capGroups = sizeCapGroups(picked, uploadCapBytes);
            }
            // Same options object the CLI's publish path passes — undefined
            // stays undefined so buildPostsPayload's safe private default is
            // still the ONE place that decides an absent privacy.
            const posts = buildPublishPosts(pack, picked, {
              ...(parsed.data.youtubePrivacy !== undefined
                ? { youtubePrivacy: parsed.data.youtubePrivacy }
                : {}),
            }).map((p) => ({
              ...p,
              caption: parsed.data.captions?.[p.target.id] ?? p.caption,
            }));
            // BEFORE any encode or upload: Postiz only refuses an over-long
            // caption at /posts, after the whole video went up (2026-11-13).
            const longCaptions = captionOverCapErrors(posts);
            if (longCaptions.length > 0) {
              return send(400, { error: longCaptions.join("\n") });
            }
            // Synchronous encodes (~1–3 min each, fetch won't time out) — a
            // job/poll model for the WORK is a noted follow-up, but the
            // PROGRESS is polled: /api/publish/progress reads the state the
            // onProgress callback below keeps current. Sequential per cap
            // group (two ffmpegs racing for cores would slow both), so pct
            // simply runs 0→100 once per file and `file` names which one.
            let uploadPath = out;
            const cappedPaths = new Map<number, string>();
            if (parsed.data.delivery !== "master") {
              // `workdir` is a mutable binding, so its non-null narrowing
              // from the top of the handler doesn't survive into a closure —
              // capture it while narrowed.
              const wd = workdir;
              const runEnsure = async (
                sizeCapBytes?: number,
              ): ReturnType<typeof ensureDeliveryFile> => {
                let currentFile: string | null = null;
                publishProgress = { phase: "encoding", pct: 0, etaSec: null, speed: null, file: null };
                return (opts.ensureDelivery ?? ensureDeliveryFile)(tools, wd, out, {
                  ...(sizeCapBytes !== undefined ? { sizeCapBytes } : {}),
                  onStart: (name) => {
                    currentFile = name;
                    publishProgress = { phase: "encoding", pct: 0, etaSec: null, speed: null, file: name };
                  },
                  onProgress: (p) => {
                    publishProgress = {
                      phase: "encoding",
                      // Percent against the MASTER's duration — the delivery
                      // encode preserves it, so out_time maps 1:1.
                      pct:
                        p.outTimeSec !== undefined && masterProbe.duration > 0
                          ? Math.min(
                              100,
                              Math.round((p.outTimeSec / masterProbe.duration) * 100),
                            )
                          : null,
                      etaSec:
                        p.outTimeSec !== undefined && p.speed !== undefined
                          ? encodeEta(masterProbe.duration, p.outTimeSec, p.speed)
                          : null,
                      speed: p.speed ?? null,
                      file: currentFile,
                    };
                  },
                });
              };
              // Skipped when every channel is capped: nobody uploads it.
              if (needsDefaultDelivery(picked, uploadCapBytes)) uploadPath = (await runEnsure()).path;
              // One encode per DISTINCT cap — the bitrate-bearing filename is
              // the cache key, so a capped plan that lands on the default
              // file's name cache-hits instead of re-encoding.
              for (const capBytes of capGroups.keys()) {
                cappedPaths.set(capBytes, (await runEnsure(capBytes)).path);
              }
            }
            // No upload ETA — Postiz's multipart upload gives us nothing to
            // measure, so the phase alone is the signal.
            publishProgress = { phase: "uploading", pct: null, etaSec: null, speed: null, file: null };
            const result = await provider.publish({
              videoPath: uploadPath,
              posts: attachDeliveryMedia(posts, uploadPath, cappedPaths, uploadCapBytes),
              when,
            });
            await writeFile(publishReceiptPath(workdir), `${JSON.stringify(result, null, 2)}\n`);
            return send(200, { ok: true, receipt: result, dropped });
          } catch (err) {
            // Fail loud, verbatim — Postiz's own validation message is the
            // most specific thing anyone has (per-provider settings are its
            // domain, not ours).
            return send(502, { error: err instanceof Error ? err.message : String(err) });
          } finally {
            publishProgress = null;
          }
        }

        if (url.pathname === "/api/publish/progress" && req.method === "GET") {
          // Where the in-flight publish is — 200 always, `progress: null`
          // when idle (a cache hit or a skip-plan publish never enters the
          // encoding phase, and the panel keeps its static line for that).
          return send(200, { progress: publishProgress });
        }

        if (url.pathname === "/api/publish/regenerate" && req.method === "POST") {
          // Rewrite ONE network's caption with the LLM the produce run used
          // (handoff 2026-08-29 item 4): the prompt carries the transcript,
          // the caption AS THE PANEL HOLDS IT and the user's correction, and
          // the replacement text rides back into the panel's box. Nothing
          // auto-sends and nothing writes to the pack — the user still
          // reviews, edits and presses Publish.
          if (!workdir) return send(409, { error: "no workdir open" });
          // An LLM call costs money — one at a time, a second is a 409 like
          // a second thumbnail.
          if (captionRegenBusy) {
            return send(409, { error: "a caption regeneration is already running" });
          }
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          // `currentCaption` is deliberately the client's text — the ONE
          // body-steered value beyond the ask itself, because the box may
          // hold the user's manual edits and the model must see what the
          // user sees. It steers only prompt text, never a path or a spawn.
          const parsed = z
            .object({
              network: z.string().min(1),
              instruction: z.string().min(1),
              currentCaption: z.string(),
            })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          // Lenient transcript read (the GET /api/transcript posture), but a
          // 412 when it yields nothing: a rewrite with no transcript would be
          // a rewrite with no factual evidence, which is the exact failure
          // this endpoint exists to repair.
          // What the viewer hears (`heardWords`): a rewrite grounded in a
          // retake that was cut would put words in the post the video never says.
          const heard = await heardWords(workdir);
          const transcript = heard.length > 0 ? { words: heard } : null;
          if (transcript === null || transcript.words.length === 0) {
            return send(412, {
              error:
                "no transcript in this workdir — the rewrite would have nothing to " +
                "ground against; re-run `ossclip produce`.",
            });
          }
          // Env fresh per press, resolvePublishConfig's rule: a key set after
          // startup must count. Skipped when tests own the environment.
          if (opts.publishEnv === undefined) loadEnvFiles();
          const env = opts.publishEnv ?? process.env;
          const usagePath = join(workdir, "usage.json");
          let usageLog: unknown = null;
          try {
            usageLog = JSON.parse(await readFile(usagePath, "utf8"));
          } catch {
            // no log yet — the resolution falls through to the pin/detection
          }
          const cmd = await readCommandRecord();
          const resolved = captionRegenProvider({
            usageLog,
            commandArgs: cmd?.args ?? null,
            env,
            hasBin: (bin) => binOnPath(bin, env),
          });
          if (resolved.status === "unavailable") {
            // Precondition, not a generation failure — 412 like a thumbnail
            // regenerate on an unavailable project.
            return send(412, { error: resolved.reason });
          }
          const provider = (opts.makeLlmProvider ?? createProvider)(resolved.provider);
          captionRegenBusy = true;
          try {
            let caption: string;
            try {
              caption = await generateCaptionRegen(provider, {
                network: parsed.data.network,
                currentCaption: parsed.data.currentCaption,
                instruction: parsed.data.instruction,
                transcriptText: transcript.words.map((w) => w.text).join(" "),
                charCap: captionCap(parsed.data.network),
              });
            } catch (err) {
              // 200 with ok:false, the thumbnail regenerate's posture: a
              // provider failure is a sentence the panel shows VERBATIM,
              // never a dead 500.
              return send(200, { ok: false, error: err instanceof Error ? err.message : String(err) });
            }
            const pricing = (opts.loadCfg ?? loadConfig)().pricing ?? {};
            // The spend is real, so it survives the session: appended into
            // the workdir's usage log the way produce appends its runs.
            // Atomic like the overrides write — /api/usage may read it at
            // any moment.
            const nextLog = appendUsageRun(
              usageLog,
              { at: new Date().toISOString(), records: provider.usage },
              pricing,
            );
            const tmp = `${usagePath}.tmp`;
            await writeFile(tmp, JSON.stringify(nextLog, null, 2));
            await rename(tmp, usagePath);
            // Advisory ONLY, never a block: captions legitimately carry
            // brand and platform words the take never speaks. The `--speaker`
            // pin counts as spoken vocabulary for checkGrounding's §39
            // reason — the channel name is in nearly every caption.
            const speaker = lastFlagValue(cmd?.args ?? [], ["--speaker"]);
            const notes = [...new Set(ungroundedTokens(caption, transcript, speaker))].map(
              (token) => `⚠ grounding: "${token}" — not in the take`,
            );
            return send(200, {
              ok: true,
              caption,
              usage: formatUsageLine(provider.usage, pricing),
              notes,
            });
          } finally {
            captionRegenBusy = false;
          }
        }

        if (url.pathname === "/api/cover" && req.method === "GET") {
          // The cover panel's one status call (2026-08-19): the provenance to
          // prefill and where the current image is. All reads — the panel
          // owns no state on the server.
          if (!workdir) return send(409, { error: "no workdir open" });
          const provenance = await readCoverProvenance(workdir);
          const image = await currentCoverImage(provenance);
          // Where a regeneration would WRITE. `coverDestination`'s canonical
          // ladder: the destination the last cover used, else
          // `<recorded out>.cover.jpg`. Neither means regenerateCover would
          // throw for want of a destination, and the panel says so up front
          // rather than after a click.
          const outPath = provenance?.out ?? (await recordedArtifactPath(".cover.jpg"));
          // The finished mp4's OWN span set — the RESOLVED cutlist, never the
          // proposal /api/cleanup serves: the panel converts the playhead
          // between the output clock and the source clock
          // (handoff-cover-panel §1), and a proposal the user's vetoes already
          // changed is the wrong ruler. Lenient per-span parse, [] on a
          // missing or corrupt production.json — a cover panel that cannot
          // convert must still open.
          let coverCutlist: Segment[] = [];
          try {
            const production = JSON.parse(
              await readFile(join(workdir, "production.json"), "utf8"),
            ) as { cutlist?: unknown };
            if (Array.isArray(production.cutlist)) {
              coverCutlist = production.cutlist.flatMap((s) => {
                const p = SegmentSchema.safeParse(s);
                return p.success ? [p.data] : [];
              });
            }
          } catch {
            // degrade — same as /api/cleanup
          }
          return send(200, {
            status: outPath === null ? "unavailable" : "ready",
            ...(outPath === null
              ? { reason: "no-destination" as const }
              : image === null
                ? { reason: "never-rendered" as const }
                : {}),
            provenance,
            outPath,
            imageUrl: coverImageUrl(image),
            cutlist: coverCutlist,
          });
        }

        if (url.pathname === "/api/cover/image" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const image = await currentCoverImage(await readCoverProvenance(workdir));
          if (image === null) return send(404, { error: "no cover image" });
          // Whole-file read + no-store, the thumbnail image endpoint's exact
          // posture and for the same reason: a regenerate REPLACES the file
          // behind a URL the panel busts with ?ts, and a cached 200 would show
          // the old cover against the new ts on some proxies.
          const bytes = await readFile(image);
          res.writeHead(200, {
            "content-type": "image/jpeg",
            "cache-control": "no-store",
            "content-length": String(bytes.length),
          });
          res.end(bytes);
          return;
        }

        if (url.pathname === "/api/cover/regenerate" && req.method === "POST") {
          if (!workdir) return send(409, { error: "no workdir open" });
          // A regeneration can shell out to ffmpeg and it boots a headless
          // browser — one at a time, a second is a 409 like a second render.
          if (coverBusy) return send(409, { error: "a cover regeneration is already running" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          // Three steerable values and NOTHING else. `atSec` rides the CLI's
          // own schema so a negative seek is refused at both surfaces, and
          // `from` rides the enum so a typo'd "finall" is a 400 rather than a
          // cover quietly rebuilt from the wrong video (CLAUDE.md's
          // --source-fit rule). Unknown keys are stripped by the parse, which
          // is the load-bearing half of the paragraph below.
          const parsed = z
            .object({
              text: z.string().optional(),
              atSec: CoverAtSecondsSchema.optional(),
              from: CoverFromSchema.optional(),
            })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          coverBusy = true;
          try {
            // Every PATH is derived server-side — from command.json,
            // cover.json and render-props.json — and never from the body: the
            // stance the render and reveal endpoints already hold. This server
            // binds locally, but an endpoint that WRITES a file wherever a
            // client names is the same door as spawning a client-supplied
            // command. Note the absent `outPath`: it exists on
            // CoverRegenerateOptions for `ossclip cover --out`, and passing
            // one through from here is exactly the bug this omission prevents.
            const notes: string[] = [];
            const provenance = await regenerateCover(
              workdir,
              { text: parsed.data.text, atSec: parsed.data.atSec, from: parsed.data.from },
              { renderCover: opts.renderCover, log: (line) => notes.push(line) },
            );
            const image = await currentCoverImage(provenance);
            // The notes ride back so the panel can show what the CLI PRINTS —
            // a headline trimmed to nine words, or a re-picked frame. Silence
            // on either is how a user ships a cover they did not write.
            return send(200, {
              ok: true,
              provenance,
              notes,
              outPath: provenance.out,
              imageUrl: coverImageUrl(image),
            });
          } catch (err) {
            // 200 with ok:false, the thumbnail regenerate's posture: these
            // failures are user-actionable sentences ("is the timestamp past
            // the end?", "--from source needs cover.json") and the panel shows
            // them inline VERBATIM rather than as a dead 500.
            return send(200, { ok: false, error: err instanceof Error ? err.message : String(err) });
          } finally {
            coverBusy = false;
          }
        }

        if (url.pathname === "/api/cover/preview-image" && req.method === "GET") {
          if (!workdir) return send(409, { error: "no workdir open" });
          const image = coverPreviewPath();
          if (!existsSync(image)) return send(404, { error: "no preview image" });
          // /api/cover/image's exact posture, for its exact reason: every
          // preview REPLACES the file behind a URL the panel busts with ?ts,
          // and a cached 200 would show the old preview against the new ts.
          const bytes = await readFile(image);
          res.writeHead(200, {
            "content-type": "image/jpeg",
            "cache-control": "no-store",
            "content-length": String(bytes.length),
          });
          res.end(bytes);
          return;
        }

        if (url.pathname === "/api/cover/preview" && req.method === "POST") {
          // The regenerate handler above, verbatim, up to the outPath: a
          // preview is a full cover render — it boots the same headless
          // browser (hence the same coverBusy gate), takes the same three
          // steerable values and nothing else, and fails with the same
          // 200-with-ok:false verbatim-message posture.
          if (!workdir) return send(409, { error: "no workdir open" });
          if (coverBusy) return send(409, { error: "a cover regeneration is already running" });
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const parsed = z
            .object({
              text: z.string().optional(),
              atSec: CoverAtSecondsSchema.optional(),
              from: CoverFromSchema.optional(),
            })
            .safeParse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
          if (!parsed.success) return send(400, { error: parsed.error.message });
          coverBusy = true;
          try {
            const notes: string[] = [];
            await regenerateCover(
              workdir,
              {
                text: parsed.data.text,
                atSec: parsed.data.atSec,
                from: parsed.data.from,
                // The ONE-OFF path, derived HERE and never from the body (the
                // regenerate handler's comment owns why). Same machinery as
                // `ossclip cover --out` (handoff-cover-panel §3): the
                // canonical cover is untouched, provenance updates to
                // describe the previewed frame — which is what makes a
                // follow-up blank-field Apply adopt it via the cheap path,
                // and the one-off note riding back is the panel's disclosure
                // of exactly that.
                outPath: coverPreviewPath(),
              },
              { renderCover: opts.renderCover, log: (line) => notes.push(line) },
            );
            return send(200, {
              ok: true,
              notes,
              // coverImageUrl's mtime rule, aimed at the preview file: the
              // URL changes exactly when the file does.
              previewImageUrl: `/api/cover/preview-image?ts=${Math.round(
                statSync(coverPreviewPath()).mtimeMs,
              )}`,
            });
          } catch (err) {
            return send(200, { ok: false, error: err instanceof Error ? err.message : String(err) });
          } finally {
            coverBusy = false;
          }
        }

        if (url.pathname === "/api/sfx/plan" && req.method === "GET") {
          // The MODEL's placement plan plus the word space it is written in
          // (Phase 4). Two values, one route, because they are useless apart:
          // a placement is `{soundId, word}` and `word` is an INDEX, so the
          // editor can only draw a marker — or write one — against the exact
          // array produce counted.
          //
          // And that array is NOT `transcript.json`, which is what
          // /api/transcript serves: produce writes that file straight off
          // whisper (produce.ts, `writeFile(transcriptCache, …)`) and only
          // THEN applies repairs and the `--clip` slice, planning sound
          // effects against the result. `applyRepairs` splices, so the two
          // index spaces need not line up at all — clip.ts's own note on
          // slicing says it outright ("repairs may change word counts, so raw
          // and repaired index spaces need not line up"). An editor drawing
          // this lane off transcript.json would place every marker on the
          // wrong word the moment one repair changed a word count, and its
          // drags would WRITE those wrong indices into overrides.json, where
          // produce reads them in the other space. So the derivation happens
          // HERE, once, on the server that has the pieces.
          //
          // `captionWords`, when recorded, is served verbatim and takes
          // precedence (`repairedWords`): it IS produce's list. The replay
          // below is only the fallback for projects without it, and it is
          // not exact for a `--clip` window starting inside a split repair —
          // the time-sliced raw list re-splits the word, one index off
          // (clip-edge-repair.test.ts; produce now records `captionWords`
          // there). Otherwise the replay follows `ProductionSchema.repairs`'
          // contract: `applyRepairs(transcript, repairs.filter(r =>
          // r.applied))` reconstructs what was rendered. No clip windowing on top:
          // production.json's `transcript` is ALREADY the sliced raw one and
          // its `repairs` were re-indexed with it (produce.ts's `--clip`
          // block: `rawTranscript = rawSlice.transcript` / `repairs =
          // sliceRepairs(…)`), so a second slice here would shift every index
          // by the clip's offset — the very bug this route exists to avoid.
          //
          // Its own route rather than a field on /api/production: that endpoint
          // is the page's hot load path and reads render-props.json, and this
          // needs production.json plus a repair replay. Lenient throughout —
          // any missing or corrupt piece answers `null` and the editor hides
          // the lane, exactly the /api/cleanup posture. A sound-effect lane is
          // never worth a 500.
          if (!workdir) return send(409, { error: "no workdir open" });
          let production: Record<string, unknown> | null = null;
          try {
            production = JSON.parse(
              await readFile(join(workdir, "production.json"), "utf8"),
            ) as Record<string, unknown>;
          } catch {
            return send(200, { sfx: null, words: null });
          }
          // Parsed, never cast (CLAUDE.md) — production.json is a file a user
          // can hand-edit, and the editor has no zod of its own, so the parse
          // that guards this payload has to be this one. A `sfx` field that
          // fails it is the same as none: no lane.
          const parsedSfx = ProductionSfxSchema.safeParse(production.sfx);
          const words = repairedWords(production);
          return send(200, {
            sfx: parsedSfx.success ? parsedSfx.data : null,
            // METADATA only, like the library route: text and SOURCE seconds,
            // which is all the client needs to map an index through its own
            // live TimeMap.
            words:
              words === null
                ? null
                : words.map((w) => ({ text: w.text, start: w.start, end: w.end })),
          });
        }

        if (url.pathname === "/api/sfx/library" && req.method === "GET") {
          // The sound palette: what the swap dropdown offers and what a
          // click-to-preview can play. NO workdir guard, unlike its siblings —
          // the library is machine-global (every pack in ~/.ossclip/sfx, plus
          // the bundled one unless `sfxBundledPack` excludes it), so it has
          // nothing to do with which project is open, and the panel can render
          // its menu before one is.
          const library = sfxLibrary();
          return send(200, {
            // METADATA only: `absPath` stays server-side. The client addresses
            // a sound by id through /api/sfx/audio, which is what keeps the
            // filesystem out of a value the page could ever hand back (the
            // audio route's path rule is the other half of the same decision).
            sounds: library.sounds.map((s) => ({
              id: s.id,
              whenToUse: s.whenToUse,
              tags: s.tags,
              gain: s.gain,
              ...(s.durationSec !== undefined ? { durationSec: s.durationSec } : {}),
              packName: s.packName,
            })),
            // A user pack with a typo is a thing to SHOW, not to swallow: the
            // loader already degraded rather than throwing, and the panel is
            // the only surface a `~/.ossclip/sfx` author ever sees.
            issues: library.issues,
          });
        }

        if (url.pathname === "/api/luts" && req.method === "GET") {
          // The Color panel's .cube menu plus the config-level default grade.
          // NO workdir guard, /api/sfx/library's rule: both halves are
          // machine-global (~/.ossclip/luts and config.json), so the panel can
          // build its dropdown before a project is open. Read per request like
          // every other loadCfg consumer — a LUT dropped while the editor is
          // up appears on the next refresh, not on a restart.
          const library = (opts.loadLuts ?? loadLutLibrary)();
          // The config grade rides along VALIDATED, not raw: a malformed
          // config value is what produce ignores (`resolveProductionColorGrade`
          // warns and proceeds without it), so a "Default (…)" entry built
          // from it would offer an inherit that renders as nothing. Null means
          // the panel shows no Default entry, and the warning is dropped for
          // the sfxLibrary helper's reason — no console here, produce prints
          // it on the run that grades.
          const configGrade = resolveColorGrade(
            (opts.loadCfg ?? loadConfig)().colorGrade,
            "config",
          ).grade;
          return send(200, {
            // METADATA only, the sfx library rule: the absolute `path` stays
            // server-side. `file` (the basename, extension and all) is what an
            // editor-written override must carry — `ColorGrade.lut` documents
            // the basename, produce joins it against ~/.ossclip/luts verbatim,
            // and a stem-only id would drop the `.CUBE` an exporter spelled.
            items: library.items.map((l) => ({ id: l.id, title: l.title, file: basename(l.path) })),
            // A ~/.ossclip/luts author's only surface, like the sfx panel:
            // the loader degraded instead of throwing, so show the reason.
            issues: library.issues,
            configGrade: configGrade ?? null,
          });
        }

        if (url.pathname === "/api/sfx/audio" && req.method === "GET") {
          // Click-to-preview. The path comes from the LOADED LIBRARY, never
          // from the client: the query carries an id, the id is looked up, and
          // the file that answers is whatever `loadSfxLibrary` resolved for it.
          // A traversal attempt is therefore not a path to reject but an id
          // nothing answers to — a plain 404, the same as any other unknown id
          // (and `SfxSoundSchema.id` is a slug, so no id can ever spell a path
          // in the first place).
          const id = url.searchParams.get("id") ?? "";
          const sound = sfxLibrary().sounds.find((s) => s.id === id);
          // Existence is re-checked here for `resolveSfxCues`' reason: a pack
          // deleted since the library was read must be a 404, not a 500 out of
          // `statSync` inside `sendFile`.
          if (sound === undefined || !existsSync(sound.absPath)) {
            return send(404, { error: `no sound "${id}" in the library` });
          }
          // No range support: these are sub-second files an `<audio>` element
          // plays whole, and a preview has nothing to seek through.
          sendFile(
            req,
            res,
            sound.absPath,
            MIME[extname(sound.absPath).toLowerCase()] ?? "application/octet-stream",
            false,
          );
          return;
        }

        if (url.pathname === "/api/library" && req.method === "GET") {
          // The tray's grid. NO workdir guard, `/api/sfx/library`'s rule: the
          // library is machine-global, so the tray can list it before a
          // project is open.
          return send(200, { entries: overlayLibrary().map(libraryEntryMeta) });
        }

        if (url.pathname === "/api/library/file" && req.method === "GET") {
          // `/api/sfx/audio`'s path rule: the query carries an ID, never a
          // path, and the file that answers is whatever the loader resolved
          // for it — a traversal attempt is an id nothing answers to, a 404.
          // Existence re-checked for a file deleted since the library loaded.
          const id = url.searchParams.get("id") ?? "";
          const entry = overlayLibrary().find((e) => e.id === id);
          if (entry === undefined || !existsSync(entry.absPath)) {
            return send(404, { error: `no "${id}" in the library` });
          }
          // The type comes from the SNIFFED format, not the extension: a PNG
          // someone saved as `logo.jpg` must still reach `<img>` as a PNG.
          sendFile(
            req,
            res,
            entry.absPath,
            MIME[`.${entry.format}`] ?? "application/octet-stream",
            false,
            IMAGE_SANDBOX_HEADERS,
          );
          return;
        }

        if (url.pathname === "/api/logo-candidates/file" && req.method === "GET") {
          // A logo finder chip's preview (logo-finder Task 6): `/api/library/file`'s
          // rule, the query names a candidate by `(suggestion, n)` and never a
          // path, and the file that answers is whatever production.json binds
          // to that suggestion — a traversal attempt is an id nothing answers to.
          if (!workdir) return send(409, { error: "no workdir open" });
          const n = CandidateIndexSchema.safeParse(url.searchParams.get("n") ?? "");
          const file = n.success
            ? await logoCandidateFile(url.searchParams.get("suggestion") ?? "", Number(n.data))
            : null;
          if (file === null) return send(404, { error: NO_SUCH_LOGO_CANDIDATE });
          // Final review Minor 2: `existsSync` is true for a directory, and a
          // file can vanish after it. Either is "no such logo candidate",
          // not a 200 whose body then dies or a 500 naming the workdir.
          if (!isCandidateFile(file)) return send(404, { error: NO_SUCH_LOGO_CANDIDATE });
          // The extension is the sniffed format: produce names the file after
          // it, and `LogoCandidateSchema` admits only the five image types.
          // Sandboxed like a library image, since a candidate SVG came off a
          // site an LLM named.
          sendFile(
            req,
            res,
            file,
            MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
            false,
            IMAGE_SANDBOX_HEADERS,
          );
          return;
        }

        if (url.pathname === "/api/library/preview" && req.method === "POST") {
          // The tray's preview before Add: the exact bytes Add would save,
          // fetched and checked by the same `librarySourceBytes`, handed back
          // so the page can SHOW them and then save THOSE bytes (as a `data`
          // source) rather than fetching the URL a second time — a link that
          // changes between preview and Add cannot swap the image. Writes
          // nothing. A candidate is not previewable here: the logo popover
          // already shows its own thumbnails by id.
          if (!isJsonRequest(req)) return send(415, { error: "expected content-type: application/json" });
          const body = await readJsonBody(
            req,
            LIBRARY_BODY_MAX_BYTES,
            `file is over the ${(LIBRARY_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB limit`,
          );
          if (!body.ok) return send(400, { error: body.error });
          const parsed = LibraryPreviewBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { error: zodMessage(parsed.error) });
          try {
            const resolved = await librarySourceBytes(parsed.data.source);
            if (!resolved.ok) return send(400, { error: resolved.error });
            const { bytes } = resolved;
            if (bytes.byteLength > LIBRARY_MAX_BYTES) {
              const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
              return send(400, { error: `file is ${mb(bytes.byteLength)} MB; the limit is ${mb(LIBRARY_MAX_BYTES)} MB` });
            }
            const format = sniffImageFormat(bytes);
            if (format === null) {
              // The commonest wrong paste is a page ABOUT the image (a
              // Wikimedia "File:" page, a CDN viewer), not the image itself —
              // name that, so the fix ("open it, copy the image address") is
              // obvious, instead of the generic format list.
              return send(400, {
                error:
                  "url" in parsed.data.source && looksLikeHtml(bytes)
                    ? "that URL returned a web page, not an image"
                    : `file is not a supported image (png, jpg, webp, svg or gif)`,
              });
            }
            const size = imageSize(bytes);
            return send(200, {
              format,
              mimeType: IMAGE_FORMAT_MIME[format],
              bytes: bytes.byteLength,
              ...(size !== null ? { width: size.width, height: size.height } : {}),
              data: Buffer.from(bytes).toString("base64"),
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return send(err instanceof LibraryAddError ? 400 : 500, { error: scrubLibraryPath(message) });
          }
        }

        if (url.pathname === "/api/library" && req.method === "POST") {
          // The tray's add (spec §Server endpoints): a pasted URL or path, or
          // a dropped file. No workdir guard — it writes the global library,
          // not a project; placing it is the separate `/api/overlays/stage`.
          if (!isJsonRequest(req)) return send(415, { error: "expected content-type: application/json" });
          // Worded in FILE size: the user dropped a 25 MB file, and "body
          // over 26.7 MB" (its base64) would name a number they never saw.
          const body = await readJsonBody(
            req,
            LIBRARY_BODY_MAX_BYTES,
            `file is over the ${(LIBRARY_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB limit`,
          );
          if (!body.ok) return send(400, { error: body.error });
          const parsed = LibraryAddBodySchema.safeParse(body.value);
          if (!parsed.success) return send(400, { error: zodMessage(parsed.error) });
          const { name, aliases, kind, source } = parsed.data;
          const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
          try {
            const resolved = await librarySourceBytes(source);
            if (!resolved.ok) return send(400, { error: resolved.error });
            const { bytes } = resolved;
            // Same bytes already in the library → that entry, unwritten, as
            // 200 not 201 (logo-finder Task 6 ruling). Every source kind: a
            // pasted URL of a logo the finder already offered is the same logo.
            const existing = await libraryEntryWithBytes(bytes);
            if (existing !== undefined) return send(200, { entry: libraryEntryMeta(existing) });
            const entry = await addLibraryEntry(
              bytes,
              { name, ...(aliases !== undefined ? { aliases } : {}), ...(kind !== undefined ? { kind } : {}) },
              libraryDir(),
            );
            return send(201, { entry: libraryEntryMeta(entry) });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return send(err instanceof LibraryAddError ? 400 : 500, { error: scrubLibraryPath(message) });
          }
        }

        if (url.pathname === "/api/overlays/plan" && req.method === "GET") {
          // The overlay lane's load: production.json's MATCHED plan plus the
          // word space its indices count — `/api/sfx/plan`'s pairing and its
          // lenient posture (any missing or corrupt piece is `null`, the lane
          // degrades, never a 500). The user's layer is NOT folded in here;
          // the page already holds overrides.json from /api/production.
          if (!workdir) return send(409, { error: "no workdir open" });
          let production: Record<string, unknown>;
          try {
            production = JSON.parse(await readFile(join(workdir, "production.json"), "utf8")) as Record<
              string,
              unknown
            >;
          } catch {
            return send(200, { overlays: null, words: null });
          }
          const parsedOverlays = ProductionOverlaysSchema.safeParse(production.overlays);
          const words = repairedWords(production);
          return send(200, {
            overlays: parsedOverlays.success ? parsedOverlays.data : null,
            words: words === null ? null : words.map((w) => ({ text: w.text, start: w.start, end: w.end })),
          });
        }

        if (url.pathname === "/api/overlays/stage" && req.method === "POST") {
          // A tray pick (add or swap): snapshot the entry and copy its file
          // into `<workdir>/library/` (spec "Snapshot": tray adds are copied
          // "by the server", at the moment they are placed). publicDir IS the
          // workdir (Task 6 ruling): the editor previews `/media/library/…`,
          // and every render restages from this copy.
          if (!workdir) return send(409, { error: "no workdir open" });
          if (!isJsonRequest(req)) return send(415, { error: "expected content-type: application/json" });
          const body = await readJsonBody(req, 64 * 1024);
          if (!body.ok) return send(400, { error: body.error });
          const parsed = z.object({ entryId: z.string().min(1) }).safeParse(body.value);
          if (!parsed.success) return send(400, { error: zodMessage(parsed.error) });
          const library = overlayLibrary();
          const entry = library.find((e) => e.id === parsed.data.entryId);
          if (entry === undefined) return send(404, { error: `no "${parsed.data.entryId}" in the library` });
          const snapshot = snapshotEntry(entry);
          // A pick RE-COPIES (spec "Snapshot": "New art in the library
          // reaches a project only through a tray swap, which re-copies").
          // `stageOverlayFiles` keeps an existing workdir copy on purpose —
          // that is the render's rule — so an existing copy is REPLACED here
          // first: copied to a same-dir temp, then renamed over it, so a
          // failed copy leaves every placement already using this entry with
          // its old art rather than with none (Task 6 review). A missing copy
          // is `stageOverlayFiles`' ordinary first-use path below.
          const workCopy = join(workdir, ...overlayStagedFile(snapshot).split("/"));
          if (existsSync(workCopy)) {
            const tmp = `${workCopy}.${process.pid}.${Date.now()}.tmp`;
            try {
              await copyFile(entry.absPath, tmp);
              await rename(tmp, workCopy);
            } catch (err) {
              await unlink(tmp).catch(() => {});
              const message = err instanceof Error ? err.message : String(err);
              return send(500, { error: scrubLibraryPath(`could not copy "${entry.id}": ${message}`) });
            }
          }
          const staged = stageOverlayFiles([snapshot], library, workdir, workdir);
          if (staged.issues.length > 0) return send(400, { error: scrubLibraryPath(staged.issues.join("; ")) });
          return send(200, { entry: snapshot });
        }

        if (url.pathname === "/api/overlays/match" && req.method === "POST") {
          // "Find library matches" (spec §Placement schema, "When matching
          // runs"): the ONLY re-match on an existing project. It adds first
          // mentions not already placed or removed — the "I just added the
          // GDE logo, place it where I said GDE" case — and writes nothing
          // but the staged files: the page stores the placements in
          // `overlays.added` (minting `@`-free ids, ruling R5) and saves
          // through PUT /api/overrides like every other edit.
          if (!workdir) return send(409, { error: "no workdir open" });
          if (!isJsonRequest(req)) return send(415, { error: "expected content-type: application/json" });
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          if (!body.ok) return send(400, { error: body.error });
          // The page's CURRENT layer, unsaved edits included — the doc's own
          // schema, so a stale page cannot smuggle in a shape produce would
          // refuse.
          const parsed = z.object({ overlays: OverrideDocSchema.shape.overlays }).safeParse(body.value);
          if (!parsed.success) return send(400, { error: zodMessage(parsed.error) });
          const layer = parsed.data.overlays;

          let production: Record<string, unknown> = {};
          try {
            production = JSON.parse(await readFile(join(workdir, "production.json"), "utf8")) as Record<
              string,
              unknown
            >;
          } catch {
            // Falls through to the no-words 400 below.
          }
          const words = repairedWords(production);
          if (words === null) {
            return send(400, { error: "this project has no transcript to match against — re-run produce" });
          }
          const planParse = ProductionOverlaysSchema.safeParse(production.overlays);
          const plan = planParse.success ? planParse.data : undefined;

          // KEPT words in OUTPUT time (rulings R6, R12), through the LAST
          // render's own map — the cut a render would match against, which
          // is what produce does. No usable spans (an unrendered or legacy
          // workdir) means every word counts as kept, at source time.
          // `heardMap` re-cuts that map by the vetoes and cuts saved since
          // (finding 7): a mention inside a retake cut a minute ago is not a
          // first mention the viewer will hear.
          const keptMap = (await heardMap(workdir)) ?? undefined;
          const mapped = keptMap ? words.map((w) => keptMap.mapWord(w)) : undefined;
          const timed = mapped
            ? words.map((w, i) => (mapped![i] ? { ...w, start: mapped![i]!.start, end: mapped![i]!.end } : w))
            : words;
          const kept = mapped ? (i: number) => mapped![i] !== null : undefined;

          // What the re-match must leave alone — entries already placed,
          // removed or swapped, and where the overlays already on screen
          // start — from the ONE helper a fresh produce uses too (ruling
          // R17): two copies is how a re-produce stacked a second logo onto
          // a Find-matches add. The last render's map, so a cut placement
          // counts where it actually plays.
          const { skipEntryIds: handled, occupiedStarts } = overlayRematchGuards(plan, layer, words, keptMap);

          const library = overlayLibrary();
          const matched = matchLibrary(timed, library, { kept, skipEntryIds: handled, occupiedStarts });
          // "skipped M already placed or removed" (spec §Editor): the
          // entries that HAVE a kept mention but were handled. A second,
          // gap-free pass counts them, because the real pass drops handled
          // entries before it reports anything.
          const skipped = matchLibrary(timed, library, { kept, minGapSec: 0 }).placements.filter((p) =>
            handled.has(p.entryId),
          ).length;
          const used = new Set(matched.placements.map((p) => p.entryId));
          const entries = library.filter((e) => used.has(e.id)).map(snapshotEntry);
          // Copied only when missing (the render's rule, unlike a tray
          // pick): a match places an entry, it does not swap its art.
          const staged = stageOverlayFiles(entries, library, workdir, workdir);
          const stagedIds = new Set(
            entries.filter((e) => staged.staged.has(overlayStagedFile(e))).map((e) => e.id),
          );
          // Every first mention that found its entry but is NOT being added,
          // with why — so the editor's "added N" can never quietly be fewer
          // than the matches it was told about (Task 6 review). `skipped`
          // stays the spec's "already placed or removed" count on its own.
          const dropped: { entryId: string; word: number; reason: string }[] = [
            ...matched.dropped.map((d) => ({
              entryId: d.entryId,
              word: d.word,
              reason: "too close to another overlay",
            })),
            ...matched.placements
              .filter((p) => !stagedIds.has(p.entryId))
              .map((p) => ({
                entryId: p.entryId,
                word: p.word,
                // `stageOverlayFiles` words its issues by display NAME.
                reason: scrubLibraryPath(
                  staged.issues.find((i) =>
                    i.startsWith(`"${entries.find((e) => e.id === p.entryId)?.name ?? p.entryId}":`),
                  ) ?? "its file could not be staged",
                ),
              })),
          ];
          return send(200, {
            placements: matched.placements.filter((p) => stagedIds.has(p.entryId)),
            entries: entries.filter((e) => stagedIds.has(e.id)),
            skipped,
            dropped,
          });
        }

        if (url.pathname.startsWith("/media/")) {
          if (!workdir) return send(409, { error: "no workdir open" });
          const file = join(workdir, decodeURIComponent(url.pathname.slice("/media/".length)));
          // Never serve outside the workdir, whatever the path claims.
          if (!isInside(workdir, file) || !existsSync(file)) return send(404, { error: "not found" });
          // A staged library SVG (`library/<id>.svg`) gets the same sandbox
          // as `/api/library/file` — it is the same document, opened the
          // same way.
          const type = MIME[extname(file)] ?? "application/octet-stream";
          sendFile(req, res, file, type, true, type === "image/svg+xml" ? IMAGE_SANDBOX_HEADERS : {});
          return;
        }

        const pageDir = opts.pageDir;
        if (pageDir) {
          const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
          const file = join(pageDir, rel);
          if (isInside(pageDir, file) && existsSync(file)) {
            sendFile(req, res, file, MIME[extname(file)] ?? "text/plain", false);
            return;
          }
        }
        send(404, { error: "not found" });
      } catch (err) {
        send(500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  // REJECT on a failed bind, don't crash. Without the error listener an
  // EADDRINUSE is an unhandled 'error' event on the server object, which is
  // fatal to the whole process — that raw Node stack (plus the package
  // manager's ELIFECYCLE after it) is exactly what a busy 5174 printed at
  // users, and `openEditServer` (edit-port.ts) cannot offer to attach to the
  // editor already running there unless the failure comes back as a rejection
  // it can catch. The listener is removed on success so a LATER runtime error
  // (a client resetting a connection) keeps whatever handling http gives it.
  await new Promise<void>((res, rej) => {
    const onError = (err: Error): void => rej(err);
    server.once("error", onError);
    server.listen(opts.port ?? 5174, "127.0.0.1", () => {
      server.off("error", onError);
      res();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 5174);
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      renderChild?.kill();
      server.close();
    },
  };
}
