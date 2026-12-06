import { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import { StorageCore } from 'src/cores/storage.core.js';
import { IntegrityReport } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import type { RufhTables } from 'src/schema/tables/asset-upload.table.js';
import { IntegrityService } from 'src/services/integrity.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

// How Immich's integrity checks treat the file of an unfinished resumable upload. Kept apart from Immich's own
// integrity.service.spec.ts, so that a rebase never has to merge the two.

let defaultDatabase: Kysely<DB>;

const setup = () => {
  return newMediumService(IntegrityService, {
    database: defaultDatabase,
    real: [IntegrityRepository, AssetRepository, ConfigRepository, SystemMetadataRepository, UserRepository],
    mock: [LoggingRepository, EventRepository, StorageRepository, JobRepository, ResourceRepository],
  });
};

// An unfinished upload is a row in `asset_upload` whose file has no asset row yet.
const newUpload = (ctx: ReturnType<typeof setup>['ctx'], ownerId: string, path: string) => {
  return ctx.database
    .withTables<RufhTables>()
    .insertInto('rufh.asset_upload')
    .values({
      ownerId,
      checksum: randomBytes(20),
      size: 1234,
      path,
      originalFileName: 'photo.jpg',
      fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
      fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
    })
    .execute();
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
  StorageCore.setMediaLocation('/path/to/file');
});

describe(IntegrityService.name, () => {
  describe('deleteIntegrityReport', () => {
    // An old report must not let an admin delete a file that an unfinished upload now writes to.
    it('does not delete the file of an unfinished upload', async () => {
      const { sut, ctx } = setup();
      const storage = ctx.getMock(StorageRepository);
      storage.unlink.mockResolvedValue(void 0);

      const {
        result: { id: userId },
      } = await ctx.newUser();

      await newUpload(ctx, userId, '/path/to/upload1');

      const { id } = await ctx.get(IntegrityRepository).create({
        type: IntegrityReport.UntrackedFile,
        path: '/path/to/upload1',
      });

      await sut.deleteIntegrityReport(userId, id);

      expect(storage.unlink).not.toHaveBeenCalled();
      await expect(sut.getIntegrityReport({ type: IntegrityReport.UntrackedFile })).resolves.toEqual({
        items: [],
        nextCursor: undefined,
      });
    });
  });

  describe('handleUntrackedFiles', () => {
    // The file of an unfinished upload is in the upload folder but has no asset row yet.
    it('should not report the file of an unfinished upload', async () => {
      const { sut, ctx } = setup();

      const {
        result: { id: ownerId },
      } = await ctx.newUser();

      await newUpload(ctx, ownerId, '/path/to/upload2');

      await sut.handleUntrackedFiles({
        type: 'asset',
        paths: ['/path/to/upload2', '/path/to/untracked'],
      });

      await expect(
        ctx.get(IntegrityRepository).getIntegrityReport(
          {
            limit: 100,
          },
          IntegrityReport.UntrackedFile,
        ),
      ).resolves.toEqual({
        items: [
          expect.objectContaining({
            path: '/path/to/untracked',
          }),
        ],
        nextCursor: undefined,
      });
    });
  });
});
