<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="rufh/design/rufh-logo-for-immich-dark.svg">
  <img src="rufh/design/rufh-logo-for-immich.svg" width="300" title="RUFH for Immich" alt="RUFH for Immich">
</picture>
</p>

# RUFH for Immich

An Immich fork for self-hosters adding resumable HTTP uploads across unreliable networks and proxy size limits.

[![Status](https://img.shields.io/badge/status-retired-red?style=flat)](https://github.com/AvonWilliams/immich-rufh-app)
[![License](https://img.shields.io/github/license/AvonWilliams/rufh-for-immich?style=flat)](LICENSE)

**Final release:** `rufh-v37` (Immich `v3.4.3`) — **retired & archived** ·
[Immich v4 App](https://github.com/AvonWilliams/immich-rufh-app) ·
[Upgrade Guide](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/UPGRADING-FROM-V37.md) ·
[Rollback Guide](rufh/MIGRATION.md#rollback) ·
[Discord](https://discord.gg/Wk5yu89vD2)

## RETIRED — DO NOT USE THIS FORK. UPGRADE TO IMMICH `v4.0` INSTEAD.

> [!CAUTION]
> **Do not install or use this repository for new setups.** **`rufh-for-immich` is retired at `rufh-v37` (Immich `v3.4.3`) and will receive no further updates.**
>
> Official **Immich `v4.0.0` now includes native server-side resumable uploads (`/api/uploads`)**, so a custom server fork is no longer needed.
>
> **If you are already running this fork (`rufh-v37` or earlier), you are strongly encouraged to roll back to stock Immich `v3.4.3` and upgrade to stock Immich `v4.0+`.**
>
> **Need resumable mobile uploads on Immich `v4.0+`?** Use the mobile-only replacement app
> **[`AvonWilliams/immich-rufh-app`](https://github.com/AvonWilliams/immich-rufh-app)** against your **stock official Immich `v4.0+` server** until the official Immich mobile app adopts `/api/uploads` (Android supported; upgrades in place over the old RUFH Android app because it shares the same package ID and signing key; experimental iOS pre-release).
>
> - **Already on `rufh-v37` (or earlier)? Roll back and upgrade:**
>   1. Follow the **[v37 → v4 upgrade guide](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/UPGRADING-FROM-V37.md)** and [RUFH to standard Immich](rufh/MIGRATION.md#rufh-to-standard-immich).
>   2. **Pin `IMMICH_VERSION=v3.4.3` in `.env`** before running `./rufh-setup.sh downgrade` (without that pin, `downgrade` can mistake a stock Immich `v4.0` image for a RUFH image and stop).
>   3. **Early adopters — check `docker-compose.yml`:** If your main `docker-compose.yml` still points `immich-server` directly at a fork image (from before `docker-compose.override.yml` was used), switch it back to `ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}` first, or `downgrade` will refuse.
>   4. **Do not prune Docker images** until your rollback to stock `v3.4.3` is verified (the retired fork image is no longer pullable from GHCR).
>   5. **Empty `rufh-partial/` folders:** `./rufh-setup.sh purge-partials` deletes partial files but exits early if 0 files remain, leaving empty subdirectories behind — once you confirm 0 files remain, you can remove the empty `rufh-partial/` directory tree.
>   6. Once verified on stock `v3.4.3`, follow Immich's official **[v4 migration guide](https://immich.app/blog/v4-migration)** to upgrade to stock Immich `v4.0+`, then install the v4 app from **[`AvonWilliams/immich-rufh-app`](https://github.com/AvonWilliams/immich-rufh-app/releases)**. **Obtainium users:** switch your tracked repo URL from `AvonWilliams/rufh-for-immich` to `AvonWilliams/immich-rufh-app` (keep prereleases off) after upgrading your server to stock `v4.0+`.
> - **Never run `revert-to-immich.sh` after upgrading to Immich `v4.0`.** On an Immich `v4.0` database it can silently reset one of Immich's own cleanup settings and it does not clean up Immich `v4.0`'s unfinished uploads.
> - **Already on stock Immich `v4.0+`?** Do **not** install anything from this repository (Immich cannot downgrade a database to `v3.4.3`). Install only the mobile app from **[`AvonWilliams/immich-rufh-app`](https://github.com/AvonWilliams/immich-rufh-app)** — no server changes required ([Install guide](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/INSTALL.md) · [v4 vs v37](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/V4-VS-V37.md)).

> [!NOTE]
> Unofficial, independently maintained fork — not affiliated with, endorsed by, or supported by the Immich project. For
> Immich itself, see [immich.app](https://immich.app).

## Rollback & archived docs

- [Rollback guide (`rufh/MIGRATION.md`)](rufh/MIGRATION.md#rollback) and the [`rufh-v37` rollback scripts](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v37).
- [v37 → v4 upgrade guide (`AvonWilliams/immich-rufh-app`)](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/UPGRADING-FROM-V37.md).

For historical reference only: [Archived v37 README](README.archived-v37.md).

## Licence

Immich is licensed under AGPL-3.0. This fork retains the [AGPL-3.0 licence](LICENSE) and Immich's copyright notices. The
original resumable upload server implementation is the work of **mertalev** in
[immich-app/immich#22385](https://github.com/immich-app/immich/pull/22385), reapplied onto Immich `v3.4.2` in the
fork's first commit.
