import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/data/db/main/dao/rufh_upload.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart' hide AssetVisibility;
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/asset.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/extensions/network_capability_extensions.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/infrastructure/repositories/backup.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/settings.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/storage.repository.dart';
import 'package:immich_mobile/platform/connectivity_api.g.dart';
import 'package:immich_mobile/providers/infrastructure/asset.provider.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/providers/infrastructure/platform.provider.dart';
import 'package:immich_mobile/providers/infrastructure/storage.provider.dart';
import 'package:immich_mobile/repositories/asset_media.repository.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:immich_mobile/services/asset_metadata_builder.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';
import 'package:logging/logging.dart';
import 'package:openapi/api.dart';
import 'package:path/path.dart' as p;
import 'package:photo_manager/photo_manager.dart' show PMProgressHandler;

/// Callbacks for upload progress and status updates
class UploadCallbacks {
  final void Function(String id, String filename, int bytes, int totalBytes)? onProgress;
  final void Function(String localId, String remoteId)? onSuccess;
  final void Function(String id, String errorMessage)? onError;
  final void Function(String id, double progress)? onICloudProgress;

  const UploadCallbacks({this.onProgress, this.onSuccess, this.onError, this.onICloudProgress});
}

final foregroundUploadServiceProvider = Provider((ref) {
  final db = ref.watch(driftProvider);
  // ignore: dispose-provided-instances
  return ForegroundUploadService(
    ref.watch(uploadRepositoryProvider),
    ref.watch(storageRepositoryProvider),
    db.backupRepository,
    ref.watch(connectivityApiProvider),
    ref.watch(assetMediaRepositoryProvider),
    ref.watch(assetServiceProvider),
    db.rufhUploadRepository,
    // RUFH-FIX [step 140]: the worker repairs a stale cached checksum (issue #174).
    rufhWorker: RufhUploadWorker(uploads: db.rufhUploadRepository, localAssets: db.localAssetRepository),
  );
});

/// Service for handling foreground HTTP uploads
///
/// This service handles synchronous uploads using HTTP client with
/// concurrent worker pools. Used for manual backups, auto backups
/// (foreground mode), and share intent uploads.
class ForegroundUploadService {
  ForegroundUploadService(
    this._uploadRepository,
    this._storageRepository,
    this._backupRepository,
    this._connectivityApi,
    this._assetMediaRepository,
    this._assetService,
    this._rufhUploadRepository, {
    RufhUploadWorker? rufhWorker,
  }) : _rufhWorker = rufhWorker ?? RufhUploadWorker(uploads: _rufhUploadRepository);

  final UploadRepository _uploadRepository;
  final StorageRepository _storageRepository;
  final BackupRepository _backupRepository;
  final ConnectivityApi _connectivityApi;
  final AssetMediaRepository _assetMediaRepository;
  final AssetService _assetService;
  final RufhUploadRepository _rufhUploadRepository;
  final RufhUploadWorker _rufhWorker;
  final Logger _logger = Logger('ForegroundUploadService');

  /// Cancellation of the run that is current right now (#129). Each run owns its own
  /// token, so a cancelled run can never abort the run that replaced it.
  Completer<void>? _currentCancelToken;

  Future<({int total, int remainder, int processing})> getBackupCounts(String userId) {
    return _backupRepository.getAllCounts(userId);
  }

  Future<List<LocalAsset>> getBackupCandidates(String userId, {bool onlyHashed = true}) {
    return _backupRepository.getCandidates(userId, onlyHashed: onlyHashed);
  }

