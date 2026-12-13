# RUFH Testing and Release Verification

This document describes the testing and verification process used to maintain and release the RUFH implementation of
Immich.

The project handles personal photographs, videos and other irreplaceable media. Reliability, data integrity and
compatibility with standard Immich deployments are therefore central release requirements.

Testing is designed to verify more than whether an upload succeeds. It also verifies that:

- Existing Immich functionality remains operational.
- The standard upload pathway remains unchanged.
- RUFH data is isolated from Immich's own database migrations.
- Interrupted uploads can resume correctly.
- Completed media remains intact through upgrades and rollbacks.
- Standard Immich can start against a database previously used by RUFH.
- The published server image is exactly the image that passed testing.

## Testing overview

There are seven verification layers.

| Layer                           | Type          | When performed                      |
| ------------------------------- | ------------- | ----------------------------------- |
| 1. Server tests                 | Automated     | Every release                       |
| 2. Android application tests    | Automated     | Every release                       |
| 3. Migration and way-back tests | Automated     | Every release                       |
| 4. Private pre-release checks   | Partly manual | Before publishing                   |
| 5. Physical Android testing     | Manual        | During development and verification |
| 6. Production soak testing      | Operational   | After deployment                    |
| 7. iOS simulator testing        | Experimental  | During iOS development              |

The first three layers form the automated release gate. The remaining layers provide additional review, real-world
evidence and platform development verification.

---

## 1. Server tests

These tests run against the exact source commit intended for release.

### 1.1 GitHub Actions pinned

**Purpose:** Ensure workflow dependencies are pinned to exact commits.

Every GitHub Action used by the fork's own `rufh-*` workflows must reference a specific commit rather than a floating
version or branch.

**PASS:** All actions are pinned to exact commits.

**FAIL:** Any action is not pinned. The check lists the offending references.

### 1.2 Immich migrations unchanged

**Purpose:** Protect compatibility with standard Immich database migrations.

The fork's `server/src/schema/migrations` directory is compared against the corresponding directory in the Immich
release on which the fork is based.

The initial comparison baseline was Immich v3.4.2. Future rebases must compare against their corresponding upstream base
release.

**PASS:** No differences are found.

**FAIL:** Any change is detected.

This is an important architectural safeguard. RUFH maintains its own database schema and must not silently modify
Immich's migration history.

It helps ensure that standard Immich can start against a database previously used by the fork.

### 1.3 Formatting, lint, types and unit tests

**Purpose:** Verify code quality and the correctness of server-side functionality.

The checks include:

- Immich's server formatting requirements.
- Lint checks.
- Type checking.
- Immich's server unit tests.
- RUFH upload unit tests across 11 specification files.

**PASS:** Every check completes without errors, warnings or failing tests.

**FAIL:** Any check reports an error, warning or test failure.

### 1.4 Tests against a real database

**Purpose:** Verify database interactions and the isolation of RUFH data.

The database test suite includes Immich's own database tests and five additional RUFH specification files covering:

1. Upload table behaviour.
2. The RUFH database schema.
3. Upload service behaviour.
4. Equivalent results between a completed RUFH upload and a standard Immich upload.
5. Upload locking.

**PASS:** Every database test passes.

**FAIL:** Any test fails.

These checks are important because the new upload implementation must coexist with Immich's existing database and
asset-management functionality.

### 1.5 API files up to date

**Purpose:** Prevent generated API definitions and SDK files from drifting out of sync with the implementation.

The workflow regenerates:

- The OpenAPI specification.
- The relevant SDK.

**PASS:** Generated files match the committed versions.

**FAIL:** Either generated output differs from the committed copy.

### 1.6 End-to-end upload tests

**Purpose:** Verify the actual server upload behaviour using a running server.

The test harness starts a real server and executes 59 upload tests.

Coverage includes:

- Upload creation.
- Initial transfer.
- Resuming interrupted transfers.
- Checksum mismatch recovery.
- Truncating an upload.
- Upload cancellation.
- Upload status.
- Adversarial callers.
- Shared-link uploads.
- Standard Immich upload routes.

**PASS:** All 59 tests pass.

**FAIL:** Any test fails. The server log is printed to help diagnose the failure.

This suite is particularly important because it exercises actual HTTP interactions rather than relying solely on
isolated unit tests.

### 1.7 Code separation figures

