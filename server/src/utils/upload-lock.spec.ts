import {
  CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  QueryResult,
} from 'kysely';
import { DB } from 'src/schema/index.js';
import { releaseUploadLockIfHeld } from 'src/utils/upload-lock.js';

// What the statement does in Postgres is covered with a real database: test/medium/specs/utils/upload-lock.spec.ts
const setup = (executeQuery: (query: CompiledQuery) => Promise<QueryResult<unknown>>) => {
  class Driver extends DummyDriver {
    override acquireConnection() {
      return Promise.resolve({ executeQuery } as never);
    }
  }
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Driver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
};

describe(releaseUploadLockIfHeld.name, () => {
  const id = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

  it('should send one statement, with the upload id as its only parameter', async () => {
    const queries: CompiledQuery[] = [];
    const db = setup((query) => {
      queries.push(query);
      return Promise.resolve({ rows: [] });
    });

    await expect(releaseUploadLockIfHeld(id, db)).resolves.toBeUndefined();

    expect(queries).toHaveLength(1);
    expect(queries[0].parameters).toEqual([id]);
  });

  it('should unlock the key that acquireUuidLock locks, and only when this session holds it', async () => {
    const queries: CompiledQuery[] = [];
    const db = setup((query) => {
      queries.push(query);
      return Promise.resolve({ rows: [] });
    });

    await releaseUploadLockIfHeld(id, db);

    const text = queries[0].sql.replaceAll(/\s+/g, ' ');
    expect(text).toContain(
      'SELECT pg_advisory_unlock(key.hash) FROM (SELECT uuid_hash_extended($1, 0) AS hash) AS key',
    );
    expect(text).toContain('INNER JOIN pg_locks AS held');
    expect(text).toContain("held.locktype = 'advisory'");
    expect(text).toContain('held.pid = pg_backend_pid()');
    expect(text).toContain('held.granted');
    // never every lock of the session: pooled connections hold other locks on purpose
    expect(text).not.toContain('unlock_all');
    expect(text.toUpperCase()).not.toContain('DISCARD');
  });

  it('should pass an error of the database on', async () => {
    const db = setup(() => Promise.reject(new Error('connection lost')));

    await expect(releaseUploadLockIfHeld(id, db)).rejects.toThrow('connection lost');
  });
});
