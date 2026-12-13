# Changelog

## `rufh-v34`, on Immich v3.4.2

The current stable release; it follows `rufh-v32`. The server upload code, database schema, and upload protocol are
unchanged from `rufh-v32` (and `rufh-v31`). This release hardens Docker Compose deployment and simplifies the project's
documentation:

- **Deployment hardening (`rufh/rufh-setup.sh`):** adds `install`, `downgrade`/`uninstall`, `backup`, `restore`,
  `status`, and `purge-partials` subcommands; stop-first `0700`/`0600` atomic `pg_dump -Fc` snapshots with
  `pg_stat_activity` quiesce checks (auto-restarting services on abort), symlink refusal, `.sha256` sidecars, and
  `snapshot.meta`; digest-pinned installs via `rufh-server-<TAG>.digest` with local `RepoDigests` and container image
  ID verification; light Compose dependency preflight (PostgreSQL, Redis/Valkey, machine learning); automatic snapshot
  restore on failed `install` or `downgrade`; clean DB downgrade leaving `rufh-partial` files in place with safe
  `purge-partials` cleanup.
- **Release artifacts and CI guardrails:** publishes `rufh-server-<TAG>.digest` alongside the Android APK (build
  `3040322`) and its `.sha256`, and runs `shellcheck`, `bash -n`, and 40 unit tests for `rufh-setup.sh` in CI.
- **Documentation split:** trims `README.md` to a concise front page and moves full operational and background guides
  into `rufh/DEPLOYMENT.md` and `rufh/OVERVIEW.md`.

## `rufh-v32`, on Immich v3.4.2

Previously the stable release; it replaced `rufh-v31`. The server, database and upload protocol are unchanged from
`rufh-v31`. The Android app, build `3040308`, adds the RUFH logos in the top-left header, the account/settings menu, the
native splash screens, the notification icons and the text wordmarks.

## `rufh-v31`, on Immich v3.4.2

The first stable release after `rufh-v30`. It carries the release-candidate line's separation work (unfinished uploads
in `rufh-partial`, the app's own `immich_rufh.sqlite`, the RUFH release notices), the `rufh-purge` settings cleanup, the
migration, upgrade, rollback and recovery guide, and the new RUFH logos in Immich's own web and app icon files. There is
no Immich database migration and no upload-protocol change; the Immich base is the same as `rufh-v30`.

## First release, on Immich v3.4.2

Each change is listed under the stage that introduced it. The stages are the steps of the README's progress line, and
each names the commit in this repository's history that carries it. Up to date, kept apart, error correction, hardening
and the server half of the way back arrived together in one server commit.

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
