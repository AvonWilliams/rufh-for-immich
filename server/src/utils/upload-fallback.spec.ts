import { describe, expect, it, vi } from 'vitest';
import { countUploadFallbacks } from 'src/utils/upload-fallback.js';

const request = (method: string, path: string, headers: Record<string, string> = {}) =>
  ({ method, path, headers }) as any;

describe('countUploadFallbacks', () => {
  it('should count a legacy upload that the app marks as a fallback, by its reason', () => {
    const count = vi.fn();
    const next = vi.fn();

    countUploadFallbacks(count)(
      request('POST', '/api/assets', { 'x-immich-upload-fallback': 'not-supported' }),
      {} as any,
      next,
    );

    expect(count).toHaveBeenCalledWith('not-supported');
    expect(next).toHaveBeenCalledOnce();
  });

  it('should not count a legacy upload without the header, or any other route', () => {
    const count = vi.fn();
    const next = vi.fn();
    const middleware = countUploadFallbacks(count);

    middleware(request('POST', '/api/assets'), {} as any, next);
    middleware(request('PUT', '/api/assets', { 'x-immich-upload-fallback': 'not-supported' }), {} as any, next);
    middleware(request('POST', '/api/upload', { 'x-immich-upload-fallback': 'not-supported' }), {} as any, next);

    expect(count).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('should count a reservation-cap fallback by its own reason', () => {
    const count = vi.fn();

    countUploadFallbacks(count)(
      request('POST', '/api/assets', { 'x-immich-upload-fallback': 'too-many-unfinished' }),
      {} as any,
      vi.fn(),
    );

    expect(count).toHaveBeenCalledWith('too-many-unfinished');
  });

  it('should count an unknown or malformed reason as other, so the metric names stay bounded', () => {
    const count = vi.fn();
    const middleware = countUploadFallbacks(count);

    middleware(request('POST', '/api/assets', { 'x-immich-upload-fallback': 'Something Else!' }), {} as any, vi.fn());
    middleware(request('POST', '/api/assets', { 'x-immich-upload-fallback': 'x'.repeat(200) }), {} as any, vi.fn());

    expect(count.mock.calls).toEqual([['other'], ['other']]);
  });
});
