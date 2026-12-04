# How the fork is kept apart from Immich

This report measures how much of this fork's code sits in files of its own and how much of it changes Immich's own
files. It is the technical detail behind the [code separation](../README.md#code-separation) section of the README.

The aim is practical. Every Immich release this fork follows has to be merged by hand, and every change inside Immich's
files makes that slower and riskier. Code in files of the fork's own is never touched by an upstream rebase; code
inside Immich's files is read again at every release. Keeping the second kind small is also what lets a user return to
standard Immich without unpicking the fork from Immich's code.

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

| Kind      | What it covers                                                                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source    | Hand-written code: server TypeScript, Android application Dart, and the two installation shell scripts.                                                                                   |
| Tests     | Unit, database and end-to-end tests, test helpers and their mocks.                                                                                                                        |
| Generated | Files produced by a tool and never edited by hand: the OpenAPI description, the SDK client, database query modules, the lockfile and two schema snapshots.                                |
| CI        | Workflows, test harnesses and scripts used only by CI.                                                                                                                                    |
| Docs      | Markdown documentation, the repository's issue and pull-request templates, and the design folder (the README wordmark, the icon sources and the web UI icons the server image copies in). |
| Config    | Build and identity files: the Android and iOS application identity (name, ids and the launcher icons), the server Dockerfile, and the server's package manifest.                          |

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

All figures are approximate. They are counted from the diff of this release and move a little whenever the code or
the documentation changes, this report included.

| Kind      | New files | Lines in new files | Immich files changed | Lines added / removed in them | Share of added lines in new files |
| --------- | --------- | ------------------ | -------------------- | ----------------------------- | --------------------------------- |
| Source    | 26        | 6,633              | 32                   | +861 / −93                    | 88.5%                             |
| Tests     | 24        | 18,462             | 17                   | +1,302 / −25                  | 93.4%                             |
| Generated | 3         | 199                | 8                    | +1,213 / −29                  | 14.1%                             |
| CI        | 20        | 3,090              | 0                    | +0 / −0                       | 100.0%                            |
| Docs      | 23        | 1,862              | 4                    | +664 / −271                   | 73.7%                             |
| Config    | 11        | 58                 | 12                   | +48 / −25                     | 54.7%                             |
| **All**   | **107**   | **30,304**         | **73**               | **+4,088 / −443**             | **88.1%**                         |

Hand-written code (source and tests together): about **92%** of the added lines are in new files, and about 49 Immich
code files change. The full total is slightly lower than the source figure because generated and documentation files
change inside Immich's own files more than the code does.

The same totals by area, to show that they add up:

| Area                    | New files                                                    | New lines                           | Immich files changed |
| ----------------------- | ------------------------------------------------------------ | ----------------------------------- | -------------------- |
| Server                  | 34                                                           | 13,179                              | 41                   |
| Database                | counted within the server row                                | counted within the server row       | 0                    |
| Android application     | 27                                                           | 9,686                               | 23                   |
| API description and SDK | 0                                                            | 0                                   | 2                    |
| End-to-end tests        | 1                                                            | 1,797                               | 2                    |
| CI and scripts          | 22 (2 are the installation scripts, counted as source above) | 3,780 (690 counted as source above) | 0                    |
| Documentation           | 23                                                           | 1,862                               | 4                    |
| Root lockfile           | 0                                                            | 0                                   | 1                    |
| **All**                 | **107**                                                      | **30,304**                          | **73**               |

## Server

### New files

Sixteen hand-written source files, about 3,200 lines:

| File                                                                                                                     | Lines | Purpose                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | ----- | -------------------------------------------------------------------------------------- |
| [`src/services/asset-upload.service.ts`](../server/src/services/asset-upload.service.ts)                                 | 1,463 | The resumable upload protocol: start, append, complete, cancel and cleanup.            |
| [`src/repositories/asset-upload.repository.ts`](../server/src/repositories/asset-upload.repository.ts)                   | 375   | All reads and writes of the fork's table; completion inserts the asset.                |
| [`src/controllers/asset-upload.controller.ts`](../server/src/controllers/asset-upload.controller.ts)                     | 374   | The HTTP routes under `/upload`.                                                       |
| [`src/dtos/asset-upload.dto.ts`](../server/src/dtos/asset-upload.dto.ts)                                                 | 274   | Request and response schemas for those routes.                                         |
| [`src/services/asset-upload-bootstrap.service.ts`](../server/src/services/asset-upload-bootstrap.service.ts)             | 108   | Startup round-down of torn uploads, and the finalise queue.                            |
| [`src/commands/rufh.command.ts`](../server/src/commands/rufh.command.ts)                                                 | 85    | The `rufh-doctor` and `rufh-purge` administrative commands.                            |
| [`src/utils/rufh-schema.ts`](../server/src/utils/rufh-schema.ts)                                                         | 138   | The fork's migration runner; moves the earlier layout out of Immich's migration table. |
| [`src/schema/rufh-migrations/0001-CreateAssetUpload.ts`](../server/src/schema/rufh-migrations/0001-CreateAssetUpload.ts) | 44    | Creates the fork's table in the fork's schema.                                         |
| [`src/schema/tables/asset-upload.table.ts`](../server/src/schema/tables/asset-upload.table.ts)                           | 34    | Row type for the fork's table.                                                         |
| [`src/utils/upload-abort.ts`](../server/src/utils/upload-abort.ts)                                                       | 36    | Aborts the previous request on the same upload.                                        |
| [`src/utils/upload-fallback.ts`](../server/src/utils/upload-fallback.ts)                                                 | 21    | Middleware counting standard-upload fallbacks.                                         |
| [`src/utils/upload-limit.ts`](../server/src/utils/upload-limit.ts)                                                       | 43    | Caps concurrent upload locks.                                                          |
| [`src/utils/upload-lock.ts`](../server/src/utils/upload-lock.ts)                                                         | 59    | Advisory lock helpers on a database connection.                                        |
| [`src/utils/upload-mismatch.ts`](../server/src/utils/upload-mismatch.ts)                                                 | 43    | Remembers checksum mismatches so a client can recover.                                 |
| [`src/utils/upload-retry.ts`](../server/src/utils/upload-retry.ts)                                                       | 76    | Retry and back-off headers, with telemetry.                                            |
| [`src/utils/upload-timer.ts`](../server/src/utils/upload-timer.ts)                                                       | 36    | Idle timer on request bodies.                                                          |

One generated file, about 200 lines:
[`src/queries/asset.upload.repository.sql`](../server/src/queries/asset.upload.repository.sql), the generated SQL for
the upload repository. The build writes it afresh each time; it is never edited by hand.

Seventeen test files, about 9,800 lines:

| File                                                                                                                                         | Lines |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| [`src/services/asset-upload.service.spec.ts`](../server/src/services/asset-upload.service.spec.ts)                                           | 3,925 |
| [`src/controllers/asset-upload.controller.spec.ts`](../server/src/controllers/asset-upload.controller.spec.ts)                               | 753   |
| [`src/dtos/asset-upload.dto.spec.ts`](../server/src/dtos/asset-upload.dto.spec.ts)                                                           | 219   |
| [`src/services/asset-upload-bootstrap.service.spec.ts`](../server/src/services/asset-upload-bootstrap.service.spec.ts)                       | 287   |
| [`src/utils/upload-abort.spec.ts`](../server/src/utils/upload-abort.spec.ts)                                                                 | 117   |
| [`src/utils/upload-fallback.spec.ts`](../server/src/utils/upload-fallback.spec.ts)                                                           | 56    |
| [`src/utils/upload-limit.spec.ts`](../server/src/utils/upload-limit.spec.ts)                                                                 | 136   |
| [`src/utils/upload-lock.spec.ts`](../server/src/utils/upload-lock.spec.ts)                                                                   | 182   |
| [`src/utils/upload-mismatch.spec.ts`](../server/src/utils/upload-mismatch.spec.ts)                                                           | 47    |
| [`src/utils/upload-retry.spec.ts`](../server/src/utils/upload-retry.spec.ts)                                                                 | 137   |
| [`src/utils/upload-timer.spec.ts`](../server/src/utils/upload-timer.spec.ts)                                                                 | 95    |
| [`test/medium/specs/services/asset-upload.service.spec.ts`](../server/test/medium/specs/services/asset-upload.service.spec.ts)               | 1,546 |
| [`test/medium/specs/repositories/asset-upload.repository.spec.ts`](../server/test/medium/specs/repositories/asset-upload.repository.spec.ts) | 922   |
| [`test/medium/specs/services/upload-parity.spec.ts`](../server/test/medium/specs/services/upload-parity.spec.ts)                             | 690   |
| [`test/medium/specs/repositories/database.repository.spec.ts`](../server/test/medium/specs/repositories/database.repository.spec.ts)         | 274   |
| [`test/medium/specs/repositories/rufh-schema.repository.spec.ts`](../server/test/medium/specs/repositories/rufh-schema.repository.spec.ts)   | 247   |
| [`test/medium/specs/utils/upload-lock.spec.ts`](../server/test/medium/specs/utils/upload-lock.spec.ts)                                       | 138   |

Of the server lines added since Immich v3.4.2, about **93%** are in these files.

### Immich files changed: source (24)

| File                                                                                             | +/−     | Why it changes                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------- |
| [`src/repositories/database.repository.ts`](../server/src/repositories/database.repository.ts)   | +151/−2 | Upload locks, a clock helper, fork state and purge, and the hook that runs the fork's migrations. |
| [`src/services/cli.service.ts`](../server/src/services/cli.service.ts)                           | +65/−2  | The fork's administrative commands as methods on Immich's CLI service.                            |
| [`src/repositories/storage.repository.ts`](../server/src/repositories/storage.repository.ts)     | +55/−5  | New file-system methods and stream options.                                                       |
| [`src/dtos/config.dto.ts`](../server/src/dtos/config.dto.ts)                                     | +38     | New configuration fields for uploads and stale-upload removal.                                    |
| [`src/app.common.ts`](../server/src/app.common.ts)                                               | +31/−2  | Middleware counting fallbacks, and exposed CORS headers.                                          |
| [`src/constants.ts`](../server/src/constants.ts)                                                 | +17     | The fork's upload header and limit constants, in Immich's constants file.                         |
| [`src/repositories/integrity.repository.ts`](../server/src/repositories/integrity.repository.ts) | +15     | Unions an unfinished upload's file into Immich's integrity queries.                               |
| [`src/repositories/user.repository.ts`](../server/src/repositories/user.repository.ts)           | +15/−6  | Storage quota now counts reserved space.                                                          |
| [`src/repositories/asset.repository.ts`](../server/src/repositories/asset.repository.ts)         | +13     | One method that reads asset and EXIF data for completion.                                         |
| [`src/enum.ts`](../server/src/enum.ts)                                                           | +13     | Upload header and job names; removes the pull request's partial asset status.                     |
| [`src/utils/database.ts`](../server/src/utils/database.ts)                                       | +13/−1  | Error filters for the upload constraint and lock timeouts.                                        |
| [`src/repositories/telemetry.repository.ts`](../server/src/repositories/telemetry.repository.ts) | +10/−4  | Counters gain attributes.                                                                         |
| [`src/utils/request.ts`](../server/src/utils/request.ts)                                         | +10     | A generic request-validation helper.                                                              |
| [`src/services/queue.service.ts`](../server/src/services/queue.service.ts)                       | +6      | Schedules the nightly cleanup of stale uploads.                                                   |
| [`src/services/base.service.ts`](../server/src/services/base.service.ts)                         | +5      | Adds the upload repository to every service constructor.                                          |
| [`src/commands/index.ts`](../server/src/commands/index.ts)                                       | +4      | Registers the fork's administrative commands.                                                     |
| [`src/services/index.ts`](../server/src/services/index.ts)                                       | +4      | Registers the fork's services.                                                                    |
| [`src/types.ts`](../server/src/types.ts)                                                         | +4      | Job-list entries.                                                                                 |
| [`src/repositories/index.ts`](../server/src/repositories/index.ts)                               | +3      | Registers the upload repository.                                                                  |
| [`src/repositories/event.repository.ts`](../server/src/repositories/event.repository.ts)         | +3      | An event type for an aborted upload.                                                              |
| [`src/schema/index.ts`](../server/src/schema/index.ts)                                           | +3      | A database type entry for the fork's table.                                                       |
| [`src/repositories/websocket.repository.ts`](../server/src/repositories/websocket.repository.ts) | +2      | Sends an aborted-upload event to connected clients.                                               |
| [`src/controllers/index.ts`](../server/src/controllers/index.ts)                                 | +2      | Registers the upload controller.                                                                  |
| [`src/utils/misc.ts`](../server/src/utils/misc.ts)                                               | +16     | A generic retry helper.                                                                           |

### Immich files changed: tests (11)

| File                                                                                                                     | +/−     | Why it changes                                        |
| ------------------------------------------------------------------------------------------------------------------------ | ------- | ----------------------------------------------------- |
| [`src/repositories/storage.repository.spec.ts`](../server/src/repositories/storage.repository.spec.ts)                   | +131/−1 | Tests for the new file-system methods.                |
| [`src/services/cli.service.spec.ts`](../server/src/services/cli.service.spec.ts)                                         | +100    | Tests for the fork's administrative commands.         |
| [`test/medium/specs/services/integrity.service.spec.ts`](../server/test/medium/specs/services/integrity.service.spec.ts) | +75/−1  | An unfinished upload's file cannot be deleted.        |
| [`src/dtos/config.dto.spec.ts`](../server/src/dtos/config.dto.spec.ts)                                                   | +29     | New configuration defaults.                           |
| [`src/services/queue.service.spec.ts`](../server/src/services/queue.service.spec.ts)                                     | +12     | The nightly cleanup.                                  |
| [`test/utils.ts`](../server/test/utils.ts)                                                                               | +12/−3  | Service constructor arity and a lock mock.            |
| [`src/services/system-config.service.spec.ts`](../server/src/services/system-config.service.spec.ts)                     | +8      | New configuration defaults.                           |
| [`src/controllers/index.spec.ts`](../server/src/controllers/index.spec.ts)                                               | +7      | The route ledger gains the shared-link upload routes. |
| [`test/repositories/storage.repository.mock.ts`](../server/test/repositories/storage.repository.mock.ts)                 | +6      | Mocks of the new methods.                             |
| [`test/medium.factory.ts`](../server/test/medium.factory.ts)                                                             | +2      | A real upload repository in database tests.           |
| [`test/repositories/asset.repository.mock.ts`](../server/test/repositories/asset.repository.mock.ts)                     | +1      | A mock of the new method.                             |

### Immich files changed: generated and config (6)

| File                                                                                     | +/−    | Kind      | Why it changes                                                                     |
| ---------------------------------------------------------------------------------------- | ------ | --------- | ---------------------------------------------------------------------------------- |
| [`src/queries/integrity.repository.sql`](../server/src/queries/integrity.repository.sql) | +15    | generated | Regenerated after the integrity query changed.                                     |
| [`src/queries/asset.repository.sql`](../server/src/queries/asset.repository.sql)         | +14    | generated | Regenerated after the asset query changed.                                         |
| [`src/queries/user.repository.sql`](../server/src/queries/user.repository.sql)           | +7     | generated | Regenerated after the quota query changed.                                         |
| [`src/queries/database.repository.sql`](../server/src/queries/database.repository.sql)   | +4     | generated | Regenerated after the database repository changed.                                 |
| [`Dockerfile`](../server/Dockerfile)                                                     | +10/−5 | config    | Build-metadata arguments and the copy of the fork's web UI icons; no upload logic. |
| [`package.json`](../server/package.json)                                                 | +1     | config    | One dependency, `structured-headers`.                                              |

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

Eight application source files, about 2,700 lines:

| File                                                                                                         | Lines | Purpose                                                                             |
| ------------------------------------------------------------------------------------------------------------ | ----- | ----------------------------------------------------------------------------------- |
| [`lib/services/rufh_upload_worker.dart`](../mobile/lib/services/rufh_upload_worker.dart)                     | 1,445 | Per-file state machine: create, append loop, re-sync, rollback and restart, result. |
| [`lib/repositories/rufh_client.dart`](../mobile/lib/repositories/rufh_client.dart)                           | 797   | HTTP client for the RUFH endpoints.                                                 |
| [`lib/services/rufh_protocol.dart`](../mobile/lib/services/rufh_protocol.dart)                               | 198   | The wire contract: headers, version, part sizing, dictionary encoding.              |
| [`lib/services/upload_capability.service.dart`](../mobile/lib/services/upload_capability.service.dart)       | 175   | The capability probe and its cache; revalidation when the server address changes.   |
| [`lib/domain/models/upload_capability.model.dart`](../mobile/lib/domain/models/upload_capability.model.dart) | 32    | The capability value type.                                                          |
| [`lib/data/db/main/table/asset/rufh_upload.dart`](../mobile/lib/data/db/main/table/asset/rufh_upload.dart)   | 32    | The table for one in-flight reservation.                                            |
| [`lib/data/db/main/dao/rufh_upload.dart`](../mobile/lib/data/db/main/dao/rufh_upload.dart)                   | 28    | The data-access object for that table.                                              |
| [`lib/services/asset_metadata_builder.dart`](../mobile/lib/services/asset_metadata_builder.dart)             | 27    | The stock metadata builder, extracted so both upload paths share it.                |

Six test files, about 6,900 lines:
[`rufh_upload_worker_test.dart`](../mobile/test/services/rufh_upload_worker_test.dart) (4,956),
[`rufh_client_test.dart`](../mobile/test/repositories/rufh_client_test.dart) (1,051),
[`upload_capability.service_test.dart`](../mobile/test/services/upload_capability.service_test.dart) (389),
[`rufh_protocol_test.dart`](../mobile/test/services/rufh_protocol_test.dart) (289),
[`auth_provider_test.dart`](../mobile/test/providers/auth_provider_test.dart) (120) and
[`asset_metadata_builder_test.dart`](../mobile/test/services/asset_metadata_builder_test.dart) (89).

Two generated schema snapshots (binary, no line count):
[`drift_schema_v36.json`](../mobile/drift_schemas/main/drift_schema_v36.json) and
[`drift_schema_v37.json`](../mobile/drift_schemas/main/drift_schema_v37.json).

Seven launcher icon files in [`android/app/src/rufh/res`](../mobile/android/app/src/rufh/res): the adaptive icon's
foreground and background (each with a dark version) and its monochrome layer for themed icons. They have the same names
as Immich's icon, which they override in every build without changing Immich's files.

Four launcher icon files for iOS in
[`ios/Runner/Assets.xcassets/RufhAppIcon.appiconset`](../mobile/ios/Runner/Assets.xcassets/RufhAppIcon.appiconset): the
light, dark and tinted icons at 1024 pixels, made from the Android icon's layers (the tinted one from its monochrome
layer), and Xcode's `Contents.json`. Immich's own icon set stays in place, unchanged; the Runner target names the
fork's set instead.

