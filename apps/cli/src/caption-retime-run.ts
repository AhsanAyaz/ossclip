/**
 * Post-cut caption retiming — the I/O half (pure half and the why:
 * packages/core/src/caption-retime.ts). One whisper decode of the cut audio,
 * cached in `<workdir>/caption-times.json` on the SOURCE clock, so a later
 * cut that only removes material reuses it; only restored material re-runs it.
 *
 * Never fails a produce: captions with the transcript's own stamps are what
 * every run shipped before this pass, so any error here degrades to exactly
 * that, with one line saying so.
 */
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CAPTION_TIMES_VERSION,
  compressArgs,
  coverageSatisfies,
  displayTimesOf,
  remapWords,
  retimePlan,
  retimeWords,
  run,
  runWhisper,
  type CaptionTimesFile,
  type TimeMap,
  type Transcript,
} from "@ossclip/core";

export const CAPTION_TIMES_BASENAME = "caption-times.json";

export interface CaptionRetimeInput {
  ffmpegPath: string;
  whisperPath: string;
  modelPath: string;
  /** Model name, recorded in the cache: a different model re-decodes. */
  model: string;
  language?: string;
  prompt?: string;
  /** The workdir's audio.wav (source clock). */
  audioPath: string;
  work: string;
  map: TimeMap;
  transcript: Transcript;
  durationSec: number;
}

export interface CaptionRetimeOutcome {
  displayTimes: Map<number, { start: number; end: number }> | null;
  /** One line for the console and report.txt. */
  line: string;
}

export async function retimeCaptions(p: CaptionRetimeInput): Promise<CaptionRetimeOutcome> {
  const path = join(p.work, CAPTION_TIMES_BASENAME);
  try {
    let decodedSrc: CaptionTimesFile["decoded"] | null = null;
    let cachedLine = "";
    if (existsSync(path)) {
      const cached = JSON.parse(await readFile(path, "utf8")) as CaptionTimesFile;
      if (coverageSatisfies(cached, p.map, p.model)) {
        decodedSrc = cached.decoded;
        cachedLine = ", cached decode";
      }
    }
    if (decodedSrc === null) {
      const plan = retimePlan(p.map, p.durationSec);
      if (plan.length === 0) return { displayTimes: null, line: "▸ captions: nothing kept to retime" };
      const wav = join(p.work, "audio-cut-retime.wav");
      const { args, script } = compressArgs(p.audioPath, wav, plan);
      if (script) await writeFile(script.path, script.text);
      try {
        await run(p.ffmpegPath, args);
        const decoded = await runWhisper(
          {
            whisperPath: p.whisperPath,
            modelPath: p.modelPath,
            outBase: join(p.work, "whisper-cut-retime"),
            // whisper-cli.ts keepContext: -mc 0 tripled words timed in silence here.
            keepContext: true,
            ...(p.language !== undefined ? { language: p.language } : {}),
            ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
          },
          wav,
        );
        decodedSrc = remapWords(decoded.words, plan);
      } finally {
        await rm(wav, { force: true });
        if (script) await rm(script.path, { force: true });
      }
      const file: CaptionTimesFile = {
        version: CAPTION_TIMES_VERSION,
        model: p.model,
        coverage: p.map.spans.map((s) => ({ srcIn: s.srcIn, srcOut: s.srcOut })),
        decoded: decodedSrc,
      };
      await writeFile(path, JSON.stringify(file));
    }
    const result = retimeWords(p.transcript.words, p.map, decodedSrc);
    const extra = result.kept > 0 ? `, ${result.kept} kept their transcript time` : "";
    return {
      displayTimes: displayTimesOf(result.times),
      line: `▸ captions retimed on the cut (${result.times.length} words${extra}${cachedLine})`,
    };
  } catch (err) {
    return {
      displayTimes: null,
      line: `  ⚠ caption retime skipped (${(err as Error).message.split("\n")[0]}) — captions use the transcript's times`,
    };
  }
}
