import { ServiceUnavailableException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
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
  });
});
