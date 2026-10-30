import { JobName } from 'src/enum.js';
import { AssetUploadBootstrapService } from 'src/services/asset-upload-bootstrap.service.js';
import { factory } from 'test/small.factory.js';
import { getMocks } from 'test/utils.js';

const MIB = 1024 * 1024;

// RUFH-FIX step 84: the round-down granularity is the startup rollback, the same span the append path fsyncs at
// (issue #94)
const ROLLBACK = 1024 * 1024;

const row = () => ({ id: factory.uuid(), ownerId: factory.uuid() });
const record = (path: string, size: number) => ({ path, size });
const boundary = (size: number) => Math.floor(size / ROLLBACK) * ROLLBACK;

const streamRows = (mocks: ReturnType<typeof getMocks>, rows: { id: string; ownerId: string }[]) =>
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
  let mocks: ReturnType<typeof getMocks>;

  beforeEach(() => {
    mocks = getMocks();
    sut = new AssetUploadBootstrapService(
      mocks.logger as any,
      mocks.assetUpload as any,
      mocks.database as any,
      mocks.job as any,
      mocks.storage as any,
      mocks.telemetry as any,
    );
  });

  describe('roundDownPartialUploads', () => {
    it('should queue the finalise job for a file already at its stored length', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
      ]);
    });

    // RUFH-FIX step 70: a file longer than its stored size is cut to that size and finished like a whole file; the
    // finalise job's checksum check decides whether it becomes an asset (issue #66, case moved in from #41)
    it('should cut a file longer than its stored size to that size and queue the finalise job', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, MIB + 500) as any);
      mocks.storage.stat.mockResolvedValue({ size: 3 * MIB + 7 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).toHaveBeenCalledTimes(1);
      expect(mocks.storage.truncate).toHaveBeenCalledWith(path, MIB + 500);
      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.rounddowns', 1);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } },
      ]);
    });

    it('should round a torn tail down to a rollback boundary', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).toHaveBeenCalledWith(path, boundary(2 * MIB + 500));
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should truncate a file under one rollback span to zero', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).toHaveBeenCalledWith(path, 0);
    });

    it('should leave a file already at a rollback boundary alone', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * ROLLBACK } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should skip a row that is gone by the time it is processed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(undefined);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.stat).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should skip a row whose file is missing', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      const error = new Error('File not found') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      mocks.storage.stat.mockRejectedValue(error);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should log and skip a row whose upload lock cannot be taken', async () => {
      const first = row();
      const second = row();
      const secondPath = `/upload/${second.id}/file.jpg`;
      streamRows(mocks, [first, second]);
      mocks.database.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockResolvedValue(record(secondPath, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await expect(sut.roundDownPartialUploads()).resolves.toBeUndefined();

      expect(mocks.storage.truncate).toHaveBeenCalledTimes(1);
      expect(mocks.storage.truncate).toHaveBeenCalledWith(secondPath, boundary(2 * MIB + 500));
      expect(mocks.logger.error).toHaveBeenCalledWith(`Failed to round down partial upload ${first.id}: lock timeout`);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should log and skip a row whose file cannot be read', async () => {
      const first = row();
      const second = row();
      const firstPath = `/upload/${first.id}/file.jpg`;
      const secondPath = `/upload/${second.id}/file.jpg`;
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 2 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 2 * MIB) as any);
      const error = new Error('Permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      mocks.storage.stat.mockRejectedValueOnce(error).mockResolvedValueOnce({ size: 2 * MIB } as any);

      await expect(sut.roundDownPartialUploads()).resolves.toBeUndefined();

      expect(mocks.storage.truncate).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `Failed to round down partial upload ${first.id}: Permission denied`,
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PartialAssetFinalise, data: { id: second.id, ownerId: second.ownerId } },
      ]);
    });

    it('should log and skip a row whose file cannot be truncated', async () => {
      const first = row();
      const second = row();
      const firstPath = `/upload/${first.id}/file.jpg`;
      const secondPath = `/upload/${second.id}/file.jpg`;
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 3 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);
      mocks.storage.truncate.mockRejectedValueOnce(new Error('Read-only file system'));

      await expect(sut.roundDownPartialUploads()).resolves.toBeUndefined();

      expect(mocks.storage.truncate).toHaveBeenCalledTimes(2);
      expect(mocks.storage.truncate).toHaveBeenLastCalledWith(secondPath, boundary(2 * MIB + 500));
      expect(mocks.logger.error).toHaveBeenCalledWith(
        `Failed to round down partial upload ${first.id}: Read-only file system`,
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should seed the partial-bytes gauge from the stored upload lengths', async () => {
      const first = row();
      const second = row();
      const firstPath = `/upload/${first.id}/file.jpg`;
      const secondPath = `/upload/${second.id}/file.jpg`;
      streamRows(mocks, [first, second]);
      mocks.assetUpload.get
        .mockResolvedValueOnce(record(firstPath, 2 * MIB) as any)
        .mockResolvedValueOnce(record(secondPath, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 1 * MIB } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToGauge).toHaveBeenCalledWith('immich.uploads.partial_bytes', 5 * MIB);
    });

    // RUFH-FIX step 71: a row that cannot be locked still holds its bytes; when it later completes or is cancelled its
    // size is taken off the gauge, so it must have been counted here (issue #81)
    it('should seed the gauge with a row whose upload lock cannot be taken', async () => {
      const locked = row();
      const other = row();
      streamRows(mocks, [locked, other]);
      mocks.database.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockImplementation((id) =>
        Promise.resolve(record(`/upload/${id}/file.jpg`, id === locked.id ? 2 * MIB : 3 * MIB) as any),
      );
      mocks.storage.stat.mockResolvedValue({ size: 1 * MIB } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToGauge).toHaveBeenCalledWith('immich.uploads.partial_bytes', 5 * MIB);
    });

    it('should not seed the gauge with a row that is gone after its lock wait failed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.database.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockResolvedValue(void 0);

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToGauge).toHaveBeenCalledWith('immich.uploads.partial_bytes', 0);
    });

    it('should log a row that cannot be read again after its lock wait failed', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.database.withUuidLock.mockRejectedValueOnce(new Error('lock timeout'));
      mocks.assetUpload.get.mockRejectedValue(new Error('connection terminated'));

      await expect(sut.roundDownPartialUploads()).resolves.toBeUndefined();

      expect(mocks.logger.error).toHaveBeenCalledWith(
        `Could not count partial upload ${upload.id} in the gauge: connection terminated`,
      );
      expect(mocks.telemetry.api.addToGauge).toHaveBeenCalledWith('immich.uploads.partial_bytes', 0);
    });

    it('should count a row once when its file cannot be read after it was counted', async () => {
      const upload = row();
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(`/upload/${upload.id}/file.jpg`, 2 * MIB) as any);
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToGauge).toHaveBeenCalledWith('immich.uploads.partial_bytes', 2 * MIB);
    });

    it('should count and log a round-down', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.rounddowns', 1);
      expect(mocks.logger.log).toHaveBeenCalledWith(
        `Rounding down partial upload ${upload.id} from ${2 * MIB + 500} to ${boundary(2 * MIB + 500)} bytes`,
      );
    });
  });
});
