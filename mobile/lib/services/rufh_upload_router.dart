import 'dart:async';
import 'dart:io';

import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/data/db/rufh/dao/rufh_upload.dart';
import 'package:immich_mobile/data/db/rufh/database.dart';
import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/asset.service.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';
import 'package:logging/logging.dart';

final rufhUploadRouterProvider = Provider((ref) {
  final uploads = ref.watch(rufhDriftProvider).rufhUploadRepository;
  return RufhUploadRouter(
    uploads: uploads,
    // The worker repairs a stale cached checksum in Immich's database.
    worker: RufhUploadWorker(uploads: uploads, localAssets: ref.watch(driftProvider).localAssetRepository),
  );
});

/// What the resumable start needs about the file, besides what Immich's stock upload sends.
class RufhUploadInfo {
  const RufhUploadInfo({
    required this.deviceAssetId,
    this.reservationKey,
    required this.deviceId,
    required this.fileCreatedAt,
    required this.fileModifiedAt,
    required this.isFavorite,
    required this.livePhotoVideoId,
    required this.iCloudId,
    this.visibility,
    this.metadata,
    this.checksum,
    this.reacquireFile,
  });

  final String deviceAssetId;
  final String? reservationKey;
  final String deviceId;
  final DateTime fileCreatedAt;
  final DateTime fileModifiedAt;
  final bool? isFavorite;
  final String? livePhotoVideoId;
  final String? iCloudId;
  final String? visibility;
  final List<RemoteAssetMetadataItem>? metadata;
  final String? checksum;
  final Future<File?> Function()? reacquireFile;
}

/// Immich's stock upload of one file. `fallbackReason` is set only when the resumable upload was tried and the server
/// did not support it; the stock upload then marks the request as a fallback.
typedef StockUpload = Future<UploadResult> Function(String? fallbackReason);

/// The fork's hook in ForegroundUploadService. It decides, per file, between the resumable upload (RUFH) and Immich's
/// stock multipart upload, and keeps the local reservations of the resumable upload in order. The stock service calls
/// one method where it uploads a file or orders its candidates, and passes its own stock upload as [StockUpload].
///
/// A router built with [RufhUploadRouter.disabled] always takes the stock path and keeps no reservations: the service
/// then behaves exactly as Immich's.
class RufhUploadRouter {
  RufhUploadRouter({required RufhUploadRepository uploads, RufhUploadWorker? worker, bool Function()? isRufh})
    : _uploads = uploads,
      _worker = worker ?? RufhUploadWorker(uploads: uploads),
      _isRufh = isRufh ?? _serverSupportsRufh;

  RufhUploadRouter.disabled() : _uploads = null, _worker = null, _isRufh = _never;

  final RufhUploadRepository? _uploads;
  final RufhUploadWorker? _worker;
  final bool Function() _isRufh;
  final Logger _logger = Logger('RufhUploadRouter');

  static const _motionSuffix = ':livePhotoVideo';

  static bool _never() => false;

  // `RUFH_FORCE_LEGACY` (a `--dart-define`) forces the untouched legacy `uploadFile` path so it can be exercised
  // end-to-end against a RUFH server's legacy endpoint (backward-compat testing). Inert when absent.
  static bool _serverSupportsRufh() =>
      !const bool.fromEnvironment('RUFH_FORCE_LEGACY') &&
      UploadCapabilityService().cached()?.mode == UploadCapabilityMode.rufh;

  /// Uploads one file. When the server supports resumable uploads the file goes through the resumable worker, and a
  /// start the server refuses as unsupported (a 404 or 405 from a stale capability cache) is retried once with [stock],
  /// marked as a fallback so the server can count it. Otherwise this is [stock] alone.
  Future<UploadResult> upload({
    required File file,
    required String originalFileName,
    required RufhUploadInfo info,
    required Completer<void>? cancelToken,
    void Function(int bytes, int totalBytes)? onProgress,
    required String logContext,
    required StockUpload stock,
  }) async {
    final worker = _worker;
    if (worker == null || !_isRufh()) {
      return stock(null);
    }

    final result = await worker.run(
      file: file,
      originalFileName: originalFileName,
      deviceAssetId: info.deviceAssetId,
      reservationKey: info.reservationKey,
      deviceId: info.deviceId,
      fileCreatedAt: info.fileCreatedAt,
      fileModifiedAt: info.fileModifiedAt,
      isFavorite: info.isFavorite,
      livePhotoVideoId: info.livePhotoVideoId,
      iCloudId: info.iCloudId,
      visibility: info.visibility,
      metadata: info.metadata,
      checksum: info.checksum,
      reacquireFile: info.reacquireFile,
      abortTrigger: cancelToken?.future,
      onProgress: onProgress,
      logContext: logContext,
    );
    return result.isLegacyFallback ? stock(vUploadFallbackNotSupported) : result;
  }

  /// Resumes go to the front. Candidates that already hold a server reservation are started before fresh uploads, so
  /// their slots free early. The order within each group is kept.
  Future<List<LocalAsset>> orderCandidates(List<LocalAsset> candidates) async {
    final uploads = _uploads;
    if (uploads == null) {
      return candidates;
    }
    final inFlight = await uploads.getInFlightLocalAssetIds();
    return [
      ...candidates.where((asset) => inFlight.contains(asset.localId)),
      ...candidates.where((asset) => !inFlight.contains(asset.localId)),
    ];
  }

  /// Removes the reservations of an asset that is already on the server: the answer to its completion was lost, and
  /// the worker never runs for this asset again to remove them. A server row, if any, keeps its quota until the
  /// server's stale-upload cleanup removes it (backup.upload.maxAgeHours without activity).
  Future<void> forgetAsset(String localId) async {
    final uploads = _uploads;
    if (uploads == null) {
      return;
    }
    await uploads.deleteByLocalAssetId(localId);
    await uploads.deleteByLocalAssetId('$localId$_motionSuffix');
  }

  /// Removes local resumable reservations that can never be used again because their content is already on the server
  /// (it got there another way, or the answer to its completion was lost). Such an asset is no longer a candidate, so
  /// the upload never runs for it to remove the row.
  /// - A still's row goes only when the asset has a remote copy AND the row's checksum equals the local checksum, so a
  ///   reservation for changed content is kept.
  /// - A live photo's motion-video row goes when its still has a remote copy: the motion video is only uploaded
  ///   together with its still, which is no longer a candidate.
  /// - A row with no local asset (a share intent, or a file deleted from the device) is kept.
  /// Nothing is sent to the server; a server row, if any, keeps its quota until the server's stale-upload cleanup. Each
  /// row is checked on its own, and a failure is logged and does not stop the run.
  Future<void> dropStaleReservations(AssetService assets) async {
    final uploads = _uploads;
    if (uploads == null) {
      return;
    }
    final Set<String> keys;
    try {
      keys = await uploads.getInFlightLocalAssetIds();
    } catch (error, stackTrace) {
      _logger.warning('Could not list resumable reservations', error, stackTrace);
      return;
    }
    for (final key in keys) {
      try {
        final isMotion = key.endsWith(_motionSuffix);
        final local = await assets.getLocalAsset(isMotion ? key.substring(0, key.length - _motionSuffix.length) : key);
        if (local?.remoteId == null) {
          continue;
        }
        if (!isMotion) {
          final row = await uploads.getByLocalAssetId(key);
          if (row == null || row.checksum != local!.checksum) {
            continue;
          }
        }
        await uploads.deleteByLocalAssetId(key);
      } catch (error, stackTrace) {
        _logger.warning('Could not check resumable reservation $key', error, stackTrace);
      }
    }
  }
}
