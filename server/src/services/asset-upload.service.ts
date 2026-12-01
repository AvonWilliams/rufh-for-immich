import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { JOBS_ASSET_PAGINATION_SIZE, UPLOAD_MAX_SIZE, UPLOAD_ROLLBACK_BYTES } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AuthSharedLink } from 'src/database.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { GetUploadStatusDto, ResumeUploadDto, StartUploadDto, TruncateUploadDto } from 'src/dtos/asset-upload.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetType, ImmichWorker, JobName, JobStatus, Permission, QueueName, StorageFolder } from 'src/enum.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobItem, JobOf } from 'src/types.js';
import { requireUploadAccess } from 'src/utils/access.js';
import { isAssetChecksumConstraint, isAssetUploadChecksumConstraint } from 'src/utils/database.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { withRetry } from 'src/utils/misc.js';
import {
  HeldUploadRequest,
  UploadRequestRegistration,
  holdUploadRequest,
  isUploadAbortNewer,
  isUploadCompleting,
} from 'src/utils/upload-abort.js';
import { UPLOAD_MAX_KEPT_MISMATCHES, UploadMismatches } from 'src/utils/upload-mismatch.js';
import { armUploadRequestTimers } from 'src/utils/upload-timer.js';

export const MAX_RUFH_INTEROP_VERSION = 8;
// RUFH-FIX [step 141]: per-write buffer for resumable-upload streams, where a part can arrive in large pieces. It is
// not a default for other writers (issue #83).
const UPLOAD_STREAM_BUFFER = 1024 * 1024;
type CompletionData = {
  id: string;
  path: string;
  fileModifiedAt: Date;
  ownerId: string;
  // RUFH-FIX [step 117]: only the id and the album are used; a job has those from the stored link, not a request
  sharedLink?: Pick<AuthSharedLink, 'id' | 'albumId'>;
  // RUFH-BUILD [S10]: the declared length, so the partial-bytes gauge can be released on completion (issue #67).
  size: number;
};

@Injectable()
export class AssetUploadService extends BaseService {
  // This is used to proactively abort previous requests for the same asset
  // when a new one arrives. The previous request still holds the asset lock
  // and will prevent the new request from proceeding until the previous one
  // times out. As normal client behavior will not have concurrent requests,
  // we can assume the previous request has already failed on the client end.
  private activeRequests = new Map<string, HeldUploadRequest>();
  // RUFH-FIX [step 124]: the kept checksum mismatches of each upload, per process (issue #108)
  private mismatches = new UploadMismatches();

  @OnEvent({ name: 'UploadAbort', workers: [ImmichWorker.Api], server: true })
  onUploadAbort({ assetId, abortTime }: ArgOf<'UploadAbort'>) {
    const entry = this.activeRequests.get(assetId);
    if (!entry) {
      return false;
    }
    // RUFH-FIX [step 28]: the body of this request has ended and it is completing (flush, final checksum, creation
    // of the asset): nothing may abort it now, the caller waits for the lock (issue #40). The phase, the reason and
    // the alternatives: utils/upload-abort.ts
    if (isUploadCompleting(entry)) {
      return true;
    }
    // RUFH-FIX [#80]: a request that has not recorded its start time is still in its ownership check; an event from
    // another API process cannot be ordered against it, so it is left alone (it fails its check or waits for the lock).
    // Inside one process a request is ordered by arrival, not by this time (see abortExistingRequest).
    if (!entry.startTime) {
      return true;
    }
    // RUFH-FIX [step 27]: from another API process the time arrives as a string, and `string > Date` is always
    // false, so that request was never aborted (issue #24). The rule and the alternatives: utils/upload-abort.ts
    if (isUploadAbortNewer(abortTime, entry.startTime)) {
      this.abortHeldRequest(assetId, entry);
    }
    return true;
  }

