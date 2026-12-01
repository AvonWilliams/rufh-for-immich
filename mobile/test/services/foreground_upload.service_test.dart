import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:drift/drift.dart' hide isNotNull, isNull;
import 'package:drift/native.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/dao/rufh_upload.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart' hide AssetVisibility;
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/asset.service.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/backup.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/settings.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/storage.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/platform/connectivity_api.g.dart';
import 'package:immich_mobile/repositories/asset_media.repository.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:immich_mobile/services/foreground_upload.service.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:immich_mobile/services/rufh_upload_worker.dart';
import 'package:mocktail/mocktail.dart';
import 'package:path/path.dart' as p;

import '../api.mocks.dart';
import '../fixtures/asset.stub.dart';
import '../infrastructure/repository.mock.dart';
import '../mocks/asset_entity.mock.dart';
import '../repository.mocks.dart';
import '../service.mocks.dart';

void main() {
  late ForegroundUploadService sut;
  late MockUploadRepository mockUploadRepository;
  late MockStorageRepository mockStorageRepository;
  late MockBackupRepository mockBackupRepository;
  late MockConnectivityApi mockConnectivityApi;
  late MockAssetMediaRepository mockAssetMediaRepository;
  late MockAssetService mockAssetService;
  late Drift db;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      (MethodCall methodCall) async => 'test',
    );
    db = Drift(DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db));
    await SettingsRepository.ensureInitialized(db);

    await Store.put(StoreKey.serverEndpoint, 'http://demo.immich.app');
    await Store.put(StoreKey.deviceId, 'device-id');

    registerFallbackValue(File('file'));
    registerFallbackValue(<String, String>{});
    registerFallbackValue(LocalAssetStub.image1);
  });

  setUp(() {
    mockUploadRepository = MockUploadRepository();
    mockStorageRepository = MockStorageRepository();
    mockBackupRepository = MockBackupRepository();
    mockConnectivityApi = MockConnectivityApi();
    mockAssetMediaRepository = MockAssetMediaRepository();
    mockAssetService = MockAssetService();
    when(() => mockAssetService.getLocalAsset(any())).thenAnswer((_) async => null);
    when(() => mockAssetService.stackEditedUpload(any(), any(), any())).thenAnswer((_) async {});

    sut = ForegroundUploadService(
      mockUploadRepository,
      mockStorageRepository,
      mockBackupRepository,
      mockConnectivityApi,
      mockAssetMediaRepository,
      mockAssetService,
      db.rufhUploadRepository,
    );
  });

  List<Map<String, String>> captureFields() {
    final captured = <Map<String, String>>[];
    when(
      () => mockUploadRepository.uploadFile(
        file: any(named: 'file'),
        originalFileName: any(named: 'originalFileName'),
        fields: any(named: 'fields'),
        cancelToken: any(named: 'cancelToken'),
        onProgress: any(named: 'onProgress'),
        logContext: any(named: 'logContext'),
      ),
    ).thenAnswer((invocation) async {
      final fields = invocation.namedArguments[#fields] as Map<String, String>;
      captured.add(Map.of(fields));
      return UploadResult.success(remoteAssetId: 'remote-${captured.length}');
    });
    return captured;
  }

  List<String> captureOriginalFileNames() {
    final captured = <String>[];
    when(
      () => mockUploadRepository.uploadFile(
        file: any(named: 'file'),
        originalFileName: any(named: 'originalFileName'),
        fields: any(named: 'fields'),
        cancelToken: any(named: 'cancelToken'),
        onProgress: any(named: 'onProgress'),
        logContext: any(named: 'logContext'),
      ),
    ).thenAnswer((invocation) async {
      captured.add(invocation.namedArguments[#originalFileName] as String);
      return UploadResult.success(remoteAssetId: 'remote-${captured.length}');
    });
    return captured;
  }

  group('uploadSingleAsset', () {
    test('should upload the motion part hidden and keep the still image visible', () async {
      final asset = LocalAssetStub.image1;
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/still.heic');
      final videoFile = File('/path/to/motion.mov');

      when(() => mockEntity.isLivePhoto).thenReturn(true);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockStorageRepository.getMotionFileForAsset(asset)).thenAnswer((_) async => videoFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');

      final captured = captureFields();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(captured, hasLength(2));
      expect(captured[0]['visibility'], equals('hidden'));
      expect(captured[0].containsKey('livePhotoVideoId'), isFalse);
      expect(captured[1].containsKey('visibility'), isFalse);
      expect(captured[1]['livePhotoVideoId'], equals('remote-1'));
    });

    test('should not set visibility for a regular photo', () async {
      final asset = LocalAssetStub.image1;
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/photo.jpg');

      when(() => mockEntity.isLivePhoto).thenReturn(false);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');

      final captured = captureFields();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(captured, hasLength(1));
      expect(captured[0].containsKey('visibility'), isFalse);
    });

    group('on the resumable path', () {
      late Directory tempDir;
      late List<String> assetDataHeaders;
      late ForegroundUploadService rufhSut;

      setUp(() async {
        tempDir = await Directory.systemTemp.createTemp('foreground_rufh_test');
        await db.delete(db.rufhUploadEntity).go();
        await Store.put(
          StoreKey.uploadCapability,
          jsonEncode(const UploadCapability(mode: UploadCapabilityMode.rufh).toJson()),
        );
        assetDataHeaders = [];
        var uploads = 0;
        final server = MockClient((request) async {
          if (request.method == 'POST') {
            assetDataHeaders.add(request.headers['x-immich-asset-data']!);
            uploads++;
            return http.Response(
              '',
              201,
              headers: {'location': 'http://demo.immich.app/api/upload/uuid-$uploads', 'upload-offset': '0'},
            );
          }
          if (request.method == 'PATCH') {
            return http.Response(jsonEncode({'id': request.url.pathSegments.last}), 200);
          }
          return http.Response('', 404);
        });
        rufhSut = ForegroundUploadService(
          mockUploadRepository,
          mockStorageRepository,
          mockBackupRepository,
          mockConnectivityApi,
          mockAssetMediaRepository,
          mockAssetService,
          db.rufhUploadRepository,
          rufhWorker: RufhUploadWorker(
            uploads: db.rufhUploadRepository,
            client: RufhClient(httpClient: server),
          ),
        );
      });

      tearDown(() async {
        await Store.delete(StoreKey.uploadCapability);
        await tempDir.delete(recursive: true);
      });

      Future<File> writeFile(String name) async {
        final file = File('${tempDir.path}/$name');
        await file.writeAsBytes(List<int>.generate(64, (i) => name.length + i));
        return file;
      }

      test('creates the motion video hidden and the still without visibility', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final stillFile = await writeFile('still.heic');
        final videoFile = await writeFile('motion.mov');

        when(() => mockEntity.isLivePhoto).thenReturn(true);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
        when(() => mockStorageRepository.getMotionFileForAsset(asset)).thenAnswer((_) async => videoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');

        await rufhSut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        // Video first, created hidden as the legacy upload does (issue #153);
        // the still links it and stays on the timeline.
        expect(assetDataHeaders, hasLength(2));
        expect(assetDataHeaders[0], contains('visibility="hidden"'));
        expect(assetDataHeaders[1], isNot(contains('visibility')));
        expect(assetDataHeaders[1], contains('live-photo-video-id="uuid-1"'));
        verifyZeroInteractions(mockUploadRepository);
      });

      // #180: the motion export can be deleted before the worker reads it, as
      // the still's can (#179). The motion upload re-exports it through the
      // storage repository and carries on.
      test('re-exports a missing motion video and uploads the pair', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final stillFile = await writeFile('still.heic');
        final videoFile = await writeFile('motion.mov');
        final missingVideo = File('${tempDir.path}/cleaned/motion.mov');

        when(() => mockEntity.isLivePhoto).thenReturn(true);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
        // First resolution hands out a path that is already gone; the second
        // (the re-export) returns the real file.
        final motionResults = [missingVideo, videoFile];
        when(
          () => mockStorageRepository.getMotionFileForAsset(asset),
        ).thenAnswer((_) async => motionResults.removeAt(0));
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');
        final errors = <String>[];

        await rufhSut.uploadSingleAsset(
          asset,
          null,
          callbacks: UploadCallbacks(onError: (_, message) => errors.add(message)),
        );

        expect(errors, isEmpty);
        verify(() => mockStorageRepository.getMotionFileForAsset(asset)).called(2);
        expect(assetDataHeaders, hasLength(2));
        expect(assetDataHeaders[1], contains('live-photo-video-id="uuid-1"'));
      });

      test('sends no visibility for a regular photo', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('photo.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');

        await rufhSut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(assetDataHeaders, hasLength(1));
        expect(assetDataHeaders[0], isNot(contains('visibility')));
      });

      // #69: the app sends the iOS mobile-app sidecar on the resumable start as
      // well, so a still keeps its metadata when it goes the resumable way.
      Future<LocalAsset> mockPhotoFile() async {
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
        );
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('photo.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');
        return asset;
      }

      test('carries the same metadata items as the legacy multipart', () async {
        debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
        addTearDown(() => debugDefaultTargetPlatformOverride = null);
        final asset = await mockPhotoFile();

        // Legacy multipart first: its `metadata` field is the reference.
        await Store.delete(StoreKey.uploadCapability);
        final captured = captureFields();
        await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());
        final legacyItems = jsonDecode(captured.single['metadata']!) as List;

        // Then the resumable start, whose metadata member must decode to the
        // same array.
        await Store.put(
          StoreKey.uploadCapability,
          jsonEncode(const UploadCapability(mode: UploadCapabilityMode.rufh).toJson()),
        );
        await rufhSut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(assetDataHeaders, hasLength(1));
        final member = RegExp(r'metadata="((?:[^"\\]|\\.)*)"').firstMatch(assetDataHeaders.single);
        expect(member, isNotNull, reason: assetDataHeaders.single);
        final unescaped = member!.group(1)!.replaceAll(r'\"', '"').replaceAll(r'\\', r'\');
        expect(jsonDecode(unescaped), legacyItems);
        expect(legacyItems, [
          {
            'key': 'mobile-app',
            'value': {
              'iCloudId': 'cloud-1',
              'createdAt': '2025-01-02T03:04:05.000Z',
              'adjustmentTime': '2025-01-04T05:06:07.000Z',
            },
          },
        ]);
      });

      test('sends no metadata member on Android', () async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        addTearDown(() => debugDefaultTargetPlatformOverride = null);
        final asset = await mockPhotoFile();

        await rufhSut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(assetDataHeaders, hasLength(1));
        expect(assetDataHeaders.single, isNot(contains('metadata')));
      });

      // #67: a real fallback is marked so the server can tell it from the
      // stock path; the stock path itself is not marked.
      ForegroundUploadService serviceRefusingRufh(Directory tempDir) => ForegroundUploadService(
        mockUploadRepository,
        mockStorageRepository,
        mockBackupRepository,
        mockConnectivityApi,
        mockAssetMediaRepository,
        mockAssetService,
        db.rufhUploadRepository,
        rufhWorker: RufhUploadWorker(
          uploads: db.rufhUploadRepository,
          client: RufhClient(httpClient: MockClient((_) async => http.Response('', 404))),
        ),
      );

      List<String?> captureFallbackReasons() {
        final captured = <String?>[];
        when(
          () => mockUploadRepository.uploadFile(
            file: any(named: 'file'),
            originalFileName: any(named: 'originalFileName'),
            fields: any(named: 'fields'),
            cancelToken: any(named: 'cancelToken'),
            onProgress: any(named: 'onProgress'),
            logContext: any(named: 'logContext'),
            fallbackReason: any(named: 'fallbackReason'),
          ),
        ).thenAnswer((invocation) async {
          captured.add(invocation.namedArguments[#fallbackReason] as String?);
          return UploadResult.success(remoteAssetId: 'remote-${captured.length}');
        });
        return captured;
      }

      test('a refused resumable start marks the still photo retry', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('photo.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');
        final fallbacks = captureFallbackReasons();

        await serviceRefusingRufh(tempDir).uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(fallbacks, ['not-supported']);
      });

      test('a refused resumable start marks both halves of a live photo', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final stillFile = await writeFile('still.heic');
        final videoFile = await writeFile('motion.mov');

        when(() => mockEntity.isLivePhoto).thenReturn(true);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
        when(() => mockStorageRepository.getMotionFileForAsset(asset)).thenAnswer((_) async => videoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');
        final fallbacks = captureFallbackReasons();

        await serviceRefusingRufh(tempDir).uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(fallbacks, ['not-supported', 'not-supported']);
      });

      test('a refused resumable start marks the share intent retry', () async {
        final file = await writeFile('shared.jpg');
        when(() => mockStorageRepository.clearCache()).thenAnswer((_) async {});
        final fallbacks = captureFallbackReasons();

        await serviceRefusingRufh(tempDir).uploadShareIntent([file]);

        expect(fallbacks, ['not-supported']);
      });

      // #180: pins the share-intent limit. A share has no asset id to re-export
      // from, so there is no re-acquire: a file that is gone when the worker
      // reads it fails the item through onError and never throws.
      test('a share-intent file that is missing fails through onError and sends no upload', () async {
        final missing = File('${tempDir.path}/cleaned/shared.jpg');
        when(() => mockStorageRepository.clearCache()).thenAnswer((_) async {});
        final errors = <String>[];
        final successes = <String>[];

        await rufhSut.uploadShareIntent(
          [missing],
          onSuccess: (_, remoteId) => successes.add(remoteId),
          onError: (_, message) => errors.add(message),
        );

        expect(errors, hasLength(1));
        expect(successes, isEmpty);
        expect(assetDataHeaders, isEmpty); // no asset POST went out
        verifyZeroInteractions(mockUploadRepository); // and no legacy fallback
      });

      // #180: pins the share-intent limit. Nothing re-acquires a share, so the
      // recovery is to share it again: the same path gives the same key, the
      // second run takes the stored reservation (HEAD, resume) and does not
      // create a new upload.
      test('sharing the same path twice resumes the stored reservation', () async {
        final file = await writeFile('shared.jpg');
        when(() => mockStorageRepository.clearCache()).thenAnswer((_) async {});
        final key = p.hash(file.path).toString();
        final methods = <String>[];
        final headPaths = <String>[];
        var failPatch = true;
        final server = MockClient((request) async {
          methods.add(request.method);
          switch (request.method) {
            case 'POST':
              return http.Response(
                '',
                201,
                headers: {'location': 'http://demo.immich.app/api/upload/uuid-1', 'upload-offset': '0'},
              );
            case 'HEAD':
              headPaths.add(request.url.path);
              return http.Response(
                '',
                204,
                headers: {'upload-offset': '0', 'upload-length': '64', 'upload-complete': '?0'},
              );
            case 'PATCH':
              if (failPatch) {
                return http.Response('', 500);
              }
              return http.Response(jsonEncode({'id': 'asset-1'}), 200);
          }
          return http.Response('', 404);
        });
        final service = ForegroundUploadService(
          mockUploadRepository,
          mockStorageRepository,
          mockBackupRepository,
          mockConnectivityApi,
          mockAssetMediaRepository,
          mockAssetService,
          db.rufhUploadRepository,
          rufhWorker: RufhUploadWorker(
            uploads: db.rufhUploadRepository,
            client: RufhClient(httpClient: server),
          ),
        );

        // First share: the piece fails, so the reservation is left behind
        // under the key of the path.
        await service.uploadShareIntent([file], onError: (_, _) {});
        final stored = await db.rufhUploadRepository.getByLocalAssetId(key);
        expect(stored, isNotNull);
        expect(methods.where((m) => m == 'POST'), hasLength(1));

        // Second share of the same path.
        methods.clear();
        headPaths.clear();
        failPatch = false;
        final successes = <String>[];
        await service.uploadShareIntent([file], onSuccess: (_, remoteId) => successes.add(remoteId));

        expect(successes, ['asset-1']);
        expect(headPaths, ['/upload/uuid-1']); // the stored upload is asked about
        expect(methods, isNot(contains('POST'))); // no new reservation
        expect(await db.rufhUploadRepository.getByLocalAssetId(key), isNull); // released on success
      });

      // #121: the server is at its unfinished-upload cap. It supports RUFH, so
      // the item waits for the next run: no legacy upload and no error.
      test('a 429 too-many-unfinished-uploads waits without a legacy upload or an error', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('capped.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'capped.jpg');
        final fallbacks = captureFallbackReasons();

        final capped = ForegroundUploadService(
          mockUploadRepository,
          mockStorageRepository,
          mockBackupRepository,
          mockConnectivityApi,
          mockAssetMediaRepository,
          mockAssetService,
          db.rufhUploadRepository,
          rufhWorker: RufhUploadWorker(
            uploads: db.rufhUploadRepository,
            client: RufhClient(
              httpClient: MockClient((request) async {
                if (request.method == 'POST' && request.url.path.endsWith('/upload')) {
                  return http.Response(
                    jsonEncode({'type': 'https://immich.app/problems#too-many-unfinished-uploads'}),
                    429,
                    headers: {'content-type': 'application/problem+json'},
                  );
                }
                return http.Response('', 404);
              }),
            ),
          ),
        );

        final errors = <String>[];
        await capped.uploadSingleAsset(
          asset,
          null,
          callbacks: UploadCallbacks(onError: (_, message) => errors.add(message)),
        );

        expect(fallbacks, isEmpty);
        expect(errors, isEmpty);
      });

      // #137: an item left for the next run is not an upload error, so the
      // background retry counter and the UI must not see one.
      test('a deferred item is not reported as an upload error', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('deferred.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'deferred.jpg');
        await db.rufhUploadRepository.upsert(
          RufhUploadEntityCompanion.insert(
            localAssetId: asset.id,
            server: 'http://demo.immich.app',
            uploadUrl: 'uuid-stale',
            uploadLength: 1,
            checksum: 'stale-checksum',
            sourceModifiedAt: DateTime.now(),
            createdAt: DateTime.now(),
          ),
        );
        final errors = <String>[];
        final deferredSut = ForegroundUploadService(
          mockUploadRepository,
          mockStorageRepository,
          mockBackupRepository,
          mockConnectivityApi,
          mockAssetMediaRepository,
          mockAssetService,
          db.rufhUploadRepository,
          rufhWorker: RufhUploadWorker(
            uploads: db.rufhUploadRepository,
            client: RufhClient(httpClient: MockClient((_) async => http.Response('', 503))),
          ),
        );

        await deferredSut.uploadSingleAsset(
          asset,
          null,
          callbacks: UploadCallbacks(onError: (_, message) => errors.add(message)),
        );

        expect(errors, isEmpty);
        expect(await db.rufhUploadRepository.getByLocalAssetId(asset.id), isNotNull);
      });

      // #164: an unlinked still would be visible on the timeline beside a
      // hidden video, so a deferred motion video defers the whole pair.
      test('a deferred motion video defers the whole pair without uploading the still', () async {
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final stillFile = await writeFile('still.heic');
        final videoFile = await writeFile('motion.mov');

        when(() => mockEntity.isLivePhoto).thenReturn(true);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
        when(() => mockStorageRepository.getMotionFileForAsset(asset)).thenAnswer((_) async => videoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');
        final errors = <String>[];
        final stallingSut = ForegroundUploadService(
          mockUploadRepository,
          mockStorageRepository,
          mockBackupRepository,
          mockConnectivityApi,
          mockAssetMediaRepository,
          mockAssetService,
          db.rufhUploadRepository,
          rufhWorker: RufhUploadWorker(
            uploads: db.rufhUploadRepository,
            client: RufhClient(httpClient: _StallHttpClient(), appendStallTimeout: const Duration(milliseconds: 30)),
          ),
        );

        await stallingSut.uploadSingleAsset(
          asset,
          null,
          callbacks: UploadCallbacks(onError: (_, message) => errors.add(message)),
        );

        expect(errors, isEmpty);
        verifyNever(
          () => mockUploadRepository.uploadFile(
            file: any(named: 'file'),
            originalFileName: any(named: 'originalFileName'),
            fields: any(named: 'fields'),
            cancelToken: any(named: 'cancelToken'),
            onProgress: any(named: 'onProgress'),
            logContext: any(named: 'logContext'),
            fallbackReason: any(named: 'fallbackReason'),
          ),
        );
        final videoRow = await db.rufhUploadRepository.getByLocalAssetId('${asset.id}:livePhotoVideo');
        expect(videoRow, isNotNull);
      });

      test('a stock upload carries no fallback marker', () async {
        await Store.put(
          StoreKey.uploadCapability,
          jsonEncode(const UploadCapability(mode: UploadCapabilityMode.legacy).toJson()),
        );
        final asset = LocalAssetStub.image1;
        final mockEntity = MockAssetEntity();
        final photoFile = await writeFile('stock.jpg');

        when(() => mockEntity.isLivePhoto).thenReturn(false);
        when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
        when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
        when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => photoFile);
        when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');
        final fallbacks = captureFallbackReasons();

        await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

        expect(fallbacks, [null]);
      });
    });

    test('corrects the extension when iOS returns a rendered file for a .dng asset', () async {
      final asset = LocalAssetStub.image1;
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/IMG_6499.jpg');

      when(() => mockEntity.isLivePhoto).thenReturn(false);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'IMG_6499.dng');

      final names = captureOriginalFileNames();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(names, equals(['IMG_6499.jpg']));
    });

    test('keeps the .dng extension for a genuine RAW original', () async {
      final asset = LocalAssetStub.image1;
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/IMG_5210.dng');

      when(() => mockEntity.isLivePhoto).thenReturn(false);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'IMG_5210.dng');

      final names = captureOriginalFileNames();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(names, equals(['IMG_5210.dng']));
    });

    test('borrows the extension from the asset name for an extensionless name (DJI/Fusion)', () async {
      final asset = LocalAssetStub.image1;
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/DJI_0001');

      when(() => mockEntity.isLivePhoto).thenReturn(false);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'DJI_0001');

      final names = captureOriginalFileNames();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(names, equals(['DJI_0001.jpg']));
    });

    test('stacks a plain photo after its upload', () async {
      final asset = LocalAssetStub.image1.copyWith(checksum: 'sha');
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/photo.jpg');

      when(() => mockEntity.isLivePhoto).thenReturn(false);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'photo.jpg');
      captureFields();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      verify(() => mockAssetService.getLocalAsset(asset.id)).called(1);
      verify(() => mockAssetService.stackEditedUpload(asset.localId!, 'remote-1', 'sha')).called(1);
      verifyNoMoreInteractions(mockAssetService);
    });

    test('stacks the still of a live photo, not its video', () async {
      final asset = LocalAssetStub.image1.copyWith(checksum: 'sha');
      final mockEntity = MockAssetEntity();
      final stillFile = File('/path/to/still.heic');
      final videoFile = File('/path/to/motion.mov');

      when(() => mockEntity.isLivePhoto).thenReturn(true);
      when(() => mockStorageRepository.getAssetEntityForAsset(asset)).thenAnswer((_) async => mockEntity);
      when(() => mockStorageRepository.isAssetAvailableLocally(asset.id)).thenAnswer((_) async => true);
      when(() => mockStorageRepository.getFileForAsset(asset.id)).thenAnswer((_) async => stillFile);
      when(() => mockStorageRepository.getMotionFileForAsset(asset)).thenAnswer((_) async => videoFile);
      when(() => mockAssetMediaRepository.getOriginalFilename(asset.id)).thenAnswer((_) async => 'live.heic');
      captureFields();

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      verify(() => mockAssetService.getLocalAsset(asset.id)).called(1);
      verify(() => mockAssetService.stackEditedUpload(asset.localId!, 'remote-2', 'sha')).called(1);
      verifyNoMoreInteractions(mockAssetService);
    });

    test('does not upload a photo the server already has', () async {
      final asset = LocalAssetStub.image1.copyWith(checksum: 'sha');
      final succeeded = <String>[];
      when(() => mockAssetService.getLocalAsset(asset.id)).thenAnswer((_) async => asset.copyWith(remoteId: 'remote'));

      await sut.uploadSingleAsset(
        asset,
        null,
        callbacks: UploadCallbacks(onSuccess: (_, remoteId) => succeeded.add(remoteId)),
      );

      expect(succeeded, equals(['remote']));
      verify(() => mockAssetService.stackEditedUpload(asset.localId!, 'remote', 'sha')).called(1);
      verifyZeroInteractions(mockStorageRepository);
      verifyZeroInteractions(mockUploadRepository);
    });

    // RUFH-FIX #71: the server completed the upload but the answer was lost; once a sync gives the asset its remote
    // id, the stale resumable reservation must go, or it keeps the asset in the resume-first group forever
    test('removes a stale resumable reservation of a photo the server already has', () async {
      final asset = LocalAssetStub.image1.copyWith(checksum: 'sha');
      await db.delete(db.rufhUploadEntity).go();
      final keys = [asset.id, '${asset.id}:livePhotoVideo', LocalAssetStub.image2.id];
      for (final key in keys) {
        await db.rufhUploadRepository.upsert(
          RufhUploadEntityCompanion.insert(
            localAssetId: key,
            server: 'http://demo.immich.app',
            uploadUrl: 'http://demo.immich.app/api/upload/$key',
            uploadLength: 100,
            checksum: 'AAAA',
            sourceModifiedAt: DateTime(2025),
            createdAt: DateTime(2025),
          ),
        );
      }
      when(() => mockAssetService.getLocalAsset(asset.id)).thenAnswer((_) async => asset.copyWith(remoteId: 'remote'));

      await sut.uploadSingleAsset(asset, null, callbacks: const UploadCallbacks());

      expect(await db.rufhUploadRepository.getByLocalAssetId(asset.id), isNull);
      expect(await db.rufhUploadRepository.getByLocalAssetId('${asset.id}:livePhotoVideo'), isNull);
      // the reservation of another asset stays
      expect(await db.rufhUploadRepository.getByLocalAssetId(LocalAssetStub.image2.id), isNotNull);
      verifyZeroInteractions(mockUploadRepository);
    });
  });

  group('uploadCandidates queue rules (A9)', () {
    // RUFH-FIX #156: a reservation whose asset reached the server another way is stale; the asset is no longer a
    // candidate, so uploadSingleAsset never runs for it. A backup run removes such rows before it starts.
    test('removes reservations of assets the server already has when a run starts', () async {
      await db.delete(db.rufhUploadEntity).go();
      when(() => mockBackupRepository.getCandidates(any())).thenAnswer((_) async => []);
      final backedUp = LocalAssetStub.image1.copyWith(checksum: 'AAAA', remoteId: 'r1');
      final edited = LocalAssetStub.image2.copyWith(checksum: 'BBBB', remoteId: 'r2');
      const pendingId = 'pending-asset';
      const failingId = 'failing-asset';
      const shareKey = 'share-intent-path-hash';
      final keys = [backedUp.id, '${backedUp.id}:livePhotoVideo', edited.id, pendingId, failingId, shareKey];
      for (final key in keys) {
        await db.rufhUploadRepository.upsert(
          RufhUploadEntityCompanion.insert(
            localAssetId: key,
            server: 'http://demo.immich.app',
            uploadUrl: 'http://demo.immich.app/api/upload/$key',
            uploadLength: 100,
            checksum: 'AAAA',
            sourceModifiedAt: DateTime(2025),
            createdAt: DateTime(2025),
          ),
        );
      }
      when(() => mockAssetService.getLocalAsset(backedUp.id)).thenAnswer((_) async => backedUp);
      // the server has a copy, but of other content than the reservation (row 'AAAA', local 'BBBB')
      when(() => mockAssetService.getLocalAsset(edited.id)).thenAnswer((_) async => edited);
      when(() => mockAssetService.getLocalAsset(pendingId)).thenAnswer((_) async => LocalAssetStub.image2);
      when(() => mockAssetService.getLocalAsset(failingId)).thenThrow(Exception('read failed'));
      when(() => mockAssetService.getLocalAsset(shareKey)).thenAnswer((_) async => null);

      await sut.uploadCandidates('user-id', Completer<void>());

      expect(await db.rufhUploadRepository.getByLocalAssetId(backedUp.id), isNull);
      expect(await db.rufhUploadRepository.getByLocalAssetId('${backedUp.id}:livePhotoVideo'), isNull);
      for (final kept in [edited.id, pendingId, failingId, shareKey]) {
        expect(await db.rufhUploadRepository.getByLocalAssetId(kept), isNotNull, reason: kept);
      }
      verify(() => mockAssetService.getLocalAsset(shareKey)).called(1);
    });

    test('processes in-flight (resumable) candidates before fresh ones', () async {
      when(() => mockConnectivityApi.getCapabilities()).thenAnswer((_) async => [NetworkCapability.unmetered]);
      when(
        () => mockBackupRepository.getCandidates(any()),
      ).thenAnswer((_) async => [LocalAssetStub.image1, LocalAssetStub.image2]);

      // image2 holds an in-flight reservation, so it must go first.
      await db.rufhUploadRepository.upsert(
        RufhUploadEntityCompanion.insert(
          localAssetId: LocalAssetStub.image2.id,
          server: 'http://demo.immich.app',
          uploadUrl: 'http://demo.immich.app/api/upload/uuid-1',
          uploadLength: 100,
          checksum: 'AAAA',
          sourceModifiedAt: DateTime(2025),
          createdAt: DateTime(2025),
        ),
      );

      // The sequential path processes one asset at a time, in list order; the
      // asset-not-found error short-circuits each candidate after the first
      // entity lookup, so the lookup order is the queue order.
      when(() => mockStorageRepository.clearCache()).thenAnswer((_) async {});
      final processed = <String>[];
      when(() => mockStorageRepository.getAssetEntityForAsset(any())).thenAnswer((invocation) {
        processed.add((invocation.positionalArguments.first as LocalAsset).id);
        return Future.value(null);
      });

      await sut.uploadCandidates('user-id', Completer<void>(), useSequentialUpload: true);

      expect(processed, [LocalAssetStub.image2.id, LocalAssetStub.image1.id]);
    });

    test('cancel targets the current run only, a new run is left alone (#129)', () async {
      when(() => mockConnectivityApi.getCapabilities()).thenAnswer((_) async => [NetworkCapability.unmetered]);
      when(() => mockStorageRepository.clearCache()).thenAnswer((_) async {});
      when(
        () => mockBackupRepository.getCandidates(any()),
      ).thenAnswer((_) async => [LocalAssetStub.image1, LocalAssetStub.image2]);

      final blocking = _BlockingForegroundUploadService(
        mockUploadRepository,
        mockStorageRepository,
        mockBackupRepository,
        mockConnectivityApi,
        mockAssetMediaRepository,
        mockAssetService,
        db.rufhUploadRepository,
      );

      Future<void> waitFor(bool Function() condition) async {
        for (var i = 0; i < 400 && !condition(); i++) {
          await Future<void>.delayed(const Duration(milliseconds: 5));
        }
        expect(condition(), isTrue, reason: 'condition not reached');
      }

      final tokenA = Completer<void>();
      final runA = blocking.uploadCandidates('user-id', tokenA);
      await waitFor(() => blocking.started.isNotEmpty);

      final tokenB = Completer<void>();
      final runB = blocking.uploadCandidates('user-id', tokenB);
      await waitFor(() => blocking.started.length > 2);

      blocking.cancel();

      // The run the user cancelled is B; A keeps its own token untouched, which is
      // what stops a cancelled run from aborting its successor.
      expect(tokenB.isCompleted, isTrue);
      expect(tokenA.isCompleted, isFalse);

      for (final gate in blocking.gates) {
        if (!gate.isCompleted) {
          gate.complete();
        }
      }
      await Future.wait([runA, runB]);
    });
  });
}

