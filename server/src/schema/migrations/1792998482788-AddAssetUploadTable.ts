import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "asset_upload" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "ownerId" uuid NOT NULL,
  "checksum" bytea NOT NULL,
  "size" bigint NOT NULL,
  "path" character varying NOT NULL,
  "originalFileName" character varying NOT NULL,
  "fileCreatedAt" timestamp with time zone NOT NULL,
  "fileModifiedAt" timestamp with time zone NOT NULL,
  "isFavorite" boolean NOT NULL DEFAULT false,
  "livePhotoVideoId" uuid,
  "iCloudId" character varying,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
  "updateId" uuid NOT NULL DEFAULT immich_uuid_v7(),
  CONSTRAINT "asset_upload_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "UQ_asset_upload_owner_checksum" UNIQUE ("ownerId", "checksum"),
  CONSTRAINT "asset_upload_pkey" PRIMARY KEY ("id")
);`.execute(db);
  await sql`CREATE OR REPLACE TRIGGER "asset_upload_updatedAt"
  BEFORE UPDATE ON "asset_upload"
  FOR EACH ROW
  EXECUTE FUNCTION updated_at();`.execute(db);
  await sql`INSERT INTO "migration_overrides" ("name", "value") VALUES ('trigger_asset_upload_updatedAt', '{"type":"trigger","name":"asset_upload_updatedAt","sql":"CREATE OR REPLACE TRIGGER \\"asset_upload_updatedAt\\"\\n  BEFORE UPDATE ON \\"asset_upload\\"\\n  FOR EACH ROW\\n  EXECUTE FUNCTION updated_at();"}'::jsonb);`.execute(db);
}

// RUFH-FIX [step 19]: "down" drops the table and with it every unfinished upload; finished assets are not touched.
// Alternative (build-plan document and the original PR): a new asset status "partial", which stays in the enum for
// ever and which older servers do not know.
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "asset_upload";`.execute(db);
  await sql`DELETE FROM "migration_overrides" WHERE "name" = 'trigger_asset_upload_updatedAt';`.execute(db);
}