**Purpose:** Keep the published figures about how the fork's code is kept apart from Immich's true to the code.

The figures in [SEPARATION.md](SEPARATION.md) and in the README's "Code separation" section are recounted from the
difference between the Immich release the fork is based on and the commit under test.

**PASS:** The report's tables match exactly, and the README's rounded figures are within a small margin.

**FAIL:** A figure has drifted. `python3 .github/scripts/rufh-separation-figures.py --write <base>` rewrites the
report's tables; the README's figures are corrected by hand.

### 1.8 Migration documentation

**Purpose:** Make the upgrade, rollback, removal and recovery guide a release requirement, not an optional extra.

`.github/scripts/rufh-migration-docs.py` checks that `rufh/MIGRATION.md` exists, is substantial, and still has the
compatibility matrix, upgrade, rollback, stock-Immich, data-preservation, failure-recovery and version-restriction
sections. It also checks the facts a reader must not have to infer: the six app/server combinations, the difference
between server-side unfinished uploads and the Android local upload queue, the `rufh-partial` folder, the rule that a
database is never downgraded without a compatible backup, and the rule that switching the image is not uninstalling
the fork. Finally, it checks that the README and the release notes link to the guide, and, on a release tag, that the
guide covers the release being published: the exact stable tag, or the RC series (so the next RC in the same series
needs no documentation-only commit). A stale guide from another series or a stable release cannot pass.

**PASS:** Every required section and term is present, both documents link to `rufh/MIGRATION.md`, and the release being
published is covered by the guide.

**FAIL:** The guide is missing, a section or term was removed, a link was dropped, or the release is not covered. The
release is not published.

---

## 2. Android application tests

The Android application has its own verification process.

### 2.1 Documentation comment placement

**Purpose:** Protect Dart documentation comments from becoming attached to the wrong declaration.

The check detects whether a `///` comment has ended up associated with a different declaration.

On a branch push it compares the Dart files modified since the previous branch tip. On a release tag it compares every
Immich Dart file the fork modifies with the Immich release the fork is based on. A manual run from a branch has no
previous tip, and the check reports itself as skipped there.

**PASS:** All documentation comments in the changed files remain correctly positioned.

**FAIL:** A comment has moved to a different declaration.

### 2.2 Formatting

The application is checked using `dart format`.

**PASS:** No file requires formatting changes.

**FAIL:** Any file would be modified by the formatter.

### 2.3 Static analysis

The application is checked using `flutter analyze`.

**PASS:** No issues are reported.

**FAIL:** Any issue is reported.

### 2.4 Full unit test suite

The complete Flutter unit test suite is executed.

**PASS:** All tests complete successfully.

**FAIL:** Any test fails.

The last recorded run completed with:

- 1,929 passed.
- 1 skipped.
- 0 failed.

These figures are a historical test result, not a fixed expected count for future releases.

---

## 3. Migration, upgrade and way-back verification

This layer is particularly important because the fork must preserve user data when moving between RUFH and standard
Immich releases.

The checks run against the exact server image intended for publication.

### 3.1 Test environment

Each scenario uses disposable containers with a seeded database and media library.

The test database includes:

- Two users.
- Eighteen photographs.
- One video.
- A Live Photo pair.
- An album.
- A shared link.
- A partner share.
- One unfinished chunked upload.
- One retained checksum-mismatch upload.

The purpose is to create a representative library with both completed assets and unfinished RUFH data.

### 3.2 Data integrity verification

The harness records nine core database tables:

1. Assets.
2. EXIF.
3. Files.
4. Albums.
5. Album assets.
6. Users.
7. Shared links.
8. Metadata.
9. Partners.

It also records:

- An MD5 checksum of every file in the upload folder.
- The database migration list.

After each image switch, the harness compares the before-and-after state.

**FAIL if:**

- Any recorded row is removed or changed.
- Any completed media file is removed or changed.
- A required table is missing.
- A migration disappears unexpectedly.

**PASS if:** The data remains intact.

The harness prints a line beginning:

```text
VERDICT: PASS - no row, finished file or migration removed or changed
```

### 3.3 Additional scenario checks

Depending on the scenario, the harness also verifies:

**Resume:** An unfinished upload completes from the previously confirmed offset.

**Smoke:** A standard upload, a new chunked upload and a resumed upload all work.

**Standard Immich startup:** The standard Immich server starts without migration compatibility errors.

