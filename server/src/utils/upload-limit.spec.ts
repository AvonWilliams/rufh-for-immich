import { createPostgres } from '@immich/sql-tools';
import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { UPLOAD_LOCK_LIMIT, createUploadLockLimit } from 'src/utils/upload-limit.js';

// A caller that stays inside until the test lets it go.
const hold = () => {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<string>((resolve, reject) => {
    release = () => resolve('done');
    fail = reject;
  });
  return { run: () => done, release, fail };
};

describe('createUploadLockLimit', () => {
  it('should return what the caller returns', async () => {
    const limit = createUploadLockLimit(2);
    await expect(limit(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('should let as many callers in as the limit says', async () => {
    const limit = createUploadLockLimit(2);
    const first = hold();
    const second = hold();
    const results = [limit(first.run), limit(second.run)];
    first.release();
    second.release();
    await expect(Promise.all(results)).resolves.toEqual(['done', 'done']);
  });

  it('should answer 503 at once to a caller above the limit, without running it', async () => {
    const limit = createUploadLockLimit(2);
    const first = hold();
    const second = hold();
    const results = [limit(first.run), limit(second.run)];
    const third = vitest.fn();

    await expect(limit(third)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(third).not.toHaveBeenCalled();

    first.release();
    second.release();
    await Promise.all(results);
  });

  it('should free the place when the caller has finished', async () => {
    const limit = createUploadLockLimit(1);
    await limit(() => Promise.resolve());
    await expect(limit(() => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('should free the place when the caller fails, and pass the error on', async () => {
    const limit = createUploadLockLimit(1);
    const error = new ServiceUnavailableException('Upload is busy, try again later');
    await expect(limit(() => Promise.reject(error))).rejects.toBe(error);
    await expect(limit(() => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('should free the place when the caller throws before it returns a promise', async () => {
    const limit = createUploadLockLimit(1);
    const error = new Error('thrown');
    await expect(
      limit(() => {
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(limit(() => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('should not free a place for a caller that was turned away', async () => {
    const limit = createUploadLockLimit(1);
    const first = hold();
    const result = limit(first.run);
    await expect(limit(() => Promise.resolve())).rejects.toBeInstanceOf(ServiceUnavailableException);
    // The place of the first caller is still taken.
    await expect(limit(() => Promise.resolve())).rejects.toBeInstanceOf(ServiceUnavailableException);
    first.release();
    await result;
    await expect(limit(() => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('should free exactly one place for each caller that leaves', async () => {
    const limit = createUploadLockLimit(2);
    const first = hold();
    const second = hold();
    const results = [limit(first.run), limit(second.run)];
    first.fail(new Error('request closed'));
    await expect(results[0]).rejects.toThrow('request closed');

    // One place is free again, the other is still taken.
    const third = hold();
    const thirdResult = limit(third.run);
    await expect(limit(() => Promise.resolve())).rejects.toBeInstanceOf(ServiceUnavailableException);

    second.release();
    third.release();
    await Promise.all([results[1], thirdResult]);
  });

  it('should keep a count of its own', async () => {
    const api = createUploadLockLimit(1);
    const microservices = createUploadLockLimit(1);
    const first = hold();
    const result = api(first.run);
    await expect(microservices(() => Promise.resolve('ok'))).resolves.toBe('ok');
    first.release();
    await result;
  });
});

describe('UPLOAD_LOCK_LIMIT', () => {
  it('should be the default limit', async () => {
    const limit = createUploadLockLimit();
    const callers = Array.from({ length: UPLOAD_LOCK_LIMIT }, () => hold());
    const results = callers.map(({ run }) => limit(run));
    await expect(limit(() => Promise.resolve())).rejects.toBeInstanceOf(ServiceUnavailableException);
    for (const { release } of callers) {
      release();
    }
    await Promise.all(results);
  });

  // Every caller inside the limit holds one database connection and needs one more for a query. The pool is created
  // without a size (utils/database.ts), so its size is the default of `createPostgres`. Nothing connects here.
  it('should leave at least half of the default database pool free', async () => {
    const pool = createPostgres();
    try {
      expect(pool.options.max).toBe(10);
      expect(UPLOAD_LOCK_LIMIT).toBeLessThanOrEqual(pool.options.max / 2);
    } finally {
      await pool.end();
    }
  });
});
