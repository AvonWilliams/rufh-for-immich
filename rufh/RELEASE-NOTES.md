<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich `{{TAG}}`: the stable release based on Immich v3.4.2, following `rufh-v32`.**

> **This is a stable release. Back up your database before you install it**, and practise on a spare test installation
> first if you can. Installing upgrades the Immich database to v3.4.2 if it is older; never install over an Immich newer
> than v3.4.2. Going back to an Immich older than v3.4.2 afterwards is only possible by restoring a pre-upgrade backup.

**Documentation:** see
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md) for authoritative
upgrade, rollback, compatibility matrix, and failure-recovery procedures, and
[DEPLOYMENT.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/DEPLOYMENT.md) for the full
`rufh-setup.sh` operational reference.

This is an unofficial fork, not affiliated with, endorsed by, or supported by the Immich project. It adds resumable
uploads (RUFH) alongside Immich's standard upload pathway so large videos survive restrictive reverse proxies (such as
Cloudflare Tunnel's 100 MB limit) and dropped mobile connections. The original resumable upload server is mertalev's
work from `immich-app/immich#22385`; this fork brings it onto Immich releases, hardens it, and ships an Android app.

## What changed in `{{TAG}}` (since `rufh-v32`)

**There are no changes to the server, web UI, or mobile app code** since `rufh-v32` (the `rufh` database schema and
resumable upload protocol are unchanged from `rufh-v32` and `rufh-v31`, and only the Android build number in
`mobile/pubspec.yaml` bumps to `3040322`). All changes in this release are in the Docker Compose deployment tooling
(`rufh/rufh-setup.sh`), release/CI workflows, and documentation:

- **Hardened `rufh/rufh-setup.sh` deployment wrapper:**
  - Subcommands: `install` (also upgrade), `downgrade` (alias `uninstall`), `backup`, `restore`, `status`,
    `purge-partials`, and an interactive menu.
  - **Stop-first atomic snapshots:** warns, confirms, stops non-DB services, and verifies zero external DB clients
    (`pg_stat_activity == 0`; auto-restarts and aborts cleanly if clients remain connected) before taking a `pg_dump -Fc`
    snapshot with `umask 077` (`0700`/`0600`), symlink refusal, `pg_restore --list` verification, `.sha256` sidecar,
    `snapshot.meta`, and saved `override.yml`.
  - **Digest-pinned server installs:** `--tag {{TAG}}` downloads `rufh-server-{{TAG}}.digest`, pins by `@sha256:...`,
    verifies local `RepoDigests` and image ID, and confirms the running container's `.Image` ID after startup.
  - **Compose dependency preflight:** refuses PostgreSQL `< 14`, Redis `< 6`, or an Immich newer than the fork base;
    warns and continues on PostgreSQL 15–17, unknown image tags, or machine-learning major mismatches.
  - **Automatic failure recovery:** if `install` or `downgrade` fails after taking its snapshot, `rufh-setup.sh`
    automatically restores the snapshot (`DROP SCHEMA IF EXISTS rufh CASCADE` for pre-RUFH snapshots +
    `pg_restore --clean --if-exists --no-owner --single-transaction`) and restarts the previously recorded image.
  - **Clean DB downgrade with preserved partial files:** `downgrade`/`uninstall` strips every RUFH DB object via
    `revert-to-immich.sh --yes --keep-files`, verifies zero DB residue, leaves `rufh-partial` files on disk, reports
    their path/count/size, and prints the exact `purge-partials` cleanup command (`purge-partials` protects completed
    `public.asset` and active `rufh.asset_upload` paths).
- **Published server digest file:** each release now attaches `rufh-server-{{TAG}}.digest` alongside the Android APK and
  its plain `.sha256` checksum. Matching standard Immich, no cosign signatures or provenance attestations are added.
- **CI guardrails:** added automated `shellcheck`, `bash -n`, and 41 unit tests for `rufh-setup.sh` in CI.
- **Digestible README & split docs:** trimmed `README.md` to a concise front page and moved full operational and
  background detail into
  [DEPLOYMENT.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/DEPLOYMENT.md) and
  [OVERVIEW.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/OVERVIEW.md).
- **Android app rebuild:** build `3040322` (Immich `v3.4.2` base; upload code unchanged from `rufh-v32`).

## Installing or upgrading

Ask all users to **finish/finalise any in-flight uploads and pause app backups** first. Then, in the folder holding your
`docker-compose.yml` (or `compose.yaml`) and `.env`:

```sh
curl -fsSLO https://raw.githubusercontent.com/AvonWilliams/rufh-for-immich/{{TAG}}/rufh/rufh-setup.sh
curl -fsSLO https://raw.githubusercontent.com/AvonWilliams/rufh-for-immich/{{TAG}}/rufh/revert-to-immich.sh
chmod +x rufh-setup.sh revert-to-immich.sh
./rufh-setup.sh install --tag {{TAG}}
```

If you are already on `rufh-v32` and do not need the new deployment wrapper yet, your existing server image already runs
the same upload code; installing `{{TAG}}` moves your Compose override to the digest-pinned image and gives you the
hardened snapshot, restore, and downgrade workflow. See
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v30-or-rufh-v32-to-rufh-v34)
for full upgrade details and
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v34-to-rufh-v30-or-rufh-v32-server-image-swap)
for same-base image swaps.

## What is in this release

- **Server image:** `{{IMAGE}}:{{TAG}}`, digest `{{DIGEST}}`, built from commit `{{COMMIT}}`.
- **Server digest file:** `rufh-server-{{TAG}}.digest` (used by `rufh-setup.sh install --tag {{TAG}}` for digest-pinned
  deployment).
- **Android app:** `{{APK}}` (build `3040322`, SHA-256 `{{APK_SHA256}}`, also in `{{APK}}.sha256`). Installs beside
  the official Immich app (different package ID, RUFH icon, stock **Immich** launcher label). Disable backup in the
  official app so both do not back up the same photos simultaneously.
- **Deployment scripts:** `rufh/rufh-setup.sh` (install/upgrade, backup, restore, downgrade/uninstall, status,
  `purge-partials`) and `rufh/revert-to-immich.sh` (DB cleanup without the fork image).

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ first public
release ▸ `rufh-v32` ▸ **`{{TAG}}`** ▸ _next: iOS_ ▸ _next: upstream_. See
[OVERVIEW.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/OVERVIEW.md) for the project story.

## How it was tested

Automated release gate on this commit and image digest ([the run]({{RUN_URL}})):

| Check | Result |
| --- | --- |
| Server: formatting, lint, types, unit, database, API generation, and 59 E2E upload tests | Passed |
| Android app: formatting, analyzer, unit tests, doc-comment placement, and signed release APK | Passed |
| Deployment script CI: `shellcheck`, `bash -n`, and 41 `rufh-setup.sh` unit tests | Passed |
| Migration & way-back gate: scenarios A, B, R2, P1, P4, P5, P6, and P7 on the built image | Passed |
| Release docs & separation-figure checks (`rufh-migration-docs.py`, `rufh_release_docs.py`, `rufh-separation-figures.py`) | Passed |

Real-world Docker Compose deployment verification on disposable test stacks (full evidence in
[TESTING.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/TESTING.md#deployment-script-verification-rufh-v34)):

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
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v34-to-standard-immich).
You return to standard Immich v3.4.2 or newer, never older. Completed photos, videos, and albums remain normal Immich
data. Switching the image alone is not uninstalling the fork: the `rufh` schema, `rufh-partial` files, and fork
settings remain until cleaned up.
