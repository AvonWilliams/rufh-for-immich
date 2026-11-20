import type { NextFunction, Request, Response } from 'express';
import { ImmichHeader } from 'src/enum.js';

// RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83).
// RUFH-FIX [step 134]: counts the legacy uploads that the resumable app makes because it could not use the resumable
// path (build-plan S10, issue #67). Only the client knows that a `POST /api/assets` is a fallback, so the app marks it
// with `x-immich-upload-fallback: <reason>`; this middleware counts the marked requests and passes every request on
// unchanged. The legacy route and its service are not touched. A standard client never sends the header and is
// never counted; a standard server ignores the header.
// The reasons the app sends; anything else is counted as `other`, so the metric names stay bounded.
// `too-many-unfinished` is sent only by app builds before step 170 (issue #121); it stays so they are still counted.
const UPLOAD_FALLBACK_REASONS = new Set(['not-supported', 'refused', 'error', 'too-many-unfinished']);

export const countUploadFallbacks =
  (count: (reason: string) => void) => (req: Request, _res: Response, next: NextFunction) => {
    if (req.method === 'POST' && req.path === '/api/assets') {
      const header = req.headers[ImmichHeader.UploadFallback];
      if (typeof header === 'string' && header.length > 0) {
        count(UPLOAD_FALLBACK_REASONS.has(header) ? header : 'other');
      }
    }
    next();
  };
