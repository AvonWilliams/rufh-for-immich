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

// runs the interceptor around a handler and gives back the response it was handed and what the caller gets
const intercept = (handle: CallHandler['handle']) => {
  const res = { setHeader: vitest.fn() };
  const context = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ExecutionContext;
  return { res, result: lastValueFrom(new UploadRetryAfterInterceptor().intercept(context, { handle })) };
};

const failWith = (error: unknown) => intercept(() => throwError(() => error));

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
