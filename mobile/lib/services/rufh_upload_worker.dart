import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' show sha1;
import 'package:drift/drift.dart' show Value;
import 'package:http/http.dart' as http;
import 'package:immich_mobile/data/db/main/dao/rufh_upload.dart';
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';
import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/local_asset.repository.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';
import 'package:logging/logging.dart';

/// Resumable-upload worker for one file. Runs the create -> append loop ->
/// HEAD-re-sync -> 460-restart state machine and returns the same
/// [UploadResult] the legacy call sites already consume, so the switch-over is
/// a drop-in.
class RufhUploadWorker {
  RufhUploadWorker({
    required this._uploads,
    this._localAssets,
    RufhClient? client,
    this.headRetryDelay = const Duration(seconds: 5),
    this.recoveryRollbackTiers = defaultRecoveryRollbackTiers,
    this.stopwatchFactory = Stopwatch.new,
    this.minPieceSize = rufhMinPieceSize,
  }) : _client = client ?? RufhClient();

  final RufhUploadRepository _uploads;

  /// The app's local asset rows, for repairing a stale cached checksum
  /// (issue #174). Optional: a worker built without it (share intent, tests)
  /// skips the repair.
  final LocalAssetRepository? _localAssets;
  final RufhClient _client;
  final Logger _logger = Logger('RufhUploadWorker');

  /// Measures one piece for the adaptive sizer. Injectable so a test can
  /// report a slow piece without waiting a real minute.
  final Stopwatch Function() stopwatchFactory;

  /// Smallest adaptive piece. Only a test injects a smaller value so a
  /// handful of bytes can exercise every step (issue #165).
  final int minPieceSize;

  /// Wait between retries of a HEAD that itself failed (network still down
  /// right after a dropped PATCH). Injectable so tests run without the delay.
  final Duration headRetryDelay;

  /// Rollback sizes tried, in order, when a checksum-mismatched upload is
  /// kept. Injectable only so a test can exercise every tier with small files;
  /// a test pins these production values (RUFH-FIX [step 118]).
  static const List<int> defaultRecoveryRollbackTiers = [
    64 * 1024,
    256 * 1024,
    1024 * 1024,
    4 * 1024 * 1024,
    16 * 1024 * 1024,
    64 * 1024 * 1024,
    256 * 1024 * 1024,
  ];

  final List<int> recoveryRollbackTiers;

  /// Number of full restarts (fresh create) allowed before giving up, to bound
  /// the state machine against an upload that keeps disappearing.
  static const int _maxRestarts = 3;

  /// PATCH failures or 409s whose re-sync HEAD shows no progress past the
  /// furthest offset reached before the run gives up, so a server or proxy
  /// that keeps rejecting the PATCH while answering HEAD cannot wedge a worker
  /// slot (issues #143, #147).
  static const int _maxStalledAppends = 5;

