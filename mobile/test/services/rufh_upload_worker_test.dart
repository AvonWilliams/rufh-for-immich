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
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';
import 'package:immich_mobile/data/db/main/table/local/asset.drift.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';

const _endpoint = 'http://demo.immich.app/api';
const _sha1 = 'qZk+NkcGgWq6PiVxeFDCbJzQ2J0=';

/// SHA-1 (base64) of a file's bytes, mirroring the worker's digest so a seeded
/// reservation matches the on-disk file.
Future<String> _sha1Of(File file) async {
  final digest = await sha1.bind(file.openRead()).first;
  return base64Encode(digest.bytes);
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

  Future<void> seedLocalAsset(String id) => db
      .into(db.localAssetEntity)
      .insert(LocalAssetEntityCompanion.insert(name: 'photo.jpg', type: AssetType.image, id: id));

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

  test('splits a file at the advertised max append size', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // 40 bytes is below the 5 MiB default, so every PATCH must be capped at it.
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

    expect(pieces, [(0, 40), (40, 40), (80, 20)]);
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-1');
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('uploads a share-intent file that has no local asset row', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(70, (i) => i));
    // No seedLocalAsset: share-intent files key the row on a path hash with no
    // local_asset_entity row (issue #2).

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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('1531070539'), isNull);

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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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

    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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
    await db.rufhUploadRepository.upsert(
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
    // on the next run: same bytes, new mtime (issue #16).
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('completes a whole but unfinalised upload with an empty completing PATCH', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    // The server holds all 100 bytes but never finalised the upload (issue #20).
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('keeps the reservation on cancel so a later run resumes (A7 DELETE is only for removal)', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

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
    expect(createCount, 2); // fresh create + one restart after the 460
    expect(patchCount, 2); // 460'd PATCH + the re-created upload's PATCH
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('keeps the reservation (no restart) when the offsetMismatch re-sync HEAD stays busy', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // ignore: avoid_slow_async_io
    final stat = await file.stat();

    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull); // kept for a later resume

    await tempDir.delete(recursive: true);
  });

  test('bounds busy PATCH answers and reports an error instead of retrying forever', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net: without a bound the PATCH retry loop never ends (issue #30);
    // after 20 busy answers a success ends it, so the test fails on the PATCH
    // count and the elapsed time instead of hanging.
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
        // Retry-After: 0 used to turn a busy PATCH into a hot retry loop.
        return http.Response('', 503, headers: {'retry-after': '0'});
      }
      return http.Response('', 404);
    });

    final worker = RufhUploadWorker(
      uploads: db.rufhUploadRepository,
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
    expect(busyByOffset, {0: 4, 40: 1});
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('gives up after repeated PATCH failures without progress and keeps the reservation', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net: without a bound the worker loops PATCH/HEAD forever (issue
    // #15); after 50 PATCHes the HEAD answers 404, which ends the loop, so the
    // test fails on the PATCH count instead of hanging.
    var patches = 0;
    var heads = 0;
    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      }
      if (request.method == 'PATCH') {
        patches++;
        return http.Response('', 413);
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
      uploads: db.rufhUploadRepository,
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
    expect(result.statusCode, 413);
    expect(patches, 5);
    expect(heads, 5);
    // The reservation survives so a later run resumes via HEAD.
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

    await tempDir.delete(recursive: true);
  });

  test('gives up when PATCH keeps getting 409 and HEAD repeats the offset', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // Safety net as above: after 50 PATCHes the HEAD answers 404 (issue #19).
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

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
      uploads: db.rufhUploadRepository,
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
    // already whole, and the app has no row for it (issue #17). Safety net:
    // without the fix the worker re-POSTs forever; from the 10th POST the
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
      uploads: db.rufhUploadRepository,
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
    expect(heads, 1);
    expect(patches, 1); // the empty completing PATCH (issue #20), answered 500 here
    expect(result.isSuccess, false);
    // The reservation survives so a later run can learn the outcome via HEAD.
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull);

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

  test('live-photo video keys its reservation on reservationKey, not deviceAssetId', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final video = File('${tempDir.path}/video.mov');
    await video.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    // The still's in-flight reservation lives under plain 'local-1'. Its size
    // (999) differs from the video's (100) so, if the video keyed on the same
    // deviceAssetId, it would discard and cancel the still's upload.
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNotNull); // still row untouched
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1:livePhotoVideo'), isNull); // video row cleared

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
      uploads: db.rufhUploadRepository,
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

    // Same answer as the legacy upload's duplicate (issue #22).
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-9');
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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
      uploads: db.rufhUploadRepository,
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

    // The server removed upload uuid-1; the asset is the existing one (issue #24).
    expect(result.isSuccess, true);
    expect(result.remoteAssetId, 'asset-9');
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

    await tempDir.delete(recursive: true);
  });

  test('reports an error, not the upload id, when the final PATCH duplicate cannot be found', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');

    final worker = RufhUploadWorker(
      uploads: db.rufhUploadRepository,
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
    // next run's create finds the duplicate (issue #24).
    expect(result.isSuccess, false);
    expect(result.remoteAssetId, isNull);
    expect(result.errorMessage, 'Asset already uploaded');
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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

    // ForegroundUploadService stops the run on exactly this text, as it does
    // for the legacy upload (issue #23), and the typed flag (issue #32).
    expect(result.isSuccess, false);
    expect(result.statusCode, 400);
    expect(result.errorMessage, 'Quota has been exceeded!');
    expect(result.isQuotaExceeded, true);
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);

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
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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

    // Same as a 405 on create or append: no RUFH here, fall back (issue #26).
    expect(result.isLegacyFallback, true);
    // The route is gone, so the reservation is released with a DELETE before
    // the caller retries through the legacy uploader (issue #31).
    expect(methods, ['HEAD', 'DELETE']);
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);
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
    await db.rufhUploadRepository.upsert(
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
      uploads: db.rufhUploadRepository,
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

    // A PATCH 405 releases the reservation and drops the row too (issue #31).
    expect(result.isLegacyFallback, true);
    expect(methods, ['HEAD', 'PATCH', 'DELETE']);
    expect(await db.rufhUploadRepository.getByLocalAssetId('local-1'), isNull);
    expect(UploadCapabilityService().cached()?.mode, UploadCapabilityMode.legacy);

    await tempDir.delete(recursive: true);
  });

  test('returns a legacy fallback (not an error) when a stock server 404s the create', () async {
    final tempDir = await Directory.systemTemp.createTemp('rufh_worker_test');
    final file = File('${tempDir.path}/asset.bin');
    await file.writeAsBytes(List<int>.generate(100, (i) => i));
    await seedLocalAsset('local-1');
    // A cached RUFH capability: the 404 must not switch this server to legacy
    // for good, because a RUFH server in maintenance mode also 404s (#18).
    const rufh = UploadCapability(mode: UploadCapabilityMode.rufh);
    await Store.put(StoreKey.uploadCapability, jsonEncode(rufh.toJson()));

    final client = MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response('{"message":"Cannot POST /api/upload","statusCode":404}', 404);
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
    await db.rufhUploadRepository.upsert(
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
    expect(resumeHeader, '?1');

    await tempDir.delete(recursive: true);
  });
}
