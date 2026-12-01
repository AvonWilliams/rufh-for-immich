import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  ServiceUnavailableException,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { Observable, tap } from 'rxjs';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';

// RUFH-FIX [step 31]: the two `503` answers of the per-upload lock carry a `Retry-After` header, so that a client
// knows how long to wait before it asks again (issue #6, point 3). They are "Upload is busy, try again later" (the
// wait for the lock ended with the lock timeout of step 14, `DatabaseRepository.acquireUuidLock`) and "Too many
// uploads are running, try again later" (the limit of step 29, utils/upload-limit.ts). Status and body are as before.
// A request that waits behind another one for the same upload gives up after the lock timeout and answers 503 with
// Retry-After, so that waiting requests cannot use up the database connections. Alternative (build-plan document,
// S8): wait without a limit until the finalisation is done.
//
// How the header gets onto the answer: a Nest exception has a status and a body and no headers, and
// `GlobalExceptionFilter` builds the answer from those two alone. It does not remove a header that is already set on
// the response, though. So this interceptor, bound to the upload controller only, sets the header when a handler
// fails with a `ServiceUnavailableException`, and passes the same error on. The two errors above are the only ones
// of that class in the server. The cleanup job takes the same lock outside of any request: it never comes here and
// gets the same error as before.
//
// The value: one number for both answers, in whole seconds (the other form of the header is a date). No measurement
// stands behind 5: it lies between "at once", which would let the clients that were turned away come back in a
// tight loop, and the 10 s that a busy request has already waited on the server.
//
// TODO: provisional, like the lock timeout of step 14 and the limit of step 29: mertalev needs to decide the final
// form. Alternatives not taken: a value for each answer (the busy answer has already waited 10 s, the other one
// comes at once); a value derived from the lock timeout (it would tie two numbers together that mean different
// things); a random part, so that clients do not come back together (a client can add that itself); the header in
// `GlobalExceptionFilter`, read from the exception (a change in a file that every route uses); an exception filter
// on the upload controller (it has to write the answer itself or call the global filter); a wrapper around
// `withUuidLock` in the upload service (four call sites in the service, the first idea in the issue); a class of
// their own for the two errors (exact, but one more hook in `database.repository.ts`).
// Limits: a 503 that is added to these routes later gets the header too; a browser on another origin can read it only
// in development mode, where `enableCors` lists it (with `Upload-Offset`, `Upload-Limit`, `Upload-Complete`,
// `Upload-Length`, `Location` and `Accept-Patch`) in `Access-Control-Expose-Headers` (see `app.common.ts`); a server
// without this change does not send it, so a client must treat the header as optional.
export const UPLOAD_RETRY_AFTER_SECONDS = 5;

@Injectable()
export class UploadRetryAfterInterceptor implements NestInterceptor {
  constructor(private telemetryRepository: TelemetryRepository) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      tap({
        error: (error: unknown) => {
          if (!(error instanceof ServiceUnavailableException)) {
            return;
          }
          res.setHeader('Retry-After', UPLOAD_RETRY_AFTER_SECONDS);
          // RUFH-FIX [step 158]: the two lock refusals are thrown by `DatabaseRepository.acquireUuidLock` and the
          // per-process upload limit, not sent by the service, so this interceptor is the common point that sees
          // them (issue #119). Counting here keeps telemetry out of `database.repository.ts`, a file every test
          // constructs. The messages are the two constants those two paths throw.
          // RUFH-FIX [step 158]: this interceptor is class-scoped, so it also wraps HEAD, DELETE and truncate of the
          // same upload. Those wait behind a completing upload on the same lock and can time out, but they are not
          // upload attempts, so `immich.uploads.failed` must not count them. The header stays on every route.
          const handler = context.getHandler();
          if (handler.name !== 'startUpload' && handler.name !== 'resumeUpload') {
            return;
          }
          if (error.message === 'Upload is busy, try again later') {
            this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
              attributes: { reason: 'lock-timeout' },
            });
          } else if (error.message === 'Too many uploads are running, try again later') {
            this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
              attributes: { reason: 'lock-limit' },
            });
          }
        },
      }),
    );
  }
}

export const UploadRetryAfter = () => UseInterceptors(UploadRetryAfterInterceptor);
