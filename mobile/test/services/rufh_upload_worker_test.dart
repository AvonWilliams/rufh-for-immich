import 'dart:convert';
import 'dart:io';

import 'package:drift/drift.dart' as drift;
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';
import 'package:immich_mobile/data/db/main/table/local/asset.drift.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/platform/native_sync_api.g.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';

const _endpoint = 'http://demo.immich.app/api';
const _sha1 = 'qZk+NkcGgWq6PiVxeFDCbJzQ2J0=';

class _FakeNativeSyncApi extends NativeSyncApi {
  _FakeNativeSyncApi(this.hash);

  final String? hash;

  @override
  Future<List<HashResult>> hashAssets(List<String> assetIds, {bool allowNetworkAccess = false}) async {
    return assetIds.map((id) => HashResult(assetId: id, hash: hash)).toList();
  }
}

void main() {
  late Drift db;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    db = Drift(drift.DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db), listenUpdates: false);
  });

  tearDownAll(() async {
    await Store.clear();
    await db.close();
  });

  setUp(() async {
    await Store.clear();
    await Store.put(StoreKey.serverEndpoint, _endpoint);
    await db.delete(db.rufhUploadEntity).go();
    await db.delete(db.localAssetEntity).go();
  });

  Future<void> seedLocalAsset(String id) =>
      db.into(db.localAssetEntity).insert(LocalAssetEntityCompanion.insert(name: 'photo.jpg', type: AssetType.image, id: id));

  test('uploads a single-piece file and clears the row on completion', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: db.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await worker.run(
      file: file,
      originalFileName: 'photo.jpg',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('resumes an existing upload from the server offset', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // Seed a stored reservation at offset 40, same file (size/mtime/checksum).
    await db.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: _sha1,
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var patchCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '40', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patchCount++;
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: db.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      nativeSyncApi: _FakeNativeSyncApi(_sha1),
    );

    final result = await worker.run(
      file: file,
      originalFileName: 'photo.jpg',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: stat.modified,
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(patchCount, 1); // a single PATCH from offset 40 to 99
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('discards the row and restarts when the file changed', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Seed a stored reservation whose checksum does not match the (fresh) hash.
    await db.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: 'stale-checksum',
        sourceModifiedAt: DateTime.utc(2000),
        createdAt: DateTime.now(),
      ),
    );

    var createCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        createCount++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'DELETE') {
        return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: db.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      nativeSyncApi: _FakeNativeSyncApi(_sha1),
    );

    final result = await worker.run(
      file: file,
      originalFileName: 'photo.jpg',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(createCount, 1); // the stale row was discarded and a fresh create ran

    await tempDir.delete(recursive: true);
  });
}
