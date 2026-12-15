import { BadRequestException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { ResumeUploadDto } from 'src/dtos/asset-upload.dto.js';
import { AssetType, AssetVisibility, JobName, JobStatus } from 'src/enum.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';
import { holdUploadRequest } from 'src/utils/upload-abort.js';
import { ASSET_UPLOAD_CHECKSUM_CONSTRAINT } from 'src/utils/upload-database.js';
import { UPLOAD_MAX_SIZE } from 'src/utils/upload-limit.js';
import { UPLOAD_MAX_KEPT_MISMATCHES } from 'src/utils/upload-mismatch.js';
import { armUploadRequestTimers } from 'src/utils/upload-timer.js';
import { UploadServiceMocks, newAssetUploadTestService } from 'test/asset-upload.utils.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { factory } from 'test/small.factory.js';

const createRes = () => {
  const res: any = {};
  for (const method of ['status', 'send', 'set', 'setHeader', 'contentType', 'once', 'on']) {
    res[method] = vitest.fn().mockReturnValue(res);
  }
  return res;
};

// An unfinished upload is a row in `asset_upload` (mocks.assetUpload). The `asset` table is asked whether a
// finished asset exists (duplicate check at the start, requests for an upload that is gone) and for the motion video of
// a live photo.
const uploadPath = '/data/rufh-partial/user-id/ab/cd/asset.jpg';
const newUpload = () => ({
  path: uploadPath,
  fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
  createdAt: new Date(),
  updatedAt: new Date(),
  checksum: Buffer.from('checksum'),
  size: 100,
  // the completion reads the motion video of a live photo before it creates the asset
  livePhotoVideoId: null,
  // the completion reads the metadata items that the start stored on the upload record
  metadata: null,
});
const newCompletedAsset = () => newUpload();
// the headers a response sends: the last value set for each name
const sentHeaders = (res: any) => Object.fromEntries(res.setHeader.mock.calls as [string, string][]);
const newChecksumError = (constraint: string) =>
  Object.assign(new Error('duplicate key value violates unique constraint'), { constraint_name: constraint });
// the real stream is an `fs.WriteStream`, which counts its bytes for the outcome metric; a plain `Writable` has no
// `bytesWritten`, so the mock counts what it was given.
const newWriteStream = () => {
  const stream = new Writable({
    write: (chunk, _encoding, callback) => {
      stream.bytesWritten += chunk.length;
      callback();
    },
  }) as Writable & { bytesWritten: number };
  stream.bytesWritten = 0;
  return stream;
};
const newRequest = (data?: string) => {
  const req = new PassThrough();
  Object.assign(req, { httpVersionMajor: 1, httpVersionMinor: 1 });
  req.end(data);
  return req;
};
// the real timers, recorded, so a test can see whether a request got them
vitest.mock('src/utils/upload-timer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/utils/upload-timer.js')>();
  return { ...actual, armUploadRequestTimers: vitest.fn(actual.armUploadRequestTimers) };
});

// a mock for the last call before a request is registered; the client goes away during it
const closeOnCall = (req: PassThrough) => async () => {
  req.destroy();
  await once(req, 'close');
  return new Date();
};
// holds the ownership check of the first PATCH until the test has started the second request
const blockedGet = () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { released, release: () => release() };
};
const completedUploadProblem = {
  type: 'https://iana.org/assignments/http-problem-types#completed-upload',
  title: 'upload is already completed',
};
// the distinct refusal for a truncate target outside the file
const targetOutOfRangeProblem = (target: number, current: number) => ({
  type: 'https://iana.org/assignments/http-problem-types#target-out-of-range',
  title: 'truncate target is outside the upload',
  target,
  'current-offset': current,
});
// the answer when a part is larger than the advertised `max-append-size`
const maxAppendSizeProblem = {
  type: 'https://iana.org/assignments/http-problem-types#max-append-size-exceeded',
  title: 'request body exceeds the max append size',
};
// the quota refusal keeps the legacy message so a client that compares it keeps working
const quotaExceededProblem = {
  type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
  title: 'Quota has been exceeded!',
  message: 'Quota has been exceeded!',
};
// a caller already holds the maximum number of unfinished uploads, or bytes
const tooManyUploadsProblem = {
  type: 'https://iana.org/assignments/http-problem-types#too-many-unfinished-uploads',
  title: 'too many unfinished uploads',
};
// the arguments of a counted failure and of a resumable start, for the outcome metrics
const outcomeStartDto = (overrides: Record<string, unknown> = {}) => ({
  assetData: { filename: 'test.jpg' },
  checksum: Buffer.from('checksum'),
  uploadLength: 4,
  uploadComplete: false,
  contentLength: 4,
  version: 8,
  ...overrides,
});