Of the application lines added since Immich v3.4.2, about **88%** are in these files. The two largest new files import
no Immich service, provider or generated API client. Besides the fork's own files, they use Immich's settings store (for
the server address) and four Immich files: the local asset repository, the authenticated network client and the asset
metadata model (all unchanged), and the upload result type (changed, below).

### Immich files changed: source (8)

| File                                                                                                   | +/−      | Why it changes                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------- |
| [`lib/services/foreground_upload.service.dart`](../mobile/lib/services/foreground_upload.service.dart) | +260/−51 | Three inline resumable/standard branches in the stock upload loop, plus fallback, deferred and quota handling. |
| [`lib/repositories/upload.repository.dart`](../mobile/lib/repositories/upload.repository.dart)         | +43/−2   | The upload result gains three flags and two factories; the defaults keep the standard meaning.                 |
| [`lib/providers/auth.provider.dart`](../mobile/lib/providers/auth.provider.dart)                       | +24/−12  | Injects the capability service and probes after credentials are saved.                                         |
| [`lib/data/db/main/database.dart`](../mobile/lib/data/db/main/database.dart)                           | +16/−1   | Table and data-access registration, schema version 37 and two migrations.                                      |
| [`lib/services/api.service.dart`](../mobile/lib/services/api.service.dart)                             | +9       | Re-probes capability when the resolved server address changes.                                                 |
| [`lib/providers/app_life_cycle.provider.dart`](../mobile/lib/providers/app_life_cycle.provider.dart)   | +5/−4    | Awaits hashing, then resumes a backup once.                                                                    |
| [`lib/providers/backup/backup.provider.dart`](../mobile/lib/providers/backup/backup.provider.dart)     | +4/−1    | Guards against completing a cancel token twice.                                                                |
| [`lib/domain/models/store.model.dart`](../mobile/lib/domain/models/store.model.dart)                   | +2       | Adds the upload-capability cache key.                                                                          |

