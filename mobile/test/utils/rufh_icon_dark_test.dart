import 'dart:convert';
import 'dart:io';
import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';

const _densities = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'];
const _res = 'android/app/src/main/res';
const _catalogue = 'ios/Runner/Assets.xcassets';

Future<Image> _decode(String path) async {
  final codec = await instantiateImageCodec(await File(path).readAsBytes());
  return (await codec.getNextFrame()).image;
}

/// Whether the letters are in the lighter red that shows up on a dark background.
Future<bool> _hasLightLetters(Image image) async {
  final pixels = (await image.toByteData(format: ImageByteFormat.rawStraightRgba))!;
  const letters = [0xFF, 0x5B, 0x52, 0xFF];
  return Iterable<int>.generate(
    image.width * image.height,
  ).any((i) => [0, 1, 2, 3].every((channel) => (pixels.getUint8(i * 4 + channel) - letters[channel]).abs() < 12));
}

void main() {
  final pairs = {
    for (final density in _densities) ...{
      '$_res/drawable-$density/splash.png': '$_res/drawable-night-$density/splash.png',
      '$_res/drawable-$density/android12splash.png': '$_res/drawable-night-$density/android12splash.png',
    },
    for (final scale in ['', '@2x', '@3x'])
      '$_catalogue/LaunchImage.imageset/LaunchImage$scale.png':
          '$_catalogue/LaunchImage.imageset/LaunchImageDark$scale.png',
    for (final name in ['immich-logo', 'immich-splash', 'immich-splash-android12'])
      'assets/$name.png': 'assets/$name-dark.png',
    for (final name in ['immich-logo-inline', 'immich-text']) 'assets/$name-light.png': 'assets/$name-dark.png',
  };

  for (final MapEntry(key: light, value: dark) in pairs.entries) {
    testWidgets('$dark is the dark version of its light twin', (tester) async {
      await tester.runAsync(() async {
        final lightImage = await _decode(light);
        final darkImage = await _decode(dark);
        expect((darkImage.width, darkImage.height), (lightImage.width, lightImage.height));
        expect(await _hasLightLetters(lightImage), isFalse);
        expect(await _hasLightLetters(darkImage), isTrue);
      });
    });
  }

  test('the dark logo of the app bar has light letters', () {
    final logo = File('assets/immich-logo-inline-dark.svg').readAsStringSync();
    expect('#FF5B52'.allMatches(logo), hasLength(4));
    expect(logo, isNot(contains('#B11D17')));
  });

  for (final set in ['AppIcon.appiconset', 'LaunchImage.imageset']) {
    test('$set names a dark picture, and every picture it names exists', () {
      final folder = Directory('$_catalogue/$set');
      final contents = jsonDecode(File('${folder.path}/Contents.json').readAsStringSync()) as Map<String, dynamic>;
      final images = (contents['images'] as List).cast<Map<String, dynamic>>();
      final named = {for (final image in images) image['filename'] as String};
      final onDisk = {
        for (final file in folder.listSync())
          if (file.path.endsWith('.png')) file.uri.pathSegments.last,
      };
      expect(named, onDisk);

      final looks = {for (final image in images) ...?image['appearances'] as List?}.map((look) => look['value']);
      expect(looks, contains('dark'));
    });
  }
}
