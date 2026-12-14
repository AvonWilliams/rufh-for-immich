import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/widgets/common/immich_logo.dart';

void main() {
  for (final (brightness, asset) in [
    (Brightness.light, 'assets/immich-logo.png'),
    (Brightness.dark, 'assets/immich-logo-dark.png'),
  ]) {
    testWidgets('the logo in a ${brightness.name} theme', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData(brightness: brightness),
          home: const ImmichLogo(),
        ),
      );

      final image = tester.widget<Image>(find.byType(Image)).image;
      expect(image, isA<AssetImage>().having((image) => image.assetName, 'assetName', asset));
    });
  }
}