### Immich files changed: tests, config and generated (15)

| File                                                                                                               | +/−     | Kind      | Why it changes                                                                              |
| ------------------------------------------------------------------------------------------------------------------ | ------- | --------- | ------------------------------------------------------------------------------------------- |
| [`test/services/foreground_upload.service_test.dart`](../mobile/test/services/foreground_upload.service_test.dart) | +779    | tests     | The extra constructor argument and the resumable path.                                      |
| [`test/providers/app_life_cycle_provider_test.dart`](../mobile/test/providers/app_life_cycle_provider_test.dart)   | +69/−20 | tests     | Adapts to the once-only resume.                                                             |
| [`test/repositories/upload_repository_test.dart`](../mobile/test/repositories/upload_repository_test.dart)         | +39     | tests     | The new result fields.                                                                      |
| [`test/providers/backup/backup_provider_test.dart`](../mobile/test/providers/backup/backup_provider_test.dart)     | +21     | tests     | The double-completion guard.                                                                |
| [`android/app/build.gradle`](../mobile/android/app/build.gradle)                                                   | +12/−2  | config    | The fork's application id and name, and the launcher icon folder added to every build type. |
| [`ios/Signing.xcconfig`](../mobile/ios/Signing.xcconfig)                                                           | +6/−3   | config    | The fork's bundle id and app group.                                                         |
| [`ios/Runner/Info.plist`](../mobile/ios/Runner/Info.plist)                                                         | +4/−3   | config    | Background task identifiers and display name.                                               |
| [`ios/Runner/Background/BackgroundWorker.swift`](../mobile/ios/Runner/Background/BackgroundWorker.swift)           | +5/−4   | config    | Debug strings carrying the bundle id.                                                       |
| [`ios/Runner/Core/URLSessionManager.swift`](../mobile/ios/Runner/Core/URLSessionManager.swift)                     | +2/−1   | config    | Keychain label under the fork's identity.                                                   |
| [`ios/fastlane/Fastfile`](../mobile/ios/fastlane/Fastfile)                                                         | +2/−1   | config    | The bundle id base.                                                                         |
| [`android/app/src/debug/AndroidManifest.xml`](../mobile/android/app/src/debug/AndroidManifest.xml)                 | +1/−1   | config    | The debug label.                                                                            |
| [`android/fastlane/Appfile`](../mobile/android/fastlane/Appfile)                                                   | +1/−1   | config    | The package name.                                                                           |
| [`ios/fastlane/Appfile`](../mobile/ios/fastlane/Appfile)                                                           | +1/−1   | config    | The bundle id.                                                                              |
| [`ios/Runner.xcodeproj/project.pbxproj`](../mobile/ios/Runner.xcodeproj/project.pbxproj)                           | +3/−3   | config    | The Runner target builds the fork's launcher icon.                                          |
| [`mise.lock`](../mobile/mise.lock)                                                                                 | +27/−29 | generated | Toolchain pins changed by the fork's build.                                                 |

