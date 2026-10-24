import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';

void main() {
  group('pieceSize', () {
    test('defaults to 20 MiB without a server cap', () {
      expect(pieceSize(null), 20 * 1024 * 1024);
    });

    test('clamps to a smaller server max-append-size', () {
      expect(pieceSize(1048576), 1048576);
    });

    test('ignores a server cap larger than the default', () {
      expect(pieceSize(104857600), 20 * 1024 * 1024);
    });

    test('treats zero and negative caps as absent', () {
      expect(pieceSize(0), 20 * 1024 * 1024);
      expect(pieceSize(-5), 20 * 1024 * 1024);
    });

    test('keeps a one-byte cap positive', () {
      expect(pieceSize(1), 1);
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

    test('escapes backslash and double-quote inside a string member', () {
      const data = RufhAssetData(
        deviceAssetId: 'a',
        deviceId: 'd',
        filename: 'say "hi" \\ now',
        fileCreatedAt: '2024-01-01T00:00:00Z',
        fileModifiedAt: '2024-01-01T00:00:00Z',
      );

      expect(data.toStructuredDictionary(), contains(r'filename="say \"hi\" \\ now"'));
    });
  });
}
