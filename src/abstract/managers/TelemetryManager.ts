import type { TelemetryRequest } from '@uploadcare/quality-insights';
import { TelemetryAPIService } from '@uploadcare/quality-insights';
import { PACKAGE_NAME, PACKAGE_VERSION } from '../../env';
import type { ConfigType } from '../../types/index';
import { REDACTED, redactSecrets } from '../../utils/redactSecrets';
import { UID } from '../../utils/UID';
import { initialConfig } from '../config/initialConfig';
import { controllerLogger } from '../controllerLogger';
import { AppInfo } from '../controllers/AppInfo';
import { ConfigController } from '../controllers/ConfigController';
import { LazyPluginsController } from '../controllers/LazyPluginsController';
import { RouterController } from '../controllers/RouterController';
import { lifetimeOf } from '../di/ControllerContainer';
import { Disposables } from '../di/Disposables';
import { inject } from '../di/inject';
import { EventBus } from '../EventBus';
import type { EventKey, InternalEventKey } from '../EventEmitter';
import { EventType, InternalEventType } from '../EventEmitter';
import { describeError, type ErrorDescription, type ErrorStage } from '../telemetry/error-taxonomy';
import { describeFeatures, FeatureUsage, isFirstPartyPlugin } from '../telemetry/feature-usage';
import type { TelemetryActionArgs, TelemetryActionName } from '../telemetry/telemetry-events';
import type { UploadReport } from '../telemetry/upload-metrics';

type CommonEventType = InternalEventKey | EventKey;

/** An error-event's `metadata`: what failed and where, as `sendEventError` describes it. */
export type ErrorMetadata = ErrorDescription & {
  event: 'error';
  /** What failed, in words: read by dashboards. */
  text: string;
  stage: ErrorStage;
  /** Where within the stage, when the stage alone does not say (an upload's method). */
  operation: string | undefined;
  online: boolean;
  /** Milliseconds since this uploader started. */
  uptimeMs: number;
};

/** One error's facts about the file it happened to: summed over the errors grouped with it (`ErrorReports`). */
export type ErrorDetails = Record<string, string | number | boolean | null | undefined>;

/** Where an error happened beyond its stage, and what is known about its file. */
export type ErrorPlace = { operation?: string; details?: ErrorDetails };

/**
 * Whether `quality-insights` failed to send at all (`fetch` rejected: no response), as opposed to a response that was
 * not OK. It reports both as an `Error`, told apart only by its message.
 */
const isFetchFailure = (error: Error): boolean => error.message.startsWith('Error fetching data');

type TelemetryState = TelemetryRequest & {
  eventTimestamp: number;
  location: string;
};
type TelemetryEventBody = Partial<Pick<TelemetryState, 'payload' | 'config' | 'component'>> & {
  modalId?: string;
  eventType: CommonEventType;
};

/** Uploader events that are too frequent, or too per-file, to report to telemetry. */
const EXCLUDED_EVENTS: ReadonlySet<CommonEventType> = new Set([
  EventType.CHANGE,
  EventType.COMMON_UPLOAD_PROGRESS,
  EventType.FILE_ADDED,
  EventType.FILE_REMOVED,
  EventType.FILE_UPLOAD_START,
  EventType.FILE_UPLOAD_PROGRESS,
  EventType.FILE_UPLOAD_SUCCESS,
  EventType.FILE_UPLOAD_FAILED,
  // Per file too; and with the file's details left out, its reports are identical, so the duplicate check would keep
  // a timing-dependent number of them. No event counts the files yet: the upload's end sends no payload fields, and
  // a per-upload batch summary that counts them is still to come.
  EventType.FILE_URL_CHANGED,
]);

/**
 * Quality-insights telemetry: an EventBus OBSERVER. Enablement and config
 * tracking read `ConfigController` (one coarse subscription + snapshot diff);
 * the solution/activity payload fields read the container-owned
 * `AppInfo`/`RouterController` lazily.
 *
 * `init()` subscribes to `bus.onAny` and forwards every emitted event to
 * `sendEvent` by its name, without its payload. The bus fires on every
 * `EventEmitter.emit`, so telemetry sees every dispatched event.
 */
