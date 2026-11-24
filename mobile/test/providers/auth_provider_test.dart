import 'dart:convert';
import 'dart:io';

import 'package:drift/drift.dart' as drift;
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/domain/models/config/app_config.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/store.repository.dart';
import 'package:immich_mobile/providers/auth.provider.dart';
import 'package:immich_mobile/providers/infrastructure/settings.provider.dart';
import 'package:immich_mobile/services/upload_capability.service.dart';
import 'package:mocktail/mocktail.dart';

import '../fixtures/user.stub.dart';
import '../service.mocks.dart';

const _endpoint = 'http://demo.immich.app/api';

void main() {
  late Drift db;
  late MockAuthService authService;
  late MockApiService apiService;
  late MockUserService userService;
  late MockSecureStorageService secureStorageService;
  late MockWidgetService widgetService;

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
    await Store.put(StoreKey.deviceId, 'device-1');

    authService = MockAuthService();
    apiService = MockApiService();
    userService = MockUserService();
    secureStorageService = MockSecureStorageService();
    widgetService = MockWidgetService();

    when(() => apiService.updateHeaders()).thenAnswer((_) async {});
    when(() => widgetService.writeCredentials(any(), any(), any())).thenAnswer((_) async {});
    when(() => userService.tryGetMyUser()).thenReturn(null);
    when(() => userService.refreshMyUser()).thenAnswer((_) async => UserStub.admin);
  });

  Future<void> seedCapability({required bool resumeRecover}) => Store.put(
    StoreKey.uploadCapability,
    jsonEncode({'mode': 'rufh', 'maxAppendSize': 1048576, 'resumeRecover': resumeRecover}),
  );

  ProviderContainer containerWith(UploadCapabilityService capabilityService) {
    return ProviderContainer(
      overrides: [
        appConfigProvider.overrideWithValue(defaultConfig),
        authProvider.overrideWith(
          (ref) => AuthNotifier(
            authService,
            apiService,
            userService,
            secureStorageService,
            widgetService,
            ref,
            capabilityService: capabilityService,
          ),
        ),
      ],
    );
  }

  test('saveAuthInfo revalidates the capability even when a cache exists', () async {
    await seedCapability(resumeRecover: false);
    final capabilityService = UploadCapabilityService(
      client: MockClient((request) async {
        expect(request.method, 'OPTIONS');
        expect(request.url.toString(), '$_endpoint/upload');
        return http.Response('', 204, headers: {'upload-limit': 'max-append-size=1048576, resume-recover=?1'});
      }),
    );
    final container = containerWith(capabilityService);
    addTearDown(container.dispose);

    final ok = await container.read(authProvider.notifier).saveAuthInfo(accessToken: 'token');

    expect(ok, isTrue);
    expect(capabilityService.cached()?.mode, UploadCapabilityMode.rufh);
    expect(capabilityService.cached()?.resumeRecover, isTrue);
  });

  test('a failed probe at startup keeps the cached recovery decision', () async {
    await seedCapability(resumeRecover: true);
    final capabilityService = UploadCapabilityService(
      client: MockClient((_) async => throw const SocketException('down')),
    );
    final container = containerWith(capabilityService);
    addTearDown(container.dispose);

    final ok = await container.read(authProvider.notifier).saveAuthInfo(accessToken: 'token');

    expect(ok, isTrue);
    expect(capabilityService.cached()?.mode, UploadCapabilityMode.rufh);
    expect(capabilityService.cached()?.resumeRecover, isTrue);
  });
}