  Future<UploadResult> run({
    required File file,
    required String originalFileName,
    required String deviceAssetId,
    String? reservationKey,
    required String deviceId,
    required DateTime fileCreatedAt,
    required DateTime fileModifiedAt,
    required bool? isFavorite,
    required String? livePhotoVideoId,
    required String? iCloudId,
    String? visibility,
    List<RemoteAssetMetadataItem>? metadata,
    String? checksum,
    required Future<void>? abortTrigger,
    void Function(int bytes, int totalBytes)? onProgress,
    // RUFH-FIX [step 149]: re-exports the file when the temporary copy it was
    // read from has been deleted (issue #179). Optional: without it the worker
    // behaves exactly as before.
    Future<File?> Function()? reacquireFile,
    required String logContext,
  }) async {
    // The reservation row is keyed on this, not deviceAssetId: a live photo
    // uploads a motion video and a still that share deviceAssetId, so they need
    // distinct keys or the still would discard the video's reservation.
    final key = reservationKey ?? deviceAssetId;
    final serverEndpoint = Store.get(StoreKey.serverEndpoint);
    // RUFH-FIX [step 117]: the cached capability is read once per upload and
    // passed to every append, so the server keeps a checksum-mismatched upload
    // instead of deleting it.
    final capability = UploadCapabilityService().cached();
    final piece = pieceSize(capability?.maxAppendSize);
    // RUFH-FIX [step 133]: one sizer per upload run. A worker pool shares this
    // instance across concurrent uploads, so a piece learned by one asset must
    // not size another asset's pieces.
    final sizer = RufhPieceSizer(start: piece, ceiling: piece, floor: minPieceSize);
    final resumeRecover = capability?.resumeRecover ?? false;

    try {
      // RUFH-FIX [step 149]: the worker is handed a path into the app's own
      // temporary export directory, which its cache cleanup can delete between
      // runs (issue #179). Re-acquire the file and carry on with the same
      // reservation instead of failing the item.
      final initial = await _statOrReacquire(file, reacquireFile, deviceAssetId);
      var currentFile = initial.file;
      var fileSize = initial.stat.size;
      var fileMtime = initial.stat.modified;
      // Set once the export has been re-acquired, so the first-piece path
      // below never asks for a second one.
      var reacquired = initial.reacquired;

      // One `upload.done` line per completed upload; the asset id defaults to
      // the upload id when the server keeps it (HEAD-complete path).
      UploadResult succeed(String uploadId, String? assetId) {
        _logger.info(
          'upload.done deviceAssetId=$deviceAssetId uploadId=$uploadId assetId=${assetId ?? uploadId} bytes=$fileSize',
        );
        return UploadResult.success(remoteAssetId: assetId ?? uploadId);
      }

      // repr-digest and the resume guard both use the file's SHA-1. Prefer the
      // caller's cached checksum (background hash) and only re-hash when absent.
      final cachedChecksum = (checksum?.isNotEmpty ?? false) ? checksum : null;
      final initialChecksum = cachedChecksum ?? await _hashFileSha1(currentFile);
      if (initialChecksum == null) {
        return UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId');
      }
      // Mutable: R1 re-hashes a source that changed mid-run and recreates.
      var base64Sha1 = initialChecksum;

      final assetData = RufhAssetData(
        deviceAssetId: deviceAssetId,
        deviceId: deviceId,
        filename: originalFileName,
        fileCreatedAt: fileCreatedAt.toUtc().toIso8601String(),
        fileModifiedAt: fileModifiedAt.toUtc().toIso8601String(),
        isFavorite: isFavorite,
        livePhotoVideoId: livePhotoVideoId,
        iCloudId: iCloudId,
        visibility: visibility,
        metadata: metadata,
      );

      var row = await _uploads.getByLocalAssetId(key);
      // The file changed since CREATE: discard the old reservation and start
      // fresh. An unconfirmed discard keeps the row and defers the item:
      // creating now could leave two reservations for one asset and leak the
      // old one (issue #137). The stored endpoint is not compared: a switch from
      // one URL to another on the same server must resume, not restart
      // (issue #173); a genuinely different server answers 404 to the HEAD.
      if (row != null) {
        final source = await _sourceCheck(row, fileSize, currentFile);
        if (source.changed) {
          if (reservationKey == null) {
            await _repairCachedChecksum(deviceAssetId, cachedChecksum, source.checksum);
          }
          final discarded = await _discard(key, row, abortTrigger);
          if (discarded == RufhCancelResult.unknown) {
            _logger.warning(
              'upload.defer deviceAssetId=$deviceAssetId uploadId=${row.uploadUrl} reason=unconfirmed-cancel',
            );
            return UploadResult.deferred(
              reason: 'The old reservation could not be cancelled; keeping it for the next run',
            );
          }
          row = null;
          // RUFH-FIX [step 139]: the reservation was created from the caller's
          // cached checksum. Start the replacement with the file's current
          // SHA-1 so the run settles without a second full send (issue #174).
          if (source.checksum != null) {
            base64Sha1 = source.checksum!;
          }
        }
      }

      var restarts = 0;
      while (true) {
        // Resolve the upload id and current offset: fresh create, or HEAD to
        // re-sync an existing reservation.
        String uploadId;
        int offset;
        if (row == null) {
          final created = await _create(assetData, fileSize, base64Sha1, abortTrigger);
          // RUFH-FIX [#120]: a duplicate answer names an asset by the checksum
          // this run sent. When that checksum came from the caller's cache and
          // the file no longer matches it, the asset is the file's old version,
          // not this one; accepting it would report the edited file as uploaded
          // without sending its bytes. Re-hash and create again with the
          // current value. A hash failure fails the item: without the re-hash
          // there is no proof the asset is this file, and accepting it would
          // hide the same loss.
          if ((created.status == RufhStatus.completed || created.status == RufhStatus.alreadyCompleted) &&
              cachedChecksum != null &&
              cachedChecksum == base64Sha1) {
            final fresh = await _hashFileSha1(currentFile);
            if (fresh == null) {
              return UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId');
            }
            if (fresh != base64Sha1) {
              if (reservationKey == null) {
                await _repairCachedChecksum(deviceAssetId, cachedChecksum, fresh);
              }
              _logger.info('upload.restart deviceAssetId=$deviceAssetId reason=duplicate-stale-checksum');
              base64Sha1 = fresh;
              continue;
            }
          }
          switch (created.status) {
            case RufhStatus.created:
            case RufhStatus.incomplete:
              uploadId = created.uploadId!;
              offset = created.offset ?? 0;
              // RUFH-FIX [step 148]: a duplicate reservation carries the length
              // it was created with. When that length differs from this file,
              // the reservation belongs to other content (a file changed in
              // place behind a stale cached checksum) and no number of retries
              // can finish it: take the #174 fresh-checksum restart now instead
              // of sending into a 460 (issue #114). A failed or busy HEAD keeps
              // today's behaviour.
              if (created.status == RufhStatus.incomplete) {
                final head = await _getOffset(uploadId, abortTrigger);
                final declared = head.uploadLength;
                if (head.status == RufhStatus.appended && declared != null && declared != fileSize) {
                  // The reservation was created from the caller's cached
                  // checksum; the restart uses the file's current SHA-1.
                  final fresh = await _hashFileSha1(currentFile);
                  if (fresh == null) {
                    return UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId');
                  }
                  if (reservationKey == null) {
                    await _repairCachedChecksum(deviceAssetId, cachedChecksum, fresh);
                  }
                  var cancelled = await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
                  if (cancelled == RufhCancelResult.unknown) {
                    cancelled = await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
                  }
                  if (cancelled == RufhCancelResult.unknown) {
                    _logger.warning(
                      'upload.defer deviceAssetId=$deviceAssetId uploadId=$uploadId reason=unconfirmed-cancel',
                    );
                    return UploadResult.deferred(
                      reason: 'The duplicate reservation could not be cancelled; keeping it for the next run',
                    );
                  }
                  _logger.info(
                    'upload.restart deviceAssetId=$deviceAssetId uploadId=$uploadId reason=duplicate-length '
                    'declared=$declared local=$fileSize',
                  );
                  base64Sha1 = fresh;
                  continue;
                }
              }
              await _upsert(key, serverEndpoint, uploadId, fileSize, base64Sha1, fileMtime, livePhotoVideoId);
              // The reservation is stored now; without this the check after
              // the append loop never runs for a fresh create, and a create
              // that reports the whole file re-POSTs forever (issue #145).
              row = await _uploads.getByLocalAssetId(key);
              _logger.info(
                'upload.create deviceAssetId=$deviceAssetId uploadId=$uploadId uploadLength=$fileSize '
                'status=${created.status.name} resumeRecover=$resumeRecover',
              );
            case RufhStatus.completed:
              _logger.info(
                'upload.done deviceAssetId=$deviceAssetId uploadId=${created.uploadId} assetId=${created.assetId} bytes=$fileSize',
              );
              return UploadResult.success(remoteAssetId: created.assetId!);
            case RufhStatus.legacyFallback:
              // A 404 falls back for this item only: a RUFH server in
              // maintenance mode also 404s, so it must not switch the server
              // to legacy for good (issue #146).
              if (created.statusCode != 404) {
                await UploadCapabilityService().markLegacy();
              }
              return UploadResult.legacyFallback();
            case RufhStatus.alreadyCompleted:
              // An asset with this checksum already exists on the server.
              // Answer like the legacy upload's duplicate: success with the
              // existing asset's id (issue #150).
              final existingId = await _client.findExistingAsset(base64Sha1, abortTrigger: abortTrigger);
              if (existingId != null) {
                _logger.info('upload.duplicate deviceAssetId=$deviceAssetId assetId=$existingId');
                return UploadResult.success(remoteAssetId: existingId);
              }
              return UploadResult.error(statusCode: 400, errorMessage: 'Asset already uploaded');
            case RufhStatus.tooManyUploads:
              // RUFH-FIX [step 170]: the server supports RUFH and is enforcing
              // its cap of unfinished uploads; no reservation was created. The
              // legacy path is only for servers without RUFH, so the item waits
              // for the next run (issue #121).
              _logger.info('upload.defer deviceAssetId=$deviceAssetId reason=too-many-unfinished');
              return UploadResult.deferred(reason: 'Too many unfinished uploads on the server; the next run retries');
            case RufhStatus.quotaExceeded:
              // Recognised by problem type or the legacy message; the run stops
              // on the flag as well as the text (issues #151, #160).
              return UploadResult.error(
                statusCode: 400,
                errorMessage: 'Quota has been exceeded!',
                isQuotaExceeded: true,
              );
            default:
              return UploadResult.error(
                statusCode: created.statusCode,
                errorMessage: created.detail ?? 'Failed to create upload (${created.status.name})',
              );
          }
        } else {
          uploadId = row.uploadUrl;
          final head = await _getOffset(uploadId, abortTrigger);
          _logHead(deviceAssetId, uploadId, head);
          // RUFH-FIX [step 130]: the row may have been created against a
          // different endpoint (issue #173). Adopt the stored id only when the
          // answer describes this file: same upload length and an offset
          // inside it. The test runs before the switch for every HEAD answer,
          // including a completed one; otherwise a 204 for a foreign file
          // would mark the wrong asset uploaded. On a mismatch drop the row
          // locally, with no DELETE (it may belong to the other server), and
          // create fresh.
          //
          // Known limit: a foreign upload of exactly the same length, whose
          // offset is also inside the range, passes this test and is adopted.
          // A HEAD answer carries no digest, so the mismatch then surfaces at
          // the completed PATCH: the server answers 460, the checksum ladder
          // recreates the upload (step 114), and the row ends on this server.
          // Adding a digest to the HEAD contract would let this test reject it
          // earlier.
          final headLength = head.uploadLength;
          final headOffset = head.offset;
          final foreign =
              (headLength != null && headLength != row.uploadLength) ||
              (headOffset != null && (headOffset < 0 || headOffset > row.uploadLength));
          if (foreign) {
            _logger.warning(
              'upload.stale deviceAssetId=$deviceAssetId uploadId=$uploadId '
              'headLength=$headLength headOffset=$headOffset rowLength=${row.uploadLength}',
            );
            await _uploads.deleteByLocalAssetId(key);
            row = null;
            continue;
          }
          switch (head.status) {
            case RufhStatus.completed:
              await _uploads.deleteByLocalAssetId(key);
              // The upload keeps the id of the asset; see server getUploadStatus.
              return succeed(uploadId, null);
            case RufhStatus.appended:
              offset = headOffset ?? 0;
            case RufhStatus.notFound:
              await _uploads.deleteByLocalAssetId(key);
              row = null;
              continue;
            case RufhStatus.legacyFallback:
              // The route is gone, so release the reservation (best-effort: the
              // server may not implement DELETE) and drop the row before the
              // caller retries the file through the legacy uploader (issue #159).
              await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
              await _uploads.deleteByLocalAssetId(key);
              await UploadCapabilityService().markLegacy();
              return UploadResult.legacyFallback();
            default:
              return UploadResult.error(
                statusCode: head.statusCode,
                errorMessage: head.detail ?? 'Failed to read upload status (${head.status.name})',
              );
          }
        }

        onProgress?.call(offset, fileSize);

        // Append loop. The no-progress and busy counters are shared with the
        // checksum-mismatch recovery, so they live in one holder.
        final counters = _AppendCounters(offset);
        appendLoop:
        while (offset < fileSize) {
          final pieceNow = sizer.current;
          final end = offset + pieceNow - 1 < fileSize ? offset + pieceNow - 1 : fileSize - 1;
          final watch = stopwatchFactory()..start();
          RufhResult result;
          try {
            result = await _client.append(
              uploadId: uploadId,
              offset: offset,
              file: currentFile,
              start: offset,
              end: end,
              isLast: end == fileSize - 1,
              resumeRecover: resumeRecover,
              abortTrigger: abortTrigger,
              onProgress: onProgress == null ? null : (bytes, _) => onProgress(offset + bytes, fileSize),
            );
          } on FileSystemException catch (error) {
            // RUFH-FIX [step 149]: the export was deleted between the stat and
            // the first piece read (issue #179). Re-acquire it once and resume
            // the same upload from the offset the server already reported.
            if (reacquired || !_isMissingFile(error) || reacquireFile == null) {
              rethrow;
            }
            reacquired = true;
            final fresh = await reacquireFile();
            if (fresh == null) {
              rethrow;
            }
            // ignore: avoid_slow_async_io
            final freshStat = await fresh.stat();
            if (freshStat.type == FileSystemEntityType.notFound) {
              rethrow;
            }
            final freshHash = await _hashFileSha1(fresh);
            if (freshHash == null) {
              return UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId');
            }
            if (freshStat.size == fileSize && freshHash == base64Sha1) {
              _logger.info('upload.reacquire deviceAssetId=$deviceAssetId reason=missing-export');
              currentFile = fresh;
              continue;
            }
            // The re-exported file is not the content this upload holds: take
            // the same fresh-checksum restart a changed source takes.
            _logger.info('upload.reacquire deviceAssetId=$deviceAssetId reason=missing-export-changed');
            if (row == null) {
              rethrow;
            }
            final discarded = await _discard(key, row, abortTrigger);
            if (discarded == RufhCancelResult.unknown) {
              _logger.warning(
                'upload.defer deviceAssetId=$deviceAssetId uploadId=${row.uploadUrl} reason=unconfirmed-cancel',
              );
              return UploadResult.deferred(
                reason: 'The old reservation could not be cancelled; keeping it for the next run',
              );
            }
            if (reservationKey == null) {
              await _repairCachedChecksum(deviceAssetId, cachedChecksum, freshHash);
            }
            base64Sha1 = freshHash;
            fileSize = freshStat.size;
            fileMtime = freshStat.modified;
            currentFile = fresh;
            row = null;
            break appendLoop;
          }
          watch.stop();

          _logger.info(
            'upload.append deviceAssetId=$deviceAssetId uploadId=$uploadId offset=$offset pieceBytes=${end - offset + 1} isLast=${end == fileSize - 1} status=${result.status.name}'
            // RUFH-FIX [step 173]: name what a failed append got back (issue #188).
            '${result.statusCode == null ? '' : ' httpStatus=${result.statusCode}'}'
            '${result.detail == null ? '' : ' detail=${result.detail}'}',
          );

          switch (result.status) {
            case RufhStatus.appended:
              // RUFH-FIX [step 129]: a piece that took 60 s is throughput
              // evidence even when the server accepted it; otherwise it is a
              // clean piece and four in a row grow the piece back (issue #165).
              if (watch.elapsed >= rufhSlowPiece) {
                final before = sizer.current;
                sizer.shrink(sent: end - offset + 1);
                _logger.info(
                  'upload.shrink deviceAssetId=$deviceAssetId reason=slow-piece from=$before to=${sizer.current}',
                );
              } else {
                sizer.recordCleanPiece();
              }
              offset = end + 1;
              // Progress clears the busy budget: only consecutive 503s with no
              // accepted append in between count towards the bound (issue #161).
              counters.busy = 0;
              if (offset > counters.furthest) {
                counters.furthest = offset;
                counters.stalled = 0;
              }
            case RufhStatus.completed:
              await _uploads.deleteByLocalAssetId(key);
              return succeed(uploadId, result.assetId);
            case RufhStatus.offsetMismatch:
              final head = await _getOffset(uploadId, abortTrigger);
              _logHead(deviceAssetId, uploadId, head, reason: 'after-409');
              if (head.status == RufhStatus.completed) {
                await _uploads.deleteByLocalAssetId(key);
                return succeed(uploadId, null);
              }
              if (head.status == RufhStatus.appended) {
                // Same no-progress budget as the failure branch: a 409 whose
                // HEAD never moves past the furthest offset must not loop
                // forever (issue #147).
                final resumed = head.offset ?? offset;
                if (resumed > counters.furthest) {
                  counters.furthest = resumed;
                  counters.stalled = 0;
                } else {
                  counters.stalled++;
                }
                if (counters.stalled >= _maxStalledAppends) {
                  return UploadResult.error(statusCode: 409, errorMessage: 'Upload offset kept being rejected');
                }
                offset = resumed;
              } else if (head.status == RufhStatus.notFound) {
                // Vanished: the server no longer has this upload, restart from
                // create. Only a 404 means vanished — see the busy/failure case.
                await _uploads.deleteByLocalAssetId(key);
                row = null;
                restarts++;
                if (restarts > _maxRestarts) {
                  return UploadResult.error(errorMessage: 'Upload kept disappearing');
                }
                break appendLoop;
              } else {
                // busy or failure: the server is busy or the network is down,
                // not gone. Keep the reservation and fail this run so a later
                // run HEAD-recovers instead of re-uploading from byte 0.
                return UploadResult.error(
                  statusCode: head.statusCode,
                  errorMessage: head.detail ?? 'Failed to read upload status (${head.status.name})',
                );
              }
            case RufhStatus.checksumMismatch:
              // RUFH-FIX [step 118]: keep-on-460 leaves the upload and its row
              // in place, so recover it: re-validate the source, roll back the
              // damaged tail in bounded steps, or cleanly restart when it
              // cannot be rescued.
              final recovered = await _recoverFromChecksumMismatch(
                result.offset,
                key: key,
                uploadId: uploadId,
                file: currentFile,
                fileSize: fileSize,
                resumeRecover: resumeRecover,
                maxAppendSize: capability?.maxAppendSize,
                counters: counters,
                deviceAssetId: deviceAssetId,
                cachedChecksum: cachedChecksum,
                checksum: base64Sha1,
                ownAssetRow: reservationKey == null,
                onProgress: onProgress,
                abortTrigger: abortTrigger,
              );
              switch (recovered.outcome) {
                case _RecoveryOutcome.success:
                  // RUFH-FIX [step 121]: a recovered upload is a completed
                  // upload, so it logs the same one `upload.done` line as the
                  // normal path (issue #170). The recovery already deleted the
                  // row, and `succeed` only logs and builds the result.
                  return succeed(uploadId, recovered.result!.remoteAssetId);
                case _RecoveryOutcome.deferred:
                  // The resend stalled; the row and the server upload stay.
                  return recovered.result!;
                case _RecoveryOutcome.failed:
                  return recovered.result!;
                case _RecoveryOutcome.resume:
                  offset = recovered.offset ?? offset;
                  continue appendLoop;
                case _RecoveryOutcome.restart:
                  // R1 discarded a changed source without spending a restart;
                  // every other clean restart costs exactly one.
                  if (recovered.consumesRestart) {
                    restarts++;
                    if (restarts > _maxRestarts) {
                      return UploadResult.error(statusCode: 460, errorMessage: 'Checksum mismatch');
                    }
                  }
                  base64Sha1 = recovered.checksum ?? base64Sha1;
                  row = null;
                  break appendLoop;
              }
            case RufhStatus.notFound:
              await _uploads.deleteByLocalAssetId(key);
              row = null;
              restarts++;
              if (restarts > _maxRestarts) {
                return UploadResult.error(statusCode: 404, errorMessage: 'Upload not found');
              }
              break appendLoop;
            case RufhStatus.alreadyCompleted:
              await _uploads.deleteByLocalAssetId(key);
              // The upload id is not always the asset: when an asset with
              // this checksum appeared while the upload ran, the server removed
              // the upload. Look the asset up as the create path does; without
              // it report an error, so a wrong id is never stored and the next
              // run's create finds the duplicate (issue #152).
              final existingId = await _client.findExistingAsset(base64Sha1, abortTrigger: abortTrigger);
              if (existingId != null) {
                return succeed(uploadId, existingId);
              }
              return UploadResult.error(statusCode: 400, errorMessage: 'Asset already uploaded');
            case RufhStatus.busy:
              // A busy PATCH is retried, but only a bounded number of times:
              // a server or proxy that keeps answering 503 would otherwise
              // wedge this worker slot (issue #158). Fail the item and keep the
              // reservation so a later run HEAD-resumes.
              if (++counters.busy >= _maxStalledAppends) {
                return UploadResult.error(
                  statusCode: result.statusCode,
                  errorMessage: result.detail ?? 'Upload busy (${result.status.name})',
                );
              }
              await _wait(result.retryAfterSeconds, abortTrigger);
            case RufhStatus.legacyFallback:
              // The route is gone, so release the reservation (best-effort: the
              // server may not implement DELETE) and drop the row before the
              // caller retries the file through the legacy uploader (issue #159).
              await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
              await _uploads.deleteByLocalAssetId(key);
              await UploadCapabilityService().markLegacy();
              return UploadResult.legacyFallback();
            case RufhStatus.failure:
              // RUFH-FIX [step 131]: a 413 means this piece did not fit. Halve
              // it and resend without spending the stalled budget, which is
              // for a server that makes no progress. Nothing refreshes the
              // cached capability on a 413, so the ceiling cannot shrink; only
              // the sizer can. At the floor the old failure path takes over.
              if (result.statusCode == 413) {
                final before = sizer.current;
                sizer.shrink(sent: end - offset + 1);
                if (sizer.current < before) {
                  _logger.info(
                    'upload.shrink deviceAssetId=$deviceAssetId reason=413 from=$before to=${sizer.current}',
                  );
                  break;
                }
              }
              // A transport cut (no status code) is rate evidence: the link
              // could not carry the piece, so halve it for the next attempt.
              // RUFH-FIX [step 172]: so is any other status left unclassified
              // here, such as a proxy's own error page after it dropped the
              // piece (Cloudflare cuts a request at about two minutes and the
              // client then gets a status, issue #187). A 413 at the floor
              // has nothing left to halve.
              if (result.statusCode != 413) {
                final before = sizer.current;
                sizer.shrink(sent: end - offset + 1);
                final reason = result.statusCode == null ? 'transport-cut' : 'http-${result.statusCode}';
                _logger.info(
                  'upload.shrink deviceAssetId=$deviceAssetId reason=$reason from=$before to=${sizer.current}',
                );
              }
              // A mid-piece abort (client timeout, network drop) leaves the
              // server holding the bytes it received; HEAD and resume.
              final head = await _getOffset(uploadId, abortTrigger);
              _logHead(deviceAssetId, uploadId, head, reason: 'after-failure');
              if (head.status == RufhStatus.completed) {
                await _uploads.deleteByLocalAssetId(key);
                return succeed(uploadId, null);
              }
              if (head.status == RufhStatus.appended) {
                final resumed = head.offset ?? offset;
                // Progress only counts past the furthest offset, so an offset
                // that swings back and forth cannot reset the count forever.
                if (resumed > counters.furthest) {
                  counters.furthest = resumed;
                  counters.stalled = 0;
                } else {
                  counters.stalled++;
                }
                if (counters.stalled < _maxStalledAppends) {
                  offset = resumed;
                  break;
                }
                // No progress: keep the reservation and fail this run so a
                // later run HEAD-resumes instead of re-sending from byte 0.
              }
              return UploadResult.error(
                statusCode: result.statusCode,
                errorMessage: result.detail ?? 'Upload failed (${result.status.name})',
              );
            case RufhStatus.stalled:
              // RUFH-FIX [step 128]: no body progress for the whole stall
              // window. Not a failure and not a cancel: keep the reservation
              // and the server upload, and let the next run HEAD-resume
              // (issue #164).
              _logger.warning('upload.defer deviceAssetId=$deviceAssetId uploadId=$uploadId reason=append-stalled');
              return UploadResult.deferred(reason: 'Upload stalled; the next run resumes it');
            case RufhStatus.quotaExceeded:
              // A quota rejection can arrive on any PATCH that crosses the
              // limit; stop the run the same way a create does (issue #160).
              return UploadResult.error(
                statusCode: 400,
                errorMessage: 'Quota has been exceeded!',
                isQuotaExceeded: true,
              );
            default:
              return UploadResult.error(
                statusCode: result.statusCode,
                errorMessage: result.detail ?? 'Upload failed (${result.status.name})',
              );
          }
        }

        if (offset >= fileSize && row != null) {
          // The final piece was sent but its 200 answer was lost; the loop
          // only exits here via a HEAD re-sync that did not report completed.
          // Re-HEAD to learn the outcome rather than re-sending everything.
          final head = await _getOffset(uploadId, abortTrigger);
          if (head.status == RufhStatus.completed) {
            await _uploads.deleteByLocalAssetId(key);
            return succeed(uploadId, null);
          }
          if (head.status == RufhStatus.appended && head.offset == fileSize) {
            // The server holds every byte but never finalised the upload (a
            // failed completion or a crash during the final re-hash). An empty
            // PATCH with Upload-Complete: ?1 finishes it (issue #148).
            final done = await _client.append(
              uploadId: uploadId,
              offset: fileSize,
              file: currentFile,
              start: fileSize,
              end: fileSize - 1,
              isLast: true,
              resumeRecover: resumeRecover,
              abortTrigger: abortTrigger,
            );
            if (done.status == RufhStatus.completed) {
              await _uploads.deleteByLocalAssetId(key);
              return succeed(uploadId, done.assetId);
            }
            if (done.status == RufhStatus.stalled) {
              // Defensive: the empty completing PATCH is never armed, so this
              // cannot be produced today; defer rather than fail if it ever is.
              return UploadResult.deferred(reason: 'Upload stalled; the next run resumes it');
            }
            if (done.status == RufhStatus.checksumMismatch) {
              // RUFH-FIX [step 119]: the completing PATCH itself can be the one
              // that finds the kept upload corrupt (B2). Enter the same
              // recovery entry point the append loop uses.
              final recovered = await _recoverFromChecksumMismatch(
                done.offset,
                key: key,
                uploadId: uploadId,
                file: currentFile,
                fileSize: fileSize,
                resumeRecover: resumeRecover,
                maxAppendSize: capability?.maxAppendSize,
                counters: counters,
                deviceAssetId: deviceAssetId,
                cachedChecksum: cachedChecksum,
                checksum: base64Sha1,
                ownAssetRow: reservationKey == null,
                onProgress: onProgress,
                abortTrigger: abortTrigger,
              );
              switch (recovered.outcome) {
                case _RecoveryOutcome.success:
                  // RUFH-FIX [step 121]: same completion marker as the normal
                  // path for a recovered completing PATCH (issue #170).
                  return succeed(uploadId, recovered.result!.remoteAssetId);
                case _RecoveryOutcome.deferred:
                  return recovered.result!;
                case _RecoveryOutcome.failed:
                  return recovered.result!;
                case _RecoveryOutcome.resume:
                  continue;
                case _RecoveryOutcome.restart:
                  if (recovered.consumesRestart) {
                    restarts++;
                    if (restarts > _maxRestarts) {
                      return UploadResult.error(statusCode: 460, errorMessage: 'Checksum mismatch');
                    }
                  }
                  base64Sha1 = recovered.checksum ?? base64Sha1;
                  row = null;
                  continue;
              }
            }
          }
          return UploadResult.error(errorMessage: 'Upload did not complete (${head.status.name})');
        }
      }
    } on http.RequestAbortedException {
      _logger.info('upload.cancel deviceAssetId=$deviceAssetId reason=aborted');
      _logger.warning('Upload $logContext was cancelled');
      // A pause/restart (stopForegroundBackup, app backgrounding, "restarting
      // the backup") must NOT release the server reservation: the next run
      // resumes it via HEAD (A6). A7's DELETE is only for the item being
      // removed or the local asset deleted — not a mere pause — so keep the
      // stored row and let the server hold the partial upload for resume.
      return UploadResult.cancelled();
    } catch (error, stackTrace) {
      _logger.info('upload.fail deviceAssetId=$deviceAssetId error=$error');
      _logger.warning('Error uploading $logContext', error, stackTrace);
      return UploadResult.error(errorMessage: error.toString());
    }
  }

