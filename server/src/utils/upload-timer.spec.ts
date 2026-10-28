import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armUploadRequestTimers } from 'src/utils/upload-timer.js';

describe('armUploadRequestTimers', () => {
  const ceilingMs = 85_000;
  const idleMs = 30_000;

  let req: PassThrough;
  let destroy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    req = new PassThrough();
    destroy = vi.spyOn(req, 'destroy');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should destroy the request when the ceiling expires', () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });

    vi.advanceTimersByTime(ceilingMs);

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('should destroy the request when the idle timeout expires with no data', () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });

    vi.advanceTimersByTime(idleMs);

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('should reset the idle timer on every chunk', () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });

    vi.advanceTimersByTime(idleMs - 1000);
    req.write('x');
    vi.advanceTimersByTime(idleMs - 1000);
    expect(destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('should not reset the ceiling on chunks, so a slow trickle still trips it', () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });

    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(20_000);
      req.write('x');
    }
    expect(destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('should stop both timers when the body ends', async () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });
    const ended = once(req, 'end');

    req.end();
    await ended;
    destroy.mockClear(); // PassThrough auto-destroys after 'end'; only a timer destroy matters here
    vi.advanceTimersByTime(ceilingMs + idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should stop both timers when the request closes', async () => {
    armUploadRequestTimers(req, { ceilingMs, idleMs });
    const closed = once(req, 'close');

    req.destroy();
    await closed;
    destroy.mockClear();
    vi.advanceTimersByTime(ceilingMs + idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should not arm when the request is already destroyed', () => {
    req.destroy();
    destroy.mockClear();

    armUploadRequestTimers(req, { ceilingMs, idleMs });
    vi.advanceTimersByTime(ceilingMs + idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should call onExpire with "ceiling" when the ceiling expires', () => {
    const onExpire = vi.fn();
    // idle must outlast the ceiling, otherwise the idle timer fires first and reports 'idle'
    armUploadRequestTimers(req, { ceilingMs, idleMs: ceilingMs + 1000, onExpire });

    vi.advanceTimersByTime(ceilingMs);

    expect(onExpire).toHaveBeenCalledWith('ceiling');
  });

  it('should call onExpire with "idle" when the idle timeout expires', () => {
    const onExpire = vi.fn();
    armUploadRequestTimers(req, { ceilingMs, idleMs, onExpire });

    vi.advanceTimersByTime(idleMs);

    expect(onExpire).toHaveBeenCalledWith('idle');
  });

  // RUFH-FIX step 69: a conventional upload keeps the idle guard but has no ceiling (issue #65)
  it('should not arm a ceiling of 0, but keep the idle timeout', () => {
    const onExpire = vi.fn();
    armUploadRequestTimers(req, { ceilingMs: 0, idleMs, onExpire });

    vi.advanceTimersByTime(idleMs - 1);
    req.write('chunk');
    vi.advanceTimersByTime(ceilingMs * 10);
    expect(onExpire.mock.calls).toEqual([['idle']]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('should never cut a ceiling of 0 while data keeps arriving', () => {
    armUploadRequestTimers(req, { ceilingMs: 0, idleMs });

    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(idleMs - 1);
      req.write('chunk');
    }

    expect(destroy).not.toHaveBeenCalled();
  });
});
