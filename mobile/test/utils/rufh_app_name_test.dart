import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// The app's name on a phone. Immich's own files call it Immich, and a rebase can bring that back.
void main() {
  const name = 'RUFH Immich';
  String read(String path) => File(path).readAsStringSync();

  test('the Android launcher shows the name', () {
    expect(read('android/app/rufh.gradle'), contains('"app_name", "$name"'));
  });

  test('every entry in the Android share menu shows the name', () {
    final labels = RegExp(r'<intent-filter android:label="([^"]*Immich[^"]*)"')
        .allMatches(read('android/app/src/main/AndroidManifest.xml'))
        .map((match) => match[1]);
    expect(labels, isNotEmpty);
    expect(labels, everyElement(endsWith(' $name')));
  });

  test('the iPhone home screen shows the name', () {
    final displayName = RegExp(
      r'<key>CFBundleDisplayName</key>(?:\s*<!--.*?-->)?\s*<string>(.*?)</string>',
      dotAll: true,
    ).firstMatch(read('ios/Runner/Info.plist'));
    expect(displayName?[1], name);
  });

  test('the installed web app shows the name', () {
    final manifest = jsonDecode(read('../web/static/manifest.json'));
    expect(manifest['short_name'], name);
    expect(manifest['name'], 'RUFH for Immich');
  });
}