The startup check fails if the logs contain:

- `Migrations failed`
- `Downgrades are not supported`
- `previously executed migration`

**Table layout:** Confirms the location and layout of the fork's upload table.

### 3.4 Migration integrity checks

Alongside the scenarios, a separate static check verifies:

- Each migration list is in the correct order.
- Every migration has a corresponding file.
- No release has removed or renamed an existing migration.
- Fork migrations contain no destructive statements.

This is intended to prevent accidental database incompatibility from being introduced during rebasing.

### 3.5 Upgrade and rollback scenarios

| ID  | Scenario                                                  | What it verifies                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | Standard Immich → RUFH                                    | Standard Immich can upgrade to the fork without data loss, followed by a successful smoke test.                                                                                                                                                                                                                                                                                                     |
| B   | Previous RUFH → current RUFH                              | The previous release upgrades successfully and unfinished uploads resume.                                                                                                                                                                                                                                                                                                                           |
| R2  | Current RUFH → previous RUFH                              | Rolling back by switching the image loses no data, provided neither release introduces a migration.                                                                                                                                                                                                                                                                                                 |
| P1  | RUFH → standard Immich → RUFH                             | Standard Immich starts cleanly and the unfinished upload can subsequently complete.                                                                                                                                                                                                                                                                                                                 |
| P2  | Old database layout → new layout → standard Immich → RUFH | The historical pre-release database layout is migrated and remains usable.                                                                                                                                                                                                                                                                                                                          |
| P3  | Interrupted layout migration                              | Killing the server during migration causes no data loss, and the next start completes the migration.                                                                                                                                                                                                                                                                                                |
| P4  | Backup and restore                                        | Immich's documented backup and restore procedure works.                                                                                                                                                                                                                                                                                                                                             |
| P5  | Doctor and purge                                          | `rufh-doctor` identifies unfinished uploads; `rufh-purge` removes only unfinished uploads, their files, the empty `rufh-partial` folders, the RUFH schema and the fork's settings (`backup.upload`, `nightlyTasks.removeStaleUploads`, the release-check record), leaving unrelated settings alone. Standard Immich then starts without unknown-setting warnings, and RUFH can recreate its schema. |
| P6  | Web interface restore                                     | The steps of Immich's web restore work for a RUFH backup and a standard Immich backup.                                                                                                                                                                                                                                                                                                              |
| P7  | Revert script                                             | `rufh/revert-to-immich.sh`, with the fork's image stopped, removes unfinished uploads, their files and every fork database object (on the old layout too, in the private pre-release checks). It refuses while the server is connected, its dry run changes nothing, standard Immich then starts cleanly with no data lost, and the fork can be installed again.                                    |

These tests cover more than normal forward upgrades. They deliberately test switching between implementations,
recovering unfinished uploads and returning to standard Immich.

B and R2 need an earlier public release, so they start with the second release; the first release skips them. P2 and P3
need a pre-release build with the old layout, which was never published, so they run only in the private pre-release
checks (section 4.1).

### 3.6 Automated release gate

The release workflow:

1. Builds the server image.
2. Runs the server tests.
3. Runs the Android tests.
4. Runs the migration and way-back checks against that image.
5. Builds the Android APK from the same commit, signs it with the fork's release key and checks the signing
   certificate.
6. Publishes the image only after all of the above pass.
7. Verifies that the published image digest matches the tested image.
8. Prepares a draft release with the image, `rufh-server-<TAG>.digest`, the APK, its SHA-256 and the release notes. The
   release is published by hand.

A failed check prevents publication.

The image that users receive is therefore the same image that passed the automated release verification.

### 3.7 Running the checks yourself

These commands create their own disposable containers and never touch an existing Immich installation. You need Docker,
Python 3 and at least 6 GB of free disk space (about 10 GB is comfortable) on the disk that holds Docker's data (the
script checks only `/`):

```sh
export MIGTEST_FORK=ghcr.io/avonwilliams/rufh-for-immich-server MIGTEST_TARGET=<release tag>
export MIGTEST_STOCK=ghcr.io/immich-app/immich-server:v3.4.2
.github/migration-check/run.sh P1
```

Replace `P1` with `A`, `P4`, `P5`, `P6` or `P7`. `B` and `R2` take the previous release tag as an argument, for example
`run.sh B rufh-v30`. `P2` and `P3` need the private pre-release image; without it they print `SKIPPED` and exit
successfully.

