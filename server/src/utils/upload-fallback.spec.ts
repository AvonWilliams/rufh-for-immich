import { describe, expect, it, vi } from 'vitest';
import { countUploadFallbacks } from 'src/utils/upload-fallback.js';

const request = (method: string, path: string, headers: Record<string, string> = {}) =>
  ({ method, path, headers }) as any;

describe('countUploadFallbacks', () => {
  it('should count a legacy upload that the app marks as a fallback, by its reason', () => {
    const count = vi.fn();
    const next = vi.fn();
    let finish!: () => void;
    const res = { statusCode: 200, once: vi.fn((_event, listener) => (finish = listener)) } as any;

    countUploadFallbacks(count)(
      request('POST', '/api/assets', { 'x-immich-upload-fallback': 'not-supported' }),
      res,
      next,
    );

    expect(count).not.toHaveBeenCalled();
    finish();
    expect(count).toHaveBeenCalledWith('not-supported');
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([401, 403])('should not count a fallback rejected by authentication with status %s', (statusCode) => {
    const count = vi.fn();
    let finish!: () => void;
    const res = { statusCode, once: vi.fn((_event, listener) => (finish = listener)) } as any;

    countUploadFallbacks(count)(
      request('POST', '/api/assets', { 'x-immich-upload-fallback': 'not-supported' }),
      res,
      vi.fn(),
    );

    finish();
    expect(count).not.toHaveBeenCalled();
  });

  it('should not count a legacy upload without the header, or any other route', () => {
    const count = vi.fn();
    const next = vi.fn();
    const middleware = countUploadFallbacks(count);
    const res = { once: vi.fn() } as any;

    middleware(request('POST', '/api/assets'), res, next);
    middleware(request('PUT', '/api/assets', { 'x-immich-upload-fallback': 'not-supported' }), res, next);
    middleware(request('POST', '/api/upload', { 'x-immich-upload-fallback': 'not-supported' }), res, next);

    expect(count).not.toHaveBeenCalled();
    expect(res.once).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('should count a reservation-cap fallback by its own reason', () => {
    const count = vi.fn();
    let finish!: () => void;

    countUploadFallbacks(count)(
      request('POST', '/api/assets', { 'x-immich-upload-fallback': 'too-many-unfinished' }),
      { statusCode: 400, once: vi.fn((_event, listener) => (finish = listener)) } as any,
      vi.fn(),
    );

    finish();
    expect(count).toHaveBeenCalledWith('too-many-unfinished');
  });

  it('should count an unknown or malformed reason as other, so the metric names stay bounded', () => {
    const count = vi.fn();
    const middleware = countUploadFallbacks(count);
    const finishes: Array<() => void> = [];
    const res = {
      statusCode: 400,
      once: vi.fn((_event, listener) => {
        finishes.push(listener);
      }),
    } as any;

    middleware(request('POST', '/api/assets', { 'x-immich-upload-fallback': 'Something Else!' }), res, vi.fn());
    middleware(request('POST', '/api/assets', { 'x-immich-upload-fallback': 'x'.repeat(200) }), res, vi.fn());
    for (const finish of finishes) {
      finish();
    }

    expect(count.mock.calls).toEqual([['other'], ['other']]);
  });
});
