/**
 * The webpack change a drawn bundle needs, over Remotion's config — pure, so
 * the React-pinning rule can be tested without a bundler (render.ts does the
 * module resolution and passes the absolute paths in).
 */
import type { WebpackOverrideFn } from "@remotion/bundler";

export interface DrawnOverridePaths {
  /** The kit's resolved source file, the target of `@ossclip/scenes/draw`. */
  kitEntry: string;
  /** The renderer package's own `node_modules`, searched first (see render.ts). */
  rendererNodeModules: string;
  /** Package dir of the react-dom that sits beside the React Remotion aliases. */
  reactDomDir: string;
  /** Package dir of the scheduler that react-dom resolves. */
  schedulerDir: string;
}

/**
 * The alias for `@ossclip/scenes/draw` is EXACT (`$`): only that specifier,
 * the one module the static check lets a scene import. It points at the kit's
 * resolved source file, and it applies to every importer, the scene AND
 * DrawnSceneHost, so both get one module instance and one React context
 * (§167). Without that shared instance the scene's `useTheme()` throws
 * "outside <DrawProvider>" under a host that mounted one.
 *
 * `react-dom` and `scheduler` are pinned too. Remotion aliases `react` and
 * `react-dom/client` to what IT resolves, but not bare `react-dom`, which
 * Remotion's own esm/index.mjs imports. `modules` puts the renderer's
 * node_modules first, so under a flat npm install (global `npm i -g ossclip`,
 * where Remotion hoists React 19 while the renderer nests its own React 18)
 * bare `react-dom` picked the renderer's 18 next to Remotion's 19 `react`, and
 * every drawn shot failed with "Cannot read properties of undefined (reading
 * 'ReactCurrentBatchConfig')". The pnpm workspace has one React, so it never
 * showed in development.
 */
export function drawnWebpackOverride(p: DrawnOverridePaths): WebpackOverrideFn {
  return (config) => {
    const alias = config.resolve?.alias ?? {};
    if (Array.isArray(alias)) {
      // Remotion 4.0.499 writes an object; an array form would need merging
      // by entry, and guessing at it could silently drop Remotion's own
      // react/remotion aliases, which is two Reacts on the page.
      throw new Error("drawn-scene bundle: Remotion's webpack alias is an array; expected an object");
    }
    return {
      ...config,
      resolve: {
        ...config.resolve,
        modules: [p.rendererNodeModules, "node_modules"],
        alias: {
          ...alias,
          "@ossclip/scenes/draw$": p.kitEntry,
          // A directory alias also covers subpaths (react-dom/server …).
          // Remotion's exact `react-dom/client` entry still wins, and it
          // points into this same package.
          "react-dom": p.reactDomDir,
          scheduler: p.schedulerDir,
        },
      },
    };
  };
}
