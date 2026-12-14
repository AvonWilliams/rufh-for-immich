import 'dart:io';
import 'dart:math';
import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';

/// How far the logo reaches from the centre, as a share of half the image width. The background is transparent, or white
/// when the image has no transparent corner.
Future<double> _reach(String path) async {
  final codec = await instantiateImageCodec(await File(path).readAsBytes());
  final image = (await codec.getNextFrame()).image;
  final pixels = (await image.toByteData(format: ImageByteFormat.rawStraightRgba))!;
  final half = image.width / 2;
  final opaque = pixels.getUint8(3) == 255;
  var reach = 0.0;
  for (var i = 0; i < image.width * image.height; i++) {
    final white = opaque && [0, 1, 2].every((channel) => pixels.getUint8(i * 4 + channel) > 235);
    if (pixels.getUint8(i * 4 + 3) < 40 || white) {
      continue;
    }
    reach = max(reach, sqrt(pow(i % image.width + 0.5 - half, 2) + pow(i ~/ image.width + 0.5 - half, 2)) / half);
  }
  return reach;
}

void main() {
  const res = 'android/app/src/main/res';

  // The part that Android, or a browser, keeps visible whatever the shape of the icon.
  const launcherIcon = 66 / 108;
  const loadingScreen = 192 / 288;
  const webIcon = 0.8;
  const roundPicture = 1.0;

  final icons = {
    '$res/drawable-nodpi/ic_launcher_foreground_image.png': launcherIcon,
    '$res/drawable-nodpi/ic_launcher_monochrome_image.png': launcherIcon,
    'assets/immich-logo-android-adaptive-icon.png': launcherIcon,
    for (final night in ['', 'night-'])
      for (final density in ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'])
        '$res/drawable-$night$density/android12splash.png': loadingScreen,
    'assets/immich-splash-android12.png': loadingScreen,
    'assets/immich-splash-android12-dark.png': loadingScreen,
    'assets/immich-logo.png': roundPicture,
    'assets/immich-logo-dark.png': roundPicture,
    'assets/immich-logo-leaves.png': roundPicture,
    '../web/static/manifest-icon-192.maskable.png': webIcon,
    '../web/static/manifest-icon-512.maskable.png': webIcon,
  };

  for (final MapEntry(key: path, value: visible) in icons.entries) {
    testWidgets('$path fits a round icon', (tester) async {
      final reach = await tester.runAsync(() => _reach(path));
      expect(reach, inExclusiveRange(0.4, visible));
    });
  }
}