  /// RUFH-FIX [step 118]: checksum-mismatch recovery, one entry point for every
  /// 460 site. Re-validate the source first (R1), then roll the damaged tail
  /// back in bounded steps, or cleanly restart when the upload cannot be
  /// rescued. Returns the next step for the run loop.
  Future<_RecoveryResult> _recoverFromChecksumMismatch(
    int? offset, {
    required String key,
    required String uploadId,
    required File file,
    required int fileSize,
    required bool resumeRecover,
    required int? maxAppendSize,
    required _AppendCounters counters,
    required String deviceAssetId,
    required String? cachedChecksum,
    required String checksum,
    required bool ownAssetRow,
    void Function(int bytes, int totalBytes)? onProgress,
    required Future<void>? abortTrigger,
  }) async {
    // R1: a source that no longer matches the reservation can never pass the
    // server's final SHA-1 gate. Discard and recreate with the new hash; this
    // touches none of the append counters and costs no restart.
    final row = await _uploads.getByLocalAssetId(key);
    if (row != null) {
      final source = await _sourceCheck(row, fileSize, file);
      if (source.changed) {
        _logger.info('upload.recover deviceAssetId=$deviceAssetId uploadId=$uploadId outcome=source-changed');
        if (ownAssetRow) {
          await _repairCachedChecksum(deviceAssetId, cachedChecksum, source.checksum);
        }
        final discarded = await _discard(key, row, abortTrigger);
        if (discarded == RufhCancelResult.unknown) {
          // No create while the old reservation may survive, and no ladder: the
          // next run retries the DELETE with the row intact (issue #137).
          _logger.warning(
            'upload.defer deviceAssetId=$deviceAssetId uploadId=${row.uploadUrl} reason=unconfirmed-cancel',
          );
          return _RecoveryResult(
            outcome: _RecoveryOutcome.failed,
            result: UploadResult.deferred(
              reason: 'The old reservation could not be cancelled; keeping it for the next run',
            ),
          );
        }
        // RUFH-FIX [step 139]: the check already computed the fresh SHA-1; the
        // restart uses it without a second pass over the file (issue #174).
        if (source.checksum == null) {
          return _RecoveryResult(
            outcome: _RecoveryOutcome.failed,
            result: UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId'),
          );
        }
        return _RecoveryResult(outcome: _RecoveryOutcome.restart, checksum: source.checksum);
      }
    }
    if (offset == null) {
      // A proxy stripped Upload-Offset: the client never acts on an offset it
      // cannot trust, so the kept upload is cancelled and replaced.
      return _cleanRestart(key: key, uploadId: uploadId, reason: 'no-offset', abortTrigger: abortTrigger);
    }
    return _runRollbackLadder(
      key: key,
      uploadId: uploadId,
      file: file,
      fileSize: fileSize,
      offset: offset,
      checksum: checksum,
      resumeRecover: resumeRecover,
      maxAppendSize: maxAppendSize,
      counters: counters,
      deviceAssetId: deviceAssetId,
      onProgress: onProgress,
      abortTrigger: abortTrigger,
    );
  }

