# Migration, upgrade, rollback and recovery

This is the authoritative guide for moving an Immich server and its mobile apps between standard Immich and the RUFH
releases, `rufh-v30` to `rufh-v37`, and for recovering safely when a move goes wrong. Read this guide before changing
server images, upgrading across releases, or returning to stock Immich. [DEPLOYMENT.md](DEPLOYMENT.md) covers `rufh-setup.sh`
command mechanics, flags, snapshots, and reverse-proxy rules, while this document is the single source of truth for
version rules, compatibility matrices, data-preservation guarantees, and recovery steps.

This release (`rufh-v37`) is based on **Immich v3.4.3** (Android app build `3040399`), which fixes a critical flaw that
let an uploaded file run commands on the server through exiftool. `rufh-v30` to `rufh-v36` are based on Immich v3.4.2
and have that flaw. The `rufh` database schema and upload protocol are unchanged since `rufh-v31`, and Immich v3.4.3
adds no database migration, so upgrading from `rufh-v31` or later is a server image swap. Going back is different: see
[Back to an earlier RUFH release](#back-to-an-earlier-rufh-release). Evidence recorded on earlier releases is named as
such below.
Test builds of this release are tagged `rufh-rc37-1`, `rufh-rc37-2` and so on, and follow the same steps, except that
`--tag` takes release tags only: install a test build with `--digest-file rufh-server-<test tag>.digest`.

RUFH manages irreplaceable photo libraries. A migration is only finished when the library is verified and the way back
is known.

### Choose your path

| What you want to do | Go to |
| --- | --- |
| Upgrade from standard Immich v3.4.3 to `rufh-v37` | [Standard Immich to RUFH](#standard-immich-to-rufh) |
| Upgrade from `rufh-v30`–`rufh-v36` to `rufh-v37` | [An earlier RUFH release to this one](#an-earlier-rufh-release-to-this-one) |
| Downgrade / leave RUFH and return to standard Immich | [RUFH to standard Immich](#rufh-to-standard-immich) |
| Go back to `rufh-v30`–`rufh-v36` | [Back to an earlier RUFH release](#back-to-an-earlier-rufh-release) |
| Restore a database snapshot or manual SQL backup | [A database backup must be restored](#a-database-backup-must-be-restored) |
| Troubleshoot an error or recover from a failed change | [Failure recovery](#failure-recovery) and [Troubleshooting](#troubleshooting) |

## Scope and version promise

- `rufh-v37` is built on **Immich v3.4.3**; `rufh-v30` to `rufh-v36` were built on v3.4.2. The release gate tests it
  against standard Immich v3.4.3 and the newest earlier RUFH release.
- The only supported standard Immich to install it on is **v3.4.3**. On an older version, upgrade standard Immich to
  v3.4.3 first.
- It must **never** be installed on an Immich newer than v3.4.3. Immich refuses to start on a database a newer version
  migrated, and RUFH does not bypass that check.
- Do not infer compatibility with other Immich versions, other RUFH releases, other applications or arbitrary reverse
  proxies. The tested combinations are listed below; everything else is Immich's own compatibility, or untested.
- RUFH does not change the Immich version the server reports. The official Immich application follows Immich's own
  version rules; RUFH neither widens nor narrows them.

## Terms used here

| Term | Meaning |
| --- | --- |
| **Server-side unfinished upload** | A row in `rufh.asset_upload` plus its partial file. Not a photo yet; holds disk space and a storage-quota reservation until it completes, is cancelled, is purged, or expires after `backup.upload.maxAgeHours` without activity (72 hours by default). |
| **Android local upload queue** | The phone's own state: Immich's local asset records and backup state in `immich.sqlite`, plus RUFH's reservations (server upload URL, confirmed offset, checksum) in `immich_rufh.sqlite`. Purging the server does not delete it, and clearing it does not delete photos already on the server or in the phone's gallery. |
| **The fork's app** | Uses package id `app.alextran.immich.rufh`, the RUFH for Immich icon, and the launcher name RUFH Immich (Immich up to `rufh-v35`). Installs beside the official app. |
| **`rufh` schema** | The PostgreSQL schema holding the fork's table and migration records (`rufh.asset_upload`, `rufh.rufh_migrations`, `rufh.rufh_migrations_lock`). The structure of Immich's own tables and `kysely_migrations` is unchanged (besides the photos it receives, which it adds as Immich's own upload does, the fork writes only quota reservations to `user`, its settings to `system_metadata`, and the new path of a file it moves out of `rufh-partial`), which is why standard Immich can start on a fork database. |
| **`rufh-partial`** | The folder under Immich's media location where `rufh-v31` and later keep unfinished upload files, outside the folders Immich's integrity check walks. A finished upload is moved to the path Immich gives an original. |
| **Legacy layout** | Database layouts of never-published pre-release builds that added four migrations to Immich's own migration list and kept `public.asset_upload`. `rufh-v30` and later do not use it. The server moves it automatically on first start; if only some of the four records exist, it refuses and asks for the last pre-release build to be started once. |

## Compatibility matrix

### Application and server combinations

| Application                    | Server            | Upload path                      | Status                              | Evidence                                                                                                                                                    |
| ------------------------------ | ----------------- | -------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Official Immich app            | Official Immich   | Standard                         | Baseline, not RUFH's                | Stock Immich; governed by Immich's own compatibility rules                                                                                                  |
| Official Immich app            | RUFH              | Standard                         | Manually tested                     | Official 3.4.2 app against `rufh-v36` (manual check); Immich v3.4.3 changes no server API                                                                   |
| RUFH app                       | Official Immich   | Capability check, then standard  | Manually tested                     | Uploads from RUFH for Immich after each switch back (release notes)                                                                                         |
| RUFH app                       | RUFH              | Capability check, then resumable | Automatically and manually tested   | App test suite; stocked-library test; daily use on the maintainer's server                                                                                  |
| `rufh-v30` app (build 3040299) | `rufh-v37` server | Capability check, then resumable | Expected, not verified              | The app's protocol and HTTP client files are identical; verified against `rufh-rc31-8`, whose server differs for uploads only in what it logs                                            |
| `rufh-v37` app (build 3040399) | `rufh-v30` server | Capability check, then resumable | Manually exercised; not gate-tested | The upload code is identical to the `rufh-rc31-8` app (build `3040304`), which was tested during a mid-upload rollback                                       |

The RUFH application's rule is per file: it probes the server with `OPTIONS /api/upload` at startup and caches the
answer. If the probe says the server has no resumable route, or an upload is refused with 404/405, that file falls back
to Immich's standard upload without a restart. A failed probe keeps the previous decision, so a temporary outage does
not permanently downgrade the app.

### Server migration paths

| From | To | Status | Evidence |
| --- | --- | --- | --- |
| Standard Immich v3.4.3 | `rufh-v37` | Automated gate | Scenarios A and P8 (the deployment pressure suite ran on `rufh-v36`'s scripts, unchanged since) |
| `rufh-v30` to `rufh-v36` | `rufh-v37` | Automated gate | Scenario B, from the newest earlier release (`rufh-v36`) |
| `rufh-v37` | `rufh-v30` to `rufh-v36` | Snapshot restore; image swap gate-tested | Scenario R2 (image swap), to the newest earlier release (`rufh-v36`); see [Back to an earlier RUFH release](#back-to-an-earlier-rufh-release) |
| `rufh-v37` | Standard Immich v3.4.3 | Automated gate & deployment suite | Scenarios P1, P7 and P8; `downgrade`/`purge-partials` stages of the pressure suite |
| Standard Immich | `rufh-v37` → standard | Automated gate & deployment suite | Scenarios P1 and P8; multi-cycle pressure suite ([TESTING.md](TESTING.md#deployment-script-verification)) |
| Any of the above, database backup | Restored database | Automated gate & deployment suite | Scenarios P4, P6 and P8 (`rufh-setup.sh restore`); failure-recovery stage of the pressure suite |
| Never-published pre-release legacy layout | `rufh-v37` | Private pre-release only | Scenarios P2 and P3 need an unpublished image; they are skipped in the public gate |

The gate runs on each release's own image before it is published; the release notes link to the run. Scenario P8, which
drives `rufh-setup.sh` itself, is part of the gate since `rufh-v35`. Earlier runs, with the same upload protocol and
database schema, tested B and R2 with `rufh-v35` (the
[`rufh-v36` run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49571639715)), with `rufh-v34` (the
[`rufh-v35` run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49150875905)), with `rufh-v32` (the
[`rufh-v34` run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/49088495792)) and with `rufh-v30` (the
[`rufh-rc31-8` run](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/48175771537)).

**What the gate does not cover.** It drives the server API, not the Android or iOS user interface. It records nine core
database tables and checksums of every finished file; it is not a proof for every table, every deployment or every
proxy. The two cross-version app/server rows above are not dedicated gate scenarios: one was exercised manually during a
server rollback and one is expected from identical client protocol code and an unchanged server API.

**Not claimed.** Arbitrary Immich versions, arbitrary RUFH releases, iOS as a supported application, third-party
clients, and reverse proxies that block the required methods or headers.

## Before you change anything

1. **Back up the database with non-DB services stopped.** Use `./rufh-setup.sh backup` (which stops all non-DB services,
   verifies zero active PostgreSQL client connections, and only then writes a `0700`/`0600` `pg_dump -Fc` snapshot with
   `.sha256` sidecar and `snapshot.meta` into `rufh-backups/`), or stop non-DB Immich services before running a manual
   `pg_dump`:

   ```sh
   # Stop all non-DB services defined in your Compose stack first
   docker compose stop immich-server immich-machine-learning redis
   docker exec -t immich_postgres pg_dump --clean --if-exists \
     --dbname=<DB_DATABASE_NAME> --username=<DB_USERNAME> \
     | gzip > immich-before-rufh.sql.gz
   ```

   `rufh-setup.sh install` and `downgrade`/`uninstall` also take a stop-first quiesce-verified snapshot before mutating
   anything; see [DEPLOYMENT.md](DEPLOYMENT.md).

2. **Back up the whole machine if you can.** A Proxmox snapshot or virtual-machine snapshot is the fastest way back
   from a failed database migration. A database dump does not contain the media files.

3. **Ask all users to finish/finalise in-flight uploads and pause app backups** (official Immich apps, RUFH app, web UI,
   and CLI) before upgrading, downgrading, or restoring. Standard uploads abort when services stop, and unfinished RUFH
   uploads cannot be resumed by standard Immich after a downgrade. Note that `rufh-setup.sh` verifies container shutdown
   and zero database clients, not individual client upload queues.

4. **Try it on a test installation first.** Use a copy of the setup with a few test photos, upload from the app, and
   practise the way back. Do not learn the procedure on the library you cannot replace.

5. **Keep the scripts and image of the release you are leaving.** Do not assume another release's scripts will clean up
   after this one. In particular, `rufh-v30`'s scripts do not know the `rufh-partial` folder; use the newer release's
   scripts to clean up a database the newer release touched.

6. **Record the starting state:**

   ```sh
   docker compose images immich-server
   docker exec immich_server immich-admin rufh-doctor
   ```

### What a database backup contains

- Every Immich table, and the fork's `rufh` schema (a `pg_dump` of the whole database includes all schemas).
- Immich's stored system configuration, including any fork settings.
- **Not** the media files: originals, thumbnails, encoded video and the `rufh-partial` folder are on disk and must be
  backed up separately (a filesystem or virtual-machine snapshot does this).

## Upgrade

### Standard Immich to RUFH

The database service must be running when the setup script starts (the server can be running or stopped; if running, its
version is read directly, otherwise `version_history` is checked). Start from standard Immich v3.4.3, the only supported
version. On an older Immich, first upgrade to standard v3.4.3 by following Immich's own instructions, and check that it
works. On an older version the script warns and asks separately, even with `--auto` (with `--yes`, it stops unless
`--allow-upgrade` is given), because that path is not supported: the fork's first start
would upgrade the database to v3.4.3, and going back would require restoring a pre-upgrade backup.

#### With the setup script

Ask your users to finish/finalise any in-flight uploads and pause app backups first. Then, in the folder that holds
`docker-compose.yml` (or `compose.yaml`) and `.env`:

```sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/rufh-v37/rufh-setup.sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/rufh-v37/revert-to-immich.sh
chmod +x rufh-setup.sh revert-to-immich.sh
./rufh-setup.sh install --tag rufh-v37
```

`--tag` accepts stable release tags such as `rufh-v37` (or pass `--digest`, `--digest-file`, or a digest-pinned
`--image`). The script lists its steps, then says what each one does and asks before taking it; with `--auto` it asks
once, for all of them. It:

- downloads `rufh-server-rufh-v37.digest` and, when the GitHub CLI 2.81 or newer is installed and signed in, checks it
  with `gh release verify-asset` and stops if the check fails (without it, the list of steps says that the file is used unverified); then pulls the
  `@sha256:...` digest and verifies local `RepoDigests` and image ID;
- refuses if the running Immich is newer than the fork's base, checks disk space and Compose dependencies;
- stops all non-DB services and verifies zero active PostgreSQL client connections (restarting
  services and aborting cleanly without taking a snapshot if any service or client stays connected);
- **only then** writes a stop-first atomic `0700`/`0600` snapshot into `rufh-backups/`;
- writes `docker-compose.override.yml` (or `compose.override.yaml`) setting the digest-pinned server image;
- starts the server, waits for health, verifies the running container's `.Image` ID, and automatically restores the
  snapshot if startup fails.

Your own `docker-compose.yml` and `.env` are not changed. See [DEPLOYMENT.md](DEPLOYMENT.md) for all flags and checks.

#### By hand

1. Ask users to finish/finalise in-flight uploads and pause app backups, then take a database backup with non-DB services
   stopped.
2. Start from the `docker-compose.yml` and `.env` of Immich v3.4.3, so the database, Redis/Valkey and machine-learning
   images match that release. Changing only the server image can leave a database image the server will not start against.
3. Set the server image to the release's digest (from `rufh-server-rufh-v37.digest`) or exact release tag:

   ```yaml
   image: ghcr.io/avonwilliams/rufh-for-immich-server:rufh-v37
   ```

   Do not use the moving `release` tag: it follows new releases and may upgrade the database the next time you pull.

4. With the old non-DB services stopped, pull and start the stack:

   ```sh
   docker compose pull && docker compose up -d
   ```

5. Never point two server builds at the same database at the same time. Stop one before starting the other.

#### Verify

```sh
./rufh-setup.sh status
docker compose logs --tail=100 immich-server
docker exec immich_server immich-admin rufh-doctor
```

The log must not contain `Migrations failed`, `Downgrades are not supported`, `previously executed migration` or
`Fork migrations failed`. `rufh-doctor` must show the `rufh` schema present, the fork migrations applied, and no
objects listed as "not the fork's".

### An earlier RUFH release to this one

1. Ask all users to finish/finalise in-flight uploads and pause app backups.
2. Back up the database (or let `rufh-setup.sh install` take a stop-first quiesce-verified snapshot).
3. Run `./rufh-setup.sh install --tag rufh-v37` (which pins by digest and updates `docker-compose.override.yml`), or
   manually update the server image to `rufh-v37`'s digest and start it. If an earlier release was installed with
   `rufh-setup.sh`, the image is in `docker-compose.override.yml`, not in `docker-compose.yml`.
4. If upgrading from `rufh-v30`, the first start moves unfinished upload files from Immich's upload folder into
   `rufh-partial`, and each upload continues from the byte it had reached. From `rufh-v31` or later, the schema and
   upload path are unchanged. The server records Immich v3.4.3 in `version_history`; v3.4.3 adds no database migration.
5. Install the new Android app (build `3040399`) over the old one. It keeps the login, album choice and upload queue.
   Upgrading from `rufh-v30` also repairs the app database on first start (see below).
6. Restart the app once after the server is upgraded, so its capability probe sees the fork.

Scenario B in the release gate makes this upgrade with an upload in flight, from the newest earlier release.

### Android app upgrades

- `rufh-v30` app: build `3040299`, Android schema version 37, with RUFH's table inside Immich's `immich.sqlite`.
- `rufh-rc31-8` app: build `3040304`, Immich schema version 35 plus a separate `immich_rufh.sqlite` for RUFH's table.
- `rufh-v31` app: build `3040306`; `rufh-v32`: `3040308`; `rufh-v34`: `3040322`; `rufh-v35`: `3040323`;
  `rufh-v36`: `3040325`; `rufh-v37`: `3040399`. All use the same schema and upload code as the `rufh-rc31-8` app.
  `rufh-v31` added the RUFH icons, `rufh-v32` the in-app logos, `rufh-v35` the warning next to Immich's update notice,
  `rufh-v36` the name RUFH Immich and a new logo; `rufh-v37` changes only the version number, to Immich v3.4.3's.
- The new build has a higher version code and the same signing key, so it installs over the old one. Upgrading from
  `rufh-v30` copies the RUFH rows into `immich_rufh.sqlite`, drops the table from `immich.sqlite`, removes the old
  capability cache, and sets the schema version back to Immich's 35 in one transaction.
- The repair is only attempted when the table is present; a normal database is not touched.
- Reports from the maintainer's test server record upgrades in place from `rufh-v30` and from the previous build with
  uploads in flight. Each later build has identical upload code and is built and checked by the release gate.

## Rollback

### Back to an earlier RUFH release

**Going back to `rufh-v36` or earlier reopens the exiftool flaw that Immich v3.4.3 fixes.** Do it only to recover from
a problem, and come forward again soon.

The supported way back is the snapshot that `rufh-setup.sh install` took before it installed `rufh-v37`:
`./rufh-setup.sh restore --backup <snapshot>` (see [DEPLOYMENT.md](DEPLOYMENT.md#automatic-failure-recovery-and-manual-restore)). It brings back the database and
the earlier server image together; anything uploaded since the snapshot is not in the restored database.
The setup script's `install` refuses to put `rufh-v36` back, because the database now records Immich v3.4.3, newer
than `rufh-v36`'s base.

A server image swap also works, and is scenario R2 in the release gate. `rufh-v30` to `rufh-v37` share the same `rufh`
migration (`rufh.asset_upload`, migration `0001`), and Immich v3.4.3 adds no database migration, so the older image
starts on the database (Immich refuses only when the database has a migration the image lacks). Between `rufh-v30` and
`rufh-v36`, which share Immich v3.4.2, the swap is the plain rollback:

1. Ask all users to **finish/finalise any in-flight uploads and pause app backups** (official and RUFH apps, web UI, and
   CLI).
2. Back up the database with non-DB services stopped (`./rufh-setup.sh backup`, or stop all non-DB services before a
   manual `pg_dump`).
3. Change the server image back to the earlier release and start it.
4. Verify with `docker compose logs` and `immich-admin rufh-doctor`.

**In-flight uploads.** A file that `rufh-v31` or later had in `rufh-partial` stays there. If `rufh-v30` completes
that upload, the finished photo's original is in `rufh-partial` (the older server does not move it). The photo works
from there. The next start of `rufh-v31` or later moves it, and any sidecar next to it, into Immich's upload
folder at startup. `rufh-purge`, `purge-partials`, and `revert-to-immich.sh` never delete a file a photo uses.

**Clean up with the newer release's scripts.** If you leave the fork from `rufh-v30`, use `rufh-v37`'s `rufh-setup.sh`
and `revert-to-immich.sh`. `rufh-v30`'s scripts do not know `rufh-partial` and leave those files behind.

**Android.** Android does not install an older app over a newer one. To run an earlier RUFH app, uninstall
the newer one first. That removes its login, settings, local queue and reservations on the phone; photos already on
the server, and photos in the phone's gallery, stay. Sign in again, choose albums again, and unfinished uploads start
again from the beginning. Keeping the newer app with an earlier fork server was exercised in the mid-upload
server rollback (the protocol and endpoints are identical), but it is not a gate-tested combination.

### RUFH to standard Immich

#### Preferred: the setup script

Ask all users to finish/finalise in-flight uploads and pause app backups first, then run:

```sh
./rufh-setup.sh downgrade    # alias: ./rufh-setup.sh uninstall
```

It verifies the stock image in your main Compose file is at least the database's Immich version, stops all non-DB
services and verifies zero active PostgreSQL client connections, **only then** takes a stop-first atomic snapshot,
strips every fork database object via `revert-to-immich.sh --yes --keep-files` (`rufh` schema, legacy layout rows if
any, fork settings, and release-check record), verifies zero DB residue, moves the override file aside, and starts
standard Immich (automatically restoring the pre-downgrade snapshot if startup fails). If the stock image is newer than
the database, the script asks about that separately, even with `--auto`, because Immich will upgrade the database.
`--allow-upgrade` allows it without asking; with `--yes` and without `--allow-upgrade`, the script refuses before stopping
services. A snapshot is the
only way to undo that upgrade.

Physical files in `rufh-partial` are left on disk (no manifest file is written); the script prints their path, count,
and total size, notes that standard Immich cannot resume them, and prints the exact cleanup command:

```sh
./rufh-setup.sh purge-partials
```

`purge-partials` deletes only unowned files in `rufh-partial`, protecting any path referenced by `public.asset`,
`public.asset_file` (such as a sidecar) or `rufh.asset_upload`. `downgrade` does not need the fork's image to start, so
it also works when the fork no longer starts on the database.

#### By hand: purge, then switch

Ask all users to finish/finalise in-flight uploads and pause app backups, and take a stop-first database backup
(stopping all non-DB services before dumping, then starting the RUFH server again). Then, while the RUFH server is
running and no app is uploading:

```sh
docker exec immich_server immich-admin rufh-purge          # dry run: lists what would go
docker exec immich_server immich-admin rufh-purge --yes
```

Then change the server image to the standard Immich image of v3.4.3 or newer, remove any override that set the fork
image, and start it. Start standard Immich immediately after the purge: until you do, the running fork server cannot
accept resumable uploads and its storage-usage job fails.

`rufh-purge` also removes the fork's settings from Immich's system configuration — the same settings
`revert-to-immich.sh` removes — so standard Immich starts without `Unknown keys found`. It leaves every other setting
alone.

#### Without the fork image: `revert-to-immich.sh`

With the server stopped and the database running:

```sh
./revert-to-immich.sh          # dry run
./revert-to-immich.sh --yes
```

It removes unfinished uploads and their files, the empty folders of `rufh-partial`, the `rufh` schema, a legacy layout
if present, and the fork's settings. It refuses while another client is connected to the database, and refuses if the
`rufh` schema holds anything but the fork's tables. Then switch the image and start standard Immich.

### Standard Immich → RUFH → standard Immich

This round trip is scenario P1, and P8 makes it with `rufh-setup.sh`; the deployment pressure suite repeats it.
Standard Immich starts on the database without needing the `rufh` schema, and RUFH can start again afterwards and reuse
it. An upload left unfinished before the switch cannot complete on standard Immich; the app falls back to the standard
upload and starts that file again. If you want the unfinished data gone, run `./rufh-setup.sh downgrade` followed by
`./rufh-setup.sh purge-partials`, or purge before switching by hand.

Leaving the `rufh` schema in place is safe but untidy: standard Immich ignores it, and the partial files stay unused in
`rufh-partial`. Standard Immich does not look into that folder.

### Android app downgrade

An in-place downgrade is not possible: Android refuses to install a lower version code over a higher one. Downgrading
means uninstalling the newer app and installing the older one, which loses the phone-side login, settings and upload
queue. Photos already uploaded are on the server; photos not yet uploaded are still in the phone's gallery.

### Database downgrade rule

**Never downgrade an Immich database without restoring a compatible backup.** Immich enforces this for migrations: an
older image refuses a database whose `kysely_migrations` records a migration the image does not have.
`rufh-setup.sh` is stricter and refuses any server older than the Immich version `version_history` records. RUFH does not provide a
database downgrade path, and manually editing migration records is not supported.

The exceptions that are safe, because they introduce no database change, are the image swaps the gate tests:
between `rufh-v30` to `rufh-v36` (same Immich base, same fork migration), standard Immich v3.4.3 ↔ `rufh-v37`, and
`rufh-v37` back to `rufh-v36` (Immich v3.4.3 adds no migration; scenario R2). Even then, take a backup first. A future
release that adds a fork migration, or moves to an Immich release that adds migrations, is not swappable back to an
earlier one without the backup.

## Stock Immich: installing, removing, and what "image switch" means

### Install or return to stock Immich

1. Ask all users to **finish/finalise any in-flight uploads and pause app backups** (official and RUFH apps, web UI, and
   CLI).
2. Back up the database with non-DB services stopped (`./rufh-setup.sh backup`, or stop all non-DB services before a
   manual `pg_dump`).
3. Purge the fork (recommended) or leave the `rufh` schema in place.
4. Set the server image, and the database/Redis/machine-learning images, to the standard Immich release's values. Use
   v3.4.3 or newer, never older than the database's recorded Immich version. The server image is, for example:

   ```yaml
   image: ghcr.io/immich-app/immich-server:v3.4.3
   ```

   If your compose file uses `IMMICH_VERSION`, set it to `v3.4.3` or the version you are returning to, and use the
   release's own compose file for the other images.

5. Remove the fork's override file if one set the image.
6. Start the server and verify the log shows no migration error.

### Remove RUFH completely

Run `./rufh-setup.sh downgrade` (alias `uninstall`) followed by `./rufh-setup.sh purge-partials`, or `immich-admin
rufh-purge --yes` followed by an image switch, or `revert-to-immich.sh --yes` with the server stopped. Completed
photos, videos and albums are not touched. The app should be replaced with the official Immich app; the server-side
purge cannot uninstall an app.

### Switching the image is not uninstalling RUFH

Changing the Docker image back to standard Immich:

- leaves the `rufh` schema, its unfinished upload records and the files in `rufh-partial` in place;
- leaves the fork's settings (`backup.upload`, `nightlyTasks.removeStaleUploads`, `newVersionCheck.rufhEnabled`) and
  release-check record in Immich's system configuration, which standard Immich reports as unknown keys at startup;
- does not uninstall RUFH for Immich from any phone, and does not change the official app;
- does not remove the fork's override file.

An image switch is a supported way to start standard Immich, not a clean removal. Use `uninstall`, `rufh-purge` or
`revert-to-immich.sh` for removal.

### Remove stock Immich and return to RUFH

Follow the upgrade procedure. The stock database is upgraded to the fork's base if it is older; the fork's own schema is
created on first start. Do not install over an Immich newer than the fork's base.

## Data preservation and loss

| Data                                                | Where                                 | On upgrade                      | On rollback / leaving                                                |
| --------------------------------------------------- | ------------------------------------- | ------------------------------- | -------------------------------------------------------------------- |
| Completed photos, videos, albums, people, tags      | Immich tables and media folders       | Preserved                       | Preserved; normal Immich data                                        |
| Immich database rows                                | `public` schema                       | Preserved; Immich may migrate   | Preserved; no downgrade without a backup                             |
| Server-side unfinished uploads                      | `rufh.asset_upload`                   | Preserved; resume continues     | Removed by purge/uninstall; otherwise cleaned after 72 h idle        |
| Their partial files                                 | `rufh-partial` (or old `upload/`)     | Moved to `rufh-partial`         | Left in place by `downgrade`; deleted safely by `purge-partials` (or by `rufh-purge` / `revert-to-immich.sh`); a photo's file is kept |
| Storage-quota reservations                          | `rufh.asset_upload.size`              | Preserved                       | Released when the row is removed                                     |
| Fork settings and release-check record              | `public.system_metadata`              | Preserved                       | Removed by `rufh-purge`, `uninstall` / `revert-to-immich.sh`         |
| Search path of a database user named `rufh`         | PostgreSQL role setting               | Set to `public, vectors`        | Kept; `ALTER ROLE rufh RESET search_path` removes it                 |
| Android login, settings, upload queue, reservations | `immich.sqlite`, `immich_rufh.sqlite` | Preserved across server changes | Lost if the app is uninstalled or its data cleared                   |
| Photos in the phone's gallery                       | The phone                             | Untouched                       | Untouched                                                            |

### What a restore does and does not bring back

- A database restore brings back every table and the `rufh` schema **as they were when the dump was taken**. Changes
  after that, including finished uploads and new users, are lost from the database.
- Media files are not in the dump. Files added after the dump are still on disk but have no database row; Immich may
  report them as untracked, and they need to be reconciled or re-uploaded.
- Unfinished uploads resume after a restore only when both the row and its partial file are from the same point. If the
  row exists but the file does not, the upload is broken and the nightly cleanup removes it; the app then restarts the
  file.
- Restoring a backup taken **before** RUFH leaves no fork objects. Restoring a RUFH backup brings the `rufh` schema back
  with it.
- Immich's web-UI restore recreates the `public` schema with `DROP SCHEMA ... CASCADE`. The `rufh` table loses columns,
  foreign keys and its trigger; the RUFH server detects that at startup, recreates the table, and reports that unfinished
  uploads must start again. Completed assets are unaffected.

## Failure recovery

### Server startup fails during migration

Check the first failing line, not only the last:

```sh
docker compose logs --tail=150 immich-server
```

| Message                                                          | Meaning                                           | Safe action                                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `Migrations failed: ...`                                         | An Immich migration failed                        | Do not downgrade. Fix the cause and restart; if the database was already migrated by a newer Immich, restore the backup |
| `Downgrades are not supported` / `previously executed migration` | The database is newer than this image             | Use an image matching the database, or restore a compatible backup                                                      |
| `Fork migrations failed: ...`                                    | A fork migration failed                           | The migration runs in its own track; fix the cause and restart. The database stays usable                               |
| `This database was last used by an early pre-release build`      | A legacy layout has only some of the four records | Start the last pre-release build once, then this release                                                                |
| `Could not set the search path of the database user rufh`        | The role's search path could not be fixed         | The server still starts. Run `rufh-doctor`, move any Immich tables out of `rufh`, then retry                            |
| `The schema "rufh" holds more than the fork's tables`            | Immich created objects in the fork's schema       | Move each to `public` (`ALTER TABLE rufh.<name> SET SCHEMA public`), then retry the purge/revert                        |

A failed start does not require a downgrade. Restarting retries the migration. If it fails repeatedly, restore the
backup taken before the change.

### Server interrupted during file migration

- Moving a partial file is a rename, which is atomic. Across filesystems it is a durable copy followed by a delete.
- A crash can leave the file in both the old and new place. The next start sees the target, points the upload row at it,
  and carries on; it never overwrites a file already at the target.
- A crash after a completion moved a file into the upload folder but before the asset row committed leaves a file no
  asset owns. The next start moves it back to `rufh-partial` if its upload row still exists. If the row is gone too,
  the file is an orphan: the integrity check may list it, and it may be deleted by hand only after confirming no photo
  uses it.
- A photo completed by an older server inside `rufh-partial` is moved to the upload folder at the next start; a sidecar
  next to it moves too. If both source and target exist, the server logs `target already exists` and leaves both for
  inspection.

### Android application terminated during its database migration

The repair is built to survive a kill:

1. It copies the RUFH rows into `immich_rufh.sqlite` with `INSERT OR REPLACE`.
2. It then runs one write transaction that drops the table from `immich.sqlite`, removes the old capability cache, and
   resets the schema version.
3. If the app is killed before step 2 commits, the table is still in `immich.sqlite` and the next start copies the rows
   again over the same keys.
4. If it is killed during step 2, SQLite rolls the transaction back and the next start repeats it.
5. If it is killed after step 2, the repair finds no table and does nothing.

The copy is also safe when two isolates start the repair at once: the second finds the table gone inside its
transaction. The drift test exercises both schema versions, a repeated run and a racing isolate. A real process kill is
not part of the automated suite.

Do not clear the app's data to "fix" a failed upgrade: that deletes the local queue. Reopen the app; if it still
cannot start, capture the log and report it. Photos already on the server and in the phone's gallery are unaffected.

### Database migration fails

- Immich migrations and the fork's migration run in their own tracks and transactions. A failure stops the server before
  it serves requests; the database is left at the last committed state.
- Fix the cause (disk space, permissions, an unexpected object) and restart. Do not edit `kysely_migrations` or
  `rufh.rufh_migrations` by hand.
- If the failure was caused by running a newer Immich first, the only supported recovery is restoring the backup taken
  before that newer version ran.
- A database restore from Immich's web UI deliberately recreates the `public` schema; RUFH repairs its own table on the
  next start and reports that unfinished uploads must restart.

### A rollback is required

1. Ask all users to finish/finalise in-flight uploads and pause app backups.
2. Decide the target: an earlier RUFH release (image swap, tested) or standard Immich (purge/downgrade, tested).
3. Take a fresh stop-first database backup before the rollback (`./rufh-setup.sh backup`, or stop all non-DB services
   before a manual `pg_dump`).
4. Follow the matching section above.
5. Verify: server health, `rufh-doctor`, the log, and an upload from each app.
6. If the rollback crosses a database change, restore the pre-change backup instead of swapping images.

### A database backup must be restored

If the backup is a `rufh-setup.sh` snapshot in `rufh-backups/`:

```sh
./rufh-setup.sh restore --backup rufh-backups/snapshot-<direction>-<timestamp>
```

It verifies the `.sha256` checksum, archive readability, `DB_NAME`, and target image before stopping non-DB services,
empties the `public` and `rufh` schemas and loads the snapshot in one transaction, restores the matching Compose
override/image, and waits for server health. If `install` or `downgrade` fails after taking its snapshot,
`rufh-setup.sh` performs this restore automatically. A snapshot of an Immich older than v3.4.0 needs the `rufh-v35`
script or later; see [DEPLOYMENT.md](DEPLOYMENT.md#automatic-failure-recovery-and-manual-restore).

For a manual SQL dump taken with Immich's documented procedure:

1. Ask all users to finish/finalise in-flight uploads and pause app backups, then stop all non-DB services (for example
   `docker compose stop immich-server immich-machine-learning redis`).
2. Restore with all non-DB services stopped. Empty the database first: the dump removes only what it contains, so it
   cannot replace tables that a newer Immich added. Keep the dump safe, because the first command deletes the current
   data:

   ```sh
   docker exec immich_postgres psql -U <DB_USERNAME> -d <DB_DATABASE_NAME> \
     -c 'DROP SCHEMA IF EXISTS rufh CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
   gunzip -c immich-before-rufh.sql.gz \
     | docker exec -i immich_postgres psql -U <DB_USERNAME> -d <DB_DATABASE_NAME>
   ```

   Immich's web-UI restore is an alternative; it recreates the `public` schema, and RUFH repairs its table at startup.

3. Start the image that matches the restored database. A backup taken under an older Immich needs that older image, or
   an Immich release that can migrate it forward.
4. Verify the library, then reconcile media files newer than the backup (they have no rows; use Immich's native
   integrity / untracked-file repair or re-upload) and unfinished uploads (a row without its file is removed by
   cleanup; the app restarts the upload).

### When manual intervention is necessary

- A legacy layout with fewer than four fork migration records: start the last pre-release build once.
- Immich tables inside the `rufh` schema (usually a database user named `rufh`): move them to `public`.
- Both the old and new copy of a partial file exist: inspect and keep the one the upload row names; the server does not
  overwrite.
- Partial files that could not be deleted: the scripts list them; delete one only when no photo uses it.
- A database migrated by a newer Immich: restore a compatible backup; do not downgrade in place.
- Downgrading the Android app: uninstall and reinstall; accept the loss of local login, settings and queue.
- A standard image older than the database: set a newer `IMMICH_VERSION` and retry.

## Troubleshooting

| Symptom                                                      | Check                                                                     | Action                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Standard Immich logs `Unknown keys found` after the way back | Fork settings still in `system_metadata`                                  | Run this release's `rufh-purge` or `revert-to-immich.sh` (both remove them)               |
| `rufh-purge` or `revert-to-immich.sh` refuses                | `rufh-doctor` lists "not the fork's" objects                              | Move each object to `public`, then retry                                                  |
| Stock server will not start after an image switch            | Log for `Downgrades are not supported` or `previously executed migration` | The database is newer than the image; use a matching image or restore                     |
| App still uses standard uploads after installing the fork    | `OPTIONS /api/upload` through the proxy; app log `upload.capability`      | Restart the app; allow `OPTIONS`, `PATCH`, `HEAD` and the `Upload-*` headers              |
| App upload gets 404/405 and falls back                       | Server image and reverse proxy                                            | The server has no resumable route; uploads still work via standard                        |
| Unfinished upload disappeared after 72 hours                 | `rufh-doctor`; `backup.upload.maxAgeHours`                                | Expected cleanup; the app restarts the file                                               |
| `rufh-partial` still has files after downgrade/uninstall     | Run `./rufh-setup.sh status` or inspect the downgrade summary             | Expected after `downgrade`: run `./rufh-setup.sh purge-partials` to delete unowned files safely; completed photos stay protected |
| Disk fills during uploads                                    | `rufh-doctor` declared bytes; `rufh-partial` size                         | Finish, cancel or purge unfinished uploads; leave room for the largest file               |
| App cannot open after an upgrade                             | App log; `immich_rufh.sqlite` presence                                    | Reopen; do not clear app data. Report with the log                                        |

## Version restrictions and database downgrade limits

- **Base:** Immich v3.4.3, the only supported version to install on. From an older version, upgrade to standard v3.4.3
  first, following Immich's own instructions. Never install on a newer one.
- **Future Immich versions:** the plan is to support every one, from v3.4.2 onwards. Each becomes supported when a RUFH
  release based on it is published, so wait for that release before you upgrade.
- **Database:** Immich migrations are one-way. The database's recorded version may only move forward. Going back to an
  older Immich, including the one you came from, needs a backup taken before the upgrade.
- **Image swaps:** between `rufh-v30` to `rufh-v36`, standard Immich v3.4.3 ↔ `rufh-v37`, and `rufh-v37` back to
  `rufh-v36`, the image can be swapped because no database migration separates them (going back reopens the exiftool
  flaw). A future release that adds a fork migration is not swappable back to
  an earlier one in the same way.
- **Fork migrations:** the fork keeps its migrations in `rufh.rufh_migrations`. It must never add to Immich's
  `kysely_migrations`; the release gate checks that Immich's migration folder is upstream's.
- **Android:** version codes only move forward; an older APK requires uninstalling the newer one.
- **Official app:** use a version compatible with Immich v3.4.3 under Immich's own rules. RUFH does not extend that
  support.
- **Not supported:** arbitrary Immich versions, arbitrary RUFH releases, iOS as a general deployment, and proxies that
  block the upload methods or headers.

## What the release gate covers

Every release is gated by automated server, Android, deployment-script, and migration/way-back checks on the exact
commit and image digest being published, comparing nine core database tables and finished-file checksums across every
transition. From `rufh-v35`, scenario P8 also runs `rufh-setup.sh` itself on a real Docker Compose stack: `install`,
`restore`, undoing that restore, and `downgrade`. The `rufh-v34` rewrite of the script was verified by hand in the
multi-stage deployment, failure-recovery, and quiesce-abort suites recorded in
[TESTING.md](TESTING.md#deployment-script-verification).

<details>
<summary>Detailed historical release-gate coverage</summary>

The `rufh-rc31-8` release run ([48175771537](https://github.com/AvonWilliams/rufh-for-immich/actions/runs/48175771537)),
whose upload protocol and database schema every later release carries unchanged, passed:

- server formatting, lint, types, unit, database, OpenAPI generation and 59 upload end-to-end tests;
- the Android app's formatting, analysis, unit tests and doc-comment placement, and a signed release APK;
- scenario A (standard Immich to the fork), B (`rufh-v30` to this release), R2 (`rufh-v30` to this release and back by
  image swap), P1 (standard to fork to standard to fork), P4 (documented backup and restore), P5 (`rufh-doctor` and
  `rufh-purge`, including the fork's settings and unrelated settings left alone), P6 (web-UI restore) and P7
  (`revert-to-immich.sh` on the current layout);
- the static migration checks (order, files, no removed/renamed entries, no destructive statements).

The gate compares nine core database tables and the checksum of every finished file before and after each switch. It
does not exercise the Android or iOS UI, and it does not claim arbitrary versions or deployments.

P2 and P3 (legacy layouts and an interrupted legacy-layout move) need an image that was never published; they run only in
the private pre-release checks and are skipped in the public gate. Historical manual server/app evidence from `rufh-v31`
and `rufh-v32` (later releases change only a log line when an upload starts) covers uploads in flight across
`rufh-v30` ↔ this server line → `revert-to-immich.sh`, app upgrades in place, the official 3.4.2 app against this
server, a stocked library switched in both directions with both apps uploading after each switch, and a database user
named `rufh`.

</details>

To run the checks yourself, see [TESTING.md](TESTING.md#37-running-the-checks-yourself). They use disposable
`rufh-migtest*` containers and never touch an existing installation.

## Related documents

- [README](../README.md): front page, quick start, main risks, and documentation index.
- [DEPLOYMENT.md](DEPLOYMENT.md): operational reference for `rufh-setup.sh`, snapshots, digest pinning, and recovery limits.
- [OVERVIEW.md](OVERVIEW.md): project background, upload pathways, compatibility, and known limitations.
- [RELEASE-NOTES.md](RELEASE-NOTES.md): what changed in this release and its recorded test results.
- [TESTING.md](TESTING.md): the test descriptions, pass criteria, deployment suite evidence, and history.
- [UPSTREAM.md](UPSTREAM.md): the protocol, the database separation and the management commands.
- Immich's own documentation for backup, restore and Compose: <https://docs.immich.app/administration/backup-and-restore/>.

This file is the single source of truth for upgrade, rollback, removal and recovery procedures. A release is not
published unless this document exists and the README and release notes link to it; the release gate checks that.
