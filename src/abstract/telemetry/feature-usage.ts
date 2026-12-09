import { isPrefixedCdnBase } from '@uploadcare/cname-prefix/async';
import type { ConfigType } from '../../types/index';
import { SECRET_KEYS } from '../../utils/redactSecrets';
import { initialConfig } from '../config/initialConfig';
import type { ConfigGetter, LazyPluginEntry } from '../managers/plugin/LazyPluginLoader';
import { DISTRIBUTION } from './distribution';

/** Plugins of ours an integrator adds through `plugins` (the others there are their own). */
const FIRST_PARTY_PLUGINS: ReadonlySet<string> = new Set(['unsplash']);

/** Whether a configured plugin is one of ours, whose id can be reported; an integrator's id is theirs. */
export const isFirstPartyPlugin = (id: string): boolean => FIRST_PARTY_PLUGINS.has(id);

const isEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/**
 * Options reported only as set, whatever their value: credentials (the end user's remote-tab session key among them),
 * the integrator's own key/values, and camera constraints, which can name the user's devices.
 */
const SET_ONLY: ReadonlySet<keyof ConfigType> = new Set<keyof ConfigType>([
  ...SECRET_KEYS,
  'remoteTabSessionKey',
  'metadata',
  'cameraConstraints',
]);

/**
 * Whether the config derived `key`'s value itself rather than taking the integrator's: `<uc-config>` rewrites
 * `cdnCname` to the pubkey's own CDN host, and `cameraModes` from `enableVideoRecording`/`defaultCameraMode` (which
 * are reported themselves when set).
 */
const isDerived = (key: keyof ConfigType, get: ConfigGetter): boolean =>
  key === 'cdnCname'
    ? isPrefixedCdnBase(get('cdnCname'), get('cdnCnamePrefixed'))
    : key === 'cameraModes' && (get('enableVideoRecording') !== null || get('defaultCameraMode') !== null);

/**
 * Which features an uploader has on, for `init-solution` and `change-config`: how it was delivered, the built-in
 * plugins it enabled (by id), how many plugins of the integrator's own it runs (never their ids), and `features`: every
 * option the integrator changed from its default, with its value. A value that is not a string, number, flag or null
 * (an object, a list, a callback) goes out as `true`, as does every {@link SET_ONLY} option. Reads config only, so it
 * says the same before the plugins have loaded as after.
 */
export const describeFeatures = (get: ConfigGetter, lazyPlugins: readonly LazyPluginEntry[] | null) => {
  const plugins = get('plugins');
  const features: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(initialConfig) as (keyof ConfigType)[]) {
    const value = get(key);
    const fallback = initialConfig[key];
    if (Object.is(value, fallback) || (isEmptyArray(value) && isEmptyArray(fallback)) || isDerived(key, get)) continue;
    features[key] =
      SET_ONLY.has(key) || (typeof value === 'object' && value !== null) || typeof value === 'function' ? true : value;
  }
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
