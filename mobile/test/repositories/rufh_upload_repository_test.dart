// The resumable-upload additions to UploadRepository: the fallback marker on a legacy upload. Kept apart from
// Immich's own upload_repository_test.dart, so that a rebase never has to merge the two.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:background_downloader/background_downloader.dart';
import 'package:drift/drift.dart';
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/repositories/upload.repository.dart';
import 'package:mocktail/mocktail.dart';

class _MockHttpClient extends Mock implements http.Client {}

class _FakeBaseRequest extends Fake implements http.BaseRequest {}

// keeps the FileDownloader singleton off the disk and off the platform channels
class _NoStorage extends Fake implements PersistentStorage {
  @override
  Future<void> initialize() async {}
}

void main() {
  late _MockHttpClient client;
  late UploadRepository sut;
  late File file;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    FileDownloader(persistentStorage: _NoStorage());
    final db = Drift(DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db));
    await Store.put(StoreKey.serverEndpoint, 'http://demo.immich.app/api');
    registerFallbackValue(_FakeBaseRequest());
    file = File('${Directory.systemTemp.createTempSync().path}/photo.jpg')..writeAsStringSync('bytes');
  });

  setUp(() {
    client = _MockHttpClient();
    sut = UploadRepository();
  });

  http.StreamedResponse response(int status, String body) =>
      http.StreamedResponse(Stream.value(utf8.encode(body)), status);

  Future<UploadResult> upload() => sut.uploadFile(
    file: file,
    originalFileName: 'photo.jpg',
    fields: const {'deviceAssetId': 'a1'},
    cancelToken: null,
    logContext: 'a1',
    httpClient: client,
  );

  // The marker is opt-in per call, so a stock upload looks unchanged to an
  // older server.
  test('a fallback reason is sent as the upload fallback header', () async {
    final headers = <String, String>{};
    when(() => client.send(any())).thenAnswer((invocation) async {
      final request = invocation.positionalArguments.single as http.BaseRequest;
      headers.addAll(request.headers);
      await request.finalize().drain<void>();
      return response(201, '{"id":"remote-1"}');
    });

    final result = await sut.uploadFile(
      file: file,
      originalFileName: 'photo.jpg',
      fields: const {'deviceAssetId': 'a1'},
      cancelToken: null,
      logContext: 'a1',
      httpClient: client,
      fallbackReason: 'not-supported',
    );

    expect(result.isSuccess, isTrue);
    expect(headers['x-immich-upload-fallback'], 'not-supported');
  });

  test('a plain legacy upload sends no upload fallback header', () async {
    final headers = <String, String>{};
    when(() => client.send(any())).thenAnswer((invocation) async {
      final request = invocation.positionalArguments.single as http.BaseRequest;
      headers.addAll(request.headers);
      await request.finalize().drain<void>();
      return response(201, '{"id":"remote-1"}');
    });

    await upload();

    expect(headers.containsKey('x-immich-upload-fallback'), isFalse);
  });
}
