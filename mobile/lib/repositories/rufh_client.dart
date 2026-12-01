import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/infrastructure/repositories/network.repository.dart';
import 'package:immich_mobile/services/rufh_protocol.dart';
import 'package:logging/logging.dart';

/// Outcome of a resumable-upload HTTP call. One status per server answer plus
/// `failure` for anything else or a network error.
enum RufhStatus {
  created, // 201, upload created, offset 0
  incomplete, // 409, an upload already exists -> resume at offset
  appended, // 204, PATCH not final
  completed, // 200 {id} / HEAD upload-complete ?1
  offsetMismatch, // 409, PATCH/truncate at wrong offset -> expected offset
  checksumMismatch, // 460, upload removed -> restart
  notFound, // 404
  alreadyCompleted, // 400 completed-upload
  truncated, // truncate 204, upload shortened to the requested offset
  targetOutOfRange, // truncate 400 other than completed-upload; restart cleanly
  inconsistentLength, // 400 inconsistent-upload-length
  quotaExceeded, // 400 quota-exceeded type, or the legacy quota message
  busy, // 503, Retry-After
  tooManyUploads, // 429, the caller is at the cap of unfinished uploads or reserved bytes
  legacyFallback, // 405
  stalled, // no body progress on a PATCH for the whole stall window
  failure, // anything else / network error
}

/// Outcome of [RufhClient.cancel]. A clean restart creates a replacement only
/// when the server reservation is `removed`; `alreadyCompleted` is terminal
/// success, and `unknown` must not create (the old reservation may survive).
enum RufhCancelResult {
  removed, // 204 / 404: the reservation is gone
  alreadyCompleted, // 400 completed-upload: the asset exists
  unknown, // any other answer, network error or timeout
}

class RufhResult {
  const RufhResult(
    this.status, {
    this.uploadId,
    this.offset,
    this.uploadLength,
    this.assetId,
    this.retryAfterSeconds,
    this.statusCode,
    this.detail,
  });

  final RufhStatus status;
  final String? uploadId; // last path segment of Location
  final int? offset; // Upload-Offset

  // RUFH-FIX [step 127]: the total the server holds for this upload, from the
  // HEAD answer. The worker compares it with the reservation before adopting a
  // stored id through a new endpoint (issue #173).
  final int? uploadLength; // Upload-Length
  final String? assetId; // {id} from 200
  final int? retryAfterSeconds; // from Retry-After on 503
  final int? statusCode;
  final String? detail; // problem type / message for logging
}

/// Raw-HTTP client for the resumable-upload (RUFH) endpoints. A sibling of
/// [UploadRepository]; uses the shared native client so auth cookies and custom
/// headers attach automatically.
class RufhClient {
  RufhClient({
    this._httpClient,
    this.headTimeout = const Duration(seconds: 60),
    this.createTimeout = const Duration(seconds: 60),
    // RUFH-FIX [step 138]: 45 s, see appendStallTimeout (issue #164)
    this.appendStallTimeout = const Duration(seconds: 45),
  });

  final http.Client? _httpClient;

  // RUFH #163: a PATCH has no whole-request timeout. The server has no
  // request ceiling since immich `0d5f7095b`, so a piece that keeps making
  // progress must be allowed to finish however slow the link; a stall is
  // bounded by the transport (60 s read/write) and the server idle timer
  // (30 s), both of which end the request without a cap on total duration.

  /// Ceiling on a single HEAD status query (A6). Long, because a HEAD can
  /// legitimately block for the whole finalisation (20 s+ on a large re-hash).
  /// A timeout maps to `failure`, which the worker retries ("retry, never
  /// failed").
  final Duration headTimeout;

  /// Ceiling on a single create (issue #155). A create sends no bytes and is
  /// short on the server; only a stalled proxy or database makes it long. A
  /// timeout maps to `failure`; if the server did create the upload, the next
  /// run's create answers 409 with its address and resumes it.
  final Duration createTimeout;

