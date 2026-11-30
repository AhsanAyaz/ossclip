import { describe, expect, it, afterEach, vi } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  YOUTUBE_APPROVED_BASENAME,
  type GenerateThumbnailImageOptions,
  type LoadedSfxSound,
  type LutLibrary,
  type SfxLibrary,
} from "@ossclip/core";
import { startEditServer } from "../src/edit";
import { EditHealthSchema } from "../src/edit-health";

let close: (() => void) | undefined;
afterEach(() => close?.());

const CLIP_CONTENT = "not-a-real-video";

// Opening a workdir records it as a recent project (R17 §83) — EVERY server
// in this suite must aim that write at a tmp dir, or a test run appends its
// throwaway fixtures to the runner's real ~/.ossclip picker list.
const SHARED_RECENTS = join(tmpdir(), "ossclip-test-recents");

async function fixtureWorkdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ossclip-edit-"));
  await writeFile(
    join(dir, "render-props.json"),
    JSON.stringify({ videoFileName: "clip.mp4", sceneCues: [], captionLines: [], spans: [] }),
  );
  await writeFile(join(dir, "clip.mp4"), CLIP_CONTENT);
  return dir;
}

/**
 * A command.json whose "render" is a real node SCRIPT FILE, not `node -e`:
 * since §129 the render endpoint prepends the `produce` literal to any
 * recorded args that lack it, and with `-e` the first arg IS the program
 * text — the healed argv would evaluate the string "produce" instead of the
 * fixture. A script file keeps args in the modern `["produce", …]` shape
 * the endpoint leaves untouched (the §129 tests below pass legacy args on
 * purpose).
 */
async function recordCommand(dir: string, code: string, args: string[] = ["produce"]): Promise<void> {
  await writeFile(join(dir, "recorded.cjs"), code);
  await writeFile(
    join(dir, "command.json"),
    JSON.stringify({
      execPath: process.execPath,
      execArgv: [],
      script: join(dir, "recorded.cjs"),
      args,
      cwd: dir,
    }),
  );
}

/** Poll the render status until the child exits (or ~5s passes). */
async function awaitRenderExit(url: string): Promise<{ exitCode: number | null; lines: string[] }> {
  let status = { running: true, exitCode: null as number | null, lines: [] as string[] };
  for (let i = 0; i < 50 && (status.running || status.exitCode === null); i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = await (await fetch(`${url}/api/render/status`)).json();
  }
  return status;
}

describe("edit server", () => {
  it("serves the production document", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/production`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.renderProps.videoFileName).toBe("clip.mp4");
    expect(body.overrides).toEqual({
      theme: {},
      scenes: {},
      captions: {},
      captionWordsHidden: {},
      captionRangeEdits: [],
      captionLineTiming: {},
      captionLineWindows: {},
      splits: [],
      cuts: [],
      cleanup: { reasons: {}, kept: [], dismissed: [] },
    });
  });

  it("says whether the project is a script project, from production.json's stored script (§163)", async () => {
    // The editor's backdrop names are keyed on the STORED script, not on
    // --script: a Render replays without the flag and carries the record.
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const get = async () => (await (await fetch(`${server.url}/api/production`)).json()).scriptProject;
    // No production.json at all.
    expect(await get()).toBe(false);
    await writeFile(join(dir, "production.json"), JSON.stringify({ scenes: [] }));
    expect(await get()).toBe(false);
    // A record that does not parse is no record (storedScriptFrom's rule).
    await writeFile(join(dir, "production.json"), JSON.stringify({ script: { text: 7 } }));
    expect(await get()).toBe(false);
    await writeFile(join(dir, "production.json"), JSON.stringify({ script: { text: "# Intro\nhello" } }));
    expect(await get()).toBe(true);
  });

  it("identifies itself and its project on /api/health", async () => {
    // The contract the port-conflict flow attaches on (edit-health.ts): a
    // second `ossclip edit` on this same workdir must be able to recognise
    // THIS server rather than dying on EADDRINUSE.
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/health`);
    expect(res.status).toBe(200);
    const body = EditHealthSchema.parse(await res.json());
    expect(body.workdir).toBe(dir);
    expect(body.pid).toBe(process.pid);
    // Read from the manifest, never a literal (R22 §113) — so this asserts
    // agreement with package.json rather than a number typed twice.
    expect(body.version).toBe(
      JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
    );
  });

  it("reports the picker state on /api/health when no project is open", async () => {
    // Null, not omitted: the flow compares workdirs, and a bare `ossclip edit`
    // attaching to a server that HAS a project open would silently switch the
    // user's project (R17 §83's mutable workdir).
    const server = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = EditHealthSchema.parse(await (await fetch(`${server.url}/api/health`)).json());
    expect(body.workdir).toBeNull();
  });

  it("refuses another site: a rebinding Host or a cross-site Origin gets 403 on every route", async () => {
    // edit-origin.ts. A raw node:http request, because fetch() will not let a
    // test set Host, and Host is exactly what a DNS-rebinding page controls.
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const { port } = new URL(server.url);
    const status = (path: string, headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const r = httpRequest({ host: "127.0.0.1", port: Number(port), path, headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.on("error", reject);
        r.end();
      });
    expect(await status("/api/production", { host: `evil.example:${port}` })).toBe(403);
    expect(await status("/", { host: `evil.example:${port}` })).toBe(403);
    expect(await status("/api/production", { host: `127.0.0.1:${port}`, origin: "https://evil.example" })).toBe(403);
    // The editor itself, and the second `ossclip edit` probing health, still get in.
    expect(await status("/api/production", { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` })).toBe(200);
    expect(await status("/api/health", { host: `localhost:${port}` })).toBe(200);
  });

  it("saves overrides to disk", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const doc = { theme: {}, scenes: { "scene-0": { props: { value: "999%" }, elements: {} } } };
    const res = await fetch(`${server.url}/api/overrides`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(200);
    const onDisk = JSON.parse(await readFile(join(dir, "overrides.json"), "utf8"));
    expect(onDisk.scenes["scene-0"].props.value).toBe("999%");
  });

  it("serves a pre-§137 doc as parsed — the caption key migration is the EDITOR's job", async () => {
    // §137 Task 6's decision, pinned at the endpoint it was made about. The
    // migration resolves a positional key by taking the source anchor of the
    // word it named, and THESE ARE THE WORDS IT WOULD ASK: served exactly as
    // the pre-§137 file holds them, with no `srcStart` on any of them. A
    // `migrateCaptionKeys` call here would therefore resolve nothing, report
    // every edit as lost, and return an empty caption map — inert in
    // production while passing a test written against repaired lines. The
    // editor backfills these words on load (`anchorCaptionLines`) and
    // migrates against the result, which is the only place both halves exist.
    // If the repair ever DOES move server-side, this test is the thing to
    // change deliberately rather than the thing to notice afterwards.
    const dir = await fixtureWorkdir();
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({
        videoFileName: "clip.mp4",
        sceneCues: [],
        spans: [{ srcIn: 10, srcOut: 41.9, outIn: 0, outOut: 31.9 }],
        captionLines: [
          { words: [{ text: "batch,", start: 0.09, end: 0.47 }], start: 0.09, end: 0.47 },
        ],
      }),
    );
    await writeFile(
      join(dir, "overrides.json"),
      JSON.stringify({ captions: { "0": { text: "Bash,", was: "batch," } } }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/production`)).json();
    expect(Object.keys(body.overrides.captions)).toEqual(["0"]);
    expect(body.renderProps.captionLines[0].words[0].srcStart).toBeUndefined();
  });

  it("rejects a malformed override document rather than writing it", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/overrides`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenes: { "scene-0": { elements: { v: { scale: -3 } } } } }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a workdir with no production in it, naming the directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-empty-"));
    await expect(startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS })).rejects.toThrow(dir);
  });

  it("refuses a %2F-encoded traversal into a numeric-prefix sibling directory", async () => {
    // Reviewer's concrete failing input: workdir "clip-1"-shaped, sibling
    // "clip-10"-shaped — a naive `file.startsWith(workdir)` check is fooled
    // because "/tmp/clip-10" starts with the string "/tmp/clip-1".
    const dir = await fixtureWorkdir();
    const siblingDir = `${dir}0`; // e.g. ossclip-edit-XXXXXX -> ossclip-edit-XXXXXX0
    await mkdir(siblingDir, { recursive: true });
    await writeFile(join(siblingDir, "secret.txt"), "TOP SECRET NUMERIC SIBLING");

    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/..%2F${basename(siblingDir)}%2Fsecret.txt`);
    const body = await res.text();
    expect(res.status).toBe(404);
    expect(body).not.toContain("TOP SECRET NUMERIC SIBLING");
  });

  it("refuses a %2F-encoded traversal into a hyphen-suffixed sibling directory", async () => {
    // Reviewer's second concrete input: "/tmp/wd" vs "/tmp/wd-evil/secret" —
    // same class of bug, different sibling-naming shape.
    const dir = await fixtureWorkdir();
    const siblingDir = `${dir}-evil`;
    await mkdir(siblingDir, { recursive: true });
    await writeFile(join(siblingDir, "secret.txt"), "TOP SECRET HYPHEN SIBLING");

    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/..%2F${basename(siblingDir)}%2Fsecret.txt`);
    const body = await res.text();
    expect(res.status).toBe(404);
    expect(body).not.toContain("TOP SECRET HYPHEN SIBLING");
  });

  // chmod 000 does not stop root — the read succeeds and the 500 path never
  // fires. Skipped rather than left red in containered CI running as root.
  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "turns a mid-stream read failure into a 500 instead of crashing",
  async () => {
    const dir = await fixtureWorkdir();
    // Passes the existsSync check but fails when the stream actually opens.
    await chmod(join(dir, "clip.mp4"), 0o000);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/clip.mp4`);
    expect(res.status).toBe(500);
    await chmod(join(dir, "clip.mp4"), 0o644);
  });

  it("412 without command.json, and the production doc says the button can't work", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/render`, { method: "POST" });
    expect(res.status).toBe(412);
    const prod = await (await fetch(`${server.url}/api/production`)).json();
    expect(prod.canRender).toBe(false);
  });

  it("replays ONLY the recorded argv, capturing output — the request body is never executed", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log('hi from the recorded command')");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    // A client-supplied command in the body must be IGNORED outright — a
    // locally-bound server that ran it would still be a browser-reachable
    // shell.
    const res = await fetch(`${server.url}/api/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ execPath: "/bin/sh", script: "-c", args: ["echo pwned"] }),
    });
    expect(res.status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    expect(status.lines.join("\n")).toContain("hi from the recorded command");
    expect(status.lines.join("\n")).not.toContain("pwned");
    // The spawn stamp rides along (R13) — the panel's elapsed clock derives
    // from the SERVER's time so a page reload mid-render stays honest.
    expect(typeof (status as { startedAt?: number }).startedAt).toBe("number");
    // The production doc now reports the button usable.
    const prod = await (await fetch(`${server.url}/api/production`)).json();
    expect(prod.canRender).toBe(true);
  });

  it("§129: a legacy record missing the `produce` literal is healed at spawn", async () => {
    // The field artifact's exact shape: a pre-fix wizard/bare-path run
    // recorded process.argv — `["./folder", "--llm", …]`, no `produce` — and
    // replaying it verbatim died with "error: unknown option '--llm'". The
    // endpoint must prepend the literal so the existing workdir renders
    // WITHOUT re-producing.
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "./folder",
      "--llm",
      "mock",
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    const argvLine = status.lines.find((l) => l.startsWith("["));
    expect(argvLine).toBeDefined();
    expect(JSON.parse(argvLine!)).toEqual(["produce", "./folder", "--llm", "mock"]);
  });

  // Explainer plan Review Focus 5: Re-plan of a `--script` project after the
  // script file was moved or deleted plans from the text the PROJECT stored.
  it("Re-plan of a script project plans from the stored text, not the recorded file", async () => {
    const dir = await fixtureWorkdir();
    const text = "🎬 Title: hello\n🗣️ hello there";
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({ script: { text, sourcePath: "/gone/script.md" } }),
    );
    // The record a previous editor Render left: --scenes pinned, no --script.
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "produce",
      "./take.mp4",
      "--scenes",
      join(dir, "scenes-reviewed.json"),
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replan: true }),
    });
    expect(res.status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    const argv = JSON.parse(status.lines.find((l) => l.startsWith("["))!) as string[];
    expect(argv).toEqual(["produce", "./take.mp4", "--script", join(dir, "script.md")]);
    expect(await readFile(join(dir, "script.md"), "utf8")).toBe(text);
  });

  it("Re-plan of a project with no stored script replays the record untouched", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "produce",
      "./take.mp4",
      "--produce",
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    await fetch(`${server.url}/api/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replan: true }),
    });
    const status = await awaitRenderExit(server.url);
    const argv = JSON.parse(status.lines.find((l) => l.startsWith("["))!) as string[];
    expect(argv).toEqual(["produce", "./take.mp4", "--produce"]);
    expect(existsSync(join(dir, "script.md"))).toBe(false);
  });

  // Plan B2a Review Focus 5 (§169): Render on a storyboard project with no
  // approved shot has no scenes to pin. Replaying the recorded `--storyboard`
  // as it is would make a storyboard run (no video); an empty pin strips it.
  it("Render of a storyboard command with no scenes pins an empty plan and drops --storyboard and --assets", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "production.json"), JSON.stringify({ version: 1 }));
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "produce",
      "./take.mp4",
      "--storyboard",
      "--assets",
      "/v/assets",
      "--no-render",
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    const argv = JSON.parse(status.lines.find((l) => l.startsWith("["))!) as string[];
    expect(argv).toEqual(["produce", "./take.mp4", "--no-render", "--scenes", join(dir, "scenes-reviewed.json")]);
    expect(JSON.parse(await readFile(join(dir, "scenes-reviewed.json"), "utf8"))).toEqual([]);
  });

  it("Render of a command without --storyboard and no scenes still replays the record untouched", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "production.json"), JSON.stringify({ version: 1 }));
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", ["produce", "./take.mp4", "--produce"]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const status = await awaitRenderExit(server.url);
    const argv = JSON.parse(status.lines.find((l) => l.startsWith("["))!) as string[];
    expect(argv).toEqual(["produce", "./take.mp4", "--produce"]);
    expect(existsSync(join(dir, "scenes-reviewed.json"))).toBe(false);
  });

  it("serves a clip WebM over /media/ as video/webm", async () => {
    const dir = await fixtureWorkdir();
    await mkdir(join(dir, "clips"));
    await writeFile(join(dir, "clips", "0123456789ab.webm"), "webm-bytes");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/clips/0123456789ab.webm`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/webm");
  });

  it("§129: a modern record already starting with `produce` replays untouched", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "produce",
      "./folder",
      "--llm",
      "mock",
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    const argvLine = status.lines.find((l) => l.startsWith("["));
    expect(argvLine).toBeDefined();
    // Exactly one `produce` — the heal must never stack a second one.
    expect(JSON.parse(argvLine!)).toEqual(["produce", "./folder", "--llm", "mock"]);
  });

  // 2026-08-18 field cascade: a custom out INSIDE a recorded FOLDER input
  // means the next produce ingests the output as a source clip, re-keys the
  // workdir and silently abandons the saved edits. The endpoint mirrors
  // produce's own refusal so the failure is a 400 the page can show, not a
  // spawned child dying in the log tail. The input is derived from the
  // RECORDED command only — never the request body.
  it("400s a custom out inside a recorded folder input, spawning nothing", async () => {
    const dir = await fixtureWorkdir();
    const clips = join(dir, "clips");
    await mkdir(clips);
    await recordCommand(dir, "console.log('must never run')", ["produce", clips, "--llm", "mock"]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ out: join(clips, "final.mp4") }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/ingest this output as a source clip/);
    // Refused at the gate — no child was spawned.
    const status = await (await fetch(`${server.url}/api/render/status`)).json();
    expect(status.running).toBe(false);
  });

  it("a custom out BESIDE the recorded folder passes through to the spawn", async () => {
    const dir = await fixtureWorkdir();
    const clips = join(dir, "clips");
    await mkdir(clips);
    await recordCommand(dir, "console.log(JSON.stringify(process.argv.slice(2)))", [
      "produce",
      clips,
      "--llm",
      "mock",
    ]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    // The default out shape itself: a sibling sharing the folder's prefix,
    // which a naive startsWith containment check would wrongly refuse.
    const out = join(dir, "clips.ossclip.mp4");
    const res = await fetch(`${server.url}/api/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ out }),
    });
    expect(res.status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    const argvLine = status.lines.find((l) => l.startsWith("["));
    expect(argvLine).toBeDefined();
    expect(JSON.parse(argvLine!)).toEqual(["produce", clips, "--llm", "mock", "--out", out]);
  });

  it("tells the child which workdir it is replaying (OSSCLIP_REPLAY_WORKDIR)", async () => {
    // Part 3 of the same field cascade: produce compares this against the
    // workdir it derives and warns when the folder re-keyed — the edits in
    // THIS workdir's overrides.json would not apply to that render.
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log('replaying: ' + process.env.OSSCLIP_REPLAY_WORKDIR)");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const status = await awaitRenderExit(server.url);
    expect(status.exitCode).toBe(0);
    expect(status.lines.join("\n")).toContain(`replaying: ${dir}`);
  });

  it("pins INIT_CWD to the recorded cwd, over the editor's own (2026-11-30)", async () => {
    // An editor started via `pnpm ossclip edit` carries the checkout's
    // INIT_CWD; produce resolves `produce .` against it, so the replay looked
    // for clips in the source tree.
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log('init: ' + process.env.INIT_CWD)");
    const before = process.env.INIT_CWD;
    process.env.INIT_CWD = "/somewhere/else";
    try {
      const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
      close = server.close;
      expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
      const status = await awaitRenderExit(server.url);
      expect(status.lines.join("\n")).toContain(`init: ${dir}`);
    } finally {
      if (before === undefined) delete process.env.INIT_CWD;
      else process.env.INIT_CWD = before;
    }
  });

  it("cancel kills the child and the status says CANCELLED, not failed (R16 §60)", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "setTimeout(() => {}, 10000)");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    // Nothing to cancel yet — 409, not a silent ok.
    expect((await fetch(`${server.url}/api/render/cancel`, { method: "POST" })).status).toBe(409);
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${server.url}/api/render/cancel`, { method: "POST" })).status).toBe(202);
    let status = { running: true, exitCode: null as number | null, cancelled: false };
    for (let i = 0; i < 50 && (status.running || status.exitCode === null); i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = await (await fetch(`${server.url}/api/render/status`)).json();
    }
    expect(status.running).toBe(false);
    expect(status.cancelled).toBe(true);
    // A NEW render resets the flag — the last run's cancel is not this run's.
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const fresh = await (await fetch(`${server.url}/api/render/status`)).json();
    expect(fresh.cancelled).toBe(false);
  });

  it("409 while a render is already running; server close kills the child", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "setTimeout(() => {}, 10000)");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(409);
    const status = await (await fetch(`${server.url}/api/render/status`)).json();
    expect(status.running).toBe(true);
    // afterEach's close() kills the child — the suite must not hang on it.
  });

  it("honours a Range request with a 206 and Content-Range", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/clip.mp4`, { headers: { range: "bytes=0-3" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-3/${CLIP_CONTENT.length}`);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    const body = await res.text();
    expect(body).toBe(CLIP_CONTENT.slice(0, 4));
  });

  it("serves audio.wav as audio/wav — the timing editor's waveform source", async () => {
    // produce writes `audio.wav` into every workdir, and the caption timing
    // editor fetches it through /media. octet-stream happens to satisfy
    // fetch + decodeAudioData, but not a future <audio> element, so the
    // type is pinned here.
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "audio.wav"), "not-a-real-wav");
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/media/audio.wav`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(await res.text()).toBe("not-a-real-wav");
  });
});

describe("reveal output (/api/reveal-output, 2026-08-18)", () => {
  // Every test injects the `reveal` seam (the `generateThumbnail` pattern) —
  // the live path would pop a real Finder/Explorer window on the runner.

  it("412 with no command.json, and with a record that carries no out", async () => {
    const dir = await fixtureWorkdir();
    const revealed: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      reveal: (p) => revealed.push(p),
    });
    close = server.close;
    expect((await fetch(`${server.url}/api/reveal-output`, { method: "POST" })).status).toBe(412);
    // A record without -o/--out (and no top-level out) has nothing to reveal
    // either — same 412, not a guess at produce's default out.
    await recordCommand(dir, "console.log('hi')");
    expect((await fetch(`${server.url}/api/reveal-output`, { method: "POST" })).status).toBe(412);
    expect(revealed).toEqual([]);
  });

  it("404 when an out is recorded but nothing has been rendered there yet", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "console.log('hi')", [
      "produce",
      "clip.mp4",
      "-o",
      join(dir, "final.mp4"),
    ]);
    const revealed: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      reveal: (p) => revealed.push(p),
    });
    close = server.close;
    expect((await fetch(`${server.url}/api/reveal-output`, { method: "POST" })).status).toBe(404);
    expect(revealed).toEqual([]);
  });

  it("reveals the recorded out when the file exists", async () => {
    const dir = await fixtureWorkdir();
    const out = join(dir, "final.mp4");
    await writeFile(out, "rendered");
    // The argv spelling — a legacy record without the top-level `out` field
    // still resolves through -o against the recorded cwd (recordedOutPath's
    // one spelling of the rule).
    await recordCommand(dir, "console.log('hi')", ["produce", "clip.mp4", "-o", "final.mp4"]);
    const revealed: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      reveal: (p) => revealed.push(p),
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/reveal-output`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, path: out });
    expect(revealed).toEqual([out]);
  });

  it("NEVER takes a path from the request body — the recorded out wins", async () => {
    // The security stance at the top of edit.ts: this server binds locally,
    // but an endpoint acting on a client-named path is the same door as
    // spawning a client-supplied command. The decoy EXISTS, so a body-reading
    // implementation would happily 200 on it — only ignoring the body
    // reveals the recorded out instead.
    const dir = await fixtureWorkdir();
    const out = join(dir, "final.mp4");
    await writeFile(out, "rendered");
    await recordCommand(dir, "console.log('hi')", ["produce", "clip.mp4", "-o", out]);
    const revealed: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      reveal: (p) => revealed.push(p),
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/reveal-output`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(dir, "clip.mp4") }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).path).toBe(out);
    expect(revealed).toEqual([out]);
  });
});

describe("project open and switch (R17 §83)", () => {
  // Every test points `recentDir` at its own tmp dir — the suite must never
  // read or write the runner's real ~/.ossclip.
  const tmpRecentDir = (): Promise<string> => mkdtemp(join(tmpdir(), "ossclip-recent-"));

  it("starts with NO workdir: production says so, and workdir endpoints 409", async () => {
    const server = await startEditServer(undefined, { port: 0, recentDir: await tmpRecentDir() });
    close = server.close;
    const prod = await (await fetch(`${server.url}/api/production`)).json();
    expect(prod.noWorkdir).toBe(true);
    expect(prod.recent).toEqual([]);
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(409);
    expect((await fetch(`${server.url}/media/clip.mp4`)).status).toBe(409);
    const put = await fetch(`${server.url}/api/overrides`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: {}, scenes: {}, captions: {}, splits: [] }),
    });
    expect(put.status).toBe(409);
  });

  it("POST /api/workdir opens a project and records it recent; a bad dir 400s", async () => {
    const recentDir = await tmpRecentDir();
    const dir = await fixtureWorkdir();
    const server = await startEditServer(undefined, { port: 0, recentDir });
    close = server.close;
    const bad = await fetch(`${server.url}/api/workdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(dir, "nope") }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("render-props.json");
    const ok = await fetch(`${server.url}/api/workdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: dir }),
    });
    expect(ok.status).toBe(200);
    const prod = await (await fetch(`${server.url}/api/production`)).json();
    expect(prod.noWorkdir).toBeUndefined();
    expect(prod.workdir).toBe(dir);
    expect(prod.renderProps.videoFileName).toBe("clip.mp4");
    expect(prod.recent).toContain(dir);
    // Media serves from the opened project — the 409 state is over.
    expect((await fetch(`${server.url}/media/clip.mp4`)).status).toBe(200);
  });

  it("switching projects swaps the served workdir and stacks recents newest-first", async () => {
    const recentDir = await tmpRecentDir();
    const a = await fixtureWorkdir();
    const b = await fixtureWorkdir();
    await writeFile(join(b, "clip.mp4"), "b-clip");
    const server = await startEditServer(a, { port: 0, recentDir });
    close = server.close;
    const res = await fetch(`${server.url}/api/workdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: b }),
    });
    expect(res.status).toBe(200);
    expect(await (await fetch(`${server.url}/media/clip.mp4`)).text()).toBe("b-clip");
    const prod = await (await fetch(`${server.url}/api/production`)).json();
    expect(prod.workdir).toBe(b);
    expect(prod.recent.slice(0, 2)).toEqual([b, a]);
  });

  it("refuses a switch while a render is running", async () => {
    const dir = await fixtureWorkdir();
    await recordCommand(dir, "setTimeout(() => {}, 10000)");
    const other = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: await tmpRecentDir() });
    close = server.close;
    expect((await fetch(`${server.url}/api/render`, { method: "POST" })).status).toBe(202);
    const res = await fetch(`${server.url}/api/workdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: other }),
    });
    expect(res.status).toBe(409);
  });

  it("GET /api/fs lists directories only, projects flagged and sorted first", async () => {
    const root = await mkdtemp(join(tmpdir(), "ossclip-fs-"));
    await mkdir(join(root, "aaa-plain"));
    await mkdir(join(root, "zzz-proj"));
    await writeFile(join(root, "zzz-proj", "render-props.json"), "{}");
    await writeFile(join(root, "some-file.txt"), "not a directory");
    const server = await startEditServer(undefined, { port: 0, recentDir: await tmpRecentDir() });
    close = server.close;
    const res = await fetch(`${server.url}/api/fs?dir=${encodeURIComponent(root)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dir: string;
      parent: string | null;
      isWorkdir: boolean;
      entries: Array<{ name: string; path: string; isWorkdir: boolean }>;
    };
    expect(body.dir).toBe(root);
    expect(body.parent).toBe(tmpdir());
    expect(body.isWorkdir).toBe(false);
    // The project sorts FIRST despite its name sorting last — flag beats name.
    expect(body.entries.map((e) => e.name)).toEqual(["zzz-proj", "aaa-plain"]);
    expect(body.entries[0]!.isWorkdir).toBe(true);
    expect(body.entries[1]!.isWorkdir).toBe(false);
  });
});

