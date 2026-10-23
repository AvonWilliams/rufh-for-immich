import { Controller, Delete, Head, HttpCode, HttpStatus, Options, Param, Patch, Post, Req, Res } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiTags } from '@nestjs/swagger';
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
  @ApiOkResponse({ type: UploadOkDto })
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
  @ApiOkResponse({ type: UploadOkDto })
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
  cancelUpload(@Auth() auth: AuthDto, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    // RUFH-FIX [#43]: DELETE has no request body, so the 30 s idle timeout has nothing to guard and only leaked onto
    // the keep-alive socket; it is not armed here (issue #43).
    return this.service.cancelUpload(auth, id, res);
  }

  @Head(':id')
  @Authenticated({ sharedLink: true, permission: Permission.AssetUpload })
  @ApiHeader(apiInteropVersion)
  getUploadStatus(@Auth() auth: AuthDto, @Req() req: Request, @Res() res: Response, @Param() { id }: UUIDParamDto) {
    // RUFH-FIX [#43]: HEAD has no request body, so the 30 s idle timeout has nothing to guard and only leaked onto the
    // keep-alive socket; it is not armed here (issue #43).
    return this.service.getUploadStatus(auth, res, id, validateSyncOrReject(GetUploadStatusDto, req.headers));
  }

  @Options()
  @Authenticated({ public: true })
  @HttpCode(HttpStatus.NO_CONTENT)
  getUploadOptions(@Res() res: Response) {
    return this.service.getUploadOptions(res);
  }
}
