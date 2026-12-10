<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich `{{TAG}}`: the stable release based on Immich v3.4.2, following `rufh-v31`.**

> **This is a stable release. Back up your database before you install it**, and try it on a test installation first if
> you can. If possible, back up the whole machine Immich runs on too. Going back to `rufh-v30` means switching the
> server image back; this release's app can stay on the v30 server (the upload protocol is unchanged), or the v30 app
> can be installed after uninstalling this one.

**Upgrade, rollback and recovery:** the authoritative procedures, the full compatibility matrix and the failure-recovery
steps are in [MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md). Read it before switching. Compared with `rufh-v30`, this release adds the
`rufh-partial` folder and the app's own database, so use this release's scripts: those of `rufh-v30` do not know
`rufh-partial`.

This is an unofficial fork, not affiliated with or supported by the Immich project. It adds resumable uploads for large
photos and videos alongside Immich's normal upload, so a long video can get through a proxy such as a Cloudflare tunnel
and an interrupted upload carries on instead of starting again. The resumable server is mertalev's work, from
immich-app/immich#22385; this fork brings it onto an Immich release, repairs and hardens it, and adds an Android app.
Its code is kept in files of its own as far as possible; the README's "Code separation" section gives the figures.

**Back up your database before you install it.** Installing upgrades the database to Immich v3.4.2 if it is older. Do
not install it over an Immich newer than v3.4.2. Going back to an Immich older than v3.4.2 afterwards is only possible
by restoring that backup.

## Upgrading from `rufh-v31`

The previous stable release, `rufh-v31`, remains published but is no longer the latest; this release replaces it as the
current stable release. Its server, database and upload protocol are unchanged, so you do not need to change the server
image. Install this release's Android app over the `rufh-v31` app; it keeps your login, album choice and upload queue,
then restart it once.

## What changed in `rufh-v32`

The server, database and upload protocol are unchanged from `rufh-v31`. The Android app, build `3040308`, uses the new
RUFH logos in the top-left header, the account/settings menu, the native splash screens, the notification icons and the
text wordmarks.

## What changed in `rufh-v31` (since `rufh-v30`)

Uploads work as before: same Immich base, same upload settings, same way back. Most changes are under the hood, to
keep the fork's code and data further apart from Immich's; the one you will see is the release notice.

- **Unfinished uploads have a folder of their own.** Their files are kept in `rufh-partial` in Immich's media folder,
  outside the folders Immich checks, so Immich's integrity check no longer reports them as untracked files. A finished
  upload moves to the same place Immich's own upload gives an original. On the first start, the files of uploads that
  were unfinished under `rufh-v30` move there, and each upload carries on from the byte it had reached.
- **The app keeps its upload queue in a database of its own** (`immich_rufh.sqlite`). Immich's own app database is back
  to its standard layout; the first start repairs a database `rufh-v30` changed.
- **The server image is built with Immich's unchanged Dockerfile**, and a small layer on top adds the links to the
  fork's repository. The icons are in Immich's own web and app files.
- **Unfinished uploads are no longer cut back** to a 1 MiB boundary when the server starts. A torn last piece is caught
  by the checksum when the upload completes, and the app recovers.
- **`rufh-purge` and `revert-to-immich.sh` remove the fork's settings** from Immich's configuration, so standard Immich
  no longer logs "Unknown keys found" after the way back.
- **A migration, upgrade, rollback and recovery guide** ([MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md)) is now part of the release. The
  README and these notes link to it, and the release gate fails without it.
- **New RUFH for Immich logos and icons** replace Immich's own web and app icon files under their stock names. The
  fork's separate icon layers and `web-static` copy are gone, so stock Immich code shows the new branding.
- **A database user named `rufh` no longer puts Immich's tables in the fork's schema.** For that user, Immich's search
  path found the fork's schema first, so under `rufh-v30` Immich's geodata import, and any later Immich migration,
  created tables there, where a purge or the way back would drop them. The server now sets that user's search path to
  Immich's schemas before it starts and moves such tables back. `rufh-purge` and `revert-to-immich.sh` refuse, and
  list what they found, when the fork's schema holds anything but the fork's own tables.
