<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich: chunked, resumable uploads for Immich. The first public release, based on Immich v3.4.2.**

This is an unofficial fork, not affiliated with or supported by the Immich project. It adds resumable uploads for large
photos and videos alongside Immich's normal upload, so a long video can get through a proxy such as a Cloudflare tunnel
and an interrupted upload carries on instead of starting again. The resumable server is mertalev's work, from
immich-app/immich#22385; this fork brings it onto an Immich release, repairs and hardens it, and adds an Android app.
Its code is kept in files of its own as far as possible; the README's "Code separation" section gives the figures.

**Back up your database before you install it.** Installing upgrades the database to Immich v3.4.2. Do not install it
over an Immich newer than v3.4.2. Going back to an Immich older than v3.4.2 afterwards is only possible by restoring
that backup.

**Try it on a test installation first.** Before you install it on the server that holds your library, install it on a
spare test installation (for example a copy of your setup with a few test photos), upload from the app, and try the
way back too, so you know the steps work on your system.

## What is in this release

- **Server image:** `{{IMAGE}}:{{TAG}}`, digest `{{DIGEST}}`, built from commit `{{COMMIT}}`.
- **Android app:** `{{APK}}` (SHA-256 `{{APK_SHA256}}`, also in the `.sha256` file next to it). It installs beside the
  official Immich app; turn the official app's backup off so the two do not back up the same photos at the same time.
- **Setup scripts:** `rufh/rufh-setup.sh` installs or removes the fork on a Docker Compose setup, with a database backup
  first; `rufh/revert-to-immich.sh` removes the fork from the database without its image. See the README.

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ **first public
release** ▸ _next: iOS_ ▸ _next: upstream_. The README tells the story of each step.

## How it was tested

Automated release gate, on this commit and this image's digest ([the run]({{RUN_URL}})):

| Check                                                                                | Result |
| ------------------------------------------------------------------------------------ | ------ |
| Server: formatting, lint, types, unit, database, API generation and end-to-end tests | Passed |
| Android app: formatting, analyzer, unit tests and doc-comment placement              | Passed |
| A: standard Immich upgrades to the fork                                              | Passed |
| P1: standard Immich to the fork, back, and to the fork again                         | Passed |
| P4: Immich's documented backup and restore                                           | Passed |
| P5: `rufh-doctor` and `rufh-purge`                                                   | Passed |
| P6: restore from the web UI, of a fork backup and of a standard backup               | Passed |
| P7: `revert-to-immich.sh` back to standard Immich, on both layouts                   | Passed |
| Android app built from this commit and signed with the fork's release key            | Passed |

On our own test server, with the same server code:

| Check                                                                                                                                                                                                                         | Result |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Install and uninstall with `rufh-setup.sh` on Immich's Compose setup                                                                                                                                                          | Passed |
| A stocked library (photos, videos, RAW, live photos, albums, people, search, external library) from standard Immich to the fork, back, and to the fork again, with official-app and RUFH for Immich uploads after each switch | Passed |
| Earlier pre-release layouts (P2, P3, P5), and upgrade from and rollback to our last private build, run privately                                                                                                              | Passed |

The gate compares every core table and every finished file before and after each switch. B and R2 (upgrade from and
rollback to the previous release) start with the next release. The Android app has been in daily use on our own server
since November 2026. The current app version has not been tested on iOS, and no version on a physical iPhone.

## Known limits

Android only; at most five resumable upload requests at a time per server process; provisional limits per user and per
shared link; an unfinished upload holds its disk space and storage quota until it finishes, is cancelled or is cleaned
up after 72 hours without activity; a proxy can still cut a long piece, and the app then resumes with smaller pieces.
The app checks what the server supports when it starts, so restart it once after you install the fork. As in the
official Immich app, uploads that failed because the connection dropped are retried the next time the app starts;
RUFH for Immich then resumes them from where the server stopped. Details are in the README.

## Leaving the fork

Stop backups in RUFH for Immich, then `./rufh-setup.sh uninstall`, or go by hand as the README describes. You return to
standard Immich v3.4.2 or newer, never older. Your photos, videos and albums are normal Immich data and stay where they
are.