export class TelemetryManager {
  // Container-resolved collaborators. `ConfigController` is a
  // direct `@inject` (no import cycle); the rest are thunked because the event
  // surface's module graph is circular-prone. All resolve lazily on access.
  @inject(ConfigController) private readonly _configController!: ConfigController;
  @inject(() => EventBus) private readonly _bus!: EventBus;
  @inject(() => AppInfo) private readonly _appInfo!: AppInfo;
  @inject(() => RouterController) private readonly _router!: RouterController;
  @inject(() => LazyPluginsController) private readonly _lazyPlugins!: LazyPluginsController;
  @inject(FeatureUsage) private readonly _usage!: FeatureUsage;

  // Per-ctx gated logger: the verbose tier prints only when THIS ctx's `debug`
  // config is on; ctx-name + gate resolve lazily at log time via the container
  // that built this instance.
  private readonly _log = controllerLogger(this, 'telemetry');

  private readonly _sessionId: string = UID.generateRandomUUID();
  private readonly _telemetryInstance: TelemetryAPIService = new TelemetryAPIService();
  private _config: ConfigType = structuredClone(initialConfig);
  private _initialized = false;
  // The component an init event named (the standalone editor's, which registers no `solutionName`), for every later
  // event that names none.
  private _initComponent: string | null = null;
  private _lastPayload: TelemetryState | null = null;
  /** The config as last shipped — what a `CHANGE_CONFIG` has to differ from to be worth sending. */
  private _reportedConfig: TelemetryState['config'] | null = null;
  #configChangePending = false;
  /**
   * Whether to send with `keepalive`, so a request still on the network when the page goes away (an integrator's form
   * submitting right after Done) is not cancelled with it. Every request needs a CORS preflight (it is JSON), and a
   * browser may refuse `keepalive` on one: after the first refusal, the event is sent again without it, and so is every
   * later one.
   */
  #keepalive = true;
  readonly #startedAt = performance.now();
  /** Where errors go instead of out, one at a time: the upload stack's grouping (`ErrorReports`); none in an editor-only ctx. */
  #groupErrors: ((metadata: ErrorMetadata, details: ErrorDetails | undefined) => void) | null = null;
  /** What the upload stack measured, for an upload's end (`UploadMetrics`); none in an editor-only ctx. */
  #uploadReport: ((isSuccess: boolean) => UploadReport) | null = null;
  readonly #disposables = new Disposables();

