# Changelog

## First release, on Immich v3.4.2

- **The base:** mertalev's resumable upload server, from immich-app/immich#22385, re-applied onto Immich v3.4.2 and kept
  as mertalev's commit.
- **Server repairs:**
  - an unfinished upload no longer counts as a finished photo for standard apps;
  - an interrupted chunk keeps the bytes that arrived;
  - checksum mismatches can be recovered;
  - duplicates, live photos and shared links work;
  - storage quota is reserved and released.
- **Server hardening:**
  - per-upload locks that cannot exhaust the database;
  - bounded waits;
  - caps on unfinished uploads per user and per shared link;
  - safe startup after a crash;
  - upload metrics.
- **Android app:**
  - chunked, resumable backup with automatic fallback to the normal upload;
  - chunks that shrink after a cut and grow back carefully;
  - recovery after the app is killed;
  - logs that say what happened.
- **Leaving the fork:**
  - the fork's data is in its own database schema, so standard Immich starts on a fork database by switching the image;
  - `immich-admin rufh-doctor` and `immich-admin rufh-purge`.
