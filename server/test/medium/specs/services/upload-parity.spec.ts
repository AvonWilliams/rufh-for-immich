import { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetType, AssetVisibility, SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

// Differential test: the legacy multipart upload (POST /assets, what every standard app, the web and the CLI use) and
// the resumable upload (RUFH start/PATCH, completed through AssetUploadRepository.complete) must leave the same rows in
// the database for everything both paths support today.
//
// Determinism: the two paths run as two separate owners in the same database. The same bytes and therefore the same
// checksum are used on both sides, but the per-user unique checksum constraint never sees them together, so both
// uploads are created (not reported as duplicates) and the checksum can stay in the compared allowlist. The storage
// repository and the file hash are mocked (the same way the existing medium upload spec does), so no temp file is
// written and there is nothing on disk to clean up.
//
// Known gaps, NOT asserted because the resumable protocol has no carrier for them yet:
// - sidecar/XMP files: the legacy DTO carries `sidecarData`, the resumable start DTO does not.
// - `duration`: the legacy DTO carries it, the resumable start DTO does not.
// (`metadata` was a gap until step 144: the resumable asset data carries it now, issue #69.)
//
// Scope of the event comparison:
// - `AssetHide` IS asserted (the live photo test).
// - `AssetCreate` payload shape is deliberately not asserted: the legacy path emits `{ asset, file }`, the resumable
//   path emits `{ asset }` only. The row comparison above covers the asset data.
// - `AlbumUpdate` IS asserted (the album shared-link test): the legacy upload emits it through
//   AssetMediaService.addToSharedLink, the resumable completion since #89 after its transaction.
//   RUFH-FIX [step 135]: this comment said the resumable path emitted none, which stopped being true with #89
//   (issue #111).

let defaultDatabase: Kysely<DB>;

const PHOTO_SIZE = 600;
const VIDEO_SIZE = 700;
const FILE_CREATED_AT = new Date('2025-01-02T03:04:05.000Z');
const FILE_MODIFIED_AT = new Date('2025-01-03T03:04:05.000Z');

const setup = () => {
  const { sut, ctx } = newMediumService(AssetUploadService, {
    database: defaultDatabase,
    real: [
      // RUFH-FIX [step 128]: both paths now check live-photo access with the same real queries (issue #106)
      AccessRepository,
      // RUFH-FIX [step 135]: the album look-up behind the AlbumUpdate announcement, as on the legacy side (issue #111)
      AlbumRepository,
      AssetUploadRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [
      CryptoRepository,
      EventRepository,
      JobRepository,
      LoggingRepository,
      StorageRepository,
      TelemetryRepository,
      WebsocketRepository,
    ],
  });
  const { sut: legacy, ctx: legacyCtx } = newMediumService(AssetMediaService, {
    database: defaultDatabase,
    real: [AccessRepository, AlbumRepository, AssetRepository, SharedLinkRepository, UserRepository],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository],
  });

  const storage = ctx.getMock(StorageRepository);
  const crypto = ctx.getMock(CryptoRepository);
  crypto.randomUUID.mockImplementation(() => randomUUID());
  storage.mkdir.mockResolvedValue(void 0);
  storage.unlink.mockResolvedValue();
  storage.utimes.mockResolvedValue();
  storage.createOrAppendWriteStream.mockImplementation(
    () => new Writable({ write: (_chunk, _encoding, callback) => callback() }),
  );
  ctx.getMock(WebsocketRepository).serverSend.mockReturnValue(void 0);
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();

  legacyCtx.getMock(StorageRepository).utimes.mockResolvedValue();
  legacyCtx.getMock(EventRepository).emit.mockResolvedValue();
  legacyCtx.getMock(JobRepository).queue.mockResolvedValue();

  return { sut, ctx, legacy, legacyCtx, storage, crypto };
};

type Context = ReturnType<typeof setup>;

const createRes = () => {
  const res: any = {};
  for (const method of ['status', 'send', 'set', 'setHeader', 'contentType']) {
    res[method] = vitest.fn().mockReturnValue(res);
  }
  return res;
};

const newRequest = (data?: Buffer) => {
  const req = new PassThrough();
  req.end(data);
  return req;
};

// Every user and album this spec creates, removed in afterEach. Assets, exif rows, upload rows, shared links and join
// rows go with them through the foreign keys.
const created = { users: [] as string[], albums: [] as string[], clusterGroups: [] as string[] };

const newOwner = async (test: Context) => {
  const { user } = await test.ctx.newUser();
  created.users.push(user.id);
  created.clusterGroups.push(user.clusterGroupId);
  return user;
};

// POST /upload with the first 100 bytes; returns the upload id from the Location header
const startUpload = async (
  test: Context,
  auth: AuthDto,
  checksum: Buffer,
  { size = PHOTO_SIZE, assetData = {} }: { size?: number; assetData?: Record<string, unknown> } = {},
) => {
  const res = createRes();
  // RUFH-FIX [#86]: this start sends 100 bytes, and the incomplete answer reports what the file holds
  test.storage.stat.mockResolvedValue({ size: 100 } as any);
  await test.sut.startUpload(auth, newRequest(Buffer.alloc(100)), res, {
    assetData: {
      filename: 'photo.jpg',
      deviceAssetId: `device-asset-${randomUUID()}`,
      deviceId: 'device-1',
      fileCreatedAt: FILE_CREATED_AT,
      fileModifiedAt: FILE_MODIFIED_AT,
      ...assetData,
    },
    checksum,
    uploadLength: size,
    uploadComplete: false,
    contentLength: 100,
    version: 8,
  } as any);
  expect(res.status).toHaveBeenCalledWith(201);
  const location = res.set.mock.calls.find(([name]: [string]) => name === 'Location')[1] as string;
  return location.replace('/api/upload/', '');
};

// the last PATCH: every byte is on disk, the request only says "complete"
const completeUpload = async (test: Context, auth: AuthDto, id: string, checksum: Buffer, size = PHOTO_SIZE) => {
  const res = createRes();
  test.storage.stat.mockResolvedValue({ size } as any);
  test.crypto.hashFile.mockResolvedValue(checksum);
  await test.sut.resumeUpload(auth, newRequest(), res, id, {
    uploadOffset: size,
    contentLength: 0,
    uploadComplete: true,
    uploadLength: undefined,
    version: 8,
  } as any);
  return res;
};

const legacyUpload = (
  test: Context,
  auth: AuthDto,
  {
    checksum,
    size,
    originalName,
    originalPath,
    filename,
    livePhotoVideoId,
    visibility,
    isFavorite,
    metadata,
  }: {
    checksum: Buffer;
    size: number;
    originalName: string;
    originalPath: string;
    filename: string;
    livePhotoVideoId?: string;
    visibility?: AssetVisibility;
    isFavorite?: boolean;
    // RUFH-FIX [step 144]: the same items the resumable start carries (issue #69)
    metadata?: Array<{ key: string; value: Record<string, unknown> }>;
  },
) =>
  test.legacy.uploadAsset(
    auth,
    {
      fileCreatedAt: FILE_CREATED_AT,
      fileModifiedAt: FILE_MODIFIED_AT,
      filename,
      livePhotoVideoId,
      visibility,
      isFavorite,
      metadata,
      assetData: Buffer.from('data'),
    } as any,
    mediumFactory.uploadFile({ checksum, size, originalName, originalPath }),
  );

// Fields compared on the `asset` row. Left out on purpose: `id`, `createdAt`, `updatedAt`, `updateId`, `originalPath`
// (per-path), and `thumbnailPath` (not stored on the row). `ownerId` and `livePhotoVideoId` are compared through the
// id map below, so a per-path identifier never reaches the comparison. `fileCreatedAt`/`fileModifiedAt` are the explicit
// dates sent by the client, not filesystem times of the mocked files, so they stay in.
const ASSET_FIELDS = [
  'type',
  'status',
  'visibility',
  'isFavorite',
  'duration',
  'checksum',
  'checksumAlgorithm',
  'originalFileName',
  'fileCreatedAt',
  'fileModifiedAt',
  'localDateTime',
  'libraryId',
  'livePhotoVideoId',
  'stackId',
  'duplicateId',
  'width',
  'height',
  'isEdited',
  'isExternal',
  'isOffline',
  'deletedAt',
  'thumbhash',
  'ownerId',
] as const;

// The `asset_exif` row. `assetId`, `updatedAt` and `updateId` are per-path/volatile and are left out.
const EXIF_FIELDS = [
  'make',
  'model',
  'exifImageWidth',
  'exifImageHeight',
  'fileSizeInByte',
  'orientation',
  'dateTimeOriginal',
  'modifyDate',
  'lensModel',
  'fNumber',
  'focalLength',
  'iso',
  'latitude',
  'longitude',
  'city',
  'state',
  'country',
  'description',
  'fps',
  'exposureTime',
  'livePhotoCID',
  'timeZone',
  'projectionType',
  'profileDescription',
  'colorspace',
  'bitsPerSample',
  'autoStackId',
  'rating',
  'tags',
  'lockedProperties',
] as const;

type IdMap = Record<string, string>;

// Replaces every raw id (asset, owner, album, shared link) with a stable token, recursively, so two runs that use
// different uuids compare equal. Dates and buffers are compared as they are.
const normalise = (value: unknown, ids: IdMap): unknown => {
  if (typeof value === 'string') {
    return ids[value] ?? value;
  }
  if (value === null || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalise(item, ids));
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, normalise(item, ids)]),
  );
};

