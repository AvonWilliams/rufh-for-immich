import { BadRequestException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { AssetMetadataKey, AssetStatus, AssetType, AssetVisibility, JobName, JobStatus } from 'src/enum.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { ASSET_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { factory } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const createRes = () => {
  const res: any = {};
  for (const method of ['status', 'send', 'setHeader', 'contentType']) {
    res[method] = vitest.fn().mockReturnValue(res);
  }
  return res;
};

describe(AssetUploadService.name, () => {
  let sut: AssetUploadService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AssetUploadService));
    mocks.asset.setComplete.mockResolvedValue({ id: factory.uuid() } as any);
  });

  // RUFH-FIX [step 8]: the upload service must reject shared links that do not allow uploads, like asset-media does
  describe('shared link access', () => {
    const noUploadLink = Object.freeze({
      ...authStub.adminSharedLink,
      sharedLink: { ...authStub.adminSharedLink.sharedLink, allowUpload: false },
    });
    const req = {} as any;
    const res = {} as any;

    it('should not start an upload for a shared link without upload access', async () => {
      await expect(sut.startUpload(noUploadLink, req, res, {} as any)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.asset.createWithMetadata).not.toHaveBeenCalled();
    });

    it('should not resume an upload for a shared link without upload access', () => {
      // resumeUpload is not an async function, so the check throws synchronously
      expect(() => sut.resumeUpload(noUploadLink, req, res, factory.uuid(), {} as any)).toThrow(UnauthorizedException);
      expect(mocks.database.withUuidLock).not.toHaveBeenCalled();
    });

    it('should not cancel an upload for a shared link without upload access', () => {
      // cancelUpload is not an async function, so the check throws synchronously
      expect(() => sut.cancelUpload(noUploadLink, factory.uuid(), res)).toThrow(UnauthorizedException);
      expect(mocks.database.withUuidLock).not.toHaveBeenCalled();
    });

    it('should not return the upload status for a shared link without upload access', async () => {
      await expect(sut.getUploadStatus(noUploadLink, res, factory.uuid(), {} as any)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(mocks.database.withUuidLock).not.toHaveBeenCalled();
    });
  });

  // RUFH-FIX [step 10]: the declared upload length must bound what a client can write
  describe('declared length', () => {
    const req = { on: vitest.fn() } as any;

    beforeEach(() => {
      mocks.database.withUuidLock.mockImplementation((_id, callback) => callback());
    });

    it('should reject a patch that goes past the stored size when the client does not send an upload length', async () => {
      const res = createRes();
      mocks.asset.getCompletionMetadata.mockResolvedValue({
        path: '/data/upload/user-id/ab/cd/asset.jpg',
        status: AssetStatus.Partial,
        fileModifiedAt: new Date(),
        createdAt: new Date(),
        checksum: Buffer.from('checksum'),
        size: 100,
      });
      mocks.storage.stat.mockResolvedValue({ size: 90 } as any);

      await sut.resumeUpload(authStub.user1, req, res, factory.uuid(), {
        uploadOffset: 90,
        contentLength: 20,
        uploadComplete: false,
        uploadLength: undefined,
        version: 8,
      } as any);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mocks.storage.createOrAppendWriteStream).not.toHaveBeenCalled();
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
      expect(mocks.storage.createOrAppendWriteStream).not.toHaveBeenCalled();
      // RUFH-FIX [step 11]: a rejected start must not leave a partial asset behind
      expect(mocks.asset.createWithMetadata).not.toHaveBeenCalled();
    });

    // RUFH-FIX [step 11]
    it('should not create an asset record when a complete start has a content length that differs from the upload length', async () => {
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
      expect(mocks.asset.createWithMetadata).not.toHaveBeenCalled();
    });
  });

  // RUFH-FIX [step 13]: a request that closed while it waited for the lock must not hold the lock forever
  describe('request closed while waiting for the lock', () => {
    it('should fail the upload and close the file instead of waiting forever', async () => {
      const req = new PassThrough();
      const writeStream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
      mocks.database.withUuidLock.mockImplementation(async (_id, callback) => {
        // the client goes away (or a newer request aborts this one) while this request is queued on the lock
        req.destroy();
        await once(req, 'close');
        return callback();
      });
      mocks.asset.getCompletionMetadata.mockResolvedValue({
        path: '/data/upload/user-id/ab/cd/asset.jpg',
        status: AssetStatus.Partial,
        fileModifiedAt: new Date(),
        createdAt: new Date(),
        checksum: Buffer.from('checksum'),
        size: 100,
      });
      mocks.storage.stat.mockResolvedValue({ size: 0 } as any);
      mocks.storage.createOrAppendWriteStream.mockReturnValue(writeStream);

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

  describe('onStart', () => {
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

    it('should create a new asset and return upload metadata', async () => {
      const assetId = factory.uuid();
      mocks.crypto.randomUUID.mockReturnValue(assetId);

      const result = await sut.onStart(authStub.user1, mockDto);

      expect(result).toEqual({
        id: assetId,
        path: expect.stringContaining(assetId),
        status: AssetStatus.Partial,
        isDuplicate: false,
      });

      expect(mocks.asset.createWithMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          id: assetId,
          ownerId: authStub.user1.user.id,
          checksum: mockDto.checksum,
          fileCreatedAt: mockDto.assetData.fileCreatedAt,
          fileModifiedAt: mockDto.assetData.fileModifiedAt,
          type: AssetType.Image,
          isFavorite: false,
          status: AssetStatus.Partial,
          visibility: AssetVisibility.Hidden,
          originalFileName: 'test.jpg',
        }),
        1024,
        undefined,
      );
    });

    it('should determine asset type from filename extension', async () => {
      const videoDto = { ...mockDto, assetData: { ...mockDto.assetData, filename: 'video.mp4' } };
      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.onStart(authStub.user1, videoDto);

      expect(mocks.asset.createWithMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          type: AssetType.Video,
        }),
        expect.anything(),
        undefined,
      );
    });

    it('should throw BadRequestException for unsupported file types', async () => {
      const unsupportedDto = { ...mockDto, assetData: { ...mockDto.assetData, filename: 'document.xyz' } };

      await expect(sut.onStart(authStub.user1, unsupportedDto)).rejects.toThrow(BadRequestException);
      await expect(sut.onStart(authStub.user1, unsupportedDto)).rejects.toThrow('unsupported file type');
    });

    it('should validate quota before creating asset', async () => {
      const authWithQuota = {
        ...authStub.user1,
        user: {
          ...authStub.user1.user,
          quotaSizeInBytes: 2000,
          quotaUsageInBytes: 1500,
        },
      };

      await expect(sut.onStart(authWithQuota, mockDto)).rejects.toThrow(BadRequestException);
      await expect(sut.onStart(authWithQuota, mockDto)).rejects.toThrow('Quota has been exceeded');
    });

    it('should allow upload when quota is null (unlimited)', async () => {
      const authWithUnlimitedQuota = {
        ...authStub.user1,
        user: {
          ...authStub.user1.user,
          quotaSizeInBytes: null,
          quotaUsageInBytes: 1000,
        },
      };

      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await expect(sut.onStart(authWithUnlimitedQuota, mockDto)).resolves.toBeDefined();
    });

    it('should allow upload when within quota', async () => {
      const authWithQuota = {
        ...authStub.user1,
        user: {
          ...authStub.user1.user,
          quotaSizeInBytes: 5000,
          quotaUsageInBytes: 1000,
        },
      };

      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      const result = await sut.onStart(authWithQuota, mockDto);

      expect(result.isDuplicate).toBe(false);
    });

    it('should handle duplicate detection via checksum constraint', async () => {
      const existingAssetId = factory.uuid();
      const checksumError = new Error('duplicate key value violates unique constraint');
      (checksumError as any).constraint_name = ASSET_CHECKSUM_CONSTRAINT;

      mocks.asset.createWithMetadata.mockRejectedValue(checksumError);
      // RUFH-FIX [step 9]: the duplicate must be written to the file the asset row points to (its originalPath)
      const existingPath = `/data/upload/${authStub.user1.user.id}/ab/cd/${existingAssetId}.jpg`;
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue({
        id: existingAssetId,
        status: AssetStatus.Partial,
        createdAt: new Date(),
        originalPath: existingPath,
      });

      const result = await sut.onStart(authStub.user1, mockDto);

      expect(result).toEqual({
        id: existingAssetId,
        path: existingPath,
        status: AssetStatus.Partial,
        isDuplicate: true,
      });

      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.user1.user.id, mockDto.checksum);
    });

    it('should throw InternalServerErrorException if duplicate lookup fails', async () => {
      const checksumError = new Error('duplicate key value violates unique constraint');
      (checksumError as any).constraint_name = ASSET_CHECKSUM_CONSTRAINT;

      mocks.asset.createWithMetadata.mockRejectedValue(checksumError);
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(undefined);

      await expect(sut.onStart(authStub.user1, mockDto)).rejects.toThrow(InternalServerErrorException);
    });

    it('should throw InternalServerErrorException for non-checksum errors', async () => {
      const genericError = new Error('database connection failed');
      mocks.asset.createWithMetadata.mockRejectedValue(genericError);

      await expect(sut.onStart(authStub.user1, mockDto)).rejects.toThrow(InternalServerErrorException);
    });

    it('should include iCloud metadata when provided', async () => {
      const dtoWithICloud = {
        ...mockDto,
        assetData: {
          ...mockDto.assetData,
          iCloudId: 'icloud-123',
        },
      };

      mocks.crypto.randomUUID.mockReturnValue(factory.uuid());

      await sut.onStart(authStub.user1, dtoWithICloud);

      expect(mocks.asset.createWithMetadata).toHaveBeenCalledWith(expect.anything(), expect.anything(), [
        { key: AssetMetadataKey.MobileApp, value: { iCloudId: 'icloud-123' } },
      ]);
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

      expect(mocks.asset.createWithMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          isFavorite: true,
        }),
        expect.anything(),
        undefined,
      );
    });
  });

  describe('onComplete', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;
    const fileModifiedAt = new Date('2025-01-01T12:00:00Z');

    it('should mark asset as complete and queue metadata extraction job', async () => {
      await sut.onComplete({ id: assetId, path, fileModifiedAt });

      expect(mocks.asset.setComplete).toHaveBeenCalledWith(assetId, undefined);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: assetId, source: 'upload' },
      });
    });

    it('should update file modification time', async () => {
      await sut.onComplete({ id: assetId, path, fileModifiedAt });

      expect(mocks.storage.utimes).toHaveBeenCalledWith(path, expect.any(Date), fileModifiedAt);
    });

    it('should handle utimes failure gracefully', async () => {
      mocks.storage.utimes.mockRejectedValue(new Error('Permission denied'));

      await expect(sut.onComplete({ id: assetId, path, fileModifiedAt })).resolves.toBeUndefined();

      // Should still complete asset and queue job
      expect(mocks.asset.setComplete).toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalled();
    });

    it('should retry setComplete on transient failures', async () => {
      mocks.asset.setComplete
        .mockRejectedValueOnce(new Error('Transient error'))
        .mockRejectedValueOnce(new Error('Transient error'))
        .mockResolvedValue(void 0);

      await sut.onComplete({ id: assetId, path, fileModifiedAt });

      expect(mocks.asset.setComplete).toHaveBeenCalledTimes(3);
    });

    it('should retry job queueing on transient failures', async () => {
      mocks.job.queue.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onComplete({ id: assetId, path, fileModifiedAt });

      expect(mocks.job.queue).toHaveBeenCalledTimes(2);
    });
  });

  describe('onCancel', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;

    it('should delete file and remove asset record', async () => {
      await sut.onCancel(assetId, path);

      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledWith(assetId);
    });

    it('should retry unlink on transient failures', async () => {
      mocks.storage.unlink.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onCancel(assetId, path);

      expect(mocks.storage.unlink).toHaveBeenCalledTimes(2);
    });

    it('should retry removeAndDecrementQuota on transient failures', async () => {
      mocks.asset.removeAndDecrementQuota.mockRejectedValueOnce(new Error('Transient error')).mockResolvedValue();

      await sut.onCancel(assetId, path);

      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledTimes(2);
    });
  });

  describe('removeStaleUploads', () => {
    it('should queue cleanup jobs for stale partial assets', async () => {
      const staleAssets = [{ id: factory.uuid() }, { id: factory.uuid() }, { id: factory.uuid() }];

      mocks.assetJob.streamForPartialAssetCleanupJob.mockReturnValue(
        // eslint-disable-next-line @typescript-eslint/require-await
        (async function* () {
          for (const asset of staleAssets) {
            yield asset;
          }
        })(),
      );

      await sut.removeStaleUploads();

      expect(mocks.assetJob.streamForPartialAssetCleanupJob).toHaveBeenCalledWith(expect.any(Date));

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetCleanup, data: staleAssets[0] },
        { name: JobName.PartialAssetCleanup, data: staleAssets[1] },
        { name: JobName.PartialAssetCleanup, data: staleAssets[2] },
      ]);
    });

    it('should batch cleanup jobs', async () => {
      const assets = Array.from({ length: 1500 }, () => ({ id: factory.uuid() }));

      mocks.assetJob.streamForPartialAssetCleanupJob.mockReturnValue(
        // eslint-disable-next-line @typescript-eslint/require-await
        (async function* () {
          for (const asset of assets) {
            yield asset;
          }
        })(),
      );

      await sut.removeStaleUploads();

      // Should be called twice: once for 1000, once for 500
      expect(mocks.job.queueAll).toHaveBeenCalledTimes(2);
    });

    it('should handle empty stream', async () => {
      mocks.assetJob.streamForPartialAssetCleanupJob.mockReturnValue((async function* () {})());

      await sut.removeStaleUploads();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });
  });

  describe('removeStaleUpload', () => {
    const assetId = factory.uuid();
    const path = `/upload/${assetId}/file.jpg`;

    it('should skip if asset not found', async () => {
      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue(undefined);

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Skipped);
      expect(mocks.storage.stat).not.toHaveBeenCalled();
    });

    it('should complete asset if file matches expected state', async () => {
      const checksum = Buffer.from('checksum');
      const fileModifiedAt = new Date();

      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue({
        path,
        checksum,
        fileModifiedAt,
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      // RUFH-FIX [step 12]: a different Buffer instance with the same bytes, like the real hash result. The check used
      // `===`, which only passes for the very same instance, so a matching file was never completed.
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('checksum'));

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.asset.setComplete).toHaveBeenCalledWith(assetId, undefined);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('should cancel asset if file size does not match', async () => {
      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 512 } as any);

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledWith(assetId);
    });

    it('should cancel asset if checksum does not match', async () => {
      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('expected-checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      mocks.storage.stat.mockResolvedValue({ size: 1024 } as any);
      mocks.crypto.hashFile.mockResolvedValue(Buffer.from('actual-checksum'));

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(path);
      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledWith(assetId);
    });

    it('should cancel asset if file does not exist', async () => {
      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      const error = new Error('File not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledWith(assetId);
    });

    it('should cancel asset if stat fails with permission error', async () => {
      mocks.assetJob.getForPartialAssetCleanupJob.mockResolvedValue({
        path,
        checksum: Buffer.from('checksum'),
        fileModifiedAt: new Date(),
        size: 1024,
      });

      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      mocks.storage.stat.mockRejectedValue(error);

      const result = await sut.removeStaleUpload({ id: assetId });

      expect(result).toBe(JobStatus.Success);
      expect(mocks.asset.removeAndDecrementQuota).toHaveBeenCalledWith(assetId);
    });
  });
});
