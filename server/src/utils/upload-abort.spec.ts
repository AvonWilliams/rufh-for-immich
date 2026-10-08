import { describe, expect, it } from 'vitest';
import { isUploadAbortNewer } from 'src/utils/upload-abort.js';

describe('isUploadAbortNewer', () => {
  const startTime = new Date('2026-10-08T12:00:00.000Z');
  const earlier = new Date('2026-10-08T11:59:59.999Z');
  const later = new Date('2026-10-08T12:00:00.001Z');

  // what the Redis adapter of socket.io does to an event on its way to another API process
  const overTheWire = (abortTime: Date): string => JSON.parse(JSON.stringify({ abortTime })).abortTime;

  describe('an event from this process (Date)', () => {
    it('should apply when it is newer than the request', () => {
      expect(isUploadAbortNewer(later, startTime)).toBe(true);
    });

    it('should not apply when it is older than the request', () => {
      expect(isUploadAbortNewer(earlier, startTime)).toBe(false);
    });

    it('should not apply when it has the time of the request', () => {
      expect(isUploadAbortNewer(new Date(startTime), startTime)).toBe(false);
    });
  });

  describe('an event from another API process (ISO string)', () => {
    it('should arrive as a string', () => {
      expect(overTheWire(later)).toBe('2026-10-08T12:00:00.001Z');
    });

    it('should apply when it is newer than the request', () => {
      expect(isUploadAbortNewer(overTheWire(later), startTime)).toBe(true);
    });

    it('should not apply when it is older than the request', () => {
      expect(isUploadAbortNewer(overTheWire(earlier), startTime)).toBe(false);
    });

    it('should not apply when it has the time of the request', () => {
      expect(isUploadAbortNewer(overTheWire(startTime), startTime)).toBe(false);
    });
  });

  it('should not apply when the time cannot be read', () => {
    expect(isUploadAbortNewer('not a time', startTime)).toBe(false);
    expect(isUploadAbortNewer(undefined as unknown as string, startTime)).toBe(false);
  });
});
