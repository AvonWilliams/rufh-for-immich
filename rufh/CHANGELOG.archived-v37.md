# Changelog

This changelog tracks every public release of RUFH for Immich, listing what changed on the server, mobile apps,
deployment scripts, and release gates. Each stable release is tagged `rufh-v<N>` and names the exact upstream Immich
release tag it is rebased onto (currently Immich `v3.4.3`) alongside its Android app build number.

Before upgrading or switching releases, review [MIGRATION.md](MIGRATION.md) for compatibility rules and rollback paths,
and [DEPLOYMENT.md](DEPLOYMENT.md) for `rufh-setup.sh` commands, stop-first snapshots, and digest pinning.

### At a glance

| Release | Immich base | Android build | Summary |
| --- | --- | --- | --- |
| [`rufh-v37`](#rufh-v37-on-immich-v343) | `v3.4.3` | `3040399` | Rebased onto Immich v3.4.3, which fixes a critical remote-code-execution flaw in exiftool |
| [`rufh-v36`](#rufh-v36-on-immich-v342) | `v3.4.2` | `3040325` | The name RUFH Immich and a new logo, signed build provenance, image tags that move only when a release is published, setup scripts that ask before each step, less in the upload log, the email logo inside the email |
| [`rufh-v35`](#rufh-v35-on-immich-v342) | `v3.4.2` | `3040323` | Attested and safer setup scripts, Immich release notices with a RUFH warning, snapshot retention, recovery fixes |
| [`rufh-v34`](#rufh-v34-on-immich-v342) | `v3.4.2` | `3040322` | Hardened `rufh-setup.sh` (stop-first snapshots, digest pinning, auto-recovery, `purge-partials`), CI guardrails, split docs |
| [`rufh-v32`](#rufh-v32-on-immich-v342) | `v3.4.2` | `3040308` | In-app RUFH logos, splash screens, notification icons, and wordmarks (server unchanged) |
| [`rufh-v31`](#rufh-v31-on-immich-v342) | `v3.4.2` | `3040306` | `rufh-partial` staging, separate `immich_rufh.sqlite`, RUFH release notices, `rufh-purge` settings cleanup, migration guide |
| [`rufh-v30` (first release)](#first-release-rufh-v30-on-immich-v342) | `v3.4.2` | `3040299` | Initial public RUFH server, Android resumable upload app, `rufh` DB schema, way-back tools, and release gates |

## `rufh-v37`, on Immich v3.4.3

Follows `rufh-v36`. A security release: the fork now carries Immich v3.4.3, which fixes a critical flaw that let an
uploaded file run commands on the server through exiftool. The fork's own code, the `rufh` database schema and the
upload protocol are unchanged. Android app build `3040399`, the same version number as Immich's own v3.4.3 app.

- **Exiftool ignores JSON tags** when it reads an uploaded file's metadata (Immich v3.4.3). Resumable uploads go
  through the same metadata step as standard ones, so they are covered.
- **Prometheus metrics answer again** when `IMMICH_HOST` is unset (Immich v3.4.3; the bug was Immich's, in v3.4.2).
- **Only Immich v3.4.3 is a supported starting point.** From `rufh-v31`–`rufh-v36` the upgrade is still an image swap.
  The way back to an earlier release is the snapshot `install` takes; see
  [MIGRATION.md](MIGRATION.md#back-to-an-earlier-rufh-release).

## `rufh-v36`, on Immich v3.4.2

Follows `rufh-v35`. The web and phone apps change only their name and icon. The `rufh` database schema and the upload
protocol are unchanged. The server changes what it logs when an upload starts, the logo in its emails, and the small
fixes below.
Android app build `3040325`.

- **Signed build provenance:** the release workflow signs how the server image and the APK were built: the workflow, the
  commit and the run. [DEPLOYMENT.md](DEPLOYMENT.md#digest-pinning-and-artifact-verification) shows how to check it.
- **Isolated helper containers:** `rufh-setup.sh` starts a downloaded image briefly to read its version. That container
  now has no network, no writable disk and no privileges. The containers that look at or delete partial files in the
  media folder have no network, no writable disk apart from the media folder, and no privileges, except that the one
  that deletes may remove files it does not own.
- **`revert-to-immich.sh` keeps sidecar files** that a photo uses, as `purge-partials` and `rufh-purge` already did. No
  real case is known; it needs an unfinished upload's record that names the sidecar.
- **`purge-partials` is safe while an upload starts:** it could delete the partial file of an upload that started in the
  moment between its two checks. The upload had to start again; the photo stayed on the phone. Seen in a test only.
- **`install --tag` accepts only RUFH's own image:** it refuses a downloaded digest file that names another repository.
- **Less in the upload log:** the server logged the file name, dates, device and visibility (such as Locked) of every
  photo when its upload started. It now logs the user's ID, the sizes and the protocol version.
- **The setup script asks before each step:** each `rufh-setup.sh` command that changes something lists its steps, then
  says what each step does and asks before taking it. The step that stops services names every service it stops, not
  only Immich's. `--auto` asks once, for the whole list; `--yes` still never asks, for scripts. Answering no before
  anything has changed starts the stopped services again.
- **`downgrade` recognises the fork under any name:** it refused a "standard" image only when its name contained `rufh`.
  It now also checks the image itself, so a renamed fork image is no longer started and reported as standard Immich.
- **`install.sh` is gone:** Immich's own installer, unchanged at the top of the repository, installed official Immich,
  not the fork.
- **A new icon:** five curved brush leaves in the colours of Immich's flower, with the same red letters. It replaces the
  flower in the app, on the home screen, in notifications, on the loading screens and in the web app's pages, which still
  showed Immich's own. Dark themes get a version with lighter letters, and iPhones a dark and a tinted icon. The icon
  that turns on the login page, or while the app loads something, has no letters. The logo files in `design/` are the
  new ones too.
- **The logo in emails is the fork's, inside the email:** the server's emails showed Immich's, loaded from `immich.app`.
  They now carry the fork's as an attachment that the email shows, so mail apps load no image from any website for it.
  The template preview in the admin settings still shows it.
- **The app icon fits round icons:** phones with round icons cut off the letters, and so did the round picture in the
  app's account window when nobody is logged in.
- **The app is called RUFH Immich on the phone**, no longer Immich, so it is easier to tell from the official app: under
  the icon, in the share menu, in the widget list and in the recent apps list. The app ID is the same, so the update
  installs over the existing app. The web app is called RUFH for Immich in the browser tab and RUFH Immich when installed.
- **Web checks in the release gate:** Immich's web formatting, lint, types and unit tests now run on every release.
- **Image tags move when the release is published:** the release workflow pushed `:rufh-vN` and moved `:release` as soon
  as its checks passed, while the release was still a draft. It now does that only when the release is published by
  hand, after checking that the image it names is the one the checks ran on, built from the tagged commit. A test build
  that fails or is cancelled deletes its `candidate-<run>` image, and the APK is signed only after every test has passed.
- **`install --tag` checks the digest file:** with the GitHub CLI 2.81 or newer, signed in, it checks the downloaded file
  with GitHub and stops if the check fails. Without it, the list of steps says that the file is used unverified.
- **`--yes` no longer upgrades the database on its own:** `install` over an older Immich, and `downgrade` to a newer
  standard image, stop unless `--allow-upgrade` is given. Without `--yes`, the script asks about the upgrade separately,
  even with `--auto`.
- **A message you can follow** when `COMPOSE_FILE` leaves out the override file on a first install.
- **The fork's release check has its own switch:** under **Administration → Settings → Version check**, on by default,
  next to Immich's. `RUFH_RELEASE_CHECK=false` in the server's environment also turns it off. Immich's own version check
  is unchanged.
- **A failed release check waits a day:** when GitHub did not answer, the fork asked again every hour, while the docs said
  once a day. It now waits a day, as after a check that worked, and keeps a newer release it found before.
- **`rufh-purge` gives back reserved storage** of the uploads it leaves alone (a file outside the fork's folders, or one
  a photo uses), and it and `rufh-doctor` end with an error code when they fail.
- **Fallback uploads are counted only once logged in:** a standard upload marked as a fallback was logged and counted
  before Immich checked the login, so anyone could add lines to the log.
- **No `104` response to HTTP/1.0:** the server sends the upload's early response only to HTTP/1.1 and newer.
- **Bounded memory, one metric fewer:** the server keeps the uploads whose checksum failed for at most 10,000 uploads. The
  `immich.uploads.partial_bytes` metric is gone: each worker process counted its own part, so it drifted. `SELECT
  sum(size) FROM rufh.asset_upload` gives the reserved bytes.
- **The docs say what the fork writes into Immich's tables:** their structure is unchanged, but the fork writes storage
  reservations to `user` and its settings to `system_metadata`. A database user named `rufh` keeps its search path after
  a removal; [MIGRATION.md](MIGRATION.md#data-preservation-and-loss) shows how to reset it.

## `rufh-v35`, on Immich v3.4.2

Follows `rufh-v34`. The upload code, `rufh` database schema and upload protocol are unchanged. Android app build
`3040323`.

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

## `rufh-v34`, on Immich v3.4.2

Follows `rufh-v32`. **There are no changes to the server, web UI, or mobile app code**
(the database schema and upload protocol are unchanged from `rufh-v32` and `rufh-v31`, and only the Android build number
in `mobile/pubspec.yaml` bumps to `3040322`). All changes in this release are in the Docker Compose deployment tooling
(`rufh/rufh-setup.sh`), release/CI workflows, and documentation:

- **Deployment hardening (`rufh/rufh-setup.sh`):** adds `install`, `downgrade`/`uninstall`, `backup`, `restore`,
  `status`, and `purge-partials` subcommands; stop-first `0700`/`0600` atomic `pg_dump -Fc` snapshots with
  `pg_stat_activity` quiesce checks (auto-restarting services on abort), symlink refusal, `.sha256` sidecars, and
  `snapshot.meta`; digest-pinned installs via `rufh-server-<TAG>.digest` with local `RepoDigests` and container image
  ID verification; light Compose dependency preflight (PostgreSQL, Redis/Valkey, machine learning); automatic snapshot
  restore on failed `install` or `downgrade`; clean DB downgrade leaving `rufh-partial` files in place with safe
  `purge-partials` cleanup.
- **Release artifacts and CI guardrails:** publishes `rufh-server-<TAG>.digest` alongside the Android APK (build
  `3040322`) and its `.sha256`, and runs `shellcheck`, `bash -n`, and 41 unit tests for `rufh-setup.sh` in CI.
- **Documentation split:** trims `README.md` to a concise front page and moves full operational and background guides
  into `rufh/DEPLOYMENT.md` and `rufh/OVERVIEW.md`.

## `rufh-v32`, on Immich v3.4.2

Previously the stable release; it replaced `rufh-v31`. The server, database and upload protocol are unchanged from
`rufh-v31`. The Android app, build `3040308`, adds the RUFH logos in the top-left header, the account/settings menu, the
native splash screens, the notification icons and the text wordmarks.

## `rufh-v31`, on Immich v3.4.2

The first stable release after `rufh-v30`. Its tag and release page were removed when `rufh-v32` replaced it; the server
image is still published. It carries the release-candidate line's separation work (unfinished uploads
in `rufh-partial`, the app's own `immich_rufh.sqlite`, the RUFH release notices), the `rufh-purge` settings cleanup, the
migration, upgrade, rollback and recovery guide, and the new RUFH logos in Immich's own web and app icon files. There is
no Immich database migration and no upload-protocol change; the Immich base is the same as `rufh-v30`.

## First release (`rufh-v30`), on Immich v3.4.2

The initial public release introduced mertalev's resumable upload server rebased onto Immich `v3.4.2`, isolated
unfinished uploads in the `rufh` schema, added error recovery and hardening, shipped the Android RUFH app (build
`3040299`), and put automated way-back and release-gate checks in place. Each stage below maps to the progress line in
[OVERVIEW.md](OVERVIEW.md#where-this-release-stands) and names the commit in this repository's history that carries it.
Up to date, kept apart, error correction, hardening and the server half of the way back arrived together in one server
commit.

<details>
<summary>Commit-by-commit stage breakdown (MVP through first public release)</summary>

### MVP: `feat: chunked uploads` (mertalev)

- mertalev's resumable upload server, from immich-app/immich#22385, re-applied onto Immich v3.4.2 with conflicts
  resolved and kept as mertalev's commit.

### Up to date: `server: bring it up to date, keep unfinished uploads apart, correct and harden it`

- the checks passing again on Immich v3.4.2, with the generated API files and the changes later Immich releases needed.

### Kept apart: the server commit

- an unfinished upload no longer counts as a finished photo for standard apps, the web and the CLI: it stays in a table
  of its own until it is complete.

### Error correction: the server commit

- an interrupted chunk keeps the bytes that arrived;
- duplicates, live photos and shared links work;
- storage quota is reserved and released;
- per-upload locks that cannot exhaust the database, with bounded waits.

### Hardening: the server commit

- checksum mismatches can be recovered;
- caps on unfinished uploads per user and per shared link;
- after a crash, startup rolls each unfinished upload back to its last confirmed point;
- upload metrics.

### Android app: `mobile: back up through resumable uploads`

- chunked, resumable backup with automatic fallback to the normal upload;
- chunks that shrink after a cut and grow back carefully;
- recovery after the app is killed;
- logs that say what happened.

### Way back: the server commit and `way back: prove and script the return to standard Immich`

- the fork's data is in its own database schema, so standard Immich starts on a fork database by switching the image
  (server commit);
- `immich-admin rufh-doctor` and `immich-admin rufh-purge` (server commit);
- upgrade, rollback and way-back checks that run on a built image;
- `rufh/rufh-setup.sh` to install and uninstall the fork on a Docker Compose setup, with a database backup first;
- `rufh/revert-to-immich.sh` to remove the fork from the database without its image.

### Release gates: `ci: publish an image only after every check has passed on it`

- an image is published only after the server and app tests have passed on its commit and the upgrade and way-back
  checks on the image itself;
- a check that fails if the fork ever adds to Immich's own migrations;
- the Android APK built from the same commit, signed with the fork's release key and its certificate checked, and a
  draft release prepared with the image, the APK, its checksum and the release notes;
- the doc-comment check also on release tags, against the Immich release the fork is based on.

### First public release: `docs: README, changelog, roadmap, testing and issue forms`

- the README, this changelog, the roadmap, the test descriptions, the upstream notes, the code separation report and
  the issue forms.

</details>
