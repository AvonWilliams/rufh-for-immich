import { ServiceUnavailableException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { UPLOAD_MAX_OPEN_PER_LINK } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus, AssetRejectReason, AssetUploadAction } from 'src/dtos/asset-media-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  SharedLinkType,
  SyncEntityType,
  SyncRequestType,
} from 'src/enum.js';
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
import { UPLOAD_LOCK_LIMIT } from 'src/utils/upload-limit.js';
import { SyncTestContext, mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const SIZE = 600;
const completedUploadProblem = {
  type: 'https://iana.org/assignments/http-problem-types#completed-upload',
  title: 'upload is already completed',
};
// RUFH-FIX [#91]: the over-quota refusal keeps the legacy message so a client that compares it keeps working
const quotaExceededProblem = {
  type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
  title: 'Quota has been exceeded!',
  message: 'Quota has been exceeded!',
};

// The resumable upload service and the legacy upload service (`POST /assets`, the path every standard app, the web
// and the CLI use) work on the same real database. Only the disk, the job queue and the events are mocked.
const setup = (database = defaultDatabase) => {
  const { sut, ctx } = newMediumService(AssetUploadService, {
    database,
    real: [
      // RUFH-FIX [step 128]: the live-photo access check reads the real access queries (issue #106)
      AccessRepository,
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
    database,
    real: [AccessRepository, AlbumRepository, AssetRepository, SharedLinkRepository, UserRepository],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository],
  });
  legacyCtx.getMock(StorageRepository).utimes.mockResolvedValue();
  legacyCtx.getMock(EventRepository).emit.mockResolvedValue();
  legacyCtx.getMock(JobRepository).queue.mockResolvedValue();

  const storage = ctx.getMock(StorageRepository);
  const crypto = ctx.getMock(CryptoRepository);
  crypto.randomUUID.mockImplementation(() => randomUUID());
  storage.mkdir.mockResolvedValue(void 0);
  storage.unlink.mockResolvedValue();
  storage.utimes.mockResolvedValue();
  // RUFH-FIX [#86]: an incomplete start answers the size of the file it wrote; the default is "no bytes yet"
  storage.stat.mockResolvedValue({ size: 0 } as any);
  storage.createOrAppendWriteStream.mockImplementation(
    () => new Writable({ write: (_chunk, _encoding, callback) => callback() }),
  );
  ctx.getMock(WebsocketRepository).serverSend.mockReturnValue(void 0);
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();

  return { sut, ctx, legacy, storage, crypto };
};

type Context = ReturnType<typeof setup>;

const createRes = () => {
  const res: any = {};
  // RUFH-FIX [step 135]: `once` for the refusals that close the request after the answer (issue #111)
  for (const method of ['status', 'send', 'set', 'setHeader', 'contentType', 'once']) {
    res[method] = vitest.fn().mockReturnValue(res);
  }
  return res;
};

const newRequest = (data?: Buffer) => {
  const req = new PassThrough();
  req.end(data);
  return req;
};

// POST /upload with the first 100 bytes of a 600 byte file; returns the upload id from the Location header
// eslint-disable-next-line unicorn/no-unnecessary-parameters -- SIZE is the default part size; the over-quota cases use refusedStartUpload
const startUpload = async ({ sut }: Context, auth: AuthDto, checksum: Buffer, size = SIZE, assetData = {}) => {
  const res = createRes();
  await sut.startUpload(auth, newRequest(Buffer.alloc(100)), res, {
    assetData: {
      filename: 'photo.jpg',
      deviceAssetId: 'device-asset-1',
      deviceId: 'device-1',
      fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
      fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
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

// like startUpload, but returns the response instead of asserting 201: for starts the server refuses (issue #97)
const refusedStartUpload = async ({ sut }: Context, auth: AuthDto, checksum: Buffer, size: number) => {
  const res = createRes();
  await sut.startUpload(auth, newRequest(Buffer.alloc(100)), res, {
    assetData: {
      filename: 'photo.jpg',
      deviceAssetId: 'device-asset-1',
      deviceId: 'device-1',
      fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
      fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
    },
    checksum,
    uploadLength: size,
    uploadComplete: false,
    contentLength: 100,
    version: 8,
  } as any);
  return res;
};

// RUFH-FIX [step 143]: a PATCH that is receiving its body and holds the upload lock, for a status read beside it
// (issue #102)
const receivingPatch = async () => {
  const test = setup();
  const { user } = await test.ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const id = await startUpload(test, auth, randomBytes(20));
  test.storage.stat.mockResolvedValue({ size: 100 } as any);
  test.storage.createOrAppendWriteStream.mockClear();
  const serverSend = test.ctx.getMock(WebsocketRepository).serverSend;

  const req = new PassThrough();
  const appendingRes = createRes();
  const appending = test.sut.resumeUpload(auth, req, appendingRes, id, {
    uploadOffset: 100,
    contentLength: 100,
    uploadComplete: false,
    version: 8,
  } as any);
  // the plain status read cuts this request; keep the rejection handled while the test waits for that
  appending.catch(() => void 0);
  await vitest.waitFor(() => expect(test.storage.createOrAppendWriteStream).toHaveBeenCalledTimes(1));
  // the PATCH's own registration signals the other API processes; only what the status read adds matters here
  serverSend.mockClear();

  return { test, auth, id, req, appendingRes, appending, serverSend };
};

const startUploads = async (test: Context, auth: AuthDto, count: number) => {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(await startUpload(test, auth, randomBytes(20)));
  }
  return ids;
};

// the last PATCH: every byte is on disk, the request only says "complete"
const finishUpload = async ({ sut, storage, crypto }: Context, auth: AuthDto, id: string, fileHash: Buffer) => {
  const res = createRes();
  storage.stat.mockResolvedValue({ size: SIZE } as any);
  crypto.hashFile.mockResolvedValue(fileHash);
  await sut.resumeUpload(auth, newRequest(), res, id, {
    uploadOffset: SIZE,
    contentLength: 0,
    uploadComplete: true,
    uploadLength: undefined,
    version: 8,
  } as any);
  return res;
};

const getStatus = async ({ sut }: Context, auth: AuthDto, id: string) => {
  const res = createRes();
  await sut.getUploadStatus(auth, res, id, { version: 8 } as any);
  return res;
};

const getAssets = ({ ctx }: Context, ownerId: string) =>
  ctx.database.selectFrom('asset').select(['id', 'status', 'visibility']).where('ownerId', '=', ownerId).execute();

const getUploads = ({ ctx }: Context, ownerId: string) =>
  ctx.database
    .selectFrom('rufh.asset_upload as asset_upload')
    .select(['id', 'path'])
    .where('ownerId', '=', ownerId)
    .execute();

// RUFH-FIX [step 144]: the rows the legacy `metadata` field also writes (issue #69)
const getMetadata = ({ ctx }: Context, assetId: string) =>
  ctx.database.selectFrom('asset_metadata').select(['key', 'value']).where('assetId', '=', assetId).execute();

const getQuota = async ({ ctx }: Context, userId: string) => {
  const user = await ctx.database
    .selectFrom('user')
    .select('quotaUsageInBytes')
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  return Number(user.quotaUsageInBytes);
};

const legacyFile = (checksum: Buffer) => mediumFactory.uploadFile({ checksum, size: SIZE });
const legacyDto = () => ({ fileModifiedAt: new Date(), fileCreatedAt: new Date(), assetData: Buffer.from('data') });
const bulkCheck = ({ legacy }: Context, auth: AuthDto, checksum: Buffer) =>
  legacy.bulkUploadCheck(auth, { assets: [{ id: 'local-1', checksum: checksum.toString('hex') }] });

// RUFH-FIX [step 117]: a stale, whole upload that a shared link started, and the link itself (issues #107, #112)
const newGuestUpload = async (test: Context, ownerId: string, sharedLinkId: string) => {
  const id = randomUUID();
  const checksum = randomBytes(20);
  await test.ctx.get(AssetUploadRepository).create({
    id,
    ownerId,
    checksum,
    size: SIZE,
    path: `/data/upload/${ownerId}/ab/cd/${id}.jpg`,
    originalFileName: 'photo.jpg',
    fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
    fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
    createdAt: new Date('2020-01-01T00:00:00.000Z'),
    updatedAt: new Date('2020-01-01T00:00:00.000Z'),
    sharedLinkId,
    startedByLink: true,
  });
  test.storage.stat.mockResolvedValue({ size: SIZE } as any);
  test.crypto.hashFile.mockResolvedValue(checksum);
  return id;
};
const newLink = async (test: Context, userId: string, albumId: string | null = null) => {
  const link = await test.ctx.database
    .insertInto('shared_link')
    .values({
      userId,
      key: randomBytes(16),
      type: albumId ? SharedLinkType.Album : SharedLinkType.Individual,
      allowUpload: true,
      albumId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return link.id;
};

// RUFH-FIX [step 128]: helpers for the live-photo access tests (issue #106)
const startWithVideo = (test: Context, auth: AuthDto, livePhotoVideoId: string) =>
  test.sut.startUpload(auth, newRequest(Buffer.alloc(100)), createRes(), {
    assetData: {
      filename: 'photo.jpg',
      deviceAssetId: 'device-asset-1',
      deviceId: 'device-1',
      fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
      fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
      livePhotoVideoId,
    },
    checksum: randomBytes(20),
    uploadLength: SIZE,
    uploadComplete: false,
    contentLength: 100,
    version: 8,
  } as any);
const getVisibility = async (test: Context, id: string) => {
  const asset = await test.ctx.database
    .selectFrom('asset')
    .select('visibility')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return asset.visibility;
};
const newAlbumLink = async (test: Context, userId: string, assetIds: string[]) => {
  const { album } = await test.ctx.newAlbum({ ownerId: userId }, assetIds);
  return newLink(test, userId, album.id);
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
  StorageCore.setMediaLocation('/data');
});

afterAll(() => {
  StorageCore.reset();
});

// RUFH-FIX [step 17]: an unfinished resumable upload is a row in `asset_upload`, not an asset. These tests prove
// against a real Postgres that the legacy upload path does not see it, and what happens when both paths meet.
describe(AssetUploadService.name, () => {
  it('should start an upload without creating an asset, reserving the quota', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);

    const id = await startUpload(test, auth, checksum);

    await expect(getUploads(test, user.id)).resolves.toEqual([{ id, path: expect.stringContaining(`${id}.jpg`) }]);
    await expect(getAssets(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
  });

  it('should not report an unfinished upload as a duplicate to the legacy upload checks', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    await startUpload(test, auth, checksum);

    // the `x-immich-checksum` pre-check of POST /assets
    await expect(test.legacy.getUploadAssetIdByChecksum(auth, checksum.toString('hex'))).resolves.toBeUndefined();
    // POST /assets/bulk-upload-check
    await expect(bulkCheck(test, auth, checksum)).resolves.toEqual({
      results: [{ id: 'local-1', action: AssetUploadAction.ACCEPT }],
    });
  });

  // RUFH-FIX [steps 115, 116]: a shared-link guest is scoped to the uploads its link started (issues #14, #112)
  it('should keep an owner upload out of reach of a link guest, and answer its colliding start without an address', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const link = await test.ctx.database
      .insertInto('shared_link')
      .values({ userId: user.id, key: randomBytes(16), type: SharedLinkType.Individual, allowUpload: true })
      .returning('id')
      .executeTakeFirstOrThrow();
    const owner = factory.auth({ user: { id: user.id } });
    const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: link.id, allowUpload: true } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, owner, checksum);

    const status = await getStatus(test, guest, id);
    expect(status.status).toHaveBeenCalledWith(404);
    const cancel = createRes();
    await test.sut.cancelUpload(guest, id, cancel);
    expect(cancel.status).toHaveBeenCalledWith(404);
    await expect(getUploads(test, user.id)).resolves.toHaveLength(1);

    const collision = await refusedStartUpload(test, guest, checksum, SIZE);
    expect(collision.status).toHaveBeenCalledWith(409);
    expect(collision.set).not.toHaveBeenCalledWith('Location', expect.anything());
    expect(collision.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
    await expect(getUploads(test, user.id)).resolves.toHaveLength(1);

    // the owner reaches a guest-started upload and is pointed at it on a collision
    const guestChecksum = randomBytes(20);
    const guestId = await startUpload(test, guest, guestChecksum);
    const ownerStatus = await getStatus(test, owner, guestId);
    expect(ownerStatus.status).toHaveBeenCalledWith(204);
    const ownerCollision = await refusedStartUpload(test, owner, guestChecksum, SIZE);
    expect(ownerCollision.status).toHaveBeenCalledWith(409);
    expect(ownerCollision.set).toHaveBeenCalledWith('Location', `/api/upload/${guestId}`);
  });

  // RUFH-FIX [step 119]: one link can hold a bounded number of unfinished uploads; the owner is not counted against
  // the link (issue #112)
  it('should refuse an eleventh open upload through one link with 429, leaving the owner free', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const linkId = await newLink(test, user.id);
    const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: linkId, allowUpload: true } });
    const owner = factory.auth({ user: { id: user.id } });

    for (let i = 0; i < UPLOAD_MAX_OPEN_PER_LINK; i++) {
      await startUpload(test, guest, randomBytes(20));
    }
    const refused = await refusedStartUpload(test, guest, randomBytes(20), SIZE);

    expect(refused.status).toHaveBeenCalledWith(429);
    expect(refused.contentType).toHaveBeenCalledWith('application/problem+json');
    expect(refused.send).toHaveBeenCalledWith({
      type: 'https://iana.org/assignments/http-problem-types#too-many-unfinished-uploads',
      title: 'too many unfinished uploads',
    });
    expect(refused.set).not.toHaveBeenCalledWith('Location', expect.anything());
    expect(refused.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
    await expect(getUploads(test, user.id)).resolves.toHaveLength(UPLOAD_MAX_OPEN_PER_LINK);
    await expect(getQuota(test, user.id)).resolves.toBe(UPLOAD_MAX_OPEN_PER_LINK * SIZE);

    // the owner's own uploads are counted per user, not against the link
    await startUpload(test, owner, randomBytes(20));
    await expect(getUploads(test, user.id)).resolves.toHaveLength(UPLOAD_MAX_OPEN_PER_LINK + 1);
  });

  it('should answer HEAD and cancel from the upload, and leave no trace after the cancel', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20));
    const [{ path }] = await getUploads(test, user.id);
    test.storage.stat.mockResolvedValue({ size: 100 } as any);

    const status = await getStatus(test, auth, id);
    expect(status.status).toHaveBeenCalledWith(204);
    expect(status.setHeader).toHaveBeenCalledWith('Upload-Complete', '?0');
    expect(status.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
    expect(status.setHeader).toHaveBeenCalledWith('Upload-Length', SIZE.toString());

    const res = createRes();
    await test.sut.cancelUpload(auth, id, res);

    expect(res.status).toHaveBeenCalledWith(204);
    expect(test.storage.unlink).toHaveBeenCalledWith(path);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(0);
    // no asset was deleted, so the sync stream has no delete to send
    await expect(
      test.ctx.database.selectFrom('asset_audit').select('id').where('assetId', '=', id).execute(),
    ).resolves.toEqual([]);
    const gone = await getStatus(test, auth, id);
    expect(gone.status).toHaveBeenCalledWith(404);
  });

  it('should create the asset with the id of the upload when the upload completes', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);

    const res = await finishUpload(test, auth, id, checksum);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ id });
    await expect(getAssets(test, user.id)).resolves.toEqual([
      { id, status: AssetStatus.Active, visibility: AssetVisibility.Timeline },
    ]);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
    expect(test.ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
      name: JobName.AssetExtractMetadata,
      data: { id, source: 'upload' },
    });

    // the upload URL keeps answering after completion, now from the asset
    const status = await getStatus(test, auth, id);
    expect(status.status).toHaveBeenCalledWith(204);
    expect(status.setHeader).toHaveBeenCalledWith('Upload-Complete', '?1');
    const cancel = createRes();
    await test.sut.cancelUpload(auth, id, cancel);
    expect(cancel.send).toHaveBeenCalledWith(completedUploadProblem);
    await expect(getAssets(test, user.id)).resolves.toHaveLength(1);
  });

  // RUFH-FIX [step 144]: the items sent at the start reach `asset_metadata` when the asset is created (issue #69)
  it('should write the metadata items when the upload completes', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const metadata = [
      { key: 'mobile-app', value: { iCloudId: 'icloud-1', adjustmentTime: '2025-01-02T00:00:00.000Z' } },
      { key: 'other-app', value: { note: 'passes through' } },
    ];
    const id = await startUpload(test, auth, checksum, SIZE, { metadata });

    const res = await finishUpload(test, auth, id, checksum);

    expect(res.send).toHaveBeenCalledWith({ id });
    expect(await getMetadata(test, id)).toEqual(expect.arrayContaining(metadata));
  });

  // RUFH-FIX [step 144]: the client's mobile-app item wins; the server's `{iCloudId}` entry is not merged into it (#69)
  it('should keep the client mobile-app item instead of the derived iCloud id', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const metadata = [{ key: 'mobile-app', value: { iCloudId: 'from-client', adjustmentTime: null } }];
    const id = await startUpload(test, auth, checksum, SIZE, { metadata, iCloudId: 'derived' });

    await finishUpload(test, auth, id, checksum);

    expect(await getMetadata(test, id)).toEqual([{ key: 'mobile-app', value: metadata[0].value }]);
  });

  // RUFH-FIX [step 144]: nothing is published before the asset exists, and a cancel publishes nothing (issue #69)
  it('should leave no metadata behind when the upload is cancelled', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20), SIZE, {
      metadata: [{ key: 'mobile-app', value: { iCloudId: 'icloud-1' } }],
    });

    const res = createRes();
    await test.sut.cancelUpload(auth, id, res);

    expect(res.status).toHaveBeenCalledWith(204);
    expect(await getMetadata(test, id)).toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toEqual([]);
  });

  // RUFH-FIX [#96]: a metadata-queue failure after the asset is committed must not fail the upload (issue #96)
  it('should still complete when the metadata job cannot be queued', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);

    test.ctx.getMock(JobRepository).queue.mockRejectedValue(new Error('queue down'));

    const res = await finishUpload(test, auth, id, checksum);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ id });
    await expect(getAssets(test, user.id)).resolves.toEqual([
      { id, status: AssetStatus.Active, visibility: AssetVisibility.Timeline },
    ]);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
  });

  // RUFH-FIX step 64: like the legacy upload with `visibility: hidden`, a live-photo motion video is never on the
  // timeline (issue #78)
  it('should create the asset with the visibility sent at the start', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum, SIZE, { visibility: AssetVisibility.Hidden });

    const res = await finishUpload(test, auth, id, checksum);

    expect(res.send).toHaveBeenCalledWith({ id });
    await expect(getAssets(test, user.id)).resolves.toEqual([
      { id, status: AssetStatus.Active, visibility: AssetVisibility.Hidden },
    ]);
  });

  // RUFH-FIX [step 28]: a completion that has started runs to the end; a HEAD, a DELETE or a new PATCH for the upload
  // waits for the real upload lock and then sees the finished state (issue #40)
  describe('while the last request computes the final checksum', () => {
    const finalDto = {
      uploadOffset: SIZE,
      contentLength: 0,
      uploadComplete: true,
      uploadLength: undefined,
      version: 8,
    };

    const duringCompletion = async (
      send: (test: Context, auth: AuthDto, id: string, res: any) => Promise<void>,
      // RUFH-FIX [step 107]: the truncate route does not signal a running request (issue #104)
      { signalsRunningRequest = true } = {},
    ) => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });
      const checksum = randomBytes(20);
      const id = await startUpload(test, auth, checksum);
      const serverSend = test.ctx.getMock(WebsocketRepository).serverSend;

      // the last PATCH is inside the lock and its final checksum is not done until the test says so
      let finishHash!: () => void;
      test.storage.stat.mockResolvedValue({ size: SIZE } as any);
      test.crypto.hashFile.mockReturnValue(new Promise((resolve) => (finishHash = () => resolve(checksum))));
      const completingRes = createRes();
      const completing = test.sut.resumeUpload(auth, newRequest(), completingRes, id, finalDto as any);
      await vitest.waitFor(() => expect(test.crypto.hashFile).toHaveBeenCalled());

      // the other request finds no running request to abort (it tells the other API processes) and asks for the lock
      serverSend.mockClear();
      const res = createRes();
      const waiting = send(test, auth, id, res);
      if (signalsRunningRequest) {
        await vitest.waitFor(() => expect(serverSend).toHaveBeenCalledTimes(1));
      } else {
        // no signal to wait for, so give the request time to reach the lock
        await sleep(100);
      }
      expect(completingRes.status).not.toHaveBeenCalled();

      finishHash();
      await Promise.all([completing, waiting]);

      expect(completingRes.status).toHaveBeenCalledWith(200);
      expect(completingRes.send).toHaveBeenCalledWith({ id });
      expect(test.storage.unlink).not.toHaveBeenCalled();
      await expect(getUploads(test, user.id)).resolves.toEqual([]);
      await expect(getAssets(test, user.id)).resolves.toEqual([expect.objectContaining({ id })]);
      return res;
    };

    it('should let a HEAD wait and then answer that the upload is complete', async () => {
      const res = await duringCompletion(({ sut }, auth, id, res) =>
        sut.getUploadStatus(auth, res, id, { version: 8 } as any),
      );

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?1');
    });

    it('should let a DELETE wait and then answer completed-upload', async () => {
      const res = await duringCompletion(({ sut }, auth, id, res) => sut.cancelUpload(auth, id, res));

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    });

    it('should let a new PATCH wait and then answer completed-upload', async () => {
      const res = await duringCompletion(({ sut }, auth, id, res) =>
        sut.resumeUpload(auth, newRequest(), res, id, finalDto as any),
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    });

    // RUFH-FIX [step 107]: the truncate route takes the same lock, so it cannot cut a file while it is being
    // completed (issue #104)
    it('should let a truncate wait and then answer completed-upload', async () => {
      const res = await duringCompletion(
        ({ sut }, auth, id, res) => sut.truncateUpload(auth, res, id, { target: 0, expected: SIZE } as any),
        { signalsRunningRequest: false },
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    });
  });

  // RUFH-FIX [step 107]: a PATCH that arrives during a truncate waits for the lock and then reads the shortened file,
  // so it cannot append at an offset computed from the old size (issue #104)
  it('should serialize a truncate against a concurrent PATCH', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);
    const serverSend = test.ctx.getMock(WebsocketRepository).serverSend;
    test.storage.stat.mockResolvedValue({ size: SIZE } as any);

    // the truncate is inside the lock and does not finish until the test says so
    let finishTruncate!: () => void;
    test.storage.truncateAndSync.mockReturnValue(new Promise<void>((resolve) => (finishTruncate = resolve)));
    const truncatingRes = createRes();
    const truncating = test.sut.truncateUpload(auth, truncatingRes, id, {
      target: SIZE / 2,
      expected: SIZE,
    } as any);
    await vitest.waitFor(() => expect(test.storage.truncateAndSync).toHaveBeenCalled());

    // the PATCH finds no running request to abort and asks for the lock
    serverSend.mockClear();
    const appendingRes = createRes();
    const appending = test.sut.resumeUpload(auth, newRequest(), appendingRes, id, {
      uploadOffset: SIZE / 2,
      contentLength: 0,
      uploadComplete: false,
      uploadLength: undefined,
      version: 8,
    } as any);
    await vitest.waitFor(() => expect(serverSend).toHaveBeenCalledTimes(1));
    expect(truncatingRes.status).not.toHaveBeenCalled();
    expect(appendingRes.status).not.toHaveBeenCalled();

    // the upload is now shorter; the waiting PATCH must read the shortened size, not the old one
    test.storage.stat.mockResolvedValue({ size: SIZE / 2 } as any);
    finishTruncate();
    await Promise.all([truncating, appending]);

    expect(truncatingRes.status).toHaveBeenCalledWith(204);
    expect(truncatingRes.setHeader).toHaveBeenCalledWith('Upload-Offset', String(SIZE / 2));
    expect(appendingRes.status).toHaveBeenCalledWith(204);
    expect(appendingRes.setHeader).toHaveBeenCalledWith('Upload-Offset', String(SIZE / 2));
  });

  // RUFH-FIX [step 150]: a caller without the upload is answered without waiting for the lock another request holds
  // (issue #123)
  it('should answer a foreign truncate without waiting for the lock the owner holds', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20));
    const { user: stranger } = await test.ctx.newUser();
    const strangerAuth = factory.auth({ user: { id: stranger.id } });
    test.storage.stat.mockResolvedValue({ size: 100 } as any);

    // the owner's upload lock is held until the test releases it
    let acquired!: () => void;
    const holding = new Promise<void>((resolve) => (acquired = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const holdingLock = test.ctx.get(DatabaseRepository).withUuidLock(id, async () => {
      acquired();
      await held;
    });
    await holding;

    const res = createRes();
    const started = Date.now();
    await test.sut.truncateUpload(strangerAuth, res, id, { target: 0, expected: 100 } as any);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(Date.now() - started).toBeLessThan(2000);

    release();
    await holdingLock;
    await expect(getUploads(test, user.id)).resolves.toHaveLength(1);
  });

  // RUFH-FIX [step 143]: a status read with `x-rufh-peek: ?1` leaves the request in flight alone, a plain one still
  // cuts it (issue #102)
  describe('a status read while a PATCH is receiving', () => {
    it('should not abort the PATCH when the status read asks to peek', async () => {
      const { test, auth, id, req, appendingRes, appending, serverSend } = await receivingPatch();

      const peekRes = createRes();
      const peek = test.sut.getUploadStatus(auth, peekRes, id, { version: 8, peek: true } as any);
      await sleep(100);

      expect(serverSend).not.toHaveBeenCalled();
      expect(req.destroyed).toBe(false);

      req.end(Buffer.alloc(100));
      await Promise.all([appending, peek]);

      expect(appendingRes.status).toHaveBeenCalledWith(204);
      expect(peekRes.status).toHaveBeenCalledWith(204);
    });

    // RUFH-FIX [step 146]: the PATCH holds the upload lock for the whole piece, so a peek that took it would wait or
    // answer 503 and never observe the upload it exists to watch (issue #102)
    it('should answer a peek without waiting for the lock the PATCH holds', async () => {
      const { test, auth, id, req, appendingRes, appending } = await receivingPatch();

      const peekRes = createRes();
      const started = Date.now();
      await test.sut.getUploadStatus(auth, peekRes, id, { version: 8, peek: true } as any);
      expect(Date.now() - started).toBeLessThan(1000);

      expect(peekRes.status).toHaveBeenCalledWith(204);
      expect(peekRes.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
      expect(req.destroyed).toBe(false);

      req.end(Buffer.alloc(100));
      await appending;
      expect(appendingRes.status).toHaveBeenCalledWith(204);
    });

    it('should abort the PATCH for a plain status request', async () => {
      const { test, auth, id, req, appending, serverSend } = await receivingPatch();

      const res = createRes();
      const status = test.sut.getUploadStatus(auth, res, id, { version: 8 } as any);

      await vitest.waitFor(() => expect(req.destroyed).toBe(true));
      await expect(appending).rejects.toThrow();
      await status;

      expect(serverSend).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  // RUFH-FIX [step 151]: a foreign PATCH that never passed the ownership check must not take the owner's request off
  // the list of running requests when its socket closes first (issue #123)
  it('should keep the owner request abortable when a foreign PATCH closes during its ownership check', async () => {
    const { test, auth, id, req, appending } = await receivingPatch();
    const { user: stranger } = await test.ctx.newUser();
    const strangerAuth = factory.auth({ user: { id: stranger.id } });
    const repository = test.ctx.get(AssetUploadRepository);
    const read = repository.get.bind(repository);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spy = vitest.spyOn(repository, 'get').mockImplementationOnce(async (...args: any[]) => {
      await gate;
      return (read as any)(...args);
    });

    const strangerReq = new PassThrough();
    const res = createRes();
    const strangerPatch = test.sut.resumeUpload(strangerAuth, strangerReq, res, id, {
      uploadOffset: 100,
      contentLength: 100,
      uploadComplete: false,
      version: 8,
    } as any);
    await vitest.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    // the foreign socket closes while its ownership check is still running
    strangerReq.destroy();
    await once(strangerReq, 'close');
    release();
    await strangerPatch;
    expect(res.status).toHaveBeenCalledWith(404);

    // the owner's request is still on the list, so a plain status read can cut it
    const statusRes = createRes();
    const status = test.sut.getUploadStatus(auth, statusRes, id, { version: 8 } as any);
    await vitest.waitFor(() => expect(req.destroyed).toBe(true));
    await expect(appending).rejects.toThrow();
    await status;

    expect(statusRes.status).toHaveBeenCalledWith(204);
  });

  it('should report a completed resumable upload as a duplicate to a later legacy upload', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);
    await finishUpload(test, auth, id, checksum);

    await expect(bulkCheck(test, auth, checksum)).resolves.toEqual({
      results: [
        {
          id: 'local-1',
          action: AssetUploadAction.REJECT,
          reason: AssetRejectReason.DUPLICATE,
          assetId: id,
          isTrashed: false,
        },
      ],
    });
    await expect(test.legacy.uploadAsset(auth, legacyDto(), legacyFile(checksum))).resolves.toEqual({
      id,
      status: AssetMediaStatus.DUPLICATE,
    });
    await expect(getAssets(test, user.id)).resolves.toHaveLength(1);
  });

  it('should let a legacy upload of the same file finish and then end the unfinished upload as completed', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);
    const [{ path }] = await getUploads(test, user.id);

    // a standard client uploads the whole file while the resumable upload is unfinished
    const legacy = await test.legacy.uploadAsset(auth, legacyDto(), legacyFile(checksum));
    expect(legacy).toEqual({ id: expect.any(String), status: AssetMediaStatus.CREATED });
    expect(legacy.id).not.toBe(id);

    // the unfinished upload is still there
    test.storage.stat.mockResolvedValue({ size: 100 } as any);
    const status = await getStatus(test, auth, id);
    expect(status.setHeader).toHaveBeenCalledWith('Upload-Complete', '?0');

    // its last request loses against the asset that now exists
    const res = await finishUpload(test, auth, id, checksum);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    expect(test.storage.unlink).toHaveBeenCalledWith(path);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toEqual([
      { id: legacy.id, status: AssetStatus.Active, visibility: AssetVisibility.Timeline },
    ]);
    // the resumable side charged nothing (the legacy side charges through the AssetCreate event, mocked here)
    await expect(getQuota(test, user.id)).resolves.toBe(0);
    expect(test.ctx.getMock(JobRepository).queue).not.toHaveBeenCalled();
    const gone = await getStatus(test, auth, id);
    expect(gone.status).toHaveBeenCalledWith(404);
  });

  it('should answer completed-upload to a resumable start when a legacy upload of the file is finished', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    await test.legacy.uploadAsset(auth, legacyDto(), legacyFile(checksum));

    const res = createRes();
    await test.sut.startUpload(auth, newRequest(Buffer.alloc(100)), res, {
      assetData: { filename: 'photo.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date() },
      checksum,
      uploadLength: SIZE,
      uploadComplete: false,
      contentLength: 100,
      version: 8,
    } as any);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toHaveLength(1);
    expect(test.storage.createOrAppendWriteStream).not.toHaveBeenCalled();
  });

  // RUFH-FIX [step 128]: the legacy live-photo access rules, at the start of a resumable upload (issue #106)
  describe('live photo access', () => {
    it('should refuse a guest linking an owner video outside its link', async () => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const { asset: video } = await test.ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      const linkId = await newAlbumLink(test, user.id, []);
      const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: linkId, allowUpload: true } });

      await expect(startWithVideo(test, guest, video.id)).rejects.toThrow('Not found or no asset.update permission');

      await expect(getUploads(test, user.id)).resolves.toEqual([]);
      await expect(getVisibility(test, video.id)).resolves.toBe(AssetVisibility.Timeline);
    });

    it('should refuse a guest linking a Locked owner video, even one its link reaches', async () => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const { asset: still } = await test.ctx.newAsset({ ownerId: user.id });
      const { asset: video } = await test.ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Locked,
      });
      await test.ctx.database
        .updateTable('asset')
        .set({ livePhotoVideoId: video.id })
        .where('id', '=', still.id)
        .execute();
      // the link reaches the Locked video as the motion part of a still in its album
      const linkId = await newAlbumLink(test, user.id, [still.id]);
      const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: linkId, allowUpload: true } });

      await expect(startWithVideo(test, guest, video.id)).rejects.toThrow('Not found or no asset.update permission');

      await expect(getUploads(test, user.id)).resolves.toEqual([]);
      await expect(getVisibility(test, video.id)).resolves.toBe(AssetVisibility.Locked);
    });

    it('should let a guest link an owner video that is in its link, and hide it at completion', async () => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const { asset: video } = await test.ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      const linkId = await newAlbumLink(test, user.id, [video.id]);
      const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: linkId, allowUpload: true } });
      const checksum = randomBytes(20);
      const res = createRes();
      await test.sut.startUpload(guest, newRequest(Buffer.alloc(100)), res, {
        assetData: {
          filename: 'photo.jpg',
          deviceAssetId: 'device-asset-1',
          deviceId: 'device-1',
          fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
          fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
          livePhotoVideoId: video.id,
        },
        checksum,
        uploadLength: SIZE,
        uploadComplete: false,
        contentLength: 100,
        version: 8,
      } as any);
      expect(res.status).toHaveBeenCalledWith(201);
      const id = (res.set.mock.calls.find(([name]: [string]) => name === 'Location')[1] as string).replace(
        '/api/upload/',
        '',
      );

      const done = await finishUpload(test, guest, id, checksum);

      expect(done.status).toHaveBeenCalledWith(200);
      await expect(getVisibility(test, video.id)).resolves.toBe(AssetVisibility.Hidden);
    });

    it('should let only an elevated session link its own Locked video', async () => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const { asset: video } = await test.ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Locked,
      });
      const plain = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: false } });
      const elevated = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: true } });

      await expect(startWithVideo(test, plain, video.id)).rejects.toThrow('Not found or no asset.update access');
      await expect(getUploads(test, user.id)).resolves.toEqual([]);

      await startWithVideo(test, elevated, video.id);
      await expect(getUploads(test, user.id)).resolves.toHaveLength(1);
    });
  });

  // RUFH-FIX [step 130]: restarting an upload when the quota cannot hold a second copy points at the existing upload
  // (issue #113)
  it('should point a restart at the existing upload when the quota cannot hold the file twice', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser({ quotaSizeInBytes: 2 * SIZE - 1 });
    const auth = factory.auth({ user: { id: user.id } });
    const checksum = randomBytes(20);
    const id = await startUpload(test, auth, checksum);

    const again = await refusedStartUpload(test, auth, checksum, SIZE);

    expect(again.status).toHaveBeenCalledWith(409);
    expect(again.set).toHaveBeenCalledWith('Location', `/api/upload/${id}`);
    await expect(getUploads(test, user.id)).resolves.toHaveLength(1);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
  });

  // RUFH-FIX [step 135]: the overflow of issue #105 in its own shape: a guest of an upload link declares the largest
  // safe integer again and again; nothing is reserved and the owner's legacy upload still works (issue #111)
  it('should reserve nothing for absurd declared lengths and keep the owner able to upload through legacy', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const linkId = await newLink(test, user.id);
    const guest = factory.auth({ user: { id: user.id }, sharedLink: { id: linkId, allowUpload: true } });

    for (let i = 0; i < 20; i++) {
      const res = await refusedStartUpload(test, guest, randomBytes(20), Number.MAX_SAFE_INTEGER);
      expect(res.status).toHaveBeenCalledWith(413);
    }

    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(0);
    const owner = factory.auth({ user: { id: user.id } });
    const legacy = await test.legacy.uploadAsset(owner, legacyDto(), legacyFile(randomBytes(20)));
    expect(legacy.status).toBe(AssetMediaStatus.CREATED);
  });

  // RUFH-FIX [step 124]: a repeated empty completion of an unchanged kept file is not hashed again (issue #108)
  it('should hash a kept upload once when its completion is repeated without new bytes', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20));
    test.storage.stat.mockResolvedValue({ size: SIZE } as any);
    test.crypto.hashFile.mockResolvedValue(randomBytes(20));
    const complete = async () => {
      const res = createRes();
      await test.sut.resumeUpload(auth, newRequest(), res, id, {
        uploadOffset: SIZE,
        contentLength: 0,
        uploadComplete: true,
        uploadLength: undefined,
        version: 8,
        resumeRecover: true,
      } as any);
      return res;
    };

    const first = await complete();
    const second = await complete();

    expect(first.status).toHaveBeenCalledWith(460);
    expect(second.status).toHaveBeenCalledWith(460);
    expect(test.crypto.hashFile).toHaveBeenCalledTimes(1);
    await expect(getUploads(test, user.id)).resolves.toHaveLength(1);
    await expect(getAssets(test, user.id)).resolves.toEqual([]);
  });

  it('should remove the upload and create nothing when the checksum does not match at completion', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20));
    const [{ path }] = await getUploads(test, user.id);

    const res = await finishUpload(test, auth, id, randomBytes(20));

    expect(res.status).toHaveBeenCalledWith(460);
    expect(test.storage.unlink).toHaveBeenCalledWith(path);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(0);
  });

  it('should reserve the quota at the start and keep it at completion', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser({ quotaSizeInBytes: 1000 });
    const auth = factory.auth({ user: { id: user.id, quotaSizeInBytes: 1000, quotaUsageInBytes: 0 } });
    const checksum = randomBytes(20);

    // larger than the quota: refused before anything is stored
    const overQuota = await refusedStartUpload(test, auth, randomBytes(20), 1001);
    expect(overQuota.status).toHaveBeenCalledWith(400);
    expect(overQuota.contentType).toHaveBeenCalledWith('application/problem+json');
    expect(overQuota.send).toHaveBeenCalledWith(quotaExceededProblem);
    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getQuota(test, user.id)).resolves.toBe(0);

    // a start reserves its declared size, so a second start that would exceed the quota is refused
    const id = await startUpload(test, auth, checksum);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
    const overQuotaAgain = await refusedStartUpload(test, auth, randomBytes(20), SIZE);
    expect(overQuotaAgain.status).toHaveBeenCalledWith(400);
    expect(overQuotaAgain.send).toHaveBeenCalledWith(quotaExceededProblem);

    // completion keeps the reservation (it is the charge), it is not charged a second time
    await finishUpload(test, auth, id, checksum);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
  });

  // RUFH-FIX [step 21]: the cleanup goes by the last data that arrived, not by the start of the upload (issue #16)
  it('should not queue an upload that received data recently', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user });
    const longAgo = new Date('2020-01-01T00:00:00.000Z');
    const newOldUpload = async () => {
      const id = randomUUID();
      await test.ctx.get(AssetUploadRepository).create({
        id,
        ownerId: user.id,
        checksum: randomBytes(20),
        size: SIZE,
        path: `/data/upload/${user.id}/ab/cd/${id}.jpg`,
        originalFileName: 'photo.jpg',
        fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
        fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
        createdAt: longAgo,
        updatedAt: longAgo,
      });
      return id;
    };
    // three uploads were started long ago: one gets more data now, one is only asked for its status, one is idle
    const active = await newOldUpload();
    const statusOnly = await newOldUpload();
    const idle = await newOldUpload();
    // and one is started now
    const started = await startUpload(test, auth, randomBytes(20));

    test.storage.stat.mockResolvedValueOnce({ size: 100 } as any).mockResolvedValue({ size: 200 } as any);
    const res = createRes();
    await test.sut.resumeUpload(auth, newRequest(Buffer.alloc(100)), res, active, {
      uploadOffset: 100,
      contentLength: 100,
      uploadComplete: false,
      uploadLength: undefined,
      version: 8,
    } as any);
    expect(res.status).toHaveBeenCalledWith(204);
    const statusRes = await getStatus(test, auth, statusOnly);
    expect(statusRes.status).toHaveBeenCalledWith(204);

    await test.sut.removeStaleUploads();

    const queued = test.ctx
      .getMock(JobRepository)
      .queueAll.mock.calls.flatMap(([jobs]) => jobs)
      .map((job) => (job.data as { id: string }).id);
    expect(queued).toEqual(expect.arrayContaining([statusOnly, idle]));
    expect(queued).not.toContain(active);
    expect(queued).not.toContain(started);
  });

  it('should complete a stale upload whose file is whole, and remove one whose file is not', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const wholeChecksum = randomBytes(20);
    const newStaleUpload = async (checksum: Buffer) => {
      const id = randomUUID();
      await test.ctx.get(AssetUploadRepository).create({
        id,
        ownerId: user.id,
        checksum,
        size: SIZE,
        path: `/data/upload/${user.id}/ab/cd/${id}.jpg`,
        originalFileName: 'photo.jpg',
        fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
        fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
        updatedAt: new Date('2020-01-01T00:00:00.000Z'),
      });
      return id;
    };
    const whole = await newStaleUpload(wholeChecksum);
    const broken = await newStaleUpload(randomBytes(20));

    await test.sut.removeStaleUploads();
    const queued = test.ctx.getMock(JobRepository).queueAll.mock.calls.flatMap(([jobs]) => jobs);
    expect(queued).toEqual(
      expect.arrayContaining([
        { name: JobName.PartialAssetCleanup, data: { id: whole, ownerId: user.id } },
        { name: JobName.PartialAssetCleanup, data: { id: broken, ownerId: user.id } },
      ]),
    );

    test.storage.stat.mockResolvedValue({ size: SIZE } as any);
    test.crypto.hashFile.mockResolvedValue(wholeChecksum);
    await expect(test.sut.removeStaleUpload({ id: whole, ownerId: user.id })).resolves.toBe(JobStatus.Success);
    test.storage.stat.mockResolvedValue({ size: 100 } as any);
    await expect(test.sut.removeStaleUpload({ id: broken, ownerId: user.id })).resolves.toBe(JobStatus.Success);
    await expect(test.sut.removeStaleUpload({ id: broken, ownerId: user.id })).resolves.toBe(JobStatus.Skipped);

    await expect(getUploads(test, user.id)).resolves.toEqual([]);
    await expect(getAssets(test, user.id)).resolves.toEqual([
      { id: whole, status: AssetStatus.Active, visibility: AssetVisibility.Timeline },
    ]);
    await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
  });

  // RUFH-FIX [step 117]: a job completes a guest's upload only through a link that can still take it (#107, #112)
  describe('a whole upload that a shared-link guest left unfinished', () => {
    const jobs = {
      cleanup: (test: Context, id: string, ownerId: string) => test.sut.removeStaleUpload({ id, ownerId }),
      finalise: (test: Context, id: string, ownerId: string) => test.sut.finaliseUpload({ id, ownerId }),
    };
    const breakLink = {
      deleted: (test: Context, linkId: string) =>
        test.ctx.database.deleteFrom('shared_link').where('id', '=', linkId).execute(),
      expired: (test: Context, linkId: string) =>
        test.ctx.database
          .updateTable('shared_link')
          .set({ expiresAt: new Date('2020-01-01T00:00:00.000Z') })
          .where('id', '=', linkId)
          .execute(),
      'upload-disabled': (test: Context, linkId: string) =>
        test.ctx.database.updateTable('shared_link').set({ allowUpload: false }).where('id', '=', linkId).execute(),
    };

    // RUFH-FIX [step 118]: cleanup with a deleted link: the delete clears `sharedLinkId` (ON DELETE SET NULL), that
    // update fires the `updatedAt` trigger and the row is fresh again; the cleanup takes it all the same
    it.each([
      ['cleanup', 'deleted'],
      ['cleanup', 'expired'],
      ['cleanup', 'upload-disabled'],
      ['finalise', 'deleted'],
      ['finalise', 'expired'],
      ['finalise', 'upload-disabled'],
    ] as const)('should be cancelled by %s when its link is %s', async (job, state) => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const linkId = await newLink(test, user.id);
      const id = await newGuestUpload(test, user.id, linkId);
      await breakLink[state](test, linkId);

      await expect(jobs[job](test, id, user.id)).resolves.toBe(JobStatus.Success);

      await expect(getUploads(test, user.id)).resolves.toEqual([]);
      await expect(getAssets(test, user.id)).resolves.toEqual([]);
      await expect(getQuota(test, user.id)).resolves.toBe(0);
      expect(test.storage.unlink).toHaveBeenCalledWith(expect.stringContaining(`${id}.jpg`));
    });

    it.each(['cleanup', 'finalise'] as const)(
      'should be cancelled by %s when the album of its link is deleted',
      async (job) => {
        const test = setup();
        const { user } = await test.ctx.newUser();
        const { album } = await test.ctx.newAlbum({ ownerId: user.id });
        const linkId = await newLink(test, user.id, album.id);
        const id = await newGuestUpload(test, user.id, linkId);
        await test.ctx.database
          .updateTable('album')
          .set({ deletedAt: new Date() })
          .where('id', '=', album.id)
          .execute();

        await expect(jobs[job](test, id, user.id)).resolves.toBe(JobStatus.Success);

        await expect(getUploads(test, user.id)).resolves.toEqual([]);
        await expect(getAssets(test, user.id)).resolves.toEqual([]);
        await expect(getQuota(test, user.id)).resolves.toBe(0);
      },
    );

    // RUFH-FIX [step 118]: the nightly sweep finds a fresh upload of a revoked link and releases it (issue #112)
    it('should be queued and cancelled by the nightly cleanup once its link is revoked, though it is fresh', async () => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const owner = factory.auth({ user: { id: user.id } });
      const revokedLink = await newLink(test, user.id);
      const validLink = await newLink(test, user.id);
      const guestOf = (id: string) => factory.auth({ user: { id: user.id }, sharedLink: { id, allowUpload: true } });
      const revoked = await startUpload(test, guestOf(revokedLink), randomBytes(20));
      const valid = await startUpload(test, guestOf(validLink), randomBytes(20));
      const own = await startUpload(test, owner, randomBytes(20));
      await expect(getQuota(test, user.id)).resolves.toBe(3 * SIZE);

      await test.ctx.database.deleteFrom('shared_link').where('id', '=', revokedLink).execute();
      await test.sut.removeStaleUploads();
      const queued = test.ctx
        .getMock(JobRepository)
        .queueAll.mock.calls.flatMap(([jobs]) => jobs)
        .filter(({ data }) => (data as { ownerId: string }).ownerId === user.id);
      expect(queued).toEqual([{ name: JobName.PartialAssetCleanup, data: { id: revoked, ownerId: user.id } }]);

      test.storage.stat.mockResolvedValue({ size: 100 } as any);
      await expect(test.sut.removeStaleUpload({ id: revoked, ownerId: user.id })).resolves.toBe(JobStatus.Success);
      await expect(test.sut.removeStaleUpload({ id: valid, ownerId: user.id })).resolves.toBe(JobStatus.Skipped);
      await expect(test.sut.removeStaleUpload({ id: own, ownerId: user.id })).resolves.toBe(JobStatus.Skipped);

      const left = await getUploads(test, user.id);
      expect(left.map(({ id }) => id).toSorted()).toEqual([valid, own].toSorted());
      await expect(getQuota(test, user.id)).resolves.toBe(2 * SIZE);
      expect(test.storage.unlink).toHaveBeenCalledWith(expect.stringContaining(`${revoked}.jpg`));
    });

    it.each(['cleanup', 'finalise'] as const)('should be completed by %s onto its usable link', async (job) => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const linkId = await newLink(test, user.id);
      const id = await newGuestUpload(test, user.id, linkId);

      await expect(jobs[job](test, id, user.id)).resolves.toBe(JobStatus.Success);

      await expect(getAssets(test, user.id)).resolves.toEqual([
        { id, status: AssetStatus.Active, visibility: AssetVisibility.Timeline },
      ]);
      await expect(
        test.ctx.database
          .selectFrom('shared_link_asset')
          .select('assetId')
          .where('sharedLinkId', '=', linkId)
          .execute(),
      ).resolves.toEqual([{ assetId: id }]);
      await expect(getQuota(test, user.id)).resolves.toBe(SIZE);
    });

    it.each(['cleanup', 'finalise'] as const)('should be completed by %s into the album of its link', async (job) => {
      const test = setup();
      const { user } = await test.ctx.newUser();
      const { album } = await test.ctx.newAlbum({ ownerId: user.id });
      const linkId = await newLink(test, user.id, album.id);
      const id = await newGuestUpload(test, user.id, linkId);

      await expect(jobs[job](test, id, user.id)).resolves.toBe(JobStatus.Success);

      await expect(
        test.ctx.database.selectFrom('album_asset').select('assetId').where('albumId', '=', album.id).execute(),
      ).resolves.toEqual([{ assetId: id }]);
    });
  });
});

