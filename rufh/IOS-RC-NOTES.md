<!-- The notes of the iOS pre-release. The iOS build workflow fills in the values in double braces. -->

**RUFH for Immich (`{{TAG}}`), the iOS app: an experimental pre-release build for testing.**

This guide is for iOS testers trying an experimental pre-release build of RUFH for Immich, an unofficial fork of Immich
that adds resumable uploads alongside Immich's standard upload pathway. It is not affiliated with, endorsed by, or
supported by the Immich project. For project background and the recorded Simulator history, see
[OVERVIEW.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/OVERVIEW.md#ios-development) and
[TESTING.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/TESTING.md#7-ios-development-and-simulator-testing).

Each tagged iOS pre-release on [GitHub Releases](https://github.com/AvonWilliams/rufh-for-immich/releases) populates the
build filenames, SHA-256 checksums, commit hash, and workflow run link below automatically. CI builds both an unsigned
device `.ipa` and an Xcode Simulator archive, but **neither this release nor any earlier version has been tested on a
physical iPhone** (Simulator testing only).

## The two files

- **Device build (unsigned, built by CI, untested on a physical iPhone):** `{{IPA}}` (SHA-256 `{{IPA_SHA256}}`, also in
  the `.sha256` file next to it). The `.ipa` is unsigned. To install it, sign it with your own Apple developer account,
  or sideload it with your own Apple ID using a tool such as AltStore, SideStore or Sideloadly. With a free Apple ID
  the app has to be re-signed every 7 days, and the widget and share extensions may have to be removed before it will
  sign.
- **Simulator build:** `{{SIMULATOR}}` (SHA-256 `{{SIMULATOR_SHA256}}`, also in its `.sha256` file). This is for a Mac
  with Xcode. Unzip it, then install the application it contains with `xcrun simctl install booted <path to the .app>`.
  It is a debug build, because Flutter builds Simulator applications in debug mode only.

Both files were built from commit `{{COMMIT}}` ([the run]({{RUN_URL}})). Verify a downloaded file against its sidecar
checksum on macOS before installing:

```sh
shasum -a 256 -c <downloaded-file>.sha256
```

## What it does

The application installs beside the official Immich application, with its own name and its own data. It needs iOS 15 or
later (its home-screen widget needs iOS 17, and its share extension iOS 16). Against a standard Immich server it falls
back to the standard upload. Resumable uploads need the fork's server.

## Known limits

- It has been tested in the iPhone Simulator only, never on a physical iPhone.
- Uploads in the background still use the standard upload, which cannot resume. Behind a Cloudflare tunnel it also
  cannot send a file larger than Cloudflare's 100 MB request limit, so large videos upload only while the application is
  open.
- Photos whose originals first have to download from iCloud Photos are untested.
- Although CI builds the unsigned device `.ipa`, the project has never run it on real hardware (no iPhone and no Apple
  signing certificate), so early testers are the first to exercise the device build.

## Reporting problems

Report problems in [GitHub Issues](https://github.com/AvonWilliams/rufh-for-immich/issues). Say which of the two files
you installed and what happened.
