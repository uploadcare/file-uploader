import { EDITOR_IMAGE_UUID } from '@uploadcare/api-emulator';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settingOf } from '~/tests/utils/camera-settings';
import { hasCtx } from '~/tests/utils/registry';
import { getCtxName } from '~/tests/utils/test-renderer';
import '~/types/jsx';
import { clickSource, inCtx, renderSolution, waitForBlocks, within } from '~/tests/utils/render-solution';
import { actionEvents, bodiesWithAction, clearSent, waitForType } from './sink';

describe('telemetry: cloud image editor', () => {
  /** The standalone editor is not one of `renderSolution`'s solutions, so it is rendered by hand. */
  beforeEach(async () => {
    const ctxName = getCtxName();
    page.render(
      <>
        <uc-cloud-image-editor uuid={EDITOR_IMAGE_UUID} ctx-name={ctxName}></uc-cloud-image-editor>
        <uc-config cdn-cname="https://ucarecdn.com/" ctx-name={ctxName} pubkey="demopublickey" testMode></uc-config>
      </>,
    );
    await waitForBlocks(inCtx('uc-cloud-image-editor', ctxName), inCtx('uc-config', ctxName));
  });

  it('reports the editor as its own solution', async () => {
    const init = await waitForType('init-solution');

    expect(init.component).toBe('uc-cloud-image-editor');
  });

  it('reports an action-event when a toolbar tab is clicked', async () => {
    await waitForType('init-solution');
    clearSent();

    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    const action = await waitForType('action-event');

    expect(action.payload.metadata).toMatchObject({ tab_id: 'tuning', event: 'editor-tab-switch' });
  });

  it('reports an action-event when a tuning operation is picked', async () => {
    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    await waitForType('action-event');
    clearSent();

    await userEvent.click(page.getByRole('option', { name: /Brightness/i }));
    const action = await waitForType('action-event');

    // The operation just picked, at its current value — not the tooltip the slider shows a render later.
    expect(action.payload.metadata).toMatchObject({
      tab_id: 'tuning',
      operation: { filter: 'brightness', value: 0 },
    });
  });

  it('reports a negative tuning value when the slider is applied', async () => {
    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    await waitForType('action-event');
    clearSent();
    await userEvent.click(page.getByRole('option', { name: /Brightness/i }));
    await waitForType('action-event');
    const range = page.getByRole('slider', { name: /brightness/i }).element() as HTMLInputElement;
    range.value = '-20';
    range.dispatchEvent(new Event('input', { bubbles: true }));
    range.dispatchEvent(new Event('change', { bubbles: true }));
    clearSent();

    await userEvent.click(page.getByText(/^Apply$/));
    const action = await waitForType('action-event');

    expect(action.payload.metadata).toMatchObject({
      action: 'apply-slider',
      operation: { filter: 'brightness', value: -20 },
    });
  });

  it('reports the filter just picked, at its starting value', async () => {
    await userEvent.click(page.getByRole('tab', { name: /filters/i }));
    await waitForType('action-event');
    clearSent();

    await userEvent.click(page.getByRole('option', { name: /^Apply adaris filter$/i }));
    const action = await waitForType('action-event');

    expect(action.payload.metadata).toMatchObject({ operation: { filter: 'adaris', value: 100 } });
  });

  it.each(['apply', 'cancel'])('reports an action-event when %s is clicked', async (action) => {
    await waitForType('init-solution');
    clearSent();

    await userEvent.click(page.getByRole('button', { name: new RegExp(`^${action}$`, 'i') }));
    const sent = await waitForType('action-event');

    expect(sent.payload.metadata).toMatchObject({
      action,
      event: `editor-${action}`,
      node: 'UC-BTN-UI',
      tab_id: 'crop',
    });
  });

  /** Waits for the action events this test is after, so a list asserted next is complete. */
  const waitForActions = (count: number) =>
    vi.waitFor(
      () => {
        if (actionEvents().length < count) throw new Error(`Only ${actionEvents().join(', ')}`);
      },
      { timeout: 20_000, interval: 50 },
    );

  it('names a tuning edit by what it does: tab, operation, slider apply', async () => {
    await waitForType('init-solution');
    clearSent();

    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    await waitForActions(1);
    await userEvent.click(page.getByRole('option', { name: /Brightness/i }));
    await waitForActions(2);
    await userEvent.click(page.getByText(/^Apply$/));
    await waitForActions(3);

    expect(actionEvents()).toEqual(['editor-tab-switch', 'editor-operation-select', 'editor-apply-slider']);
  });

  it('names a filter pick', async () => {
    await waitForType('init-solution');
    clearSent();

    await userEvent.click(page.getByRole('tab', { name: /filters/i }));
    await waitForActions(1);
    await userEvent.click(page.getByRole('option', { name: /^Apply adaris filter$/i }));
    await waitForActions(2);

    expect(actionEvents()).toEqual(['editor-tab-switch', 'editor-filter-select']);
  });

  it('reports the slider cancelled', async () => {
    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    await userEvent.click(page.getByRole('option', { name: /Brightness/i }));
    await waitForActions(2);
    clearSent();

    await userEvent.click(page.getByText(/^Cancel$/));
    await waitForActions(1);

    expect(bodiesWithAction('editor-cancel-slider')[0]?.payload.metadata).toMatchObject({
      action: 'cancel-slider',
      tab_id: 'tuning',
    });
  });

  it('reports a rotation with the angle before and after', async () => {
    await waitForType('init-solution');
    clearSent();

    // Rotate is the first crop button.
    await userEvent.click(page.getByTestId('uc-editor-crop-button-control').nth(0));
    await waitForActions(1);

    expect(bodiesWithAction('editor-transform')[0]?.payload.metadata).toMatchObject({
      operation: 'rotate',
      prev: 0,
      next: 90,
      tab_id: 'crop',
    });
  });
});

