import type { Stats } from 'node:fs';
import { JobName } from 'src/enum.js';
import type { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { AssetUploadBootstrapService } from 'src/services/asset-upload-bootstrap.service.js';
import { getUploadMocks } from 'test/asset-upload.utils.js';
import { factory } from 'test/small.factory.js';

const MIB = 1024 * 1024;

const row = () => ({ id: factory.uuid(), ownerId: factory.uuid() });
type Upload = NonNullable<Awaited<ReturnType<AssetUploadRepository['get']>>>;
const record = (path: string, size: number) => ({ path, size }) as Upload;
// Where an unfinished upload is kept, and where the asset of a finished one is (the media location is /data in tests).
const nested = (folder: string, { id, ownerId }: { id: string; ownerId: string }) =>
  `/data/${folder}/${ownerId}/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.jpg`;
const partialPath = (upload: { id: string; ownerId: string }) => nested('rufh-partial', upload);
const finalPath = (upload: { id: string; ownerId: string }) => nested('upload', upload);

const streamRows = (mocks: ReturnType<typeof getUploadMocks>, rows: { id: string; ownerId: string }[]) =>
  mocks.assetUpload.streamAll.mockReturnValue(
    // eslint-disable-next-line @typescript-eslint/require-await -- a stream mock must be an async iterable
    (async function* () {
      for (const upload of rows) {
        yield upload;
      }
    })(),
  );

describe(AssetUploadBootstrapService.name, () => {
  let sut: AssetUploadBootstrapService;
  let mocks: ReturnType<typeof getUploadMocks>;

  beforeEach(() => {
    mocks = getUploadMocks();
    sut = new AssetUploadBootstrapService(
      mocks.logger as any,
      mocks.assetUpload as any,
      mocks.job as any,
      mocks.storage as any,
      mocks.telemetry as any,
      mocks.uploadStorage as any,
    );
    mocks.assetUpload.getFilesInFolder.mockResolvedValue([]);
    mocks.assetUpload.setFilePath.mockResolvedValue(true);
  });

  describe('checkPartialUploads', () => {
    it('should queue the finalise job for a file already at its stored length', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as any);

      await sut.checkPartialUploads();

      expect(mocks.uploadStorage.truncate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
      ]);
    });

    // A file longer than its stored size is cut to that size and finished like a whole file; the finalise job's
    // checksum check decides whether it becomes an asset.
    it('should cut a file longer than its stored size to that size and queue the finalise job', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, MIB + 500) as any);
      mocks.storage.stat.mockResolvedValue({ size: 3 * MIB + 7 } as any);

      await sut.checkPartialUploads();

      expect(mocks.uploadStorage.truncate).toHaveBeenCalledTimes(1);
      expect(mocks.uploadStorage.truncate).toHaveBeenCalledWith(path, MIB + 500);
      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.rounddowns', 1);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
      ]);
    });

    // A torn tail is not cut at startup: the checksum at completion finds it, and the client's recovery re-sends it.
    it('should leave an unfinished file at its size', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await sut.checkPartialUploads();

      expect(mocks.uploadStorage.truncate).not.toHaveBeenCalled();
      expect(mocks.telemetry.api.addToCounter).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should leave an unfinished file under one MiB at its size', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 500 } as any);

      await sut.checkPartialUploads();

      expect(mocks.uploadStorage.truncate).not.toHaveBeenCalled();
    });

    // After a rollback to a build without the partials folder, that build completes an unfinished upload with its
    // original still in the partials folder. The next start moves such finished files into the upload folder.
    describe('finished files in the partials folder', () => {
      const ownerId = '2d5f1c3a-0000-4000-8000-000000000001';
      const id = 'ab12cd34-0000-4000-8000-000000000002';
      const original = `/data/rufh-partial/${ownerId}/ab/12/${id}.jpg`;
      const moved = `/data/upload/${ownerId}/ab/12/${id}.jpg`;

      beforeEach(() => {
        streamRows(mocks, []);
      });

      it('should move an asset original into the upload folder and record its new path', async () => {
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([{ table: 'asset', id, path: original }]);
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === original));

        await sut.checkPartialUploads();

        expect(mocks.assetUpload.getFilesInFolder).toHaveBeenCalledWith('/data/rufh-partial/');
        expect(mocks.storage.rename).toHaveBeenCalledWith(original, moved);
        expect(mocks.assetUpload.setFilePath).toHaveBeenCalledWith('asset', id, original, moved);
        expect(mocks.storage.rename.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.assetUpload.setFilePath.mock.invocationCallOrder[0],
        );
      });

      it('should move a sidecar of an asset the same way', async () => {
        const sidecar = { table: 'asset_file' as const, id: 'file-1', path: `${original}.xmp` };
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([sidecar]);
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === sidecar.path));

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).toHaveBeenCalledWith(sidecar.path, `${moved}.xmp`);
        expect(mocks.assetUpload.setFilePath).toHaveBeenCalledWith(
          'asset_file',
          'file-1',
          sidecar.path,
          `${moved}.xmp`,
        );
      });

      // A crash between the move and the update of the row leaves the file in the upload folder already.
      it('should only record the new path when the file is already in the upload folder', async () => {
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([{ table: 'asset', id, path: original }]);
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === moved));

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).not.toHaveBeenCalled();
        expect(mocks.assetUpload.setFilePath).toHaveBeenCalledWith('asset', id, original, moved);
      });

      it('should never overwrite a file that is already at the new path', async () => {
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([{ table: 'asset', id, path: original }]);
        mocks.storage.checkFileExists.mockResolvedValue(true);

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).not.toHaveBeenCalled();
        expect(mocks.assetUpload.setFilePath).not.toHaveBeenCalled();
        expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining(moved));
      });

      it('should move the file back when the row changed meanwhile', async () => {
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([{ table: 'asset', id, path: original }]);
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === original));
        mocks.assetUpload.setFilePath.mockResolvedValue(false);

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).toHaveBeenLastCalledWith(moved, original);
      });

      it('should log a file that cannot be moved and still check the unfinished uploads', async () => {
        const upload = row();
        streamRows(mocks, [upload]);
        mocks.assetUpload.getFilesInFolder.mockResolvedValue([{ table: 'asset', id, path: original }]);
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === original));
        mocks.storage.rename.mockRejectedValueOnce(new Error('Permission denied'));
        mocks.assetUpload.get.mockResolvedValue(record(partialPath(upload), 2 * MIB));
        mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as Stats);

        await expect(sut.checkPartialUploads()).resolves.toBeUndefined();

        expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('Permission denied'));
        expect(mocks.job.queueAll).toHaveBeenCalledWith([
          { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
        ]);
      });
    });

    describe('the partials folder', () => {
      // A row written before unfinished uploads had a folder of their own names a file in the upload folder.
      it('should move the file of an older upload into the partials folder and record its new path', async () => {
        const upload = row();
        streamRows(mocks, [upload]);
        mocks.assetUpload.get.mockResolvedValue(record(finalPath(upload), 2 * MIB));
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === finalPath(upload)));
        mocks.storage.stat.mockResolvedValue({ size: MIB } as Stats);

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).toHaveBeenCalledWith(finalPath(upload), partialPath(upload));
        expect(mocks.assetUpload.setPath).toHaveBeenCalledWith(upload.id, upload.ownerId, partialPath(upload));
        expect(mocks.storage.stat).toHaveBeenCalledWith(partialPath(upload));
      });

      // A crash between the move into the upload folder and the commit of the asset leaves the file there.
      it('should move a file back that a completion left in the upload folder without an asset', async () => {
        const upload = row();
        streamRows(mocks, [upload]);
        mocks.assetUpload.get.mockResolvedValue(record(partialPath(upload), 2 * MIB));
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === finalPath(upload)));
        mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as Stats);

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).toHaveBeenCalledWith(finalPath(upload), partialPath(upload));
        expect(mocks.assetUpload.setPath).not.toHaveBeenCalled();
        expect(mocks.job.queueAll).toHaveBeenCalledWith([
          { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
        ]);
      });

      it('should leave a file that is already in the partials folder', async () => {
        const upload = row();
        streamRows(mocks, [upload]);
        mocks.assetUpload.get.mockResolvedValue(record(partialPath(upload), 2 * MIB));
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.storage.stat.mockResolvedValue({ size: MIB } as Stats);

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).not.toHaveBeenCalled();
        expect(mocks.assetUpload.setPath).not.toHaveBeenCalled();
      });

      it('should record the new path of an older upload whose file is gone', async () => {
        const upload = row();
        streamRows(mocks, [upload]);
        mocks.assetUpload.get.mockResolvedValue(record(finalPath(upload), 2 * MIB));
        mocks.storage.checkFileExists.mockResolvedValue(false);
        mocks.storage.stat.mockRejectedValue(Object.assign(new Error('File not found'), { code: 'ENOENT' }));

        await sut.checkPartialUploads();

        expect(mocks.storage.rename).not.toHaveBeenCalled();
        expect(mocks.assetUpload.setPath).toHaveBeenCalledWith(upload.id, upload.ownerId, partialPath(upload));
      });
    });

    it('should skip a row that is gone by the time it is processed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(undefined);

      await sut.checkPartialUploads();

      expect(mocks.storage.stat).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should skip a row whose file is missing', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      const error = new Error('File not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mocks.storage.stat.mockRejectedValue(error);

      await sut.checkPartialUploads();

      expect(mocks.uploadStorage.truncate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should log and skip a row whose upload lock cannot be taken', async () => {
      const first = row();
      const second = row();
      const secondPath = partialPath(second);
      streamRows(mocks, [first, second]);
      mocks.assetUpload.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockResolvedValue(record(secondPath, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as any);

      await expect(sut.checkPartialUploads()).resolves.toBeUndefined();

      expect(mocks.logger.error).toHaveBeenCalledWith(`Failed to check partial upload ${first.id}: lock timeout`);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: second.id, ownerId: second.ownerId } },
      ]);
    });

    it('should log and skip a row whose file cannot be read', async () => {
      const first = row();
      const second = row();
      const firstPath = partialPath(first);
      const secondPath = partialPath(second);
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 2 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 2 * MIB) as any);
      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      mocks.storage.stat.mockRejectedValueOnce(error).mockResolvedValueOnce({ size: 2 * MIB } as any);

      await expect(sut.checkPartialUploads()).resolves.toBeUndefined();

      expect(mocks.uploadStorage.truncate).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(`Failed to check partial upload ${first.id}: Permission denied`);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: second.id, ownerId: second.ownerId } },
      ]);
    });

    it('should log and skip a row whose file cannot be truncated', async () => {
      const first = row();
      const second = row();
      const firstPath = partialPath(first);
      const secondPath = partialPath(second);
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 2 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 3 * MIB } as any);
      mocks.uploadStorage.truncate.mockRejectedValueOnce(new Error('Read-only file system'));

      await expect(sut.checkPartialUploads()).resolves.toBeUndefined();

      expect(mocks.uploadStorage.truncate).toHaveBeenCalledTimes(2);
      expect(mocks.uploadStorage.truncate).toHaveBeenLastCalledWith(secondPath, 2 * MIB);
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `Failed to check partial upload ${first.id}: Read-only file system`,
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: second.id, ownerId: second.ownerId } },
      ]);
    });

    it('should leave partial-byte totals to the asset_upload table instead of a process-local gauge', async () => {
      const first = row();
      const second = row();
      const firstPath = partialPath(first);
      const secondPath = partialPath(second);
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 2 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 1 * MIB } as any);

      await sut.checkPartialUploads();

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should continue past a row whose upload lock cannot be taken', async () => {
      const locked = row();
      const other = row();
      streamRows(mocks, [locked, other]);
      mocks.assetUpload.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockImplementation((id) =>
        Promise.resolve(record(partialPath(id === locked.id ? locked : other), id === locked.id ? 2 * MIB : 3 * MIB)),
      );
      mocks.storage.stat.mockResolvedValue({ size: 1 * MIB } as any);

      await sut.checkPartialUploads();

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should not seed the gauge with a row that is gone after its lock wait failed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockResolvedValue(void 0);

      await sut.checkPartialUploads();

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should log a row that cannot be read again after its lock wait failed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockRejectedValue(new Error('connection terminated'));

      await expect(sut.checkPartialUploads()).resolves.toBeUndefined();

      expect(mocks.logger.error).toHaveBeenCalledWith(`Failed to check partial upload ${upload.id}: lock timeout`);
      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should count a row once when its file cannot be read after it was counted', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(partialPath(upload), 2 * MIB));
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));

      await sut.checkPartialUploads();

      expect(mocks.telemetry.api.addToGauge).not.toHaveBeenCalledWith(
        'immich.uploads.partial_bytes',
        expect.any(Number),
      );
    });

    it('should count and log a cut to the stored size', async () => {
      const upload = row();
      const path = partialPath(upload);
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 3 * MIB } as any);

      await sut.checkPartialUploads();

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.rounddowns', 1);
      expect(mocks.logger.log).toHaveBeenCalledWith(
        `Cutting partial upload ${upload.id} from ${3 * MIB} to its stored size ${2 * MIB} bytes`,
      );
    });
  });
});