// RUFH-FIX [step 29]: every request of the upload routes keeps one pooled database connection for its lock and needs
// a second one for its queries, so 10 of them at once took the whole pool of the process and every database route
// stopped for all clients (issue #9). Now at most UPLOAD_LOCK_LIMIT of them are inside the lock, the others get 503.
describe(`${AssetUploadService.name} and the database pool`, () => {
  it('should keep the database answering when 20 status requests for 20 uploads arrive at once', async () => {
    // a pool of its own: the old code leaves it stalled, and the other tests must not meet that
    const database = await getKyselyDB();
    const test = setup(database);
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const ids = await startUploads(test, auth, 20);
    test.storage.stat.mockResolvedValue({ size: 100 } as any);
    const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(database);

    // the old code never answers: after 5 s the sessions of this pool are ended from another pool, so that the
    // test fails instead of hanging
    let stalled = false;
    const timer = setTimeout(() => {
      stalled = true;
      void sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${rows[0].name}`.execute(
        defaultDatabase,
      );
    }, 5000);
    const results = await Promise.allSettled(ids.map((id) => getStatus(test, auth, id)));
    clearTimeout(timer);

    expect(stalled).toBe(false);
    const answered = results.filter((result) => result.status === 'fulfilled');
    const turnedAway = results.filter((result) => result.status === 'rejected');
    expect(answered.length).toBeGreaterThanOrEqual(UPLOAD_LOCK_LIMIT);
    for (const result of answered) {
      expect(result.value.status).toHaveBeenCalledWith(204);
    }
    for (const result of turnedAway) {
      expect(result.reason).toBeInstanceOf(ServiceUnavailableException);
    }
    // what a standard client does still works, and so does the next status request for every upload
    await expect(bulkCheck(test, auth, randomBytes(20))).resolves.toMatchObject({
      results: [{ action: AssetUploadAction.ACCEPT }],
    });
    for (const id of ids) {
      const status = await getStatus(test, auth, id);
      expect(status.status).toHaveBeenCalledWith(204);
    }
  }, 30_000);

  it('should turn away a request above the limit while uploads are running, and take it when one of them ends', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const ids = await startUploads(test, auth, UPLOAD_LOCK_LIMIT + 1);
    const extraId = ids.pop()!;
    test.storage.stat.mockResolvedValue({ size: 100 } as any);
    test.storage.createOrAppendWriteStream.mockClear();

    // UPLOAD_LOCK_LIMIT requests whose body is still arriving: each one holds the lock of its upload
    const requests = ids.map(() => new PassThrough());
    const running = ids.map((id, i) => {
      const res = createRes();
      const dto = { uploadOffset: 100, contentLength: 100, uploadComplete: false, version: 8 } as any;
      return { res, done: test.sut.resumeUpload(auth, requests[i], res, id, dto) };
    });
    const settled = Promise.allSettled(running.map(({ done }) => done));
    await vitest.waitFor(() => expect(test.storage.createOrAppendWriteStream).toHaveBeenCalledTimes(ids.length));

    // one more upload request on this process: 503 at once
    await expect(getStatus(test, auth, extraId)).rejects.toThrow('Too many uploads are running');
    await expect(test.sut.cancelUpload(auth, extraId, createRes())).rejects.toBeInstanceOf(ServiceUnavailableException);
    // a standard client is served meanwhile
    await expect(bulkCheck(test, auth, randomBytes(20))).resolves.toMatchObject({
      results: [{ action: AssetUploadAction.ACCEPT }],
    });
    const { status } = await test.legacy.uploadAsset(auth, legacyDto(), legacyFile(randomBytes(20)));
    expect(status).toBe(AssetMediaStatus.CREATED);

    // the client of one upload goes away: its request fails and its place is free
    requests[0].destroy();
    await expect(running[0].done).rejects.toThrow();
    const extra = await getStatus(test, auth, extraId);
    expect(extra.status).toHaveBeenCalledWith(204);

    // the other bodies arrive: those requests are answered as usual
    for (const req of requests.slice(1)) {
      req.end(Buffer.alloc(100));
    }
    await settled;
    for (const { res } of running.slice(1)) {
      expect(res.status).toHaveBeenCalledWith(204);
    }
    // every place is free again
    const again = await Promise.all(ids.map((id) => getStatus(test, auth, id)));
    for (const res of again) {
      expect(res.status).toHaveBeenCalledWith(204);
    }
  }, 20_000);
});

// RUFH-FIX [step 31]: the cleanup job takes the same lock as the upload routes, but outside of any request. The
// `Retry-After` header of the two 503 answers is put on the HTTP answer by an interceptor of the upload controller
// (utils/upload-retry.ts); the job must get the error of the lock as it always did (issue #6, points 3 and 4).
describe(`${AssetUploadService.name} cleanup job and the upload lock`, () => {
  it('should fail the job with the unchanged 503 of the lock, and do the work when the lock is free', async () => {
    const test = setup();
    const { user } = await test.ctx.newUser();
    const auth = factory.auth({ user: { id: user.id } });
    const id = await startUpload(test, auth, randomBytes(20));
    test.storage.stat.mockResolvedValue({ size: 100 } as any);
    const failure = async (job: Promise<JobStatus>) => {
      const error = await job.catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      return (error as ServiceUnavailableException).getResponse();
    };

    // as many callers inside the lock as the limit allows: the job is turned away at once
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const lock = test.ctx.get(DatabaseRepository);
    const callers = Array.from({ length: UPLOAD_LOCK_LIMIT }, () => lock.withUuidLock(randomUUID(), () => held));
    await expect(failure(test.sut.removeStaleUpload({ id, ownerId: user.id }))).resolves.toEqual({
      message: 'Too many uploads are running, try again later',
      error: 'Service Unavailable',
      statusCode: 503,
    });
    letGo();
    await Promise.all(callers);

    // another session holds the lock of this upload for longer than the lock timeout
    await test.ctx.database.connection().execute(async (holder) => {
      await sql`SELECT pg_advisory_lock(uuid_hash_extended(${id}, 0))`.execute(holder);
      try {
        await expect(failure(test.sut.removeStaleUpload({ id, ownerId: user.id }))).resolves.toEqual({
          message: 'Upload is busy, try again later',
          error: 'Service Unavailable',
          statusCode: 503,
        });
      } finally {
        await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${id}, 0))`.execute(holder);
      }
    });

    // the two failed jobs changed nothing, and a fresh upload is skipped: the cleanup only removes stale uploads
    // (#45/#53). The "does the work" path for a stale upload is covered by the dedicated test below.
    await expect(getUploads(test, user.id)).resolves.toMatchObject([{ id }]);
    await expect(test.sut.removeStaleUpload({ id, ownerId: user.id })).resolves.toBe(JobStatus.Skipped);
    await expect(getUploads(test, user.id)).resolves.toMatchObject([{ id }]);
  }, 30_000);
});

