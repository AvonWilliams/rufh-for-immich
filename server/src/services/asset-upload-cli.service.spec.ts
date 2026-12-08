import { describe, it } from 'vitest';
import { AssetUploadCliService } from 'src/services/asset-upload-cli.service.js';
import { UploadServiceMocks, newAssetUploadCliTestService } from 'test/asset-upload.utils.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';

describe(AssetUploadCliService.name, () => {
  let sut: AssetUploadCliService;
  let mocks: UploadServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newAssetUploadCliTestService());
  });

  // The `immich-admin rufh-doctor` and `rufh-purge` commands.
  describe('rufh', () => {
    const inUploads = '/media/upload/u1/ab/cd/upload-1.jpg';
    const state = (overrides = {}) => ({
      legacyRecords: 0,
      legacyTable: false,
      forkSchema: true,
      forkTable: true,
      migrations: ['0001-CreateAssetUpload'],
      otherObjects: [] as string[],
      uploads: [
        { id: 'upload-1', ownerId: 'u1', path: inUploads, size: 10, createdAt: new Date('2026-11-20') },
        { id: 'upload-2', ownerId: 'u1', path: '/etc/passwd', size: 20, createdAt: new Date('2026-11-21') },
      ],
      ...overrides,
    });

    beforeEach(() => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ storage: { ...mockEnvData({}).storage, mediaLocation: '/media' } }),
      );
    });

    it('should count the unfinished files that are on disk', async () => {
      mocks.assetUpload.getRufhState.mockResolvedValue(state());
      mocks.storage.checkFileExists.mockImplementation((path: string) => Promise.resolve(path === inUploads));

      await expect(sut.rufhReport()).resolves.toEqual(expect.objectContaining({ presentFiles: 1, legacyRecords: 0 }));
    });

    it('should refuse to purge the old layout', async () => {
      mocks.assetUpload.getRufhState.mockResolvedValue(
        state({ legacyRecords: 4, legacyTable: true, forkSchema: false }),
      );

      await expect(sut.rufhPurge()).rejects.toThrow(/old layout/);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.dropRufhSchema).not.toHaveBeenCalled();
    });

    // A database user named `rufh` can have had Immich create its own tables in the fork's schema.
    it('should refuse to purge, and name them, when the rufh schema holds more than the fork', async () => {
      mocks.assetUpload.getRufhState.mockResolvedValue(state({ otherObjects: ['table rufh.passkey'] }));

      await expect(sut.rufhPurge()).rejects.toThrow(/table rufh\.passkey/);
      expect(mocks.assetUpload.withUuidLock).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.dropRufhSchema).not.toHaveBeenCalled();
    });

    describe('purge', () => {
      const uploads = state().uploads;
      let rows: typeof uploads;

      beforeEach(() => {
        rows = [...uploads];
        mocks.assetUpload.getRufhState.mockImplementation(() => Promise.resolve(state({ uploads: [...rows] })));
        mocks.assetUpload.withUuidLock.mockImplementation((_, callback) => callback());
        mocks.assetUpload.get.mockImplementation((id) => Promise.resolve(rows.find((row) => row.id === id) as any));
        mocks.assetUpload.remove.mockImplementation((id) => {
          rows = rows.filter((row) => row.id !== id);
          return Promise.resolve();
        });
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.storage.removeEmptyDirs.mockResolvedValue();
        mocks.assetUpload.isAssetFile.mockResolvedValue(false);
        mocks.assetUpload.dropRufhSchema.mockResolvedValue(true);
      });

      it('should delete only files inside the upload folder, then drop the schema', async () => {
        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 2, filesRemoved: 1, skipped: ['/etc/passwd'] });
        expect(mocks.storage.unlink).toHaveBeenCalledTimes(1);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(inUploads);
        expect(mocks.assetUpload.dropRufhSchema).toHaveBeenCalledWith(['upload-2']);
      });

      // A photo that an older build completed after a rollback can have its original in the partials folder, so the
      // folder is never deleted whole: only the listed files, then the folders left empty.
      it('should delete the file of an upload in the partials folder, then only the empty folders', async () => {
        const partial = { ...uploads[0], id: 'upload-3', path: '/media/rufh-partial/u1/up/lo/upload-3.jpg' };
        rows.push(partial);

        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 3, filesRemoved: 2, skipped: ['/etc/passwd'] });
        expect(mocks.storage.unlink).toHaveBeenCalledWith(partial.path);
        expect(mocks.storage.unlinkDir).not.toHaveBeenCalled();
        expect(mocks.storage.removeEmptyDirs).toHaveBeenCalledWith('/media/rufh-partial', true);
        expect(mocks.assetUpload.dropRufhSchema.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.storage.removeEmptyDirs.mock.invocationCallOrder[0],
        );
      });

      it('should not look for empty folders when there is no partials folder', async () => {
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path !== '/media/rufh-partial'));

        await sut.rufhPurge();

        expect(mocks.storage.removeEmptyDirs).not.toHaveBeenCalled();
      });

      it('should never delete a file that a photo uses', async () => {
        mocks.assetUpload.isAssetFile.mockImplementation((path) => Promise.resolve(path === inUploads));

        await expect(sut.rufhPurge()).resolves.toEqual({
          uploads: 2,
          filesRemoved: 0,
          skipped: [inUploads, '/etc/passwd'],
        });
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('should not delete a file beside the partials folder that only starts with its name', async () => {
        rows.push({ ...uploads[0], id: 'upload-3', path: '/media/rufh-partial-other/u1/upload-3.jpg' });

        await expect(sut.rufhPurge()).resolves.toEqual(
          expect.objectContaining({ skipped: ['/etc/passwd', '/media/rufh-partial-other/u1/upload-3.jpg'] }),
        );
      });

      it('should keep the file of an upload that completes before its turn', async () => {
        mocks.assetUpload.withUuidLock.mockImplementation((id, callback) => {
          rows = rows.filter((row) => row.id !== id);
          return callback();
        });

        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 0, filesRemoved: 0, skipped: [] });
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('should stop and remove nothing when an upload is locked', async () => {
        mocks.assetUpload.withUuidLock.mockRejectedValue(new Error('Upload is busy'));

        await expect(sut.rufhPurge()).rejects.toThrow('Upload is busy');
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
        expect(mocks.assetUpload.dropRufhSchema).not.toHaveBeenCalled();
      });

      it('should also remove an upload that starts during the purge', async () => {
        const late = { ...uploads[0], id: 'upload-3', path: '/media/upload/u1/ab/cd/upload-3.jpg' };
        mocks.assetUpload.dropRufhSchema.mockImplementationOnce(() => {
          rows.push(late);
          return Promise.resolve(false);
        });

        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 3, filesRemoved: 2, skipped: ['/etc/passwd'] });
        expect(mocks.storage.unlink).toHaveBeenCalledWith(late.path);
      });

      it('should not count a file that is not on disk', async () => {
        mocks.storage.checkFileExists.mockResolvedValue(false);

        await expect(sut.rufhPurge()).resolves.toEqual(expect.objectContaining({ filesRemoved: 0 }));
      });
    });
  });
});
