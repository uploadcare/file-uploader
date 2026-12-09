import { SecureUploadsController } from '../abstract/controllers/SecureUploadsController';
import { UploadCollectionController } from '../abstract/controllers/UploadCollectionController';
import { UploadController } from '../abstract/controllers/UploadController';
import { UploadEventsController } from '../abstract/controllers/UploadEventsController';
import { ValidationController } from '../abstract/controllers/ValidationController';
import type { ControllerContainer } from '../abstract/di/ControllerContainer';
import { ErrorReports } from '../abstract/telemetry/error-reports';
import { UploadMetrics } from '../abstract/telemetry/upload-metrics';
import { UploaderPublicApi } from '../abstract/UploaderPublicApi';
import { ensurePluginManager } from './ensurePluginManager';
import { ThumbnailController } from './ThumbnailController';

/**
 * Attach the uploader scope to a ctx's container. Idempotent. Resolution order fixes the container's insertion order
 * and so its reverse-order teardown: UploadEvents → Validation → Upload → UploadMetrics → ErrorReports → SecureUploads
 * → PublicApi → Thumbnail → UploadCollection, so the collection observers detach while the collection is still alive.
 * `ThumbnailController` is resolved here rather than by the first thumb so that it starts observing an empty
 * collection: observing one that already has files schedules a membership flush. `UploadMetrics` is resolved here so
 * its clock starts with the uploader, not with the first upload; `ErrorReports`, so it groups the uploader's errors
 * from its first one.
 */
export function ensureUploaderScope(container: ControllerContainer): void {
  if (!container.has(UploadEventsController)) {
    container.get(UploadCollectionController);
    container.get(ThumbnailController);
    container.get(UploaderPublicApi);
    container.get(SecureUploadsController);
    container.get(ErrorReports);
    container.get(UploadMetrics);
    container.get(UploadController);
    container.get(ValidationController);
    container.get(UploadEventsController).observe();
  }
  ensurePluginManager(container);
}
