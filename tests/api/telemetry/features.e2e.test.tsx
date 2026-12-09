import { describe, expect, it, vi } from 'vitest';
import type { UploaderPlugin } from '@/abstract/managers/plugin';
import type { PlainText } from '@/index';
import { IMAGE } from '~/tests/fixtures/files';
import { recordEvents } from '~/tests/utils/event-recorder';
import { renderSolution, within } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { bodiesOf, bodiesWithAction, clearSent, sent, type TelemetryBody, waitForType } from './sink';

/**
 * Feature adoption: which features an uploader has on, reported in `metadata` of
 * `init-solution`/`change-config`, and how much they were used, reported with the upload's end.
 */

const WAIT = { timeout: 20_000, interval: 50 };

/** The latest config-carrying body that matches, once one does: plugins and properties land after the first. */
const waitForFeatures = (matches: (metadata: Record<string, unknown>) => boolean) =>
  vi.waitFor(() => {
    const body = [...bodiesOf('init-solution'), ...bodiesOf('change-config')]
      .map((b) => b.payload.metadata ?? {})
      .findLast(matches);
    if (!body) throw new Error('No matching init-solution/change-config yet');
    return body;
  }, WAIT);

/** The metadata of the upload's end, once it is sent. */
const uploadEndMetadata = async () => {
  const body: TelemetryBody = await waitForType('common-upload-success');
  return body.payload.metadata ?? {};
};

describe('telemetry: features on', () => {
  it('reports how the uploader was delivered, the built-in plugins it enabled and the options it changed', async () => {
    await renderSolution('regular', { qualityInsights: true, sourceList: 'local, url, camera', multiple: false });

    const metadata = await waitForFeatures((m) => Array.isArray(m.active_features));

    // Run from source here; a build reports `npm` or `web/<file>`.
    expect(metadata.distribution).toBe('source');
    expect(metadata.active_features).toEqual(['cloud-image-editor', 'local', 'camera', 'url-source']);
    expect(metadata.custom_plugins).toBe(0);
    // Only what the page changed from the defaults (`renderSolution` turns on `testMode`), with its value.
    expect(metadata.features).toEqual({
      pubkey: 'demopublickey',
      source_list: 'local, url, camera',
      multiple: false,
      test_mode: true,
    });
  });

  it('counts plugins of the integrator own without naming them', async () => {
    const plugin: UploaderPlugin = { id: 'my-secret-plugin', setup: () => {} };
    await renderSolution('regular', { qualityInsights: true, plugins: [plugin] });

    const metadata = await waitForFeatures((m) => m.custom_plugins === 1);

    expect(metadata.active_features).not.toContain('my-secret-plugin');
    // Anywhere: the top-level config snapshot sends `plugins` redacted too.
    expect(JSON.stringify(sent())).not.toContain('my-secret-plugin');
  });

  it('reports a credential and the integrator own data only as set, and other options with their value', async () => {
    await renderSolution('regular', {
      qualityInsights: true,
      imageShrink: '800x600',
      secureSignature: 'secret-signature',
      metadata: { userId: 'secret-user' },
    });

    const metadata = await waitForFeatures((m) => (m.features as Record<string, unknown>)?.metadata === true);

    expect(metadata.features).toMatchObject({ image_shrink: '800x600', secure_signature: true, metadata: true });
    expect(metadata.active_features).toContain('image-shrink');
    // Anywhere: the top-level config snapshot redacts the signature and the metadata too.
    expect(JSON.stringify(sent())).not.toMatch(/secret-user|secret-signature/);
  });
});

describe('telemetry: features used', () => {
  it('counts an image shrunk, with the bytes it saved, on the upload end', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true, imageShrink: '100x100' });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(IMAGE.SQUARE);
    api.uploadAll();
    await recorder.waitFor('common-upload-success');

    const usage = (await uploadEndMetadata()).usage as Record<string, Record<string, number>>;
    expect(usage['image-shrink']?.shrunk).toBe(1);
    expect(usage['image-shrink']?.bytes_saved).toBeGreaterThan(0);
  });

  it('counts an image left as is because it is already small enough', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true, imageShrink: '800x600' });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(IMAGE.PIXEL);
    api.uploadAll();
    await recorder.waitFor('common-upload-success');

    const usage = (await uploadEndMetadata()).usage as Record<string, Record<string, number>>;
    expect(usage['image-shrink']).toEqual({ skipped: 1 });
  });

  it('reports no usage when nothing was used', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(IMAGE.PIXEL);
    api.uploadAll();
    await recorder.waitFor('common-upload-success');

    expect((await uploadEndMetadata()).usage).toEqual({});
  });
});

describe('telemetry: file actions', () => {
  const openList = async (plugins: UploaderPlugin[] = []) => {
    const rendered = await renderSolution('regular', { qualityInsights: true, plugins });
    const recorder = recordEvents(rendered.provider);
    rendered.api.addFileFromObject(IMAGE.PIXEL);
    rendered.api.setCurrentActivity('upload-list');
    rendered.api.setModalState(true);
    await recorder.waitFor('common-upload-success');
    await waitForType('init-solution');
    clearSent();
    return rendered;
  };

  it('reports the editor file action by its name and plugin', async () => {
    const { root } = await openList();

    const edit = within(root).getByTestId('uc-file-item').getByRole('button', { name: /edit/i });
    await edit.click();

    await vi.waitFor(() => expect(bodiesWithAction('edit-file')).toHaveLength(1), WAIT);
    expect(bodiesWithAction('edit-file')[0].payload.metadata).toMatchObject({
      event: 'edit-file',
      plugin_id: 'cloud-image-editor',
      node: 'UC-FILE-ITEM',
    });
  });

  it('reports a file action of the integrator own without its id or its plugin', async () => {
    const onClick = vi.fn();
    const plugin: UploaderPlugin = {
      id: 'my-secret-plugin',
      setup: ({ pluginApi }) => {
        pluginApi.registry.registerFileAction({
          id: 'my-secret-action',
          icon: 'default',
          label: 'Secret action' as PlainText,
          shouldRender: () => true,
          onClick,
        });
      },
    };
    const { root } = await openList([plugin]);

    const selector = '[data-plugin-action-id="my-secret-action"]';
    await vi.waitFor(() => expect(root.querySelector(selector)).toBeTruthy(), WAIT);
    root.querySelector<HTMLButtonElement>(selector)?.click();

    await vi.waitFor(() => expect(bodiesWithAction('plugin-file-action')).toHaveLength(1), WAIT);
    expect(onClick).toHaveBeenCalledOnce();
    expect(bodiesWithAction('plugin-file-action')[0].payload.metadata).toEqual({
      event: 'plugin-file-action',
      node: 'UC-FILE-ITEM',
    });
    expect(JSON.stringify(sent())).not.toContain('my-secret');
  });
});
