import type { Readable } from 'node:stream';

// Decides whether an `UploadAbort` event applies to a request that is receiving upload data. The event applies when it
// is newer than the request. An event from this process carries a Date. An event from another API process went through
// `JSON.stringify` in the Redis adapter of socket.io (`serverSideEmit`), so its time arrives as an ISO string;
// `string > Date` is always false, and a request held by another process would never be aborted. The time is converted
// here, on receipt, and the message keeps its old form. A time that cannot be read applies to nothing.
// Both times come from the single database clock (database.repository.ts `now()`), so host-clock skew is not a factor.
export const isUploadAbortNewer = (abortTime: Date | string, startTime: Date): boolean =>
  new Date(abortTime).getTime() > startTime.getTime();

// A request that the upload service holds for an upload, with its phase. It is "receiving" until its body has ended
// and "completing" from then on: it writes out and flushes its file and, when it was the last part, compares the
// checksum and turns the upload into an asset. A HEAD, a DELETE, a new PATCH or an `UploadAbort` event from another API
// process may abort only a request that is still receiving; the caller then waits for the upload lock and sees the
// finished state. This holds because Node closes a request as soon as its body has ended (which takes it off the list
// of running requests) and ignores `destroy()` after that; the phase makes it explicit for the request timers.
// Limit: a request that has received all its bytes but has not emitted 'end' yet still counts as receiving. An abort
// at that moment can lose the answer to the client, not the completion.
// A request for an existing upload is put on the list before its handler's first query, and the database clock that
// orders it against an `UploadAbort` event is read one query later, so `startTime` can be missing for a moment. The
// list's order is the order the requests arrived in, which is what orders them inside one process; the time is needed
// only for an event from another process.
export type HeldUploadRequest = { req: Readable; startTime?: Date; phase: 'receiving' | 'completing' };

// What `registerRequest` puts in the list and what the request it displaced was. The caller aborts the previous
// request once its ownership check has passed.
export type UploadRequestRegistration = { held: HeldUploadRequest; previous?: HeldUploadRequest };

export const holdUploadRequest = (req: Readable, startTime?: Date): HeldUploadRequest => {
  const held: HeldUploadRequest = { req, startTime, phase: 'receiving' };
  req.on('end', () => (held.phase = 'completing'));
  return held;
};

export const isUploadCompleting = ({ phase }: HeldUploadRequest): boolean => phase === 'completing';