  /// Bulk upload of backup candidates from selected albums
  Future<void> uploadCandidates(
    String userId,
    Completer<void> cancelToken, {
    UploadCallbacks callbacks = const UploadCallbacks(),
    bool useSequentialUpload = false,
  }) async {
    await _dropStaleReservations();
    final candidates = await _backupRepository.getCandidates(userId);
    if (candidates.isEmpty) {
      return;
    }

    // A9 queue rule: resumes go to the front. Candidates that already hold a
    // server reservation finish first (freeing their slot) before fresh
    // uploads start. Partition preserves the existing createdAt-desc order
    // within each group.
    final inFlight = await _rufhUploadRepository.getInFlightLocalAssetIds();
    final ordered = [
      ...candidates.where((asset) => inFlight.contains(asset.localId)),
      ...candidates.where((asset) => !inFlight.contains(asset.localId)),
    ];

    final networkCapabilities = await _connectivityApi.getCapabilities();
    final hasWifi = networkCapabilities.isUnmetered;
    _logger.info('Network capabilities: $networkCapabilities, hasWifi/isUnmetered: $hasWifi');

    if (useSequentialUpload) {
      await _uploadSequentially(items: ordered, cancelToken: cancelToken, hasWifi: hasWifi, callbacks: callbacks);
    } else {
      await _executeWithWorkerPool<LocalAsset>(
        items: ordered,
        cancelToken: cancelToken,
        shouldSkip: (asset) {
          final requireWifi = _shouldRequireWiFi(asset);
          return requireWifi && !hasWifi;
        },
        processItem: (asset) => uploadSingleAsset(asset, cancelToken, callbacks: callbacks),
      );
    }
  }

  /// Sequential upload - used for background isolate where concurrent HTTP clients may cause issues
  Future<void> _uploadSequentially({
    required List<LocalAsset> items,
    required Completer<void> cancelToken,
    required bool hasWifi,
    required UploadCallbacks callbacks,
  }) async {
    await _storageRepository.clearCache();
    final token = cancelToken;
    _currentCancelToken = token;

    for (final asset in items) {
      if (token.isCompleted) {
        break;
      }

      final requireWifi = _shouldRequireWiFi(asset);
      if (requireWifi && !hasWifi) {
        _logger.warning('Skipping upload for ${asset.id} because it requires WiFi');
        continue;
      }

      await uploadSingleAsset(asset, token, callbacks: callbacks);
    }
  }

  /// Manually upload picked local assets
  Future<void> uploadManual(
    List<LocalAsset> localAssets, {
    Completer<void>? cancelToken,
    UploadCallbacks callbacks = const UploadCallbacks(),
  }) async {
    if (localAssets.isEmpty) {
      return;
    }

    await _executeWithWorkerPool<LocalAsset>(
      items: localAssets,
      cancelToken: cancelToken,
      processItem: (asset) => uploadSingleAsset(asset, cancelToken, callbacks: callbacks),
    );
  }

  /// Upload files from shared intent
  Future<void> uploadShareIntent(
    List<File> files, {
    Completer<void>? cancelToken,
    void Function(String fileId, int bytes, int totalBytes)? onProgress,
    void Function(String fileId, String remoteAssetId)? onSuccess,
    void Function(String fileId, String errorMessage)? onError,
  }) async {
    if (files.isEmpty) {
      return;
    }
    await _executeWithWorkerPool<File>(
      items: files,
      cancelToken: cancelToken,
      processItem: (file) async {
        final fileId = p.hash(file.path).toString();

        final result = await _uploadSingleFile(
          file,
          deviceAssetId: fileId,
          cancelToken: cancelToken,
          onProgress: (bytes, totalBytes) => onProgress?.call(fileId, bytes, totalBytes),
        );

        if (result.isSuccess) {
          onSuccess?.call(fileId, result.remoteAssetId!);
        } else if (result.isDeferred) {
          _logger.info("Deferred share intent $fileId | ${result.errorMessage ?? 'left for the next run'}");
        } else if (!result.isCancelled && result.errorMessage != null) {
          _logger.warning("Error(${result.statusCode}) uploading $fileId", result.error ?? result.errorMessage);
          onError?.call(fileId, result.errorMessage!);
        }
      },
    );
  }

  void cancel() {
    _abortRun(_currentCancelToken);
  }

  void _abortRun(Completer<void>? token) {
    if (token != null && !token.isCompleted) {
      token.complete();
    }
  }

