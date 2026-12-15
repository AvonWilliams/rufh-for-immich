<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich `{{TAG}}`: the stable release based on Immich v3.4.2, following `rufh-v35`.**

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

## What changed in `{{TAG}}` (since `rufh-v35`)

The `rufh` database schema and the upload protocol are unchanged. The server changes what it logs when an upload starts,
the logo in its emails, and a few small fixes below.

### A name and a logo of its own

- **The app is called RUFH Immich on the phone**, no longer Immich, so it is easier to tell from the official app. The
  app ID is the same: the update installs over the existing app and keeps the login, album choice and upload queue. The
  web app is called RUFH for Immich in the browser tab and RUFH Immich when installed.
- **A new logo:** five curved brush leaves in the colours of Immich's flower, with red RUFH letters. It replaces the
  flower in the app, on the home screen, in notifications, on the loading screens and in the web app. Dark themes get a
  version with lighter letters.
- **The app icon fits round icons:** phones with round icons cut off the letters.
- **The logo in emails is the fork's, inside the email:** mail apps no longer load it from a website (Immich loads its
  own from `immich.app`).

### Privacy and build checks

- **Less in the upload log:** the server logged the file name, dates, device and visibility (such as Locked) of every
  photo when its upload started. It now logs the user's ID, the sizes and the protocol version.
