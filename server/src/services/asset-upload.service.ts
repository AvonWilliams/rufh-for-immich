import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { dirname, extname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { JOBS_ASSET_PAGINATION_SIZE } from 'src/constants.js';
import { AuthSharedLink } from 'src/database.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { GetUploadStatusDto, ResumeUploadDto, StartUploadDto, TruncateUploadDto } from 'src/dtos/asset-upload.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetType, ImmichWorker, JobName, JobStatus, Permission, QueueName } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository, type ArgOf } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { UploadStorageRepository } from 'src/repositories/upload-storage.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import type { JobItem, JobOf } from 'src/types.js';
import { AccessRequest, requireAccess, requireUploadAccess } from 'src/utils/access.js';
import { getConfig } from 'src/utils/config.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import {
  HeldUploadRequest,
  UploadRequestRegistration,
  holdUploadRequest,
  isUploadAbortNewer,
  isUploadCompleting,
} from 'src/utils/upload-abort.js';
import { isAssetUploadChecksumConstraint } from 'src/utils/upload-database.js';
import { UPLOAD_MAX_SIZE, UPLOAD_SYNC_BYTES } from 'src/utils/upload-limit.js';
import { UPLOAD_MAX_KEPT_MISMATCHES, UploadMismatches } from 'src/utils/upload-mismatch.js';
import { getFinalUploadPath, getPartialUploadPath, moveUploadFile } from 'src/utils/upload-path.js';
import { armUploadRequestTimers } from 'src/utils/upload-timer.js';

export const MAX_RUFH_INTEROP_VERSION = 8;
// Per-write buffer for resumable-upload streams, where a part can arrive in large pieces. Applied on this path only;
// other writers keep the Node default.
const UPLOAD_STREAM_BUFFER = 1024 * 1024;
// Retries a completion step that can fail for a moment (a busy disk, a lost database connection): two more tries,
// 100 ms apart.
const COMPLETION_RETRIES = 2;
const COMPLETION_RETRY_DELAY_MS = 100;