  /// Rolls the kept upload back tier by tier and resends the tail. `o` is only
  /// ever updated from a 460/409/HEAD response (the authoritative offset).
  Future<_RecoveryResult> _runRollbackLadder({
    required String key,
    required String uploadId,
    required File file,
    required int fileSize,
    required int offset,
    required String checksum,
    required bool resumeRecover,
    required int? maxAppendSize,
    required _AppendCounters counters,
    required String deviceAssetId,
    void Function(int bytes, int totalBytes)? onProgress,
    required Future<void>? abortTrigger,
  }) async {
    var o = offset;
    tierLoop:
    for (var tier = 0; tier < recoveryRollbackTiers.length; tier++) {
      final rollback = recoveryRollbackTiers[tier];
      var staleRetries = 0;
      var serverFailures = 0;

      tierRetry:
      while (true) {
        // Shorten the upload to this tier's target.
        truncatePhase:
        while (true) {
          final target = _rollbackTarget(o, fileSize, rollback);
          if (target == o) {
            // Nothing left to roll back at this tier: confirm the offset with the
            // server, then send the remaining bytes.
            final head = await _getOffset(uploadId, abortTrigger);
            switch (head.status) {
              case RufhStatus.completed:
                await _uploads.deleteByLocalAssetId(key);
                return _recoverySuccess(uploadId);
              case RufhStatus.appended:
                final confirmed = head.offset ?? o;
                if (confirmed == o) {
                  break truncatePhase;
                }
                o = confirmed;
                continue truncatePhase;
              case RufhStatus.notFound:
                return _cleanRestart(key: key, uploadId: uploadId, reason: 'confirm-gone', abortTrigger: abortTrigger);
              default:
                return _recoveryError(head);
            }
          }

          _logger.info(
            'upload.recover deviceAssetId=$deviceAssetId uploadId=$uploadId phase=truncate '
            'tier=${tier + 1} rollback=$rollback target=$target offset=$o',
          );
          final truncated = await _client.truncate(
            uploadId: uploadId,
            target: target,
            expected: o,
            abortTrigger: abortTrigger,
          );
          switch (truncated.status) {
            case RufhStatus.truncated:
              o = truncated.offset ?? target;
              counters.busy = 0;
              counters.stalled = 0;
              break truncatePhase;
            case RufhStatus.offsetMismatch:
              if (truncated.offset == null) {
                return _cleanRestart(
                  key: key,
                  uploadId: uploadId,
                  reason: 'truncate-409-no-offset',
                  abortTrigger: abortTrigger,
                );
              }
              o = truncated.offset!;
              if (++staleRetries > 2) {
                // Budget spent: one final HEAD re-sync, then advance to the next
                // tier with the refreshed offset.
                final head = await _getOffset(uploadId, abortTrigger);
                switch (head.status) {
                  case RufhStatus.completed:
                    await _uploads.deleteByLocalAssetId(key);
                    return _recoverySuccess(uploadId);
                  case RufhStatus.appended:
                    o = head.offset ?? o;
                    continue tierLoop;
                  case RufhStatus.notFound:
                    return _cleanRestart(
                      key: key,
                      uploadId: uploadId,
                      reason: 'truncate-stale-gone',
                      abortTrigger: abortTrigger,
                    );
                  default:
                    return _recoveryError(head);
                }
              }
            case RufhStatus.alreadyCompleted:
              // The upload completed while the tail was being rolled back.
              await _uploads.deleteByLocalAssetId(key);
              return _recoverySuccess(uploadId);
            case RufhStatus.notFound:
              return _cleanRestart(key: key, uploadId: uploadId, reason: 'truncate-404', abortTrigger: abortTrigger);
            case RufhStatus.targetOutOfRange:
              return _cleanRestart(key: key, uploadId: uploadId, reason: 'truncate-400', abortTrigger: abortTrigger);
            case RufhStatus.busy:
              if (++counters.busy >= _maxStalledAppends) {
                return _cleanRestart(key: key, uploadId: uploadId, reason: 'truncate-busy', abortTrigger: abortTrigger);
              }
              await _wait(truncated.retryAfterSeconds, abortTrigger);
            case RufhStatus.failure:
              // A 5xx or a dropped connection: retry the truncate once, then give
              // up on the kept upload.
              if (++serverFailures >= 2) {
                return _cleanRestart(
                  key: key,
                  uploadId: uploadId,
                  reason: 'truncate-failed',
                  abortTrigger: abortTrigger,
                );
              }
            default:
              return _cleanRestart(
                key: key,
                uploadId: uploadId,
                reason: 'truncate-unexpected',
                abortTrigger: abortTrigger,
              );
          }
        }

        // Re-send the tail [target, S) in pieces no larger than the server's
        // advertised cap. Only the final piece is completing, so a 460 still
        // originates from exactly one piece per tier (plan §5.2 Rev 8).
        final target = o;
        var pieceBytes = pieceSize(maxAppendSize);
        var cursor = target;
        while (true) {
          final end = cursor + pieceBytes - 1 < fileSize ? cursor + pieceBytes - 1 : fileSize - 1;
          final isLast = end == fileSize - 1;
          final appended = await _client.append(
            uploadId: uploadId,
            offset: cursor,
            file: file,
            start: cursor,
            end: end,
            isLast: isLast,
            resumeRecover: resumeRecover,
            abortTrigger: abortTrigger,
            onProgress: onProgress == null ? null : (bytes, _) => onProgress(cursor + bytes, fileSize),
          );
          _logger.info(
            'upload.recover deviceAssetId=$deviceAssetId uploadId=$uploadId phase=append '
            'tier=${tier + 1} offset=$cursor pieceBytes=${end - cursor + 1} isLast=$isLast '
            'status=${appended.status.name}',
          );
          switch (appended.status) {
            case RufhStatus.completed:
              await _uploads.deleteByLocalAssetId(key);
              return _RecoveryResult(
                outcome: _RecoveryOutcome.success,
                result: UploadResult.success(remoteAssetId: appended.assetId ?? uploadId),
              );
            case RufhStatus.alreadyCompleted:
              // RUFH-FIX [step 147]: a ladder resend can find the upload already
              // completed and removed, exactly as an append can; answer it the
              // way the main loop does, so the run ends in success instead of
              // an item error (issue #115).
              await _uploads.deleteByLocalAssetId(key);
              final existingId = await _client.findExistingAsset(checksum, abortTrigger: abortTrigger);
              if (existingId != null) {
                return _RecoveryResult(
                  outcome: _RecoveryOutcome.success,
                  result: UploadResult.success(remoteAssetId: existingId),
                );
              }
              return _RecoveryResult(
                outcome: _RecoveryOutcome.failed,
                result: UploadResult.error(statusCode: 400, errorMessage: 'Asset already uploaded'),
              );
            case RufhStatus.appended:
              // Every accepted piece resets the busy and stalled budgets.
              counters.busy = 0;
              counters.stalled = 0;
              cursor = appended.offset ?? (end + 1);
              if (cursor > counters.furthest) {
                counters.furthest = cursor;
              }
              if (isLast) {
                // Accepted but not finalised: resume so the post-loop empty
                // completing PATCH finishes the upload.
                return _RecoveryResult(outcome: _RecoveryOutcome.resume, offset: cursor);
              }
            case RufhStatus.checksumMismatch:
              // The tail is still corrupt: keep O and advance to a deeper tier.
              o = appended.offset ?? o;
              continue tierLoop;
            case RufhStatus.offsetMismatch:
              final head = await _getOffset(uploadId, abortTrigger);
              switch (head.status) {
                case RufhStatus.completed:
                  await _uploads.deleteByLocalAssetId(key);
                  return _recoverySuccess(uploadId);
                case RufhStatus.appended:
                  final confirmed = head.offset ?? o;
                  if (confirmed > counters.furthest) {
                    counters.furthest = confirmed;
                    counters.stalled = 0;
                  } else {
                    counters.stalled++;
                  }
                  if (counters.stalled >= _maxStalledAppends) {
                    return _cleanRestart(
                      key: key,
                      uploadId: uploadId,
                      reason: 'append-stalled',
                      abortTrigger: abortTrigger,
                    );
                  }
                  o = confirmed;
                  // Re-evaluate this tier from the server's offset.
                  continue tierRetry;
                case RufhStatus.notFound:
                  return _cleanRestart(
                    key: key,
                    uploadId: uploadId,
                    reason: 'append-409-gone',
                    abortTrigger: abortTrigger,
                  );
                default:
                  return _recoveryError(head);
              }
            case RufhStatus.stalled:
              // The ladder resend stalled: leave the upload and the row for the
              // next run, no clean restart (issue #164).
              _logger.warning('upload.defer deviceAssetId=$deviceAssetId uploadId=$uploadId reason=ladder-stalled');
              return _RecoveryResult(
                outcome: _RecoveryOutcome.deferred,
                result: UploadResult.deferred(reason: 'Upload stalled; the next run resumes it'),
              );
            case RufhStatus.busy:
              if (++counters.busy >= _maxStalledAppends) {
                return _cleanRestart(key: key, uploadId: uploadId, reason: 'append-busy', abortTrigger: abortTrigger);
              }
              await _wait(appended.retryAfterSeconds, abortTrigger);
            case RufhStatus.failure:
              if (appended.statusCode == 413) {
                // A 413 means the cap shrank after the capability was read:
                // re-chunk from the latest cached value when it is smaller,
                // otherwise this tail can never fit and the tier is spent (the
                // last tier clean-restarts). Never resume into the cycle.
                final refreshed = pieceSize(UploadCapabilityService().cached()?.maxAppendSize);
                if (refreshed < pieceBytes) {
                  pieceBytes = refreshed;
                  continue;
                }
                continue tierLoop;
              }
              // A lost or dropped PATCH: ask the server how many bytes it kept.
              final head = await _getOffset(uploadId, abortTrigger);
              if (head.status == RufhStatus.completed) {
                await _uploads.deleteByLocalAssetId(key);
                return _recoverySuccess(uploadId);
              }
              if (head.status == RufhStatus.appended) {
                final resumed = head.offset ?? cursor;
                if (resumed > target) {
                  // Genuine partial progress: let the main loop send the rest.
                  counters.busy = 0;
                  counters.stalled = 0;
                  if (resumed > counters.furthest) {
                    counters.furthest = resumed;
                  }
                  return _RecoveryResult(outcome: _RecoveryOutcome.resume, offset: resumed);
                }
                // No progress at this tier: advance instead of re-entering the
                // main loop at the same tier.
                continue tierLoop;
              }
              if (head.status == RufhStatus.notFound) {
                return _cleanRestart(key: key, uploadId: uploadId, reason: 'append-gone', abortTrigger: abortTrigger);
              }
              return _recoveryError(head);
            case RufhStatus.notFound:
              return _cleanRestart(key: key, uploadId: uploadId, reason: 'append-404', abortTrigger: abortTrigger);
            case RufhStatus.quotaExceeded:
              return _RecoveryResult(
                outcome: _RecoveryOutcome.failed,
                result: UploadResult.error(
                  statusCode: 400,
                  errorMessage: 'Quota has been exceeded!',
                  isQuotaExceeded: true,
                ),
              );
            default:
              return _recoveryError(appended);
          }
        }
      }
    }
    // Every tier still 460: replace the upload rather than give up outright.
    return _cleanRestart(key: key, uploadId: uploadId, reason: 'tiers-exhausted', abortTrigger: abortTrigger);
  }