const getAsset = (db: Kysely<DB>, id: string) =>
  db.selectFrom('asset').select(ASSET_FIELDS).where('id', '=', id).executeTakeFirstOrThrow();

const getExif = (db: Kysely<DB>, assetId: string) =>
  db.selectFrom('asset_exif').select(EXIF_FIELDS).where('assetId', '=', assetId).executeTakeFirstOrThrow();

const normalisedAsset = (row: Awaited<ReturnType<typeof getAsset>>, ids: IdMap) => normalise(row, ids);
const normalisedExif = (row: Awaited<ReturnType<typeof getExif>>, ids: IdMap) => normalise(row, ids);

// rows of a join table, id-normalised and sorted so the comparison does not depend on uuid order
const normalisedRows = (rows: Record<string, unknown>[], ids: IdMap) =>
  rows
    .map((row) => normalise(row, ids) as Record<string, unknown>)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// RUFH-FIX [step 144]: the rows the legacy `metadata` field and the resumable `metadata` member both write (issue #69)
const metadataRows = (db: Kysely<DB>, assetId: string) =>
  db.selectFrom('asset_metadata').select(['key', 'value']).where('assetId', '=', assetId).orderBy('key').execute();

const albumAssets = (db: Kysely<DB>, albumId: string) =>
  db.selectFrom('album_asset').select(['albumId', 'assetId']).where('albumId', '=', albumId).execute();

