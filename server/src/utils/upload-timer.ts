import type { Readable } from 'node:stream';

// RUFH-BUILD [S2]: request timer for the receiving phase of a resumable upload. An idle timeout bounds the
// silence between two chunks. It is armed only while the body is being received and is cleared when it ends or the
// request closes, so a request that is completing is never killed. On expiry the request is destroyed: the
// bytes that already arrived stay on disk, the write stream closes and flushes, and the upload lock is released only
// After the stream has closed. A request that keeps sending data is never cut, however long
// It takes. RUFH routes only — the legacy POST /api/assets never calls this, because old apps cannot
// resume. This replaces the controller's former hard-coded 30 s socket timeout, so the limit is an admin setting.
export const armUploadRequestTimers = (
  req: Readable,
  { idleMs, onExpire }: { idleMs: number; onExpire?: (reason: 'idle') => void },
): void => {
  if (req.destroyed || req.readableEnded) {
    return;
  }

  let idleTimer: NodeJS.Timeout | undefined;

  const clear = (): void => {
    clearTimeout(idleTimer);
  };
  const expire = (reason: 'idle'): void => {
    clear();
    onExpire?.(reason);
    req.destroy();
  };
  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire('idle'), idleMs);
  };

  req.on('data', armIdle);
  req.once('end', clear);
  req.once('close', clear);
  armIdle();
};
