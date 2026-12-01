import { Kysely, sql } from 'kysely';

// RUFH-FIX [step 177]: the fork's first migration on its own track (`rufh.rufh_migrations`, issue #193). It creates
// the fork's only table in its final shape inside the fork's schema `rufh`, so nothing of the fork is listed in
// Immich's `kysely_migrations` and a stock server starts on a fork database unchanged. Every statement is
// idempotent: on a database that ran an older fork build, the table was already moved here from `public` (see
// `moveLegacyRufhLayout`) and is kept with its rows.
// RUFH-FORK-ONLY: a fork distribution concern, not part of the upstream contribution.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS "rufh"."asset_upload" (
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
  "updateId" uuid NOT NULL DEFAULT "public"."immich_uuid_v7"(),
  "visibility" "public"."asset_visibility_enum" NOT NULL DEFAULT 'timeline',
  "sharedLinkId" uuid,
  "startedByLink" boolean NOT NULL DEFAULT false,
  "metadata" jsonb,
  CONSTRAINT "asset_upload_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "public"."user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "asset_upload_sharedLinkId_fkey" FOREIGN KEY ("sharedLinkId") REFERENCES "public"."shared_link" ("id") ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT "UQ_asset_upload_owner_checksum" UNIQUE ("ownerId", "checksum"),
  CONSTRAINT "asset_upload_pkey" PRIMARY KEY ("id")
);`.execute(db);
  await sql`CREATE INDEX IF NOT EXISTS "asset_upload_sharedLinkId_idx" ON "rufh"."asset_upload" ("sharedLinkId");`.execute(
    db,
  );
  await sql`CREATE OR REPLACE TRIGGER "asset_upload_updatedAt"
  BEFORE UPDATE ON "rufh"."asset_upload"
  FOR EACH ROW
  EXECUTE FUNCTION "public"."updated_at"();`.execute(db);
}

// Drops every unfinished upload; finished uploads are normal assets and are not touched.
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS "rufh"."asset_upload";`.execute(db);
}
