import { describe, expect, it } from "vitest";
import { drawnWebpackOverride } from "../src/drawn/webpack-override";

/**
 * The drawn bundle's webpack override. Under a flat npm install Remotion
 * aliases `react` to a hoisted React 19 while the renderer nests React 18; bare
 * `react-dom` must follow Remotion's React, not the renderer's node_modules,
 * or every drawn shot fails on 'ReactCurrentBatchConfig'.
 */
const paths = {
  kitEntry: "/kit/draw.ts",
  rendererNodeModules: "/renderer/node_modules",
  reactDomDir: "/top/node_modules/react-dom",
  schedulerDir: "/top/node_modules/scheduler",
};

const remotionConfig = {
  resolve: {
    alias: {
      react: "/top/node_modules/react/index.js",
      "react-dom/client": "/top/node_modules/react-dom/client.js",
    },
  },
};

describe("drawnWebpackOverride", () => {
  it("pins react-dom and scheduler beside Remotion's React, keeping Remotion's aliases", () => {
    const out = drawnWebpackOverride(paths)(remotionConfig as never);
    expect(out.resolve?.alias).toEqual({
      react: "/top/node_modules/react/index.js",
      "react-dom/client": "/top/node_modules/react-dom/client.js",
      "@ossclip/scenes/draw$": "/kit/draw.ts",
      "react-dom": "/top/node_modules/react-dom",
      scheduler: "/top/node_modules/scheduler",
    });
  });

  it("keeps Remotion's exact react-dom/client entry ahead of the react-dom directory alias", () => {
    const keys = Object.keys(drawnWebpackOverride(paths)(remotionConfig as never).resolve?.alias ?? {});
    expect(keys.indexOf("react-dom/client")).toBeLessThan(keys.indexOf("react-dom"));
  });

  it("searches the renderer's node_modules first", () => {
    const out = drawnWebpackOverride(paths)(remotionConfig as never);
    expect(out.resolve?.modules).toEqual(["/renderer/node_modules", "node_modules"]);
  });

  it("refuses an array-form alias rather than drop Remotion's entries", () => {
    expect(() => drawnWebpackOverride(paths)({ resolve: { alias: [] } } as never)).toThrow(/array/);
  });
});
