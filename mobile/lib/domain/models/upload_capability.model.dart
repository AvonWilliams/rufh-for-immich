/// The upload mode supported by the connected server.
enum UploadCapabilityMode { rufh, legacy }

/// The upload capability of the connected server, detected at runtime and
/// persisted as a JSON string in the `Store`.
class UploadCapability {
  const UploadCapability({required this.mode, this.maxAppendSize, this.resumeRecover = false});

  /// How uploads are handled for the connected server.
  final UploadCapabilityMode mode;

  /// The largest accepted PATCH size in bytes, when [mode] is
  /// [UploadCapabilityMode.rufh]. `null` for legacy servers or when the server
  /// did not advertise a `max-append-size`.
  final int? maxAppendSize;

  /// Whether the server advertised `resume-recover=?1`, so an append PATCH may
  /// ask it to keep a checksum-mismatched upload for recovery. `false` for
  /// legacy servers, old RUFH servers and malformed tokens.
  final bool resumeRecover;

  factory UploadCapability.fromJson(Map<String, dynamic> json) {
    return UploadCapability(
      mode: UploadCapabilityMode.values.byName(json['mode'] as String),
      maxAppendSize: json['maxAppendSize'] as int?,
      // RUFH-FIX [step 112]: a value stored before this field existed has no
      // key, which must deserialize to false.
      resumeRecover: json['resumeRecover'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {'mode': mode.name, 'maxAppendSize': maxAppendSize, 'resumeRecover': resumeRecover};
}
