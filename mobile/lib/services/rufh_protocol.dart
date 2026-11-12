// Resumable-upload (RUFH) protocol constants and wire helpers.
//
// Pure Dart, no I/O and no Flutter imports. The server wire contract is
// documented in `rufh-notes/RUFH-PROTOCOL-SPEC.md`; this module encodes the
// client side of it. Everything downstream (create/append/status/cancel) builds
// on these constants and the structured-dictionary serializer.

const int rufhInteropVersion = 6; // pinned; v6 => upload-complete + application/partial-upload PATCH
const int rufhDefaultPieceSize = 85 * 1024 * 1024; // 85 MiB
const String rufhPatchContentType = 'application/partial-upload';

// Header names (exact strings, lowercase, per the wire).
const String hInteropVersion = 'upload-draft-interop-version';
const String hUploadLength = 'upload-length';
const String hUploadOffset = 'upload-offset';
// RUFH-FIX [step 115]: the caller's current offset on a truncate request. The
// server answers 409 when it disagrees with the file's actual size (issue #40).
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

/// `sha=:<base64 sha1>:` — RFC 9651 byte-sequence digest.
String toReprDigest(String base64Sha1) => 'sha=:$base64Sha1:';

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
  /// does not know the member ignores it (issue #25).
  final String? visibility;

  String toStructuredDictionary() {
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
    ];
    return members.join(', ');
  }

  static String _sfString(String key, String value) =>
      '$key="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"';
}