  // RUFH-FIX [step 128]: no-body-progress window on an append (issue #164).
  // A middlebox can keep accepting bytes while the server stops committing
  // them, so neither the transport timeouts nor the server idle timer fire.
  // The only local signal is the request body no longer being pulled; the
  // timer is fed by each 64 KiB body chunk and disarmed once the whole body is
  // out, so a slow response or final re-hash is never aborted.
  // RUFH-FIX [step 138]: 45 s (was 120 s), set by the owner on 2026-11-12. It
  // sits above the server idle cut (30 s), so on a plain stall the server
  // usually answers first, and below the transport write timeout (60 s) and the
  // Cloudflare edge cut (~100 s), so the app gets its own clean `stalled` (keep
  // the upload, resume on the next run) before a raw transport error or a 524.
  // A link that keeps moving, however slowly, never trips it.
  final Duration appendStallTimeout;
  final Logger _logger = Logger('RufhClient');

  // RUFH-FIX [step 132]: one cancel signal per caller future, keyed weakly so a
  // finished run does not keep its future alive. Appends in a run share it
  // instead of adding a listener per PATCH that is never removed.
  final Expando<_CancelSignal> _cancelSignals = Expando<_CancelSignal>('rufh.cancel');

  _CancelSignal _cancelSignalFor(Future<void> caller) {
    final existing = _cancelSignals[caller];
    if (existing != null) {
      return existing;
    }
    final signal = _CancelSignal();
    _cancelSignals[caller] = signal;
    unawaited(caller.whenComplete(signal.cancel));
    return signal;
  }

  http.Client get _client => _httpClient ?? NetworkRepository.client;

  String get _endpoint => Store.get(StoreKey.serverEndpoint);

