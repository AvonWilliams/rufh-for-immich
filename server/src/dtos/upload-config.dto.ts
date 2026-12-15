import z from 'zod';

// The fork's settings in Immich's system config: `backup.upload`, `nightlyTasks.removeStaleUploads` and
// `newVersionCheck.rufhEnabled`. config.dto.ts passes in its own boolean schema, so this file does not import
// config.dto.ts back.
//
// All are optional with a default so a new field is not a required request property: a required addition to
// PUT /system-config and /admin/config is a breaking change, flagged by check-openapi (oasdiff) and by the mobile test
// openapi_patches_coverage.dart. The defaults also let a stored config row written before a field existed still load.

export const uploadBackupDefaults = Object.freeze({
  maxAgeHours: 72,
  maxAppendSize: 104_857_600,
  requestIdleTimeoutMs: 30_000,
  // Checksum-mismatch recovery is on unless an administrator turns it off.
  resumeRecover: true,
});

export const uploadBackupConfigSchema = (configBool: z.ZodType<boolean>) =>
  z
    .object({
      maxAgeHours: z.int().min(1).describe('Max age in hours'),
      // The largest single PATCH the server accepts, advertised as max-append-size. The app sends at most
      // min(85 MiB, max-append-size), which stays below the 100 MB body cap of a proxy such as Cloudflare.
      maxAppendSize: z.int().min(1).describe('Max append size in bytes'),
      // Request timer, on by default. The idle timeout bounds the silence between two chunks and stops once the body
      // has arrived, so a request that keeps sending data is never cut however long it takes. Resumable upload routes
      // only.
      requestIdleTimeoutMs: z.int().min(1).describe('Max time between body chunks in ms'),
      resumeRecover: configBool
        .optional()
        .default(true)
        .describe('Keep the upload on a checksum mismatch so the client can re-send the tail'),
    })
    .meta({ id: 'AdminConfigUploadBackupDto' })
    .optional()
    .default({ ...uploadBackupDefaults });

export const removeStaleUploadsSchema = (configBool: z.ZodType<boolean>) =>
  configBool.describe('Remove stale uploads').optional().default(true);

export const rufhReleaseCheckSchema = (configBool: z.ZodType<boolean>) =>
  configBool.describe('Check for RUFH for Immich releases').optional().default(true);