  /// Generic worker pool for concurrent uploads
  ///
  /// [items] - List of items to process
  /// [cancelToken] - Token to cancel the operation
  /// [processItem] - Function to process each item with an HTTP client
  /// [shouldSkip] - Optional function to skip items (e.g., WiFi requirement check)
  /// [concurrentWorkers] - Number of concurrent workers (default: 3)
  Future<void> _executeWithWorkerPool<T>({
    required List<T> items,
    required Completer<void>? cancelToken,
    required Future<void> Function(T item) processItem,
    bool Function(T item)? shouldSkip,
    int concurrentWorkers = 3,
  }) async {
    await _storageRepository.clearCache();
    // A run without a caller token still needs one of its own: cancel() targets the
    // current run, and a late worker from an older run must not affect this one.
    final token = cancelToken ?? Completer<void>();
    _currentCancelToken = token;

    int currentIndex = 0;

    Future<void> worker() async {
      while (true) {
        if (token.isCompleted) {
          break;
        }

        final index = currentIndex;
        if (index >= items.length) {
          break;
        }
        currentIndex++;

        final item = items[index];

        if (shouldSkip?.call(item) ?? false) {
          continue;
        }

        await processItem(item);
      }
    }

    final workerFutures = <Future<void>>[];
    for (int i = 0; i < concurrentWorkers; i++) {
      workerFutures.add(worker());
    }

    await Future.wait(workerFutures);
  }

