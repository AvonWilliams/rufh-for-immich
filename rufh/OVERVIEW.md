# RUFH for Immich — Project Overview & Architecture

RUFH stands for **Resumable Uploads for HTTP**, the IETF draft protocol this fork adds alongside Immich's standard
upload pathway. This overview expands the summary in [README.md](../README.md) for readers evaluating the project: why
resumable uploads exist, how the two upload pathways stay independent, what the server and mobile apps add (including
release-notice privacy and experimental iOS status), how releases are verified, and what the known limitations are.

If you are ready to install, back up, or remove RUFH on a Docker Compose host, go straight to
[DEPLOYMENT.md](DEPLOYMENT.md). For authoritative upgrade, rollback, compatibility matrix, and failure-recovery
procedures, see [MIGRATION.md](MIGRATION.md); for technical protocol details and upstream rebasing notes, see
[UPSTREAM.md](UPSTREAM.md).

**In this overview:**
[Why RUFH exists](#why-this-project-exists) ·
[Two upload pathways](#two-independent-upload-pathways) ·
[Project timeline](#how-we-got-here) ·
[Compatibility](#compatibility) ·
[Server, Android & iOS](#what-this-project-adds) ·
[Testing & history](#testing-and-release-verification) ·
[Known limitations](#known-limitations)

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ first public
release ▸ `rufh-v32` ▸ `rufh-v34` ▸ `rufh-v35` ▸ **`rufh-v36`** ▸ _next: iOS_ ▸ _next: upstream_

## Why this project exists

Immich manages large personal photo and video libraries, but single-request HTTP uploads are vulnerable to restrictive
or unstable networks — especially self-hosted servers accessed through Cloudflare Tunnel (commonly capped at 100 MB per
request):

- Unreliable mobile connections and intermittent Wi-Fi or cellular coverage.
- Reverse proxies with request-size restrictions or transfer timeouts.
- Devices switching networks mid-upload.
- Large video files that take a long time to transfer.

The server has the storage and processing capacity; the bottleneck is completing an entire file in one uninterrupted
request.

## Why resumable uploads are different

A conventional upload sends the entire file in one request; a late failure forces a full restart. RUFH divides the
transfer into smaller parts (*appends*). The server maintains progress and offset so an interrupted client continues
from the last confirmed byte:

- **Proxy compatibility:** smaller requests pass through proxies that refuse large single requests.
- **Interruption recovery and reduced retransmission:** only the remaining data needs to be sent.
- **Better mobile reliability and large video support:** network changes and large videos complete reliably.
- **Error checking:** after a cut, client and server agree on the confirmed offset before sending more bytes, and the
  server verifies the full-file checksum on completion (with mismatch recovery rather than restarting). Underneath HTTP,
  TCP protects individual packets within one connection; resuming protects across broken connections.
- **Applies to all uploads:** the RUFH application uses the resumable path for every upload, small or large, whenever
  the server advertises support.

## Two independent upload pathways

RUFH does not replace Immich's existing upload endpoint; it adds a second pathway alongside it. Both pathways produce
ordinary Immich library assets.

1. **Standard Immich upload (`/api/assets`):** official Immich apps, older clients, the web UI, and the CLI keep using
   `/api/assets` unchanged, whether or not RUFH is installed.
2. **Resumable RUFH upload (`/api/upload`):** the RUFH app probes capability at startup. When supported, it transfers
   files in parts with offset tracking and hands completed files into Immich's standard asset processing. When
   unsupported (or refused with 404/405), it falls back to `/api/assets` per file without restarting.

This additive separation keeps official clients working unchanged and lets the RUFH app talk to both RUFH and stock
servers. See [UPSTREAM.md](UPSTREAM.md) for technical architecture details.

## How we got here

Big videos did not upload reliably. One dropped connection restarted the whole file from zero, and behind a Cloudflare
Tunnel anything over 100 MB in one request was refused outright. Rather than invent a custom protocol or rely on
complicated VPN setups, we took the resumable-upload work already proposed to Immich
([immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385)), brought it up to date onto official
Immich releases, isolated its database schema, hardened it with real-world and automated tests, built the Android
client, and added stop-first deployment tooling — one small, testable step at a time.

<details>
<summary>Full project timeline (September–December 2026)</summary>

1. **MVP (September 2026).** mertalev's resumable upload server, proposed to Immich in
   [immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385).
2. **Up to date (October 2026).** Rebased onto current Immich with conflicts resolved and checks passing. Since November
   2026 we rebase only onto official Immich releases, never unreleased code; `rufh-v36` is based on Immich `v3.4.2`.
3. **Kept apart (October 2026).** Everything had to keep working for standard apps, the web UI, and the CLI without
   knowing RUFH exists. Early testing showed half-finished uploads could look like finished photos and let the CLI
   delete local copies. Unfinished uploads now live in their own table (`rufh.asset_upload`) and become normal photos
   only on completion.
4. **Error correction (October 2026).** First a plain resumable upload verified byte for byte after interruption on a
   real server, then measured through a real Cloudflare Tunnel (150 MB single request refused; 1 GB file in 20 MB parts
   arrived intact; ~2-minute request cut recovered). Followed by fixes for locks, disk writes, sizes, duplicates, Live
   Photos, shared links, storage quota, and server clocks.
5. **Hardening (November 2026).** Power loss mid-upload, colliding requests, cross-user access attempts, declared vs
   actual size mismatches, checksum-mismatch recovery, caps on unfinished uploads per user and per shared link, and
   upload metrics — each with its own test.
6. **Android app (October–November 2026).** The Immich Android app with a resumable upload path: capability probing,
   automatic fallback to standard uploads, smaller chunks after cuts, and resume after app kill. Tested on a real phone
   and in daily use on our own server since November 2026.
7. **iOS app (October–November 2026, in progress).** Shares the Android upload code. Recorded runs on earlier
   pre-`v3.4.2` builds in an iPhone Simulator on a rented Mac against a real server through a real Cloudflare Tunnel
   verified:
   - resumable uploads and mid-transfer kill recovery from the server's confirmed offset;
   - Live Photos uploaded as linked photo and video, including two overlapping pairs;
   - re-exporting a Live Photo video whose temporary copy was lost when the app was killed.

   An experimental Simulator check also verified installing, backing up photos and a video through a Cloudflare Tunnel,
   and resuming a video cut off by closing the app. Still outstanding: a physical iPhone; background uploads (where iOS
   still uses standard upload and which the Simulator cannot test); iCloud Photos original downloads; testing the
   current `rufh-v36` build (`3040325`) on iOS; and a signed release build.
8. **Way back (November–December 2026).** Fork data moved into its own `rufh` database schema so standard Immich starts
   on a fork database; added `rufh-doctor`, `rufh-purge`, automated way-back checks, and setup/revert scripts.
9. **Release gates (December 2026).** An image is published only after server, web and app tests and migration/way-back
   checks pass on that exact commit and image digest.
10. **First public release & hardened deployment (December 2026).** Public repository, documentation, `rufh-v30`–`rufh-v32`,
    `rufh-v34` with stop-first atomic snapshots, digest-pinned installation, dependency preflight, and automatic failure
    recovery, `rufh-v35` with attested setup scripts, Immich's own release notices, and recovery fixes, and `rufh-v36`
    with its own name and logo, signed build provenance, and less in the upload log.

</details>

Next: a physical-iPhone-tested iOS build, final per-user and shared-link upload limits, and eventually native resumable
uploads in Immich itself. See [ROADMAP.md](ROADMAP.md) and [CHANGELOG.md](CHANGELOG.md).

## Compatibility

| Application | Server | Upload method | Expected behaviour |
| --- | --- | --- | --- |
| Official Immich | Official Immich | Standard | Normal operation |
| Official Immich | RUFH-enabled | Standard | Normal operation |
| RUFH application | Official Immich | Standard fallback | Normal operation |
| RUFH application | RUFH-enabled | Resumable | RUFH functionality available |

These are upload-path rules. Version-specific status — including `rufh-v30` ↔ `rufh-v36`, gate coverage, manual tests,
and untested boundaries — is in the [compatibility matrix](MIGRATION.md#compatibility-matrix). RUFH does not claim
compatibility with arbitrary Immich versions.

The resumable path follows IETF draft "Resumable Uploads for HTTP": the server supports draft interop versions 3 to 8,
and the Android app uses version 6 (matching recent iOS resumable uploads). Creating an upload requires Immich asset
metadata, so generic RUFH clients cannot create assets directly; appending, resuming, reading the offset, and cancelling
follow the draft with minor documented differences
([how closely it follows the RUFH draft](UPSTREAM.md#how-closely-it-follows-the-rufh-draft)).

## What this project adds

### Server

- Optional resumable upload endpoints (`application/partial-upload`) with server-side progress and offset tracking,
  resumption, checksum verification with mismatch recovery, cancellation, and status management.
- Isolated `rufh` PostgreSQL schema (`rufh.asset_upload`, `rufh.rufh_migrations`, `rufh.rufh_migrations_lock`) and
  `rufh-partial` staging folder; Immich's own tables and migration list stay untouched.
- Management commands (`immich-admin rufh-doctor`, `immich-admin rufh-purge`) and deployment scripts (`rufh-setup.sh`,
  `revert-to-immich.sh`).
- Release notices for RUFH for Immich, next to Immich's own.

#### Release notices and privacy

The server runs Immich's own version check unchanged: on startup and then once an hour it asks `version.immich.cloud`
for the latest Immich release, and the web app, the official app and RUFH for Immich tell administrators when one is out.
The web app and RUFH for Immich add a warning that names both versions: this server runs RUFH, so roll back as described
in [MIGRATION.md](MIGRATION.md#rollback) before switching to standard Immich, and look for a newer RUFH release first.
The official app shows Immich's notice without the warning.

Once a day, a server image built from a release tag also reads the releases of `AvonWilliams/rufh-for-immich` from
GitHub's API (`api.github.com`) and compares the latest with its own tag. Immich's release channel setting applies:
Stable counts `rufh-vN` releases only, Release candidate counts newer `rufh-rcN-k` pre-releases too, and drafts never
count (`rufh-rcN-k` precedes `rufh-vN`). Administrators see newer fork releases in the web app's sidebar and in RUFH for
Immich's server information. To turn off only this fork check, use its own switch under **Administration → Settings →
Version check**, or set the server environment variable `RUFH_RELEASE_CHECK=false`. If a check fails, it is only logged
and tried again a day later, and the other check still runs.

The RUFH check is a single unauthenticated request (latest release on Stable, or the 30 most recent releases on Release
candidate) with user agent `rufh-for-immich`. It sends nothing about the server, its users, or their photos; GitHub
sees only the caller IP and user agent. The settings page names each check's server, and the onboarding privacy step names
both. Turning off Immich's version check turns off both release checks.

Notification emails include the fork logo as an inline image, so mail clients do not fetch it from the project website.

### Android application

Published as **RUFH for Immich** (package ID `app.alextran.immich.rufh`, RUFH icon, launcher name **RUFH Immich**):

- Probes server capability at startup (restart the app once after installing the fork on your server) and falls back to
  standard uploads per file without restart if RUFH becomes unavailable.
- Resumes interrupted uploads from the server's confirmed offset and stores reservations in its own `immich_rufh.sqlite`
  database.
- Installs alongside the official Immich application with separate app data.

### iOS development

iOS support is experimental and not yet supported for general deployment. No iOS build is published at the moment. An iOS
pre-release carries an unsigned device `.ipa` (built by CI, not yet tested on a physical iPhone, to sign with your own
Apple account) and an Xcode Simulator build; [IOS-RC-NOTES.md](IOS-RC-NOTES.md) is the template for its release notes,
and [TESTING.md](TESTING.md#7-ios-development-and-simulator-testing) records the Simulator runs.

Recorded Simulator runs (October–November 2026, on earlier pre-`v3.4.2` builds) verified resumable uploads, mid-transfer
kill recovery from the server's confirmed offset, Live Photos (including overlapping pairs), and Live Photo video
re-export after deleting the temporary video copy; an experimental Simulator check also verified installing, backing up
photos and a video through a Cloudflare Tunnel, and resuming a video cut off by closing the app. `rufh-v36` build
`3040325` has not been run on iOS, background uploads and iCloud Photos downloads cannot be verified in the Simulator,
and no version has been tested on a physical iPhone.

## Ongoing maintenance

Releases are tagged `rufh-v<N>` and document both the Immich base version and the RUFH release tag. When relevant Immich
releases appear, the fork reviews upstream changes, rebases onto the release tag, resolves conflicts, reviews diffs
(kept small by [code separation](SEPARATION.md)), runs automated server, Android, and migration/way-back checks, and
publishes only after every gate passes. This build is maintained for ongoing use on the maintainer's own family server
(Android phones on RUFH for Immich and an iPhone on the official Immich app).

## A contribution to the Immich community

This project is not meant to be a permanent competitor to Immich. Making it public offers a working reference
implementation, a practical starting point for upstream adoption, independent community testing on restrictive networks,
and transparent test records. If Immich adopts native resumable uploads, that is the preferred outcome and this fork
will retire; anyone is welcome to reuse the work under AGPL-3.0.

## Testing and release verification

Three automated layers gate every release:

| Layer | Verification |
| --- | --- |
| Server | Formatting, lint, types, unit tests, database tests, OpenAPI/SDK generation, and 59 upload E2E tests |
| Android | Formatting, static analysis, full unit test suite, doc-comment placement, and signed release APK verification |
| Migration and rollback | Upgrade, rollback, DB/file integrity, recovery, standard Immich compatibility, the setup script on a real Docker Compose stack, and its unit tests |

Additional verification layers include private historical-layout checks, artifact leak scans, manual and independent code
reviews, real-device Android upload tests, production soak monitoring, and experimental iOS Simulator testing. On a tag
push, the release workflow builds the server image once under a `candidate-<run_id>` tag, runs all automated checks
against that commit and image digest (deleting the candidate version on failure or cancellation), builds and signs the
APK only after those checks pass, signs build provenance, writes `rufh-server-<TAG>.digest` and `<apk>.sha256`, and
drafts a GitHub Release. Only when that draft is published by hand does a separate job verify the recorded digest and
OCI labels and re-tag the already-tested image under `:<TAG>` (and `:release` for non-prerelease stable releases). See
[TESTING.md](TESTING.md) for full pass/fail criteria and logs.

### Release verification history

| Immich base | RUFH release tag | Server | Android | Migration / rollback | Release |
| --- | --- | --- | --- | --- | --- |
| v3.4.2 | `rufh-v32` | Passed | Passed | Passed | [rufh-v32](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v32) |
| v3.4.2 | `rufh-v34` | Passed ([run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49088495792)) | Passed | Passed, with a deployment & pressure suite ([TESTING.md](TESTING.md#deployment-script-verification)) | [rufh-v34](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v34) |
| v3.4.2 | `rufh-v35` | Passed ([run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49150875905)) | Passed | Passed, with the setup script on Docker Compose (scenario P8) | [rufh-v35](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v35) |
| v3.4.2 | `rufh-v36` | Passed ([run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49571639715)) | Passed | Passed, plus an independent install, upgrade and rollback test of the release candidate | [rufh-v36](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v36) |

## Known limitations

- Android is the supported application; iOS remains experimental.
- A proxy can still cut a long chunk mid-transfer; the app resumes from the server's confirmed offset with smaller
  chunks.
- Capability probing runs at app startup: restart the RUFH app once after enabling RUFH on the server.
- As in the official Immich app, uploads failed by a dropped connection retry on the next app start — RUFH for Immich
  then resumes them from the server's offset instead of starting over.
- Unfinished uploads reserve storage quota and occupy disk space in `rufh-partial` (up to full file size) until
  completed, cancelled, purged, or cleaned up after 72 hours of inactivity (`backup.upload.maxAgeHours`).
- A server process handles at most 5 concurrent resumable upload requests (extra requests get a retry-later response;
  the rest of Immich stays responsive).
- A user can have at most 50 unfinished uploads of 1 TiB in total, counted once for their own uploads and once for guests'
  uploads through their shared links. One shared link can have at most 10, of 25 GiB in total. These limits are
  provisional. An upload reserves its full size in the owner's storage quota when it starts, before the data arrives, so
  guests of a link that allows uploads can hold up to 25 GiB of that quota until the cleanup above removes them.
- Test suites cover defined scenarios and environments; they cannot guarantee every proxy, third-party integration,
  deployment layout, or future upstream release.

## Reporting problems and contributing feedback

Issues relating to RUFH are welcome: resumable upload protocol, storage, schema, Android integration/fallback,
client/server compatibility, migrations/downgrades/recovery, and Immich regressions caused by RUFH. Report issues
unrelated to RUFH to the official Immich project — please do not report fork problems to the Immich team.

Please include the RUFH server release and Immich base version, application version, `immich-admin rufh-doctor` output,
relevant logs, and reproduction steps, with private addresses, filenames, and account details removed:
[Open a RUFH issue](https://github.com/AvonWilliams/rufh-for-immich/issues).

For questions, or to help test new builds, join the project's Discord server, linked at the top of the
[README](../README.md).

## Disclaimer

This is an unofficial, independently maintained fork of Immich, not affiliated with, endorsed by, or supported by the
official Immich project. The software is provided as-is. Maintain independent backups of your databases and media
libraries before updates, image switches, or database operations. Test results reflect the tested versions and scenarios
only.