- **The version check announces RUFH for Immich releases instead of Immich releases.** The server reads the releases
  of `AvonWilliams/rufh-for-immich` from GitHub, compares the latest with the release it was built from, and tells
  administrators the release name with a link to it, in the web app's sidebar and in RUFH for Immich's server
  information. Immich's release channel setting applies: Stable counts stable releases only, Release candidate counts
  newer test pre-releases too, and drafts never count. The server now contacts GitHub (`api.github.com`) for this, when
  it starts and then once an hour, and Immich's settings page and first-run privacy step say so. Each check is one
  request without a token that sends nothing about the server, its users or their photos; Immich's own Version check
  setting turns it off. Immich releases are no longer announced, and the official Immich app shows no update
  notice for this server.
- **`rufh-setup.sh uninstall` also checks the fork image's Immich version**, so it no longer lets an older standard
  image through when a fork start upgraded the database but failed before recording its version.
- The fork's server code moved out of Immich's files into files of its own; the README's "Code separation" section has
  the new figures.

## Trying it over `rufh-v30`

The exact steps are in [MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v30-to-rufh-v32). For this release, note only:

1. Back up your database.
2. Change the server image to `{{IMAGE}}:{{TAG}}` and start it. If you installed `rufh-v30` with `rufh-setup.sh`, the image
   is in `docker-compose.override.yml`, not in `docker-compose.yml`. You can install it with
   `./rufh-setup.sh install --tag {{TAG}}`, or with `--image {{IMAGE}}:{{TAG}}`.
3. Install the new Android app over the old one. It keeps your login, album choice and upload queue. Restart the app
   once after the server is upgraded. Uploads that were unfinished carry on.

## Going back to `rufh-v30`

The tested image swap and its in-flight-upload behaviour are in
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v32-to-rufh-v30-server-image-swap). The release-specific points are:

1. **Server:** change the image back to `rufh-v30` and start it. An upload left unfinished at that point is finished by
   `rufh-v30` with its original inside `rufh-partial`; the next start of this release or a later release moves it
   into Immich's upload folder.
2. **App:** This release's app can stay with the `rufh-v30` server: the upload protocol is unchanged. To run the `rufh-v30`
   app instead, Android does not install an older version over a newer one; uninstall this app (it removes the login,
   settings and upload queue on the phone; photos already on the server stay), then install the `rufh-v30` app, sign in
   and choose the albums again. Uploads that were unfinished start again from the beginning.
3. **Clean up with this release's scripts.** `rufh-purge` and `revert-to-immich.sh` never delete a file a photo uses.
   Those of `rufh-v30` leave the files in `rufh-partial` behind.

**Try it on a test installation first.** Before you install it on the server that holds your library, install it on a
spare test installation (for example a copy of your setup with a few test photos), upload from the app, and try the
way back too, so you know the steps work on your system.

## What is in this release

- **Server image:** `{{IMAGE}}:{{TAG}}`, digest `{{DIGEST}}`, built from commit `{{COMMIT}}`.
- **Android app:** `{{APK}}` (SHA-256 `{{APK_SHA256}}`, also in the `.sha256` file next to it). It installs beside the
  official Immich app: its package id is different and its icon is the RUFH for Immich logo. Its launcher name is
  Immich, the same as the official app. Turn the official app's backup off so the two do not back up the same photos at
  the same time.
- **Setup scripts:** `rufh/rufh-setup.sh` installs or removes the fork on a Docker Compose setup, with a database backup
  first; `rufh/revert-to-immich.sh` removes the fork from the database without its image. See the README. Install it with `./rufh-setup.sh install --tag {{TAG}}`.

## Where this release stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ hardening ▸ Android app ▸ way back ▸ release gates ▸ first public
release ▸ **rufh-v32** ▸ _next: iOS_ ▸ _next: upstream_. The README tells the story of each step. This release carries
the code separation, the new in-app RUFH branding and the migration guide that follow the first public release.

## How it was tested

