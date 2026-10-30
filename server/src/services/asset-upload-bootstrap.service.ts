import { Injectable } from '@nestjs/common';
import type { JobItem } from 'src/types.js';
import { OnEvent } from 'src/decorators.js';
import { BootstrapEventPriority, ImmichWorker, JobName } from 'src/enum.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';

// RUFH-BUILD [S7]: server-startup round-down of unfinished uploads (issue #66). A crash mid-PATCH leaves a torn tail
// that the client's HEAD offset can never match, and a crash during the final re-hash leaves a complete file that
// only the 72 h cleanup would finish. On bootstrap, each `asset_upload` row's file is rounded down to a 0.1 MiB
// boundary (under 0.1 MiB -> 0) so the client can resume from a clean edge; a file already at its stored
// Upload-Length is left alone and queued to the finalise job. Runs before the server serves requests (the
// AppBootstrap event is awaited in onModuleInit), and only on the API worker, which owns the upload routes. Standard
// clients are unaffected — only `asset_upload` rows are touched, never legacy partials.
//
// RUFH-FIX step 83: the boundary is a rollback, not a client part size, and the client's parts are 85 MiB (issue #94).
// 0.1 MiB keeps the resend after a crash small. The cost is that a crash can leave a torn tail longer than the
// rollback, which then fails the completion checksum (460) and restarts the upload instead of being truncated.
const UPLOAD_ROLLBACK_BYTES = 100 * 1024; // 0.1 MiB

@Injectable()
export class AssetUploadBootstrapService {
  constructor(
    private logger: LoggingRepository,
    private assetUploadRepository: AssetUploadRepository,
    private databaseRepository: DatabaseRepository,
    private jobRepository: JobRepository,
    private storageRepository: StorageRepository,
    private telemetryRepository: TelemetryRepository,
  ) {
    this.logger.setContext(AssetUploadBootstrapService.name);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.UploadService, workers: [ImmichWorker.Api] })
  async roundDownPartialUploads(): Promise<void> {
    const jobs: JobItem[] = [];
    // RUFH-BUILD [S10]: seed the partial-bytes gauge from the rows found here. The gauge is a running up/down counter
    // that starts at zero after a restart; adding the current sum makes it correct immediately, before any upload
    // starts or completes.
    let partialBytes = 0;
    const uploads = this.assetUploadRepository.streamAll();
    for await (const upload of uploads) {
      // RUFH-FIX step 71: a row that could not be counted under the lock but still exists holds its bytes and is taken
      // off the gauge when it completes or is cancelled, so it is counted after a re-read; counted once (issue #81)
      let counted = false;
      // RUFH-FIX step 57: one row that cannot be locked, stat'ed or truncated must not abort AppBootstrap, which would
      // exit the whole process and crash-loop on restart (issue #72). Log it, skip it, and leave it for the cleanup.
      try {
        await this.databaseRepository.withUuidLock(upload.id, async () => {
          // Re-read inside the lock: the row could have completed between the listing and this iteration. The same
          // advisory lock is taken by every mutation, so what is read here is final.
          const record = await this.assetUploadRepository.get(upload.id, upload.ownerId);
          if (!record) {
            return;
          }
          partialBytes += record.size;
          counted = true;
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
          // RUFH-FIX step 70: more bytes than were declared can only be a fault; keep the declared length and let the
          // finalise job's checksum check decide (issue #66, case moved in from #41)
          if (size > record.size) {
            this.logger.log(`Cutting partial upload ${upload.id} from ${size} to its stored size ${record.size} bytes`);
            await this.storageRepository.truncate(record.path, record.size);
            this.telemetryRepository.api.addToCounter('immich.uploads.rounddowns', 1);
            size = record.size;
          }
          if (size === record.size) {
            // Already whole: finish it in the background so a large re-hash does not block startup.
            jobs.push({ name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } });
            return;
          }
          const boundary = Math.floor(size / UPLOAD_ROLLBACK_BYTES) * UPLOAD_ROLLBACK_BYTES;
          if (boundary === size) {
            return;
          }
          // RUFH-BUILD [S10]: count and log every round-down so a torn tail is not silent (issue #67).
          this.telemetryRepository.api.addToCounter('immich.uploads.rounddowns', 1);
          this.logger.log(`Rounding down partial upload ${upload.id} from ${size} to ${boundary} bytes`);
          await this.storageRepository.truncate(record.path, boundary);
        });
      } catch (error: any) {
        if (!counted) {
          const current = await this.assetUploadRepository.get(upload.id, upload.ownerId).catch((readError: Error) => {
            this.logger.error(`Could not count partial upload ${upload.id} in the gauge: ${readError.message}`);
            return null;
          });
          partialBytes += current?.size ?? 0;
        }
        this.logger.error(`Failed to round down partial upload ${upload.id}: ${error.message}`);
      }
    }
    this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', partialBytes);
    await this.jobRepository.queueAll(jobs);
  }
}
