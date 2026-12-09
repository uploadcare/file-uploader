import { describe, expect, it, vi } from 'vitest';
import { IMAGE } from '~/tests/fixtures/files';
import { emulatorSession } from '~/tests/utils/emulator.browser';
import { recordEvents } from '~/tests/utils/event-recorder';
import { renderSolution } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { bodiesOf, types, waitForType } from './sink';

/**
 * Upload timings: the upload's end (`common-upload-success`/`-failed`) carries a `batch` summary of the files that
 * settled since the last one, and the first success the uploader's one-off `timings`. Keys arrive snake_cased.
 */

type Batch = {
  files: number;
  failed: number;
  bytes: number;
  duration_ms: number;
  p50_ms: number;
  max_ms: number;
  by_source: Record<string, number>;
};

const fileOf = (name: string) => new File([IMAGE.PIXEL], name, { type: IMAGE.PIXEL.type });

/** The metadata of the `index`-th upload end of `type` sent, once it is. */
const uploadEnd = (type: 'common-upload-success' | 'common-upload-failed', index = 0) =>
  vi.waitFor(
    () => {
      const body = bodiesOf(type)[index];
      if (!body) throw new Error(`No telemetry "${type}" #${index + 1}. Sent: ${types().join(', ')}`);
      return body.payload.metadata ?? {};
    },
    { timeout: 20_000, interval: 50 },
  );

/** Times hold together: each file took at most as long as the batch, the median at most the slowest. */
const expectConsistentTimes = (batch: Batch) => {
  expect(batch.p50_ms).toBeGreaterThanOrEqual(0);
  expect(batch.p50_ms).toBeLessThanOrEqual(batch.max_ms);
  expect(batch.max_ms).toBeLessThanOrEqual(batch.duration_ms);
};

describe('telemetry: upload timings', () => {
  it('summarizes the uploaded files on the upload end: how many, their bytes, times and sources', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(fileOf('a.jpg'));
    api.addFileFromObject(fileOf('b.jpg'));
    api.addFileFromObject(fileOf('c.jpg'), { source: 'local' });
    api.uploadAll();
    await recorder.waitFor('common-upload-success');

    const metadata = await uploadEnd('common-upload-success');
    const batch = metadata.batch as Batch;
    const stored = api.getOutputCollectionState().allEntries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    expect(batch).toMatchObject({ files: 3, failed: 0, bytes: stored, by_source: { 'js-api': 2, local: 1 } });
    expect(stored).toBeGreaterThan(0);
    expectConsistentTimes(batch);
  });

  it('reports the time to the first file and to the first upload once, on the first success', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(fileOf('a.jpg'));
    api.uploadAll();
    await recorder.waitFor('common-upload-success');
    const first = await uploadEnd('common-upload-success');

    recorder.clear();
    api.addFileFromObject(fileOf('b.jpg'));
    api.uploadAll();
    await recorder.waitFor('common-upload-success');
    const second = await uploadEnd('common-upload-success', 1);

    const timings = first.timings as { first_file_ms: number; first_upload_ms: number };
    expect(timings.first_file_ms).toBeGreaterThanOrEqual(0);
    expect(timings.first_upload_ms).toBeGreaterThanOrEqual(0);
    expect(second.timings).toBeUndefined();
    // The second upload end reports only the file uploaded since the first.
    expect(second.batch).toMatchObject({ files: 1, failed: 0, by_source: { 'js-api': 1 } });
  });

  it('counts the failed files on a failed upload end, and sends no timings before a success', async () => {
    emulatorSession().on(
      'POST /base/',
      () =>
        // The Upload API's error body; upload-client reads it from a 200 (as `upload-errors.e2e.test.tsx` does).
        Response.json({
          error: { status_code: 400, content: 'Expired signature.', error_code: 'SignatureExpirationError' },
        }),
      { times: 1 },
    );
    const { api, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(fileOf('a.jpg'));
    api.addFileFromObject(fileOf('b.jpg'));
    api.uploadAll();
    await recorder.waitFor('common-upload-failed');

    const metadata = await uploadEnd('common-upload-failed');
    const batch = metadata.batch as Batch;
    expect(batch).toMatchObject({ files: 1, failed: 1, by_source: { 'js-api': 2 } });
    expect(batch.bytes).toBeGreaterThan(0);
    expectConsistentTimes(batch);
    expect(metadata.timings).toBeUndefined();
  });

  it('reports a source of the integrator own as other, never by its name', async () => {
    const { api, provider } = await renderSolution('regular', { qualityInsights: true });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    api.addFileFromObject(fileOf('a.jpg'), { source: 'acme-internal-dam' });
    api.uploadAll();
    await recorder.waitFor('common-upload-success');

    const metadata = await uploadEnd('common-upload-success');
    expect(metadata.batch).toMatchObject({ by_source: { other: 1 } });
    expect(JSON.stringify(bodiesOf('common-upload-success'))).not.toContain('acme-internal-dam');
  });
});
