import { filterScriptArgs, type FilterScriptStyle } from "./ffmpeg-script";
import type { KeptSpan } from "./timemap";

/**
 * `--format cut-clip` — the cut as a plain video file plus a word-timing
 * sidecar on that video's own clock, so another tool can put graphics on
 * ossclip's cut and captions without re-deriving either. No camera, no
 * captions burned in, no reframe: the kept pieces of the source joined, at
 * the source's resolution and frame rate.
 *
 * Same house split as every exporter: plain data in, plain data out (pieces,
 * words, a filter graph, an argv); the CLI owns ffmpeg and the files.
 */

/** One kept piece of the source, frame-snapped, and where it starts in the clip. */
export interface CutClipPiece {
  /** Source seconds, on a whole source frame. */
  srcIn: number;
  srcOut: number;
  /** Clip seconds: the running start of this piece in the joined clip. */
  at: number;
}

/** A piece shorter than this many frames is dropped, not joined as a flash. */
const MIN_PIECE_FRAMES = 2;

/**
 * The cut's pieces on the source's frame grid. `trim` works on whole frames,
 * so un-snapped edges make the video and audio pieces different lengths
 * (video rounds to frames, audio cuts at the sample), and the audio drifts
 * off the picture over dozens of joins. Snapping in integer frames — never
 * accumulating float seconds — keeps every piece an exact frame count, so
 * `atrim` on the same bounds yields audio of exactly the same length.
 *
 * A piece never starts before the previous one ends: two spans can snap onto
 * the same frame, and a frame shown twice is a visible stutter. Under two
 * frames the piece is dropped — a single-frame flash reads as a glitch, not
 * as content.
 */
export function cutClipPieces(
  spans: readonly KeptSpan[],
  fps: number,
): { pieces: CutClipPiece[]; durationSec: number } {
  const pieces: CutClipPiece[] = [];
  let prevOutF = -Infinity;
  let atF = 0;
  for (const s of spans) {
    const inF = Math.max(Math.round(s.srcIn * fps), prevOutF);
    const outF = Math.round(s.srcOut * fps);
    if (outF - inF < MIN_PIECE_FRAMES) continue;
    pieces.push({ srcIn: inF / fps, srcOut: outF / fps, at: atF / fps });
    atF += outF - inF;
    prevOutF = outF;
  }
  return { pieces, durationSec: atF / fps };
}

/** A caption word as render-props stores it: OUTPUT-clock seconds. */
export interface CutClipCaptionWord {
  text: string;
  start: number;
  end: number;
}

export interface CutClipWord {
  text: string;
  /** Clip seconds, 3 decimals. */
  start: number;
  end: number;
}

/** The floor on a word's length — a zero-length word cannot be shown. */
const MIN_WORD_SEC = 0.02;

const round3 = (t: number) => Math.round(t * 1000) / 1000;

/**
 * Output clock → source clock through the render's kept spans. A time in a
 * gap between spans takes the next span's start; past the end, the last
 * span's end.
 */
function outToSrc(t: number, spans: readonly KeptSpan[]): number {
  for (const s of spans) {
    if (t < s.outIn) return s.srcIn;
    if (t < s.outOut) return s.srcIn + (t - s.outIn);
  }
  return spans.length > 0 ? spans[spans.length - 1]!.srcOut : t;
}

/**
 * Source clock → clip clock through the snapped pieces. A source instant
 * that fell in a gap after snapping (or inside a dropped piece) maps to the
 * NEXT piece's start — that is where the clip resumes — and past the last
 * piece, to the clip's end.
 */
function srcToClip(s: number, pieces: readonly CutClipPiece[], durationSec: number): number {
  for (const p of pieces) {
    if (s < p.srcIn) return p.at;
    if (s < p.srcOut) return p.at + (s - p.srcIn);
  }
  return durationSec;
}

/**
 * The caption words on the CLIP clock. The render's output clock and the
 * clip clock differ by the frame snapping (up to a frame per edge, compounding
 * across joins), so words go output → source via `spans` → clip via `pieces`
 * rather than being copied across.
 *
 * Text is passed through untouched and no word is dropped: a consumer laying
 * graphics on the words expects the captions the render showed. In exchange
 * it gets an orderly stream: starts never decrease, every word lasts at least
 * 20 ms, nothing runs past the clip (a start is held back far enough for its
 * 20 ms), times rounded to the millisecond.
 */
