import type { Response } from 'express';
import { Kysely } from 'kysely';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Mock } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import type { ResumeUploadDto, StartUploadDto } from 'src/dtos/asset-upload.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetFileType, IntegrityReport, JobName } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { UploadStorageRepository } from 'src/repositories/upload-storage.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import type { RufhTables } from 'src/schema/tables/asset-upload.table.js';
import { AssetUploadBootstrapService } from 'src/services/asset-upload-bootstrap.service.js';
import { AssetUploadCliService } from 'src/services/asset-upload-cli.service.js';
import { IntegrityService } from 'src/services/integrity.service.js';
import { newMediumAssetUploadService } from 'test/asset-upload.medium.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

// An unfinished upload is kept in a folder of its own, outside the folders Immich's integrity check walks, and is moved
// to the path Immich's own upload gives an original when it completes. Real files in a temporary media folder and a
// real database.

let defaultDatabase: Kysely<DB>;
let media: string;

const SIZE = 600;

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
  media = await mkdtemp(join(tmpdir(), 'rufh-partials-'));
  StorageCore.setMediaLocation(media);
});

afterAll(async () => {
  StorageCore.reset();
  await rm(media, { recursive: true, force: true });
});

const setup = (database = defaultDatabase) => {
  const { sut, ctx, uploads } = newMediumAssetUploadService({
    database,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      StorageRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, TelemetryRepository, WebsocketRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(WebsocketRepository).serverSend.mockReturnValue(void 0);
  const bootstrap = new AssetUploadBootstrapService(
    ctx.getMock(LoggingRepository) as never,
    uploads,
    ctx.getMock(JobRepository) as never,
    ctx.get(StorageRepository),
    ctx.getMock(TelemetryRepository) as never,
    new UploadStorageRepository(),
  );
  return { sut, ctx, uploads, bootstrap };
};

type Context = ReturnType<typeof setup>;

const resMethods = ['status', 'send', 'set', 'setHeader', 'contentType', 'once'] as const;
const createRes = () => {
  const res = {} as Response & Record<(typeof resMethods)[number], Mock>;
  for (const method of resMethods) {
    res[method] = vitest.fn().mockReturnValue(res);
  }
  return res;
};

const newRequest = (data?: Buffer) => {
  const req = new PassThrough();
  req.end(data);
  return req;
};

const nested = (folder: string, ownerId: string, id: string) =>
  join(media, folder, ownerId, id.slice(0, 2), id.slice(2, 4), `${id}.jpg`);

// POST /upload with the first 100 bytes of the file; returns the upload id.
const startUpload = async ({ sut }: Context, auth: AuthDto, file: Buffer) => {
  const res = createRes();
  const dto: StartUploadDto = {
    assetData: {
      filename: 'photo.jpg',
      deviceAssetId: 'device-asset-1',
      deviceId: 'device-1',
      fileCreatedAt: new Date('2025-01-02T03:04:05.000Z'),
      fileModifiedAt: new Date('2025-01-03T03:04:05.000Z'),
    },
    checksum: createHash('sha1').update(file).digest(),
    uploadLength: file.length,
    uploadComplete: false,
    contentLength: 100,
    version: 8,
  };
  await sut.startUpload(auth, newRequest(file.subarray(0, 100)), res, dto);
  expect(res.status).toHaveBeenCalledWith(201);
  const location = res.set.mock.calls.find(([name]) => name === 'Location')?.[1] as string;
  return location.replace('/api/upload/', '');
};

// A PATCH with the rest of the file.
const sendRest = async ({ sut }: Context, auth: AuthDto, id: string, file: Buffer, uploadComplete: boolean) => {
  const res = createRes();
  const dto: ResumeUploadDto = {
    uploadOffset: 100,
    contentLength: file.length - 100,
    uploadComplete,
    uploadLength: undefined,
    contentType: 'application/partial-upload',
    resumeRecover: false,
    version: 8,
  };
  await sut.resumeUpload(auth, newRequest(file.subarray(100)), res, id, dto);
  return res;
};

const getUploadPath = async ({ ctx }: Context, id: string) => {
  const upload = await ctx.database
    .withTables<RufhTables>()
    .selectFrom('rufh.asset_upload as asset_upload')
    .select('path')
    .where('id', '=', id)
    .executeTakeFirst();
  return upload?.path;
};

const getOriginalPath = async ({ ctx }: Context, id: string) => {
  const asset = await ctx.database
    .selectFrom('asset')
    .select('originalPath')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return asset.originalPath;
};

const newUser = async (test: Context) => {
  const { user } = await test.ctx.newUser();
  return { user, auth: factory.auth({ user: { id: user.id } }) };
};

// A finished photo whose original and sidecar an older build left in the partials folder.
const newRolledBackPhoto = async (test: Context, ownerId: string) => {
  const id = randomUUID();
  const original = nested('rufh-partial', ownerId, id);
  const bytes = randomBytes(SIZE);
  await mkdir(dirname(original), { recursive: true });
  await writeFile(original, bytes);
  await writeFile(`${original}.xmp`, 'sidecar');
  await test.ctx.newAsset({ id, ownerId, originalPath: original });
  await test.ctx.newAssetFile({ assetId: id, type: AssetFileType.Sidecar, path: `${original}.xmp` });
  return { id, original, bytes };
};

const getSidecarPath = async ({ ctx }: Context, assetId: string) => {
  const file = await ctx.database
    .selectFrom('asset_file')
    .select('path')
    .where('assetId', '=', assetId)
    .where('type', '=', AssetFileType.Sidecar)
    .executeTakeFirstOrThrow();
  return file.path;
};

// The completion commits, but its reply is lost; with `failLaterTries` every retry fails too.
const loseCommitReply = (test: Context, failLaterTries: boolean) => {
  const complete = test.uploads.complete.bind(test.uploads);
  const spy = vitest.spyOn(test.uploads, 'complete');
  if (failLaterTries) {
    spy.mockRejectedValue(new Error('Connection terminated unexpectedly'));
  }
  spy.mockImplementationOnce(async (...args) => {
    await complete(...args);
    throw new Error('Connection terminated unexpectedly');
  });
};

describe('unfinished uploads in their own folder', () => {
  it('should keep an unfinished file in the partials folder and move it to the upload folder when it completes', async () => {
    const test = setup();
    const { user, auth } = await newUser(test);
    const file = randomBytes(SIZE);

    const id = await startUpload(test, auth, file);

    const partialPath = nested('rufh-partial', user.id, id);
    const finalPath = nested('upload', user.id, id);
    await expect(getUploadPath(test, id)).resolves.toBe(partialPath);
    await expect(readFile(partialPath)).resolves.toEqual(file.subarray(0, 100));
    expect(existsSync(finalPath)).toBe(false);

    const res = await sendRest(test, auth, id, file, true);

    expect(res.status).toHaveBeenCalledWith(200);
    await expect(getOriginalPath(test, id)).resolves.toBe(finalPath);
    await expect(readFile(finalPath)).resolves.toEqual(file);
    expect(existsSync(partialPath)).toBe(false);
  });

  describe('a completion whose commit went through but whose reply was lost', () => {
    for (const failLaterTries of [false, true]) {
      it(`should keep the photo's file where its asset points${failLaterTries ? ', when every retry fails' : ''}`, async () => {
        const test = setup();
        const { user, auth } = await newUser(test);
        const file = randomBytes(SIZE);
        const id = await startUpload(test, auth, file);
        loseCommitReply(test, failLaterTries);

        const res = await sendRest(test, auth, id, file, true);

        const finalPath = nested('upload', user.id, id);
        expect(res.status).toHaveBeenCalledWith(200);
        await expect(getOriginalPath(test, id)).resolves.toBe(finalPath);
        await expect(readFile(finalPath)).resolves.toEqual(file);
        expect(existsSync(nested('rufh-partial', user.id, id))).toBe(false);
        expect(test.ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
          name: JobName.AssetExtractMetadata,
          data: { id, source: 'upload' },
        });
      });
    }
  });

  it('should keep the unfinished file out of the integrity check, and track the finished one', async () => {
    const test = setup();
    const { user, auth } = await newUser(test);
    const finished = randomBytes(SIZE);
    const finishedId = await startUpload(test, auth, finished);
    await sendRest(test, auth, finishedId, finished, true);
    const unfinishedId = await startUpload(test, auth, randomBytes(SIZE));
    for (const folder of ['library', 'encoded-video', 'thumbs']) {
      await mkdir(join(media, folder), { recursive: true });
    }

    const { sut: integrity, ctx } = newMediumService(IntegrityService, {
      database: defaultDatabase,
      real: [AssetRepository, ConfigRepository, IntegrityRepository, StorageRepository, SystemMetadataRepository],
      mock: [EventRepository, JobRepository, LoggingRepository],
    });
    const queue = ctx.getMock(JobRepository).queue;
    queue.mockResolvedValue();
    ctx.getMock(JobRepository).queueAll.mockResolvedValue();
    await integrity.handleUntrackedFilesQueueAll({});
    const batches = queue.mock.calls.flatMap(([job]) =>
      job.name === JobName.IntegrityUntrackedFiles ? [job.data] : [],
    );
    for (const batch of batches) {
      await integrity.handleUntrackedFiles(batch);
    }

    const walked = batches.flatMap(({ paths }) => paths);
    expect(walked).toContain(nested('upload', user.id, finishedId));
    expect(walked).not.toContain(nested('rufh-partial', user.id, unfinishedId));
    const reports = await ctx
      .get(IntegrityRepository)
      .getIntegrityReport({ limit: 1000 }, IntegrityReport.UntrackedFile);
    expect(reports.items.filter(({ path }) => path.startsWith(media))).toEqual([]);
  });

  // Uploads that a build before this change started have their file in the upload folder.
  it('should move the file of an older unfinished upload into the partials folder at startup', async () => {
    const test = setup();
    const { user, auth } = await newUser(test);
    const file = randomBytes(SIZE);
    const id = await startUpload(test, auth, file);
    const partialPath = nested('rufh-partial', user.id, id);
    const finalPath = nested('upload', user.id, id);
    await mkdir(dirname(finalPath), { recursive: true });
    await rename(partialPath, finalPath);
    await test.ctx.database
      .withTables<RufhTables>()
      .updateTable('rufh.asset_upload as asset_upload')
      .set({ path: finalPath })
      .where('id', '=', id)
      .execute();

    await test.bootstrap.checkPartialUploads();

    await expect(getUploadPath(test, id)).resolves.toBe(partialPath);
    await expect(readFile(partialPath)).resolves.toEqual(file.subarray(0, 100));
    expect(existsSync(finalPath)).toBe(false);

    const res = await sendRest(test, auth, id, file, true);
    expect(res.status).toHaveBeenCalledWith(200);
    await expect(getOriginalPath(test, id)).resolves.toBe(finalPath);
    await expect(readFile(finalPath)).resolves.toEqual(file);
  });

  // A crash between the move into the upload folder and the commit of the asset.
  it('should move a whole file back to the partials folder at startup when its asset was never created', async () => {
    const test = setup();
    const { user, auth } = await newUser(test);
    const file = randomBytes(SIZE);
    const id = await startUpload(test, auth, file);
    const partialPath = nested('rufh-partial', user.id, id);
    const finalPath = nested('upload', user.id, id);
    const res = await sendRest(test, auth, id, file, false);
    expect(res.status).toHaveBeenCalledWith(204);
    await mkdir(dirname(finalPath), { recursive: true });
    await rename(partialPath, finalPath);

    await test.bootstrap.checkPartialUploads();

    await expect(readFile(partialPath)).resolves.toEqual(file);
    expect(existsSync(finalPath)).toBe(false);
    expect(test.ctx.getMock(JobRepository).queueAll).toHaveBeenCalledWith(
      expect.arrayContaining([{ name: JobName.PartialAssetFinalise, data: { id, ownerId: user.id } }]),
    );
  });

  // A build without the partials folder (rufh-v30 or older) completes an upload that was unfinished when the server was
  // rolled back, with its original, and possibly a sidecar next to it, still in the partials folder.
  describe('a photo completed in the partials folder after a rollback', () => {
    it('should move its original and sidecar into the upload folder at startup', async () => {
      const test = setup();
      const { user } = await newUser(test);
      const { id, original, bytes } = await newRolledBackPhoto(test, user.id);
      const finalPath = nested('upload', user.id, id);

      await test.bootstrap.checkPartialUploads();

      await expect(getOriginalPath(test, id)).resolves.toBe(finalPath);
      await expect(readFile(finalPath)).resolves.toEqual(bytes);
      await expect(getSidecarPath(test, id)).resolves.toBe(`${finalPath}.xmp`);
      await expect(readFile(`${finalPath}.xmp`, 'utf8')).resolves.toBe('sidecar');
      expect(existsSync(original)).toBe(false);
      expect(existsSync(`${original}.xmp`)).toBe(false);
    });

    // The purge can run before this build starts again, so it must leave such a photo's files where they are.
    it('should keep its files when the purge removes the unfinished uploads', async () => {
      const test = setup(await getKyselyDB());
      const { user, auth } = await newUser(test);
      const { id, original, bytes } = await newRolledBackPhoto(test, user.id);
      const unfinishedId = await startUpload(test, auth, randomBytes(SIZE));
      const purge = new AssetUploadCliService(
        test.uploads,
        { getEnv: () => ({ storage: { mediaLocation: media } }) } as never,
        test.ctx.get(StorageRepository),
      );

      await expect(purge.rufhPurge()).resolves.toEqual({ uploads: 1, filesRemoved: 1, skipped: [] });

      expect(existsSync(nested('rufh-partial', user.id, unfinishedId))).toBe(false);
      expect(existsSync(dirname(nested('rufh-partial', user.id, unfinishedId)))).toBe(false);
      await expect(readFile(original)).resolves.toEqual(bytes);
      await expect(readFile(`${original}.xmp`, 'utf8')).resolves.toBe('sidecar');
      await expect(getOriginalPath(test, id)).resolves.toBe(original);
    });
  });
});
