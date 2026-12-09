/** Set per build by `scripts/build.ts`; absent when the source runs as is (dev server, tests). */
declare const __UC_DISTRIBUTION__: string | undefined;

/**
 * How this copy was delivered: `npm` for the package's `dist/`, `web/<file>` for a CDN bundle, `source` unbuilt.
 * npm download counts miss the CDN bundles, so telemetry reports this.
 */
export const DISTRIBUTION: string = typeof __UC_DISTRIBUTION__ === 'string' ? __UC_DISTRIBUTION__ : 'source';
