import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { keepImmichOutOfRufhSchema } from 'src/utils/rufh-schema.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

// The fork keeps its table and its migration bookkeeping in its own schema `rufh`, separate from Immich's
// `kysely_migrations`, so a stock server starts on a fork database unchanged. Raw SQL on purpose: these tests
// describe the database layout, not the fork's query types.

const FORK_MIGRATIONS = [
  '1792998482788-AddAssetUploadTable',
  '1793045122648-AddAssetUploadVisibility',
  '1794048433474-AddAssetUploadSharedLink',
  '1794700000000-AddAssetUploadMetadata',
];
const OVERRIDE = 'trigger_asset_upload_updatedAt';

const runMigrations = (db: Kysely<DB>) =>
  new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository()).runMigrations();

const exists = async (db: Kysely<DB>, name: string) => {
  const { rows } = await sql<{ found: string | null }>`SELECT to_regclass(${name})::text AS "found"`.execute(db);
  return rows[0].found !== null;
};

const forkRows = async (db: Kysely<DB>) => {
  const { rows } = await sql<{ name: string }>`SELECT "name" FROM "kysely_migrations" WHERE "name" IN (${sql.join(
    FORK_MIGRATIONS,
  )}) ORDER BY "name"`.execute(db);
  return rows.map(({ name }) => name);
};