describe("AI thumbnail endpoints (2026-08-17)", () => {
  // EVERY server here injects `loadCfg: () => ({})` — the panel's config
  // fallback must never read the runner's real ~/.ossclip/config.json (the
  // SHARED_RECENTS rule applied to reads).
  const noCfg = (): Record<string, never> => ({});
  afterEach(() => vi.unstubAllEnvs());

  /** A workdir whose command.json pins --youtube + a portrait that exists,
   * plus a recorded out — the fully-configured baseline. */
  async function thumbnailWorkdir(): Promise<{ dir: string; portrait: string; out: string }> {
    const dir = await fixtureWorkdir();
    const portrait = join(dir, "portrait.png");
    await writeFile(portrait, "not-a-real-png");
    const out = join(dir, "final.mp4");
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4", "--youtube", "--portrait", portrait],
        cwd: dir,
        out,
      }),
    );
    return { dir, portrait, out };
  }

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
    });
    close = server.close;
    expect((await fetch(`${server.url}/api/thumbnail`)).status).toBe(409);
    expect((await fetch(`${server.url}/api/thumbnail/image`)).status).toBe(409);
    expect(
      (await fetch(`${server.url}/api/thumbnail/regenerate`, { method: "POST" })).status,
    ).toBe(409);
  });

  it("a pinned --no-youtube reads unavailable/no-youtube — the pin is the replay truth", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4", "--no-youtube"],
        cwd: dir,
      }),
    );
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(body).toMatchObject({ status: "unavailable", reason: "no-youtube", concept: null });
    expect(body.imageUrl).toBeNull();
    // Regenerate against an unavailable project is a precondition failure —
    // 412 like a render without command.json, never a paid call.
    const regen = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concept: { scene: "s", overlayText: "o", styleNotes: "n" } }),
    });
    expect(regen.status).toBe(412);
  });

  it("fully configured but nothing generated yet: ready/never-generated, null concept and image", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(body).toMatchObject({ status: "ready", reason: "never-generated", concept: null });
    expect(body.imageUrl).toBeNull();
    expect(typeof body.model).toBe("string");
    expect((await fetch(`${server.url}/api/thumbnail/image`)).status).toBe(404);
  });

  it("the approved concept wins the prefill; a {skip:true} file reads as skipped", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    const concept = { scene: "a terminal", overlayText: "SHIP IT", styleNotes: "dark" };
    // A cache the approved file must outrank — the approval is the user's
    // decision, the cache is only what the last produce prompted with.
    await writeFile(join(dir, "thumbnail-concept-aaaaaaaa.json"), JSON.stringify({
      scene: "cached scene", overlayText: "CACHED", styleNotes: "cached",
    }));
    await writeFile(join(dir, "thumbnail-concept-approved.json"), JSON.stringify(concept));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(body.status).toBe("ready");
    expect(body.concept).toEqual(concept);

    await writeFile(join(dir, "thumbnail-concept-approved.json"), JSON.stringify({ skip: true }));
    const skipped = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(skipped).toMatchObject({ status: "skipped", reason: "skip-file" });
    // With the approval now a skip, the cache is the prefill again.
    expect(skipped.concept).toEqual({
      scene: "cached scene",
      overlayText: "CACHED",
      styleNotes: "cached",
    });
  });

  it("regenerate: persists the approved concept, writes the cache and <out>.thumbnail.png", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir, out } = await thumbnailWorkdir();
    const calls: GenerateThumbnailImageOptions[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      generateThumbnail: async (o) => {
        calls.push(o);
        return new Uint8Array([137, 80, 78, 71]);
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        concept: { scene: "a glowing terminal", overlayText: "AGENTS EXPLAINED", styleNotes: "dark blue" },
      }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.imageUrl).toMatch(/^\/api\/thumbnail\/image\?ts=\d+$/);
    // The approval-file contract: the edit is on disk for future CLI replays.
    const approved = JSON.parse(await readFile(join(dir, "thumbnail-concept-approved.json"), "utf8"));
    expect(approved.overlayText).toBe("AGENTS EXPLAINED");
    // The generate call carried the key, the portrait bytes and the concept.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.apiKey).toBe("test-key");
    expect(calls[0]!.prompt).toContain("AGENTS EXPLAINED");
    expect(calls[0]!.portrait).toEqual({
      data: Buffer.from("not-a-real-png").toString("base64"),
      mimeType: "image/png",
    });
    // Destination copy beside the recorded out.
    const dest = join(dir, "final.thumbnail.png");
    expect(existsSync(dest)).toBe(true);
    expect([...(await readFile(dest))]).toEqual([137, 80, 78, 71]);
    // The image endpoint serves it, no-store.
    const img = await fetch(`${server.url}/api/thumbnail/image`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toBe("no-store");
    expect([...new Uint8Array(await img.arrayBuffer())]).toEqual([137, 80, 78, 71]);
    // And the panel state now reports it.
    const state = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(state.status).toBe("ready");
    expect(state.imageUrl).toMatch(/^\/api\/thumbnail\/image\?ts=\d+$/);
  });

  it("regenerate word-caps the overlay before persisting — thumbnailStep parity", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      generateThumbnail: async () => new Uint8Array([1]),
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        concept: {
          scene: "s",
          overlayText: "this framework changes absolutely everything about how teams ship",
          styleNotes: "n",
        },
      }),
    });
    expect((await res.json()).ok).toBe(true);
    const approved = JSON.parse(await readFile(join(dir, "thumbnail-concept-approved.json"), "utf8"));
    expect(approved.overlayText.split(" ").length).toBeLessThanOrEqual(9);
  });

  it("a generation failure is 200/ok:false with the message VERBATIM, and the edit survives", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      generateThumbnail: async () => {
        throw new Error("models/nope is not found");
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concept: { scene: "s", overlayText: "OK THEN", styleNotes: "n" } }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: false, error: "models/nope is not found" });
    // Persisted BEFORE the failed generation — the user's decision stands.
    const approved = JSON.parse(await readFile(join(dir, "thumbnail-concept-approved.json"), "utf8"));
    expect(approved.overlayText).toBe("OK THEN");
    expect(existsSync(join(dir, "final.thumbnail.png"))).toBe(false);
  });

  it("a malformed body is a 400, never a paid call", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    let called = false;
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      generateThumbnail: async () => {
        called = true;
        return new Uint8Array([1]);
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concept: { scene: "only a scene" } }),
    });
    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });

  it("409 while a generation is already in flight — an image call costs money", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await thumbnailWorkdir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      generateThumbnail: async () => {
        started();
        await gate;
        return new Uint8Array([1]);
      },
    });
    close = server.close;
    const conceptBody = JSON.stringify({
      concept: { scene: "s", overlayText: "GO", styleNotes: "n" },
    });
    const first = fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: conceptBody,
    });
    // Deterministic, not a sleep: the second request goes out only once the
    // first is provably inside the generate call.
    await startedP;
    const second = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: conceptBody,
    });
    expect(second.status).toBe(409);
    release();
    expect(((await (await first).json()) as { ok: boolean }).ok).toBe(true);
  });
});

