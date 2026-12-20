# RUFH for Immich — Retired (Rollback Guide)

> [!CAUTION]
> **`rufh-for-immich` (`rufh-v37` on Immich `v3.4.3`) is retired and archived.** Official Immich `v4.0.0` includes
> native server-side resumable uploads (`/api/uploads`), so a custom server fork is no longer needed. Do not install
> anything from this repository.
>
> Use the mobile-only replacement app **[`AvonWilliams/immich-rufh-app`](https://github.com/AvonWilliams/immich-rufh-app)**
> with stock Immich `v4.0+`, following the
> **[v37 → v4 upgrade guide](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/UPGRADING-FROM-V37.md)**.

## Rollback

This page covers leaving `rufh-v37` (or earlier) for stock Immich `v3.4.3` before upgrading to `v4.0+`.

### RUFH to standard Immich

1. **Back up your database and media first.** Stop non-DB services before dumping the database; media is not in a database dump.
2. Download `rufh-setup.sh` and `revert-to-immich.sh` from the [`rufh-v37` release](https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v37) if they are not already in your Compose directory.
3. **Pin `IMMICH_VERSION=v3.4.3` in `.env`** before running `./rufh-setup.sh downgrade` (otherwise `downgrade` can mistake stock `v4.0` for a fork image and stop).
4. **Early adopters:** ensure `immich-server` in your main `docker-compose.yml` points to `ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}` (not a fork image).
5. Run `./rufh-setup.sh downgrade` (or `./revert-to-immich.sh` for manual setups), verify stock Immich `v3.4.3` is healthy, then run `./rufh-setup.sh purge-partials` (note: `purge-partials` exits early when 0 files remain, leaving empty `rufh-partial/` subdirs you can remove after confirming 0 files remain).
6. **Do not prune Docker images** until stock `v3.4.3` is verified (the retired fork image is no longer pullable from GHCR; if you restore a RUFH snapshot after pruning, run `revert-to-immich.sh --yes` and remove `docker-compose.override.yml` to start stock `v3.4.3`).
7. **Never run `revert-to-immich.sh` after upgrading to Immich `v4.0`.**
8. Once verified on stock `v3.4.3`, follow Immich's [v4 migration guide](https://immich.app/blog/v4-migration), the [v37 → v4 upgrade guide](https://github.com/AvonWilliams/immich-rufh-app/blob/main/rufh/UPGRADING-FROM-V37.md), and install the v4 app from [`AvonWilliams/immich-rufh-app`](https://github.com/AvonWilliams/immich-rufh-app/releases) (switching Obtainium's tracked repo URL too if used).

For historical reference (full pre-retirement migration & recovery guide): [MIGRATION.archived-v37.md](MIGRATION.archived-v37.md).
