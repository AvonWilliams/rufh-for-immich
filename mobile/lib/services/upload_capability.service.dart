import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/models/upload_capability.model.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/network.repository.dart';
import 'package:logging/logging.dart';

/// Detects and caches whether the connected server supports resumable uploads
/// (RUFH). The decision is persisted as a JSON string under
/// [StoreKey.uploadCapability].
class UploadCapabilityService {
  UploadCapabilityService({this._client});

  final http.Client? _client;
  final Logger _logger = Logger('UploadCapabilityService');

  // RUFH-FIX [step 123]: the probe sits in the awaited startup path, so it is
  // bounded to 2 s; an inconclusive probe keeps the previous decision and the
  // next startup retries.
  static const Duration _probeTimeout = Duration(seconds: 2);

  // RUFH-FIX [step 135]: a login to a changed server probes twice, once from
  // resolveAndSetEndpoint (the revalidation) and again from saveAuthInfo. The
  // revalidation marks this, and the login probe skips when it is set. Static
  // because the two sites construct their own service; a new process starts
  // unmarked, so the first probe of a session always runs.
  static bool _revalidatedInProcess = false;

  @visibleForTesting
  static void resetRevalidationMarker() => _revalidatedInProcess = false;

  http.Client get _httpClient => _client ?? NetworkRepository.client;

  /// Probes the server's `/upload` endpoint and persists the detected
  /// capability.
  ///
  /// Never throws. A failed probe (offline, timeout, 5xx) keeps the cached
  /// decision instead of overwriting it, so a transient outage cannot
  /// downgrade a known-good RUFH capability; the next startup retries.
  ///
  /// [skipIfJustRevalidated] is for the login path: pass true when a
  /// revalidation may already have probed this endpoint moments ago.
  Future<UploadCapability> detect({bool skipIfJustRevalidated = false}) async {
    final endpoint = Store.get(StoreKey.serverEndpoint, '');
    if (skipIfJustRevalidated && _revalidatedInProcess && endpoint.isNotEmpty) {
      _logger.fine('upload.capability probe skipped: endpoint revalidated already');
      return cached() ?? const UploadCapability(mode: UploadCapabilityMode.legacy);
    }
    final capability = endpoint.isEmpty
        ? const UploadCapability(mode: UploadCapabilityMode.legacy)
        : await _probe(endpoint);
    // RUFH-FIX [step 122]: a null probe means the server could not be reached
    // or answered with an error; keep the previous decision.
    if (capability == null) {
      final previous = cached();
      _logger.warning(
        'upload.capability probe failed, keeping '
        '${previous?.mode.name ?? UploadCapabilityMode.legacy.name}',
      );
      return previous ?? const UploadCapability(mode: UploadCapabilityMode.legacy);
    }
    _logger.info(
      'upload.capability mode=${capability.mode.name} maxAppendSize=${capability.maxAppendSize} '
      'resumeRecover=${capability.resumeRecover}',
    );
    await Store.put(StoreKey.uploadCapability, jsonEncode(capability.toJson()));
    return capability;
  }

  /// Re-probes after the app resolved a new endpoint. A no-op on the first
  /// connection (no stored endpoint; `saveAuthInfo` owns that probe) and when
  /// the resolved URL is unchanged, so a warm resume costs nothing.
  ///
  /// The cached decision is deliberately kept until the probe is conclusive:
  /// the motivating switch (Wi-Fi to mobile data) is exactly when a probe can
  /// fail, and deleting first would leave RUFH off for the rest of the session
  /// (issue #172). An inconclusive probe therefore keeps the previous decision,
  /// and a stale RUFH decision is safe because a stock server answers the
  /// resumable start with 404 and the upload falls back per item.
  Future<void> revalidateAfterEndpointChange(String previousEndpoint) async {
    final current = Store.get(StoreKey.serverEndpoint, '');
    if (previousEndpoint.isEmpty || previousEndpoint == current) {
      return;
    }
    _revalidatedInProcess = true;
    await detect();
  }

  /// Returns the cached capability, or `null` when absent or unparseable.
  UploadCapability? cached() {
    final raw = Store.tryGet(StoreKey.uploadCapability);
    if (raw == null) {
      return null;
    }
    try {
      return UploadCapability.fromJson(jsonDecode(raw) as Map<String, dynamic>);
    } catch (_) {
      return null;
    }
  }

  /// Stores the legacy capability. Runtime-fallback hook for later steps
  /// (e.g. a 405 or stripped headers on the upload route).
  Future<void> markLegacy() async {
    await Store.put(
      StoreKey.uploadCapability,
      jsonEncode(const UploadCapability(mode: UploadCapabilityMode.legacy).toJson()),
    );
  }

  /// Returns the probed capability, or `null` when the probe was inconclusive
  /// (network error, timeout, 5xx).
  Future<UploadCapability?> _probe(String endpoint) async {
    try {
      final request = http.Request('OPTIONS', Uri.parse('$endpoint/upload'));
      final response = await _httpClient.send(request).timeout(_probeTimeout);
      final uploadLimit = response.headers['upload-limit'];
      if (response.statusCode == 204 && uploadLimit != null) {
        return UploadCapability(
          mode: UploadCapabilityMode.rufh,
          maxAppendSize: _parseMaxAppendSize(uploadLimit),
          resumeRecover: _parseResumeRecover(uploadLimit),
        );
      }
      // RUFH-FIX [step 134]: only 404/405 say the route is absent, which is how
      // a stock server answers. Any other answer (a 5xx, an auth failure, a
      // redirect, a 204 without the header) is inconclusive: callers keep the
      // previous decision instead of downgrading to legacy on it.
      if (response.statusCode == 404 || response.statusCode == 405) {
        return const UploadCapability(mode: UploadCapabilityMode.legacy);
      }
    } catch (_) {
      // Probe failure (network error, timeout, unexpected response).
      return null;
    }
    return null;
  }

  /// Parses the `max-append-size` directive out of an `Upload-Limit` header
  /// value such as `min-size=1, max-age=3600, max-append-size=1048576`.
  int? _parseMaxAppendSize(String headerValue) {
    for (final part in headerValue.split(',')) {
      final segment = part.trim();
      final separator = segment.indexOf('=');
      if (separator == -1) {
        continue;
      }
      final key = segment.substring(0, separator).trim();
      if (key == 'max-append-size') {
        return int.tryParse(segment.substring(separator + 1).trim());
      }
    }
    return null;
  }

  // RUFH-FIX [step 112]: only the structured-boolean true enables recovery; an
  // absent, old-style or malformed value means false and never fails detection.
  /// Parses the `resume-recover` directive out of an `Upload-Limit` header
  /// value such as `min-size=1, max-age=3600, resume-recover=?1`.
  bool _parseResumeRecover(String headerValue) {
    for (final part in headerValue.split(',')) {
      final segment = part.trim();
      final separator = segment.indexOf('=');
      if (separator == -1) {
        continue;
      }
      final key = segment.substring(0, separator).trim();
      if (key == 'resume-recover') {
        return segment.substring(separator + 1).trim() == '?1';
      }
    }
    return false;
  }
}