  /// Cancels the kept upload, then either replaces it (one restart) or reports
  /// a terminal result. Only `removed` permits a create: an unconfirmed cancel
  /// may have left the reservation in place.
  Future<_RecoveryResult> _cleanRestart({
    required String key,
    required String uploadId,
    required String reason,
    required Future<void>? abortTrigger,
  }) async {
    _logger.info('upload.recover uploadId=$uploadId phase=clean-restart reason=$reason');
    var cancelled = await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
    if (cancelled == RufhCancelResult.unknown) {
      cancelled = await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
    }
    switch (cancelled) {
      case RufhCancelResult.removed:
        await _uploads.deleteByLocalAssetId(key);
        return const _RecoveryResult(outcome: _RecoveryOutcome.restart, consumesRestart: true);
      case RufhCancelResult.alreadyCompleted:
        // The upload completed after the 460: the asset exists, no create.
        await _uploads.deleteByLocalAssetId(key);
        return _recoverySuccess(uploadId);
      case RufhCancelResult.unknown:
        // RUFH-FIX [step 137]: never create while the old reservation may
        // survive on the server. Keep the row and defer, so the next run
        // retries the cancel with the upload id intact, as the discard path
        // already does (issue #137 rule).
        _logger.warning('upload.defer uploadId=$uploadId reason=unconfirmed-cancel');
        return _RecoveryResult(
          outcome: _RecoveryOutcome.deferred,
          result: UploadResult.deferred(reason: 'The kept upload could not be cancelled; keeping it for the next run'),
        );
    }
  }

