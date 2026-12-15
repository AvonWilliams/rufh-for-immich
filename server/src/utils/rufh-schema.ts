import { DatabaseConnectionParams } from '@immich/sql-tools';
import { Kysely, sql } from 'kysely';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { getKyselyConfig } from 'src/utils/database.js';

// The fork keeps its database objects and its migration bookkeeping in its own schema `rufh`, out of Immich's
// `kysely_migrations` and `ORDER`:
// - a stock server starts on a fork database unchanged (it refuses to start when `kysely_migrations` lists a
//   migration it does not ship), so going back to stock is just switching the image;
// - the fork's migrations never interleave with upstream's, whose order is enforced outside dev;
// - no upstream table can ever collide with the fork's.

export const RUFH_SCHEMA = 'rufh';

// The four migrations that pre-release builds of the fork added to Immich's own track.
export const LEGACY_RUFH_MIGRATIONS = [
  '1792998482788-AddAssetUploadTable',
  '1793045122648-AddAssetUploadVisibility',
  '1794048433474-AddAssetUploadSharedLink',
  '1794700000000-AddAssetUploadMetadata',
];
const LEGACY_RUFH_OVERRIDE = 'trigger_asset_upload_updatedAt';

// The fork's own tables in its schema; their indexes, constraints, triggers and row types belong to them.
const RUFH_TABLES = ['asset_upload', 'rufh_migrations', 'rufh_migrations_lock'];

// Immich's search path is "$user", public, vectors. For a database user named like the fork's schema, "$user" is that
// schema, so Immich's migrations and its geodata import would create their tables there, where a purge or a revert
// drops them with it. The role's default leaves "$user" out. It reaches only connections opened after it, so this runs
// before the workers start, and every connection they open, or a stock server's later, logs in with it.
// Tables that an earlier build let Immich create there go back to public, where Immich now looks for them. One whose
// name public already has stays, and a purge or a revert names it.
// A step that fails is logged and the server starts as a standard one would; the next start tries again.
export const keepImmichOutOfRufhSchema = async (connection: DatabaseConnectionParams) => {
  const db = new Kysely<any>(getKyselyConfig(connection));
  try {
    const { rows } = await sql<{ user: string }>`SELECT current_user AS "user"`.execute(db);
    if (rows[0].user !== RUFH_SCHEMA) {
      return;
    }
    try {
      await sql`ALTER ROLE CURRENT_USER SET search_path TO public, vectors`.execute(db);
    } catch (error) {
      console.warn(
        `Could not set the search path of the database user rufh, so Immich may create tables in the fork's schema: ${error}`,
      );
    }
    const { rows: tables } = await sql<{ name: string }>`SELECT relname AS "name" FROM pg_class
      WHERE relnamespace = to_regnamespace(${RUFH_SCHEMA}) AND relkind IN ('r', 'p')
        AND relname NOT IN (${sql.join(RUFH_TABLES)}) AND to_regclass(format('public.%I', relname)) IS NULL`.execute(
      db,
    );
    const moved: string[] = [];
    for (const { name } of tables) {
      try {
        await sql`ALTER TABLE ${sql.id(RUFH_SCHEMA, name)} SET SCHEMA public`.execute(db);
        moved.push(name);
      } catch (error) {
        console.warn(`Could not move Immich's table rufh.${name} into public, where Immich looks for it: ${error}`);
      }
    }
    if (moved.length > 0) {
      console.log(`Moved Immich's tables out of the fork's schema into public: ${moved.join(', ')}`);
    }
  } catch (error) {
    console.warn(`Could not check the database user before starting: ${error}`);
  } finally {
    await db.destroy();
  }
};

// What the fork's schema holds besides the fork's tables, such as Immich tables that an earlier start created there
// for a database user named `rufh`. Every object created in a schema depends on it, whatever its kind.
export const getOtherRufhObjects = async (db: Kysely<any>): Promise<string[]> => {
  const { rows } = await sql<{ object: string }>`
    SELECT o."type" || ' ' || o."identity" AS "object"
    FROM pg_depend d, pg_identify_object(d.classid, d.objid, d.objsubid) o
    WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = to_regnamespace(${RUFH_SCHEMA}) AND d.deptype = 'n'
      AND NOT (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT "oid" FROM pg_class
        WHERE relnamespace = to_regnamespace(${RUFH_SCHEMA}) AND relname IN (${sql.join(RUFH_TABLES)})))
    ORDER BY 1`.execute(db);
  return rows.map(({ object }) => object);
};

export const otherRufhObjectsError = (objects: string[]) =>
  new Error(
    `The schema "rufh" holds more than the fork's tables, so it is left in place: ${objects.join(', ')}. ` +
      'Immich creates its tables there when the database user is named rufh. Move each to the public schema ' +
      '(for a table: ALTER TABLE rufh.<name> SET SCHEMA public), then run this again.',
  );

// The parts of Immich's stored configuration and metadata that only the fork writes. `rufh-purge` and
// rufh/revert-to-immich.sh remove exactly these; every other setting is left alone. The script has the same literals;
// rufh-schema.spec.ts fails when they drift.
export const RUFH_SETTINGS = {
  configSections: [
    ['backup', 'upload'],
    ['nightlyTasks', 'removeStaleUploads'],
    ['newVersionCheck', 'rufhEnabled'],
  ],
  metadataKeys: ['rufh-release-check-state'],
} as const;

