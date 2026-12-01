import { createZodDto } from 'nestjs-zod';
import { parseDictionary } from 'structured-headers';
import z from 'zod';
import { AssetMetadataUpsertItemSchema } from 'src/dtos/asset.dto.js';
import { AssetVisibilitySchema, ImmichHeader } from 'src/enum.js';
import { isoDatetimeToDate } from 'src/validation.js';

export enum Header {
  ContentLength = 'content-length',
  ContentType = 'content-type',
  InteropVersion = 'upload-draft-interop-version',
  ReprDigest = 'repr-digest',
  UploadComplete = 'upload-complete',
  UploadIncomplete = 'upload-incomplete',
  UploadLength = 'upload-length',
  UploadOffset = 'upload-offset',
}

// RUFH-FIX [step 144]: the metadata items travel as a JSON array inside an RFC 9651 sf-string, because a Dictionary
// member cannot hold objects (issue #69). The sf-string is ASCII-only, so a client escapes non-ASCII as `\uXXXX`; a
// raw non-ASCII byte fails the dictionary parse and answers 400 before reaching here. The limits and the item shape
// are the legacy route's: `AssetMetadataUpsertItemSchema` is the one the `metadata` field validates with.
const MAX_METADATA_ITEMS = 50;
const MAX_METADATA_BYTES = 4096;

const assetDataMetadata = z.string().transform((value, ctx) => {
  // the raw member value: the bytes between the quotes of the sf-string
  if (Buffer.byteLength(value, 'utf8') > MAX_METADATA_BYTES) {
    ctx.addIssue({ code: 'custom', message: `must be at most ${MAX_METADATA_BYTES} bytes` });
    return z.NEVER;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of metadata items' });
    return z.NEVER;
  }
  if (!Array.isArray(parsed)) {
    ctx.addIssue({ code: 'custom', message: 'must be a JSON array of metadata items' });
    return z.NEVER;
  }
  const items = z.array(AssetMetadataUpsertItemSchema).max(MAX_METADATA_ITEMS).safeParse(parsed);
  if (!items.success) {
    for (const issue of items.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message });
    }
    return z.NEVER;
  }
  return items.data;
});

const UploadAssetDataSchema = z.object({
  deviceAssetId: z.string().min(1),
  deviceId: z.string().min(1),
  fileCreatedAt: isoDatetimeToDate,
  fileModifiedAt: isoDatetimeToDate,
  filename: z.string().min(1),
  isFavorite: z.boolean().optional(),
  livePhotoVideoId: z.string().min(1).optional(),
  iCloudId: z.string().min(1).optional(),
  // RUFH-FIX step 64: same values as the legacy upload's `visibility` field, so a live-photo motion video can be
  // created hidden instead of showing on the timeline until its still completes (issue #78)
  visibility: AssetVisibilitySchema.optional(),
  // RUFH-FIX [step 144]: the same items the legacy `metadata` field takes, carried as a JSON array in an sf-string
  // member because an RFC 9651 Dictionary cannot nest objects; validated with the legacy item schema (issue #69)
  metadata: assetDataMetadata.optional(),
});

export class UploadAssetDataDto extends createZodDto(UploadAssetDataSchema) {}

