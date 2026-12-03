/**
 * How a filter too long for argv is handed to ffmpeg — which depends on the
 * ffmpeg.
 *
 * Up to ffmpeg 6 the only way is a dedicated option per filter kind:
 * `-filter_script:a <file>`, `-filter_complex_script <file>`. ffmpeg 7 added
 * a general one — any option reads its value from a file when its name is
 * prefixed with `/` (`-/af <file>`) — and deprecated the dedicated options;
 * ffmpeg 8 removed them. So neither spelling runs everywhere:
 * `-filter_script:a` on this project's dev machine (n9.1, 2026-12-03) is
 * "Unrecognized option 'filter_script:a'", which silently cost every long
 * stop-start recording its two-pass transcript and its caption retime; and
 * `-/af` on a 6.1 is "Unrecognized option '/af'".
 *
 * Pure half first (`openCommand`'s split): the version text → the style →
 * the argv. `filterScriptStyle` is the one spawn.
 */
import { run } from "./exec";

export type FilterScriptStyle = "file-option" | "dedicated";

/**
 * ffmpeg's major version from `ffmpeg -version`, or null when the build does
 * not say: "ffmpeg version n9.1", "6.1.1-3ubuntu5", "7.0.2-static" read as
 * 9, 6, 7; a git snapshot ("N-112233-gabc1234") has no release number.
 * Windows nightlies are named by date ("2024-06-13-git-…") and come back as
 * the year — `filterScriptStyleFor` knows.
 */
export function ffmpegMajor(versionOutput: string): number | null {
  const m = /^ffmpeg version n?(\d+)[.-]/m.exec(versionOutput);
  return m ? Number(m[1]) : null;
}

/** First ffmpeg with `-/option <file>`, and when its master branch got it. */
const FILE_OPTION_SINCE_MAJOR = 7;
const FILE_OPTION_SINCE_YEAR = 2024;

/**
 * The style a given major takes. Unknown is read as current: a build with no
 * release number is a snapshot of master, and master has had the file option
 * since early 2024 and lost the dedicated ones since.
 */
export function filterScriptStyleFor(major: number | null): FilterScriptStyle {
  if (major === null) return "file-option";
  if (major >= 1000) return major >= FILE_OPTION_SINCE_YEAR ? "file-option" : "dedicated";
  return major >= FILE_OPTION_SINCE_MAJOR ? "file-option" : "dedicated";
}

/** The two argv words that make ffmpeg read `kind`'s filter from `path`. */
export function filterScriptArgs(
  style: FilterScriptStyle,
  kind: "audio" | "complex",
  path: string,
): string[] {
  if (kind === "audio") return [style === "file-option" ? "-/af" : "-filter_script:a", path];
  return [style === "file-option" ? "-/filter_complex" : "-filter_complex_script", path];
}

const styles = new Map<string, Promise<FilterScriptStyle>>();

/**
 * The style `ffmpegPath` takes, asked once per binary. A binary that will not
 * even print its version is read as current — the encode that follows will
 * report the real problem in its own words.
 */
export function filterScriptStyle(ffmpegPath: string): Promise<FilterScriptStyle> {
  let known = styles.get(ffmpegPath);
  if (known === undefined) {
    known = run(ffmpegPath, ["-version"], { allowNonZero: true }).then(
      (r) => filterScriptStyleFor(ffmpegMajor(r.stdout)),
      () => "file-option" as const,
    );
    styles.set(ffmpegPath, known);
  }
  return known;
}