describe('telemetry: cloud image editor moved to a ctx that does not exist yet', () => {
  it('holds an action back until the new ctx is up, then reports it there', async () => {
    const ctxName = getCtxName();
    page.render(
      <div>
        <uc-cloud-image-editor uuid={EDITOR_IMAGE_UUID} ctx-name={ctxName}></uc-cloud-image-editor>
        <uc-config cdn-cname="https://ucarecdn.com/" ctx-name={ctxName} pubkey="demopublickey" testMode></uc-config>
      </div>,
    );
    const editor = inCtx('uc-cloud-image-editor', ctxName);
    const config = inCtx('uc-config', ctxName);
    await waitForBlocks(editor, config);
    await waitForType('init-solution');
    await userEvent.click(page.getByRole('tab', { name: /tuning/i }));
    await waitForType('action-event');

    // Both leave, and the ctx is torn down with its telemetry manager.
    const parent = editor.parentElement as HTMLElement;
    editor.remove();
    config.remove();
    await expect.poll(() => hasCtx(ctxName)).toBe(false);
    clearSent();

    // The editor comes back first: its ctx, and so a telemetry manager, only exists again once the config does.
    parent.append(editor);
    await userEvent.click(page.getByRole('tab', { name: /crop/i }));
    parent.append(config);

    const action = await waitForType('action-event');
    expect(action.payload.metadata).toMatchObject({ tab_id: 'crop', event: 'editor-tab-switch' });
  });
});

