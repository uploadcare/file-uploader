import { describe, expect, it } from 'vitest';
import { IMAGE } from '~/tests/fixtures/files';
import { emulatorSession } from '~/tests/utils/emulator.browser';
import { recordEvents } from '~/tests/utils/event-recorder';
import { renderSolution } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { waitForType } from './sink';

/**
 * Structured errors: an error-event says where it happened (`stage`) and what it is
 * (`error_class`, the Upload API's `code` and `status`, `retryable`), beside the `text` and `error` dashboards read.
 */

/** Uploads one file into a failing Upload API and returns the error-event it reports. */
const failUpload = async (configProps: Parameters<typeof renderSolution>[1] = {}) => {
  const { api, provider } = await renderSolution('regular', { qualityInsights: true, ...configProps });
  const recorder = recordEvents(provider);
  await waitForType('init-solution');

  api.addFileFromObject(IMAGE.PIXEL);
  api.uploadAll();
  await recorder.waitFor('common-upload-failed');

  return (await waitForType('error-event')).payload.metadata ?? {};
};

describe('telemetry: structured errors', () => {
  it('reports an Upload API error by its stage, class, code and status', async () => {
    emulatorSession().on('POST /base/', () =>
      // The Upload API's error body; upload-client reads it from a 200 (as `upload-errors.e2e.test.tsx` does).
      Response.json({
        error: { status_code: 400, content: 'Expired signature.', error_code: 'SignatureExpirationError' },
      }),
    );

    const metadata = await failUpload();

    expect(metadata).toMatchObject({
      event: 'error',
      text: 'Error in file upload. Failed to upload file',
      stage: 'upload',
      error_class: 'UploadError',
      code: 'SignatureExpirationError',
      status: 400,
      retryable: false,
      error: 'Expired signature.',
    });
  });

  it('reports a network failure as retryable', async () => {
    emulatorSession().on('POST /base/', () => Response.error());

    const metadata = await failUpload({ retryNetworkErrorMaxTimes: 0 });

    expect(metadata).toMatchObject({ stage: 'upload', error_class: 'NetworkError', retryable: true });
    expect(metadata.code).toBeUndefined();
  });

  it('reports a throwing file validator under the validation stage', async () => {
    const { api } = await renderSolution('regular', {
      qualityInsights: true,
      fileValidators: [
        () => {
          throw new Error('validator exploded at https://example.com/private/file.jpg');
        },
      ],
    });

    api.addFileFromObject(IMAGE.PIXEL);
    const metadata = (await waitForType('error-event')).payload.metadata ?? {};

    expect(metadata).toMatchObject({
      stage: 'validation',
      error_class: 'Error',
      retryable: false,
      // The URL is replaced: it can name the file and the project's host.
      error: 'validator exploded at <url>',
    });
  });
});
