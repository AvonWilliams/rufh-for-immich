<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="rufh/design/rufh-logo-for-immich-dark.svg">
  <img src="rufh/design/rufh-logo-for-immich.svg" width="300" title="RUFH for Immich" alt="RUFH for Immich">
</picture>
</p>

# RUFH for Immich

An independently maintained Immich fork adding chunked, RUFH resumable uploads for large photos and videos and for poor
connections.

[Server Releases](https://github.com/AvonWilliams/rufh-for-immich/releases) ·
[Source Code](https://github.com/AvonWilliams/rufh-for-immich) ·
[Report an Issue](https://github.com/AvonWilliams/rufh-for-immich/issues)

RUFH stands for Resumable Uploads for HTTP, the IETF draft protocol implemented by this project.

This project extends Immich with an additional upload capability. Large files are transferred in smaller parts, and
interrupted uploads can resume from the last confirmed server offset instead of starting again. The implementation adds
a separate resumable upload pathway while preserving Immich's existing upload functionality. Existing Immich
applications continue to work normally, without needing to know that RUFH exists.

> [!NOTE]
> This is an unofficial, independently maintained fork. It is not affiliated with, endorsed by or supported by the
> Immich project. For Immich itself, see [immich.app](https://immich.app).

## Where this stands

MVP ▸ up to date ▸ kept apart ▸ error correction ▸ **hardening** ▸ _Android app_ ▸ _way back_ ▸ _release gates_ ▸ _first public release_ ▸ _next: iOS_ ▸ _next: upstream_

This commit is one step in the project's development history, not a release. To install, use a tagged
release from the releases page.

## How we got here

Big videos did not upload reliably. One dropped connection and the whole file started again from zero. Behind a
Cloudflare tunnel it was worse: anything over 100 MB in one request was refused, so a long video could never arrive at
all. Rather than build something of our own, or rely on complicated private VPN setups, we took the resumable upload
work already proposed to Immich, brought it up to date, tested it hard and fixed what we found, one small, testable step
at a time.

1. **MVP (September 2026).** mertalev's resumable upload server, proposed to Immich in
   [immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385). Good work that had sat unmerged.
2. **Up to date (October 2026).** The proposal no longer merged cleanly and its checks failed, so before anything else
   we moved it onto current Immich, resolved the conflicts and got the checks passing again. We keep doing this. Since
   November 2026 we rebase only onto Immich releases, never unreleased code; this build is on Immich v3.4.2.
3. **Kept apart (October 2026).** Everything had to keep working for the standard apps, the website and the command line
   tool, which know nothing about resumable uploads. Testing showed it did not: a half-finished upload looked like a
   finished photo to them, and the command line tool could even delete the local copy of a file the server only had half
   of. Unfinished uploads now live in a table of their own and become normal photos only when they are complete. We
   considered filtering them out of every query instead, but a separate table was the only way that nothing else in
   Immich needs to know unfinished uploads exist.
4. **Error correction (October 2026).** First a plain upload working from start to finish on a real server: start it,
   cut it off, resume it, finish it and check the file is identical byte for byte. Then the tunnel, measured rather than
   guessed: a 150 MB request was refused, a 1 GB file in 20 MB parts arrived intact, and a request running for about two
   minutes was cut. Then the repairs testing found: locks, writing to disk, sizes, duplicates, Live Photos, shared
   links, storage quota and server clocks.
5. **Hardening (November 2026).** What happens when the power goes out mid-upload, when two requests collide, when
   someone else tries to touch your upload, or when a file is not the size it claimed to be. Recovery from checksum
   mismatches, limits on unfinished uploads per user and per shared link, and upload metrics. Each is its own small fix
   with its own test.
