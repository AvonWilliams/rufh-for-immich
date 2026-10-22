import { ServiceUnavailableException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { UPLOAD_LOCK_LIMIT } from 'src/utils/upload-limit.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(DatabaseRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(DatabaseRepository.name, () => {
  describe('withUuidLock', () => {
    // RUFH-FIX [step 14]: a request must not wait forever (and pin a database connection) behind a held upload lock
    it('should give up when the lock is held by another connection for too long', async () => {
      const { ctx, sut } = setup();
      const id = randomUUID();
      const callback = vitest.fn();

      await ctx.database.connection().execute(async (holder) => {
        await sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(holder);
        try {
          await expect(sut.withUuidLock(id, callback)).rejects.toBeInstanceOf(ServiceUnavailableException);
        } finally {
          await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0))`.execute(holder);
        }
      });

      expect(callback).not.toHaveBeenCalled();
      // once the holder is gone the lock can be taken as usual
      await expect(sut.withUuidLock(id, () => Promise.resolve('ok'))).resolves.toBe('ok');
    }, 20_000);

    // RUFH-FIX [step 29]: every caller keeps one pooled connection for its lock and needs a second one for its
    // queries. As many callers as the pool has connections (10) took them all and none could run its query: the
    // whole pool stalled for ever (issue #9). The callbacks give up after 5 s so that the old code fails this test
    // instead of hanging, and gives the connections back.
    it('should not stall the pool when 10 locks for 10 uploads are taken at once', async () => {
      const { ctx, sut } = setup();
      let giveUp!: (value: 'stalled') => void;
      const gaveUp = new Promise<'stalled'>((resolve) => (giveUp = resolve));
      const timer = setTimeout(() => giveUp('stalled'), 5000);
      const query = async () => {
        await sql`SELECT 1`.execute(ctx.database);
        return 'ok' as const;
      };

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => sut.withUuidLock(randomUUID(), () => Promise.race([query(), gaveUp]))),
      );
      clearTimeout(timer);

      const values = results.map((result) => (result.status === 'fulfilled' ? result.value : result.reason));
      expect(values.filter((value) => value === 'stalled')).toHaveLength(0);
      expect(values.filter((value) => value === 'ok')).toHaveLength(UPLOAD_LOCK_LIMIT);
      expect(values.filter((value) => value instanceof ServiceUnavailableException)).toHaveLength(
        10 - UPLOAD_LOCK_LIMIT,
      );
      // every place is free again
      await expect(
        Promise.all(Array.from({ length: UPLOAD_LOCK_LIMIT }, () => sut.withUuidLock(randomUUID(), query))),
      ).resolves.toEqual(Array.from({ length: UPLOAD_LOCK_LIMIT }, () => 'ok'));
    }, 20_000);

    // RUFH-FIX [step 29]: a caller that waits for a lock holds a connection too, so it counts; and its place is free
    // again when the wait ends with the 503 of step 14
    it('should count the callers that wait for a lock, and free their places when the wait times out', async () => {
      const { ctx, sut } = setup();
      const id = randomUUID();
      const callback = vitest.fn();

      await ctx.database.connection().execute(async (holder) => {
        await sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(holder);
        try {
          const waiters = Array.from({ length: UPLOAD_LOCK_LIMIT }, () => sut.withUuidLock(id, callback));
          const settled = Promise.allSettled(waiters);
          // another upload is turned away at once, not after the lock timeout
          const start = Date.now();
          await expect(sut.withUuidLock(randomUUID(), callback)).rejects.toThrow('Too many uploads are running');
          expect(Date.now() - start).toBeLessThan(2000);
          for (const result of await settled) {
            expect(result).toMatchObject({
              status: 'rejected',
              reason: { message: 'Upload is busy, try again later' },
            });
          }
        } finally {
          await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0))`.execute(holder);
        }
      });

      expect(callback).not.toHaveBeenCalled();
      await expect(
        Promise.all(
          Array.from({ length: UPLOAD_LOCK_LIMIT }, () => sut.withUuidLock(randomUUID(), () => Promise.resolve('ok'))),
        ),
      ).resolves.toEqual(Array.from({ length: UPLOAD_LOCK_LIMIT }, () => 'ok'));
    }, 30_000);

    // RUFH-FIX [step 30]: Postgres can grant the lock to a waiter whose wait has just timed out and still fail the
    // statement with 55P03. The caller got the 503 and never released, so its pooled connection kept the lock and
    // the upload answered 503 until a restart (issue #49). Forced here, not left to chance: the waiting backend is
    // paused (`kill -STOP` inside the Postgres container, the test user is a superuser) until its lock timeout has
    // passed, the holder unlocks, which gives the lock to the paused waiter, and the backend goes on.
    it('should not keep a lock that was granted while the wait timed out', async () => {
      const { ctx, sut } = setup();
      const id = randomUUID();
      const callback = vitest.fn();
      const locks = sql<{ pid: number; granted: boolean }>`
        SELECT pid, granted FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 1
          AND classid = ((uuid_hash_extended(${id}, 0) >> 32) & 4294967295)::oid
          AND objid = (uuid_hash_extended(${id}, 0) & 4294967295)::oid`;
      const signal = (name: 'STOP' | 'CONT', pid: number, connection: Kysely<DB>) =>
        sql.raw(`COPY (SELECT 1) TO PROGRAM 'kill -${name} ${pid}'`).execute(connection);

      const waiterPid = await ctx.database.connection().execute(async (holder) => {
        await sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(holder);
        const start = Date.now();
        const waiter = sut.withUuidLock(id, callback);
        waiter.catch(() => {});
        let pid: number | undefined;
        while (pid === undefined) {
          const { rows } = await locks.execute(holder);
          pid = rows.find((row) => !row.granted)?.pid;
        }
        await signal('STOP', pid, holder);
        try {
          // the lock timeout (10 s) passes while the waiter is paused
          await new Promise((resolve) => setTimeout(resolve, 10_500 - (Date.now() - start)));
          await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0))`.execute(holder);
          // the lock now belongs to the waiter, which has not seen its timeout yet
          const { rows } = await locks.execute(holder);
          expect(rows).toEqual([{ pid, granted: true }]);
        } finally {
          await signal('CONT', pid, holder);
        }
        await expect(waiter).rejects.toBeInstanceOf(ServiceUnavailableException);
        await expect(waiter).rejects.toThrow('Upload is busy, try again later');
        return pid;
      });

      expect(callback).not.toHaveBeenCalled();
      // no session holds the lock
      const { rows: held } = await locks.execute(ctx.database);
      expect(held).toEqual([]);
      // and the connection that waited has no lock timeout left on it: all 10 connections of the pool are taken at
      // once, so it is among them
      const sessions: { pid: number; lockTimeout: string }[] = [];
      let free!: () => void;
      const all = new Promise<void>((resolve) => (free = resolve));
      await Promise.all(
        Array.from({ length: 10 }, () =>
          ctx.database.connection().execute(async (connection) => {
            const { rows } = await sql<{ pid: number; lockTimeout: string }>`
              SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS "lockTimeout"`.execute(connection);
            sessions.push(rows[0]);
            if (sessions.length === 10) {
              free();
            }
            await all;
          }),
        ),
      );
      expect(sessions).toContainEqual({ pid: waiterPid, lockTimeout: '0' });
      // the upload can be locked again at once
      await expect(sut.withUuidLock(id, () => Promise.resolve('ok'))).resolves.toBe('ok');
    }, 30_000);

    // RUFH-FIX [step 32]: a wait that ends with the lock timeout is an expected answer (503), not a failed query, but
    // the query log printed it as one: a dump of 22 lines for every such request and no short line (issue #6). Now
    // the repository logs one line with the id of the upload and the query log leaves this one statement out. Every
    // other failed query is still printed in full, another lock timeout too.
    it('should log one line instead of the query dump when the wait times out, and only then', async () => {
      const { ctx, sut } = setup();
      const id = randomUUID();
      const key = 320_000 + Math.floor(Math.random() * 1000);
      const dump = vitest.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vitest.spyOn(LoggingRepository.prototype, 'warn').mockImplementation(() => {});
      const error = vitest.spyOn(LoggingRepository.prototype, 'error').mockImplementation(() => {});

      try {
        await ctx.database.connection().execute(async (holder) => {
          await sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(holder);
          try {
            const failure = await sut.withUuidLock(id, () => Promise.resolve('ok')).catch((error: unknown) => error);
            // the caller gets the error it always got
            expect(failure).toBeInstanceOf(ServiceUnavailableException);
            expect((failure as ServiceUnavailableException).getResponse()).toEqual({
              message: 'Upload is busy, try again later',
              error: 'Service Unavailable',
              statusCode: 503,
            });
          } finally {
            await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0))`.execute(holder);
          }
        });

        expect(dump).not.toHaveBeenCalled();
        // one line, one argument (no stack, no details), with the id of the upload
        expect(warn.mock.calls).toEqual([[expect.stringContaining(id)]]);
        expect(warn.mock.calls[0][0]).not.toContain('\n');
        expect(error).not.toHaveBeenCalled();

        // a lock timeout of another statement (here the lock of `withLock`, with a timeout set by hand)
        await ctx.database.connection().execute(async (holder) => {
          await sql`SELECT pg_advisory_lock(${key})`.execute(holder);
          try {
            await ctx.database.connection().execute(async (waiter) => {
              await sql`SELECT set_config('lock_timeout', '200ms', false)`.execute(waiter);
              try {
                await expect(sql`SELECT pg_advisory_lock(${key})`.execute(waiter)).rejects.toMatchObject({
                  code: '55P03',
                });
              } finally {
                await sql`RESET lock_timeout`.execute(waiter);
              }
            });
          } finally {
            await sql`SELECT pg_advisory_unlock(${key})`.execute(holder);
          }
        });
        // and a failed query that is no lock timeout
        await expect(sql`SELECT 1 / 0`.execute(ctx.database)).rejects.toThrow('division by zero');

        expect(dump.mock.calls).toEqual([
          [
            'Query failed :',
            {
              durationMs: expect.any(Number),
              error: expect.objectContaining({ code: '55P03' }),
              sql: 'SELECT pg_advisory_lock($1)',
              params: [key],
            },
          ],
          [
            'Query failed :',
            {
              durationMs: expect.any(Number),
              error: expect.objectContaining({ code: '22012' }),
              sql: 'SELECT 1 / 0',
              params: [],
            },
          ],
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        vitest.restoreAllMocks();
      }
    }, 30_000);

    it('should free the place of a caller whose callback fails', async () => {
      const { sut } = setup();
      for (let i = 0; i < UPLOAD_LOCK_LIMIT + 1; i++) {
        await expect(sut.withUuidLock(randomUUID(), () => Promise.reject(new Error('request closed')))).rejects.toThrow(
          'request closed',
        );
      }
      await expect(sut.withUuidLock(randomUUID(), () => Promise.resolve('ok'))).resolves.toBe('ok');
    });
  });
});
