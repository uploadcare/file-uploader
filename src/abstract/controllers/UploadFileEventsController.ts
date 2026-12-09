import { inject } from '../di/inject';
import { UploaderEventType } from '../EventBus';
import { EventEmitter } from '../EventEmitter';
import { toOutputFileEntry } from '../outputFileEntry';
import { TypedData } from '../TypedData';
import { ErrorReports, fileDetails } from '../telemetry/error-reports';
import type { Uid } from '../Uid';
import type { UploadEntryData } from '../uploadEntrySchema';

type Entry = TypedData<UploadEntryData>;

/**
 * Per-FILE event emission — the file-scoped half of the collection→events
 * derivation, split out of {@link UploadEventsController}. Pure event dispatch +
 * per-entry finalization; it owns no observers or lifecycle. The coordinator
 * calls these in the exact order the single collection observer dictates, so the
 * documented event ordering is unchanged.
 */
export class UploadFileEventsController {
  @inject(EventEmitter) private readonly _eventEmitter!: EventEmitter;
  // Thunk: `ErrorReports` reaches the event surface back through `TelemetryManager`.
  @inject(() => ErrorReports) private readonly _errorReports!: ErrorReports;

  /** `FILE_ADDED` for a newly added entry (unless it was added silently). */
  public added(entry: Entry): void {
    if (!entry.get('silent')) {
      this._eventEmitter.emit(UploaderEventType.FILE_ADDED, toOutputFileEntry(entry));
    }
  }

  /** Finalize a removed entry's state (abort already done by the collection) and emit `FILE_REMOVED`. */
  public finalizeRemoved(entry: Entry): void {
    entry.setMany({
      isRemoved: true,
      abortController: null,
      isUploading: false,
      uploadProgress: 0,
    });
    this._eventEmitter.emit(UploaderEventType.FILE_REMOVED, toOutputFileEntry(entry));
  }

  /** `FILE_UPLOAD_PROGRESS` for each entry that is actively (non-silently) uploading. */
  public progress(ids: Iterable<Uid>): void {
    this._emitEach(ids, UploaderEventType.FILE_UPLOAD_PROGRESS, ({ isUploading, silent }) => isUploading && !silent);
  }

  /**
   * `FILE_UPLOAD_START` for an entry whose upload starts now (unless it was added silently). Called by
   * `UploadController` where the upload starts rather than from the collection observer: its changes arrive batched,
   * and an upload that finishes inside one batch would never be seen uploading.
   */
  public start(entry: Entry): void {
    // A new attempt: its failure is news even when it repeats the last one.
    this._reportedFailures.delete(entry);
    if (!entry.get('silent')) {
      this._eventEmitter.emit(UploaderEventType.FILE_UPLOAD_START, toOutputFileEntry(entry));
    }
  }

  /** `FILE_UPLOAD_SUCCESS` for each entry that just got `fileInfo` (non-silently). */
  public success(ids: Iterable<Uid>): void {
    this._emitEach(ids, UploaderEventType.FILE_UPLOAD_SUCCESS, ({ fileInfo, silent }) => !!fileInfo && !silent);
  }

  /**
   * The verdict each entry's last `FILE_UPLOAD_FAILED` reported. Validators rerun on every `change`, writing a fresh
   * `errors` array with the same verdict; only `type` and `message` say whether it is a new failure.
   */
  private readonly _reportedFailures = new WeakMap<Entry, string>();

  /**
   * `FILE_UPLOAD_FAILED` for `id` if it has errors it has not reported yet. Returns whether it emitted (the caller
   * pairs a common-failed emit).
   */
  public failed(id: Uid): boolean {
    const entry = TypedData.getByUid<UploadEntryData>(id);
    if (!entry) return false;
    const { errors } = entry.values;
    if (errors.length === 0) {
      this._reportedFailures.delete(entry);
      return false;
    }
    const verdict = JSON.stringify(errors.map(({ type, message }) => [type, message]));
    if (this._reportedFailures.get(entry) === verdict) return false;
    this._reportedFailures.set(entry, verdict);
    this._eventEmitter.emit(UploaderEventType.FILE_UPLOAD_FAILED, toOutputFileEntry(entry));
    const details = fileDetails(entry.values);
    for (const error of errors) {
      this._errorReports.rejected(error.type ?? 'CUSTOM_ERROR', 'file', details);
    }
    return true;
  }

  /** The `cdnUrl` each entry's last `FILE_URL_CHANGED` reported. */
  private readonly _reportedUrls = new WeakMap<Entry, string>();

  /**
   * `FILE_URL_CHANGED` for each id whose `cdnUrl` is set and differs from the one last reported. A URL set inside a
   * flush (`cropPreset`'s initial crop) reaches the observers again on the next one, where v1 reported it once.
   */
  public urlChanged(ids: Iterable<Uid>): void {
    for (const id of ids) {
      const entry = TypedData.getByUid<UploadEntryData>(id);
      const cdnUrl = entry?.get('cdnUrl');
      if (!entry || !cdnUrl || this._reportedUrls.get(entry) === cdnUrl) continue;
      this._reportedUrls.set(entry, cdnUrl);
      this._eventEmitter.emit(UploaderEventType.FILE_URL_CHANGED, { ...toOutputFileEntry(entry), cdnUrl });
    }
  }

  /** Emits `type` with each entry that still exists and passes `shouldEmit`. */
  private _emitEach(
    ids: Iterable<Uid>,
    type: typeof UploaderEventType.FILE_UPLOAD_PROGRESS | typeof UploaderEventType.FILE_UPLOAD_SUCCESS,
    shouldEmit: (values: Readonly<UploadEntryData>) => boolean,
  ): void {
    for (const id of ids) {
      const entry = TypedData.getByUid<UploadEntryData>(id);
      if (entry && shouldEmit(entry.values)) {
        this._eventEmitter.emit(type, toOutputFileEntry(entry));
      }
    }
  }
}
