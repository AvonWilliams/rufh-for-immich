import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { createUploadLockLimit } from 'src/utils/upload-limit.js';
import { UPLOAD_RETRY_AFTER_SECONDS, UploadRetryAfterInterceptor } from 'src/utils/upload-retry.js';
import { newTelemetryRepositoryMock } from 'test/repositories/telemetry.repository.mock.js';

// RUFH-FIX [step 158]: the names of the upload controller's handlers, so that the interceptor sees the route a
// failure came from (issue #119)
const handlers = {
  startUpload: () => 'started',
  resumeUpload: () => 'continued',
  statusUpload: () => 'status',
};

// runs the interceptor around a handler and gives back the response it was handed, the telemetry mock and what the
// caller gets
const intercept = (handle: CallHandler['handle'], handler: () => unknown = handlers.startUpload) => {
  const res = { setHeader: vitest.fn() };
  const telemetry = newTelemetryRepositoryMock();
  const context = {
    switchToHttp: () => ({ getResponse: () => res }),
    getHandler: () => handler,
  } as unknown as ExecutionContext;
  return {
    res,
    telemetry,
    result: lastValueFrom(new UploadRetryAfterInterceptor(telemetry as any).intercept(context, { handle })),
  };
};

const failWith = (error: unknown, handler?: () => unknown) => intercept(() => throwError(() => error), handler);

describe('UPLOAD_RETRY_AFTER_SECONDS', () => {
  it('should be a whole number of seconds, and not zero', () => {
    expect(Number.isSafeInteger(UPLOAD_RETRY_AFTER_SECONDS)).toBe(true);
    expect(UPLOAD_RETRY_AFTER_SECONDS).toBeGreaterThan(0);
  });
});

describe(UploadRetryAfterInterceptor.name, () => {
  it('should set Retry-After for the 503 of the lock timeout, and pass the same error on', async () => {
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    const { res, result } = failWith(error);

    await expect(result).rejects.toBe(error);
    expect(res.setHeader).toHaveBeenCalledExactlyOnceWith('Retry-After', UPLOAD_RETRY_AFTER_SECONDS);
  });

  it('should set Retry-After for the 503 of the upload limit, and pass the same error on', async () => {
    // the real error of step 29: a limit of 0 turns every caller away
    const error = await createUploadLockLimit(0)(() => Promise.resolve()).catch((error: unknown) => error);
    expect(error).toMatchObject({ message: 'Too many uploads are running, try again later' });
    const { res, result } = failWith(error);

    await expect(result).rejects.toBe(error);
    expect(res.setHeader).toHaveBeenCalledExactlyOnceWith('Retry-After', UPLOAD_RETRY_AFTER_SECONDS);
  });

  // RUFH-FIX [step 158]: the two lock refusals are thrown outside the service, so this interceptor is the common point
  // that counts them (issue #119)
  it('should count the lock timeout refusal', async () => {
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    const { result, telemetry } = failWith(error);

    await expect(result).rejects.toBe(error);
    expect(telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.failed', 1, {
      attributes: { reason: 'lock-timeout' },
    });
  });

  it('should count the upload limit refusal', async () => {
    const error = await createUploadLockLimit(0)(() => Promise.resolve()).catch((error: unknown) => error);
    const { result, telemetry } = failWith(error);

    await expect(result).rejects.toBe(error);
    expect(telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.failed', 1, {
      attributes: { reason: 'lock-limit' },
    });
  });

  it('should count a lock timeout that comes from a resume', async () => {
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    const { result, telemetry } = failWith(error, handlers.resumeUpload);

    await expect(result).rejects.toBe(error);
    expect(telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.failed', 1, {
      attributes: { reason: 'lock-timeout' },
    });
  });

  // RUFH-FIX [step 158]: the interceptor is class-scoped, so HEAD, DELETE and truncate reach it too. They wait on the
  // same lock but are not upload attempts, so they get the header and no count (issue #119)
  it('should set Retry-After for a handler that is not an upload attempt, and not count the refusal', async () => {
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    const { res, result, telemetry } = failWith(error, handlers.statusUpload);

    await expect(result).rejects.toBe(error);
    expect(res.setHeader).toHaveBeenCalledExactlyOnceWith('Retry-After', UPLOAD_RETRY_AFTER_SECONDS);
    expect(telemetry.api.addToCounter).not.toHaveBeenCalled();
  });

  it('should leave the status and the body of the error alone', async () => {
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    const before = { status: error.getStatus(), response: structuredClone(error.getResponse()) };

    await expect(failWith(error).result).rejects.toBe(error);

    expect({ status: error.getStatus(), response: error.getResponse() }).toEqual(before);
    expect(before).toEqual({
      status: 503,
      response: { message: 'Upload is busy, try again later', error: 'Service Unavailable', statusCode: 503 },
    });
  });

  it.each([
    { name: 'a 400', error: new BadRequestException('Quota has been exceeded!') },
    { name: 'a 500', error: new InternalServerErrorException('Error creating asset') },
    { name: 'an error that is not an HTTP error', error: new Error('connection lost') },
  ])('should not set Retry-After for $name, and pass the same error on', async ({ error }) => {
    const { res, result } = failWith(error);

    await expect(result).rejects.toBe(error);
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it('should not set Retry-After when the handler succeeds, and pass its value on', async () => {
    const { res, result } = intercept(() => of('done'));

    await expect(result).resolves.toBe('done');
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});
