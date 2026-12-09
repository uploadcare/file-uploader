import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { delay } from '@/utils/delay';
import { withResolvers } from '@/utils/withResolvers';
import { inCtx, openModal, renderSolution } from '~/tests/utils/render-solution';
import '~/types/jsx';
import { sent, types, waitForType } from './sink';

/**
 * Delivery: every telemetry request is sent with `keepalive`, so one still on the network when the page goes away is
 * not cancelled with it; a browser that refuses `keepalive` (on a request that needs a CORS preflight) gets the event
 * again without it; and an event reported while the uploader was alive is delivered even if the uploader is destroyed
 * before its request is.
 */

const TELEMETRY = 'https://tlm.uploadcare.com/';

type Sent = { keepalive: boolean | undefined; outcome: Promise<unknown> };

/**
 * Wraps the page's `fetch` (the emulator's, which answers the telemetry host) for this test: each telemetry request is
 * recorded, and `before` may refuse or hold it first.
 */
const watchTelemetryFetch = (before: (init: RequestInit | undefined) => Promise<void> = async () => {}) => {
  const original = window.fetch;
  const requests: Sent[] = [];
  const spy = vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(TELEMETRY)) return original(input, init);
    const outcome = before(init).then(() => original(input, init));
    requests.push({ keepalive: init?.keepalive, outcome });
    return outcome;
  });
  onTestFinished(() => spy.mockRestore());
  return requests;
};

describe('telemetry: delivery', () => {
  it('sends every request with keepalive', async () => {
    const requests = watchTelemetryFetch();
    await renderSolution('regular', { qualityInsights: true });

    await waitForType('init-solution');

    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.keepalive === true)).toBe(true);
  });

  it('sends an event again without keepalive when the browser refuses it, and every later one without', async () => {
    const requests = watchTelemetryFetch(async (init) => {
      if (init?.keepalive) {
        // What Chrome used to throw for keepalive on a request that needs a CORS preflight.
        throw new TypeError('Preflight request for request with keepalive specified is currently not supported');
      }
    });
    const { root } = await renderSolution('regular', { qualityInsights: true });
    await waitForType('init-solution');

    await openModal(root);
    await waitForType('modal-open');

    // Requests already started when the first refusal came back tried keepalive too; none started after it did.
    const refused = requests.filter((request) => request.keepalive).length;
    const firstWithout = requests.findIndex((request) => request.keepalive === undefined);
    expect(refused).toBeGreaterThan(0);
    expect(requests.slice(firstWithout).every((request) => request.keepalive === undefined)).toBe(true);
    // Each refused event was sent again, and arrived once.
    await Promise.all(requests.map((request) => request.outcome.catch(() => undefined)));
    expect(sent()).toHaveLength(requests.length - refused);
    expect(types().filter((type) => type === 'init-solution')).toHaveLength(1);
  });

  it('delivers an event reported while the uploader was alive, though it is destroyed before the request is', async () => {
    const { ctxName, root } = await renderSolution('regular', { qualityInsights: true });
    await waitForType('init-solution');
    const held = withResolvers();
    const requests = watchTelemetryFetch(() => held.promise);

    await openModal(root);
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
    for (const tag of ['uc-file-uploader-regular', 'uc-upload-ctx-provider', 'uc-config']) {
      inCtx(tag, ctxName).remove();
    }
    // Past the `setTimeout(0)` teardown that destroys the uploader.
    await delay(50);
    const before = sent().length;
    held.resolve();

    await Promise.all(requests.map((request) => request.outcome));
    expect(sent().length).toBe(before + requests.length);
  });
});