  _RecoveryResult _recoverySuccess(String uploadId) => _RecoveryResult(
    outcome: _RecoveryOutcome.success,
    result: UploadResult.success(remoteAssetId: uploadId),
  );

  _RecoveryResult _recoveryError(RufhResult result) => _RecoveryResult(
    outcome: _RecoveryOutcome.failed,
    result: UploadResult.error(
      statusCode: result.statusCode,
      errorMessage: result.detail ?? 'Upload failed (${result.status.name})',
    ),
  );

  /// The rollback target for one tier: never below zero and never above the
  /// declared length, even when a response reports a larger offset.
  static int _rollbackTarget(int offset, int fileSize, int rollback) {
    final base = offset < fileSize ? offset : fileSize;
    final target = base - rollback;
    return target > 0 ? target : 0;
  }

  /// Creates the upload, retrying a 503 busy answer a bounded number of times.
  Future<RufhResult> _create(
    RufhAssetData assetData,
    int fileSize,
    String base64Sha1,
    Future<void>? abortTrigger,
  ) async {
    for (var attempt = 0; attempt < 5; attempt++) {
      final result = await _client.create(
        totalBytes: fileSize,
        base64Sha1: base64Sha1,
        assetData: assetData,
        abortTrigger: abortTrigger,
      );
      if (result.status != RufhStatus.busy) {
        return result;
      }
      await _wait(result.retryAfterSeconds, abortTrigger);
    }
    return const RufhResult(RufhStatus.busy);
  }

