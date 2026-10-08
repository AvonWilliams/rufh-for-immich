import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { holdUploadRequest, isUploadAbortNewer, isUploadCompleting } from 'src/utils/upload-abort.js';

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

// RUFH-FIX [step 28]: a held request is "receiving" until its body has ended, then "completing" (issue #40)
describe('holdUploadRequest', () => {
  const startTime = new Date('2026-10-08T12:00:00.000Z');

  it('should keep the request and its start time', () => {
    const req = new PassThrough();

    expect(holdUploadRequest(req, startTime)).toEqual({ req, startTime, phase: 'receiving' });
  });

  it('should be receiving while the request waits and nobody reads it', () => {
    const req = new PassThrough();
    const held = holdUploadRequest(req, startTime);
    req.end('data');

    expect(isUploadCompleting(held)).toBe(false);
  });

  it('should be receiving while data arrives', async () => {
    const req = new PassThrough();
    const held = holdUploadRequest(req, startTime);
    req.write('data');

    await once(req, 'data');

    expect(isUploadCompleting(held)).toBe(false);
  });

  it('should be completing as soon as the body has ended, before the request closes', async () => {
    const req = new PassThrough();
    const held = holdUploadRequest(req, startTime);
    const atEnd = { closed: true, completing: false };
    req.once('end', () => {
      atEnd.closed = req.closed;
      atEnd.completing = isUploadCompleting(held);
    });
    req.resume();
    req.end('data');

    await once(req, 'close');

    expect(atEnd).toEqual({ closed: false, completing: true });
  });

  it('should stay completing after the request has closed', async () => {
    const req = new PassThrough();
    const held = holdUploadRequest(req, startTime);
    req.resume();
    req.end('data');

    await once(req, 'close');

    expect(isUploadCompleting(held)).toBe(true);
  });

  it('should stay receiving when the request closes before its body has ended', async () => {
    const req = new PassThrough();
    const held = holdUploadRequest(req, startTime);
    req.write('da');
    req.destroy();

    await once(req, 'close');

    expect(isUploadCompleting(held)).toBe(false);
  });
});
