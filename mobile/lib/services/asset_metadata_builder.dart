import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';

/// The `mobile-app` sidecar, built once for both upload paths.
///
/// The rules are the legacy path's: iOS only, and only when the asset has a
/// cloud id. The still of a live photo carries it, never the motion video,
/// because the cloud-id sync could otherwise pair the motion video with the
/// wrong still.
List<RemoteAssetMetadataItem>? buildMobileAppMetadata(LocalAsset asset) {
  if (!CurrentPlatform.isIOS || asset.cloudId == null) {
    return null;
  }
  return [
    RemoteAssetMetadataItem(
      key: RemoteAssetMetadataKey.mobileApp,
      value: RemoteAssetMobileAppMetadata(
        cloudId: asset.cloudId,
        createdAt: asset.createdAt.toIso8601String(),
        adjustmentTime: asset.adjustmentTime?.toIso8601String(),
        latitude: asset.latitude?.toString(),
        longitude: asset.longitude?.toString(),
      ),
    ),
  ];
}
