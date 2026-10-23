import { Controller, Delete, Head, HttpCode, HttpStatus, Options, Param, Patch, Post, Req, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { type Request, type Response } from 'express';
import { GetUploadStatusDto, Header, ResumeUploadDto, StartUploadDto, UploadOkDto } from 'src/dtos/asset-upload.dto.js';
import { type AuthDto } from 'src/dtos/auth.dto.js';
import { ImmichHeader, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { validateSyncOrReject } from 'src/utils/request.js';
import { UploadRetryAfter } from 'src/utils/upload-retry.js';
import { UUIDParamDto } from 'src/validation.js';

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

// RUFH-FIX [#62]: response headers of the upload routes, declared so the OpenAPI spec and the generated SDKs describe
// the full protocol. The generated SDK would otherwise know nothing of Location, Upload-Offset or Retry-After.
const apiLocation = { description: 'URL of the upload resource', schema: { type: 'string' } };
const apiUploadOffsetResponse = { description: 'Current byte offset of the upload', schema: { type: 'string' } };
const apiUploadLimitResponse = { description: 'Server upload limits (min-size, max-age)', schema: { type: 'string' } };
const apiUploadLengthResponse = { description: 'Total length of the upload in bytes', schema: { type: 'string' } };
const apiUploadCompleteResponse = {
  description: 'Structured boolean, whether the upload is complete',
  schema: { type: 'string' },
};
const apiRetryAfter = { description: 'Seconds until the request should be retried', schema: { type: 'string' } };

// This is important to let go of the asset lock for an inactive request
const SOCKET_TIMEOUT_MS = 30_000;

@ApiTags('Upload')
@Controller('upload')
// RUFH-FIX [step 31]: the two 503 answers of the upload lock ("Upload is busy", "Too many uploads are running") carry
// a `Retry-After` header on every route of this controller (issue #6). A Nest exception cannot carry a header, so an
// interceptor sets it: utils/upload-retry.ts, with the value and the alternatives not taken. Provisional.
@UploadRetryAfter()
export class AssetUploadController {
  constructor(private service: AssetUploadService) {}

  @Post()
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader({
    name: ImmichHeader.AssetData,
    description: `RFC 9651 structured dictionary containing asset metadata with the following keys:
- device-asset-id (string, required): Unique device asset identifier
- device-id (string, required): Device identifier
- file-created-at (string/date, required): ISO 8601 date string or Unix timestamp
- file-modified-at (string/date, required): ISO 8601 date string or Unix timestamp
- filename (string, required): Original filename
- is-favorite (boolean, optional): Favorite status
- live-photo-video-id (string, optional): Live photo ID for assets from iOS devices
- icloud-id (string, optional): iCloud identifier for assets from iOS devices`,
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
    description: 'An unfinished upload already exists for this file.',
    headers: { Location: apiLocation, 'Upload-Offset': apiUploadOffsetResponse },
  })
  @ApiBadRequestResponse({ description: 'Inconsistent length values, or the upload is already completed.' })
  @ApiResponse({ status: 460, description: 'The file on the server does not match the provided checksum.' })
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  startUpload(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    res.setTimeout(SOCKET_TIMEOUT_MS);
    // RUFH-FIX [step 26]: the socket timeout stops when the body has arrived (see resumeUpload)
    req.once('end', () => res.setTimeout(0));
    // RUFH-FIX [#43]: the socket timeout also stops when the response is flushed, so an early answer that never reads
    // the body (a 409/503/400) does not leave the 30 s idle timeout armed on the keep-alive socket (issue #43). The
    // socket is captured up front because `res.socket` is already detached by the time `finish` fires, so
    // `res.setTimeout(0)` there is a no-op.
    const socket = res.socket;
    res.once('finish', () => socket?.setTimeout(0));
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
  @ApiServiceUnavailableResponse({
    description: 'The upload is busy or too many uploads are running.',
    headers: { 'Retry-After': apiRetryAfter },
  })
  resumeUpload(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    res.setTimeout(SOCKET_TIMEOUT_MS);
    // RUFH-FIX [step 26]: the socket timeout only guards the time in which the body arrives; it is switched off when
    // the body has ended (issue #10). It counts silence on the socket, and after the last part the server reads the
    // whole file again for the checksum without sending anything: when that took longer than 30 s Node closed the
    // connection, the upload still completed, and the client got no answer. 'end' is not emitted for a body that
    // is cut off or never read, so a stalled request is closed as before. From here on nothing on the server limits
    // the time until the answer; a ceiling for the whole request is a separate step (build-plan document, S2).
    // Alternatives not taken: a running SHA-1 that makes the hash short (build-plan document, S9; a later step); a
    // longer fixed timeout (only moves the file size at which it happens); the checksum in a background job
    // (changes what the final answer means).
    req.once('end', () => res.setTimeout(0));
    // RUFH-FIX [#43]: like startUpload, clear the idle timeout when the response is flushed, so an early answer that
    // never reads the body does not leave it armed on the keep-alive socket (issue #43). The socket is captured up
    // front because `res.socket` is already detached by the time `finish` fires.
    const socket = res.socket;
    res.once('finish', () => socket?.setTimeout(0));
    return this.service.resumeUpload(auth, req, res, id, validateSyncOrReject(ResumeUploadDto, req.headers));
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
    // RUFH-FIX [#43]: DELETE has no request body, so the 30 s idle timeout has nothing to guard and only leaked onto
    // the keep-alive socket; it is not armed here (issue #43).
    return this.service.cancelUpload(auth, id, res);
  }

  @Head(':id')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader(apiInteropVersion)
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
    // RUFH-FIX [#43]: HEAD has no request body, so the 30 s idle timeout has nothing to guard and only leaked onto the
    // keep-alive socket; it is not armed here (issue #43).
    return this.service.getUploadStatus(auth, res, id, validateSyncOrReject(GetUploadStatusDto, req.headers));
  }

  @Options()
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({
    description: 'The supported upload options and limits.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  getUploadOptions(@Res() res: Response) {
    return this.service.getUploadOptions(res);
  }

  // RUFH-FIX [#63]: a browser sends a CORS preflight OPTIONS for an upload id before PATCH or DELETE (both are
  // non-simple methods). The collection OPTIONS above does not match that path, so without this the preflight falls
  // through to a 404 when CORS is not enabled. The answer is the same public capability line as the collection.
  @Options(':id')
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({
    description: 'The supported upload options and limits for this upload.',
    headers: {
      'Accept-Patch': { description: 'The patch media type accepted by the server', schema: { type: 'string' } },
      'Upload-Limit': apiUploadLimitResponse,
    },
  })
  getUploadItemOptions(@Res() res: Response, @Param() _: UUIDParamDto) {
    return this.service.getUploadOptions(res);
  }
}
