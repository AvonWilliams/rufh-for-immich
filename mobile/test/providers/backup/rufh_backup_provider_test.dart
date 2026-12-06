// The fork's case for BackupNotifier: a quota abort must not break the next start. Kept apart from Immich's own
// backup_provider_test.dart, so that a rebase never has to merge the two.
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/providers/backup/backup.provider.dart';
import 'package:immich_mobile/services/background_upload.service.dart';
import 'package:immich_mobile/services/foreground_upload.service.dart';
import 'package:immich_mobile/utils/upload_speed_calculator.dart';
import 'package:mocktail/mocktail.dart';

class MockForegroundUploadService extends Mock implements ForegroundUploadService {}

class MockBackgroundUploadService extends Mock implements BackgroundUploadService {}

void main() {
  late MockForegroundUploadService foregroundUploadService;
  late MockBackgroundUploadService backgroundUploadService;
  late BackupNotifier notifier;

  setUpAll(() {
    registerFallbackValue(Completer<void>());
    registerFallbackValue(const UploadCallbacks());
  });

  setUp(() {
    foregroundUploadService = MockForegroundUploadService();
    backgroundUploadService = MockBackgroundUploadService();
    notifier = BackupNotifier(foregroundUploadService, backgroundUploadService, UploadSpeedManager());
    addTearDown(() {
      if (notifier.mounted) {
        notifier.dispose();
      }
    });
  });

  void mockCounts({required int total, required int remainder, int processing = 0}) {
    when(
      () => foregroundUploadService.getBackupCounts('user-1'),
    ).thenAnswer((_) async => (total: total, remainder: remainder, processing: processing));
  }

  group('foreground backup counts', () {
    test('a quota abort does not poison the next start', () async {
      // A quota rejection aborts the run by completing its cancel token (the service's
      // _abortRun). Restarting must not complete that token a second time.
      mockCounts(total: 2, remainder: 2);
      final runTokens = <Completer<void>>[];
      when(() => foregroundUploadService.uploadCandidates(any(), any(), callbacks: any(named: 'callbacks'))).thenAnswer(
        (invocation) async {
          runTokens.add(invocation.positionalArguments[1] as Completer<void>);
        },
      );

      await notifier.startForegroundBackup('user-1');
      runTokens.single.complete();

      await expectLater(notifier.startForegroundBackup('user-1'), completes);
      await expectLater(notifier.startForegroundBackup('user-1'), completes);
      verify(
        () => foregroundUploadService.uploadCandidates(any(), any(), callbacks: any(named: 'callbacks')),
      ).called(3);
    });
  });
}