describe("portrait override endpoints (editor face swap, 2026-08-17)", () => {
  const noCfg = (): Record<string, never> => ({});
  afterEach(() => vi.unstubAllEnvs());

  /** thumbnailWorkdir's shape, restated: a pinned --youtube + --portrait
   * baseline the override must OUTRANK. */
  async function portraitWorkdir(): Promise<{ dir: string; portrait: string }> {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-edit-"));
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({ videoFileName: "clip.mp4", sceneCues: [], captionLines: [], spans: [] }),
    );
    const portrait = join(dir, "portrait.png");
    await writeFile(portrait, "default-face-bytes");
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4", "--youtube", "--portrait", portrait],
        cwd: dir,
        out: join(dir, "final.mp4"),
      }),
    );
    return { dir, portrait };
  }

  const serve = async (dir: string, generateThumbnail?: (o: GenerateThumbnailImageOptions) => Promise<Uint8Array>) => {
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      ...(generateThumbnail ? { generateThumbnail } : {}),
    });
    close = server.close;
    return server;
  };

  it("GET /api/thumbnail reports the flag portrait, and portrait-image serves it no-store", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await portraitWorkdir();
    const server = await serve(dir);
    const body = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(body.portrait.source).toBe("flag");
    expect(body.portrait.url).toMatch(/^\/api\/thumbnail\/portrait-image\?ts=\d+$/);
    const img = await fetch(`${server.url}${body.portrait.url}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await img.arrayBuffer()).toString()).toBe("default-face-bytes");
  });

  it("no portrait anywhere: GET reports null and portrait-image 404s", async () => {
    const dir = await fixtureWorkdir();
    const server = await serve(dir);
    const body = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(body.portrait).toBeNull();
    expect((await fetch(`${server.url}/api/thumbnail/portrait-image`)).status).toBe(404);
  });

  it("POST swaps the face: override wins the GET, feeds portrait-image AND the regenerate", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await portraitWorkdir();
    const calls: GenerateThumbnailImageOptions[] = [];
    const server = await serve(dir, async (o) => {
      calls.push(o);
      return new Uint8Array([1]);
    });
    const res = await fetch(`${server.url}/api/thumbnail/portrait`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: Buffer.from("swapped-face-bytes").toString("base64"),
        mimeType: "image/jpeg",
      }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.portrait.source).toBe("override");
    // image/jpeg lands as .jpg — portraitExtensionForMime's tiebreak.
    const override = join(dir, "portrait-override.jpg");
    expect(await readFile(override, "utf8")).toBe("swapped-face-bytes");
    // No stray .tmp left behind by the atomic write.
    expect(existsSync(`${override}.tmp`)).toBe(false);
    // The GET now reports the override, and portrait-image serves ITS bytes.
    const state = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(state.portrait.source).toBe("override");
    const img = await fetch(`${server.url}${state.portrait.url}`);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await img.arrayBuffer()).toString()).toBe("swapped-face-bytes");
    // A regenerate prompts with the SWAPPED face, not the pinned one — and
    // since thumbnailImageCacheName keys on the portrait BYTES' sha1, the
    // swap misses the old cache naturally.
    const regen = await fetch(`${server.url}/api/thumbnail/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concept: { scene: "s", overlayText: "GO", styleNotes: "n" } }),
    });
    expect(((await regen.json()) as { ok: boolean }).ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.portrait).toEqual({
      data: Buffer.from("swapped-face-bytes").toString("base64"),
      mimeType: "image/jpeg",
    });
  });

  it("one override, ever: a new upload with a different type removes the old extension", async () => {
    const { dir } = await portraitWorkdir();
    const server = await serve(dir);
    const post = (mimeType: string): Promise<Response> =>
      fetch(`${server.url}/api/thumbnail/portrait`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: Buffer.from("x").toString("base64"), mimeType }),
      });
    expect((await post("image/png")).status).toBe(200);
    expect(existsSync(join(dir, "portrait-override.png"))).toBe(true);
    expect((await post("image/webp")).status).toBe(200);
    expect(existsSync(join(dir, "portrait-override.png"))).toBe(false);
    expect(existsSync(join(dir, "portrait-override.webp"))).toBe(true);
  });

  it("400 on a mime outside the table, naming the accepted set — no file written", async () => {
    const { dir } = await portraitWorkdir();
    const server = await serve(dir);
    const res = await fetch(`${server.url}/api/thumbnail/portrait`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: Buffer.from("x").toString("base64"), mimeType: "image/gif" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("image/gif");
    expect(body.error).toContain("image/png, image/jpeg, image/webp");
    expect(existsSync(join(dir, "portrait-override.gif"))).toBe(false);
  });

  it("400 over the 15MB decoded cap, and on a malformed body", async () => {
    const { dir } = await portraitWorkdir();
    const server = await serve(dir);
    const huge = await fetch(`${server.url}/api/thumbnail/portrait`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        data: Buffer.alloc(15 * 1024 * 1024 + 1).toString("base64"),
        mimeType: "image/png",
      }),
    });
    expect(huge.status).toBe(400);
    expect(((await huge.json()) as { error: string }).error).toContain("15MB");
    expect(existsSync(join(dir, "portrait-override.png"))).toBe(false);
    const malformed = await fetch(`${server.url}/api/thumbnail/portrait`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: "image/png" }),
    });
    expect(malformed.status).toBe(400);
  });

  it("DELETE reverts to the flag/config portrait — or to none when there never was one", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    const { dir } = await portraitWorkdir();
    const server = await serve(dir);
    await fetch(`${server.url}/api/thumbnail/portrait`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: Buffer.from("x").toString("base64"), mimeType: "image/png" }),
    });
    const res = await fetch(`${server.url}/api/thumbnail/portrait`, { method: "DELETE" });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // Re-resolved: the pinned --portrait is the fallback headshot again.
    expect(body.portrait.source).toBe("flag");
    expect(existsSync(join(dir, "portrait-override.png"))).toBe(false);
    const state = await (await fetch(`${server.url}/api/thumbnail`)).json();
    expect(state.portrait.source).toBe("flag");
  });

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
    });
    close = server.close;
    expect((await fetch(`${server.url}/api/thumbnail/portrait-image`)).status).toBe(409);
    expect(
      (await fetch(`${server.url}/api/thumbnail/portrait`, { method: "POST" })).status,
    ).toBe(409);
    expect(
      (await fetch(`${server.url}/api/thumbnail/portrait`, { method: "DELETE" })).status,
    ).toBe(409);
  });
});

describe("YouTube SEO pack endpoints (2026-08-17)", () => {
  const validPack = {
    titles: ["How agents actually work", "5 agent mistakes", "Agents in 8 minutes"],
    description: "The one agent pattern nobody explains.\n\n#agents",
    hashtags: ["#agents", "#llm"],
    tags: ["ai agents", "llm tutorial"],
  };

  /** A workdir with a recorded out, so the markdown has somewhere to land. */
  async function youtubeWorkdir(): Promise<{ dir: string; out: string }> {
    const dir = await fixtureWorkdir();
    const out = join(dir, "final.mp4");
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4", "--youtube"],
        cwd: dir,
        out,
      }),
    );
    return { dir, out };
  }

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/youtube`)).status).toBe(409);
    expect((await fetch(`${server.url}/api/youtube`, { method: "PUT" })).status).toBe(409);
  });

  it("no pack anywhere: available false, reason no-pack — the run never generated metadata", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/youtube`)).json();
    expect(body).toEqual({ available: false, reason: "no-pack", pack: null, mdPath: null });
  });

  it("the approved file outranks a NEWER cache — the approval is the user's decision", async () => {
    const { dir, out } = await youtubeWorkdir();
    const approved = { ...validPack, titles: ["edited", "by the", "user"] };
    await writeFile(join(dir, "youtube-pack-approved.json"), JSON.stringify(approved));
    // Written AFTER the approved file, so it is the newer of the two by
    // mtime — the approved file must still win on rank, not on recency.
    await writeFile(join(dir, "youtube-aaaaaaaa.json"), JSON.stringify(validPack));
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/youtube`)).json();
    expect(body.available).toBe(true);
    expect(body.pack.titles).toEqual(["edited", "by the", "user"]);
    expect(body.mdPath).toBe(join(dir, "final.youtube.md"));
  });

  it("a corrupt approved file degrades to the cache, never a 500 (read-side leniency)", async () => {
    const { dir } = await youtubeWorkdir();
    await writeFile(join(dir, "youtube-pack-approved.json"), "{not json");
    await writeFile(join(dir, "youtube-aaaaaaaa.json"), JSON.stringify(validPack));
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/youtube`)).json();
    expect(body.available).toBe(true);
    expect(body.pack).toEqual(validPack);
  });

  it("PUT validates, trims tags to the 500 budget, persists the approval and rewrites the markdown", async () => {
    const { dir } = await youtubeWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    // Two tags at the budget plus one over it — the trailing tag must go
    // (trimTagsToLimit drops from the END, relevance order).
    const tags = ["a".repeat(249), "b".repeat(249), "over-budget"];
    const res = await fetch(`${server.url}/api/youtube`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pack: { ...validPack, tags } }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.mdPath).toBe(join(dir, "final.youtube.md"));
    // The approval-file contract: on disk for produce's Y2 block to honor.
    const approved = JSON.parse(await readFile(join(dir, "youtube-pack-approved.json"), "utf8"));
    expect(approved.titles).toEqual(validPack.titles);
    expect(approved.tags).toEqual(tags.slice(0, 2));
    // The paste-ready markdown is rewritten NOW, from the trimmed pack.
    const md = await readFile(join(dir, "final.youtube.md"), "utf8");
    expect(md).toContain("How agents actually work");
    expect(md).not.toContain("over-budget");
    // And the GET reflects the save immediately.
    const state = await (await fetch(`${server.url}/api/youtube`)).json();
    expect(state.pack.tags).toEqual(tags.slice(0, 2));
  });

  it("PUT without a recorded out still saves the approval — mdPath null is the note", async () => {
    const dir = await fixtureWorkdir(); // no command.json at all
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/youtube`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pack: validPack }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, mdPath: null });
    expect(existsSync(join(dir, "youtube-pack-approved.json"))).toBe(true);
  });

  it("a malformed pack is a 400, never written", async () => {
    const { dir } = await youtubeWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/youtube`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      // Two titles — under the schema's 3-5 bound the UI also enforces.
      body: JSON.stringify({ pack: { ...validPack, titles: ["one", "two"] } }),
    });
    expect(res.status).toBe(400);
    expect(existsSync(join(dir, "youtube-pack-approved.json"))).toBe(false);
  });
});

describe("cover endpoints (editor panel, 2026-08-19)", () => {
  // EVERY server here injects a `renderCover` seam. Without one
  // `regenerateCover` lazily imports @ossclip/renderer and boots a headless
  // browser — this suite must never do that, which is the whole reason the
  // seam exists (the `generateThumbnail` rule).
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

  /** A produced workdir with a recorded out — the baseline a cover needs a
   * destination from. */
  async function coverWorkdir(): Promise<{ dir: string; out: string; coverOut: string }> {
    const dir = await fixtureWorkdir();
    const out = join(dir, "final.mp4");
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4"],
        cwd: dir,
        out,
      }),
    );
    return { dir, out, coverOut: join(dir, "final.cover.jpg") };
  }

  /** The `cover.json` a produce run leaves behind, plus the still it names —
   * together they are the cheap path: a text change runs no ffmpeg at all. */
  async function writeProvenance(
    dir: string,
    coverOut: string,
    over: Record<string, unknown> = {},
  ): Promise<void> {
    await writeFile(join(dir, "cover-frame.png"), "not-a-real-png");
    await writeFile(
      join(dir, "cover.json"),
      JSON.stringify({
        version: 1,
        text: "SHIP IT",
        textSource: "beatsheet",
        frame: {
          source: "source",
          timeSec: 4.2,
          face: null,
          hasFace: false,
          sharpness: 812.3,
          fileName: "cover-frame.png",
          sourceVideo: "clip.mp4",
          cropVf: null,
        },
        size: { width: 1080, height: 1920 },
        out: coverOut,
        ...over,
      }),
    );
  }

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    expect((await fetch(`${server.url}/api/cover`)).status).toBe(409);
    expect((await fetch(`${server.url}/api/cover/image`)).status).toBe(409);
    expect((await fetch(`${server.url}/api/cover/regenerate`, { method: "POST" })).status).toBe(409);
    expect((await fetch(`${server.url}/api/cover/preview`, { method: "POST" })).status).toBe(409);
    expect((await fetch(`${server.url}/api/cover/preview-image`)).status).toBe(409);
  });

  it("a produced workdir reports its provenance and a ?ts-busted image URL", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    await writeFile(coverOut, JPEG);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/cover`)).json();
    expect(body.status).toBe("ready");
    expect(body.reason).toBeUndefined();
    expect(body.provenance).toMatchObject({ text: "SHIP IT", textSource: "beatsheet" });
    expect(body.provenance.frame).toMatchObject({ source: "source", timeSec: 4.2 });
    expect(body.outPath).toBe(coverOut);
    // The ts is the FILE's mtime, not now() — the URL changes exactly when
    // the file does.
    expect(body.imageUrl).toBe(
      `/api/cover/image?ts=${Math.round(statSync(coverOut).mtimeMs)}`,
    );
    const img = await fetch(`${server.url}/api/cover/image`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("cache-control")).toBe("no-store");
    expect([...new Uint8Array(await img.arrayBuffer())]).toEqual([...JPEG]);
  });

  it("a pre-feature workdir: no cover.json, but the recorded out still names a destination", async () => {
    const { dir, coverOut } = await coverWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/cover`)).json();
    // Ready, not unavailable: §corr.3 — the final mp4 plus render-props.json
    // are enough to rebuild a cover with no provenance at all.
    expect(body).toMatchObject({ status: "ready", reason: "never-rendered", provenance: null });
    expect(body.outPath).toBe(coverOut);
    expect(body.imageUrl).toBeNull();
    expect((await fetch(`${server.url}/api/cover/image`)).status).toBe(404);
  });

  it("no cover.json AND no recorded out is unavailable — there is nowhere to write", async () => {
    const dir = await fixtureWorkdir(); // no command.json at all
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/cover`)).json();
    expect(body).toMatchObject({ status: "unavailable", reason: "no-destination", outPath: null });
  });

  it("regenerate: renders through the seam, rewrites cover.json, busts the image URL", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    const calls: Array<{ frameFileName: string; text: string; outPath: string; publicDir: string }> =
      [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async (props, o) => {
        calls.push({
          frameFileName: props.frameFileName,
          text: props.text,
          outPath: o.outPath,
          publicDir: o.publicDir,
        });
        await writeFile(o.outPath, JPEG);
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/cover/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "CWA SHIP KARACHI 2026" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // The cheap path: it re-used the still already on disk rather than
    // extracting a frame, and the render got the workdir as its publicDir.
    expect(calls).toEqual([
      {
        frameFileName: "cover-frame.png",
        text: "CWA SHIP KARACHI 2026",
        outPath: coverOut,
        publicDir: dir,
      },
    ]);
    // Provenance rewritten with what the render actually used — and the
    // headline is now user-owned, so a later produce keeps it.
    const written = JSON.parse(await readFile(join(dir, "cover.json"), "utf8"));
    expect(written).toMatchObject({ text: "CWA SHIP KARACHI 2026", textSource: "user" });
    expect(written.frame).toMatchObject({ fileName: "cover-frame.png", timeSec: 4.2 });
    expect(body.provenance).toEqual(written);
    expect(body.imageUrl).toBe(`/api/cover/image?ts=${Math.round(statSync(coverOut).mtimeMs)}`);
    // The panel shows what the CLI prints — a trim, a re-pick — rather than
    // discovering it in the image.
    expect(Array.isArray(body.notes)).toBe(true);
  });

  it("regenerate reports a §35 trim in its notes rather than shipping it silently", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async (_props, o) => {
        await writeFile(o.outPath, JPEG);
      },
    });
    close = server.close;
    const body = await (
      await fetch(`${server.url}/api/cover/regenerate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "THE ONE THING NOBODY TELLS YOU ABOUT THE FUTURE OF WORK",
        }),
      })
    ).json();
    expect(body.ok).toBe(true);
    expect(body.notes.join("\n")).toContain("trimmed to fit the 9-word cap");
    expect(body.provenance.text.split(" ")).toHaveLength(9);
  });

  it("NEVER takes a path from the request body — every path is derived server-side", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    const evil = join(dir, "evil.jpg");
    const destinations: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async (_props, o) => {
        destinations.push(o.outPath);
        await writeFile(o.outPath, JPEG);
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/cover/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Every spelling of "write it over here instead" the option surface has:
      // regenerateCover really does take an `outPath`, and `ossclip cover
      // --out` really does pass one — this endpoint deliberately does not.
      body: JSON.stringify({
        text: "PWNED",
        outPath: evil,
        out: evil,
        publicDir: "/etc",
        frameFileName: "/etc/passwd",
      }),
    });
    expect((await res.json()).ok).toBe(true);
    // The render landed at the destination cover.json names, not the body's.
    expect(destinations).toEqual([coverOut]);
    expect(existsSync(evil)).toBe(false);
    expect(JSON.parse(await readFile(join(dir, "cover.json"), "utf8")).out).toBe(coverOut);
  });

  it("a typo'd `from` and a negative `atSec` are 400s, and nothing renders", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    let called = false;
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {
        called = true;
      },
    });
    close = server.close;
    // `finall` silently falling back to "final" would rebuild the cover from
    // the wrong video and say nothing — CLAUDE.md's --source-fit rule.
    for (const body of [{ from: "finall" }, { atSec: -3 }, { atSec: "12" }]) {
      const res = await fetch(`${server.url}/api/cover/regenerate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
    expect(called).toBe(false);
  });

  it("a regeneration that fails is 200/ok:false with the message VERBATIM", async () => {
    const { dir, coverOut } = await coverWorkdir();
    // Provenance whose still is NOT on disk — the cheap path has nothing to
    // re-use, and the message names the fix.
    await writeProvenance(dir, coverOut);
    await unlink(join(dir, "cover-frame.png"));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const body = await (
      await fetch(`${server.url}/api/cover/regenerate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "NEW" }),
      })
    ).json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("cover-frame.png");
  });

  it("409 while a regeneration is already in flight", async () => {
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async (_props, o) => {
        started();
        await gate;
        await writeFile(o.outPath, JPEG);
      },
    });
    close = server.close;
    const first = fetch(`${server.url}/api/cover/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ONE" }),
    });
    // Deterministic, not a sleep: the second request goes out only once the
    // first is provably inside the render.
    await startedP;
    const second = await fetch(`${server.url}/api/cover/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "TWO" }),
    });
    expect(second.status).toBe(409);
    release();
    expect(((await (await first).json()) as { ok: boolean }).ok).toBe(true);
  });

  it("preview renders to the one-off path and leaves the canonical cover byte-identical", async () => {
    // handoff-cover-panel §3: before this endpoint every diagnostic attempt
    // DESTROYED the previous cover, so "wrong frame" and "nothing happened"
    // were indistinguishable from the UI. The preview rides the same one-off
    // `--out` machinery as `ossclip cover --out /tmp/try.jpg`.
    //
    // The cheap path (no atSec) on purpose: startEditServer seams only
    // `renderCover`, and a frame extraction would fall through to real
    // ffmpeg — the one thing this suite must never run.
    const { dir, coverOut } = await coverWorkdir();
    await writeProvenance(dir, coverOut);
    await writeFile(coverOut, JPEG);
    // Distinct bytes, so "the canonical cover survived" is provable by
    // content rather than by mtime.
    const PREVIEW_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x42]);
    const destinations: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async (_props, o) => {
        destinations.push(o.outPath);
        await writeFile(o.outPath, PREVIEW_JPEG);
      },
    });
    close = server.close;
    // Nothing previewed yet — a 404, the /api/cover/image posture.
    expect((await fetch(`${server.url}/api/cover/preview-image`)).status).toBe(404);
    const res = await fetch(`${server.url}/api/cover/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "TRY THIS", from: "final" }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // (a) the render landed at the workdir's own one-off file, never at the
    // canonical destination and never anywhere the body could name.
    const previewPath = join(dir, "cover-preview.jpg");
    expect(destinations).toEqual([previewPath]);
    expect(existsSync(previewPath)).toBe(true);
    // (b) the canonical cover is byte-identical to before the preview.
    expect([...new Uint8Array(await readFile(coverOut))]).toEqual([...JPEG]);
    // (c) the URL is ?ts-busted on the PREVIEW file's mtime and serves it.
    expect(body.previewImageUrl).toBe(
      `/api/cover/preview-image?ts=${Math.round(statSync(previewPath).mtimeMs)}`,
    );
    const img = await fetch(`${server.url}/api/cover/preview-image`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("cache-control")).toBe("no-store");
    expect([...new Uint8Array(await img.arrayBuffer())]).toEqual([...PREVIEW_JPEG]);
    // (d) the one-off note rides back — the panel's disclosure that
    // cover.json now describes the previewed frame while the canonical JPEG
    // still shows the old one.
    expect(body.notes.join("\n")).toContain("one-off");
  });

  it("serves the RESOLVED cutlist, never the proposal — the finished mp4's own span set", async () => {
    // The opposite preference from /api/cleanup, on purpose: the cover panel
    // converts the playhead between the output clock and the source clock
    // (handoff-cover-panel §1), and only the resolved `cutlist` — the spans
    // the mp4 was actually assembled from — is that ruler. The proposal
    // still contains the removals the user's vetoes put back.
    const { dir } = await coverWorkdir();
    const cutlist = [
      { srcIn: 0, srcOut: 8, kind: "keep" },
      { srcIn: 11, srcOut: 20, kind: "keep" },
    ];
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        cutlist,
        cutlistProposed: [
          { srcIn: 0, srcOut: 8, kind: "keep" },
          { srcIn: 8, srcOut: 11, kind: "remove", reason: "pause", confidence: 0.9 },
          { srcIn: 11, srcOut: 20, kind: "keep" },
        ],
      }),
    );
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/cover`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { cutlist: unknown[] }).cutlist).toEqual(cutlist);
  });

  it("cutlist degrades to [] with no production.json — the panel must still open", async () => {
    // The /api/cleanup posture: a workdir without a production.json (or a
    // corrupt one) costs the clock conversion, never the whole panel.
    const { dir } = await coverWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      renderCover: async () => {},
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/cover`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { cutlist: unknown[] }).cutlist).toEqual([]);
  });
});

describe("GET /api/cleanup (cut review step 2, 2026-08-19)", () => {
  const cleanupOf = async (url: string): Promise<{ status: number; cutlist: unknown[] }> => {
    const res = await fetch(`${url}/api/cleanup`);
    const body = (await res.json()) as { cutlist?: unknown[] };
    return { status: res.status, cutlist: body.cutlist ?? [] };
  };

  it("serves the labeled cutlist produce wrote into production.json", async () => {
    const dir = await fixtureWorkdir();
    const cutlist = [
      { srcIn: 0, srcOut: 8, kind: "keep" },
      { srcIn: 8, srcOut: 11, kind: "remove", reason: "pause", confidence: 0.9 },
      { srcIn: 11, srcOut: 20, kind: "keep" },
    ];
    await writeFile(join(dir, "production.json"), JSON.stringify({ cutlist }));
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const { status, cutlist: served } = await cleanupOf(server.url);
    expect(status).toBe(200);
    expect(served).toEqual(cutlist);
  });

  it("prefers cutlistProposed over cutlist (cut review step 3) — a declined pause must stay visible", async () => {
    // The resolved `cutlist` has already merged a vetoed removal into a plain
    // keep, so serving it would hide the very veto the checkboxes exist to
    // show; the PROPOSAL is what the editor reasons about, with the user's
    // `cleanup` choices applied client-side through the same pure function
    // produce ran.
    const dir = await fixtureWorkdir();
    const cutlistProposed = [
      { srcIn: 0, srcOut: 8, kind: "keep" },
      { srcIn: 8, srcOut: 11, kind: "remove", reason: "pause", confidence: 0.9 },
      { srcIn: 11, srcOut: 20, kind: "keep" },
    ];
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        cutlist: [{ srcIn: 0, srcOut: 20, kind: "keep" }],
        cutlistProposed,
      }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await cleanupOf(server.url)).cutlist).toEqual(cutlistProposed);
  });

  it("a hand-edited bad span drops ALONE — the rest of the cutlist survives it", async () => {
    // The zod-per-span rule: one string srcIn must cost exactly one span,
    // not the whole endpoint (a NaN through a cast would position a seam
    // off-screen; a throw would 500 the read path).
    const dir = await fixtureWorkdir();
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        cutlist: [
          { srcIn: 0, srcOut: 8, kind: "keep" },
          { srcIn: "eight", srcOut: 11, kind: "remove", reason: "pause" },
          { srcIn: 11, srcOut: 20, kind: "remove", reason: "retake" },
        ],
      }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const { cutlist } = await cleanupOf(server.url);
    expect(cutlist).toEqual([
      { srcIn: 0, srcOut: 8, kind: "keep" },
      { srcIn: 11, srcOut: 20, kind: "remove", reason: "retake" },
    ]);
  });

  it("degrades to an empty cutlist when production.json is missing, corrupt, or cutlist-less", async () => {
    // The /api/usage posture, verbatim: GET paths read leniently — the
    // timeline draws no seams, the editor never sees a 500.
    const missing = await fixtureWorkdir();
    const corrupt = await fixtureWorkdir();
    await writeFile(join(corrupt, "production.json"), "{ not json");
    const cutless = await fixtureWorkdir();
    await writeFile(join(cutless, "production.json"), JSON.stringify({ producer: "llm" }));
    for (const dir of [missing, corrupt, cutless]) {
      const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
      close = server.close;
      expect(await cleanupOf(server.url)).toEqual({ status: 200, cutlist: [] });
      server.close();
      close = undefined;
    }
  });

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/cleanup`)).status).toBe(409);
  });
});