const overrideRows = async (db: Kysely<DB>) => {
  const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS "count" FROM "migration_overrides"
    WHERE "name" = ${OVERRIDE}`.execute(db);
  return rows[0].count;
};

const newOwner = async (db: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  return user.id;
};

// Turn a database into the old fork layout: the table in `public`, the four fork rows in Immich's
// `kysely_migrations`, the trigger override row, and no `rufh` schema.
const toLegacyLayout = async (db: Kysely<DB>) => {
  if (await exists(db, 'rufh.asset_upload')) {
    await sql`ALTER TABLE "rufh"."asset_upload" SET SCHEMA "public"`.execute(db);
  }
  await sql`DROP SCHEMA IF EXISTS "rufh" CASCADE`.execute(db);
  for (const name of FORK_MIGRATIONS) {
    await sql`INSERT INTO "kysely_migrations" ("name", "timestamp") SELECT ${name}, now()::text
      WHERE NOT EXISTS (SELECT 1 FROM "kysely_migrations" WHERE "name" = ${name})`.execute(db);
  }
  await sql`INSERT INTO "migration_overrides" ("name", "value") VALUES (${OVERRIDE}, '{"type":"trigger"}'::jsonb)
    ON CONFLICT ("name") DO NOTHING`.execute(db);
};

// Inserts into the old layout's table, `public.asset_upload`.
const insertLegacyUpload = async (db: Kysely<DB>, ownerId: string) => {
  const id = randomUUID();
  await sql`INSERT INTO "public"."asset_upload"
    ("id", "ownerId", "checksum", "size", "path", "originalFileName", "fileCreatedAt", "fileModifiedAt")
    VALUES (${id}, ${ownerId}, ${randomBytes(20)}, 1234, ${`/data/upload/${ownerId}/ab/cd/${id}.jpg`}, 'photo.jpg',
      now(), now())`.execute(db);
  return id;
};

describe('fork schema layout', () => {
  it('keeps nothing of the fork in Immich migration track on a fresh database', async () => {
    const db = await getKyselyDB();

    await runMigrations(db);

    expect(await forkRows(db)).toEqual([]);
    expect(await overrideRows(db)).toBe(0);
    expect(await exists(db, 'public.asset_upload')).toBe(false);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
    expect(await exists(db, 'rufh.rufh_migrations')).toBe(true);
  });

  it('moves a legacy layout into the rufh schema and keeps its unfinished uploads', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const ownerId = await newOwner(db);
    const uploadId = await insertLegacyUpload(db, ownerId);

    await runMigrations(db);

    expect(await forkRows(db)).toEqual([]);
    expect(await overrideRows(db)).toBe(0);
    expect(await exists(db, 'public.asset_upload')).toBe(false);
    const { rows } = await sql<{ id: string }>`SELECT "id" FROM "rufh"."asset_upload"`.execute(db);
    expect(rows.map(({ id }) => id)).toEqual([uploadId]);
    // The moved table still works for the fork: its trigger and unique rule came with it.
    await sql`UPDATE "rufh"."asset_upload" SET "size" = 99 WHERE "id" = ${uploadId}`.execute(db);
    await expect(
      sql`INSERT INTO "rufh"."asset_upload"
        ("ownerId", "checksum", "size", "path", "originalFileName", "fileCreatedAt", "fileModifiedAt")
        SELECT "ownerId", "checksum", 1, 'x', 'x', now(), now() FROM "rufh"."asset_upload" WHERE "id" = ${uploadId}`.execute(
        db,
      ),
    ).rejects.toThrow(/UQ_asset_upload_owner_checksum/);
  });

  it('changes nothing when the migrations run again', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const ownerId = await newOwner(db);
    await insertLegacyUpload(db, ownerId);
    await runMigrations(db);

    await expect(runMigrations(db)).resolves.toBe(0);

    expect(await forkRows(db)).toEqual([]);
    const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS "count" FROM "rufh"."asset_upload"`.execute(
      db,
    );
    expect(rows[0].count).toBe(1);
  });

  it('leaves a public asset_upload alone when the fork never recorded it', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    // What an upstream release could one day create under the same name.
    await sql`CREATE TABLE "public"."asset_upload" ("id" uuid PRIMARY KEY)`.execute(db);

    await runMigrations(db);

    expect(await exists(db, 'public.asset_upload')).toBe(true);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
  });

  // The state `immich-admin rufh-doctor` reports, and what `rufh-purge` removes.
  it('reports the fork state, and a purge leaves nothing the next fork start cannot recreate', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    const ownerId = await newOwner(db);
    await sql`INSERT INTO "rufh"."asset_upload"
      ("ownerId", "checksum", "size", "path", "originalFileName", "fileCreatedAt", "fileModifiedAt")
      VALUES (${ownerId}, ${randomBytes(20)}, 1234, '/data/upload/x.jpg', 'x.jpg', now(), now())`.execute(db);
    const repository = new AssetUploadRepository(db, LoggingRepository.create());

    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({
        legacyRecords: 0,
        legacyTable: false,
        forkSchema: true,
        forkTable: true,
        migrations: ['0001-CreateAssetUpload'],
        otherObjects: [],
        uploads: [expect.objectContaining({ ownerId, path: '/data/upload/x.jpg', size: 1234 })],
      }),
    );

    const { rows: kept } = await sql<{ id: string }>`SELECT "id" FROM "rufh"."asset_upload"`.execute(db);
    await db.updateTable('user').set({ quotaUsageInBytes: 1234 }).where('id', '=', ownerId).execute();
    await expect(repository.dropRufhSchema([])).resolves.toBe(false);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
    await expect(
      db.selectFrom('user').select('quotaUsageInBytes').where('id', '=', ownerId).executeTakeFirst(),
    ).resolves.toEqual({ quotaUsageInBytes: 1234 });
    await expect(repository.dropRufhSchema(kept.map(({ id }) => id))).resolves.toBe(true);
    await expect(
      db.selectFrom('user').select('quotaUsageInBytes').where('id', '=', ownerId).executeTakeFirst(),
    ).resolves.toEqual({ quotaUsageInBytes: 0 });
    expect(await exists(db, 'rufh.asset_upload')).toBe(false);
    await expect(repository.dropRufhSchema([])).resolves.toBe(true);
    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({ forkSchema: false, forkTable: false, migrations: [], uploads: [] }),
    );

    await runMigrations(db);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
  });

  // `rufh-purge` must leave standard Immich clean: the fork's settings go, and nothing else in the configuration does.
  it("removes only the fork's settings when it purges", async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    const config = {
      backup: { upload: { maxAgeHours: 72 }, database: { keep: true } },
      nightlyTasks: { removeStaleUploads: true },
      newVersionCheck: { enabled: false, rufhEnabled: false },
      ffmpeg: { crf: 23 },
    };
    await sql`INSERT INTO "system_metadata" ("key", "value")
      VALUES ('system-config', ${sql.lit(JSON.stringify(config))}::jsonb)
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`.execute(db);
    await sql`INSERT INTO "system_metadata" ("key", "value")
      VALUES ('rufh-release-check-state', '{"checkedAt":"2026-12-08T00:00:00.000Z"}'::jsonb)
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`.execute(db);
    const repository = new AssetUploadRepository(db, LoggingRepository.create());

    await expect(repository.dropRufhSchema([])).resolves.toBe(true);

    const { rows } = await sql<{ value: unknown }>`
      SELECT "value" FROM "system_metadata" WHERE "key" = 'system-config'`.execute(db);
    expect(rows[0].value).toEqual({
      backup: { database: { keep: true } },
      newVersionCheck: { enabled: false },
      ffmpeg: { crf: 23 },
    });
    const { rows: state } = await sql<{ count: number }>`
      SELECT count(*)::int AS "count" FROM "system_metadata" WHERE "key" = 'rufh-release-check-state'`.execute(db);
    expect(state[0].count).toBe(0);
  });

  it('keeps the settings when the purge refuses a rufh schema that holds more than the fork', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    await sql`INSERT INTO "system_metadata" ("key", "value")
      VALUES ('system-config', '{"backup":{"upload":{"maxAgeHours":72}}}'::jsonb)
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`.execute(db);
    await sql`CREATE TABLE "rufh"."passkey" ("id" uuid PRIMARY KEY)`.execute(db);
    const repository = new AssetUploadRepository(db, LoggingRepository.create());

    await expect(repository.dropRufhSchema([])).rejects.toThrow(/table rufh\.passkey/);

    const { rows } = await sql<{ upload: unknown }>`
      SELECT "value" #> '{backup,upload}' AS "upload" FROM "system_metadata" WHERE "key" = 'system-config'`.execute(db);
    expect(rows[0].upload).toEqual({ maxAgeHours: 72 });
  });

  // On the old layout the unfinished uploads are still in public.asset_upload; the doctor must count them there,
  // not report none.
  it('reports the unfinished uploads of the old layout', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const ownerId = await newOwner(db);
    await insertLegacyUpload(db, ownerId);
    const repository = new AssetUploadRepository(db, LoggingRepository.create());

    const state = await repository.getRufhState();

    expect(state).toEqual(expect.objectContaining({ legacyRecords: 4, legacyTable: true, forkTable: false }));
    expect(state.uploads).toEqual([expect.objectContaining({ ownerId })]);
  });

  // Immich's web restore drops the `public` schema with CASCADE, which takes a column, the foreign keys, defaults and
  // the trigger of the fork's table with it.
  it('creates its table again when a restore has damaged it', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    const ownerId = await newOwner(db);
    await sql`ALTER TABLE "rufh"."asset_upload" DROP COLUMN "visibility",
      DROP CONSTRAINT "asset_upload_ownerId_fkey", DROP CONSTRAINT "asset_upload_sharedLinkId_fkey",
      ALTER COLUMN "updateId" DROP DEFAULT`.execute(db);

    await runMigrations(db);

    await sql`INSERT INTO "rufh"."asset_upload"
      ("ownerId", "checksum", "size", "path", "originalFileName", "fileCreatedAt", "fileModifiedAt", "visibility")
      VALUES (${ownerId}, ${randomBytes(20)}, 1, '/data/upload/x.jpg', 'x.jpg', now(), now(), 'hidden')`.execute(db);
    const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS "count" FROM pg_constraint
      WHERE conrelid = 'rufh.asset_upload'::regclass AND contype = 'f'`.execute(db);
    expect(rows[0].count).toBe(2);
  });

  it('keeps an undamaged table and its uploads on every start', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const uploadId = await insertLegacyUpload(db, await newOwner(db));
    await runMigrations(db);

    await runMigrations(db);

    const { rows } = await sql<{ id: string }>`SELECT "id" FROM "rufh"."asset_upload"`.execute(db);
    expect(rows.map(({ id }) => id)).toEqual([uploadId]);
  });

  it('moves the table of a restored old-layout backup over the one that was there', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const uploadId = await insertLegacyUpload(db, await newOwner(db));
    await sql`CREATE SCHEMA "rufh"`.execute(db);
    await sql`CREATE TABLE "rufh"."asset_upload" (LIKE "public"."asset_upload")`.execute(db);

    await runMigrations(db);

    expect(await exists(db, 'public.asset_upload')).toBe(false);
    const { rows } = await sql<{ id: string }>`SELECT "id" FROM "rufh"."asset_upload"`.execute(db);
    expect(rows.map(({ id }) => id)).toEqual([uploadId]);
  });

  it('does not drop a rufh schema that holds more than the fork, and names what else is there', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    await sql`CREATE TABLE "rufh"."passkey" ("id" uuid PRIMARY KEY)`.execute(db);
    await sql`CREATE FUNCTION "rufh"."note"() RETURNS int LANGUAGE sql AS 'SELECT 1'`.execute(db);
    const repository = new AssetUploadRepository(db, LoggingRepository.create());

    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({ otherObjects: ['function rufh.note()', 'table rufh.passkey'] }),
    );
    await expect(repository.dropRufhSchema([])).rejects.toThrow(/table rufh\.passkey/);

    expect(await exists(db, 'rufh.passkey')).toBe(true);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
  });

  it('refuses an early pre-release layout and changes nothing', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    await sql`DELETE FROM "kysely_migrations" WHERE "name" = ${FORK_MIGRATIONS[3]}`.execute(db);

    await expect(runMigrations(db)).rejects.toThrow(/early pre-release build/);

    expect(await forkRows(db)).toEqual(FORK_MIGRATIONS.slice(0, 3));
    expect(await exists(db, 'public.asset_upload')).toBe(true);
    expect(await exists(db, 'rufh.asset_upload')).toBe(false);
  });
});

const asRufh = (database: string) => {
  const url = new URL(process.env.IMMICH_TEST_POSTGRES_URL!);
  url.username = 'rufh';
  url.password = 'rufh';
  url.pathname = `/${database}`;
  return { connectionType: 'url', url: url.href } as const;
};

const newDatabaseWithRufhUser = async () => {
  const admin = await getKyselyDB();
  await sql`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rufh') THEN
      CREATE ROLE "rufh" LOGIN SUPERUSER PASSWORD 'rufh';
    END IF;
  END $$`.execute(admin);
  await sql`ALTER ROLE "rufh" RESET search_path`.execute(admin);
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS "name"`.execute(admin);
  return { admin, connection: asRufh(rows[0].name) };
};

