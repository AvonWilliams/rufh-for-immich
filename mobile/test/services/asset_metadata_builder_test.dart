import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/services/asset_metadata_builder.dart';

void main() {
  final asset = LocalAsset(
    id: 'image1',
    name: 'image1.jpg',
    type: AssetType.image,
    createdAt: DateTime.utc(2025, 1, 2, 3, 4, 5),
    updatedAt: DateTime.utc(2025, 1, 3),
    playbackStyle: AssetPlaybackStyle.image,
    isEdited: false,
    cloudId: 'cloud-1',
    adjustmentTime: DateTime.utc(2025, 1, 4, 5, 6, 7),
    latitude: 52.5,
    longitude: 13.4,
  );

  tearDown(() => debugDefaultTargetPlatformOverride = null);

  test('builds the legacy mobile-app item on iOS with a cloud id', () {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;

    final items = buildMobileAppMetadata(asset);

    expect(items, isNotNull);
    expect(items, hasLength(1));
    expect(jsonDecode(jsonEncode(items)), [
      {
        'key': 'mobile-app',
        'value': {
          'iCloudId': 'cloud-1',
          'createdAt': '2025-01-02T03:04:05.000Z',
          'adjustmentTime': '2025-01-04T05:06:07.000Z',
          'latitude': '52.5',
          'longitude': '13.4',
        },
      },
    ]);
    expect(items!.single.key, RemoteAssetMetadataKey.mobileApp);
  });

  test('omits the fields a device did not provide, as the legacy path does', () {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    final bare = LocalAsset(
      id: 'image2',
      name: 'image2.jpg',
      type: AssetType.image,
      createdAt: DateTime.utc(2025, 1, 2),
      updatedAt: DateTime.utc(2025, 1, 3),
      playbackStyle: AssetPlaybackStyle.image,
      isEdited: false,
      cloudId: 'cloud-2',
    );

    expect(jsonDecode(jsonEncode(buildMobileAppMetadata(bare))), [
      {
        'key': 'mobile-app',
        'value': {'iCloudId': 'cloud-2', 'createdAt': '2025-01-02T00:00:00.000Z'},
      },
    ]);
  });

  test('returns null on Android, which sends no member', () {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;

    expect(buildMobileAppMetadata(asset), isNull);
  });

  test('returns null without a cloud id', () {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    final local = LocalAsset(
      id: 'image3',
      name: 'image3.jpg',
      type: AssetType.image,
      createdAt: DateTime.utc(2025, 1, 2),
      updatedAt: DateTime.utc(2025, 1, 3),
      playbackStyle: AssetPlaybackStyle.image,
      isEdited: false,
    );

    expect(buildMobileAppMetadata(local), isNull);
  });
}