  @visibleForTesting
  Future<void> uploadSingleAsset(
    LocalAsset asset,
    Completer<void>? cancelToken, {
    required UploadCallbacks callbacks,
  }) async {
    final t = StaticTranslations.instance;
    final assetNotFoundOnDevice = CurrentPlatform.isAndroid
        ? t.asset_not_found_on_device_android
        : t.asset_not_found_on_device_ios;
    File? file;
    File? livePhotoFile;

    try {
      final remoteId = (await _assetService.getLocalAsset(asset.id))?.remoteId;
      if (remoteId != null) {
        // RUFH-FIX #71: the asset is on the server, so a resumable reservation left by a lost answer is stale; the
        // worker never runs for this asset again to remove it. A server row, if any, keeps its quota until the
        // server's stale-upload cleanup removes it (backup.upload.maxAgeHours without activity).
        await _rufhUploadRepository.deleteByLocalAssetId(asset.localId!);
        await _rufhUploadRepository.deleteByLocalAssetId('${asset.localId}:livePhotoVideo');
        await _handleUploadSuccess(asset, remoteId, callbacks);
        return;
      }

      final entity = await _storageRepository.getAssetEntityForAsset(asset);
      if (entity == null) {
        callbacks.onError?.call(asset.localId!, assetNotFoundOnDevice);
        return;
      }

      final isAvailableLocally = await _storageRepository.isAssetAvailableLocally(asset.id);

      // RUFH-FIX [step 159]: how the motion video is re-exported when its temporary copy is deleted before the
      // worker reads it (#180). Set on the branch that first obtains the file.
      Future<File?> Function()? reacquireMotionFile;

      if (!isAvailableLocally && CurrentPlatform.isIOS) {
        _logger.info("Loading iCloud asset ${asset.id} - ${asset.name}");

        // Create progress handler for iCloud download
        PMProgressHandler? progressHandler;
        StreamSubscription? progressSubscription;

        progressHandler = PMProgressHandler();
        progressSubscription = progressHandler.stream.listen((event) {
          callbacks.onICloudProgress?.call(asset.localId!, event.progress);
        });

        try {
          file = await _storageRepository.loadFileFromCloud(asset.id, progressHandler: progressHandler);
          if (entity.isLivePhoto) {
            reacquireMotionFile = () => _storageRepository.loadMotionFileFromCloud(asset.id);
            livePhotoFile = await _storageRepository.loadMotionFileFromCloud(
              asset.id,
              progressHandler: progressHandler,
            );
          }
        } finally {
          await progressSubscription.cancel();
        }
      } else {
        // Get files locally
        file = await _storageRepository.getFileForAsset(asset.id);
        if (file == null) {
          _logger.warning("Failed to get file ${asset.id} - ${asset.name}");
          callbacks.onError?.call(asset.localId!, assetNotFoundOnDevice);
          return;
        }

        // For live photos, get the motion video file
        if (entity.isLivePhoto) {
          reacquireMotionFile = () => _storageRepository.getMotionFileForAsset(asset);
          livePhotoFile = await _storageRepository.getMotionFileForAsset(asset);
          if (livePhotoFile == null) {
            _logger.warning("Failed to obtain motion part of the livePhoto - ${asset.name}");
            callbacks.onError?.call(asset.localId!, assetNotFoundOnDevice);
          }
        }
      }

      if (file == null) {
        _logger.warning("Failed to obtain file from iCloud for asset ${asset.id} - ${asset.name}");
        callbacks.onError?.call(asset.localId!, t.asset_not_found_on_icloud);
        return;
      }

      final fileName = await _assetMediaRepository.getOriginalFilename(asset.id) ?? asset.name;
      // Some apps (e.g. DJI/Fusion) return names without an extension; fall back to the asset name for those.
      final extension = p.extension(file.path).isNotEmpty ? p.extension(file.path) : p.extension(asset.name);
      final originalFileName = p.setExtension(fileName, extension);
      final deviceId = Store.get(StoreKey.deviceId);

      final fields = {
        // deviceAssetId/deviceId required by server v2.7.5 and below (drop in v4.0 per #27818).
        'deviceAssetId': asset.localId!,
        'deviceId': deviceId,
        'fileCreatedAt': asset.createdAt.toUtc().toIso8601String(),
        'fileModifiedAt': asset.updatedAt.toUtc().toIso8601String(),
        'isFavorite': asset.isFavorite.toString(),
        'duration': (asset.durationMs ?? 0).toString(),
      };

      // Upload live photo video first if available
      String? livePhotoVideoId;
      if (entity.isLivePhoto && livePhotoFile != null) {
        final livePhotoTitle = p.setExtension(originalFileName, p.extension(livePhotoFile.path));

        final onProgress = callbacks.onProgress;
        final livePhotoProgress = onProgress != null
            ? (int bytes, int totalBytes) => onProgress(asset.localId!, livePhotoTitle, bytes, totalBytes)
            : null;
        // The motion video is created hidden, as the legacy upload does. A
        // server without the `visibility` member ignores it and hides the video
        // only when the still photo links (server `complete`).
        var livePhotoResult = _isRufh()
            ? await _rufhWorker.run(
                file: livePhotoFile,
                originalFileName: livePhotoTitle,
                deviceAssetId: asset.localId!,
                reservationKey: '${asset.localId}:livePhotoVideo',
                deviceId: deviceId,
                fileCreatedAt: asset.createdAt,
                fileModifiedAt: asset.updatedAt,
                isFavorite: asset.isFavorite,
                livePhotoVideoId: null,
                iCloudId: null,
                visibility: AssetVisibility.hidden.toString(),
                // RUFH-FIX [step 159]: re-export the motion video the way it was first obtained (#180).
                reacquireFile: reacquireMotionFile,
                abortTrigger: cancelToken?.future,
                onProgress: livePhotoProgress,
                logContext: 'livePhotoVideo[${asset.localId}]',
              )
            : await _uploadRepository.uploadFile(
                file: livePhotoFile,
                originalFileName: livePhotoTitle,
                // Visibility hidden on upload to prevent the server from running regular jobs on the live photo asset
                fields: {...fields, 'visibility': AssetVisibility.hidden.toString()},
                cancelToken: cancelToken,
                onProgress: livePhotoProgress,
                logContext: 'livePhotoVideo[${asset.localId}]',
              );

        // A stale capability cache can 405 the first upload; retry it on the
        // legacy path so the pair is not broken and the asset is not wasted.
        if (livePhotoResult.isLegacyFallback) {
          livePhotoResult = await _uploadRepository.uploadFile(
            file: livePhotoFile,
            originalFileName: livePhotoTitle,
            fields: {...fields, 'visibility': AssetVisibility.hidden.toString()},
            cancelToken: cancelToken,
            onProgress: livePhotoProgress,
            logContext: 'livePhotoVideo[${asset.localId}]',
            fallbackReason: livePhotoResult.fallbackReason ?? vUploadFallbackNotSupported,
          );
        }

        // RUFH-FIX [step 128]: a deferred motion video is resumed by the next
        // run. Uploading the still now would leave the pair unlinked, so the
        // whole pair waits (issue #164).
        if (livePhotoResult.isDeferred) {
          return;
        }

        if (livePhotoResult.isSuccess && livePhotoResult.remoteAssetId != null) {
          livePhotoVideoId = livePhotoResult.remoteAssetId;
        }
      }

      if (livePhotoVideoId != null) {
        fields['livePhotoVideoId'] = livePhotoVideoId;
      }

      // The mobile-app sidecar, built once for both paths. It goes on the
      // still image only, never the motion video, because when the sync id
      // happens, the motion video can get associated with the wrong still.
      final metadata = buildMobileAppMetadata(asset);
      if (metadata != null) {
        fields['metadata'] = jsonEncode(metadata);
      }

      final onProgress = callbacks.onProgress;
      final progress = onProgress != null
          ? (int bytes, int totalBytes) => onProgress(asset.localId!, originalFileName, bytes, totalBytes)
          : null;
      var result = _isRufh()
          ? await _rufhWorker.run(
              file: file,
              originalFileName: originalFileName,
              deviceAssetId: asset.localId!,
              deviceId: deviceId,
              fileCreatedAt: asset.createdAt,
              fileModifiedAt: asset.updatedAt,
              isFavorite: asset.isFavorite,
              livePhotoVideoId: livePhotoVideoId,
              iCloudId: asset.cloudId,
              metadata: metadata,
              checksum: asset.checksum,
              // RUFH-FIX [step 149]: re-export the asset's file when the
              // temporary copy is deleted before the worker reads it (#179).
              reacquireFile: () => _storageRepository.getFileForAsset(asset.id),
              abortTrigger: cancelToken?.future,
              onProgress: progress,
              logContext: 'asset[${asset.localId}]',
            )
          : await _uploadRepository.uploadFile(
              file: file,
              originalFileName: originalFileName,
              fields: fields,
              cancelToken: cancelToken,
              onProgress: progress,
              logContext: 'asset[${asset.localId}]',
            );

      // A stale capability cache can 405 the first upload; retry it on the
      // legacy path so the asset is not wasted.
      if (result.isLegacyFallback) {
        // The reason travels with the answer: "not supported" for a refused
        // route, "too-many-unfinished" for a full reservation cap (#121).
        final fallbackReason = result.fallbackReason ?? vUploadFallbackNotSupported;
        result = await _uploadRepository.uploadFile(
          file: file,
          originalFileName: originalFileName,
          fields: fields,
          cancelToken: cancelToken,
          onProgress: progress,
          logContext: 'asset[${asset.localId}]',
          fallbackReason: fallbackReason,
        );
      }

      if (result.isSuccess && result.remoteAssetId != null) {
        await _handleUploadSuccess(asset, result.remoteAssetId!, callbacks);
      } else if (result.isCancelled) {
        _abortRun(cancelToken);
      } else if (result.isDeferred) {
        // Not a failure: the reservation is kept and the next run retries.
        _logger.info(
          "Deferred ${asset.localId} | $originalFileName | ${result.errorMessage ?? 'left for the next run'}",
        );
      } else if (result.errorMessage != null) {
        _logger.severe(
          () =>
              "Error(${result.statusCode}) uploading ${asset.localId} | $originalFileName | Created on ${asset.createdAt}",
          result.error ?? result.errorMessage,
        );

        callbacks.onError?.call(asset.localId!, result.errorMessage!);

        // The RUFH path sets the typed flag; the legacy multipart path still
        // reports quota only through the message (issues #151, #160).
        if (result.isQuotaExceeded || result.errorMessage == "Quota has been exceeded!") {
          _abortRun(cancelToken);
        }
      }
    } catch (error, stackTrace) {
      _logger.severe(() => "Error backup asset: $error", stackTrace);
      callbacks.onError?.call(asset.localId!, error.toString());
    } finally {
      if (Platform.isIOS) {
        try {
          await file?.delete();
          await livePhotoFile?.delete();
        } catch (error, stackTrace) {
          _logger.severe(() => "ERROR deleting file: $error", stackTrace);
        }
      }
    }
  }

