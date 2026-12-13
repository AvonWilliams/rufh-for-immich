import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/models/server_info/server_version.model.dart';
import 'package:immich_mobile/providers/rufh_release.provider.dart';
import 'package:immich_mobile/providers/server_info.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:immich_mobile/widgets/common/app_bar_dialog/rufh_release_notice.dart';
import 'package:mocktail/mocktail.dart';
import 'package:package_info_plus/package_info_plus.dart';

import '../fixtures/user.stub.dart';
import '../service.mocks.dart';
import '../widget_tester_extensions.dart';

// The server sends `on_new_rufh_release` when a newer release of RUFH for Immich is out.
const event = {
  'checkedAt': '2026-12-08T12:00:00.000Z',
  'serverRelease': 'rufh-rc31-5',
  'releaseTag': 'rufh-v31',
  'releaseName': 'RUFH for Immich rufh-v31',
  'releaseUrl': 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
};

void main() {
  group('parseRufhRelease', () {
    test('reads the release name and the link to the release on the fork repository', () {
      final release = parseRufhRelease(event)!;
      expect(release.name, 'RUFH for Immich rufh-v31');
      expect(release.url, 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31');
    });

    test('never takes a link anywhere but the fork releases', () {
      expect(
        parseRufhRelease({...event, 'releaseUrl': 'https://github.com/immich-app/immich/releases/latest'}),
        isNull,
      );
    });

    test('ignores an event it cannot read', () {
      expect(parseRufhRelease(null), isNull);
      expect(parseRufhRelease('rufh-v31'), isNull);
      expect(parseRufhRelease({'releaseName': 'rufh-v31'}), isNull);
    });
  });

  group('RufhReleaseNotice', () {
    Future<void> pump(WidgetTester tester, {required bool admin}) {
      final userService = MockUserService();
      final user = admin ? UserStub.admin : UserStub.admin.copyWith(isAdmin: false);
      when(() => userService.tryGetMyUser()).thenReturn(user);
      when(() => userService.watchMyUser()).thenAnswer((_) => Stream.value(user));
      return tester.pumpConsumerWidget(
        const RufhReleaseNotice(),
        overrides: [
          currentUserProvider.overrideWith((ref) => CurrentUserProvider(userService)),
          rufhReleaseProvider.overrideWith((ref) => parseRufhRelease(event)),
        ],
      );
    }

    testWidgets('shows an administrator the release name and a link to it', (tester) async {
      await pump(tester, admin: true);
      expect(find.textContaining('RUFH for Immich rufh-v31'), findsOneWidget);
      expect(find.byType(TextButton), findsOneWidget);
    });

    testWidgets('shows nothing to other users', (tester) async {
      await pump(tester, admin: false);
      expect(find.textContaining('rufh-v31'), findsNothing);
    });
  });

  group('RufhUpgradeWarning', () {
    const server = ServerVersion(major: 3, minor: 4, patch: 2);
    const newer = ServerVersion(major: 3, minor: 5, patch: 0);

    Future<void> pump(
      WidgetTester tester, {
      required ServerVersion latest,
      String? release,
      bool admin = true,
      bool offline = false,
    }) async {
      PackageInfo.setMockInitialValues(
        appName: '',
        packageName: '',
        version: '3.4.2',
        buildNumber: '1',
        buildSignature: '',
      );
      final userService = MockUserService();
      final user = UserStub.admin.copyWith(isAdmin: admin);
      when(() => userService.tryGetMyUser()).thenReturn(user);
      when(() => userService.watchMyUser()).thenAnswer((_) => Stream.value(user));
      await tester.pumpConsumerWidget(
        const RufhUpgradeWarning(),
        overrides: [
          currentUserProvider.overrideWith((ref) => CurrentUserProvider(userService)),
          serverInfoProvider.overrideWith(
            (ref) => ServerInfoNotifier(MockServerInfoService())..handleReleaseInfo(server, latest),
          ),
          rufhServerReleaseProvider.overrideWith((ref) => offline ? throw Exception('offline') : release),
        ],
      );
      await tester.pumpAndSettle();
    }

    testWidgets('names both versions when a newer Immich is out', (tester) async {
      await pump(tester, latest: newer, release: 'rufh-v35');
      expect(find.textContaining('Immich v3.5.0 is out. This server runs RUFH for Immich rufh-v35.'), findsOneWidget);
    });

    testWidgets('does not fail when the server cannot be asked for its release', (tester) async {
      await pump(tester, latest: newer, offline: true);
      expect(tester.takeException(), isNull);
      expect(find.byType(Text), findsNothing);
    });

    testWidgets('shows nothing on a standard server, without a newer Immich, or to other users', (tester) async {
      await pump(tester, latest: newer);
      expect(find.byType(Text), findsNothing);
      await pump(tester, latest: server, release: 'rufh-v35');
      expect(find.byType(Text), findsNothing);
      await pump(tester, latest: newer, release: 'rufh-v35', admin: false);
      expect(find.byType(Text), findsNothing);
    });
  });
}