Automated release gate, on this commit and this image's digest ([the run]({{RUN_URL}})):

| Check                                                                                | Result |
| ------------------------------------------------------------------------------------ | ------ |
| Server: formatting, lint, types, unit, database, API generation and end-to-end tests | Passed |
| Android app: formatting, analyzer, unit tests and doc-comment placement              | Passed |
| A: standard Immich upgrades to the fork                                              | Passed |
| B: `rufh-v30` upgrades to this release                                               | Passed |
| R2: `rufh-v30` to this release and back, by switching the image                      | Passed |
| P1: standard Immich to the fork, back, and to the fork again                         | Passed |
| P4: Immich's documented backup and restore                                           | Passed |
| P5: `rufh-doctor` and `rufh-purge`, including the fork's settings                    | Passed |
| P6: restore from the web UI, of a fork backup and of a standard backup               | Passed |
| P7: `revert-to-immich.sh` back to standard Immich, on the current layout             | Passed |
| Android app built from this commit and signed with the fork's release key            | Passed |

On our own test server, with the tested release image and app:

| Check                                                                                                                                                                      | Result |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Upgrade from and rollback to our last private build with uploads in flight, run privately                                                                                  | Passed |
| `rufh-v30` with uploads in flight to this release, back to `rufh-v30` mid-upload, forward again, then `revert-to-immich.sh`: every photo's checksum matched at every step  | Passed |
| The app updated in place over the previous builds (from `rufh-v30`, and from the build before this one) with uploads in flight; the official 3.4.2 app against this server | Passed |

On our own test server, also with the tested release image:

| Check                                                                                                                                                                                                                                                                                                                                                                                                                 | Result |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `rufh-setup.sh` install and uninstall on Immich's own Compose setup, with an upload left unfinished; it refuses without a release tag, and its uninstall refuses a standard image older than the database                                                                                                                                                                                                             | Passed |
| A stocked library with machine learning (photos, videos, RAW, live photos, albums, people, search, external library): standard Immich to this release, back and to it again with `rufh-setup.sh`, and `rufh-v30` to this release by changing the image and back, with uploads left unfinished at every switch and new uploads from the official app and RUFH for Immich after each; no finished photo or row was lost | Passed |
| A database user named `rufh`: a fresh install, an upgrade from `rufh-v30` and a switch to the standard image keep Immich's tables in Immich's schema                                                                                                                                                                                                                                                                  | Passed |

The manual rows above were recorded on `rufh-v31` and the previous v32 test; they were not rerun on this final image.
The only change since that test is the app-header image/branding (the inline SVG colours), the documentation and the
release-artifact guardrails; the diff shows no server, migration, setup-script, database or relevant configuration
change. The decision not to rerun is based on that restricted change scope. The automated gate above ran on this
release's image. The `rufh-v32` app, build `3040308`, rebuilds the same upload code as the tested `3040304` app with the
new in-app logos; the server code is unchanged.

The gate compares every core table and every finished file before and after each switch. The Android app has been in
daily use on our own server since November 2026. The current app version has not been tested on iOS, and no version on a
physical iPhone.

## Known limits

Android only; at most five resumable upload requests at a time per server process; provisional limits per user and per
shared link; an unfinished upload holds its disk space and storage quota until it finishes, is cancelled or is cleaned
up after 72 hours without activity, and its file is in `rufh-partial` until then; a proxy can still cut a long piece,
and the app then resumes with smaller pieces. The app checks what the server supports when it starts, so restart it once
after you install the fork. As in the official Immich app, uploads that failed because the connection dropped are
retried the next time the app starts; RUFH for Immich then resumes them from where the server stopped. Details are in
the README.

## Leaving the fork

Stop backups in RUFH for Immich, then `./rufh-setup.sh uninstall`, or go by hand as
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-v32-to-standard-immich) describes. You return to standard Immich v3.4.2 or newer,
never older. Your photos, videos and albums are normal Immich data and stay where they are. Switching the image alone is
not uninstalling the fork: the `rufh` schema, the `rufh-partial` files and the fork's settings remain until the clean-up
runs.
