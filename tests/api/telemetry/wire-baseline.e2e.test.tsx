import { describe, expect, it, vi } from 'vitest';
import { IMAGE } from '~/tests/fixtures/files';
import { recordEvents } from '~/tests/utils/event-recorder';
import { openModal, renderSolution, within } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { clearSent, sent, type TelemetryBody, types, waitForType } from './sink';

/**
 * The wire baseline every telemetry change is measured against: one typical session on the regular solution — open
 * the modal, add three files, upload, Done — and everything it sends to the telemetry endpoint.
 *
 * Pinned on purpose, including what it leaks: the snapshot shows today's bodies, the request count is the ceiling later
 * phases must stay under, and the leak list records which events carry end-user content. A phase that changes any of
 * them changes this test deliberately.
 */

/** File names no other part of a body could contain by chance, so finding one in a body means it was leaked. */
const FILE_NAMES = ['wire-baseline-alpha.jpg', 'wire-baseline-bravo.jpg', 'wire-baseline-charlie.jpg'];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Values that change from run to run, replaced so the snapshot pins only the shape and the stable values. */
const normalize = (bodies: TelemetryBody[]): unknown => {
  // Entry ids are random per run; numbered by first appearance, they still show which bodies name the same file.
  const entryIds = new Map<string, string>();
  return JSON.parse(
    JSON.stringify(bodies, (key, value: unknown) => {
      if (key === 'internal_id' && typeof value === 'string') {
        if (!entryIds.has(value)) entryIds.set(value, `<entry-${entryIds.size + 1}>`);
        return entryIds.get(value);
      }
      if (key === 'session_id' || key === 'app_version' || key === 'user_agent') return `<${key}>`;
      if (key === 'event_timestamp' || key === 'upload_progress_timestamp') return '<timestamp>';
      // Upload timings (`batch`, `timings`): their shape is pinned, their values are the run's own.
      if (key.endsWith('_ms') && typeof value === 'number') return '<ms>';
      if (key === 'location' && typeof value === 'string') return '<origin>';
      if (key === 'ctx_name' && typeof value === 'string') return '<ctx-name>';
      if (typeof value === 'string') return value.replace(UUID, '<uuid>').replace(location.origin, '<origin>');
      return value;
    }),
  );
};

/** What in a body is end-user content: a file name, a file uuid, or a CDN URL. */
const leaksIn = (body: TelemetryBody): string[] => {
  const json = JSON.stringify(body);
  const found: string[] = [];
  if (FILE_NAMES.some((name) => json.includes(name))) found.push('file-name');
  // The session id is a uuid of our own; anything else uuid-shaped is a file's.
  if ((json.match(UUID) ?? []).some((uuid) => uuid !== body.session_id)) found.push('uuid');
  // A URL with a uuid in its path is a file's CDN URL; a configured `cdnCname` alone is not.
  if (/https?:\/\/[^"\s]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(json)) {
    found.push('cdn-url');
  }
  return found;
};

describe('telemetry: wire baseline', () => {
  it('a typical regular-solution session: what it sends, how many requests, and what leaks', {
    timeout: 90_000,
  }, async () => {
    const { api, config, provider, root } = await renderSolution('regular', {
      qualityInsights: true,
      // The Upload button is part of the typical flow; without confirmUpload the list uploads on its own.
      confirmUpload: true,
    });
    const recorder = recordEvents(provider);
    await waitForType('init-solution');

    await openModal(root);
    // modal-open is debounced: a user picks files after it has fired, and switching activity inside the window would
    // collapse it, making the list below depend on how fast the test runs.
    await recorder.waitFor('modal-open');
    for (const name of FILE_NAMES) {
      api.addFileFromObject(new File([IMAGE.PIXEL], name, { type: IMAGE.PIXEL.type }));
    }
    api.setCurrentActivity('upload-list');
    const uploadList = within(root).getByTestId('uc-upload-list');
    await expect.element(uploadList).toBeVisible();

    await uploadList.getByRole('button', { name: 'Upload', exact: true }).click();
    await recorder.waitFor('common-upload-success');
    await uploadList.getByRole('button', { name: 'Done', exact: true }).click();
    await recorder.waitFor('modal-close');
    await waitForType('done-click');

    // The sentinel: a config change sent after everything already queued, so the lists below are complete. The
    // session sends a change-config of its own too, so the sentinel is the one that arrives after this point.
    const before = sent().length;
    config.removeCopyright = !config.removeCopyright;
    const sentinel = await vi.waitFor(
      () => {
        const index = sent().findIndex((body, i) => i >= before && body.event_type === 'change-config');
        if (index < 0) throw new Error(`No sentinel change-config yet. Sent: ${types().join(', ')}`);
        return index;
      },
      { timeout: 20_000, interval: 50 },
    );
    const bodies = sent().filter((_, i) => i !== sentinel);

    // Which events, in which order.
    expect(bodies.map((body) => body.event_type)).toMatchInlineSnapshot(`
      [
        "init-solution",
        "change-config",
        "activity-change",
        "modal-open",
        "activity-change",
        "modal-open",
        "modal-close",
        "upload-click",
        "common-upload-start",
        "common-upload-success",
        "done-click",
        "activity-change",
        "modal-close",
      ]
    `);

    // One body per request: the ceiling for every later phase.
    expect(bodies.length).toMatchInlineSnapshot(`13`);

    // Which events carry end-user content, and which kind.
    const leaks = bodies
      .map((body) => ({ event: body.payload.metadata?.event ?? body.event_type, leaks: leaksIn(body) }))
      .filter((entry) => entry.leaks.length > 0);
    expect(leaks).toMatchInlineSnapshot(`[]`);

    // The bodies themselves.
    expect(normalize(bodies)).toMatchSnapshot();

    clearSent();
  });
});
