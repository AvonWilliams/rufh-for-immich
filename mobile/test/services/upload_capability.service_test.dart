import 'dart:async';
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
    db = Drift(drift.DatabaseConnection(NativeDatabase.memory(), closeStreamsSynchronously: true));
    await StoreService.init(storeRepository: StoreRepository(db), listenUpdates: false);
    await Store.put(StoreKey.serverEndpoint, _endpoint);
  });

  tearDownAll(() async {
    await Store.clear();
    await db.close();
  });

  setUp(() => UploadCapabilityService.resetRevalidationMarker());

  tearDown(() async {
    await Store.clear();
    await Store.put(StoreKey.serverEndpoint, _endpoint);
  });

  UploadCapabilityService serviceWith(MockClient client) => UploadCapabilityService(client: client);

  MockClient clientReturning(int statusCode, {Map<String, String> headers = const {}}) {
    return MockClient((request) async {
      expect(request.method, 'OPTIONS');
      expect(request.url.toString(), '$_endpoint/upload');
      return http.Response('', statusCode, headers: headers);
    });
  }

  group('detect', () {
    test('204 with upload-limit header is rufh with parsed max-append-size', () async {
      final sut = serviceWith(
        clientReturning(204, headers: {'upload-limit': 'min-size=1, max-age=3600, max-append-size=1048576'}),
      );

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.maxAppendSize, 1048576);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
    });

    test('204 with resume-recover=?1 is rufh with resumeRecover true', () async {
      final sut = serviceWith(
        clientReturning(
          204,
          headers: {'upload-limit': 'min-size=1, max-age=3600, max-append-size=1048576, resume-recover=?1'},
        ),
      );

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.resumeRecover, isTrue);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('resumeRecover is false when the token is absent or malformed', () async {
      for (final limit in [
        'min-size=1, max-age=3600, max-append-size=1048576', // absent
        'min-size=1, max-age=3600', // old-style limits string
        'min-size=1, max-age=3600, resume-recover=1', // malformed value
        'min-size=1, max-age=3600, resume-recover=?2', // malformed value
        'min-size=1, max-age=3600, resume-recover=', // empty value
      ]) {
        final sut = serviceWith(clientReturning(204, headers: {'upload-limit': limit}));

        final capability = await sut.detect();

        expect(capability.mode, UploadCapabilityMode.rufh, reason: limit);
        expect(capability.resumeRecover, isFalse, reason: limit);
        expect(sut.cached()?.resumeRecover, isFalse, reason: limit);
      }
    });

    test('404 is legacy', () async {
      final sut = serviceWith(clientReturning(404));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(capability.maxAppendSize, isNull);
      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
    });

    test('405 is legacy', () async {
      final sut = serviceWith(clientReturning(405));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
    });

    test('204 without upload-limit header is inconclusive, so nothing is stored', () async {
      final sut = serviceWith(clientReturning(204));

      final capability = await sut.detect();

      // Nothing said RUFH is absent, so the probe stores nothing.
      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(sut.cached(), isNull);
    });

    test('a 401 is inconclusive, so the cached decision is kept', () async {
      await Store.put(StoreKey.uploadCapability, jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576}));
      final sut = serviceWith(clientReturning(401));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
    });

    test('a redirect is inconclusive, so the cached decision is kept', () async {
      await Store.put(StoreKey.uploadCapability, jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576}));
      final sut = serviceWith(clientReturning(302, headers: {'location': 'http://elsewhere.example/upload'}));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
    });

    test('an inconclusive 4xx with no cache stores nothing so the next startup retries', () async {
      final sut = serviceWith(clientReturning(401));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(sut.cached(), isNull);
    });

    test('upload-limit header without max-append-size is rufh with null size', () async {
      final sut = serviceWith(clientReturning(204, headers: {'upload-limit': 'min-size=1, max-age=3600'}));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.maxAppendSize, isNull);
    });

    test('network error is legacy', () async {
      final sut = UploadCapabilityService(client: MockClient((_) async => throw const SocketException('down')));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
    });
  });

  group('cached', () {
    test('returns null when nothing is stored', () {
      final sut = UploadCapabilityService(client: MockClient((_) async => http.Response('', 404)));

      expect(sut.cached(), isNull);
    });

    test('returns null when the stored value is unparseable', () async {
      await Store.put(StoreKey.uploadCapability, 'not-json');
      final sut = UploadCapabilityService(client: MockClient((_) async => http.Response('', 404)));

      expect(sut.cached(), isNull);
    });

    test('round-trips resumeRecover through the persisted capability', () {
      const capability = UploadCapability(mode: UploadCapabilityMode.rufh, maxAppendSize: 1024, resumeRecover: true);

      final decoded = UploadCapability.fromJson(jsonDecode(jsonEncode(capability.toJson())) as Map<String, dynamic>);

      expect(decoded.mode, UploadCapabilityMode.rufh);
      expect(decoded.maxAppendSize, 1024);
      expect(decoded.resumeRecover, isTrue);
    });

    test('a stored capability written before resumeRecover existed means false', () async {
      await Store.put(StoreKey.uploadCapability, jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576}));
      final sut = UploadCapabilityService(client: MockClient((_) async => http.Response('', 404)));

      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
      expect(sut.cached()?.resumeRecover, isFalse);
    });
  });

  group('markLegacy', () {
    test('stores the legacy capability', () async {
      final sut = UploadCapabilityService(client: MockClient((_) async => http.Response('', 404)));

      await sut.markLegacy();

      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
      final raw = Store.tryGet(StoreKey.uploadCapability);
      expect(jsonDecode(raw!)['mode'], 'legacy');
    });
  });

  group('revalidation', () {
    Future<void> seedCapability({required bool resumeRecover}) => Store.put(
      StoreKey.uploadCapability,
      jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576, 'resumeRecover': resumeRecover}),
    );

    test('a cached resumeRecover=false is upgraded when a later probe advertises the token', () async {
      await seedCapability(resumeRecover: false);
      final sut = serviceWith(
        clientReturning(204, headers: {'upload-limit': 'max-append-size=1048576, resume-recover=?1'}),
      );

      final capability = await sut.detect();

      expect(capability.resumeRecover, isTrue);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a failed probe preserves a cached resumeRecover=true', () async {
      await seedCapability(resumeRecover: true);
      final sut = UploadCapabilityService(client: MockClient((_) async => throw const SocketException('down')));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.resumeRecover, isTrue);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a 5xx probe preserves the previous decision instead of downgrading to legacy', () async {
      await seedCapability(resumeRecover: true);
      final sut = serviceWith(clientReturning(503));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.resumeRecover, isTrue);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a timeout preserves the previous decision instead of downgrading to legacy', () async {
      await seedCapability(resumeRecover: true);
      final sut = UploadCapabilityService(client: MockClient((_) async => throw TimeoutException('slow')));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.resumeRecover, isTrue);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a failed probe with no cache stores nothing so the next startup retries', () async {
      final sut = UploadCapabilityService(client: MockClient((_) async => throw const SocketException('down')));

      final capability = await sut.detect();

      expect(capability.mode, UploadCapabilityMode.legacy);
      expect(sut.cached(), isNull);
    });
  });

  group('endpoint change', () {
    Future<void> seedCapability() => Store.put(
      StoreKey.uploadCapability,
      jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576, 'resumeRecover': true}),
    );

    test('an unchanged endpoint keeps the cached capability and sends no probe', () async {
      await seedCapability();
      var requests = 0;
      final sut = UploadCapabilityService(
        client: MockClient((_) async {
          requests++;
          return http.Response('', 404);
        }),
      );

      await sut.revalidateAfterEndpointChange(_endpoint);

      expect(requests, 0);
      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a changed endpoint stores the new server decision', () async {
      await seedCapability();
      final sut = serviceWith(clientReturning(404));

      await sut.revalidateAfterEndpointChange('http://lan.immich.app/api');

      expect(sut.cached()?.mode, UploadCapabilityMode.legacy);
    });

    test('a changed endpoint stores a RUFH decision parsed from the new server', () async {
      await seedCapability();
      final sut = serviceWith(clientReturning(204, headers: {'upload-limit': 'max-append-size=2048'}));

      await sut.revalidateAfterEndpointChange('http://lan.immich.app/api');

      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 2048);
    });

    test('a failed probe after a change keeps the previous decision', () async {
      await seedCapability();
      final sut = UploadCapabilityService(client: MockClient((_) async => throw const SocketException('down')));

      await sut.revalidateAfterEndpointChange('http://lan.immich.app/api');

      expect(sut.cached()?.mode, UploadCapabilityMode.rufh);
      expect(sut.cached()?.maxAppendSize, 1048576);
      expect(sut.cached()?.resumeRecover, isTrue);
    });

    test('a login probe after a revalidation does not probe the server again', () async {
      var requests = 0;
      final sut = UploadCapabilityService(
        client: MockClient((request) async {
          requests++;
          return http.Response('', 204, headers: {'upload-limit': 'max-append-size=2048'});
        }),
      );

      await sut.revalidateAfterEndpointChange('http://lan.immich.app/api');
      final capability = await sut.detect(skipIfJustRevalidated: true);

      expect(requests, 1);
      expect(capability.mode, UploadCapabilityMode.rufh);
      expect(capability.maxAppendSize, 2048);
    });

    test('a login probe without a prior revalidation still probes', () async {
      var requests = 0;
      final sut = UploadCapabilityService(
        client: MockClient((request) async {
          requests++;
          return http.Response('', 204, headers: {'upload-limit': 'max-append-size=2048'});
        }),
      );

      await sut.detect(skipIfJustRevalidated: true);

      expect(requests, 1);
    });

    test('the first connection does not probe', () async {
      var requests = 0;
      final sut = UploadCapabilityService(
        client: MockClient((_) async {
          requests++;
          return http.Response('', 404);
        }),
      );

      await sut.revalidateAfterEndpointChange('');

      expect(requests, 0);
      expect(sut.cached(), isNull);
    });
  });
}
