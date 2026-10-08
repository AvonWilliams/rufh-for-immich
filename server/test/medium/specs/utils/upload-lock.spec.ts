import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { DB } from 'src/schema/index.js';
import { releaseUploadLockIfHeld } from 'src/utils/upload-lock.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterEach(() => {
  vitest.restoreAllMocks();
});

const lock = (id: string, connection: Kysely<DB>) =>
  sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(connection);

const unlock = async (id: string, connection: Kysely<DB>) => {
  const { rows } = await sql<{ released: boolean }>`
    SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0)) AS released`.execute(connection);
  return rows[0].released;
};

// true when no session holds the lock; asked from a session of its own, which gives the lock back at once
const isFree = (id: string) =>
  db.connection().execute(async (other) => {
    const { rows } = await sql<{ free: boolean }>`
      SELECT pg_try_advisory_lock(uuid_hash_extended(${id}, 0)) AS free`.execute(other);
    if (rows[0].free) {
      await unlock(id, other);
    }
    return rows[0].free;
  });

// RUFH-FIX [step 30]: the statement of utils/upload-lock.ts against a real Postgres (issue #49)
describe(releaseUploadLockIfHeld.name, () => {
  it('should release the lock when this session holds it', async () => {
    const id = randomUUID();

    await db.connection().execute(async (connection) => {
      await lock(id, connection);
      await expect(isFree(id)).resolves.toBe(false);

      await releaseUploadLockIfHeld(id, connection);

      await expect(isFree(id)).resolves.toBe(true);
      // nothing is left to release
      await expect(unlock(id, connection)).resolves.toBe(false);
    });
  });

  it('should do nothing, and cause no Postgres warning, when this session does not hold the lock', async () => {
    const id = randomUUID();
    const warn = vitest.spyOn(console, 'warn').mockImplementation(() => {});

    await db.connection().execute(async (connection) => {
      await releaseUploadLockIfHeld(id, connection);
      expect(warn).not.toHaveBeenCalled();

      // a plain unlock is what warns, once for each call: the reason for the check in the statement
      await expect(unlock(id, connection)).resolves.toBe(false);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Postgres notice:',
        expect.objectContaining({ severity: 'WARNING', message: "you don't own a lock of type ExclusiveLock" }),
      );
    });
  });

  it('should leave the lock with another session that holds it', async () => {
    const id = randomUUID();
    const warn = vitest.spyOn(console, 'warn').mockImplementation(() => {});

    await db.connection().execute(async (holder) => {
      await lock(id, holder);

      await db.connection().execute((other) => releaseUploadLockIfHeld(id, other));

      expect(warn).not.toHaveBeenCalled();
      await expect(isFree(id)).resolves.toBe(false);
      await expect(unlock(id, holder)).resolves.toBe(true);
    });
  });

  it('should give back one acquire only: the lock is counted', async () => {
    const id = randomUUID();

    await db.connection().execute(async (connection) => {
      await lock(id, connection);
      await lock(id, connection);

      await releaseUploadLockIfHeld(id, connection);

      await expect(isFree(id)).resolves.toBe(false);
      await expect(unlock(id, connection)).resolves.toBe(true);
      await expect(isFree(id)).resolves.toBe(true);
    });
  });

  it('should leave the other locks of the session alone', async () => {
    const id = randomUUID();
    const otherId = randomUUID();
    const serverLock = 987_654_321;

    await db.connection().execute(async (connection) => {
      await lock(id, connection);
      await lock(otherId, connection);
      // the kind of lock that DatabaseRepository.tryLock leaves on a pooled connection
      await sql`SELECT pg_advisory_lock(${serverLock}::bigint)`.execute(connection);

      await releaseUploadLockIfHeld(id, connection);

      await expect(isFree(id)).resolves.toBe(true);
      await expect(isFree(otherId)).resolves.toBe(false);
      await expect(unlock(otherId, connection)).resolves.toBe(true);
      const { rows } = await sql<{ released: boolean }>`
        SELECT pg_advisory_unlock(${serverLock}::bigint) AS released`.execute(connection);
      expect(rows[0].released).toBe(true);
    });
  });

  it('should find the lock for ids whose hash is negative and positive', async () => {
    const ids = Array.from({ length: 50 }, () => randomUUID());

    await db.connection().execute(async (connection) => {
      const { rows } = await sql<{ negative: boolean }>`
        SELECT uuid_hash_extended(id::uuid, 0) < 0 AS negative FROM unnest(${ids}::text[]) AS id`.execute(connection);
      expect(new Set(rows.map((row) => row.negative)).size).toBe(2);

      for (const id of ids) {
        await lock(id, connection);
        await releaseUploadLockIfHeld(id, connection);
        await expect(unlock(id, connection)).resolves.toBe(false);
      }
    });
  });
});
