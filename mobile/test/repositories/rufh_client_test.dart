import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:drift/drift.dart' as drift;
import 'package:drift/native.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/repositories/rufh_client.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:mocktail/mocktail.dart';

const _endpoint = 'http://demo.immich.app/api';

const _assetData = RufhAssetData(
  deviceAssetId: 'abc123',
  deviceId: 'phone1',
  filename: 'photo.jpg',
  fileCreatedAt: '2024-01-01T00:00:00Z',
  fileModifiedAt: '2024-01-01T00:00:00Z',
);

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
  });

  MockClient clientReturning(int status, {Map<String, String> headers = const {}, String body = ''}) {
    return MockClient((request) async {
      return http.Response(body, status, headers: headers);
    });
  }

  group('create', () {
    test('sends the required headers and maps 201 to created', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 201, headers: {'location': '$_endpoint/upload/uuid-1', 'upload-offset': '0'});
      });
      final sut = RufhClient(httpClient: client);

      final result = await sut.create(
        totalBytes: 100,
        base64Sha1: 'qZk+NkcGgWq6PiVxeFDCbJzQ2J0=',
        assetData: _assetData,
      );

      expect(result.status, RufhStatus.created);
      expect(result.uploadId, 'uuid-1');
      expect(result.offset, 0);

      expect(captured.method, 'POST');
      expect(captured.url.toString(), '$_endpoint/upload');
      expect(captured.headers['upload-length'], '100');
      expect(captured.headers['upload-draft-interop-version'], '6');
      expect(captured.headers['upload-complete'], '?0');
      expect(captured.headers['repr-digest'], 'sha=:qZk+NkcGgWq6PiVxeFDCbJzQ2J0=:');
      expect(captured.headers['x-immich-asset-data'], contains('device-asset-id="abc123"'));
      // Create never keeps an upload, so it must never advertise the opt-in.
      expect(captured.headers.containsKey('x-immich-upload-resume'), isFalse);
    });

    test('maps 409 to incomplete with offset', () async {
      final client = clientReturning(409, headers: {'location': '$_endpoint/upload/uuid-2', 'upload-offset': '4096'});
      final sut = RufhClient(httpClient: client);

      final result = await sut.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.incomplete);
      expect(result.uploadId, 'uuid-2');
      expect(result.offset, 4096);
    });

    test('maps 200 to completed with the asset id', () async {
      final client = clientReturning(200, body: jsonEncode({'id': 'asset-1'}));
      final sut = RufhClient(httpClient: client);

      final result = await sut.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.completed);
      expect(result.assetId, 'asset-1');
    });

    test('maps 400 problem types', () async {
      final completed = RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
        ),
      );
      expect(
        (await completed.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData)).status,
        RufhStatus.alreadyCompleted,
      );

      final inconsistent = RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#inconsistent-upload-length'}),
        ),
      );
      expect(
        (await inconsistent.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData)).status,
        RufhStatus.inconsistentLength,
      );
    });

    test('keeps the server message of a plain 400 as detail (issue #151)', () async {
      final result = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/json'},
          body: jsonEncode({'message': 'Something went wrong'}),
        ),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.failure);
      expect(result.statusCode, 400);
      expect(result.detail, 'Something went wrong');
    });

    test('detects quota by problem type first, then by message (issue #160)', () async {
      // New servers answer a problem body whose type names quota; the message
      // may be absent or worded differently.
      final byType = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({
            'type': 'https://iana.org/assignments/http-problem-types#quota-exceeded',
            'title': 'Quota exceeded',
          }),
        ),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(byType.status, RufhStatus.quotaExceeded);

      // Old servers send only the message.
      final byMessage = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/json'},
          body: jsonEncode({'message': 'Quota has been exceeded!'}),
        ),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(byMessage.status, RufhStatus.quotaExceeded);

      // Neither signal: a different 400 stays a generic failure.
      final neither = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'title': 'Bad request'}),
        ),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(neither.status, RufhStatus.failure);
    });

    test('keeps the authoritative Upload-Offset of a 460 (recovery workstream 5)', () async {
      final result = await RufhClient(
        httpClient: clientReturning(460, headers: {'upload-offset': '4096', 'upload-complete': '?0'}),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.checksumMismatch);
      expect(result.offset, 4096);
    });

    test('leaves the 460 offset null when a proxy strips Upload-Offset', () async {
      final result = await RufhClient(
        httpClient: clientReturning(460),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.checksumMismatch);
      expect(result.offset, isNull);
    });

    test('maps 460, 503 and 405', () async {
      expect(
        (await RufhClient(
          httpClient: clientReturning(460),
        ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData)).status,
        RufhStatus.checksumMismatch,
      );

      final busy = await RufhClient(
        httpClient: clientReturning(503, headers: {'retry-after': '7'}),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(busy.status, RufhStatus.busy);
      expect(busy.retryAfterSeconds, 7);

      expect(
        (await RufhClient(
          httpClient: clientReturning(405),
        ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData)).status,
        RufhStatus.legacyFallback,
      );
    });

    test('floors an explicit Retry-After to at least one second (issue #158)', () async {
      final zero = await RufhClient(
        httpClient: clientReturning(503, headers: {'retry-after': '0'}),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(zero.status, RufhStatus.busy);
      expect(zero.retryAfterSeconds, 1);

      // A missing header is not an explicit delay: the caller keeps its default.
      final missing = await RufhClient(
        httpClient: clientReturning(503),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(missing.retryAfterSeconds, isNull);
    });

    test('maps a stock server 404 to legacyFallback', () async {
      // A server without the upload route answers 404 (issue #146).
      final result = await RufhClient(
        httpClient: clientReturning(404, body: '{"message":"Cannot POST /api/upload","statusCode":404}'),
      ).create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);
      expect(result.status, RufhStatus.legacyFallback);
      expect(result.statusCode, 404);
    });

    test('findExistingAsset returns the id of a duplicate from the bulk upload check', () async {
      late http.Request sent;
      final client = MockClient((request) async {
        if (request.method == 'GET') {
          return http.Response(jsonEncode({'id': 'asset-9', 'libraryId': null}), 200);
        }
        sent = request;
        return http.Response(
          jsonEncode({
            'results': [
              {'id': 'rufh', 'action': 'reject', 'reason': 'duplicate', 'assetId': 'asset-9', 'isTrashed': false},
            ],
          }),
          200,
        );
      });

      final id = await RufhClient(httpClient: client).findExistingAsset('AAAA');

      expect(id, 'asset-9');
      expect(sent.method, 'POST');
      expect(sent.url.path, endsWith('/assets/bulk-upload-check'));
      expect(jsonDecode(sent.body), {
        'assets': [
          {'id': 'rufh', 'checksum': 'AAAA'},
        ],
      });
    });

    test('findExistingAsset ignores a duplicate from an external library', () async {
      // The server's duplicate decision only counts uploaded assets (libraryId
      // null); the bulk check may return a library asset with the same checksum.
      final client = MockClient((request) async {
        if (request.method == 'GET') {
          expect(request.url.path, endsWith('/assets/asset-9'));
          return http.Response(jsonEncode({'id': 'asset-9', 'libraryId': 'library-1'}), 200);
        }
        return http.Response(
          jsonEncode({
            'results': [
              {'id': 'rufh', 'action': 'reject', 'reason': 'duplicate', 'assetId': 'asset-9', 'isTrashed': false},
            ],
          }),
          200,
        );
      });

      expect(await RufhClient(httpClient: client).findExistingAsset('AAAA'), isNull);
    });

    test('findExistingAsset returns null when the server accepts or fails', () async {
      final accept = MockClient(
        (_) async => http.Response(
          jsonEncode({
            'results': [
              {'id': 'rufh', 'action': 'accept'},
            ],
          }),
          200,
        ),
      );
      expect(await RufhClient(httpClient: accept).findExistingAsset('AAAA'), isNull);
      expect(await RufhClient(httpClient: clientReturning(500)).findExistingAsset('AAAA'), isNull);
    });

    test('a stalled create aborts at createTimeout as failure (issue #155)', () async {
      Future<void>? capturedTrigger;
      final client = MockClient.streaming((request, bodyStream) async {
        capturedTrigger = (request as http.Abortable).abortTrigger;
        await bodyStream.drain();
        // Never answers: only the client timeout can end the call.
        await Completer<void>().future;
        throw StateError('unreachable');
      });
      final sut = RufhClient(httpClient: client, createTimeout: const Duration(milliseconds: 10));

      final result = await sut.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

      expect(result.status, RufhStatus.failure);
      expect(result.detail, contains('timed out'));
      // The timeout arms the request's abort so the socket is actually closed.
      expect(capturedTrigger, isNotNull);
      await capturedTrigger;
    }, timeout: const Timeout(Duration(seconds: 5)));

    test('drains the non-200 response body so the pooled connection is reused', () async {
      const statuses = {
        409: RufhStatus.incomplete,
        460: RufhStatus.checksumMismatch,
        503: RufhStatus.busy,
        405: RufhStatus.legacyFallback,
      };
      for (final entry in statuses.entries) {
        var readBytes = 0;
        final body = Stream<List<int>>.fromIterable([utf8.encode('{"title":"x"}')]).map((chunk) {
          readBytes += chunk.length;
          return chunk;
        });
        final client = MockClient.streaming((request, requestBody) async {
          return http.StreamedResponse(
            body,
            entry.key,
            headers: {'location': '$_endpoint/upload/uuid-x', 'upload-offset': '5', 'retry-after': '7'},
          );
        });
        final sut = RufhClient(httpClient: client);

        final result = await sut.create(totalBytes: 100, base64Sha1: 'AAAA', assetData: _assetData);

        expect(result.status, entry.value);
        expect(readBytes, greaterThan(0), reason: '${entry.key} body must be drained');
      }
    });
  });

  group('getOffset', () {
    test('maps 204 non-complete to appended with offset', () async {
      final client = clientReturning(204, headers: {'upload-offset': '2048', 'upload-complete': '?0'});
      final sut = RufhClient(httpClient: client);

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.status, RufhStatus.appended);
      expect(result.offset, 2048);
    });

    test('maps 204 with upload-complete ?1 to completed', () async {
      final client = clientReturning(204, headers: {'upload-offset': '100', 'upload-complete': '?1'});
      final sut = RufhClient(httpClient: client);

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.status, RufhStatus.completed);
      expect(result.offset, 100);
    });

    test('exposes upload-length when the server sends it (issue #173)', () async {
      final client = clientReturning(
        204,
        headers: {'upload-offset': '40', 'upload-length': '100', 'upload-complete': '?0'},
      );
      final sut = RufhClient(httpClient: client);

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.uploadLength, 100);
    });

    test('leaves upload-length null when the server omits it', () async {
      final client = clientReturning(204, headers: {'upload-offset': '40', 'upload-complete': '?0'});
      final sut = RufhClient(httpClient: client);

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.uploadLength, isNull);
    });

    test('maps 404 and 400', () async {
      expect(
        (await RufhClient(httpClient: clientReturning(404)).getOffset(uploadId: 'uuid-1')).status,
        RufhStatus.notFound,
      );
      expect(
        (await RufhClient(httpClient: clientReturning(400)).getOffset(uploadId: 'uuid-1')).status,
        RufhStatus.alreadyCompleted,
      );
    });

    test('maps 405 to legacyFallback like create and append (issue #154)', () async {
      final result = await RufhClient(httpClient: clientReturning(405)).getOffset(uploadId: 'uuid-1');

      expect(result.status, RufhStatus.legacyFallback);
      expect(result.statusCode, 405);
    });

    test('a stalled HEAD aborts at headTimeout as failure (A6)', () async {
      // Never answers, so `send` stays pending until headTimeout fires. Maps to
      // `failure`, which the worker retries rather than failing the upload.
      final client = MockClient((request) async {
        await Completer<void>().future;
        return http.Response('', 204);
      });
      final sut = RufhClient(httpClient: client, headTimeout: const Duration(milliseconds: 10));

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.status, RufhStatus.failure);
      expect(result.detail, contains('timed out'));
    });

    test('arms the request abort trigger on timeout', () async {
      Future<void>? capturedTrigger;
      final client = MockClient.streaming((request, bodyStream) async {
        capturedTrigger = (request as http.Abortable).abortTrigger;
        await bodyStream.drain();
        // Block: the timeout is what ends the call.
        await Completer<void>().future;
        throw StateError('unreachable');
      });
      final sut = RufhClient(httpClient: client, headTimeout: const Duration(milliseconds: 10));

      final result = await sut.getOffset(uploadId: 'uuid-1');

      expect(result.status, RufhStatus.failure);
      // Even with no user abort, the timeout arms the request so an aborting
      // client actually stops the socket rather than leaving it streaming.
      expect(capturedTrigger, isNotNull);
      await capturedTrigger;
    });
  });

  group('truncate', () {
    test('sends the bodyless truncate request with both offsets', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '100'});
      });
      final sut = RufhClient(httpClient: client);

      final result = await sut.truncate(uploadId: 'uuid-1', target: 100, expected: 120);

      expect(result.status, RufhStatus.truncated);
      expect(result.offset, 100);
      expect(captured.method, 'POST');
      expect(captured.url.path, endsWith('/upload/uuid-1/truncate'));
      expect(captured.url.queryParameters, isEmpty);
      expect(captured.headers['content-length'], '0');
      expect(captured.headers['upload-offset'], '100');
      expect(captured.headers['x-immich-upload-expected-offset'], '120');
      expect(captured.headers['upload-draft-interop-version'], '6');
      expect(captured.bodyBytes, isEmpty);
    });

    test('maps 409 to offsetMismatch with the authoritative offset', () async {
      final result = await RufhClient(
        httpClient: clientReturning(409, headers: {'upload-offset': '150'}),
      ).truncate(uploadId: 'uuid-1', target: 100, expected: 120);

      expect(result.status, RufhStatus.offsetMismatch);
      expect(result.offset, 150);
      expect(result.statusCode, 409);
    });

    test('distinguishes a completed-upload 400 from any other 400', () async {
      final completed = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
        ),
      ).truncate(uploadId: 'uuid-1', target: 100, expected: 120);
      expect(completed.status, RufhStatus.alreadyCompleted);

      final outOfRange = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#target-out-of-range'}),
        ),
      ).truncate(uploadId: 'uuid-1', target: 200, expected: 120);
      expect(outOfRange.status, RufhStatus.targetOutOfRange);

      final other = await RufhClient(
        httpClient: clientReturning(400, body: jsonEncode({'title': 'Bad request'})),
      ).truncate(uploadId: 'uuid-1', target: 100, expected: 120);
      expect(other.status, RufhStatus.targetOutOfRange);
    });

    test('maps 404, 503, 500 and a network error', () async {
      expect(
        (await RufhClient(httpClient: clientReturning(404)).truncate(uploadId: 'u', target: 0, expected: 0)).status,
        RufhStatus.notFound,
      );

      final busy = await RufhClient(
        httpClient: clientReturning(503, headers: {'retry-after': '7'}),
      ).truncate(uploadId: 'u', target: 0, expected: 0);
      expect(busy.status, RufhStatus.busy);
      expect(busy.retryAfterSeconds, 7);

      final failure = await RufhClient(
        httpClient: clientReturning(500),
      ).truncate(uploadId: 'u', target: 0, expected: 0);
      expect(failure.status, RufhStatus.failure);
      expect(failure.statusCode, 500);

      final network = await RufhClient(
        httpClient: MockClient((_) async => throw http.ClientException('down')),
      ).truncate(uploadId: 'u', target: 0, expected: 0);
      expect(network.status, RufhStatus.failure);
      expect(network.detail, contains('down'));
    });

    test('a stalled truncate aborts at headTimeout as failure', () async {
      Future<void>? capturedTrigger;
      final client = MockClient.streaming((request, bodyStream) async {
        capturedTrigger = (request as http.Abortable).abortTrigger;
        await bodyStream.drain();
        // Never answers: only the client timeout can end the call.
        await Completer<void>().future;
        throw StateError('unreachable');
      });
      final sut = RufhClient(httpClient: client, headTimeout: const Duration(milliseconds: 10));

      final result = await sut.truncate(uploadId: 'uuid-1', target: 100, expected: 120);

      expect(result.status, RufhStatus.failure);
      expect(result.detail, contains('timed out'));
      expect(capturedTrigger, isNotNull);
      await capturedTrigger;
    }, timeout: const Timeout(Duration(seconds: 5)));
  });

  group('cancel', () {
    test('204 completes without throwing', () async {
      final client = clientReturning(204);
      await expectLater(RufhClient(httpClient: client).cancel(uploadId: 'uuid-1'), completes);
    });

    test('network error is swallowed (best-effort)', () async {
      final client = MockClient((_) async => throw http.ClientException('down'));
      await expectLater(RufhClient(httpClient: client).cancel(uploadId: 'uuid-1'), completes);
    });

    test('a stalled cancel gives up at headTimeout without throwing (issue #155)', () async {
      Future<void>? capturedTrigger;
      final client = MockClient.streaming((request, bodyStream) async {
        capturedTrigger = (request as http.Abortable).abortTrigger;
        await bodyStream.drain();
        // Never answers: only the client timeout can end the call.
        await Completer<void>().future;
        throw StateError('unreachable');
      });
      final sut = RufhClient(httpClient: client, headTimeout: const Duration(milliseconds: 10));

      await expectLater(sut.cancel(uploadId: 'uuid-1'), completes);
      expect(capturedTrigger, isNotNull);
      await capturedTrigger;
    }, timeout: const Timeout(Duration(seconds: 5)));

    test('classifies 204 and 404 as removed', () async {
      expect(await RufhClient(httpClient: clientReturning(204)).cancel(uploadId: 'u'), RufhCancelResult.removed);
      expect(await RufhClient(httpClient: clientReturning(404)).cancel(uploadId: 'u'), RufhCancelResult.removed);
    });

    test('classifies 400 completed-upload as alreadyCompleted, other 400s as unknown', () async {
      final completed = await RufhClient(
        httpClient: clientReturning(
          400,
          headers: {'content-type': 'application/problem+json'},
          body: jsonEncode({'type': 'https://iana.org/assignments/http-problem-types#completed-upload'}),
        ),
      ).cancel(uploadId: 'u');
      expect(completed, RufhCancelResult.alreadyCompleted);

      final other = await RufhClient(
        httpClient: clientReturning(400, body: jsonEncode({'title': 'Bad request'})),
      ).cancel(uploadId: 'u');
      expect(other, RufhCancelResult.unknown);
    });

    test('classifies 500, a network error and a timeout as unknown', () async {
      expect(await RufhClient(httpClient: clientReturning(500)).cancel(uploadId: 'u'), RufhCancelResult.unknown);

      final network = MockClient((_) async => throw http.ClientException('down'));
      expect(await RufhClient(httpClient: network).cancel(uploadId: 'u'), RufhCancelResult.unknown);

      final stalled = MockClient.streaming((request, bodyStream) async {
        await bodyStream.drain();
        // Never answers: only the client timeout can end the call.
        await Completer<void>().future;
        throw StateError('unreachable');
      });
      final sut = RufhClient(httpClient: stalled, headTimeout: const Duration(milliseconds: 10));
      expect(await sut.cancel(uploadId: 'u'), RufhCancelResult.unknown);
    }, timeout: const Timeout(Duration(seconds: 5)));
  });

  group('append', () {
    late Directory tempDir;
    late File file;

    setUpAll(() async {
      tempDir = await Directory.systemTemp.createTemp('rufh_client_test');
      file = File('${tempDir.path}/asset.bin');
      await file.writeAsBytes(List<int>.generate(100, (i) => i));
    });

    tearDownAll(() async {
      await tempDir.delete(recursive: true);
    });

    test('streams the inclusive range with the right headers and maps 204', () async {
      var progressBytes = 0;
      var progressTotal = 0;
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '30'});
      });
      final sut = RufhClient(httpClient: client);

      final result = await sut.append(
        uploadId: 'uuid-1',
        offset: 10,
        file: file,
        start: 10,
        end: 29,
        isLast: false,
        onProgress: (bytes, total) {
          progressBytes = bytes;
          progressTotal = total;
        },
      );

      expect(result.status, RufhStatus.appended);
      expect(result.offset, 30);
      expect(captured.method, 'PATCH');
      expect(captured.url.toString(), '$_endpoint/upload/uuid-1');
      expect(captured.headers['upload-offset'], '10');
      expect(captured.headers['upload-complete'], '?0');
      expect(captured.headers['content-type'], 'application/partial-upload');
      expect(captured.headers['upload-draft-interop-version'], '6');
      // openRead's end is exclusive: [10, 29] inclusive must yield 20 bytes.
      expect(captured.bodyBytes, List<int>.generate(20, (i) => i + 10));
      expect(progressBytes, 20);
      expect(progressTotal, 20);
    });

    test('marks the last piece upload-complete ?1', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '100'});
      });
      final sut = RufhClient(httpClient: client);

      await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 99, isLast: true);

      expect(captured.headers['upload-complete'], '?1');
      expect(captured.bodyBytes.length, 100);
    });

    test('maps 200, 409, 460, 404', () async {
      expect(
        (await RufhClient(
          httpClient: clientReturning(200, body: jsonEncode({'id': 'asset-9'})),
        ).append(uploadId: 'u', offset: 0, file: file, start: 0, end: 9, isLast: true)).status,
        RufhStatus.completed,
      );

      final mismatch = await RufhClient(
        httpClient: clientReturning(409, headers: {'upload-offset': '5'}),
      ).append(uploadId: 'u', offset: 9, file: file, start: 0, end: 9, isLast: false);
      expect(mismatch.status, RufhStatus.offsetMismatch);
      expect(mismatch.offset, 5);

      expect(
        (await RufhClient(
          httpClient: clientReturning(460),
        ).append(uploadId: 'u', offset: 0, file: file, start: 0, end: 9, isLast: false)).status,
        RufhStatus.checksumMismatch,
      );

      expect(
        (await RufhClient(
          httpClient: clientReturning(404),
        ).append(uploadId: 'u', offset: 0, file: file, start: 0, end: 9, isLast: false)).status,
        RufhStatus.notFound,
      );
    });

    test('keeps the authoritative Upload-Offset of an append 460 (recovery workstream 5)', () async {
      final result = await RufhClient(
        httpClient: clientReturning(460, headers: {'upload-offset': '8192', 'upload-complete': '?0'}),
      ).append(uploadId: 'u', offset: 0, file: file, start: 0, end: 9, isLast: true, resumeRecover: true);

      expect(result.status, RufhStatus.checksumMismatch);
      expect(result.offset, 8192);
    });

    test('leaves an append 460 offset null when a proxy strips Upload-Offset', () async {
      final result = await RufhClient(
        httpClient: clientReturning(460),
      ).append(uploadId: 'u', offset: 0, file: file, start: 0, end: 9, isLast: true, resumeRecover: true);

      expect(result.status, RufhStatus.checksumMismatch);
      expect(result.offset, isNull);
    });

    test('sends the resume opt-in header on the completing PATCH when the capability is on', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '100'});
      });
      final sut = RufhClient(httpClient: client);

      await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 99, isLast: true, resumeRecover: true);

      expect(captured.headers['upload-complete'], '?1');
      expect(captured.headers['x-immich-upload-resume'], '?1');
    });

    test('sends the resume opt-in header on every append, not only the completing one', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '10'});
      });
      final sut = RufhClient(httpClient: client);

      await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 9, isLast: false, resumeRecover: true);

      expect(captured.headers['upload-complete'], '?0');
      expect(captured.headers['x-immich-upload-resume'], '?1');
    });

    test('omits the resume opt-in header when the capability is off', () async {
      late http.Request captured;
      final client = MockClient((request) async {
        captured = request;
        return http.Response('', 204, headers: {'upload-offset': '10'});
      });
      final sut = RufhClient(httpClient: client);

      await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 9, isLast: false);
      expect(captured.headers.containsKey('x-immich-upload-resume'), isFalse);

      await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 9, isLast: true, resumeRecover: false);
      expect(captured.headers.containsKey('x-immich-upload-resume'), isFalse);
    });

    test('maps a transport error to failure, so the worker resyncs (#163)', () async {
      // The whole-request cap is gone, so a stalled piece is ended by the
      // transport (60 s read/write) rather than by an app timer. Any transport
      // error must still map to `failure`, never to a cancel.
      final client = MockClient((request) async {
        throw http.ClientException('Connection closed before full header was received');
      });
      final sut = RufhClient(httpClient: client);

      final result = await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 9, isLast: false);

      expect(result.status, RufhStatus.failure);
      expect(result.detail, contains('Connection closed'));
    });

    // RUFH-FIX [step 138]: the default window is 45 s, set by the owner on
    // 2026-11-12: above the server idle cut (30 s), below the transport write
    // timeout (60 s) and the Cloudflare edge cut (~100 s) (issue #164).
    test('the default no-body-progress window is 45 seconds', () {
      expect(RufhClient().appendStallTimeout, const Duration(seconds: 45));
    });

    // #164: a middlebox that accepts bytes while the server stops committing
    // them leaves the transport timeouts silent. The only local signal is the
    // body stream no longer being pulled, so the append aborts after 45 s of
    // no body progress and maps to `stalled`, which the worker defers.
    test('a PATCH with no body progress stalls and maps to stalled', () async {
      final sut = RufhClient(httpClient: _AbortHonoringClient(), appendStallTimeout: const Duration(milliseconds: 30));

      final result = await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 99, isLast: false);

      expect(result.status, RufhStatus.stalled);
      expect(result.detail, contains('stalled'));
    });

    test('does not stall while the transport keeps pulling chunks', () async {
      final client = MockClient.streaming((request, bodyStream) async {
        await bodyStream.drain();
        await Future<void>.delayed(const Duration(milliseconds: 100));
        return http.StreamedResponse(http.ByteStream.fromBytes(const []), 204, headers: {'upload-offset': '100'});
      });
      final sut = RufhClient(httpClient: client, appendStallTimeout: const Duration(milliseconds: 30));

      final result = await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 99, isLast: true);

      expect(result.status, RufhStatus.appended);
    });

    test('does not abort after the whole body is fed, even when the response is slow', () async {
      final client = MockClient.streaming((request, bodyStream) async {
        await bodyStream.drain();
        await Future<void>.delayed(const Duration(milliseconds: 200));
        return http.StreamedResponse(http.ByteStream.fromBytes(utf8.encode('{"id":"asset-1"}')), 200);
      });
      final sut = RufhClient(httpClient: client, appendStallTimeout: const Duration(milliseconds: 30));

      final result = await sut.append(uploadId: 'uuid-1', offset: 0, file: file, start: 0, end: 99, isLast: true);

      expect(result.status, RufhStatus.completed);
      expect(result.assetId, 'asset-1');
    });

    test('never arms the watchdog for the empty completing PATCH', () async {
      Future<void>? capturedTrigger;
      final trigger = Completer<void>().future;
      final client = MockClient.streaming((request, bodyStream) async {
        capturedTrigger = (request as http.Abortable).abortTrigger;
        await bodyStream.drain();
        return http.StreamedResponse(http.ByteStream.fromBytes(utf8.encode('{"id":"asset-1"}')), 200);
      });
      final sut = RufhClient(httpClient: client, appendStallTimeout: const Duration(milliseconds: 30));

      final result = await sut.append(
        uploadId: 'uuid-1',
        offset: 100,
        file: file,
        start: 100,
        end: 99,
        isLast: true,
        abortTrigger: trigger,
      );

      expect(result.status, RufhStatus.completed);
      expect(identical(capturedTrigger, trigger), isTrue);
    });

    test('forwards a caller cancel through the composed trigger (#163)', () async {
      // No whole-request cap: the caller's trigger is composed with the stall
      // watchdog, so completing the caller's trigger still ends the PATCH.
      final trigger = Completer<void>();
      final sut = RufhClient(httpClient: _AbortHonoringClient(), appendStallTimeout: const Duration(minutes: 5));

      final pending = sut.append(
        uploadId: 'uuid-1',
        offset: 0,
        file: file,
        start: 0,
        end: 99,
        isLast: false,
        abortTrigger: trigger.future,
      );
      await Future<void>.delayed(Duration.zero);
      trigger.complete();

      await expectLater(pending, throwsA(isA<http.RequestAbortedException>()));
    });

    // Review of #164: dispose() cancelled the timer but left the watchdog
    // armed, so a body chunk pulled after the append returned re-armed a
    // timer nobody would ever cancel.
    test('a late body chunk after the append returns does not re-arm the stall timer', () {
      fakeAsync((async) {
        final chunks = StreamController<List<int>>();
        final mockFile = _MockFile();
        when(() => mockFile.openRead(0, 10)).thenAnswer((_) => chunks.stream);
        final client = _PullOneChunkClient();
        final sut = RufhClient(httpClient: client, appendStallTimeout: const Duration(seconds: 120));
        RufhResult? result;

        unawaited(
          sut.append(uploadId: 'uuid-1', offset: 0, file: mockFile, start: 0, end: 9, isLast: false).then((value) {
            result = value;
          }),
        );
        chunks.add([1, 2]);
        async.flushMicrotasks();

        expect(result?.status, RufhStatus.appended);
        expect(async.pendingTimers, isEmpty);

        // The request stream is still open in _PullOneChunkClient. With the
        // old dispose this chunk re-armed the 120 s window.
        chunks.add([3, 4]);
        async.flushMicrotasks();
        expect(async.pendingTimers, isEmpty);

        unawaited(chunks.close());
        async.flushMicrotasks();
        unawaited(client.dispose());
        async.flushMicrotasks();
      });
    });

    test('N appends register at most one listener on the caller cancel future', () async {
      final caller = _CountingCancelFuture();
      final sut = RufhClient(httpClient: clientReturning(204, headers: {'upload-offset': '10'}));

      for (var offset = 0; offset < 10; offset += 2) {
        final result = await sut.append(
          uploadId: 'uuid-1',
          offset: offset,
          file: file,
          start: offset,
          end: offset + 1,
          isLast: false,
          abortTrigger: caller,
        );
        expect(result.status, RufhStatus.appended);
      }

      // One per run, not one per PATCH: a long run with small pieces must not
      // grow the caller future's listener list.
      expect(caller.whenCompleteCalls, 1);
    });

    test('a caller cancel after the stall timer fired is a cancel, not a stall', () async {
      final caller = Completer<void>();
      final release = Completer<void>();
      final sut = RufhClient(
        httpClient: _AbortThenThrowClient(release.future),
        appendStallTimeout: const Duration(milliseconds: 30),
      );

      final pending = sut.append(
        uploadId: 'uuid-1',
        offset: 0,
        file: file,
        start: 0,
        end: 99,
        isLast: false,
        abortTrigger: caller.future,
      );

      // Let the stall timer fire, then cancel before the client surfaces the
      // abort it caused.
      await Future<void>.delayed(const Duration(milliseconds: 60));
      caller.complete();
      release.complete();

      await expectLater(pending, throwsA(isA<http.RequestAbortedException>()));
    });
  });
}

