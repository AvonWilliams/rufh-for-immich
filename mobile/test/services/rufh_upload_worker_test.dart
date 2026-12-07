import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart' show sha1;
import 'package:drift/drift.dart' as drift;
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/main/table/local/asset.drift.dart';
import 'package:immich_mobile/data/db/rufh/database.dart';
import 'package:immich_mobile/data/db/rufh/table/rufh_upload.drift.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';
import 'package:logging/logging.dart';

const _endpoint = 'http://demo.immich.app/api';
const _sha1 = 'qZk+NkcGgWq6PiVxeFDCbJzQ2J0=';

/// SHA-1 (base64) of a file's bytes, mirroring the worker's digest so a seeded
/// reservation matches the on-disk file.
Future<String> _sha1Of(File file) async {
  final digest = await sha1.bind(file.openRead()).first;
  return base64Encode(digest.bytes);
}

/// SHA-1 (base64) of a byte list, for a checksum whose bytes are not on disk.
String _sha1OfBytes(List<int> bytes) => base64Encode(sha1.convert(bytes).bytes);

void main() {
  late Drift db;
  late RufhDrift rufhDb;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    db = Drift(drift.DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    rufhDb = RufhDrift(drift.DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db), listenUpdates: false);
  });

  tearDownAll(() async {
    await Store.clear();
    await db.close();
    await rufhDb.close();
  });

  setUp(() async {
    await Store.clear();
    await Store.put(StoreKey.serverEndpoint, _endpoint);
    await rufhDb.delete(rufhDb.rufhUploadEntity).go();
    await db.delete(db.localAssetEntity).go();
  });

  Future<void> seedLocalAsset(String id, {String? checksum}) => db
      .into(db.localAssetEntity)
      .insert(
        LocalAssetEntityCompanion.insert(
          name: 'photo.jpg',
          type: AssetType.image,
          id: id,
          checksum: drift.Value(checksum),
        ),
      );

  Future<(Directory, File)> tempFile(int size) async {
    final dir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${dir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(size, (i) => i % 251));
    return (dir, file);
  }

  Future<void> seedReservation(File file, {String uploadId = 'uuid-1', String? checksum}) async {
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: uploadId,
        uploadLength: stat.size,
        checksum: checksum ?? await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );
  }

  Future<UploadResult> runWorker(RufhUploadWorker worker, File file, {String? checksum}) {
    return worker.run(
      file: file,
      originalFileName: 'photo.jpg',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: checksum ?? _sha1,
      abortTrigger: null,
      logContext: 'test',
    );
  }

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
      uploads: rufhDb.rufhUploadRepository,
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
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('splits a file at the advertised max append size', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // 40 bytes is below the 85 MiB default, so every PATCH must be capped at it.
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 40);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        final end = offset + request.bodyBytes.length;
        if (end == 100) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$end'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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

    expect(pieces, [(0, 40), (40, 40), (80, 20)]);
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('uploads a share-intent file that has no local asset row', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(70, (i) => i));
    // No seedLocalAsset: share-intent files key the row on a path hash with no
    // local_asset_entity row.

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-share', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-share'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await worker.run(
      file: file,
      originalFileName: 'share-test.png',
      deviceAssetId: '1531070539', // p.hash(file.path), no local_asset_entity row
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'shareIntent[1531070539]',
    );

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-share');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('1531070539'), isNull);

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
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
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
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('resumes (not restarts) when the file mtime has sub-second precision', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    // Give the file a non-zero sub-second mtime. FileStat exposes it at
    // microsecond precision and Drift round-trips it losslessly, so an unchanged
    // file must resume via HEAD — not discard and re-CREATE from byte 0.
    await file.setLastModified(DateTime.fromMillisecondsSinceEpoch(1700000000123, isUtc: true));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-original',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified, // Drift round-trips mtime losslessly at microsecond precision
        createdAt: DateTime.now(),
      ),
    );

    var headCount = 0;
    var postCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        headCount++;
        return http.Response('', 204, headers: {'upload-offset': '40', 'upload-complete': '?0'});
      }
      if (request.method == 'POST') {
        postCount++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-fresh', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
      checksum: await _sha1Of(file),
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true);
    expect(headCount, 1); // resumed via HEAD at offset 40
    expect(postCount, 0); // the reservation was kept: no fresh create
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('resumes when the file was re-exported with the same bytes and a new mtime', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    final bytes = List<int>.generate(100, (i) => i);
    await file.writeAsBytes(bytes);
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // Seed a stored reservation at offset 40 for the first export.
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    // iOS deletes the photo_manager export after every asset and re-exports it
    // on the next run: same bytes, new mtime.
    await file.delete();
    await file.writeAsBytes(bytes);
    await file.setLastModified(stat.modified.add(const Duration(minutes: 5)));

    var heads = 0;
    var patches = 0;
    var creates = 0;
    var deletes = 0;
    final client = MockClient((request) async {
      switch (request.method) {
        case 'HEAD':
          heads++;
          return http.Response('', 204, headers: {'upload-offset': '40', 'upload-complete': '?0'});
        case 'PATCH':
          patches++;
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        case 'POST':
          creates++;
          return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
        case 'DELETE':
          deletes++;
          return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
    expect(deletes, 0);
    expect(creates, 0);
    expect(heads, 1);
    expect(patches, 1); // a single PATCH from offset 40 to 99
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  // The app's cache cleanup can delete the temporary export between runs. The
  // reservation (upload id + offset) survives, so re-acquire the file and
  // continue the same upload instead of failing the item.
  test('re-acquires a deleted export and resumes the same reservation', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final bytes = List<int>.generate(100, (i) => i);
    final fresh = File('${tempDir.path}/asset.bin');
    await fresh.writeAsBytes(bytes);
    await seedLocalAsset('local-1');

    // The run is handed the path the cleanup deleted; the row still names the
    // upload the server holds at offset 40.
    final missing = File('${tempDir.path}/cleaned/asset.bin');
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: _sha1OfBytes(bytes),
        sourceModifiedAt: DateTime.utc(2024, 1, 1),
        createdAt: DateTime.now(),
      ),
    );

    var heads = 0;
    var creates = 0;
    final headPaths = <String>[];
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      switch (request.method) {
        case 'HEAD':
          heads++;
          headPaths.add(request.url.path);
          return http.Response(
            '',
            204,
            headers: {'upload-offset': '40', 'upload-length': '100', 'upload-complete': '?0'},
          );
        case 'PATCH':
          appendOffsets.add(int.parse(request.headers['upload-offset']!));
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        case 'POST':
          creates++;
          return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    var reacquires = 0;
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await worker.run(
      file: missing,
      originalFileName: 'photo.jpg',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1OfBytes(bytes),
      reacquireFile: () async {
        reacquires++;
        return fresh;
      },
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(result.remoteAssetId, 'asset-1');
    expect(result.errorMessage, isNull); // no failure reported for the item
    expect(reacquires, 1); // re-exported once
    expect(heads, 1);
    expect(headPaths.single, '/api/upload/uuid-1'); // the stored upload, not a new one
    expect(appendOffsets, [40]); // resumes from the server offset
    expect(creates, 0); // no second reservation
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  // The stat and the hashes succeed, then the export is deleted before the
  // first piece is read. Re-acquire it and resume the same upload from the
  // offset the HEAD just reported.
  test('re-acquires an export deleted before the first piece read', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final bytes = List<int>.generate(100, (i) => i);
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(bytes);
    final fresh = File('${tempDir.path}/reexport.bin');
    await fresh.writeAsBytes(bytes);
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: _sha1OfBytes(bytes),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var heads = 0;
    var creates = 0;
    var deletes = 0;
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      switch (request.method) {
        case 'HEAD':
          heads++;
          // The cleanup lands after the stat and the source check, before the
          // first PATCH opens the file.
          await file.delete();
          return http.Response(
            '',
            204,
            headers: {'upload-offset': '40', 'upload-length': '100', 'upload-complete': '?0'},
          );
        case 'PATCH':
          appendOffsets.add(int.parse(request.headers['upload-offset']!));
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        case 'POST':
          creates++;
          return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
        case 'DELETE':
          deletes++;
          return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    var reacquires = 0;
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
      checksum: _sha1OfBytes(bytes),
      reacquireFile: () async {
        reacquires++;
        return fresh;
      },
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(result.remoteAssetId, 'asset-1');
    expect(result.errorMessage, isNull); // the item is not reported as failed
    expect(reacquires, 1); // re-exported once, at the first piece
    expect(heads, 1);
    expect(appendOffsets, [40]); // resumed from the server offset, same upload
    expect(creates, 0); // no second reservation
    expect(deletes, 0); // the reservation was never released
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('completes a whole but unfinalised upload with an empty completing PATCH', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // The server holds all 100 bytes but never finalised the upload.
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    final patches = <http.BaseRequest>[];
    final client = MockClient.streaming((request, body) async {
      final bytes = await body.toBytes();
      if (request.method == 'HEAD') {
        return http.StreamedResponse(
          const Stream.empty(),
          204,
          headers: {'upload-offset': '100', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        patches.add(request);
        expect(bytes, isEmpty);
        return http.StreamedResponse(Stream.value(utf8.encode(jsonEncode({'id': 'asset-1'}))), 200);
      }
      return http.StreamedResponse(const Stream.empty(), 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
    expect(patches, hasLength(1));
    expect(patches.single.headers['upload-offset'], '100');
    expect(patches.single.headers['upload-complete'], '?1');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('resumes after a mid-piece network drop (HEAD retries)', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // Seed a stored reservation at offset 40, same file (size/mtime/checksum).
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var heads = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        // The HEAD that immediately follows the dropped PATCH runs while the
        // network is still down and fails once; the retry recovers.
        if (patches == 1 && heads == 2) {
          throw http.ClientException('Connection reset');
        }
        return http.Response('', 204, headers: {'upload-offset': '40', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          // First PATCH drops mid-flight.
          throw http.ClientException('Connection reset');
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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
    expect(patches, 2); // first PATCH dropped, retry completed from offset 40
    expect(heads, 3); // initial re-sync + dropped recovery HEAD + recovered HEAD
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('keeps the row when discard is interrupted so the reservation can be retried', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // A stale reservation (checksum mismatch) forces _discard.
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-stale',
        uploadLength: 100,
        checksum: 'stale-checksum',
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    final abort = Completer<void>();
    final client = MockClient((request) async {
      if (request.method == 'DELETE') {
        // Abort mid-DELETE the way a real client would: the DELETE never
        // completes, so the server reservation must remain tracked.
        abort.complete();
        throw http.RequestAbortedException();
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
      abortTrigger: abort.future,
      logContext: 'test',
    );

    expect(result.isCancelled, true);
    // The row must survive so a later run can re-attempt the DELETE; dropping it
    // here would leak the server reservation with no local record to retry from.
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  // An unconfirmed cancel must not lose the upload id, so the next run can
  // still reach the reservation the server holds.
  test('keeps the old upload id and sends no create when cancel returns 503', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-stale', checksum: 'stale-checksum');

    var deletes = 0;
    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 503);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(result.isCancelled, false);
    expect(result.isQuotaExceeded, false);
    expect(deletes, 2); // one retry, then give up
    expect(creates, 0);
    final row = await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1');
    expect(row, isNotNull);
    expect(row!.uploadUrl, 'uuid-stale');

    await dir.delete(recursive: true);
  });

  test('keeps the row when cancel fails with a network error', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-stale', checksum: 'stale-checksum');

    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'DELETE') {
        throw http.ClientException('connection reset');
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(creates, 0);
    final row = await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1');
    expect(row?.uploadUrl, 'uuid-stale');

    await dir.delete(recursive: true);
  });

  test('a later run retries the preserved upload id after an unconfirmed discard', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-stale', checksum: 'stale-checksum');

    var deleteStatus = 503;
    final deletePaths = <String>[];
    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'DELETE') {
        deletePaths.add(request.url.path);
        return http.Response('', deleteStatus);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final first = await runWorker(worker, file);
    expect(first.isDeferred, true);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    deleteStatus = 204;
    final second = await runWorker(worker, file);

    expect(second.isSuccess, true);
    expect(deletePaths.last, '/api/upload/uuid-stale');
    expect(creates, 1);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('a mid-run source change with an unconfirmed cancel does not enter the rollback ladder', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var patched = 0;
    var deletes = 0;
    var creates = 0;
    var truncates = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patched++;
        if (patched == 1) {
          await file.writeAsBytes(List<int>.generate(100, (i) => 200 - i));
          return http.Response('', 460, headers: {'upload-offset': '100'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates++;
        return http.Response('', 204);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 503);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(deletes, 2);
    expect(truncates, 0);
    expect(creates, 0);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await dir.delete(recursive: true);
  });

  // An endpoint switch must not throw away a healthy reservation on the same
  // server; the stored id is HEADed through the current endpoint.
  test('resumes through a new endpoint after an automatic URL switch', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: 'http://lan.immich.app/api',
        uploadUrl: 'uuid-1',
        uploadLength: stat.size,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var heads = 0;
    var deletes = 0;
    var creates = 0;
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '40', 'upload-length': '100', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        appendOffsets.add(int.parse(request.headers['upload-offset']!));
        final complete = request.headers['upload-complete'] == '?1';
        return complete ? http.Response(jsonEncode({'id': 'asset-1'}), 200) : http.Response('', 204);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(heads, 1);
    expect(deletes, 0);
    expect(creates, 0);
    expect(appendOffsets.first, 40);

    await dir.delete(recursive: true);
  });

  test('drops the row without DELETE when the new endpoint answers 404', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: 'http://lan.immich.app/api',
        uploadUrl: 'uuid-1',
        uploadLength: stat.size,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var deletes = 0;
    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 404);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(deletes, 0);
    expect(creates, 1);

    await dir.delete(recursive: true);
  });

  test('does not adopt an upload whose length differs', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-1');

    var deletes = 0;
    var creates = 0;
    final patchedIds = <String>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-length': '999', 'upload-complete': '?0'});
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'PATCH') {
        patchedIds.add(request.url.pathSegments.last);
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(deletes, 0);
    expect(creates, 1);
    expect(patchedIds, isNot(contains('uuid-1')));

    await dir.delete(recursive: true);
  });

  test('does not adopt a completed HEAD whose length differs', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-1');

    var deletes = 0;
    var creates = 0;
    final patchedIds = <String>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '100', 'upload-length': '999', 'upload-complete': '?1'},
        );
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'PATCH') {
        patchedIds.add(request.url.pathSegments.last);
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(deletes, 0);
    expect(creates, 1);
    expect(patchedIds, isNot(contains('uuid-1')));

    await dir.delete(recursive: true);
  });

  test('keeps the row when the endpoint HEAD times out', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-1');

    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        await Future<void>.delayed(const Duration(milliseconds: 50));
        return http.Response('', 204, headers: {'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client, headTimeout: const Duration(milliseconds: 10)),
      headRetryDelay: const Duration(milliseconds: 1),
    );

    final result = await runWorker(worker, file);

    expect(result.isSuccess, false);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await dir.delete(recursive: true);
  });

  // A stalled PATCH is deferred, never failed and never cancelled, so the
  // reservation and the server upload survive for the next run.
  test('defers a stalled PATCH, keeping the reservation row and the server upload', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    final server = _ScriptedClient();
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: server, appendStallTimeout: const Duration(milliseconds: 30)),
    );

    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(result.isCancelled, false);
    expect(server.deletes, 0);
    expect(server.heads, 0); // no in-run HEAD retry after a stall
    final row = await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1');
    expect(row?.uploadUrl, 'uuid-1');

    await dir.delete(recursive: true);
  });

  test('resumes a deferred upload from the server offset on the next run', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    final server = _ScriptedClient();
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: server, appendStallTimeout: const Duration(milliseconds: 30)),
    );

    final checksum = await _sha1Of(file);
    final first = await runWorker(worker, file, checksum: checksum);
    expect(first.isDeferred, true);

    server.stallAppends = false;
    server.headOffset = 40;
    final appendOffsets = <int>[];
    server.onAppendOffset = appendOffsets.add;
    final second = await runWorker(worker, file, checksum: checksum);

    expect(second.isSuccess, true);
    expect(second.remoteAssetId, 'asset-1');
    expect(server.creates, 1); // the resumed run reuses the stored id
    expect(appendOffsets.first, 40);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('defers instead of failing when a ladder resend stalls', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file, uploadId: 'uuid-1');
    final server = _ScriptedClient(checksumFirst: true);
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: server, appendStallTimeout: const Duration(milliseconds: 30)),
    );

    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(server.deletes, 0);
    expect(server.creates, 0);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await dir.delete(recursive: true);
  });

  // Bounded adaptive piece size. The sizer starts at the server cap and only
  // moves on local evidence: a transport cut, a slow piece, or a 413.
  test('shrinks the piece after a cut and resumes from the server offset', () async {
    final (dir, file) = await tempFile(800);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    var cut = false;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '$serverOffset', 'upload-length': '800', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        if (!cut) {
          cut = true;
          serverOffset = offset + 50; // the server kept part of the cut piece
          throw http.ClientException('connection reset');
        }
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 800) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(pieces.first, (0, 200));
    // Halved after the cut, and resumed from the offset the server kept.
    expect(pieces[1], (50, 100));

    await dir.delete(recursive: true);
  });

  // A cut piece shorter than the limit (here the whole file) halves the piece
  // that was sent, not the limit, so the retry is smaller than the piece that
  // failed.
  test('a cut short piece halves the piece sent, not the limit', () async {
    final (dir, file) = await tempFile(300);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 400);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    var cut = false;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '$serverOffset', 'upload-length': '300', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        if (!cut) {
          cut = true;
          serverOffset = offset + 50;
          throw http.ClientException('connection reset');
        }
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 300) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(pieces.first, (0, 300));
    // Half of the 300 bytes sent, not half of the 400-byte limit.
    expect(pieces[1], (50, 150));

    await dir.delete(recursive: true);
  });

  // A proxy that drops the piece and answers with its own error page
  // (Cloudflare's 520, or a 400 with no problem type) is a cut too, so the next
  // piece is halved.
  for (final (status, body) in [(520, 'error code: 520'), (400, '<html>Bad Request</html>')]) {
    test('a piece dropped by a proxy with a $status is halved like a cut', () async {
      final (dir, file) = await tempFile(800);
      await seedLocalAsset('local-1');
      const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
      await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

      var serverOffset = 0;
      var cut = false;
      final pieces = <(int, int)>[];
      final client = MockClient((request) async {
        if (request.method == 'POST') {
          return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
        }
        if (request.method == 'HEAD') {
          return http.Response(
            '',
            204,
            headers: {'upload-offset': '$serverOffset', 'upload-length': '800', 'upload-complete': '?0'},
          );
        }
        if (request.method == 'PATCH') {
          final offset = int.parse(request.headers['upload-offset']!);
          pieces.add((offset, request.bodyBytes.length));
          if (!cut) {
            cut = true;
            serverOffset = offset + 50;
            return http.Response(body, status);
          }
          serverOffset = offset + request.bodyBytes.length;
          if (serverOffset >= 800) {
            return http.Response(jsonEncode({'id': 'asset-1'}), 200);
          }
          return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
        }
        return http.Response('', 404);
      });

      final worker = RufhUploadWorker(
        uploads: rufhDb.rufhUploadRepository,
        client: RufhClient(httpClient: client),
        minPieceSize: 100,
      );
      final result = await runWorker(worker, file);

      expect(result.isSuccess, true);
      expect(pieces.first, (0, 200));
      expect(pieces[1], (50, 100));

      await dir.delete(recursive: true);
    });
  }

  // A failed append names its status, and the offset the worker recovers
  // afterwards is logged.
  test('logs the status of a failed append and the offset recovered after it', () async {
    final level = Logger.root.level;
    addTearDown(() => Logger.root.level = level);
    Logger.root.level = Level.ALL;
    final messages = <String>[];
    final subscription = Logger.root.onRecord.listen((record) => messages.add(record.message));
    addTearDown(subscription.cancel);

    final (dir, file) = await tempFile(400);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '$serverOffset', 'upload-length': '400', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        patches++;
        if (patches == 1) {
          serverOffset = 10; // the server holds another offset: 409
          return http.Response('', 409, headers: {'upload-offset': '10'});
        }
        if (patches == 2) {
          serverOffset = offset + 50; // a proxy dropped the piece
          return http.Response('error code: 520', 520);
        }
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 400) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(messages, contains(contains('upload.head deviceAssetId=local-1 uploadId=uuid-1 offset=10')));
    expect(messages.where((m) => m.contains('reason=after-409')), hasLength(1));
    expect(
      messages,
      contains(allOf(startsWith('upload.append'), contains('offset=10'), contains('status=failure httpStatus=520'))),
    );
    expect(messages, contains(allOf(contains('offset=60'), contains('reason=after-failure'))));

    await dir.delete(recursive: true);
  });

  test('grows the piece back after four clean pieces', () async {
    final (dir, file) = await tempFile(900);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    var cut = false;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        return http.Response(
          '',
          204,
          headers: {'upload-offset': '$serverOffset', 'upload-length': '900', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        if (!cut) {
          cut = true;
          serverOffset = offset + 50;
          throw http.ClientException('connection reset');
        }
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 900) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    // 200 (cut) -> 100 for four clean pieces -> grows by half to 150.
    expect(pieces.take(6), [(0, 200), (50, 100), (150, 100), (250, 100), (350, 100), (450, 150)]);

    await dir.delete(recursive: true);
  });

  test('a fully committed but slow piece shrinks the next piece', () async {
    final (dir, file) = await tempFile(500);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 500) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    var piece = 0;
    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
      stopwatchFactory: () => _FakeStopwatch(piece++ == 0 ? const Duration(seconds: 61) : Duration.zero),
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(pieces.first, (0, 200));
    // The slow piece was accepted, so this is throughput evidence, not a cut.
    expect(pieces[1], (200, 100));

    await dir.delete(recursive: true);
  });

  test('a 413 halves the next piece and does not spend the stalled budget', () async {
    final (dir, file) = await tempFile(700);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 600);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var serverOffset = 0;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        pieces.add((offset, request.bodyBytes.length));
        if (request.bodyBytes.length > 100) {
          return http.Response('', 413);
        }
        serverOffset = offset + request.bodyBytes.length;
        if (serverOffset >= 700) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$serverOffset'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    // Every 413 halved the piece without a HEAD or a spent stall; the cached
    // capability still says 600, so only the sizer can shrink.
    expect(pieces.take(4), [(0, 600), (0, 300), (0, 150), (0, 100)]);

    await dir.delete(recursive: true);
  });

  test('at the floor a 413 ends the run as before', () async {
    final (dir, file) = await tempFile(700);
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    var heads = 0;
    final pieces = <(int, int)>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        heads++;
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        pieces.add((int.parse(request.headers['upload-offset']!), request.bodyBytes.length));
        return http.Response('', 413);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, false);
    expect(result.isDeferred, false);
    // One 200-byte attempt halves to the floor, then five 100-byte attempts
    // spend the stalled budget and end the item, as before.
    expect(pieces.first, (0, 200));
    expect(pieces.skip(1), everyElement((0, 100)));
    expect(heads, 5);

    await dir.delete(recursive: true);
  });

  test('two concurrent uploads size pieces independently', () async {
    final (dirA, fileA) = await tempFile(300);
    final (dirB, fileB) = await tempFile(300);
    await seedLocalAsset('local-a');
    await seedLocalAsset('local-b');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 200);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    final piecesA = <(int, int)>[];
    final piecesB = <(int, int)>[];
    final aFinished = Completer<void>();
    var piecesMeasured = 0;

    final client = MockClient((request) async {
      if (request.method == 'POST' && request.url.path.endsWith('/assets/bulk-upload-check')) {
        return http.Response(jsonEncode({'results': <Object>[]}), 200);
      }
      if (request.method == 'POST') {
        final assetData = request.headers['x-immich-asset-data']!;
        final isB = assetData.contains('local-b');
        // B runs concurrently with A, but only reaches the server after A
        // finished, so B's first piece is decided while A's learned size is
        // still in the worker.
        if (isB) {
          await aFinished.future;
        }
        final uploadId = isB ? 'uuid-b' : 'uuid-a';
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/$uploadId', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        final uploadId = request.url.pathSegments.last;
        final pieces = uploadId == 'uuid-b' ? piecesB : piecesA;
        final offset = int.parse(request.headers['upload-offset']!);
        final next = offset + request.bodyBytes.length;
        pieces.add((offset, request.bodyBytes.length));
        if (next < 300) {
          return http.Response('', 204, headers: {'upload-offset': '$next'});
        }
        return http.Response(jsonEncode({'id': 'asset-$uploadId'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      minPieceSize: 100,
      stopwatchFactory: () {
        // A's first piece is slow, which shrinks A's piece to the floor.
        final slow = piecesMeasured == 0;
        piecesMeasured++;
        return _FakeStopwatch(slow ? const Duration(seconds: 61) : Duration.zero);
      },
    );

    Future<UploadResult> runOne(File file, String deviceAssetId) => worker.run(
      file: file,
      originalFileName: 'photo.jpg',
      deviceAssetId: deviceAssetId,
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

    final results = await Future.wait([
      runOne(fileA, 'local-a').whenComplete(() => aFinished.complete()),
      runOne(fileB, 'local-b'),
    ]);

    expect(results[0].isSuccess, true);
    expect(results[1].isSuccess, true);
    expect(piecesA.take(2), [(0, 200), (200, 100)]);
    // A's learned size belongs to A's run: B starts at the server cap.
    expect(piecesB.first, (0, 200));

    await dirA.delete(recursive: true);
    await dirB.delete(recursive: true);
  });

  test('keeps the reservation on cancel so a later run resumes (DELETE is only for removal)', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    final cancel = Completer<void>();
    var deleteCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        // Abort mid-piece: complete the trigger, then surface the abort the way
        // a real client would (MockClient does not observe abortTrigger itself).
        cancel.complete();
        throw http.RequestAbortedException();
      }
      if (request.method == 'DELETE') {
        deleteCount++;
        return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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
      abortTrigger: cancel.future,
      logContext: 'test',
    );

    expect(result.isCancelled, true);
    expect(deleteCount, 0); // a pause must not release the server reservation
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('restarts from create after a 460 checksum mismatch', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    var createCount = 0;
    var patchCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        createCount++;
        return http.Response(
          '',
          201,
          headers: {'location': '$_endpoint/upload/uuid-$createCount', 'upload-offset': '0'},
        );
      }
      if (request.method == 'PATCH') {
        patchCount++;
        if (patchCount == 1) {
          // Server re-hashed and found a mismatch: it removed the upload.
          return http.Response('', 460);
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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
    expect(createCount, 2); // fresh create + one restart after the 460
    expect(patchCount, 2); // 460'd PATCH + the re-created upload's PATCH
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('keeps the reservation (no restart) when the offsetMismatch re-sync HEAD stays busy', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    var headCount = 0;
    var postCount = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        headCount++;
        if (headCount == 1) {
          return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
        }
        // Persistent busy: the re-sync HEAD never yields a clean offset, but the
        // upload is not gone — it must not be abandoned.
        return http.Response('', 503, headers: {'retry-after': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 409, headers: {'upload-offset': '0'});
      }
      if (request.method == 'POST') {
        postCount++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-fresh', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(result.isSuccess, false); // a busy server is not a silent success
    expect(postCount, 0); // no fresh create: the reservation was not abandoned
    expect(result.errorMessage, contains('busy'));
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull); // kept for a later resume

    await tempDir.delete(recursive: true);
  });

  test('bounds busy PATCH answers and reports an error instead of retrying forever', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net: without a bound the PATCH retry loop never ends; after 20 busy
    // answers a success ends it, so the test fails on the PATCH count and the
    // elapsed time instead of hanging.
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches > 20) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        // A Retry-After of 0 must not turn a busy PATCH into a hot retry loop.
        return http.Response('', 503, headers: {'retry-after': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final stopwatch = Stopwatch()..start();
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
    stopwatch.stop();

    expect(patches, lessThanOrEqualTo(5)); // bounded, not a hot loop
    expect(stopwatch.elapsed, greaterThanOrEqualTo(const Duration(seconds: 3))); // Retry-After: 0 floored to 1 s
    expect(result.isSuccess, false);
    expect(result.errorMessage, isNotNull); // the item reports an error

    await tempDir.delete(recursive: true);
  });

  test('resets the busy PATCH budget after a successful append', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 40);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    // Four busy answers before the first piece leave the budget almost spent.
    // The successful append must clear it, or the first busy answer on the
    // second piece would be the fifth for the run and end the upload.
    final busyByOffset = <int, int>{};
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        final budget = offset == 0 ? 4 : (offset == 40 ? 1 : 0);
        final seen = busyByOffset[offset] ?? 0;
        if (seen < budget) {
          busyByOffset[offset] = seen + 1;
          return http.Response('', 503, headers: {'retry-after': '0'});
        }
        final end = offset + request.bodyBytes.length;
        if (end == 100) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$end'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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
    expect(busyByOffset, {0: 4, 40: 1});
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('gives up after repeated PATCH failures without progress and keeps the reservation', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net: without a bound the worker loops PATCH/HEAD forever; after 50
    // PATCHes the HEAD answers 404, which ends the loop, so the test fails on
    // the PATCH count instead of hanging.
    var patches = 0;
    var heads = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        // A 500, not a 413: a 413 halves the piece instead of spending the
        // stalled budget, which is a different path.
        return http.Response('', 500);
      }
      if (request.method == 'HEAD') {
        heads++;
        if (patches >= 50) {
          return http.Response('', 404);
        }
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(result.isSuccess, false);
    expect(result.statusCode, 500);
    expect(patches, 5);
    expect(heads, 5);
    // The reservation survives so a later run resumes via HEAD.
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('gives up when the HEAD offset swings back and forth without passing its furthest point', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net as above: HEAD answers 404 after 50 PATCHes.
    var patches = 0;
    var heads = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        return http.Response('', 500);
      }
      if (request.method == 'HEAD') {
        heads++;
        if (patches >= 50) {
          return http.Response('', 404);
        }
        final offset = heads.isOdd ? '50' : '0';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(result.isSuccess, false);
    expect(result.statusCode, 500);
    // One PATCH reaches offset 50; five more fail without passing it.
    expect(patches, 6);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('gives up when PATCH keeps getting 409 and HEAD repeats the offset', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net as above: after 50 PATCHes the HEAD answers 404.
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        return http.Response('', 409, headers: {'upload-offset': '0'});
      }
      if (request.method == 'HEAD') {
        if (patches >= 50) {
          return http.Response('', 404);
        }
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(patches, 5);
    expect(result.isSuccess, false);
    expect(result.statusCode, 409);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('keeps retrying PATCH failures while the HEAD offset advances', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Each dropped PATCH still delivered 10 more bytes; the eighth completes.
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches < 8) {
          throw http.ClientException('Connection reset');
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '${patches * 10}', 'upload-complete': '?0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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
    expect(patches, 8);

    await tempDir.delete(recursive: true);
  });

  test('re-HEADs instead of re-creating when a fresh create reports the whole file', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // The server holds an unfinished upload of this checksum whose file is
    // already whole, and the app has no row for it. Safety net: a worker that
    // never learned the length would re-POST in a loop; from the 10th POST the
    // server answers "already completed", which ends the run.
    var posts = 0;
    var heads = 0;
    var patches = 0;
    final client = MockClient((request) async {
      switch (request.method) {
        case 'POST':
          posts++;
          if (posts >= 10) {
            return http.Response(
              jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
              400,
              headers: {'content-type': 'application/problem+json'},
            );
          }
          return http.Response('', 409, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '100'});
        case 'HEAD':
          heads++;
          return http.Response('', 204, headers: {'upload-offset': '100', 'upload-complete': '?0'});
        case 'PATCH':
          patches++;
          return http.Response('', 500);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(posts, 1);
    // One HEAD to compare the duplicate's declared length (this answer carries
    // none, so the upload is adopted), one before the empty completing PATCH.
    expect(heads, 2);
    expect(patches, 1); // the empty completing PATCH, answered 500 here
    expect(result.isSuccess, false);
    // The reservation survives so a later run can learn the outcome via HEAD.
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('restarts with the file hash when the adopted duplicate declares another length', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1', checksum: 'stale-cached');

    var posts = 0;
    var heads = 0;
    var deletes = 0;
    final digests = <String?>[];
    final client = MockClient((request) async {
      switch (request.method) {
        case 'POST':
          if (request.url.path.endsWith('/upload')) {
            posts++;
            digests.add(request.headers['repr-digest']);
            if (posts == 1) {
              return http.Response('', 409, headers: {'location': '$_endpoint/upload/uuid-old', 'upload-offset': '20'});
            }
            return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-new'});
          }
          return http.Response('', 404);
        case 'HEAD':
          heads++;
          return http.Response(
            '',
            204,
            headers: {'upload-offset': '20', 'upload-length': '500', 'upload-complete': '?0'},
          );
        case 'DELETE':
          deletes++;
          return http.Response('', 204);
        case 'PATCH':
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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
      checksum: 'stale-cached',
      abortTrigger: null,
      logContext: 'test',
    );

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(result.remoteAssetId, 'asset-1');
    expect(heads, 1);
    expect(deletes, 1);
    expect(posts, 2);
    expect(digests.last, 'sha=:${await _sha1Of(file)}:');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('adopts a duplicate of the same length with one HEAD and resumes', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    var posts = 0;
    var heads = 0;
    var deletes = 0;
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      switch (request.method) {
        case 'POST':
          posts++;
          return http.Response('', 409, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '20'});
        case 'HEAD':
          heads++;
          return http.Response(
            '',
            204,
            headers: {'upload-offset': '20', 'upload-length': '100', 'upload-complete': '?0'},
          );
        case 'DELETE':
          deletes++;
          return http.Response('', 204);
        case 'PATCH':
          appendOffsets.add(int.parse(request.headers['upload-offset']!));
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(posts, 1);
    expect(heads, 1);
    expect(deletes, 0);
    expect(appendOffsets, [20]);

    await tempDir.delete(recursive: true);
  });

  test('discards the row and restarts when the file changed', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Seed a stored reservation whose checksum does not match the (fresh) hash.
    await rufhDb.rufhUploadRepository.upsert(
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
      uploads: rufhDb.rufhUploadRepository,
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
    expect(createCount, 1); // the stale row was discarded and a fresh create ran

    await tempDir.delete(recursive: true);
  });

  test('starts with the fresh hash when the file changed under a same-size reservation', () async {
    // The caller passes its cached checksum and the reservation was created
    // from it. The bytes changed without the size changing, so the run must
    // upload under the file's current SHA-1 on the first create, not the cached
    // one.
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    final fresh = await _sha1Of(file);
    final cached = _sha1OfBytes(List<int>.generate(100, (i) => 250 - i));
    expect(cached, isNot(fresh));
    await seedReservation(file, checksum: cached);

    final digests = <String?>[];
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        digests.add(request.headers['repr-digest']);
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
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file, checksum: cached);

    expect(result.isSuccess, true);
    expect(digests, ['sha=:$fresh:']);

    await dir.delete(recursive: true);
  });

  test('does not accept a completed duplicate built from a stale cached checksum', () async {
    // The caller's cached checksum is stale and there is no reservation. The
    // server holds an asset with the stale checksum, so the create is answered
    // "already uploaded". Accepting it would report the edited file as uploaded
    // without sending its bytes.
    final (dir, file) = await tempFile(100);
    final fresh = await _sha1Of(file);
    final cached = _sha1OfBytes(List<int>.generate(100, (i) => 250 - i));
    await seedLocalAsset('local-1', checksum: cached);

    final digests = <String?>[];
    var posts = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
        posts++;
        digests.add(request.headers['repr-digest']);
        if (posts == 1) {
          return http.Response(jsonEncode({'id': 'asset-old'}), 200);
        }
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-new'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      localAssets: db.localAssetRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file, checksum: cached);

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(result.remoteAssetId, 'asset-new');
    expect(posts, 2);
    expect(digests.first, 'sha=:$cached:');
    expect(digests.last, 'sha=:$fresh:');
    final row = await (db.select(db.localAssetEntity)..where((e) => e.id.equals('local-1'))).getSingle();
    expect(row.checksum, fresh);

    await dir.delete(recursive: true);
  });

  test('does not accept a completed duplicate when the file cannot be re-read', () async {
    // The answer names an asset by the cached checksum, and the file cannot be
    // read to prove it is the same content. Reporting success would hide the
    // edited file exactly as the stale-checksum case did; the item must fail.
    final (dir, file) = await tempFile(100);
    final cached = _sha1OfBytes(List<int>.generate(100, (i) => 250 - i));
    await seedLocalAsset('local-1', checksum: cached);

    var posts = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
        posts++;
        // The file disappears between the stat and the re-hash.
        if (file.existsSync()) {
          file.deleteSync();
        }
        return http.Response(jsonEncode({'id': 'asset-old'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      localAssets: db.localAssetRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file, checksum: cached);

    expect(result.isSuccess, false);
    expect(result.isDeferred, false);
    expect(result.errorMessage, contains('hash'));
    expect(posts, 1);

    await dir.delete(recursive: true);
  });

  test('a 429 too-many-unfinished-uploads defers the item without a legacy upload', () async {
    // The server supports RUFH and is enforcing its own cap of unfinished
    // uploads or reserved bytes; it creates nothing. The legacy path is only
    // for servers without RUFH, so the item waits for the next run.
    final (dir, file) = await tempFile(100);
    var posts = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
        posts++;
        return http.Response(
          jsonEncode({'type': 'https://immich.app/problems#too-many-unfinished-uploads'}),
          429,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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
      checksum: await _sha1Of(file),
      abortTrigger: null,
      logContext: 'test',
    );

    expect(posts, 1);
    expect(result.isSuccess, false);
    expect(result.isDeferred, true);
    expect(result.isLegacyFallback, false);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull); // nothing reserved

    await dir.delete(recursive: true);
  });

  test('repairs the local asset checksum when the file no longer matches it', () async {
    // The stale value the caller passed came from the local asset row, and
    // nothing ever recomputes it. The run that proves it stale must write the
    // current SHA-1 back, so the next run (and the standard upload, which reads
    // the same column) sees the right value.
    final (dir, file) = await tempFile(100);
    final fresh = await _sha1Of(file);
    final cached = _sha1OfBytes(List<int>.generate(100, (i) => 250 - i));
    await seedLocalAsset('local-1', checksum: cached);
    await seedReservation(file, checksum: cached);

    final client = MockClient((request) async {
      if (request.method == 'POST') {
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
      uploads: rufhDb.rufhUploadRepository,
      localAssets: db.localAssetRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file, checksum: cached);

    expect(result.isSuccess, true);
    final row = await (db.select(db.localAssetEntity)..where((e) => e.id.equals('local-1'))).getSingle();
    expect(row.checksum, fresh);

    await dir.delete(recursive: true);
  });

  test('live-photo video keys its reservation on reservationKey, not deviceAssetId', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final video = File('${tempDir.path}/video.mov');
    await video.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // The still's in-flight reservation lives under plain 'local-1'. Its size
    // (999) differs from the video's (100) so, if the video keyed on the same
    // deviceAssetId, it would discard and cancel the still's upload.
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'still-upload-id',
        uploadLength: 999,
        checksum: 'still-checksum',
        sourceModifiedAt: DateTime.utc(2024, 1, 1),
        createdAt: DateTime.now(),
      ),
    );

    var deletedStill = false;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/video-upload-id', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-video'}), 200);
      }
      if (request.method == 'DELETE') {
        if (request.url.path.contains('still-upload-id')) {
          deletedStill = true;
        }
        return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await worker.run(
      file: video,
      originalFileName: 'motion.mov',
      deviceAssetId: 'local-1',
      reservationKey: 'local-1:livePhotoVideo',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: null,
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'livePhotoVideo[local-1]',
    );

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-video');
    expect(deletedStill, false); // the still's reservation was not cancelled
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull); // still row untouched
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1:livePhotoVideo'), isNull); // video row cleared

    await tempDir.delete(recursive: true);
  });

  test('sends live-photo-video-id in the create asset data when set', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    String? assetDataHeader;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        assetDataHeader = request.headers['x-immich-asset-data'];
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-live', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-live'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );

    final result = await worker.run(
      file: file,
      originalFileName: 'still.heic',
      deviceAssetId: 'local-1',
      deviceId: 'device-1',
      fileCreatedAt: DateTime.utc(2024, 1, 1),
      fileModifiedAt: DateTime.utc(2024, 1, 1),
      isFavorite: false,
      livePhotoVideoId: 'video-123',
      iCloudId: null,
      checksum: _sha1,
      abortTrigger: null,
      logContext: 'livePhotoStill[local-1]',
    );

    expect(result.isSuccess, true);
    expect(assetDataHeader, isNotNull);
    expect(assetDataHeader, contains('live-photo-video-id="video-123"'));
    expect(assetDataHeader, contains('filename="still.heic"'));

    await tempDir.delete(recursive: true);
  });

  test('omits live-photo-video-id from create asset data when absent', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    String? assetDataHeader;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        assetDataHeader = request.headers['x-immich-asset-data'];
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-plain', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        return http.Response(jsonEncode({'id': 'asset-plain'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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
      logContext: 'asset[local-1]',
    );

    expect(result.isSuccess, true);
    expect(assetDataHeader, isNotNull);
    expect(assetDataHeader, isNot(contains('live-photo-video-id')));

    await tempDir.delete(recursive: true);
  });

  test('returns the existing asset id when the server already has the file', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final client = MockClient((request) async {
      if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
        return http.Response(
          jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
          400,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      if (request.method == 'GET' && request.url.path.endsWith('/assets/asset-9')) {
        return http.Response(jsonEncode({'id': 'asset-9', 'libraryId': null}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/assets/bulk-upload-check')) {
        return http.Response(
          jsonEncode({
            'results': [
              {'id': 'rufh', 'action': 'reject', 'reason': 'duplicate', 'assetId': 'asset-9', 'isTrashed': false},
            ],
          }),
          200,
        );
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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

    // Same answer as the legacy upload's duplicate.
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-9');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  /// A server where the create succeeds and the final PATCH is answered
  /// `400 completed-upload`: an asset with the same checksum appeared while
  /// the upload ran. [bulkCheckStatus] is the answer of the duplicate lookup.
  MockClient finalPatchDuplicateServer({int bulkCheckStatus = 200}) => MockClient((request) async {
    if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
      return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
    }
    if (request.method == 'PATCH') {
      return http.Response(
        jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
        400,
        headers: {'content-type': 'application/problem+json'},
      );
    }
    if (request.method == 'POST' && request.url.path.endsWith('/assets/bulk-upload-check')) {
      return http.Response(
        jsonEncode({
          'results': [
            {'id': 'rufh', 'action': 'reject', 'reason': 'duplicate', 'assetId': 'asset-9', 'isTrashed': false},
          ],
        }),
        bulkCheckStatus,
      );
    }
    if (request.method == 'GET' && request.url.path.endsWith('/assets/asset-9')) {
      return http.Response(jsonEncode({'id': 'asset-9', 'libraryId': null}), 200);
    }
    return http.Response('', 404);
  });

  test('returns the existing asset id when the final PATCH finds the file already uploaded', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: finalPatchDuplicateServer()),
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

    // The server removed upload uuid-1; the asset is the existing one.
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-9');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('reports an error, not the upload id, when the final PATCH duplicate cannot be found', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: finalPatchDuplicateServer(bulkCheckStatus: 500)),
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

    // The upload id may name no asset, so it must not be reported as one; the
    // next run's create finds the duplicate.
    expect(result.isSuccess, false);
    expect(result.remoteAssetId, isNull);
    expect(result.errorMessage, 'Asset already uploaded');
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('reports a full quota on create with the message that stops the backup run', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        // What the server's exception filter sends for the quota check.
        return http.Response(
          jsonEncode({'message': 'Quota has been exceeded!'}),
          400,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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

    // ForegroundUploadService stops the run on exactly this text, as it does
    // for the legacy upload, and the typed flag.
    expect(result.isSuccess, false);
    expect(result.statusCode, 400);
    expect(result.errorMessage, 'Quota has been exceeded!');
    expect(result.isQuotaExceeded, true);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('returns a legacy fallback (not an error) when the server 405s the create', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 405);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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

    expect(result.isLegacyFallback, true);
    expect(result.isSuccess, false);
    expect(result.isCancelled, false);

    await tempDir.delete(recursive: true);
  });

  test('returns a legacy fallback when the resume HEAD of a stored reservation gets 405', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    final methods = <String>[];
    final client = MockClient((request) async {
      methods.add(request.method);
      return http.Response('', 405);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      headRetryDelay: Duration.zero,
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

    // Same as a 405 on create or append: no RUFH here, fall back.
    expect(result.isLegacyFallback, true);
    // The route is gone, so the reservation is released with a DELETE before
    // the caller retries through the legacy uploader.
    expect(methods, ['HEAD', 'DELETE']);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);
    expect(UploadCapabilityService().cached()?.mode, UploadCapabilityMode.legacy);

    await tempDir.delete(recursive: true);
  });

  test('releases the reservation when a PATCH gets 405 before falling back', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    final methods = <String>[];
    final client = MockClient((request) async {
      methods.add(request.method);
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      return http.Response('', 405);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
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

    // A PATCH 405 releases the reservation and drops the row too.
    expect(result.isLegacyFallback, true);
    expect(methods, ['HEAD', 'PATCH', 'DELETE']);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);
    expect(UploadCapabilityService().cached()?.mode, UploadCapabilityMode.legacy);

    await tempDir.delete(recursive: true);
  });

  test('returns a legacy fallback (not an error) when a stock server 404s the create', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // A cached RUFH capability: the 404 must not switch this server to legacy
    // for good, because a RUFH server in maintenance mode also 404s.
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('{"message":"Cannot POST /api/upload","statusCode":404}', 404);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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

    expect(result.isLegacyFallback, true);
    expect(result.isSuccess, false);
    expect(result.isCancelled, false);
    expect(UploadCapabilityService().cached()?.mode, UploadCapabilityMode.rufh);

    await tempDir.delete(recursive: true);
  });

  test('sends the resume-recover opt-in on the append loop PATCH', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, resumeRecover: true);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    String? resumeHeader;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        resumeHeader = request.headers['x-immich-upload-resume'];
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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
    expect(resumeHeader, '?1');

    await tempDir.delete(recursive: true);
  });

  test('sends the resume-recover opt-in on the empty completing PATCH', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, resumeRecover: true);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));
    await rufhDb.rufhUploadRepository.upsert(
      RufhUploadEntityCompanion.insert(
        localAssetId: 'local-1',
        server: _endpoint,
        uploadUrl: 'uuid-1',
        uploadLength: 100,
        checksum: await _sha1Of(file),
        sourceModifiedAt: stat.modified,
        createdAt: DateTime.now(),
      ),
    );

    String? resumeHeader;
    final client = MockClient.streaming((request, body) async {
      if (request.method == 'HEAD') {
        return http.StreamedResponse(
          const Stream.empty(),
          204,
          headers: {'upload-offset': '100', 'upload-complete': '?0'},
        );
      }
      if (request.method == 'PATCH') {
        resumeHeader = request.headers['x-immich-upload-resume'];
        return http.StreamedResponse(Stream.value(utf8.encode(jsonEncode({'id': 'asset-1'}))), 200);
      }
      return http.StreamedResponse(const Stream.empty(), 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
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
    expect(resumeHeader, '?1');

    await tempDir.delete(recursive: true);
  });

  test('the production ladder uses the seven fixed rollback tiers', () {
    expect(RufhUploadWorker.defaultRecoveryRollbackTiers, [
      64 * 1024,
      256 * 1024,
      1024 * 1024,
      4 * 1024 * 1024,
      16 * 1024 * 1024,
      64 * 1024 * 1024,
      256 * 1024 * 1024,
    ]);
  });

  test('recovers the tail at each rollback tier', () async {
    const tiers = [10, 20, 40, 80, 160, 320, 640];
    await seedLocalAsset('local-1');
    for (final rollback in tiers) {
      final (dir, file) = await tempFile(1000);
      await seedReservation(file);

      final truncates = <int>[];
      final appendOffsets = <int>[];
      final appendLengths = <int>[];
      final client = MockClient((request) async {
        if (request.method == 'HEAD') {
          return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
        }
        if (request.method == 'PATCH') {
          appendOffsets.add(int.parse(request.headers['upload-offset']!));
          appendLengths.add(request.bodyBytes.length);
          if (appendOffsets.length == 1) {
            return http.Response('', 460, headers: {'upload-offset': '1000'});
          }
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
          final target = int.parse(request.headers['upload-offset']!);
          truncates.add(target);
          return http.Response('', 204, headers: {'upload-offset': '$target'});
        }
        return http.Response('', 404);
      });

      final worker = RufhUploadWorker(
        uploads: rufhDb.rufhUploadRepository,
        client: RufhClient(httpClient: client),
        recoveryRollbackTiers: [rollback],
      );
      final result = await runWorker(worker, file);

      expect(result.isSuccess, true, reason: 'tier $rollback');
      expect(truncates, [1000 - rollback], reason: 'tier $rollback');
      expect(appendOffsets, [0, 1000 - rollback], reason: 'tier $rollback');
      expect(appendLengths, [1000, rollback], reason: 'tier $rollback');

      await dir.delete(recursive: true);
      await rufhDb.delete(rufhDb.rufhUploadEntity).go();
    }
  });

  test('a ladder resend answered completed-upload ends in success, not an item error', () async {
    await seedLocalAsset('local-1');
    final (dir, file) = await tempFile(1000);
    await seedReservation(file);

    var appends = 0;
    var duplicateChecks = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        appends++;
        if (appends == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(
          jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
          400,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      if (request.method == 'GET' && request.url.path.endsWith('/assets/asset-9')) {
        return http.Response(jsonEncode({'id': 'asset-9', 'libraryId': null}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/assets/bulk-upload-check')) {
        duplicateChecks++;
        return http.Response(
          jsonEncode({
            'results': [
              {'id': 'rufh', 'action': 'reject', 'reason': 'duplicate', 'assetId': 'asset-9', 'isTrashed': false},
            ],
          }),
          200,
        );
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true, reason: result.errorMessage);
    expect(result.remoteAssetId, 'asset-9');
    expect(duplicateChecks, 1);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('logs one upload.done when a recovered append completes', () async {
    final level = Logger.root.level;
    addTearDown(() => Logger.root.level = level);
    Logger.root.level = Level.ALL;
    final messages = <String>[];
    final subscription = Logger.root.onRecord.listen((record) => messages.add(record.message));
    addTearDown(subscription.cancel);

    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        if (offset == 0) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    final done = messages.where((message) => message.startsWith('upload.done')).toList();
    expect(done, hasLength(1));
    expect(done.single, 'upload.done deviceAssetId=local-1 uploadId=uuid-1 assetId=asset-1 bytes=1000');

    await dir.delete(recursive: true);
  });

  test('logs one upload.done when recovery finds the upload already completed', () async {
    final level = Logger.root.level;
    addTearDown(() => Logger.root.level = level);
    Logger.root.level = Level.ALL;
    final messages = <String>[];
    final subscription = Logger.root.onRecord.listen((record) => messages.add(record.message));
    addTearDown(subscription.cancel);

    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 460, headers: {'upload-offset': '1000'});
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response(jsonEncode({'type': 'completed-upload'}), 400);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'uuid-1');
    final done = messages.where((message) => message.startsWith('upload.done')).toList();
    expect(done, hasLength(1));
    expect(done.single, 'upload.done deviceAssetId=local-1 uploadId=uuid-1 assetId=uuid-1 bytes=1000');

    await dir.delete(recursive: true);
  });

  test('rolls back deeper when the first tier is still corrupt', () async {
    const tiers = [10, 20];
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final truncates = <int>[];
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (appendOffsets.length <= 2) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: tiers,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(truncates, [990, 980]);
    expect(appendOffsets, [0, 990, 980]);

    await dir.delete(recursive: true);
  });

  test('retries a stale truncate twice, then re-syncs and advances the tier', () async {
    const tiers = [10, 20];
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final truncates = <int>[];
    final appendOffsets = <int>[];
    var heads = 0;
    var truncateCalls = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        final offset = heads == 1 ? '0' : '1000';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates.add(int.parse(request.headers['upload-offset']!));
        truncateCalls++;
        // The server keeps reporting its real size: the expected offset is
        // stale, so the first two retries spend the per-tier budget.
        if (truncateCalls <= 3) {
          return http.Response('', 409, headers: {'upload-offset': '1000'});
        }
        return http.Response('', 204, headers: {'upload-offset': request.headers['upload-offset']!});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: tiers,
      headRetryDelay: Duration.zero,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(truncates, [990, 990, 990, 980]);
    expect(appendOffsets, [0, 980]);
    expect(heads, 2);

    await dir.delete(recursive: true);
  });

  test('confirms with a HEAD when a stale truncate leaves nothing to roll back', () async {
    const tiers = [1000];
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '100'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response('', 409, headers: {'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: tiers,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(heads, 2); // initial re-sync + the confirm after the 409
    expect(appendOffsets, [0, 0]);

    await dir.delete(recursive: true);
  });

  test('clean-restarts when the truncate route answers 404', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var deletes = 0;
    var creates = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response('', 404);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(deletes, 1);
    expect(creates, 1);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('clean-restarts after two truncate 500s', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var truncates = 0;
    var deletes = 0;
    var creates = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates++;
        return http.Response('', 500);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(truncates, 2);
    expect(deletes, 1);
    expect(creates, 1);

    await dir.delete(recursive: true);
  });

  test('treats a truncate completed-upload as terminal success', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var deletes = 0;
    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 460, headers: {'upload-offset': '1000'});
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response(
          jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
          400,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'uuid-1');
    expect(deletes, 0);
    expect(creates, 0);
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('clean-restarts on an unexpected truncate 400', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var deletes = 0;
    var creates = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response(
          jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#target-out-of-range'}),
          400,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(deletes, 1);
    expect(creates, 1);

    await dir.delete(recursive: true);
  });

  test('a 460 without an Upload-Offset cancels before creating a replacement', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final methods = <String>[];
    var patches = 0;
    final client = MockClient((request) async {
      methods.add(request.method);
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          // A proxy stripped Upload-Offset: the keep is real but unmeasurable.
          return http.Response('', 460);
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'DELETE') {
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(methods.where((method) => method == 'DELETE'), hasLength(1));
    // Cancel happens before the replacement create.
    expect(methods.indexOf('DELETE'), lessThan(methods.lastIndexOf('POST')));

    await dir.delete(recursive: true);
  });

  test('a 460 whose cancel stays unknown defers and keeps the row', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var deletes = 0;
    var creates = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 460);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 503);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file);

    expect(result.isDeferred, true);
    expect(result.isSuccess, false);
    expect(deletes, 2); // one retry, then the item waits for the next run
    expect(creates, 0);
    final row = await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1');
    expect(row?.uploadUrl, 'uuid-1');

    await dir.delete(recursive: true);
  });

  test('a clean restart reports success when cancel finds the upload completed', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var creates = 0;
    var deletes = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 460);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response(
          jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
          400,
          headers: {'content-type': 'application/problem+json'},
        );
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'uuid-1');
    expect(deletes, 1);
    expect(creates, 0); // terminal success, no replacement
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await dir.delete(recursive: true);
  });

  test('a clean restart stops without creating when cancel cannot be confirmed', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var creates = 0;
    var deletes = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        return http.Response('', 460);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 500);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, false);
    expect(deletes, 2); // one retry
    expect(creates, 0); // never create while the old reservation may survive
    expect(await rufhDb.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await dir.delete(recursive: true);
  });

  test('discards and recreates with the new checksum when the source changed mid-run', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    final originalChecksum = await _sha1Of(file);
    await seedReservation(file, checksum: originalChecksum);

    var patched = 0;
    var deletes = 0;
    var creates = 0;
    var truncates = 0;
    String? reprDigest;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patched++;
        if (patched == 1) {
          // The source changes while the completing PATCH is in flight.
          await file.writeAsBytes(List<int>.generate(100, (i) => 200 - i));
          return http.Response('', 460, headers: {'upload-offset': '100'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates++;
        return http.Response('', 204);
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        reprDigest = request.headers['repr-digest'];
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      localAssets: db.localAssetRepository,
      client: RufhClient(httpClient: client),
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(truncates, 0); // the source check exits before the ladder
    expect(deletes, 1);
    expect(creates, 1);
    expect(reprDigest, 'sha=:${await _sha1Of(file)}:');
    // The run that finds the source changed also repairs the cache.
    final localRow = await (db.select(db.localAssetEntity)..where((e) => e.id.equals('local-1'))).getSingle();
    expect(localRow.checksum, await _sha1Of(file));

    await dir.delete(recursive: true);
  });

  test('exhausting every tier consumes exactly one restart', () async {
    const tiers = [10, 20, 30, 40, 50, 60, 70];
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');

    final truncates = <int>[];
    final appendOffsets = <int>[];
    var deletes = 0;
    var creates = 0;
    var patches = 0;
    var recovering = false;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (!recovering) {
          recovering = true;
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        patches++;
        if (patches <= 7) {
          // Every ladder append is still corrupt: all seven tiers 460.
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: tiers,
    );
    final fileChecksum = await _sha1Of(file);
    final result = await runWorker(worker, file, checksum: fileChecksum);

    expect(result.isSuccess, true);
    expect(truncates, [990, 980, 970, 960, 950, 940, 930]); // O stays S across tiers
    expect(deletes, 1); // exactly one clean restart
    expect(creates, 2); // the initial create plus the one replacement
    expect(appendOffsets.last, 0); // the replacement upload starts at zero
    expect(recovering, true);

    await dir.delete(recursive: true);
  });

  test('bounds repeated ladder exhaustion by _maxRestarts', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');

    var creates = 0;
    var deletes = 0;
    final client = MockClient((request) async {
      if (request.method == 'PATCH') {
        // Every completing PATCH and every ladder append is corrupt.
        return http.Response('', 460, headers: {'upload-offset': '100'});
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response('', 204, headers: {'upload-offset': request.headers['upload-offset']!});
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-$creates', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file, checksum: await _sha1Of(file));

    expect(result.isSuccess, false);
    expect(creates, 4); // initial create + three bounded restarts
    expect(deletes, 4); // the fourth restart hits the bound before creating

    await dir.delete(recursive: true);
  });

  test('resumes with an empty completing PATCH when a lost ladder PATCH left every byte', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    final appendOffsets = <int>[];
    final appendLengths = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        final offset = heads == 1 ? '0' : '1000';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        appendLengths.add(request.bodyBytes.length);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        if (appendOffsets.length == 2) {
          throw http.ClientException('Connection reset');
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response('', 204, headers: {'upload-offset': request.headers['upload-offset']!});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
      headRetryDelay: Duration.zero,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(appendOffsets, [0, 990, 1000]);
    expect(appendLengths, [1000, 10, 0]); // the last is the empty completing PATCH

    await dir.delete(recursive: true);
  });

  test('resumes from the HEAD offset when a lost ladder PATCH left a partial tail', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    final appendOffsets = <int>[];
    final appendLengths = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        final offset = heads == 1 ? '0' : '995';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        appendLengths.add(request.bodyBytes.length);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        if (appendOffsets.length == 2) {
          throw http.ClientException('Connection reset');
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        return http.Response('', 204, headers: {'upload-offset': request.headers['upload-offset']!});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
      headRetryDelay: Duration.zero,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    // 995 > the 990 target: the lost PATCH kept 5 bytes, so resume.
    expect(appendOffsets, [0, 990, 995]);
    expect(appendLengths, [1000, 10, 5]);

    await dir.delete(recursive: true);
  });

  test('advances the tier when a lost ladder PATCH left no progress', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    final truncates = <int>[];
    final appendOffsets = <int>[];
    final appendLengths = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        final offset = heads == 1 ? '0' : '990';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        appendLengths.add(request.bodyBytes.length);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        if (appendOffsets.length == 2) {
          throw http.ClientException('Connection reset');
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10, 100],
      headRetryDelay: Duration.zero,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    // The server still holds exactly the trimmed size, so the next tier runs
    // instead of returning to the main loop at the same tier.
    expect(truncates, [990, 890]);
    expect(appendOffsets, [0, 990, 890]);
    expect(appendLengths, [1000, 10, 110]);

    await dir.delete(recursive: true);
  });

  test('re-evaluates the tier after an append 409 and re-truncates', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    final truncates = <int>[];
    final appendOffsets = <int>[];
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        final offset = heads == 1 ? '0' : '950';
        return http.Response('', 204, headers: {'upload-offset': offset, 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (appendOffsets.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        if (appendOffsets.length == 2) {
          return http.Response('', 409, headers: {'upload-offset': '950'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
      headRetryDelay: Duration.zero,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(truncates, [990, 940]); // recomputed from the adopted offset
    expect(appendOffsets, [0, 990, 940]);

    await dir.delete(recursive: true);
  });

  test('clamps the rollback target to zero and never above the source length', () async {
    // Rollback larger than the current offset: target 0.
    final (dirLow, fileLow) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(fileLow);
    final truncatesLow = <int>[];
    final appendsLow = <int>[];
    final clientLow = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendsLow.add(offset);
        if (appendsLow.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '50'});
        }
        return http.Response(jsonEncode({'id': 'asset-low'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncatesLow.add(int.parse(request.headers['upload-offset']!));
        return http.Response('', 204, headers: {'upload-offset': '0'});
      }
      return http.Response('', 404);
    });
    final workerLow = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: clientLow),
      recoveryRollbackTiers: const [1000],
    );
    final resultLow = await runWorker(workerLow, fileLow);
    expect(resultLow.isSuccess, true);
    expect(truncatesLow, [0]);
    expect(appendsLow, [0, 0]);
    await dirLow.delete(recursive: true);
    await rufhDb.delete(rufhDb.rufhUploadEntity).go();

    // A 460 reporting an offset above S: min(O, S) keeps the target <= S.
    final (dirHigh, fileHigh) = await tempFile(100);
    await seedReservation(fileHigh);
    final truncatesHigh = <int>[];
    final appendsHigh = <int>[];
    final clientHigh = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendsHigh.add(offset);
        if (appendsHigh.length == 1) {
          return http.Response('', 460, headers: {'upload-offset': '150'});
        }
        return http.Response(jsonEncode({'id': 'asset-high'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncatesHigh.add(int.parse(request.headers['upload-offset']!));
        return http.Response('', 204, headers: {'upload-offset': '90'});
      }
      return http.Response('', 404);
    });
    final workerHigh = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: clientHigh),
      recoveryRollbackTiers: const [10],
    );
    final resultHigh = await runWorker(workerHigh, fileHigh);
    expect(resultHigh.isSuccess, true);
    expect(truncatesHigh, [90]); // min(150, 100) - 10
    expect(appendsHigh, [0, 90]);
    await dirHigh.delete(recursive: true);
  });

  test('a successful truncate resets the shared busy budget', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var truncates = 0;
    var appends = 0;
    var deletes = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        if (offset == 0) {
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        appends++;
        if (appends == 1) {
          // Without the reset this is the fifth consecutive busy answer.
          return http.Response('', 503, headers: {'retry-after': '0'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates++;
        if (truncates <= 4) {
          return http.Response('', 503, headers: {'retry-after': '0'});
        }
        return http.Response('', 204, headers: {'upload-offset': request.headers['upload-offset']!});
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(deletes, 0); // the budget was reset by the 204, so no clean restart
    expect(truncates, 5);
    expect(appends, 2);

    await dir.delete(recursive: true);
  });

  test('a truncate 503 and an append 503 share one busy budget', () async {
    final (dir, file) = await tempFile(100);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    var heads = 0;
    var truncates = 0;
    var deletes = 0;
    var creates = 0;
    var patches = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        return http.Response('', 204, headers: {'upload-offset': '0', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        if (patches == 1) {
          return http.Response('', 460, headers: {'upload-offset': '100'});
        }
        if (patches == 2) {
          // The fifth busy answer overall (four truncates + this append).
          return http.Response('', 503, headers: {'retry-after': '0'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        truncates++;
        if (truncates <= 4) {
          return http.Response('', 503, headers: {'retry-after': '0'});
        }
        // Nothing left to roll back, so the ladder confirms with a HEAD.
        return http.Response('', 409, headers: {'upload-offset': '0'});
      }
      if (request.method == 'DELETE') {
        deletes++;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [1000],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true); // recovers after the bounded clean restart
    expect(deletes, 1);
    expect(creates, 1);
    expect(heads, 2);

    await dir.delete(recursive: true);
  });

  test('recovers when the empty completing PATCH answers 460', () async {
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);

    final truncates = <int>[];
    final appendOffsets = <int>[];
    var heads = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        heads++;
        return http.Response('', 204, headers: {'upload-offset': '1000', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final offset = int.parse(request.headers['upload-offset']!);
        appendOffsets.add(offset);
        if (offset == 1000) {
          // The completing PATCH finds the tail corrupt and the server keeps it.
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        return http.Response(jsonEncode({'id': 'asset-1'}), 200);
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: const [10],
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    expect(heads, 2); // initial re-sync + the post-loop HEAD
    expect(appendOffsets, [1000, 990]); // the empty completing PATCH, then the tail
    expect(truncates, [990]);

    await dir.delete(recursive: true);
  });

  test('pieces the ladder tail to the advertised cap and restarts once after all tiers', () async {
    const cap = 40;
    const tiers = [100, 200, 300, 400, 500, 600, 700];
    final (dir, file) = await tempFile(1000);
    await seedLocalAsset('local-1');
    await seedReservation(file);
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: cap, resumeRecover: true);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    final lengths = <int>[];
    final lastFlags = <bool>[];
    final truncates = <int>[];
    var deletes = 0;
    var creates = 0;
    var patches = 0;
    var preRestartPieces = 0;
    var currentOffset = 0;
    final client = MockClient((request) async {
      if (request.method == 'HEAD') {
        return http.Response('', 204, headers: {'upload-offset': '$currentOffset', 'upload-complete': '?0'});
      }
      if (request.method == 'PATCH') {
        final length = request.bodyBytes.length;
        final start = int.parse(request.headers['upload-offset']!);
        final last = request.headers['upload-complete'] == '?1';
        lengths.add(length);
        lastFlags.add(last);
        patches++;
        if (length > cap) {
          return http.Response('', 413);
        }
        if (deletes == 0) {
          preRestartPieces++;
        }
        if (patches >= 500) {
          // Safety net: a worker that never settles would loop forever; end
          // the run so its failure is reported, not a hang.
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        currentOffset = start + length;
        if (deletes == 0 && last) {
          // Only the completing piece is checksum-verified; the tail is corrupt
          // at every tier, so each tier's final piece answers 460.
          currentOffset = 1000;
          return http.Response('', 460, headers: {'upload-offset': '1000'});
        }
        if (last) {
          return http.Response(jsonEncode({'id': 'asset-1'}), 200);
        }
        return http.Response('', 204, headers: {'upload-offset': '$currentOffset'});
      }
      if (request.method == 'POST' && request.url.path.endsWith('/truncate')) {
        final target = int.parse(request.headers['upload-offset']!);
        truncates.add(target);
        currentOffset = target;
        return http.Response('', 204, headers: {'upload-offset': '$target'});
      }
      if (request.method == 'DELETE') {
        deletes++;
        currentOffset = 0;
        return http.Response('', 204);
      }
      if (request.method == 'POST') {
        creates++;
        currentOffset = 0;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: rufhDb.rufhUploadRepository,
      client: RufhClient(httpClient: client),
      recoveryRollbackTiers: tiers,
    );
    final result = await runWorker(worker, file);

    expect(result.isSuccess, true);
    // Never ask the server to store more than it advertised.
    expect(lengths.where((length) => length > cap), isEmpty);
    expect(lastFlags.last, isTrue);
    // The main-loop completing piece, one per tier, and the replacement's final.
    expect(lastFlags.where((last) => last).length, tiers.length + 2);
    // ceil(1000/40) main-loop pieces + ceil(tail/40) for every tier, and no
    // resume cycle before the single clean restart.
    expect(preRestartPieces, 25 + 72);
    expect(truncates, [900, 800, 700, 600, 500, 400, 300]);
    expect(deletes, 1);
    // The run starts from a seeded reservation, so only the replacement creates.
    expect(creates, 1);

    await dir.delete(recursive: true);
  });
}

/// Answers create, HEAD, truncate and DELETE normally. An append either never
/// pulls its body (a stall, ended only by the client's abort trigger) or is
/// accepted, optionally answering 460 on the first one to enter recovery.
class _ScriptedClient extends http.BaseClient {
  _ScriptedClient({this.checksumFirst = false});

  final bool checksumFirst;
  bool stallAppends = true;
  int headOffset = 0;
  int heads = 0;
  int creates = 0;
  int deletes = 0;
  int patches = 0;
  void Function(int offset)? onAppendOffset;

  http.StreamedResponse _response(int status, [Map<String, String> headers = const {}]) =>
      http.StreamedResponse(http.ByteStream.fromBytes(const []), status, headers: headers);

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    final path = request.url.path;
    if (request.method == 'POST' && path.endsWith('/truncate')) {
      return Future.value(_response(204, {'upload-offset': '0'}));
    }
    if (request.method == 'POST') {
      creates++;
      return Future.value(_response(201, {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'}));
    }
    if (request.method == 'HEAD') {
      heads++;
      return Future.value(
        _response(204, {'upload-offset': '$headOffset', 'upload-length': '100', 'upload-complete': '?0'}),
      );
    }
    if (request.method == 'DELETE') {
      deletes++;
      return Future.value(_response(204));
    }
    if (request.method == 'PATCH') {
      patches++;
      final isLast = request.headers['upload-complete'] == '?1';
      if (checksumFirst && patches == 1) {
        return Future.value(_response(460, {'upload-offset': '100'}));
      }
      if (stallAppends) {
        final trigger = (request as http.Abortable).abortTrigger;
        return trigger!.then<http.StreamedResponse>((_) => throw http.RequestAbortedException());
      }
      onAppendOffset?.call(int.parse(request.headers['upload-offset']!));
      return Future.value(
        isLast
            ? http.StreamedResponse(http.ByteStream.fromBytes(utf8.encode('{"id":"asset-1"}')), 200)
            : _response(204, {'upload-offset': '100'}),
      );
    }
    return Future.value(_response(404));
  }
}

/// A Stopwatch whose elapsed time the test sets, so a slow piece can be
/// simulated without waiting.
class _FakeStopwatch implements Stopwatch {
  _FakeStopwatch(this._elapsed);

  Duration _elapsed;
  bool _running = false;

  @override
  Duration get elapsed => _elapsed;

  @override
  int get elapsedMicroseconds => _elapsed.inMicroseconds;

  @override
  int get elapsedMilliseconds => _elapsed.inMilliseconds;

  @override
  int get elapsedTicks => _elapsed.inMicroseconds;

  @override
  int get frequency => 1000000;

  @override
  bool get isRunning => _running;

  @override
  void reset() => _elapsed = Duration.zero;

  @override
  void start() => _running = true;

  @override
  void stop() => _running = false;
}