describe("publish endpoints (2026-08-26)", () => {
  const pack = {
    titles: ["How agents actually work", "5 agent mistakes", "Agents in 8 minutes"],
    description: "d",
    hashtags: ["#agents"],
    tags: [],
    linkedinPost: "authored linkedin post",
  };
  const env = { OSSCLIP_POSTIZ_API_KEY: "sekret" } as NodeJS.ProcessEnv;
  const cfg = () => ({ postizUrl: "https://p.example.com" });

  // The publish endpoints' shell-out seams (probe + delivery encode) — the
  // fake mp4s here would fail a real ffprobe, and the suite must never spawn
  // ffmpeg anyway. 60s is under every platform cap.
  const fakeProbe = { duration: 60, width: 1920, height: 1080, fps: 30, hasAudio: true };
  const probeVideo = async (): Promise<typeof fakeProbe> => fakeProbe;
  const passthroughDelivery = async (
    _tools: unknown,
    _workdir: string,
    masterPath: string,
  ): Promise<{ path: string; encoded: boolean; probe: typeof fakeProbe }> => ({
    path: masterPath,
    encoded: false,
    probe: fakeProbe,
  });

  const jsonRes = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** A workdir with a pack, a recorded out AND the final mp4 on disk. */
  async function publishWorkdir(): Promise<{ dir: string; out: string }> {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-edit-"));
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({ videoFileName: "clip.mp4", sceneCues: [], captionLines: [], spans: [] }),
    );
    await writeFile(join(dir, "clip.mp4"), CLIP_CONTENT);
    const out = join(dir, "final.mp4");
    await writeFile(out, "rendered");
    await writeFile(join(dir, "youtube-aaaaaaaa.json"), JSON.stringify(pack));
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4"],
        cwd: dir,
        out,
      }),
    );
    return { dir, out };
  }

  it("unconfigured: GET says so with the fix, POST is 412 — the endpoint exists only once Postiz is set up", async () => {
    const { dir } = await publishWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({}),
      publishEnv: {} as NodeJS.ProcessEnv,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/publish`)).json();
    expect(body.configured).toBe(false);
    expect(body.reason).toContain("postizUrl");
    const post = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"] }),
    });
    expect(post.status).toBe(412);
  });

  it("a key written to the env file AFTER startup is picked up — no editor restart to finish setup", async () => {
    // 2026-08-27: the panel read `loadConfig()` fresh on every request (so
    // postizUrl was live) but the API key only from the process env, frozen
    // at startup — so configuring publish while the editor was open left it
    // saying "not configured" until a restart, with half the config live and
    // half stale. `OSSCLIP_ENV_FILE` is the documented first source, so this
    // drives the real mechanism rather than poking process.env.
    const { dir } = await publishWorkdir();
    const envFile = join(dir, "late.env");
    const saved = process.env.OSSCLIP_ENV_FILE;
    const savedKey = process.env.OSSCLIP_POSTIZ_API_KEY;
    delete process.env.OSSCLIP_POSTIZ_API_KEY;
    process.env.OSSCLIP_ENV_FILE = envFile;
    try {
      const server = await startEditServer(dir, {
        port: 0,
        recentDir: SHARED_RECENTS,
        loadCfg: () => ({ postizUrl: "https://p.example.com" }),
        publishFetch: async () => new Response("[]", { status: 200 }),
        probeVideo,
      });
      close = server.close;
      // The key arrives AFTER the server is already listening.
      await writeFile(envFile, "OSSCLIP_POSTIZ_API_KEY=late-key\n");
      const body = await (await fetch(`${server.url}/api/publish`)).json();
      expect(body.configured).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.OSSCLIP_ENV_FILE;
      else process.env.OSSCLIP_ENV_FILE = saved;
      if (savedKey === undefined) delete process.env.OSSCLIP_POSTIZ_API_KEY;
      else process.env.OSSCLIP_POSTIZ_API_KEY = savedKey;
    }
  });

  it("GET lists integrations with the caption the publish WOULD use — the API key never reaches the browser", async () => {
    const { dir } = await publishWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async () =>
        jsonRes(200, [
          { id: "a", name: "Ahsan", identifier: "linkedin" },
          { id: "t", name: "Ahsan", identifier: "threads" },
          { id: "i", name: "codewithahsan", identifier: "instagram" },
        ]),
      probeVideo,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/publish`)).json();
    expect(body).toMatchObject({
      configured: true,
      reachable: true,
      packAvailable: true,
      outPathExists: true,
      // The pre-flight duration the panel grays out over-cap channels with.
      durationSec: 60,
      receipt: null,
    });
    expect(body.integrations[0]).toEqual({
      id: "a",
      provider: "linkedin",
      name: "Ahsan",
      caption: "authored linkedin post",
      // No LinkedIn duration cap — null means unlimited, and the panel
      // must not gray a channel out on a guess.
      durationCapSec: null,
      // Same posture for the byte ceiling: null means uncapped.
      sizeCapBytes: null,
    });
    // Threads' caption is DERIVED (no authored one in the pack) — this test
    // pins only the cap riding along, captions have their own tests.
    expect(body.integrations[1]).toMatchObject({
      id: "t",
      provider: "threads",
      durationCapSec: 300,
    });
    // Instagram carries BOTH caps — the panel can say why its upload will be
    // a smaller file.
    expect(body.integrations[2]).toMatchObject({
      id: "i",
      provider: "instagram",
      durationCapSec: 900,
      sizeCapBytes: 95_000_000,
    });
    expect(JSON.stringify(body)).not.toContain("sekret");
  });

  it("an unreachable Postiz is a labeled state, not a 500 — the panel renders the hint", async () => {
    const { dir } = await publishWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      probeVideo,
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/publish`)).json();
    expect(body.configured).toBe(true);
    expect(body.reachable).toBe(false);
  });

  it("POST publishes to the picked integrations and writes the receipt", async () => {
    const { dir } = await publishWorkdir();
    const calls: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        calls.push(String(u));
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "a", name: "Ahsan", identifier: "linkedin" }]);
        if (String(u).endsWith("/upload")) return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: passthroughDelivery,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"], captions: { a: "edited caption" } }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.receipt.postIds).toEqual(["post-1"]);
    expect(existsSync(join(dir, "publish-receipt.json"))).toBe(true);
    expect(calls.some((u) => u.endsWith("/posts"))).toBe(true);

    // The receipt now guards a double-post: same POST without force is 412.
    const again = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"] }),
    });
    expect(again.status).toBe(412);
    const forced = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"], force: true }),
    });
    expect(forced.status).toBe(200);
  });

  it("youtubePrivacy rides into the /posts settings; absent keeps the safe private default", async () => {
    // 2026-08-29: the panel had no way to say anything but private, so every
    // panel publish landed private — the user found two videos they believed
    // were published sitting private on the channel. The CLI's
    // `--youtube-privacy` plumbing was already there; this is the same
    // options object reaching it from the server.
    const { dir } = await publishWorkdir();
    const postBodies: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u, init) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "y", name: "Code with Ahsan", identifier: "youtube" }]);
        if (String(u).endsWith("/upload")) return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        postBodies.push(String((init as { body?: unknown })?.body ?? ""));
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: passthroughDelivery,
    });
    close = server.close;
    const settingsOf = (raw: string): { type?: string } =>
      (JSON.parse(raw) as { posts: Array<{ settings: { type?: string } }> }).posts[0]!.settings;

    const pub = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["y"], youtubePrivacy: "public" }),
    });
    expect(pub.status).toBe(200);
    expect(settingsOf(postBodies[0]!).type).toBe("public");

    // Absent → buildPostsPayload's own default, the one safe place that
    // decides it (force: the first publish wrote a receipt).
    const silent = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["y"], force: true }),
    });
    expect(silent.status).toBe(200);
    expect(settingsOf(postBodies[1]!).type).toBe("private");
  });

  it("zod 400s: no integrationIds; a past schedule time is rejected", async () => {
    const { dir } = await publishWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async () => jsonRes(200, []),
    });
    close = server.close;
    const missing = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: [] }),
    });
    expect(missing.status).toBe(400);
    const past = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"], at: "2020-01-01T00:00:00Z" }),
    });
    expect(past.status).toBe(400);
    // A typo'd privacy is REFUSED, never coerced (§93a, the flag's own rule):
    // falling back to a value that publishes to a subscriber list is exactly
    // the accident this enum exists to prevent.
    const privacy = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"], youtubePrivacy: "pubic" }),
    });
    expect(privacy.status).toBe(400);
  });

  it("a Postiz-side failure surfaces verbatim as 502 and writes NO receipt", async () => {
    const { dir } = await publishWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "a", name: "Ahsan", identifier: "linkedin" }]);
        return new Response("bad settings", { status: 400 });
      },
      probeVideo,
      ensureDelivery: passthroughDelivery,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"] }),
    });
    expect(res.status).toBe(502);
    expect(existsSync(join(dir, "publish-receipt.json"))).toBe(false);
  });

  it("POST drops over-cap channels, publishes the rest, and names the dropped in the response", async () => {
    const { dir } = await publishWorkdir();
    const postBodies: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u, init) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [
            { id: "t", name: "Ahsan", identifier: "threads" },
            { id: "a", name: "Ahsan", identifier: "linkedin" },
          ]);
        if (String(u).endsWith("/upload")) return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        postBodies.push(String((init as { body?: unknown })?.body ?? ""));
        return jsonRes(200, [{ id: "post-1" }]);
      },
      // 320s vs Threads' 300s cap — the 2026-08-29 handoff's exact failure,
      // refused server-side even if a stale panel let the pick through.
      probeVideo: async () => ({ ...fakeProbe, duration: 320 }),
      ensureDelivery: passthroughDelivery,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["t", "a"] }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.dropped).toEqual([{ id: "t", provider: "threads", name: "Ahsan", capSec: 300 }]);
    // The /posts payload carries ONLY the surviving channel.
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toContain('"a"');
    expect(postBodies[0]).not.toContain('"t"');
  });

  it("POST is 412 when EVERY picked channel is over its cap — nothing encodes, nothing uploads", async () => {
    const { dir } = await publishWorkdir();
    const ensureCalls: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "t", name: "Ahsan", identifier: "threads" }]);
        throw new Error("nothing past /integrations should be called");
      },
      probeVideo: async () => ({ ...fakeProbe, duration: 320 }),
      ensureDelivery: async (_t, _w, master) => {
        ensureCalls.push(master);
        return { path: master, encoded: false, probe: { ...fakeProbe, duration: 320 } };
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["t"] }),
    });
    const body = await res.json();
    expect(res.status).toBe(412);
    expect(body.dropped).toEqual([{ id: "t", provider: "threads", name: "Ahsan", capSec: 300 }]);
    expect(ensureCalls).toHaveLength(0);
    expect(existsSync(join(dir, "publish-receipt.json"))).toBe(false);
  });

  it("POST uploads the delivery file; delivery:'master' bypasses the encode", async () => {
    const { dir, out } = await publishWorkdir();
    const ensureCalls: string[] = [];
    const deliveryPath = join(dir, "delivery-1920x1080@10000k.mp4");
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "a", name: "Ahsan", identifier: "linkedin" }]);
        if (String(u).endsWith("/upload")) return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: async (_t, _w, master) => {
        ensureCalls.push(master);
        // The upload reads the returned path, so the fake must put a real
        // file there — exactly what the real encode would have done.
        await writeFile(deliveryPath, "delivery");
        return { path: deliveryPath, encoded: true, probe: fakeProbe };
      },
    });
    close = server.close;
    const auto = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"] }),
    });
    expect(auto.status).toBe(200);
    expect(ensureCalls).toEqual([out]);

    const master = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"], delivery: "master", force: true }),
    });
    expect(master.status).toBe(200);
    // Still one call — master mode never touched the encode path.
    expect(ensureCalls).toEqual([out]);
  });

  it("POST gives a size-capped platform its own encode and maps each post to its media", async () => {
    const { dir } = await publishWorkdir();
    const ensureCaps: Array<number | undefined> = [];
    const postBodies: string[] = [];
    let uploadN = 0;
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u, init) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [
            { id: "a", name: "Ahsan", identifier: "linkedin" },
            { id: "i", name: "codewithahsan", identifier: "instagram" },
          ]);
        if (String(u).endsWith("/upload")) {
          // Echo the uploaded file's name back as the media path so the
          // /posts payload says exactly which file each post carries.
          const file = (init as { body?: FormData }).body?.get("file") as File;
          return jsonRes(200, { id: `m-${++uploadN}`, path: `/up/${file.name}` });
        }
        postBodies.push(String((init as { body?: unknown })?.body ?? ""));
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: async (_t, _w, _master, o = {}) => {
        ensureCaps.push(o.sizeCapBytes);
        const name = o.sizeCapBytes !== undefined ? "delivery-cap.mp4" : "delivery-default.mp4";
        const p = join(dir, name);
        // The upload streams the returned path — the fake must put a real
        // file there, exactly what the real encode would have done.
        await writeFile(p, name);
        return { path: p, encoded: true, probe: fakeProbe };
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a", "i"] }),
    });
    expect(res.status).toBe(200);
    // One encode per distinct cap group: the default, then instagram's.
    expect(ensureCaps).toEqual([undefined, 95_000_000]);
    const payload = JSON.parse(postBodies[0]!) as {
      posts: Array<{ integration: { id: string }; value: Array<{ image: Array<{ path: string }> }> }>;
    };
    const mediaByIntegration = Object.fromEntries(
      payload.posts.map((p) => [p.integration.id, p.value[0]!.image[0]!.path]),
    );
    expect(mediaByIntegration["a"]).toBe("/up/delivery-default.mp4");
    expect(mediaByIntegration["i"]).toBe("/up/delivery-cap.mp4");
  });

  // 2026-11-13: a 174MB render bounced off the Cloudflare proxy (100MB) in
  // front of the author's Postiz for every channel. `postizMaxUploadMb` caps
  // them all — one capped encode, no wasted default encode, and every post
  // carries the small file.
  it("POST with postizMaxUploadMb encodes once under the cap and uploads only that file", async () => {
    const { dir } = await publishWorkdir();
    const ensureCaps: Array<number | undefined> = [];
    const uploaded: string[] = [];
    const postBodies: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({ ...cfg(), postizMaxUploadMb: 95 }),
      publishEnv: env,
      publishFetch: async (u, init) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [
            { id: "a", name: "Ahsan", identifier: "linkedin" },
            { id: "y", name: "CodeWithAhsan", identifier: "youtube" },
          ]);
        if (String(u).endsWith("/upload")) {
          const file = (init as { body?: FormData }).body?.get("file") as File;
          uploaded.push(file.name);
          return jsonRes(200, { id: "m-1", path: `/up/${file.name}` });
        }
        postBodies.push(String((init as { body?: unknown })?.body ?? ""));
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: async (_t, _w, _master, o = {}) => {
        ensureCaps.push(o.sizeCapBytes);
        const p = join(dir, "delivery-cap.mp4");
        await writeFile(p, "small");
        return { path: p, encoded: true, probe: fakeProbe };
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a", "y"] }),
    });
    expect(res.status).toBe(200);
    expect(ensureCaps).toEqual([95_000_000]);
    expect(uploaded).toEqual(["delivery-cap.mp4"]);
    const payload = JSON.parse(postBodies[0]!) as {
      posts: Array<{ value: Array<{ image: Array<{ path: string }> }> }>;
    };
    expect(payload.posts.map((p) => p.value[0]!.image[0]!.path)).toEqual([
      "/up/delivery-cap.mp4",
      "/up/delivery-cap.mp4",
    ]);
  });

  it("POST refuses an over-long Threads caption before any encode or upload (2026-11-13)", async () => {
    const { dir } = await publishWorkdir();
    let encodes = 0;
    let uploads = 0;
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "t", name: "code.with.ahsan", identifier: "threads" }]);
        if (String(u).endsWith("/upload")) uploads++;
        return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
      },
      probeVideo,
      ensureDelivery: async (_t, _w, master) => {
        encodes++;
        return { path: master, encoded: false, probe: fakeProbe };
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["t"], captions: { t: "→→ " + "a".repeat(495) } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("502 / 500");
    expect(encodes).toBe(0);
    expect(uploads).toBe(0);
  });

  it("POST drops a size-unattainable channel with a reason, before any encode buys it", async () => {
    const { dir } = await publishWorkdir();
    const ensureCaps: Array<number | undefined> = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [
            { id: "a", name: "Ahsan", identifier: "linkedin" },
            { id: "i", name: "codewithahsan", identifier: "instagram" },
          ]);
        if (String(u).endsWith("/upload")) return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        return jsonRes(200, [{ id: "post-1" }]);
      },
      // A 4K master (so an encode is unavoidable — a tiny in-spec master
      // would null-skip the cap) at 800s: under instagram's 900s duration
      // cap, but its 95MB size cap fits only ~730 kbps — below the 1000 kbps
      // quality floor.
      probeVideo: async () => ({ ...fakeProbe, width: 3840, height: 2160, duration: 800 }),
      ensureDelivery: async (_t, _w, master, o = {}) => {
        ensureCaps.push(o.sizeCapBytes);
        return { path: master, encoded: false, probe: { ...fakeProbe, duration: 800 } };
      },
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a", "i"] }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    // Additive `reason`/`sizeCapBytes` fields — duration drops keep their
    // original shape, so an older panel reading `dropped` still works.
    expect(body.dropped).toEqual([
      {
        id: "i",
        provider: "instagram",
        name: "codewithahsan",
        sizeCapBytes: 95_000_000,
        reason: "size",
      },
    ]);
    // Only the default encode ran — the dropped group never bought one.
    expect(ensureCaps).toEqual([undefined]);

    // Every pick size-unattainable → 412, and still no capped encode.
    const all = await fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["i"], force: true }),
    });
    expect(all.status).toBe(412);
    expect((await all.json()).error).toMatch(/size cap is unattainable/);
    expect(ensureCaps).toEqual([undefined]);
  });

  it("GET /api/publish/progress tracks the in-flight POST: null → encoding pct/eta → uploading → null", async () => {
    const { dir } = await publishWorkdir();
    // Both phases held open on deferreds so the poll can observe them —
    // the suite's stubbed-slow pattern (the fake fires onProgress like the
    // real encode's -progress stream would, then blocks until released).
    let releaseEncode: () => void = () => {};
    let releaseUpload: () => void = () => {};
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      publishEnv: env,
      publishFetch: async (u) => {
        if (String(u).endsWith("/integrations"))
          return jsonRes(200, [{ id: "a", name: "Ahsan", identifier: "linkedin" }]);
        if (String(u).endsWith("/upload")) {
          await new Promise<void>((r) => (releaseUpload = r));
          return jsonRes(200, { id: "m-1", path: "/up/f.mp4" });
        }
        return jsonRes(200, [{ id: "post-1" }]);
      },
      probeVideo,
      ensureDelivery: async (_t, _w, masterPath, o = {}) => {
        // 30s of a 60s master at 2x realtime → pct 50, eta (60-30)/2 = 15.
        o.onProgress?.({ outTimeSec: 30, speed: 2 });
        await new Promise<void>((r) => (releaseEncode = r));
        return { path: masterPath, encoded: true, probe: fakeProbe };
      },
    });
    close = server.close;
    const getProgress = async (): Promise<{
      progress: { phase: string; pct: number | null; etaSec: number | null; speed: number | null } | null;
    }> => (await fetch(`${server.url}/api/publish/progress`)).json();
    const until = async (pred: () => Promise<boolean>): Promise<void> => {
      for (let i = 0; i < 200 && !(await pred()); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    // Idle: 200 with an explicit null, never a 404 the panel would misread.
    expect(await getProgress()).toEqual({ progress: null });

    const posting = fetch(`${server.url}/api/publish`, {
      method: "POST",
      body: JSON.stringify({ integrationIds: ["a"] }),
    });
    await until(async () => (await getProgress()).progress?.pct === 50);
    expect((await getProgress()).progress).toEqual({
      phase: "encoding",
      pct: 50,
      etaSec: 15,
      speed: 2,
      // The fake never fired onStart (a cache-hit-shaped encode), so no file
      // name to show — null, not a stale one from a previous publish.
      file: null,
    });

    releaseEncode();
    await until(async () => (await getProgress()).progress?.phase === "uploading");
    // No upload ETA to measure — the phase alone is the signal.
    expect((await getProgress()).progress).toEqual({
      phase: "uploading",
      pct: null,
      etaSec: null,
      speed: null,
      file: null,
    });

    releaseUpload();
    expect((await posting).status).toBe(200);
    // The finally reset: a finished publish leaves nothing behind.
    expect(await getProgress()).toEqual({ progress: null });
  });
});

describe("GET /api/transcript (captions over revived material)", () => {
  it("serves the workdir's transcript verbatim, and null when absent or corrupt", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({ language: "en", words: [{ text: "um", start: 4.6, end: 4.9 }] }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(body.transcript.words).toEqual([{ text: "um", start: 4.6, end: 4.9 }]);

    await writeFile(join(dir, "transcript.json"), "{not json");
    const corrupt = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(corrupt.transcript).toBeNull();
  });

  // 2026-11-08 field report: the user confirmed "Cloud" → "Claude" at the
  // CLI, the video said "Claude", and the Transcript panel — rebuilt from
  // these words on every --review recut — said "Cloud".
  const TRANSCRIPT = [
    { text: "using", start: 0, end: 0.3 },
    { text: "Cloud", start: 0.3, end: 0.7 },
    { text: "or", start: 0.7, end: 0.9 },
    { text: "Etan", start: 0.9, end: 1.3 },
  ];
  const repairs = (offset: number) => [
    { startWord: 1 - offset, endWord: 1 - offset, heard: "Cloud", correction: "Claude", applied: true, byUser: true },
    { startWord: 3 - offset, endWord: 3 - offset, heard: "Etan", correction: "n8n", applied: true, byUser: true },
    { startWord: 2 - offset, endWord: 2 - offset, heard: "or", correction: "and", applied: false },
  ];

  it("serves transcript.json with produce's applied repairs laid back on", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: TRANSCRIPT }));
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({ transcript: { language: "en", words: TRANSCRIPT }, repairs: repairs(0) }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    // Applied ones only; the unapplied "or" → "and" stays as heard.
    expect(body.transcript.words.map((w: { text: string }) => w.text)).toEqual(["using", "Claude", "or", "n8n"]);
    expect(body.transcript.words[1]).toMatchObject({ start: 0.3, end: 0.7 });
  });

  it("maps a --clip run's sliced repair indices back onto the full transcript", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: TRANSCRIPT }));
    // production.json holds the slice from word 1 on, its repairs re-indexed.
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({ transcript: { language: "en", words: TRANSCRIPT.slice(1) }, repairs: repairs(1) }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(body.transcript.words.map((w: { text: string }) => w.text)).toEqual(["using", "Claude", "or", "n8n"]);
  });

  it("serves production.json's captionWords — the render's own words, casing included", async () => {
    // Casing ("json" → "JSON") is recorded nowhere in `repairs`; a caption
    // edit keyed on "json" was dropped as stale against the render's "JSON".
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: TRANSCRIPT }));
    const caption = [
      { text: "using", start: 0, end: 0.3 },
      { text: "Claude", start: 0.3, end: 0.7 },
      { text: "OR", start: 0.7, end: 0.9 },
      { text: "n8n", start: 0.9, end: 1.3 },
    ];
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({ transcript: { language: "en", words: TRANSCRIPT }, repairs: repairs(0), captionWords: caption }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(body.transcript.words).toEqual(caption);
  });

  it("splices a --clip run's captionWords into the full transcript at the window", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: TRANSCRIPT }));
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        transcript: { language: "en", words: TRANSCRIPT.slice(2) },
        captionWords: [
          { text: "OR", start: 0.7, end: 0.9 },
          { text: "n8n", start: 0.9, end: 1.3 },
        ],
      }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(body.transcript.words.map((w: { text: string }) => w.text)).toEqual(["using", "Cloud", "OR", "n8n"]);
  });

  it("after a re-transcribe moved the stamps, falls back to replaying repairs onto the NEW stamps", async () => {
    const dir = await fixtureWorkdir();
    const restamped = TRANSCRIPT.map((w) => ({ ...w, start: w.start + 0.05 }));
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: restamped }));
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        transcript: { language: "en", words: TRANSCRIPT },
        repairs: repairs(0),
        captionWords: [{ text: "stale", start: 0, end: 0.3 }],
      }),
    );
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(body.transcript.words.map((w: { text: string }) => w.text)).toEqual(["using", "Claude", "or", "n8n"]);
    expect(body.transcript.words[1].start).toBeCloseTo(0.35);
  });

  it("serves the raw words when production.json is missing or its repairs are malformed", async () => {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: TRANSCRIPT }));
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const none = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(none.transcript.words).toEqual(TRANSCRIPT);
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({ transcript: { language: "en", words: TRANSCRIPT }, repairs: [{ startWord: "1" }] }),
    );
    const bad = await (await fetch(`${server.url}/api/transcript`)).json();
    expect(bad.transcript.words).toEqual(TRANSCRIPT);
  });

  it("409 with no workdir open, like every workdir endpoint", async () => {
    const server = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    expect((await fetch(`${server.url}/api/transcript`)).status).toBe(409);
  });
});

describe("POST /api/retranscribe-range (stamps-only splice)", () => {
  /**
   * A workdir with the two files the endpoint reads, plus a fake model file
   * so the existence check passes. `audio.wav` and the model are content-free
   * on purpose: BOTH shell-outs are injected below, so nothing here ever runs
   * ffmpeg or whisper (the `generateThumbnail` seam rule).
   */
  async function retranscribeWorkdir(
    words: Array<{ text: string; start: number; end: number }>,
  ): Promise<{ dir: string; cfg: () => Record<string, unknown> }> {
    const dir = await fixtureWorkdir();
    await writeFile(join(dir, "audio.wav"), "not-a-real-wav");
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words }));
    await writeFile(join(dir, "ggml-base.en.bin"), "not-a-real-model");
    return {
      dir,
      cfg: () => ({
        ffmpegPath: "ffmpeg",
        ffprobePath: "ffprobe",
        whisperPath: "whisper-cli",
        model: "base.en",
        modelDir: dir,
      }),
    };
  }

  const post = (url: string, body: unknown): Promise<Response> =>
    fetch(`${url}/api/retranscribe-range`, { method: "POST", body: JSON.stringify(body) });

  it("re-stamps the range, writes transcript.json atomically and returns the mapping", async () => {
    const { dir, cfg } = await retranscribeWorkdir([
      { text: "intro", start: 0, end: 1 },
      { text: "could", start: 4, end: 4.5 },
      { text: "read", start: 4.5, end: 5 },
      { text: "outro", start: 9, end: 9.5 },
    ]);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      // Clip-relative stamps, as whisper.cpp emits them for a slice.
      runWhisper: async () => ({
        language: "en",
        words: [
          { text: "could", start: 1.5, end: 2 },
          { text: "read", start: 2, end: 2.4 },
        ],
      }),
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.ok).toBe(true);
    const written = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8"));
    // Same words, same count — the whole doctrine — at the stamps the fresh
    // decode heard, offset by the slice's own source start (3s).
    expect(written.words.map((w: { text: string }) => w.text)).toEqual([
      "intro",
      "could",
      "read",
      "outro",
    ]);
    expect(written.words[1]).toEqual({ text: "could", start: 4.5, end: 5 });
    expect(written.words[2]).toEqual({ text: "read", start: 5, end: 5.4 });
    expect(body.mapping).toEqual([
      { fromMs: 4000, toMs: 4500 },
      { fromMs: 4500, toMs: 5000 },
    ]);
    // Words outside the range are untouched, and the scratch files are gone.
    expect(written.words[0]).toEqual({ text: "intro", start: 0, end: 1 });
    expect(existsSync(join(dir, "whisper-range.wav"))).toBe(false);
    expect(existsSync(join(dir, "transcript.json.tmp"))).toBe(false);
  });

  it("reports every moved anchor at the caption key's millisecond", async () => {
    const { dir, cfg } = await retranscribeWorkdir([
      { text: "could", start: 4, end: 4.5 },
      { text: "read", start: 4.5, end: 5 },
    ]);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      runWhisper: async () => ({
        language: "en",
        words: [
          { text: "could", start: 1.25, end: 1.75 },
          { text: "read", start: 1.75, end: 2.25 },
        ],
      }),
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.mapping).toEqual([
      { fromMs: 4000, toMs: 4250 },
      { fromMs: 4500, toMs: 4750 },
    ]);
  });

  it("NEVER touches overrides.json — the doc is client-owned", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const overrides = join(dir, "overrides.json");
    await writeFile(overrides, JSON.stringify({ captions: { w4000: { text: "x", was: "could" } } }));
    const before = { mtime: statSync(overrides).mtimeMs, text: await readFile(overrides, "utf8") };
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      runWhisper: async () => ({ language: "en", words: [{ text: "could", start: 1.4, end: 1.9 }] }),
    });
    close = server.close;
    expect((await (await post(server.url, { srcIn: 3, srcOut: 6 })).json()).ok).toBe(true);
    expect(await readFile(overrides, "utf8")).toBe(before.text);
    expect(statSync(overrides).mtimeMs).toBe(before.mtime);
  });

  it("409s a second decode while one is running", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    let release: () => void = () => {};
    const blocked = new Promise<void>((r) => (release = r));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      runWhisper: async () => {
        await blocked;
        return { language: "en", words: [{ text: "could", start: 1, end: 1.5 }] };
      },
    });
    close = server.close;
    const first = post(server.url, { srcIn: 3, srcOut: 6 });
    // Give the first request time to reach the whisper stub before racing it.
    await new Promise((r) => setTimeout(r, 50));
    expect((await post(server.url, { srcIn: 3, srcOut: 6 })).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  it("answers {ok:false} with the setup hint when the model is missing", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    await unlink(join(dir, "ggml-base.en.bin"));
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: cfg });
    close = server.close;
    const res = await post(server.url, { srcIn: 3, srcOut: 6 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("ossclip setup");
  });

  it("answers {ok:false} with the doctor hint when whisper is not configured", async () => {
    const { dir } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({}),
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("ossclip doctor");
  });

  it("answers {ok:false} when the decode itself fails, leaving transcript.json alone", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const before = await readFile(join(dir, "transcript.json"), "utf8");
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      runWhisper: async () => {
        throw new Error("spawn whisper-cli ENOENT");
      },
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("ENOENT");
    expect(await readFile(join(dir, "transcript.json"), "utf8")).toBe(before);
  });

  it("succeeds with an empty mapping when no word lies wholly inside the range", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 40, end: 40.5 }]);
    const whisper = vi.fn();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: cfg,
      sliceAudio: async () => {},
      runWhisper: whisper,
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body).toMatchObject({ ok: true, mapping: [] });
    expect(whisper).not.toHaveBeenCalled();
  });

  // The remote backend (2026-09-01 weak-CPU field report): with a whisperUrl
  // configured the span goes to an OpenAI-compatible server, and the machine
  // that needs that most is the one with no whisper.cpp and no model at all.
  it("remote configured → the span goes to transcribeRemote, with no model on disk", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    // The whole local install is gone: no model file, no whisper binary
    // configured. A remote run must not care.
    await unlink(join(dir, "ggml-base.en.bin"));
    const whisper = vi.fn();
    const remote = vi.fn(async () => ({
      language: "en",
      words: [{ text: "could", start: 1.4, end: 1.9 }],
    }));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({
        ...cfg(),
        whisperPath: undefined,
        whisperUrl: "https://api.groq.com/openai/v1",
        // The dictionary/language rules are shared with the local path, so
        // the bias must still reach the provider.
        language: "ur",
        dictionary: ["ossclip"],
      }),
      sliceAudio: async () => {},
      runWhisper: whisper,
      transcribeRemote: remote,
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.ok).toBe(true);
    expect(whisper).not.toHaveBeenCalled();
    expect(remote).toHaveBeenCalledTimes(1);
    // The span wav is uploaded AS IS — no opus sidecar for a few seconds of
    // audio — with the same language and dictionary prompt local would use.
    expect(remote.mock.calls[0]![0]).toBe(join(dir, "whisper-range.wav"));
    expect(remote.mock.calls[0]![1]).toMatchObject({ language: "ur" });
    expect(String(remote.mock.calls[0]![1].prompt)).toContain("ossclip");
    const written = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8"));
    expect(written.words[0]).toEqual({ text: "could", start: 4.4, end: 4.9 });
  });

  it("a remote failure stays 200 {ok:false} with the hint the panel shows", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const before = await readFile(join(dir, "transcript.json"), "utf8");
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({ ...cfg(), whisperUrl: "https://api.groq.com/openai/v1" }),
      sliceAudio: async () => {},
      transcribeRemote: async () => {
        throw new Error(
          "remote transcription POST https://api.groq.com/openai/v1/audio/transcriptions failed: 401 — the server rejected OSSCLIP_WHISPER_API_KEY",
        );
      },
    });
    close = server.close;
    const res = await post(server.url, { srcIn: 3, srcOut: 6 });
    // A dead 500 would leave the panel with nothing to say (the cover
    // regenerate posture) — and the old stamps must survive.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("OSSCLIP_WHISPER_API_KEY");
    expect(await readFile(join(dir, "transcript.json"), "utf8")).toBe(before);
  });

  it("remote configured but no ffmpeg → the doctor hint, since the span is still sliced locally", async () => {
    const { dir } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({ whisperUrl: "https://api.groq.com/openai/v1" }),
    });
    close = server.close;
    const body = await (await post(server.url, { srcIn: 3, srcOut: 6 })).json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("ossclip doctor");
  });

  it("400s an inverted or negative range, and 409s with no workdir open", async () => {
    const { dir, cfg } = await retranscribeWorkdir([{ text: "could", start: 4, end: 4.5 }]);
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: cfg });
    close = server.close;
    expect((await post(server.url, { srcIn: 6, srcOut: 3 })).status).toBe(400);
    expect((await post(server.url, { srcIn: -1, srcOut: 3 })).status).toBe(400);
    const empty = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    expect((await post(empty.url, { srcIn: 0, srcOut: 1 })).status).toBe(409);
    empty.close();
  });
});

describe("publish caption regenerate (2026-08-29)", () => {
  const noCfg = (): Record<string, never> => ({});

  /** A tiny LlmProvider whose answer is scripted — the FakeProvider shape
   * from core's caption-regen tests, here so the endpoint's whole path runs
   * without a model. */
  const fakeProvider = (
    answer: () => Promise<string>,
  ): import("@ossclip/core").LlmProvider & { usage: import("@ossclip/core").LlmUsage[] } => {
    const usage: import("@ossclip/core").LlmUsage[] = [];
    return {
      name: "gemini",
      usage,
      async complete(req) {
        const caption = await answer();
        usage.push({
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          schemaName: req.schemaName,
          inputTokens: 1000,
          outputTokens: 100,
          exact: true,
          billed: true,
          ms: 5,
        });
        return req.schema.parse({ caption });
      },
    };
  };

  /** transcript.json + a usage.json whose last calling run names gemini —
   * the provider resolution's first rung, so the hermetic `publishEnv: {}`
   * (no keys, no bins) still resolves. */
  async function regenWorkdir(): Promise<string> {
    const dir = await fixtureWorkdir();
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({
        language: "en",
        words: "imagine fifty teams applied to your hackathon".split(" ").map((text, i) => ({
          text,
          start: i * 0.5,
          end: i * 0.5 + 0.4,
        })),
      }),
    );
    await writeFile(
      join(dir, "usage.json"),
      JSON.stringify({
        runs: [
          {
            at: "2026-08-28T00:00:00.000Z",
            provider: "gemini",
            models: ["gemini-3.5-flash-lite"],
            cached: false,
            records: [],
            totals: {},
          },
        ],
        records: [],
        totals: {},
      }),
    );
    return dir;
  }

  const post = (url: string, body: unknown): Promise<Response> =>
    fetch(`${url}/api/publish/regenerate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("happy path: the usage-log provider is asked, the caption + spend line + notes ride back, the spend persists", async () => {
    const dir = await regenWorkdir();
    const asked: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: ((name: string) => {
        asked.push(name);
        return fakeProvider(async () => "imagine fifty teams applied");
      }) as never,
    });
    close = server.close;
    const res = await post(server.url, {
      network: "linkedin",
      instruction: "the 50 teams figure was an example, not a fact",
      currentCaption: "50 teams applied.",
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.caption).toBe("imagine fifty teams applied");
    // The spend line, produce's own spelling.
    expect(body.usage).toContain("▸ llm: 1 calls");
    // Every token grounded — no advisory notes.
    expect(body.notes).toEqual([]);
    expect(asked).toEqual(["gemini"]);
    // The spend survives the session: a second run appended to usage.json.
    const log = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    expect(log.runs).toHaveLength(2);
    expect(log.runs[1].records[0].schemaName).toBe("caption_regen");
  });

  it("an ungrounded token in the rewrite rides back as an advisory note, never a block", async () => {
    const dir = await regenWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() => fakeProvider(async () => "REVENUE up for teams")) as never,
    });
    close = server.close;
    const body = await (
      await post(server.url, { network: "x", instruction: "shorter", currentCaption: "c" })
    ).json();
    expect(body.ok).toBe(true);
    expect(body.notes).toEqual(['⚠ grounding: "revenue" — not in the take']);
  });

  it("412 with no transcript in the workdir — nothing to ground a rewrite against", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() => fakeProvider(async () => "x")) as never,
    });
    close = server.close;
    const res = await post(server.url, { network: "x", instruction: "i", currentCaption: "c" });
    expect(res.status).toBe(412);
    expect((await res.json()).error).toContain("no transcript");
  });

  it("412 when no provider is resolvable — the actionable sentence, never a doomed call", async () => {
    const dir = await fixtureWorkdir();
    // A transcript but NO usage.json, no command.json pin, and an empty env.
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({ language: "en", words: [{ text: "hello", start: 0, end: 0.4 }] }),
    );
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
    });
    close = server.close;
    const res = await post(server.url, { network: "x", instruction: "i", currentCaption: "c" });
    expect(res.status).toBe(412);
    expect((await res.json()).error).toContain("GEMINI_API_KEY");
  });

  it("a provider failure is 200/ok:false with the message VERBATIM", async () => {
    const dir = await regenWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() =>
        fakeProvider(async () => {
          throw new Error("quota exceeded for gemini-3.5-flash-lite");
        })) as never,
    });
    close = server.close;
    const res = await post(server.url, { network: "x", instruction: "i", currentCaption: "c" });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: false, error: "quota exceeded for gemini-3.5-flash-lite" });
  });

  it("a malformed body is a 400, never a paid call", async () => {
    const dir = await regenWorkdir();
    let called = false;
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() => {
        called = true;
        return fakeProvider(async () => "x");
      }) as never,
    });
    close = server.close;
    // instruction may not be empty — an instructionless rewrite has nothing
    // to apply.
    const res = await post(server.url, { network: "x", instruction: "", currentCaption: "c" });
    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });

  it("409 while a regeneration is already in flight — an LLM call costs money", async () => {
    const dir = await regenWorkdir();
    let release!: () => void;
    const gate = new Promise<string>((r) => (release = () => r("done")));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() =>
        fakeProvider(() => {
          started();
          return gate;
        })) as never,
    });
    close = server.close;
    const args = { network: "x", instruction: "i", currentCaption: "c" };
    const first = post(server.url, args);
    // Deterministic, not a sleep: the second request goes out only once the
    // first is provably inside the provider call.
    await startedP;
    const second = await post(server.url, args);
    expect(second.status).toBe(409);
    release();
    expect(((await (await first).json()) as { ok: boolean }).ok).toBe(true);
  });

  it("grounds the rewrite in what the viewer hears — repaired words, cut retake left out", async () => {
    const dir = await regenWorkdir();
    // 2026-11-08 audit: the cut retake "rotate the keys" (words 2-4) and the
    // raw ASR "Jason" must not reach the model — produce's repaired words,
    // minus what the last render cut, are what the viewer hears.
    const raw = "use Jason rotate the keys rotate keys weekly".split(" ");
    const stamp = (text: string, i: number) => ({ text, start: i * 0.5, end: i * 0.5 + 0.4 });
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({ language: "en", words: raw.map(stamp) }),
    );
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        transcript: { language: "en", words: raw.map(stamp) },
        captionWords: raw.map((t, i) => stamp(t === "Jason" ? "JSON" : t, i)),
      }),
    );
    const props = JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")) as Record<string, unknown>;
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({
        ...props,
        spans: [
          { srcIn: 0, srcOut: 1.0, outIn: 0, outOut: 1.0 },
          { srcIn: 2.5, srcOut: 4.0, outIn: 1.0, outOut: 2.5 },
        ],
      }),
    );
    const users: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() => ({
        name: "gemini",
        usage: [],
        async complete(req: { user: string; schema: { parse(v: unknown): unknown } }) {
          users.push(req.user);
          return req.schema.parse({ caption: "use JSON" });
        },
      })) as never,
    });
    close = server.close;
    const res = await post(server.url, { network: "linkedin", instruction: "shorter", currentCaption: "x" });
    expect(res.status).toBe(200);
    expect(users[0]).toContain("use JSON rotate keys weekly");
    expect(users[0]).not.toContain("Jason");
    expect(users[0]).not.toContain("the keys");
  });
});

