import { Kysely, sql } from 'kysely';

// RUFH-FIX step 113: the shared link that started a resumable upload (issue #112, fix (a)). `ON DELETE SET NULL`
// keeps the row when its link is deleted, so the cleanup can still cancel it and release its reservation;
// `startedByLink` remembers that a link started it. Existing rows get `false`: they were not started through a link
// that this column could name.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" ADD "sharedLinkId" uuid;`.execute(db);
  await sql`ALTER TABLE "asset_upload" ADD "startedByLink" boolean NOT NULL DEFAULT false;`.execute(db);
  await sql`CREATE INDEX "asset_upload_sharedLinkId_idx" ON "asset_upload" ("sharedLinkId");`.execute(db);
  await sql`ALTER TABLE "asset_upload" ADD CONSTRAINT "asset_upload_sharedLinkId_fkey" FOREIGN KEY ("sharedLinkId") REFERENCES "shared_link" ("id") ON UPDATE CASCADE ON DELETE SET NULL;`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" DROP CONSTRAINT "asset_upload_sharedLinkId_fkey";`.execute(db);
  await sql`DROP INDEX "asset_upload_sharedLinkId_idx";`.execute(db);
  await sql`ALTER TABLE "asset_upload" DROP COLUMN "startedByLink";`.execute(db);
  await sql`ALTER TABLE "asset_upload" DROP COLUMN "sharedLinkId";`.execute(db);
}
