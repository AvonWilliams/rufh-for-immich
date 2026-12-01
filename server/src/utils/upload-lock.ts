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

// RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83).
// RUFH-FIX [step 32]: tells the query log (`getKyselyConfig` in utils/database.ts) that a failed query is a wait for
// a per-upload lock that ended with the lock timeout of step 14 (issue #6, point 2). That wait is an expected event:
// the request answers `503 "Upload is busy, try again later"` and the client tries again. The query log printed it
// like a broken query, with `console.error`: 22 lines for every such request (the error with its stack, the
// statement, the id), and there was no short line anywhere; the 503 itself is only a debug line. Clients that retry
// behind one busy upload filled the log with it. Now the query log leaves this one event out, and
// `DatabaseRepository.acquireUuidLock` writes one line with the id of the upload instead, at `warn`: a lock that
// stays busy is something an operator has to see with the default log level, as the dump was.
//
// Both conditions must hold, the error code alone is not enough: Postgres answers 55P03 to every statement that
// gives up waiting for a lock. The migrations take their lock with a lock timeout of their own (one hour, kysely
// `PostgresAdapter.acquireMigrationLock`), and an operator can set `lock_timeout` on the database or on the role.
// Those failures, and every other failed query, are printed in full as before.
// The text is the statement of `acquireUuidLock` as the query log sees it. If the statement is changed there and
// not here, the dump comes back next to the short line, so nothing is hidden, and a test on a real Postgres fails
// (test/medium/specs/repositories/database.repository.spec.ts).
//
// TODO: provisional, like the lock timeout of step 14 itself: mertalev needs to decide the final form.
// Alternatives not taken: leave every 55P03 out of the query log (shorter, but it hides the lock timeout of a
// migration and of any other statement); `pg_try_advisory_lock` in a bounded retry loop, so that no statement fails
// at all (alternative (1) above); the short line at `debug` (an install with the default log level would no longer
// see that an upload is stuck); leave the dump (the only trace so far, but 22 lines for an answer that is no fault).
// Limit: there is still one line for every such 503, so many retries are many lines.
const LOCK_NOT_AVAILABLE = '55P03';
const UPLOAD_LOCK_STATEMENT = 'SELECT pg_advisory_lock(uuid_hash_extended($1, 0))';

export const isUploadLockTimeout = (error: unknown, statement: string): boolean =>
  (error as { code?: string })?.code === LOCK_NOT_AVAILABLE && statement === UPLOAD_LOCK_STATEMENT;