The fork touches no route table, settings page or entry point. Three providers change, as listed above.

## API description and SDK

No new files. Two generated files change, by addition only:

| File                                                                          | +/−  | Why it changes                                                                        |
| ----------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------- |
| [`open-api/immich-openapi-specs.json`](../open-api/immich-openapi-specs.json) | +934 | The new `/upload` routes and their schemas. No Immich endpoint is removed or altered. |
| [`packages/sdk/src/fetch-client.ts`](../packages/sdk/src/fetch-client.ts)     | +200 | The SDK client regenerated from that description.                                     |

CI regenerates both and fails if they differ from the committed copy, so they are never merged by hand.

## End-to-end tests

| File                                                                                                        | +/−          | Kind  | Why it changes                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------- | ------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`e2e/src/specs/server/api/asset-upload.e2e-spec.ts`](../e2e/src/specs/server/api/asset-upload.e2e-spec.ts) | +1,797 (new) | new   | The resumable upload protocol against a real server, including interruption, recovery, quota, shared links and adversarial callers. |
| [`e2e/src/utils.ts`](../e2e/src/utils.ts)                                                                   | +10          | tests | One download helper, appended at the end.                                                                                           |
| [`e2e/package.json`](../e2e/package.json)                                                                   | +1           | tests | One dependency, `structured-headers`.                                                                                               |

