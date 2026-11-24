// Resumable-upload (RUFH) protocol constants and wire helpers.
//
// Pure Dart, no I/O and no Flutter imports. This module encodes the client side
// of the server wire contract. Everything downstream (create/append/status/
// cancel) builds on these constants and the structured-dictionary serializer.

import 'dart:convert';

import 'package:immich_mobile/domain/models/asset/asset_metadata.model.dart';

const int rufhInteropVersion = 6; // pinned; v6 => upload-complete + application/partial-upload PATCH
const int rufhDefaultPieceSize = 85 * 1024 * 1024; // 85 MiB
const String rufhPatchContentType = 'application/partial-upload';

// Header names (exact strings, lowercase, per the wire).
const String hInteropVersion = 'upload-draft-interop-version';
const String hUploadLength = 'upload-length';
const String hUploadOffset = 'upload-offset';
// RUFH-FIX [step 115]: the caller's current offset on a truncate request. The
// server answers 409 when it disagrees with the file's actual size (issue #168).
const String hUploadExpectedOffset = 'x-immich-upload-expected-offset';
const String hUploadComplete = 'upload-complete';
const String hReprDigest = 'repr-digest';
const String hAssetData = 'x-immich-asset-data';
const String hContentType = 'content-type';
const String hLocation = 'location';
const String hRetryAfter = 'retry-after';

// RUFH-FIX [step 112]: checksum-mismatch recovery opt-in. An append PATCH sends
// this structured-boolean true only when the server advertises the matching
// `resume-recover=?1` capability; the server then keeps a checksum-mismatched
// upload instead of deleting it. Absent, the server keeps today's delete.
const String hUploadResume = 'x-immich-upload-resume';
const String vUploadResumeOptIn = '?1';

// RUFH-FIX [step 125]: marks a legacy POST /assets that is a real RUFH fallback
// (the resumable start answered "not supported"), so the server counts protocol
// mismatches only. A stock upload that never tried RUFH is the normal path and
// carries no header.
const String hUploadFallback = 'x-immich-upload-fallback';
const String vUploadFallbackNotSupported = 'not-supported';

/// Largest single PATCH the client will send. Bounded by the server's advertised
/// `max-append-size` (S1 default 100 MiB): 85 MiB leaves headroom under the
/// tunnel's 100 MB body cap while keeping the number of requests low. Part size
/// does not set the loss on a cut — the server writes bytes as they arrive and a
/// resumed upload continues from the file size it reports — so a large part costs
/// nothing extra when the connection drops. The caller clamps the final piece to
/// the remaining byte count.
int pieceSize(int? serverMaxAppendSize) {
  final cap = serverMaxAppendSize;
  if (cap != null && cap > 0 && cap < rufhDefaultPieceSize) {
    return cap;
  }
  return rufhDefaultPieceSize;
}

// RUFH-FIX [step 129]: bounded adaptive piece size (issue #165). A fixed 85 MiB
// piece is cut at every piece on a link too slow to push it inside the edge's
// patience; offsets advance but throughput stays below the link rate. The
// sizer halves on local evidence of a bad link and grows back after four
// clean pieces, bounded by the 1 MiB floor and the server cap.
const int rufhMinPieceSize = 1 * 1024 * 1024; // 1 MiB
const Duration rufhSlowPiece = Duration(seconds: 60);

/// Holds `(current, cleanStreak, ceiling)` for one worker. Pure state: the
/// caller supplies the evidence (a cut, a slow piece, a fresh cap).
class RufhPieceSizer {
  RufhPieceSizer({required int start, required int ceiling, this.floor = rufhMinPieceSize, this.growAfter = 4})
    : _ceiling = ceiling,
      _current = _clampTo(start, ceiling, floor);

  /// The floor is [floor], or the ceiling itself when the server advertises a
  /// smaller cap (a one-byte cap stays usable).
  static int _clampTo(int value, int ceiling, int floor) {
    final lower = floor < ceiling ? floor : ceiling;
    if (value < lower) {
      return lower;
    }
    return value > ceiling ? ceiling : value;
  }

  final int floor;
  final int growAfter;
  int _current;
  int _ceiling;
  int _cleanStreak = 0;

  int get current => _current;
  int get ceiling => _ceiling;

