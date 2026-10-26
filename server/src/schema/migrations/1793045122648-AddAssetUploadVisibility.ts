import { Kysely, sql } from 'kysely';

// RUFH-FIX step 64: the visibility a resumable upload creates its asset with (issue #78). Existing rows get
// 'timeline', which is what they would have been created with before this column.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" ADD "visibility" asset_visibility_enum NOT NULL DEFAULT 'timeline';`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "asset_upload" DROP COLUMN "visibility";`.execute(db);
}