The specification file is new, so Immich's own end-to-end tests are untouched. It began as the pull request's file;
about 746 of its lines are the fork's own cases (truncation, mismatch recovery, shared links, adversarial callers and
quota). Splitting those into a second specification file is a possible later improvement, so that the pull request's
file stays close to its original.

## Build and lockfile

| File                                  | +/− | Kind      | Why it changes                                                    |
| ------------------------------------- | --- | --------- | ----------------------------------------------------------------- |
| [`pnpm-lock.yaml`](../pnpm-lock.yaml) | +12 | generated | The lockfile entry for the one dependency the pull request added. |

The root Dockerfile, the compose files and the root package manifest are untouched.

## CI and scripts

Twenty new CI files, about 3,100 lines, and no Immich workflow edited:

| Group                  | Files | Lines | Purpose                                                                                              |
| ---------------------- | ----- | ----- | ---------------------------------------------------------------------------------------------------- |
| Fork workflows         | 5     | 1,115 | Server and application tests, the migration and way-back checks, the release gate and the iOS build. |
| Migration harness      | 5     | 1,668 | Upgrade, rollback and revert scenarios; API harness; static checks; job summary.                     |
| End-to-end environment | 7     | 16    | A compose override and a small geodata set so a server built on the host can start.                  |
| Upstream base record   | 1     | 1     | The Immich release the branch is based on, read by CI.                                               |
| Documentation check    | 1     | 98    | Fails when a Dart documentation comment is attached to another declaration.                          |
| Figures check          | 1     | 213   | Fails when the report's totals tables or the README's rounded figures no longer match the code.      |