describe("on-demand youtube pack generate (2026-08-29)", () => {
  const noCfg = (): Record<string, never> => ({});

  /** The full pack the fake model answers with — YoutubePackSchema-valid, so
   * the endpoint's own post-parse guards run on the real path. */
  const answeredPack = {
    titles: ["How agents actually work", "5 agent mistakes", "Agents in 8 minutes"],
    description: "generated description",
    hashtags: ["#agents"],
    tags: [],
    linkedinPost: "generated linkedin post",
  };

  /** The caption-regen suite's fake provider, answering a PACK: the endpoint
   * runs generateYoutubePack, whose schemaName is youtube_pack. */
  const packProvider = (
    answer: () => Promise<Record<string, unknown>>,
  ): import("@ossclip/core").LlmProvider & { usage: import("@ossclip/core").LlmUsage[] } => {
    const usage: import("@ossclip/core").LlmUsage[] = [];
    return {
      name: "gemini",
      usage,
      async complete(req) {
        const pack = await answer();
        usage.push({
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          schemaName: req.schemaName,
          inputTokens: 1000,
          outputTokens: 100,
          exact: true,
          billed: true,
          ms: 5,
        });
        return req.schema.parse(pack);
      },
    };
  };

  /**
   * A workdir the publish GET can serve (recorded out + final mp4, the
   * publish suite's fixture) but with NO pack — the real portrait-short
   * report: produced without --youtube, publish dead-ends. Transcript +
   * gemini usage.json make the provider resolvable under the hermetic
   * `publishEnv: {}`.
   */
  async function noPackWorkdir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-edit-"));
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({ videoFileName: "clip.mp4", sceneCues: [], captionLines: [], spans: [] }),
    );
    await writeFile(join(dir, "clip.mp4"), CLIP_CONTENT);
    const out = join(dir, "final.mp4");
    await writeFile(out, "rendered");
    await writeFile(
      join(dir, "command.json"),
      JSON.stringify({
        execPath: process.execPath,
        execArgv: [],
        script: join(dir, "recorded.cjs"),
        args: ["produce", "in.mp4"],
        cwd: dir,
        out,
      }),
    );
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({
        language: "en",
        words: "imagine fifty teams applied to your hackathon".split(" ").map((text, i) => ({
          text,
          start: i * 0.5,
          end: i * 0.5 + 0.4,
        })),
      }),
    );
    await writeFile(
      join(dir, "usage.json"),
      JSON.stringify({
        runs: [
          {
            at: "2026-08-28T00:00:00.000Z",
            provider: "gemini",
            models: ["gemini-3.5-flash-lite"],
            cached: false,
            records: [],
            totals: {},
          },
        ],
        records: [],
        totals: {},
      }),
    );
    return dir;
  }

  const generate = (url: string): Promise<Response> =>
    fetch(`${url}/api/youtube/generate`, { method: "POST" });

  const packFiles = async (dir: string): Promise<string[]> =>
    (await readdir(dir)).filter((n) => n.startsWith("youtube-") && n.endsWith(".json"));

  it("happy path: writes a youtube-*.json cache (NEVER the approved file) that GET /api/publish serves captions from", async () => {
    const dir = await noPackWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({ postizUrl: "https://p.example.com" }),
      publishEnv: { OSSCLIP_POSTIZ_API_KEY: "sekret" } as NodeJS.ProcessEnv,
      publishFetch: async () =>
        new Response(JSON.stringify([{ id: "a", name: "Ahsan", identifier: "linkedin" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      probeVideo: async () => ({ duration: 60, width: 1080, height: 1920, fps: 30, hasAudio: true }),
      makeLlmProvider: (() => packProvider(async () => answeredPack)) as never,
    });
    close = server.close;
    // The dead-end this endpoint exists to open: no pack yet.
    const before = await (await fetch(`${server.url}/api/publish`)).json();
    expect(before.packAvailable).toBe(false);
    const res = await generate(server.url);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // The spend line, produce's own spelling.
    expect(body.usage).toContain("▸ llm: 1 calls");
    // One provider-keyed cache, produce's Y2 filename shape — and NOT the
    // approved file: approval stays the user's explicit PUT.
    const files = await packFiles(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^youtube-[0-9a-f]{8}\.json$/);
    expect(existsSync(join(dir, YOUTUBE_APPROVED_BASENAME))).toBe(false);
    // The publish GET now serves the generated captions.
    const after = await (await fetch(`${server.url}/api/publish`)).json();
    expect(after.packAvailable).toBe(true);
    expect(after.integrations[0].caption).toBe("generated linkedin post");
    // The spend survives the session — appended into the workdir's log.
    const log = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    expect(log.runs).toHaveLength(2);
    expect(log.runs[1].records[0].schemaName).toBe("youtube_pack");
  });

  it("412 with no transcript — the pack would be invented metadata", async () => {
    const dir = await noPackWorkdir();
    await unlink(join(dir, "transcript.json"));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() => packProvider(async () => answeredPack)) as never,
    });
    close = server.close;
    const res = await generate(server.url);
    expect(res.status).toBe(412);
    expect((await res.json()).error).toContain("no transcript");
  });

  it("a provider failure is 200/ok:false with the message VERBATIM, and nothing is cached (§106)", async () => {
    const dir = await noPackWorkdir();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() =>
        packProvider(async () => {
          throw new Error("quota exceeded for gemini-3.5-flash-lite");
        })) as never,
    });
    close = server.close;
    const res = await generate(server.url);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: false, error: "quota exceeded for gemini-3.5-flash-lite" });
    expect(await packFiles(dir)).toEqual([]);
  });

  it("409 while a generation is already in flight — an LLM call costs money", async () => {
    const dir = await noPackWorkdir();
    let release!: () => void;
    const gate = new Promise<Record<string, unknown>>((r) => (release = () => r(answeredPack)));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      makeLlmProvider: (() =>
        packProvider(() => {
          started();
          return gate;
        })) as never,
    });
    close = server.close;
    const first = generate(server.url);
    // Deterministic, not a sleep: the second request goes out only once the
    // first is provably inside the provider call.
    await startedP;
    const second = await generate(server.url);
    expect(second.status).toBe(409);
    release();
    expect(((await (await first).json()) as { ok: boolean }).ok).toBe(true);
  });

  it("grounds the pack in what the viewer hears — repaired words, cut retake left out", async () => {
    const dir = await noPackWorkdir();
    // 2026-11-08 audit: the cut retake "rotate the keys" (words 2-4) and the
    // raw ASR "Jason" must not reach the model — produce's repaired words,
    // minus what the last render cut, are what the viewer hears.
    const raw = "use Jason rotate the keys rotate keys weekly".split(" ");
    const stamp = (text: string, i: number) => ({ text, start: i * 0.5, end: i * 0.5 + 0.4 });
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({ language: "en", words: raw.map(stamp) }),
    );
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        transcript: { language: "en", words: raw.map(stamp) },
        captionWords: raw.map((t, i) => stamp(t === "Jason" ? "JSON" : t, i)),
      }),
    );
    const props = JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")) as Record<string, unknown>;
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({
        ...props,
        spans: [
          { srcIn: 0, srcOut: 1.0, outIn: 0, outOut: 1.0 },
          { srcIn: 2.5, srcOut: 4.0, outIn: 1.0, outOut: 2.5 },
        ],
      }),
    );
    const users: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      probeVideo: async () => ({ duration: 60, width: 1080, height: 1920, fps: 30, hasAudio: true }),
      makeLlmProvider: (() => ({
        name: "gemini",
        usage: [],
        async complete(req: { user: string; schema: { parse(v: unknown): unknown } }) {
          users.push(req.user);
          return req.schema.parse(answeredPack);
        },
      })) as never,
    });
    close = server.close;
    const res = await generate(server.url);
    expect(res.status).toBe(200);
    expect(users[0]).toContain("use JSON rotate keys weekly");
    expect(users[0]).not.toContain("Jason");
    expect(users[0]).not.toContain("the keys");
  });

  it("a cut saved since the last render already counts — the next render's clock, not the last", async () => {
    const dir = await noPackWorkdir();
    // 2026-11-09 audit, finding 7: the render kept everything, then the user
    // cut the retake in the editor and saved without rendering. The pack must
    // see the cut the preview already plays.
    const raw = "use JSON rotate the keys rotate keys weekly".split(" ");
    const stamp = (text: string, i: number) => ({ text, start: i * 0.5, end: i * 0.5 + 0.4 });
    await writeFile(
      join(dir, "production.json"),
      JSON.stringify({
        transcript: { language: "en", words: raw.map(stamp) },
        captionWords: raw.map(stamp),
      }),
    );
    const props = JSON.parse(await readFile(join(dir, "render-props.json"), "utf8")) as Record<string, unknown>;
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({ ...props, spans: [{ srcIn: 0, srcOut: 4.0, outIn: 0, outOut: 4.0 }] }),
    );
    await writeFile(
      join(dir, "overrides.json"),
      JSON.stringify({ cuts: [{ startSec: 1.0, endSec: 2.5, src: { startSec: 1.0, endSec: 2.5 } }] }),
    );
    const users: string[] = [];
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: noCfg,
      publishEnv: {},
      probeVideo: async () => ({ duration: 60, width: 1080, height: 1920, fps: 30, hasAudio: true }),
      makeLlmProvider: (() => ({
        name: "gemini",
        usage: [],
        async complete(req: { user: string; schema: { parse(v: unknown): unknown } }) {
          users.push(req.user);
          return req.schema.parse(answeredPack);
        },
      })) as never,
    });
    close = server.close;
    const res = await generate(server.url);
    expect(res.status).toBe(200);
    expect(users[0]).toContain("use JSON rotate keys weekly");
    expect(users[0]).not.toContain("the keys");
  });
});

