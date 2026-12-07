import { Injectable } from '@nestjs/common';
import { extname } from 'node:path';
import { OnEvent } from 'src/decorators.js';
import { BootstrapEventPriority, ImmichWorker, JobName } from 'src/enum.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import type { JobItem } from 'src/types.js';
import { getFinalUploadPath, getPartialUploadPath, moveUploadFile } from 'src/utils/upload-path.js';

// Server-startup pass over unfinished uploads. It first puts each file in the partials folder (see moveToPartialFolder).
// A crash during the final re-hash leaves a complete file that only the 72 h cleanup would finish, so a file already at
// its stored Upload-Length is queued to the finalise job; a file longer than that is cut to it first. An unfinished
// file is left at its size: a tail that never reached the disk is found by the checksum at completion, and the client's
// checksum-mismatch recovery rolls back and re-sends it. It also seeds the partial-bytes gauge. Runs before the server
// serves requests (the AppBootstrap event is awaited in onModuleInit), and only on the API worker, which owns the
// upload routes. Standard clients are unaffected: only `asset_upload` rows are read, never legacy partials.

@Injectable()
export class AssetUploadBootstrapService {
  constructor(
    private logger: LoggingRepository,
    private assetUploadRepository: AssetUploadRepository,
    private jobRepository: JobRepository,
    private storageRepository: StorageRepository,
    private telemetryRepository: TelemetryRepository,
  ) {
    this.logger.setContext(AssetUploadBootstrapService.name);
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.UploadService, workers: [ImmichWorker.Api] })
  async checkPartialUploads(): Promise<void> {
    const jobs: JobItem[] = [];
    // Seeds the partial-bytes gauge from the rows found here. The gauge is a running up/down counter that starts at
    // zero after a restart; adding the current sum makes it correct immediately, before any upload starts or completes.
    let partialBytes = 0;
    const uploads = this.assetUploadRepository.streamAll();
    for await (const upload of uploads) {
      // A row that could not be counted under the lock but still exists holds its bytes and is taken off the gauge when
      // it completes or is cancelled, so it is counted after a re-read, once.
      let counted = false;
      // One row that cannot be locked, stat'ed or cut must not abort AppBootstrap, which would exit the whole
      // process and crash-loop on restart. Log it, skip it, and leave it for the cleanup.
      try {
        await this.assetUploadRepository.withUuidLock(upload.id, async () => {
          // Re-read inside the lock: the row could have completed between the listing and this iteration. The same
          // advisory lock is taken by every mutation, so what is read here is final.
          const record = await this.assetUploadRepository.get(upload.id, upload.ownerId);
          if (!record) {
            return;
          }
          partialBytes += record.size;
          counted = true;
          const path = await this.moveToPartialFolder(upload.id, upload.ownerId, record.path);
          let size: number;
          try {
            const stat = await this.storageRepository.stat(path);
            size = stat.size;
          } catch (error) {
            // A missing file cannot be resumed; leave the row for the nightly cleanup to remove.
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
              return;
            }
            throw error;
          }
          // More bytes than were declared can only be a fault; keep the declared length and let the finalise job's
          // checksum check decide.
          if (size > record.size) {
            this.logger.log(`Cutting partial upload ${upload.id} from ${size} to its stored size ${record.size} bytes`);
            await this.storageRepository.truncate(path, record.size);
            this.telemetryRepository.api.addToCounter('immich.uploads.rounddowns', 1);
            size = record.size;
          }
          if (size !== record.size) {
            return;
          }
          // Already whole: finish it in the background so a large re-hash does not block startup.
          jobs.push({ name: JobName.PartialAssetFinalise, data: { id: upload.id, ownerId: upload.ownerId } });
        });
      } catch (error: any) {
        if (!counted) {
          const current = await this.assetUploadRepository.get(upload.id, upload.ownerId).catch((readError: Error) => {
            this.logger.error(`Could not count partial upload ${upload.id} in the gauge: ${readError.message}`);
            return null;
          });
          partialBytes += current?.size ?? 0;
        }
        this.logger.error(`Failed to check partial upload ${upload.id}: ${error.message}`);
      }
    }
    this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', partialBytes);
    await this.jobRepository.queueAll(jobs);
  }

  // The file of an upload started by an older build is in the upload folder, at the path its asset will get. A crash
  // between the move into the upload folder at completion and the commit of the asset leaves it there too. Either way
  // no asset owns that path while the row exists (completion removes the row in the asset's transaction), so the file
  // is moved to the partials folder and the row is pointed at it. Returns the path of the file.
  private async moveToPartialFolder(id: string, ownerId: string, path: string): Promise<string> {
    const extension = extname(path);
    const target = getPartialUploadPath(ownerId, id, extension);
    if (!(await this.storageRepository.checkFileExists(target))) {
      for (const source of new Set([path, getFinalUploadPath(ownerId, id, extension)])) {
        if (source !== target && (await this.storageRepository.checkFileExists(source))) {
          this.logger.log(`Moving unfinished upload ${id} from ${source} to ${target}`);
          await moveUploadFile(this.storageRepository, source, target);
          break;
        }
      }
    }
    if (path !== target) {
      await this.assetUploadRepository.setPath(id, ownerId, target);
    }
    return target;
  }
}
