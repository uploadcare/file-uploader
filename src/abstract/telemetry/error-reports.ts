import { inject } from '../di/inject';
import { EventBus, UploaderEventType } from '../EventBus';
import { type ErrorDetails, type ErrorMetadata, TelemetryManager } from '../managers/TelemetryManager';
import type { UploadEntryData } from '../uploadEntrySchema';
import { reportedSource } from './upload-metrics';

/** With no upload running, errors go once none has followed for this long… */
const QUIET_MS = 1000;
/** …or this long after the first of them, whichever comes first. */
const IDLE_MAX_MS = 10_000;
/** While an upload runs, they wait for its end, or this long after the first of them. */
const UPLOADING_MAX_MS = 60_000;

/** One distinct error since the last send: how often it happened, and its files' details summed. */
type ErrorGroup = { metadata: ErrorMetadata; count: number; details: Record<string, Record<string, number>> };

/** What makes two errors the same: where they happened and what they are, not when or on which file. */
const fingerprint = (metadata: ErrorMetadata): string =>
  JSON.stringify([
    metadata.text,
    metadata.stage,
    metadata.operation,
    metadata.errorClass,
    metadata.code,
    metadata.status,
    metadata.error,
    metadata.causeClass,
    metadata.causeError,
  ]);

/** A file's facts for an error's details: its type, size and source. Never its name, uuid or URL. */
export const fileDetails = (
  entry: Pick<UploadEntryData, 'mimeType' | 'fileSize' | 'source'>,
): Pick<ErrorDetails, 'mimeType' | 'bytes' | 'source'> => ({
  mimeType: entry.mimeType,
  bytes: entry.fileSize,
  source: reportedSource(entry.source),
});

/** Error types a validator gives a file when its upload failed: reported as the upload error they come from. */
const UPLOAD_ERROR_TYPES: ReadonlySet<string> = new Set([
  'AUTH_TOKEN_ERROR',
  'UPLOAD_ERROR',
  'NETWORK_ERROR',
  'UNKNOWN_ERROR',
]);
/** Collection error types reported elsewhere: one only says some file failed, the other is the group's own failure. */
const DERIVED_COLLECTION_ERROR_TYPES: ReadonlySet<string> = new Set(['SOME_FILES_HAS_ERRORS', 'GROUP_ERROR']);

/**
 * Groups the errors of an uploader so that one that keeps happening (every file of a batch failing the same way) is
 * sent once, with how often it happened, instead of once per file. `TelemetryManager.sendEventError` hands every error
 * here (`groupErrors`). Each distinct error (by {@link fingerprint}) becomes one error-event with `count`, and with
 * `details`: for each file fact, a count per value (`mime_type`, `source`, `retry`) or the range (`bytes`, `elapsed_ms`).
 *
 * When they go: while an upload runs, at its end (`common-upload-success`/`-failed`), so a batch failing in waves is
 * still one request per distinct error; otherwise once a second passes with no new one, and at most 10 seconds after
 * the first. Pending errors are dropped with the ctx, as every other event is.
 *
 * Lives in the upload stack, so the editor bundle, which ships `TelemetryManager` without it, sends its errors one by
 * one as before. Created with the uploader scope (`ensureUploaderScope`).
 */
export class ErrorReports {
  @inject(() => EventBus) private readonly _bus!: EventBus;
  @inject(TelemetryManager) private readonly _telemetry!: TelemetryManager;

  readonly #groups = new Map<string, ErrorGroup>();
  #firstAt: number | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #uploading = false;

  public init(): void {
    this._telemetry.groupErrors((metadata, details) => this.#add(metadata, details));
    // No unsubscribe: the bus belongs to this ctx too, and drops its listeners when the ctx goes.
    this._bus.on(UploaderEventType.COMMON_UPLOAD_START, () => {
      this.#uploading = true;
      this.#schedule();
    });
    const uploadEnded = () => {
      this.#uploading = false;
      this.flush();
    };
    this._bus.on(UploaderEventType.COMMON_UPLOAD_SUCCESS, uploadEnded);
    this._bus.on(UploaderEventType.COMMON_UPLOAD_FAILED, uploadEnded);
  }

  /**
   * A file or the collection was rejected by validation: not an exception, but what the user sees as an error. Sent by
   * the rule's error type (`FILE_SIZE_EXCEEDED`, `TOO_MANY_FILES`, `CUSTOM_ERROR` for a validator of the integrator's
   * own), never its message, which a custom validator writes and can name the file.
   */
  public rejected(type: string, scope: 'file' | 'collection', details?: ErrorDetails): void {
    if (UPLOAD_ERROR_TYPES.has(type) || (scope === 'collection' && DERIVED_COLLECTION_ERROR_TYPES.has(type))) {
      return;
    }
    this._telemetry.sendEventError(
      { name: 'ValidationError', code: type, message: '' },
      `${scope} validation. Rejected`,
      'validation',
      { operation: `${scope}-rejected`, details },
    );
  }

  /** Sends each distinct error once, with how often it happened, then starts over. */
  public flush(): void {
    clearTimeout(this.#timer);
    for (const { metadata, count, details } of this.#groups.values()) {
      this._telemetry.sendErrorEvent(
        Object.keys(details).length > 0 ? { ...metadata, count, details } : { ...metadata, count },
      );
    }
    this.#groups.clear();
    this.#firstAt = null;
  }

  public destroy(): void {
    clearTimeout(this.#timer);
  }

  #add(metadata: ErrorMetadata, details: ErrorDetails | undefined): void {
    const key = fingerprint(metadata);
    const group = this.#groups.get(key) ?? { metadata, count: 0, details: {} };
    this.#groups.set(key, group);
    group.count += 1;
    for (const [name, value] of Object.entries(details ?? {})) {
      if (value === undefined || value === null) continue;
      const summed = group.details[name] ?? {};
      group.details[name] = summed;
      if (typeof value === 'number') {
        summed.min = Math.min(summed.min ?? value, value);
        summed.max = Math.max(summed.max ?? value, value);
      } else {
        const bucket = String(value);
        summed[bucket] = (summed[bucket] ?? 0) + 1;
      }
    }
    this.#firstAt ??= performance.now();
    this.#schedule();
  }

  #schedule(): void {
    if (this.#firstAt === null) return;
    clearTimeout(this.#timer);
    const now = performance.now();
    const deadline = this.#firstAt + (this.#uploading ? UPLOADING_MAX_MS : IDLE_MAX_MS);
    const at = this.#uploading ? deadline : Math.min(now + QUIET_MS, deadline);
    this.#timer = setTimeout(() => this.flush(), at - now);
  }
}
