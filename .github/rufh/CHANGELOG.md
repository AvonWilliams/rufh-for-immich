# Changelog

> **Draft** for the owner to rewrite in the first person. It tells the journey in order; each release adds a section
> at the top.

## Unreleased: first public pre-release (on Immich v3.4.2)

- **The base:** mertalev's resumable-upload server, from his pull request immich-app/immich#22385, rebased onto Immich
  v3.4.2 and kept as his commit.
- **Repairs to the server:**
  - an unfinished upload no longer counts as a finished photo for standard apps;
  - interrupted pieces keep their bytes;
  - checksum mismatches can be recovered;
  - duplicate and live-photo handling;
  - shared-link uploads;
  - storage quota reservations and their cleanup.
- **Hardening:**
  - per-upload locks that cannot exhaust the database;
  - bounded waits;
  - caps on unfinished uploads per user and per link;
  - safe startup after a crash;
  - upload metrics.
- **The Android app:**
  - resumable backup with automatic fallback to the normal upload;
  - piece sizes that shrink after a cut and grow back carefully;
  - recovery after the app is killed;
  - logs that say what happened.
- **Leaving the fork:**
  - the fork keeps its data in its own database schema, so standard Immich starts on a fork database by switching
    the image;
  - `immich-admin rufh-doctor` and `rufh-purge`.
- **Tested before release:**
  - standard Immich to the fork and back;
  - an older fork build to this one;
  - a crash in the middle of a migration;
  - Immich's own backup and restore;
  - [OWNER: confirm once done] a week of real use on a family server.

[OWNER: add the story of how each part was found, in your own words: the Cloudflare limit, the chunked fork, the move
to mertalev's protocol, the week of production logs.]
