import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  SharedLinkType,
} from 'src/enum.js';
import { AssetUploadRepository, type UploadCaps } from 'src/repositories/asset-upload.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import type { RufhTables } from 'src/schema/tables/asset-upload.table.js';
import { BaseService } from 'src/services/base.service.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';
import { ASSET_UPLOAD_CHECKSUM_CONSTRAINT } from 'src/utils/upload-database.js';
import { newMediumAssetUploadRepository } from 'test/asset-upload.utils.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: newMediumAssetUploadRepository(ctx.database) };
};

const newUpload = (ownerId: string) => {
  const id = randomUUID();
  return {
    id,
    ownerId,
    checksum: randomBytes(20),
    size: 1234,
    path: `/data/upload/${ownerId}/ab/cd/${id}.jpg`,
    originalFileName: 'photo.jpg',
    fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
    fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
  };
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

const getQuota = async (ctx: ReturnType<typeof setup>['ctx'], userId: string) => {
  const user = await ctx.database
    .selectFrom('user')
    .select('quotaUsageInBytes')
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  return Number(user.quotaUsageInBytes);
};

const countAssets = async (ctx: ReturnType<typeof setup>['ctx'], ownerId: string) => {
  const assets = await ctx.database.selectFrom('asset').select('id').where('ownerId', '=', ownerId).execute();
  return assets.length;
};

// Helpers for the cap tests below.
const capLimits = (overrides: Partial<UploadCaps> = {}): UploadCaps => ({
  maxOpenPerUser: 1000,
  maxBytesPerUser: 2 ** 50,
  maxOpenPerLink: 1000,
  maxBytesPerLink: 2 ** 50,
  ...overrides,
});

const newLinkRow = async (ctx: ReturnType<typeof setup>['ctx'], userId: string) => {
  const link = await ctx.database
    .insertInto('shared_link')
    .values({ userId, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
    .returning('id')
    .executeTakeFirstOrThrow();
  return link.id;
};

const countUploads = async (ctx: ReturnType<typeof setup>['ctx'], ownerId: string) => {
  const rows = await ctx.database
    .withTables<RufhTables>()
    .selectFrom('rufh.asset_upload as asset_upload')
    .select('id')
    .where('ownerId', '=', ownerId)
    .execute();
  return rows.length;
};

// The `streamStale` tests later in this file count every row, so each cap test takes its rows away.
const removeAll = async (sut: AssetUploadRepository, ctx: ReturnType<typeof setup>['ctx'], ownerId: string) => {
  const rows = await ctx.database
    .withTables<RufhTables>()
    .selectFrom('rufh.asset_upload as asset_upload')
    .select('id')
    .where('ownerId', '=', ownerId)
    .execute();
  for (const row of rows) {
    await sut.remove(row.id, ownerId);
  }
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

// An unfinished upload is a row in `asset_upload` and becomes an asset only when `complete` runs. Its size is
// reserved against the quota by `create`. These tests prove against a real Postgres that nothing shows up in `asset`
// before `complete`.
describe(AssetUploadRepository.name, () => {
  describe('create', () => {
    it('should store the upload without creating an asset and reserve the quota', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);

      await expect(sut.create(upload)).resolves.toBe('created');

      await expect(sut.get(upload.id, user.id)).resolves.toEqual({
        path: upload.path,
        size: upload.size,
        checksum: upload.checksum,
        fileModifiedAt: upload.fileModifiedAt,
        createdAt: expect.any(Date),
        // `get` also reads `updatedAt`, the last-activity column the remaining-lifetime answer counts from.
        updatedAt: expect.any(Date),
        // `get` also reads the motion video for the completion check; this fixture does not set one.
        livePhotoVideoId: null,
        // `get` also reads the items the completion writes; this fixture has none.
        metadata: null,
      });
      await expect(sut.getByChecksum(user.id, upload.checksum)).resolves.toEqual({
        id: upload.id,
        path: upload.path,
        updatedAt: expect.any(Date),
      });
      await expect(countAssets(ctx, user.id)).resolves.toBe(0);
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);

      const assetRepository = ctx.get(AssetRepository);
      await expect(assetRepository.getUploadAssetIdByChecksum(user.id, upload.checksum)).resolves.toBeUndefined();
      await expect(assetRepository.getByChecksums(user.id, [upload.checksum])).resolves.toEqual([]);
    });

    it('should not return the upload of another user', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      await expect(sut.get(upload.id, other.id)).resolves.toBeUndefined();
      await expect(sut.getByChecksum(other.id, upload.checksum)).resolves.toBeUndefined();
    });

    it('should reject a second upload with the same owner and checksum', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      await expect(sut.create({ ...newUpload(user.id), checksum: upload.checksum })).rejects.toMatchObject({
        constraint_name: ASSET_UPLOAD_CHECKSUM_CONSTRAINT,
      });
      // The same file from another user is a different upload.
      await expect(sut.create({ ...newUpload(other.id), checksum: upload.checksum })).resolves.toBe('created');
    });

    // An expected duplicate start is not a broken query, so no query dump is printed, like the asset table's checksum
    // constraint.
    it('should not print the query dump for a duplicate upload, and only for it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      const dump = vitest.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await expect(sut.create({ ...newUpload(user.id), checksum: upload.checksum })).rejects.toMatchObject({
          constraint_name: ASSET_UPLOAD_CHECKSUM_CONSTRAINT,
        });
        expect(dump).not.toHaveBeenCalled();

        // Another failed statement still prints in full.
        await expect(sql`SELECT 1 / 0`.execute(ctx.database)).rejects.toThrow('division by zero');
        expect(dump).toHaveBeenCalledTimes(1);
        expect(dump.mock.calls[0][0]).toBe('Query failed :');
      } finally {
        dump.mockRestore();
      }
    });

    // A second start of a file that is already being uploaded reaches the checksum constraint, and so the address of
    // the existing upload, before the quota is asked.
    it('should raise the checksum constraint, not refuse for quota, for a duplicate when the quota is nearly full', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser({ quotaSizeInBytes: 2 * 1234 - 1 });
      const first = newUpload(user.id);
      await expect(sut.create(first)).resolves.toBe('created');

      await expect(sut.create({ ...newUpload(user.id), checksum: first.checksum })).rejects.toMatchObject({
        constraint_name: ASSET_UPLOAD_CHECKSUM_CONSTRAINT,
      });
      await expect(getQuota(ctx, user.id)).resolves.toBe(1234);

      await sut.remove(first.id, user.id);
    });

    it('should still refuse a new file over quota and leave no row', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser({ quotaSizeInBytes: 2 * 1234 - 1 });
      const first = newUpload(user.id);
      await sut.create(first);
      const second = newUpload(user.id);

      await expect(sut.create(second)).resolves.toBe('quota-exceeded');

      await expect(sut.get(second.id, user.id)).resolves.toBeUndefined();
      await expect(getQuota(ctx, user.id)).resolves.toBe(1234);
      await sut.remove(first.id, user.id);
    });

    it('should refuse to create the upload and reserve nothing when over quota', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser({ quotaSizeInBytes: 1000 });
      const upload = newUpload(user.id); // size 1234 > 1000

      await expect(sut.create(upload)).resolves.toBe('quota-exceeded');

      await expect(sut.get(upload.id, user.id)).resolves.toBeUndefined();
      await expect(countAssets(ctx, user.id)).resolves.toBe(0);
      await expect(getQuota(ctx, user.id)).resolves.toBe(0);
    });

    it('should reserve the size against the quota even when the quota is unlimited', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser(); // quotaSizeInBytes null = unlimited
      const upload = newUpload(user.id);

      await expect(sut.create(upload)).resolves.toBe('created');

      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);
    });
  });

  // An upload records the shared link that started it, and survives the link's deletion with the link cleared and the
  // flag kept, so the cleanup can still find and cancel it. A caller cannot hold an unbounded number of unfinished
  // uploads, or bytes, per user or per link. The caps are checked under the owner lock, inside the same transaction as
  // the insert.
  describe('caps', () => {
    it('should refuse the third open upload of a user and reserve nothing', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const cap = capLimits({ maxOpenPerUser: 2 });
      await sut.create(newUpload(user.id), cap);
      await sut.create(newUpload(user.id), cap);

      await expect(sut.create(newUpload(user.id), cap)).resolves.toBe('too-many-unfinished-uploads');

      await expect(countUploads(ctx, user.id)).resolves.toBe(2);
      await expect(getQuota(ctx, user.id)).resolves.toBe(2 * 1234);
      await removeAll(sut, ctx, user.id);
    });

    it('should cap the open uploads of one link without capping the owner or another link', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const linkA = await newLinkRow(ctx, user.id);
      const linkB = await newLinkRow(ctx, user.id);
      const cap = capLimits({ maxOpenPerLink: 1 });
      const byGuest = (linkId: string) => ({ ...newUpload(user.id), sharedLinkId: linkId, startedByLink: true });

      await sut.create(byGuest(linkA), cap);
      await expect(sut.create(byGuest(linkA), cap)).resolves.toBe('too-many-unfinished-uploads');

      // The owner's own uploads, and the other link's, are not counted against this link.
      await expect(sut.create(newUpload(user.id), cap)).resolves.toBe('created');
      await expect(sut.create(byGuest(linkB), cap)).resolves.toBe('created');
      await expect(countUploads(ctx, user.id)).resolves.toBe(3);
      await removeAll(sut, ctx, user.id);
    });

    // A guest must not be able to use up the owner's own allowance: the resumable app has no other path on a 429.
    it('should count the uploads guests started apart from the ones the owner started', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const cap = capLimits({ maxOpenPerUser: 2 });
      const byGuest = async () => ({
        ...newUpload(user.id),
        sharedLinkId: await newLinkRow(ctx, user.id),
        startedByLink: true,
      });

      // Two guests, each through its own link, fill the allowance of all guests together.
      await expect(sut.create(await byGuest(), cap)).resolves.toBe('created');
      await expect(sut.create(await byGuest(), cap)).resolves.toBe('created');
      await expect(sut.create(await byGuest(), cap)).resolves.toBe('too-many-unfinished-uploads');

      // The owner still has all of its own.
      await expect(sut.create(newUpload(user.id), cap)).resolves.toBe('created');
      await expect(sut.create(newUpload(user.id), cap)).resolves.toBe('created');
      await expect(sut.create(newUpload(user.id), cap)).resolves.toBe('too-many-unfinished-uploads');

      await expect(countUploads(ctx, user.id)).resolves.toBe(4);
      await removeAll(sut, ctx, user.id);
    });

    it('should cap the reserved bytes of a user and of a link', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const first = newUpload(user.id);
      const userCap = capLimits({ maxBytesPerUser: first.size });
      await sut.create(first, userCap);
      await expect(sut.create(newUpload(user.id), userCap)).resolves.toBe('too-many-unfinished-uploads');

      const link = await newLinkRow(ctx, user.id);
      const guest = { ...newUpload(user.id), sharedLinkId: link, startedByLink: true };
      const linkCap = capLimits({ maxBytesPerLink: guest.size });
      await sut.create(guest, linkCap);
      await expect(
        sut.create({ ...newUpload(user.id), sharedLinkId: link, startedByLink: true }, linkCap),
      ).resolves.toBe('too-many-unfinished-uploads');

      await expect(countUploads(ctx, user.id)).resolves.toBe(2);
      await removeAll(sut, ctx, user.id);
    });

    it('should let exactly the cap through when eight starts race', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const cap = capLimits({ maxOpenPerUser: 3 });

      const results = await Promise.all(Array.from({ length: 8 }, () => sut.create(newUpload(user.id), cap)));

      expect(results.filter((result) => result === 'created')).toHaveLength(3);
      expect(results.filter((result) => result === 'too-many-unfinished-uploads')).toHaveLength(5);
      await expect(countUploads(ctx, user.id)).resolves.toBe(3);
      await removeAll(sut, ctx, user.id);
    });

    // A second start at the cap is a duplicate: it must reach the checksum constraint and be answered with the address
    // of the existing upload, not with the cap answer.
    it('should still throw the checksum constraint for a duplicate at the cap', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const cap = capLimits({ maxOpenPerUser: 1 });
      const first = newUpload(user.id);
      await sut.create(first, cap);

      await expect(sut.create({ ...newUpload(user.id), checksum: first.checksum }, cap)).rejects.toMatchObject({
        constraint_name: ASSET_UPLOAD_CHECKSUM_CONSTRAINT,
      });
      await removeAll(sut, ctx, user.id);
    });
  });

  describe('shared link', () => {
    it('should keep the upload and clear its link when the shared link is deleted', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const sharedLink = await ctx.database
        .insertInto('shared_link')
        .values({ userId: user.id, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
        .returning('id')
        .executeTakeFirstOrThrow();
      const upload = { ...newUpload(user.id), sharedLinkId: sharedLink.id, startedByLink: true };
      await sut.create(upload);

      await ctx.database.deleteFrom('shared_link').where('id', '=', sharedLink.id).execute();

      const row = await ctx.database
        .withTables<RufhTables>()
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['sharedLinkId', 'startedByLink'])
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ sharedLinkId: null, startedByLink: true });

      // An upload of a deleted link is listed by `streamStale`, whose tests count every row.
      await sut.remove(upload.id, user.id);
    });

    // A guest reaches only the uploads its own link started; the owner reaches all of them.
    it('should scope get and getByChecksum to the shared link that started the upload', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const newLink = () =>
        ctx.database
          .insertInto('shared_link')
          .values({ userId: user.id, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
          .returning('id')
          .executeTakeFirstOrThrow();
      const linkA = await newLink();
      const linkB = await newLink();
      const byGuest = { ...newUpload(user.id), sharedLinkId: linkA.id, startedByLink: true };
      const byOwner = newUpload(user.id);
      await sut.create(byGuest);
      await sut.create(byOwner);

      expect(await sut.get(byGuest.id, user.id, linkA.id)).toBeDefined();
      expect(await sut.get(byGuest.id, user.id)).toBeDefined();
      expect(await sut.get(byGuest.id, user.id, linkB.id)).toBeUndefined();
      expect(await sut.get(byOwner.id, user.id, linkA.id)).toBeUndefined();
      expect(await sut.get(byOwner.id, user.id)).toBeDefined();

      expect(await sut.getByChecksum(user.id, byGuest.checksum, linkA.id)).toEqual(
        expect.objectContaining({ id: byGuest.id }),
      );
      expect(await sut.getByChecksum(user.id, byGuest.checksum)).toEqual(expect.objectContaining({ id: byGuest.id }));
      expect(await sut.getByChecksum(user.id, byGuest.checksum, linkB.id)).toBeUndefined();
      expect(await sut.getByChecksum(user.id, byOwner.checksum, linkA.id)).toBeUndefined();
    });

    it('should not mark an upload started without a shared link', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      const row = await ctx.database
        .withTables<RufhTables>()
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['sharedLinkId', 'startedByLink'])
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ sharedLinkId: null, startedByLink: false });
    });
  });

  describe('complete', () => {
    // The service moves the file out of the partials folder first and passes the path it moved it to.
    it('should create the asset at the path it is given, not at the path of the unfinished file', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = { ...newUpload(user.id), path: `/data/rufh-partial/${user.id}/ab/cd/photo.jpg` };
      await sut.create(upload);

      const asset = await sut.complete(upload.id, AssetType.Image, user.id, undefined, '/data/upload/final.jpg');

      expect(asset).toMatchObject({ id: upload.id, originalPath: '/data/upload/final.jpg' });
    });

    it('should turn the upload into an asset and keep the reserved quota', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = { ...newUpload(user.id), isFavorite: true, iCloudId: 'icloud-1' };
      await sut.create(upload);

      const asset = await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      expect(asset).toMatchObject({
        id: upload.id,
        ownerId: user.id,
        libraryId: null,
        checksum: upload.checksum,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        originalPath: upload.path,
        originalFileName: upload.originalFileName,
        fileCreatedAt: upload.fileCreatedAt,
        fileModifiedAt: upload.fileModifiedAt,
        localDateTime: upload.fileCreatedAt,
        type: AssetType.Image,
        isFavorite: true,
        livePhotoVideoId: null,
        status: AssetStatus.Active,
        visibility: AssetVisibility.Timeline,
      });
      await expect(sut.get(upload.id, user.id)).resolves.toBeUndefined();
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);

      const exif = await ctx.database
        .selectFrom('asset_exif')
        .select('fileSizeInByte')
        .where('assetId', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(Number(exif.fileSizeInByte)).toBe(upload.size);

      const metadata = await ctx.database
        .selectFrom('asset_metadata')
        .select(['key', 'value'])
        .where('assetId', '=', upload.id)
        .execute();
      expect(metadata).toEqual([{ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'icloud-1' } }]);
    });

    // Like the legacy upload, the asset is created with the visibility the client sent.
    it('should create the asset with the visibility stored on the upload', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = { ...newUpload(user.id), visibility: AssetVisibility.Hidden };
      await sut.create(upload);

      const asset = await sut.complete(upload.id, AssetType.Video, user.id, undefined, upload.path);

      expect(asset).toMatchObject({ id: upload.id, visibility: AssetVisibility.Hidden });
      const stored = await ctx.database
        .selectFrom('asset')
        .select('visibility')
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(stored).toEqual({ visibility: AssetVisibility.Hidden });
    });

    it('should create the asset on the timeline when the upload has no visibility', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      const row = await ctx.database
        .withTables<RufhTables>()
        .selectFrom('rufh.asset_upload as asset_upload')
        .select('visibility')
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ visibility: AssetVisibility.Timeline });

      const asset = await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      expect(asset).toMatchObject({ id: upload.id, visibility: AssetVisibility.Timeline });
    });

    it('should not create a metadata row when there is no iCloud id', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      const metadata = await ctx.database
        .selectFrom('asset_metadata')
        .select('key')
        .where('assetId', '=', upload.id)
        .execute();
      expect(metadata).toEqual([]);
    });

    it('should return the asset again, and create nothing, when the upload was already completed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      const first = await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      // Completing twice must not create or charge anything a second time.
      await expect(sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path)).resolves.toEqual(first);
      await expect(
        sut.complete(randomUUID(), AssetType.Image, user.id, undefined, '/data/upload/missing.jpg'),
      ).resolves.toBeUndefined();
      await expect(countAssets(ctx, user.id)).resolves.toBe(1);
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);
    });

    it('should fail and keep the upload when an asset with the same checksum exists', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      // A standard (non-resumable) upload of the same file finished in the meantime.
      await ctx.newAsset({ ownerId: user.id, checksum: upload.checksum });

      await expect(sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path)).rejects.toMatchObject({
        constraint_name: ASSET_CHECKSUM_CONSTRAINT,
      });

      await expect(sut.get(upload.id, user.id)).resolves.toBeDefined();
      await expect(countAssets(ctx, user.id)).resolves.toBe(1);
      // The upload is kept, so its reservation is still held (the service releases it via remove when it cancels).
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);
    });

    it('should add the asset to the album of a shared link', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: user.id });
      const upload = newUpload(user.id);
      await sut.create(upload);

      await sut.complete(upload.id, AssetType.Image, user.id, { id: randomUUID(), albumId: album.id }, upload.path);

      const albumAssets = await ctx.database
        .selectFrom('album_asset')
        .select('assetId')
        .where('albumId', '=', album.id)
        .execute();
      expect(albumAssets).toEqual([{ assetId: upload.id }]);
    });

    it('should add the asset to a shared link without an album', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const sharedLink = await ctx.database
        .insertInto('shared_link')
        .values({ userId: user.id, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
        .returning('id')
        .executeTakeFirstOrThrow();
      const upload = newUpload(user.id);
      await sut.create(upload);

      await sut.complete(upload.id, AssetType.Image, user.id, { id: sharedLink.id, albumId: null }, upload.path);

      const linkAssets = await ctx.database
        .selectFrom('shared_link_asset')
        .select('assetId')
        .where('sharedLinkId', '=', sharedLink.id)
        .execute();
      expect(linkAssets).toEqual([{ assetId: upload.id }]);
    });

    it('should hide and link the live photo video only when the photo completes', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: video } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      const upload = { ...newUpload(user.id), livePhotoVideoId: video.id };
      const getVisibility = () =>
        ctx.database.selectFrom('asset').select('visibility').where('id', '=', video.id).executeTakeFirstOrThrow();

      await sut.create(upload);
      await expect(getVisibility()).resolves.toEqual({ visibility: AssetVisibility.Timeline });

      const asset = await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      expect(asset).toMatchObject({ id: upload.id, livePhotoVideoId: video.id, livePhotoVideoHidden: true });
      await expect(getVisibility()).resolves.toEqual({ visibility: AssetVisibility.Hidden });
    });

    // Like asset.util onBeforeLink, only a video on the timeline is hidden.
    it('should link but not hide a live photo video that is not on the timeline', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: video } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Archive,
      });
      const upload = { ...newUpload(user.id), livePhotoVideoId: video.id };
      await sut.create(upload);

      const asset = await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      expect(asset).toMatchObject({ id: upload.id, livePhotoVideoId: video.id, livePhotoVideoHidden: false });
      const { visibility } = await ctx.database
        .selectFrom('asset')
        .select('visibility')
        .where('id', '=', video.id)
        .executeTakeFirstOrThrow();
      expect(visibility).toBe(AssetVisibility.Archive);
    });

    it('should ignore a live photo video that belongs to someone else or is not a video', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset: foreignVideo } = await ctx.newAsset({ ownerId: other.id, type: AssetType.Video });
      const { asset: image } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Image });
      const first = { ...newUpload(user.id), livePhotoVideoId: foreignVideo.id };
      const second = { ...newUpload(user.id), livePhotoVideoId: image.id };
      await sut.create(first);
      await sut.create(second);

      await expect(sut.complete(first.id, AssetType.Image, user.id, undefined, first.path)).resolves.toMatchObject({
        livePhotoVideoId: null,
      });
      await expect(sut.complete(second.id, AssetType.Image, user.id, undefined, second.path)).resolves.toMatchObject({
        livePhotoVideoId: null,
      });

      const untouched = await ctx.database
        .selectFrom('asset')
        .select('visibility')
        .where('id', 'in', [foreignVideo.id, image.id])
        .execute();
      expect(untouched).toEqual([{ visibility: AssetVisibility.Timeline }, { visibility: AssetVisibility.Timeline }]);
    });

    // The generated `.sql` snapshot for `complete` only shows the `delete` because the SQL generator runs with a dummy
    // id that matches no row, so the transaction short-circuits after the delete. This test pins the real SQL of the
    // full transaction, so the asset INSERT and the exif INSERT cannot be lost without a failure here. (The quota is
    // reserved at create, not charged here, so there is no quota UPDATE to pin.)
    it('should run the full completion transaction: delete the upload, insert the asset and insert exif', async () => {
      const queries: string[] = [];
      const capturing = await getKyselyDB(undefined, (event) => {
        if (event.level === 'query') {
          queries.push(event.query.sql);
        }
      });
      const { ctx, sut } = setup(capturing);
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      queries.length = 0;

      await sut.complete(upload.id, AssetType.Image, user.id, undefined, upload.path);

      expect(queries).toEqual(
        expect.arrayContaining([
          // The table is in the fork's schema `rufh`.
          expect.stringMatching(/^delete from "rufh"\."asset_upload"/),
          expect.stringMatching(/^insert into "asset" /),
          expect.stringMatching(/^insert into "asset_exif"/),
        ]),
      );
      // The transaction opened and committed rather than returning after the no-op delete.
      expect(queries).toContain('begin');
      expect(queries).toContain('commit');
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);
    });
  });

  // The cleanup job carries the owner, so the stale lookup is scoped to the owner. Staleness is checked in the
  // database (see streamStale), so a fresh upload returns nothing.
  describe('getForCleanupJob', () => {
    it('should return the upload by id only when it is stale', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const stale = newUpload(user.id);
      const fresh = newUpload(user.id);
      await sut.create({ ...stale, updatedAt: hoursAgo(100) });
      await sut.create({ ...fresh, updatedAt: hoursAgo(1) });

      await expect(sut.getForCleanupJob(stale.id, user.id, 72)).resolves.toEqual({
        path: stale.path,
        size: stale.size,
        checksum: stale.checksum,
        fileModifiedAt: stale.fileModifiedAt,
      });
      await expect(sut.getForCleanupJob(fresh.id, user.id, 72)).resolves.toBeUndefined();
      await expect(sut.getForCleanupJob(randomUUID(), user.id, 72)).resolves.toBeUndefined();

      // The stale upload must not outlive this test, or the later `streamStale` test (which streams every stale
      // upload, not just this user's) also sees it and its exact-length assertion fails.
      await sut.remove(stale.id, user.id);
      await sut.remove(fresh.id, user.id);
    });
  });

  // The cleanup takes a guest's upload whose link can no longer take it, whatever its age.
  describe('uploads of a link that can no longer take them', () => {
    it('should list and return a fresh guest upload once its link is deleted, expired or upload-disabled', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const newLink = () =>
        ctx.database
          .insertInto('shared_link')
          .values({ userId: user.id, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
          .returning('id')
          .executeTakeFirstOrThrow();
      const [deleted, expired, disabled, valid] = [await newLink(), await newLink(), await newLink(), await newLink()];
      const newGuestUpload = async (sharedLinkId: string) => {
        const upload = { ...newUpload(user.id), sharedLinkId, startedByLink: true };
        await sut.create(upload);
        return upload.id;
      };
      const ofDeleted = await newGuestUpload(deleted.id);
      const ofExpired = await newGuestUpload(expired.id);
      const ofDisabled = await newGuestUpload(disabled.id);
      const ofValid = await newGuestUpload(valid.id);
      const byOwner = newUpload(user.id);
      await sut.create(byOwner);

      await ctx.database.deleteFrom('shared_link').where('id', '=', deleted.id).execute();
      await ctx.database
        .updateTable('shared_link')
        .set({ expiresAt: hoursAgo(1) })
        .where('id', '=', expired.id)
        .execute();
      await ctx.database.updateTable('shared_link').set({ allowUpload: false }).where('id', '=', disabled.id).execute();

      const listed: string[] = [];
      for await (const { id, ownerId } of sut.streamStale(72)) {
        if (ownerId === user.id) {
          listed.push(id);
        }
      }
      expect(listed.toSorted()).toEqual([ofDeleted, ofExpired, ofDisabled].toSorted());

      for (const id of [ofDeleted, ofExpired, ofDisabled]) {
        await expect(sut.getForCleanupJob(id, user.id, 72)).resolves.toBeDefined();
      }
      await expect(sut.getForCleanupJob(ofValid, user.id, 72)).resolves.toBeUndefined();
      await expect(sut.getForCleanupJob(byOwner.id, user.id, 72)).resolves.toBeUndefined();

      // Nothing of this test may outlive it: the `streamStale` tests below count every listed upload.
      for (const id of [ofDeleted, ofExpired, ofDisabled, ofValid, byOwner.id]) {
        await sut.remove(id, user.id);
      }
    });
  });

  describe('remove', () => {
    it('should delete the upload and release the reserved quota, leaving the assets alone', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);

      await sut.remove(upload.id, user.id);

      await expect(sut.get(upload.id, user.id)).resolves.toBeUndefined();
      await expect(countAssets(ctx, user.id)).resolves.toBe(0);
      await expect(getQuota(ctx, user.id)).resolves.toBe(0);
      const audits = await ctx.database
        .selectFrom('asset_audit')
        .select('id')
        .where('assetId', '=', upload.id)
        .execute();
      expect(audits).toEqual([]);
    });

    it('should not change the quota when removing a nonexistent upload', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);

      await sut.remove(randomUUID(), user.id);

      await expect(getQuota(ctx, user.id)).resolves.toBe(upload.size);
    });

    it('should not drive the usage below zero', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      await ctx.database.updateTable('user').set({ quotaUsageInBytes: 0 }).where('id', '=', user.id).execute();

      await sut.remove(upload.id, user.id);

      await expect(getQuota(ctx, user.id)).resolves.toBe(0);
    });
  });

  // The quota sync must count open reservations, or it erases them and a later remove drives the usage negative.
  describe('quota sync', () => {
    it('should keep the reservation of an unfinished upload through a quota sync', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser({ quotaSizeInBytes: 2000 });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 300 });
      const upload = newUpload(user.id);
      await sut.create(upload);

      await ctx.get(UserRepository).syncUsage(user.id);

      await expect(getQuota(ctx, user.id)).resolves.toBe(300 + upload.size);
      await expect(sut.create(newUpload(user.id))).resolves.toBe('quota-exceeded');
    });

    it('should return to the asset sum when an upload is removed after a quota sync', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      await sut.create(upload);
      await ctx.get(UserRepository).syncUsage();

      await sut.remove(upload.id, user.id);

      await expect(getQuota(ctx, user.id)).resolves.toBe(0);
    });
  });

  // The "updated at" trigger of the table also writes `updateId`; without that column every UPDATE on the table
  // fails.
  describe('update', () => {
    it('should allow an update and refresh updatedAt', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      const createdAt = new Date(Date.now() - 3_600_000);
      await sut.create({ ...upload, createdAt, updatedAt: createdAt });

      await ctx.database
        .withTables<RufhTables>()
        .updateTable('rufh.asset_upload as asset_upload')
        .set({ isFavorite: true })
        .where('id', '=', upload.id)
        .execute();

      const row = await ctx.database
        .withTables<RufhTables>()
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['isFavorite', 'createdAt', 'updatedAt'])
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(row.isFavorite).toBe(true);
      expect(row.createdAt).toEqual(createdAt);
      expect(row.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });
  });

  // An upload is stale when nothing arrived for a long time, however long ago it was started. The cutoff is `now()`
  // in the database, so the test times are relative to the current time.
  describe('streamStale', () => {
    it('should return only uploads without activity for longer than maxAgeHours', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const idle = newUpload(user.id);
      const active = newUpload(user.id);
      const fresh = newUpload(user.id);
      await sut.create({ ...idle, updatedAt: hoursAgo(100) });
      await sut.create({ ...active, updatedAt: hoursAgo(1) });
      await sut.create(fresh);

      const ids: string[] = [];
      for await (const { id } of sut.streamStale(72)) {
        ids.push(id);
      }

      expect(ids).toEqual([idle.id]);
    });
  });

  describe('files of finished assets in a folder', () => {
    it('should list the originals and asset files under the folder, and only those', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: inside } = await ctx.newAsset({ ownerId: user.id, originalPath: '/data/rufh-partial/u/a.jpg' });
      const { asset: outside } = await ctx.newAsset({ ownerId: user.id, originalPath: '/data/rufh-partial-x/b.jpg' });
      await ctx.newAssetFile({ assetId: outside.id, type: AssetFileType.Sidecar, path: '/data/rufh-partial/u/b.xmp' });

      const files = await sut.getFilesInFolder('/data/rufh-partial/');

      expect(files).toEqual(
        expect.arrayContaining([
          { table: 'asset', id: inside.id, path: '/data/rufh-partial/u/a.jpg' },
          { table: 'asset_file', id: expect.any(String), path: '/data/rufh-partial/u/b.xmp' },
        ]),
      );
      expect(files).toHaveLength(2);
    });

    it('should set the new path only while the row still names the old one', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: '/data/rufh-partial/u/c.jpg' });

      await expect(sut.setFilePath('asset', asset.id, '/data/other.jpg', '/data/upload/c.jpg')).resolves.toBe(false);
      await expect(
        sut.setFilePath('asset', asset.id, '/data/rufh-partial/u/c.jpg', '/data/upload/c.jpg'),
      ).resolves.toBe(true);
      await expect(sut.isAssetFile('/data/upload/c.jpg')).resolves.toBe(true);
      await expect(sut.isAssetFile('/data/rufh-partial/u/c.jpg')).resolves.toBe(false);
    });
  });

  describe('setPath', () => {
    it('should point only the given upload of the owner at the new path', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const upload = newUpload(user.id);
      const untouched = newUpload(user.id);
      await sut.create(upload);
      await sut.create(untouched);

      await sut.setPath(upload.id, other.id, '/data/elsewhere.jpg');
      await sut.setPath(upload.id, user.id, '/data/rufh-partial/moved.jpg');

      await expect(sut.get(upload.id, user.id)).resolves.toMatchObject({ path: '/data/rufh-partial/moved.jpg' });
      await expect(sut.get(untouched.id, user.id)).resolves.toMatchObject({ path: untouched.path });
    });
  });

  describe('touch', () => {
    it('should set updatedAt to now and take the upload out of the stale ones', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const upload = newUpload(user.id);
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
      await sut.create({ ...upload, createdAt: twoHoursAgo, updatedAt: twoHoursAgo });
      const getStaleIds = async () => {
        const ids: string[] = [];
        for await (const { id } of sut.streamStale(1)) {
          ids.push(id);
        }
        return ids;
      };
      await expect(getStaleIds()).resolves.toContain(upload.id);

      await sut.touch(upload.id, user.id);

      const row = await ctx.database
        .withTables<RufhTables>()
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['createdAt', 'updatedAt'])
        .where('id', '=', upload.id)
        .executeTakeFirstOrThrow();
      expect(row.createdAt).toEqual(twoHoursAgo);
      expect(row.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
      await expect(getStaleIds()).resolves.not.toContain(upload.id);
    });
  });
});