const albumAssetsForAsset = (db: Kysely<DB>, assetId: string) =>
  db.selectFrom('album_asset').select(['albumId', 'assetId']).where('assetId', '=', assetId).execute();

const sharedLinkAssets = (db: Kysely<DB>, sharedLinkId: string) =>
  db
    .selectFrom('shared_link_asset')
    .select(['assetId', 'sharedLinkId'])
    .where('sharedLinkId', '=', sharedLinkId)
    .execute();

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
  StorageCore.setMediaLocation('/data');
});

afterAll(async () => {
  StorageCore.reset();
  await defaultDatabase.destroy();
});

afterEach(async () => {
  const users = created.users.splice(0);
  const albums = created.albums.splice(0);
  const clusterGroups = created.clusterGroups.splice(0);

  if (albums.length > 0) {
    await defaultDatabase.deleteFrom('album').where('id', 'in', albums).execute();
  }
  if (users.length > 0) {
    // cascades to asset (and asset_exif), asset_upload, shared_link (and shared_link_asset), album_user
    await defaultDatabase.deleteFrom('user').where('id', 'in', users).execute();
  }
  if (clusterGroups.length > 0) {
    await defaultDatabase.deleteFrom('cluster_group').where('id', 'in', clusterGroups).execute();
  }
});

