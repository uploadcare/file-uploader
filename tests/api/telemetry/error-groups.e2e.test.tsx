import { describe, expect, it, vi } from 'vitest';
import { IMAGE } from '~/tests/fixtures/files';
import { emulatorSession } from '~/tests/utils/emulator.browser';
import { recordEvents } from '~/tests/utils/event-recorder';
import { renderSolution } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { bodiesOf, sent, type TelemetryBody, types, waitForType } from './sink';

/**
 * Grouped errors: in an uploader, errors that are the same (where, class, code, message) go out as one error-event
 * with `count` and their files' `details` summed, not one request per file. A batch's errors wait for its end.
 * Keys arrive snake_cased.
 */

const WAIT = { timeout: 20_000, interval: 50 };

/** File names no other part of a body could contain by chance. */
const fileOf = (name: string) => new File([IMAGE.PIXEL], name, { type: IMAGE.PIXEL.type });
const FILE_NAMES = ['error-group-alpha.jpg', 'error-group-bravo.jpg', 'error-group-charlie.jpg'];

/**
 * The error-events sent, once everything queued has gone: a config change is sent after every event already queued,
 * so once it arrives, the list is complete.
 */
const errorEventsSettled = async (config: { removeCopyright: boolean }) => {
  const before = sent().length;
  config.removeCopyright = !config.removeCopyright;
  await vi.waitFor(() => {
    if (!sent().some((body, i) => i >= before && body.event_type === 'change-config')) {
      throw new Error(`No sentinel change-config yet. Sent: ${types().join(', ')}`);
    }
  }, WAIT);
  return bodiesOf('error-event').map((body) => body.payload.metadata ?? {});
};

const expectNoFileNames = (bodies: TelemetryBody[]) => {
  const json = JSON.stringify(bodies);
  for (const name of FILE_NAMES) expect(json).not.toContain(name);
};

describe('telemetry: grouped errors', () => {
  it('sends one error-event for files failing the same way, with how many and their details', async () => {
    emulatorSession().on('POST /base/', () =>
      // The Upload API's error body; upload-client reads it from a 200 (as `upload-errors.e2e.test.tsx` does).
      Response.json({
        error: { status_code: 400, content: 'Expired signature.', error_code: 'SignatureExpirationError' },
      }),
    );
    const { api, config, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    for (const name of FILE_NAMES) api.addFileFromObject(fileOf(name));
    api.uploadAll();
    await recorder.waitFor('common-upload-failed');

    const errors = await errorEventsSettled(config);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      event: 'error',
      stage: 'upload',
      operation: 'base',
      error_class: 'UploadError',
      code: 'SignatureExpirationError',
      count: 3,
      online: true,
      details: {
        mime_type: { 'image/jpeg': 3 },
        bytes: { min: IMAGE.PIXEL.size, max: IMAGE.PIXEL.size },
        source: { 'js-api': 3 },
        retry: { false: 3 },
      },
    });
    const details = errors[0]?.details as { elapsed_ms: { min: number; max: number } };
    expect(details.elapsed_ms.min).toBeLessThanOrEqual(details.elapsed_ms.max);
    expect(errors[0]?.uptime_ms).toBeGreaterThanOrEqual(0);
    expectNoFileNames(sent());
  });

  it('sends one error-event for files rejected by the same rule, by the rule, never its message', async () => {
    const { api, config } = await renderSolution('regular', {
      qualityInsights: true,
      maxLocalFileSizeBytes: 10,
    });
    await waitForType('init-solution');

    for (const name of FILE_NAMES) api.addFileFromObject(fileOf(name));
    await vi.waitFor(() => expect(bodiesOf('error-event')).not.toHaveLength(0), WAIT);

    const errors = await errorEventsSettled(config);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      stage: 'validation',
      operation: 'file-rejected',
      error_class: 'ValidationError',
      code: 'FILE_SIZE_EXCEEDED',
      error: '',
      count: 3,
      details: { mime_type: { 'image/jpeg': 3 } },
    });
    expectNoFileNames(sent());
  });

  it('reports a collection rejected by validation', async () => {
    const { api, config } = await renderSolution('regular', { qualityInsights: true, multiple: true, multipleMax: 1 });
    await waitForType('init-solution');

    api.addFileFromObject(fileOf(FILE_NAMES[0] as string));
    api.addFileFromObject(fileOf(FILE_NAMES[1] as string));
    await vi.waitFor(() => expect(bodiesOf('error-event')).not.toHaveLength(0), WAIT);

    const errors = await errorEventsSettled(config);
    expect(errors).toEqual([
      expect.objectContaining({ operation: 'collection-rejected', code: 'TOO_MANY_FILES', count: 1 }),
    ]);
  });
});
