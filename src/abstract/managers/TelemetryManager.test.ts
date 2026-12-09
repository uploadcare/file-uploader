import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ConfigType } from '../../types/index';
import { REDACTED } from '../../utils/redactSecrets';
import type { ActivityId } from '../activity-constants';
import { AppInfo } from '../controllers/AppInfo';
import { ConfigController, type KnownConfig } from '../controllers/ConfigController';
import { LazyPluginsController } from '../controllers/LazyPluginsController';
import { RouterController } from '../controllers/RouterController';
import { ControllerContainer } from '../di/ControllerContainer';
import { EventEmitter, EventType, InternalEventType } from '../EventEmitter';
import { FeatureUsage } from '../telemetry/feature-usage';
import { TelemetryManager } from './TelemetryManager';

/** What `TelemetryAPIService.sendEvent` resolves to: it never throws for a failed request, it reports one. */
type SendResult = { ok: true; value: unknown } | { ok: false; error: Error };

const sendEventMock = vi.hoisted(() =>
  vi.fn(
    async (_payload: Record<string, unknown>, _options?: RequestInit): Promise<SendResult> => ({ ok: true, value: {} }),
  ),
);

vi.mock('@uploadcare/quality-insights', () => ({
  TelemetryAPIService: class {
    public sendEvent = sendEventMock;
  },
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// TelemetryManager is container-resolved now: a zero-arg ctor
// that `@inject`s ConfigController/EventBus/AppInfo/RouterController and, in
// `init()`, subscribes to the config store AND observes the bus (`onAny`). Build
// all collaborators through one throwaway container so the manager injects the
// same instances the specs read/spy on. `solution`/`activity` are seeded on
// AppInfo/RouterController BEFORE the manager is built, so the seeding
// navigation never reaches the not-yet-subscribed observer.
const setup = ({
  solution,
  activity = null,
  router = true,
}: {
  solution?: string;
  activity?: string | null;
  router?: boolean;
} = {}) => {
  const container = new ControllerContainer();
  const config = container.get(ConfigController);
  const appInfo = container.get(AppInfo);
  const routerCtrl = container.get(RouterController);
  if (solution) {
    appInfo.setSolutionName(solution);
  }
  if (router && activity) {
    routerCtrl.setActivity(activity as ActivityId);
  }
  const manager = container.get(TelemetryManager); // init() → config + bus subscriptions

  const setConfig = <K extends keyof KnownConfig>(key: K, value: KnownConfig[K]) => config.set(key, value);
  const enable = () => setConfig('qualityInsights', true);
  // Emit through the container's real EventEmitter → the bus the manager
  // observes, exercising the observer path end-to-end.
  const emitOnBus = (type: Parameters<EventEmitter['emit']>[0], payload?: Parameters<EventEmitter['emit']>[1]) =>
    container.get(EventEmitter).emit(type, payload);

  return { manager, setConfig, enable, emitOnBus, container, config, appInfo, router: routerCtrl };
};

describe('TelemetryManager', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    sendEventMock.mockClear();
  });

  it('sends nothing while qualityInsights is disabled', async () => {
    const { manager, setConfig } = setup();
    // Enabled by default (initialConfig.qualityInsights: true) — opt out.
    setConfig('qualityInsights', false);
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('drops events queued before an opt-out lands (config element upgrades after the emitter)', async () => {
    // Real-world shape: `qualityInsights` defaults to `true`, and
    // `defineComponents` upgrades e.g. `uc-cloud-image-editor` several tags
    // ahead of `uc-config`, so a block can connect and emit its startup burst
    // while the explicit `quality-insights="false"` is still unapplied. The
    // queue flushes after that, so the send must re-check.
    const { manager, setConfig } = setup();
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    setConfig('qualityInsights', false);
    await flush();
    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('attributes later events to the component the init event named, so a standalone editor action has one', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION, component: 'uc-cloud-image-editor' });
    manager.sendActionEvent('apply', 'uc-cloud-image-editor');
    await flush();

    const components = sendEventMock.mock.calls.map(([payload]) => payload.component);
    expect(components).toEqual(['uc-cloud-image-editor', 'uc-cloud-image-editor']);
  });

  it('sends the init event with app/session/config metadata once enabled', async () => {
    const { manager, enable } = setup({ solution: 'uc-file-uploader-regular', activity: 'start-from' });
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.eventType).toBe(InternalEventType.INIT_SOLUTION);
    expect(payload.component).toBe('uc-file-uploader-regular');
    expect(payload.activity).toBe('start-from');
    expect(payload.eventTimestamp).toBe(1_700_000_000_000);
    expect(payload.config).toBeDefined();
    expect((payload.payload as Record<string, unknown>).location).toBe(location.origin);
    expect(typeof payload.sessionId).toBe('string');
  });

  it('redacts the credentials and the integrator own data in the config snapshot', async () => {
    const { manager, setConfig } = setup();
    setConfig('secureSignature', 'sig-secret');
    setConfig('metadata', { userId: 'integrator-data' });
    setConfig('plugins', [{ id: 'my-secret-plugin', setup: () => {} }]);

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { config: Record<string, unknown> };
    expect(payload.config.secureSignature).toBe(REDACTED);
    expect(JSON.stringify(payload.config)).not.toContain('sig-secret');
    // The integrator's own key/values and plugin ids: only whether they are set.
    expect(payload.config.metadata).toBe(REDACTED);
    expect(payload.config.plugins).toEqual([REDACTED]);
    expect(JSON.stringify(payload.config)).not.toMatch(/integrator-data|my-secret-plugin/);
    // Everything else is sent as configured.
    expect(payload.config.multiple).toBe(true);
  });

  it('keeps our own plugins by id in the config snapshot, the integrator ones redacted', async () => {
    const { manager, setConfig } = setup();
    setConfig('plugins', [
      { id: 'unsplash', setup: () => {} },
      { id: 'my-secret-plugin', setup: () => {} },
    ]);

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { config: Record<string, unknown> };
    expect(payload.config.plugins).toEqual(['unsplash', REDACTED]);
  });

  it('reports a plugin added to the integrator ones as a config change, with the new count', async () => {
    const { manager, setConfig } = setup();
    const mine = { id: 'my-secret-plugin', setup: () => {} };
    setConfig('plugins', [mine]);
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    sendEventMock.mockClear();
    vi.setSystemTime(1_700_000_000_500);

    setConfig('plugins', [mine, { id: 'another-secret-plugin', setup: () => {} }]);
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: { metadata: unknown } };
    expect(payload.eventType).toBe(InternalEventType.CHANGE_CONFIG);
    expect(payload.payload.metadata).toMatchObject({ customPlugins: 2 });
    expect(JSON.stringify(payload)).not.toContain('secret-plugin');
  });

  it('sends unset integrator data in the config snapshot as it is', async () => {
    const { manager } = setup();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { config: Record<string, unknown> };
    expect(payload.config).toMatchObject({ metadata: null, plugins: [], cameraConstraints: null });
  });

  it('reports a null component when no solution is registered', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.component).toBeNull();
  });

  it('lets an event carry its own component, overriding the registered solution', async () => {
    // The standalone editor solution attributes its own events without
    // registering an uploader `solutionName`.
    const { manager, enable } = setup({ solution: 'uc-file-uploader-regular' });
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION, component: 'uc-cloud-image-editor' });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.component).toBe('uc-cloud-image-editor');
  });

  it('strips the activity field from the caller-provided payload', async () => {
    const { manager, enable } = setup({ activity: 'camera' });
    enable();

    manager.sendEvent({
      eventType: InternalEventType.ACTION_EVENT,
      payload: { activity: 'spoofed', metadata: { a: 1 } },
    });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect((payload.payload as Record<string, unknown>).activity).toBeUndefined();
    expect(payload.activity).toBe('camera'); // top-level comes from the router
  });

  it('sends CHANGE_CONFIG when a config value changes after init', async () => {
    const { manager, enable, setConfig } = setup();
    enable();
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    sendEventMock.mockClear();

    vi.setSystemTime(1_700_000_000_500); // distinct payload for the dedup check
    setConfig('multiple', false);
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.eventType).toBe(InternalEventType.CHANGE_CONFIG);
  });

  it('does not send CHANGE_CONFIG before the solution initialized', async () => {
    const { enable, setConfig } = setup();
    enable();

    setConfig('multiple', false);
    await flush();

    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('absorbs disabled-time config changes silently when enabled (no spurious CHANGE_CONFIG)', async () => {
    const { manager, enable, setConfig } = setup();
    setConfig('qualityInsights', false); // opt out of the on-by-default state
    setConfig('multiple', false); // disabled → not reported, but…

    enable(); // …absorbed into the snapshot here, before the init event
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    // The init event reports the *current* config (the v1 per-key-subscription
    // implementation carried a stale value here), and the pre-enable change
    // never fires its own CHANGE_CONFIG.
    expect(sendEventMock).toHaveBeenCalledTimes(1);
    const payload = sendEventMock.mock.calls[0]?.[0] as { config: ConfigType };
    expect(payload.config.multiple).toBe(false);
  });

  it('does not resend when the tracked config value is unchanged', async () => {
    const { manager, enable, setConfig } = setup();
    enable();
    setConfig('multiple', false);
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    sendEventMock.mockClear();

    vi.setSystemTime(1_700_000_000_500);
    setConfig('multiple', false); // same value → no CHANGE_CONFIG

    await flush();
    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('drops high-frequency lifecycle events (excluded list)', async () => {
    const { manager, enable } = setup();
    enable();

    for (const type of [EventType.CHANGE, EventType.FILE_ADDED, EventType.FILE_UPLOAD_PROGRESS]) {
      manager.sendEvent({ eventType: type });
    }
    await flush();

    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('dedupes an identical consecutive payload', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: EventType.MODAL_OPEN, modalId: 'start-from' });
    await flush();
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, modalId: 'start-from' });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
  });

  it('builds the payload at send time, so config seeded after the emit still lands in it', async () => {
    const { manager, enable, setConfig } = setup();
    enable();

    // Mirrors the real startup order: the solution block sends `init-solution` from `controllerReady`, a task before
    // `<uc-config>` has seeded its attributes.
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    setConfig('pubkey', 'demopublickey');
    await flush();

    expect(sendEventMock.mock.calls[0]?.[0].config).toMatchObject({ pubkey: 'demopublickey' });
    expect(sendEventMock.mock.calls[0]?.[0].projectPubkey).toBe('demopublickey');
  });

  it('reports the event payload as it was when the event was emitted, not when it ships', async () => {
    const { manager, enable } = setup();
    enable();
    // Event payloads such as OutputCollectionState are lazy: their fields are getters over live state.
    let totalCount = 1;
    const payload = {
      get totalCount() {
        return totalCount;
      },
    };

    manager.sendEvent({ eventType: EventType.COMMON_UPLOAD_SUCCESS, payload });
    totalCount = 2;
    await flush();

    expect(sendEventMock.mock.calls.at(-1)?.[0].payload).toMatchObject({ totalCount: 1 });
  });

  it('skips a change-config whose config already shipped with the event ahead of it', async () => {
    const { manager, enable, setConfig } = setup();
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    // The seed both lands in `init-solution` above and triggers its own `change-config`, which then carries nothing new.
    setConfig('pubkey', 'demopublickey');
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    expect(sendEventMock.mock.calls[0]?.[0].eventType).toBe(InternalEventType.INIT_SOLUTION);
  });

  it('sends again when the payload differs (new timestamp)', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: EventType.MODAL_OPEN });
    await flush();
    vi.setSystemTime(1_700_000_001_000);
    manager.sendEvent({ eventType: EventType.MODAL_OPEN });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(2);
  });

  it('reports a null activity before the router instance exists', async () => {
    const { manager, enable } = setup({ router: false });
    enable();

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.activity).toBeNull();
  });

  it('resolves solution/activity live from AppInfo/RouterController, reflecting post-init registration', async () => {
    // The solution/activity payload fields read the container-owned
    // AppInfo/RouterController on every send, not a construction-time snapshot.
    // Building the manager while both are still unset must not freeze null
    // forever — a later `setSolutionName`/`setActivity` must be reflected.
    const { manager, appInfo, router } = setup(); // enabled by default
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    let payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.component).toBeNull();
    expect(payload.activity).toBeNull();

    appInfo.setSolutionName('UC-FILE-UPLOADER-REGULAR');
    router.setActivity('start-from' as ActivityId);
    // setActivity emitted ACTIVITY_CHANGE → the observer already sent it; drop
    // that so the assertion below inspects only our explicit MODAL_OPEN send.
    // Flush first: a send resolves its enabled-check on a microtask, so the
    // delivery lands after this statement rather than during `setActivity`.
    await flush();
    sendEventMock.mockClear();
    vi.setSystemTime(1_700_000_002_000); // distinct payload for the dedup check
    manager.sendEvent({ eventType: EventType.MODAL_OPEN });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.component).toBe('uc-file-uploader-regular');
    expect(payload.activity).toBe('start-from');
  });

  describe('bus observer', () => {
    it('an event emitted on the bus reaches telemetry (replaces the per-emit mirror)', async () => {
      const { emitOnBus } = setup({ solution: 'uc-file-uploader-regular' }); // enabled by default

      emitOnBus(EventType.UPLOAD_CLICK);
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(1);
      const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload.eventType).toBe(EventType.UPLOAD_CLICK);
      expect(payload.component).toBe('uc-file-uploader-regular');
    });

    it('an observed excluded event (file-upload-progress) is still dropped by the internal filter', async () => {
      const { emitOnBus } = setup();

      emitOnBus(EventType.FILE_UPLOAD_PROGRESS, {} as never);
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });

    it('newly telemeters common-upload-start observed off the bus (documented parity change: uploadAll)', async () => {
      // uploadAll (and emitCommonUploadFailed) emit directly on the EventEmitter,
      // bypassing the old per-emit mirror — telemetry never saw them before.
      // As a bus observer it now does, an intended consistency improvement.
      const { emitOnBus } = setup({ solution: 'uc-file-uploader-regular' });

      emitOnBus(EventType.COMMON_UPLOAD_START, {} as never);
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(1);
      expect((sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>).eventType).toBe(
        EventType.COMMON_UPLOAD_START,
      );
    });

    it('sends nothing observed off the bus while disabled', async () => {
      const { emitOnBus, setConfig } = setup();
      setConfig('qualityInsights', false);

      emitOnBus(EventType.UPLOAD_CLICK);
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });

    it("a debounced modal emit (RouterController._emit's {debounce:true} path) is not seen synchronously, then reaches telemetry once the window elapses", async () => {
      // RouterController._emit debounces MODAL_OPEN/MODAL_CLOSE via
      // `EventEmitter.emit(type, payload, { debounce: true })` →
      // `EventBus.emitDebounced` (~20ms). Telemetry, as a bus observer, sees
      // that already-debounced delivery — this pins the accepted behavior
      // change (modal telemetry is no longer synchronous with the transition).
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(1_700_000_000_000);
      const { container, enable } = setup({ solution: 'uc-file-uploader-regular' });
      enable();
      const emitter = container.get(EventEmitter);

      emitter.emit(EventType.MODAL_OPEN, { modalId: 'start-from' } as never, { debounce: true });

      // Still inside the debounce window — must not have fired yet.
      expect(sendEventMock).not.toHaveBeenCalled();

      // `…Async` so the send's microtask-deferred enabled-check settles too.
      await vi.advanceTimersByTimeAsync(20);

      expect(sendEventMock).toHaveBeenCalledTimes(1);
      const payload = sendEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload.eventType).toBe(EventType.MODAL_OPEN);
    });

    it('two rapid same-type debounced emits within the window collapse into a single telemetry delivery', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(1_700_000_000_000);
      const { container, enable } = setup({ solution: 'uc-file-uploader-regular' });
      enable();
      const emitter = container.get(EventEmitter);

      emitter.emit(EventType.MODAL_OPEN, { modalId: 'start-from' } as never, { debounce: true });
      emitter.emit(EventType.MODAL_OPEN, { modalId: 'start-from' } as never, { debounce: true });

      await vi.advanceTimersByTimeAsync(20);

      // Collapsed by EventBus.emitDebounced (later emit resets the pending
      // timer) — telemetry sees one delivery, not two.
      expect(sendEventMock).toHaveBeenCalledTimes(1);
    });
  });

  it('re-sends when only a deeply-nested payload value differs (deep _checkObj recursion miss)', async () => {
    const { manager, enable } = setup();
    enable();

    // Same timestamp + same structure, differing only in a nested leaf — forces
    // `_checkObj` past the top-level JSON compare into the recursive key walk.
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 1 } } });
    await flush();
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 2 } } });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(2);
  });

  it('re-sends when a nested object gains/loses a key (deep _checkObj length miss)', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 1, b: 2 } } });
    await flush();
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 1 } } });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(2);
  });

  it('re-sends when a nested object swaps a key name for one of equal count (deep _checkObj key miss)', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 1 } } });
    await flush();
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { b: 1 } } });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(2);
  });

  describe('destroy', () => {
    it('before init() (never container-resolved) is a no-op — the default unsubs are safe', () => {
      // A manager built outside a container never ran `init()`, so its `_unsub*`
      // fields are the default no-ops; `destroy()` must tolerate that.
      expect(() => new TelemetryManager().destroy()).not.toThrow();
    });

    it('unsubscribes from the config store and the bus — no sends afterward', async () => {
      const { manager, setConfig, emitOnBus } = setup();
      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      sendEventMock.mockClear();

      manager.destroy();

      setConfig('multiple', false); // config change → CHANGE_CONFIG would fire if still subscribed
      emitOnBus(EventType.UPLOAD_CLICK); // bus event → observer detached
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });

    it('an in-flight queued send survives container disposal without an unhandled rejection', async () => {
      // `sendEvent` enqueues a task that yields one microtask before re-reading
      // `qualityInsights`. If the container disposes during that yield it clears
      // the instance's CONTAINER tag, so every `@inject` getter throws — and the
      // queued task's rejection is floating, which fails the whole vitest run.
      const { manager, enable, container } = setup();
      enable();

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      container.dispose(); // synchronous: lands before the queued task resumes

      await expect(flush()).resolves.toBeUndefined();
      expect(() => manager.sendEvent({ eventType: EventType.UPLOAD_CLICK })).not.toThrow();
      await flush();
      expect(sendEventMock).not.toHaveBeenCalled();
    });
  });

  describe('once the ctx is disposed', () => {
    it('drops an event reported afterwards, without throwing', async () => {
      const { manager, container } = setup();
      container.dispose();

      expect(() => manager.sendEvent({ eventType: EventType.MODAL_OPEN })).not.toThrow();
      expect(() => manager.sendEventError(new Error('late'))).not.toThrow();
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });

    it('drops an event still queued when the ctx is disposed', async () => {
      const { manager, container } = setup();
      manager.sendEvent({ eventType: EventType.MODAL_OPEN });
      container.dispose();
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });
  });

  it('dedupes payloads that differ only in key order', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { a: 1, b: 2 } } });
    await flush();
    manager.sendEvent({ eventType: EventType.MODAL_OPEN, payload: { metadata: { b: 2, a: 1 } } });
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
  });

  it('sendEventError wraps the error into ERROR_EVENT metadata', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEventError(new Error('boom'), 'upload');
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: { metadata: unknown } };
    expect(payload.eventType).toBe(InternalEventType.ERROR_EVENT);
    expect(payload.payload.metadata).toEqual({
      event: 'error',
      text: 'Error in upload',
      stage: 'unknown',
      errorClass: 'Error',
      retryable: false,
      error: 'boom',
      online: true,
      uptimeMs: expect.any(Number),
      count: 1,
    });
  });

  it('sendEventError reports the stage it was given', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEventError(new Error('boom'), 'file upload', 'upload');
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { payload: { metadata: Record<string, unknown> } };
    expect(payload.payload.metadata).toMatchObject({ text: 'Error in file upload', stage: 'upload' });
  });

  it('sendEventError reports where within the stage, the connection and the uptime', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const { manager, enable } = setup({ solution: 'uc-file-uploader-regular', activity: 'upload-list' });
    enable();
    vi.advanceTimersByTime(1234);

    manager.sendEventError(new Error('boom'), 'file upload', 'upload', { operation: 'multipart' });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { payload: { metadata: Record<string, unknown> } };
    expect(payload.payload.metadata).toMatchObject({
      operation: 'multipart',
      online: navigator.onLine,
      uptimeMs: 1234,
      count: 1,
    });
    // The solution and the activity are the event's own root fields, not repeated in `metadata`.
    expect(payload.payload.metadata).not.toHaveProperty('solution');
    expect(payload.payload.metadata).not.toHaveProperty('activity');
    expect(payload).toMatchObject({ component: 'uc-file-uploader-regular', activity: 'upload-list' });
  });

  it('sendEventError hands every error to the grouping the upload stack set, instead of sending it', async () => {
    const { manager, enable } = setup();
    enable();
    const group = vi.fn();
    manager.groupErrors(group);

    manager.sendEventError(new Error('boom'), 'file upload', 'upload', { details: { bytes: 10 } });
    await flush();

    expect(sendEventMock).not.toHaveBeenCalled();
    expect(group).toHaveBeenCalledWith(expect.objectContaining({ error: 'boom', stage: 'upload' }), { bytes: 10 });
  });

  it.each([
    ['telemetry is off', (t: ReturnType<typeof setup>) => t.setConfig('qualityInsights', false)],
    ['the ctx is destroyed', (t: ReturnType<typeof setup>) => t.container.dispose()],
  ])('sendEventError reports nothing, and reads nothing, once %s', async (_, end) => {
    const t = setup();
    t.enable();
    const group = vi.fn();
    t.manager.groupErrors(group);
    end(t);

    expect(() => t.manager.sendEventError(new Error('boom'), 'file upload', 'upload')).not.toThrow();
    await flush();

    expect(group).not.toHaveBeenCalled();
    expect(sendEventMock).not.toHaveBeenCalled();
  });

  it('sendErrorEvent sends one error-event with what it is given', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendErrorEvent({
      event: 'error',
      text: 'Error in file upload',
      stage: 'upload',
      operation: 'base',
      errorClass: 'Error',
      code: undefined,
      status: undefined,
      retryable: false,
      error: 'boom',
      online: true,
      uptimeMs: 5,
      count: 3,
      details: { bytes: { min: 1, max: 9 } },
    });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: { metadata: unknown } };
    expect(payload.eventType).toBe(InternalEventType.ERROR_EVENT);
    expect(payload.payload.metadata).toMatchObject({ count: 3, details: { bytes: { min: 1, max: 9 } } });
  });

  it('sendEventError defaults the context to "unknown"', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEventError(new Error('boom'));
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { payload: { metadata: { text: string } } };
    expect(payload.payload.metadata.text).toBe('Error in unknown');
  });

  it('sendEventError stringifies a non-Error throwable instead of reporting undefined', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendEventError('plain string failure', 'resolver');
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { payload: { metadata: { error: unknown } } };
    expect(payload.payload.metadata.error).toBe('plain string failure');
  });

  it('sendActionEvent reports the event, its node and the extra metadata', async () => {
    const { manager, enable } = setup();
    enable();

    manager.sendActionEvent('click', 'BUTTON', { tabId: 'crop', extra: 1 });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: { metadata: unknown } };
    expect(payload.eventType).toBe(InternalEventType.ACTION_EVENT);
    expect(payload.payload.metadata).toEqual({ tabId: 'crop', node: 'BUTTON', event: 'click', extra: 1 });
  });

  it('reports cameraConstraints as set, without its contents', async () => {
    const { manager, setConfig } = setup();
    // Device IDs identify the user's hardware, so they must not leave with the config snapshot.
    setConfig('cameraConstraints', { video: { deviceId: 'secret-camera-id' } });

    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();

    const payload = sendEventMock.mock.calls[0]?.[0] as { config: Record<string, unknown> };
    expect(payload.config.cameraConstraints).toBe(REDACTED);
    expect(JSON.stringify(payload)).not.toContain('secret-camera-id');
  });

  it('reports several config changes made in one task as a single CHANGE_CONFIG', async () => {
    const { manager, setConfig } = setup();
    manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
    await flush();
    sendEventMock.mockClear();
    vi.setSystemTime(1_700_000_000_500);

    setConfig('multiple', false);
    setConfig('removeCopyright', true);
    await flush();

    expect(sendEventMock).toHaveBeenCalledTimes(1);
    const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; config: Record<string, unknown> };
    expect(payload.eventType).toBe(InternalEventType.CHANGE_CONFIG);
    expect(payload.config).toMatchObject({ multiple: false, removeCopyright: true });
  });

  describe('features', () => {
    it('puts the features on in the metadata of init-solution and change-config', async () => {
      const { manager, setConfig, container } = setup();
      container.get(LazyPluginsController).set([
        { id: 'local', configDeps: [], isEnabled: () => true, load: () => undefined },
        { id: 'camera', configDeps: [], isEnabled: () => false, load: () => undefined },
      ]);

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      vi.setSystemTime(1_700_000_000_500);
      setConfig('multiple', false);
      await flush();

      const [init, change] = sendEventMock.mock.calls.map(([body]) => body as { payload: { metadata: unknown } });
      expect(init?.payload.metadata).toMatchObject({
        distribution: 'source',
        activeFeatures: ['local'],
        customPlugins: 0,
      });
      // Only what the integrator changed from its default: nothing yet, then `multiple`.
      expect(init?.payload.metadata).toHaveProperty('features', {});
      expect(change?.payload.metadata).toHaveProperty('features', { multiple: false });
    });

    it('sends the usage counted since the last upload end with the next one, then starts over', async () => {
      const { emitOnBus, container } = setup();
      const usage = container.get(FeatureUsage);
      usage.count('image-shrink', 'shrunk');

      emitOnBus(EventType.COMMON_UPLOAD_SUCCESS, {} as never);
      await flush();
      vi.setSystemTime(1_700_000_000_500);
      emitOnBus(EventType.COMMON_UPLOAD_FAILED, {} as never);
      await flush();

      const metadata = sendEventMock.mock.calls.map(([body]) => (body as { payload: { metadata?: unknown } }).payload);
      expect(metadata[0]).toMatchObject({ metadata: { usage: { 'image-shrink': { shrunk: 1 } } } });
      expect(metadata[1]).toMatchObject({ metadata: { usage: {} } });
    });

    it('sends no usage with any other public event', async () => {
      const { emitOnBus, container } = setup();
      container.get(FeatureUsage).count('image-shrink', 'shrunk');

      emitOnBus(EventType.DONE_CLICK, {} as never);
      await flush();

      const payload = sendEventMock.mock.calls[0]?.[0] as { payload: Record<string, unknown> };
      expect(payload.payload).toEqual({ location: location.origin });
      expect(container.get(FeatureUsage).drain()).toEqual({ 'image-shrink': { shrunk: 1 } });
    });

    it('adds what the upload stack reports to each upload end, telling it whether the upload succeeded', async () => {
      const { manager, emitOnBus } = setup();
      const report = vi.fn((isSuccess: boolean) =>
        isSuccess ? { timings: { firstFileMs: 1, firstUploadMs: 2 } } : {},
      );
      manager.reportOnUploadEnd(report);

      emitOnBus(EventType.COMMON_UPLOAD_FAILED, {} as never);
      await flush();
      vi.setSystemTime(1_700_000_000_500);
      emitOnBus(EventType.COMMON_UPLOAD_SUCCESS, {} as never);
      await flush();

      expect(report.mock.calls).toEqual([[false], [true]]);
      const metadata = sendEventMock.mock.calls.map(([body]) => (body as { payload: { metadata?: unknown } }).payload);
      expect(metadata[0]).toEqual({ location: location.origin, metadata: { usage: {} } });
      expect(metadata[1]).toEqual({
        location: location.origin,
        metadata: { usage: {}, timings: { firstFileMs: 1, firstUploadMs: 2 } },
      });
    });

    it('asks the upload stack for no report on any other event', async () => {
      const { manager, emitOnBus } = setup();
      const report = vi.fn(() => ({}));
      manager.reportOnUploadEnd(report);

      emitOnBus(EventType.DONE_CLICK, {} as never);
      await flush();

      expect(sendEventMock).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    });
  });

  describe('track', () => {
    it('reports a listed action with its node and detail, as an action-event', async () => {
      const { manager } = setup();

      manager.track('select-external-files', 'UC-EXTERNAL-SOURCE', { sourceId: 'dropbox', filesCount: 2 });
      await flush();

      const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: { metadata: unknown } };
      expect(payload.eventType).toBe(InternalEventType.ACTION_EVENT);
      expect(payload.payload.metadata).toEqual({
        event: 'select-external-files',
        node: 'UC-EXTERNAL-SOURCE',
        sourceId: 'dropbox',
        filesCount: 2,
      });
    });

    it('reports an action that carries no detail by its name and node', async () => {
      const { manager } = setup();

      manager.track('clear-all', 'UC-UPLOAD-LIST');
      await flush();

      const payload = sendEventMock.mock.calls[0]?.[0] as { payload: { metadata: unknown } };
      expect(payload.payload.metadata).toEqual({ event: 'clear-all', node: 'UC-UPLOAD-LIST' });
    });

    it('accepts only listed actions, each with its own detail (checked by the compiler)', () => {
      const { manager, setConfig } = setup();
      setConfig('qualityInsights', false);

      // @ts-expect-error an action that is not in `TelemetryActions`
      manager.track('click', 'BUTTON');
      // @ts-expect-error `select-source` needs its source id
      manager.track('select-source', 'UC-SOURCE-BTN');
      // @ts-expect-error a detail key the action does not carry
      manager.track('select-source', 'UC-SOURCE-BTN', { sourceId: 'url', fileName: 'x.jpg' });
      manager.track('select-source', 'UC-SOURCE-BTN', { sourceId: 'url' });

      expect(sendEventMock).not.toHaveBeenCalled();
    });
  });

  describe('public event payloads', () => {
    it('sends a public event observed off the bus by its name alone, without its payload', async () => {
      const { emitOnBus } = setup();
      const entry = { status: 'success', name: 'passport-scan.jpg', cdnUrl: 'https://ucarecdn.com/x/' };

      emitOnBus(EventType.COMMON_UPLOAD_SUCCESS, {
        status: 'success',
        totalCount: 1,
        allEntries: [entry],
        successEntries: [entry],
      } as never);
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(1);
      const payload = sendEventMock.mock.calls[0]?.[0] as { eventType: string; payload: Record<string, unknown> };
      expect(payload.eventType).toBe(EventType.COMMON_UPLOAD_SUCCESS);
      // Nothing of the event's own payload; an upload's end adds only the feature usage counted (none here).
      expect(payload.payload).toEqual({ location: location.origin, metadata: { usage: {} } });
      expect(JSON.stringify(payload)).not.toContain('passport-scan');
    });

    it('reads nothing of the payload of an event it sends', async () => {
      // A collection builds its file entries on the first read of its counts, and an early read would hide the
      // late-read warning from the integrator's own handler.
      const { emitOnBus } = setup();
      let reads = 0;
      const payload = {
        get totalCount() {
          reads++;
          return 1;
        },
      };

      emitOnBus(EventType.COMMON_UPLOAD_SUCCESS, payload as never);
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(1);
      expect(reads).toBe(0);
    });

    it('drops file-url-changed, a per-file event the collection events already count', async () => {
      const { emitOnBus } = setup();

      emitOnBus(EventType.FILE_URL_CHANGED, { status: 'success', cdnUrl: 'https://ucarecdn.com/x/' } as never);
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
    });
  });

  describe('delivery', () => {
    /** What `quality-insights` reports when `fetch` itself rejected, as a browser refusing `keepalive` makes it. */
    const fetchFailure = (): SendResult => ({
      ok: false,
      error: new Error('Error fetching data from "https://tlm.uploadcare.com/api/v1/events". Error: TypeError'),
    });
    const optionsOfCall = (index: number) => sendEventMock.mock.calls[index]?.[1];

    it('sends with keepalive, so a request still on the network when the page goes away is not cancelled', async () => {
      const { manager } = setup();

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();

      expect(optionsOfCall(0)).toEqual({ keepalive: true });
    });

    it('sends an event again without keepalive when the browser refuses it, and every later one without', async () => {
      const { manager } = setup();
      sendEventMock.mockResolvedValueOnce(fetchFailure());

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      vi.setSystemTime(1_700_000_000_500);
      manager.sendEvent({ eventType: EventType.MODAL_OPEN });
      await flush();

      expect(sendEventMock.mock.calls.map(([body, options]) => [body.eventType, options])).toEqual([
        [InternalEventType.INIT_SOLUTION, { keepalive: true }],
        [InternalEventType.INIT_SOLUTION, undefined],
        [EventType.MODAL_OPEN, undefined],
      ]);
    });

    it('does not send again after a response that was not OK: the request arrived', async () => {
      const { manager } = setup();
      sendEventMock.mockResolvedValueOnce({ ok: false, error: new Error('Got non-200 response. Status: 500') });

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      vi.setSystemTime(1_700_000_000_500);
      manager.sendEvent({ eventType: EventType.MODAL_OPEN });
      await flush();

      expect(sendEventMock.mock.calls.map(([, options]) => options)).toEqual([
        { keepalive: true },
        { keepalive: true },
      ]);
    });

    it('does not try again once the ctx is destroyed: that would be a new request from a destroyed uploader', async () => {
      const { manager, container } = setup();
      let refuse!: (result: SendResult) => void;
      sendEventMock.mockReturnValueOnce(
        new Promise((resolve) => {
          refuse = resolve;
        }),
      );

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      container.dispose();
      refuse(fetchFailure());
      await flush();

      expect(sendEventMock).toHaveBeenCalledOnce();
    });

    it('lets a request already sent finish when the ctx is destroyed: it carries no abort signal', async () => {
      const { manager, container } = setup();
      let respond!: (result: SendResult) => void;
      sendEventMock.mockReturnValueOnce(
        new Promise((resolve) => {
          respond = resolve;
        }),
      );

      manager.sendEvent({ eventType: EventType.DONE_CLICK });
      await flush();
      container.dispose();
      respond({ ok: true, value: {} });
      await flush();

      expect(optionsOfCall(0)).not.toHaveProperty('signal');
    });

    it('starts every request at once: none waits behind another still on the network', async () => {
      const { manager } = setup();
      const respond = sendEventMock.getMockImplementation();
      sendEventMock.mockImplementation(() => new Promise(() => {}));
      onTestFinished(() => {
        sendEventMock.mockImplementation(respond ?? (async () => ({ ok: true, value: {} })));
      });

      // Distinct actions, so the repeat check keeps each one.
      for (let i = 0; i < 15; i++) {
        manager.sendActionEvent(`action-${i}`, undefined);
      }
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(15);
    });
  });

  describe('failures', () => {
    const verboseLines = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map((args) => args.filter((arg) => typeof arg === 'string').join(' '));

    it('logs a failed send on the verbose tier only, and keeps sending later events', async () => {
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { manager, setConfig } = setup();
      setConfig('debug', true);
      sendEventMock.mockRejectedValueOnce(new Error('blocked by the page'));

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();

      expect(verboseLines(consoleLog).some((line) => line.includes('failed to send a telemetry event'))).toBe(true);
      expect(consoleError).not.toHaveBeenCalled();

      vi.setSystemTime(1_700_000_000_500);
      manager.sendEvent({ eventType: EventType.MODAL_OPEN });
      await flush();

      expect(sendEventMock).toHaveBeenCalledTimes(2);
      expect(sendEventMock.mock.calls[1]?.[0]).toMatchObject({ eventType: EventType.MODAL_OPEN });
    });

    it('prints nothing for a failed send while debug is off', async () => {
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { manager } = setup();
      sendEventMock.mockRejectedValueOnce(new Error('blocked by the page'));

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();

      expect(consoleLog).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    });

    it('logs a request that failed on the verbose tier, and keeps sending later events', async () => {
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { manager, setConfig } = setup();
      setConfig('debug', true);
      sendEventMock.mockResolvedValueOnce({ ok: false, error: new Error('Got non-200 response. Status: 500') });

      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();

      expect(verboseLines(consoleLog).some((line) => line.includes('failed to send a telemetry event'))).toBe(true);
      expect(consoleError).not.toHaveBeenCalled();
      vi.setSystemTime(1_700_000_000_500);
      manager.sendEvent({ eventType: EventType.MODAL_OPEN });
      await flush();
      expect(sendEventMock).toHaveBeenCalledTimes(2);
    });

    it('logs a config change it cannot compare (a cyclic value) on the verbose tier, without sending it', async () => {
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { manager, setConfig } = setup();
      setConfig('debug', true);
      manager.sendEvent({ eventType: InternalEventType.INIT_SOLUTION });
      await flush();
      sendEventMock.mockClear();

      // A plain-JS integrator's options object can point back at itself, whatever its type says; comparing it with the
      // last shipped config throws.
      const cyclic: MediaRecorderOptions = { mimeType: 'video/webm' };
      Reflect.set(cyclic, 'self', cyclic);
      setConfig('mediaRecorderOptions', cyclic);
      await flush();

      expect(sendEventMock).not.toHaveBeenCalled();
      expect(verboseLines(consoleLog).some((line) => line.includes('failed to report a config change'))).toBe(true);
    });
  });
});