describe(AssetUploadService.name, () => {
  let sut: AssetUploadService;
  let mocks: UploadServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newAssetUploadTestService());
    mocks.assetUpload.complete.mockResolvedValue({ id: factory.uuid() } as any);
    // create reserves the quota and returns 'created' | 'quota-exceeded'.
    mocks.assetUpload.create.mockResolvedValue('created');
    mocks.assetUpload.remove.mockResolvedValue();
    mocks.assetUpload.touch.mockResolvedValue();
    // onCancel reads the row to release its declared bytes, so `get` is a default here.
    mocks.assetUpload.get.mockResolvedValue(newUpload());
    // the jobs read the link an upload was started through; the default is an owner upload
    mocks.assetUpload.getLink.mockResolvedValue({
      sharedLinkId: null,
      startedByLink: false,
      albumId: null,
      linkUsable: false,
    });
    // start and abort times come from the database clock (AssetUploadRepository.now), one call per handler. The mock
    // returns an increasing time so an abort that arrives after a request is newer than it.
    let clock = Date.now();
    mocks.assetUpload.now.mockImplementation(() => Promise.resolve(new Date(++clock)));
  });

  // the upload service must reject shared links that do not allow uploads, like asset-media does
  describe('shared link access', () => {
    const noUploadLink = Object.freeze({
      ...authStub.adminSharedLink,
      sharedLink: { ...authStub.adminSharedLink.sharedLink, allowUpload: false },
    });
    const req = {} as any;
    const res = {} as any;

    it('should not start an upload for a shared link without upload access', async () => {
      await expect(sut.startUpload(noUploadLink, req, res, {} as any)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });

    it('should not resume an upload for a shared link without upload access', async () => {
      await expect(sut.resumeUpload(noUploadLink, req, res, factory.uuid(), {} as any)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    it('should not cancel an upload for a shared link without upload access', async () => {
      await expect(sut.cancelUpload(noUploadLink, factory.uuid(), res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    it('should not return the upload status for a shared link without upload access', async () => {
      await expect(sut.getUploadStatus(noUploadLink, res, factory.uuid(), {} as any)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });
  });

  // a shared-link guest reaches only the uploads its own link started, and only the completed assets its link can
  // reach
  describe('shared link scope', () => {
    const id = factory.uuid();
    const guest = authStub.adminSharedLink;
    const linkId = guest.sharedLink.id;
    const patchDto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, uploadLength: undefined, version: 8 };

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);
    });

    it('should look an upload up within the link of the guest on HEAD, PATCH, DELETE and truncate', async () => {
      mocks.assetUpload.get.mockResolvedValue(void 0);
      const responses = [createRes(), createRes(), createRes(), createRes()];

      await sut.getUploadStatus(guest, responses[0], id, { version: 8 } as any);
      await sut.resumeUpload(guest, newRequest('data'), responses[1], id, patchDto as any);
      await sut.cancelUpload(guest, id, responses[2]);
      await sut.truncateUpload(guest, responses[3], id, { target: 0, expected: 0 } as any);

      expect(mocks.assetUpload.get).toHaveBeenCalledTimes(4);
      for (const call of mocks.assetUpload.get.mock.calls) {
        expect(call).toEqual([id, guest.user.id, linkId]);
      }
      for (const res of responses) {
        expect(res.status).toHaveBeenCalledWith(404);
      }
      // the owner's running request is never cut: a lookup that finds nothing answers before the abort
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
    });

    it('should let the guest reach an upload its link started', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(guest, res, id, { version: 8 } as any);

      expect(mocks.assetUpload.get).toHaveBeenCalledWith(id, guest.user.id, linkId);
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '40');
    });

    it('should point a guest only at a colliding upload that its own link started', async () => {
      mocks.assetUpload.create.mockRejectedValueOnce(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id, path: uploadPath, updatedAt: new Date() });
      const dto = {
        assetData: { filename: 'photo.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date() },
        checksum: Buffer.from('checksum'),
        uploadLength: 100,
      } as any;

      await sut.onStart(guest, dto);

      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledWith(guest.user.id, dto.checksum, linkId);
    });

    it('should answer 404 to a guest HEAD on a completed asset its link cannot reach', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set());

      await sut.getUploadStatus(guest, res, id, { version: 8 } as any);

      expect(mocks.access.asset.checkSharedLinkAccess).toHaveBeenCalledWith(linkId, new Set([id]));
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
    });

    it('should answer HEAD for a completed asset the link can reach', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([id]));
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);

      await sut.getUploadStatus(guest, res, id, { version: 8 } as any);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?1');
    });

    it('should answer 404, not completed-upload, to a guest DELETE of an asset its link cannot reach', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set());

      await sut.cancelUpload(guest, id, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should not consult the link access for the owner', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8 } as any);

      expect(mocks.access.asset.checkSharedLinkAccess).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  // the declared upload length must bound what a client can write
  describe('declared length', () => {
    const req = { on: vitest.fn() } as any;

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
    });

    it('should reject a patch that goes past the stored size when the client does not send an upload length', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);

      await sut.resumeUpload(authStub.user1, req, res, factory.uuid(), {
        uploadOffset: 90,
        contentLength: 20,
        uploadComplete: false,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });

    it('should reject an incomplete start that sends more data than the declared upload length', async () => {
      const res = createRes();
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.startUpload(authStub.user1, req, res, {
        assetData: {
          filename: 'test.jpg',
          deviceAssetId: 'device-asset-1',
          deviceId: 'device-1',
          fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
          fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
          isFavorite: false,
          iCloudId: '',
        },
        checksum: Buffer.from('checksum'),
        uploadLength: 100,
        uploadComplete: false,
        contentLength: 200,
        version: 8,
      } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
      // a rejected start must not leave an upload record behind
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });

    it('should not create an upload record when a complete start has a content length that differs from the upload length', async () => {
      const res = createRes();
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.startUpload(authStub.user1, req, res, {
        assetData: {
          filename: 'test.jpg',
          deviceAssetId: 'device-asset-1',
          deviceId: 'device-1',
          fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
          fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
          isFavorite: false,
          iCloudId: '',
        },
        checksum: Buffer.from('checksum'),
        uploadLength: 100,
        uploadComplete: true,
        contentLength: 50,
        version: 8,
      } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });
  });

  // an upload completes only when the file has the length stored when the upload was started
  describe('size check on completion', () => {
    const id = factory.uuid();
    const inconsistentLengthProblem = {
      type: 'https://iana.org/assignments/http-problem-types#inconsistent-upload-length',
      title: 'inconsistent length values for upload',
    };
    const finalDto = { uploadOffset: 0, contentLength: 10, uploadComplete: true, uploadLength: undefined, version: 8 };
    const expectUploadKept = (res: any) => {
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(inconsistentLengthProblem);
      expect(mocks.crypto.hashFile).not.toHaveBeenCalled();
      expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.uploadStorage.createWriteStream.mockImplementation(() => newWriteStream());
      // the client declared the checksum of the bytes it really sends, so the checksum check alone passes
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
    });

    it('should not complete with a last part that ends before the stored size', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('0123456789'), res, id, finalDto as any);

      expectUploadKept(res);
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });

    it('should not complete without data when the file is shorter than the stored size', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.resumeUpload(authStub.user1, newRequest(), res, id, {
        ...finalDto,
        uploadOffset: 40,
        contentLength: 0,
      } as any);

      expectUploadKept(res);
    });

    it('should complete with a last part that ends at the stored size', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('0123456789'), res, id, {
        ...finalDto,
        uploadOffset: 90,
      } as any);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        id,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledWith({ id });
    });

    // a failure to record the activity must not stop the completion of the last part
    it('should complete the last part when recording the activity fails', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);
      mocks.assetUpload.touch.mockRejectedValue(new Error('connection terminated'));

      await sut.resumeUpload(authStub.user1, newRequest('0123456789'), res, id, {
        ...finalDto,
        uploadOffset: 90,
      } as any);

      expect(mocks.crypto.hashFile).toHaveBeenCalled();
      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        id,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledWith({ id });
    });

    it('should not let a conventional upload complete an unfinished upload that was started with another length', async () => {
      const data = 'data';
      const res = createRes();
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id, path: uploadPath, updatedAt: new Date() });
      // started with Upload-Length 100; this request declares and sends 4 bytes with the same checksum
      mocks.assetUpload.get.mockResolvedValue(newUpload());

      await sut.startUpload(authStub.user1, newRequest(data), res, {
        assetData: {
          filename: 'test.jpg',
          deviceAssetId: 'device-asset-1',
          deviceId: 'device-1',
          fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
          fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
          isFavorite: false,
        },
        checksum: createHash('sha1').update(data).digest(),
        uploadLength: data.length,
        contentLength: data.length,
      } as any);

      expectUploadKept(res);
      expect(mocks.uploadStorage.createWriteStream).not.toHaveBeenCalled();
    });
  });

  // Node emits 'close' once, so a request that closed before it was registered must not stay on the list of running
  // requests
  describe('request closed before it is registered', () => {
    const id = factory.uuid();

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.uploadStorage.createWriteStream.mockImplementation(() => newWriteStream());
    });

    it('should not keep a resume request on the list', async () => {
      const req = new PassThrough();
      mocks.assetUpload.now.mockImplementation(closeOnCall(req));
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      const appendDto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, version: 8 };

      await sut.resumeUpload(authStub.user1, req, createRes(), id, appendDto as any).catch(() => {});

      expect(req.closed).toBe(true);
      expect(mocks.assetUpload.withUuidLock).toHaveBeenCalledWith(id, expect.any(Function));
      expect((sut as any).activeRequests.has(id)).toBe(false);
    });

    it('should still abort the older request of the same upload', async () => {
      const older = new PassThrough();
      (sut as any).activeRequests.set(id, holdUploadRequest(older, new Date(Date.now() - 60_000)));
      const req = new PassThrough();
      mocks.assetUpload.now.mockImplementation(closeOnCall(req));
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      const appendDto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, version: 8 };

      await sut.resumeUpload(authStub.user1, req, createRes(), id, appendDto as any).catch(() => {});

      expect(older.destroyed).toBe(true);
      expect((sut as any).activeRequests.has(id)).toBe(false);
    });

    it('should not keep a start request on the list', async () => {
      const req = new PassThrough();
      mocks.assetUpload.now.mockImplementation(closeOnCall(req));
      mocks.crypto.randomUUID.mockReturnValue(id);
      const data = 'data';

      await sut
        .startUpload(authStub.user1, req, createRes(), {
          version: 8,
          isComplete: false,
          assetData: {
            filename: 'test.jpg',
            deviceAssetId: 'device-asset-1',
            deviceId: 'device-1',
            fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
            fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
            isFavorite: false,
          },
          checksum: createHash('sha1').update(data).digest(),
          uploadLength: data.length,
          contentLength: data.length,
        } as any)
        .catch(() => {});

      expect(req.closed).toBe(true);
      expect(mocks.assetUpload.withUuidLock).toHaveBeenCalledWith(id, expect.any(Function));
      expect((sut as any).activeRequests.has(id)).toBe(false);
    });
  });

  // a request goes on the list of running requests before its first database query, so a request that arrives a
  // millisecond later sees it; the request it displaces is aborted only after its own ownership check
  describe('requests that arrive while another one checks its ownership', () => {
    const id = factory.uuid();
    const owner = authStub.user1;
    const patchDto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, uploadLength: undefined, version: 8 };

    beforeEach(() => {
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
    });

    it('should let a HEAD of the owner abort a PATCH that is still checking its ownership', async () => {
      const gate = blockedGet();
      mocks.assetUpload.get.mockImplementationOnce(async () => {
        await gate.released;
        return newUpload();
      });

      const patchReq = new PassThrough();
      const patch = sut.resumeUpload(owner, patchReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.assetUpload.get).toHaveBeenCalledTimes(1));

      const res = createRes();
      await sut.getUploadStatus(owner, res, id, { version: 8 } as any);

      expect(patchReq.destroyed).toBe(true);
      expect(res.status).toHaveBeenCalledWith(204);

      gate.release();
      await patch.catch(() => {});
    });

    // the offset a HEAD answers must be the one the file ends with, even after a request is cut
    it('should not append the bytes of a cut PATCH that a HEAD has already measured', async () => {
      const gate = blockedGet();
      const chunks: Buffer[] = [];
      mocks.assetUpload.get.mockImplementationOnce(async () => {
        await gate.released;
        return newUpload();
      });
      mocks.storage.stat.mockImplementation(() =>
        Promise.resolve({ size: chunks.reduce((n, c) => n + c.length, 0) } as any),
      );
      mocks.uploadStorage.createOrAppendWriteStream.mockReturnValue(
        new Writable({
          write: (chunk: Buffer, _encoding, callback) => {
            chunks.push(chunk);
            callback();
          },
        }),
      );

      const patchReq = new PassThrough();
      patchReq.write('data');
      const patch = sut.resumeUpload(owner, patchReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.assetUpload.get).toHaveBeenCalledTimes(1));

      const before = createRes();
      await sut.getUploadStatus(owner, before, id, { version: 8 } as any);
      gate.release();
      await patch.catch(() => {});

      const after = createRes();
      await sut.getUploadStatus(owner, after, id, { version: 8 } as any);

      expect(chunks).toHaveLength(0);
      expect(before.setHeader).toHaveBeenCalledWith('Upload-Offset', '0');
      expect(after.setHeader).toHaveBeenCalledWith('Upload-Offset', '0');
    });

    it('should abort the PATCH still checking ownership when a newer PATCH arrives, not the other way round', async () => {
      const gate = blockedGet();
      mocks.assetUpload.get.mockImplementationOnce(async () => {
        await gate.released;
        return newUpload();
      });

      const olderReq = new PassThrough();
      const older = sut.resumeUpload(owner, olderReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.assetUpload.get).toHaveBeenCalledTimes(1));

      const newerReq = new PassThrough();
      const newer = sut.resumeUpload(owner, newerReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledTimes(1));

      expect(olderReq.destroyed).toBe(true);
      expect(newerReq.destroyed).toBe(false);

      gate.release();
      await older.catch(() => {});
      newerReq.destroy();
      await newer.catch(() => {});
    });

    it('should keep the older request abortable when a caller without the upload arrives', async () => {
      const gate = blockedGet();
      const ownerEntry = holdUploadRequest(new PassThrough(), new Date());
      (sut as any).activeRequests.set(id, ownerEntry);
      mocks.assetUpload.get.mockImplementationOnce(async () => {
        await gate.released;
      });

      const strangerReq = new PassThrough();
      const stranger = sut.resumeUpload(authStub.admin, strangerReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.assetUpload.get).toHaveBeenCalledTimes(1));
      gate.release();
      await stranger;

      expect((sut as any).activeRequests.get(id)).toBe(ownerEntry);
      expect(ownerEntry.req.destroyed).toBe(false);
    });

    // a request that never passed the ownership check must not take the owner's entry with it when its socket closes
    // first
    it('should keep the older request abortable when the caller without the upload closes its socket', async () => {
      const gate = blockedGet();
      const ownerReq = new PassThrough();
      const ownerEntry = holdUploadRequest(ownerReq, new Date());
      (sut as any).activeRequests.set(id, ownerEntry);
      mocks.assetUpload.get.mockImplementationOnce(async () => {
        await gate.released;
      });

      const strangerReq = new PassThrough();
      const stranger = sut.resumeUpload(authStub.admin, strangerReq, createRes(), id, patchDto as any);
      await vitest.waitFor(() => expect(mocks.assetUpload.get).toHaveBeenCalledTimes(1));
      strangerReq.destroy();
      await once(strangerReq, 'close');
      gate.release();
      await stranger;

      expect((sut as any).activeRequests.get(id)).toBe(ownerEntry);
      expect(ownerEntry.req).toBe(ownerReq);
      expect(ownerReq.destroyed).toBe(false);
    });

    it('should not apply an abort event from another API process to a request without a start time', () => {
      const req = new PassThrough();
      (sut as any).activeRequests.set(id, holdUploadRequest(req));

      expect(sut.onUploadAbort({ assetId: id, abortTime: new Date(Date.now() + 1000) })).toBe(true);

      expect(req.destroyed).toBe(false);
    });
  });

  // a request that closed while it waited for the lock must not hold the lock forever
  describe('request closed while waiting for the lock', () => {
    it('should fail the upload and close the file instead of waiting forever', async () => {
      const req = new PassThrough();
      const writeStream = newWriteStream();
      mocks.assetUpload.withUuidLock.mockImplementation(async (_id, callback) => {
        // the client goes away (or a newer request aborts this one) while this request is queued on the lock
        req.destroy();
        await once(req, 'close');
        return callback();
      });
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.uploadStorage.createOrAppendWriteStream.mockReturnValue(writeStream);

      await expect(
        sut.resumeUpload(authStub.user1, req, createRes(), factory.uuid(), {
          uploadOffset: 0,
          contentLength: 100,
          uploadComplete: false,
          uploadLength: undefined,
          version: 8,
        } as any),
      ).rejects.toThrow('Request closed before all data received');
      expect(writeStream.writableEnded).toBe(true);
    }, 2000);
  });

  describe('startUpload', () => {
    const data = 'data';
    const startDto = {
      assetData: {
        filename: 'test.jpg',
        deviceAssetId: 'device-asset-1',
        deviceId: 'device-1',
        fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
        fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
        isFavorite: false,
      },
      checksum: createHash('sha1').update(data).digest(),
      uploadLength: data.length,
      uploadComplete: true,
      contentLength: data.length,
      version: 8,
    } as any;
    // a client that does not speak the resumable protocol: no interop version, no Upload-Complete header
    const conventionalDto = { ...startDto, version: undefined, uploadComplete: undefined };
    let assetId: string;

    beforeEach(() => {
      assetId = factory.uuid();
      mocks.crypto.randomUUID.mockReturnValue(assetId);
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.uploadStorage.createWriteStream.mockImplementation(() => newWriteStream());
      // an incomplete start answers the size of the file it wrote; a start with no body writes none
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
    });

    it('should log who starts an upload and its size, but nothing about the photo', async () => {
      const dto = { ...startDto, assetData: { ...startDto.assetData, visibility: AssetVisibility.Locked } };

      await sut.startUpload(authStub.user1, newRequest(data), createRes(), dto);

      const logged = JSON.stringify(mocks.logger.log.mock.calls);
      expect(logged).toContain(`Starting upload userId=${authStub.user1.user.id} size=4`);
      for (const value of ['test.jpg', 'device-asset-1', 'device-1', '2025-01-01', 'locked', 'checksum']) {
        expect(logged).not.toContain(value);
      }
    });

    // the first part travels in the start request, so the same cap applies before the record exists
    it('should reject a start whose body is larger than the max-append-size', async () => {
      const res = createRes();
      mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { maxAppendSize: 2 } } } as any);

      await sut.startUpload(authStub.user1, newRequest('data'), res, startDto);

      expect(res.status).toHaveBeenCalledWith(413);
      expect(res.contentType).toHaveBeenCalledWith('application/problem+json');
      expect(res.send).toHaveBeenCalledWith(maxAppendSizeProblem);
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });

    // an over-quota start answers the protocol's problem body, with the legacy message kept
    it('should answer a problem body when the quota is exceeded at creation', async () => {
      const res = createRes();
      mocks.assetUpload.create.mockResolvedValue('quota-exceeded');

      await sut.startUpload(authStub.user1, newRequest(), res, startDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.contentType).toHaveBeenCalledWith('application/problem+json');
      expect(res.send).toHaveBeenCalledWith(quotaExceededProblem);
    });

    // the cap answer comes before any body is read, any interim answer is written or the lock is taken, like the
    // quota refusal
    it('should answer 429 when the caller has too many unfinished uploads', async () => {
      const res = createRes();
      mocks.assetUpload.create.mockResolvedValue('too-many-unfinished-uploads');

      await sut.startUpload(authStub.user1, newRequest('data'), res, startDto);

      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.status).toHaveBeenCalledTimes(1);
      expect(res.contentType).toHaveBeenCalledWith('application/problem+json');
      expect(res.send).toHaveBeenCalledWith(tooManyUploadsProblem);
      expect(res.set).not.toHaveBeenCalledWith('Location', expect.anything());
      expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
      expect(res.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });

    // the metadata waits on the upload record, because the asset does not exist yet
    it('should store the metadata items on the upload record', async () => {
      const metadata = [{ key: 'mobile-app', value: { iCloudId: 'icloud-1' } }];
      const dto = { ...startDto, assetData: { ...startDto.assetData, metadata } };

      await sut.startUpload(authStub.user1, newRequest(data), createRes(), dto);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(expect.objectContaining({ id: assetId, metadata }));
    });

    it('should not create an asset when an upload starts', async () => {
      const res = createRes();
      const dto = { ...startDto, uploadComplete: false, contentLength: 2 };
      mocks.storage.stat.mockResolvedValue({ size: 2 } as any);

      await sut.startUpload(authStub.user1, newRequest('da'), res, dto);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.set).toHaveBeenCalledWith('Location', `/api/upload/${assetId}`);
      // a new incomplete upload answers its offset, so the client knows where to resume
      // the offset is the size of the file, not a fixed 0: this request wrote its 2 bytes
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '2');
      expect(mocks.assetUpload.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: assetId,
          ownerId: authStub.user1.user.id,
          checksum: startDto.checksum,
          size: data.length,
          path: expect.stringContaining(`${assetId}.jpg`),
        }),
      );
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
    });

    // a start that sends no body writes no bytes, so it still answers offset 0
    it('should answer offset 0 for an incomplete start with an empty body', async () => {
      const res = createRes();
      const dto = { ...startDto, uploadComplete: false, contentLength: 0 };

      await sut.startUpload(authStub.user1, newRequest(), res, dto);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '0');
    });

    // the visibility is kept on the upload record until completion creates the asset
    it('should store the visibility of the asset data on the upload record', async () => {
      const dto = { ...startDto, assetData: { ...startDto.assetData, visibility: AssetVisibility.Hidden } };

      await sut.startUpload(authStub.user1, newRequest(data), createRes(), dto);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(
        expect.objectContaining({ id: assetId, visibility: AssetVisibility.Hidden }),
      );
    });

    // Immich's integrity check walks the upload folder, so an unfinished file is kept in a folder of its own
    it('should write an unfinished upload into the partials folder', async () => {
      const dto = { ...startDto, uploadComplete: false, contentLength: 2 };
      const partialPath = `/data/rufh-partial/${authStub.user1.user.id}/${assetId.slice(0, 2)}/${assetId.slice(2, 4)}/${assetId}.jpg`;

      await sut.startUpload(authStub.user1, newRequest('da'), createRes(), dto);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(expect.objectContaining({ path: partialPath }));
      expect(mocks.uploadStorage.mkdir).toHaveBeenCalledWith(dirname(partialPath));
      expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledWith(partialPath, expect.anything());
    });

    // the integrity check reports a file in the upload folder that no record names, so the record must come first
    it('should create the upload record before the file', async () => {
      const dto = { ...startDto, uploadComplete: false, contentLength: 2 };

      await sut.startUpload(authStub.user1, newRequest('da'), createRes(), dto);

      const created = mocks.assetUpload.create.mock.invocationCallOrder[0];
      expect(created).toBeLessThan(mocks.uploadStorage.mkdir.mock.invocationCallOrder[0]);
      expect(created).toBeLessThan(mocks.uploadStorage.createOrAppendWriteStream.mock.invocationCallOrder[0]);
    });

    it('should complete an upload that arrives in one request', async () => {
      const res = createRes();

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).toHaveBeenCalledWith('X-Immich-Asset-Id', assetId);
      expect(res.send).toHaveBeenCalledWith({ id: assetId });
    });

    it('should answer completed-upload when the upload row is gone at completion', async () => {
      const res = createRes();
      // the row vanished between the checksum check and the completion (a second completion, or cleanup under the lock)
      mocks.assetUpload.complete.mockResolvedValue(void 0);

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
    });

    it('should answer completed-upload when an asset with the checksum exists', async () => {
      const res = createRes();
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(factory.uuid());

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    // the duplicate answer at start relies on the checksum the client declares, so it must not add the existing asset
    // to the shared link: that would let a guest add any asset whose checksum it knows
    it('should not add the existing asset to the shared link when a shared-link upload starts as a duplicate', async () => {
      const res = createRes();
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(factory.uuid());

      await sut.startUpload(authStub.adminSharedLink, newRequest(data), res, startDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.sharedLink.addAssets).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
    });

    it('should point a resumable client to the unfinished upload of the same file', async () => {
      const existingId = factory.uuid();
      const res = createRes();
      res.socket = { destroyed: false, write: vitest.fn() };
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id: existingId, path: uploadPath, updatedAt: new Date() });
      // the answer carries the current offset, the size of the bytes that already arrived
      mocks.storage.stat.mockResolvedValue({ size: 4 } as any);

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(res.socket.write).toHaveBeenCalledWith(expect.stringContaining(`Location: /api/upload/${existingId}\r\n`));
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.set).toHaveBeenCalledWith('Location', `/api/upload/${existingId}`);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '4');
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    // a declared length above the largest upload the server takes is refused before anything is reserved
    it('should refuse a declared length above the largest upload with 413 and reserve nothing', async () => {
      const res = createRes();

      await sut.startUpload(authStub.user1, newRequest(), res, {
        ...startDto,
        uploadComplete: false,
        contentLength: 0,
        uploadLength: UPLOAD_MAX_SIZE + 1,
      });

      expect(res.status).toHaveBeenCalledWith(413);
      expect(res.contentType).toHaveBeenCalledWith('application/problem+json');
      expect(res.send).toHaveBeenCalledWith({
        type: 'https://iana.org/assignments/http-problem-types#max-size-exceeded',
        title: 'declared upload length exceeds the max size',
        'max-size': UPLOAD_MAX_SIZE,
      });
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    it('should take a declared length of exactly the largest upload', async () => {
      await sut.startUpload(authStub.user1, newRequest(), createRes(), {
        ...startDto,
        uploadComplete: false,
        contentLength: 0,
        uploadLength: UPLOAD_MAX_SIZE,
      });

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(expect.objectContaining({ size: UPLOAD_MAX_SIZE }));
    });

    it('should skip the interim response for an HTTP/1.0 request', async () => {
      const req = newRequest(data) as any;
      req.httpVersionMinor = 0;
      const res = createRes();
      res.socket = { destroyed: false, write: vitest.fn() };

      await sut.startUpload(authStub.user1, req, res, startDto);

      expect(res.socket.write).not.toHaveBeenCalled();
    });

    // a guest that collides with an upload its link did not start is refused without an address
    it('should answer 409 without an address when a guest collides with an upload it cannot see', async () => {
      const res = createRes();
      res.socket = { destroyed: false, write: vitest.fn() };
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum
        .mockResolvedValueOnce(void 0)
        .mockResolvedValueOnce({ id: factory.uuid(), path: uploadPath, updatedAt: new Date() });

      await sut.startUpload(authStub.adminSharedLink, newRequest(data), res, startDto);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.send).toHaveBeenCalledWith({
        type: 'https://iana.org/assignments/http-problem-types#incomplete-upload',
        title: 'an unfinished upload already exists for this file',
      });
      expect(res.set).not.toHaveBeenCalledWith('Location', expect.anything());
      expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
      expect(res.socket.write).not.toHaveBeenCalled();
      expect(mocks.assetUpload.create).toHaveBeenCalledTimes(1);
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    it('should point a guest at the unfinished upload its own link started', async () => {
      const existingId = factory.uuid();
      const res = createRes();
      res.socket = { destroyed: false, write: vitest.fn() };
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id: existingId, path: uploadPath, updatedAt: new Date() });
      mocks.storage.stat.mockResolvedValue({ size: 4 } as any);

      await sut.startUpload(authStub.adminSharedLink, newRequest(data), res, startDto);

      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledWith(
        authStub.adminSharedLink.user.id,
        startDto.checksum,
        authStub.adminSharedLink.sharedLink.id,
      );
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.set).toHaveBeenCalledWith('Location', `/api/upload/${existingId}`);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '4');
    });

    // the answer to an existing upload advertises the time it has left, not the configured lifetime
    it('should advertise what is left of the existing upload lifetime', async () => {
      const existingId = factory.uuid();
      const res = createRes();
      res.socket = { destroyed: false, write: vitest.fn() };
      mocks.assetUpload.now.mockResolvedValue(new Date('2026-01-01T12:00:00Z'));
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({
        id: existingId,
        path: uploadPath,
        updatedAt: new Date('2026-01-01T11:00:00Z'),
      });
      mocks.storage.stat.mockResolvedValue({ size: 4 } as any);

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(res.socket.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'Upload-Limit: min-size=1, max-age=255600, max-append-size=104857600, resume-recover=?1, peek=?1\r\n',
        ),
      );
    });

    it('should overwrite the unfinished upload of the same file for a conventional upload', async () => {
      const existingId = factory.uuid();
      const res = createRes();
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id: existingId, path: uploadPath, updatedAt: new Date() });
      // the unfinished upload must have the length of this request
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), size: data.length });

      await sut.startUpload(authStub.user1, newRequest(data), res, conventionalDto);

      expect(mocks.assetUpload.get).toHaveBeenCalledWith(existingId, authStub.user1.user.id, undefined);
      // the large stream buffer is opt-in and only the upload path asks for it
      expect(mocks.uploadStorage.createWriteStream).toHaveBeenCalledWith(uploadPath, {
        flush: true,
        highWaterMark: 1024 * 1024,
      });
      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        existingId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(res.send).toHaveBeenCalledWith({ id: existingId });
    });

    // conventional and resumable starts both arm only the idle timeout; a request that keeps making progress is never
    // cut
    it('should give a conventional and a resumable upload the idle timeout only', async () => {
      vitest.mocked(armUploadRequestTimers).mockClear();

      await sut.startUpload(authStub.user1, newRequest(data), createRes(), conventionalDto);
      await sut.startUpload(authStub.user1, newRequest(data), createRes(), startDto);

      expect(mocks.assetUpload.complete).toHaveBeenCalled();
      expect(armUploadRequestTimers).toHaveBeenCalledTimes(2);
      expect(vitest.mocked(armUploadRequestTimers).mock.calls.map((call) => call[1])).toEqual([
        { idleMs: 30_000, onExpire: expect.any(Function) },
        { idleMs: 30_000, onExpire: expect.any(Function) },
      ]);
    });

    it('should answer completed-upload for a conventional upload when the unfinished upload is gone under the lock', async () => {
      const res = createRes();
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({
        id: factory.uuid(),
        path: uploadPath,
        updatedAt: new Date(),
      });
      mocks.assetUpload.get.mockResolvedValue(void 0);

      await sut.startUpload(authStub.user1, newRequest(data), res, conventionalDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.uploadStorage.createWriteStream).not.toHaveBeenCalled();
    });

    it('should remove the upload when the checksum does not match', async () => {
      const res = createRes();

      await sut.startUpload(authStub.user1, newRequest(data), res, { ...startDto, checksum: Buffer.from('other') });

      expect(res.status).toHaveBeenCalledWith(460);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringContaining(`${assetId}.jpg`));
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
      expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      // keep-on-460 is scoped to the completing PATCH; a single-request complete POST has no resumable tail and
      // keeps the legacy delete
      expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
    });

    it('should answer completed-upload and remove the upload when completion hits the asset checksum constraint', async () => {
      const res = createRes();
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

      await sut.startUpload(authStub.user1, newRequest(data), res, startDto);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringContaining(`${assetId}.jpg`));
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });
  });

  describe('resumeUpload', () => {
    const id = factory.uuid();
    const appendDto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, uploadLength: undefined, version: 8 };
    // the whole file is on disk already; the last request only says "complete"
    const finalDto = { uploadOffset: 100, contentLength: 0, uploadComplete: true, uploadLength: undefined, version: 8 };

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
    });

    it('should append to the file of the upload', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any).mockResolvedValueOnce({ size: 4 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, id, appendDto as any);

      expect(mocks.assetUpload.get).toHaveBeenCalledWith(id, authStub.user1.user.id, undefined);
      // a part that is not the last is flushed too, so it survives a crash
      // the large stream buffer is opt-in and only the upload path asks for it
      expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledWith(uploadPath, {
        flush: true,
        highWaterMark: 1024 * 1024,
      });
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '4');
      expect(mocks.assetUpload.getCompletionMetadata).not.toHaveBeenCalled();
      expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
    });

    // a part that is still arriving is made durable at each rollback boundary, not only when it closes, so a host
    // crash cannot leave more than that span unsynced
    it('should sync the file when a part reaches a rollback boundary', async () => {
      const res = createRes();
      const data = 'x'.repeat(1024 * 1024 + 10);
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), size: data.length } as any);
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);

      await sut.resumeUpload(authStub.user1, newRequest(data), res, id, {
        ...appendDto,
        contentLength: data.length,
      } as any);

      expect(mocks.uploadStorage.syncWriteStream).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('should not sync a part smaller than a rollback boundary', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, id, appendDto as any);

      expect(mocks.uploadStorage.syncWriteStream).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
    });

    // the advertised max-append-size is a limit, not a hint
    describe('max append size', () => {
      beforeEach(() => {
        mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { maxAppendSize: 5 } } } as any);
      });

      it('should reject an announced part above the advertised max-append-size', async () => {
        const res = createRes();

        await sut.resumeUpload(authStub.user1, newRequest('data-data'), res, id, {
          ...appendDto,
          contentLength: 6,
        } as any);

        expect(res.status).toHaveBeenCalledWith(413);
        expect(res.contentType).toHaveBeenCalledWith('application/problem+json');
        expect(res.send).toHaveBeenCalledWith(maxAppendSizeProblem);
        expect(mocks.assetUpload.get).not.toHaveBeenCalled();
        expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
      });

      it('should reject a part that outgrows the max-append-size while it arrives', async () => {
        const res = createRes();
        mocks.assetUpload.get.mockResolvedValue(newUpload());
        mocks.storage.stat.mockResolvedValue({ size: 0 } as any);

        await sut.resumeUpload(authStub.user1, newRequest('data-data'), res, id, {
          ...appendDto,
          contentLength: 4,
        } as any);

        expect(res.status).toHaveBeenCalledWith(413);
        expect(res.send).toHaveBeenCalledWith(maxAppendSizeProblem);
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      });
    });

    // the stale-upload cleanup goes by the last activity, so a request that writes data records it
    it('should record the activity once when a part was written', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any).mockResolvedValueOnce({ size: 4 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('data'), createRes(), id, appendDto as any);

      expect(mocks.assetUpload.touch).toHaveBeenCalledTimes(1);
      expect(mocks.assetUpload.touch).toHaveBeenCalledWith(id, authStub.user1.user.id);
    });

    it('should record the activity when the request ends before all the data arrived', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);

      // the request announces 4 bytes and closes after 2: those 2 bytes are on disk and the client will resume
      await expect(
        sut.resumeUpload(authStub.user1, newRequest('da'), createRes(), id, appendDto as any),
      ).rejects.toThrow('Request closed before all data received');

      expect(mocks.assetUpload.touch).toHaveBeenCalledTimes(1);
      expect(mocks.assetUpload.touch).toHaveBeenCalledWith(id, authStub.user1.user.id);
    });

    // the activity time is bookkeeping only; a failure to record it must not turn a correct write into a 500
    it('should answer the written offset when recording the activity fails', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any).mockResolvedValueOnce({ size: 4 } as any);
      mocks.assetUpload.touch.mockRejectedValue(new Error('connection terminated'));

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, id, appendDto as any);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '4');
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining(id));
    });

    it('should keep the error of a cut-off request when recording the activity also fails', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.assetUpload.touch.mockRejectedValue(new Error('connection terminated'));

      await expect(
        sut.resumeUpload(authStub.user1, newRequest('da'), createRes(), id, appendDto as any),
      ).rejects.toThrow('Request closed before all data received');
    });

    it('should not record activity for a request that writes nothing', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);
      const offsetMismatch = createRes();
      const emptyPart = createRes();

      await sut.resumeUpload(authStub.user1, newRequest('data'), offsetMismatch, id, appendDto as any);
      await sut.resumeUpload(authStub.user1, newRequest(), emptyPart, id, {
        ...appendDto,
        uploadOffset: 40,
        contentLength: 0,
      } as any);

      expect(offsetMismatch.status).toHaveBeenCalledWith(409);
      expect(emptyPart.status).toHaveBeenCalledWith(204);
      expect(mocks.assetUpload.touch).not.toHaveBeenCalled();
    });

    it('should create the asset when the last part arrived and the checksum matches', async () => {
      const res = createRes();
      const upload = newUpload();
      mocks.assetUpload.get.mockResolvedValue(upload);
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      await sut.resumeUpload(authStub.user1, newRequest(), res, id, finalDto as any);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        id,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      // the time is set on the file at the path of the asset
      const finalPath = `/data/upload/${authStub.user1.user.id}/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.jpg`;
      expect(mocks.storage.utimes).toHaveBeenCalledWith(finalPath, expect.any(Date), upload.fileModifiedAt);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).toHaveBeenCalledWith('X-Immich-Asset-Id', id);
      expect(res.send).toHaveBeenCalledWith({ id });
    });

    // the items are written at completion, with the legacy upsert, not at the start
    it('should apply the metadata items when the upload completes', async () => {
      const metadata = [
        { key: 'mobile-app', value: { iCloudId: 'icloud-1', adjustmentTime: '2025-01-02T00:00:00.000Z' } },
      ];
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), metadata });
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, finalDto as any);

      expect(mocks.asset.upsertMetadata).toHaveBeenCalledWith(id, metadata);
    });

    it('should not call upsertMetadata when the upload carries none', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, finalDto as any);

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    // legacy returns the existing asset on a checksum duplicate and writes no metadata
    it('should write no metadata when the completion hits an existing asset', async () => {
      const metadata = [{ key: 'mobile-app', value: { iCloudId: 'icloud-1' } }];
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), metadata });
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

      await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, finalDto as any);

      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should pass the shared link of the completing request', async () => {
      const auth = authStub.adminSharedLink;
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      await sut.resumeUpload(auth, newRequest(), createRes(), id, finalDto as any);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        id,
        AssetType.Image,
        auth.user.id,
        auth.sharedLink,
        expect.any(String),
      );
    });

    it('should remove the upload when the checksum does not match', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('something else'));

      await sut.resumeUpload(authStub.user1, newRequest(), res, id, finalDto as any);

      expect(res.status).toHaveBeenCalledWith(460);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      // the reservation made at start is released by remove, not by user.updateUsage
      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
    });

    it('should answer completed-upload and remove the upload when completion hits the asset checksum constraint', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

      await sut.resumeUpload(authStub.user1, newRequest(), res, id, finalDto as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    // The finished file gets the path Immich's own upload gives an original, so the asset looks as if it came through
    // the standard upload.
    describe('the move into the upload folder', () => {
      const completeDto: ResumeUploadDto = {
        ...finalDto,
        contentType: 'application/partial-upload',
        resumeRecover: false,
      };
      const finalPath = `/data/upload/${authStub.user1.user.id}/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.jpg`;

      beforeEach(() => {
        mocks.assetUpload.get.mockResolvedValue(newUpload());
        mocks.storage.stat.mockResolvedValue({ size: 100 } as Stats);
        mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      });

      it('should move the file into the upload folder before the asset is created there', async () => {
        const res = createRes();

        await sut.resumeUpload(authStub.user1, newRequest(), res, id, completeDto);

        expect(mocks.uploadStorage.mkdir).toHaveBeenCalledWith(dirname(finalPath));
        expect(mocks.storage.rename).toHaveBeenCalledWith(uploadPath, finalPath);
        expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
          id,
          AssetType.Image,
          authStub.user1.user.id,
          undefined,
          finalPath,
        );
        expect(mocks.storage.rename.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.assetUpload.complete.mock.invocationCallOrder[0],
        );
        expect(mocks.storage.utimes).toHaveBeenCalledWith(finalPath, expect.any(Date), expect.any(Date));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('should copy the file when the upload folder is on another filesystem', async () => {
        mocks.storage.rename.mockRejectedValueOnce(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }));

        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, completeDto);

        expect(mocks.storage.copyFile).toHaveBeenCalledWith(uploadPath, finalPath);
        expect(mocks.uploadStorage.syncFileHandle).toHaveBeenCalledWith(finalPath);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.uploadStorage.syncFileHandle.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.storage.unlink.mock.invocationCallOrder[0],
        );
        expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
          id,
          AssetType.Image,
          authStub.user1.user.id,
          undefined,
          finalPath,
        );
      });

      it('should move the file back and keep the upload when the asset cannot be created', async () => {
        mocks.assetUpload.complete.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, completeDto)).rejects.toThrow(
          'database unavailable',
        );

        expect(mocks.storage.rename).toHaveBeenLastCalledWith(finalPath, uploadPath);
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
      });

      it('should leave the file at the final path when it cannot be told whether the asset was created', async () => {
        mocks.assetUpload.complete.mockRejectedValue(new Error('database unavailable'));
        mocks.assetUpload.getCompleted.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, completeDto)).rejects.toThrow(
          'database unavailable',
        );

        expect(mocks.storage.rename).toHaveBeenLastCalledWith(uploadPath, finalPath);
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('should move the file back before it removes the upload of a file that is already an asset', async () => {
        mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, completeDto);

        expect(mocks.storage.rename).toHaveBeenLastCalledWith(finalPath, uploadPath);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.storage.unlink).not.toHaveBeenCalledWith(finalPath);
      });

      it('should move the file back when the upload row is gone at completion', async () => {
        const res = createRes();
        mocks.assetUpload.complete.mockResolvedValue(void 0);

        await sut.resumeUpload(authStub.user1, newRequest(), res, id, completeDto);

        expect(mocks.storage.rename).toHaveBeenLastCalledWith(finalPath, uploadPath);
        expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      });

      // An upload whose live-photo video is missing keeps its file where it is, so the client can retry.
      it('should not move the file when the completion is refused before the asset is created', async () => {
        mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: factory.uuid() });
        mocks.asset.getById.mockResolvedValue(void 0);

        await expect(sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, completeDto)).rejects.toThrow(
          BadRequestException,
        );

        expect(mocks.storage.rename).not.toHaveBeenCalled();
      });
    });

    // a client that opted in keeps the file and the row on a checksum mismatch, so it can roll back a bounded tail
    // instead of uploading the whole file again
    describe('checksum mismatch recovery', () => {
      const recoveringDto = { ...finalDto, resumeRecover: true };

      beforeEach(() => {
        mocks.assetUpload.get.mockResolvedValue(newUpload());
        mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
        mocks.crypto.hashFile.mockResolvedValue(Buffer.from('something else'));
      });

      it('should keep the file and the row and answer the authoritative offset', async () => {
        const res = createRes();

        await sut.resumeUpload(authStub.user1, newRequest(), res, id, recoveringDto as any);

        expect(res.status).toHaveBeenCalledWith(460);
        expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
        expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?0');
        expect(res.setHeader).toHaveBeenCalledWith(
          'Upload-Limit',
          expect.stringContaining('resume-recover=?1, peek=?1'),
        );
        expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(res.send).toHaveBeenCalledWith('File on server does not match provided checksum');
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
      });

      // a repeated completion of an unchanged kept file is answered without reading it again
      it('should not hash the file again when nothing was written since the last kept mismatch', async () => {
        const first = createRes();
        const second = createRes();
        // this compares the two answers header by header, so the time they read must not move between them: the
        // suite clock steps one millisecond per read, which would make max-age differ by one. Pin it, as the
        // upload-lifetime tests do.
        mocks.assetUpload.now.mockResolvedValue(new Date('2026-01-01T12:00:00Z'));
        mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), updatedAt: new Date('2026-01-01T11:00:00Z') });

        await sut.resumeUpload(authStub.user1, newRequest(), first, id, recoveringDto as any);
        mocks.assetUpload.touch.mockClear();
        await sut.resumeUpload(authStub.user1, newRequest(), second, id, recoveringDto as any);

        expect(mocks.crypto.hashFile).toHaveBeenCalledTimes(1);
        expect(mocks.assetUpload.touch).not.toHaveBeenCalled();
        expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledTimes(1);
        expect(second.status).toHaveBeenCalledWith(460);
        // the same headers as the answer that hashed (the last value set for each name is the one sent)
        expect(sentHeaders(second)).toEqual(sentHeaders(first));
        expect(second.send).toHaveBeenCalledWith('File on server does not match provided checksum');
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
      });

      it('should hash again after a truncate, even when the file is back at the same size', async () => {
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, recoveringDto as any);
        mocks.storage.stat.mockResolvedValueOnce({ size: 100 } as any);
        await sut.truncateUpload(authStub.user1, createRes(), id, { target: 99, expected: 100 } as any);
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, recoveringDto as any);

        expect(mocks.uploadStorage.truncateAndSync).toHaveBeenCalledWith(uploadPath, 99);
        expect(mocks.crypto.hashFile).toHaveBeenCalledTimes(2);
      });

      it('should hash again after a part was appended', async () => {
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, recoveringDto as any);
        mocks.storage.stat.mockResolvedValueOnce({ size: 98 } as any).mockResolvedValueOnce({ size: 100 } as any);
        await sut.resumeUpload(authStub.user1, newRequest('ab'), createRes(), id, {
          uploadOffset: 98,
          contentLength: 2,
          uploadComplete: false,
          uploadLength: undefined,
          version: 8,
        } as any);
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, recoveringDto as any);

        expect(mocks.crypto.hashFile).toHaveBeenCalledTimes(2);
      });

      // the cycle "truncate, append, complete" is bounded: past the limit the upload is removed as if recovery were
      // not allowed
      it('should remove the upload at the mismatch after the last one it may keep', async () => {
        const answers: number[] = [];
        for (let round = 0; round <= UPLOAD_MAX_KEPT_MISMATCHES; round++) {
          const res = createRes();
          await sut.resumeUpload(authStub.user1, newRequest(), res, id, recoveringDto as any);
          answers.push(res.setHeader.mock.calls.some(([name]: [string]) => name === 'Upload-Offset') ? 1 : 0);
          if (round === UPLOAD_MAX_KEPT_MISMATCHES) {
            continue;
          }
          expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
          await sut.truncateUpload(authStub.user1, createRes(), id, { target: 99, expected: 100 } as any);
        }

        expect(mocks.crypto.hashFile).toHaveBeenCalledTimes(UPLOAD_MAX_KEPT_MISMATCHES + 1);
        expect(answers).toEqual([...Array.from({ length: UPLOAD_MAX_KEPT_MISMATCHES }, () => 1), 0]);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      });

      it('should hash every time when the completing PATCH did not opt in', async () => {
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, recoveringDto as any);
        await sut.resumeUpload(authStub.user1, newRequest(), createRes(), id, finalDto as any);

        expect(mocks.crypto.hashFile).toHaveBeenCalledTimes(2);
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      });

      it('should delete when the completing PATCH did not opt in', async () => {
        const res = createRes();

        await sut.resumeUpload(authStub.user1, newRequest(), res, id, finalDto as any);

        expect(res.status).toHaveBeenCalledWith(460);
        expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      });

      it('should delete when the config disallows recovery', async () => {
        const res = createRes();
        mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { resumeRecover: false } } } as any);

        await sut.resumeUpload(authStub.user1, newRequest(), res, id, recoveringDto as any);

        expect(res.status).toHaveBeenCalledWith(460);
        expect(res.setHeader).not.toHaveBeenCalledWith('Upload-Offset', expect.anything());
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      });
    });

    it('should answer completed-upload when there is no upload but an asset with the id', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, id, appendDto as any);

      expect(mocks.assetUpload.getCompletionMetadata).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });

    it('should answer 404 when there is neither an upload nor an asset', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, id, appendDto as any);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });
  });

  // truncate is the recovery action after a kept 460
  describe('truncateUpload', () => {
    const id = factory.uuid();

    beforeEach(() => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
    });

    it('should answer target-out-of-range for a negative target', async () => {
      const res = createRes();

      await sut.truncateUpload(authStub.user1, res, id, { target: -1, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(targetOutOfRangeProblem(-1, 100));
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
      expect(mocks.uploadStorage.syncFileHandle).not.toHaveBeenCalled();
    });

    it('should answer target-out-of-range when the target is past the current offset', async () => {
      const res = createRes();
      mocks.storage.stat.mockResolvedValue({ size: 200 } as any);

      await sut.truncateUpload(authStub.user1, res, id, { target: 201, expected: 200 } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(targetOutOfRangeProblem(201, 200));
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
    });

    it('should answer 409 with the authoritative offset when the expected offset is stale', async () => {
      const res = createRes();

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 50 } as any);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
      expect(res.send).toHaveBeenCalledWith({
        type: 'https://iana.org/assignments/http-problem-types#mismatching-upload-offset',
        title: 'offset from request does not match offset of resource',
        'expected-offset': 100,
        'provided-offset': 50,
      });
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
    });

    it('should still sync and answer 204 when the target already equals the current offset', async () => {
      const res = createRes();

      await sut.truncateUpload(authStub.user1, res, id, { target: 100, expected: 100 } as any);

      expect(mocks.uploadStorage.syncFileHandle).toHaveBeenCalledWith(uploadPath);
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
      expect(mocks.assetUpload.touch).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Limit', expect.stringContaining('max-age='));
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });

    it('should answer 500 and never 204 when the no-op sync fails', async () => {
      const res = createRes();
      mocks.uploadStorage.syncFileHandle.mockRejectedValue(new Error('input/output error'));

      await sut.truncateUpload(authStub.user1, res, id, { target: 100, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.status).not.toHaveBeenCalledWith(204);
    });

    it('should answer 404 when there is no upload and no completed asset', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
    });

    it('should answer completed-upload when there is no upload but an asset with the id', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.uploadStorage.truncateAndSync).not.toHaveBeenCalled();
    });

    it('should truncate, record the activity and answer 204', async () => {
      const res = createRes();

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 100 } as any);

      expect(mocks.uploadStorage.truncateAndSync).toHaveBeenCalledWith(uploadPath, 64);
      expect(mocks.assetUpload.touch).toHaveBeenCalledWith(id, authStub.user1.user.id);
      // the route is bodyless, so it must not arm the idle request timer
      expect(armUploadRequestTimers).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '64');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Limit', expect.stringContaining('max-age='));
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });

    it('should answer 500 and not record the activity when the truncate sync fails', async () => {
      const res = createRes();
      mocks.uploadStorage.truncateAndSync.mockRejectedValue(new Error('input/output error'));

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.status).not.toHaveBeenCalledWith(204);
      expect(mocks.assetUpload.touch).not.toHaveBeenCalled();
    });

    // the ownership read comes before the upload lock, so a caller without the upload is answered without waiting
    // for another request's lock
    it('should read the upload before it takes the lock', async () => {
      const res = createRes();

      await sut.truncateUpload(authStub.user1, res, id, { target: 64, expected: 100 } as any);

      const read = mocks.assetUpload.get.mock.invocationCallOrder[0];
      const lock = mocks.assetUpload.withUuidLock.mock.invocationCallOrder[0];
      expect(read).toBeLessThan(lock);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('should not take the lock at all for a caller without the upload', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);

      await sut.truncateUpload(authStub.admin, res, id, { target: 64, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });
  });

  describe('cancelUpload', () => {
    const id = factory.uuid();

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
    });

    it('should remove the file and the upload', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());

      await sut.cancelUpload(authStub.user1, id, res);

      expect(mocks.assetUpload.get).toHaveBeenCalledWith(id, authStub.user1.user.id, undefined);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('should release the quota reservation through remove, not updateUsage, on cancel', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());

      await sut.cancelUpload(authStub.user1, id, createRes());

      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
    });

    it('should answer completed-upload when there is no upload but an asset with the id', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());

      await sut.cancelUpload(authStub.user1, id, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should answer 404 when there is neither an upload nor an asset', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);

      await sut.cancelUpload(authStub.user1, id, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });
  });

  describe('getUploadStatus', () => {
    const id = factory.uuid();

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
    });

    it('should answer HEAD for an unfinished upload from the upload', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8 } as any);

      expect(mocks.assetUpload.get).toHaveBeenCalledWith(id, authStub.user1.user.id, undefined);
      expect(mocks.assetUpload.getCompletionMetadata).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?0');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '40');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Length', '100');
    });

    // asking for the status is not activity; only data that arrives keeps an upload alive
    it('should not count a status request as activity', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(authStub.user1, createRes(), id, { version: 8 } as any);

      expect(mocks.assetUpload.touch).not.toHaveBeenCalled();
    });

    it('should answer HEAD for a completed upload from the asset', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(newCompletedAsset());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8 } as any);

      expect(mocks.assetUpload.getCompletionMetadata).toHaveBeenCalledWith(id, authStub.user1.user.id);
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?1');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Length', '100');
    });

    // HEAD on an existing upload advertises the time it has left, counted from its last activity
    it('should advertise what is left of the upload lifetime', async () => {
      const res = createRes();
      mocks.assetUpload.now.mockResolvedValue(new Date('2026-01-01T12:00:00Z'));
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), updatedAt: new Date('2026-01-01T11:00:00Z') });
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8 } as any);

      expect(res.setHeader).toHaveBeenCalledWith(
        'Upload-Limit',
        'min-size=1, max-age=255600, max-append-size=104857600, resume-recover=?1, peek=?1',
      );
    });

    // a plain status request still aborts the request that is writing
    it('should abort a running request for a plain status request', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(authStub.user1, createRes(), id, { version: 8 } as any);

      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('UploadAbort', {
        assetId: id,
        abortTime: expect.any(Date),
      });
    });

    // the opt-in status read leaves the request in flight alone
    it('should not abort a running request when the client asks to peek', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);

      await sut.getUploadStatus(authStub.user1, createRes(), id, { version: 8, peek: true } as any);

      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
      // and it does not wait for the upload lock a running PATCH holds
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
    });

    // the lock a running PATCH holds must not delay or refuse a peek
    it('should answer a peek without taking the upload lock', async () => {
      const res = createRes();
      const held = new PassThrough();
      (sut as any).activeRequests.set(id, holdUploadRequest(held));
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 40 } as any);
      // a PATCH holds the lock for the whole piece: the callback never runs while it is open
      mocks.assetUpload.withUuidLock.mockImplementation(() => new Promise(() => {}));

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8, peek: true } as any);

      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '40');
      expect(held.destroyed).toBe(false);
    });

    it('should answer 404 when there is neither an upload nor an asset', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(void 0);
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);

      await sut.getUploadStatus(authStub.user1, res, id, { version: 8 } as any);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('getUploadOptions', () => {
    it('should advertise the max append size in Upload-Limit', async () => {
      const res = createRes();

      await sut.getUploadOptions(res);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.setHeader).toHaveBeenCalledWith(
        'Upload-Limit',
        'min-size=1, max-age=259200, max-append-size=104857600, resume-recover=?1, peek=?1',
      );
    });

    it('should answer 200 when the request carries an interop version', async () => {
      const res = createRes();

      await sut.getUploadOptions(res, '3');

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).toHaveBeenCalledWith('Accept-Patch', 'application/partial-upload');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Upload-Limit',
        'min-size=1, max-age=259200, max-append-size=104857600, resume-recover=?1, peek=?1',
      );
    });

    // the capability token tells a client that checksum-mismatch recovery is available
    it('should advertise resume-recover when the config allows it', async () => {
      const res = createRes();

      await sut.getUploadOptions(res);

      expect(res.setHeader).toHaveBeenCalledWith(
        'Upload-Limit',
        'min-size=1, max-age=259200, max-append-size=104857600, resume-recover=?1, peek=?1',
      );
    });

    it('should omit resume-recover when the config disallows it', async () => {
      const res = createRes();
      mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { resumeRecover: false } } } as any);

      await sut.getUploadOptions(res);

      expect(res.setHeader).toHaveBeenCalledWith(
        'Upload-Limit',
        'min-size=1, max-age=259200, max-append-size=104857600, peek=?1',
      );
    });
  });

  // only a caller who has the upload may abort the request that is writing to it
  describe('abort of a running request', () => {
    const id = factory.uuid();
    const owner = authStub.user1;
    const other = authStub.admin;
    const dto = { uploadOffset: 0, contentLength: 100, uploadComplete: false, uploadLength: undefined, version: 8 };
    let ownerReq: PassThrough;
    let ownerUpload: Promise<void>;

    beforeEach(async () => {
      mocks.assetUpload.get.mockImplementation((_id, userId) =>
        Promise.resolve(userId === owner.user.id ? newUpload() : undefined),
      );
      mocks.assetUpload.getCompletionMetadata.mockResolvedValue(void 0);
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());

      // the owner's PATCH is running: it has the file open and waits for more data
      ownerReq = new PassThrough();
      ownerUpload = sut.resumeUpload(owner, ownerReq, createRes(), id, dto as any);
      await vitest.waitFor(() => expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalled());
    });

    afterEach(async () => {
      ownerReq.destroy();
      await expect(ownerUpload).rejects.toThrow('Request closed before all data received');
    });

    it('should not abort it for a HEAD of another user', async () => {
      const res = createRes();

      await sut.getUploadStatus(other, res, id, { version: 8 } as any);

      expect(ownerReq.destroyed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should not abort it for a DELETE of another user', async () => {
      const res = createRes();

      await sut.cancelUpload(other, id, res);

      expect(ownerReq.destroyed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('should not abort it for a PATCH of another user', async () => {
      const res = createRes();

      await sut.resumeUpload(other, newRequest('data'), res, id, dto as any);

      expect(ownerReq.destroyed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledTimes(1);
    });

    it('should not ask the other API processes to abort it for another user', async () => {
      // an id with no request in this process: the abort would go out as an event
      const otherId = factory.uuid();

      await sut.getUploadStatus(other, createRes(), otherId, { version: 8 } as any);
      await sut.cancelUpload(other, otherId, createRes());
      await sut.resumeUpload(other, newRequest('data'), createRes(), otherId, dto as any);

      expect(mocks.websocket.serverSend).not.toHaveBeenCalledWith(
        'UploadAbort',
        expect.objectContaining({ assetId: otherId }),
      );
    });

    it('should still abort it for a HEAD of the owner', async () => {
      const res = createRes();

      await sut.getUploadStatus(owner, res, id, { version: 8 } as any);

      expect(ownerReq.destroyed).toBe(true);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('should still abort it for a DELETE of the owner', async () => {
      const res = createRes();

      await sut.cancelUpload(owner, id, res);

      expect(ownerReq.destroyed).toBe(true);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('should still abort it for a new PATCH of the owner', async () => {
      const res = createRes();

      await sut.resumeUpload(owner, newRequest(), res, id, { ...dto, contentLength: 0 } as any);

      expect(ownerReq.destroyed).toBe(true);
      expect(res.status).toHaveBeenCalledWith(204);
    });

    // an `UploadAbort` event from another API process went through JSON on the way (the Redis adapter of socket.io),
    // so the time in it arrives as a string, not as a Date
    const received = (abortTime: Date) => JSON.parse(JSON.stringify({ assetId: id, abortTime }));

    describe('for an abort event from another API process', () => {
      it('should abort it when the event is newer than the request', () => {
        expect(sut.onUploadAbort(received(new Date(Date.now() + 1000)))).toBe(true);

        expect(ownerReq.destroyed).toBe(true);
      });

      it('should not abort it when the event is older than the request', () => {
        expect(sut.onUploadAbort(received(new Date(Date.now() - 60_000)))).toBe(true);

        expect(ownerReq.destroyed).toBe(false);
      });

      it('should not abort it for another upload', () => {
        const event = { ...received(new Date(Date.now() + 1000)), assetId: factory.uuid() };

        expect(sut.onUploadAbort(event)).toBe(false);

        expect(ownerReq.destroyed).toBe(false);
      });
    });
  });

  // once the body of a request has ended, nothing may abort it: the flush, the final checksum and the creation of
  // the asset run to the end, and whoever wanted to abort waits for the lock
  describe('abort while an upload completes', () => {
    const id = factory.uuid();
    const owner = authStub.user1;
    // the whole file is on disk already; the last request only says "complete"
    const finalDto = { uploadOffset: 100, contentLength: 0, uploadComplete: true, uploadLength: undefined, version: 8 };
    const abortEvent = () => ({ assetId: id, abortTime: new Date(Date.now() + 1000) });
    let isCompleted: boolean;
    let finishHash: () => void;

    beforeEach(() => {
      // a lock that lets one request in at a time, like the real one
      let queue: Promise<unknown> = Promise.resolve();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => {
        const result = queue.then(callback);
        queue = result.catch(() => {});
        return result;
      });

      // the upload record is there until the completion has made an asset of it
      isCompleted = false;
      mocks.assetUpload.get.mockImplementation(() => Promise.resolve(isCompleted ? undefined : newUpload()));
      mocks.assetUpload.getCompletionMetadata.mockImplementation(() =>
        Promise.resolve(isCompleted ? newCompletedAsset() : undefined),
      );
      mocks.assetUpload.complete.mockImplementation(() => {
        isCompleted = true;
        return Promise.resolve({ id } as any);
      });
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());

      // a slow final checksum: it is not done until the test says so
      mocks.crypto.hashFile.mockReturnValue(
        new Promise((resolve) => (finishHash = () => resolve(Buffer.from('checksum')))),
      );
    });

    // the one moment at which the request is still in the list of running requests although its body has ended
    const abortAtEndOfBody = async (event: { assetId: string; abortTime: Date | string }) => {
      const req = new PassThrough();
      const res = createRes();
      const upload = sut.resumeUpload(owner, req, res, id, finalDto as any);
      await vitest.waitFor(() => expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalled());
      const seen = { handled: false, destroyed: true };
      req.once('end', () => {
        seen.handled = sut.onUploadAbort(event as any);
        seen.destroyed = req.destroyed;
      });

      req.end();
      await vitest.waitFor(() => expect(mocks.crypto.hashFile).toHaveBeenCalled());
      finishHash();
      await upload;

      expect(res.status).toHaveBeenCalledWith(200);
      return seen;
    };

    describe('between the end of the body and the close of the request', () => {
      it('should not destroy the request for an abort from this process', async () => {
        await expect(abortAtEndOfBody(abortEvent())).resolves.toEqual({ handled: true, destroyed: false });
      });

      it('should not destroy the request for an abort event from another API process', async () => {
        const event = JSON.parse(JSON.stringify(abortEvent()));

        await expect(abortAtEndOfBody(event)).resolves.toEqual({ handled: true, destroyed: false });
      });
    });

    // In each test the other request finds no running request to abort, tells the other API processes (`serverSend`)
    // and then asks for the lock.
    describe('during the final checksum', () => {
      let completingRes: any;
      let completing: Promise<void>;

      beforeEach(async () => {
        completingRes = createRes();
        completing = sut.resumeUpload(owner, newRequest(), completingRes, id, finalDto as any);
        await vitest.waitFor(() => expect(mocks.crypto.hashFile).toHaveBeenCalled());
        mocks.websocket.serverSend.mockClear();
      });

      const expectCompletedOnce = () => {
        expect(mocks.assetUpload.complete).toHaveBeenCalledTimes(1);
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
        expect(completingRes.status).toHaveBeenCalledWith(200);
        expect(completingRes.send).toHaveBeenCalledWith({ id });
      };

      it('should let a HEAD of the owner wait and then answer that the upload is complete', async () => {
        const res = createRes();
        const status = sut.getUploadStatus(owner, res, id, { version: 8 } as any);
        await vitest.waitFor(() => expect(mocks.websocket.serverSend).toHaveBeenCalledTimes(1));
        expect(res.status).not.toHaveBeenCalled();

        finishHash();
        await Promise.all([completing, status]);

        expectCompletedOnce();
        expect(res.status).toHaveBeenCalledWith(204);
        expect(res.setHeader).toHaveBeenCalledWith('Upload-Complete', '?1');
        expect(res.setHeader).toHaveBeenCalledWith('Upload-Offset', '100');
      });

      it('should let a DELETE of the owner wait and then answer completed-upload without removing anything', async () => {
        const res = createRes();
        const cancel = sut.cancelUpload(owner, id, res);
        await vitest.waitFor(() => expect(mocks.websocket.serverSend).toHaveBeenCalledTimes(1));
        expect(res.status).not.toHaveBeenCalled();

        finishHash();
        await Promise.all([completing, cancel]);

        expectCompletedOnce();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
      });

      it('should let a new PATCH of the owner wait and then answer completed-upload without writing', async () => {
        const res = createRes();
        const patch = sut.resumeUpload(owner, newRequest(), res, id, finalDto as any);
        await vitest.waitFor(() => expect(mocks.websocket.serverSend).toHaveBeenCalledTimes(1));
        expect(res.status).not.toHaveBeenCalled();

        finishHash();
        await Promise.all([completing, patch]);

        expectCompletedOnce();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.send).toHaveBeenCalledWith(completedUploadProblem);
        expect(mocks.uploadStorage.createOrAppendWriteStream).toHaveBeenCalledTimes(1);
      });

      it('should complete when an abort event arrives from another API process', async () => {
        sut.onUploadAbort(JSON.parse(JSON.stringify(abortEvent())));

        finishHash();
        await completing;

        expectCompletedOnce();
      });
    });
  });

  // a request that ends early must keep the upload lock until its file is written and closed
  describe('request closed while the file is still being written', () => {
    const id = factory.uuid();
    const owner = authStub.user1;
    const dto = { uploadOffset: 0, contentLength: 100, uploadComplete: false, uploadLength: undefined, version: 8 };
    let events: string[];
    let req: PassThrough;
    let writeHeld: Promise<void>;
    let finishWrite: (error?: Error) => void;

    // everything the code under test does without the disk is done after one turn of the event loop
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    beforeEach(() => {
      events = [];
      req = new PassThrough();

      // a lock that lets one request in at a time, like the real one
      let queue: Promise<unknown> = Promise.resolve();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => {
        const result = queue.then(callback).finally(() => void events.push('lock released'));
        queue = result.catch(() => {});
        return result;
      });

      // a slow disk: a write is not done until the test says so
      writeHeld = new Promise((resolve) => {
        mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => {
          const writeStream = new Writable({
            write: (_chunk, _encoding, callback) => {
              finishWrite = callback;
              resolve();
            },
          });
          return writeStream.on('close', () => void events.push('file closed'));
        });
      });

      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(void 0);
      mocks.storage.stat.mockImplementation(() => {
        events.push('size read');
        return Promise.resolve({ size: 0 } as any);
      });
    });

    it('should keep the lock of a PATCH until the file is closed when the client goes away', async () => {
      const upload = sut.resumeUpload(owner, req, createRes(), id, dto as any);
      upload.catch(() => {});
      req.write('da');
      await writeHeld;
      events = [];

      req.destroy();
      await once(req, 'close');
      await settle();
      expect(events).toEqual([]);

      finishWrite();
      await expect(upload).rejects.toThrow('Request closed before all data received');
      expect(events).toEqual(['file closed', 'lock released']);
    });

    it('should keep the lock of the first request until the file is closed when the client goes away', async () => {
      const startDto = {
        assetData: { filename: 'test.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date(), isFavorite: false },
        checksum: Buffer.from('checksum'),
        uploadLength: 100,
        uploadComplete: false,
        contentLength: 100,
        version: 8,
      };
      mocks.crypto.randomUUID.mockReturnValue(id);
      const upload = sut.startUpload(owner, req, createRes(), startDto as any);
      upload.catch(() => {});
      req.write('da');
      await writeHeld;

      req.destroy();
      await once(req, 'close');
      await settle();
      expect(events).toEqual([]);

      finishWrite();
      await expect(upload).rejects.toThrow('Request closed before all data received');
      expect(events).toEqual(['file closed', 'lock released']);
    });

    it('should report a write error that comes after the client went away', async () => {
      const upload = sut.resumeUpload(owner, req, createRes(), id, dto as any);
      upload.catch(() => {});
      req.write('da');
      await writeHeld;
      events = [];

      req.destroy();
      await once(req, 'close');
      finishWrite(new Error('disk full'));
      await expect(upload).rejects.toThrow('disk full');
      expect(events).toEqual(['file closed', 'lock released']);
    });

    it('should not wait for a file that failed and closed before the client went away', async () => {
      const upload = sut.resumeUpload(owner, req, createRes(), id, dto as any);
      upload.catch(() => {});
      req.write('da');
      await writeHeld;
      events = [];

      finishWrite(new Error('disk full'));
      await expect(upload).rejects.toThrow('disk full');
      expect(events).toEqual(['file closed', 'lock released']);

      // the request closes when the file is closed already: nothing is left to wait for, and nothing may be thrown
      req.destroy();
      await once(req, 'close');
      await settle();
      expect(events).toEqual(['file closed', 'lock released']);
    });

    it('should not let the HEAD that aborts a PATCH read the file size before the file is closed', async () => {
      const res = createRes();
      const upload = sut.resumeUpload(owner, req, createRes(), id, dto as any);
      upload.catch(() => {});
      req.write('da');
      await writeHeld;
      events = [];

      const status = sut.getUploadStatus(owner, res, id, { version: 8 } as any);
      await settle();
      expect(req.destroyed).toBe(true);
      expect(events).toEqual([]);

      finishWrite();
      await status;
      await expect(upload).rejects.toThrow('Request closed before all data received');
      expect(events).toEqual(['file closed', 'lock released', 'size read', 'lock released']);
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  // every part is flushed to disk (fsync) before its file is closed, not only the last one
  describe('flush to disk on every part', () => {
    const id = factory.uuid();
    const owner = authStub.user1;
    const dto = { uploadOffset: 0, contentLength: 4, uploadComplete: false, uploadLength: undefined, version: 8 };
    let events: string[];
    let res: any;

    beforeEach(() => {
      events = [];
      res = createRes();
      res.send.mockImplementation(() => void events.push('answer sent'));

      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) =>
        Promise.resolve(callback()).finally(() => void events.push('lock released')),
      );

      // a real file write stream of Node on a disk that only records what is asked of it, opened like
      // StorageRepository.createOrAppendWriteStream does: Node itself decides from `flush` whether it calls fsync
      const disk = {
        open: (_path: unknown, _flags: unknown, _mode: unknown, callback: (error: null, fd: number) => void) =>
          callback(null, 1),
        write: (...args: any[]) => args.at(-1)(null, args[1].length, args[1]),
        close: (_fd: number, callback: (error: null) => void) => callback(null),
        fsync: (_fd: number, callback: (error: null) => void) => {
          events.push('file flushed');
          callback(null);
        },
      };
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation((path, options) =>
        createWriteStream(path, { flags: 'a', flush: options?.flush ?? true, fs: disk }).on(
          'close',
          () => void events.push('file closed'),
        ),
      );

      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(void 0);
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
    });

    it('should flush a part that is not the last before the offset is answered', async () => {
      await sut.resumeUpload(owner, newRequest('data'), res, id, dto as any);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(events).toEqual(['file flushed', 'file closed', 'answer sent', 'lock released']);
    });

    it('should flush the bytes of a part that was cut off before the lock is released', async () => {
      await expect(sut.resumeUpload(owner, newRequest('da'), res, id, dto as any)).rejects.toThrow(
        'Request closed before all data received',
      );

      expect(events).toEqual(['file flushed', 'file closed', 'lock released']);
    });

    it('should flush the first request of an upload when it is not the last part', async () => {
      const startDto = {
        assetData: { filename: 'test.jpg', fileCreatedAt: new Date(), fileModifiedAt: new Date(), isFavorite: false },
        checksum: Buffer.from('checksum'),
        uploadLength: 100,
        uploadComplete: false,
        contentLength: 4,
        version: 8,
      };
      mocks.crypto.randomUUID.mockReturnValue(id);

      await sut.startUpload(owner, newRequest('data'), res, startDto as any);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(events).toEqual(['file flushed', 'file closed', 'answer sent', 'lock released']);
    });

    it('should still flush the last part', async () => {
      // a last part must end at the stored size to be accepted
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), size: 4 });
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      await sut.resumeUpload(owner, newRequest('data'), res, id, { ...dto, uploadComplete: true } as any);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(events).toEqual(['file flushed', 'file closed', 'answer sent', 'lock released']);
    });
  });

  describe('onStart', () => {
    // onStart reports an over-quota start as a sentinel instead of throwing; these tests want the created record,
    // and the sentinel has its own test.
    const startRecord = async () => {
      const result = await sut.onStart(authStub.user1, mockDto);
      if (typeof result === 'string') {
        throw new TypeError('unexpected refusal');
      }
      return result;
    };
    const mockDto = {
      assetData: {
        filename: 'test.jpg',
        deviceAssetId: 'device-asset-1',
        deviceId: 'device-1',
        fileCreatedAt: new Date('2025-01-01T00:00:00Z'),
        fileModifiedAt: new Date('2025-01-01T12:00:00Z'),
        isFavorite: false,
        iCloudId: '',
      },
      checksum: Buffer.from('checksum'),
      uploadLength: 1024,
      uploadComplete: true,
      contentLength: 1024,
      isComplete: true,
      version: 8,
    };

    it('should create a new upload and return upload metadata', async () => {
      const assetId = factory.uuid();
      mocks.crypto.randomUUID.mockReturnValue(assetId);

      const result = await startRecord();

      expect(result).toEqual({
        id: assetId,
        path: expect.stringContaining(assetId),
        isDuplicate: false,
        isComplete: false,
      });

      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.user1.user.id, mockDto.checksum);
      expect(mocks.assetUpload.create).toHaveBeenCalledWith({
        id: assetId,
        ownerId: authStub.user1.user.id,
        checksum: mockDto.checksum,
        size: 1024,
        path: result.path,
        originalFileName: 'test.jpg',
        fileCreatedAt: mockDto.assetData.fileCreatedAt,
        fileModifiedAt: mockDto.assetData.fileModifiedAt,
        isFavorite: false,
        livePhotoVideoId: undefined,
        iCloudId: '',
        sharedLinkId: null,
        startedByLink: false,
      });
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    // a start through a shared link records the link
    it('should record the shared link that starts an upload', async () => {
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.onStart(authStub.adminSharedLink, mockDto);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: authStub.adminSharedLink.user.id,
          sharedLinkId: authStub.adminSharedLink.sharedLink.id,
          startedByLink: true,
        }),
      );
    });

    it('should throw BadRequestException for unsupported file types', async () => {
      const unsupportedDto = { ...mockDto, assetData: { ...mockDto.assetData, filename: 'document.xyz' } };

      await expect(sut.onStart(authStub.user1, unsupportedDto)).rejects.toThrow(BadRequestException);
      await expect(sut.onStart(authStub.user1, unsupportedDto)).rejects.toThrow('unsupported file type');
    });

    it('should report the quota as exceeded when the reservation fails at creation', async () => {
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockResolvedValue('quota-exceeded');

      // onStart reports it to its caller; startUpload turns it into the problem body
      await expect(sut.onStart(authStub.user1, mockDto)).resolves.toBe('quota-exceeded');
      expect(mocks.assetUpload.create).toHaveBeenCalled();
    });

    it('should allow upload when quota is null (unlimited)', async () => {
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockResolvedValue('created');

      await expect(sut.onStart(authStub.user1, mockDto)).resolves.toBeDefined();
    });

    it('should allow upload when within quota', async () => {
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockResolvedValue('created');

      const result = await startRecord();

      expect(result.isDuplicate).toBe(false);
    });

    it('should report a finished asset with the same checksum and not create an upload', async () => {
      const existingAssetId = factory.uuid();
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(existingAssetId);

      const result = await sut.onStart(authStub.user1, mockDto);

      expect(result).toMatchObject({ id: existingAssetId, isDuplicate: true, isComplete: true });
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });

    it('should return the unfinished upload of the same file via the checksum constraint', async () => {
      const existingId = factory.uuid();
      // the duplicate must be written to the file the existing upload points to (its path)
      const existingPath = `/data/upload/${authStub.user1.user.id}/ab/cd/${existingId}.jpg`;
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      const updatedAt = new Date();
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id: existingId, path: existingPath, updatedAt });

      const result = await sut.onStart(authStub.user1, mockDto);

      expect(result).toEqual({ id: existingId, path: existingPath, isDuplicate: true, isComplete: false, updatedAt });
      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledWith(authStub.user1.user.id, mockDto.checksum, undefined);
    });

    it('should retry the create when the duplicate vanishes before the lookup', async () => {
      const assetId = factory.uuid();
      mocks.crypto.randomUUID.mockReturnValue(assetId);
      mocks.assetUpload.create
        .mockRejectedValueOnce(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT))
        .mockResolvedValue('created');
      mocks.assetUpload.getByChecksum.mockResolvedValue(void 0);

      const result = await sut.onStart(authStub.user1, mockDto);

      expect(result).toEqual({
        id: assetId,
        path: expect.stringContaining(assetId),
        isDuplicate: false,
        isComplete: false,
      });
      expect(mocks.assetUpload.create).toHaveBeenCalledTimes(2);
    });

    // for a guest, an empty scoped lookup is followed by an owner-wide one; only when both find nothing is the
    // create retried
    it('should retry the create for a guest only when no upload with the checksum exists at all', async () => {
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue(void 0);

      await expect(sut.onStart(authStub.adminSharedLink, mockDto)).rejects.toThrow(InternalServerErrorException);

      expect(mocks.assetUpload.create).toHaveBeenCalledTimes(3);
      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledTimes(6);
      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledWith(
        authStub.adminSharedLink.user.id,
        mockDto.checksum,
        authStub.adminSharedLink.sharedLink.id,
      );
      expect(mocks.assetUpload.getByChecksum).toHaveBeenCalledWith(authStub.adminSharedLink.user.id, mockDto.checksum);
    });

    it('should throw InternalServerErrorException if the duplicate lookup keeps failing', async () => {
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue(void 0);

      await expect(sut.onStart(authStub.user1, mockDto)).rejects.toThrow(InternalServerErrorException);
      expect(mocks.assetUpload.create).toHaveBeenCalledTimes(3);
      // the query log does not show this constraint, so the service logs the 500 itself
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('3 attempts'));
    });

    it('should throw InternalServerErrorException for non-checksum errors', async () => {
      const genericError = new Error('database connection failed');
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      mocks.assetUpload.create.mockRejectedValue(genericError);

      await expect(sut.onStart(authStub.user1, mockDto)).rejects.toThrow(InternalServerErrorException);
    });

    it('should store the iCloud id and the live photo video id when provided', async () => {
      const livePhotoVideoId = factory.uuid();
      const dtoWithICloud = {
        ...mockDto,
        assetData: {
          ...mockDto.assetData,
          iCloudId: 'icloud-123',
          livePhotoVideoId,
        },
      };

      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());
      // linking a motion video needs asset.update on it, as in the legacy upload
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([livePhotoVideoId]));

      await sut.onStart(authStub.user1, dtoWithICloud);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(
        expect.objectContaining({ iCloudId: 'icloud-123', livePhotoVideoId }),
      );
    });

    // the legacy live-photo access branch runs at the start, while the caller's auth is present
    describe('live photo access at the start', () => {
      const videoId = factory.uuid();
      const withVideo = { ...mockDto, assetData: { ...mockDto.assetData, livePhotoVideoId: videoId } };
      const guest = authStub.adminSharedLink;

      it('should refuse a session without asset.update access to the video', async () => {
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

        await expect(sut.onStart(authStub.user1, withVideo)).rejects.toThrow(BadRequestException);

        expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
          authStub.user1.user.id,
          new Set([videoId]),
          undefined,
        );
        expect(mocks.assetUpload.create).not.toHaveBeenCalled();
      });

      it('should refuse a guest whose link does not reach the video', async () => {
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set());
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([videoId]));

        await expect(sut.onStart(guest, withVideo)).rejects.toThrow('Not found or no asset.update permission');

        expect(mocks.assetUpload.create).not.toHaveBeenCalled();
      });

      it("should refuse a guest when the video is not the owner's, or is Locked", async () => {
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([videoId]));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

        await expect(sut.onStart(guest, withVideo)).rejects.toThrow(BadRequestException);

        // never elevated for a guest: a Locked video is out of reach
        expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(guest.user.id, new Set([videoId]), false);
        expect(mocks.assetUpload.create).not.toHaveBeenCalled();
      });

      it('should let a guest link a video its link reaches', async () => {
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([videoId]));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([videoId]));

        await sut.onStart(guest, withVideo);

        expect(mocks.access.asset.checkSharedLinkAccess).toHaveBeenCalledWith(guest.sharedLink.id, new Set([videoId]));
        expect(mocks.assetUpload.create).toHaveBeenCalledWith(expect.objectContaining({ livePhotoVideoId: videoId }));
      });
    });

    it('should set isFavorite when true', async () => {
      const favoriteDto = {
        ...mockDto,
        assetData: {
          ...mockDto.assetData,
          isFavorite: true,
        },
      };

      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.onStart(authStub.user1, favoriteDto);

      expect(mocks.assetUpload.create).toHaveBeenCalledWith(
        expect.objectContaining({
          isFavorite: true,
        }),
      );
    });
  });

  describe('onComplete', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;
    const fileModifiedAt = new Date('2025-01-01T12:00:00Z');

    it('should create the asset from the upload and queue metadata extraction job', async () => {
      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
      ).resolves.toBe(true);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: assetId, source: 'upload' },
      });
    });

    // the multipart path rejects an unusable live-photo link, so the resumable path rejects it too
    describe('live photo linking', () => {
      const videoId = factory.uuid();
      beforeEach(() => {
        mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: videoId });
      });

      it('should reject a live photo whose motion video does not exist', async () => {
        mocks.asset.getById.mockResolvedValue(void 0);

        await expect(
          sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
        ).rejects.toThrow('Live photo video not found');
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      });

      // a guest upload is checked against its link again at completion, which also covers the jobs
      it('should reject a guest completion whose link no longer reaches the motion video', async () => {
        mocks.asset.getById.mockResolvedValue({
          id: videoId,
          ownerId: authStub.user1.user.id,
          type: AssetType.Video,
        } as any);
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set());
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([videoId]));
        const sharedLink = { id: factory.uuid(), albumId: null };

        await expect(
          sut.onComplete({
            id: assetId,
            path,
            fileModifiedAt,
            ownerId: authStub.user1.user.id,
            size: 1024,
            sharedLink,
          }),
        ).rejects.toThrow('Not found or no asset.update permission');

        expect(mocks.access.asset.checkSharedLinkAccess).toHaveBeenCalledWith(sharedLink.id, new Set([videoId]));
        expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
          authStub.user1.user.id,
          new Set([videoId]),
          false,
        );
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      });

      it('should complete a guest live photo whose link reaches the motion video', async () => {
        mocks.asset.getById.mockResolvedValue({
          id: videoId,
          ownerId: authStub.user1.user.id,
          type: AssetType.Video,
        } as any);
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([videoId]));
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([videoId]));
        const sharedLink = { id: factory.uuid(), albumId: null };

        await sut.onComplete({
          id: assetId,
          path,
          fileModifiedAt,
          ownerId: authStub.user1.user.id,
          size: 1024,
          sharedLink,
        });

        expect(mocks.assetUpload.complete).toHaveBeenCalled();
      });

      it('should not consult the link access for an owner completion', async () => {
        mocks.asset.getById.mockResolvedValue({
          id: videoId,
          ownerId: authStub.user1.user.id,
          type: AssetType.Video,
        } as any);

        await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

        expect(mocks.access.asset.checkSharedLinkAccess).not.toHaveBeenCalled();
        expect(mocks.assetUpload.complete).toHaveBeenCalled();
      });

      it('should reject a motion video that belongs to another user', async () => {
        mocks.asset.getById.mockResolvedValue({
          id: videoId,
          ownerId: authStub.admin.user.id,
          type: AssetType.Video,
        } as any);

        await expect(
          sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
        ).rejects.toThrow(/Not found or no asset\.update permission/);
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      });

      it('should reject a motion asset that is not a video', async () => {
        mocks.asset.getById.mockResolvedValue({
          id: videoId,
          ownerId: authStub.user1.user.id,
          type: AssetType.Image,
        } as any);

        await expect(
          sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
        ).rejects.toThrow('Live photo video must be a video');
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
      });
    });

    // a completion into an album shared link tells the album's sessions, as the duplicate path does, so members'
    // clients refresh
    it('should announce the album when the upload completes through an album shared link', async () => {
      const albumId = factory.uuid();
      const userId = factory.uuid();
      mocks.album.getById.mockResolvedValue({ id: albumId, albumUsers: [{ user: { id: userId } }] } as any);

      await sut.onComplete({
        id: assetId,
        path,
        fileModifiedAt,
        ownerId: authStub.admin.user.id,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, albumId },
        size: 1024,
      });

      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: albumId,
        userIds: [userId],
        recipientIds: [userId],
      });
    });

    it('should not announce an album when the shared link has none', async () => {
      await sut.onComplete({
        id: assetId,
        path,
        fileModifiedAt,
        ownerId: authStub.admin.user.id,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, albumId: null },
        size: 1024,
      });

      expect(mocks.event.emit).not.toHaveBeenCalledWith('AlbumUpdate', expect.anything());
      expect(mocks.album.getById).not.toHaveBeenCalled();
    });

    // the legacy order: the file time is set before the metadata job can read it
    it('should create the asset, then set the file time, then queue the job, then announce it', async () => {
      const asset = { id: assetId } as any;
      mocks.assetUpload.complete.mockResolvedValue(asset);

      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      // no `file` in the event: the quota was charged in the completion transaction, not by the event listener
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetCreate', { asset });
      const order = [mocks.assetUpload.complete, mocks.storage.utimes, mocks.job.queue, mocks.event.emit].map(
        (mock) => mock.mock.invocationCallOrder[0],
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    // each effect after the commit has its own try, so one failure does not drop the others
    describe('effects after the commit', () => {
      const videoId = factory.uuid();
      const albumId = factory.uuid();
      const sharedLink = { id: factory.uuid(), albumId };
      const complete = () =>
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024, sharedLink });

      beforeEach(() => {
        mocks.assetUpload.complete.mockResolvedValue({
          id: assetId,
          livePhotoVideoId: videoId,
          livePhotoVideoHidden: true,
        } as any);
        mocks.assetUpload.get.mockResolvedValue(newUpload());
        mocks.album.getById.mockResolvedValue({ id: albumId, albumUsers: [] } as any);
      });

      it('should still queue the job and announce the asset when the file time cannot be set', async () => {
        mocks.storage.utimes.mockRejectedValue(new Error('ENOENT'));

        await expect(complete()).resolves.toBe(true);

        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.AssetExtractMetadata,
          data: { id: assetId, source: 'upload' },
        });
        expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', expect.anything());
        expect(mocks.event.emit).toHaveBeenCalledWith('AssetCreate', expect.anything());
        expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', {
          assetId: videoId,
          userId: authStub.user1.user.id,
        });
      });

      it('should still announce the asset when the album cannot be announced', async () => {
        mocks.album.getById.mockRejectedValue(new Error('database down'));

        await expect(complete()).resolves.toBe(true);

        expect(mocks.event.emit).toHaveBeenCalledWith('AssetCreate', expect.anything());
        expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', expect.anything());
      });

      it('should still announce the hidden video when the asset announcement fails', async () => {
        mocks.event.emit.mockImplementation(((name: string) =>
          name === 'AssetCreate' ? Promise.reject(new Error('listener failed')) : Promise.resolve()) as any);

        await expect(complete()).resolves.toBe(true);

        expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', {
          assetId: videoId,
          userId: authStub.user1.user.id,
        });
      });
    });

    // the hide of the live photo video is announced like asset.util onBeforeLink does
    it('should announce the live photo video that the completion hid', async () => {
      const videoId = factory.uuid();
      mocks.assetUpload.complete.mockResolvedValue({
        id: assetId,
        livePhotoVideoId: videoId,
        livePhotoVideoHidden: true,
      } as any);

      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.event.emit).toHaveBeenCalledWith('AssetCreate', {
        asset: { id: assetId, livePhotoVideoId: videoId },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', { assetId: videoId, userId: authStub.user1.user.id });
    });

    it('should not announce a live photo video that the completion did not hide', async () => {
      mocks.assetUpload.complete.mockResolvedValue({
        id: assetId,
        livePhotoVideoId: factory.uuid(),
        livePhotoVideoHidden: false,
      } as any);

      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetHide', expect.anything());
    });

    it('should determine asset type from filename extension', async () => {
      await sut.onComplete({
        id: assetId,
        path: `/upload/${assetId}/video.mp4`,
        fileModifiedAt,
        ownerId: authStub.user1.user.id,
        size: 1024,
      });

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Video,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
    });

    it('should update file modification time', async () => {
      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      const finalPath = `/data/upload/${authStub.user1.user.id}/${assetId.slice(0, 2)}/${assetId.slice(2, 4)}/${assetId}.jpg`;
      expect(mocks.storage.utimes).toHaveBeenCalledWith(finalPath, expect.any(Date), fileModifiedAt);
    });

    it('should handle utimes failure gracefully', async () => {
      mocks.storage.utimes.mockRejectedValue(new Error('Permission denied'));

      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
      ).resolves.toBe(true);

      // Should still complete asset and queue job
      expect(mocks.assetUpload.complete).toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalled();
    });

    it('should retry complete on transient failures', async () => {
      mocks.assetUpload.complete
        .mockRejectedValueOnce(new Error('Transient error'))
        .mockRejectedValueOnce(new Error('Transient error'))
        .mockResolvedValue(void 0);

      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.assetUpload.complete).toHaveBeenCalledTimes(3);
    });

    it('should remove the upload without a retry when an asset with the checksum exists', async () => {
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
      ).resolves.toBe(false);

      expect(mocks.assetUpload.complete).toHaveBeenCalledTimes(1);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
      expect(mocks.event.emit).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should add the existing asset to the shared link when the upload turns out to be a duplicate', async () => {
      const existingId = factory.uuid();
      const checksum = Buffer.from('checksum');
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.get.mockResolvedValue({ checksum } as any);
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(existingId);
      mocks.sharedLink.addAssets.mockResolvedValue([]);
      const { sharedLink, user } = authStub.adminSharedLink;

      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: user.id, sharedLink, size: 1024 }),
      ).resolves.toBe(false);

      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(user.id, checksum);
      expect(mocks.sharedLink.addAssets).toHaveBeenCalledWith(sharedLink.id, [existingId]);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, user.id);
      // the link runs after the cancel, so a failing link cannot leave the upload behind
      expect(mocks.assetUpload.remove.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.sharedLink.addAssets.mock.invocationCallOrder[0],
      );
    });

    it('should add the existing asset to the shared album when the upload turns out to be a duplicate', async () => {
      const existingId = factory.uuid();
      const albumId = factory.uuid();
      const userId = factory.uuid();
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.get.mockResolvedValue({ checksum: Buffer.from('checksum') } as any);
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(existingId);
      mocks.album.getById.mockResolvedValue({ id: albumId, albumUsers: [{ user: { id: userId } }] } as any);
      const sharedLink = { ...authStub.adminSharedLink.sharedLink, albumId };

      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.admin.user.id, sharedLink, size: 1024 }),
      ).resolves.toBe(false);

      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(albumId, [existingId]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: albumId,
        userIds: [userId],
        recipientIds: [userId],
      });
    });

    it('should retry job queueing on transient failures', async () => {
      mocks.job.queue.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.job.queue).toHaveBeenCalledTimes(2);
    });
  });

  describe('onCancel', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;

    it('should delete file and remove the upload record', async () => {
      await sut.onCancel(assetId, path, authStub.user1.user.id);

      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should retry unlink on transient failures', async () => {
      mocks.storage.unlink.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onCancel(assetId, path, authStub.user1.user.id);

      expect(mocks.storage.unlink).toHaveBeenCalledTimes(2);
    });

    it('should retry remove on transient failures', async () => {
      mocks.assetUpload.remove.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onCancel(assetId, path, authStub.user1.user.id);

      expect(mocks.assetUpload.remove).toHaveBeenCalledTimes(2);
    });
  });

  describe('removeStaleUploads', () => {
    it('should queue cleanup jobs for stale uploads', async () => {
      const staleUploads = [
        { id: factory.uuid(), ownerId: factory.uuid() },
        { id: factory.uuid(), ownerId: factory.uuid() },
        { id: factory.uuid(), ownerId: factory.uuid() },
      ];

      mocks.assetUpload.streamStale.mockReturnValue(
        // eslint-disable-next-line @typescript-eslint/require-await
        (async function* () {
          for (const upload of staleUploads) {
            yield upload;
          }
        })(),
      );

      await sut.removeStaleUploads();

      expect(mocks.assetUpload.streamStale).toHaveBeenCalledWith(expect.any(Number));

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetCleanup, data: staleUploads[0] },
        { name: JobName.PartialAssetCleanup, data: staleUploads[1] },
        { name: JobName.PartialAssetCleanup, data: staleUploads[2] },
      ]);
    });

    it('should batch cleanup jobs', async () => {
      const uploads = Array.from({ length: 1500 }, () => ({ id: factory.uuid(), ownerId: factory.uuid() }));

      mocks.assetUpload.streamStale.mockReturnValue(
        // eslint-disable-next-line @typescript-eslint/require-await
        (async function* () {
          for (const upload of uploads) {
            yield upload;
          }
        })(),
      );

      await sut.removeStaleUploads();

      // Should be called twice: once for 1000, once for 500
      expect(mocks.job.queueAll).toHaveBeenCalledTimes(2);
    });

    it('should handle empty stream', async () => {
      mocks.assetUpload.streamStale.mockReturnValue((async function* () {})());

      await sut.removeStaleUploads();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });
  });

  describe('removeStaleUpload', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;

    it('should skip if upload not found', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue(void 0);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.stat).not.toHaveBeenCalled();
    });

    it('should complete upload if file matches expected state', async () => {
      const checksum = Buffer.from('checksum');
      const fileModifiedAt = new Date();

      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum,
        fileModifiedAt,
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      // a different Buffer instance with the same bytes, like the real hash result: the comparison must go by
      // content, not by identity, or a matching file is never completed.
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.assetUpload.getForCleanupJob).toHaveBeenCalledWith(
        assetId,
        authStub.user1.user.id,
        expect.any(Number),
      );
      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    // a completion the client cannot repair is cancelled here, not retried every night
    it('should cancel the upload when the completion rejects a live photo', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });
      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: factory.uuid() });
      mocks.asset.getById.mockResolvedValue(void 0);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should remove a matching upload when an asset with the checksum exists', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });
      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.assetUpload.complete.mockRejectedValue(newChecksumError(ASSET_CHECKSUM_CONSTRAINT));

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledTimes(1);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    // once the asset exists, its file must stay, whatever fails afterwards: a queue failure is logged and the
    // completion still succeeds, because the asset row is already committed; rejecting here would make the caller
    // treat a stored asset as a failed upload.
    it('should keep the file when the asset was created but the metadata job could not be queued', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });
      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.job.queue.mockRejectedValue(new Error('queue is down'));

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should cancel upload if file size does not match', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 512 } as any);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should cancel upload if checksum does not match', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('expected-checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('actual-checksum'));

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should cancel upload if file does not exist', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      const error = new Error('File not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should skip, not cancel, when stat fails with a transient error', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should skip, not cancel, when hashing fails with a transient error', async () => {
      mocks.assetUpload.getForCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      const error = new Error('Input/output error') as NodeJS.ErrnoException;
      error.code = 'EIO';
      mocks.crypto.hashFile.mockRejectedValue(error);

      const result = await sut.removeStaleUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });
  });

  // finaliseUpload finishes a whole file left over by a crash during the final re-hash. Unlike removeStaleUpload it
  // has no staleness filter and never deletes a file that is not whole (a torn tail is found by the checksum at
  // completion); a not-whole file is skipped, left for the client to finish.
  // The jobs complete a guest's upload only through a link that can still take it.
  describe('guest uploads completed by a job', () => {
    const assetId = factory.uuid();
    const ownerId = authStub.user1.user.id;
    const linkId = factory.uuid();
    const albumId = factory.uuid();
    const run = {
      cleanup: () => sut.removeStaleUpload({ id: assetId, ownerId }),
      finalise: () => sut.finaliseUpload({ id: assetId, ownerId }),
    };

    beforeEach(() => {
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.assetUpload.getForCleanupJob.mockResolvedValue(newUpload());
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
    });

    it.each(['cleanup', 'finalise'] as const)(
      'should cancel a whole guest upload in %s when its link is gone',
      async (job) => {
        mocks.assetUpload.getLink.mockResolvedValue({
          sharedLinkId: null,
          startedByLink: true,
          albumId: null,
          linkUsable: false,
        });

        await expect(run[job]()).resolves.toBe(JobStatus.Success);

        expect(mocks.assetUpload.getLink).toHaveBeenCalledWith(assetId, ownerId);
        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, ownerId);
      },
    );

    it.each(['cleanup', 'finalise'] as const)(
      'should cancel a whole guest upload in %s when its link can no longer take uploads',
      async (job) => {
        mocks.assetUpload.getLink.mockResolvedValue({
          sharedLinkId: linkId,
          startedByLink: true,
          albumId,
          linkUsable: false,
        });

        await expect(run[job]()).resolves.toBe(JobStatus.Success);

        expect(mocks.assetUpload.complete).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, ownerId);
      },
    );

    it.each(['cleanup', 'finalise'] as const)(
      'should complete a whole guest upload in %s through its usable link',
      async (job) => {
        mocks.assetUpload.getLink.mockResolvedValue({
          sharedLinkId: linkId,
          startedByLink: true,
          albumId,
          linkUsable: true,
        });

        await expect(run[job]()).resolves.toBe(JobStatus.Success);

        expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
          assetId,
          AssetType.Image,
          ownerId,
          {
            id: linkId,
            albumId,
          },
          expect.any(String),
        );
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      },
    );

    it.each(['cleanup', 'finalise'] as const)('should complete an owner upload in %s without a link', async (job) => {
      mocks.assetUpload.getLink.mockResolvedValue({
        sharedLinkId: null,
        startedByLink: false,
        albumId: null,
        linkUsable: false,
      });

      await expect(run[job]()).resolves.toBe(JobStatus.Success);

      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        ownerId,
        undefined,
        expect.any(String),
      );
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });
  });

  describe('finaliseUpload', () => {
    const assetId = factory.uuid();

    it('should skip if upload not found', async () => {
      mocks.assetUpload.get.mockResolvedValue(void 0);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.stat).not.toHaveBeenCalled();
    });

    it('should complete upload if the file is whole', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.assetUpload.get).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
      expect(mocks.assetUpload.complete).toHaveBeenCalledWith(
        assetId,
        AssetType.Image,
        authStub.user1.user.id,
        undefined,
        expect.any(String),
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    // the job that finishes a whole file completes it by the same path, metadata included
    it('should apply the metadata items when a job completes the upload', async () => {
      const metadata = [{ key: 'mobile-app', value: { iCloudId: 'icloud-1' } }];
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), metadata });
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.asset.upsertMetadata).toHaveBeenCalledWith(assetId, metadata);
    });

    // same rule as removeStaleUpload
    it('should cancel the upload when the completion rejects a live photo', async () => {
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: factory.uuid() });
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));
      mocks.asset.getById.mockResolvedValue(void 0);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(uploadPath);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should skip, not cancel, when the file size does not match', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should skip, not cancel, when the checksum does not match', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('different'));

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should cancel upload if the file does not exist', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      const error = new Error('File not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.assetUpload.remove).toHaveBeenCalledWith(assetId, authStub.user1.user.id);
    });

    it('should skip when stat fails with a transient error', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });

    it('should skip when hashing fails with a transient error', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      const error = new Error('Input/output error') as NodeJS.ErrnoException;
      error.code = 'EIO';
      mocks.crypto.hashFile.mockRejectedValue(error);

      const result = await sut.finaliseUpload({ id: assetId, ownerId: authStub.user1.user.id });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
    });
  });

  // Lifecycle counters are process-local. Operators can read current partial bytes from rufh.asset_upload.
  describe('upload telemetry', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;
    const fileModifiedAt = new Date('2025-01-01T12:00:00Z');

    it('should not export a process-local partial-bytes gauge when an upload starts', async () => {
      mocks.crypto.randomUUID.mockReturnValue(assetId);

      await sut.onStart(authStub.user1, {
        assetData: { filename: 'test.jpg' },
        checksum: Buffer.from('checksum'),
        uploadLength: 2048,
      } as any);

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should not export a process-local partial-bytes gauge when an upload completes', async () => {
      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should not export a process-local partial-bytes gauge when an upload is cancelled', async () => {
      mocks.assetUpload.get.mockResolvedValue(newUpload()); // size 100

      await sut.onCancel(assetId, path, authStub.user1.user.id);

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should count a resume when a PATCH writes data', async () => {
      const res = createRes();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any).mockResolvedValueOnce({ size: 4 } as any);

      await sut.resumeUpload(authStub.user1, newRequest('data'), res, assetId, {
        uploadOffset: 0,
        contentLength: 4,
        uploadComplete: false,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.resumes', 1);
    });

    it('should count a checksum mismatch', async () => {
      const res = createRes();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('something else'));

      await sut.resumeUpload(authStub.user1, newRequest(), res, assetId, {
        uploadOffset: 100,
        contentLength: 0,
        uploadComplete: true,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.checksum_failures', 1);
    });
  });

  // Outcome metrics for the resumable-upload path: starts, completions, refusals and the bytes that actually reached
  // the disk, so an operator can see the health of the path, not only its traffic.
  describe('upload outcome metrics', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;
    const fileModifiedAt = new Date('2025-01-01T12:00:00Z');

    it('should count a new upload as started', async () => {
      mocks.crypto.randomUUID.mockReturnValue(assetId);

      await sut.onStart(authStub.user1, outcomeStartDto() as any);

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.started', 1);
    });

    it('should not count a duplicate start as started', async () => {
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(factory.uuid());

      const result = await sut.onStart(authStub.user1, outcomeStartDto() as any);

      expect(result).toMatchObject({ isDuplicate: true, isComplete: true });
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.started', 1);
    });

    it('should not count an unfinished duplicate start as started', async () => {
      mocks.assetUpload.create.mockRejectedValue(newChecksumError(ASSET_UPLOAD_CHECKSUM_CONSTRAINT));
      mocks.assetUpload.getByChecksum.mockResolvedValue({ id: factory.uuid(), path, updatedAt: new Date() });

      const result = await sut.onStart(authStub.user1, outcomeStartDto() as any);

      expect(result).toMatchObject({ isDuplicate: true, isComplete: false });
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.started', 1);
    });

    it('should count a completion', async () => {
      await sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 });

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.completed', 1);
    });

    it('should not count an already-completed upload', async () => {
      mocks.assetUpload.complete.mockResolvedValue(undefined);

      const result = await sut.onComplete({
        id: assetId,
        path,
        fileModifiedAt,
        ownerId: authStub.user1.user.id,
        size: 1024,
      });

      expect(result).toBe(false);
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.completed', 1);
    });

    it('should count a quota refusal', async () => {
      mocks.assetUpload.create.mockResolvedValue('quota-exceeded');

      await sut.startUpload(authStub.user1, newRequest(), createRes(), outcomeStartDto() as any);

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('quota');
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.started', 1);
      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalled();
    });

    it('should count a too-many-unfinished refusal', async () => {
      mocks.assetUpload.create.mockResolvedValue('too-many-unfinished-uploads');

      await sut.startUpload(authStub.user1, newRequest(), createRes(), outcomeStartDto() as any);

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('too-many-unfinished');
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.started', 1);
      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalled();
    });

    it('should count a checksum mismatch refusal, keeping its own counter', async () => {
      const res = createRes();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('something else'));

      await sut.resumeUpload(authStub.user1, newRequest(), res, assetId, {
        uploadOffset: 100,
        contentLength: 0,
        uploadComplete: true,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('checksum-mismatch');
      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.checksum_failures', 1);
    });

    it('should count an oversized part refusal', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { maxAppendSize: 2 } } } as any);

      await sut.startUpload(authStub.user1, newRequest('data'), createRes(), outcomeStartDto() as any);

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('too-large');
    });

    it('should count a declared length above the max size refusal', async () => {
      await sut.startUpload(
        authStub.user1,
        newRequest(),
        createRes(),
        outcomeStartDto({ uploadLength: UPLOAD_MAX_SIZE + 1, contentLength: 0 }) as any,
      );

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('too-large');
    });

    it('should count an unsupported file type refusal', async () => {
      await expect(
        sut.onStart(authStub.user1, outcomeStartDto({ assetData: { filename: 'document.xyz' } }) as any),
      ).rejects.toThrow('unsupported file type');

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('unsupported-type');
    });

    it('should count the bytes a resumed PATCH actually wrote, not the declared length', async () => {
      const res = createRes();
      mocks.assetUpload.withUuidLock.mockImplementation((_id, callback) => callback());
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValueOnce({ size: 0 } as any);

      // the client declares 10 bytes but its request body carries 4; the counter must follow the disk
      await expect(
        sut.resumeUpload(authStub.user1, newRequest('data'), res, assetId, {
          uploadOffset: 0,
          contentLength: 10,
          uploadComplete: false,
          uploadLength: undefined,
          version: 8,
        } as any),
      ).rejects.toThrow('Request closed before all data received');

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.bytes_received', 4);
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalledWith('immich.uploads.bytes_received', 10);
    });

    it('should count the bytes of a complete creation POST', async () => {
      mocks.crypto.randomUUID.mockReturnValue(assetId);
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());

      await sut.startUpload(
        authStub.user1,
        newRequest('data'),
        createRes(),
        outcomeStartDto({
          uploadComplete: true,
          uploadLength: 4,
          contentLength: 4,
          checksum: createHash('sha1').update('data').digest(),
        }) as any,
      );

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.bytes_received', 4);
    });

    it('should count the bytes of a creation POST that carries the first part', async () => {
      mocks.crypto.randomUUID.mockReturnValue(assetId);
      mocks.uploadStorage.createOrAppendWriteStream.mockImplementation(() => newWriteStream());
      mocks.storage.stat.mockResolvedValue({ size: 4 } as any);

      await sut.startUpload(
        authStub.user1,
        newRequest('data'),
        createRes(),
        outcomeStartDto({ uploadComplete: false, uploadLength: 10, contentLength: 4 }) as any,
      );

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.bytes_received', 4);
    });

    // the 400 refusals that have no reason of their own are counted as `other`, so the four counters describe every
    // refusal
    it('should count an inconsistent length refusal', async () => {
      const res = createRes();
      mocks.crypto.randomUUID.mockReturnValue(assetId);

      await sut.startUpload(
        authStub.user1,
        newRequest(),
        res,
        outcomeStartDto({ uploadComplete: true, uploadLength: 10, contentLength: 4 }) as any,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('other');
      expect(mocks.assetUpload.create).not.toHaveBeenCalled();
    });

    it('should count a part that would exceed the declared length', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);

      await sut.resumeUpload(authStub.user1, newRequest(), res, assetId, {
        uploadOffset: 90,
        contentLength: 20,
        uploadComplete: false,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('other');
      expect(mocks.uploadStorage.createOrAppendWriteStream).not.toHaveBeenCalled();
    });

    it('should count an already-completed refusal with its own reason', async () => {
      const res = createRes();
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(factory.uuid());

      await sut.startUpload(authStub.user1, newRequest(), res, outcomeStartDto() as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('already-completed');
      expect(mocks.uploadTelemetry.countFailure).not.toHaveBeenCalledWith('other');
    });

    it('should count a truncate target outside the file', async () => {
      const res = createRes();
      mocks.assetUpload.get.mockResolvedValue(newUpload());
      mocks.storage.stat.mockResolvedValue({ size: 100 } as any);

      await sut.truncateUpload(authStub.user1, res, assetId, { target: -1, expected: 100 } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('other');
    });

    it.each([
      { name: 'a missing motion video', motion: undefined, message: 'Live photo video not found' },
      {
        name: 'a motion video of another user',
        motion: { ownerId: authStub.admin.user.id, type: AssetType.Video },
        message: /Not found or no asset\.update permission/,
      },
      {
        name: 'a motion asset that is not a video',
        motion: { ownerId: authStub.user1.user.id, type: AssetType.Image },
        message: 'Live photo video must be a video',
      },
    ])('should count a live photo rejection for $name', async ({ motion, message }) => {
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: factory.uuid() });
      mocks.asset.getById.mockResolvedValue(motion as any);

      await expect(
        sut.onComplete({ id: assetId, path, fileModifiedAt, ownerId: authStub.user1.user.id, size: 1024 }),
      ).rejects.toThrow(message);

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('other');
    });

    it('should count a guest completion whose link no longer reaches the motion video', async () => {
      const videoId = factory.uuid();
      mocks.assetUpload.get.mockResolvedValue({ ...newUpload(), livePhotoVideoId: videoId });
      mocks.asset.getById.mockResolvedValue({
        id: videoId,
        ownerId: authStub.user1.user.id,
        type: AssetType.Video,
      } as any);
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set());
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([videoId]));

      await expect(
        sut.onComplete({
          id: assetId,
          path,
          fileModifiedAt,
          ownerId: authStub.user1.user.id,
          size: 1024,
          sharedLink: { id: factory.uuid(), albumId: null },
        }),
      ).rejects.toThrow('Not found or no asset.update permission');

      expect(mocks.uploadTelemetry.countFailure).toHaveBeenCalledWith('other');
    });
  });
});