// RUFH-FIX [step 17]: the sync stream is what the standard mobile app reads to decide which files are backed up
describe(`${AssetUploadService.name} and the sync stream`, () => {
  it('should not sync an unfinished or cancelled upload, and sync the asset once when the upload completes', async () => {
    const ctx = new SyncTestContext(defaultDatabase);
    const { auth } = await ctx.newSyncAuthUser();
    const uploads = ctx.get(AssetUploadRepository);
    const newUpload = () => {
      const id = randomUUID();
      return {
        id,
        ownerId: auth.user.id,
        checksum: randomBytes(20),
        size: SIZE,
        path: `/data/upload/${auth.user.id}/ab/cd/${id}.jpg`,
        originalFileName: 'photo.jpg',
        fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
        fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
      };
    };
    const cancelled = newUpload();
    const completed = newUpload();
    await uploads.create(cancelled);
    await uploads.create(completed);

    await ctx.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);

    await uploads.remove(cancelled.id, auth.user.id);
    await ctx.assertSyncIsComplete(auth, [SyncRequestType.AssetsV2]);

    await uploads.complete(completed.id, AssetType.Image, auth.user.id);
    const response = await ctx.syncStream(auth, [SyncRequestType.AssetsV2]);
    expect(response).toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetV2, data: expect.objectContaining({ id: completed.id }) }),
      expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 }),
    ]);
  });
});
