import { NestExpressApplication } from '@nestjs/platform-express';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { countUploadFallbacks } from 'src/utils/upload-fallback.js';

// What the resumable upload adds to the Express app. `configureExpress` (app.common.ts) calls these, so Immich's own
// setup keeps one line for each.

// The resumable-upload protocol returns its state in headers. A browser client on another origin (the dev web app runs
// on its own port) can read them only when the server lists them in CORS; otherwise the browser gets the answer but not
// these headers. Native and same-origin clients do not use CORS.
export const UPLOAD_EXPOSED_HEADERS = [
  'Upload-Offset',
  'Upload-Limit',
  'Upload-Complete',
  'Upload-Length',
  'Retry-After',
  'Location',
  'Accept-Patch',
];

// Counts the legacy uploads that a client makes as a fallback when it cannot use the resumable protocol. API only: the
// maintenance app provides no telemetry repository and has no upload routes. See utils/upload-fallback.ts.
export const useUploadFallbackCounter = async (app: NestExpressApplication) => {
  const telemetry = app.get(TelemetryRepository);
  const logger = await app.resolve(LoggingRepository);
  logger.setContext('UploadFallback');
  app.use(
    countUploadFallbacks((reason) => {
      telemetry.api.addToCounter(`immich.uploads.legacy_fallbacks.${reason}`, 1);
      logger.log(`Legacy upload made as a fallback from the resumable upload: ${reason}`);
    }),
  );
};
