import 'dart:convert';
import 'dart:io';

import 'package:drift/drift.dart' as drift;
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';

const _endpoint = 'http://demo.immich.app/api';

void main() {
  late Drift db;

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    db = Drift(
      drift.DatabaseConnection(
        NativeDatabase.memory(),
        closeStreamsSynchronously: true,
      ),
    );
    await StoreService.init(
      storeRepository: StoreRepository(db),
      listenUpdates: false,
    );
    await Store.put(StoreKey.serverEndpoint, _endpoint);
  });

  tearDownAll(() async {
    await Store.clear();
    await db.close();
  });

  tearDown(() async {
    await Store.clear();
    await Store.put(StoreKey.serverEndpoint, _endpoint);
  });

  UploadCapabilityService serviceWith(MockClient client) =>
      UploadCapabilityService(client: client);

  MockClient clientReturning(int statusCode, {Map<String, String> headers = const {}}) {
    return MockClient((request) async {
      expect(request.method, 'OPTIONS');
      expect(request.url.toString(), '$_endpoint/upload');
      return http.Response('', statusCode, headers: headers);
    });
  }

  group('detect', () {
    test(
      '204 with upload-limit header is rufh with parsed max-append-size',
      () async {
        final sut = serviceWith(
          clientReturning(
            204,
            headers: {
              'upload-limit':
                  'min-size=1, max-age=3600, max-append-size=1048576',
            },
          ),
        );

        final capability = await sut.detect();

        expect(capability.mode, UploadCapabilityMode.rufh);
        expect(capability.maxAppendSize, 1048576);
        expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
        expect(sut.cached()?.maxAppendSize, 1048576);
      },
    );

    test('404 is legacy', () async {
      final sut = serviceWith(clientReturning(404));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(capability.maxAppendSize, isNull);
      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
    });

    test('204 without upload-limit header is legacy', () async {
      final sut = serviceWith(clientReturning(204));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(capability.maxAppendSize, isNull);
    });

    test(
      'upload-limit header without max-append-size is rufh with null size',
      () async {
        final sut = serviceWith(
          clientReturning(
            204,
            headers: {'upload-limit': 'min-size=1, max-age=3600'},
          ),
        );

        final capability = await sut.detect();

        expect(capability.mode, UploadCapabilityMode.rufh);
        expect(capability.maxAppendSize, isNull);
      },
    );

    test('network error is legacy', () async {
      final sut = UploadCapabilityService(
        client: MockClient((_) async => throw const SocketException('down')),
      );

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
    });
  });

  group('cached', () {
    test('returns null when nothing is stored', () {
      final sut = UploadCapabilityService(
        client: MockClient((_) async => http.Response('', 404)),
      );

      expect(sut.cached(), isNull);
    });

    test('returns null when the stored value is unparseable', () async {
      await Store.put(StoreKey.uploadCapability, 'not-json');
      final sut = UploadCapabilityService(
        client: MockClient((_) async => http.Response('', 404)),
      );

      expect(sut.cached(), isNull);
    });
  });

  group('markLegacy', () {
    test('stores the legacy capability', () async {
      final sut = UploadCapabilityService(
        client: MockClient((_) async => http.Response('', 404)),
      );

      await sut.markLegacy();

      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
      final raw = Store.tryGet(StoreKey.uploadCapability);
      expect(jsonDecode(raw!)['mode'], 'legacy');
    });
  });
}
