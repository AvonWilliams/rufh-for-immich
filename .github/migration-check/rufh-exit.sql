-- Exit path: turn a fork database back into one a stock Immich server accepts unchanged.
--
-- The stock server must be at or newer than this fork's upstream base, v3.4.1. The fork is rebased on upstream
-- e5d6eb7be, after v3.4.1, so the database keeps every upstream migration up to that base: 104 rows after this
-- script, three of them newer than v3.3.5. Measured on stock v3.3.5: this script succeeded (DROP TABLE, DELETE 4,
-- DELETE 1), then the server refused to start with
--   Migration "1792511451454-AddPasskeyTable" was already applied to this database but is not in this version of
--   Immich (3.3.5). ... Downgrades are not supported.
-- The same database boots clean on v3.4.1.
--
-- Run once, in a single transaction, on a copy of the database, never on a live one, with the fork server
-- stopped (a running fork writes rows while you drop its table):
--   docker compose stop server
--   pg_restore -d immich /path/to/rufh-vN.dump
--   psql -d immich -c 'SELECT "path" FROM "asset_upload"' > /tmp/orphan-upload-paths.txt
--   psql -d immich -f rufh-exit.sql
--
-- Save that path list first: those files are the unfinished uploads, and after the drop nothing in the database
-- names them. Delete them by hand once the stock server is up (each path is inside the media location).
--
-- Removes only objects the fork created. Finished assets, albums, users, shared links and partner rows are not
-- touched. Unfinished resumable uploads (rows in asset_upload) are lost on purpose: stock servers cannot resume
-- them, and their partial files on disk are orphans. Fork-uploaded assets that completed stay as normal assets.
--
-- Redis keeps BullMQ entries for the fork-only queues (PartialAssetCleanup, PartialAssetCleanupQueueAll,
-- PartialAssetFinalise). A stock server never registers those queues, so it ignores them; they expire with the
-- queue's retention and are harmless. Flushing the fork's Redis would also drop every other queued job, so this
-- script leaves Redis alone.

BEGIN;

-- 1. The fork's only table. Dropping it removes the trigger trigger_asset_upload_updatedAt and the
--    UQ_asset_upload_owner_checksum / asset_upload_pkey indexes with it.
DROP TABLE IF EXISTS "asset_upload" CASCADE;

-- 2. The four fork migrations must not stay listed: stock's migrator compares its own ORDER with this table and
--    refuses to start when it finds names it does not know (or, worse, applies nothing and reports drift).
DELETE FROM "kysely_migrations"
WHERE "name" IN (
  '1792998482788-AddAssetUploadTable',
  '1793045122648-AddAssetUploadVisibility',
  '1794048433474-AddAssetUploadSharedLink',
  '1794700000000-AddAssetUploadMetadata'
);

-- 3. The trigger override row the first fork migration inserted, so schema-check on a stock server does not
--    report a trigger the stock schema does not declare.
DELETE FROM "migration_overrides"
WHERE "name" = 'trigger_asset_upload_updatedAt';

-- Verification, inside the same transaction: each must return 0.
--   SELECT count(*) FROM kysely_migrations WHERE name LIKE '%AssetUpload%';
--   SELECT count(*) FROM pg_class WHERE relname = 'asset_upload';
--   SELECT count(*) FROM migration_overrides WHERE name LIKE '%asset_upload%';

COMMIT;