/**
 * The SFX palette routes (Phase 3, 2026-08-29): what the swap dropdown offers
 * and what click-to-preview plays.
 *
 * The library is INJECTED (`loadSfx`), so nothing here depends on the bundled
 * pack riding this checkout — nor on whatever the developer keeps in
 * ~/.ossclip/sfx, which the real loader merges in (the `loadCfg` rule applied
 * to the pack loader). The config is injected for the same reason now that the
 * routes read `sfxBundledPack` through it.
 */
describe("GET /api/sfx/library + /api/sfx/audio", () => {
  const MP3 = Buffer.from("ID3not-a-real-mp3");
  /** No config file at all — the routes' own default has to decide. */
  const noCfg = (): Record<string, never> => ({});

  /** A two-sound library over real files in a tmp dir. */
  async function fixtureLibrary(): Promise<{ dir: string; loadSfx: () => SfxLibrary }> {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-sfx-lib-"));
    await writeFile(join(dir, "ding.mp3"), MP3);
    await writeFile(join(dir, "boom.wav"), MP3);
    const sounds: LoadedSfxSound[] = [
      {
        id: "ding",
        kind: "sound" as const,
        file: "ding.mp3",
        whenToUse: "a point lands",
        tags: [],
        gain: 1,
        durationSec: 0.4,
        absPath: join(dir, "ding.mp3"),
        packName: "ossclip-starter",
      },
      {
        id: "vine-boom",
        kind: "sound" as const,
        file: "boom.wav",
        whenToUse: "comedic beat",
        tags: ["meme"],
        gain: 0.8,
        absPath: join(dir, "boom.wav"),
        packName: "my-pack",
      },
    ];
    return {
      dir,
      loadSfx: () => ({ sounds, issues: [{ pack: "my-pack", issue: 'skipped "x": missing file' }] }),
    };
  }

  it("serves the library as METADATA — never an absolute path", async () => {
    const dir = await fixtureWorkdir();
    const lib = await fixtureLibrary();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadSfx: lib.loadSfx,
      loadCfg: noCfg,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/sfx/library`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.sounds).toEqual([
      {
        id: "ding",
        whenToUse: "a point lands",
        tags: [],
        gain: 1,
        durationSec: 0.4,
        packName: "ossclip-starter",
      },
      // No `durationSec` key at all when the pack didn't state one — the
      // dropdown shows what the pack says, not a zero it invented.
      { id: "vine-boom", whenToUse: "comedic beat", tags: ["meme"], gain: 0.8, packName: "my-pack" },
    ]);
    // A user pack's typo is shown, not swallowed — the panel is the only
    // surface a ~/.ossclip/sfx author ever sees.
    expect(body.issues).toEqual([{ pack: "my-pack", issue: 'skipped "x": missing file' }]);
    // The paths stay server-side, whatever shape the response grows later.
    expect(JSON.stringify(body)).not.toContain(lib.dir);
  });

  it("serves the library with NO workdir open — it is machine-global, not a project's", async () => {
    const lib = await fixtureLibrary();
    const server = await startEditServer(undefined, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadSfx: lib.loadSfx,
      loadCfg: noCfg,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/sfx/library`);
    expect(res.status).toBe(200);
    expect((await res.json()).sounds).toHaveLength(2);
  });

  it("streams a sound by id, with the content-type an <audio> element needs", async () => {
    const dir = await fixtureWorkdir();
    const lib = await fixtureLibrary();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadSfx: lib.loadSfx,
      loadCfg: noCfg,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/sfx/audio?id=ding`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(MP3);
    // A user pack may ship something else; the extension decides, and an
    // unknown one still streams (as octet-stream) rather than 404ing.
    const wav = await fetch(`${server.url}/api/sfx/audio?id=vine-boom`);
    expect(wav.status).toBe(200);
    expect(wav.headers.get("content-type")).toBe("audio/wav");
  });

  it("404s an unknown id, a missing id, and anything shaped like a path", async () => {
    const dir = await fixtureWorkdir();
    const lib = await fixtureLibrary();
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadSfx: lib.loadSfx,
      loadCfg: noCfg,
    });
    close = server.close;
    // The traversal case is not a path this route rejects — it is an id
    // nothing answers to. The file served is ALWAYS the one the library
    // resolved, so a client-supplied path has nowhere to land.
    for (const q of [
      "?id=nope",
      "",
      "?id=../../../etc/passwd",
      `?id=${encodeURIComponent(join(lib.dir, "ding.mp3"))}`,
      "?id=..%2F..%2Fetc%2Fpasswd",
    ]) {
      const res = await fetch(`${server.url}/api/sfx/audio${q}`);
      expect(res.status).toBe(404);
      expect((await res.json()).error).toMatch(/no sound/);
    }
  });

  it("404s a sound whose file vanished since the library was read", async () => {
    // `resolveSfxCues`' re-check, at the preview: a pack deleted while the
    // editor is open must be a 404, never a 500 out of statSync.
    const dir = await fixtureWorkdir();
    const lib = await fixtureLibrary();
    await unlink(join(lib.dir, "ding.mp3"));
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadSfx: lib.loadSfx,
      loadCfg: noCfg,
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/sfx/audio?id=ding`);
    expect(res.status).toBe(404);
  });

  /**
   * `sfxBundledPack` reaches the LOADER from both routes. Asserted on the opts
   * the seam was called with, not on the payload, because that is the actual
   * risk: a route that resolved the config but never passed it would serve a
   * menu with the stock sounds still in it, and the next produce run — which
   * does pass it — would refuse to place them.
   */
  describe("the sfxBundledPack config gate", () => {
    /** Records what the routes asked the loader for. */
    function spyLibrary(): { calls: Array<boolean | undefined>; loadSfx: () => SfxLibrary } {
      const calls: Array<boolean | undefined> = [];
      return {
        calls,
        loadSfx: (o: { includeBundled?: boolean } = {}) => {
          calls.push(o.includeBundled);
          return { sounds: [], issues: [] };
        },
      };
    }

    const askedWith = async (
      sfxBundledPack: unknown,
    ): Promise<Array<boolean | undefined>> => {
      const spy = spyLibrary();
      const server = await startEditServer(undefined, {
        port: 0,
        recentDir: SHARED_RECENTS,
        loadSfx: spy.loadSfx,
        loadCfg: () => ({ sfxBundledPack }),
      });
      close = server.close;
      // BOTH routes: they must agree, or the dropdown offers what preview 404s.
      await fetch(`${server.url}/api/sfx/library`);
      await fetch(`${server.url}/api/sfx/audio?id=ding`);
      return spy.calls;
    };

    it("passes false through to the loader from library AND audio", async () => {
      expect(await askedWith(false)).toEqual([false, false]);
    });

    it("passes true, and defaults to true with no key at all", async () => {
      expect(await askedWith(true)).toEqual([true, true]);
      expect(await askedWith(undefined)).toEqual([true, true]);
    });

    it("keeps the bundled pack on a hand-edited non-boolean — parse, never coerce", async () => {
      // `"no"` is truthy; coercion would read it as `true` by accident rather
      // than by rule. Either way the pack stays, but for the stated reason.
      expect(await askedWith("no")).toEqual([true, true]);
      expect(await askedWith(0)).toEqual([true, true]);
    });

    it("shows the loader's empty-library issue instead of an empty menu with no reason", async () => {
      // The user excluded the bundled pack and has no packs of their own. The
      // panel is the only surface that can say so.
      const server = await startEditServer(undefined, {
        port: 0,
        recentDir: SHARED_RECENTS,
        loadCfg: () => ({ sfxBundledPack: false }),
        loadSfx: (o: { includeBundled?: boolean } = {}) => ({
          sounds: [],
          issues: o.includeBundled
            ? []
            : [{ pack: "ossclip-starter", issue: "bundled pack excluded and no user packs found" }],
        }),
      });
      close = server.close;
      const body = await (await fetch(`${server.url}/api/sfx/library`)).json();
      expect(body.sounds).toEqual([]);
      expect(body.issues).toEqual([
        { pack: "ossclip-starter", issue: expect.stringContaining("bundled pack excluded") },
      ]);
    });
  });
});

