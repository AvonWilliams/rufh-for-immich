import type { Readable } from 'node:stream';

// RUFH-FIX [step 27]: decides whether an `UploadAbort` event applies to a request that is receiving upload data
// (issue #24). The event applies when it is newer than the request. An event from this process carries a Date. An
// event from another API process went through `JSON.stringify` in the Redis adapter of socket.io (`serverSideEmit`),
// so its time arrives as an ISO string; `string > Date` is always false, and a request held by another process was
// never aborted. The time is converted here, on receipt, and the message itself stays as it was, so API processes
// with and without this fix understand each other. A time that cannot be read applies to nothing.
// Alternatives not taken: abort for every event from another process (no clocks involved, but it can stop a newer
// request for the same upload); give every request an id and send "abort all but this one" (changes the message);
// send the time as a number (changes the message, and the receiver would still have to read the old form).
// Both times come from the single database clock (database.repository.ts now()), so host-clock skew is not a factor.
export const isUploadAbortNewer = (abortTime: Date | string, startTime: Date): boolean =>
  new Date(abortTime).getTime() > startTime.getTime();

// RUFH-FIX [step 28]: a request that the upload service holds for an upload, with its phase (issue #40, design item
// S8). It is "receiving" until its body has ended and "completing" from then on: it writes out and flushes its file
// and, when it was the last part, compares the checksum and turns the upload into an asset. A HEAD, a DELETE, a new
// PATCH or an `UploadAbort` event from another API process may abort only a request that is still receiving; the
// caller then waits for the upload lock as before and sees the finished state. This was already so, but only because
// Node closes a request as soon as its body has ended (which takes it off the list of running requests) and ignores
// `destroy()` after that. Nothing in the code said so, and the planned request timers need to know the phase.
// Alternatives not taken: keep the request on the list until the lock is released (needs a removal at the end of both
// handlers; the list still drops it on 'close', so the phase is seen only between 'end' and 'close' today); read
// `req.readableEnded` instead of storing a phase; only tests and a comment; run the completion as a job.
// Limit: a request that has received all its bytes but has not emitted 'end' yet still counts as receiving. An abort
// at that moment can lose the answer to the client, not the completion.
// RUFH-FIX [#80]: a request is put on the list before its handler's first database query, and the database clock that
// orders it against an `UploadAbort` event is read one query later, so `startTime` can be missing for a moment. The
// list's order is the order the requests arrived in, which is what orders them inside one process; the time is needed
// only for an event from another process.
export type HeldUploadRequest = { req: Readable; startTime?: Date; phase: 'receiving' | 'completing' };

// RUFH-FIX [#80]: what `registerRequest` puts in the list and what the request it displaced was. The caller aborts the
// previous request once its ownership check has passed.
export type UploadRequestRegistration = { held: HeldUploadRequest; previous?: HeldUploadRequest };

export const holdUploadRequest = (req: Readable, startTime?: Date): HeldUploadRequest => {
  const held: HeldUploadRequest = { req, startTime, phase: 'receiving' };
  req.on('end', () => (held.phase = 'completing'));
  return held;
};

export const isUploadCompleting = ({ phase }: HeldUploadRequest): boolean => phase === 'completing';