describe('telemetry: sources', () => {
  const WAIT = { timeout: 20_000, interval: 50 };

  it('reports an action-event carrying the source id when a source is picked', async () => {
    // `qualityInsights` back on: the shared helper disables telemetry, which is the thing under test here.
    const { root } = await renderSolution('regular', { qualityInsights: true });
    await waitForType('init-solution');
    clearSent();

    await clickSource(root, 'Dropbox');
    const action = await waitForType('action-event');

    expect(action.payload.metadata).toMatchObject({ event: 'select-source', source_id: 'dropbox' });
    // No longer copied to the payload root: dashboards read only `metadata`.
    expect(action.payload.source_id).toBeUndefined();
  });

  it('reports the files picked in an external source, without what they are', async () => {
    // `.invalid` never resolves, so the picker iframe posts nothing of its own over the message below.
    const { root } = await renderSolution('regular', {
      qualityInsights: true,
      socialBaseUrl: 'https://social.invalid',
    });
    await clickSource(root, 'Dropbox');
    const externalSource = within(root).getByTestId('uc-external-source');
    await expect.element(externalSource).toBeVisible();
    const file = (name: string) => ({ obj_type: 'selected_file', url: `https://example.com/${name}`, filename: name });
    window.dispatchEvent(
      new MessageEvent('message', {
        source: externalSource.element().querySelector('iframe')?.contentWindow,
        data: {
          type: 'selected-files-change',
          total: 2,
          selectedCount: 2,
          isReady: true,
          isMultipleMode: true,
          selectedFiles: [file('a.jpg'), file('b.jpg')],
        },
      }),
    );
    clearSent();
    await externalSource.getByRole('button', { name: 'Done', exact: true }).click();

    await vi.waitFor(() => expect(actionEvents()).toContain('select-external-files'), WAIT);
    const [body] = bodiesWithAction('select-external-files');
    expect(body?.payload.metadata).toMatchObject({ source_id: 'dropbox', files_count: 2 });
    expect(JSON.stringify(body)).not.toContain('example.com');
  });

  it('reports the camera action events in order', { timeout: 60_000 }, async () => {
    const { root } = await renderSolution('regular', { qualityInsights: true });
    await clickSource(root, 'Camera');
    const shot = within(root).getByRole('button', { name: 'Shot', exact: true });
    await expect.element(shot).toBeVisible();
    clearSent();

    await within(root).getByRole('button', { name: 'Video', exact: true }).click();
    await within(root).getByRole('button', { name: 'Photo', exact: true }).click();
    await shot.click();

    const accept = within(root).getByRole('button', { name: 'Accept', exact: true });
    await expect.element(accept).toBeVisible();
    await within(root).getByTestId('uc-camera-source').getByRole('button', { name: 'Retake', exact: true }).click();

    await shot.click();
    await expect.element(accept).toBeVisible();
    await accept.click();

    await vi.waitFor(() => expect(actionEvents()).toContain('accept-camera'), WAIT);
    // A photo shot sends `shot-camera` alone: `start-camera` marks a recording starting.
    expect(actionEvents()).toEqual([
      'camera-tab-switch',
      'camera-tab-switch',
      'shot-camera',
      'retake-camera',
      'shot-camera',
      'accept-camera',
    ]);
    expect(bodiesWithAction('camera-tab-switch')[0].payload.metadata).toMatchObject({
      tab_id: 'video',
      node: 'UC-CAMERA-SOURCE',
    });
  });

  it('reports a camera setting picked from the settings menu', async () => {
    const { root } = await renderSolution('regular', { qualityInsights: true, cameraResolution: 'auto, 720p' });
    await clickSource(root, 'Camera');
    const camera = within(root).getByTestId('uc-camera-source');
    await expect.element(camera.getByTestId('uc-camera-controls--shot'), { timeout: 20_000 }).toBeVisible();
    clearSent();

    await camera.getByRole('button', { name: 'Camera settings', exact: true }).click();
    await settingOf(camera, 'Resolution').pick('720P');

    await vi.waitFor(() => expect(actionEvents()).toContain('camera-setting-change'), WAIT);
    expect(bodiesWithAction('camera-setting-change')[0].payload.metadata).toMatchObject({
      setting: 'resolution',
      value: '720p',
      node: 'UC-CAMERA-SOURCE',
    });
  });

  it('reports a recording as one event to start it and one to stop it', { timeout: 60_000 }, async () => {
    const { root } = await renderSolution('regular', { qualityInsights: true });
    await clickSource(root, 'Camera');
    const camera = within(root).getByTestId('uc-camera-source');
    await camera.getByRole('button', { name: 'Video', exact: true }).click();
    const shutter = camera.getByTestId('uc-camera-controls--shot');
    await expect.element(shutter).toHaveAccessibleName('Record Video');
    clearSent();

    await shutter.click();
    await expect.element(shutter).toHaveAccessibleName('Stop recording');
    await shutter.click();

    await vi.waitFor(() => expect(actionEvents()).toContain('stop-camera'), WAIT);
    // Tab switches are batched with these and can land after `clearSent()`; the test above orders them.
    expect(actionEvents().filter((event) => event !== 'camera-tab-switch')).toEqual([
      'shot-camera',
      'start-camera',
      'stop-camera',
    ]);
  });

  it('reports the capture settings on a shot, never the custom constraints themselves', async () => {
    const { root } = await renderSolution('regular', {
      qualityInsights: true,
      cameraAspectRatio: '1:1',
      cameraResolution: '720p',
      cameraAudioQuality: 'high',
      cameraAudioMode: 'music',
      cameraConstraints: { video: { deviceId: 'secret-camera-id' } },
    });
    await clickSource(root, 'Camera');
    const shot = within(root).getByRole('button', { name: 'Shot', exact: true });
    await expect.element(shot).toBeVisible();
    clearSent();

    await shot.click();

    // A photo reports `shot-camera` only; `start-camera` marks a recording starting (see the test above).
    await vi.waitFor(() => expect(actionEvents()).toContain('shot-camera'), WAIT);
    {
      const [body] = bodiesWithAction('shot-camera');
      expect(body.payload.metadata).toMatchObject({
        aspect_ratio: '1:1',
        resolution: '720p',
        audio_quality: 'high',
        audio_mode: 'music',
        has_custom_constraints: true,
      });
      expect(JSON.stringify(body)).not.toContain('secret-camera-id');
    }
  });
});