export function cutClipWords(
  captionLines: readonly { words: readonly CutClipCaptionWord[] }[],
  spans: readonly KeptSpan[],
  pieces: readonly CutClipPiece[],
  durationSec: number,
): CutClipWord[] {
  const toClip = (t: number) =>
    Math.min(Math.max(srcToClip(outToSrc(t, spans), pieces, durationSec), 0), durationSec);
  const latestStart = Math.max(0, durationSec - MIN_WORD_SEC);
  const out: CutClipWord[] = [];
  let prevStart = 0;
  for (const line of captionLines) {
    for (const w of line.words) {
      const start = Math.min(Math.max(toClip(w.start), prevStart), latestStart);
      const end = Math.min(Math.max(toClip(w.end), start + MIN_WORD_SEC), durationSec);
      const startR = round3(start);
      // Re-floored after rounding: the clamp above can sit a rounding step
      // under the minimum once both ends are rounded independently.
      out.push({ text: w.text, start: startR, end: Math.max(round3(end), round3(startR + MIN_WORD_SEC)) });
      prevStart = start;
    }
  }
  return out;
}

/**
 * Seconds for a filter argument, at microseconds: ffmpeg parses a duration
 * option to integer microseconds anyway, so more digits only add noise.
 */
const sec = (t: number) => String(Number(t.toFixed(6)));

/** The per-edge audio fade — see `cutClipFilter`. */
const EDGE_FADE_SEC = 0.008;

/**
 * The ffmpeg graph joining the pieces: a `trim`/`atrim` pair per piece on the
 * same frame-snapped bounds, then one `concat`. Each audio piece fades in and
 * out over 8 ms: a join inside room tone otherwise lands two unrelated
 * waveform values side by side, and that step is an audible click; 8 ms is
 * far below anything heard as a fade.
 */
export function cutClipFilter(
  pieces: readonly CutClipPiece[],
  opts: { hasAudio: boolean },
): string {
  const chains: string[] = [];
  const pads: string[] = [];
  pieces.forEach((p, i) => {
    const range = `start=${sec(p.srcIn)}:end=${sec(p.srcOut)}`;
    chains.push(`[0:v]trim=${range},setpts=PTS-STARTPTS[v${i}]`);
    pads.push(`[v${i}]`);
    if (opts.hasAudio) {
      const fadeOutAt = sec(p.srcOut - p.srcIn - EDGE_FADE_SEC);
      chains.push(
        `[0:a]atrim=${range},asetpts=PTS-STARTPTS,` +
          `afade=t=in:st=0:d=${EDGE_FADE_SEC},afade=t=out:st=${fadeOutAt}:d=${EDGE_FADE_SEC}[a${i}]`,
      );
      pads.push(`[a${i}]`);
    }
  });
  const tail = opts.hasAudio
    ? `${pads.join("")}concat=n=${pieces.length}:v=1:a=1[v][a]`
    : `${pads.join("")}concat=n=${pieces.length}:v=1:a=0[v]`;
  return [...chains, tail].join(";");
}

/**
 * Past this the graph goes to a file. The ceiling is the OS, not ffmpeg:
 * Windows caps a whole command line at 32 767 characters, and a long take
 * with ~150 joins writes a graph that size (~200 characters a piece with audio).
 */
const INLINE_FILTER_MAX_CHARS = 30_000;

/**
 * The encode's argv. A long graph is handed over in a file, spelled the way
 * `scriptStyle` says this ffmpeg reads one (ffmpeg-script.ts): the default
 * suits ffmpeg 7 and later, so a caller that gets a `script` back builds
 * again with `filterScriptStyle`'s answer for its binary.
 *
 * Encode settings: `-r` pins the source rate (the concat output carries
 * restamped times); crf 16 because this file is an intermediate another tool
 * re-encodes over, so generation loss should be spent there, not here.
 */
export function cutClipArgs(p: {
  input: string;
  outPath: string;
  fps: number;
  filter: string;
  filterScriptPath: string;
  hasAudio: boolean;
  scriptStyle?: FilterScriptStyle;
}): { args: string[]; script?: { path: string; text: string } } {
  const inline = p.filter.length < INLINE_FILTER_MAX_CHARS;
  const graph = inline
    ? ["-filter_complex", p.filter]
    : filterScriptArgs(p.scriptStyle ?? "file-option", "complex", p.filterScriptPath);
  const args = [
    "-hide_banner",
    "-i", p.input,
    ...graph,
    "-map", "[v]",
    ...(p.hasAudio ? ["-map", "[a]"] : []),
    "-r", String(p.fps),
    "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
    "-movflags", "+faststart",
    "-y", p.outPath,
  ];
  return inline ? { args } : { args, script: { path: p.filterScriptPath, text: p.filter } };
}

/** The `.words.json` sidecar beside the clip. */
export interface CutClipWordsFile {
  /** The clip's basename — the sidecar travels with it, so no directory. */
  source: string;
  transcriber: "ossclip";
  /** Clip seconds. */
  duration: number;
  words: CutClipWord[];
}

export function cutClipWordsFile(p: {
  clipBasename: string;
  durationSec: number;
  words: CutClipWord[];
}): CutClipWordsFile {
  return { source: p.clipBasename, transcriber: "ossclip", duration: p.durationSec, words: p.words };
}
