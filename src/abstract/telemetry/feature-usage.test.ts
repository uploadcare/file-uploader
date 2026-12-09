import { describe, expect, it, vi } from 'vitest';
import type { ConfigType } from '../../types/index';
import { initialConfig } from '../config/initialConfig';
import type { ConfigGetter, LazyPluginEntry } from '../managers/plugin/LazyPluginLoader';
import type { UploaderPlugin } from '../managers/plugin/PluginTypes';
import { bindPluginUsage, countPluginUse, describeFeatures, FeatureUsage } from './feature-usage';

const getterOf =
  (overrides: Partial<ConfigType> = {}): ConfigGetter =>
  (key) =>
    ({ ...initialConfig, ...overrides })[key];

const entry = (id: string | undefined, enabled: boolean): LazyPluginEntry => ({
  id,
  configDeps: [],
  isEnabled: () => enabled,
  load: () => undefined,
});

const plugin = (id: string): UploaderPlugin => ({ id, setup: () => {} });

describe('describeFeatures', () => {
  it('reports the source distribution when run unbuilt', () => {
    expect(describeFeatures(getterOf(), null).distribution).toBe('source');
  });

  it('reports the enabled built-in plugins by id, skipping disabled ones and entries without an id', () => {
    const { activeFeatures } = describeFeatures(getterOf(), [
      entry('local', true),
      entry('camera', false),
      entry(undefined, true),
      entry('url-source', true),
    ]);

    expect(activeFeatures).toEqual(['local', 'url-source']);
  });

  it('reports our own plugins added through `plugins` by id, and only counts the integrator ones', () => {
    const { activeFeatures, customPlugins } = describeFeatures(
      getterOf({ plugins: [plugin('unsplash'), plugin('my-secret-plugin'), plugin('another')] }),
      [],
    );

    expect(activeFeatures).toEqual(['unsplash']);
    expect(customPlugins).toBe(2);
  });

  it('reports flags and enums as they are, and the integrator-valued options only as set', () => {
    const { features } = describeFeatures(
      getterOf({
        multiple: false,
        cameraModes: 'photo',
        imageShrink: '800x600 80%',
        secureSignature: 'secret-signature',
        metadata: { userId: 'secret-user' },
        fileValidators: [() => undefined],
        collectionValidators: [],
      }),
      null,
    );

    expect(features).toEqual({
      multiple: false,
      confirmUpload: false,
      removeCopyright: false,
      useCloudImageEditor: true,
      cameraModes: 'photo',
      imageShrink: true,
      secureSignature: true,
      secureUploadsSignatureResolver: false,
      metadata: true,
      fileValidators: true,
      collectionValidators: false,
    });
    expect(JSON.stringify(features)).not.toMatch(/secret|800x600/);
  });
});

describe('FeatureUsage', () => {
  it('sums counts per feature and key, then starts over once drained', () => {
    const usage = new FeatureUsage();
    usage.count('image-shrink', 'shrunk');
    usage.count('image-shrink', 'shrunk');
    usage.count('image-shrink', 'bytesSaved', 1000);
    usage.count('other', 'used');

    expect(usage.drain()).toEqual({ 'image-shrink': { shrunk: 2, bytesSaved: 1000 }, other: { used: 1 } });
    expect(usage.drain()).toEqual({});
  });
});

describe('plugin usage channel', () => {
  it('counts through the counter bound to a plugin api', () => {
    const pluginApi = {};
    const count = vi.fn();
    bindPluginUsage(pluginApi, count);

    countPluginUse(pluginApi, 'shrunk');
    countPluginUse(pluginApi, 'bytesSaved', 512);

    expect(count.mock.calls).toEqual([
      ['shrunk', 1],
      ['bytesSaved', 512],
    ]);
  });

  it('does nothing for an api nothing was bound to', () => {
    expect(() => countPluginUse({}, 'shrunk')).not.toThrow();
  });
});
