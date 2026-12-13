<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich `{{TAG}}`: the stable release based on Immich v3.4.2, following `rufh-v34`.**

> **This is a stable release. Back up your database before you install it**, and practise on a spare test installation
> first if you can. Only Immich v3.4.2 is a supported starting point: upgrade an older standard Immich to v3.4.2 first,
> and never install over a newer one.

**Documentation:** see
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md) for authoritative
upgrade, rollback, compatibility matrix, and failure-recovery procedures, and
[DEPLOYMENT.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/DEPLOYMENT.md) for the full
`rufh-setup.sh` operational reference.

This is an unofficial fork, not affiliated with, endorsed by, or supported by the Immich project. It adds resumable
uploads (RUFH) alongside Immich's standard upload pathway so large videos survive restrictive reverse proxies (such as
Cloudflare Tunnel's 100 MB limit) and dropped mobile connections. The original resumable upload server is mertalev's
work from `immich-app/immich#22385`; this fork brings it onto Immich releases, hardens it, and ships an Android app.

## What changed in `{{TAG}}` (since `rufh-v34`)

The upload code, `rufh` database schema and upload protocol are unchanged.

- **Setup scripts are release assets:** `rufh-setup.sh` and `revert-to-immich.sh` are attached to the release, so GitHub's
  release attestation covers them. The quick start downloads them from there and shows how to verify them.
- **Immich release notices are back:** Immich's own version check runs again, next to the RUFH one, which now runs once a
  day. The web app and RUFH for Immich add a warning with both version numbers: roll back RUFH before switching to
  standard Immich, and check for a newer RUFH release first.
- **Snapshot retention:** `rufh-setup.sh --keep N` deletes older snapshots after a successful `backup`, `install` or
  `downgrade`. The newest snapshot from before RUFH is always kept, and without `--keep` nothing is deleted.
- **No download before you agree:** `install` and `downgrade` ask before pulling an image.
- **Quota is released on the way back:** `revert-to-immich.sh` (and so `downgrade`) gives back the storage quota that
  unfinished uploads had reserved. Before, it stayed charged until Immich's nightly quota sync.
- **Android app:** build `3040323` (Immich `v3.4.2` base; upload code unchanged).

### Version compatibility and recovery

- **Supported versions:** RUFH currently supports upgrades from Immich v3.4.2 only. On an older version, upgrade standard
  Immich to v3.4.2 first. The plan is to support every future Immich version, each with its own RUFH release.
- **Restoring an older Immich works after the upgrade:** `rufh-setup.sh restore`, and the automatic recovery of a failed
  `install`, could not load a snapshot of an Immich older than v3.4.0 once the database had been upgraded (`cannot drop
  constraint user_pkey`). The database was left as it was, but the old server could not start. Snapshots taken with
  `rufh-v34` are fine: restore them with this version of the script.
- **A slow upgrade is no longer cut off:** `install` stopped the server, and rolled back, when an Immich migration took
  longer than about two minutes, as it can on a large library. It now waits for as long as Immich is updating the
  database. Recovery also no longer stalls on the database session that a killed server leaves behind.

### Safer setup script

- **`restore` saves the current database first**, and says that everything added since the snapshot is lost.
- **No surprise upgrades:** `downgrade` and `restore` warn when the standard image would be a newer Immich than yours, and
  name the `IMMICH_VERSION` to set. `install` warns and asks again over an older, unsupported Immich.
- **A failed or interrupted snapshot no longer leaves Immich stopped:** the services are started again.
- **Override files:** `install` refuses when Compose would ignore one, instead of silently dropping its settings.
- **`purge-partials` keeps sidecar files** that a photo uses.
- **Tested on every release:** the release gate now runs `rufh-setup.sh` itself on a real Docker Compose stack: install,
  restore, undoing the restore, and downgrade.

## Installing or upgrading

Ask all users to **finish/finalise any in-flight uploads and pause app backups** first. Then, in the folder holding your
`docker-compose.yml` (or `compose.yaml`) and `.env`:

```sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/{{TAG}}/rufh-setup.sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/{{TAG}}/revert-to-immich.sh
chmod +x rufh-setup.sh revert-to-immich.sh
./rufh-setup.sh install --tag {{TAG}}
```