  /// Reads the offset, retrying both a 503 busy answer and a transient network
  /// failure a bounded number of times. The HEAD that re-syncs after a dropped
  /// PATCH often runs while the network is still down, so a single `failure`
  /// must not end the upload.
  /// RUFH-FIX [step 173]: one format for every logged HEAD answer; [reason]
  /// marks a HEAD sent inside the append loop to recover the offset (issue #188).
  void _logHead(String deviceAssetId, String uploadId, RufhResult head, {String? reason}) {
    _logger.info(
      'upload.head deviceAssetId=$deviceAssetId uploadId=$uploadId offset=${head.offset} complete=${head.status == RufhStatus.completed} status=${head.status.name}'
      '${reason == null ? '' : ' reason=$reason'}',
    );
  }

  Future<RufhResult> _getOffset(String uploadId, Future<void>? abortTrigger) async {
    for (var attempt = 0; attempt < 5; attempt++) {
      final result = await _client.getOffset(uploadId: uploadId, abortTrigger: abortTrigger);
      if (result.status == RufhStatus.busy) {
        await _wait(result.retryAfterSeconds, abortTrigger);
        continue;
      }
      if (result.status == RufhStatus.failure) {
        await _delay(headRetryDelay, abortTrigger);
        continue;
      }
      return result;
    }
    return const RufhResult(RufhStatus.busy);
  }

