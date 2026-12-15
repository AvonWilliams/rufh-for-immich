# Deploying RUFH for Immich (`rufh-v36`)

This is the day-to-day operational guide for server administrators running Immich on Docker Compose who want to
install, back up, upgrade, restore, or remove RUFH for Immich. It expands the quick start in [README.md](../README.md)
with every subcommand, flag, pre-flight check, reverse-proxy rule, and recovery limit in one place.

To disable only RUFH's daily release check, set `RUFH_RELEASE_CHECK=false` in the server container's environment.
Immich's **Administration → Settings → Version check** still controls both Immich's and RUFH's release checks.

RUFH is designed to wrap an existing Docker Compose stack conservatively. `rufh/rufh-setup.sh` never edits your
`docker-compose.yml` (or `compose.yaml`) or `.env`; it manages a sibling Compose override file, pins the server image
by `@sha256` digest, stops all non-database services and confirms zero active PostgreSQL clients before writing any
snapshot, and automatically restores that snapshot if startup fails.

For version compatibility rules, upgrade and rollback matrices, and detailed failure-recovery trees across `rufh-v30`,
`rufh-v32`, `rufh-v34`, `rufh-v35`, `rufh-v36`, and standard Immich, see [MIGRATION.md](MIGRATION.md).

> [!WARNING]
> **Back up your database and host first.** Immich `v3.4.2` is the only supported version to install on; upgrade an older
> standard Immich to it first. Always practise the full install and downgrade cycle on a spare test copy before touching
> a production library.

The server image is built for 64-bit Intel and AMD processors only (`linux/amd64`). There is no ARM image, so a Raspberry
Pi or other ARM server cannot run it.

### In this guide

