import type { Generated, Int8, Timestamp } from '@immich/sql-tools';
import { AssetVisibility } from 'src/enum.js';

// RUFH-FIX [step 15]: one row per unfinished resumable upload. The row holds what is needed to create the asset and
// becomes an `asset` row only when the upload is complete and verified.
// Why: standard apps, web and CLI treat any `asset` row as a finished upload (duplicate check, sync, search, original
// download), so an unfinished upload must not be in `asset` at all.
// Options that were considered and not taken:
// - keep the unfinished upload as an `asset` row with `status = partial` and add a status filter to every query and
//   event that lists assets (the original PR; also item S5 of the build-plan document)
// - a standard upload of the same file replaces the partial row, or completes it in place
// - hide partial rows from the duplicate checks and answer 409 "upload in progress"
// - leave partial rows out of the unique checksum index
// - count a partial row as a duplicate only while it was recently active
// - only shorten the cleanup window and document the behaviour
// The final design is mertalev's decision.
// RUFH-FIX [step 177]: a plain type, not a decorated sql-tools table. The table lives in the fork's own schema
// `rufh` and is created by the fork's own migrator (`schema/rufh-migrations`), so Immich's schema registry, drift
// check and migration generator never see it, and a stock server starts on a fork database unchanged (issue #193).
// RUFH-FORK-ONLY: a fork distribution concern, not part of the upstream contribution.
export interface AssetUploadTable {
  id: Generated<string>;
  ownerId: string;
  checksum: Buffer; // sha1 checksum
  size: Int8;
  path: string;
  originalFileName: string;
  fileCreatedAt: Timestamp;
  fileModifiedAt: Timestamp;
  isFavorite: Generated<boolean>;
  // not a foreign key: the video may itself still be an unfinished upload
  livePhotoVideoId: string | null;
  iCloudId: string | null;
  // RUFH-FIX [step 144]: the metadata items the start carried, held until the asset exists (issue #69)
  metadata: { key: string; value: Record<string, unknown> }[] | null;
  // RUFH-FIX step 64: the visibility the asset is created with, as sent by the client (issue #78)
  visibility: Generated<AssetVisibility>;
  // RUFH-FIX [step 113]: the shared link that started the upload (issue #112, fix (a)); `SET NULL` on delete
  sharedLinkId: string | null;
  startedByLink: Generated<boolean>;
  createdAt: Generated<Timestamp>;
  updatedAt: Generated<Timestamp>;
  // RUFH-FIX [step 20]: written by the `updated_at()` trigger function; nothing reads it
  updateId: Generated<string>;
}
