import { Kysely, sql } from 'kysely';

// RUFH-FIX [step 144]: the metadata items a resumable start carries, waiting for the asset to exist (issue #69). The
// completion writes them with the same `upsertMetadata` the legacy upload uses, so they are not published to sync
// before the upload is a finished asset. Nullable: an upload that carries none stores nothing.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" ADD "metadata" jsonb;`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" DROP COLUMN "metadata";`.execute(db);
}
