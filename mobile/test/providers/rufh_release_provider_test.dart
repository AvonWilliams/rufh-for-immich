import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/providers/rufh_release.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:immich_mobile/widgets/common/app_bar_dialog/rufh_release_notice.dart';
import 'package:mocktail/mocktail.dart';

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
}
