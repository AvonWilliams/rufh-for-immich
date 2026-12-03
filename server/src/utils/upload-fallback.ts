import type { NextFunction, Request, Response } from 'express';
import { ImmichHeader } from 'src/enum.js';

// Counts the legacy uploads that the client makes because it could not use the resumable path. Only the client knows
// that a `POST /api/assets` is a fallback, so it marks the request with `x-immich-upload-fallback: <reason>`; this
// middleware counts the marked requests and passes every request on unchanged. The legacy route and its service are
// not touched. A standard client never sends the header and is never counted; a standard server ignores the header.
// The reasons a client may send (the app sends `not-supported`); anything else is counted as `other`, so the metric
// names stay bounded.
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