  /// Starts a resumable upload with an empty body. The first bytes go via
  /// [append]; the server's 201 `Upload-Offset` is hard-coded to 0.
  Future<RufhResult> create({
    required int totalBytes,
    required String base64Sha1,
    required RufhAssetData assetData,
    Future<void>? abortTrigger,
  }) async {
    final timeout = _AbortOrTimeout(abortTrigger, createTimeout);
    final request = http.AbortableRequest('POST', Uri.parse('$_endpoint/upload'), abortTrigger: timeout.trigger)
      ..headers[hUploadLength] = '$totalBytes'
      ..headers[hInteropVersion] = '$rufhInteropVersion'
      ..headers[hUploadComplete] = '?0'
      ..headers[hReprDigest] = toReprDigest(base64Sha1)
      ..headers[hAssetData] = assetData.toStructuredDictionary();

    try {
      final response = await _client.send(request).timeout(createTimeout);
      timeout.dispose();
      final status = response.statusCode;
      final headers = response.headers;
      final location = headers[hLocation];
      final uploadId = location == null ? null : Uri.parse(location).pathSegments.last;
      final offset = _parseInt(headers[hUploadOffset]);

      switch (status) {
        case 201:
          return RufhResult(RufhStatus.created, uploadId: uploadId, offset: offset ?? 0);
        case 409:
          // Drain the problem+json body so the pooled connection is reused; a
          // resume hits this path every time an unfinished upload exists.
          await response.stream.drain();
          return RufhResult(RufhStatus.incomplete, uploadId: uploadId, offset: offset);
        case 200:
          return RufhResult(
            RufhStatus.completed,
            assetId: _parseAssetId(await response.stream.bytesToString()),
            uploadId: uploadId,
          );
        case 400:
          return _map400(await response.stream.bytesToString());
        case 460:
          // RUFH-FIX [step 114]: a kept checksum-mismatched upload answers with
          // the authoritative size in Upload-Offset; a stripped header stays
          // null so the worker never acts on a locally computed offset.
          await response.stream.drain();
          return RufhResult(RufhStatus.checksumMismatch, statusCode: 460, offset: _parseInt(headers[hUploadOffset]));
        case 503:
          await response.stream.drain();
          return RufhResult(
            RufhStatus.busy,
            retryAfterSeconds: _parseRetryAfter(headers[hRetryAfter]),
            statusCode: status,
          );
        case 429:
          // RUFH-FIX [#121]: the caller holds the maximum number of unfinished
          // uploads or reserved bytes. Nothing was written; the answer clears
          // once old reservations age out, so the item is deferred, not failed.
          await response.stream.drain();
          return const RufhResult(RufhStatus.tooManyUploads, statusCode: 429);
        case 404:
        case 405:
          // A create cannot hit an existing upload, so 404 here means the
          // server has no upload route (stock server, issue #146), like 405.
          await response.stream.drain();
          return RufhResult(RufhStatus.legacyFallback, statusCode: status);
        default:
          await response.stream.drain();
          return RufhResult(RufhStatus.failure, statusCode: status);
      }
    } on http.RequestAbortedException {
      timeout.dispose();
      if (timeout.timedOut) {
        return RufhResult(RufhStatus.failure, detail: 'Create timed out after ${createTimeout.inSeconds}s');
      }
      rethrow;
    } on TimeoutException {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: 'Create timed out after ${createTimeout.inSeconds}s');
    } on http.ClientException catch (error) {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: error.toString());
    }
  }

  /// Finds the id of the user's existing asset with this checksum through the
  /// standard bulk-upload check, so a resumable create that the server answers
  /// "already uploaded" gets the same result as the legacy upload's duplicate
  /// (issue #150). Returns null when none is found or the request fails.
  Future<String?> findExistingAsset(String base64Sha1, {Future<void>? abortTrigger}) async {
    final request =
        http.AbortableRequest('POST', Uri.parse('$_endpoint/assets/bulk-upload-check'), abortTrigger: abortTrigger)
          ..headers['content-type'] = 'application/json'
          ..body = jsonEncode({
            'assets': [
              {'id': 'rufh', 'checksum': base64Sha1},
            ],
          });
    try {
      final response = await http.Response.fromStream(await _client.send(request).timeout(headTimeout));
      if (response.statusCode != 200) {
        return null;
      }
      final results = (jsonDecode(response.body) as Map<String, dynamic>)['results'] as List<dynamic>;
      final result = results.first as Map<String, dynamic>;
      final assetId = result['assetId'] as String?;
      if (result['action'] != 'reject' || result['reason'] != 'duplicate' || assetId == null) {
        return null;
      }
      // The server's duplicate decision only counts uploaded assets; the bulk
      // check may answer with an external-library asset of the same checksum.
      final asset = await http.Response.fromStream(
        await _client
            .send(http.AbortableRequest('GET', Uri.parse('$_endpoint/assets/$assetId'), abortTrigger: abortTrigger))
            .timeout(headTimeout),
      );
      if (asset.statusCode != 200 || (jsonDecode(asset.body) as Map<String, dynamic>)['libraryId'] != null) {
        return null;
      }
      return assetId;
    } on http.RequestAbortedException {
      rethrow;
    } catch (error) {
      _logger.warning('upload.duplicate lookup failed: $error');
      return null;
    }
  }

  /// Appends one piece at [offset] into the upload. Reads only the piece's
  /// bytes (`File.openRead(start, end + 1)`), so peak memory is one piece.
  Future<RufhResult> append({
    required String uploadId,
    required int offset, // == start; the Upload-Offset header value
    required File file,
    required int start,
    required int end, // inclusive
    required bool isLast,
    // RUFH-FIX [step 113]: opt in to keeping a checksum-mismatched upload.
    // Defaults to false so every existing caller behaves exactly as before.
    bool resumeRecover = false,
    Future<void>? abortTrigger,
    void Function(int bytes, int totalBytes)? onProgress,
  }) async {
    final total = end - start + 1;
    final cancelSignal = abortTrigger == null ? null : _cancelSignalFor(abortTrigger);
    // The empty completing PATCH has no body to watch, so it is never armed.
    final watchdog = total > 0 ? _StallWatchdog(cancelSignal, appendStallTimeout) : null;
    final request = RufhProgressStreamedRequest(
      'PATCH',
      Uri.parse('$_endpoint/upload/$uploadId'),
      abortTrigger: watchdog?.trigger ?? abortTrigger,
      onProgress: onProgress,
      onChunk: watchdog == null
          ? null
          : (bytes, totalBytes) {
              if (bytes >= totalBytes) {
                watchdog.disarm();
              } else {
                watchdog.reset();
              }
            },
    )..contentLength = total;
    request.headers
      ..[hContentType] = rufhPatchContentType
      ..[hInteropVersion] = '$rufhInteropVersion'
      ..[hUploadOffset] = '$offset'
      ..[hUploadComplete] = isLast ? '?1' : '?0';
    if (resumeRecover) {
      request.headers[hUploadResume] = vUploadResumeOptIn;
    }

    // Stream the range into the sink, then close it. openRead's end is
    // exclusive, so pass end + 1 to cover the inclusive range. The close is
    // not awaited; `send` reads the stream while the file is still feeding it.
    unawaited(
      request.sink
          .addStream(file.openRead(start, end + 1))
          .then((_) => request.sink.close(), onError: (_) => request.sink.close()),
    );

    try {
      final response = await _client.send(request);
      final status = response.statusCode;
      final headers = response.headers;

      switch (status) {
        case 204:
          await response.stream.drain();
          return RufhResult(RufhStatus.appended, uploadId: uploadId, offset: _parseInt(headers[hUploadOffset]));
        case 200:
          return RufhResult(
            RufhStatus.completed,
            assetId: _parseAssetId(await response.stream.bytesToString()),
            uploadId: uploadId,
          );
        case 409:
          await response.stream.drain();
          return RufhResult(RufhStatus.offsetMismatch, uploadId: uploadId, offset: _parseInt(headers[hUploadOffset]));
        case 400:
          return _map400(await response.stream.bytesToString());
        case 460:
          // RUFH-FIX [step 114]: a kept checksum-mismatched upload answers with
          // the authoritative size in Upload-Offset; a stripped header stays
          // null so the worker never acts on a locally computed offset.
          await response.stream.drain();
          return RufhResult(RufhStatus.checksumMismatch, statusCode: 460, offset: _parseInt(headers[hUploadOffset]));
        case 404:
          await response.stream.drain();
          return const RufhResult(RufhStatus.notFound, statusCode: 404);
        case 503:
          await response.stream.drain();
          return RufhResult(
            RufhStatus.busy,
            retryAfterSeconds: _parseRetryAfter(headers[hRetryAfter]),
            statusCode: status,
          );
        case 405:
          await response.stream.drain();
          return const RufhResult(RufhStatus.legacyFallback, statusCode: 405);
        default:
          await response.stream.drain();
          return RufhResult(RufhStatus.failure, statusCode: status);
      }
    } on http.RequestAbortedException {
      // RUFH-FIX [step 132]: a caller cancel that lands after the stall timer
      // already fired is still a cancel, not a stall.
      if (cancelSignal?.cancelled ?? false) {
        rethrow;
      }
      if (watchdog?.stalled ?? false) {
        _logger.warning(
          'upload.append uploadId=$uploadId stalled: no body progress for ${appendStallTimeout.inSeconds}s',
        );
        return RufhResult(
          RufhStatus.stalled,
          detail: 'PATCH stalled: no request progress for ${appendStallTimeout.inSeconds}s',
        );
      }
      // RUFH #163: only a caller cancel reaches here; there is no
      // append timeout to map to a failure.
      rethrow;
    } on http.ClientException catch (error) {
      return RufhResult(RufhStatus.failure, detail: error.toString());
    } finally {
      watchdog?.dispose();
    }
  }

  /// Reads the server's committed offset and completeness. A completed upload
  /// answers 204 with `upload-complete: ?1` and the full offset.
  Future<RufhResult> getOffset({required String uploadId, Future<void>? abortTrigger}) async {
    final timeout = _AbortOrTimeout(abortTrigger, headTimeout);
    final request = http.AbortableRequest(
      'HEAD',
      Uri.parse('$_endpoint/upload/$uploadId'),
      abortTrigger: timeout.trigger,
    )..headers[hInteropVersion] = '$rufhInteropVersion';

    try {
      final response = await _client.send(request).timeout(headTimeout);
      timeout.dispose();
      await response.stream.drain();
      final status = response.statusCode;
      final headers = response.headers;

      switch (status) {
        case 204:
          final offset = _parseInt(headers[hUploadOffset]);
          final complete = headers[hUploadComplete] == '?1';
          return RufhResult(
            complete ? RufhStatus.completed : RufhStatus.appended,
            uploadId: uploadId,
            offset: offset,
            uploadLength: _parseInt(headers[hUploadLength]),
          );
        case 404:
          return const RufhResult(RufhStatus.notFound, statusCode: 404);
        case 400:
          return const RufhResult(RufhStatus.alreadyCompleted, statusCode: 400);
        case 503:
          return RufhResult(
            RufhStatus.busy,
            retryAfterSeconds: _parseRetryAfter(headers[hRetryAfter]),
            statusCode: status,
          );
        case 405:
          // Same as create and append: something in front of the server does
          // not allow the upload route (issue #154). The server never sends 405,
          // and in maintenance mode it answers 404.
          return const RufhResult(RufhStatus.legacyFallback, statusCode: 405);
        default:
          return RufhResult(RufhStatus.failure, statusCode: status);
      }
    } on http.RequestAbortedException {
      timeout.dispose();
      if (timeout.timedOut) {
        return RufhResult(RufhStatus.failure, detail: 'HEAD timed out after ${headTimeout.inSeconds}s');
      }
      rethrow;
    } on TimeoutException {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: 'HEAD timed out after ${headTimeout.inSeconds}s');
    } on http.ClientException catch (error) {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: error.toString());
    }
  }

  /// Shortens a kept partial upload to [target]. [expected] is the caller's
  /// current offset; the server answers 409 with the authoritative offset when
  /// the two disagree. Bodyless and bounded by [headTimeout], like [cancel].
  Future<RufhResult> truncate({
    required String uploadId,
    required int target,
    required int expected,
    Future<void>? abortTrigger,
  }) async {
    final timeout = _AbortOrTimeout(abortTrigger, headTimeout);
    final request =
        http.AbortableRequest('POST', Uri.parse('$_endpoint/upload/$uploadId/truncate'), abortTrigger: timeout.trigger)
          ..headers['content-length'] = '0'
          ..headers[hInteropVersion] = '$rufhInteropVersion'
          ..headers[hUploadOffset] = '$target'
          ..headers[hUploadExpectedOffset] = '$expected';

    try {
      final response = await _client.send(request).timeout(headTimeout);
      timeout.dispose();
      final status = response.statusCode;
      final headers = response.headers;

      switch (status) {
        case 204:
          await response.stream.drain();
          return RufhResult(RufhStatus.truncated, offset: _parseInt(headers[hUploadOffset]), statusCode: status);
        case 409:
          // The header is the authoritative offset at response time; the client
          // never substitutes a locally computed value (issue #168).
          await response.stream.drain();
          return RufhResult(RufhStatus.offsetMismatch, offset: _parseInt(headers[hUploadOffset]), statusCode: status);
        case 400:
          final type = _problemType(await response.stream.bytesToString());
          if (type == 'completed-upload') {
            return const RufhResult(RufhStatus.alreadyCompleted, statusCode: 400);
          }
          // RUFH-FIX [step 115]: any other 400 (the server's target-out-of-range
          // or an unexpected contract violation) restarts cleanly, never retries.
          return RufhResult(RufhStatus.targetOutOfRange, statusCode: 400, detail: type);
        case 404:
          await response.stream.drain();
          return const RufhResult(RufhStatus.notFound, statusCode: 404);
        case 503:
          await response.stream.drain();
          return RufhResult(
            RufhStatus.busy,
            retryAfterSeconds: _parseRetryAfter(headers[hRetryAfter]),
            statusCode: status,
          );
        default:
          await response.stream.drain();
          return RufhResult(RufhStatus.failure, statusCode: status);
      }
    } on http.RequestAbortedException {
      timeout.dispose();
      if (timeout.timedOut) {
        return RufhResult(RufhStatus.failure, detail: 'Truncate timed out after ${headTimeout.inSeconds}s');
      }
      rethrow;
    } on TimeoutException {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: 'Truncate timed out after ${headTimeout.inSeconds}s');
    } on http.ClientException catch (error) {
      timeout.dispose();
      return RufhResult(RufhStatus.failure, detail: error.toString());
    }
  }

  /// Releases the server's reservation and reports whether it is safe to
  /// create a replacement. A missing upload (404) and an already-completed one
  /// (400 `completed-upload`) are both sound end states, but only `removed`
  /// permits a clean restart. Bounded by [headTimeout] (issue #155): the server
  /// makes a DELETE wait for the same upload lock as a HEAD, and a timeout is
  /// logged like a network error. A caller abort still rethrows, as before.
  Future<RufhCancelResult> cancel({required String uploadId, Future<void>? abortTrigger}) async {
    final timeout = _AbortOrTimeout(abortTrigger, headTimeout);
    final request = http.AbortableRequest(
      'DELETE',
      Uri.parse('$_endpoint/upload/$uploadId'),
      abortTrigger: timeout.trigger,
    );
    try {
      final response = await _client.send(request).timeout(headTimeout);
      timeout.dispose();
      final status = response.statusCode;
      if (status == 204 || status == 404) {
        await response.stream.drain();
        return RufhCancelResult.removed;
      }
      if (status == 400) {
        // The problem type is authoritative; status code alone cannot tell an
        // already-completed upload from any other rejected delete.
        final type = _problemType(await response.stream.bytesToString());
        return type == 'completed-upload' ? RufhCancelResult.alreadyCompleted : RufhCancelResult.unknown;
      }
      await response.stream.drain();
      return RufhCancelResult.unknown;
    } on http.RequestAbortedException {
      timeout.dispose();
      if (!timeout.timedOut) {
        rethrow;
      }
      _logger.warning('Cancel of upload $uploadId timed out after ${headTimeout.inSeconds}s');
      return RufhCancelResult.unknown;
    } on TimeoutException {
      timeout.dispose();
      _logger.warning('Cancel of upload $uploadId timed out after ${headTimeout.inSeconds}s');
      return RufhCancelResult.unknown;
    } on http.ClientException catch (error) {
      timeout.dispose();
      _logger.warning('Failed to cancel upload $uploadId', error);
      return RufhCancelResult.unknown;
    }
  }

  RufhResult _map400(String body) {
    final type = _problemType(body);
    if (type == 'completed-upload') {
      return const RufhResult(RufhStatus.alreadyCompleted, statusCode: 400);
    }
    if (type == 'inconsistent-upload-length') {
      return const RufhResult(RufhStatus.inconsistentLength, statusCode: 400);
    }
    // The problem type is authoritative; old servers send only the message.
    // Both must stop the backup run (issues #151, #160).
    if (type != null && type.endsWith('quota-exceeded')) {
      return const RufhResult(RufhStatus.quotaExceeded, statusCode: 400);
    }
    final message = _message(body);
    if (message == 'Quota has been exceeded!') {
      return const RufhResult(RufhStatus.quotaExceeded, statusCode: 400);
    }
    // Keep any other server message, as the legacy upload does.
    return RufhResult(RufhStatus.failure, statusCode: 400, detail: message);
  }

  static String? _message(String body) {
    try {
      return (jsonDecode(body) as Map<String, dynamic>)['message'] as String?;
    } catch (_) {
      return null;
    }
  }

  static String? _parseAssetId(String body) {
    try {
      return (jsonDecode(body) as Map<String, dynamic>)['id'] as String?;
    } catch (_) {
      return null;
    }
  }

  static String? _problemType(String body) {
    try {
      final type = (jsonDecode(body) as Map<String, dynamic>)['type'] as String?;
      final hash = type?.indexOf('#');
      return hash == null ? type : type!.substring(hash + 1);
    } catch (_) {
      return null;
    }
  }

  static int? _parseInt(String? value) => value == null ? null : int.tryParse(value);

  static int? _parseRetryAfter(String? value) {
    final seconds = _parseInt(value);
    if (seconds == null || seconds < 0) {
      return null;
    }
    // An explicit zero (or sub-second) delay turns a busy retry into a hot loop
    // (issue #158); a missing header still falls back to the caller's default.
    return seconds < 1 ? 1 : seconds;
  }
}