  /// A transport cut or a slow piece: halve, never below the floor.
  /// RUFH-FIX [step 171]: halve [sent], the piece that just failed, when it was
  /// shorter than the limit (a file's last piece); halving the limit alone
  /// could leave it above that piece and resend it whole (issue #186).
  void shrink({int? sent}) {
    final base = sent != null && sent < _current ? sent : _current;
    _current = _clampTo(base ~/ 2, _ceiling, floor);
    _cleanStreak = 0;
  }

  /// An accepted piece with neither a cut nor a slow wait. Four in a row
  /// grow the piece back towards the cap.
  /// RUFH-FIX [step 174]: by half, not double, so a link that just needed a
  /// shrink is not sent straight back to the size that was cut (issue #189).
  void recordCleanPiece() {
    if (++_cleanStreak < growAfter) {
      return;
    }
    _cleanStreak = 0;
    _current = _clampTo(_current + _current ~/ 2, _ceiling, floor);
  }

  /// The advertised cap moved (a 413 or a fresh capability read).
  void clampCeiling(int ceiling) {
    _ceiling = ceiling;
    _current = _clampTo(_current, ceiling, floor);
  }
}

/// `sha=:<base64 sha1>:` — RFC 9651 byte-sequence digest.
String toReprDigest(String base64Sha1) => 'sha=:$base64Sha1:';

/// JSON with every non-ASCII character escaped as `\uXXXX` (a surrogate pair
/// above U+FFFF), so the result fits an RFC 9651 sf-string. `jsonEncode` writes
/// non-ASCII as-is, which the server's dictionary parser refuses.
String asciiJsonEncode(Object? value) {
  final out = StringBuffer();
  for (final rune in jsonEncode(value).runes) {
    if (rune < 0x80) {
      out.writeCharCode(rune);
    } else if (rune <= 0xFFFF) {
      out.write('\\u${rune.toRadixString(16).padLeft(4, '0')}');
    } else {
      final offset = rune - 0x10000;
      final high = 0xD800 + (offset >> 10);
      final low = 0xDC00 + (offset & 0x3FF);
      out
        ..write('\\u${high.toRadixString(16).padLeft(4, '0')}')
        ..write('\\u${low.toRadixString(16).padLeft(4, '0')}');
    }
  }
  return out.toString();
}

/// The `x-immich-asset-data` RFC 9651 structured Dictionary members.
class RufhAssetData {
  const RufhAssetData({
    required this.deviceAssetId,
    required this.deviceId,
    required this.filename,
    required this.fileCreatedAt, // ISO 8601 UTC string
    required this.fileModifiedAt, // ISO 8601 UTC string
    this.isFavorite,
    this.livePhotoVideoId,
    this.iCloudId,
    this.visibility,
    this.metadata,
  });

  final String deviceAssetId;
  final String deviceId;
  final String filename;
  final String fileCreatedAt;
  final String fileModifiedAt;
  final bool? isFavorite;
  final String? livePhotoVideoId;
  final String? iCloudId;

  /// Asset visibility at creation, e.g. `hidden` for a live photo's motion
  /// video, as the legacy upload sends it. Omitted when null. A server that
  /// does not know the member ignores it (issue #153).
  final String? visibility;

  /// The `mobile-app` items, as the legacy upload's `metadata` field carries
  /// them; encoded as a JSON array inside one sf-string member. Omitted when
  /// null, which is every Android upload (issue #69).
  final List<RemoteAssetMetadataItem>? metadata;

  String toStructuredDictionary() {
    final metadata = this.metadata; // local: a public field does not promote
    final members = <String>[
      _sfString('device-asset-id', deviceAssetId),
      _sfString('device-id', deviceId),
      _sfString('filename', Uri.encodeComponent(filename)),
      _sfString('file-created-at', fileCreatedAt),
      _sfString('file-modified-at', fileModifiedAt),
      if (isFavorite != null) 'is-favorite=${isFavorite! ? "?1" : "?0"}',
      if (livePhotoVideoId != null) _sfString('live-photo-video-id', livePhotoVideoId!),
      if (iCloudId != null) _sfString('icloud-id', iCloudId!),
      if (visibility != null) _sfString('visibility', visibility!),
      if (metadata != null && metadata.isNotEmpty) _sfString('metadata', asciiJsonEncode(metadata)),
    ];
    return members.join(', ');
  }

  static String _sfString(String key, String value) =>
      '$key="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"';
}
