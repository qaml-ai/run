import type { BuildResult } from "esbuild";
/** The esbuild build of the deployed Worker (split-build.mjs): `entryPoints` into `outdir`, split into modules. */
export declare function buildSplit(options?: { entryPoints?: Record<string, string>; outdir?: string }): Promise<BuildResult<{ metafile: true }>>;
