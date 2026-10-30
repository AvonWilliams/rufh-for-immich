import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armUploadRequestTimers } from 'src/utils/upload-timer.js';

describe('armUploadRequestTimers', () => {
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

  it('should destroy the request when the idle timeout expires with no data', () => {
    armUploadRequestTimers(req, { idleMs });

    vi.advanceTimersByTime(idleMs);

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('should reset the idle timer on every chunk', () => {
    armUploadRequestTimers(req, { idleMs });

    vi.advanceTimersByTime(idleMs - 1000);
    req.write('x');
    vi.advanceTimersByTime(idleMs - 1000);
    expect(destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  // RUFH-FIX step 85: a part that keeps arriving is never cut, however long it takes; only silence cuts it (issue #95)
  it('should not destroy a request that keeps sending data past 85 seconds', () => {
    armUploadRequestTimers(req, { idleMs });

    for (let i = 0; i < 20; i += 1) {
      vi.advanceTimersByTime(5000);
      req.write('chunk');
    }

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should stop the idle timer when the body ends', async () => {
    armUploadRequestTimers(req, { idleMs });
    const ended = once(req, 'end');

    req.end();
    await ended;
    destroy.mockClear(); // PassThrough auto-destroys after 'end'; only a timer destroy matters here
    vi.advanceTimersByTime(idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should stop the idle timer when the request closes', async () => {
    armUploadRequestTimers(req, { idleMs });
    const closed = once(req, 'close');

    req.destroy();
    await closed;
    destroy.mockClear();
    vi.advanceTimersByTime(idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should not arm when the request is already destroyed', () => {
    req.destroy();
    destroy.mockClear();

    armUploadRequestTimers(req, { idleMs });
    vi.advanceTimersByTime(idleMs);

    expect(destroy).not.toHaveBeenCalled();
  });

  it('should call onExpire with "idle" when the idle timeout expires', () => {
    const onExpire = vi.fn();
    armUploadRequestTimers(req, { idleMs, onExpire });

    vi.advanceTimersByTime(idleMs);

    expect(onExpire).toHaveBeenCalledWith('idle');
  });
});