/// A [http.StreamedRequest] that supports abortion and reports upload progress
/// per byte chunk, mirroring `ProgressMultipartRequest.finalize()`.
class RufhProgressStreamedRequest extends http.StreamedRequest with http.Abortable {
  RufhProgressStreamedRequest(super.method, super.url, {this.abortTrigger, this.onProgress, this.onChunk});

  @override
  final Future<void>? abortTrigger;

  final void Function(int bytes, int totalBytes)? onProgress;

  /// Internal per-chunk hook for the stall watchdog. Installed even when the
  /// caller passed no [onProgress], which is the common case.
  final void Function(int bytes, int totalBytes)? onChunk;

  @override
  http.ByteStream finalize() {
    final byteStream = super.finalize();
    if (onProgress == null && onChunk == null) {
      return byteStream;
    }

    final total = contentLength ?? 0;
    var bytes = 0;
    final stream = byteStream.transform(
      StreamTransformer.fromHandlers(
        handleData: (List<int> data, EventSink<List<int>> sink) {
          bytes += data.length;
          onProgress?.call(bytes, total);
          onChunk?.call(bytes, total);
          sink.add(data);
        },
      ),
    );
    return http.ByteStream(stream);
  }
}

/// Composes the caller's abort trigger with a no-body-progress timer.
///
/// Every body chunk resets the window; once the whole body is out the timer is
/// disarmed for good, so a slow response or final re-hash is never aborted.
/// A completion caused by the caller is never reported as [stalled].
class _StallWatchdog {
  _StallWatchdog(this._caller, this._timeout) {
    _arm();
    final caller = _caller;
    if (caller != null) {
      _callerListener = _onCallerCancel;
      caller.addListener(_callerListener!);
    }
  }