Every long-lived container, volume and network the checks create is named `rufh-migtest*`; short-lived helper containers
remove themselves. `.github/migration-check/run.sh down` removes the rest.

### 3.8 Install and uninstall script

`rufh/rufh-setup.sh` is tested end to end before each release on the private test server, on a throwaway copy of
Immich's own Docker Compose setup: standard Immich with a seeded library, `install`, an unfinished upload, then
`uninstall`.

**PASS if:**

- Install requires a digest-pinned selector (`--tag`, `--digest`, `--digest-file`, or digest-pinned `--image`), takes a
  stop-first `0700`/`0600` database snapshot, writes the digest-pinned override file, verifies the container image ID,
  and leaves the library unchanged; a failed start automatically restores the snapshot and prior image.
- `downgrade`/`uninstall` takes a stop-first snapshot, strips all fork database objects (zero `rufh` residue), leaves
  physical `rufh-partial` files in place while reporting their path/count/size and exact `purge-partials` command, moves
  the override aside, and starts standard Immich with no migration error and the same library; `purge-partials` removes
  only unowned partial files.

**FAIL:** Any of these is not met.

---

## 4. Private pre-release checks

Some scenarios require historical images and development environments that are not publicly available.

These checks are performed privately on a private test server.

### 4.1 Historical database layouts

The same migration harness is run on the private test server, with additional historical scenarios:

- P2: Historical database layout migration.
- P3: Interrupted migration recovery.
- P5: Doctor and purge verification, starting from the old layout.
- P7: Revert script on the old layout.

These checks use an earlier pre-release build because the relevant old builds were never published and cannot be
exercised in public CI.

**PASS:** Every scenario exits with status 0.

**FAIL:** Any scenario exits unsuccessfully.

### 4.2 Private information leak scans

Both the server image and Android APK are scanned for:

- Private filesystem paths.
- Internal hostnames.
- Development tool names.

**PASS:** No prohibited matches are found.

**FAIL:** Any prohibited match is detected.

### 4.3 Code review

Every added line is reviewed by hand and by separate independent reads.

These reviews are additional safeguards and do not replace the automated tests.

### 4.4 Stocked library with real applications

**Purpose:** Show that switching a well-used server to the fork and back loses nothing, and that real applications keep
uploading through every switch.

A standard Immich installation, set up from Immich's own Compose file with machine learning, is filled with a varied
library: photos with dates, places, cameras, ratings, keywords and descriptions; RAW, HEIC, JXL, AVIF and WebP files;
videos in several formats; live and motion photos; XMP sidecars; albums (shared and empty); favourites, archive, trash,
a locked folder, tags, stacks, shared links, a partner share, a memory, people and faces, and an external library. It is
then switched to the fork with `rufh-setup.sh install`, back with `rufh-setup.sh uninstall`, and to the fork again. A
second run starts from an earlier pre-release build, upgrades to the release by changing the image, and goes back to
standard Immich. Before each switch, uploads are left unfinished on purpose; after each switch, new files are uploaded
from the official Immich application and from RUFH for Immich on an Android device, including large videos whose
connection is cut and resumed.

**PASS:** Across every switch, no database row of a finished upload, album, face, tag or other library data is lost or
changed; every original file matches its stored checksum and downloads intact for every user; only the unfinished
uploads and their files are removed on the way back; after each switch, both applications upload new files and
RUFH for Immich finishes its backups.

**FAIL:** Any of these is not met.

---

## 5. Physical Android device testing

The automated application suite cannot reproduce every behaviour encountered on an actual Android phone.

Real-device testing is therefore used to validate the complete client/server interaction.

These checks are currently manual rather than a fixed automated checklist.

### 5.1 Application smoke test — 19 November 2026

A real-device test transferred 34 assets, including videos as large as 372 MB.

During the test, the server endpoint was switched several times while uploads were in progress.

**PASS criteria:**

- Every upload used the expected chunked pathway.
- All assets became active.
- Stored file sizes matched the sizes declared by the application.
- Stored checksums matched the values declared by the application (checked on two of the assets).
- No unexplained errors appeared in the server or application logs.

All criteria were met. The application stopped once during the test; on the next run it resumed all three open uploads
correctly.

### 5.2 Live upload investigation — 24 November 2026