  Future<void> _handleUploadSuccess(LocalAsset asset, String remoteId, UploadCallbacks callbacks) async {
    callbacks.onSuccess?.call(asset.localId!, remoteId);
    try {
      await _assetService.stackEditedUpload(asset.localId!, remoteId, asset.checksum);
    } catch (error) {
      _logger.warning("Failed to stack the upload of ${asset.localId}: $error");
    }
  }

  Future<UploadResult> _uploadSingleFile(
    File file, {
    required String deviceAssetId,
    required Completer<void>? cancelToken,
    void Function(int bytes, int totalBytes)? onProgress,
  }) async {
    try {
      // ignore: avoid_slow_async_io
      final stats = await file.stat();
      final fileCreatedAt = stats.changed;
      final fileModifiedAt = stats.modified;
      final filename = p.basename(file.path);
      final deviceId = Store.get(StoreKey.deviceId);

      // RUFH-FIX [step 125]: the header marks a real fallback only; the stock
      // path below is reached with null when RUFH was never attempted.
      String? fallbackReason;
      if (_isRufh()) {
        final result = await _rufhWorker.run(
          file: file,
          originalFileName: filename,
          deviceAssetId: deviceAssetId,
          deviceId: deviceId,
          fileCreatedAt: fileCreatedAt,
          fileModifiedAt: fileModifiedAt,
          isFavorite: false,
          livePhotoVideoId: null,
          iCloudId: null,
          abortTrigger: cancelToken?.future,
          onProgress: onProgress,
          logContext: 'shareIntent[$deviceAssetId]',
        );
        // A stale capability cache can 405 the first upload; fall through to
        // the legacy path below so the asset is not wasted.
        if (!result.isLegacyFallback) {
          return result;
        }
        fallbackReason = result.fallbackReason ?? vUploadFallbackNotSupported;
      }

      final fields = {
        // deviceAssetId/deviceId required by server v2.7.5 and below (drop in v4.0 per #27818).
        'deviceAssetId': deviceAssetId,
        'deviceId': deviceId,
        'fileCreatedAt': fileCreatedAt.toUtc().toIso8601String(),
        'fileModifiedAt': fileModifiedAt.toUtc().toIso8601String(),
        'isFavorite': 'false',
        'duration': '0',
      };

      return await _uploadRepository.uploadFile(
        file: file,
        originalFileName: filename,
        fields: fields,
        cancelToken: cancelToken,
        onProgress: onProgress,
        logContext: 'shareIntent[$deviceAssetId]',
        fallbackReason: fallbackReason,
      );
    } catch (e) {
      return UploadResult.error(errorMessage: e.toString());
    }
  }