  final Duration _timeout;
  final Completer<void> _completer = Completer<void>();
  Timer? _timer;
  bool _stalled = false;
  bool _disarmed = false;
  _CancelSignal? _caller;
  void Function()? _callerListener;

  Future<void> get trigger => _completer.future;
  bool get stalled => _stalled;

  void _arm() {
    _timer?.cancel();
    _timer = Timer(_timeout, () {
      if (!_completer.isCompleted) {
        _stalled = true;
        _completer.complete();
      }
    });
  }

  /// A body chunk moved: restart the window.
  void reset() {
    if (_disarmed || _completer.isCompleted) {
      return;
    }
    _arm();
  }

  /// The whole body is out: never abort the wait for the response.
  void disarm() {
    _disarmed = true;
    _timer?.cancel();
  }

  void _onCallerCancel() {
    if (!_completer.isCompleted) {
      _timer?.cancel();
      _completer.complete();
    }
  }

  void dispose() {
    // RUFH-FIX [step 132]: disarm for good and drop the caller listener. The
    // request stream can still deliver a chunk after the append returned, and
    // that chunk must not re-arm a timer nobody will cancel.
    _disarmed = true;
    _timer?.cancel();
    final listener = _callerListener;
    if (listener != null) {
      _caller?.removeListener(listener);
    }
    _caller = null;
    _callerListener = null;
  }
}