async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= COMPLETION_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error: any) {
      lastError = error;
    }
    if (attempt < COMPLETION_RETRIES) {
      await setTimeout(COMPLETION_RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

type CompletionData = {
  id: string;
  path: string;
  fileModifiedAt: Date;
  ownerId: string;
  // Only the id and the album are used; a job has those from the stored link, not from a request.
  sharedLink?: Pick<AuthSharedLink, 'id' | 'albumId'>;
  // The declared length, so the partial-bytes gauge can be released on completion.
  size: number;
};

@Injectable()
export class AssetUploadService {
  // The repositories are injected directly, as Immich's DatabaseBackupService does, so that Immich's BaseService does
  // not have to carry the fork's repository.
  constructor(
    private readonly logger: LoggingRepository,
    private readonly accessRepository: AccessRepository,
    private readonly albumRepository: AlbumRepository,
    private readonly assetRepository: AssetRepository,
    private readonly assetUploadRepository: AssetUploadRepository,
    private readonly configRepository: ConfigRepository,
    private readonly cryptoRepository: CryptoRepository,
    private readonly eventRepository: EventRepository,
    private readonly jobRepository: JobRepository,
    private readonly sharedLinkRepository: SharedLinkRepository,
    private readonly storageRepository: StorageRepository,
    private readonly systemMetadataRepository: SystemMetadataRepository,
    private readonly telemetryRepository: TelemetryRepository,
    private readonly uploadStorageRepository: UploadStorageRepository,
    private readonly websocketRepository: WebsocketRepository,
  ) {
    this.logger.setContext(this.constructor.name);
  }

  // The two BaseService helpers the upload uses, with the same arguments.
  private getConfig(options: { withCache: boolean }) {
    const repos = {
      configRepo: this.configRepository,
      metadataRepo: this.systemMetadataRepository,
      logger: this.logger,
    };
    return getConfig(repos, options);
  }

  private requireAccess(request: AccessRequest) {
    return requireAccess(this.accessRepository, request);
  }

  // This is used to proactively abort previous requests for the same asset
  // when a new one arrives. The previous request still holds the asset lock
  // and will prevent the new request from proceeding until the previous one
  // times out. As normal client behavior will not have concurrent requests,
  // we can assume the previous request has already failed on the client end.
  private activeRequests = new Map<string, HeldUploadRequest>();
  // Kept checksum mismatches of each upload, per process.
  private mismatches = new UploadMismatches();

  @OnEvent({ name: 'UploadAbort', workers: [ImmichWorker.Api], server: true })
  onUploadAbort({ assetId, abortTime }: ArgOf<'UploadAbort'>) {
    const entry = this.activeRequests.get(assetId);
    if (!entry) {
      return false;
    }
    // The body of this request has ended and it is completing (flush, final checksum, creation of the asset):
    // nothing may abort it now; the caller waits for the lock. The phases are defined in utils/upload-abort.ts.
    if (isUploadCompleting(entry)) {
      return true;
    }
    // A request that has not recorded its start time is still in its ownership check; an event from another API
    // process cannot be ordered against it, so it is left alone: it fails its check or waits for the lock. Inside
    // one process a request is ordered by arrival, not by this time (see abortExistingRequest).
    if (!entry.startTime) {
      return true;
    }
    // An abort time from another API process arrives as a string, and `string > Date` is always false, so such a
    // request would never be aborted. The rule is in utils/upload-abort.ts.
    if (isUploadAbortNewer(abortTime, entry.startTime)) {
      this.abortHeldRequest(assetId, entry);
    }
    return true;
  }

  async startUpload(auth: AuthDto, req: Readable, res: Response, dto: StartUploadDto): Promise<void> {
    // Shared links need `allowUpload`, the same check as the multipart upload in asset-media.service.ts.
    requireUploadAccess(auth);
    // Logged at info level, so an upload can be followed from app to server by
    // grepping the device-asset-id from the asset data below.
    this.logger.log(`Starting upload userId=${auth.user.id} ${JSON.stringify(dto)}`);
    const { uploadComplete, assetData, uploadLength, contentLength, version } = dto;
    const isComplete = uploadComplete !== false;
    const isResumable = version && uploadComplete !== undefined;
    const { backup } = await this.getConfig({ withCache: true });

    // Validate the declared length before onStart: onStart creates the upload record, so rejecting afterwards leaves
    // an unfinished record behind that a retry then collides with as a "duplicate".
    if (isComplete && uploadLength !== contentLength) {
      return this.sendInconsistentLength(res);
    }

    // An incomplete upload may send less than the declared length, never more.
    if (!isComplete && contentLength > uploadLength) {
      return this.sendInconsistentLength(res);
    }

    // A creation request may carry the first part, so the per-part cap applies here too; otherwise a client could put
    // the whole file in the start request and never meet the advertised limit. Checked before the upload record
    // exists, so a rejected start leaves nothing behind.
    const maxAppendSize = backup.upload.maxAppendSize;
    if (contentLength > maxAppendSize) {
      res.once('finish', () => req.destroy());
      return this.sendAppendTooLarge(res);
    }

    // The declared length is reserved against the owner's usage before any byte arrives, so it must be one the
    // server could ever take. Above the largest upload it is refused before anything is reserved, with its own
    // problem type: not 404 or 405, which would switch a client to the legacy upload, and not the quota type, which
    // would stop a client's whole run.
    if (uploadLength > UPLOAD_MAX_SIZE) {
      res.once('finish', () => req.destroy());
      return this.sendMaxSizeExceeded(res);
    }

    const started = await this.onStart(auth, dto);
    // The quota refusal is a problem body, not a Nest exception, so a client recognises it by its `type`. The legacy
    // message is kept inside the body.
    if (started === 'quota-exceeded') {
      return this.sendQuotaExceeded(res);
    }
    // The file is already being uploaded by the owner or through another link; a guest is told so, without the
    // address or the offset of that upload.
    if (started === 'hidden-conflict') {
      return this.sendHiddenConflict(res);
    }
    // The caller already holds the maximum number of unfinished uploads, or reserved bytes, per user or per link;
    // nothing was written and nothing was charged.
    if (started === 'too-many-unfinished-uploads') {
      return this.sendTooManyUploads(res);
    }
    const { id, path, isDuplicate, isComplete: isAlreadyComplete } = started;
    const location = `/api/upload/${id}`;
    if (isDuplicate) {
      if (isAlreadyComplete) {
        return this.sendAlreadyCompleted(res);
      }

      if (isResumable) {
        this.sendInterimResponse(
          res,
          location,
          version,
          this.getUploadLimits(backup, started.updatedAt, await this.assetUploadRepository.now()),
        );
        // A second resumable start answers 409 with the address and the current offset, so a client that lost the
        // first answer (for example because the interim 104 did not pass a proxy such as Cloudflare) can find and
        // resume its own unfinished upload. The offset is the size of the file that has already arrived.
        return this.sendIncompleteUpload(res, location, await this.getCurrentOffset(path));
      }
    }

    if (isResumable) {
      this.sendInterimResponse(res, location, version, this.getUploadLimits(backup));
    }

    // The id of a new upload exists only after onStart, so this request cannot be put on the list before its first
    // query; from here it takes the place of an older request and aborts it (see registerRequest/confirmRequest).
    const registration = this.registerRequest(id, req);
    this.confirmRequest(id, registration, await this.assetUploadRepository.now());
    await this.assetUploadRepository.withUuidLock(id, async () => {
      // conventional upload, check status again with lock acquired before overwriting
      if (isDuplicate) {
        // The upload is unfinished as long as its record exists.
        const existingUpload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
        if (!existingUpload) {
          return this.sendAlreadyCompleted(res);
        }
        // This request replaces the file of an unfinished upload with the same checksum, and the completion below
        // takes the asset size and the quota charge from the length stored when that upload was started, which was
        // never compared with this request. A client could start with a wrong `Upload-Length` and then send the file
        // in one request: checked against the quota with the real length, charged with the stored one. Answered like
        // the other length conflicts, before the file is overwritten; the unfinished upload is kept.
        if (existingUpload.size !== uploadLength) {
          return this.sendInconsistentLength(res);
        }
      }
      await this.uploadStorageRepository.mkdir(dirname(path));

      let checksumBuffer: Buffer | undefined;
      // Flush every part to disk (fsync) before its file is closed, not only the last one: otherwise the server
      // confirms an offset for bytes that may still be only in the memory of the operating system, and after a
      // power loss or a host crash the file can disagree with the offset the client was told. Node runs the fsync
      // before it closes the file, also when the request was cut off (the bytes that arrived are kept), so it is
      // done before `pipe`'s wait settles: before the lock is released and before the answer is sent. Cost: one
      // fsync per request that writes data.
      const writeStream = isDuplicate
        ? this.uploadStorageRepository.createWriteStream(path, { flush: true, highWaterMark: UPLOAD_STREAM_BUFFER })
        : this.uploadStorageRepository.createOrAppendWriteStream(path, {
            flush: true,
            highWaterMark: UPLOAD_STREAM_BUFFER,
          });
      // Only the idle timeout applies: a request that keeps making progress is never cut, however long it takes.
      // The timer frees the upload lock when a client stalls; it does not bound the time a working part may take.
      armUploadRequestTimers(req, {
        idleMs: backup.upload.requestIdleTimeoutMs,
        onExpire: (reason) => this.onRequestCutoff(reason),
      });
      const guard = this.pipe(req, writeStream, contentLength, maxAppendSize);
      if (isComplete) {
        const hash = createHash('sha1');
        req.on('data', (data: Buffer) => hash.update(data));
        writeStream.on('finish', () => (checksumBuffer = hash.digest()));
      }
      try {
        await new Promise((resolve, reject) => writeStream.on('close', resolve).on('error', reject));
      } finally {
        // A creation POST writes the body too (single-request complete upload, conventional upload, and the
        // creation-with-first-part flow), so its bytes are counted like a PATCH's.
        const bytesReceived = (writeStream as Writable & { bytesWritten?: number }).bytesWritten ?? 0;
        this.telemetryRepository.api.addToCounter('immich.uploads.bytes_received', bytesReceived);
      }
      // A start that replaces the file of an existing upload changes it.
      this.mismatches.changed(id);
      // See resumeUpload: the body grew past the cap while it arrived.
      if (guard.tooLarge) {
        res.once('finish', () => req.destroy());
        return this.sendAppendTooLarge(res);
      }
      if (isResumable) {
        this.setCompleteHeader(res, version, uploadComplete);
      }
      if (!isComplete) {
        // The offset is the size of the file this request just wrote, not a fixed 0. A creation request may carry
        // the first part of the file; answered 0, the client would send those bytes again.
        const offset = await this.getCurrentOffset(path);
        res
          .status(201)
          .set('Location', location)
          .setHeader('Upload-Limit', this.getUploadLimits(backup))
          // A new incomplete upload answers its offset, like a resumed part does.
          .setHeader('Upload-Offset', offset.toString())
          .send();
        return;
      }
      if (dto.checksum.compare(checksumBuffer!) !== 0) {
        return await this.sendChecksumMismatch(res, id, path, auth.user.id);
      }

      const completionData = {
        id,
        path,
        fileModifiedAt: assetData.fileModifiedAt,
        ownerId: auth.user.id,
        sharedLink: auth.sharedLink,
        size: uploadLength,
      };
      if (!(await this.onComplete(completionData))) {
        return this.sendAlreadyCompleted(res);
      }
      // The id is also a response header, for clients that cannot read a response body. The JSON body and the
      // status stay as they are.
      res.status(200).setHeader('X-Immich-Asset-Id', id).send({ id });
    });
  }

  async resumeUpload(auth: AuthDto, req: Readable, res: Response, id: string, dto: ResumeUploadDto): Promise<void> {
    // Shared links need `allowUpload`, the same check as the multipart upload in asset-media.service.ts.
    requireUploadAccess(auth);
    // On the list before the first database query, so a request that arrives a millisecond later sees this one
    // instead of overtaking it. Registering aborts nothing: the abort waits for the ownership check below, see
    // confirmRequest.
    const registration = this.registerRequest(id, req);
    this.logger.log(`Resuming upload userId=${auth.user.id} ${JSON.stringify(dto)}`, id);
    const { backup } = await this.getConfig({ withCache: true });
    const { uploadComplete, uploadLength, uploadOffset, contentLength, version } = dto;
    // The size of one part is capped at the value advertised as `max-append-size`. Announced by a header and
    // nothing else, the cap would be cosmetic: a client that ignored it would have its part appended and
    // acknowledged. Answered before any work and before the ownership check, so an oversized part costs one
    // comparison.
    const maxAppendSize = backup.upload.maxAppendSize;
    if (contentLength > maxAppendSize) {
      this.unregisterRequest(id, registration);
      res.once('finish', () => req.destroy());
      return this.sendAppendTooLarge(res);
    }
    this.setCompleteHeader(res, version, false);
    // See cancelUpload. confirmRequest aborts the running request for this id, and only a caller who has the upload
    // gets that far. A shared-link guest finds only the uploads its link started; the check runs before the abort
    // below, so a guest cannot cut the owner's running request either.
    if (!(await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id))) {
      // Whoever arrived in the meantime keeps its place (see unregisterRequest).
      this.unregisterRequest(id, registration);
      return this.sendNoUpload(auth, id, res);
    }
    this.confirmRequest(id, registration, await this.assetUploadRepository.now());
    return this.assetUploadRepository.withUuidLock(id, async () => {
      const completionData = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
      if (!completionData) {
        return this.sendNoUpload(auth, id, res);
      }
      const { fileModifiedAt, path, checksum: providedChecksum, size } = completionData;

      if (uploadLength && size && size !== uploadLength) {
        return this.sendInconsistentLength(res);
      }

      const expectedOffset = await this.getCurrentOffset(path);
      if (expectedOffset !== uploadOffset) {
        return this.sendOffsetMismatch(res, expectedOffset, uploadOffset);
      }

      const newLength = uploadOffset + contentLength;
      // Also bound the write by the length stored when the upload was started, not only by an `Upload-Length`
      // repeated on the PATCH, so a client cannot send more than it declared (and is charged quota for).
      const declaredLength = size ?? uploadLength;
      if (declaredLength !== undefined && newLength > declaredLength) {
        // A 400 refusal with no reason of its own counts as `other`.
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        res.status(400).send('Upload would exceed declared length');
        return;
      }

      // An upload completes only when the file then has the declared length. Rejecting only "more than declared" is
      // not enough: a last part that ends before the declared length would be written and only its checksum
      // compared, and with a matching checksum of the short content the upload would complete with the asset size
      // and the quota charge taken from the declared length. Checked before anything is written: the offset is the
      // size of the file (above) and a body shorter than its Content-Length fails in `pipe`, so `newLength` is the
      // size the file would have. The upload and its file are kept, and the client can send the right part or
      // cancel; the cleanup job has the same rule (removeStaleUpload).
      if (uploadComplete && declaredLength !== undefined && newLength !== declaredLength) {
        return this.sendInconsistentLength(res);
      }

      if (contentLength === 0 && !uploadComplete) {
        res.status(204).setHeader('Upload-Offset', expectedOffset.toString()).send();
        return;
      }

      // An empty completing PATCH on a kept upload whose file has not changed since its last checksum mismatch gets
      // the same kept 460 without reading the file again, and without counting as activity, so a header-only request
      // cannot make the server read the whole file inside the upload lock. Every write, truncate and replacement of
      // the file makes the next completion hash again (see `mismatches.changed`).
      const keepMismatch = dto.resumeRecover === true && backup.upload.resumeRecover;
      if (contentLength === 0 && keepMismatch && this.mismatches.isKnown(id, expectedOffset)) {
        return await this.sendChecksumMismatch(res, id, path, auth.user.id, {
          backup,
          lastActivityAt: completionData.updatedAt,
        });
      }

      // Flush every part to disk, not only the last one (see startUpload).
      const writeStream = this.uploadStorageRepository.createOrAppendWriteStream(path, {
        flush: true,
        highWaterMark: UPLOAD_STREAM_BUFFER,
      });
      // Count a resume: a PATCH that reaches the append path of an existing upload.
      this.telemetryRepository.api.addToCounter('immich.uploads.resumes', 1);
      // Only the idle timeout applies (see startUpload).
      armUploadRequestTimers(req, {
        idleMs: backup.upload.requestIdleTimeoutMs,
        onExpire: (reason) => this.onRequestCutoff(reason),
      });
      const guard = this.pipe(req, writeStream, contentLength, maxAppendSize);
      try {
        await new Promise((resolve, reject) => writeStream.on('close', resolve).on('error', reject));
      } finally {
        // Count the bytes that actually reached the disk, including those of a request that was cut off. The
        // storage repository returns an `fs.WriteStream`, which has `bytesWritten`; `Writable` does not, so the
        // count is read through the narrower type.
        const bytesReceived = (writeStream as Writable & { bytesWritten?: number }).bytesWritten ?? 0;
        this.telemetryRepository.api.addToCounter('immich.uploads.bytes_received', bytesReceived);
        // Bytes may have arrived, so a known mismatch no longer describes the file.
        this.mismatches.changed(id);
        // Record the activity once per request, also when the request was cut off, because the bytes that did
        // arrive stay on disk; the cleanup of stale uploads goes by this time (see
        // AssetUploadRepository.streamStale). A status request (HEAD) does not count. The time is bookkeeping only:
        // a failure is logged and the answer follows the data.
        await this.assetUploadRepository.touch(id, auth.user.id).catch((error: Error) => {
          this.logger.warn(`Could not record activity of upload ${id}: ${error.message}`);
        });
      }
      // A body that outgrew `max-append-size` while it arrived, which an absent or false `Content-Length` lets past
      // the check above. The bytes before the crossing stay on disk, so the client must DELETE and start again; the
      // answer is the same 413 as for an announced oversized part.
      if (guard.tooLarge) {
        res.once('finish', () => req.destroy());
        return this.sendAppendTooLarge(res);
      }
      this.setCompleteHeader(res, version, uploadComplete);
      if (!uploadComplete) {
        try {
          const offset = await this.getCurrentOffset(path);
          res.status(204).setHeader('Upload-Offset', offset.toString()).send();
        } catch {
          this.logger.error(`Failed to get current offset for ${path} after write`);
          res.status(500).send();
        }
        return;
      }

      const checksum = await this.cryptoRepository.hashFile(path);
      if (providedChecksum.compare(checksum) !== 0) {
        // The file and the row are kept only when the completing PATCH opted in and the config allows it; either
        // false keeps the legacy delete. startUpload (single-request complete POST) never keeps, because this path is
        // the only one with a resumable tail. A kept mismatch is remembered at the size of the file, so a repeated
        // completion of the unchanged file is answered without hashing it again, and it is counted: past
        // UPLOAD_MAX_KEPT_MISMATCHES the upload is removed as without recovery, which bounds the cycle "truncate,
        // append, complete" that changes the file each time.
        const keep =
          keepMismatch && this.mismatches.record(id, newLength) <= UPLOAD_MAX_KEPT_MISMATCHES
            ? { backup, lastActivityAt: completionData.updatedAt }
            : undefined;
        return await this.sendChecksumMismatch(res, id, path, auth.user.id, keep);
      }

      if (
        !(await this.onComplete({ id, path, fileModifiedAt, ownerId: auth.user.id, sharedLink: auth.sharedLink, size }))
      ) {
        return this.sendAlreadyCompleted(res);
      }
      // The id is also a response header, for clients that cannot read a response body. The JSON body and the
      // status stay as they are.
      res.status(200).setHeader('X-Immich-Asset-Id', id).send({ id });
    });
  }

  async cancelUpload(auth: AuthDto, assetId: string, res: Response): Promise<void> {
    // Shared links need `allowUpload`, the same check as the multipart upload in asset-media.service.ts.
    requireUploadAccess(auth);
    // Check that the caller has this upload before the running request for the id is aborted. Otherwise anyone who
    // knows the id of another user's upload could cut that user's request again and again while the caller got a
    // 404. A caller without the upload gets the usual answer, without the abort and without waiting for the lock.
    // The check inside the lock stays: the upload can end between the two. The abort itself cannot move inside the
    // lock, because it is what makes the old request give the lock up.
    // The check is scoped to the guest's link, so the abort below never reaches an owner upload.
    if (!(await this.assetUploadRepository.get(assetId, auth.user.id, auth.sharedLink?.id))) {
      return this.sendNoUpload(auth, assetId, res);
    }
    this.abortExistingRequest(assetId, await this.assetUploadRepository.now());
    return this.assetUploadRepository.withUuidLock(assetId, async () => {
      const upload = await this.assetUploadRepository.get(assetId, auth.user.id, auth.sharedLink?.id);
      if (!upload) {
        return this.sendNoUpload(auth, assetId, res);
      }
      await this.onCancel(assetId, upload.path, auth.user.id);
      res.status(204).send();
    });
  }

  // Shorten a kept partial upload to a byte boundary, so an opted-in client can discard a damaged tail and re-append
  // it. The caller states the offset it believes the upload is at; a stale value is answered with the authoritative
  // offset instead of cutting bytes the caller did not see.
  async truncateUpload(auth: AuthDto, res: Response, id: string, dto: TruncateUploadDto): Promise<void> {
    // Shared links need `allowUpload`, the same check as the multipart upload in asset-media.service.ts.
    requireUploadAccess(auth);
    // Every answer from this route is uncacheable, set before any early return.
    res.setHeader('Cache-Control', 'no-store');
    this.logger.verboseFn(() => `Truncating upload ${id} to ${dto.target}`);
    const { backup } = await this.getConfig({ withCache: true });
    // A caller without the upload is answered before the upload lock is taken, so it neither queues behind another
    // request's lock nor delays a real one. The read inside the lock stays and is the one the rest of this route
    // uses: the row can complete, be cancelled or be removed between the two reads.
    const visible = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
    if (!visible) {
      return this.sendNoUpload(auth, id, res);
    }

    return this.assetUploadRepository.withUuidLock(id, async () => {
      // Scoped to the guest's link.
      const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
      if (!upload) {
        return this.sendNoUpload(auth, id, res);
      }

      const { path } = upload;
      const { target, expected } = dto;
      const current = await this.getCurrentOffset(path);
      // A distinct problem type, so a recovering client can tell an out-of-range target from `completed-upload`.
      if (target < 0 || target > current) {
        return this.sendTargetOutOfRange(res, target, current);
      }

      const now = await this.assetUploadRepository.now();
      const sendTruncated = () => {
        res
          .status(204)
          .setHeader('Upload-Offset', target.toString())
          .setHeader('Upload-Limit', this.getUploadLimits(backup, upload.updatedAt, now))
          .send();
      };

      // A retry whose target already equals the current offset still syncs, so a retry after a lost or failed fsync
      // is durable before the 204. No `touch`: nothing changed.
      if (target === current) {
        try {
          await this.uploadStorageRepository.syncFileHandle(path);
        } catch (error: any) {
          this.logger.error(`Failed to sync upload ${id}: ${error.message}`);
          res.status(500).send();
          return;
        }
        return sendTruncated();
      }

      if (expected !== current) {
        return this.sendOffsetMismatch(res, current, expected);
      }

      try {
        await this.uploadStorageRepository.truncateAndSync(path, target);
        // The tail was cut, so a known mismatch no longer describes the file.
        this.mismatches.changed(id);
      } catch (error: any) {
        this.logger.error(`Failed to truncate upload ${id}: ${error.message}`);
        res.status(500).send();
        return;
      }
      // A truncate is activity, so the cleanup window moves with it.
      await this.assetUploadRepository.touch(id, auth.user.id);
      return sendTruncated();
    });
  }

  async getUploadStatus(
    auth: AuthDto,
    res: Response,
    id: string,
    { version, peek }: GetUploadStatusDto,
  ): Promise<void> {
    // Shared links need `allowUpload`, the same check as the multipart upload in asset-media.service.ts.
    requireUploadAccess(auth);
    this.logger.verboseFn(() => `Getting upload status for ${id} with version ${version}`);
    const { backup } = await this.getConfig({ withCache: true });
    // See cancelUpload. HEAD also answers for a completed upload, so the asset counts here. A guest sees its link's
    // uploads and the completed assets its link can reach.
    const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
    const found = upload ?? (await this.getCompletedUpload(auth, id));
    if (!found) {
      res.status(404).send('Asset not found');
      return;
    }
    const now = await this.assetUploadRepository.now();
    // With `x-rufh-peek: ?1` a client watches a running upload without stopping it; a plain HEAD still aborts.
    if (peek) {
      // A peek answers without the upload lock: a PATCH holds that lock while its piece arrives, so waiting for it
      // would answer late or 503 and never observe the running upload. `Upload-Offset` here is the bytes on disk at
      // this moment, a progress reading, not a committed offset; the offset a client resumes from comes from a plain
      // HEAD or from the PATCH answer.
      return this.sendUploadStatus(res, found, upload?.updatedAt, !upload, version, now, backup);
    }
    this.abortExistingRequest(id, now);
    return this.assetUploadRepository.withUuidLock(id, async () => {
      // An unfinished upload is a record in `asset_upload`. When there is none, an asset with this id means the
      // upload completed (the asset keeps the id of the upload).
      const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
      const asset = upload ?? (await this.getCompletedUpload(auth, id));
      if (!asset) {
        res.status(404).send('Asset not found');
        return;
      }

      return this.sendUploadStatus(res, asset, upload?.updatedAt, !upload, version, now, backup);
    });
  }

  // The status answer shared by a plain HEAD (under the upload lock) and a peek (without it).
  private async sendUploadStatus(
    res: Response,
    asset: { path: string; size: number | null },
    lastActivityAt: Date | undefined,
    isComplete: boolean,
    version: number,
    now: Date,
    backup: SystemConfig['backup'],
  ): Promise<void> {
    const offset = await this.getCurrentOffset(asset.path);
    this.setCompleteHeader(res, version, isComplete);
    res.status(204).setHeader('Upload-Offset', offset.toString()).setHeader('Cache-Control', 'no-store');
    const { size } = asset;
    if (size !== null && size > 0) {
      res.setHeader('Upload-Length', size.toString());
    }
    res.setHeader('Upload-Limit', this.getUploadLimits(backup, lastActivityAt, now)).send();
  }

  async getUploadOptions(res: Response, interopVersion?: string): Promise<void> {
    const { backup } = await this.getConfig({ withCache: true });
    // The iOS probe accepts only a 200 and treats 204 as "unclear", while a bare OPTIONS probe requires 204. The
    // status follows the presence of the interop header; the headers and the empty body are the same either way.
    res
      .status(interopVersion === undefined ? 204 : 200)
      .setHeader('Accept-Patch', 'application/partial-upload')
      .setHeader('Upload-Limit', this.getUploadLimits(backup))
      .send();
  }

  @OnJob({ name: JobName.PartialAssetCleanupQueueAll, queue: QueueName.BackgroundTask })
  async removeStaleUploads(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    // maxAgeHours counts from the last data that arrived, not from the start of the upload.
    // The cutoff is computed in the database with `now()`, the same clock that stamps `updatedAt`, so a clock
    // difference between the API host and the database host cannot mark a live upload as stale.
    let jobs: JobItem[] = [];
    const uploads = this.assetUploadRepository.streamStale(config.backup.upload.maxAgeHours);
    for await (const upload of uploads) {
      jobs.push({ name: JobName.PartialAssetCleanup, data: upload });
      if (!(jobs.length >= JOBS_ASSET_PAGINATION_SIZE)) {
        continue;
      }

      await this.jobRepository.queueAll(jobs);
      jobs = [];
    }
    await this.jobRepository.queueAll(jobs);
  }

  @OnJob({ name: JobName.PartialAssetCleanup, queue: QueueName.BackgroundTask })
  removeStaleUpload({ id, ownerId }: JobOf<JobName.PartialAssetCleanup>): Promise<JobStatus> {
    return this.assetUploadRepository.withUuidLock(id, async () => {
      // Staleness is checked in the database inside the lock, with the same clock that stamps `updatedAt`. A PATCH
      // records its activity under the same lock (touch), so when the job holds the lock the time it reads is final;
      // a resume between the listing and the job run returns no row and is skipped. Doing the comparison in the
      // database also avoids clock skew between the API host and the database host.
      const { backup } = await this.getConfig({ withCache: false });
      const upload = await this.assetUploadRepository.getForCleanupJob(id, ownerId, backup.upload.maxAgeHours);
      if (!upload) {
        return JobStatus.Skipped;
      }
      const { checksum, fileModifiedAt, path, size } = upload;
      let isWhole: boolean;
      try {
        const stat = await this.storageRepository.stat(path);
        // Compare the bytes: `===` on two Buffers compares object identity, which is never true for a freshly
        // computed hash, so finished uploads would be cancelled instead of completed.
        isWhole = size === stat.size && checksum.equals(await this.cryptoRepository.hashFile(path));
      } catch (error: any) {
        // A missing file (ENOENT) means the upload is broken and can be removed. Any other failure to read or hash
        // the file is transient (permission, disk, a file being written) and must not delete the whole file; skip it
        // and let the next nightly run retry.
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await this.onCancel(id, path, ownerId);
          return JobStatus.Success;
        }
        this.logger.debugFn(() => `Failed to check upload file ${path}: ${error.message}`);
        return JobStatus.Skipped;
      }
      if (isWhole) {
        // Outside the try, so that an error after the asset was created fails the job and does not end in onCancel,
        // which would delete the file of a finished asset. When an asset with the checksum exists, onComplete has
        // removed the upload already. A rejected completion (the live photo's motion video is missing, foreign or not
        // a video) cannot be repaired by retrying the same job, so the upload is cancelled and its reservation
        // released; other errors still fail the job.
        try {
          await this.completeFromJob({ id, path, fileModifiedAt, ownerId, size });
        } catch (error) {
          if (!(error instanceof BadRequestException)) {
            throw error;
          }
          await this.onCancel(id, path, ownerId);
        }
        return JobStatus.Success;
      }
      await this.onCancel(id, path, ownerId);
      return JobStatus.Success;
    });
  }

  // A job has no request and no link in hand, so it reads the link the upload was started through. A guest upload
  // completes only when that link is still usable, and then with the link, so the asset lands in the link's album or
  // on the link as it would have on the request path; otherwise it is cancelled and its reservation released, so a
  // revoked, expired or upload-disabled link cannot put a file into the owner's library. An owner upload (no link,
  // not started by one) completes as before.
  private async completeFromJob(data: Omit<CompletionData, 'sharedLink'>): Promise<void> {
    const link = await this.assetUploadRepository.getLink(data.id, data.ownerId);
    if (!link?.startedByLink) {
      await this.onComplete(data);
      return;
    }
    if (!link.linkUsable || !link.sharedLinkId) {
      this.logger.warn(`Cancelling upload ${data.id}: its shared link is gone, expired or no longer allows uploads`);
      await this.onCancel(data.id, data.path, data.ownerId);
      return;
    }
    await this.onComplete({ ...data, sharedLink: { id: link.sharedLinkId, albumId: link.albumId } });
  }

  // Finishes a whole file left over by a crash during the final re-hash. The startup pass
  // (AssetUploadBootstrapService) queues this only for a file whose size already equals its stored `Upload-Length`.
  // It reuses the whole-file check and completion path of removeStaleUpload above, but without the staleness
  // filter: the file is known whole and must complete now, not after maxAgeHours.
  @OnJob({ name: JobName.PartialAssetFinalise, queue: QueueName.BackgroundTask })
  finaliseUpload({ id, ownerId }: JobOf<JobName.PartialAssetFinalise>): Promise<JobStatus> {
    return this.assetUploadRepository.withUuidLock(id, async () => {
      const upload = await this.assetUploadRepository.get(id, ownerId);
      if (!upload) {
        return JobStatus.Skipped;
      }
      const { checksum, fileModifiedAt, path, size } = upload;
      let isWhole: boolean;
      try {
        const stat = await this.storageRepository.stat(path);
        isWhole = size === stat.size && checksum.equals(await this.cryptoRepository.hashFile(path));
      } catch (error: any) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await this.onCancel(id, path, ownerId);
          return JobStatus.Success;
        }
        this.logger.debugFn(() => `Failed to finalise upload file ${path}: ${error.message}`);
        return JobStatus.Skipped;
      }
      if (!isWhole) {
        return JobStatus.Skipped;
      }
      // Same rule as removeStaleUpload.
      try {
        await this.completeFromJob({ id, path, fileModifiedAt, ownerId, size });
      } catch (error) {
        if (!(error instanceof BadRequestException)) {
          throw error;
        }
        await this.onCancel(id, path, ownerId);
      }
      return JobStatus.Success;
    });
  }

  async onStart(
    auth: AuthDto,
    { assetData, checksum, uploadLength }: StartUploadDto,
  ): Promise<
    | 'quota-exceeded'
    | 'hidden-conflict'
    | 'too-many-unfinished-uploads'
    | { id: string; path: string; isDuplicate: boolean; isComplete: boolean; updatedAt?: Date }
  > {
    const assetId = this.cryptoRepository.randomUUID();
    const path = getPartialUploadPath(auth.user.id, assetId, extname(assetData.filename));
    const type = mimeTypes.assetType(path);

    if (type === AssetType.Other) {
      // Count the refusal before it becomes the 400.
      this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
        attributes: { reason: 'unsupported-type' },
      });
      throw new BadRequestException(`${assetData.filename} is an unsupported file type`);
    }

    // The legacy live-photo access branch (asset-media.service `uploadAsset`), run here because the start is the only
    // moment the caller's auth is present: the completion may run in a job, long after the request. Checking only
    // the existence, the owner and the type of the video at completion would let a guest link an owner video outside
    // its link, or a Locked one, and then play it through the link as the motion part of its still. Checked before
    // anything is written. An elevated session is not checked again at completion, so a session that expires during
    // a long upload does not fail it.
    if (assetData.livePhotoVideoId) {
      await this.requireLivePhotoAccess(auth, assetData.livePhotoVideoId);
    }

    // The two tables are not linked by a constraint, so ask first whether the file is already an asset. `path` is
    // not used in that case. An asset that appears later is caught when the upload completes.
    const existingAssetId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, checksum);
    if (existingAssetId) {
      return { id: existingAssetId, path, isDuplicate: true, isComplete: true };
    }

    // An unfinished upload is a record in `asset_upload` and becomes an asset only when it is complete (see
    // onComplete), so standard apps, web and CLI never meet it. The record is created before the file, so the
    // integrity check never finds a file that no record names.
    // The create is retried a bounded number of times: the checksum constraint fires when another unfinished upload
    // has the checksum; if that row is gone by the time we look it up (completed or removed between the failed
    // create and this lookup, a TOCTOU), retry the create instead of answering a spurious 500.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.assetUploadRepository.create({
          id: assetId,
          ownerId: auth.user.id,
          checksum,
          size: uploadLength,
          path,
          originalFileName: assetData.filename,
          fileCreatedAt: assetData.fileCreatedAt,
          fileModifiedAt: assetData.fileModifiedAt,
          isFavorite: assetData.isFavorite,
          livePhotoVideoId: assetData.livePhotoVideoId,
          iCloudId: assetData.iCloudId,
          // Held on the record until the asset exists.
          metadata: assetData.metadata,
          visibility: assetData.visibility,
          // The shared link that started the upload, if any.
          sharedLinkId: auth.sharedLink?.id ?? null,
          startedByLink: !!auth.sharedLink,
        });
        // Create reserves the declared size atomically against the quota. Over quota means no row was written and
        // nothing was charged; answered 400, not as an internal error.
        if (result === 'quota-exceeded') {
          return 'quota-exceeded';
        }
        // The caller is at a cap on unfinished uploads or reserved bytes.
        if (result === 'too-many-unfinished-uploads') {
          return 'too-many-unfinished-uploads';
        }
        // The upload now holds its declared bytes.
        this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', uploadLength);
        // A new reservation exists now, so count the start. The duplicate paths above return before this line and
        // are not counted.
        this.telemetryRepository.api.addToCounter('immich.uploads.started', 1);
        // The number of open reservations is not exported as a gauge: the API and microservices workers hold their
        // own registry, so a start lands in one and a job-driven completion or cleanup in the other, and a
        // per-process up/down gauge drifts. The operator reads `SELECT count(*) FROM rufh.asset_upload` instead.
        return { id: assetId, path, isDuplicate: false, isComplete: false };
      } catch (error: any) {
        if (error instanceof BadRequestException) {
          throw error;
        }
        if (!isAssetUploadChecksumConstraint(error)) {
          this.logger.error(`Error creating upload record: ${error.message}`);
          throw new InternalServerErrorException('Error creating asset');
        }

        // A guest is pointed only at an upload its own link started. When the colliding upload is the owner's or
        // another link's, nothing is found here; that case is answered below.
        const duplicate = await this.assetUploadRepository.getByChecksum(auth.user.id, checksum, auth.sharedLink?.id);
        if (duplicate) {
          // Return the existing upload's path, not the freshly generated one: the record keeps its original path, so
          // writing the bytes to a new path would leave it pointing at the truncated partial file. Also return its
          // last activity, so the answer advertises what is left of it.
          return {
            id: duplicate.id,
            path: duplicate.path,
            isDuplicate: true,
            isComplete: false,
            updatedAt: duplicate.updatedAt,
          };
        }
        // A guest collided with an upload it cannot see: the owner's, or another link's. Its address is not the
        // guest's to learn, so the start is refused without one (see startUpload). Only when the owner-wide lookup
        // finds nothing either is this a race, and the create is retried.
        if (auth.sharedLink && (await this.assetUploadRepository.getByChecksum(auth.user.id, checksum))) {
          return 'hidden-conflict';
        }
      }
    }

    // The query log skips this constraint, so this unexpected end is logged here
    this.logger.error('Error creating upload record: duplicate upload not found after 3 attempts');
    throw new InternalServerErrorException('Error locating duplicate for checksum constraint');
  }

  // Returns false when the upload could not become an asset because an asset with the same checksum exists; the
  // upload is removed then and the caller answers "already completed".
  async onComplete({ id, path, fileModifiedAt, ownerId, sharedLink, size }: CompletionData): Promise<boolean> {
    this.logger.log(`Completing upload for asset userId=${ownerId} size=${size}`, id);
    // The multipart path rejects a live photo whose motion video is missing, belongs to someone else or is not a
    // video (asset.util `onBeforeLink`); the resumable path must not drop the pairing silently and answer 200, or the
    // user keeps a still image and the client never knows. Answered 400 and the upload is kept, so the client can
    // send the video and retry, or DELETE to cancel. A client that cannot fix it leaves the row until the nightly
    // cleanup, which cancels it (see removeStaleUpload/finaliseUpload).
    const upload = await this.assetUploadRepository.get(id, ownerId);
    if (upload?.livePhotoVideoId) {
      const motion = await this.assetRepository.getById(upload.livePhotoVideoId);
      if (!motion) {
        // A 400 refusal with no reason of its own counts as `other`.
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException('Live photo video not found');
      }
      if (motion.ownerId !== ownerId) {
        // A 400 refusal with no reason of its own counts as `other`.
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException(`Not found or no ${Permission.AssetUpdate} permission`);
      }
      if (motion.type !== AssetType.Video) {
        // A 400 refusal with no reason of its own counts as `other`.
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException('Live photo video must be a video');
      }
      // A guest upload is checked against its link again: the link must still reach the video and the video must
      // not be Locked. This covers the jobs, which complete with the stored link.
      if (sharedLink) {
        await this.requireLinkLivePhotoAccess(sharedLink.id, ownerId, upload.livePhotoVideoId);
      }
    }
    const type = mimeTypes.assetType(path);
    // The file moves to the path of the asset before the asset row exists, and back when no asset is created, so the
    // asset never names a file that is not there. A crash in between is undone at the next start (bootstrap service).
    const finalPath = getFinalUploadPath(ownerId, id, extname(path));
    await moveUploadFile(this.storageRepository, this.uploadStorageRepository, path, finalPath);
    const moveBack = () =>
      moveUploadFile(this.storageRepository, this.uploadStorageRepository, finalPath, path).catch((error: Error) =>
        this.logger.error(`Failed to move upload ${id} back to ${path}: ${error.message}`),
      );
    let isDuplicate = false;
    const asset = await withRetry(async () => {
      try {
        return await this.assetUploadRepository.complete(id, type, ownerId, sharedLink, finalPath);
      } catch (error: any) {
        // Caught here so that withRetry does not repeat a failure that cannot go away.
        if (!isAssetChecksumConstraint(error)) {
          throw error;
        }
        isDuplicate = true;
      }
    }).catch(async (error: Error) => {
      // A try may have committed before its reply was lost; the file then belongs to that asset. When the lookup fails
      // too, the file stays at the final path, and the next start moves it back if no asset names it.
      const completed = await this.assetUploadRepository.getCompleted(id, ownerId, finalPath);
      if (completed) {
        return completed;
      }
      await moveBack();
      throw error;
    });
    if (!asset) {
      await moveBack();
    }
    if (isDuplicate) {
      // A finished asset with the same checksum appeared while this upload was running (for example a legacy upload
      // of the same file). The upload is removed and the client is told "already completed". The rolled-back
      // completion did not link anything, so link the existing asset like the multipart duplicate does. Only here,
      // where the checksum was verified against the received bytes: the duplicate answer at start relies on the
      // checksum the client declares, so linking there would let a shared-link guest add any asset whose checksum it
      // knows. The checksum is read before the cancel removes the upload; the link runs after it, so a failing link
      // cannot leave the upload behind.
      const upload = sharedLink ? await this.assetUploadRepository.get(id, ownerId) : undefined;
      const existingId = upload && (await this.assetRepository.getUploadAssetIdByChecksum(ownerId, upload.checksum));
      await this.onCancel(id, path, ownerId);
      if (sharedLink && existingId) {
        await this.addToSharedLink(sharedLink, existingId);
      }
      return false;
    }
    if (!asset) {
      // The row was gone by the time `complete` ran (a second completion, or cleanup under the lock), so no asset
      // was created here. Return false so the caller answers already-completed instead of a false 200 that claims an
      // asset id with nothing behind it.
      this.logger.error(`Failed to mark asset ${id} as complete: not found or already completed`);
      return false;
    }

    // Release the declared bytes now that the row is gone. Placed after the false returns above so a duplicate or
    // already-completed path does not double-decrement.
    this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', -size);
    // The upload became an asset, so count the completion. The false returns above do not count.
    this.telemetryRepository.api.addToCounter('immich.uploads.completed', 1);
    // The upload became an asset; its kept mismatch, if any, is forgotten.
    this.mismatches.forget(id);

    // The client's metadata items are written now, with the same upsert the legacy upload uses. Until completion the
    // asset is not a finished asset, so its metadata must not be published to sync early. Placed where the legacy
    // route writes them, right after the asset row and before the file time.
    if (upload?.metadata?.length) {
      const metadata = upload.metadata;
      await this.runEffect('AssetMetadata', id, async () => {
        await this.assetRepository.upsertMetadata(id, metadata);
      });
    }

    // The effects after the commit, in the legacy order and each in its own try. The file time is set first, so the
    // metadata job, which stores the file's mtime as `fileModifiedAt`, cannot read the upload time instead of the
    // client's (legacy: asset-media.service sets it before queueing). The job is queued in a `finally`, so a failure
    // to set the time still leaves it queued. Each announcement has its own try: one shared catch
    // would let a failure in an earlier step drop the later events for good while the client got 200. The asset is
    // committed and cannot be rolled back, so each failure is logged.
    const { livePhotoVideoHidden, ...created } = asset;
    try {
      await withRetry(() => this.storageRepository.utimes(finalPath, new Date(), fileModifiedAt));
    } catch (error: any) {
      this.logger.error(`Failed to set the file time of ${finalPath}: ${error.message ?? error}`);
    } finally {
      const jobData = { name: JobName.AssetExtractMetadata, data: { id, source: 'upload' } } as const;
      try {
        await withRetry(() => this.jobRepository.queue(jobData));
      } catch (error: any) {
        // The asset is already committed, so a queue failure must not answer 500 and make the client re-upload a
        // stored asset. Log and carry on: the upload succeeded, only the metadata job is lost.
        this.logger.error(`Failed to queue metadata job for ${id}: ${error.message ?? error}`);
      }
    }

    // A completion through an album shared link inserts the album row inside the transaction, but nobody is told
    // without this: only the duplicate path emits `AlbumUpdate`, so album members' open sessions would keep showing
    // the old album until a reload. Same payload and lookup as addToSharedLink.
    if (sharedLink?.albumId) {
      await this.runEffect('AlbumUpdate', id, () => this.notifyAlbumUpdate(sharedLink.albumId!));
    }
    await this.runEffect('AssetCreate', id, () => this.eventRepository.emit('AssetCreate', { asset: created }));
    // Announce the hide of the live photo video like asset.util `onBeforeLink`.
    if (livePhotoVideoHidden && created.livePhotoVideoId) {
      const assetId = created.livePhotoVideoId;
      await this.runEffect('AssetHide', id, () => this.eventRepository.emit('AssetHide', { assetId, userId: ownerId }));
    }
    return true;
  }

  // One effect after the commit; a failure is logged and does not stop the next one.
  private async runEffect(name: string, id: string, effect: () => Promise<unknown>): Promise<void> {
    try {
      await effect();
    } catch (error: any) {
      this.logger.error(`Failed to run ${name} after completing upload ${id}: ${error.message ?? error}`);
    }
  }

  // The file goes first, then the record, so a file is never left without a record. The quota reserved at the start
  // is released by `remove`.
  async onCancel(assetId: string, path: string, ownerId: string): Promise<void> {
    this.logger.log(`Cancelling upload for asset userId=${ownerId}`, assetId);
    // Release the declared bytes from the partial-bytes gauge before the row is removed. The row still exists here
    // — every caller holds the upload lock — so its size is read once and subtracted.
    const upload = await this.assetUploadRepository.get(assetId, ownerId);
    if (upload) {
      this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', -upload.size);
    }
    await withRetry(() => this.storageRepository.unlink(path));
    await withRetry(() => this.assetUploadRepository.remove(assetId, ownerId));
    // The upload is gone.
    this.mismatches.forget(assetId);
  }

  // Count and log a request cut off by the idle timer; this is the only cutoff reason.
  private onRequestCutoff(reason: 'idle'): void {
    this.telemetryRepository.api.addToCounter(`immich.uploads.cutoffs.${reason}`, 1);
    this.logger.warn(`Upload request cut off: ${reason} timeout`);
  }

  // A request for an existing upload goes on the list before the first database query of its handler. Without that, a
  // HEAD that arrives 1 ms after a PATCH whose ownership check is still running finds nothing to abort and answers the
  // offset from before that PATCH; and a PATCH that registers late aborts a newer request, because the list is looked
  // up again when the check has passed. Registering aborts nothing, so the ownership check still comes first; the
  // request that was on the list is aborted by confirmRequest.
  private registerRequest(assetId: string, req: Readable): UploadRequestRegistration {
    const previous = this.activeRequests.get(assetId);
    const held = holdUploadRequest(req);
    // 'close' is emitted only once (see pipe), so a request that is already closed is not put on the list: its
    // listener would never take it off again. The request it displaced is still aborted.
    if (!req.closed) {
      this.activeRequests.set(assetId, held);
      // The same restore runs whether the request is taken off the list on its way out of the handler or by its own
      // socket closing first; a caller that never passed the ownership check must not take the request it displaced
      // with it.
      req.on('close', () => this.releaseRequest(assetId, held, previous));
    }
    return { held, previous };
  }

  // The request that was on the list when this one arrived is aborted here, after the ownership check, and never
  // what is on the list now: a request that arrived later has taken its place and must not be cut by this older one.
  // `startTime` and `abortTime` both come from the database clock, so the abort comparison between two API
  // processes never depends on the wall clock of either host.
  private confirmRequest(assetId: string, { held, previous }: UploadRequestRegistration, startTime: Date) {
    held.startTime = startTime;
    if (previous) {
      this.abortHeldRequest(assetId, previous);
      return;
    }
    // only emit if there was no request in this process to abort: another API process may hold one
    this.websocketRepository.serverSend('UploadAbort', { assetId, abortTime: startTime });
  }

  // A caller without the upload leaves the list as it found it, so the request it displaced stays abortable. Itself
  // it aborted nothing (the ownership check comes first). Shared with the close listener, which can run while the
  // ownership check is still going.
  private unregisterRequest(assetId: string, { held, previous }: UploadRequestRegistration) {
    this.releaseRequest(assetId, held, previous);
  }

  // Take a request this caller put on the list off it, and put back the request that request displaced when that
  // one is still open. Only the entry this caller registered is touched: a newer request that has taken its place
  // is left alone.
  private releaseRequest(assetId: string, held: HeldUploadRequest, previous?: HeldUploadRequest) {
    if (this.activeRequests.get(assetId) !== held) {
      return;
    }
    if (previous && !previous.req.closed) {
      this.activeRequests.set(assetId, previous);
      return;
    }
    this.activeRequests.delete(assetId);
  }

  // A request that is still receiving data is cut off; one that is completing is left alone.
  private abortHeldRequest(assetId: string, entry: HeldUploadRequest) {
    if (isUploadCompleting(entry)) {
      return;
    }
    entry.req.destroy();
    if (this.activeRequests.get(assetId) === entry) {
      this.activeRequests.delete(assetId);
    }
  }

  // A HEAD or DELETE puts nothing on the list, so it aborts whatever is there. That request arrived before this one
  // (the list is in arrival order), so it is aborted even while its start time is still missing; no event is sent
  // when something was aborted here.
  private abortExistingRequest(assetId: string, abortTime: Date) {
    const entry = this.activeRequests.get(assetId);
    if (entry) {
      this.abortHeldRequest(assetId, entry);
      return;
    }
    this.websocketRepository.serverSend('UploadAbort', { assetId, abortTime });
  }

  // `maxBytes` is the part cap the server advertises as `max-append-size`. The guard is returned so the caller can
  // answer 413 once the stream has closed; the request is paused rather than destroyed, so the answer can still be
  // written (a destroyed request also ends the response).
  private pipe(req: Readable, writeStream: Writable, size: number, maxBytes?: number) {
    const guard = { tooLarge: false };
    let receivedLength = 0;
    // Sync the file every UPLOAD_SYNC_BYTES as the part arrives. `flush: true` only syncs when the stream closes, so a
    // part that is still arriving could lose everything written since the last close on a host crash. Write callbacks
    // run in order, so once a sync resolves every byte written up to that point is durable. A sync that is slower than
    // the data can leave more unproven; the checksum at completion catches it rather than storing bad bytes.
    let written = 0;
    let synced = 0;
    let syncing = false;
    const syncIfDue = () => {
      if (syncing || Math.floor(written / UPLOAD_SYNC_BYTES) <= Math.floor(synced / UPLOAD_SYNC_BYTES)) {
        return;
      }
      const upTo = written;
      syncing = true;
      this.uploadStorageRepository
        .syncWriteStream(writeStream)
        .then(() => (synced = upTo))
        .catch((error: Error) => this.logger.warn(`Could not sync partial upload data: ${error.message}`))
        .finally(() => (syncing = false));
    };

    req.on('data', (data: Buffer) => {
      if (guard.tooLarge) {
        return;
      }
      receivedLength += data.length;
      if (maxBytes !== undefined && receivedLength > maxBytes) {
        guard.tooLarge = true;
        req.pause();
        writeStream.end();
        return;
      }
      const drained = writeStream.write(data, (error?: Error | null) => {
        if (error) {
          return;
        }
        written += data.length;
        syncIfDue();
      });
      if (drained) {
        return;
      }

      req.pause();
      writeStream.once('drain', () => req.resume());
    });

    const onClose = () => {
      if (!guard.tooLarge && receivedLength < size) {
        // Report the short request only when the write stream has closed. Emitting the error here at once, before
        // `end()`, would reject the caller's wait and release the upload lock while the stream still held data (about
        // 1 MiB, its buffer) and had the file open, so the next request for the upload could read a file size that is
        // too small. The listener goes in front of the caller's, so the wait still rejects with this error instead of
        // resolving on 'close'. The bytes that arrived are kept. A write stream that has already closed (after a
        // write error) never runs the listener: the caller's wait was settled by that error.
        writeStream.prependOnceListener('close', () =>
          writeStream.emit('error', new Error('Request closed before all data received')),
        );
      }
      if (!writeStream.writableEnded) {
        writeStream.end();
      }
    };

    // The request can close while it waits for the upload lock (client gave up, or a newer request for the same
    // asset aborted it). 'close' is only emitted once, so a listener added after that never runs: the write stream
    // would never end and the lock would be held forever. Run the handler ourselves in that case, in a microtask so
    // the caller has attached its listeners to the write stream first.
    if (req.closed) {
      queueMicrotask(onClose);
      return guard;
    }

    req.on('close', onClose);
    return guard;
  }

  private sendInterimResponse({ socket }: Response, location: string, interopVersion: number, limits: string): void {
    if (socket && !socket.destroyed) {
      // Express doesn't understand interim responses, so write directly to socket
      socket.write(
        'HTTP/1.1 104 Upload Resumption Supported\r\n' +
          `Location: ${location}\r\n` +
          `Upload-Limit: ${limits}\r\n` +
          `Upload-Draft-Interop-Version: ${interopVersion}\r\n\r\n`,
      );
    }
  }

  private sendInconsistentLength(res: Response): void {
    // A 400 refusal with no reason of its own counts as `other`.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'other' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#inconsistent-upload-length',
      title: 'inconsistent length values for upload',
    });
  }

  // The declared length is above the largest upload the server takes.
  private sendMaxSizeExceeded(res: Response): void {
    // Count the refusal under one reason for both 413 answers.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-large' },
    });
    res.status(413).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#max-size-exceeded',
      title: 'declared upload length exceeds the max size',
      'max-size': UPLOAD_MAX_SIZE,
    });
  }

  // The part is larger than the `max-append-size` this server advertises in `Upload-Limit`.
  private sendAppendTooLarge(res: Response): void {
    // The same `too-large` reason as a declared length above the max size.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-large' },
    });
    res.status(413).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#max-append-size-exceeded',
      title: 'request body exceeds the max append size',
    });
  }

  // The quota refusal is a protocol problem body, not a Nest exception (`{message, error, statusCode}`), like every
  // other refusal on these routes. The type is what a client should follow; `message` repeats the legacy string so a
  // client that compares it keeps working.
  private sendQuotaExceeded(res: Response): void {
    // Count the refusal.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'quota' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
      title: 'Quota has been exceeded!',
      message: 'Quota has been exceeded!',
    });
  }

  // The caller holds the maximum number of unfinished uploads, or reserved bytes, per user or link. 429 with its own
  // problem type: not 404 or 405, which would switch a client to the legacy upload, not the quota type, which would
  // stop a client's whole run, and not 503, because utils/upload-retry.ts adds `Retry-After` to every 503 and a client
  // would retry after that short wait. No `Retry-After`: the client defers this item to its next run, because the
  // legacy path is only for servers without RUFH; the old reservations that caused the cap age out meanwhile. Sent
  // before any body is read, like the quota refusal.
  private sendTooManyUploads(res: Response): void {
    // Count the refusal.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-many-unfinished' },
    });
    res.status(429).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#too-many-unfinished-uploads',
      title: 'too many unfinished uploads',
    });
  }

  // Same as AssetMediaService.addToSharedLink (kept private there; copied so that no upstream file changes). A link
  // with an album gets the asset in the album and an AlbumUpdate event; a link without one gets it directly.
  private async addToSharedLink(sharedLink: Pick<AuthSharedLink, 'id' | 'albumId'>, assetId: string) {
    if (!sharedLink.albumId) {
      await this.sharedLinkRepository.addAssets(sharedLink.id, [assetId]);
      return;
    }

    const album = await this.albumRepository.getById(sharedLink.albumId);
    if (!album) {
      return;
    }

    await this.albumRepository.addAssetIds(album.id, [assetId]);
    await this.notifyAlbumUpdate(album.id);
  }

  // Shared by the duplicate path above and by a normal completion into an album shared link.
  private async notifyAlbumUpdate(albumId: string) {
    const album = await this.albumRepository.getById(albumId);
    if (!album) {
      return;
    }

    const userIds = album.albumUsers.map(({ user }) => user.id);
    await this.eventRepository.emit('AlbumUpdate', {
      id: album.id,
      userIds,
      recipientIds: userIds,
    });
  }

  private sendAlreadyCompleted(res: Response): void {
    // An already-completed answer is not a failure like the others. Its own reason keeps it visible in the failed
    // counter but filterable: a retried completion or a HEAD/DELETE of a finished upload does not read as an error in
    // the aggregate.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'already-completed' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#completed-upload',
      title: 'upload is already completed',
    });
  }

  // Who may link a video as the motion part of a live photo, as in the legacy upload: through a shared link, a video
  // the link reaches and the link owner owns, never a Locked one; otherwise `asset.update` on the video, which allows
  // a Locked video only to an elevated session.
  private async requireLivePhotoAccess(auth: AuthDto, livePhotoVideoId: string): Promise<void> {
    if (!auth.sharedLink) {
      await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [livePhotoVideoId] });
      return;
    }
    await this.requireLinkLivePhotoAccess(auth.sharedLink.id, auth.user.id, livePhotoVideoId);
  }

  private async requireLinkLivePhotoAccess(sharedLinkId: string, ownerId: string, livePhotoVideoId: string) {
    const ids = new Set([livePhotoVideoId]);
    const [throughLink, owned] = await Promise.all([
      this.accessRepository.asset.checkSharedLinkAccess(sharedLinkId, ids),
      this.accessRepository.asset.checkOwnerAccess(ownerId, ids, false),
    ]);
    if (throughLink.intersection(owned).has(livePhotoVideoId)) {
      return;
    }
    // A 400 refusal with no reason of its own counts as `other`.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'other' },
    });
    throw new BadRequestException(`Not found or no ${Permission.AssetUpdate} permission`);
  }

  // The same conflict as sendIncompleteUpload, for a shared-link guest whose link did not start the colliding
  // upload: 409 with the same problem type, but no `Location` and no `Upload-Offset`. Without it, the scoped lookup
  // finds nothing three times and the start fails with 500.
  private sendHiddenConflict(res: Response): void {
    res.status(409).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#incomplete-upload',
      title: 'an unfinished upload already exists for this file',
    });
  }

  // A second resumable start for the same file points the client at the existing unfinished upload: its address
  // (Location) and how far it got (Upload-Offset). 409 Conflict, because the state of the resource (an upload
  // already exists) conflicts with starting a new one.
  private sendIncompleteUpload(res: Response, location: string, offset: number): void {
    res
      .status(409)
      .contentType('application/problem+json')
      .set('Location', location)
      .setHeader('Upload-Offset', offset.toString())
      .send({
        type: 'https://iana.org/assignments/http-problem-types#incomplete-upload',
        title: 'an unfinished upload already exists for this file',
      });
  }

  // There is no unfinished upload with this id. If an asset has the id, the upload completed (the asset keeps the id
  // of the upload); otherwise it never existed or was removed.
  private async sendNoUpload(auth: AuthDto, id: string, res: Response): Promise<void> {
    const asset = await this.getCompletedUpload(auth, id);
    if (asset) {
      return this.sendAlreadyCompleted(res);
    }
    res.status(404).send('Asset not found');
  }

  // The asset an upload became. For a shared-link guest, only when the link can reach that asset (the album's or the
  // link's own assets, the same rule as every other shared-link read); otherwise a guest HEAD on any owner asset id
  // would answer its size, Locked and trashed ones included. A guest's own finished upload is in the link's album or
  // on the link, so it still answers.
  private async getCompletedUpload(auth: AuthDto, id: string) {
    const asset = await this.assetUploadRepository.getCompletionMetadata(id, auth.user.id);
    if (!asset || !auth.sharedLink) {
      return asset;
    }
    const reachable = await this.accessRepository.asset.checkSharedLinkAccess(auth.sharedLink.id, new Set([id]));
    return reachable.has(id) ? asset : undefined;
  }

  // The requested truncate target is outside the file (negative or past its end). A distinct problem type tells a
  // recovering client this is neither `completed-upload` nor an inconsistent length.
  private sendTargetOutOfRange(res: Response, target: number, current: number): void {
    // A 400 refusal with no reason of its own counts as `other`.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'other' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#target-out-of-range',
      title: 'truncate target is outside the upload',
      target,
      'current-offset': current,
    });
  }

  private sendOffsetMismatch(res: Response, expected: number, actual: number): void {
    res.status(409).contentType('application/problem+json').setHeader('Upload-Offset', expected.toString()).send({
      type: 'https://iana.org/assignments/http-problem-types#mismatching-upload-offset',
      title: 'offset from request does not match offset of resource',
      'expected-offset': expected,
      'provided-offset': actual,
    });
  }

  private async sendChecksumMismatch(
    res: Response,
    assetId: string,
    path: string,
    ownerId: string,
    keep?: { backup: SystemConfig['backup']; lastActivityAt?: Date },
  ) {
    // Count every 460 checksum mismatch, whether the upload is removed or kept for recovery.
    this.telemetryRepository.api.addToCounter('immich.uploads.checksum_failures', 1);
    // And as a failed upload outcome, with both the kept and the removed mismatch counted.
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'checksum-mismatch' },
    });
    if (keep) {
      // The caller opted in, so the file and the row stay and the answer carries the authoritative offset (the size
      // of the file on disk) for a bounded tail rollback. There is no onCancel here; that is what would delete them.
      const offset = await this.getCurrentOffset(path);
      const now = await this.assetUploadRepository.now();
      this.logger.warn(`Keeping upload asset ${assetId} after a checksum mismatch`);
      res
        .status(460)
        .setHeader('Upload-Offset', offset.toString())
        .setHeader('Upload-Complete', '?0')
        .setHeader('Upload-Limit', this.getUploadLimits(keep.backup, keep.lastActivityAt, now))
        .setHeader('Cache-Control', 'no-store')
        .send('File on server does not match provided checksum');
      return;
    }
    this.logger.warn(`Removing upload asset ${assetId} due to checksum mismatch`);
    res.status(460).send('File on server does not match provided checksum');
    return this.onCancel(assetId, path, ownerId);
  }

  private async getCurrentOffset(path: string): Promise<number> {
    try {
      const stat = await this.storageRepository.stat(path);
      return stat.size;
    } catch (error: any) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return 0;
      }
      throw error;
    }
  }

  private setCompleteHeader(res: Response, interopVersion: number | undefined, isComplete: boolean): void {
    if (interopVersion === undefined || interopVersion > 3) {
      res.setHeader('Upload-Complete', isComplete ? '?1' : '?0');
    } else {
      res.setHeader('Upload-Incomplete', isComplete ? '?0' : '?1');
    }
  }

  private getUploadLimits({ upload }: SystemConfig['backup'], lastActivityAt?: Date, now = new Date()) {
    // max-append-size tells a resumable client the largest PATCH the server accepts. For an upload that already
    // exists, max-age is the time it has left, counted from its last activity (the column the cleanup job reads),
    // not the configured lifetime: otherwise a client resuming a day-old upload would be told the full window and
    // could schedule work past the moment the cleanup removes it.
    const maxAge = lastActivityAt
      ? Math.max(0, upload.maxAgeHours * 3600 - Math.floor((now.getTime() - lastActivityAt.getTime()) / 1000))
      : upload.maxAgeHours * 3600;
    // The capability token tells a client that checksum-mismatch recovery is available. Every other token stays
    // byte-identical, so a client that does not know this one ignores it.
    const recover = upload.resumeRecover ? ', resume-recover=?1' : '';
    // A further token tells a client that HEAD can read the status without aborting the request in flight; the peek
    // also does not wait for the upload lock. Always on: the route is built either way, and a client that does not
    // know the token ignores it.
    return `min-size=1, max-age=${maxAge}, max-append-size=${upload.maxAppendSize}${recover}, peek=?1`;
  }
}
