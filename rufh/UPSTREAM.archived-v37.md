# RUFH — Technical Architecture and Upstream Implementation Notes

This document explains the technical architecture and design decisions behind the RUFH (Resumable Uploads for HTTP)
implementation in this Immich fork. It is written for Immich developers evaluating native resumable uploads,
contributors and independent reviewers auditing the implementation, and technically minded operators who want to see
how the protocol, database schema, and management commands fit together without reverse-engineering the diff.

The fork is maintained as a working reference implementation and practical deployment — not a permanent competitor to
Immich. For operator commands and snapshots, see [DEPLOYMENT.md](DEPLOYMENT.md); for upgrade and rollback procedures,
see [MIGRATION.md](MIGRATION.md); for the file-by-file diff against upstream Immich, see [SEPARATION.md](SEPARATION.md).

**Jump to:**
[Origin & credit](#origin-and-credit) ·
[Upload pipelines & RUFH draft](#2-two-independent-upload-pipelines) ·
[Capability discovery](#3-capability-discovery-and-client-selection) ·
[Database isolation](#4-database-isolation) ·
[Operational management](#7-operational-management) ·
[Testing safeguards](#8-testing-as-an-architectural-safeguard) ·
[Upstream integration](#9-upstream-development-considerations) ·
[Rebasing & evaluation](#10-ongoing-rebasing-and-maintenance)

## Origin and credit

The resumable upload server is the work of mertalev, developed in
[immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385). The first commit of this fork contains that
work, reapplied onto Immich v3.4.2 with conflicts resolved. Credit for the original design and implementation belongs to
mertalev.

This fork builds on that work and adds:

- The Android application's resumable upload client, plus experimental iOS client support sharing the same Dart upload
  code (Simulator-tested only).
- The separate `rufh` database schema and the way back to standard Immich.
- The `rufh-doctor` and `rufh-purge` administrative commands, along with `rufh-setup.sh` and `revert-to-immich.sh`.
- Fixes found in testing, and the test suites described in [TESTING.md](TESTING.md).

## 1. The design objective

Single-request HTTP uploads are vulnerable to reverse-proxy request-size caps, timeouts, and mobile connection drops.
RUFH adds a chunked, server-tracked resumable protocol under three core constraints:

1. Preserve Immich's existing `/api/assets` upload pathway untouched.
2. Provide a separate `/api/upload` resumable upload implementation.
3. Hand completed resumable uploads into Immich's existing asset-processing pipeline.

This lets clients adopt resumable uploads incrementally without breaking existing Immich apps, the web UI, or the CLI.

## 2. Two independent upload pipelines

The implementation deliberately separates upload handling from asset processing.

### Standard upload pathway

The existing Immich upload mechanism remains available through:

```text
POST /api/assets
```

Existing applications continue to use this endpoint without requiring any awareness of RUFH.

The standard upload pathway is not replaced or redirected by the resumable implementation.

### Resumable upload pathway

RUFH introduces separate endpoints using the `application/partial-upload` protocol, all under `/api/upload`:

| Method and path                  | Purpose                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `POST /api/upload`               | Create an upload, optionally with its first data                                  |
| `PATCH /api/upload/{id}`         | Append data at the confirmed offset                                               |
| `HEAD /api/upload/{id}`          | Read the confirmed offset                                                         |
| `DELETE /api/upload/{id}`        | Cancel the upload                                                                 |
| `POST /api/upload/{id}/truncate` | Shorten the upload to a given offset, the recovery step after a checksum mismatch |
| `OPTIONS /api/upload`            | Capability check: the server's upload limits                                      |

### How closely it follows the RUFH draft

The resumable path follows the IETF draft "Resumable Uploads for HTTP" (`draft-ietf-httpbis-resumable-upload`). The
server is built for draft interop versions 3 to 8: its end-to-end tests use versions 3 and 8, and the Android
application sends version 6, the version recent iOS releases use for their own resumable uploads. It does not reject a
later version number.

These parts are used as the draft defines them: the `Upload-Draft-Interop-Version`, `Upload-Complete`, `Upload-Offset`,
`Upload-Length` and `Upload-Limit` header fields; the HTTP/1.1-or-newer 104 interim response that gives the upload's
location; appends by `PATCH` with `application/partial-upload`; reading the offset with `HEAD`; cancelling with
`DELETE`; and the draft's two problem types, for a mismatching offset and for inconsistent lengths. HTTP/1.0 requests
skip the 104 response.

Two things are Immich's own:

- Creating an upload needs `x-immich-asset-data` (the file name, its dates and the device identifiers) and a
  `Repr-Digest` with the file's SHA-1, as Immich's standard upload needs the same details. A generic RUFH client cannot
  create an Immich asset without them. Appending, resuming, reading the offset and cancelling then follow the draft,
  apart from the checksum answer below and the differences listed at the end of this section.
- A checksum mismatch at completion is answered with status 460.

The fork's additions are optional; a client that does not know them never needs them: the `resume-recover` and `peek`
members of `Upload-Limit` (the draft has clients ignore members they do not know), the `x-immich-upload-resume`,
`x-immich-upload-expected-offset` and `x-rufh-peek` request header fields, the `X-Immich-Asset-Id` response header
field, the truncate route, and the fork's own problem types for the size, quota and unfinished-upload limits, for a
repeated creation and for an out-of-range truncate.

Known differences from the latest draft, to be corrected in a later release:

- The server answers a later interop version with that same number, where the draft has a server send the 104 only for
  a version it implements.
- The fork's own problem types are written under the address of IANA's problem type registry, where they are not
  registered.
- A 413 answer does not repeat the `Upload-Limit` header field, which the draft recommends.
- An append that carries `Content-Encoding` is not refused with 415, which the draft recommends.
- The 400 for inconsistent lengths on a start, or for a missing or invalid header, does not carry
  `Upload-Complete: ?0`, where the draft recommends it. (The 409 for a mismatching offset on an append does carry it.)

The client creates an upload, transfers data in parts and completes the upload.

The server maintains the state of unfinished uploads and allows the client to query progress and resume from the
confirmed offset.

Once the transfer is complete, the resulting file enters Immich's existing asset-processing pathway.

### Architectural separation

The separation is intentional:

| Responsibility               | Standard upload            | RUFH upload                       |
| ---------------------------- | -------------------------- | --------------------------------- |
| Upload protocol              | Existing Immich mechanism  | Resumable partial-upload protocol |
| Upload endpoint              | `/api/assets`              | Separate RUFH endpoints           |
| Upload progress              | Standard request behaviour | Server-maintained offset          |
| Interrupted transfer         | Existing client behaviour  | Resume from confirmed offset      |
| Unfinished upload management | Existing implementation    | RUFH management                   |
| Final asset processing       | Immich                     | Immich                            |

The two pipelines are independent at the upload protocol and endpoint level. They share the downstream Immich
asset-processing functionality by design.

This is an additive integration, not a replacement architecture.

## 3. Capability discovery and client selection

An important part of the implementation is that the client selects the upload method.

The RUFH-enabled application checks the server's capability when it starts and when the user logs in, not before each
upload. It sends `OPTIONS /api/upload`:

- **204 with an `Upload-Limit` header:** the application uses the resumable upload endpoints.
- **404 or 405:** the route does not exist, as on a standard Immich server. The application falls back to the standard
  Immich upload pathway.
- **Anything else** (offline, a timeout, a server error): the application keeps its previous decision. A brief outage
  therefore cannot switch a working resumable setup back to standard uploads; the next start checks again.

**Older or official Immich application:** the application does not query RUFH capability and simply uses the standard
upload mechanism.

The server accepts either upload method.

This means that installing the fork does not require users to replace all their existing applications, and using the
RUFH application does not require a RUFH server.

## 4. Database isolation

Database compatibility is a major consideration.

RUFH maintains its own database schema, named `rufh`.

The implementation does not add entries to Immich's own migration list.

The purpose is to keep the additional upload-management state separate from the database structures maintained by
standard Immich.

This has several advantages:

- Standard Immich does not need to understand RUFH tables.
- RUFH-specific unfinished-upload records can be managed independently.
- Immich's existing migration history remains unchanged.
- Switching back to standard Immich does not require reversing Immich's migration history.
- RUFH-specific data can be inspected and purged separately.

The test suite explicitly compares Immich's migration directory in the fork against the upstream base release and
verifies that the fork has not modified it.

### Completed and unfinished uploads

Unfinished uploads are managed by the RUFH implementation.

Completed uploads become normal Immich assets and are handled by Immich's existing asset-processing functionality.

This distinction is important when leaving the fork.

Completed media remains part of the normal Immich library. Unfinished uploads remain as records in the `rufh` schema and
partial files in the `rufh-partial` folder of the media folder, until they are resumed, cancelled, cleaned up or purged.
Immich's own folders hold only finished files: a completed upload is moved to the path Immich's upload gives an
original, so Immich's integrity check never meets an unfinished file.

## 5. Compatibility strategy

Mixed client and server deployments work without lockstep upgrades:

| Client           | Server          | Behaviour                           |
| ---------------- | --------------- | ----------------------------------- |
| Official Immich  | Official Immich | Standard upload                     |
| Official Immich  | RUFH            | Standard upload                     |
| RUFH application | Official Immich | Capability check, standard fallback |
| RUFH application | RUFH            | Capability check, resumable upload  |

## 6. Handling interruptions and recovery

Resumable transfers are intended to address the practical limitations of large media uploads.

The server maintains the received upload data and its confirmed progress.

When a transfer is interrupted, the application can query the server and continue from the confirmed offset.

The implementation also includes handling for:

- Checksum mismatches.
- Upload truncation.
- Cancellation.
- Upload status inspection.
- Shared-link upload scenarios.
- Adversarial callers.
- Interrupted transfers and recovery.

The server's end-to-end test suite exercises these scenarios against a real running server.

## 7. Operational management

The fork provides administrative functionality to inspect and manage its additional data.

### Doctor

```sh
immich-admin rufh-doctor
```

Provides information about the fork's upload state and unfinished uploads.

### Purge

```sh
immich-admin rufh-purge
```

Displays what would be removed.

```sh
immich-admin rufh-purge --yes
```

Removes unfinished uploads, their files, the folders of `rufh-partial` left empty, the RUFH database schema and the
fork's settings (`backup.upload`, `nightlyTasks.removeStaleUploads`, `newVersionCheck.rufhEnabled` and the release-check
record) from Immich's stored system configuration. A file recorded outside that folder and Immich's upload folder, or one a photo uses, is listed and
left untouched. A photo that a server older than this layout (`rufh-v30` or earlier) completed after a rollback keeps its
original in `rufh-partial`; the next start of this layout moves it into Immich's upload folder.

These operations are designed to leave completed Immich media untouched.

Ask all users to finish/finalise in-flight uploads and pause app backups, and take a stop-first database backup first
(stopping all non-DB services before dumping, then starting the RUFH server again). Purge must be performed while the
RUFH server image is running and no application is uploading, before switching back to standard Immich. Standard Immich
should be started immediately afterwards.

### Install and uninstall scripts

`rufh/rufh-setup.sh` manages Docker Compose deployments (`install`, `downgrade`/`uninstall`, `backup`, `restore`,
`status`, and `purge-partials`) without editing `docker-compose.yml` or `.env`. `backup`, `install`, `downgrade`, and
`restore` stop all non-DB services and verify zero active PostgreSQL client connections (`pg_stat_activity == 0`;
auto-restarting services and aborting cleanly if quiesce fails) before dumping or restoring; `backup`, `install`, and
`downgrade` then write a `0700`/`0600` atomic `pg_dump -Fc` snapshot. `install` checks Compose dependencies and version
limits, pins the server image by `@sha256` digest via a Compose override, and automatically restores the snapshot if
startup fails. `downgrade` (alias `uninstall`) verifies stock image version compatibility, runs
`revert-to-immich.sh --yes --keep-files` to strip every RUFH database object cleanly, verifies zero database residue,
disables the override, starts standard Immich, and leaves physical `rufh-partial` files on disk for opt-in cleanup via
`./rufh-setup.sh purge-partials` (which deletes only unowned partial files on disk without stopping services). See
[DEPLOYMENT.md](DEPLOYMENT.md) for the full operational specification.

`rufh/revert-to-immich.sh` works directly on the database with non-DB services stopped, so it does not need the fork's
image. When run directly without `--keep-files`, it removes unfinished uploads, their partial files and the folders of
`rufh-partial` left empty, the `rufh` schema and, on databases from early pre-release builds, the fork's table and
migration records in Immich's own schema. Like `rufh-purge`, it also removes the fork's settings (`backup.upload`,
`nightlyTasks.removeStaleUploads`, `newVersionCheck.rufhEnabled` and the release-check record) from Immich's stored system config, so standard Immich
does not report them as unknown keys.

## 8. Testing as an architectural safeguard

The implementation is accompanied by a substantial test suite.

The testing process is designed to validate the architectural boundaries, not just the happy path.

Important examples include:

### Standard upload equivalence

Database tests verify that completed resumable uploads produce the same expected results as standard uploads.

### Migration isolation

Immich's own migration directory in the fork, `server/src/schema/migrations`, is compared against the corresponding
upstream Immich release. The fork's own migrations live in a separate folder.

### Mixed deployment compatibility

The upgrade and rollback harness starts standard Immich against databases previously used by RUFH.

### Unfinished upload recovery

Tests verify that uploads can resume after an image switch or interrupted transfer.

### Data preservation

The test harness compares database records, media-file checksums and migration history across server transitions.

### Published image verification

The release process verifies that the published image digest matches the image that passed the automated test suite.

The complete test descriptions and pass/fail criteria are documented in [TESTING.md](TESTING.md).

## 9. Upstream development considerations

Although we are not currently pursuing a pull request, the source code is publicly available under AGPL-3.0 for
inspection, independent testing, and reuse. Areas that may inform native upstream work include:

- Server-side resumable upload protocol handling, progress/offset tracking, and interrupted transfer recovery.
- Client capability discovery, upload selection, and standard-upload fallback.
- Database isolation, cleanup, administrative commands, and integration with Immich's asset-processing pipeline.
- Automated compatibility, migration, and way-back verification.

### Potential upstream integration

If resumable uploads are implemented natively in Immich, upstream developers would naturally evaluate how to align
endpoints, capability discovery, unfinished-upload state, storage abstractions, authentication/shared-link rules, asset
creation, migrations, and native client negotiation with Immich's own architecture. This document describes what the
fork does today rather than prescribing upstream's design.

## 10. Ongoing rebasing and maintenance

The fork is maintained against official upstream Immich releases. Releases are tagged `rufh-v` followed by a release
number, for example `rufh-v36`, and each release's notes identify its corresponding Immich base version.

As Immich changes, the implementation is rebased onto release tags, conflicts are reviewed and resolved, and the full
verification gate is re-run before publishing.

## 11. How to evaluate the implementation

Developers and technically interested users can:

1. Examine the public source code and compare it against its stated Immich base version ([SEPARATION.md](SEPARATION.md)).
2. Review the server and mobile changes, separate `/api/upload` endpoints, and isolated `rufh` database schema.
3. Run the documented automated tests ([TESTING.md](TESTING.md#37-running-the-checks-yourself)).
4. Install the server and application independently and exercise standard uploads, resumable uploads, interruption
   recovery, and returning to standard Immich.

Feedback, technical criticism and suggestions for improving the implementation are welcome through the project's issue
tracker.

## 12. Project intention

When Immich adopts native resumable uploads, this fork will retire and publish migration steps back to standard Immich.
Until then, it provides a working implementation, public source code, and reproducible test records for anyone needing
resumable uploads on restrictive networks.
