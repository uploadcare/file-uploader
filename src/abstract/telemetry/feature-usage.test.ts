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

  it('reports no option left at its default', () => {
    expect(describeFeatures(getterOf(), null).features).toEqual({});
  });

  it('reports each option the integrator changed with its value', () => {
    const { features } = describeFeatures(
      getterOf({
        multiple: false,
        maxLocalFileSizeBytes: 5_000_000,
        filesViewMode: 'grid',
        imageShrink: '800x600 80%',
        cdnCname: 'https://cdn.example.com',
        cameraModes: 'photo',
        cloudImageEditorMaskHref: null,
        pubkey: 'pk',
      }),
      null,
    );

    expect(features).toEqual({
      multiple: false,
      maxLocalFileSizeBytes: 5_000_000,
      filesViewMode: 'grid',
      imageShrink: '800x600 80%',
      cdnCname: 'https://cdn.example.com',
      cameraModes: 'photo',
      pubkey: 'pk',
    });
  });

  it('reports a credential, the integrator or end user data, a camera constraint only as set', () => {
    const { features } = describeFeatures(
      getterOf({
        authToken: 'secret-token',
        secureSignature: 'secret-signature',
        remoteTabSessionKey: 'secret-session',
        metadata: { userId: 'secret-user' },
        cameraConstraints: { video: { deviceId: 'secret-device' } },
      }),
      null,
    );

    expect(features).toEqual({
      authToken: true,
      secureSignature: true,
      remoteTabSessionKey: true,
      metadata: true,
      cameraConstraints: true,
    });
    expect(JSON.stringify(features)).not.toContain('secret');
  });

  it('reports an object, a list or a callback only as set', () => {
    const { features } = describeFeatures(
      getterOf({
        localeDefinitionOverride: { en: { 'upload-files': 'Send them' } },
        fileValidators: [() => undefined],
        iconHrefResolver: () => 'icon',
        metadata: () => ({ userId: 'secret-user' }),
      }),
      null,
    );

    expect(features).toEqual({
      localeDefinitionOverride: true,
      fileValidators: true,
      iconHrefResolver: true,
      metadata: true,
    });
    expect(JSON.stringify(features)).not.toMatch(/Send them|secret/);
  });

  it('does not report a list set empty where the default is empty', () => {
    expect(describeFeatures(getterOf({ fileValidators: [], collectionValidators: [] }), null).features).toEqual({});
  });

  it('does not report the CDN host the config derives from the pubkey, only a custom one', () => {
    const derived = describeFeatures(getterOf({ pubkey: 'pk', cdnCname: 'https://1s4oyld5dc.ucarecd.net' }), null);
    const custom = describeFeatures(getterOf({ pubkey: 'pk', cdnCname: 'https://cdn.secret-company.com' }), null);

    expect(derived.features).toEqual({ pubkey: 'pk' });
    expect(custom.features).toEqual({ pubkey: 'pk', cdnCname: 'https://cdn.secret-company.com' });
  });

  it('does not report camera modes the config derived from enableVideoRecording or defaultCameraMode', () => {
    const fromVideoFlag = describeFeatures(getterOf({ enableVideoRecording: false, cameraModes: 'photo' }), null);
    const fromDefaultMode = describeFeatures(
      getterOf({ defaultCameraMode: 'video', cameraModes: 'video, photo' }),
      null,
    );
    const set = describeFeatures(getterOf({ cameraModes: 'photo' }), null);

    expect(fromVideoFlag.features).toEqual({ enableVideoRecording: false });
    expect(fromDefaultMode.features).toEqual({ defaultCameraMode: 'video' });
    expect(set.features).toEqual({ cameraModes: 'photo' });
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
