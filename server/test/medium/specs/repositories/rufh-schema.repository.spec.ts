import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

// RUFH-FIX [step 177]: the fork keeps its table and its migration bookkeeping in its own schema `rufh`, out of
// Immich's `kysely_migrations`, so a stock server starts on a fork database unchanged (issue #193). Raw SQL on
// purpose: these tests describe the database layout, not the fork's query types.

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

// Turn a database into the layout every fork build up to rufh-v29 left behind: the table in `public`, the four fork
// rows in Immich's `kysely_migrations`, the trigger override row, and no `rufh` schema.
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

// inserts into the old layout's table, `public.asset_upload`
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

  it('moves a rufh-v29 layout into the rufh schema and keeps its unfinished uploads', async () => {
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
    // the moved table still works for the fork: its trigger and unique rule came with it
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
    // what an upstream release could one day create under the same name
    await sql`CREATE TABLE "public"."asset_upload" ("id" uuid PRIMARY KEY)`.execute(db);

    await runMigrations(db);

    expect(await exists(db, 'public.asset_upload')).toBe(true);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
  });

  // RUFH-FIX [step 181]: the state `immich-admin rufh-doctor` reports, and what `rufh-purge` removes
  it('reports the fork state, and a purge leaves nothing the next fork start cannot recreate', async () => {
    const db = await getKyselyDB();
    await runMigrations(db);
    const ownerId = await newOwner(db);
    await sql`INSERT INTO "rufh"."asset_upload"
      ("ownerId", "checksum", "size", "path", "originalFileName", "fileCreatedAt", "fileModifiedAt")
      VALUES (${ownerId}, ${randomBytes(20)}, 1234, '/data/upload/x.jpg', 'x.jpg', now(), now())`.execute(db);
    const repository = new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository());

    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({
        legacyRecords: 0,
        legacyTable: false,
        forkSchema: true,
        forkTable: true,
        migrations: ['0001-CreateAssetUpload'],
        uploads: [expect.objectContaining({ ownerId, path: '/data/upload/x.jpg', size: 1234 })],
      }),
    );

    await repository.dropRufhSchema();
    expect(await exists(db, 'rufh.asset_upload')).toBe(false);
    await expect(repository.getRufhState()).resolves.toEqual(
      expect.objectContaining({ forkSchema: false, forkTable: false, migrations: [], uploads: [] }),
    );

    await runMigrations(db);
    expect(await exists(db, 'rufh.asset_upload')).toBe(true);
  });

  // RUFH-FIX [step 181]: on the old layout the unfinished uploads are still in public.asset_upload; the doctor must
  // count them there, not report none
  it('reports the unfinished uploads of the old layout', async () => {
    const db = await getKyselyDB();
    await toLegacyLayout(db);
    const ownerId = await newOwner(db);
    await insertLegacyUpload(db, ownerId);
    const repository = new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository());

    const state = await repository.getRufhState();

    expect(state).toEqual(expect.objectContaining({ legacyRecords: 4, legacyTable: true, forkTable: false }));
    expect(state.uploads).toEqual([expect.objectContaining({ ownerId })]);
  });
});
