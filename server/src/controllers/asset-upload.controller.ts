import {
  BadRequestException,
  Controller,
  Delete,
  Head,
  HttpCode,
  HttpStatus,
  Options,
  Param,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiExcludeController,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { type Request, type Response } from 'express';
import z from 'zod';
import {
  GetUploadStatusDto,
  Header,
  ResumeUploadDto,
  StartUploadDto,
  TruncateUploadDto,
  UploadOkDto,
} from 'src/dtos/asset-upload.dto.js';
import { type AuthDto } from 'src/dtos/auth.dto.js';
import { ImmichHeader, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { UploadRetryAfter } from 'src/utils/upload-retry.js';
import { UUIDParamDto } from 'src/validation.js';

// The upload routes read their headers from the request, so they are validated here rather than by a parameter pipe.
// A bad header answers with the same 400 body as the global validation pipe (src/middleware/global-validation.pipe.ts).
function validateSyncOrReject<T>(cls: { schema: z.ZodType<T> }, obj: unknown): T {
  const result = cls.schema.safeParse(obj);
  if (result.success) {
    return result.data;
  }
  throw new BadRequestException({ message: 'Validation failed', errors: result.error.issues });
}

const apiInteropVersion = {
  name: Header.InteropVersion,
  description: `Indicates the version of the RUFH protocol supported by the client.`,
  required: true,
};

const apiUploadComplete = {
  name: Header.UploadComplete,
  description:
    'Structured boolean indicating whether this request completes the file. Use Upload-Incomplete instead for version <= 3.',
  required: true,
};

const apiContentLength = {
  name: Header.ContentLength,
  description: 'Non-negative size of the request body in bytes.',
  required: true,
};

const apiUploadLength = {
  name: Header.UploadLength,
  description: 'Total length of the upload in bytes. Required for a new upload unless the request completes the file.',
  required: false,
};

const apiUploadIncomplete = {
  name: Header.UploadIncomplete,
  description:
    'Structured boolean indicating whether this request does NOT complete the file. Use instead of Upload-Complete for interop version <= 3.',
  required: false,
};

// Response headers of the upload routes, declared so the OpenAPI spec and the generated SDKs describe the full
// protocol. The SDK would otherwise know nothing of Location, Upload-Offset or Retry-After.
const apiLocation = { description: 'URL of the upload resource', schema: { type: 'string' } };
const apiUploadOffsetResponse = { description: 'Current byte offset of the upload', schema: { type: 'string' } };
const apiUploadLimitResponse = {
  description:
    'Server upload limits (min-size, max-age, max-append-size), with an optional resume-recover token when the server allows recovery and a peek token when HEAD can be read-only',
  schema: { type: 'string' },
};
const apiUploadLengthResponse = { description: 'Total length of the upload in bytes', schema: { type: 'string' } };
const apiUploadCompleteResponse = {
  description: 'Structured boolean, whether the upload is complete',
  schema: { type: 'string' },
};
const apiRetryAfter = { description: 'Seconds until the request should be retried', schema: { type: 'string' } };

// The request timer (an idle timeout that bounds the silence between two chunks) lives in the service, next to the
// receiving phase and the config (utils/upload-timer.ts). There is no request ceiling, so a request that keeps
// sending data is never cut.

// Left out of Immich's OpenAPI spec, so the generated SDKs stay upstream's. No generated client calls these routes:
// the app and the tests send their own requests.
@ApiExcludeController()
@ApiTags('Upload')
@Controller('upload')
// The two 503 answers of the upload lock ("Upload is busy", "Too many uploads are running") carry a `Retry-After`
// header on every route of this controller. A Nest exception cannot carry a header, so an interceptor sets it:
// utils/upload-retry.ts. The value is provisional.
@UploadRetryAfter()
export class AssetUploadController {
  constructor(private service: AssetUploadService) {}

  @Post()
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader({
    name: ImmichHeader.AssetData,
    description: String.raw`RFC 9651 structured dictionary containing asset metadata with the following keys:
- device-asset-id (string, required): Unique device asset identifier
- device-id (string, required): Device identifier
- file-created-at (string/date, required): ISO 8601 date string or Unix timestamp
- file-modified-at (string/date, required): ISO 8601 date string or Unix timestamp
- filename (string, required): Original filename
- is-favorite (boolean, optional): Favorite status
- live-photo-video-id (string, optional): Live photo ID for assets from iOS devices
- icloud-id (string, optional): iCloud identifier for assets from iOS devices
- visibility (string, optional): Asset visibility (archive, timeline, hidden or locked), timeline if absent
- metadata (string, optional): JSON array of asset metadata items, the same shape the legacy upload's metadata field takes; ASCII only, non-ASCII escaped as \uXXXX, at most 50 items and 4096 bytes. Applied when the upload completes`,
    required: true,
    example:
      'device-asset-id="abc123", device-id="phone1", filename="photo.jpg", file-created-at="2024-01-01T00:00:00Z", file-modified-at="2024-01-01T00:00:00Z"',
  })
  @ApiHeader({
    name: Header.ReprDigest,
    description:
      'RFC 9651 structured dictionary containing an `sha` (bytesequence) checksum used to detect duplicate files and validate data integrity.',
    required: true,
  })
  @ApiHeader({ ...apiInteropVersion, required: false })
  @ApiHeader({ ...apiUploadComplete, required: false })
  @ApiHeader(apiContentLength)
  @ApiHeader(apiUploadLength)
  @ApiHeader(apiUploadIncomplete)
  @ApiConsumes('application/octet-stream')
  @ApiBody({ description: 'The file bytes to upload', required: true, schema: { type: 'string', format: 'binary' } })
  @ApiOkResponse({
    type: UploadOkDto,
    description: 'The upload completed and the asset was created.',
    headers: { 'Upload-Complete': apiUploadCompleteResponse },
  })
  @ApiCreatedResponse({
    description: 'The upload was created but the file is not complete yet; continue with PATCH.',
    headers: {
      Location: apiLocation,
      'Upload-Limit': apiUploadLimitResponse,
      'Upload-Offset': apiUploadOffsetResponse,
      'Upload-Complete': apiUploadCompleteResponse,
    },
  })
  @ApiConflictResponse({
    description:
      'An unfinished upload already exists for this file. Through a shared link that did not start that upload, the answer has no Location and no Upload-Offset.',
    headers: { Location: apiLocation, 'Upload-Offset': apiUploadOffsetResponse },
  })
  @ApiBadRequestResponse({
    description:
      'Inconsistent length values, or the upload is already completed. A quota refusal carries the quota-exceeded problem body.',
  })
  @ApiTooManyRequestsResponse({
    description:
      'The user or the shared link already holds the maximum number of unfinished uploads or reserved bytes; the problem body has the type too-many-unfinished-uploads. Nothing was written.',
  })
  @ApiResponse({ status: 460, description: 'The file on the server does not match the provided checksum.' })
  @ApiResponse({
    status: 413,
    description:
      'The request body is larger than the advertised max-append-size, or the declared Upload-Length is larger than the largest upload the server takes (problem type max-size-exceeded).',
  })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  startUpload(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    return this.service.startUpload(auth, req, res, validateSyncOrReject(StartUploadDto, req.headers));
  }

  @Patch(':id')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader({
    name: Header.UploadOffset,
    description:
      'Non-negative byte offset indicating the starting position of the data in the request body within the entire file.',
    required: true,
  })
  @ApiHeader(apiInteropVersion)
  @ApiHeader(apiUploadComplete)
  @ApiHeader(apiContentLength)
  @ApiHeader(apiUploadLength)
  @ApiHeader(apiUploadIncomplete)
  // Declare the opt-in recovery header so the generated spec and SDKs expose it. It is only honoured on the
  // completing PATCH; when absent, the default behaviour applies.
  @ApiHeader({
    name: ImmichHeader.UploadResume,
    description:
      'Structured boolean. When `?1` and the request completes the upload, a checksum mismatch keeps the upload instead of discarding it and the `Upload-Limit` answer carries `resume-recover=?1`.',
    required: false,
  })
  @ApiConsumes('application/partial-upload')
  @ApiBody({
    description: 'The file bytes to append at the given offset',
    required: true,
    schema: { type: 'string', format: 'binary' },
  })
  @ApiOkResponse({
    type: UploadOkDto,
    description: 'The upload completed and the asset was created.',
    headers: { 'Upload-Complete': apiUploadCompleteResponse },
  })
  @ApiNoContentResponse({
    description: 'The part was received; the upload is not complete yet.',
    headers: { 'Upload-Offset': apiUploadOffsetResponse, 'Upload-Complete': apiUploadCompleteResponse },
  })
  @ApiConflictResponse({
    description: 'The offset does not match the offset of the upload.',
    headers: { 'Upload-Offset': apiUploadOffsetResponse },
  })
  @ApiBadRequestResponse({ description: 'Inconsistent length values, or the upload is already completed.' })
  @ApiNotFoundResponse({ description: 'No unfinished upload with this id exists.' })
  @ApiResponse({ status: 460, description: 'The file on the server does not match the provided checksum.' })
  @ApiResponse({ status: 413, description: 'The request body is larger than the advertised max-append-size.' })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  resumeUpload(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    return this.service.resumeUpload(auth, req, res, id, validateSyncOrReject(ResumeUploadDto, req.headers));
  }

  // The recovery action after a checksum mismatch (460) that kept the upload. Bodyless, so the idle request timer is
  // not armed, as with DELETE and HEAD; both offsets are required headers.
  @Post(':id/truncate')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader({
    name: Header.UploadOffset,
    description: 'The byte offset to shorten the upload to.',
    required: true,
  })
  @ApiHeader({
    name: ImmichHeader.UploadExpectedOffset,
    description: 'The offset the client believes the upload is currently at.',
    required: true,
  })
  @ApiNoContentResponse({
    description: 'The upload was shortened to the requested offset.',
    headers: {
      'Upload-Offset': apiUploadOffsetResponse,
      'Upload-Limit': apiUploadLimitResponse,
      'Cache-Control': { description: 'Cache control directive', schema: { type: 'string' } },
    },
  })
  @ApiConflictResponse({
    description: 'The expected offset does not match the offset of the upload.',
    headers: { 'Upload-Offset': apiUploadOffsetResponse },
  })
  @ApiBadRequestResponse({ description: 'The target is outside the upload, or the upload is already completed.' })
  @ApiNotFoundResponse({ description: 'No unfinished upload with this id exists.' })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  truncateUpload(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    return this.service.truncateUpload(auth, res, id, validateSyncOrReject(TruncateUploadDto, req.headers));
  }

  @Delete(':id')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiNoContentResponse({ description: 'The upload was cancelled.' })
  @ApiBadRequestResponse({ description: 'The upload is already completed.' })
  @ApiNotFoundResponse({ description: 'No unfinished upload with this id exists.' })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  cancelUpload(@Auth() auth: AuthDto, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    // DELETE has no request body, so the idle timeout has nothing to guard and would only leak onto the keep-alive
    // socket; it is not armed here.
    return this.service.cancelUpload(auth, id, res);
  }

  @Head(':id')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader(apiInteropVersion)
  @ApiHeader({
    name: ImmichHeader.Peek,
    description:
      'Structured boolean. When `?1` the answer is read-only: it does not wait for or abort a request in flight for this upload, and `Upload-Offset` is the bytes on disk at that moment, not a committed offset. A HEAD without it behaves as before.',
    required: false,
  })
  @ApiNoContentResponse({
    description: 'The current state of the upload.',
    headers: {
      'Upload-Offset': apiUploadOffsetResponse,
      'Upload-Complete': apiUploadCompleteResponse,
      'Upload-Length': apiUploadLengthResponse,
      'Upload-Limit': apiUploadLimitResponse,
      'Cache-Control': { description: 'Cache control directive', schema: { type: 'string' } },
    },
  })
  @ApiBadRequestResponse({ description: 'The upload is already completed.' })
  @ApiNotFoundResponse({ description: 'No upload or asset with this id exists.' })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  getUploadStatus(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    // HEAD has no request body, so the idle timeout has nothing to guard and would only leak onto the keep-alive
    // socket; it is not armed here.
    return this.service.getUploadStatus(auth, res, id, validateSyncOrReject(GetUploadStatusDto, req.headers));
  }

  @Options()
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiHeader({ ...apiInteropVersion, required: false, description: 'When present, the options answer is 200.' })
  @ApiOkResponse({
    description: 'The supported upload options and limits, when the request carries an interop version.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  @ApiNoContentResponse({
    description: 'The supported upload options and limits.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  getUploadOptions(@Req() req: Request, @Res() res: Response) {
    return this.service.getUploadOptions(res, req.headers[Header.InteropVersion] as string | undefined);
  }

  // A browser sends a CORS preflight OPTIONS for an upload id before PATCH or DELETE (both are non-simple methods).
  // The collection OPTIONS above does not match that path, so without this the preflight falls through to a 404 when
  // CORS is not enabled. The answer is the same public capability line as the collection.
  @Options(':id')
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiHeader({ ...apiInteropVersion, required: false, description: 'When present, the options answer is 200.' })
  @ApiOkResponse({
    description:
      'The supported upload options and limits for this upload, when the request carries an interop version.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  @ApiNoContentResponse({
    description: 'The supported upload options and limits for this upload.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  getUploadItemOptions(@Req() req: Request, @Res() res: Response, @Param() _: UUIDParamDto) {
    return this.service.getUploadOptions(res, req.headers[Header.InteropVersion] as string | undefined);
  }

  // POST with custom headers is a non-simple request, so a browser preflights it. The public answer mirrors the
  // upload item OPTIONS; a Dart client never sends a preflight.
  @Options(':id/truncate')
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiHeader({ ...apiInteropVersion, required: false, description: 'When present, the options answer is 200.' })
  @ApiOkResponse({
    description:
      'The supported upload options and limits for this upload, when the request carries an interop version.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  @ApiNoContentResponse({
    description: 'The supported upload options and limits for this upload.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  getUploadTruncateOptions(@Req() req: Request, @Res() res: Response, @Param() _: UUIDParamDto) {
    return this.service.getUploadOptions(res, req.headers[Header.InteropVersion] as string | undefined);
  }
}