/// RUFH-FIX [step 132]: the caller's cancel trigger, forwarded to every append
/// of a run through one shared registration.
class _CancelSignal {
  final List<void Function()> _listeners = [];
  bool _cancelled = false;

  bool get cancelled => _cancelled;

  void addListener(void Function() listener) {
    if (_cancelled) {
      listener();
      return;
    }
    _listeners.add(listener);
  }

  void removeListener(void Function() listener) => _listeners.remove(listener);

  void cancel() {
    if (_cancelled) {
      return;
    }
    _cancelled = true;
    final listeners = List.of(_listeners);
    _listeners.clear();
    for (final listener in listeners) {
      listener();
    }
  }
}

/// Arms a request to abort on either a user [abortTrigger] or a [timeout],
/// whichever fires first, and reports whether the timeout (not the user) won.
/// The trigger is handed to the request at construction so an aborting client
/// actually stops the socket instead of leaving it streaming after a timeout.
class _AbortOrTimeout {
  _AbortOrTimeout(Future<void>? abortTrigger, Duration timeout) {
    _timer = Timer(timeout, () {
      if (!_completer.isCompleted) {
        _timedOut = true;
        _completer.complete();
      }
    });
    if (abortTrigger != null) {
      unawaited(
        abortTrigger.whenComplete(() {
          if (!_completer.isCompleted) {
            _timer.cancel();
            _completer.complete();
          }
        }),
      );
    }
  }

  late final Timer _timer;
  final Completer<void> _completer = Completer<void>();
  bool _timedOut = false;

  Future<void> get trigger => _completer.future;
  bool get timedOut => _timedOut;

  /// Cancels the timeout timer once the response has arrived, so a completed
  /// request is never aborted late.
  void dispose() {
    if (_timer.isActive) {
      _timer.cancel();
    }
  }
}
