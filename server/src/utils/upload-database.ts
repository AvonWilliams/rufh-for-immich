import { PostgresError } from 'postgres';
import { isUploadLockTimeout } from 'src/utils/upload-lock.js';

// The rule "one unfinished upload per user and file" on the `asset_upload` table.
export const ASSET_UPLOAD_CHECKSUM_CONSTRAINT = 'UQ_asset_upload_owner_checksum';

export const isAssetUploadChecksumConstraint = (error: unknown) =>
  (error as PostgresError)?.constraint_name === ASSET_UPLOAD_CHECKSUM_CONSTRAINT;

// Failed queries the resumable upload expects, which the query log leaves out (`getKyselyConfig` in
// utils/database.ts): a duplicate start of an unfinished upload, like the duplicate of an asset, and a timed-out wait
// for an upload lock, which logs one line of its own (utils/upload-lock.ts).
export const isExpectedUploadQueryError = (error: unknown, statement: string) =>
  isAssetUploadChecksumConstraint(error) || isUploadLockTimeout(error, statement);