// Removes the fork's settings from Immich's system configuration. A section left empty goes too, because Immich stores
// only what differs from its defaults (the same rule as rufh/revert-to-immich.sh). Nothing else is touched.
export const removeRufhSettings = async (db: Kysely<any>): Promise<void> => {
  const removals = sql.join(
    RUFH_SETTINGS.configSections.map(([section, key]) => sql`#- ${sql.lit(`{${section},${key}}`)}`),
    sql` `,
  );
  await sql`UPDATE "public"."system_metadata"
    SET "value" = "value" ${removals}
    WHERE "key" = 'system-config'`.execute(db);

  for (const section of new Set(RUFH_SETTINGS.configSections.map(([name]) => name))) {
    await sql`UPDATE "public"."system_metadata"
      SET "value" = "value" - ${sql.lit(section)}
      WHERE "key" = 'system-config' AND "value" -> ${sql.lit(section)} = '{}'::jsonb`.execute(db);
  }

  await sql`DELETE FROM "public"."system_metadata"
    WHERE "key" IN (${sql.join(
      RUFH_SETTINGS.metadataKeys.map((key) => sql.lit(key)),
      sql`, `,
    )})`.execute(db);
};

// Moves the layout of a pre-release build out of Immich's track, before Immich's migrator runs (it would otherwise
// stop on the four recorded migrations whose files are gone). One transaction, so a crash leaves the old layout whole
// and the next start tries again. Acts only when the fork's own rows are present, so a `public.asset_upload` that is
// not the fork's (an upstream table of the same name, one day) is never touched.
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
    // Only the last pre-release builds have the table in its final shape. An earlier one is refused before anything is
    // moved, because the fork's first migration does not add columns to an existing table.
    if (rows.length < LEGACY_RUFH_MIGRATIONS.length) {
      throw new Error(
        `This database was last used by an early pre-release build of the fork (${rows.length} of ` +
          `${LEGACY_RUFH_MIGRATIONS.length} fork migrations). Start the last pre-release build once, then this one.`,
      );
    }

    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(RUFH_SCHEMA)}`.execute(tx);
    // Both tables exist after a backup with the old layout was restored, or after an old-layout build ran in between.
    // The old-layout table is the one in use; the uploads in the other are given up.
    const { rows: both } = await sql<{ found: boolean }>`SELECT to_regclass('public.asset_upload') IS NOT NULL
      AND to_regclass('rufh.asset_upload') IS NOT NULL AS "found"`.execute(tx);
    if (both[0].found) {
      const { rows: lost } = await sql<{ count: number }>`
        SELECT count(*)::int AS "count" FROM "rufh"."asset_upload"`.execute(tx);
      logger.warn(`Replacing the fork's table; ${lost[0].count} unfinished upload(s) in it have to start again`);
    }
    await sql`DO $$ BEGIN
      IF to_regclass('public.asset_upload') IS NOT NULL THEN
        DROP TABLE IF EXISTS "rufh"."asset_upload";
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

// Immich's restore from the web UI recreates the `public` schema with DROP SCHEMA ... CASCADE. The fork's schema stays,
// but its table loses everything that depends on `public`: a column, the foreign keys, defaults and the trigger. Such a
// table is removed with its migration records, so that the migrations below create it again. Its unfinished uploads
// belong to the database from before the restore; a client starts them again.
const dropDamagedTable = async (db: Kysely<any>, logger: LoggingRepository) => {
  await db.transaction().execute(async (tx) => {
    const { rows } = await sql<{ present: boolean; column: boolean; foreignKeys: number }>`SELECT
      to_regclass('rufh.asset_upload') IS NOT NULL AS "present",
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('rufh.asset_upload')
        AND attname = 'visibility' AND NOT attisdropped) AS "column",
      (SELECT count(*)::int FROM pg_constraint WHERE conrelid = to_regclass('rufh.asset_upload') AND contype = 'f')
        AS "foreignKeys"`.execute(tx);
    const { present, column, foreignKeys } = rows[0];
    if (!present || (column && foreignKeys >= 2)) {
      return;
    }

    const { rows: uploads } = await sql<{ count: number }>`
      SELECT count(*)::int AS "count" FROM "rufh"."asset_upload"`.execute(tx);
    await sql`DROP TABLE "rufh"."asset_upload"`.execute(tx);
    await sql`DROP TABLE IF EXISTS "rufh"."rufh_migrations", "rufh"."rufh_migrations_lock"`.execute(tx);
    logger.warn(
      `The database was restored without the fork's table. Creating it again; ${uploads[0].count} unfinished upload(s) ` +
        'have to start again',
    );
  });
};

// Runs the fork's own migrations, after Immich's. Returns how many ran.
export const runRufhMigrations = async (db: Kysely<any>, logger: LoggingRepository): Promise<number> => {
  await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(RUFH_SCHEMA)}`.execute(db);
  await dropDamagedTable(db, logger);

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