From `rufh-v30` or later this is a server image swap with a snapshot taken first. See
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#an-earlier-rufh-release-to-this-one)
for full upgrade details and
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#back-to-an-earlier-rufh-release)
for the way back to an earlier release.

## What is in this release

- **Server image:** `{{IMAGE}}:{{TAG}}`, digest `{{DIGEST}}`, built from commit `{{COMMIT}}`.
- **Server digest file:** `rufh-server-{{TAG}}.digest` (used by `rufh-setup.sh install --tag {{TAG}}` for digest-pinned
  deployment).
- **Android app:** `{{APK}}` (build `3040323`, SHA-256 `{{APK_SHA256}}`, also in `{{APK}}.sha256`). Installs beside
  the official Immich app (different package ID, RUFH icon, stock **Immich** launcher label). Disable backup in the
  official app so both do not back up the same photos simultaneously.
- **Deployment scripts:** `rufh/rufh-setup.sh` (install/upgrade, backup, restore, downgrade/uninstall, status,
  `purge-partials`) and `rufh/revert-to-immich.sh` (DB cleanup without the fork image), both attached to the release.

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ first public
release ▸ `rufh-v32` ▸ `rufh-v34` ▸ **`{{TAG}}`** ▸ _next: iOS_ ▸ _next: upstream_. See
[OVERVIEW.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/OVERVIEW.md) for the project story.

## How it was tested

Automated release gate on this commit and image digest ([the run]({{RUN_URL}})):

| Check | Result |
| --- | --- |
| Server: formatting, lint, types, unit, database, API generation, and 59 E2E upload tests | Passed |
| Android app: formatting, analyzer, unit tests, doc-comment placement, and signed release APK | Passed |
| Deployment script CI: `shellcheck`, `bash -n`, and 78 `rufh-setup.sh` unit tests | Passed |
| Migration & way-back gate: scenarios A, B, R2, P1, P4, P5, P6, P7, and P8 on the built image | Passed |
| Release docs & separation-figure checks (`rufh-migration-docs.py`, `rufh_release_docs.py`, `rufh-separation-figures.py`) | Passed |

Real-world Docker Compose deployment verification of `rufh-v34`'s scripts on disposable test stacks (full evidence in
[TESTING.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/TESTING.md#deployment-script-verification)):

| Check | Result |
| --- | --- |
| Multi-stage 48-asset pressure suite (Stages A–F: stock baseline, stop-first snapshots, digest-pinned install, multi-chunk RUFH + unfinished uploads, clean downgrade + `purge-partials`, 2-cycle reinstall, failed-install auto-recovery, explicit restores, tamper refusal, PostgreSQL 16 warn-and-continue) | 39/39 Passed |
| Post-fix quiesce-abort re-verification (active external `psql` client during `backup` and `install` aborts cleanly, auto-restarts services, clears `.in-progress`, plus regression of all four service-stopping subcommands) | 10/10 Passed |

The Android app has been in daily use on our own server since November 2026. The current app version has not been tested
on a physical iPhone (iOS remains experimental).

## Known limits

Android only (iOS experimental); at most five concurrent resumable upload requests per server process; provisional
per-user and shared-link caps; unfinished uploads reserve quota and occupy disk space in `rufh-partial` until completed,
cancelled, purged, or expired after 72 hours idle; database snapshots in `rufh-backups/` are unencrypted local dumps
that exclude media files (back up media separately). Restart the RUFH app once after installing the fork on the server.

## Leaving the fork

Ask all users to finish/finalise in-flight uploads and pause app backups, then run `./rufh-setup.sh downgrade` (or
`./rufh-setup.sh uninstall`), followed by `./rufh-setup.sh purge-partials` if you want to remove unowned partial files
left in `rufh-partial`, or follow the manual steps in
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-to-standard-immich).
You return to standard Immich v3.4.2 or newer, never older. Completed photos, videos, and albums remain normal Immich
data. Switching the image alone is not uninstalling the fork: the `rufh` schema, `rufh-partial` files, and fork
settings remain until cleaned up.