Two interrupted uploads were traced offset by offset.

The investigation traced the transfers through:

- The Android application log.
- The server log.
- The database.

The purpose was to verify that the application and server agreed on the actual upload progress and resumed from the
correct offset.

### 5.3 Future manual testing record

Physical-device testing is an ongoing verification activity.

Future records should include:

- Date.
- Android device and OS version.
- Application version.
- Server and Immich base versions.
- Network conditions.
- File sizes and file types.
- Whether the server or connection was interrupted.
- Final asset size and checksum verification.
- Any unexplained log errors.

These checks supplement the automated release gate and should not be described as an automated test performed on every
release.

---

## 6. Production soak testing

Production soak testing examines the implementation under actual deployment conditions.

The objective is to verify that uploads remain consistent over time rather than only during short controlled tests.

### 6.1 First recorded production observation

**Observation period:** 20–24 November 2026.

The first recorded review covered four days of deployment observations.

It was observed on the build before this release; the upload code is the same.

**Results:**

| Measurement                                 | Result |
| ------------------------------------------- | ------ |
| Uploads started                             | 170    |
| Uploads completed                           | 170    |
| Checksum mismatches                         | 0      |
| Cancels                                     | 0      |
| Timeouts                                    | 0      |
| Unfinished upload rows remaining            | 0      |
| Completed uploads with corresponding assets | 170    |

**PASS:** Upload start and completion counts reconcile, completed uploads have corresponding assets, no unexplained
unfinished records remain and there are no unexplained errors.

**FAIL:** Any unexplained discrepancy is found. It becomes an investigation and, where appropriate, a tracked issue.

These figures are an observed production result, not a prediction or a guarantee of future performance.

### 6.2 Future production verification

Production monitoring should continue to examine:

- Started versus completed uploads.
- Unfinished upload records.
- Checksum mismatches.
- Timeouts and cancellations.
- Completed upload records without corresponding assets.
- Server and application errors.
- Storage usage and cleanup behaviour.

Production observations provide additional confidence but do not replace the controlled automated test suite.

---

## 7. iOS development and simulator testing

iOS support is currently under development.

The resumable upload implementation has been exercised using an iPhone Simulator on a cloud Mac.

These tests are useful for validating application logic, but they do not establish full iOS platform compatibility.

### Recorded tests

**31 October 2026**

- Resumable upload functionality exercised on iOS.
- An upload interrupted partway through was restarted from the server's confirmed offset.

**31 October and 13 November 2026**

- Live Photo uploads.
- Two overlapping Live Photo uploads.

**18 November 2026**

- Live Photo video re-export after deletion of the temporary video file.

### Important limitations

The simulator cannot adequately test:

- Background upload behaviour.
- Actual iCloud Photos download behaviour.
- All physical-device networking and operating-system restrictions.

Additionally, the recorded tests used application builds from before the application moved onto Immich v3.4.2 on 20
November 2026.

The current application version has not yet been tested on iOS, and no version has been tested on a physical iPhone.

**Status:** Experimental development and simulator verification. Not yet supported for general iOS deployment.

---

## Deployment script verification (rufh-v34)

Because `rufh-v34` focuses on hardened Docker Compose deployment, `rufh/rufh-setup.sh` and `rufh/revert-to-immich.sh`
were verified across automated CI checks and multi-stage end-to-end Docker Compose test suites on disposable stacks
using stock Immich `v3.4.2`, the digest-pinned RUFH server image, Valkey 9, and PostgreSQL 14/16 vectorchord images:

- **CI static & unit suite:** `shellcheck -S warning`, `bash -n`, and **40/40** unit tests in
  `.github/scripts/test-rufh-setup.sh` covering argument parsing, digest parsing/pinning, dependency guard rules,
  symlink/permission checks, quiesce-abort handling, and `purge-partials` ownership protection.
- **Multi-stage 48-asset pressure suite — 13 December 2026 (39/39 PASS, 0 FAIL):** exercised 48 distinct, structurally
  valid PNG originals uploaded via HTTP plus multi-chunk RUFH uploads (draft interop v6, 2+ `PATCH` chunks, valid
  `Repr-Digest`) and genuine unfinished uploads across six stages with full database truth manifests and byte-identical
  original-download checks:

| Stage | Scope verified | Result |
| --- | --- | --- |
| A | Stock `v3.4.2` / PG 14 baseline: 2 users, 2 albums, 2 tags, upload-enabled shared link, favorites, archive, trash, 25 real assets; Truth Manifest A + byte-identical downloads | PASS |
| B | Stop-first `backup` (`0700`/`0600`, `.sha256`, `snapshot.meta`), digest-pinned `install`, container `.Image` ID match, `rufh` schema present, Manifest A 0 mismatches | PASS |
| C | 10 standard assets + 3 completed multi-chunk RUFH uploads + 3 unfinished uploads + persisted fork config (`backup.upload.maxAgeHours=47`); Truth Manifest C (38 assets) | PASS |
| D | Planned `downgrade` (`HAD_RUFH=1`/`HAD_OVERRIDE=1` snapshot, zero RUFH DB residue, Manifest C 0 mismatches, 3 partial files preserved/reported without manifest); +5 assets (43); `purge-partials` removed only the 3 partials | PASS |
| E | Cycle-2 fork install + 5 assets + 1 unfinished upload (Manifest E, 48 assets); failed install with immediately exiting digest-pinned RUFH build auto-recovered snapshot/override/fork health (0 mismatches); explicit `restore` to Manifest C then back to Manifest E; final downgrade + purge with all 48 originals downloaded byte-identically | PASS |
| F | Active external `psql` client refused snapshot; 1-byte `database.dump` tamper refused checksum with server PID unchanged and zero downtime; PostgreSQL 16 stack printed warning and completed install + downgrade cleanly with assets intact | PASS |

Truth manifest progression across the pressure suite:

| Stage | Users / albums / album-assets / tags / tag-assets / shared links / assets / trashed | Completed assets | Unfinished uploads |
| --- | --- | --- | --- |
| A | `2 / 2 / 11 / 2 / 14 / 1 / 25 / 1` | 25 | 0 |
| C | `2 / 4 / 18 / 3 / 23 / 1 / 38 / 1` | 38 | 3 |
| D | `2 / 4 / 20 / 3 / 23 / 1 / 43 / 1` | 43 | 0 |
| E | `2 / 4 / 20 / 3 / 23 / 1 / 48 / 1` | 48 | 1 |

- **Post-fix quiesce-abort re-verification — 13 December 2026 (10/10 PASS, 0 FAIL):** Stage F initially noted that a
  refused snapshot left non-DB services stopped and `.in-progress` set. After fixing `rufh-setup.sh` to restart services
  and clear `.in-progress` on quiesce abort, a fresh disposable stack verified both `backup` and `install` under an
  active external `psql` connection (non-zero exit, clear guidance message, zero snapshot/override written, automatic
  `docker compose up -d` restart, `.in-progress` cleared, API healthy, originals byte-identical) and regressed all four
  service-stopping subcommands (`backup`, `install`, `downgrade`, `restore`) plus `purge-partials`.

---

## Release verification summary

The release process combines controlled automated tests with additional manual and operational checks.

The following distinctions are important:

| Verification                    | Required before publication? | Automated? |
| ------------------------------- | ---------------------------- | ---------- |
| Server test suite               | Yes                          | Yes        |
| Android test suite              | Yes                          | Yes        |
| Migration and way-back tests    | Yes                          | Yes        |
| Migration documentation         | Yes                          | Yes        |
| Historical private-layout tests | Pre-release verification     | Partly     |
| Artifact leak scans             | Pre-release verification     | Partly     |
| Manual code review              | Pre-release verification     | No         |
| Physical Android tests          | Additional verification      | No         |
| Production soak                 | Post-deployment              | No         |
| iOS simulator tests             | Development activity         | No         |

The first three layers are the formal automated release gate.

The additional layers provide further confidence and help identify issues that cannot be reliably detected by automated
tests alone.

## Testing philosophy

The purpose of this testing process is not simply to demonstrate that resumable uploads work.

It is to establish that they work alongside Immich without compromising existing functionality or user data.

In particular, the project places strong emphasis on:

1. Preserving the existing Immich upload pathway.
2. Isolating RUFH's database changes.
3. Verifying that completed assets remain intact.
4. Ensuring interrupted uploads can recover.
5. Maintaining the ability to return to standard Immich.
6. Testing the actual image that is published.

Testing will continue to evolve as the project is rebased onto newer Immich releases and as additional deployment
environments and devices become available.