/// A client that never answers and never pulls the request body, so the only
/// way a PATCH can end is the abort trigger the append arms.
class _AbortHonoringClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    final trigger = (request as http.Abortable).abortTrigger;
    if (trigger == null) {
      return Completer<http.StreamedResponse>().future;
    }
    return trigger.then<http.StreamedResponse>((_) => throw http.RequestAbortedException());
  }
}

/// Answers 204 after the first body chunk but keeps the request body
/// subscription open, so a later chunk still reaches the append's `onChunk`.
class _PullOneChunkClient extends http.BaseClient {
  StreamSubscription<List<int>>? _subscription;

  Future<void> dispose() async => _subscription?.cancel();

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final first = Completer<void>();
    _subscription = request.finalize().listen((_) {
      if (!first.isCompleted) {
        first.complete();
      }
    });
    await first.future;
    return http.StreamedResponse(
      const Stream<List<int>>.empty(),
      204,
      headers: {'upload-offset': '2', 'upload-complete': '?0'},
    );
  }
}

class _MockFile extends Mock implements File {}

/// Counts listener registrations on the caller's cancel future.
class _CountingCancelFuture implements Future<void> {
  final Completer<void> _completer = Completer<void>();
  int whenCompleteCalls = 0;

  @override
  Future<void> whenComplete(FutureOr<void> Function() action) {
    whenCompleteCalls++;
    return _completer.future.whenComplete(action);
  }

  @override
  Future<R> then<R>(FutureOr<R> Function(void value) onValue, {Function? onError}) =>
      _completer.future.then(onValue, onError: onError);

  @override
  Future<void> catchError(Function onError, {bool Function(Object error)? test}) =>
      _completer.future.catchError(onError, test: test);

  @override
  Stream<void> asStream() => _completer.future.asStream();

  @override
  Future<void> timeout(Duration timeLimit, {FutureOr<void> Function()? onTimeout}) =>
      _completer.future.timeout(timeLimit, onTimeout: onTimeout);
}

/// Waits for the abort trigger, then for [release], then reports the abort.
/// Lets a test cancel the caller after the stall timer already fired.
class _AbortThenThrowClient extends http.BaseClient {
  _AbortThenThrowClient(this.release);

  final Future<void> release;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final trigger = (request as http.Abortable).abortTrigger;
    if (trigger != null) {
      await trigger;
    }
    await release;
    throw http.RequestAbortedException();
  }
}
