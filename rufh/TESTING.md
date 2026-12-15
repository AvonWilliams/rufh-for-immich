# RUFH Testing and Release Verification

This document explains how RUFH for Immich is tested and gated before each release, for users evaluating the fork's
safety claims, independent reviewers auditing the deployment and rollback path, and contributors running the test
suites themselves. Because Immich manages irreplaceable personal photos and videos, verification focuses on data
integrity, isolation from Immich's own migrations, standard-upload compatibility, and proven reversibility — not just
whether a chunked upload succeeds.

Every release must pass automated server, Android, deployment-script, documentation, and migration/way-back gates on
the exact commit and container image digest being published. Those automated gates are backed by private pre-release
checks, real-device Android tests, production soak observations, and disposable Docker Compose deployment pressure
suites (see [Deployment script verification](#deployment-script-verification)).

### In this guide

| Section | What it covers |
| --- | --- |
| [Deployment script verification](#deployment-script-verification) | 109 CI unit tests; the 48-asset multi-stage Compose pressure suite (39/39) and quiesce-abort suite (10/10), first run for `rufh-v34` and repeated for `rufh-v36`; the `rufh-v35` checks; and the `rufh-v34` blind multi-user Android emulator UAT |
| [Automated release gates (Layers 1–3)](#1-server-ci-and-documentation-tests) | Server tests, CI/doc/script guardrails, Android suite, and migration/way-back scenarios |
| [Running the checks yourself](#37-running-the-checks-yourself) | Reproducing migration and way-back scenarios locally in disposable `rufh-migtest*` containers |
| [Pre-release, Android, soak, and iOS checks](#4-private-pre-release-checks) | Historical-layout checks, leak scans, stocked-library runs, physical phone logs, soak metrics, and iOS Simulator runs |
| [Release verification summary](#release-verification-summary) | Which checks gate publication, which are automated, and overall testing philosophy |

Testing verifies that:

- Existing Immich functionality and the standard `/api/assets` upload pathway remain unchanged.
- RUFH data stays isolated from Immich's own database migrations, and standard Immich can start against a fork database.
- Interrupted uploads resume cleanly and completed media remains intact through upgrades, downgrades, and restores.
- The published server image is the exact digest that passed the automated gates.

## Testing overview

There are seven verification layers.

| Layer                           | Type          | When performed                      |
| ------------------------------- | ------------- | ----------------------------------- |
| 1. Server and web tests         | Automated     | Every release                       |
| 2. Android application tests    | Automated     | Every release                       |
| 3. Migration and way-back tests | Automated     | Every release                       |
| 4. Private pre-release checks   | Partly manual | Before publishing                   |
| 5. Physical Android testing     | Manual        | During development and verification |
| 6. Production soak testing      | Operational   | After deployment                    |
| 7. iOS simulator testing        | Experimental  | During iOS development              |

The first three layers form the automated release gate. The remaining layers provide additional review, real-world
evidence and platform development verification.

---

## 1. Server, CI, and documentation tests

These automated checks run against the exact source commit intended for release:

| Check | Scope and purpose | PASS / FAIL rule |
| --- | --- | --- |
| **1.1 GitHub Actions pinned** | Every action referenced by the fork's `rufh-*` workflows must be pinned to a full commit SHA rather than a floating version or branch. | **PASS:** all actions pinned to exact commits. **FAIL:** lists any unpinned reference. |
| **1.2 Immich migrations unchanged** | Compares `server/src/schema/migrations` against the upstream Immich base release (`v3.4.2`; future rebases compare against their base) so standard Immich can always start on a fork database. | **PASS:** zero differences. **FAIL:** any change detected. |
| **1.3 Formatting, lint, types, and unit tests** | Runs Immich server formatting, lint, type checking, Immich's server unit tests, and RUFH upload unit tests across **19 specification files**. | **PASS:** zero errors, warnings, or failing tests. **FAIL:** any error, warning, or failure. |
| **1.4 Tests against a real database** | Runs Immich's database suite plus **7 RUFH specification files**: upload table behaviour, `rufh` schema isolation, upload service behaviour, the partial-files folder, completed-upload equivalence with standard Immich, and upload locking. | **PASS:** every database test passes. **FAIL:** any failure. |
| **1.5 API files up to date** | Regenerates the OpenAPI specification and SDK and compares them with committed files so generated definitions cannot drift. | **PASS:** generated files match committed versions. **FAIL:** any diff. |
| **1.6 End-to-end upload tests** | Starts a real server and runs **59 HTTP upload tests**: creation, initial transfer, resuming interrupted transfers, checksum-mismatch recovery, truncation, cancellation, status, adversarial callers, shared-link uploads, and standard Immich routes. | **PASS:** all 59 tests pass. **FAIL:** any failure (prints server log for diagnosis). |
| **1.7 Code separation figures** | Recounts [SEPARATION.md](SEPARATION.md) tables and `README.md`'s "Code separation" rounded figures from the upstream base tag to the commit under test. | **PASS:** report tables match exactly and README figures stay within tolerance. **FAIL:** drift detected (rewrite report with `python3 .github/scripts/rufh-separation-figures.py --write <base>`; update README by hand). |
| **1.8 Migration documentation** | `.github/scripts/rufh-migration-docs.py` verifies `rufh/MIGRATION.md` exists, is substantial, keeps all 7 required sections and required terms (six app/server combinations, server-side unfinished uploads vs Android local upload queue, `rufh-partial`, no DB downgrade without compatible backup, switching image is not uninstalling), README and release notes link to it, and the tag/RC series is covered. | **PASS:** every section, term, link, and release tag/series check passes. **FAIL:** blocks release. |
| **1.9 Release documentation consistency** | `.github/scripts/rufh_release_docs.py` (with its own unit tests in `test_rufh_release_docs.py`) verifies release-note `MIGRATION.md` links use absolute `/blob/<tag>/rufh/MIGRATION.md` URLs, relative links and heading anchors resolve, current install commands match the release tag or `{{TAG}}`, placeholders stay within the 7 allowed workflow tokens, all four release docs (`README.md`, `CHANGELOG.md`, `MIGRATION.md`, `RELEASE-NOTES.md`) agree on tag and Immich base (`v3.4.2`), and `CHANGELOG.md`, `MIGRATION.md`, and `RELEASE-NOTES.md` name the app build (`3040325`). | **PASS:** zero errors across tree and rendered release body. **FAIL:** any broken link, stale command, unknown placeholder, or metadata mismatch. |
| **1.10 Deployment script CI guardrails** | Validates `rufh/rufh-setup.sh`, `rufh/revert-to-immich.sh`, and workflow YAML with `shellcheck -S warning`, `bash -n`, YAML lint, and **109 unit tests** in `.github/scripts/test-rufh-setup.sh` (argument parsing, digest parsing/pinning, dependency guard, symlink/permission checks, quiesce-abort handling, `purge-partials` ownership protection, `status` timestamp snapshot ordering, `--keep` retention, download prompts, restore into emptied schemas, waiting for slow migrations, override-file and version warnings, restart after a failed dump, isolated helper containers, a digest file that names another image, an upload that starts during `purge-partials`, a question before each step or once with `--auto`, a declined step that restarts the services, a database upgrade that `--yes` refuses without `--allow-upgrade`, a fork image under another name). | **PASS:** zero shellcheck/syntax/YAML errors and 109/109 unit tests pass. **FAIL:** any warning, syntax error, or test failure. |
| **1.11 Web application** | Runs Immich's web formatting, lint, type checks and unit tests, including the RUFH release notice's. | **PASS:** zero errors, warnings, or failing tests. **FAIL:** any error, warning, or failure. |

---

## 2. Android application tests

| Check | Scope and purpose | PASS / FAIL rule |
| --- | --- | --- |
| **2.1 Doc-comment placement** | Ensures no `///` Dart doc comment became attached to the wrong declaration (compares changed Dart files vs previous branch tip on branch push, or all fork-modified Immich Dart files vs upstream base on release tags; skipped on manual branch runs with no previous tip). | **PASS:** all doc comments stay on their original declaration. **FAIL:** any comment moved. |
| **2.2 Formatting** | Runs `dart format` across the mobile application. | **PASS:** no file requires formatting changes. **FAIL:** any diff. |
| **2.3 Static analysis** | Runs `flutter analyze`. | **PASS:** zero issues reported. **FAIL:** any issue. |
| **2.4 Full unit test suite** | Executes the complete Flutter unit test suite (`rufh-v35` release run: **1,872 passed, 1 skipped, 0 failed** — the result of that run, not a fixed count for future releases). | **PASS:** all tests succeed with 0 failures. **FAIL:** any failure. |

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
| P5  | Doctor and purge                                          | `rufh-doctor` identifies unfinished uploads; `rufh-purge` removes only unfinished uploads, their files, the empty `rufh-partial` folders, the RUFH schema and the fork's settings (`backup.upload`, `nightlyTasks.removeStaleUploads`, `newVersionCheck.rufhEnabled`, the release-check record), leaving unrelated settings alone. Standard Immich then starts without unknown-setting warnings, and RUFH can recreate its schema. |
| P6  | Web interface restore                                     | The steps of Immich's web restore work for a RUFH backup and a standard Immich backup.                                                                                                                                                                                                                                                                                                              |
| P7  | Revert script                                             | `rufh/revert-to-immich.sh`, with the fork's image stopped, removes unfinished uploads, their files and every fork database object (on the old layout too, in the private pre-release checks). It refuses while the server is connected, its dry run changes nothing, it keeps a finished photo's original and sidecar even when an unfinished upload's record names them, standard Immich then starts cleanly with no data lost, and the fork can be installed again.                                    |
| P8  | Setup script on Docker Compose                            | `rufh/rufh-setup.sh` on a real Compose stack of standard Immich: `install` by digest, a smoke test, `restore` of the pre-install snapshot over a database that has gained a table the snapshot does not know, undoing that restore through its own `pre-restore` snapshot, and `downgrade`. Each step must leave the expected image and schema, and lose no data. |

These tests cover more than normal forward upgrades. They deliberately test switching between implementations,
recovering unfinished uploads and returning to standard Immich.

B and R2 need an earlier public release, so they start with the second release; the first release skips them. P2 and P3
need a pre-release build with the old layout, which was never published, so they run only in the private pre-release
checks (section 4.1).

### 3.6 Automated release gate

The release workflow runs in two phases.

On a tag push (`rufh-*`), the gate:

1. Builds the server image once and pushes it to GHCR only under a temporary `candidate-<run_id>` tag.
2. Runs the server and web tests, the Android tests, the release documentation checks, and the migration and way-back
   checks against that candidate image.
3. Only after all of those checks pass, builds the Android APK from the same commit, signs it with the fork's release
   key, and checks the signing certificate and APK artifact.
4. Verifies the candidate image digest is still in GHCR, signs the build provenance of the image and the APK, and
   prepares a draft release with `rufh-server-<TAG>.digest`, the APK, its SHA-256, the two setup scripts, and the
   release notes. No `:<TAG>` or `:release` registry tag moves during the gate run.
5. If any gate job fails or the run is cancelled, deletes that run's `candidate-<run_id>` image version from GHCR,
   refusing to delete any version that carries another tag.

Only when the maintainer publishes the draft release by hand (`release: [published]`) does a separate publish job:

6. Read `rufh-server-<TAG>.digest` from the published release, verify that the image's manifest digest and OCI
   tag/commit labels match the tagged commit, and re-tag that already-tested image digest without rebuilding — pushing
   `:<TAG>` for every release, and moving `:release` only for a stable `rufh-v<N>` release that is not marked as a
   pre-release.
7. Verify that every pushed registry tag resolves to the exact tested digest.

A failed check prevents APK signing and publication, and removes the failed candidate image.

The image that users receive is therefore the same image that passed the automated release verification.

### 3.7 Running the checks yourself

These commands create their own disposable containers and never touch an existing Immich installation. You need Docker,
Python 3 and at least 6 GB of free disk space (about 10 GB is comfortable) on the disk that holds Docker's data (the
script checks only `/`):

```sh
export MIGTEST_FORK=ghcr.io/avonwilliams/rufh-for-immich-server MIGTEST_TARGET=rufh-v36
export MIGTEST_STOCK=ghcr.io/immich-app/immich-server:v3.4.2
.github/migration-check/run.sh P1
```

Replace `P1` with `A`, `P4`, `P5`, `P6`, `P7` or `P8`. `B` and `R2` take the previous release tag as an argument, for
example `run.sh B rufh-v35`. `P2` and `P3` need the private pre-release image; without it they print `SKIPPED` and exit
successfully.

Every long-lived container, volume and network the checks create is named `rufh-migtest*`; short-lived helper containers
remove themselves. `.github/migration-check/run.sh down` removes the rest.

### 3.8 Install and uninstall script

From `rufh-v35`, scenario P8 runs `rufh/rufh-setup.sh` end to end in the release gate, on a throwaway Docker Compose stack
with a seeded library. What P8 does not cover, such as `purge-partials`, a failed start and a refused quiesce, is covered
by the unit tests and by the checks on real stacks under
[Deployment script verification](#deployment-script-verification).

**PASS if:**

- `install` requires a digest-pinned selector (`--tag`, `--digest`, `--digest-file`, or digest-pinned `--image`), stops
  all non-DB services and verifies `pg_stat_activity == 0` before writing a stop-first `0700`/`0600` database snapshot
  (automatically restarting services, clearing `.in-progress`, and aborting cleanly without snapshotting if quiesce
  fails), writes the digest-pinned override file, verifies the container image ID, and leaves the library unchanged; a
  failed start automatically restores the snapshot and prior image.
- `downgrade`/`uninstall` stops all non-DB services and verifies `pg_stat_activity == 0` before taking a stop-first
  snapshot (auto-restarting and aborting cleanly on quiesce failure), strips all fork database objects (zero `rufh`
  residue), leaves physical `rufh-partial` files in place while reporting their path/count/size and exact
  `purge-partials` command, moves the override aside, and starts standard Immich with no migration error and the same
  library; `purge-partials` removes only unowned partial files.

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
changed; every original file matches its stored checksum and downloads intact for every user; on historical
`rufh-v31`/`rufh-v32` runs only the unfinished uploads and their partial files were removed during `uninstall`, whereas
from `rufh-v34` on, `downgrade` strips fork DB objects while leaving physical `rufh-partial` files intact until explicit
`purge-partials`; after each switch, both applications upload new files and RUFH for Immich finishes its backups.

**FAIL:** Any of these is not met.

### 4.5 Full test suites before tagging

The test suites are also run by hand on the code to be released before it is tagged. The release gate then runs them
again on the tagged commit. Up to `rufh-v35` the gate left out the web checks, so for the web app the run by hand was the
only one.

**`rufh-v36`, 14 December 2026 (PASS):**

| Suite | Result |
| --- | --- |
| Server unit tests | 2,957 passed, 0 failed |
| Server database tests | 939 passed, 0 failed |
| Upload tests against a running server | 59 passed, 0 failed |
| Web unit tests | 454 passed, 0 failed |
| Android unit tests | 1,923 passed, 0 failed |
| Formatting, lint, types and static analysis (server, web, Android) | No problems |
| API description and generated client match the server code | Identical |

**`rufh-v35`, 13 December 2026 (PASS):**

| Suite | Result |
| --- | --- |
| Server unit tests | 2,952 passed, 0 failed |
| Server database tests | 939 passed, 0 failed |
| Web unit tests | 451 passed, 0 failed |
| Android unit tests | 1,872 passed, 0 failed |
| Formatting, lint, types and static analysis (server, web, Android) | No problems |

Tests that are switched off in the code, such as Immich's passkey database tests, are skipped and not counted here.

The release check was also run against the real services, using the `rufh-v35` version-check code in the `rufh-v34`
server image. Marked as `rufh-v32`, the server found `rufh-v34`, recorded Immich v3.4.2, and did not repeat the RUFH
check when restarted the same day. Marked as `rufh-v35`, it announced nothing.

---

## 5. Physical Android device testing

Real-device testing validates the complete mobile client/server interaction beyond what automated unit tests can cover.
Historical smoke tests and live offset-by-offset upload traces passed on physical Android hardware (34 assets up to
372 MB across endpoint switches and app restarts), and the Android app has been in daily use on the maintainer's server
since November 2026.

<details>
<summary>Recorded physical Android observations and future checklist</summary>

### 5.1 Application smoke test — 19 November 2026

- **Device / OS / app build:** not recorded.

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

</details>

---

## 6. Production soak testing

Production soak observations track upload consistency over sustained day-to-day usage. In the first recorded four-day
window (20–24 November 2026, on the same upload code), all **170/170** started uploads completed with corresponding
assets and zero checksum mismatches, cancels, timeouts, or leftover unfinished rows.

<details>
<summary>Recorded production soak metrics and ongoing monitoring checklist</summary>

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

</details>

---

## 7. iOS development and simulator testing

iOS support is experimental and not yet supported for general deployment. Recorded Simulator runs (October–November
2026, on earlier pre-`v3.4.2` builds) verified resumable uploads, mid-transfer kill recovery, and Live Photos, and an
experimental Simulator check also verified installation, photo/video backup through a Cloudflare Tunnel, and resume
after closing the app; `rufh-v36` build `3040325` has not been run on iOS and no version has been tested on a physical
iPhone.

<details>
<summary>Recorded iOS Simulator runs and Simulator limitations</summary>

### Recorded tests

The dated runs below used an iPhone Simulator on a cloud Mac against builds from before the application moved onto
Immich `v3.4.2` on 20 November 2026:

**31 October 2026**

- Resumable upload functionality exercised on iOS.
- An upload interrupted partway through was restarted from the server's confirmed offset.

**31 October and 13 November 2026**

- Live Photo uploads.
- Two overlapping Live Photo uploads.

**18 November 2026**

- Live Photo video re-export after deletion of the temporary video file.

An additional experimental Simulator check verified installing the app, backing up photos and a video through a
Cloudflare Tunnel, and resuming a video cut off by closing the app.

### Important limitations

The simulator cannot adequately test:

- Background upload behaviour (where iOS still uses standard upload).
- Actual iCloud Photos original download behaviour.
- All physical-device networking and operating-system restrictions.

`rufh-v36` (app build `3040325`) has not been run on iOS, and no version has been tested on a physical iPhone.

**Status:** Experimental development and simulator verification. Not yet supported for general iOS deployment.

</details>

---

## Deployment script verification

### `rufh-v36`

Run by hand on 14 December 2026, on disposable Docker Compose stacks, with the `rufh-v36` scripts. The image was a test
build, not the release image: the published `rufh-v35` image with the server and web code of `rufh-v36` in place of its
own. The release gate repeats the unit tests and the scenarios on the release image itself.

| Check | Result |
| --- | --- |
| `shellcheck -S warning`, `bash -n` and the unit tests in `.github/scripts/test-rufh-setup.sh` | 109/109 PASS |
| Migration and way-back scenarios A, P1, P4, P5, P6, P7 and P8, and B and R2 with the published `rufh-v35` | 9/9 PASS |
| Multi-stage 48-asset pressure suite, the stages described under [`rufh-v34`](#rufh-v34) | 39/39 PASS |
| Quiesce-abort suite: a database client that stays connected stops `backup` and `install` cleanly | 10/10 PASS |

Scenarios P2 and P3 were not run, because they need an image that was never published.

### `rufh-v35`

- **CI static & unit suite:** `shellcheck -S warning`, `bash -n`, and **78/78** unit tests in
  `.github/scripts/test-rufh-setup.sh`.
- **Scenario P8, 13 December 2026 (PASS):** install, restore, undone restore and downgrade, run by hand on PostgreSQL 14
  with the `rufh-v34` server image, then with a `rufh-v35` one. In its first release gate run the test itself stopped,
  before it reached RUFH: it started standard Immich while the new database was still being created. The test now waits
  for the database, and passed in the [`rufh-v35` release run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49150875905).
- **Upgrade and restore from Immich v3.2.0, 13 December 2026 (PASS):** the `rufh-v35` scripts with the
  `rufh-v34` server image, on PostgreSQL 14 and 16. A failed install recovered to v3.2.0, the retry succeeded, `restore`
  went back to v3.2.0, and a second upgrade, backup and restore worked. A cut-off dump was refused with the database
  unchanged. A restored PostgreSQL 14 database was compared with its snapshot line by line, rows included, and matched.
  This was a stress test of the recovery code: only Immich v3.4.2 is a supported starting point.
  On PostgreSQL 14 a migration slowed to four minutes completed, and a server killed during a migration was recovered.
- **Safety fixes, 13 December 2026 (PASS):** on a real PostgreSQL 14 stack, a second override file was refused
  with Immich untouched, a failed dump started Immich again, a restore was undone through its own pre-restore snapshot,
  `purge-partials` kept a sidecar in use, and `downgrade` returned to standard Immich.

### `rufh-v34`

Because `rufh-v34` focused on hardened Docker Compose deployment, `rufh/rufh-setup.sh` and `rufh/revert-to-immich.sh`
were verified across automated CI checks and multi-stage end-to-end Docker Compose test suites on disposable stacks
using stock Immich `v3.4.2`, the digest-pinned RUFH server image, Valkey 9, and PostgreSQL 14/16 vectorchord images:

- **CI static & unit suite:** `shellcheck -S warning`, `bash -n`, and **41/41** unit tests in
  `.github/scripts/test-rufh-setup.sh` covering argument parsing, digest parsing/pinning, dependency guard rules,
  symlink/permission checks, quiesce-abort handling, `purge-partials` ownership protection, and `status` snapshot
  timestamp ordering.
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
- **Blind multi-user & Android emulator UAT — 13 December 2026:** an independent reviewer following only the repository
  docs populated stock Immich `v3.4.2` with 3 users, 17 photos/videos, 4 private and shared albums, and partner sharing;
  upgraded to RUFH; uploaded 14 additional photos and MP4s (including a 126.9 MB video split into 2 RUFH `/api/upload`
  chunks) through the RUFH Android app on an Android emulator plus a mixed-contributor shared album (32 assets across 5
  albums); and downgraded back to stock `v3.4.2`. All 32/32 originals matched byte-for-byte SHA-256 checksums, all
  users/albums/shared-album roles/partner sharing survived, and a post-rollback stock upload succeeded. The run caught a
  lexicographical snapshot-sorting bug in `rufh-setup.sh status` (sorting `snapshot-install-*` after newer
  `snapshot-downgrade-*`/`snapshot-backup-*`), which was fixed to sort by trailing timestamp and locked in with unit
  test `10e`.

---

## Release verification summary

The release process combines controlled automated tests with additional manual and operational checks.

The following distinctions are important:

| Verification                                         | Required before publication? | Automated? |
| ---------------------------------------------------- | ---------------------------- | ---------- |
| Server and web test suites                           | Yes                          | Yes        |
| Android test suite                                   | Yes                          | Yes        |
| Migration and way-back tests                         | Yes                          | Yes        |
| Migration & release documentation checks             | Yes                          | Yes        |
| Deployment script CI (`shellcheck`, `bash -n`, 109 tests) | Yes                      | Yes        |
| Historical private-layout tests                      | Pre-release verification     | Partly     |
| Artifact leak scans                                  | Pre-release verification     | Partly     |
| Manual code review                                   | Pre-release verification     | No         |
| Physical Android tests                               | Additional verification      | No         |
| Production soak                                      | Post-deployment              | No         |
| iOS simulator tests                                  | Development activity         | No         |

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
