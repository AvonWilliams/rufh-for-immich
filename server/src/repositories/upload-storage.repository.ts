import { Injectable } from '@nestjs/common';
import { createWriteStream, fsync } from 'node:fs';
import fs from 'node:fs/promises';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';

// The file operations of resumable uploads, kept out of Immich's StorageRepository.
@Injectable()
export class UploadStorageRepository {
  // The larger buffer is for resumable-upload writes only. Keep it opt-in so every other caller gets Node's default.
  createWriteStream(filepath: string, options?: { flush: boolean; highWaterMark?: number }): Writable {
    const flush = options?.flush ?? true;
    return createWriteStream(filepath, { flags: 'w', flush, highWaterMark: options?.highWaterMark });
  }

  createOrAppendWriteStream(filepath: string, options?: { flush: boolean; highWaterMark?: number }): Writable {
    const flush = options?.flush ?? true;
    return createWriteStream(filepath, { flags: 'a', flush, highWaterMark: options?.highWaterMark });
  }

  // Makes everything written to the stream so far durable. The append path calls this at each rollback boundary,
  // because `flush: true` only syncs when the stream closes. A stream that has not opened yet has no descriptor;
  // there is nothing written in that case either.
  async syncWriteStream(stream: Writable): Promise<void> {
    const { fd } = stream as Writable & { fd?: number };
    if (typeof fd === 'number') {
      await promisify(fsync)(fd);
    }
  }

  // Shortens a partial upload file to a piece boundary after a crash.
  truncate(filepath: string, size: number) {
    return fs.truncate(filepath, size);
  }

  // Shortens a partial upload and makes the result durable before the route answers. This is separate from
  // `truncate` above, which is for the startup cut to the stored size and does not sync.
  async truncateAndSync(filepath: string, size: number): Promise<void> {
    const handle = await fs.open(filepath, 'r+');
    try {
      await handle.truncate(size);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  // The idempotent path (the target already equals the offset) re-syncs the file, so a retry after a lost or failed
  // fsync is durable before the 204 answer.
  async syncFileHandle(filepath: string): Promise<void> {
    const handle = await fs.open(filepath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  mkdir(filepath: string): Promise<string | undefined> {
    return fs.mkdir(filepath, { recursive: true });
  }
}