// Immich sets the search path to "$user", public, vectors. For a database user named `rufh` that finds the fork's
// schema first, so the tables of Immich's later migrations would land there, where a purge or a revert drops them.
describe('with a database user named rufh', () => {
  const NEWEST_IMMICH_MIGRATIONS = [
    '1792568637987-AddAssetOwnerIdUpdateIdIndex',
    '1792517020180-AddUpdateIdIndexes',
    '1792511451454-AddPasskeyTable',
  ];

  it('creates the tables of later Immich migrations, and any other, in public, a stock server too', async () => {
    const { admin, connection } = await newDatabaseWithRufhUser();
    // As an earlier fork build leaves the database: the fork's schema is there, and a newer Immich brings migrations.
    for (const name of NEWEST_IMMICH_MIGRATIONS) {
      const { down } = await import(`src/schema/migrations/${name}.js`);
      await down(admin);
      await sql`DELETE FROM "kysely_migrations" WHERE "name" = ${name}`.execute(admin);
    }

    // What the server does before it starts its workers.
    await keepImmichOutOfRufhSchema(connection);
    const server = new Kysely<DB>(getKyselyConfig(connection));
    await runMigrations(server);
    // A table that the server creates outside a migration, as its geodata import does.
    await sql`CREATE TABLE "geodata_import" ("id" int)`.execute(server);

    expect(await exists(admin, 'public.passkey')).toBe(true);
    expect(await exists(admin, 'rufh.passkey')).toBe(false);
    expect(await exists(admin, 'public.geodata_import')).toBe(true);
    // A stock server started later on this database connects without the fork's code.
    const stock = new Kysely<DB>(getKyselyConfig(connection));
    await sql`CREATE TABLE "later_upstream" ("id" int)`.execute(stock);
    expect(await exists(admin, 'public.later_upstream')).toBe(true);
    await server.destroy();
    await stock.destroy();
  });

  // rufh-v30 let Immich's geodata import put its tables in the fork's schema, where Immich no longer looks for them.
  it('moves the tables an earlier build put in the rufh schema back to public, but not over one of the same name', async () => {
    const { admin, connection } = await newDatabaseWithRufhUser();
    await sql`ALTER TABLE "public"."geodata_places" SET SCHEMA "rufh"`.execute(admin);
    await sql`ALTER TABLE "public"."naturalearth_countries" SET SCHEMA "rufh"`.execute(admin);
    await sql`CREATE TABLE "rufh"."album" ("id" int)`.execute(admin);

    await keepImmichOutOfRufhSchema(connection);

    expect(await exists(admin, 'public.geodata_places')).toBe(true);
    expect(await exists(admin, 'public.naturalearth_countries')).toBe(true);
    expect(await exists(admin, 'rufh.album')).toBe(true);
    const repository = new AssetUploadRepository(admin, LoggingRepository.create());
    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({ otherObjects: ['table rufh.album'] }),
    );
  });

  // The repair runs before the server starts. When it cannot do its work, the server starts as a standard one would,
  // and the repair tries again at the next start.
  it('logs and carries on when the database user may not change anything', async () => {
    const { admin, connection } = await newDatabaseWithRufhUser();
    await sql`ALTER TABLE "public"."geodata_places" SET SCHEMA "rufh"`.execute(admin);
    await sql`ALTER ROLE "rufh" SET default_transaction_read_only = on`.execute(admin);
    const warn = vitest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(keepImmichOutOfRufhSchema(connection)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('search path'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rufh.geodata_places'));
    } finally {
      await sql`ALTER ROLE "rufh" RESET default_transaction_read_only`.execute(admin);
      warn.mockRestore();
    }

    expect(await exists(admin, 'rufh.geodata_places')).toBe(true);
  });

  it('moves the tables it may move when another cannot be moved', async () => {
    const { admin, connection } = await newDatabaseWithRufhUser();
    await sql`ALTER TABLE "public"."geodata_places" SET SCHEMA "rufh"`.execute(admin);
    await sql`ALTER TABLE "public"."naturalearth_countries" SET SCHEMA "rufh"`.execute(admin);
    // As on a server whose database user is rufh: it owns the schema it created, but not a table another role made.
    await sql`ALTER SCHEMA "rufh" OWNER TO "rufh"`.execute(admin);
    await sql`ALTER TABLE "rufh"."naturalearth_countries" OWNER TO "rufh"`.execute(admin);
    await sql`ALTER ROLE "rufh" NOSUPERUSER`.execute(admin);
    const warn = vitest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(keepImmichOutOfRufhSchema(connection)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rufh.geodata_places'));
    } finally {
      await sql`ALTER ROLE "rufh" SUPERUSER`.execute(admin);
      warn.mockRestore();
    }

    expect(await exists(admin, 'rufh.geodata_places')).toBe(true);
    expect(await exists(admin, 'public.naturalearth_countries')).toBe(true);
  });

  it('logs and carries on when it cannot reach the database', async () => {
    const warn = vitest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        keepImmichOutOfRufhSchema({ connectionType: 'url', url: 'postgres://rufh:rufh@127.0.0.1:1/immich' }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    } finally {
      warn.mockRestore();
    }
  });
});