  /// RUFH-FIX #156: removes local resumable reservations that can never be used again because their content is already
  /// on the server (it got there another way, or the answer to its completion was lost). Such an asset is no longer a
  /// candidate, so [uploadSingleAsset] never runs for it to remove the row.
  /// - A still's row goes only when the asset has a remote copy AND the row's checksum equals the local checksum, so a
  ///   reservation for changed content is kept.
  /// - A live photo's motion-video row goes when its still has a remote copy: the motion video is only uploaded
  ///   together with its still, which is no longer a candidate.
  /// - A row with no local asset (a share intent, or a file deleted from the device) is kept.
  /// Nothing is sent to the server; a server row, if any, keeps its quota until the server's stale-upload cleanup. Each
  /// row is checked on its own, and a failure is logged and does not stop the run.
  Future<void> _dropStaleReservations() async {
    const motionSuffix = ':livePhotoVideo';
    final Set<String> keys;
    try {
      keys = await _rufhUploadRepository.getInFlightLocalAssetIds();
    } catch (error, stackTrace) {
      _logger.warning('Could not list resumable reservations', error, stackTrace);
      return;
    }
    for (final key in keys) {
      try {
        final isMotion = key.endsWith(motionSuffix);
        final local = await _assetService.getLocalAsset(
          isMotion ? key.substring(0, key.length - motionSuffix.length) : key,
        );
        if (local?.remoteId == null) {
          continue;
        }
        if (!isMotion) {
          final row = await _rufhUploadRepository.getByLocalAssetId(key);
          if (row == null || row.checksum != local!.checksum) {
            continue;
          }
        }
        await _rufhUploadRepository.deleteByLocalAssetId(key);
      } catch (error, stackTrace) {
        _logger.warning('Could not check resumable reservation $key', error, stackTrace);
      }
    }
  }

  // `RUFH_FORCE_LEGACY` (a `--dart-define`) forces the untouched legacy
  // `uploadFile` path so it can be exercised end-to-end against a RUFH
  // server's legacy endpoint (backward-compat testing). Inert when absent.
  bool _isRufh() =>
      !const bool.fromEnvironment('RUFH_FORCE_LEGACY') &&
      UploadCapabilityService().cached()?.mode == UploadCapabilityMode.rufh;

  bool _shouldRequireWiFi(LocalAsset asset) {
    final backup = SettingsRepository.instance.appConfig.backup;
    if (asset.isVideo && backup.useCellularForVideos) {
      return false;
    }
    if (!asset.isVideo && backup.useCellularForPhotos) {
      return false;
    }
    return true;
  }
}
