import { describe, expect, it } from "vitest";
import { ffmpegMajor, filterScriptArgs, filterScriptStyleFor } from "../src/ffmpeg-script";

describe("ffmpegMajor", () => {
  it("reads the release number off the first line of `ffmpeg -version`", () => {
    expect(ffmpegMajor("ffmpeg version n9.1 Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with gcc")).toBe(9);
    expect(ffmpegMajor("ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023")).toBe(6);
    expect(ffmpegMajor("ffmpeg version 7.0.2-static https://johnvansickle.com/ffmpeg/")).toBe(7);
    expect(ffmpegMajor("ffmpeg version 4.4.2-0ubuntu0.22.04.1")).toBe(4);
  });

  it("returns the year for a dated nightly and null for a git snapshot", () => {
    expect(ffmpegMajor("ffmpeg version 2024-06-13-git-0060a368b1-full_build-www.gyan.dev")).toBe(2024);
    expect(ffmpegMajor("ffmpeg version N-112233-gabc1234 Copyright")).toBeNull();
    expect(ffmpegMajor("")).toBeNull();
  });
});

describe("filterScriptStyleFor", () => {
  it("keeps the dedicated options for ffmpeg 6 and older, which have no other way", () => {
    expect(filterScriptStyleFor(6)).toBe("dedicated");
    expect(filterScriptStyleFor(4)).toBe("dedicated");
    expect(filterScriptStyleFor(2023)).toBe("dedicated");
  });

  it("uses the file option from ffmpeg 7 on, where the dedicated ones are deprecated then gone", () => {
    expect(filterScriptStyleFor(7)).toBe("file-option");
    expect(filterScriptStyleFor(9)).toBe("file-option");
    expect(filterScriptStyleFor(2024)).toBe("file-option");
    expect(filterScriptStyleFor(null)).toBe("file-option");
  });
});

describe("filterScriptArgs", () => {
  it("spells each filter kind both ways", () => {
    expect(filterScriptArgs("file-option", "audio", "/w/a.filter")).toEqual(["-/af", "/w/a.filter"]);
    expect(filterScriptArgs("dedicated", "audio", "/w/a.filter")).toEqual(["-filter_script:a", "/w/a.filter"]);
    expect(filterScriptArgs("file-option", "complex", "/w/c.filter")).toEqual(["-/filter_complex", "/w/c.filter"]);
    expect(filterScriptArgs("dedicated", "complex", "/w/c.filter")).toEqual(["-filter_complex_script", "/w/c.filter"]);
  });
});