class _BlockingForegroundUploadService extends ForegroundUploadService {
  // The super's parameters are library-private, so positional super parameters do not apply here.
  // ignore: use_super_parameters
  _BlockingForegroundUploadService(
    UploadRepository uploadRepository,
    StorageRepository storageRepository,
    BackupRepository backupRepository,
    ConnectivityApi connectivityApi,
    AssetMediaRepository assetMediaRepository,
    AssetService assetService,
    RufhUploadRepository rufhUploadRepository,
  ) : super(
        uploadRepository,
        storageRepository,
        backupRepository,
        connectivityApi,
        assetMediaRepository,
        assetService,
        rufhUploadRepository,
      );

  final started = <String>[];
  final gates = <Completer<void>>[];

  @override
  Future<void> uploadSingleAsset(
    LocalAsset asset,
    Completer<void>? cancelToken, {
    required UploadCallbacks callbacks,
  }) async {
    final gate = Completer<void>();
    gates.add(gate);
    started.add(asset.id);
    await gate.future;
  }
}

/// Answers the create, then lets the PATCH hang with no body progress so the
/// worker's stall watchdog fires.
class _StallHttpClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    if (request.method == 'POST') {
      return Future.value(
        http.StreamedResponse(
          const Stream<List<int>>.empty(),
          201,
          headers: {hLocation: 'http://demo.immich.app/api/upload/stall-1', hUploadOffset: '0'},
          request: request,
        ),
      );
    }
    final trigger = (request as http.Abortable).abortTrigger;
    if (trigger == null) {
      return Completer<http.StreamedResponse>().future;
    }
    return trigger.then<http.StreamedResponse>((_) => throw http.RequestAbortedException());
  }
}
