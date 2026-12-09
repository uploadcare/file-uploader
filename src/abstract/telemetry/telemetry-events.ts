import type { CameraMode } from '../cameraModes';
import type { TabIdValue } from '../config/editorTabs';

/** An action reported by its name alone. */
type NoDetail = Record<string, never>;

/** What the editor's slider shows: the operation or filter, and its value. */
type EditorSelection = { filter: string; value: number } | null;

/** The camera settings a capture was taken with. Never the custom constraints: they can name devices. */
type CaptureDetail = {
  tabId: CameraMode | null;
  hasCustomConstraints: boolean;
  aspectRatio: string;
  resolution: string;
  audioQuality: string;
  audioMode: string;
};

/**
 * Every action the uploader reports to telemetry, by name, with the detail it carries. Each is sent as an
 * `action-event` whose `payload.metadata` holds `event` (the name), `node` (the reporting element's tag) and the
 * detail. Dashboards read only `metadata`, so a name or a detail key here is a contract: add, never rename or remove.
 *
 * A detail never names a file, a user or a device: no file names, uuids, URLs or device ids.
 */
export interface TelemetryActions {
  /** A source button on the start screen: which sources people pick. */
  'select-source': { sourceId: string };
  /** Files picked in an external source (Dropbox, Google Drive, …): which source and how many, never which. */
  'select-external-files': { sourceId: string; filesCount: number };
  /** The URL source's upload button. */
  'upload-from-url': NoDetail;
  /** A file's remove button in the upload list. */
  'remove-file': NoDetail;
  /** The upload list's "Add more". */
  'add-more': NoDetail;
  /** The upload list's "Clear". */
  'clear-all': NoDetail;
  /** A file's edit button, the cloud image editor's file action. */
  'edit-file': { pluginId: 'cloud-image-editor' };
  /** A file action of a plugin of the integrator's own: never its id or the plugin's, which are theirs. */
  'plugin-file-action': NoDetail;

  /** The camera's photo/video tab. */
  'camera-tab-switch': { tabId: CameraMode };
  /** A camera setting picked in its menu. */
  'camera-setting-change': { tabId: CameraMode | null; setting: string; value: string };
  /** A photo taken. */
  'shot-camera': CaptureDetail;
  /** A recording started. */
  'start-camera': CaptureDetail;
  /** A recording stopped. */
  'stop-camera': { tabId: CameraMode | null };
  /** A capture discarded to take another. */
  'retake-camera': { tabId: CameraMode | null };
  /** A capture accepted into the upload list. */
  'accept-camera': { tabId: CameraMode | null };

  /** An editor tab (crop, tuning, filters). */
  'editor-tab-switch': { tabId: TabIdValue };
  /** A crop-tab transform: rotate, flip or mirror, with the value before and after. */
  'editor-transform': { tabId: TabIdValue; operation: string; next: number | boolean; prev: number | boolean };
  /** A tuning operation picked, at its current value. */
  'editor-operation-select': { tabId: TabIdValue; operation: EditorSelection };
  /** A filter picked, at its current value. */
  'editor-filter-select': { tabId: TabIdValue; operation: EditorSelection };
  /** The slider's apply, with the operation it applied. */
  'editor-apply-slider': { tabId: TabIdValue; action: 'apply-slider'; operation: EditorSelection };
  /** The slider's cancel. */
  'editor-cancel-slider': { tabId: TabIdValue; action: 'cancel-slider' };
  /** The editor's apply (done). */
  'editor-apply': { tabId: TabIdValue; action: 'apply' };
  /** The editor's cancel. */
  'editor-cancel': { tabId: TabIdValue; action: 'cancel' };
}

export type TelemetryActionName = keyof TelemetryActions;

/** The camera's own actions, reported through its host. */
export type CameraActionName = Extract<TelemetryActionName, `camera-${string}` | `${string}-camera`>;

/** The editor's own actions, reported through its services. */
export type EditorActionName = Extract<TelemetryActionName, `editor-${string}`>;

/** The detail argument of an action: optional when the action carries none. */
export type TelemetryActionArgs<K extends TelemetryActionName> = TelemetryActions[K] extends NoDetail
  ? [detail?: TelemetryActions[K]]
  : [detail: TelemetryActions[K]];
