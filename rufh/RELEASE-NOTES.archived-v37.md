<!-- The notes of the next release. The release workflow fills in the values in double braces. -->

**RUFH for Immich `{{TAG}}`: a security release based on Immich v3.4.3, following `rufh-v36`. Please update soon.**

> Immich v3.4.3 fixes a critical flaw that let an uploaded file run commands on the server through exiftool. Every
> earlier RUFH release (`rufh-v36` and older, all on Immich v3.4.2) has it. Back up your database before you install;
> `rufh-setup.sh install` takes a snapshot first.

This is an unofficial fork, not affiliated with, endorsed by, or supported by the Immich project. It adds resumable
uploads (RUFH, mertalev's work from `immich-app/immich#22385`) beside Immich's standard upload. Upgrade, rollback and
recovery: [MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md).

## What changed since `rufh-v36`

- **Immich v3.4.3:** exiftool now ignores JSON tags when it reads an uploaded file's metadata. Resumable uploads go
  through the same step, so they are covered too. Prometheus metrics answer again when `IMMICH_HOST` is unset.
- **No other change.** The fork's code, the `rufh` database schema and the upload protocol are the same as `rufh-v36`.
- **Android app:** build `3040399`, the same version number as Immich's v3.4.3 app; only the version number changed.
  Update it when convenient; the security fix is on the server.
- **Supported starting point:** standard Immich v3.4.3, or any RUFH release. Upgrade an older standard Immich to
  v3.4.3 first, and never install over a newer one.

## Installing or upgrading

Ask users to finish any in-flight uploads and pause app backups. Then, in the folder with your `docker-compose.yml`
and `.env`:

```sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/{{TAG}}/rufh-setup.sh
curl -fsSLO https://github.com/AvonWilliams/rufh-for-immich/releases/download/{{TAG}}/revert-to-immich.sh
chmod +x rufh-setup.sh revert-to-immich.sh
./rufh-setup.sh install --tag {{TAG}}
```

From an earlier RUFH release this is a server image swap. Going back to `rufh-v36` reopens the exiftool flaw, so do it
only to recover, by restoring the snapshot `install` took:
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#back-to-an-earlier-rufh-release).

## What is in this release

- **Server image:** `{{IMAGE}}:{{TAG}}`, digest `{{DIGEST}}`, built from commit `{{COMMIT}}`; digest file
  `rufh-server-{{TAG}}.digest`.
- **Android app:** `{{APK}}` (build `3040399`, SHA-256 `{{APK_SHA256}}`, also in `{{APK}}.sha256`).
- **Scripts:** `rufh-setup.sh` and `revert-to-immich.sh`, unchanged since `rufh-v36`.

## How it was tested

The release gate ran on this commit and image digest ([the run]({{RUN_URL}})): server, web and Android checks, the
deployment-script tests, and the migration and way-back scenarios against standard Immich v3.4.3 and `rufh-v36`.
Details of each check: [TESTING.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/TESTING.md).

## Leaving the fork

Run `./rufh-setup.sh downgrade`, then `./rufh-setup.sh purge-partials` if you want the unfinished upload files gone.
You return to standard Immich v3.4.3 or newer. Details:
[MIGRATION.md](https://github.com/AvonWilliams/rufh-for-immich/blob/{{TAG}}/rufh/MIGRATION.md#rufh-to-standard-immich).

Help: the Discord server linked in the
[README](https://github.com/AvonWilliams/rufh-for-immich/blob/main/README.md), or
[an issue](https://github.com/AvonWilliams/rufh-for-immich/issues).
