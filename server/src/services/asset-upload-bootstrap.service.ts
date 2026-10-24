import { Injectable } from '@nestjs/common';
import type { JobItem } from 'src/types.js';
import { OnEvent } from 'src/decorators.js';
import { BootstrapEventPriority, ImmichWorker, JobName } from 'src/enum.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';

// RUFH-BUILD [S7]: server-startup round-down of unfinished uploads (issue #66). A crash mid-PATCH leaves a torn tail
// that the client's HEAD offset can never match, and a crash during the final re-hash leaves a complete file that
// only the 72 h cleanup would finish. On bootstrap, each `asset_upload` row's file is rounded down to a 1 MiB
// boundary (under 1 MiB -> 0) so the client can resume from a clean piece edge; a file already at its stored
// Upload-Length is left alone and queued to the finalise job. Runs before the server serves requests (the
// AppBootstrap event is awaited in onModuleInit), and only on the API worker, which owns the upload routes. Standard
// clients are unaffected — only `asset_upload` rows are touched, never legacy partials.
const UPLOAD_PIECE_SIZE = 1024 * 1024; // 1 MiB

@Injectable()
export class AssetUploadBootstrapService {
  constructor(
    private logger: LoggingRepository,
    private assetUploadRepository: AssetUploadRepository,
    private databaseRepository: DatabaseRepository,
    private jobRepository: JobRepository,
    private storageRepository: StorageRepository,
  ) {
    this.logger.setContext(AssetUploadBootstrapService.name);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.UploadService, workers: [ImmichWorker.Api] })
  async roundDownPartialUploads(): Promise<void> {
    const jobs: JobItem[] = [];
    const uploads = this.assetUploadRepository.streamAll();
    for await (const upload of uploads) {
      await this.databaseRepository.withUuidLock(upload.id, async () => {
        // Re-read inside the lock: the row could have completed between the listing and this iteration. The same
        // advisory lock is taken by every mutation, so what is read here is final.
        const record = await this.assetUploadRepository.get(upload.id, upload.ownerId);
        if (!record) {
          return;
        }
        let size: number;
        try {
          const stat = await this.storageRepository.stat(record.path);
          size = stat.size;
        } catch (error) {
          // A missing file cannot be resumed; leave the row for the nightly cleanup to remove.
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return;
          }
          throw error;
        }
        if (size === record.size) {
          // Already whole: finish it in the background so a large re-hash does not block startup.
          jobs.push({ name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } });
          return;
        }
        const boundary = Math.floor(size / UPLOAD_PIECE_SIZE) * UPLOAD_PIECE_SIZE;
        if (boundary !== size) {
          await this.storageRepository.truncate(record.path, boundary);
        }
      });
    }
    await this.jobRepository.queueAll(jobs);
  }
}
