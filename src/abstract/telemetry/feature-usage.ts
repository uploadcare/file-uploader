import type { ConfigType } from '../../types/index';
import type { ConfigGetter, LazyPluginEntry } from '../managers/plugin/LazyPluginLoader';
import { DISTRIBUTION } from './distribution';

/** Plugins of ours an integrator adds through `plugins` (the others there are their own). */
const FIRST_PARTY_PLUGINS: ReadonlySet<string> = new Set(['unsplash']);

/** Whether a configured plugin is one of ours, whose id can be reported; an integrator's id is theirs. */
export const isFirstPartyPlugin = (id: string): boolean => FIRST_PARTY_PLUGINS.has(id);

/** Options reported as they are: flags and enums, never free text. */
const REPORTED_AS_IS = [
  'multiple',
  'confirmUpload',
  'removeCopyright',
  'useCloudImageEditor',
  'cameraModes',
] as const satisfies readonly (keyof ConfigType)[];

/** Options reported only as set or not: their values are the integrator's own (secrets, metadata, callbacks). */
const REPORTED_AS_SET = [
  'imageShrink',
  'secureSignature',
  'secureUploadsSignatureResolver',
  'metadata',
  'fileValidators',
  'collectionValidators',
] as const satisfies readonly (keyof ConfigType)[];

const isSet = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : Boolean(value));

/**
 * Which features an uploader has on, for `init-solution` and `change-config`: how it was delivered, the built-in
 * plugins it enabled (by id), how many plugins of the integrator's own it runs (never their ids), and the reported
 * options. Reads config only, so it says the same before the plugins have loaded as after.
 */
export const describeFeatures = (get: ConfigGetter, lazyPlugins: readonly LazyPluginEntry[] | null) => {
  const plugins = get('plugins');
  const features: Record<string, boolean | string> = {};
  for (const key of REPORTED_AS_IS) features[key] = get(key);
  for (const key of REPORTED_AS_SET) features[key] = isSet(get(key));
  return {
    distribution: DISTRIBUTION,
    activeFeatures: [
      ...(lazyPlugins ?? []).flatMap((entry) => (entry.id && entry.isEnabled(get) ? [entry.id] : [])),
      ...plugins.filter((plugin) => isFirstPartyPlugin(plugin.id)).map((plugin) => plugin.id),
    ],
    customPlugins: plugins.filter((plugin) => !isFirstPartyPlugin(plugin.id)).length,
    features,
  };
};

/**
 * How often features were used since the last report, per feature: an image shrunk, skipped, failed, the bytes it
 * saved. Reported with the next upload's end (`common-upload-success`/`-failed`) and then reset.
 */
export class FeatureUsage {
  #counts: Record<string, Record<string, number>> = {};

  public count(feature: string, key: string, by = 1): void {
    const counts = this.#counts[feature] ?? {};
    counts[key] = (counts[key] ?? 0) + by;
    this.#counts[feature] = counts;
  }

  /** What was counted since the last call, then starts over. */
  public drain(): Record<string, Record<string, number>> {
    const counts = this.#counts;
    this.#counts = {};
    return counts;
  }
}

/**
 * How a built-in plugin reports usage without a public API for it: `buildPluginApi` binds each plugin's api to its
 * feature's counter, and the plugin counts through its own api. Plugins of the integrator's own never call this.
 */
const pluginCounters = new WeakMap<object, (key: string, by: number) => void>();

export const bindPluginUsage = (pluginApi: object, count: (key: string, by: number) => void): void => {
  pluginCounters.set(pluginApi, count);
};

export const countPluginUse = (pluginApi: object, key: string, by = 1): void => {
  pluginCounters.get(pluginApi)?.(key, by);
};
