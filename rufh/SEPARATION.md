# How the fork is kept apart from Immich

This report is written for security auditors, independent code reviewers, and upstream Immich developers who want to
see exactly how much of RUFH for Immich lives in new files versus edits inside Immich's own files. It provides the
measured evidence behind the [Code separation](../README.md#code-separation) summary in `README.md`, and CI recounts
the summary tables automatically on every change so the numbers cannot silently drift.

Keeping fork code separate from Immich's files is practical, not cosmetic. Every Immich release this fork follows has
to be rebased and reviewed by hand: code in new files never conflicts with upstream, while every edited line in Immich's
files must be re-read on every rebase. Keeping that overlap small also keeps returning a running server to standard
Immich straightforward (see [DEPLOYMENT.md](DEPLOYMENT.md) and [MIGRATION.md](MIGRATION.md)).

**Jump to:**
[What "kept apart" means](#what-kept-apart-means) ·
[The numbers](#the-numbers) ·
[Server](#server) ·
[Database](#database) ·
[Android](#android-application) ·
[Web, API & CI](#web-application) ·
[Removing the fork's code](#removing-the-forks-code) ·
[Where fork code still sits](#where-fork-code-still-sits-inside-immichs-files) ·
[Reproducing the numbers](#reproducing-the-numbers)

## What "kept apart" means

The fork's rule is:

- Its own logic, types, tests and documentation live in files that stock Immich does not ship.
- Immich's own files are changed only where the two codebases must meet: a registration line, a hook that calls the
  fork's code, a configuration field, an entry in a generated file, or a change to one of Immich's own queries that
  cannot be made from outside.
- Immich's database migrations are not touched at all. The fork's table and its migration records live in a schema of
  their own.

This is separation, not isolation. Immich has no extension points for a second upload protocol, so some edits inside
Immich's files are unavoidable. The sections below say where they are and why each one exists.

## How the numbers were measured

The comparison is Immich `v3.4.2` against this release's commit, including this report and the README section that
refers to it. Each file that differs was counted from the diff (`git diff --numstat`) and read by area. Files absent
from `v3.4.2` are counted as new; files present in both are counted as changed.

| Kind      | What it covers                                                                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source    | Hand-written code: server TypeScript, web application TypeScript and Svelte, Android application Dart, and the two installation shell scripts.                                                           |
| Tests     | Unit, database and end-to-end tests, test helpers and their mocks.                                                                                                                                       |
| Generated | Files produced by a tool and never edited by hand: the OpenAPI description, the SDK client, database query modules and the lockfiles.                                                                    |
| CI        | Workflows, test harnesses and scripts used only by CI.                                                                                                                                                   |
| Docs      | Markdown documentation, the repository's issue and pull-request templates, and both design folders (`rufh/design/`, and the logos in Immich's `design/`).                                                |
| Config    | Build and identity files: the Android and iOS application identity (name, id and the stock icon files the fork replaces), the fork's image layer (`rufh/Dockerfile`), and the server's package manifest. |

Two things to keep in mind when reading the figures:

- **The counts include the original pull request.** The first commit of the fork contains mertalev's server work,
  reapplied onto Immich v3.4.2. "New file" therefore means a file that stock Immich does not ship, including five
  server files first created by that pull request (the upload controller, service, DTO and two of their tests). Those
  files are counted as new because stock Immich never has them: a rebase onto stock Immich does not touch them either
  way.
- **Some of the pull request's changes inside Immich's files were later reverted.** The fork has already undone most
  of them: [`server/src/services/asset-media.service.ts`](../server/src/services/asset-media.service.ts) and
  [`server/src/repositories/asset-job.repository.ts`](../server/src/repositories/asset-job.repository.ts), both edited
  by the pull request, are byte-identical to `v3.4.2` again, and the pull request's extra asset status and migration
  are gone. The resumable upload no longer runs on Immich's own asset-insert path.

## The numbers

The tables give exact counts for this commit; only the rounded figures in the README are approximate. Counts move a
little whenever the code or documentation changes, this report included.

| Kind      | New files | Lines in new files | Immich files changed | Lines added / removed in them | Share of added lines in new files |
| --------- | --------- | ------------------ | -------------------- | ----------------------------- | --------------------------------- |
| Source    | 48        | 9,154              | 44                   | +450 / −261                   | 95.3%                             |
| Tests     | 53        | 22,387             | 9                    | +210 / −29                    | 99.1%                             |
| Generated | 1         | 278                | 5                    | +110 / −29                    | 71.6%                             |
| CI        | 26        | 4,831              | 0                    | +0 / −0                       | 100.0%                            |
| Docs      | 29 | 3,986 | 16 | +544 / −544 | 88.0% |
| Config    | 20        | 41                 | 111                  | +236 / −528                   | 14.8%                             |
| **All**   | **177** | **40,677** | **185** | **+1,550 / −1,391** | **96.3%** |

Hand-written code (source and tests together): about **98%** of the added lines are in new files, and about 48 Immich
code files change. The full total is slightly lower than the source figure because generated and documentation files
change inside Immich's own files more than the code does.

The same totals by area, to show that they add up:

| Area                    | New files                                                    | New lines                             | Immich files changed |
| ----------------------- | ------------------------------------------------------------ | ------------------------------------- | -------------------- |
| Server                  | 58                                                           | 16,433                                | 27                   |
| Database                | counted within the server row                                | counted within the server row         | 0                    |
| Android application     | 47                                                           | 11,712                                | 120                  |
| Web application         | 13 | 383 | 16 |
| API description and SDK | 0                                                            | 0                                     | 2                    |
| End-to-end tests        | 2                                                            | 1,893                                 | 2                    |
| CI and scripts          | 28 (2 are the installation scripts, counted as source above) | 6,270 (1,439 counted as source above) | 1 |
| Documentation           | 29 | 3,986 | 16 |
| Root lockfile           | 0                                                            | 0                                     | 1                    |
| **All**                 | **177** | **40,677** | **185** |

## Server

### New files

Twenty-five hand-written source files (~4,300 lines), one generated SQL query file (~280 lines), and twenty-nine test
files and helpers (~11,600 lines). Of the server lines added since Immich v3.4.2, about **99%** are in these new files.

<details>
<summary>Server new source files (25 files, ~4,300 lines) and test/generated file breakdown</summary>

| File                                                                                                                     | Lines | Purpose                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------ | ----- | -------------------------------------------------------------------------------------------------------------- |
| [`src/services/asset-upload.service.ts`](../server/src/services/asset-upload.service.ts)                                 | 1,528 | The resumable upload protocol: start, append, complete, cancel and cleanup.                                    |
| [`src/repositories/asset-upload.repository.ts`](../server/src/repositories/asset-upload.repository.ts)                   | 653   | All reads and writes of the fork's table, its locks and state; completion inserts the asset.                   |
| [`src/controllers/asset-upload.controller.ts`](../server/src/controllers/asset-upload.controller.ts)                     | 401   | The HTTP routes under `/upload`, left out of the OpenAPI description.                                          |
| [`src/dtos/asset-upload.dto.ts`](../server/src/dtos/asset-upload.dto.ts)                                                 | 274   | Request and response schemas for those routes.                                                                 |
| [`src/utils/rufh-schema.ts`](../server/src/utils/rufh-schema.ts)                                                         | 244   | The fork's migration runner, the earlier layout's move, and the search path of a database user named `rufh`.   |
| [`src/services/asset-upload-bootstrap.service.ts`](../server/src/services/asset-upload-bootstrap.service.ts)             | 171   | The startup pass: files into and out of the partials folder, the finalise queue and the gauge.                 |
| [`src/services/asset-upload-cli.service.ts`](../server/src/services/asset-upload-cli.service.ts)                         | 94    | The service behind those commands.                                                                             |
| [`src/commands/rufh.command.ts`](../server/src/commands/rufh.command.ts)                                                 | 96    | The `rufh-doctor` and `rufh-purge` administrative commands.                                                    |
| [`src/utils/upload-retry.ts`](../server/src/utils/upload-retry.ts)                                                       | 72    | Retry and back-off headers, with the refusal count.                                                            |
| [`src/repositories/upload-storage.repository.ts`](../server/src/repositories/upload-storage.repository.ts)               | 62    | The upload's file operations: append and overwrite streams, syncs, truncates.                                  |
| [`src/utils/upload-lock.ts`](../server/src/utils/upload-lock.ts)                                                         | 59    | Advisory lock helpers on a database connection.                                                                |
| [`src/utils/upload-limit.ts`](../server/src/utils/upload-limit.ts)                                                       | 59    | Caps concurrent upload locks, and the upload's size constants.                                                 |
| [`src/schema/rufh-migrations/0001-CreateAssetUpload.ts`](../server/src/schema/rufh-migrations/0001-CreateAssetUpload.ts) | 44    | Creates the fork's table in the fork's schema.                                                                 |
| [`src/utils/upload-mismatch.ts`](../server/src/utils/upload-mismatch.ts)                                                 | 43    | Remembers checksum mismatches so a client can recover.                                                         |
| [`src/utils/upload-path.ts`](../server/src/utils/upload-path.ts)                                                         | 41    | Where unfinished and finished files go, and the move between them.                                             |
| [`src/schema/tables/asset-upload.table.ts`](../server/src/schema/tables/asset-upload.table.ts)                           | 40    | Row type for the fork's table, and the database type that includes it.                                         |
| [`src/dtos/upload-config.dto.ts`](../server/src/dtos/upload-config.dto.ts)                                               | 43    | The fork's configuration fields and their defaults.                                                            |
| [`src/utils/upload-timer.ts`](../server/src/utils/upload-timer.ts)                                                       | 36    | Idle timer on request bodies.                                                                                  |
| [`src/utils/upload-abort.ts`](../server/src/utils/upload-abort.ts)                                                       | 36    | Aborts the previous request on the same upload.                                                                |
| [`src/utils/upload-app.ts`](../server/src/utils/upload-app.ts)                                                           | 34    | The upload's Express setup: exposed headers and the fallback counter.                                          |
| [`src/repositories/upload-telemetry.repository.ts`](../server/src/repositories/upload-telemetry.repository.ts)           | 24    | The upload failure counter, with its reason.                                                                   |
| [`src/utils/upload-fallback.ts`](../server/src/utils/upload-fallback.ts)                                                 | 21    | Middleware counting finished standard-upload fallbacks, excluding authentication failures.                     |
| [`src/utils/upload-database.ts`](../server/src/utils/upload-database.ts)                                                 | 14    | Which database errors of the upload's queries are expected.                                                    |
| [`src/utils/rufh-release.ts`](../server/src/utils/rufh-release.ts)                                                       | 153   | The daily release check: the fork's latest release on Immich's channel, compared by release number, announced. |
| [`src/services/rufh-release.service.ts`](../server/src/services/rufh-release.service.ts)                                 | 25    | Sends a still-newer fork release to each client that connects.                                                 |

One generated file, about 280 lines:
[`src/queries/asset.upload.repository.sql`](../server/src/queries/asset.upload.repository.sql), the generated SQL for
the upload repository. The build writes it afresh each time; it is never edited by hand.

Twenty-nine test files and test helpers, about 11,600 lines. The largest are
[`src/services/asset-upload.service.spec.ts`](../server/src/services/asset-upload.service.spec.ts) (4,099),
[`test/medium/specs/services/asset-upload.service.spec.ts`](../server/test/medium/specs/services/asset-upload.service.spec.ts)
(1,549),
[`test/medium/specs/repositories/asset-upload.repository.spec.ts`](../server/test/medium/specs/repositories/asset-upload.repository.spec.ts)
(1,001), [`src/controllers/asset-upload.controller.spec.ts`](../server/src/controllers/asset-upload.controller.spec.ts)
(758) and [`test/medium/specs/services/upload-parity.spec.ts`](../server/test/medium/specs/services/upload-parity.spec.ts)
(690). The fork's cases for Immich's own services (configuration, queue and the database lock tests) are in files of
their own named after Immich's, such as [`config.dto.upload.spec.ts`](../server/src/dtos/config.dto.upload.spec.ts) and
[`queue.service.upload.spec.ts`](../server/src/services/queue.service.upload.spec.ts), so Immich's spec files stay
stock. Two helpers, [`test/asset-upload.utils.ts`](../server/test/asset-upload.utils.ts) and
[`test/asset-upload.medium.ts`](../server/test/asset-upload.medium.ts), give the fork's tests what they need from
Immich's test factories without changing them.

</details>

### Immich files changed (19 source, 6 tests, 2 generated/config)

Most edits are small registration lines, config/job entries, quota queries, and the migration/version-check hooks.
Immich's `server/Dockerfile` is unchanged; the release builds Immich's image first and adds [`rufh/Dockerfile`](Dockerfile)
on top.

<details>
<summary>Server changed Immich files (27 files)</summary>

#### Source (19)

| File                                                                                                 | +/−    | Why it changes                                                                                                           |
| ---------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------ |
| [`src/repositories/user.repository.ts`](../server/src/repositories/user.repository.ts)               | +17/−6 | Storage quota now counts reserved space.                                                                                 |
| [`src/enum.ts`](../server/src/enum.ts)                                                               | +13    | Upload header, job and bootstrap-order names.                                                                            |
| [`src/dtos/config.dto.ts`](../server/src/dtos/config.dto.ts)                                         | +16/−1 | One line for each of the fork's configuration fields and defaults, defined in a file of their own.                       |
| [`src/repositories/database.repository.ts`](../server/src/repositories/database.repository.ts)       | +8/−1  | The hook that runs the fork's migrations after Immich's.                                                                 |
| [`src/app.common.ts`](../server/src/app.common.ts)                                                   | +6/−1  | Calls the upload's Express setup: the fallback counter and exposed CORS headers.                                         |
| [`src/repositories/index.ts`](../server/src/repositories/index.ts)                                   | +7     | Registers the upload repositories.                                                                                       |
| [`src/services/index.ts`](../server/src/services/index.ts)                                           | +8     | Registers the fork's four services.                                                                                      |
| [`src/services/queue.service.ts`](../server/src/services/queue.service.ts)                           | +6     | Schedules the nightly cleanup of stale uploads.                                                                          |
| [`src/utils/database.ts`](../server/src/utils/database.ts)                                           | +5     | Skips the upload's expected query errors in Immich's error log.                                                          |
| [`src/commands/index.ts`](../server/src/commands/index.ts)                                           | +4     | Registers the fork's administrative commands.                                                                            |
| [`src/main.ts`](../server/src/main.ts)                                                               | +3/−1  | Sets the search path of a database user named `rufh` before the workers start.                                           |
| [`src/types.ts`](../server/src/types.ts)                                                             | +4     | Job-list entries.                                                                                                        |
| [`src/repositories/event.repository.ts`](../server/src/repositories/event.repository.ts)             | +3     | An event type for an aborted upload.                                                                                     |
| [`src/controllers/index.ts`](../server/src/controllers/index.ts)                                     | +2     | Registers the upload controller.                                                                                         |
| [`src/repositories/websocket.repository.ts`](../server/src/repositories/websocket.repository.ts)     | +4     | Sends an aborted-upload event and a newer fork release to connected clients.                                             |
| [`src/services/version.service.ts`](../server/src/services/version.service.ts)                       | +17/−1 | Its version check also looks for the fork's releases, on Immich's release channel; turning the fork's switch on runs it. |
| [`src/emails/components/immich.layout.tsx`](../server/src/emails/components/immich.layout.tsx)       | +1/−5  | Shows the fork's logo, sent inside the email.                                                                            |
| [`src/repositories/email.repository.ts`](../server/src/repositories/email.repository.ts)             | +22/−8 | Attaches the logo to every email; a template preview shows it inline.                                                    |
| [`src/services/notification-admin.service.ts`](../server/src/services/notification-admin.service.ts) | +3     | Marks the template previews, so they show the logo in the browser.                                                       |

#### Tests (6)

| File                                                                                                 | +/−    | Why it changes                                                                         |
| ---------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------- |
| [`test/utils.ts`](../server/test/utils.ts)                                                           | +6/−3  | The fork's repository in the test service factory.                                     |
| [`src/services/system-config.service.spec.ts`](../server/src/services/system-config.service.spec.ts) | +9     | New configuration defaults.                                                            |
| [`src/controllers/index.spec.ts`](../server/src/controllers/index.spec.ts)                           | +7     | The route ledger gains the shared-link upload routes.                                  |
| [`src/services/queue.service.spec.ts`](../server/src/services/queue.service.spec.ts)                 | +2     | The nightly cleanup in the expected job list.                                          |
| [`src/services/version.service.spec.ts`](../server/src/services/version.service.spec.ts)             | +77/−6 | Each release check runs without the other; the fork's can be turned off, and on again. |
| [`src/repositories/email.repository.spec.ts`](../server/src/repositories/email.repository.spec.ts)   | +29    | The logo is attached to each email that is sent.                                       |

#### Generated and config (2)

| File                                                                           | +/− | Kind      | Why it changes                              |
| ------------------------------------------------------------------------------ | --- | --------- | ------------------------------------------- |
| [`src/queries/user.repository.sql`](../server/src/queries/user.repository.sql) | +7  | generated | Regenerated after the quota query changed.  |
| [`package.json`](../server/package.json)                                       | +2  | config    | `structured-headers`; ships the email logo. |

</details>

## Database

The database side is kept in a schema of its own. The fork's only table lives in the `rufh` schema, and its migration
records live in `rufh.rufh_migrations`, not in Immich's `kysely_migrations`.

- New files: the migration that creates the table
  ([`0001-CreateAssetUpload.ts`](../server/src/schema/rufh-migrations/0001-CreateAssetUpload.ts)), the
  [table's row type](../server/src/schema/tables/asset-upload.table.ts) and the
  [migration runner](../server/src/utils/rufh-schema.ts), plus the repository and its generated SQL counted in the
  server section above.
- Immich files changed: none. Immich's migrations folder is identical to `v3.4.2`, and CI fails if that ever changes.
- The one write outside the fork's schema is on databases written by an early pre-release layout: the fork moves its
  table out of `public` and removes its own four migration rows from Immich's table. That path is idempotent and does
  not run on a database built by a current release.
- The fork's table has foreign keys to Immich's `user` and `shared_link` tables and uses three objects from Immich's
  `public` schema: `immich_uuid_v7()`, `asset_visibility_enum` and `updated_at()`. If a future Immich release renames
  any of those, the fork's migration needs the matching change at that rebase.

Removing it: [`revert-to-immich.sh`](revert-to-immich.sh) drops the `rufh` schema and its records with the server
stopped. Standard Immich starts against the same database afterwards; completed photographs and videos are ordinary
Immich assets and are not touched.

## Android application

### New files

Thirteen application source files (~3,200 lines), sixteen test files (~8,500 lines), and two identity files. The fork's
reservations live in `immich_rufh.sqlite` next to Immich's database (leaving Immich's database at stock schema version
35), and about **97%** of added mobile lines live in new files.

<details>
<summary>Mobile new source files (13 files, ~3,200 lines), tests, and identity files</summary>

| File                                                                                                                                 | Lines | Purpose                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----- | ----------------------------------------------------------------------------------------- |
| [`lib/services/rufh_upload_worker.dart`](../mobile/lib/services/rufh_upload_worker.dart)                                             | 1,445 | Per-file state machine: create, append loop, re-sync, rollback and restart, result.       |
| [`lib/repositories/rufh_client.dart`](../mobile/lib/repositories/rufh_client.dart)                                                   | 797   | HTTP client for the RUFH endpoints.                                                       |
| [`lib/services/rufh_protocol.dart`](../mobile/lib/services/rufh_protocol.dart)                                                       | 198   | The wire contract: headers, version, part sizing, dictionary encoding.                    |
| [`lib/services/rufh_upload_router.dart`](../mobile/lib/services/rufh_upload_router.dart)                                             | 197   | Sends each upload the resumable or the standard way, and keeps the reservations in order. |
| [`lib/services/upload_capability.service.dart`](../mobile/lib/services/upload_capability.service.dart)                               | 175   | The capability probe and its cache; revalidation when the server address changes.         |
| [`lib/data/db/rufh/main_database_repair.dart`](../mobile/lib/data/db/rufh/main_database_repair.dart)                                 | 95    | Moves the table the fork's earlier app kept in Immich's database to the fork's own.       |
| [`lib/data/db/rufh/database.dart`](../mobile/lib/data/db/rufh/database.dart)                                                         | 34    | The fork's own database file, `immich_rufh.sqlite`.                                       |
| [`lib/domain/models/upload_capability.model.dart`](../mobile/lib/domain/models/upload_capability.model.dart)                         | 32    | The capability value type.                                                                |
| [`lib/data/db/rufh/table/rufh_upload.dart`](../mobile/lib/data/db/rufh/table/rufh_upload.dart)                                       | 32    | The table for one in-flight reservation.                                                  |
| [`lib/data/db/rufh/dao/rufh_upload.dart`](../mobile/lib/data/db/rufh/dao/rufh_upload.dart)                                           | 28    | The data-access object for that table.                                                    |
| [`lib/services/asset_metadata_builder.dart`](../mobile/lib/services/asset_metadata_builder.dart)                                     | 27    | The stock metadata builder, extracted so both upload paths share it.                      |
| [`lib/widgets/common/app_bar_dialog/rufh_release_notice.dart`](../mobile/lib/widgets/common/app_bar_dialog/rufh_release_notice.dart) | 88    | A newer fork release, and the warning under Immich's own update notice.                   |
| [`lib/providers/rufh_release.provider.dart`](../mobile/lib/providers/rufh_release.provider.dart)                                     | 35    | Reads the server's release notice and which fork release the server runs.                 |

Sixteen test files, about 8,500 lines:
[`rufh_upload_worker_test.dart`](../mobile/test/services/rufh_upload_worker_test.dart) (4,960),
[`rufh_client_test.dart`](../mobile/test/repositories/rufh_client_test.dart) (1,051),
[`rufh_foreground_upload.service_test.dart`](../mobile/test/services/rufh_foreground_upload.service_test.dart) (887),
[`upload_capability.service_test.dart`](../mobile/test/services/upload_capability.service_test.dart) (389),
[`rufh_protocol_test.dart`](../mobile/test/services/rufh_protocol_test.dart) (289),
[`rufh_main_database_repair_test.dart`](../mobile/test/drift/main/rufh_main_database_repair_test.dart) (176),
[`auth_provider_test.dart`](../mobile/test/providers/auth_provider_test.dart) (120),
[`rufh_upload_repository_test.dart`](../mobile/test/repositories/rufh_upload_repository_test.dart) (100),
[`asset_metadata_builder_test.dart`](../mobile/test/services/asset_metadata_builder_test.dart) (89),
[`rufh_release_provider_test.dart`](../mobile/test/providers/rufh_release_provider_test.dart) (128),
[`rufh_backup_provider_test.dart`](../mobile/test/providers/backup/rufh_backup_provider_test.dart) (65),
[`rufh_icon_fits_circle_test.dart`](../mobile/test/utils/rufh_icon_fits_circle_test.dart) (57),
[`rufh_icon_dark_test.dart`](../mobile/test/utils/rufh_icon_dark_test.dart) (73),
[`rufh_logo_theme_test.dart`](../mobile/test/widgets/common/rufh_logo_theme_test.dart) (22),
[`rufh_loading_indicator_test.dart`](../mobile/test/widgets/common/rufh_loading_indicator_test.dart) (66) and
[`rufh_app_name_test.dart`](../mobile/test/utils/rufh_app_name_test.dart) (36).

Two identity files: [`android/app/rufh.gradle`](../mobile/android/app/rufh.gradle), the fork's application id and
launcher name, applied by one line in Immich's `build.gradle`; and
[`ios/Signing.local.xcconfig`](../mobile/ios/Signing.local.xcconfig), the fork's bundle id and app group, which Immich's
`Signing.xcconfig` already includes when it exists.

The fork's icons replace Immich's own files under their stock names: Android's `src/main/res` launcher mipmaps and
adaptive icon layers, iOS's `AppIcon.appiconset`, and the web's `web/static` icon files. The iOS set holds one picture
each for light, dark and tinted, from which Xcode makes every size, so 33 of Immich's smaller ones are deleted. The two
Android icon layers, the dark loading-screen pictures, the dark in-app logo and the one without letters are new
files; no asset catalogue is added. The app store pictures and one picture in the app's "What's new" list show the
fork's logo under Immich's file names.

The fork's reservations live in a database file of their own, `immich_rufh.sqlite`, next to Immich's. Immich's
`database.dart` and its schema snapshots are stock: Immich's database stays at Immich's schema version 35, so the fork
takes no schema number Immich may use. A database written by the fork's earlier app (which numbered its own steps 36 and 37) is repaired once, before Drift opens it, and an earlier app installed over this one recreates its table.

The two largest new files import no Immich service, provider or generated API client. Besides the fork's own files, they
use Immich's settings store (for the server address) and four Immich files: the local asset repository, the authenticated
network client and the asset metadata model (all unchanged), and the upload result type (changed, below).

</details>

### Immich files changed (16 source, 14 tests/config/generated, and the icon and logo files)

The fork touches no route table or settings page, and in the entry point only the app's name; four providers change
alongside the foreground upload router hook and the identity, name and icon files.

<details>
<summary>Mobile changed Immich files (30 files, icons and logos not listed)</summary>

#### Source (16)

| File                                                                                                                                   | +/−      | Why it changes                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [`lib/services/foreground_upload.service.dart`](../mobile/lib/services/foreground_upload.service.dart)                                 | +146/−44 | One call to the fork's upload router per asset, and the bundled fixes to the stock upload loop (per-run cancellation, live-photo ordering). |
| [`lib/repositories/upload.repository.dart`](../mobile/lib/repositories/upload.repository.dart)                                         | +43/−2   | The upload result gains three flags and two factories; the defaults keep the standard meaning.                                              |
| [`lib/providers/auth.provider.dart`](../mobile/lib/providers/auth.provider.dart)                                                       | +24/−12  | Injects the capability service and probes after credentials are saved.                                                                      |
| [`lib/services/api.service.dart`](../mobile/lib/services/api.service.dart)                                                             | +9       | Re-probes capability when the resolved server address changes.                                                                              |
| [`lib/providers/app_life_cycle.provider.dart`](../mobile/lib/providers/app_life_cycle.provider.dart)                                   | +5/−4    | Awaits hashing, then resumes a backup once.                                                                                                 |
| [`lib/providers/backup/backup.provider.dart`](../mobile/lib/providers/backup/backup.provider.dart)                                     | +4/−1    | Guards against completing a cancel token twice.                                                                                             |
| [`lib/data/data_controller.dart`](../mobile/lib/data/data_controller.dart)                                                             | +3       | Runs the one-time repair before Immich's database opens.                                                                                    |
| [`lib/domain/models/store.model.dart`](../mobile/lib/domain/models/store.model.dart)                                                   | +3       | The upload-capability cache key, at 1142, far from Immich's own ids.                                                                        |
| [`lib/providers/websocket.provider.dart`](../mobile/lib/providers/websocket.provider.dart)                                             | +5       | Hands the server's notice of a newer fork release to the fork's provider.                                                                   |
| [`lib/widgets/common/app_bar_dialog/app_bar_server_info.dart`](../mobile/lib/widgets/common/app_bar_dialog/app_bar_server_info.dart)   | +3       | Shows the fork's release notice and warning.                                                                                                |
| [`lib/main.dart`](../mobile/lib/main.dart)                                                                                             | +1/−1    | The app's name in the recent apps list.                                                                                                     |
| [`lib/pages/common/splash_screen.page.dart`](../mobile/lib/pages/common/splash_screen.page.dart)                                       | +2/−6    | The same name on the loading screen, and the shared logo widget.                                                                            |
| [`lib/widgets/common/immich_logo.dart`](../mobile/lib/widgets/common/immich_logo.dart)                                                 | +2/−1    | The dark logo in a dark theme.                                                                                                              |
| [`lib/widgets/common/app_bar_dialog/app_bar_profile_info.dart`](../mobile/lib/widgets/common/app_bar_dialog/app_bar_profile_info.dart) | +2/−2    | The same for the round picture when nobody is logged in.                                                                                    |
| [`lib/widgets/common/immich_loading_indicator.dart`](../mobile/lib/widgets/common/immich_loading_indicator.dart)                       | +4/−2    | The logo that turns while something loads has no letters.                                                                                   |
| [`lib/widgets/forms/login/login_form.dart`](../mobile/lib/widgets/forms/login/login_form.dart)                                         | +8/−2    | The same for the logo that turns on the login page.                                                                                         |

#### Tests, config and generated (14)

| File                                                                                                                  | +/−     | Kind      | Why it changes                                     |
| --------------------------------------------------------------------------------------------------------------------- | ------- | --------- | -------------------------------------------------- |
| [`test/providers/app_life_cycle_provider_test.dart`](../mobile/test/providers/app_life_cycle_provider_test.dart)      | +69/−20 | tests     | Adapts to the once-only resume.                    |
| [`ios/Runner/Info.plist`](../mobile/ios/Runner/Info.plist)                                                            | +4/−3   | config    | Background task identifiers and the launcher name. |
| [`ios/Runner/Core/URLSessionManager.swift`](../mobile/ios/Runner/Core/URLSessionManager.swift)                        | +2/−1   | config    | Keychain label under the fork's identity.          |
| [`ios/fastlane/Fastfile`](../mobile/ios/fastlane/Fastfile)                                                            | +2/−1   | config    | The bundle id base.                                |
| [`android/app/build.gradle`](../mobile/android/app/build.gradle)                                                      | +1      | config    | Applies `rufh.gradle`.                             |
| [`pubspec.yaml`](../mobile/pubspec.yaml)                                                                              | +1/−1   | config    | The fork's build number.                           |
| [`android/fastlane/Appfile`](../mobile/android/fastlane/Appfile)                                                      | +1/−1   | config    | The package name.                                  |
| [`ios/fastlane/Appfile`](../mobile/ios/fastlane/Appfile)                                                              | +1/−1   | config    | The bundle id.                                     |
| [`android/app/src/main/AndroidManifest.xml`](../mobile/android/app/src/main/AndroidManifest.xml)                      | +6/−6   | config    | The name in the share menu.                        |
| [`android/app/src/main/res/values/strings.xml`](../mobile/android/app/src/main/res/values/strings.xml)                | +1/−1   | config    | The name in the widget list.                       |
| [`RandomConfigure.kt`](../mobile/android/app/src/main/kotlin/app/alextran/immich/widget/configure/RandomConfigure.kt) | +1/−1   | config    | The name in the widget setup.                      |
| [`ios/WidgetExtension/widgets/MemoryWidget.swift`](../mobile/ios/WidgetExtension/widgets/MemoryWidget.swift)          | +2/−2   | config    | The name in the widget list.                       |
| [`flutter_native_splash.yaml`](../mobile/flutter_native_splash.yaml)                                                  | +2/−2   | config    | The dark loading-screen pictures.                  |
| [`mise.lock`](../mobile/mise.lock)                                                                                    | +27/−29 | generated | Toolchain pins changed by the fork's build.        |

</details>

## Web application

The web app shows administrators a newer fork release in its sidebar, next to Immich's release link, and under Immich's
link a warning that names both versions. Four source files of the fork's own, in
[`web/src/lib/rufh`](../web/src/lib/rufh), about 110 lines: the link and the warning
([`RufhReleaseLink.svelte`](../web/src/lib/rufh/RufhReleaseLink.svelte)), the manager that receives the server's notice
and the rule for what is shown ([`rufh-release.ts`](../web/src/lib/rufh/rufh-release.ts), which links only to the
fork's releases), and the fork's logo for the pages, which `@immich/ui` draws ([`logo.ts`](../web/src/lib/rufh/logo.ts),
with four pictures). Five test files. Nine Immich files change: `ServerStatus.svelte` (+3, places the link),
`stores/websocket.ts` (+2, the type of the fork's release event), `NewVersionCheckSettings.svelte` (+6, the switch for the fork's release check, whose English text is in
`i18n/en.json`, +2) and
`OnboardingServerPrivacy.svelte` (+1/−1), whose privacy text names `api.github.com` too, and four files that name the
fork: the browser tab titles in `+layout.svelte` (+3/−1, with the call that sets the logo), `SharedLinkPage.svelte` and
`SharedLinkErrorPage.svelte` (+1/−1 each), and the installed web app's name in
[`manifest.json`](../web/static/manifest.json) (+2/−2). The ninth is the drawing that turns while the web app loads, in
[`app.html`](../web/src/app.html) (+20/−49).

## API description and SDK

No new files. Two generated files change, by addition only; no Immich endpoint is removed or altered:

| File                                                                          | +/− | Why it changes                                                                                                    |
| ----------------------------------------------------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------- |
| [`open-api/immich-openapi-specs.json`](../open-api/immich-openapi-specs.json) | +46 | The fork's configuration fields and job names. The `/upload` routes are left out: no generated client calls them. |
| [`packages/sdk/src/fetch-client.ts`](../packages/sdk/src/fetch-client.ts)     | +18 | The SDK types regenerated from that description.                                                                  |

CI regenerates both and fails if they differ from the committed copy, so they are never merged by hand.

## End-to-end tests

| File                                                                                                                  | +/−          | Kind  | Why it changes                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ------------ | ----- | ------------------------------------------------------------------------------------------------- |
| [`e2e/src/specs/server/api/asset-upload.e2e-spec.ts`](../e2e/src/specs/server/api/asset-upload.e2e-spec.ts)           | +1,114 (new) | new   | The pull request's specification of the resumable upload protocol against a real server.          |
| [`e2e/src/specs/server/api/asset-upload.rufh.e2e-spec.ts`](../e2e/src/specs/server/api/asset-upload.rufh.e2e-spec.ts) | +779 (new)   | new   | The fork's own cases: truncation, mismatch recovery, quota, shared links and adversarial callers. |
| [`e2e/src/utils.ts`](../e2e/src/utils.ts)                                                                             | +10          | tests | One download helper, appended at the end.                                                         |
| [`e2e/package.json`](../e2e/package.json)                                                                             | +1           | tests | One dependency, `structured-headers`.                                                             |

Both specification files are new, so Immich's own end-to-end tests are untouched. The fork's cases are in a file of
their own, so the pull request's file stays close to its original.

## Build and lockfile

| File                                  | +/− | Kind      | Why it changes                                                    |
| ------------------------------------- | --- | --------- | ----------------------------------------------------------------- |
| [`pnpm-lock.yaml`](../pnpm-lock.yaml) | +12 | generated | The lockfile entry for the one dependency the pull request added. |

The root Dockerfile, the compose files and the root package manifest are untouched.

## CI and scripts

Twenty-six new CI files, about 4,600 lines, and no Immich workflow edited:

| Group                   | Files | Lines | Purpose                                                                                                      |
| ----------------------- | ----- | ----- | ------------------------------------------------------------------------------------------------------------ |
| Fork workflows          | 5     | 1,241 | Server, web and application tests, migration and way-back checks, the release gate and the iOS build.        |
| Migration harness       | 6     | 1,949 | Upgrade, rollback, revert and setup-script scenarios; API harness and its tests; static checks; job summary. |
| End-to-end environment  | 7     | 16    | A compose override and a small geodata set so a server built on the host can start.                          |
| Upstream base record    | 1     | 1     | The Immich release the branch is based on, read by CI.                                                       |
| Documentation check     | 1     | 98    | Fails when a Dart documentation comment is attached to another declaration.                                  |
| Migration documentation | 1     | 112   | Fails when the migration guide, its required sections or its links are missing.                              |
| Figures check           | 1     | 216   | Fails when the report's totals tables or the README's rounded figures no longer match the code.              |
| Release documentation   | 2     | 495   | Fails on a broken link, a stale install command or a wrong version in the release docs; its tests.           |
| Setup script tests      | 1     | 403   | Unit tests of `rufh-setup.sh` against a stand-in for Docker.                                                 |
| APK check               | 1     | 99    | Checks the signed release APK.                                                                               |

The fork's workflows are self-contained: pinned action commits and scoped permissions. They need no organisation
secrets (the Android signing key is kept in three repository secrets), and they reuse Immich's own build tasks rather
than duplicating them.

Two new installation scripts, about 1,450 lines, are counted as source in the totals above:

| File                                         | Lines | Purpose                                                            |
| -------------------------------------------- | ----- | ------------------------------------------------------------------ |
| [`rufh-setup.sh`](rufh-setup.sh)             | 1,021 | Installs, snapshots, restores, or downgrades the fork on Compose.  |
| [`revert-to-immich.sh`](revert-to-immich.sh) | 418   | Removes the fork's database and file data with the server stopped. |

Immich's own `install.sh` (107 lines), which installs official Immich, is removed so that it is not mistaken for the
fork's installer; it counts as one changed Immich source file.

## Documentation

New files: this report, [`DEPLOYMENT.md`](DEPLOYMENT.md), [`OVERVIEW.md`](OVERVIEW.md), [`MIGRATION.md`](MIGRATION.md),
[`UPSTREAM.md`](UPSTREAM.md), [`TESTING.md`](TESTING.md), [`CHANGELOG.md`](CHANGELOG.md),
[`RELEASE-NOTES.md`](RELEASE-NOTES.md), [`ROADMAP.md`](ROADMAP.md), [`IOS-RC-NOTES.md`](IOS-RC-NOTES.md), the
[migration harness README](../.github/migration-check/README.md), and the [design folder](design): the README wordmarks
(light and dark) and the logo source set (the compact logo, the inline and stacked lockups and the text), and four
issue forms in `.github/ISSUE_TEMPLATE`. The web and app icons, and the logos in Immich's own
`design/` folder, are Immich's files, replaced in place.

Besides the 12 logos in `design/`, four Immich files change:

| File                                                                                  | +/−       | Why it changes                                                                                            |
| ------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------- |
| [`README.md`](../README.md)                                                           | +184/−119 | The root README is replaced by the fork's front page. This is the highest-conflict file outside the code. |
| [`.github/ISSUE_TEMPLATE/bug_report.yaml`](../.github/ISSUE_TEMPLATE/bug_report.yaml) | +77/−90   | A fork-specific issue form.                                                                               |
| [`.github/ISSUE_TEMPLATE/config.yml`](../.github/ISSUE_TEMPLATE/config.yml)           | +6/−12    | The fork's issue contacts.                                                                                |
| [`.github/pull_request_template.md`](../.github/pull_request_template.md)             | +5/−37    | The fork's pull-request checks, replacing Immich's checklist.                                             |

The rest of the documentation lives in `rufh/` and the migration harness folder.

## Removing the fork's code

| Area                    | What removal takes                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server                  | Delete the 55 new files (one of them a generated query file) and `rufh/Dockerfile`; revert the 17 source edits (most of them registration lines), the 5 changed test files and the package manifest; regenerate `user.repository.sql`.                                                                                                                        |
| Database                | Drop the `rufh` schema and its records. [`revert-to-immich.sh`](revert-to-immich.sh) does this without the fork's image; on an early pre-release layout it also removes the fork's four rows from Immich's migration table. Immich's own tables and migrations are untouched.                                                                                 |
| Android application     | Delete 13 source files, 16 test files, the two identity files and the Android and iOS launcher icon folders; restore 15 Dart files, 1 test file and 12 identity files to upstream and regenerate `mise.lock`. Immich's database is at Immich's own schema version, so the data does not stand in the way; the fork's reservations are in a file of their own. |
| API description and SDK | Regenerate both files.                                                                                                                                                                                                                                                                                                                                        |
| Web application         | Delete `web/src/lib/rufh` (four source files, four pictures and five tests); revert the nine edited Immich files.                                                                                                                                                                                                                                             |
| End-to-end tests        | Delete the two new specifications; revert the helpers added to `e2e/src/utils.ts` and one line of `e2e/package.json`.                                                                                                                                                                                                                                         |
| CI                      | Delete the fork's CI files. No Immich workflow was edited.                                                                                                                                                                                                                                                                                                    |
| Documentation           | Restore Immich's README and templates; delete `rufh/` (including the two scripts) and the migration harness folder.                                                                                                                                                                                                                                           |

Returning a running server to standard Immich is a separate, documented operation and does not require any of this:
the fork's data is in its own schema, and standard Immich starts against the same database without it. See
[DEPLOYMENT.md](DEPLOYMENT.md#planned-downgrade-uninstall-and-partial-files) and [MIGRATION.md](MIGRATION.md#rollback)
for the downgrade and cleanup steps.

## Where fork code still sits inside Immich's files

These are the places where the separation is incomplete, and the most useful targets for a later refactor. None of
them blocks a release.

| File                                                                                                                                                                                                                   | Change       | Why it is still there                                                                                                     | Plan                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`server/src/repositories/user.repository.ts`](../server/src/repositories/user.repository.ts)                                                                                                                          | +17/−6       | It changes Immich's own quota queries.                                                                                    | Leave it: a fork file cannot change those queries without changing Immich's behaviour.                                               |
| [`mobile/lib/services/foreground_upload.service.dart`](../mobile/lib/services/foreground_upload.service.dart)                                                                                                          | +146/−44     | One router call per asset, and stock fixes bundled with the resumable upload (per-run cancellation, live-photo ordering). | Offer the plain fixes upstream; the router call stays.                                                                               |
| [`mobile/lib/repositories/upload.repository.dart`](../mobile/lib/repositories/upload.repository.dart)                                                                                                                  | +43/−2       | The upload result type carries fork-only states.                                                                          | Leave it: the new flags default to the standard meaning, and a second result type would add mapping code.                            |
| [`mobile/lib/providers/app_life_cycle.provider.dart`](../mobile/lib/providers/app_life_cycle.provider.dart), [`mobile/lib/providers/backup/backup.provider.dart`](../mobile/lib/providers/backup/backup.provider.dart) | +5/−4, +4/−1 | Stock backup ordering changes that are not gated on resumable uploads.                                                    | The double-completion guard is a plain fix and should stay; decide whether the resume ordering is needed only for resumable uploads. |
| [`README.md`](../README.md)                                                                                                                                                                                            | whole file   | The fork's front page replaces Immich's.                                                                                  | Keep a short fork README that points to `rufh/`, so a rebase is a merge rather than a rewrite.                                       |
| OpenAPI description, SDK, lockfile and server query files                                                                                                                                                              | generated    | Their contents follow the code.                                                                                           | Regenerate; never merge.                                                                                                             |
| Issue and pull-request templates                                                                                                                                                                                       | +88/−139     | Fork-specific process documents.                                                                                          | Treat as fork-owned and re-apply on rebase, or keep Immich's with a short note.                                                      |

## How this is kept true over time

- **Rebases follow releases only.** The fork is rebased onto Immich release tags, never onto unreleased code.
  [`UPSTREAM.md`](UPSTREAM.md) documents the steps, and the release notes name the base version.
- **The migrations guard.** CI compares `server/src/schema/migrations` against the upstream release recorded in
  [`.github/rufh-upstream-base`](../.github/rufh-upstream-base) and fails on any difference. Fork migrations can only
  live in `server/src/schema/rufh-migrations`.
- **Generated files are regenerated and diffed.** CI rebuilds the OpenAPI description and the SDK and fails if the
  committed copies differ, so a hand-merge cannot survive.
- **The way back is tested, not assumed.** The migration harness runs standard Immich against a database previously
  used by the fork, and the revert script is exercised before a release. [TESTING.md](TESTING.md) describes the
  scenarios.
- **The changed Immich files are reviewed at each rebase.** They are few enough to read by eye; the table above is the
  list to read.
- **The figures are checked.** CI recounts the figures in this report and in the README's "Code separation" section
  on every change and fails when they drift: the tables must match exactly, the README's rounded figures within a
  small margin.

## Reproducing the numbers

From a clone of this repository, at the release tag:

```sh
git fetch https://github.com/immich-app/immich.git tag v3.4.2
git diff --numstat v3.4.2 <release-tag>
git diff --numstat v3.4.2 <release-tag> -- server/
git diff --numstat v3.4.2 <release-tag> -- mobile/
git diff --quiet v3.4.2 <release-tag> -- server/src/schema/migrations && echo identical
```

Classify each path by the table in "How the numbers were measured", then sum the added lines in files absent from
`v3.4.2` and in files present in both. The share is the new-file total divided by the sum of the two.
