# Immich with Resumable Uploads (RUFH)

An independently maintained Immich fork adding chunked, resumable uploads for large photos and videos.

[Server Releases](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/releases) · [Source Code](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw) · [Report an Issue](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/issues)

RUFH stands for Resumable Uploads for HTTP, the IETF draft protocol implemented by this project.

This project extends Immich with an additional upload capability. Large files are transferred in smaller parts, and
interrupted uploads can resume from the last confirmed server offset instead of starting again.

The implementation adds a separate resumable upload pathway while preserving Immich's existing upload functionality.
Existing Immich applications continue to work normally, without needing to know that RUFH exists.

This is an unofficial, independently maintained fork. It is not affiliated with, endorsed by or supported by the Immich
project. For Immich itself, see [immich.app](https://immich.app).

## Why this project exists

Immich is designed to manage large personal photo and video libraries. However, transferring large files reliably can
become difficult when the server is accessed through restrictive network infrastructure.

A common example is a self-hosted Immich installation behind a Cloudflare Tunnel.

Cloudflare's commonly encountered 100 MB request-body limit means that an individual request containing a larger video
cannot pass through the proxy successfully. A long video may therefore fail to upload even though the Immich server
itself has sufficient storage and processing capacity.

Other environments introduce similar problems:

- Unreliable mobile connections.
- Intermittent Wi-Fi or cellular coverage.
- Reverse proxies with request-size restrictions.
- Connections that time out during large transfers.
- Devices that move between networks during an upload.
- Large video files that take a considerable time to transfer.

The problem is not that Immich cannot store these files. The problem is that the conventional single-request upload
method is vulnerable to interruptions and infrastructure limitations encountered along the way.

## Why resumable uploads are different

A conventional upload sends a file as one complete request. If that request fails near the end, the client may need to
send the entire file again.

RUFH divides the transfer into smaller parts.

The server maintains the upload's progress and the client can continue from the last confirmed offset. If a connection
is interrupted, the client does not have to start from zero.

This provides several important benefits:

- **Proxy compatibility:** Smaller requests can pass through infrastructure that cannot accept a single large request.
- **Interruption recovery:** A failed connection does not automatically invalidate all previously transferred data.
- **Reduced retransmission:** Only the remaining data needs to be sent.
- **Better mobile reliability:** Temporary changes in connectivity are less likely to result in a completely failed
  upload.
- **Large video support:** Files larger than the maximum permitted individual request can be transferred in multiple
  requests.

The result is a more reliable way to transfer large media files into an existing Immich library.

## Two independent upload pathways

One of the most important design decisions in this project is that RUFH does not replace Immich's existing upload
implementation.

It introduces an additional upload pathway alongside the original one.

The existing `/api/assets` upload endpoint remains intact. The RUFH implementation uses its own endpoints, protocol and
unfinished-upload management.

Both pathways are supported by the same server and ultimately produce ordinary Immich assets.

### How the pathways work

#### 1. Standard Immich upload

Existing Immich clients continue using the standard upload mechanism.

- The client sends its upload to `/api/assets`.
- Immich handles the request using its existing upload implementation.
- The resulting asset enters Immich's normal processing and library.

This pathway remains available regardless of whether RUFH is installed.

#### 2. Resumable RUFH upload

The RUFH-enabled application first checks whether the server advertises RUFH capability.

- If RUFH is available, the application uses the resumable upload endpoints.
- The file is transferred in smaller parts.
- The server tracks the received data and upload offset.
- Interrupted uploads can resume from the last confirmed offset.
- Once complete, the upload enters Immich's existing asset-processing pathway.

If the server does not advertise RUFH capability, the application automatically falls back to the standard Immich
upload method.

### Why this separation matters

The two upload mechanisms are independent at the upload-protocol and endpoint level.

RUFH does not require existing clients to change their behaviour, and it does not require Immich's standard upload
endpoint to be replaced.

This provides several compatibility advantages:

- Official Immich applications continue using the standard upload pathway.
- Older application versions continue working without RUFH awareness.
- The RUFH application can communicate with servers that do not have RUFH installed.
- A RUFH-enabled server can accept standard and resumable uploads.
- Both upload methods ultimately create normal Immich library assets.

The new functionality is additive rather than a replacement for existing functionality.

See [UPSTREAM.md](rufh/UPSTREAM.md) for further technical information.

## Compatibility

The client chooses its upload method based on the capabilities advertised by the server.

| Application      | Server          | Upload method     | Expected behaviour           |
| ---------------- | --------------- | ----------------- | ---------------------------- |
| Official Immich  | Official Immich | Standard          | Normal operation             |
| Official Immich  | RUFH-enabled    | Standard          | Normal operation             |
| RUFH application | Official Immich | Standard fallback | Normal operation             |
| RUFH application | RUFH-enabled    | Resumable         | RUFH functionality available |

An important distinction is that older applications do not need to detect RUFH. They continue uploading normally.

The RUFH server accepts either method. It does not require every client to support resumable uploads.

## What this project adds

### Server

The server introduces:

- Optional resumable upload endpoints using `application/partial-upload`.
- Independent management of unfinished uploads.
- Server-side upload progress and offset tracking.
- Resumable transfer and recovery.
- Upload checksum verification and mismatch recovery.
- Upload cancellation and status management.
- Management utilities for inspecting and removing RUFH data.

The implementation uses a separate `rufh` database schema and does not add migrations to Immich's own migration list.

Completed uploads are handed into Immich's existing asset-processing functionality.

### Android application

The Android application, published as immich-RUFH, adds the client-side resumable upload implementation.

It:

- Checks server capability before selecting the upload method.
- Uses RUFH when supported.
- Automatically falls back to standard uploads when RUFH is unavailable.
- Resumes interrupted uploads using the server's confirmed offset.
- Installs alongside the official Immich application.
- Maintains its own application data.

The application is based on Immich's Android application, with the additional upload functionality.

### iOS development

iOS support is an area of development and testing, but it is not currently an officially supported application release.

The resumable upload pathway has been exercised in an iPhone Simulator, including interrupted-upload recovery and Live
Photo handling.

However, simulator testing is not equivalent to testing on a physical iPhone.

In particular, background uploads and iCloud Photos downloads cannot be adequately verified in the simulator. The current
application version has not yet been tested on iOS. Earlier builds were tested in the Simulator only.

See [TESTING.md](rufh/TESTING.md) for the documented results and limitations.

## Ongoing maintenance

This project is intended to remain actively maintained as Immich evolves.

Releases are tagged `rufh-v` followed by a release number, for example `rufh-v30`. Each release's notes identify both:

- The Immich base version it is derived from.
- The RUFH release tag identifying this project's implementation.

When relevant Immich updates are released, the implementation will be rebased onto the new upstream codebase.

This involves:

1. Reviewing changes in the new Immich release.
2. Rebasing the RUFH implementation.
3. Resolving upstream conflicts and compatibility changes.
4. Reviewing the resulting code.
5. Running the automated server and application test suites.
6. Running database migration, upgrade and rollback verification.
7. Publishing only after the release gates have passed.

The objective is to keep the implementation close to upstream Immich rather than allowing it to become an increasingly
independent codebase.

Maintaining this deployment is an ongoing commitment, not a one-off experiment.

The exact Immich base version and RUFH release tag are documented for every published release.

## A contribution to the Immich community

This project is not intended to become a permanent competing version of Immich.

Although we are not currently pursuing a pull request, the implementation is being made publicly available
deliberately.

There are several reasons for this:

### A working reference implementation

Immich developers can examine an implemented server and client solution rather than starting from an abstract proposal.

### A potential fast track for upstream development

The implementation, protocol handling, application integration, database isolation and testing provide a practical
starting point for developers considering native resumable uploads.

### Independent community testing

Users can install the implementation and independently evaluate it in real-world environments, including
configurations that expose limitations in conventional uploads.

### Transparency

The code, release history, known limitations and test documentation are publicly available for inspection.

The intention is to make this work useful to the wider Immich community and, hopefully, accelerate the eventual
adoption of native resumable uploads.

If Immich implements this functionality natively, that would be the preferred long-term outcome.

## Testing and release verification

Reliability is particularly important for software that manages irreplaceable personal photographs and videos.

For this reason, releases are subject to multiple layers of verification.

The first three testing layers run automatically for every release candidate:

| Layer                  | Verification                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Server                 | Formatting, lint, types, unit tests, database tests, API generation and 58 upload end-to-end tests |
| Android                | Doc-comment placement, formatting, static analysis and full unit test suite                        |
| Migration and rollback | Upgrade, rollback, database integrity, file integrity, recovery and standard Immich compatibility  |

Additional checks include:

- Private pre-release checks against historical database layouts.
- Scanning published artifacts for private development information.
- Manual code review and independent review.
- Real-device Android upload testing.
- Production deployment monitoring and upload reconciliation.
- Experimental iOS simulator testing.

The release workflow builds the server image once, tests that image, publishes it and verifies that the published image
digest matches the tested image.

A failed automated release gate prevents publication.

Manual and production testing provide additional evidence but are not represented as automated checks performed on every
release.

For the complete test descriptions, pass/fail criteria and historical observations, see [TESTING.md](rufh/TESTING.md).

## Release verification history

Each release should identify its base Immich version, RUFH release tag and verification status.

| Immich base | RUFH release tag | Server             | Android            | Migration / rollback | Release                                                                             |
| ----------- | ---------------- | ------------------ | ------------------ | -------------------- | ----------------------------------------------------------------------------------- |
| v3.4.2      | See releases     | See release record | See release record | See release record   | [Releases](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/releases) |

This table is intended to be updated as verified release records become available.

## Installation

**Back up your database before installing or upgrading.**

Use Immich's documented backup procedure. For example:

```sh
docker exec -t immich_postgres pg_dump --clean --if-exists --dbname=<DB_DATABASE_NAME> --username=<DB_USERNAME> \
  | gzip > /path/to/backup/immich-before-rufh.sql.gz
```

### Server installation

Use the normal Immich Docker Compose deployment and change the server image to:

```yaml
image: ghcr.io/avonwilliams/immich-chunked-uploads-rufh-aw-server:<release-tag>
```

Each release identifies the Immich version on which it is based. Use it on a server running that Immich release or an
older one. Never install it over a newer Immich release.

### Android installation

Download the APK from the [RUFH releases page](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/releases).

Allow installation from the relevant source and install the application.

It appears separately as immich-RUFH.

Log in using your existing Immich server address and account.

The official application can remain installed alongside it.

> **Important:** Never point two different server builds at the same database simultaneously.

## Leaving the fork

Returning to standard Immich is designed to be straightforward.

1. Change the server image back to the standard Immich image of the same release or a newer compatible release.
2. Restart the server.

The fork stores its additional database information in the separate `rufh` schema and does not add entries to Immich's
own migration list.

Standard Immich can therefore start against the same database without requiring the RUFH schema.

Your completed photographs, videos and albums remain normal Immich data.

Only unfinished RUFH uploads are left behind and become unused when switching to standard Immich.

### Removing RUFH data completely

If you want to remove the fork's unfinished uploads and database schema, use the following commands while the RUFH server
image is still running and no application is uploading.

First, inspect what would be removed:

```sh
docker exec immich_server immich-admin rufh-purge
```

Then, if you are certain:

```sh
docker exec immich_server immich-admin rufh-purge --yes
```

This removes unfinished uploads, their associated files and the RUFH database schema.

It does not remove completed photographs or videos.

Switch back to standard Immich immediately afterwards. The running RUFH server will no longer find its schema.

To inspect the fork's current data at any time:

```sh
docker exec immich_server immich-admin rufh-doctor
```

In the application, uninstall immich-RUFH and install the official Immich application.

Your completed library remains on the server. Anything that had not yet been uploaded remains on your phone.

## Known limitations

- Android is the currently supported application. iOS remains under development and is not yet supported for general
  deployment.
- A proxy can still cut a long chunk mid-transfer. The application resumes from the server's offset and sends smaller
  chunks after a cut.
- An unfinished upload holds its allocated storage quota until it completes, is cancelled or is cleaned up after 72 hours
  of inactivity.
- A server process handles at most five concurrent resumable upload requests. Additional requests receive a
  try-again-later response. A small number of very slow transfers can therefore temporarily restrict other resumable
  uploads, although the rest of Immich continues working.
- Per-user and shared-link limits are provisional.
- The test suite covers defined scenarios and environments. It cannot guarantee compatibility with every proxy,
  third-party integration, deployment configuration or future upstream release.

See the [changelog](rufh/CHANGELOG.md), [roadmap](rufh/ROADMAP.md) and [testing documentation](rufh/TESTING.md).

## Reporting problems and contributing feedback

Issues relating to the RUFH implementation are welcome.

We accept reports involving:

- Resumable upload creation, transfer, resumption, completion or cancellation.
- RUFH server endpoints, storage, database schema or upload management.
- Android RUFH integration and fallback behaviour.
- Compatibility between RUFH clients and servers.
- Database migrations, upgrades, downgrades, recovery and data integrity.
- Regressions in other parts of Immich that can be demonstrated to have been caused by the RUFH implementation.

We take responsibility for investigating unintended side effects caused by our changes, even when those problems occur
outside the dedicated upload endpoints.

Issues relating exclusively to existing Immich functionality, with no connection to the RUFH implementation, should be
reported to the official Immich project instead.

When reporting a problem, please include:

- RUFH server release and Immich base version.
- Application version.
- Output of `immich-admin rufh-doctor`.
- Relevant server and application logs.
- Steps to reproduce the problem.

Remove private information before submitting, including server addresses, personal file names and account information.

[Open a RUFH issue](https://github.com/AvonWilliams/immich-chunked-uploads-rufh-aw/issues)

## Disclaimer

This is an unofficial, independently maintained fork of Immich. It is not affiliated with, endorsed by or supported by
the official Immich project.

Although extensive automated and manual testing is performed, the software is provided as-is.

Users should maintain independent backups of their Immich databases and media libraries, particularly before installing
updates, switching server images or performing database operations.

Test results demonstrate the behaviour of the specific versions and scenarios tested. They do not guarantee compatibility
with every possible deployment, proxy configuration, third-party integration or future Immich release.

## Licence

Immich is licensed under AGPL-3.0.

This fork retains that licence and Immich's copyright notices. See the repository for the applicable licensing
information and third-party attribution.

The original resumable server implementation is the work of mertalev, developed in
[immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385).

The first fork commit contains that work, reapplied onto Immich v3.4.2 with conflicts resolved. Credit for the original
design and implementation belongs to mertalev.
