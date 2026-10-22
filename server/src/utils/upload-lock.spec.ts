import {
  CompiledQuery,
  DummyDriver,
  Kysely,
  Logger,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  QueryResult,
} from 'kysely';
import { DB } from 'src/schema/index.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { isUploadLockTimeout, releaseUploadLockIfHeld } from 'src/utils/upload-lock.js';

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

// RUFH-FIX [step 32]: the wait for an upload lock that ended with the lock timeout is the only failed query that the
// query log does not print (issue #6). What the real statement and a real Postgres do is covered in
// test/medium/specs/repositories/database.repository.spec.ts
const uploadId = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const lockStatement = 'SELECT pg_advisory_lock(uuid_hash_extended($1, 0))';
const postgresError = (message: string, code: string) => Object.assign(new Error(message), { code });
const lockTimeout = () => postgresError('canceling statement due to lock timeout', '55P03');
const otherStatements = [
  // the lock of `DatabaseRepository.withLock`
  'SELECT pg_advisory_lock($1)',
  // the lock of the migrations (kysely `PostgresAdapter.acquireMigrationLock`, which sets a lock timeout of its own;
  // shortened)
  'with set_timeout as (...) select pg_advisory_lock(3853314791062309107) from set_timeout',
  // the release of the upload lock
  'SELECT pg_advisory_unlock(uuid_hash_extended($1, 0))',
  'update "asset_upload" set "updatedAt" = $1 where "id" = $2',
  // close to the upload lock statement, but not it
  'SELECT pg_advisory_lock(uuid_hash_extended($1, 0)) ',
  'select pg_advisory_lock(uuid_hash_extended($1, 0))',
  'SELECT pg_advisory_lock(uuid_hash_extended($1, 1))',
];
const otherErrors = [
  postgresError('canceling statement due to statement timeout', '57014'),
  postgresError('deadlock detected', '40P01'),
  postgresError('terminating connection due to administrator command', '57P01'),
  new Error('connection lost'),
];

// what the query log prints for a failed query
const dump = (error: unknown, statement: string) => [
  'Query failed :',
  { durationMs: 12, error, sql: statement, params: [uploadId] },
];

describe('isUploadLockTimeout', () => {
  it('should be true for the upload lock statement that failed with a lock timeout', () => {
    expect(isUploadLockTimeout(lockTimeout(), lockStatement)).toBe(true);
  });

  it.each(otherStatements)('should be false for a lock timeout of another statement: %s', (statement) => {
    expect(isUploadLockTimeout(lockTimeout(), statement)).toBe(false);
  });

  it.each(otherErrors)('should be false for the upload lock statement that failed with another error: %s', (error) => {
    expect(isUploadLockTimeout(error, lockStatement)).toBe(false);
  });

  it('should be false when there is no error', () => {
    expect(isUploadLockTimeout(undefined, lockStatement)).toBe(false);
    expect(isUploadLockTimeout(null, lockStatement)).toBe(false);
  });
});

describe('query log of getKyselyConfig', () => {
  // nothing connects: the database driver opens a connection with the first query, and none is sent here
  const log = getKyselyConfig({ connectionType: 'url', url: 'postgres://localhost/unused' }).log as Logger;
  const failed = (error: unknown, statement: string) =>
    log({ level: 'error', error, query: CompiledQuery.raw(statement, [uploadId]), queryDurationMillis: 12 });
  let print: ReturnType<typeof vitest.spyOn>;

  beforeEach(() => {
    print = vitest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vitest.restoreAllMocks();
  });

  it('should not print the dump for a wait for an upload lock that ended with the lock timeout', async () => {
    await failed(lockTimeout(), lockStatement);

    expect(print).not.toHaveBeenCalled();
  });

  it.each(otherStatements)('should print the dump for a lock timeout of another statement: %s', async (statement) => {
    const error = lockTimeout();

    await failed(error, statement);

    expect(print.mock.calls).toEqual([dump(error, statement)]);
  });

  it.each(otherErrors)(
    'should print the dump for the upload lock statement that failed otherwise: %s',
    async (error) => {
      await failed(error, lockStatement);

      expect(print.mock.calls).toEqual([dump(error, lockStatement)]);
    },
  );

  it('should print nothing for a query that did not fail', async () => {
    await log({ level: 'query', query: CompiledQuery.raw(lockStatement, [uploadId]), queryDurationMillis: 12 });
    await log({ level: 'query', query: CompiledQuery.raw('SELECT 1', []), queryDurationMillis: 12 });

    expect(print).not.toHaveBeenCalled();
  });

  it('should still leave out the duplicate of an asset checksum, as before', async () => {
    const error = Object.assign(new Error('duplicate key value'), { constraint_name: 'UQ_assets_owner_checksum' });

    await failed(error, 'insert into "asset" ("id") values ($1)');

    expect(print).not.toHaveBeenCalled();
  });
});