/**
 * The Color panel's LUT menu (2026-08-30): the .cube library plus the
 * config-level default grade. The library is INJECTED (`loadLuts`), the
 * `loadSfx` rule — nothing here depends on what the developer keeps in
 * ~/.ossclip/luts.
 */
describe("GET /api/luts", () => {
  const fixtureLuts = (): { dir: string; loadLuts: () => LutLibrary } => {
    const dir = "/fake/luts";
    return {
      dir,
      loadLuts: () => ({
        items: [
          { id: "kodak", title: "Kodak 2383", path: join(dir, "kodak.cube") },
          { id: "warm", title: "warm", path: join(dir, "WARM.CUBE") },
        ],
        issues: [{ file: "broken.cube", message: ".cube: missing LUT_3D_SIZE" }],
      }),
    };
  };

  it("serves items as metadata (id, title, file) — never an absolute path", async () => {
    const lut = fixtureLuts();
    // No workdir at all, /api/sfx/library's rule: the menu is machine-global.
    const server = await startEditServer(undefined, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadLuts: lut.loadLuts,
      loadCfg: () => ({}),
    });
    close = server.close;
    const res = await fetch(`${server.url}/api/luts`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.items).toEqual([
      // `file` keeps the extension as spelled — produce joins it verbatim
      // against ~/.ossclip/luts, and a stem would lose a `.CUBE`.
      { id: "kodak", title: "Kodak 2383", file: "kodak.cube" },
      { id: "warm", title: "warm", file: "WARM.CUBE" },
    ]);
    // A ~/.ossclip/luts author's typo is shown, not swallowed.
    expect(body.issues).toEqual([
      { file: "broken.cube", message: expect.stringContaining("LUT_3D_SIZE") },
    ]);
    expect(JSON.stringify(body)).not.toContain(lut.dir);
  });

  it("carries the config grade VALIDATED — a malformed value reads as no default", async () => {
    const lut = fixtureLuts();
    const withCfg = async (colorGrade: unknown): Promise<unknown> => {
      const server = await startEditServer(undefined, {
        port: 0,
        recentDir: SHARED_RECENTS,
        loadLuts: lut.loadLuts,
        loadCfg: () => ({ colorGrade }),
      });
      close = server.close;
      const body = await (await fetch(`${server.url}/api/luts`)).json();
      server.close();
      return body.configGrade;
    };
    expect(await withCfg({ preset: "punchy", intensity: 0.5 })).toEqual({
      preset: "punchy",
      intensity: 0.5,
    });
    // Absent, malformed and unknown-preset all read as null: produce would
    // ignore them too, and a "Default (…)" entry built from one would offer
    // an inherit that renders as nothing.
    expect(await withCfg(undefined)).toBeNull();
    expect(await withCfg({ preset: "punchy", lut: "x.cube" })).toBeNull();
    expect(await withCfg({ preset: "not-a-preset" })).toBeNull();
    expect(await withCfg("punchy")).toBeNull();
  });
});

/**
 * The SFX plan route (Phase 4, 2026-08-29): the placement plan AND the word
 * space its indices are counted in.
 *
 * The word space is the whole point of the route. `production.sfx.placements[]
 * .word` indexes the REPAIRED transcript, and `transcript.json` — what
 * /api/transcript serves — is the raw one produce wrote before it repaired
 * anything: `applyRepairs` splices, so a repair that changes a word COUNT
 * shifts every index after it. The repair fixture below is deliberately one
 * that does exactly that (two heard words → one corrected word), so a route
 * that served the raw words would fail here rather than merely differ.
 */
describe("GET /api/sfx/plan", () => {
  /** Five raw words; the repair below collapses words 2–3 into one. */
  const RAW_WORDS = [
    { text: "we", start: 0, end: 0.3 },
    { text: "shipped", start: 0.3, end: 0.7 },
    { text: "code", start: 0.7, end: 1.0 },
    { text: "chun", start: 1.0, end: 1.4 },
    { text: "today", start: 1.4, end: 1.8 },
  ];

  const writeProduction = async (dir: string, production: unknown): Promise<void> => {
    await writeFile(join(dir, "production.json"), JSON.stringify(production));
  };

  it("serves the plan plus the REPAIRED word space, not transcript.json's raw one", async () => {
    const dir = await fixtureWorkdir();
    // transcript.json exists and is RAW — exactly the trap: it is right there,
    // it parses, and its indices are wrong.
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({ language: "en", words: RAW_WORDS }),
    );
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      repairs: [
        {
          startWord: 2,
          endWord: 3,
          heard: "code chun",
          correction: "codechurn",
          applied: true,
        },
      ],
      sfx: {
        level: "normal",
        placements: [{ soundId: "ding", word: 3, gain: 0.5, rationale: "the point lands" }],
      },
    });
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      // No dictionary from the runner's own config (the loadCfg rule).
      loadCfg: () => ({}),
    });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.sfx).toEqual({
      level: "normal",
      placements: [{ soundId: "ding", word: 3, gain: 0.5, rationale: "the point lands" }],
    });
    // FOUR words, not five: the repair merged two. Word 3 — the one the
    // placement is anchored to — is "today" here and "chun" in the raw file.
    expect(body.words).toEqual([
      { text: "we", start: 0, end: 0.3 },
      { text: "shipped", start: 0.3, end: 0.7 },
      { text: "codechurn", start: 0.7, end: 1.4 },
      { text: "today", start: 1.4, end: 1.8 },
    ]);
    expect(body.words[body.sfx.placements[0].word].text).toBe("today");
  });

  it("serves the raw words verbatim when the run repaired nothing", async () => {
    const dir = await fixtureWorkdir();
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      sfx: { level: "meme", placements: [] },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.sfx).toEqual({ level: "meme", placements: [] });
    expect(body.words).toEqual(RAW_WORDS);
  });

  it("carries a placement's sceneId through to the lane", async () => {
    // The scene link (2026-08-29) is what puts the diamond on the graphic
    // rather than on the word, and this route is the only path it takes into
    // the editor. `ProductionSfxSchema` is the parse that guards the payload,
    // so a field it did not know about would be silently stripped here.
    const dir = await fixtureWorkdir();
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      sfx: {
        level: "normal",
        placements: [
          { soundId: "whoosh-soft", word: 1, sceneId: "scene-0" },
          { soundId: "ding", word: 4 },
        ],
      },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.sfx.placements).toEqual([
      { soundId: "whoosh-soft", word: 1, sceneId: "scene-0" },
      // …and a speech-synced placement stays speech-synced: no key invented.
      { soundId: "ding", word: 4 },
    ]);
  });

  it("answers sfx:null for a production planned without --sfx, and still serves the words", async () => {
    const dir = await fixtureWorkdir();
    await writeProduction(dir, { transcript: { language: "en", words: RAW_WORDS } });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    // `sfx: null` is the editor's lane-visibility signal — no plan, no lane,
    // and no palette either (produce only applies the override layer when a
    // plan exists).
    expect(body.sfx).toBeNull();
    expect(body.words).toEqual(RAW_WORDS);
  });

  it("answers sfx:null for a hand-edited sfx field that does not parse", async () => {
    const dir = await fixtureWorkdir();
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      // `level` is an enum and `word` an index — neither coerces (CLAUDE.md).
      sfx: { level: "loud", placements: [{ soundId: "ding", word: "3" }] },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.sfx).toBeNull();
    expect(body.words).toEqual(RAW_WORDS);
  });

  it("refuses the WHOLE word list when a stored repair no longer replays", async () => {
    // A repair produce recorded as applied that this replay refuses means the
    // reconstruction is not the array the placements were counted against —
    // and the refused splice can change the count. Serving it anyway would put
    // every marker one word off with nothing said (§137's never-misapply
    // rule), so the list is refused and the lane hides.
    const dir = await fixtureWorkdir();
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      repairs: [
        // Heard words that are not in the transcript: the replay can no
        // longer locate them. (A gate-failing correction is NOT this case any
        // more — produce applied it, so the replay honours it; see the test
        // below.)
        { startWord: 2, endWord: 3, heard: "code chin", correction: "codechurn", applied: true },
      ],
      sfx: { level: "normal", placements: [{ soundId: "ding", word: 3 }] },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.words).toBeNull();
    // The plan still rides back — it parsed. The editor hides the lane on the
    // missing word space, which is the honest half to withhold.
    expect(body.sfx).not.toBeNull();
  });

  it("replays a repair the gates would refuse — the user confirmed it at the CLI (2026-11-08)", async () => {
    // "Etan," → "n8n," fails the sound-alike gate on a fresh decision; the
    // user ticked it, produce applied it, the video has it. Re-gating it here
    // refused the whole word list and hid the sfx and overlay lanes.
    const dir = await fixtureWorkdir();
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      repairs: [
        { startWord: 3, endWord: 3, heard: "chun", correction: "n8n", applied: true, byUser: true },
      ],
      sfx: { level: "normal", placements: [{ soundId: "ding", word: 3 }] },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.words.map((w: { text: string }) => w.text)).toEqual(["we", "shipped", "code", "n8n", "today"]);
  });

  it("prefers production.json's recorded captionWords over any replay", async () => {
    const dir = await fixtureWorkdir();
    const caption = [
      { text: "we", start: 0, end: 0.3 },
      { text: "SHIPPED", start: 0.3, end: 0.7 },
      { text: "codechurn", start: 0.7, end: 1.4 },
      { text: "today", start: 1.4, end: 1.8 },
    ];
    await writeProduction(dir, {
      transcript: { language: "en", words: RAW_WORDS },
      // Would not even replay — the recorded list is the authority.
      repairs: [{ startWord: 2, endWord: 3, heard: "nope", correction: "codechurn", applied: true }],
      captionWords: caption,
      sfx: { level: "normal", placements: [{ soundId: "ding", word: 3 }] },
    });
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const body = await (await fetch(`${server.url}/api/sfx/plan`)).json();
    expect(body.words).toEqual(caption);
  });

  it("degrades to nulls on a missing or corrupt production.json, never a 500", async () => {
    const dir = await fixtureWorkdir();
    const server = await startEditServer(dir, { port: 0, recentDir: SHARED_RECENTS, loadCfg: () => ({}) });
    close = server.close;
    const missing = await fetch(`${server.url}/api/sfx/plan`);
    expect(missing.status).toBe(200);
    expect(await missing.json()).toEqual({ sfx: null, words: null });
    await writeFile(join(dir, "production.json"), "{not json");
    const corrupt = await fetch(`${server.url}/api/sfx/plan`);
    expect(corrupt.status).toBe(200);
    expect(await corrupt.json()).toEqual({ sfx: null, words: null });
    // A production.json with no transcript at all (a hand-trimmed file) loses
    // the words, not the server.
    await writeProduction(dir, { sfx: { level: "subtle", placements: [] } });
    const noWords = await fetch(`${server.url}/api/sfx/plan`);
    expect(await noWords.json()).toEqual({ sfx: { level: "subtle", placements: [] }, words: null });
  });

  it("409s with no workdir open — unlike the library, this route IS a project's", async () => {
    const server = await startEditServer(undefined, { port: 0, recentDir: SHARED_RECENTS });
    close = server.close;
    const res = await fetch(`${server.url}/api/sfx/plan`);
    expect(res.status).toBe(409);
  });
});

