import { Kysely, sql } from 'kysely';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

// RUFH-FIX [step 177]: the fork keeps its database objects and its migration bookkeeping in its own schema `rufh`,
// out of Immich's `kysely_migrations` and `ORDER` (issue #193). Then:
// - a stock server starts on a fork database unchanged (it refuses to start when `kysely_migrations` lists a
//   migration it does not ship), so going back to stock is just switching the image;
// - the fork's migrations never interleave with upstream's, whose order is enforced outside dev;
// - no upstream table can ever collide with the fork's.
// Alternatives not taken: an "uninstall" command run before switching (not automatic; forget it and stock will not
// start), and renaming the fork's migrations on every rebase (fixes the order only).
// RUFH-FORK-ONLY: a fork distribution concern, not part of the upstream contribution.

export const RUFH_SCHEMA = 'rufh';

// The four migrations every fork build up to rufh-v29 added to Immich's own track.
export const LEGACY_RUFH_MIGRATIONS = [
  '1792998482788-AddAssetUploadTable',
  '1793045122648-AddAssetUploadVisibility',
  '1794048433474-AddAssetUploadSharedLink',
  '1794700000000-AddAssetUploadMetadata',
];
const LEGACY_RUFH_OVERRIDE = 'trigger_asset_upload_updatedAt';

// Moves an older fork layout out of Immich's track, before Immich's migrator runs (it would otherwise stop on the
// four recorded migrations whose files are gone). One transaction, so a crash leaves the old layout whole and the next
// start tries again. Acts only when the fork's own rows are present, so a `public.asset_upload` that is not the
// fork's (an upstream table of the same name, one day) is never touched.
export const moveLegacyRufhLayout = async (db: Kysely<any>, logger: LoggingRepository): Promise<boolean> => {
  return db.transaction().execute(async (tx) => {
    const { rows: tracked } = await sql<{
      found: string | null;
    }>`SELECT to_regclass('public.kysely_migrations')::text AS "found"`.execute(tx);
    if (tracked[0].found === null) {
      return false;
    }

    const { rows } = await sql<{ name: string }>`SELECT "name" FROM "public"."kysely_migrations"
      WHERE "name" IN (${sql.join(LEGACY_RUFH_MIGRATIONS)})`.execute(tx);
    if (rows.length === 0) {
      return false;
    }

    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(RUFH_SCHEMA)}`.execute(tx);
    await sql`DO $$ BEGIN
      IF to_regclass('public.asset_upload') IS NOT NULL AND to_regclass('rufh.asset_upload') IS NULL THEN
        ALTER TABLE "public"."asset_upload" SET SCHEMA "rufh";
      END IF;
    END $$`.execute(tx);
    await sql`DELETE FROM "public"."kysely_migrations" WHERE "name" IN (${sql.join(LEGACY_RUFH_MIGRATIONS)})`.execute(
      tx,
    );
    await sql`DELETE FROM "public"."migration_overrides" WHERE "name" = ${LEGACY_RUFH_OVERRIDE}`.execute(tx);

    logger.log(`Moved the fork's table and ${rows.length} migration record(s) out of Immich's migration track`);
    return true;
  });
};

// Runs the fork's own migrations, after Immich's. Returns how many ran.
export const runRufhMigrations = async (db: Kysely<any>, logger: LoggingRepository): Promise<number> => {
  await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(RUFH_SCHEMA)}`.execute(db);

  const migrator = new Migrator({
    db,
    migrationTableSchema: RUFH_SCHEMA,
    migrationTableName: 'rufh_migrations',
    migrationLockTableName: 'rufh_migrations_lock',
    provider: new FileMigrationProvider({
      fs: { readdir },
      path: { join },
      import: (filePath) => import(filePath),
      migrationFolder: join(import.meta.dirname, '..', 'schema/rufh-migrations'),
    }),
  });

  const { error, results = [] } = await migrator.migrateToLatest();
  for (const result of results) {
    if (result.status === 'Success') {
      logger.log(`Fork migration "${result.migrationName}" succeeded`);
    } else if (result.status === 'Error') {
      logger.warn(`Fork migration "${result.migrationName}" failed`);
    }
  }
  if (error) {
    logger.error(`Fork migrations failed: ${error}`);
    throw error;
  }

  return results.length;
};
