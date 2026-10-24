/// The upload mode supported by the connected server.
enum UploadCapabilityMode { rufh, legacy }

/// The upload capability of the connected server, detected at runtime and
/// persisted as a JSON string in the `Store`.
class UploadCapability {
  const UploadCapability({required this.mode, this.maxAppendSize});

  /// How uploads are handled for the connected server.
  final UploadCapabilityMode mode;

  /// The largest accepted PATCH size in bytes, when [mode] is
  /// [UploadCapabilityMode.rufh]. `null` for legacy servers or when the server
  /// did not advertise a `max-append-size`.
  final int? maxAppendSize;

  factory UploadCapability.fromJson(Map<String, dynamic> json) {
    return UploadCapability(
      mode: UploadCapabilityMode.values.byName(json['mode'] as String),
      maxAppendSize: json['maxAppendSize'] as int?,
    );
  }

  Map<String, dynamic> toJson() => {
    'mode': mode.name,
    'maxAppendSize': maxAppendSize,
  };
}
