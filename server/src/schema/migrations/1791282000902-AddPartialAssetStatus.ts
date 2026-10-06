import { Kysely, sql } from 'kysely';

// RUFH-REBASE [step 2]: renamed from 1790289252000-AddPartialAssetStatus. ORDER is append-only and upstream
// main already has migrations up to 1790693088454, so this one needs a newer timestamp to run last.
// The migration body is unchanged.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TYPE "assets_status_enum" ADD VALUE IF NOT EXISTS 'partial'`.execute(db);
}

export async function down(): Promise<void> {
  // Cannot remove enum values in PostgreSQL
}
