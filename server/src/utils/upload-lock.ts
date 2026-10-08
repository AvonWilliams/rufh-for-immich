import { Kysely, sql } from 'kysely';
import { DB } from 'src/schema/index.js';

// RUFH-FIX [step 30]: gives the per-upload lock back when a wait for it has ended with the lock timeout of step 14
// (`DatabaseRepository.acquireUuidLock`, error 55P03), issue #49. "The statement failed with a lock timeout" does not
// mean "the lock was not taken": when the holder releases at the moment the waiter's timeout fires, Postgres has
// already given the lock to the waiter, keeps it there (it belongs to the database session, not to the statement)
// and still fails the statement. The caller answered 503 and skipped its release, the connection went back to the
// pool with the lock, and every later request for that upload, and its cleanup job, got 503 until the process was
// restarted. So after such a timeout, and before the connection goes back to the pool, this runs on the SAME
// connection.
//
// The form: one statement that calls `pg_advisory_unlock` only if `pg_locks` shows that this session holds the lock.
// - not a plain `pg_advisory_unlock`: on a lock that is not held (the usual case after a timeout) it answers false
//   and Postgres sends a WARNING, which the driver prints into the server log, one for every 503.
// - not `pg_advisory_unlock_all` or `DISCARD ALL`: pooled connections hold other session locks on purpose
//   (`DatabaseRepository.tryLock`: nightly jobs, backup, library, version check, integrity, maintenance).
// - it cannot take a lock away from its holder: a session lock can only be released by the session that holds it,
//   and the connection is reserved for this caller alone. The lock was asked for once, so one unlock gives it back.
// - once the statement has failed the session no longer waits for the lock, so it cannot be granted after this.
// The key of `pg_advisory_lock(bigint)` in `pg_locks`: `classid` = the high 32 bits, `objid` = the low 32 bits,
// `objsubid` = 1.
//
// TODO: provisional, like the lock timeout of step 14 itself: mertalev needs to decide the final implementation.
// Alternatives not taken: (1) `pg_try_advisory_lock` in a bounded retry loop instead of the lock timeout (no such
// race at all, but polling, a new interval value, and the waiters lose their order); (3) destroy the connection
// after a timed-out wait, so that the lock ends with its session (a new connection for every 503); (4) a safety net
// in the cleanup job or at start-up (it repairs afterwards; the upload stays unusable until then).
// Limits: a lock that an older build left on a pooled connection stays until that process restarts; if this
// statement itself fails, its error is thrown in place of the 503.
export const releaseUploadLockIfHeld = async (uuid: string, connection: Kysely<DB>): Promise<void> => {
  await sql`
    SELECT pg_advisory_unlock(key.hash)
    FROM (SELECT uuid_hash_extended(${uuid}, 0) AS hash) AS key
    INNER JOIN pg_locks AS held
      ON held.locktype = 'advisory'
      AND held.pid = pg_backend_pid()
      AND held.granted
      AND held.objsubid = 1
      AND held.classid = ((key.hash >> 32) & 4294967295)::oid
      AND held.objid = (key.hash & 4294967295)::oid
  `.execute(connection);
};
