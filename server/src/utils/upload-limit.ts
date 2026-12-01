import { ServiceUnavailableException } from '@nestjs/common';

// RUFH-FIX [step 29]: limits how many callers may be inside the per-upload lock (`DatabaseRepository.withUuidLock`)
// of one process at the same time, holding the lock OR waiting for it (issue #9). Every such caller keeps one pooled
// database connection for the whole request (the lock belongs to a database session) and needs a second one from the
// same pool for each of its queries. POST, PATCH, HEAD and DELETE of `/upload` all take the lock, so 10 of them in
// flight on one API process took every connection: none could run its first query, none gave its connection back,
// and every database route of the process stopped for all clients, standard uploads and the login page included,
// until a restart. The health check (`/server/ping`, no database) stayed green.
// A caller above the limit gets `503` at once, without touching the pool, and the client tries again.
//
// The number:
// - pool: 10 connections per process. `getKyselyConfig` passes no size to `createPostgres`, whose default is
//   `maxConnections = 10`; no setting and no environment variable changes it (a spec compares it with this limit).
// - one caller: 1 connection for the lock, and at most 1 more at a time for its queries (they run one after the
//   other; the completion is one transaction on one connection).
// - so nothing can stall for ever as long as at most 9 callers are inside: one connection is then always free for a
//   query, and a query gives its connection back.
// - 5 leaves half of the pool for those queries and for every other route of the API.
// - the cleanup job takes the same lock in the microservices worker, which has its own pool and its own count. Its
//   queue (`backgroundTask`) runs 5 jobs at a time by default, which fits; above that the extra jobs fail with this
//   error and the next nightly run picks their uploads up again.
//
// TODO: provisional, like the lock timeout of step 14: mertalev needs to decide the final design. Alternatives not
// taken: (b) run the queries of the callback on the reserved connection (one connection per upload and no stall, but
// every repository call inside the lock has to be given the connection); (c) a separate small pool for the upload
// locks (more connections to Postgres); (d) no database session for the lock at all (a lock in Redis, a lease column
// with an expiry time, or `pg_try_advisory_lock`); let the callers above the limit wait in a bounded queue instead
// of answering 503 at once (timers, and a request that waits must be dropped when its client goes away).
// Limits: an upload request keeps its place while its body arrives, so 5 slow uploads make the process answer 503 to
// every other upload request (the rest of the API keeps working); the count is per process, not per user.
// RUFH-FIX [step 31]: on the upload routes this 503 carries a `Retry-After` header, see utils/upload-retry.ts
export const UPLOAD_LOCK_LIMIT = 5;

export type UploadLockLimit = <R>(run: () => Promise<R>) => Promise<R>;

export const createUploadLockLimit = (limit = UPLOAD_LOCK_LIMIT): UploadLockLimit => {
  let inside = 0;
  return async (run) => {
    if (inside >= limit) {
      throw new ServiceUnavailableException('Too many uploads are running, try again later');
    }
    inside++;
    try {
      return await run();
    } finally {
      inside--;
    }
  };
};
