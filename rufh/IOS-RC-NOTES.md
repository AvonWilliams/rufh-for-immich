<!-- The notes of the iOS pre-release. The iOS build workflow fills in the values in double braces. -->

**RUFH for Immich, the iOS app: an early pre-release build.**

This is an early build of the iOS application. RUFH for Immich is an unofficial fork of Immich that adds resumable
uploads. It is not affiliated with or supported by the Immich project, and this build is meant for testing.

## The two files

- **Device build:** `{{IPA}}` (SHA-256 `{{IPA_SHA256}}`, also in the `.sha256` file next to it). The `.ipa` is unsigned.
  To install it, sign it with your own Apple developer account, or sideload it with your own Apple ID using a tool such
  as AltStore, SideStore or Sideloadly. With a free Apple ID the app has to be re-signed every 7 days, and the widget
  and share extensions may have to be removed before it will sign.
- **Simulator build:** `{{SIMULATOR}}` (SHA-256 `{{SIMULATOR_SHA256}}`, also in its `.sha256` file). This is for a Mac
  with Xcode. Unzip it, then install the application it contains with `xcrun simctl install booted <path to the .app>`.
  It is a debug build, because Flutter builds Simulator applications in debug mode only.

Both files were built from commit `{{COMMIT}}` ([the run]({{RUN_URL}})).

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
- The project has not run the device build (it has no iPhone and no signing certificate), so the first testers are
  testing it.

## Reporting problems

Report problems in this repository's GitHub issues. Say which of the two files you installed and what happened.
