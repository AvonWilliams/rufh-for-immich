import 'dart:math';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/widgets/common/immich_loading_indicator.dart';
import 'package:immich_mobile/widgets/forms/login/login_form.dart';

import '../../unit/presentation/presentation_context.dart';

/// The share of the picture that changes when it turns a fifth of the way round its centre.
Future<double> _changeAfterFifthOfATurn(String asset) async {
  final codec = await ui.instantiateImageCodec((await rootBundle.load(asset)).buffer.asUint8List());
  final image = (await codec.getNextFrame()).image;
  final pixels = (await image.toByteData(format: ui.ImageByteFormat.rawStraightRgba))!;
  bool drawn(double distance, double angle) {
    final x = (image.width / 2 + distance * cos(angle)).floor();
    final y = (image.height / 2 + distance * sin(angle)).floor();
    return pixels.getUint8((y * image.width + x) * 4 + 3) > 127;
  }

  final points = [
    for (var distance = 0.5; distance < min(image.width, image.height) / 2; distance++)
      for (var degrees = 0; degrees < 360; degrees++) (distance, degrees * pi / 180),
  ];
  final changed = points.where((point) => drawn(point.$1, point.$2) != drawn(point.$1, point.$2 + 2 * pi / 5));
  return changed.length / points.length;
}

/// The leaves are five times the same shape, so letters or a swirl off the centre show up as a change.
Future<void> _expectOnlyLeavesTurn(WidgetTester tester) async {
  final turning = find.descendant(of: find.byType(RotationTransition), matching: find.byType(Image));
  final picture = tester.widget<Image>(turning).image as AssetImage;
  expect(await tester.runAsync(() => _changeAfterFifthOfATurn(picture.assetName)), lessThan(0.01));
}

void main() {
  for (final brightness in Brightness.values) {
    testWidgets('only the five leaves turn, round their own centre, in a ${brightness.name} theme', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData(brightness: brightness),
          home: const ImmichLoadingIndicator(),
        ),
      );

      await _expectOnlyLeavesTurn(tester);
    });

    testWidgets('only the leaves turn on the login page, in a ${brightness.name} theme', (tester) async {
      final context = await PresentationContext.create();
      addTearDown(context.dispose);
      await tester.pumpTestWidget(
        context,
        Theme(
          data: ThemeData(brightness: brightness),
          child: LoginForm(),
        ),
        expectSettle: false,
      );

      await _expectOnlyLeavesTurn(tester);
    });
  }
}