- **Signed build provenance:** the release workflow signs how the server image and the APK were built: the workflow, the
  commit and the run.
  [DEPLOYMENT.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/DEPLOYMENT.md#digest-pinning-and-artifact-verification)
  shows how to check it.
- **Web checks in the release gate:** Immich's web formatting, lint, types and unit tests now run on every release.
- **Image tags move when the release is published:** `:{{TAG}}` and `:release` move only when this release is published
  by hand, to the image the checks ran on. The APK is signed only after every test has passed.
- **The fork's release check has its own switch** under **Administration → Settings → Version check**, on by default.
  `RUFH_RELEASE_CHECK=false` in the server's environment also turns it off. When GitHub does not answer, the check now
  waits a day before asking again, as the docs said, instead of an hour.
- **Fallback uploads are counted only once logged in**, so a request without a login no longer writes to the log.

### Safer setup and cleanup scripts

- **Isolated helper containers:** `rufh-setup.sh` starts a downloaded image briefly to read its version. That container
  now has no network, no writable disk and no privileges. The containers that look at or delete partial files in the
  media folder have no network, no writable disk apart from the media folder, and no privileges, except that the one
  that deletes may remove files it does not own.
- **`install --tag` accepts only RUFH's own image:** it refuses a downloaded digest file that names another repository.
- **The setup script asks before each step:** each command that changes something lists its steps, then says what each
  step does and asks before taking it. `--auto` asks once, for the whole list; `--yes` still never asks, for scripts.
- **`install --tag` checks the digest file:** with the GitHub CLI 2.81 or newer, signed in, it checks the file with
  GitHub and stops if the check fails; without it, the list of steps says that the file is used unverified.
- **`--yes` no longer upgrades the database on its own:** `install` over an older Immich, and `downgrade` to a newer
  standard image, stop unless you add `--allow-upgrade`.
- **`downgrade` recognises the fork under any name**, not only when the image name contains `rufh`.
- **`rufh-purge` gives back reserved storage** of the uploads it leaves alone, and it and `rufh-doctor` end with an error
  code when they fail.
- **`purge-partials` is safe while an upload starts:** it could delete the partial file of an upload that started in the
  moment between its two checks. The upload had to start again; the photo stayed on the phone. Seen in a test only.
- **`revert-to-immich.sh` keeps sidecar files** that a photo uses, as `purge-partials` and `rufh-purge` already did. No
  real case is known.
- **`install.sh` is gone:** Immich's own installer, unchanged in the repository, installed official Immich, not the fork.

**Android app:** build `3040325` (Immich `v3.4.2` base; upload code unchanged).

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
- **Android app:** `{{APK}}` (build `3040325`, SHA-256 `{{APK_SHA256}}`, also in `{{APK}}.sha256`). Installs beside
  the official Immich app (different package ID, RUFH icon, launcher name **RUFH Immich**). Disable backup in the
  official app so both do not back up the same photos simultaneously.
- **Deployment scripts:** `rufh/rufh-setup.sh` (install/upgrade, backup, restore, downgrade/uninstall, status,
  `purge-partials`) and `rufh/revert-to-immich.sh` (DB cleanup without the fork image), both attached to the release.

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ first public
release ▸ `rufh-v32` ▸ `rufh-v34` ▸ `rufh-v35` ▸ **`{{TAG}}`** ▸ _next: iOS_ ▸ _next: upstream_. See
[OVERVIEW.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/OVERVIEW.md) for the project story.

## How it was tested

Automated release gate on this commit and image digest ([the run]({{RUN_URL}})):

| Check | Result |
| --- | --- |
| Server: formatting, lint, types, unit, database, API generation, and 59 E2E upload tests | Passed |
| Web app: formatting, lint, types and unit tests | Passed |
| Android app: formatting, analyzer, unit tests, doc-comment placement, and signed release APK | Passed |
| Deployment script CI: `shellcheck`, `bash -n`, and 109 `rufh-setup.sh` unit tests | Passed |
| Migration & way-back gate: scenarios A, B, R2, P1, P4, P5, P6, P7, and P8 on the built image | Passed |
| Release docs & separation-figure checks (`rufh-migration-docs.py`, `rufh_release_docs.py`, `rufh-separation-figures.py`) | Passed |

Real-world Docker Compose deployment verification of this release's scripts on disposable test stacks, run by hand on
14 December 2026 with a test build of this release's server and web code (details in
[TESTING.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/TESTING.md#deployment-script-verification)):

| Check | Result |
| --- | --- |
| Multi-stage 48-asset pressure suite (Stages A–F: stock baseline, stop-first snapshots, digest-pinned install, multi-chunk RUFH + unfinished uploads, clean downgrade + `purge-partials`, 2-cycle reinstall, failed-install auto-recovery, explicit restores, tamper refusal, PostgreSQL 16 warn-and-continue) | 39/39 Passed |
| Quiesce-abort suite (active external `psql` client during `backup` and `install` aborts cleanly, auto-restarts services, clears `.in-progress`, plus regression of all four service-stopping subcommands) | 10/10 Passed |

The Android app has been in daily use on our own server since November 2026. The current app version has not been tested
on a physical iPhone (iOS remains experimental).

## Known limits

Android only (iOS experimental); at most five concurrent resumable upload requests per server process; provisional
per-user and shared-link caps; unfinished uploads reserve quota and occupy disk space in `rufh-partial` until completed,
cancelled, purged, or expired after 72 hours idle; database snapshots in `rufh-backups/` are unencrypted local dumps
that exclude media files (back up media separately). Restart the RUFH app once after installing the fork on the server.

## Getting help

Ask on the project's Discord server, linked at the top of the
[README](https://github.com/AvonWilliams/rufh-for-immich/blob/main/README.md), or
[open an issue](https://github.com/AvonWilliams/rufh-for-immich/issues).

## Leaving the fork

Ask all users to finish/finalise in-flight uploads and pause app backups, then run `./rufh-setup.sh downgrade` (or
`./rufh-setup.sh uninstall`), followed by `./rufh-setup.sh purge-partials` if you want to remove unowned partial files
left in `rufh-partial`, or follow the manual steps in
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-to-standard-immich).
You return to standard Immich v3.4.2 or newer, never older. Completed photos, videos, and albums remain normal Immich
data. Switching the image alone is not uninstalling the fork: the `rufh` schema, `rufh-partial` files, and fork
settings remain until cleaned up.