  /// RUFH-FIX [step 149]: true when [error] is the OS saying the file is gone.
  /// A missing path has to be treated as re-acquirable; any other file error
  /// (permissions, I/O) is a real failure.
  static bool _isMissingFile(Object error) =>
      error is PathNotFoundException || (error is FileSystemException && error.osError?.errorCode == 2);

  /// RUFH-FIX [step 149]: stats [file], asking the caller for a fresh export
  /// once when the temporary file has been deleted (issue #179). `File.stat()`
  /// reports a missing path as [FileSystemEntityType.notFound] instead of
  /// throwing, so both shapes are handled. With no fresh export the original
  /// (missing) stat is returned, so the run fails exactly as it did before.
  Future<({File file, FileStat stat, bool reacquired})> _statOrReacquire(
    File file,
    Future<File?> Function()? reacquireFile,
    String deviceAssetId,
  ) async {
    FileStat stat;
    try {
      // ignore: avoid_slow_async_io
      stat = await file.stat();
    } on FileSystemException catch (error) {
      if (!_isMissingFile(error)) {
        rethrow;
      }
      final fresh = await reacquireFile?.call();
      if (fresh == null) {
        rethrow;
      }
      _logger.info('upload.reacquire deviceAssetId=$deviceAssetId reason=missing-export');
      // ignore: avoid_slow_async_io
      return (file: fresh, stat: await fresh.stat(), reacquired: true);
    }
    if (stat.type != FileSystemEntityType.notFound) {
      return (file: file, stat: stat, reacquired: false);
    }
    final fresh = await reacquireFile?.call();
    if (fresh == null) {
      return (file: file, stat: stat, reacquired: false);
    }
    _logger.info('upload.reacquire deviceAssetId=$deviceAssetId reason=missing-export');
    // A second missing export is left to the usual error path.
    // ignore: avoid_slow_async_io
    return (file: fresh, stat: await fresh.stat(), reacquired: true);
  }

  /// SHA-1 (base64) of the file's bytes, matching the server's
  /// `MessageDigest("SHA-1")` + `Base64.NO_WRAP` encoding, so the same
  /// `sha=:<b64>:` repr-digest round-trips. Hashes the file directly (pure Dart)
  /// rather than the native `hashAssets`, which hashes by local asset id and so
  /// cannot hash a motion-video or share-intent file (their ids do not name the
  /// file being uploaded).
  Future<String?> _hashFileSha1(File file) async {
    try {
      final digest = await sha1.bind(file.openRead()).first;
      return base64Encode(digest.bytes);
    } catch (_) {
      return null;
    }
  }

  /// Checks the file against a stored reservation. [changed] is false only when
  /// the size and the SHA-1 both still match; [checksum] is the file's current
  /// SHA-1, or null when it cannot be hashed. Size is a cheap filter; the SHA-1
  /// is the authority. The mtime is not compared: on iOS the file is a temporary
  /// export that is deleted after each asset and re-exported with a new mtime on
  /// the next run (issue #144).
  Future<({bool changed, String? checksum})> _sourceCheck(RufhUploadEntityData row, int fileSize, File file) async {
    final fresh = await _hashFileSha1(file);
    return (changed: fileSize != row.uploadLength || fresh != row.checksum, checksum: fresh);
  }

  /// RUFH-FIX [step 140]: the caller's checksum came from the local asset row,
  /// which is written once and never recomputed. When this run proves it stale,
  /// write the file's current SHA-1 back through the same repository the hash
  /// service uses, so later runs and the standard upload see the right value
  /// (issue #174).
  Future<void> _repairCachedChecksum(String localAssetId, String? cached, String? fresh) async {
    if (_localAssets == null || cached == null || fresh == null || fresh == cached) {
      return;
    }
    await _localAssets.updateHashes({localAssetId: fresh});
    _logger.info('upload.checksum-repaired deviceAssetId=$localAssetId');
  }

  /// Releases a stale or changed reservation. The DELETE runs first and the row
  /// is dropped only once the server confirms it: an unconfirmed cancel keeps
  /// the row with its upload id, so the next run can retry the DELETE instead of
  /// leaking the reservation and its quota until the server's stale cleanup
  /// (issue #137). Retries an unknown answer once, like `_cleanRestart`.
  Future<RufhCancelResult> _discard(String deviceAssetId, RufhUploadEntityData row, Future<void>? abortTrigger) async {
    _logger.info('upload.cancel deviceAssetId=$deviceAssetId uploadId=${row.uploadUrl} reason=stale-or-changed');
    var cancelled = await _client.cancel(uploadId: row.uploadUrl, abortTrigger: abortTrigger);
    if (cancelled == RufhCancelResult.unknown) {
      cancelled = await _client.cancel(uploadId: row.uploadUrl, abortTrigger: abortTrigger);
    }
    if (cancelled != RufhCancelResult.unknown) {
      await _uploads.deleteByLocalAssetId(row.localAssetId);
    }
    return cancelled;
  }

  Future<void> _upsert(
    String localAssetId,
    String serverEndpoint,
    String uploadId,
    int uploadLength,
    String checksum,
    DateTime sourceModifiedAt,
    String? livePhotoPairId,
  ) async {
    await _uploads.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: localAssetId,
        server: serverEndpoint,
        uploadUrl: uploadId,
        uploadLength: uploadLength,
        checksum: checksum,
        sourceModifiedAt: sourceModifiedAt,
        livePhotoPairId: Value(livePhotoPairId),
        createdAt: DateTime.now(),
      ),
    );
  }

  Future<void> _wait(int? retryAfterSeconds, Future<void>? abortTrigger) =>
      _delay(Duration(seconds: retryAfterSeconds ?? 5), abortTrigger);

  Future<void> _delay(Duration duration, Future<void>? abortTrigger) async {
    if (abortTrigger == null) {
      await Future.delayed(duration);
      return;
    }
    // Return early on abort; the next client call observes the completed
    // trigger and throws RequestAbortedException.
    await Future.any([Future.delayed(duration), abortTrigger]);
  }
}

/// Mutable per-run append counters, shared by the append loop and the
/// checksum-mismatch recovery (RUFH-FIX [step 118]).
class _AppendCounters {
  _AppendCounters(this.furthest);

  /// Highest offset the run has reached; no-progress answers are measured
  /// against it.
  int furthest;
  int stalled = 0;
  int busy = 0;
}

enum _RecoveryOutcome { success, restart, resume, deferred, failed }

/// Next step for the run loop after a checksum-mismatch 460.
class _RecoveryResult {
  const _RecoveryResult({required this.outcome, this.result, this.offset, this.checksum, this.consumesRestart = false});

  final _RecoveryOutcome outcome;
  final UploadResult? result;
  final int? offset;

  /// Set only by R1: the fresh hash the replacement create must declare.
  final String? checksum;
  final bool consumesRestart;
}
