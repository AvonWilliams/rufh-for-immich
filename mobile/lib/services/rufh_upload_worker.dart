import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' show sha1;
import 'package:drift/drift.dart' show Value;
import 'package:http/http.dart' as http;
import 'package:immich_mobile/data/db/main/dao/rufh_upload.dart';
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/entities/store.entity.dart';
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
  RufhUploadWorker({required this._uploads, RufhClient? client, this.headRetryDelay = const Duration(seconds: 5)})
    : _client = client ?? RufhClient();

  final RufhUploadRepository _uploads;
  final RufhClient _client;
  final Logger _logger = Logger('RufhUploadWorker');

  /// Wait between retries of a HEAD that itself failed (network still down
  /// right after a dropped PATCH). Injectable so tests run without the delay.
  final Duration headRetryDelay;

  /// Number of full restarts (fresh create) allowed before giving up, to bound
  /// the state machine against an upload that keeps disappearing.
  static const int _maxRestarts = 3;

  /// PATCH failures or 409s whose re-sync HEAD shows no progress past the
  /// furthest offset reached before the run gives up, so a server or proxy
  /// that keeps rejecting the PATCH while answering HEAD cannot wedge a worker
  /// slot (issues #15, #19).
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
    String? checksum,
    required Future<void>? abortTrigger,
    void Function(int bytes, int totalBytes)? onProgress,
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
    final resumeRecover = capability?.resumeRecover ?? false;

    try {
      // ignore: avoid_slow_async_io
      final stat = await file.stat();
      final fileSize = stat.size;
      final fileMtime = stat.modified;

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
      final base64Sha1 = (checksum?.isNotEmpty ?? false) ? checksum! : await _hashFileSha1(file);
      if (base64Sha1 == null) {
        return UploadResult.error(errorMessage: 'Failed to hash asset $deviceAssetId');
      }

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
      );

      var row = await _uploads.getByLocalAssetId(key);
      // Stale across a server switch, or the file changed since CREATE: discard
      // the old reservation and start fresh.
      if (row != null && (row.server != serverEndpoint || !await _unchanged(row, fileSize, file))) {
        await _discard(key, row, abortTrigger);
        row = null;
      }

      var restarts = 0;
      while (true) {
        // Resolve the upload id and current offset: fresh create, or HEAD to
        // re-sync an existing reservation.
        String uploadId;
        int offset;
        if (row == null) {
          final created = await _create(assetData, fileSize, base64Sha1, abortTrigger);
          switch (created.status) {
            case RufhStatus.created:
            case RufhStatus.incomplete:
              uploadId = created.uploadId!;
              offset = created.offset ?? 0;
              await _upsert(key, serverEndpoint, uploadId, fileSize, base64Sha1, fileMtime, livePhotoVideoId);
              // The reservation is stored now; without this the check after
              // the append loop never runs for a fresh create, and a create
              // that reports the whole file re-POSTs forever (issue #17).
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
              // to legacy for good (issue #18).
              if (created.statusCode != 404) {
                await UploadCapabilityService().markLegacy();
              }
              return UploadResult.legacyFallback();
            case RufhStatus.alreadyCompleted:
              // An asset with this checksum already exists on the server.
              // Answer like the legacy upload's duplicate: success with the
              // existing asset's id (issue #22).
              final existingId = await _client.findExistingAsset(base64Sha1, abortTrigger: abortTrigger);
              if (existingId != null) {
                _logger.info('upload.duplicate deviceAssetId=$deviceAssetId assetId=$existingId');
                return UploadResult.success(remoteAssetId: existingId);
              }
              return UploadResult.error(statusCode: 400, errorMessage: 'Asset already uploaded');
            case RufhStatus.quotaExceeded:
              // Recognised by problem type or the legacy message; the run stops
              // on the flag as well as the text (issues #23, #32).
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
          _logger.info(
            'upload.head deviceAssetId=$deviceAssetId uploadId=$uploadId offset=${head.offset} complete=${head.status == RufhStatus.completed} status=${head.status.name}',
          );
          switch (head.status) {
            case RufhStatus.completed:
              await _uploads.deleteByLocalAssetId(key);
              // The upload keeps the id of the asset; see server getUploadStatus.
              return succeed(uploadId, null);
            case RufhStatus.appended:
              offset = head.offset ?? 0;
            case RufhStatus.notFound:
              await _uploads.deleteByLocalAssetId(key);
              row = null;
              continue;
            case RufhStatus.legacyFallback:
              // The route is gone, so release the reservation (best-effort: the
              // server may not implement DELETE) and drop the row before the
              // caller retries the file through the legacy uploader (issue #31).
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

        // Append loop.
        var stalledAppends = 0;
        var busyAppends = 0;
        var furthest = offset;
        appendLoop:
        while (offset < fileSize) {
          final end = offset + piece - 1 < fileSize ? offset + piece - 1 : fileSize - 1;
          final result = await _client.append(
            uploadId: uploadId,
            offset: offset,
            file: file,
            start: offset,
            end: end,
            isLast: end == fileSize - 1,
            resumeRecover: resumeRecover,
            abortTrigger: abortTrigger,
            onProgress: onProgress == null ? null : (bytes, _) => onProgress(offset + bytes, fileSize),
          );

          _logger.info(
            'upload.append deviceAssetId=$deviceAssetId uploadId=$uploadId offset=$offset pieceBytes=${end - offset + 1} isLast=${end == fileSize - 1} status=${result.status.name}',
          );

          switch (result.status) {
            case RufhStatus.appended:
              offset = end + 1;
              // Progress clears the busy budget: only consecutive 503s with no
              // accepted append in between count towards the bound (issue #33).
              busyAppends = 0;
              if (offset > furthest) {
                furthest = offset;
                stalledAppends = 0;
              }
            case RufhStatus.completed:
              await _uploads.deleteByLocalAssetId(key);
              return succeed(uploadId, result.assetId);
            case RufhStatus.offsetMismatch:
              final head = await _getOffset(uploadId, abortTrigger);
              if (head.status == RufhStatus.completed) {
                await _uploads.deleteByLocalAssetId(key);
                return succeed(uploadId, null);
              }
              if (head.status == RufhStatus.appended) {
                // Same no-progress budget as the failure branch: a 409 whose
                // HEAD never moves past the furthest offset must not loop
                // forever (issue #19).
                final resumed = head.offset ?? offset;
                if (resumed > furthest) {
                  furthest = resumed;
                  stalledAppends = 0;
                } else {
                  stalledAppends++;
                }
                if (stalledAppends >= _maxStalledAppends) {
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
              // The server already removed the upload: restart from create.
              await _uploads.deleteByLocalAssetId(key);
              row = null;
              restarts++;
              if (restarts > _maxRestarts) {
                return UploadResult.error(statusCode: 460, errorMessage: 'Checksum mismatch');
              }
              break appendLoop;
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
              // run's create finds the duplicate (issue #24).
              final existingId = await _client.findExistingAsset(base64Sha1, abortTrigger: abortTrigger);
              if (existingId != null) {
                return succeed(uploadId, existingId);
              }
              return UploadResult.error(statusCode: 400, errorMessage: 'Asset already uploaded');
            case RufhStatus.busy:
              // A busy PATCH is retried, but only a bounded number of times:
              // a server or proxy that keeps answering 503 would otherwise
              // wedge this worker slot (issue #30). Fail the item and keep the
              // reservation so a later run HEAD-resumes.
              if (++busyAppends >= _maxStalledAppends) {
                return UploadResult.error(
                  statusCode: result.statusCode,
                  errorMessage: result.detail ?? 'Upload busy (${result.status.name})',
                );
              }
              await _wait(result.retryAfterSeconds, abortTrigger);
            case RufhStatus.legacyFallback:
              // The route is gone, so release the reservation (best-effort: the
              // server may not implement DELETE) and drop the row before the
              // caller retries the file through the legacy uploader (issue #31).
              await _client.cancel(uploadId: uploadId, abortTrigger: abortTrigger);
              await _uploads.deleteByLocalAssetId(key);
              await UploadCapabilityService().markLegacy();
              return UploadResult.legacyFallback();
            case RufhStatus.failure:
              // A mid-piece abort (client timeout, network drop) leaves the
              // server holding the bytes it received; HEAD and resume.
              final head = await _getOffset(uploadId, abortTrigger);
              if (head.status == RufhStatus.completed) {
                await _uploads.deleteByLocalAssetId(key);
                return succeed(uploadId, null);
              }
              if (head.status == RufhStatus.appended) {
                final resumed = head.offset ?? offset;
                // Progress only counts past the furthest offset, so an offset
                // that swings back and forth cannot reset the count forever.
                if (resumed > furthest) {
                  furthest = resumed;
                  stalledAppends = 0;
                } else {
                  stalledAppends++;
                }
                if (stalledAppends < _maxStalledAppends) {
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
            case RufhStatus.quotaExceeded:
              // A quota rejection can arrive on any PATCH that crosses the
              // limit; stop the run the same way a create does (issue #32).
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
            // PATCH with Upload-Complete: ?1 finishes it (issue #20).
            final done = await _client.append(
              uploadId: uploadId,
              offset: fileSize,
              file: file,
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

  /// True when the file still matches the stored reservation. Size is a cheap
  /// filter; the SHA-1 is the authority. The mtime is not compared: on iOS the
  /// file is a temporary export that is deleted after each asset and
  /// re-exported with a new mtime on the next run (issue #16).
  Future<bool> _unchanged(RufhUploadEntityData row, int fileSize, File file) async {
    if (fileSize != row.uploadLength) {
      return false;
    }
    final fresh = await _hashFileSha1(file);
    return fresh != null && fresh == row.checksum;
  }

  Future<void> _discard(String deviceAssetId, RufhUploadEntityData row, Future<void>? abortTrigger) async {
    _logger.info('upload.cancel deviceAssetId=$deviceAssetId uploadId=${row.uploadUrl} reason=stale-or-changed');
    // DELETE first, then drop the row: if the DELETE is interrupted the row
    // survives so a later run can retry it, instead of leaking the reservation.
    await _client.cancel(uploadId: row.uploadUrl, abortTrigger: abortTrigger);
    await _uploads.deleteByLocalAssetId(row.localAssetId);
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