  /**
   * Container lifecycle hook — runs after the container has tagged + cached this
   * instance, so `@inject` fields resolve. Subscribes to the config store (for
   * `CHANGE_CONFIG` tracking) and, as a bus observer, to every emitted event.
   */
  public init(): void {
    this.#disposables.add(this._configController.subscribe(() => this._trackConfigChange()));
    // Seed the snapshot with the current values (nothing is sent before
    // `_initialized`, matching the v1 immediate-subscription pass).
    this._trackConfigChange();
    // Observe the per-ctx bus: every `EventEmitter.emit` reaches here, so
    // telemetry sees every event without any per-emit mirror. The bus fan-out
    // is isolate-and-warn (see `EventBus.emit`), so a throw here can't break the
    // fan-out — no extra try/catch needed around this observer.
    this.#disposables.add(
      // By name only: a public event's payload carries file names, uuids and CDN URLs, and reading it would build a
      // collection's file entries and hide the late-read warning from the integrator's own handler.
      this._bus.onAny((type) =>
        this.sendEvent({
          eventType: type as CommonEventType,
          // An upload's end also carries the feature usage counted since the last one (images shrunk, …) and the
          // upload stack's summary of the files that settled since then.
          payload:
            type === EventType.COMMON_UPLOAD_SUCCESS || type === EventType.COMMON_UPLOAD_FAILED
              ? {
                  metadata: {
                    usage: this._usage.drain(),
                    ...this.#uploadReport?.(type === EventType.COMMON_UPLOAD_SUCCESS),
                  },
                }
              : undefined,
        }),
      ),
    );
  }

  /**
   * Lets the upload stack add to each upload's end what it measured. Kept out of this class, so the editor bundle,
   * which ships it without the upload stack, does not carry the measuring code.
   */
  public reportOnUploadEnd(report: (isSuccess: boolean) => UploadReport): void {
    this.#uploadReport = report;
  }

  private get _isEnabled(): boolean {
    return Boolean(this._configController.get('qualityInsights'));
  }

  /**
   * Diff the tracked snapshot against the config controller. Disabled
   * telemetry tracks nothing (v1 parity); a change after the init event sends
   * `CHANGE_CONFIG` with the updated snapshot attached.
   */
  private _trackConfigChange(): void {
    if (!this._isEnabled) {
      return;
    }
    let changed = false;
    for (const key of Object.keys(this._config) as (keyof ConfigType)[]) {
      const value = this._configController.get(key);
      if (this._config[key] !== value) {
        changed = true;
        (this._config as Record<string, unknown>)[key] = value;
      }
    }
    if (changed && this._initialized) {
      this._reportConfigChange();
    }
  }

  /**
   * `CHANGE_CONFIG` reports the snapshot, so it is worth an event only once that
   * snapshot differs from the one telemetry last shipped. The check waits a
   * microtask because the events that carry a config are formatted on one too:
   * a `<uc-config>` seed lands in the `init-solution` already queued ahead of it,
   * and reporting the same values again right behind it says nothing.
   */
  private _reportConfigChange(): void {
    if (this.#configChangePending) {
      return;
    }
    this.#configChangePending = true;
    const lifetime = lifetimeOf(this);
    lifetime.run(
      async () => {
        await Promise.resolve();
        this.#configChangePending = false;
        // `sendEvent` drops it once the ctx is gone or telemetry is off.
        if (this._reportedConfig && this._checkObj(this._reportedConfig, this._sanitizedConfig())) {
          return;
        }
        this.sendEvent({ eventType: InternalEventType.CHANGE_CONFIG });
      },
      (error) => this._log.debug('failed to report a config change', error),
    );
  }

  private _sanitizedConfig(): TelemetryState['config'] {
    // As in v1: the payload leaves the browser, and a configured `authToken` or `secureSignature` would leave with it.
    const config: Record<string, unknown> = redactSecrets(this._config);
    // Not credentials, but the integrator's own: constraints can carry device IDs, which identify the user's hardware;
    // `metadata` is their key/values. Only whether each is set goes out.
    for (const key of ['cameraConstraints', 'metadata'] as const) {
      if (config[key]) {
        config[key] = REDACTED;
      }
    }
    // Ours by id, each of theirs redacted: their ids are theirs, and adding or removing one must still read as a
    // config change, or `change-config` would skip it and the features it reports go stale.
    config.plugins = this._config.plugins.map((plugin) => (isFirstPartyPlugin(plugin.id) ? plugin.id : REDACTED));
    return config as TelemetryState['config'];
  }

  private _formattingPayload(
    body: Pick<TelemetryState, 'eventType'> & Partial<Pick<TelemetryState, 'payload' | 'config' | 'component'>>,
  ): TelemetryState {
    const payload = (body.payload ? { ...body.payload } : {}) as Record<string, unknown>;
    if (payload.activity) {
      payload.activity = undefined;
    }

    const result: Pick<TelemetryState, 'eventType'> & Partial<Pick<TelemetryState, 'payload' | 'config'>> = { ...body };
    if (body.eventType === InternalEventType.INIT_SOLUTION || body.eventType === InternalEventType.CHANGE_CONFIG) {
      result.config = this._sanitizedConfig();
      // Dashboards read only `metadata`, so the features go there; the config snapshot above stays for the rest.
      payload.metadata = {
        ...(payload.metadata as Record<string, unknown> | undefined),
        ...describeFeatures((key) => this._configController.get(key), this._lazyPlugins.get()),
      };
    }

    return {
      ...result,

      appVersion: PACKAGE_VERSION,
      appName: PACKAGE_NAME,
      sessionId: this._sessionId,
      // A caller may attribute an event to its own component (the standalone
      // editor solution does this, since it registers no uploader
      // `solutionName`); otherwise fall back to the registered solution.
      component: body.component ?? this._appInfo.solutionName ?? this._initComponent,
      activity: this._router.currentActivity,
      projectPubkey: this._config.pubkey,
      userAgent: navigator.userAgent,
      eventType: result.eventType,
      eventTimestamp: Date.now(),

      payload: {
        location: location.origin,
        ...payload,
      } as TelemetryState['payload'],
    } as TelemetryState;
  }

  public sendEvent(body: TelemetryEventBody): void {
    // Nothing leaves the uploader once its ctx is destroyed — not even an event a late caller reports.
    const lifetime = lifetimeOf(this);
    if (lifetime.signal.aborted || !this._isEnabled) {
      return;
    }

    if (body.eventType === InternalEventType.INIT_SOLUTION) {
      this._initialized = true;
      if (body.component) {
        this._initComponent = body.component;
      }
    }

    if (EXCLUDED_EVENTS.has(body.eventType)) {
      return;
    }
    // Copied now, while the config waits for the send: event payloads such as `OutputCollectionState` are getters over
    // live state, and read after the yield below they would describe a later moment than the event.
    const eventPayload = body.payload ? { ...body.payload } : undefined;

    lifetime.run(
      async () => {
        // Yield once, then RE-CHECK: a startup event can be emitted from inside `UploaderRegistry.ensure()` — which
        // `<uc-config>` itself triggers, from its own adoption, BEFORE `_seedBuiltInConfig` has applied its
        // attributes. At that instant `qualityInsights` still reads its `true` default, so without this yield an
        // explicit `quality-insights="false"` page still ships its whole startup burst (verified: 5 events on the
        // standalone editor demo). One microtask lands after the seed; the opt-out is then visible and the event is
        // dropped instead of sent. Nothing waits longer than this: no event queues behind another's request, so
        // none is still waiting when the page goes away.
        await Promise.resolve();
        // Also drops events still waiting when the ctx is destroyed.
        if (lifetime.signal.aborted || !this._isEnabled) {
          return;
        }
        // Format AFTER the yield, not at emit time: `controllerReady` sends
        // `init-solution` while the solution element connects — one task before
        // `<uc-config>` has upgraded and seeded its attributes — so a payload built
        // eagerly ships the default config and an empty `projectPubkey`. Building it
        // at send time reports the config the page actually configured.
        const payload = this._formattingPayload({
          eventType: body.eventType,
          payload: eventPayload,
          config: body.config,
          component: body.component,
        });
        // The repeat-event dedup moved down here with it — it has to compare what
        // actually ships, not two different pre-seed snapshots.
        if (this._lastPayload && this._checkObj(this._lastPayload, payload)) {
          return;
        }
        this._lastPayload = payload;
        if (payload.config) {
          this._reportedConfig = payload.config;
        }
        // Not bound to the ctx: an event reported while the uploader was alive is delivered even if it is destroyed
        // meanwhile (a route change right after Done), as `keepalive` delivers it past the page's own end.
        const result = await this._deliver(payload);
        if (!result.ok) {
          this._log.debug('failed to send a telemetry event', result.error);
        }
      },
      // Telemetry is best-effort (often blocked by the page): a failed send is verbose-only noise, not an error.
      (error) => this._log.debug('failed to send a telemetry event', error),
    );
  }

  /** Sends with `keepalive` while the browser takes it, and once more without it the first time it does not. */
  private async _deliver(payload: TelemetryState): ReturnType<TelemetryAPIService['sendEvent']> {
    if (this.#keepalive) {
      const result = await this._telemetryInstance.sendEvent(payload, { keepalive: true });
      // Only a request the browser never sent: a response, even an error one, means it arrived.
      if (result.ok || !isFetchFailure(result.error)) {
        return result;
      }
      this.#keepalive = false;
      // The try again is a new request, and nothing new leaves a destroyed uploader.
      if (lifetimeOf(this).signal.aborted) {
        return result;
      }
    }
    return this._telemetryInstance.sendEvent(payload);
  }

  /**
   * Report an error to telemetry: `context` says what failed (sent as `text`, read by dashboards), `stage` where, and
   * `place` where within it and about which file. The error itself is described by its class, Upload API code and
   * status, its message redacted, and what it wraps (`describeError`). In an uploader the error is grouped with others
   * like it and sent with how often it happened (`ErrorReports`); without one it is sent at once. A failed send is
   * logged on the verbose tier only (see `sendEvent`).
   */
  public sendEventError(
    error: unknown,
    context = 'unknown',
    stage: ErrorStage = 'unknown',
    { operation, details }: ErrorPlace = {},
  ): void {
    // Before reading any collaborator: a destroyed ctx can no longer be read.
    if (lifetimeOf(this).signal.aborted || !this._isEnabled) {
      return;
    }
    const metadata: ErrorMetadata = {
      event: 'error',
      text: `Error in ${context}`,
      stage,
      operation,
      ...describeError(error),
      online: navigator.onLine,
      uptimeMs: Math.round(performance.now() - this.#startedAt),
    };
    if (this.#groupErrors) {
      this.#groupErrors(metadata, details);
    } else {
      this.sendErrorEvent({ ...metadata, count: 1 });
    }
  }

  /** Sends errors through `group` instead of one request each; set by the upload stack (`ErrorReports`). */
  public groupErrors(group: (metadata: ErrorMetadata, details: ErrorDetails | undefined) => void): void {
    this.#groupErrors = group;
  }

  /** Sends one error-event: `count` errors described by `metadata`, with their files' `details` summed. */
  public sendErrorEvent(
    metadata: ErrorMetadata & { count: number; details?: Record<string, Record<string, number>> },
  ): void {
    this.sendEvent({ eventType: InternalEventType.ERROR_EVENT, payload: { metadata } });
  }

  /**
   * Report one of the uploader's own actions (`TelemetryActions`): `node` is the tag of the element that reported it.
   * The list types both the name and its detail, so a new action is added there first.
   */
  public track<K extends TelemetryActionName>(
    event: K,
    node: string | undefined,
    ...[detail]: TelemetryActionArgs<K>
  ): void {
    this.sendActionEvent(event, node, detail);
  }

  /**
   * Report a UI action under any name, untyped. The uploader's own actions go through `track`; this stays for a
   * plugin's file action, which reports under the action's own id.
   */
  public sendActionEvent(event: string, node: string | undefined, extra: Record<string, unknown> = {}): void {
    this.sendEvent({
      eventType: InternalEventType.ACTION_EVENT,
      payload: { metadata: { event, node, ...extra } },
    });
  }

  /**
   * Deeply compares two objects and returns true if they are equal, false otherwise.
   */
  private _checkObj(last: unknown, current: unknown): boolean {
    if (JSON.stringify(last) === JSON.stringify(current)) return true;
    if (typeof last !== 'object' || typeof current !== 'object' || last == null || current == null) return false;
    const lastKeys = Object.keys(last);
    const currentKeys = Object.keys(current);
    if (lastKeys.length !== currentKeys.length) return false;
    for (const key of lastKeys) {
      if (!Object.hasOwn(current, key)) return false;
      if (!this._checkObj((last as Record<string, unknown>)[key], (current as Record<string, unknown>)[key]))
        return false;
    }

    return true;
  }

  public destroy(): void {
    // Runs the config-subscription and bus-observer teardowns. Detaching the bus
    // observer is safe even if the container already disposed the EventBus (its
    // `destroy()` cleared listeners): the returned unsubscribe is an idempotent
    // `Set.delete`.
    this.#disposables.run();
  }
}
