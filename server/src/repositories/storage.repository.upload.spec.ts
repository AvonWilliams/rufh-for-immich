import { once } from 'node:events';
import { createWriteStream as nodeCreateWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vitest } from 'vitest';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { automock } from 'test/utils.js';

// The StorageRepository methods that only the resumable upload uses. They are tested here, apart from Immich's own
// storage.repository.spec.ts, so that a rebase never has to merge the two.

const newFileHandle = () => ({
  truncate: vitest.fn().mockResolvedValue(undefined),
  sync: vitest.fn().mockResolvedValue(undefined),
  close: vitest.fn().mockResolvedValue(undefined),
});

describe(StorageRepository.name, () => {
  let sut: StorageRepository;

  beforeEach(() => {
    // eslint-disable-next-line no-sparse-arrays
    sut = new StorageRepository(automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false }));
  });

  // The truncate route needs a shorten that is durable before it answers, and a no-op that still re-syncs.
  describe('truncateAndSync', () => {
    afterEach(() => vitest.restoreAllMocks());

    it('should open for update, truncate to the size, sync and close', async () => {
      const handle = newFileHandle();
      const open = vitest.spyOn(fs, 'open').mockResolvedValue(handle as any);

      await sut.truncateAndSync('/data/upload/file.bin', 42);

      expect(open).toHaveBeenCalledWith('/data/upload/file.bin', 'r+');
      expect(handle.truncate).toHaveBeenCalledWith(42);
      expect(handle.sync).toHaveBeenCalledTimes(1);
      expect(handle.close).toHaveBeenCalledTimes(1);
    });

    it('should close the handle and propagate a sync error', async () => {
      const error = Object.assign(new Error('input/output error'), { code: 'EIO' });
      const handle = newFileHandle();
      handle.sync.mockRejectedValue(error);
      vitest.spyOn(fs, 'open').mockResolvedValue(handle as any);

      await expect(sut.truncateAndSync('/data/upload/file.bin', 42)).rejects.toBe(error);
      expect(handle.close).toHaveBeenCalledTimes(1);
    });

    it('should surface an open failure', async () => {
      const error = Object.assign(new Error('not found'), { code: 'ENOENT' });
      vitest.spyOn(fs, 'open').mockRejectedValue(error);

      await expect(sut.truncateAndSync('/data/upload/missing.bin', 0)).rejects.toBe(error);
    });
  });

  // A 1 MiB stream buffer is used for resumable-upload writes; every other caller must get Node's default.
  describe('write stream buffer', () => {
    let folder: string;

    beforeEach(async () => {
      folder = await fs.mkdtemp(join(tmpdir(), 'storage-buffer-'));
    });

    afterEach(async () => {
      vitest.restoreAllMocks();
      await fs.rm(folder, { recursive: true, force: true });
    });

    const nodeDefaultBuffer = async () => {
      const probe = nodeCreateWriteStream(join(folder, 'probe.bin'));
      const size = probe.writableHighWaterMark;
      probe.end();
      await once(probe, 'finish');
      return size;
    };

    it('should give an ordinary caller the Node default buffer', async () => {
      const stream = sut.createWriteStream(join(folder, 'plain.bin'));
      const size = stream.writableHighWaterMark;
      stream.end();
      await once(stream, 'finish');

      expect(size).toBe(await nodeDefaultBuffer());
      expect(size).toBeLessThan(1024 * 1024);
    });

    it('should give an ordinary appender the Node default buffer', async () => {
      const stream = sut.createOrAppendWriteStream(join(folder, 'plain-append.bin'));
      const size = stream.writableHighWaterMark;
      stream.end();
      await once(stream, 'finish');

      expect(size).toBe(await nodeDefaultBuffer());
      expect(size).toBeLessThan(1024 * 1024);
    });

    it('should use 1 MiB when the upload path asks for it', async () => {
      const stream = sut.createWriteStream(join(folder, 'upload.bin'), { flush: true, highWaterMark: 1024 * 1024 });
      const size = stream.writableHighWaterMark;
      stream.end();
      await once(stream, 'finish');

      expect(size).toBe(1024 * 1024);
    });

    it('should use 1 MiB for an upload append when asked', async () => {
      const stream = sut.createOrAppendWriteStream(join(folder, 'upload-append.bin'), {
        flush: true,
        highWaterMark: 1024 * 1024,
      });
      const size = stream.writableHighWaterMark;
      stream.end();
      await once(stream, 'finish');

      expect(size).toBe(1024 * 1024);
    });
  });

  describe('syncFileHandle', () => {
    afterEach(() => vitest.restoreAllMocks());

    it('should open for update, sync and close without truncating', async () => {
      const handle = newFileHandle();
      const open = vitest.spyOn(fs, 'open').mockResolvedValue(handle as any);

      await sut.syncFileHandle('/data/upload/file.bin');

      expect(open).toHaveBeenCalledWith('/data/upload/file.bin', 'r+');
      expect(handle.truncate).not.toHaveBeenCalled();
      expect(handle.sync).toHaveBeenCalledTimes(1);
      expect(handle.close).toHaveBeenCalledTimes(1);
    });

    it('should close the handle and propagate a sync error', async () => {
      const error = Object.assign(new Error('input/output error'), { code: 'EIO' });
      const handle = newFileHandle();
      handle.sync.mockRejectedValue(error);
      vitest.spyOn(fs, 'open').mockResolvedValue(handle as any);

      await expect(sut.syncFileHandle('/data/upload/file.bin')).rejects.toBe(error);
      expect(handle.close).toHaveBeenCalledTimes(1);
    });
  });
});