  async startUpload(auth: AuthDto, req: Readable, res: Response, dto: StartUploadDto): Promise<void> {
    // RUFH-FIX [step 8]: shared links need `allowUpload`, same check as the multipart upload in asset-media.service.ts
    requireUploadAccess(auth);
    // RUFH-LOG: info-level lifecycle log (was verbose) so an upload is followable
    // app -> server by grepping the device-asset-id from the asset-data below.
    this.logger.log(`Starting upload userId=${auth.user.id} ${JSON.stringify(dto)}`);
    const { uploadComplete, assetData, uploadLength, contentLength, version } = dto;
    const isComplete = uploadComplete !== false;
    const isResumable = version && uploadComplete !== undefined;
    const { backup } = await this.getConfig({ withCache: true });

    // RUFH-FIX [step 11]: validate the declared length BEFORE onStart. onStart creates the upload record, so rejecting
    // afterwards left an unfinished record behind that a retry then collided with as a "duplicate".
    if (isComplete && uploadLength !== contentLength) {
      return this.sendInconsistentLength(res);
    }

    // RUFH-FIX [step 10]: an incomplete upload may send less than the declared length, never more
    if (!isComplete && contentLength > uploadLength) {
      return this.sendInconsistentLength(res);
    }

    // RUFH-FIX [#87]: a creation request carries the first part, so the cap on one part applies here too; otherwise a
    // client could put the whole file in the start request and never meet the advertised limit. Checked before the
    // upload record exists, so a rejected start leaves nothing behind.
    const maxAppendSize = backup.upload.maxAppendSize;
    if (contentLength > maxAppendSize) {
      res.once('finish', () => req.destroy());
      return this.sendAppendTooLarge(res);
    }

    // RUFH-FIX [step 133]: the declared length is reserved against the owner's usage before any byte arrives, so it
    // must be one the server could ever take. Above the largest upload it is refused before anything is reserved,
    // with its own problem type: not 404 or 405 (the app would switch to the legacy upload) and not the quota type
    // (the app would stop its whole run) (issue #105).
    if (uploadLength > UPLOAD_MAX_SIZE) {
      res.once('finish', () => req.destroy());
      return this.sendMaxSizeExceeded(res);
    }

    const started = await this.onStart(auth, dto);
    // RUFH-FIX [#91]: the quota refusal is the protocol's problem body, not a Nest exception, so every refusal on
    // these routes can be recognised by its `type`. The legacy message is kept inside the body.
    if (started === 'quota-exceeded') {
      return this.sendQuotaExceeded(res);
    }
    // RUFH-FIX [step 116]: the file is already being uploaded by the owner or through another link; a guest is told
    // so, without the address or the offset of that upload (issues #14, #112)
    if (started === 'hidden-conflict') {
      return this.sendHiddenConflict(res);
    }
    // RUFH-FIX [step 119]: the caller already holds the maximum number of unfinished uploads, or bytes, per user or
    // per link; nothing was written and nothing was charged (issue #112)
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
          this.getUploadLimits(backup, started.updatedAt, await this.databaseRepository.now()),
        );
        // RUFH-FIX [#42]: a second resumable start answers 409 with the address and the current offset, so a client
        // that lost the first answer (the 104 does not pass the tunnel, CP-5) can find and resume its own unfinished
        // upload. The offset is the size of the file that already arrived.
        return this.sendIncompleteUpload(res, location, await this.getCurrentOffset(path));
      }
    }

    if (isResumable) {
      this.sendInterimResponse(res, location, version, this.getUploadLimits(backup));
    }

    // RUFH-FIX [#80]: the id of a new upload exists only after onStart, so this request cannot be put on the list
    // before its first query; from this point it takes the place of an older request and aborts it (see
    // registerRequest/confirmRequest).
    const registration = this.registerRequest(id, req);
    this.confirmRequest(id, registration, await this.databaseRepository.now());
    await this.databaseRepository.withUuidLock(id, async () => {
      // conventional upload, check status again with lock acquired before overwriting
      if (isDuplicate) {
        // RUFH-FIX [step 17]: the upload is unfinished as long as its record exists
        const existingUpload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
        if (!existingUpload) {
          return this.sendAlreadyCompleted(res);
        }
        // RUFH-FIX [step 25]: this request replaces the file of an unfinished upload of the same checksum, and the
        // completion below takes the size of the asset and the quota charge from the length stored when THAT upload
        // was started, which was never compared with this request (issue #20). A client could start with a wrong
        // `Upload-Length` and then send the file in one request: checked against the quota with the real length,
        // charged with the stored one. Answered like the other length conflicts, before the file is overwritten;
        // the unfinished upload is kept. Alternative not taken: store the length of this request in the record.
        if (existingUpload.size !== uploadLength) {
          return this.sendInconsistentLength(res);
        }
      }
      await this.storageRepository.mkdir(dirname(path));

      let checksumBuffer: Buffer | undefined;
      // RUFH-FIX [step 24]: flush every part to disk (fsync) before its file is closed, not only the last one
      // (issue #12). `flush` was `isComplete` here and `uploadComplete` in resumeUpload, so the server confirmed an
      // offset for bytes that could still be only in the memory of the operating system; after a power loss or a
      // crash of the host the file could then disagree with the offset the client was told. Node runs the fsync
      // before it closes the file, also when the request was cut off (the bytes that arrived are kept), so it is
      // done before `pipe`'s wait settles: before the lock is released and before the answer is sent. Cost: one
      // fsync per request that writes data. Alternatives not taken: flush only parts above a size or at most every
      // N seconds (a tuning value, and a weaker promise); a setting to turn it off; leave it to the final checksum.
      // RUFH-FIX [step 141]: the 1 MiB stream buffer stays on this path only; other callers use the Node default (#83)
      const writeStream = isDuplicate
        ? this.storageRepository.createWriteStream(path, { flush: true, highWaterMark: UPLOAD_STREAM_BUFFER })
        : this.storageRepository.createOrAppendWriteStream(path, { flush: true, highWaterMark: UPLOAD_STREAM_BUFFER });
      // RUFH-FIX step 85: only the idle timeout applies. A request that keeps making progress is never cut, however
      // long it takes; the timer frees the upload lock when a client stalls, it does not bound a working part (#95).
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
        // RUFH-FIX [step 158]: a creation POST writes the body too (single-request complete upload, conventional
        // upload, and the creation-with-first-part flow), so its bytes are counted like a PATCH's (issue #119)
        const bytesReceived = (writeStream as Writable & { bytesWritten?: number }).bytesWritten ?? 0;
        this.telemetryRepository.api.addToCounter('immich.uploads.bytes_received', bytesReceived);
      }
      // RUFH-FIX [step 124]: a start that replaces the file of an existing upload changes it (issue #108)
      this.mismatches.changed(id);
      // RUFH-FIX [#87]: see resumeUpload: a body that grew past the cap while it arrived
      if (guard.tooLarge) {
        res.once('finish', () => req.destroy());
        return this.sendAppendTooLarge(res);
      }
      if (isResumable) {
        this.setCompleteHeader(res, version, uploadComplete);
      }
      if (!isComplete) {
        // RUFH-FIX [#86]: the offset is the size of the file this request just wrote, not a fixed 0. A creation
        // request may carry the first part of the file; answered "0", the client would send those bytes again.
        const offset = await this.getCurrentOffset(path);
        res
          .status(201)
          .set('Location', location)
          .setHeader('Upload-Limit', this.getUploadLimits(backup))
          // RUFH-FIX [#42]: a new incomplete upload answers its offset, like a resumed part does.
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
      // RUFH-FIX [step 81]: the id is also a response header, for clients that cannot read a response body (issue
      // #92). The JSON body and the status stay as they are.
      res.status(200).setHeader('X-Immich-Asset-Id', id).send({ id });
    });
  }

  async resumeUpload(auth: AuthDto, req: Readable, res: Response, id: string, dto: ResumeUploadDto): Promise<void> {
    // RUFH-FIX [step 8]: shared links need `allowUpload`, same check as the multipart upload in asset-media.service.ts
    requireUploadAccess(auth);
    // RUFH-FIX [#80]: on the list before the first database query, so a request that arrives a millisecond later sees
    // this one instead of overtaking it (issue #80). Registering aborts nothing: that waits for the ownership check
    // below (issue #13), see confirmRequest.
    const registration = this.registerRequest(id, req);
    this.logger.log(`Resuming upload userId=${auth.user.id} ${JSON.stringify(dto)}`, id);
    const { backup } = await this.getConfig({ withCache: true });
    const { uploadComplete, uploadLength, uploadOffset, contentLength, version } = dto;
    // RUFH-FIX [#87]: the size of one part is capped at the value advertised as `max-append-size`. Announced by a
    // header and nothing else, the cap was cosmetic: a client that ignored it had its part appended and acknowledged.
    // Answered before any work, and before the ownership check, so an oversized part costs one comparison.
    const maxAppendSize = backup.upload.maxAppendSize;
    if (contentLength > maxAppendSize) {
      this.unregisterRequest(id, registration);
      res.once('finish', () => req.destroy());
      return this.sendAppendTooLarge(res);
    }
    this.setCompleteHeader(res, version, false);
    // RUFH-FIX [step 22]: see cancelUpload. confirmRequest aborts the running request for this id, and only a caller
    // who has the upload gets that far (issue #13).
    // RUFH-FIX [step 115]: a shared-link guest finds only the uploads its link started (issues #14, #112); the check
    // runs before the abort below, so a guest cannot cut the owner's running request either.
    if (!(await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id))) {
      // RUFH-FIX [#80]: whoever came along in the meantime keeps the place (see unregisterRequest)
      this.unregisterRequest(id, registration);
      return this.sendNoUpload(auth, id, res);
    }
    this.confirmRequest(id, registration, await this.databaseRepository.now());
    return this.databaseRepository.withUuidLock(id, async () => {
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
      // RUFH-FIX [step 10]: also bound the write by the length stored when the upload was started. Before, this only
      // applied when the client repeated Upload-Length on the PATCH, so a client could send more than it declared
      // (and was charged quota for).
      const declaredLength = size ?? uploadLength;
      if (declaredLength !== undefined && newLength > declaredLength) {
        // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        res.status(400).send('Upload would exceed declared length');
        return;
      }

      // RUFH-FIX [step 25]: an upload completes only when the file then has the declared length (issue #20). Only
      // "more than declared" was rejected (step 10); a last part that ended before the declared length was written
      // and only the checksum was compared. The client declares the checksum too, so with the checksum of the short
      // content the upload completed, and the asset size and the quota charge came from the declared length; with
      // another checksum (the "complete" flag on a part that is not the last) the whole upload was deleted (460).
      // Checked before anything is written: the offset is the size of the file (above) and a body shorter than its
      // Content-Length fails in `pipe`, so `newLength` is the size the file would have. The upload and its file are
      // kept, the client can send the right part or cancel; the cleanup job has the same rule (removeStaleUpload).
      // Alternatives not taken: accept the shorter file and correct the size and the quota at completion (a declared
      // length that means nothing); compare the file size after the write (the wrong bytes are appended by then);
      // remove the upload as for a checksum mismatch (see #11).
      if (uploadComplete && declaredLength !== undefined && newLength !== declaredLength) {
        return this.sendInconsistentLength(res);
      }

      if (contentLength === 0 && !uploadComplete) {
        res.status(204).setHeader('Upload-Offset', expectedOffset.toString()).send();
        return;
      }

      // RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
      // RUFH-FIX [step 124]: an empty completing PATCH on a kept upload whose file has not changed since its last
      // checksum mismatch gets the same kept 460 without reading the file again, and without counting as activity, so
      // a header-only request can no longer buy a full read of the file inside the upload lock (issue #108). Every
      // write, truncate and replacement of the file makes the next completion hash again (see `mismatches.changed`).
      const keepMismatch = dto.resumeRecover === true && backup.upload.resumeRecover;
      if (contentLength === 0 && keepMismatch && this.mismatches.isKnown(id, expectedOffset)) {
        return await this.sendChecksumMismatch(res, id, path, auth.user.id, {
          backup,
          lastActivityAt: completionData.updatedAt,
        });
      }

      // RUFH-FIX [step 24]: flush every part to disk, not only the last one (see startUpload)
      // RUFH-FIX [step 141]: the 1 MiB stream buffer stays on this path only (issue #83)
      const writeStream = this.storageRepository.createOrAppendWriteStream(path, {
        flush: true,
        highWaterMark: UPLOAD_STREAM_BUFFER,
      });
      // RUFH-BUILD [S10]: count a resume — a PATCH that writes data to an existing upload (issue #67).
      this.telemetryRepository.api.addToCounter('immich.uploads.resumes', 1);
      // RUFH-FIX step 85: only the idle timeout applies (see startUpload, issue #95).
      armUploadRequestTimers(req, {
        idleMs: backup.upload.requestIdleTimeoutMs,
        onExpire: (reason) => this.onRequestCutoff(reason),
      });
      const guard = this.pipe(req, writeStream, contentLength, maxAppendSize);
      try {
        await new Promise((resolve, reject) => writeStream.on('close', resolve).on('error', reject));
      } finally {
        // RUFH-FIX [step 158]: count the bytes that actually reached the disk, including the ones of a request that
        // was cut off (issue #119). The storage repository returns an `fs.WriteStream`, which has `bytesWritten`;
        // `Writable` does not, so the count is read through the narrower type.
        const bytesReceived = (writeStream as Writable & { bytesWritten?: number }).bytesWritten ?? 0;
        this.telemetryRepository.api.addToCounter('immich.uploads.bytes_received', bytesReceived);
        // RUFH-FIX [step 124]: bytes may have arrived, so a known mismatch no longer describes the file (issue #108)
        this.mismatches.changed(id);
        // RUFH-FIX [step 21]: record the activity, once per request and also when the request was cut off, because
        // the bytes that did arrive stay on disk. The cleanup of stale uploads goes by this time (see
        // AssetUploadRepository.streamStale for the alternative). A status request (HEAD) does not count.
        // RUFH-FIX step 66: the time is bookkeeping only; a failure is logged and the answer follows the data (issue #46).
        await this.assetUploadRepository.touch(id, auth.user.id).catch((error: Error) => {
          this.logger.warn(`Could not record activity of upload ${id}: ${error.message}`);
        });
      }
      // RUFH-FIX [#87]: a body that outgrew `max-append-size` while it arrived, which an absent or false
      // `Content-Length` lets past the check above. The bytes before the crossing stay on disk, so the client must
      // DELETE and start again; the answer is the same 413 as for an announced oversized part.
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
        // RUFH-FIX [step 100]: keep the file and the row only when the completing PATCH opted in AND the config
        // allows it (issue #103). Either false keeps the legacy delete. startUpload (single-request complete POST)
        // never keeps, because this path is the only one with a resumable tail.
        // RUFH-FIX [step 124]: a kept mismatch is remembered at the size of the file, so a repeated completion of the
        // unchanged file is answered without hashing it again (issue #108)
        // RUFH-FIX [step 125]: and counted. Past UPLOAD_MAX_KEPT_MISMATCHES the upload is removed as without recovery,
        // which bounds the cycle "truncate, append, complete" that changes the file each time (issue #108).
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
      // RUFH-FIX [step 81]: the id is also a response header, for clients that cannot read a response body (issue
      // #92). The JSON body and the status stay as they are.
      res.status(200).setHeader('X-Immich-Asset-Id', id).send({ id });
    });
  }

  async cancelUpload(auth: AuthDto, assetId: string, res: Response): Promise<void> {
    // RUFH-FIX [step 8]: shared links need `allowUpload`, same check as the multipart upload in asset-media.service.ts
    requireUploadAccess(auth);
    // RUFH-FIX [step 22]: check that the caller has this upload BEFORE the running request for the id is aborted.
    // The abort ran first, so anyone who knew the id of another user's upload could cut that user's request again
    // and again (the caller got 404, the owner's request was already destroyed). A caller without the upload gets
    // the answer it got before, now without the abort and without waiting for the lock. The check inside the lock
    // stays: the upload can end between the two. The abort itself cannot move into the lock, it is what makes the
    // old request give the lock up. Alternative not taken: keep the owner with the active request and send the
    // caller's user id in the `UploadAbort` event (no extra query, but it changes the event payload).
    // RUFH-FIX [step 115]: scoped to the guest's link, so the abort below never reaches an owner upload (#14, #112)
    if (!(await this.assetUploadRepository.get(assetId, auth.user.id, auth.sharedLink?.id))) {
      return this.sendNoUpload(auth, assetId, res);
    }
    this.abortExistingRequest(assetId, await this.databaseRepository.now());
    return this.databaseRepository.withUuidLock(assetId, async () => {
      const upload = await this.assetUploadRepository.get(assetId, auth.user.id, auth.sharedLink?.id);
      if (!upload) {
        return this.sendNoUpload(auth, assetId, res);
      }
      await this.onCancel(assetId, upload.path, auth.user.id);
      res.status(204).send();
    });
  }

  // RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
  // RUFH-FIX [step 105]: shorten a kept partial upload to a byte boundary, so an opted-in client can discard a damaged
  // tail and re-append it (issue #104). The caller states the offset it believes the upload is at; a stale value is
  // answered with the authoritative offset instead of cutting bytes the caller did not see.
  async truncateUpload(auth: AuthDto, res: Response, id: string, dto: TruncateUploadDto): Promise<void> {
    // RUFH-FIX [step 8]: shared links need `allowUpload`, same check as the multipart upload in asset-media.service.ts
    requireUploadAccess(auth);
    // RUFH-FIX [step 105]: every answer from this route is uncacheable (plan §3.3), set before any early return.
    res.setHeader('Cache-Control', 'no-store');
    this.logger.verboseFn(() => `Truncating upload ${id} to ${dto.target}`);
    const { backup } = await this.getConfig({ withCache: true });
    // RUFH-FIX [step 150]: a caller without the upload is answered before the upload lock is taken, so it neither
    // queues behind another request's lock nor delays a real one (issue #123). The read inside the lock stays and is
    // the one the rest of this route uses: the row can complete, be cancelled or be removed between the two reads.
    const visible = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
    if (!visible) {
      return this.sendNoUpload(auth, id, res);
    }

    return this.databaseRepository.withUuidLock(id, async () => {
      // RUFH-FIX [step 115]: scoped to the guest's link (issues #14, #112)
      const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
      if (!upload) {
        return this.sendNoUpload(auth, id, res);
      }

      const { path } = upload;
      const { target, expected } = dto;
      const current = await this.getCurrentOffset(path);
      // RUFH-FIX [step 105]: a distinct problem type, so a recovering client can tell an out-of-range target from
      // `completed-upload` (issue #104).
      if (target < 0 || target > current) {
        return this.sendTargetOutOfRange(res, target, current);
      }

      const now = await this.databaseRepository.now();
      const sendTruncated = () => {
        res
          .status(204)
          .setHeader('Upload-Offset', target.toString())
          .setHeader('Upload-Limit', this.getUploadLimits(backup, upload.updatedAt, now))
          .send();
      };

      // RUFH-FIX [step 105]: a retry whose target already equals the current offset still syncs, so a retry after a
      // lost or failed fsync is durable before the 204. No `touch`: nothing changed.
      if (target === current) {
        try {
          await this.storageRepository.syncFileHandle(path);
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
        await this.storageRepository.truncateAndSync(path, target);
        // RUFH-FIX [step 124]: the tail was cut, so a known mismatch no longer describes the file (issue #108)
        this.mismatches.changed(id);
      } catch (error: any) {
        this.logger.error(`Failed to truncate upload ${id}: ${error.message}`);
        res.status(500).send();
        return;
      }
      // RUFH-FIX [step 21]: a truncate is activity, so the cleanup window moves with it (issue #104).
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
    // RUFH-FIX [step 8]: shared links need `allowUpload`, same check as the multipart upload in asset-media.service.ts
    requireUploadAccess(auth);
    this.logger.verboseFn(() => `Getting upload status for ${id} with version ${version}`);
    const { backup } = await this.getConfig({ withCache: true });
    // RUFH-FIX [step 22]: see cancelUpload. HEAD also answers for a completed upload, so the asset counts here.
    // RUFH-FIX [step 115]: a guest sees its link's uploads and the completed assets its link can reach (#14, #112)
    const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
    const found = upload ?? (await this.getCompletedUpload(auth, id));
    if (!found) {
      res.status(404).send('Asset not found');
      return;
    }
    const now = await this.databaseRepository.now();
    // RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
    // RUFH-FIX [step 143]: with `x-rufh-peek: ?1` a client watches a running upload without stopping it; a plain HEAD
    // still aborts, as it did (issue #102)
    if (peek) {
      // RUFH-FIX [step 146]: a peek answers without the upload lock. A PATCH holds that lock while its piece arrives,
      // so waiting for it would answer late or 503 and never observe the running upload. `Upload-Offset` here is the
      // bytes on disk at this moment, a progress reading, not a committed offset: a client takes the offset it
      // resumes from from a plain HEAD or from the PATCH answer.
      return this.sendUploadStatus(res, found, upload?.updatedAt, !upload, version, now, backup);
    }
    this.abortExistingRequest(id, now);
    return this.databaseRepository.withUuidLock(id, async () => {
      // RUFH-FIX [step 17]: an unfinished upload is a record in `asset_upload`. When there is none, an asset with
      // this id means the upload completed (the asset keeps the id of the upload).
      const upload = await this.assetUploadRepository.get(id, auth.user.id, auth.sharedLink?.id);
      const asset = upload ?? (await this.getCompletedUpload(auth, id));
      if (!asset) {
        res.status(404).send('Asset not found');
        return;
      }

      return this.sendUploadStatus(res, asset, upload?.updatedAt, !upload, version, now, backup);
    });
  }

  // RUFH-FIX [step 146]: the status answer shared by a plain HEAD (under the upload lock) and a peek (without it)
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
    // RUFH-FIX [step 82]: the iOS probe accepts only a 200 and treats 204 as "unclear", while our own app probe
    // sends a bare OPTIONS and requires 204 (issue #93). The status follows the presence of the interop header;
    // the headers and the empty body are the same either way.
    res
      .status(interopVersion === undefined ? 204 : 200)
      .setHeader('Accept-Patch', 'application/partial-upload')
      .setHeader('Upload-Limit', this.getUploadLimits(backup))
      .send();
  }

  @OnJob({ name: JobName.PartialAssetCleanupQueueAll, queue: QueueName.BackgroundTask })
  async removeStaleUploads(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    // RUFH-FIX [step 21]: maxAgeHours counts from the last data that arrived, not from the start of the upload.
    // RUFH-FIX [#53]: the cutoff is computed in the database with `now()`, the same clock that stamps `updatedAt`, so
    // a clock difference between the API host and the database host cannot mark a live upload as stale.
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
    return this.databaseRepository.withUuidLock(id, async () => {
      // RUFH-FIX [step 33, #53]: the staleness is checked in the database inside the lock, with the same clock that
      // stamps `updatedAt`. A PATCH records its activity under the same lock (touch), so when the job holds the lock
      // the time it reads is final; a resume between the listing and the job run returns no row and is skipped
      // (issue #45). Doing the comparison in the database also removes the API-host-vs-database clock skew (issue #53).
      const { backup } = await this.getConfig({ withCache: false });
      const upload = await this.assetUploadRepository.getForCleanupJob(id, ownerId, backup.upload.maxAgeHours);
      if (!upload) {
        return JobStatus.Skipped;
      }
      const { checksum, fileModifiedAt, path, size } = upload;
      let isWhole: boolean;
      try {
        const stat = await this.storageRepository.stat(path);
        // RUFH-FIX [step 12]: compare the bytes. `===` on two Buffers compares object identity, which is never true for
        // the freshly computed hash, so finished uploads were always cancelled instead of completed.
        isWhole = size === stat.size && checksum.equals(await this.cryptoRepository.hashFile(path));
      } catch (error: any) {
        // RUFH-FIX [#60]: a missing file (ENOENT) means the upload is broken and can be removed. Any other failure to
        // read or hash the file is transient (permission, disk, a file being written) and must not delete the whole
        // file; skip it and let the next nightly run retry.
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await this.onCancel(id, path, ownerId);
          return JobStatus.Success;
        }
        this.logger.debugFn(() => `Failed to check upload file ${path}: ${error.message}`);
        return JobStatus.Skipped;
      }
      if (isWhole) {
        // RUFH-FIX [step 17]: outside the try, so that an error after the asset was created fails the job and does
        // not end in onCancel, which would delete the file of a finished asset. When an asset with the checksum
        // exists, onComplete has removed the upload already.
        // RUFH-FIX [#88]: a rejected completion (the live photo's motion video is missing, foreign or not a video)
        // cannot be repaired by retrying the same job, so the upload is cancelled and its reservation released. Other
        // errors still fail the job, as above.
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

  // RUFH-FIX [step 117]: a job has no request and no link in hand, so it reads the link the upload was started through.
  // A guest upload completes only when that link is still usable, and then with the link, so the asset lands in the
  // link's album or on the link as it would have on the request path; otherwise it is cancelled and its reservation
  // released, so a revoked, expired or upload-disabled link can no longer put a file into the owner's library (issues
  // #107, #112). An owner upload (no link, not started by one) completes as before.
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

  // RUFH-BUILD [S7]: finishes a whole file left over by a crash during the final re-hash (issue #66). The startup
  // round-down (AssetUploadBootstrapService) queues this only for a file whose size already equals its stored
  // Upload-Length. It reuses the whole-file check and completion path of removeStaleUpload above, but without the
  // staleness filter: the file is known whole and must complete now, not after maxAgeHours.
  @OnJob({ name: JobName.PartialAssetFinalise, queue: QueueName.BackgroundTask })
  finaliseUpload({ id, ownerId }: JobOf<JobName.PartialAssetFinalise>): Promise<JobStatus> {
    return this.databaseRepository.withUuidLock(id, async () => {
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
      // RUFH-FIX [#88]: same rule as removeStaleUpload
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
    const folder = StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, assetId);
    const extension = extname(assetData.filename);
    const path = join(folder, `${assetId}${extension}`);
    const type = mimeTypes.assetType(path);

    if (type === AssetType.Other) {
      // RUFH-FIX [step 158]: count the refusal before it becomes the 400 (issue #119)
      this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
        attributes: { reason: 'unsupported-type' },
      });
      throw new BadRequestException(`${assetData.filename} is an unsupported file type`);
    }

    // RUFH-FIX [step 128]: the legacy live-photo access branch (asset-media.service `uploadAsset`), run here because
    // the start is the only moment the caller's auth is present: the completion may run in a job, long after the
    // request (issue #106). Before, only the existence, the owner and the type of the video were checked, at
    // completion, so a guest could link an owner video outside its link, or a Locked one, and then play it through the
    // link as the motion part of its still. Checked before anything is written. An elevated session is not checked
    // again at completion, so a session that expires during a long upload does not fail it.
    if (assetData.livePhotoVideoId) {
      await this.requireLivePhotoAccess(auth, assetData.livePhotoVideoId);
    }

    // RUFH-FIX [step 17]: the two tables are not linked by a constraint, so ask first whether the file is already an
    // asset. `path` is not used in that case. An asset that appears later is caught when the upload completes.
    const existingAssetId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, checksum);
    if (existingAssetId) {
      return { id: existingAssetId, path, isDuplicate: true, isComplete: true };
    }

    // RUFH-FIX [step 17]: an unfinished upload is a record in `asset_upload` and becomes an asset only when it is
    // complete (see onComplete), so standard apps, web and CLI never meet it (issue #1). The record is created before
    // the file, so the integrity check never finds a file that no record names.
    // Alternatives not taken: keep it in `asset` with status `partial` and filter every query, event and job (the
    // original PR; build-plan document, S5); let a standard upload replace the partial, or complete it in place; hide
    // partials from the duplicate checks and answer 409; leave partials out of the unique checksum index; count a
    // partial as a duplicate only while it was recently active; only shorten the cleanup window.
    // RUFH-FIX [#61]: bounded retry of the create. The checksum constraint fires when another unfinished upload has the
    // checksum; if that row is gone by the time we look it up (completed or removed between the failed create and this
    // lookup, a TOCTOU), retry the create instead of answering a spurious 500.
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
          // RUFH-FIX [step 144]: held on the record until the asset exists (issue #69)
          metadata: assetData.metadata,
          visibility: assetData.visibility,
          // RUFH-FIX [step 114]: the shared link that starts the upload, if any (issue #112, fix (a))
          sharedLinkId: auth.sharedLink?.id ?? null,
          startedByLink: !!auth.sharedLink,
        });
        // RUFH-BUILD [quota-reserve-at-start]: create reserves the declared size atomically against the quota (issue
        // #25). Over quota means no row was written and nothing was charged; answered 400, not as an internal error.
        if (result === 'quota-exceeded') {
          return 'quota-exceeded';
        }
        // RUFH-FIX [step 119]: the caller is at a cap on unfinished uploads or reserved bytes (issue #112)
        if (result === 'too-many-unfinished-uploads') {
          return 'too-many-unfinished-uploads';
        }
        // RUFH-BUILD [S10]: the upload now holds its declared bytes (issue #67).
        this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', uploadLength);
        // RUFH-FIX [step 158]: a new reservation exists now, so count the start (issue #119). The duplicate paths above
        // return before this line and are not counted.
        this.telemetryRepository.api.addToCounter('immich.uploads.started', 1);
        // RUFH-FIX [step 158]: the number of open reservations is not exported as a gauge: the API and microservices
        // workers hold their own registry, so a start lands in one and a job-driven completion or cleanup in the other,
        // and a per-process up/down gauge drifts. The operator reads `SELECT count(*) FROM asset_upload` instead.
        return { id: assetId, path, isDuplicate: false, isComplete: false };
      } catch (error: any) {
        if (error instanceof BadRequestException) {
          throw error;
        }
        if (!isAssetUploadChecksumConstraint(error)) {
          this.logger.error(`Error creating upload record: ${error.message}`);
          throw new InternalServerErrorException('Error creating asset');
        }

        // RUFH-FIX [step 115]: a guest is pointed only at an upload its own link started (issues #14, #112). When the
        // colliding upload is the owner's or another link's, nothing is found here; the answer for that case is the
        // next step's.
        const duplicate = await this.assetUploadRepository.getByChecksum(auth.user.id, checksum, auth.sharedLink?.id);
        if (duplicate) {
          // RUFH-FIX [step 9]: return the existing upload's path, not the freshly generated one. The record keeps its
          // original path, so writing the bytes to a new path would leave it pointing at the truncated partial file.
          // RUFH-FIX [#16]: the last activity of the existing upload, so its answer advertises what is left of it
          return {
            id: duplicate.id,
            path: duplicate.path,
            isDuplicate: true,
            isComplete: false,
            updatedAt: duplicate.updatedAt,
          };
        }
        // RUFH-FIX [step 116]: a guest collided with an upload it cannot see: the owner's, or another link's (issues
        // #14, #112). Its address is not the guest's to learn, so the start is refused without one (see startUpload).
        // Only when the owner-wide lookup finds nothing either is this the race of #61, and the create is retried.
        if (auth.sharedLink && (await this.assetUploadRepository.getByChecksum(auth.user.id, checksum))) {
          return 'hidden-conflict';
        }
      }
    }

    // RUFH-FIX step 67: the query log skips this constraint (issue #50), so this unexpected end is logged here
    this.logger.error('Error creating upload record: duplicate upload not found after 3 attempts');
    throw new InternalServerErrorException('Error locating duplicate for checksum constraint');
  }

  // RUFH-FIX [step 17]: returns false when the upload could not become an asset because an asset with the same
  // checksum exists; the upload is removed then and the caller answers "already completed".
  async onComplete({ id, path, fileModifiedAt, ownerId, sharedLink, size }: CompletionData): Promise<boolean> {
    this.logger.log(`Completing upload for asset userId=${ownerId} size=${size}`, id);
    // RUFH-FIX [#88]: the multipart path rejects a live photo whose motion video is missing, belongs to someone else
    // or is not a video (asset.util `onBeforeLink`); the resumable path dropped the pairing silently and answered 200,
    // so the user kept a still image and the client never knew. Answered 400 and the upload is kept, so the client can
    // send the video and retry, or DELETE to cancel. A client that cannot fix it leaves the row until the nightly
    // cleanup, which now cancels it (see removeStaleUpload/finaliseUpload).
    const upload = await this.assetUploadRepository.get(id, ownerId);
    if (upload?.livePhotoVideoId) {
      const motion = await this.assetRepository.getById(upload.livePhotoVideoId);
      if (!motion) {
        // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException('Live photo video not found');
      }
      if (motion.ownerId !== ownerId) {
        // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException(`Not found or no ${Permission.AssetUpdate} permission`);
      }
      if (motion.type !== AssetType.Video) {
        // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
        this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
          attributes: { reason: 'other' },
        });
        throw new BadRequestException('Live photo video must be a video');
      }
      // RUFH-FIX [step 128]: a guest upload is checked against its link again: the link must still reach the video
      // and the video must not be Locked. This covers the jobs, which complete with the stored link, and an upload
      // started before the start check existed (issue #106).
      if (sharedLink) {
        await this.requireLinkLivePhotoAccess(sharedLink.id, ownerId, upload.livePhotoVideoId);
      }
    }
    const type = mimeTypes.assetType(path);
    let isDuplicate = false;
    const asset = await withRetry(async () => {
      try {
        return await this.assetUploadRepository.complete(id, type, ownerId, sharedLink);
      } catch (error: any) {
        // RUFH-FIX [step 17]: caught here so that withRetry does not repeat a failure that cannot go away
        if (!isAssetChecksumConstraint(error)) {
          throw error;
        }
        isDuplicate = true;
      }
    });
    if (isDuplicate) {
      // RUFH-FIX [step 17]: a finished asset with the same checksum appeared while this upload was running (for
      // example a legacy upload of the same file). The upload is removed and the client is told "already completed".
      // Not possible in the original PR and the build-plan document, where the legacy upload is told "duplicate"
      // instead (issue #1).
      // RUFH-FIX step 59: the rolled-back completion did not link anything, so link the existing asset like the
      // multipart duplicate does (issue #74). Only here, where the checksum was verified against the received bytes:
      // the duplicate answer at start relies on the checksum the client declares, so linking there would let a
      // shared-link guest add any asset whose checksum it knows. The checksum is read before the cancel removes the
      // upload; the link runs after it, so a failing link cannot leave the upload behind.
      const upload = sharedLink ? await this.assetUploadRepository.get(id, ownerId) : undefined;
      const existingId = upload && (await this.assetRepository.getUploadAssetIdByChecksum(ownerId, upload.checksum));
      await this.onCancel(id, path, ownerId);
      if (sharedLink && existingId) {
        await this.addToSharedLink(sharedLink, existingId);
      }
      return false;
    }
    if (!asset) {
      // RUFH-FIX [#58]: the row was gone by the time `complete` ran (a second completion, or cleanup under the lock),
      // so no asset was created here. Return false so the caller answers already-completed instead of a false 200 that
      // claims an asset id with nothing behind it.
      this.logger.error(`Failed to mark asset ${id} as complete: not found or already completed`);
      return false;
    }

    // RUFH-BUILD [S10]: release the declared bytes now that the row is gone (issue #67). Placed after the false
    // returns above so a duplicate or already-completed path does not double-decrement.
    this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', -size);
    // RUFH-FIX [step 158]: the upload became an asset, so count the completion (issue #119). The false returns above
    // do not count.
    this.telemetryRepository.api.addToCounter('immich.uploads.completed', 1);
    // RUFH-FIX [step 124]: the upload became an asset (issue #108)
    this.mismatches.forget(id);

    // RUFH-FIX [step 144]: the client's metadata items are written now, with the same upsert the legacy upload uses
    // (issue #69). Until completion the asset is not a finished asset, so its metadata must not be published to sync
    // early. Placed where the legacy route writes them, right after the asset row and before the file time.
    if (upload?.metadata?.length) {
      const metadata = upload.metadata;
      await this.runEffect('AssetMetadata', id, async () => {
        await this.assetRepository.upsertMetadata(id, metadata);
      });
    }

    // RUFH-FIX [step 132]: the effects after the commit, in the legacy order and each in its own try (issue #109).
    // The file time is set first, so the metadata job, which stores the file's mtime as `fileModifiedAt`, cannot read
    // the upload time instead of the client's (legacy: asset-media.service sets it before queueing). The job is queued
    // in a `finally`, so a failure or a crash while setting the time still leaves it queued (#59). Each announcement
    // has its own try: before, one shared catch made a failure in an earlier step drop the later events for good,
    // while the client got 200. The asset is committed and cannot be rolled back (#96), so each failure is logged.
    const { livePhotoVideoHidden, ...created } = asset;
    try {
      await withRetry(() => this.storageRepository.utimes(path, new Date(), fileModifiedAt));
    } catch (error: any) {
      this.logger.error(`Failed to set the file time of ${path}: ${error.message ?? error}`);
    } finally {
      const jobData = { name: JobName.AssetExtractMetadata, data: { id, source: 'upload' } } as const;
      try {
        await withRetry(() => this.jobRepository.queue(jobData));
      } catch (error: any) {
        // RUFH-FIX [#96]: the asset is already committed, so a queue failure must not answer 500 and make the client
        // re-upload a stored asset. Log and carry on: the upload succeeded, only the metadata job is lost.
        this.logger.error(`Failed to queue metadata job for ${id}: ${error.message ?? error}`);
      }
    }

    // RUFH-FIX [#89]: a completion through an album shared link inserts the album row inside the transaction, but
    // nobody was told: only the duplicate path emitted `AlbumUpdate`, so album members' open sessions kept showing
    // the old album until a reload. Same payload and look-up as addToSharedLink.
    if (sharedLink?.albumId) {
      await this.runEffect('AlbumUpdate', id, () => this.notifyAlbumUpdate(sharedLink.albumId!));
    }
    await this.runEffect('AssetCreate', id, () => this.eventRepository.emit('AssetCreate', { asset: created }));
    // RUFH-FIX step 60: announce the hide of the live photo video like asset.util `onBeforeLink` (issue #75)
    if (livePhotoVideoHidden && created.livePhotoVideoId) {
      const assetId = created.livePhotoVideoId;
      await this.runEffect('AssetHide', id, () => this.eventRepository.emit('AssetHide', { assetId, userId: ownerId }));
    }
    return true;
  }

  // RUFH-FIX [step 132]: one effect after the commit; a failure is logged and does not stop the next one (issue #109)
  private async runEffect(name: string, id: string, effect: () => Promise<unknown>): Promise<void> {
    try {
      await effect();
    } catch (error: any) {
      this.logger.error(`Failed to run ${name} after completing upload ${id}: ${error.message ?? error}`);
    }
  }

  // RUFH-FIX [step 17]: the file goes first, then the record, so a file is never left without a record. The quota
  // reserved at the start is released by `remove`.
  async onCancel(assetId: string, path: string, ownerId: string): Promise<void> {
    this.logger.log(`Cancelling upload for asset userId=${ownerId}`, assetId);
    // RUFH-BUILD [S10]: release the declared bytes from the partial-bytes gauge before the row is removed (issue #67).
    // The row still exists here — every caller holds the upload lock — so its size is read once and subtracted.
    const upload = await this.assetUploadRepository.get(assetId, ownerId);
    if (upload) {
      this.telemetryRepository.api.addToGauge('immich.uploads.partial_bytes', -upload.size);
    }
    await withRetry(() => this.storageRepository.unlink(path));
    await withRetry(() => this.assetUploadRepository.remove(assetId, ownerId));
    // RUFH-FIX [step 124]: the upload is gone (issue #108)
    this.mismatches.forget(assetId);
  }

  // RUFH-BUILD [S10]: count and log a request cut off by the S2 idle timer (issue #67). RUFH-FIX step 85: this is the
  // only cutoff reason (issue #95).
  private onRequestCutoff(reason: 'idle'): void {
    this.telemetryRepository.api.addToCounter(`immich.uploads.cutoffs.${reason}`, 1);
    this.logger.warn(`Upload request cut off: ${reason} timeout`);
  }

  // RUFH-FIX [#80]: the request goes on the list before the first database query of its handler (issue #80). Without
  // that, a HEAD that arrives 1 ms after a PATCH whose ownership check is still running finds nothing to abort and
  // answers the offset from before that PATCH; and a PATCH that registers late aborts a newer request, because the
  // list is looked up again when the check has passed. Registering aborts nothing, so the ownership check still comes
  // first (issue #13); the request that was on the list is aborted by confirmRequest.
  private registerRequest(assetId: string, req: Readable): UploadRequestRegistration {
    const previous = this.activeRequests.get(assetId);
    const held = holdUploadRequest(req);
    // RUFH-FIX step 68: 'close' is emitted only once (see pipe), so a request that is already closed is not put on the
    // list: its listener would never take it off again (issue #47). The request it displaced is still aborted.
    if (!req.closed) {
      this.activeRequests.set(assetId, held);
      // RUFH-FIX [step 151]: the same restore runs whether the request is taken off the list on its way out of the
      // handler or by its own socket closing first; a caller that never passed the ownership check must not take the
      // request it displaced with it (issue #123).
      req.on('close', () => this.releaseRequest(assetId, held, previous));
    }
    return { held, previous };
  }

  // RUFH-FIX [#80]: the request that was on the list when this one arrived is aborted here, after the ownership check,
  // and never what is on the list now: a request that arrived later has taken the place and must not be cut by this
  // older one. RUFH-FIX [#24]: startTime and abortTime both come from the database clock, so the abort comparison of
  // two API processes never depends on the wall clock of either host.
  private confirmRequest(assetId: string, { held, previous }: UploadRequestRegistration, startTime: Date) {
    held.startTime = startTime;
    if (previous) {
      this.abortHeldRequest(assetId, previous);
      return;
    }
    // only emit if there was no request in this process to abort: another API process may hold one
    this.websocketRepository.serverSend('UploadAbort', { assetId, abortTime: startTime });
  }

  // RUFH-FIX [#80]: a caller without the upload leaves the list as it found it, so the request it displaced stays
  // abortable. Itself it aborted nothing (the ownership check comes first, issue #13).
  // RUFH-FIX [step 151]: shared with the close listener, which can run while the ownership check is still going
  // (issue #123).
  private unregisterRequest(assetId: string, { held, previous }: UploadRequestRegistration) {
    this.releaseRequest(assetId, held, previous);
  }

  // RUFH-FIX [step 151]: take a request this caller put on the list off it, and put back the request that request
  // displaced when that one is still open. Only the entry this caller registered is touched: a newer request that has
  // taken its place is left alone (issue #123).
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

  // RUFH-FIX [#80]: a request that is still receiving data is cut off; one that is completing is left alone (#40).
  private abortHeldRequest(assetId: string, entry: HeldUploadRequest) {
    if (isUploadCompleting(entry)) {
      return;
    }
    entry.req.destroy();
    if (this.activeRequests.get(assetId) === entry) {
      this.activeRequests.delete(assetId);
    }
  }

  // RUFH-FIX [#80]: a HEAD or DELETE puts nothing on the list, so it aborts whatever is there. That request arrived
  // before this one (the list is in arrival order), so it is aborted even while its start time is still missing; no
  // event is sent when something was aborted here.
  private abortExistingRequest(assetId: string, abortTime: Date) {
    const entry = this.activeRequests.get(assetId);
    if (entry) {
      this.abortHeldRequest(assetId, entry);
      return;
    }
    this.websocketRepository.serverSend('UploadAbort', { assetId, abortTime });
  }

  // RUFH-FIX [#87]: `maxBytes` is the part cap the server advertises as `max-append-size`. The guard is returned so
  // the caller can answer 413 once the stream has closed; the request is paused rather than destroyed, so the answer
  // can still be written (a destroyed request also ends the response).
  private pipe(req: Readable, writeStream: Writable, size: number, maxBytes?: number) {
    const guard = { tooLarge: false };
    let receivedLength = 0;
    // RUFH-FIX step 84: sync the file at each rollback boundary as the part arrives (issue #94). `flush: true` only
    // syncs when the stream closes, so a part that is still arriving can lose everything written since the last close
    // on a host crash, and the startup round-down would then keep a tail that never reached the disk. Write callbacks
    // run in order, so once a sync resolves every byte written up to that point is durable. The interval is the same
    // span the startup pass discards, so nothing unsynced can survive a restart. A sync still in flight when the host
    // dies leaves its boundary unproven; the checksum at completion catches that rather than storing bad bytes.
    let written = 0;
    let synced = 0;
    let syncing = false;
    const syncIfDue = () => {
      if (syncing || Math.floor(written / UPLOAD_ROLLBACK_BYTES) <= Math.floor(synced / UPLOAD_ROLLBACK_BYTES)) {
        return;
      }
      const upTo = written;
      syncing = true;
      this.storageRepository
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
        // RUFH-FIX [step 23]: report the short request only when the write stream has closed. The error was emitted
        // here at once, before `end()`: the caller's wait rejected and the upload lock was released while the stream
        // still held data (about 1 MiB, its buffer) and had the file open, so the next request for the upload could
        // read a file size that was too small (issue #8). The listener goes in front of the caller's, so the wait
        // still rejects with this error instead of resolving on 'close'. The bytes that arrived are kept. A write stream that has already
        // closed (after a write error) never runs the listener: the caller's wait was settled by that error.
        // Alternatives not taken: `writeStream.destroy(error)` and wait for 'close' (frees the lock sooner but drops
        // data the server already received); replace this function with `pipeline` from `node:stream/promises`.
        writeStream.prependOnceListener('close', () =>
          writeStream.emit('error', new Error('Request closed before all data received')),
        );
      }
      if (!writeStream.writableEnded) {
        writeStream.end();
      }
    };

    // RUFH-FIX [step 13]: the request can close while it waits for the upload lock (client gave up, or a newer
    // request for the same asset aborted it). 'close' is only emitted once, so a listener added after that never
    // runs: the write stream never ended and the lock was held forever. Run the handler ourselves in that case,
    // in a microtask so the caller has attached its listeners to the write stream first.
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
    // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'other' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#inconsistent-upload-length',
      title: 'inconsistent length values for upload',
    });
  }

  // RUFH-FIX [step 133]: the declared length is above the largest upload the server takes (issue #105)
  private sendMaxSizeExceeded(res: Response): void {
    // RUFH-FIX [step 158]: count the refusal under one reason for both 413 answers (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-large' },
    });
    res.status(413).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#max-size-exceeded',
      title: 'declared upload length exceeds the max size',
      'max-size': UPLOAD_MAX_SIZE,
    });
  }

  // RUFH-FIX [#87]: the part is larger than the `max-append-size` this server advertises in `Upload-Limit`.
  private sendAppendTooLarge(res: Response): void {
    // RUFH-FIX [step 158]: the same `too-large` reason as a declared length above the max size (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-large' },
    });
    res.status(413).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#max-append-size-exceeded',
      title: 'request body exceeds the max append size',
    });
  }

  // RUFH-FIX [#91]: the quota refusal was a Nest exception (`{message, error, statusCode}`) while every other refusal
  // on these routes is a problem body. The type is what a client should follow; `message` repeats the old string so a
  // client that compares it, as ours does today, keeps working.
  private sendQuotaExceeded(res: Response): void {
    // RUFH-FIX [step 158]: count the refusal (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'quota' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
      title: 'Quota has been exceeded!',
      message: 'Quota has been exceeded!',
    });
  }

  // RUFH-FIX [step 119]: the caller holds the maximum number of unfinished uploads, or reserved bytes, per user or
  // link (issue #112). 429 with its own problem type: not 404 or 405 (the app switches the whole server to legacy on
  // those), not the quota type (the app stops the whole run), not 503 (utils/upload-retry.ts adds `Retry-After` to every
  // 503, and the app would wait and retry at once). No `Retry-After`: RUFH-FIX [step 170] the client defers this item
  // to its next run, because the legacy path is only for servers without RUFH; it does not cancel the old reservations
  // that caused the cap, so the wait lasts until they age out (issue #121).
  // Sent before any body is read, like the quota refusal.
  private sendTooManyUploads(res: Response): void {
    // RUFH-FIX [step 158]: count the refusal (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'too-many-unfinished' },
    });
    res.status(429).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#too-many-unfinished-uploads',
      title: 'too many unfinished uploads',
    });
  }

  // RUFH-FIX step 59: same as AssetMediaService.addToSharedLink (kept private there; copied so that no upstream file
  // changes). A link with an album gets the asset in the album and an AlbumUpdate event, a link without one gets it
  // directly.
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

  // RUFH-FIX [#89]: shared by the duplicate path above and by a normal completion into an album shared link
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
    // RUFH-FIX [step 162]: an already-completed answer is not a failure like the others. Its own reason keeps it
    // visible in the failed counter but filterable: a retried completion or a HEAD/DELETE of a finished upload no
    // longer reads as an error in the aggregate (issue #127).
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'already-completed' },
    });
    res.status(400).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#completed-upload',
      title: 'upload is already completed',
    });
  }

  // RUFH-FIX [#42]: a second resumable start for the same file points the client at the existing unfinished upload:
  // its address (Location) and how far it got (Upload-Offset). 409 Conflict, because the state of the resource (an
  // upload already exists) conflicts with starting a new one.
  // RUFH-FIX [step 128]: who may link a video as the motion part of a live photo, as in the legacy upload: through a
  // shared link, a video the link reaches and the link owner owns, never a Locked one; otherwise `asset.update` on the
  // video, which allows a Locked video only to an elevated session (issue #106)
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
    // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'other' },
    });
    throw new BadRequestException(`Not found or no ${Permission.AssetUpdate} permission`);
  }

  // RUFH-FIX [step 116]: the same conflict as sendIncompleteUpload, for a shared-link guest whose link did not start
  // the colliding upload: 409 with the same problem type, but no `Location` and no `Upload-Offset` (issues #14, #112).
  // Before, the scoped lookup of step 115 found nothing three times and the start failed with 500. Alternatives not
  // taken: 404 or 405 (the app switches to the legacy upload on those); the quota type (the app stops the whole run);
  // let the guest adopt the owner's upload (that is what step 115 closed).
  private sendHiddenConflict(res: Response): void {
    res.status(409).contentType('application/problem+json').send({
      type: 'https://iana.org/assignments/http-problem-types#incomplete-upload',
      title: 'an unfinished upload already exists for this file',
    });
  }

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

  // RUFH-FIX [step 17]: there is no unfinished upload with this id. If an asset has the id, the upload completed
  // (the asset keeps the id of the upload); otherwise it never existed or was removed.
  private async sendNoUpload(auth: AuthDto, id: string, res: Response): Promise<void> {
    const asset = await this.getCompletedUpload(auth, id);
    if (asset) {
      return this.sendAlreadyCompleted(res);
    }
    res.status(404).send('Asset not found');
  }

  // RUFH-FIX [step 115]: the asset an upload became. For a shared-link guest only when the link can reach that asset
  // (the album's or the link's own assets, the same rule as every other shared-link read); before, a guest HEAD on any
  // owner asset id answered its size, Locked and trashed ones included (issue #112, finding S-N5). A guest's own
  // finished upload is in the link's album or on the link, so it still answers.
  private async getCompletedUpload(auth: AuthDto, id: string) {
    const asset = await this.assetRepository.getCompletionMetadata(id, auth.user.id);
    if (!asset || !auth.sharedLink) {
      return asset;
    }
    const reachable = await this.accessRepository.asset.checkSharedLinkAccess(auth.sharedLink.id, new Set([id]));
    return reachable.has(id) ? asset : undefined;
  }

  // RUFH-FIX [step 105]: the requested truncate target is outside the file (negative or past its end). A distinct
  // problem type tells a recovering client this is neither `completed-upload` nor an inconsistent length (issue #104).
  private sendTargetOutOfRange(res: Response, target: number, current: number): void {
    // RUFH-FIX [step 158]: a 400 refusal with no reason of its own counts as `other` (issue #119)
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
    // RUFH-BUILD [S10]: count every 460 checksum mismatch, whether the upload is removed (legacy) or kept for
    // recovery (issue #67, #103).
    this.telemetryRepository.api.addToCounter('immich.uploads.checksum_failures', 1);
    // RUFH-FIX [step 158]: and as a failed upload outcome, with both the kept and the removed mismatch counted
    // (issue #119)
    this.telemetryRepository.api.addToCounter('immich.uploads.failed', 1, {
      attributes: { reason: 'checksum-mismatch' },
    });
    if (keep) {
      // RUFH-FIX [step 100]: the caller opted in, so the file and the row stay and the answer carries the
      // authoritative offset (the size of the file on disk) for a bounded tail rollback (issue #103). There is no
      // onCancel here; that is what would delete them.
      const offset = await this.getCurrentOffset(path);
      const now = await this.databaseRepository.now();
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
    // RUFH-BUILD [S1]: max-append-size tells a resumable client the largest PATCH the server accepts (issue #64).
    // RUFH-FIX [#16]: for an upload that already exists, max-age is the time it has LEFT, counted from its last
    // activity (the column the cleanup job reads), not the configured lifetime. Before, a client resuming a
    // day-old upload was told the full window and could plan past the moment the cleanup removes it.
    const maxAge = lastActivityAt
      ? Math.max(0, upload.maxAgeHours * 3600 - Math.floor((now.getTime() - lastActivityAt.getTime()) / 1000))
      : upload.maxAgeHours * 3600;
    // RUFH-FIX [step 99]: the capability token tells a client that checksum-mismatch recovery is available
    // (issue #103). Every other token stays byte-identical, so a client that does not know this one ignores it.
    const recover = upload.resumeRecover ? ', resume-recover=?1' : '';
    // RUFH-FIX [step 143]: tells a client that HEAD can read the status without aborting the request in flight
    // (issue #102). RUFH-FIX [step 146]: the peek also does not wait for the upload lock. Always on: the fork builds
    // the route either way, and a client that does not know the token ignores it.
    return `min-size=1, max-age=${maxAge}, max-append-size=${upload.maxAppendSize}${recover}, peek=?1`;
  }
}