| Section | What it covers |
| --- | --- |
| [Setup script and flags](#setup-script-rufhrufh-setupsh) | Subcommands, flags, pre-flight checks, and Compose dependency guard |
| [Quiesce and snapshots](#quiesce-and-stop-first-atomic-snapshots) | Stop-first `0700`/`0600` atomic backups, digest pinning, and automatic/manual restore |
| [Downgrade and partial files](#planned-downgrade-uninstall-and-partial-files) | Returning cleanly to standard Immich and safe `purge-partials` cleanup |
| [Manual install and Android APK](#manual-server-installation) | Deploying without `rufh-setup.sh` and installing the companion Android app |
| [Proxy rules and recovery limits](#reverse-proxy-requirements) | Required HTTP methods/headers and what database snapshots do and do not cover |

## Setup script (`rufh/rufh-setup.sh`)

Run `rufh-setup.sh` on the Docker host from the directory containing `docker-compose.yml` (or `compose.yaml`) and
`.env`. It never modifies your main Compose file or `.env`; instead it manages a sibling override file
(`docker-compose.override.yml` or `compose.override.yaml`). Mutating operations take an exclusive `flock` on
`rufh-backups/.rufh-setup.lock` and record a small `rufh-backups/.in-progress` marker while in flight.

### Subcommands

| Subcommand | Behaviour |
| --- | --- |
| *(no arguments)* | Interactive menu (`status`, `backup`, `install`, `downgrade`, `purge-partials`) |
| `status` | Shows configured image, digest, running container health/version, `rufh` schema/row count, `rufh-partial` count/size, latest snapshot, and any `.in-progress` warning |
| `backup` | Stops non-DB services, verifies zero active DB clients, only then takes an atomic snapshot, and restarts services |
| `install` | Preflights, resolves digest-pinned image, stops non-DB services and verifies zero active DB clients before snapshotting DB, writes override, starts and verifies container image ID; auto-restores on failure |
| `downgrade` / `uninstall` | Preflights stock image version, stops non-DB services and verifies zero active DB clients before snapshotting DB, strips RUFH DB objects via `revert-to-immich.sh --yes --keep-files`, disables override, starts stock Immich; leaves `rufh-partial` files in place |
| `restore` | Validates snapshot checksum/structure/metadata, stops non-DB services and verifies zero active DB clients before restoring DB and override/image, starts services |
| `purge-partials` | Deletes unowned files in `rufh-partial`, protecting the files of photos (sidecars too) and of unfinished uploads |

### Key flags

| Flag | Purpose |
| --- | --- |
| `--tag TAG` | Release tag (`rufh-v<N>`); fetches `rufh-server-<TAG>.digest` from GitHub Releases unless `--digest` or `--digest-file` is set |
| `--digest sha256:<64hex>` | Pins `ghcr.io/avonwilliams/rufh-for-immich-server@sha256:<64hex>` directly |
| `--digest-file FILE` | Reads `<repo>@sha256:<64hex>` or `sha256:<64hex>` from a local file |
| `--image REF` | Digest-pinned image reference (`<repo>@sha256:<64hex>`); unpinned tags are refused; cannot be combined with `--tag`, `--digest`, or `--digest-file` |
| `--backup PATH` | Snapshot directory (or `database.dump` inside it) for `restore` |
| `--keep N` | After a successful `backup`, `install` or `downgrade`, deletes all but the newest `N` snapshots. The newest snapshot from before RUFH is always kept, because it can be the only way back to an older Immich. Without it, nothing is deleted |
| `--yes` | Non-interactive; skips confirmation prompts |
| `--allow-upgrade` | With `downgrade`, allow a newer stock Immich image to upgrade the database. Interactive runs ask explicitly; with `--yes`, this flag is required |
| `--compose-dir DIR` | Compose directory (default: `$PWD`) |
| `--server-service NAME` / `--db-service NAME` | Override default service names (`immich-server`, `database`) |

## Pre-flight checks and dependency guard

`install` and `downgrade` ask before they download an image, and need it for the version checks; no service is stopped
until the second prompt. Before stopping any service, `rufh-setup.sh` verifies:

- Docker Compose v2 (`docker compose`) is available and parses your Compose configuration and `.env`.
- The database service is running, reachable, and holds `public.kysely_migrations`.
- `rufh-backups/` has at least `max(256 MiB, 2 × pg_database_size)` free disk space.
- The running Immich version is not newer than the fork base (`v3.4.2`); downgrading a newer database is refused. Over an
  older standard Immich, which is not supported, it warns and asks again.
- An existing override file not written by `rufh-setup.sh` is never overwritten or removed. `install` also refuses when
  Compose would not read the script's override: because another override file exists, or `COMPOSE_FILE` leaves it out.
  For a first install with `COMPOSE_FILE` set, unset it for the install; afterward, add the generated override to
  `COMPOSE_FILE` if you need to keep using that variable.
- **Light dependency guard** (compares resolved Compose service images against the fork base):
  - **PostgreSQL:** `< 14` is refused; `14` is the tested baseline; `15–17` (and other majors `!= 14`) print a warning
    and continue; unknown tags warn.
  - **Redis / Valkey:** Redis `< 6` is refused; Valkey is supported; unknown tags warn.
  - **Machine learning:** a major version differing from the fork base (or an unknown tag) prints a warning and
    continues.

## Quiesce and stop-first atomic snapshots

**No snapshot or restore ever runs against a live server.** Before running `install`, `backup`, `downgrade`, or
`restore`, instruct your users to **finish/finalise any in-flight uploads** (official apps, RUFH app, web UI, and CLI)
and pause app backups. Note that `rufh-setup.sh` verifies container shutdown and active database connections—not
individual client upload queues.

For `backup`, `install`, `downgrade`, and `restore`, the script prints a shutdown warning listing all non-DB services to
stop, asks for confirmation (unless `--yes`), stops all non-DB services, and waits for both `docker compose ps -q` on
every non-DB service to be empty and `pg_stat_activity` (`backend_type = 'client backend'`) on the Immich database to
reach `0` (default timeout: 30 s, configurable via `RUFH_QUIESCE_TIMEOUT`). **Only after both checks pass does it run
`pg_dump` or `pg_restore`.** If any service fails to stop or an external database client (such as `psql`, pgAdmin, or a
backup tool) stays connected, or the dump fails or is interrupted, the script automatically runs `docker compose up -d`,
clears `.in-progress`, and stops without a snapshot.

Snapshots are created under `rufh-backups/snapshot-<direction>-<UTC-timestamp>/` by writing into a temporary staging
directory and moving it atomically into place on completion:

- `umask 077`; `rufh-backups/` and each snapshot directory are mode `0700`; every snapshot file is mode `0600`. Symlinks
  at any backup, snapshot, or override path are refused.
- `database.dump` — `pg_dump -Fc` custom-format archive, verified non-empty and checked with `pg_restore --list`.
- `database.dump.sha256` — single-line SHA-256 sidecar verified before any restore.
- `snapshot.meta` — records `IMAGE`, `IMAGE_ID`, `DIGEST`, `IMMICH_VERSION`, `DIRECTION`, `TIMESTAMP`, `DB_NAME`,
  `DB_USER`, `HAD_OVERRIDE`, and `HAD_RUFH`.
- `override.yml` — saved copy of the Compose override when `HAD_OVERRIDE=1`.

Snapshots are never deleted unless you ask. Each run prints how many there are and the space they take. For a scheduled
backup that keeps the last seven: `./rufh-setup.sh backup --yes --keep 7`.

## Digest pinning and artifact verification

`install` never deploys a floating tag. `--tag rufh-v36` downloads `rufh-server-rufh-v36.digest` from the GitHub
release, refuses it if it names any image but RUFH's own, pulls `<repo>@sha256:...`, verifies the digest appears in local
`RepoDigests`, records the local image ID, confirms the image is a RUFH build, and after startup confirms the running
container's `.Image` ID matches.
When the GitHub CLI 2.81 or newer is installed and signed in, the script first checks the downloaded file with
`gh release verify-asset` and stops if the check fails. Without it, the script warns that the file is unverified and
goes on; to check it by hand, follow the README's Optional step and install with `--digest-file`.

The Android release publishes a plain `<apk>.sha256` checksum next to the APK.

**What is attested.** Releases from `rufh-v34` on are immutable: once published, GitHub signs an attestation that ties
the release tag to its commit and to the SHA-256 of every attached file. Those files are the APK, its checksum, the
server `.digest` file and, from `rufh-v35`, `rufh-setup.sh` and `revert-to-immich.sh`. Check them with
`gh release verify <TAG> -R AvonWilliams/rufh-for-immich` and
`gh release verify-asset <TAG> <FILE> -R AvonWilliams/rufh-for-immich` (GitHub CLI 2.81 or newer). The server image is
covered through the `.digest` file, which names the exact image that `install --tag` pins.

**How it was built.** From `rufh-v36`, the release workflow also signs a build provenance attestation for the server image
and the APK. It names the workflow, the commit and the run that built them. Registry release tags (`:<TAG>`, and
`:release` for stable non-prerelease tags) are re-tagged from the digest recorded in `rufh-server-<TAG>.digest` only
when the GitHub release is published, not while it is a draft. With the GitHub CLI 2.81 or newer, signed in:

```sh
gh attestation verify "oci://$(cat rufh-server-<TAG>.digest)" -R AvonWilliams/rufh-for-immich
gh attestation verify <APK> -R AvonWilliams/rufh-for-immich
```

**What is not attested.** The image in the registry carries no cosign signature, and `rufh-v35` and older have no build
provenance.

## Automatic failure recovery and manual restore

If `install` or `downgrade` fails after taking its snapshot (health-check timeout, container crash, or migration
refusal), `rufh-setup.sh` prints the last 40 server log lines and automatically restores the just-taken snapshot. Time
that Immich spends updating the database does not count: the script says so and waits, so do not interrupt it.

1. Stops non-DB services and verifies zero active DB clients, ending the session a stopped server may have left behind.
2. Empties the `public` and `rufh` schemas, so nothing a newer Immich or RUFH added is left behind.
3. Loads `database.dump` in the same transaction. If any of it fails, the database stays exactly as it was and the
   services stay stopped.
4. Restores `override.yml` (or removes the script-managed override if `HAD_OVERRIDE=0`) and starts Immich.
5. Waits for server health and clears `.in-progress`.

If you interrupt the script before its snapshot is finished, it starts the services again. After that, Immich may be left
stopped, and the install, downgrade or restore may be done or not; a database restore itself is never left half done. Run
the same command again, or start the services with `docker compose up -d`.

To restore any saved snapshot manually:

```sh
./rufh-setup.sh restore --backup rufh-backups/snapshot-<direction>-<timestamp>
```

A restore takes the database back to the moment of the snapshot, and everything added since then is lost. `restore` says
so, and first takes a `snapshot-pre-restore-<timestamp>` of the current database, so that you can return to it.

Before stopping services, `restore` validates the `.sha256` checksum, `pg_restore --list`, `DB_NAME`, and (when
restoring a stock snapshot without an override) confirms the main Compose image matches `snapshot.meta`'s `IMAGE`, or is
its exact version. It warns when a moving tag such as `v3` now points to another image, which could upgrade the restored
database, and names the `IMMICH_VERSION` to set.

**Use the `rufh-v35` script or later to restore a snapshot of an Immich older than v3.4.0.** The `rufh-v34` script cannot
load one over a database that has been upgraded since: it stops with `cannot drop constraint user_pkey` and leaves the
database unchanged. The snapshot itself is fine and the newer script restores it.

## Planned downgrade, uninstall, and partial files

Ask all users to finish/finalise in-flight uploads and pause app backups first, then run:

```sh
./rufh-setup.sh downgrade    # or: ./rufh-setup.sh uninstall
```

The script checks that the stock image in your main Compose file is at least the database's Immich version, stops all
non-DB services and verifies zero active database client connections before taking a stop-first snapshot, runs
`revert-to-immich.sh --yes --keep-files` to strip every RUFH database object and release the storage quota that
unfinished uploads reserved (`rufh` schema, legacy layout rows if any,
`backup.upload` and `nightlyTasks.removeStaleUploads` settings, and `rufh-release-check-state`), verifies zero database
residue, moves the override file aside (`*.rufh-disabled-<timestamp>`), and starts standard Immich.

Physical files in `<UPLOAD_LOCATION>/rufh-partial` are **left in place** without writing a manifest file. At completion,
`rufh-setup.sh` prints their path, count, and total size, states that standard Immich cannot resume them, and prints the
exact cleanup command:

```sh
./rufh-setup.sh purge-partials --compose-dir "/path/to/immich"
```

`purge-partials` queries `public.asset` (`originalPath`), `public.asset_file` (`path`, such as a sidecar) and, if present,
`rufh.asset_upload` (`path`), deleting only unowned files in `rufh-partial` plus empty subdirectories. Completed assets and active resumable uploads are protected
and never deleted.

For manual removal without `rufh-setup.sh`, run `docker exec immich_server immich-admin rufh-purge` (`--yes` to apply)
while the RUFH server is running, or `./revert-to-immich.sh` (`--yes` to apply) with the server stopped. Inspect fork
state at any time with `docker exec immich_server immich-admin rufh-doctor`. See [MIGRATION.md](MIGRATION.md#rollback)
for full manual procedures.

## Manual server installation

1. Ask all users to **finish/finalise any in-flight uploads and pause app backups**, stop all non-DB services (for
   example `docker compose stop immich-server immich-machine-learning redis`), and take a stop-first database backup
   before changing images.
2. Start from the `docker-compose.yml` and `.env` of Immich `v3.4.2` so PostgreSQL, Redis/Valkey, and machine-learning
   images match that base release.
3. Set the server image to the line in `rufh-server-rufh-v36.digest`, which names the image by digest (check that file
   first, see [Digest pinning and artifact verification](#digest-pinning-and-artifact-verification)). A tag such as
   `:rufh-v36` can be moved; never use `:release`, which moves across upstream Immich versions:

   ```yaml
   image: ghcr.io/avonwilliams/rufh-for-immich-server@sha256:<64 hex digits, as in rufh-server-rufh-v36.digest>
   ```

4. With the old server stopped, pull and restart the stack: `docker compose pull && docker compose up -d`. Never point
   two server builds at the same database simultaneously.

## Android APK installation

Download the APK and its `.sha256` file from the
[Releases page](https://github.com/AvonWilliams/rufh-for-immich/releases), verify the checksum (`sha256sum -c`), allow
installing unknown apps, and open the APK.

- Installs beside the official Immich app (package ID `app.alextran.immich.rufh`, RUFH icon, launcher name
  **RUFH Immich**; **Immich** up to `rufh-v35`).
- Turn off backup in, force-stop, or archive the official app so both apps do not back up the same photos at once.
- After installing RUFH on the server, restart the RUFH app once so its startup capability probe enables resumable
  uploads.

## Reverse proxy requirements

Your reverse proxy or firewall must allow `POST`, `PATCH`, `DELETE`, `HEAD`, and `OPTIONS` requests on `/api/upload` and
the paths below it, and pass through `Upload-*`, `Repr-Digest`, and `X-Immich-*` headers. If any are blocked, resumable
uploads fail or fall back to standard uploads, which still hit proxy request-size caps (such as Cloudflare Tunnel's
100 MB limit).

## Recovery limits

- **Database backups exclude media files.** Originals, thumbnails, encoded videos, and `rufh-partial` live on disk and
  must be backed up separately (filesystem, ZFS/Btrfs, or VM/container snapshots).
- **Snapshots are unencrypted local files**, protected only by `0700`/`0600` filesystem modes. Copy them off-host and
  encrypt them separately if required.
- **No automatic post-restore media reconstruction.** After a disaster restore to an earlier snapshot, media uploaded
  after that snapshot remains on disk without database rows. Use Immich's native integrity checks (Administration →
  Maintenance → Integrity Report → Untracked Files), external-library rescans, or device re-uploads to reconcile them; see
  [Immich's backup and restore documentation](https://docs.immich.app/administration/backup-and-restore/) and
  [MIGRATION.md](MIGRATION.md#what-a-restore-does-and-does-not-bring-back).
