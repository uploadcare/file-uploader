import { UploadSource } from '../../utils/UploadSource';
import { inject } from '../di/inject';
import { EventBus, UploaderEventType } from '../EventBus';
import { TelemetryManager } from '../managers/TelemetryManager';

/** Sources of ours. Anything else (a plugin's source, a `source` passed to the JS API) is the integrator's own. */
const KNOWN_SOURCES: ReadonlySet<string> = new Set(Object.values(UploadSource));

/** A file's source as telemetry reports it: ours by name, the integrator's own (or none) as `other`. */
export const reportedSource = (source: string | null): string =>
  source !== null && KNOWN_SOURCES.has(source) ? source : 'other';

/** One file's upload, from its start to its result; `bytes` is the stored size, `null` when it failed. */
type SettledUpload = { startedAt: number; settledAt: number; source: string; bytes: number | null };

/** What an upload's end reports, in `metadata`. Each part is left out when there is nothing to say. */
export type UploadReport = {
  /** The files that settled since the last upload end. */
  batch?: {
    /** Uploaded. */
    files: number;
    /** Failed (a cancelled upload is neither). */
    failed: number;
    /** The uploaded files' sizes, summed. */
    bytes: number;
    /** From the first file's upload start to the last one's result. */
    durationMs: number;
    /** One uploaded file's time, from its upload start (its wait in the queue and its `beforeUpload` hooks included). */
    p50Ms: number;
    /** …and the slowest. */
    maxMs: number;
    /** Files by the source they came from; a source of the integrator's own is `other`. */
    bySource: Record<string, number>;
  };
  /** Once per uploader, on its first successful upload. */
  timings?: {
    /** From the uploader's start to its first file added (a silently added one does not count). */
    firstFileMs: number;
    /** From that file to the first upload that succeeded. */
    firstUploadMs: number;
  };
};

const ms = (from: number, to: number): number => Math.round(to - from);

/**
 * Upload timings for telemetry, on the `performance.now()` clock. `UploadController` reports each upload's result here,
 * with when it started; each upload's end (`common-upload-success`/`-failed`) takes what settled since the last one,
 * summarized into one `batch`. So no file is reported on its own, no request is added, and nothing names a file.
 *
 * Lives in the upload stack, not in `TelemetryManager`, so the editor bundle (which ships the manager but no upload
 * stack) does not carry it. Created with the uploader scope (`ensureUploaderScope`), which is when its clock starts.
 */
export class UploadMetrics {
  @inject(() => EventBus) private readonly _bus!: EventBus;
  @inject(TelemetryManager) private readonly _telemetry!: TelemetryManager;

  readonly #createdAt = performance.now();
  #firstFileAt: number | null = null;
  #timingsReported = false;
  #settled: SettledUpload[] = [];

  public init(): void {
    // No unsubscribe: the bus belongs to this ctx too, and drops its listeners when the ctx goes.
    this._bus.on(UploaderEventType.FILE_ADDED, () => {
      this.#firstFileAt ??= performance.now();
    });
    this._telemetry.reportOnUploadEnd((isSuccess) => this.drain(isSuccess));
  }

  /** A file uploaded; `startedAt` is when its upload started (`performance.now()`). */
  public succeeded(startedAt: number, source: string | null, bytes: number): void {
    this.#settle(startedAt, source, bytes);
  }

  /** A file's upload failed. A cancelled upload is not a result, and is not reported. */
  public failed(startedAt: number, source: string | null): void {
    this.#settle(startedAt, source, null);
  }

  #settle(startedAt: number, source: string | null, bytes: number | null): void {
    this.#settled.push({
      startedAt,
      settledAt: performance.now(),
      source: reportedSource(source),
      bytes,
    });
  }

  /** What settled since the last call, then starts over; and the one-off timings, on the first success. */
  public drain(isSuccess: boolean): UploadReport {
    const files = this.#settled;
    this.#settled = [];
    const report: UploadReport = {};
    if (files.length > 0) {
      const uploaded = files.filter((file): file is SettledUpload & { bytes: number } => file.bytes !== null);
      const durations = uploaded.map((file) => ms(file.startedAt, file.settledAt)).sort((a, b) => a - b);
      const bySource: Record<string, number> = {};
      for (const file of files) bySource[file.source] = (bySource[file.source] ?? 0) + 1;
      report.batch = {
        files: uploaded.length,
        failed: files.length - uploaded.length,
        bytes: uploaded.reduce((sum, file) => sum + file.bytes, 0),
        durationMs: ms(
          Math.min(...files.map((file) => file.startedAt)),
          Math.max(...files.map((file) => file.settledAt)),
        ),
        p50Ms: durations[(durations.length - 1) >> 1] ?? 0,
        maxMs: durations.at(-1) ?? 0,
        bySource,
      };
    }
    if (isSuccess && !this.#timingsReported && this.#firstFileAt !== null) {
      this.#timingsReported = true;
      report.timings = {
        firstFileMs: ms(this.#createdAt, this.#firstFileAt),
        firstUploadMs: ms(this.#firstFileAt, performance.now()),
      };
    }
    return report;
  }
}