// RUFH-FIX [#68]: the client percent-encodes the filename (Uri.encodeComponent) because an RFC 8941
// sf-string member is ASCII-only; a raw non-ASCII name would make parseDictionary throw and the start
// answer 400. Decode it back here so the stored originalFileName is the real name. Falls back to the
// raw value on malformed input so a literal '%' from any other client still round-trips.
function decodeFilename(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const structuredDictionary = z.string().transform((value, ctx) => {
  try {
    return parseDictionary(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a valid structured dictionary' });
    return z.NEVER;
  }
});

const assetData = structuredDictionary.transform((dict, ctx) => {
  const result = UploadAssetDataSchema.safeParse({
    deviceAssetId: dict.get('device-asset-id')?.[0],
    deviceId: dict.get('device-id')?.[0],
    filename: dict.get('filename')?.[0],
    fileCreatedAt: dict.get('file-created-at')?.[0],
    fileModifiedAt: dict.get('file-modified-at')?.[0],
    isFavorite: dict.get('is-favorite')?.[0],
    livePhotoVideoId: dict.get('live-photo-video-id')?.[0],
    iCloudId: dict.get('icloud-id')?.[0],
    visibility: dict.get('visibility')?.[0],
    metadata: dict.get('metadata')?.[0],
  });
  if (!result.success) {
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    return z.NEVER;
  }
  return { ...result.data, filename: decodeFilename(result.data.filename) };
});

const checksum = structuredDictionary.transform((dict, ctx) => {
  const value = dict.get('sha')?.[0];
  if (value instanceof ArrayBuffer && value.byteLength === 20) {
    return Buffer.from(value);
  }
  ctx.addIssue({ code: 'custom', message: `Invalid ${Header.ReprDigest} header` });
  return z.NEVER;
});

const BaseUploadHeadersInputSchema = z.object({
  [Header.ContentLength]: z.coerce.number().int().min(0),
});

const BaseUploadHeadersSchema = BaseUploadHeadersInputSchema.transform((headers) => ({
  contentLength: headers[Header.ContentLength],
}));

export class BaseUploadHeadersDto extends createZodDto(BaseUploadHeadersSchema) {}

const StartUploadSchema = BaseUploadHeadersInputSchema.extend({
  [Header.InteropVersion]: z.coerce.number().int().min(3).optional(),
  [ImmichHeader.AssetData]: assetData,
  [Header.ReprDigest]: checksum,
  [Header.UploadLength]: z.coerce.number().int().min(1).optional(),
  [Header.UploadComplete]: z.string().optional(),
  [Header.UploadIncomplete]: z.string().optional(),
})
  .transform((headers, ctx) => {
    const complete = parseUploadComplete(headers, ctx);
    const length = headers[Header.UploadLength] ?? (complete === false ? undefined : headers[Header.ContentLength]);
    if (!length) {
      ctx.addIssue({ code: 'custom', path: [Header.UploadLength], message: `Missing ${Header.UploadLength} header` });
      return z.NEVER;
    }
    return {
      contentLength: headers[Header.ContentLength],
      version: headers[Header.InteropVersion],
      assetData: headers[ImmichHeader.AssetData],
      checksum: headers[Header.ReprDigest],
      uploadLength: length,
      uploadComplete: complete,
    };
  })
  .meta({ id: 'StartUploadDto' });

export class StartUploadDto extends createZodDto(StartUploadSchema) {}

const ResumeUploadSchema = BaseUploadHeadersInputSchema.extend({
  [Header.InteropVersion]: z.coerce.number().int().min(3),
  [Header.ContentType]: z.string().optional(),
  [Header.UploadLength]: z.coerce.number().int().min(1).optional(),
  [Header.UploadOffset]: z.coerce.number().int().min(0),
  [Header.UploadComplete]: z.string().optional(),
  [Header.UploadIncomplete]: z.string().optional(),
  // RUFH-FIX [step 98]: opt-in checksum-mismatch recovery, on the completing PATCH only (issue #103)
  // RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
  [ImmichHeader.UploadResume]: z.string().optional(),
})
  .superRefine((headers, ctx) => {
    if (headers[Header.InteropVersion] >= 6 && headers[Header.ContentType] !== 'application/partial-upload') {
      ctx.addIssue({
        code: 'custom',
        path: [Header.ContentType],
        message: 'must be equal to application/partial-upload',
      });
    }
  })
  .transform((headers, ctx) => ({
    contentLength: headers[Header.ContentLength],
    version: headers[Header.InteropVersion],
    contentType: headers[Header.ContentType],
    uploadLength: headers[Header.UploadLength],
    uploadOffset: headers[Header.UploadOffset],
    uploadComplete: parseUploadComplete(headers, ctx, true),
    resumeRecover: parseStructuredBoolean(headers[ImmichHeader.UploadResume], ImmichHeader.UploadResume, ctx),
  }))
  .meta({ id: 'ResumeUploadDto' });

export class ResumeUploadDto extends createZodDto(ResumeUploadSchema) {}

// RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
// RUFH-FIX [step 104]: the bodyless truncate route requires both offsets (issue #104). A negative target is a
// syntactically valid integer and reaches the service, which answers the distinct `target-out-of-range` problem; a
// negative expected offset is invalid at the edge.
const TruncateUploadSchema = z
  .object({
    [Header.UploadOffset]: z.coerce.number().int(),
    [ImmichHeader.UploadExpectedOffset]: z.coerce.number().int().min(0),
  })
  .transform((headers) => ({
    target: headers[Header.UploadOffset],
    expected: headers[ImmichHeader.UploadExpectedOffset],
  }))
  .meta({ id: 'TruncateUploadDto' });

export class TruncateUploadDto extends createZodDto(TruncateUploadSchema) {}

// RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
// RUFH-FIX [step 143]: `x-rufh-peek: ?1` asks for a status read that leaves the request in flight alone (issue #102)
const GetUploadStatusSchema = z
  .object({
    [Header.InteropVersion]: z.coerce.number().int().min(3),
    [ImmichHeader.Peek]: z.string().optional(),
  })
  .transform((headers, ctx) => ({
    version: headers[Header.InteropVersion],
    peek: parseStructuredBoolean(headers[ImmichHeader.Peek], ImmichHeader.Peek, ctx),
  }))
  .meta({ id: 'GetUploadStatusDto' });

export class GetUploadStatusDto extends createZodDto(GetUploadStatusSchema) {}

const UploadOkSchema = z.object({ id: z.string() }).meta({ id: 'UploadOkDto' });

export class UploadOkDto extends createZodDto(UploadOkSchema) {}

const STRUCTURED_TRUE = '?1';
const STRUCTURED_FALSE = '?0';

function parseStructuredBoolean(value: string | undefined, header: Header | ImmichHeader, ctx: z.RefinementCtx) {
  if (value === STRUCTURED_TRUE) {
    return true;
  }
  if (value === STRUCTURED_FALSE) {
    return false;
  }
  if (value !== undefined) {
    ctx.addIssue({ code: 'custom', path: [header], message: `${header} must be a structured boolean value` });
  }
}

type UploadCompleteHeaders = {
  [Header.UploadComplete]?: string;
  [Header.UploadIncomplete]?: string;
};

function parseUploadComplete(headers: UploadCompleteHeaders, ctx: z.RefinementCtx, required: true): boolean;
function parseUploadComplete(
  headers: UploadCompleteHeaders,
  ctx: z.RefinementCtx,
  required?: false,
): boolean | undefined;
function parseUploadComplete(
  headers: UploadCompleteHeaders,
  ctx: z.RefinementCtx,
  required = false,
): boolean | undefined {
  const complete = parseStructuredBoolean(headers[Header.UploadComplete], Header.UploadComplete, ctx);
  if (complete !== undefined) {
    return complete;
  }

  const incomplete = parseStructuredBoolean(headers[Header.UploadIncomplete], Header.UploadIncomplete, ctx);
  if (incomplete !== undefined) {
    return !incomplete;
  }
  if (!(required && headers[Header.UploadComplete] === undefined && headers[Header.UploadIncomplete] === undefined)) {
    return;
  }

  ctx.addIssue({ code: 'custom', path: [Header.UploadComplete], message: 'is required' });
  return z.NEVER;
}