The fork's workflows are self-contained: pinned action commits and scoped permissions. They need no organisation
secrets (the Android signing key is kept in three repository secrets), and they reuse Immich's own build tasks rather
than duplicating them.

Two new installation scripts, about 700 lines, are counted as source in the totals above:

| File                                         | Lines | Purpose                                                            |
| -------------------------------------------- | ----- | ------------------------------------------------------------------ |
| [`rufh-setup.sh`](rufh-setup.sh)             | 348   | Installs or removes the fork on a Compose setup.                   |
| [`revert-to-immich.sh`](revert-to-immich.sh) | 342   | Removes the fork's database and file data with the server stopped. |

## Documentation

New files: this report, [`UPSTREAM.md`](UPSTREAM.md), [`TESTING.md`](TESTING.md), [`CHANGELOG.md`](CHANGELOG.md),
[`RELEASE-NOTES.md`](RELEASE-NOTES.md), [`ROADMAP.md`](ROADMAP.md), [`IOS-RC-NOTES.md`](IOS-RC-NOTES.md), the
[migration harness README](../.github/migration-check/README.md), and the [design folder](design): the README
wordmark (light and dark), the app icon sources, the derived icon layers and the web UI icons
([`design/web-static`](design/web-static), copied over Immich's `web/static` when the server image is built).

Four Immich files change:

| File                                                                                  | +/−       | Why it changes                                                                                            |
| ------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------- |
| [`README.md`](../README.md)                                                           | +625/−119 | The root README is replaced by the fork's front page. This is the highest-conflict file outside the code. |
| [`.github/ISSUE_TEMPLATE/bug_report.yaml`](../.github/ISSUE_TEMPLATE/bug_report.yaml) | +26/−102  | A fork-specific issue form.                                                                               |
| [`.github/ISSUE_TEMPLATE/config.yml`](../.github/ISSUE_TEMPLATE/config.yml)           | +4/−13    | The fork's issue contacts.                                                                                |
| [`.github/pull_request_template.md`](../.github/pull_request_template.md)             | +5/−37    | The fork's pull-request checks, replacing Immich's checklist.                                             |

The rest of the documentation lives in `rufh/` and the migration harness folder.

## Removing the fork's code

| Area                    | What removal takes                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server                  | Delete the 34 new files; revert the 24 source edits (most of them registration lines), the 11 changed test files, the Dockerfile and the package manifest; untangle the files listed in the next section; regenerate the four query files.                                                                                                                                                                                       |
| Database                | Drop the `rufh` schema and its records. [`revert-to-immich.sh`](revert-to-immich.sh) does this without the fork's image; on an early pre-release layout it also removes the fork's four rows from Immich's migration table. Immich's own tables and migrations are untouched.                                                                                                                                                    |
| Android application     | Delete 8 source files, 6 test files, 2 schema snapshots and the Android and iOS launcher icon folders; restore 8 Dart files, 4 test files and 10 identity files to upstream and regenerate `mise.lock`. The application database is at schema version 37 with no downgrade, so a fork-free build that reused the fork's application id could not open that data; the official application installs separately with its own data. |
| API description and SDK | Regenerate both files.                                                                                                                                                                                                                                                                                                                                                                                                           |
| End-to-end tests        | Delete the new specification; revert the two helper lines.                                                                                                                                                                                                                                                                                                                                                                       |
| CI                      | Delete the fork's CI files. No Immich workflow was edited.                                                                                                                                                                                                                                                                                                                                                                       |
| Documentation           | Restore Immich's README and templates; delete `rufh/` (including the two scripts) and the migration harness folder.                                                                                                                                                                                                                                                                                                              |

Returning a running server to standard Immich is a separate, documented operation and does not require any of this:
the fork's data is in its own schema, and standard Immich starts against the same database without it.

## Where fork code still sits inside Immich's files

These are the places where the separation is incomplete, and the most useful targets for a later refactor. None of
them blocks a release.

| File                                                                                                                                                                                                                                                                                     | Change                         | Why it is still there                                                                                     | Plan                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`server/src/services/base.service.ts`](../server/src/services/base.service.ts)                                                                                                                                                                                                          | +5                             | The upload repository is added to every service constructor, though only three services use it.           | Highest rebase risk: give the fork's commands their own service and leave this file stock.                                           |
| [`server/src/repositories/database.repository.ts`](../server/src/repositories/database.repository.ts)                                                                                                                                                                                    | +151/−2                        | Locks, a clock helper, fork state and purge, and the migration hook live in Immich's database repository. | Move the lock, state and purge methods to the upload repository and leave a short hook in the migration runner.                      |
| [`server/src/services/cli.service.ts`](../server/src/services/cli.service.ts)                                                                                                                                                                                                            | +65/−2                         | The fork's commands are methods on Immich's CLI service.                                                  | Move them to a fork-owned service called from the fork's command.                                                                    |
| [`server/src/repositories/asset.repository.ts`](../server/src/repositories/asset.repository.ts)                                                                                                                                                                                          | +13                            | One completion-metadata method reads Immich's asset and EXIF data.                                        | Move it to the upload repository, making this file stock again.                                                                      |
| [`server/src/repositories/storage.repository.ts`](../server/src/repositories/storage.repository.ts), [`server/src/utils/misc.ts`](../server/src/utils/misc.ts), [`server/src/utils/request.ts`](../server/src/utils/request.ts), [`server/src/constants.ts`](../server/src/constants.ts) | +55/−5, +16, +10, +17          | Generic helpers, one stream option and the upload constants.                                              | Move them to fork files; keep only the stream option Immich's method now takes.                                                      |
| [`server/src/repositories/user.repository.ts`](../server/src/repositories/user.repository.ts), [`server/src/repositories/integrity.repository.ts`](../server/src/repositories/integrity.repository.ts)                                                                                   | +15/−6, +15                    | They change Immich's own quota and integrity queries.                                                     | Leave them: a fork file cannot change those queries without changing Immich's behaviour.                                             |
| [`mobile/lib/services/foreground_upload.service.dart`](../mobile/lib/services/foreground_upload.service.dart)                                                                                                                                                                            | +260/−51                       | Three inline resumable/standard branches in the stock upload loop.                                        | A fork-owned upload router would leave one call site per asset and keep the bundled stock fixes separate.                            |
| [`mobile/lib/data/db/main/database.dart`](../mobile/lib/data/db/main/database.dart)                                                                                                                                                                                                      | +16/−1                         | Table and data-access registration, schema version 37 and two migrations.                                 | Move the migration bodies into the fork's table file; document the downgrade limit beside the schema version.                        |
| [`mobile/lib/repositories/upload.repository.dart`](../mobile/lib/repositories/upload.repository.dart)                                                                                                                                                                                    | +43/−2                         | The upload result type carries fork-only states.                                                          | Leave it: the new flags default to the standard meaning, and a second result type would add mapping code.                            |
| [`mobile/lib/providers/app_life_cycle.provider.dart`](../mobile/lib/providers/app_life_cycle.provider.dart), [`mobile/lib/providers/backup/backup.provider.dart`](../mobile/lib/providers/backup/backup.provider.dart)                                                                   | +5/−4, +4/−1                   | Stock backup ordering changes that are not gated on resumable uploads.                                    | The double-completion guard is a plain fix and should stay; decide whether the resume ordering is needed only for resumable uploads. |
| [`e2e/src/specs/server/api/asset-upload.e2e-spec.ts`](../e2e/src/specs/server/api/asset-upload.e2e-spec.ts)                                                                                                                                                                              | new file, about 746 fork lines | The fork's cases sit in the specification the pull request began.                                         | Split the fork's cases into their own specification file.                                                                            |
| [`README.md`](../README.md)                                                                                                                                                                                                                                                              | whole file                     | The fork's front page replaces Immich's.                                                                  | Keep a short fork README that points to `rufh/`, so a rebase is a merge rather than a rewrite.                                       |
| OpenAPI description, SDK, lockfile and server query files                                                                                                                                                                                                                                | generated                      | Their contents follow the code.                                                                           | Regenerate; never merge.                                                                                                             |
| Issue and pull-request templates                                                                                                                                                                                                                                                         | +35/−152                       | Fork-specific process documents.                                                                          | Treat as fork-owned and re-apply on rebase, or keep Immich's with a short note.                                                      |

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
