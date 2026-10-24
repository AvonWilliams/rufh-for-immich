import { JobName } from 'src/enum.js';
import { AssetUploadBootstrapService } from 'src/services/asset-upload-bootstrap.service.js';
import { factory } from 'test/small.factory.js';
import { getMocks } from 'test/utils.js';

const MIB = 1024 * 1024;

const row = () => ({ id: factory.uuid(), ownerId: factory.uuid() });
const record = (path: string, size: number) => ({ path, size });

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

    it('should round a torn tail down to a 1 MiB boundary', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).toHaveBeenCalledWith(path, 2 * MIB);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should truncate a file under 1 MiB to zero', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 2 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.storage.truncate).toHaveBeenCalledWith(path, 0);
    });

    it('should leave a file already at a piece boundary alone', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB } as any);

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

    it('should count and log a round-down', async () => {
      const upload = row();
      const path = `/upload/${upload.id}/file.jpg`;
      streamRows(mocks, [upload]);
      mocks.assetUpload.get.mockResolvedValue(record(path, 3 * MIB) as any);
      mocks.storage.stat.mockResolvedValue({ size: 2 * MIB + 500 } as any);

      await sut.roundDownPartialUploads();

      expect(mocks.telemetry.api.addToCounter).toHaveBeenCalledWith('immich.uploads.rounddowns', 1);
      expect(mocks.logger.log).toHaveBeenCalledWith(
        `Rounding down partial upload ${upload.id} from ${2 * MIB + 500} to ${2 * MIB} bytes`,
      );
    });
  });
});