describe("storyboard endpoints (plan Task 4; §168)", () => {
  // 160 words, one every 0.4 s, on a render that kept the whole 64 s take.
  const WORDS = Array.from({ length: 160 }, (_, i) => ({ text: `w${i}`, start: i * 0.4, end: i * 0.4 + 0.3 }));
  const shot = (over: Record<string, unknown> & { id: string; startWord: number; endWord: number }) => ({
    idea: `the idea of ${over.id}`,
    why: "",
    priority: 2,
    assets: [],
    kept: true,
    origin: "planner",
    touched: false,
    ...over,
  });
  /** s1 and s6 untouched planner rows; s2 reworded; s3 the author's; s4 drawn when a test writes its history. */
  const STORYBOARD = {
    version: 1,
    intent: "teach the idea",
    nextShot: 7,
    shots: [
      shot({ id: "s1", startWord: 0, endWord: 9 }),
      shot({ id: "s2", startWord: 20, endWord: 34, touched: true, idea: "a reworded idea" }),
      shot({ id: "s3", startWord: 50, endWord: 64, origin: "author", touched: true, priority: 1 }),
      shot({ id: "s4", startWord: 80, endWord: 94 }),
      shot({ id: "s6", startWord: 130, endWord: 140 }),
    ],
  };

  /** A storyboard project: render props with spans and a frame, the transcript, a gemini usage log. */
  async function storyboardWorkdir(opts: { storyboard?: boolean } = {}): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "ossclip-edit-"));
    await writeFile(
      join(dir, "render-props.json"),
      JSON.stringify({
        videoFileName: "clip.mp4",
        sceneCues: [],
        captionLines: [],
        spans: [{ srcIn: 0, srcOut: 64, outIn: 0, outOut: 64 }],
        settings: { width: 1080, height: 1920, fps: 30 },
        outputDurationSec: 64,
      }),
    );
    await writeFile(join(dir, "clip.mp4"), CLIP_CONTENT);
    await writeFile(join(dir, "transcript.json"), JSON.stringify({ language: "en", words: WORDS }));
    await writeFile(
      join(dir, "usage.json"),
      JSON.stringify({
        runs: [{ at: "2026-11-20T00:00:00.000Z", provider: "gemini", models: [], cached: false, records: [], totals: {} }],
        records: [],
        totals: {},
      }),
    );
    if (opts.storyboard !== false) await writeFile(join(dir, "storyboard.json"), JSON.stringify(STORYBOARD, null, 2));
    return dir;
  }

  /** A minimal valid draw history with one finished version: the shot is drawn. */
  async function drawnHistory(dir: string, id: string): Promise<void> {
    await mkdir(join(dir, "storyboard", id), { recursive: true });
    await writeFile(
      join(dir, "storyboard", id, "history.json"),
      JSON.stringify({
        id,
        idea: "x",
        spokenLine: "x",
        durationSec: 4,
        versions: [{ n: 1, result: "ok", kitVersion: 1 }],
        draft: 1,
        nextVersion: 2,
        notes: [],
        runs: [],
      }),
    );
  }

  /** The planner seam: records each prompt, answers `reply` (or what `answer` does). */
  const planProvider = (
    users: string[],
    answer: () => Promise<Record<string, unknown>> = async () => ({
      shots: [
        { startWord: 2, endWord: 12, idea: "fresh early", why: "w", priority: 2, assets: [] },
        { startWord: 142, endWord: 152, idea: "fresh late", why: "w", priority: 2, assets: [] },
      ],
    }),
  ): import("@ossclip/core").LlmProvider & { usage: import("@ossclip/core").LlmUsage[] } => {
    const usage: import("@ossclip/core").LlmUsage[] = [];
    return {
      name: "gemini",
      usage,
      async complete(req) {
        users.push(req.user);
        const reply = await answer();
        usage.push({
          provider: "gemini",
          model: "gemini-3.5-flash",
          schemaName: req.schemaName,
          inputTokens: 1000,
          outputTokens: 100,
          exact: true,
          billed: true,
          ms: 5,
        });
        return req.schema.parse(reply);
      },
    };
  };

  const start = async (dir: string | undefined, provider?: () => unknown) => {
    const server = await startEditServer(dir, {
      port: 0,
      recentDir: SHARED_RECENTS,
      loadCfg: () => ({}),
      publishEnv: {},
      ...(provider ? { makeLlmProvider: provider as never } : {}),
    });
    close = server.close;
    return server.url;
  };
  const edit = (url: string, body: unknown): Promise<Response> =>
    fetch(`${url}/api/storyboard/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const plan = (url: string): Promise<Response> => fetch(`${url}/api/storyboard/plan`, { method: "POST" });
  const onDisk = async (dir: string) => JSON.parse(await readFile(join(dir, "storyboard.json"), "utf8"));

  it("GET with no storyboard.json is a null storyboard, not an error", async () => {
    const url = await start(await storyboardWorkdir({ storyboard: false }));
    const res = await fetch(`${url}/api/storyboard`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ storyboard: null, drawn: {}, detail: {}, job: { job: null, last: null } });
  });

  it("GET serves the table and the draw state of every shot that has a history", async () => {
    const dir = await storyboardWorkdir();
    await drawnHistory(dir, "s4");
    const url = await start(dir);
    const body = await (await fetch(`${url}/api/storyboard`)).json();
    expect(body.storyboard).toEqual(STORYBOARD);
    expect(body.drawn).toEqual({ s4: { draft: 1, versions: 1 } });
  });

  it("GET with a storyboard.json that fails its schema is a 500 naming the problem, and the file is left", async () => {
    const dir = await storyboardWorkdir({ storyboard: false });
    const broken = JSON.stringify({ ...STORYBOARD, shots: [{ ...STORYBOARD.shots[0], endWord: -1 }] });
    await writeFile(join(dir, "storyboard.json"), broken);
    const url = await start(dir);
    const res = await fetch(`${url}/api/storyboard`);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain("storyboard.json");
    expect(body.error).toContain("shots.0.endWord");
    expect(await readFile(join(dir, "storyboard.json"), "utf8")).toBe(broken);
  });

  it("an edit is saved and returned", async () => {
    const dir = await storyboardWorkdir();
    const url = await start(dir);
    const res = await edit(url, { op: "idea", id: "s1", idea: "  a hand draws a box  " });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.storyboard.shots[0]).toMatchObject({ id: "s1", idea: "a hand draws a box", touched: true });
    expect(await onDisk(dir)).toEqual(body.storyboard);
  });

  it("a bad edit is a 400 with the reason, and the file is left byte for byte", async () => {
    const dir = await storyboardWorkdir();
    const before = await readFile(join(dir, "storyboard.json"), "utf8");
    const url = await start(dir);
    const overlap = await edit(url, { op: "span", id: "s1", startWord: 5, endWord: 25 });
    expect(overlap.status).toBe(400);
    const body = await overlap.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("s2");
    // Past the transcript the server serves (160 words).
    const past = await edit(url, { op: "add", startWord: 150, endWord: 160, idea: "x" });
    expect(past.status).toBe(400);
    expect((await past.json()).error).toContain("160 words");
    // An op that does not exist is the schema's 400, never some other edit.
    const unknown = await edit(url, { op: "explode", id: "s1" });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).ok).toBe(false);
    expect(await readFile(join(dir, "storyboard.json"), "utf8")).toBe(before);
  });

  it("edit is a 409 with no storyboard file or no workdir", async () => {
    const url = await start(await storyboardWorkdir({ storyboard: false }));
    expect((await edit(url, { op: "drop", id: "s1" })).status).toBe(409);
    close?.();
    const bare = await start(undefined);
    expect((await edit(bare, { op: "drop", id: "s1" })).status).toBe(409);
    expect((await plan(bare)).status).toBe(409);
  });

  type PlanJob = {
    kind: string;
    shots: string[];
    current: string | null;
    done: { id: string; ok: boolean; error?: string }[];
    calls: number;
    stopping: boolean;
    plan?: { changes: { index: number; kind: string; reason: string }[]; usage: string | null };
  };
  const jobPair = async (url: string): Promise<{ job: PlanJob | null; last: PlanJob | null }> =>
    (await fetch(`${url}/api/storyboard/job`)).json();
  /** Polls the job until it has ended, and returns the finished job. */
  const planEnd = async (url: string): Promise<PlanJob> => {
    for (let i = 0; i < 100; i++) {
      const s = await jobPair(url);
      if (s.job === null && s.last !== null) return s.last;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the plan job did not end");
  };

  it("plan: a 202, then one call on the edited cut as a job; keeps the touched, the author's and the drawn shots; replaces the rest", async () => {
    const dir = await storyboardWorkdir();
    await drawnHistory(dir, "s4");
    // The author cut word 100 (40.0-40.3 s) in the editor since the last render.
    await writeFile(
      join(dir, "overrides.json"),
      JSON.stringify({ cuts: [{ startSec: 40.0, endSec: 40.35, src: { startSec: 40.0, endSec: 40.35 } }] }),
    );
    const users: string[] = [];
    const url = await start(dir, () => planProvider(users));
    const res = await plan(url);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    const last = await planEnd(url);
    expect(last).toMatchObject({ kind: "plan", shots: ["plan"], done: [{ id: "plan", ok: true }], calls: 1, stopping: false });
    expect(users).toHaveLength(1);

    // The live cut, not the last render's: word 100 is shown as cut.
    expect(users[0]).toContain("[100]⟦w100⟧");
    expect(users[0]).toContain("[99]w99 ");
    // The protected kept shots are listed as taken.
    expect(users[0]).toContain("Already taken");
    expect(users[0]).toContain('words 20 to 34, "a reworded idea": do not plan here');
    expect(users[0]).toContain('words 50 to 64, "the idea of s3": do not plan here');
    expect(users[0]).toContain('words 80 to 94, "the idea of s4": do not plan here');
    expect(users[0]).not.toContain('"the idea of s1"');

    const saved = await onDisk(dir);
    const rows = saved.shots.map((s: { id: string; startWord: number; idea: string }) => [s.id, s.startWord, s.idea]);
    expect(rows).toEqual([
      ["s7", 2, "fresh early"],
      ["s2", 20, "a reworded idea"],
      ["s3", 50, "the idea of s3"],
      ["s4", 80, "the idea of s4"],
      ["s8", 142, "fresh late"],
    ]);
    // The table GET serves is the one saved: the panel reads it when the job ends.
    expect((await (await fetch(`${url}/api/storyboard`)).json()).storyboard).toEqual(saved);
    expect(last.plan!.changes).toEqual([]);
    expect(last.plan!.usage).toContain("▸ llm: 1 calls");
    // Exactly one run appended, by the job's end.
    const log = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    expect(log.runs).toHaveLength(2);
    expect(log.runs[1].records).toHaveLength(1);
    expect(log.runs[1].records[0].schemaName).toBe("storyboard_plan");
    // No plan cache: the author asked for a fresh plan.
    expect((await readdir(dir)).filter((n) => n.startsWith("storyboardplan-"))).toEqual([]);
  });

  it("plan: a provider failure is the job's ok:false with the message, no plan, and the file is left byte for byte", async () => {
    const dir = await storyboardWorkdir();
    const before = await readFile(join(dir, "storyboard.json"), "utf8");
    const url = await start(dir, () =>
      planProvider([], async () => {
        throw new Error("quota exceeded for gemini-3.5-flash");
      }),
    );
    const res = await plan(url);
    expect(res.status).toBe(202);
    const last = await planEnd(url);
    expect(last.done).toEqual([{ id: "plan", ok: false, error: "quota exceeded for gemini-3.5-flash" }]);
    expect(last.plan).toBeUndefined();
    expect(await readFile(join(dir, "storyboard.json"), "utf8")).toBe(before);
  });

  it("plan: while one runs it is the running job; a second plan, a draw, an edit and Cancel are 409 (Review Focus 5)", async () => {
    const dir = await storyboardWorkdir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const url = await start(dir, () =>
      planProvider([], async () => {
        started();
        await gate;
        return { shots: [] };
      }),
    );
    expect((await plan(url)).status).toBe(202);
    await startedP;
    expect((await jobPair(url)).job).toMatchObject({ kind: "plan", shots: ["plan"], current: "plan", calls: 1 });
    const second = await plan(url);
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBe("a storyboard job is running");
    const draw = await fetch(`${url}/api/storyboard/draw`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: ["s1"] }),
    });
    expect(draw.status).toBe(409);
    // And an edit would be overwritten by the plan's save, so it waits too.
    const during = await edit(url, { op: "drop", id: "s1" });
    expect(during.status).toBe(409);
    expect((await during.json()).error).toContain("Plan again is running");
    // One call cannot be stopped halfway: Cancel is refused and nothing is marked stopping.
    const cancel = await fetch(`${url}/api/storyboard/cancel`, { method: "POST" });
    expect(cancel.status).toBe(409);
    expect(await cancel.json()).toEqual({ ok: false, error: "Plan again is one call and cannot be stopped" });
    expect((await jobPair(url)).job!.stopping).toBe(false);
    release();
    const last = await planEnd(url);
    expect(last.done).toEqual([{ id: "plan", ok: true }]);
    expect(last.stopping).toBe(false);
    // Edits are open again once the plan has ended (s2 is reworded, so the empty plan kept it).
    expect((await edit(url, { op: "drop", id: "s2" })).status).toBe(200);
  });

  it("plan: every refusal is answered before a job starts (409 no storyboard, 500 a broken one, 412 no transcript, no kept spans, no frame, no provider)", async () => {
    const noJob = async (url: string) => expect(await jobPair(url)).toEqual({ job: null, last: null });

    const noTable = await start(await storyboardWorkdir({ storyboard: false }), () => planProvider([]));
    expect((await plan(noTable)).status).toBe(409);
    await noJob(noTable);
    close?.();

    const brokenDir = await storyboardWorkdir();
    await writeFile(join(brokenDir, "storyboard.json"), JSON.stringify({ ...STORYBOARD, shots: [{ ...STORYBOARD.shots[0], endWord: -1 }] }));
    const broken = await start(brokenDir, () => planProvider([]));
    expect((await plan(broken)).status).toBe(500);
    await noJob(broken);
    close?.();

    const noWordsDir = await storyboardWorkdir();
    await unlink(join(noWordsDir, "transcript.json"));
    const noWords = await start(noWordsDir, () => planProvider([]));
    const w = await plan(noWords);
    expect(w.status).toBe(412);
    expect((await w.json()).error).toContain("no transcript");
    await noJob(noWords);
    close?.();

    const props = JSON.parse(await readFile(join(noWordsDir, "render-props.json"), "utf8"));
    const noSpansDir = await storyboardWorkdir();
    await writeFile(join(noSpansDir, "render-props.json"), JSON.stringify({ ...props, spans: [] }));
    const noSpans = await start(noSpansDir, () => planProvider([]));
    const sp = await plan(noSpans);
    expect(sp.status).toBe(412);
    expect((await sp.json()).error).toContain("no kept spans");
    await noJob(noSpans);
    close?.();

    const noFrameDir = await storyboardWorkdir();
    await writeFile(join(noFrameDir, "render-props.json"), JSON.stringify({ ...props, settings: { fps: 30 } }));
    const noFrame = await start(noFrameDir, () => planProvider([]));
    const fr = await plan(noFrame);
    expect(fr.status).toBe(412);
    expect((await fr.json()).error).toContain("no frame size");
    await noJob(noFrame);
    close?.();

    const dir = await storyboardWorkdir();
    await unlink(join(dir, "usage.json"));
    const bare = await start(dir);
    const res = await plan(bare);
    expect(res.status).toBe(412);
    expect((await res.json()).error).toContain("no LLM provider available");
    await noJob(bare);
  });

  it("plan: a stored assets folder that is gone is the job's ok:false before any call", async () => {
    const dir = await storyboardWorkdir({ storyboard: false });
    await writeFile(join(dir, "storyboard.json"), JSON.stringify({ ...STORYBOARD, assetsDir: join(dir, "gone") }));
    const users: string[] = [];
    const url = await start(dir, () => planProvider(users));
    expect((await plan(url)).status).toBe(202);
    const last = await planEnd(url);
    expect(last.done[0]!.ok).toBe(false);
    expect(last.done[0]!.error).toMatch(/assets folder .* no longer exists/);
    expect(users).toEqual([]);
  });
});