describe('legacy upload and resumable upload parity', () => {
  it('should create the same asset and exif rows for a plain photo', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const checksum = randomBytes(20);

    const legacy = await legacyUpload(test, factory.auth({ user: { id: legacyOwner.id } }), {
      checksum,
      size: PHOTO_SIZE,
      originalName: 'photo.jpg',
      originalPath: '/legacy/photo.jpg',
      filename: 'photo.jpg',
    });
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);

    const id = await startUpload(test, factory.auth({ user: { id: resumableOwner.id } }), checksum);
    const res = await completeUpload(test, factory.auth({ user: { id: resumableOwner.id } }), id, checksum);
    expect(res.status).toHaveBeenCalledWith(200);

    const legacyAsset = await getAsset(defaultDatabase, legacy.id);
    const resumableAsset = await getAsset(defaultDatabase, id);
    expect(legacyAsset.type).toBe(AssetType.Image);
    expect(normalisedAsset(resumableAsset, { [resumableOwner.id]: 'owner', [id]: 'asset' })).toEqual(
      normalisedAsset(legacyAsset, { [legacyOwner.id]: 'owner', [legacy.id]: 'asset' }),
    );

    const legacyExif = await getExif(defaultDatabase, legacy.id);
    const resumableExif = await getExif(defaultDatabase, id);
    expect(normalisedExif(resumableExif, { [id]: 'asset' })).toEqual(
      normalisedExif(legacyExif, { [legacy.id]: 'asset' }),
    );
    // The metadata-extraction job is mocked, so only `fileSizeInByte` is meaningful; everything else in the row is
    // the same column default on both paths. The broad comparison above proves the rows are identical, NOT that EXIF
    // extraction works.
    expect(legacyExif.fileSizeInByte).toEqual(PHOTO_SIZE);
  });

  // RUFH-FIX [step 144]: the same items on both wires leave the same `asset_metadata` rows (issue #69)
  it('should write the same asset_metadata rows for the same metadata items', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const checksum = randomBytes(20);
    const metadata = [
      { key: 'mobile-app', value: { iCloudId: 'icloud-1', adjustmentTime: '2025-01-02T03:04:05.000Z' } },
      { key: 'other-app', value: { note: 'passes through' } },
    ];

    const legacy = await legacyUpload(test, factory.auth({ user: { id: legacyOwner.id } }), {
      checksum,
      size: PHOTO_SIZE,
      originalName: 'photo.jpg',
      originalPath: '/legacy/photo.jpg',
      filename: 'photo.jpg',
      metadata,
    });
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);

    const resumableAuth = factory.auth({ user: { id: resumableOwner.id } });
    const id = await startUpload(test, resumableAuth, checksum, { assetData: { metadata } });
    const res = await completeUpload(test, resumableAuth, id, checksum);
    expect(res.status).toHaveBeenCalledWith(200);

    expect(await metadataRows(defaultDatabase, id)).toEqual(await metadataRows(defaultDatabase, legacy.id));
    expect(await metadataRows(defaultDatabase, id)).toHaveLength(2);
  });

  it('should link, hide and announce a live photo the same way', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const videoChecksum = randomBytes(20);
    const stillChecksum = randomBytes(20);

    // legacy: motion video first, then the still that links to it
    const legacyVideo = await legacyUpload(test, factory.auth({ user: { id: legacyOwner.id } }), {
      checksum: videoChecksum,
      size: VIDEO_SIZE,
      originalName: 'motion.mp4',
      originalPath: '/legacy/motion.mp4',
      filename: 'motion.mp4',
    });
    expect(legacyVideo.status).toBe(AssetMediaStatus.CREATED);
    const legacyStill = await legacyUpload(test, factory.auth({ user: { id: legacyOwner.id } }), {
      checksum: stillChecksum,
      size: PHOTO_SIZE,
      originalName: 'photo.jpg',
      originalPath: '/legacy/photo.jpg',
      filename: 'photo.jpg',
      livePhotoVideoId: legacyVideo.id,
    });
    expect(legacyStill.status).toBe(AssetMediaStatus.CREATED);

    // resumable: motion video first, then the still that links to it
    const resumableAuth = factory.auth({ user: { id: resumableOwner.id } });
    const resumableVideoId = await startUpload(test, resumableAuth, videoChecksum, {
      size: VIDEO_SIZE,
      assetData: { filename: 'motion.mp4' },
    });
    await completeUpload(test, resumableAuth, resumableVideoId, videoChecksum, VIDEO_SIZE);
    const resumableStillId = await startUpload(test, resumableAuth, stillChecksum, {
      size: PHOTO_SIZE,
      assetData: { filename: 'photo.jpg', livePhotoVideoId: resumableVideoId },
    });
    await completeUpload(test, resumableAuth, resumableStillId, stillChecksum, PHOTO_SIZE);

    const legacyIds: IdMap = {
      [legacyOwner.id]: 'owner',
      [legacyVideo.id]: 'asset:video',
      [legacyStill.id]: 'asset:still',
    };
    const resumableIds: IdMap = {
      [resumableOwner.id]: 'owner',
      [resumableVideoId]: 'asset:video',
      [resumableStillId]: 'asset:still',
    };

    const legacyVideoAsset = await getAsset(defaultDatabase, legacyVideo.id);
    const legacyStillAsset = await getAsset(defaultDatabase, legacyStill.id);
    const resumableVideoAsset = await getAsset(defaultDatabase, resumableVideoId);
    const resumableStillAsset = await getAsset(defaultDatabase, resumableStillId);

    // the video row and the still row each compare on the same allowlist as the plain photo
    expect(normalisedAsset(resumableVideoAsset, resumableIds)).toEqual(normalisedAsset(legacyVideoAsset, legacyIds));
    expect(normalisedAsset(resumableStillAsset, resumableIds)).toEqual(normalisedAsset(legacyStillAsset, legacyIds));

    // the still points at its video, and the video is off the timeline on both paths
    expect(legacyStillAsset.livePhotoVideoId).toBe(legacyVideo.id);
    expect(resumableStillAsset.livePhotoVideoId).toBe(resumableVideoId);
    expect(legacyVideoAsset.visibility).toBe(AssetVisibility.Hidden);
    expect(resumableVideoAsset.visibility).toBe(AssetVisibility.Hidden);
    expect(legacyStillAsset.visibility).toBe(AssetVisibility.Timeline);
    expect(resumableStillAsset.visibility).toBe(AssetVisibility.Timeline);

    // both paths announce the hide of the motion video
    const hides = (ctx: Context['ctx'] | Context['legacyCtx'], ids: IdMap) => {
      const calls = ctx.getMock(EventRepository).emit.mock.calls as unknown[][];
      return calls.filter(([name]) => name === 'AssetHide').map(([, payload]) => normalise(payload, ids));
    };
    const legacyHides = hides(test.legacyCtx, legacyIds);
    expect(legacyHides).toEqual([{ assetId: 'asset:video', userId: 'owner' }]);
    expect(hides(test.ctx, resumableIds)).toEqual(legacyHides);
  });

  it('should place an album shared-link upload in the same rows', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const checksum = randomBytes(20);

    // a shared link of type album, with upload allowed, for each owner
    const newAlbumLink = async (ownerId: string) => {
      const { album } = await test.legacyCtx.newAlbum({ ownerId });
      created.albums.push(album.id);
      const sharedLink = await test.legacyCtx.get(SharedLinkRepository).create({
        key: randomBytes(50),
        type: SharedLinkType.Album,
        albumId: album.id,
        userId: ownerId,
        allowDownload: true,
        allowUpload: true,
      });
      return { album, auth: factory.auth({ user: { id: ownerId }, sharedLink }) };
    };
    const legacyLink = await newAlbumLink(legacyOwner.id);
    const resumableLink = await newAlbumLink(resumableOwner.id);

    const legacy = await legacyUpload(test, legacyLink.auth, {
      checksum,
      size: PHOTO_SIZE,
      originalName: 'shared.jpg',
      originalPath: '/legacy/shared.jpg',
      filename: 'shared.jpg',
    });
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);

    const id = await startUpload(test, resumableLink.auth, checksum, { assetData: { filename: 'shared.jpg' } });
    const res = await completeUpload(test, resumableLink.auth, id, checksum);
    expect(res.status).toHaveBeenCalledWith(200);

    const legacyIds: IdMap = {
      [legacyOwner.id]: 'owner',
      [legacyLink.album.id]: 'album',
      [legacyLink.auth.sharedLink!.id]: 'shared-link',
      [legacy.id]: 'asset',
    };
    const resumableIds: IdMap = {
      [resumableOwner.id]: 'owner',
      [resumableLink.album.id]: 'album',
      [resumableLink.auth.sharedLink!.id]: 'shared-link',
      [id]: 'asset',
    };

    // the uploaded asset itself compares on the full allowlist, not only through the join row
    const legacyAsset = await getAsset(defaultDatabase, legacy.id);
    const resumableAsset = await getAsset(defaultDatabase, id);
    expect(normalisedAsset(resumableAsset, resumableIds)).toEqual(normalisedAsset(legacyAsset, legacyIds));

    const legacyRows = normalisedRows(await albumAssets(defaultDatabase, legacyLink.album.id), legacyIds);
    const resumableRows = normalisedRows(await albumAssets(defaultDatabase, resumableLink.album.id), resumableIds);
    expect(legacyRows).toEqual([{ albumId: 'album', assetId: 'asset' }]);
    expect(resumableRows).toEqual(legacyRows);

    // an album-type link keeps its assets in the album, not in shared_link_asset; both paths agree and both are empty
    const legacyLinkRows = normalisedRows(
      await sharedLinkAssets(defaultDatabase, legacyLink.auth.sharedLink!.id),
      legacyIds,
    );
    const resumableLinkRows = normalisedRows(
      await sharedLinkAssets(defaultDatabase, resumableLink.auth.sharedLink!.id),
      resumableIds,
    );
    expect(legacyLinkRows).toEqual([]);
    expect(resumableLinkRows).toEqual([]);

    // RUFH-FIX [step 135]: both paths tell the album's open sessions (issue #111)
    expect(test.legacyCtx.getMock(EventRepository).emit).toHaveBeenCalledWith(
      'AlbumUpdate',
      expect.objectContaining({ id: legacyLink.album.id }),
    );
    expect(test.ctx.getMock(EventRepository).emit).toHaveBeenCalledWith(
      'AlbumUpdate',
      expect.objectContaining({ id: resumableLink.album.id }),
    );
  });

  it('should keep non-default visibility and favorite flags through both paths', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const checksum = randomBytes(20);

    const legacy = await legacyUpload(test, factory.auth({ user: { id: legacyOwner.id } }), {
      checksum,
      size: PHOTO_SIZE,
      originalName: 'hidden.jpg',
      originalPath: '/legacy/hidden.jpg',
      filename: 'hidden.jpg',
      visibility: AssetVisibility.Hidden,
      isFavorite: true,
    });
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);

    const resumableAuth = factory.auth({ user: { id: resumableOwner.id } });
    const id = await startUpload(test, resumableAuth, checksum, {
      assetData: { filename: 'hidden.jpg', visibility: AssetVisibility.Hidden, isFavorite: true },
    });
    const res = await completeUpload(test, resumableAuth, id, checksum);
    expect(res.status).toHaveBeenCalledWith(200);

    const legacyAsset = await getAsset(defaultDatabase, legacy.id);
    const resumableAsset = await getAsset(defaultDatabase, id);
    expect(legacyAsset.visibility).toBe(AssetVisibility.Hidden);
    expect(legacyAsset.isFavorite).toBe(true);
    expect(normalisedAsset(resumableAsset, { [resumableOwner.id]: 'owner', [id]: 'asset' })).toEqual(
      normalisedAsset(legacyAsset, { [legacyOwner.id]: 'owner', [legacy.id]: 'asset' }),
    );
  });

  it('should place an individual shared-link upload in shared_link_asset the same way', async () => {
    const test = setup();
    const legacyOwner = await newOwner(test);
    const resumableOwner = await newOwner(test);
    const checksum = randomBytes(20);

    // a shared link without an album, with upload allowed, for each owner
    const newIndividualLink = async (ownerId: string) => {
      const sharedLink = await test.legacyCtx.get(SharedLinkRepository).create({
        key: randomBytes(50),
        type: SharedLinkType.Individual,
        albumId: null,
        userId: ownerId,
        allowDownload: true,
        allowUpload: true,
      });
      return { sharedLink, auth: factory.auth({ user: { id: ownerId }, sharedLink }) };
    };
    const legacyLink = await newIndividualLink(legacyOwner.id);
    const resumableLink = await newIndividualLink(resumableOwner.id);

    const legacy = await legacyUpload(test, legacyLink.auth, {
      checksum,
      size: PHOTO_SIZE,
      originalName: 'individual.jpg',
      originalPath: '/legacy/individual.jpg',
      filename: 'individual.jpg',
    });
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);

    const id = await startUpload(test, resumableLink.auth, checksum, {
      assetData: { filename: 'individual.jpg' },
    });
    const res = await completeUpload(test, resumableLink.auth, id, checksum);
    expect(res.status).toHaveBeenCalledWith(200);

    const legacyIds: IdMap = {
      [legacyOwner.id]: 'owner',
      [legacyLink.sharedLink.id]: 'shared-link',
      [legacy.id]: 'asset',
    };
    const resumableIds: IdMap = {
      [resumableOwner.id]: 'owner',
      [resumableLink.sharedLink.id]: 'shared-link',
      [id]: 'asset',
    };

    // the asset row compares on the full allowlist, and the asset is linked directly to the shared link
    const legacyAsset = await getAsset(defaultDatabase, legacy.id);
    const resumableAsset = await getAsset(defaultDatabase, id);
    expect(normalisedAsset(resumableAsset, resumableIds)).toEqual(normalisedAsset(legacyAsset, legacyIds));

    const legacyRows = normalisedRows(await sharedLinkAssets(defaultDatabase, legacyLink.sharedLink.id), legacyIds);
    const resumableRows = normalisedRows(
      await sharedLinkAssets(defaultDatabase, resumableLink.sharedLink.id),
      resumableIds,
    );
    expect(legacyRows).toEqual([{ assetId: 'asset', sharedLinkId: 'shared-link' }]);
    expect(resumableRows).toEqual(legacyRows);

    // neither path puts an individual shared-link upload in an album
    expect(await albumAssetsForAsset(defaultDatabase, legacy.id)).toEqual([]);
    expect(await albumAssetsForAsset(defaultDatabase, id)).toEqual([]);
  });
});
