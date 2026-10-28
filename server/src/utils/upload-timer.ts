import type { Readable } from 'node:stream';

// RUFH-BUILD [S2]: request timers for the receiving phase of a resumable upload (issue #65). A ceiling bounds the
// whole time a request may spend delivering its body; an idle timeout bounds the silence between two chunks. Both
// are armed only while the body is being received and are cleared when it ends or the request closes, so a request
// that is completing is never killed (step 28). On expiry the request is destroyed: the bytes that already arrived
// stay on disk, the write stream closes and flushes, and the upload lock is released only after the stream has
// closed (step 23). RUFH routes only — the legacy POST /api/assets never calls this, because old apps cannot
// resume. This replaces the controller's former hard-coded 30 s socket timeout, so both limits are admin settings.
export const armUploadRequestTimers = (
  req: Readable,
  {
    ceilingMs,
    idleMs,
    onExpire,
  }: { ceilingMs: number; idleMs: number; onExpire?: (reason: 'ceiling' | 'idle') => void },
): void => {
  if (req.destroyed || req.readableEnded) {
    return;
  }

  let idleTimer: NodeJS.Timeout | undefined;

  const clear = (): void => {
    clearTimeout(ceilingTimer);
    clearTimeout(idleTimer);
  };
  const expire = (reason: 'ceiling' | 'idle'): void => {
    clear();
    onExpire?.(reason);
    req.destroy();
  };
  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire('idle'), idleMs);
  };

  // RUFH-FIX step 69: a ceiling of 0 is no ceiling; the idle timeout still applies (conventional uploads, issue #65)
  const ceilingTimer = ceilingMs > 0 ? setTimeout(() => expire('ceiling'), ceilingMs) : undefined;
  req.on('data', armIdle);
  req.once('end', clear);
  req.once('close', clear);
  armIdle();
};
