import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';

void main() {
  group('resume-recover opt-in', () {
    test('pins the wire header name and structured-boolean value', () {
      expect(hUploadResume, 'x-immich-upload-resume');
      expect(vUploadResumeOptIn, '?1');
    });
  });

  group('pieceSize', () {
    test('defaults to 85 MiB without a server cap', () {
      expect(rufhDefaultPieceSize, 85 * 1024 * 1024);
      expect(pieceSize(null), 85 * 1024 * 1024);
    });

    test('clamps to a smaller server max-append-size', () {
      expect(pieceSize(1048576), 1048576);
    });

    test('ignores a server cap larger than the default', () {
      expect(pieceSize(104857600), 85 * 1024 * 1024);
    });

    test('clamps a server cap between the old 5 MiB default and 85 MiB', () {
      expect(pieceSize(10 * 1024 * 1024), 10 * 1024 * 1024);
      expect(pieceSize(20 * 1024 * 1024), 20 * 1024 * 1024);
    });

    test('treats zero and negative caps as absent', () {
      expect(pieceSize(0), 85 * 1024 * 1024);
      expect(pieceSize(-5), 85 * 1024 * 1024);
    });

    test('keeps a one-byte cap positive', () {
      expect(pieceSize(1), 1);
    });
  });

  // #165: bounded adaptive piece size. State only, no I/O.
  group('RufhPieceSizer', () {
    test('halves after a cut and stops at the 1 MiB floor', () {
      final sizer = RufhPieceSizer(start: 16 * 1024 * 1024, ceiling: 64 * 1024 * 1024);

      sizer.shrink();
      expect(sizer.current, 8 * 1024 * 1024);
      sizer.shrink();
      sizer.shrink();
      expect(sizer.current, 2 * 1024 * 1024);
      sizer.shrink();
      expect(sizer.current, rufhMinPieceSize);
      sizer.shrink();
      expect(sizer.current, rufhMinPieceSize);
    });

    test('never exceeds the server cap when shrinking or growing', () {
      final sizer = RufhPieceSizer(start: 4 * 1024 * 1024, ceiling: 4 * 1024 * 1024);

      for (var i = 0; i < 16; i++) {
        sizer.recordCleanPiece();
      }
      expect(sizer.current, 4 * 1024 * 1024);

      // A cap below the floor keeps a tiny cap working.
      sizer.clampCeiling(1);
      expect(sizer.current, 1);
      sizer.shrink();
      expect(sizer.current, 1);
    });

    // RUFH-FIX [step 174]: growth adds half, not double (issue #189).
    test('grows by half after four clean pieces, clamped at the ceiling', () {
      final sizer = RufhPieceSizer(start: 2 * 1024 * 1024, ceiling: 6 * 1024 * 1024);

      for (var i = 0; i < 3; i++) {
        sizer.recordCleanPiece();
      }
      expect(sizer.current, 2 * 1024 * 1024);
      sizer.recordCleanPiece();
      expect(sizer.current, 3 * 1024 * 1024);
      for (var i = 0; i < 4; i++) {
        sizer.recordCleanPiece();
      }
      expect(sizer.current, 4.5 * 1024 * 1024);
      for (var i = 0; i < 4; i++) {
        sizer.recordCleanPiece();
      }
      expect(sizer.current, 6 * 1024 * 1024);
      for (var i = 0; i < 4; i++) {
        sizer.recordCleanPiece();
      }
      expect(sizer.current, 6 * 1024 * 1024);
    });
  });

  group('toReprDigest', () {
    test('wraps a base64 sha1 in sha=: ... :', () {
      expect(toReprDigest('qZk+NkcGgWq6PiVxeFDCbJzQ2J0='), 'sha=:qZk+NkcGgWq6PiVxeFDCbJzQ2J0=:');
    });
  });

  group('RufhAssetData.toStructuredDictionary', () {
    test('emits the five required members in server order', () {
      const data = RufhAssetData(
        deviceAssetId: 'abc123',
        deviceId: 'phone1',
        filename: 'photo.jpg',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      expect(
        data.toStructuredDictionary(),
        'device-asset-id="abc123", device-id="phone1", filename="photo.jpg", '
        'file-created-at="2024-01-01T00:00:00Z", file-modified-at="2024-01-01T00:00:00Z"',
      );
    });

    test('emits is-favorite as ?1/?0, never a bare boolean', () {
      const favorite = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        isFavorite: true,
      );

      expect(favorite.toStructuredDictionary(), contains('is-favorite=?1'));

      const notFavorite = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        isFavorite: false,
      );

      expect(notFavorite.toStructuredDictionary(), contains('is-favorite=?0'));
    });

    test('emits optional live-photo-video-id and icloud-id', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        livePhotoVideoId: 'vid-uuid',
        iCloudId: 'cloud-id',
      );

      expect(data.toStructuredDictionary(), contains('live-photo-video-id="vid-uuid"'));
      expect(data.toStructuredDictionary(), contains('icloud-id="cloud-id"'));
    });

    test('emits visibility as an sf-string only when set (issue #153)', () {
      const hidden = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        visibility: 'hidden',
      );
      const unset = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      expect(hidden.toStructuredDictionary(), endsWith(', visibility="hidden"'));
      expect(unset.toStructuredDictionary(), isNot(contains('visibility')));
    });

    test('escapes backslash and double-quote inside a string member', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'say "hi" \\ now',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      expect(data.toStructuredDictionary(), contains(r'device-id="say \"hi\" \\ now"'));
    });

    test('percent-encodes a non-ASCII filename so the dictionary stays ASCII', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'photo_été.jpg',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      final dict = data.toStructuredDictionary();
      expect(dict, contains('filename="photo_%C3%A9t%C3%A9.jpg"'));
      // Every byte of the emitted dictionary must be ASCII: an sf-string member
      // rejects non-ASCII, so a raw "é" would make the server answer 400.
      expect(dict.codeUnits.every((unit) => unit < 0x80), isTrue);
    });

    test('carries the mobile-app metadata items as a JSON array in one member (issue #69)', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        metadata: [
          RemoteAssetMetadataItem(
            key: RemoteAssetMetadataKey.mobileApp,
            value: RemoteAssetMobileAppMetadata(cloudId: 'cloud-1', adjustmentTime: '2024-01-02T00:00:00.000Z'),
          ),
        ],
      );

      // `_sfString` escapes the JSON quotes and backslashes; the member value is
      // the JSON array the legacy upload sends as its `metadata` field.
      expect(
        data.toStructuredDictionary(),
        contains(
          r'metadata="[{\"key\":\"mobile-app\",\"value\":{\"iCloudId\":\"cloud-1\",'
          r'\"adjustmentTime\":\"2024-01-02T00:00:00.000Z\"}}]"',
        ),
      );
    });

    test('escapes a non-ASCII metadata value so the dictionary stays ASCII', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        metadata: [
          RemoteAssetMetadataItem(
            key: RemoteAssetMetadataKey.mobileApp,
            value: RemoteAssetMobileAppMetadata(cloudId: 'café 🎞'),
          ),
        ],
      );

      final dict = data.toStructuredDictionary();
      // The JSON escape is `é`; `_sfString` doubles the backslash on the wire.
      expect(dict, contains(r'caf\\u00e9'));
      expect(dict, contains(r'\\ud83c\\udf9e'));
      expect(dict.codeUnits.every((unit) => unit < 0x80), isTrue);
    });

    test('emits no metadata member when the list is null or empty', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );
      const empty = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'f',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
        metadata: [],
      );

      expect(data.toStructuredDictionary(), isNot(contains('metadata')));
      expect(empty.toStructuredDictionary(), isNot(contains('metadata')));
    });

    test('percent-encodes a literal percent so it round-trips unambiguously', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: '100%.jpg',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      expect(data.toStructuredDictionary(), contains('filename="100%25.jpg"'));
    });
  });
}
