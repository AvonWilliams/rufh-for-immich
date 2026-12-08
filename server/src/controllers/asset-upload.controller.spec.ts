import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { createHash, randomUUID } from 'node:crypto';
import { serializeDictionary } from 'structured-headers';
import request from 'supertest';
import { AssetUploadController } from 'src/controllers/asset-upload.controller.js';
import { ErrorInterceptor } from 'src/middleware/error.interceptor.js';
import { LoggingInterceptor } from 'src/middleware/logging.interceptor.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { UploadTelemetryRepository } from 'src/repositories/upload-telemetry.repository.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { createUploadLockLimit } from 'src/utils/upload-limit.js';
import { UPLOAD_RETRY_AFTER_SECONDS } from 'src/utils/upload-retry.js';
import { newUploadTelemetryRepositoryMock } from 'test/asset-upload.utils.js';
import { newTelemetryRepositoryMock } from 'test/repositories/telemetry.repository.mock.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup } from 'test/utils.js';

const makeAssetData = (overrides?: Partial<any>): string => {
  return serializeDictionary({
    filename: 'test-image.jpg',
    'device-asset-id': 'test-asset-id',
    'device-id': 'test-device',
    'file-created-at': new Date('2025-01-02T00:00:00Z').toISOString(),
    'file-modified-at': new Date('2025-01-01T00:00:00Z').toISOString(),
    'is-favorite': false,
    ...overrides,
  });
};

const expectValidationIssue = (body: unknown, path: string[], message: string) => {
  expect(body).toEqual(
    expect.objectContaining({ errors: expect.arrayContaining([expect.objectContaining({ path, message })]) }),
  );
};

describe(AssetUploadController.name, () => {
  let ctx: ControllerContext;
  let buffer: Buffer;
  let checksum: string;
  // The service is not a BaseService; its first argument is the logger, as mockBaseService assumes.
  const service = automock(AssetUploadService, { args: [{ setContext: () => {} }], strict: false });

  beforeAll(async () => {
    ctx = await controllerSetup(AssetUploadController, [
      { provide: AssetUploadService, useValue: service },
      // The upload interceptor counts the lock refusals.
      { provide: TelemetryRepository, useValue: newTelemetryRepositoryMock() },
      { provide: UploadTelemetryRepository, useValue: newUploadTelemetryRepositoryMock() },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    service.startUpload.mockImplementation((_, __, res, ___) => {
      res.send();
      return Promise.resolve();
    });
    service.resumeUpload.mockImplementation((_, __, res, ___, ____) => {
      res.send();
      return Promise.resolve();
    });
    service.cancelUpload.mockImplementation((_, __, res) => {
      res.send();
      return Promise.resolve();
    });
    service.truncateUpload.mockImplementation((_, res, __, ___) => {
      res.status(204).send();
      return Promise.resolve();
    });
    service.getUploadStatus.mockImplementation((_, res, __, ___) => {
      res.send();
      return Promise.resolve();
    });
    service.getUploadOptions.mockImplementation((res, interopVersion) => {
      res
        .status(interopVersion === undefined ? 204 : 200)
        .setHeader('Accept-Patch', 'application/partial-upload')
        .setHeader('Upload-Limit', 'min-size=1, max-size=2')
        .send();
      return Promise.resolve();
    });
    ctx.reset();

    buffer = Buffer.from(randomUUID());
    checksum = `sha=:${createHash('sha1').update(buffer).digest('base64')}:`;
  });

  describe('POST /upload', () => {
    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).post('/upload');
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require at least version 3 of Upload-Draft-Interop-Version header if provided', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Upload-Draft-Interop-Version', '2')
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-draft-interop-version'], 'Too small: expected number to be >=3');
    });

    it('should require X-Immich-Asset-Data header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['x-immich-asset-data'], 'Invalid input: expected string, received undefined');
    });

    it('should require Repr-Digest header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['repr-digest'], 'Invalid input: expected string, received undefined');
    });

    it('should allow conventional upload without Upload-Complete header', async () => {
      const { status } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(201);
    });

    it('should require Upload-Length header for incomplete upload', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?0')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-length'], 'Missing upload-length header');
    });

    it('should infer upload length from content length if complete upload', async () => {
      const { status } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .send(buffer);

      expect(status).toBe(201);
    });

    it('should reject invalid Repr-Digest format', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', checksum)
        .set('Repr-Digest', 'invalid-format')
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['repr-digest'], 'Invalid repr-digest header');
    });

    it('should validate device-asset-id is required in asset data', async () => {
      const assetData = serializeDictionary({
        filename: 'test.jpg',
        'device-id': 'test-device',
        'file-created-at': new Date().toISOString(),
        'file-modified-at': new Date().toISOString(),
      });

      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(
        body,
        ['x-immich-asset-data', 'deviceAssetId'],
        'Invalid input: expected string, received undefined',
      );
    });

    it('should validate device-id is required in asset data', async () => {
      const assetData = serializeDictionary({
        filename: 'test.jpg',
        'device-asset-id': 'test-asset',
        'file-created-at': new Date().toISOString(),
        'file-modified-at': new Date().toISOString(),
      });

      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(
        body,
        ['x-immich-asset-data', 'deviceId'],
        'Invalid input: expected string, received undefined',
      );
    });

    it('should validate filename is required in asset data', async () => {
      const assetData = serializeDictionary({
        'device-asset-id': 'test-asset',
        'device-id': 'test-device',
        'file-created-at': new Date().toISOString(),
        'file-modified-at': new Date().toISOString(),
      });

      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(
        body,
        ['x-immich-asset-data', 'filename'],
        'Invalid input: expected string, received undefined',
      );
    });

    it('should percent-decode the filename from the asset data', async () => {
      // The client percent-encodes non-ASCII filenames so the sf-string stays
      // ASCII; the server must decode them back to the real name.
      const assetData = makeAssetData({ filename: 'photo_%C3%A9t%C3%A9.jpg' });

      await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(service.startUpload).toHaveBeenCalledTimes(1);
      const dto = service.startUpload.mock.calls[0][3];
      expect(dto.assetData.filename).toBe('photo_été.jpg');
    });

    // Like the legacy upload, the asset data may carry a visibility.
    it('should pass the visibility from the asset data', async () => {
      await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData({ visibility: 'hidden' }))
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(service.startUpload).toHaveBeenCalledTimes(1);
      expect(service.startUpload.mock.calls[0][3].assetData.visibility).toBe('hidden');
    });

    it('should leave the visibility undefined when the asset data has none', async () => {
      await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(service.startUpload).toHaveBeenCalledTimes(1);
      expect(service.startUpload.mock.calls[0][3].assetData.visibility).toBeUndefined();
    });

    it('should reject a visibility that is not an option', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData({ visibility: 'not-an-option' }))
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(
        body,
        ['x-immich-asset-data', 'visibility'],
        expect.stringContaining('Invalid option: expected one of'),
      );
    });

    it('should accept Upload-Incomplete header for version 3', async () => {
      const { body, status } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '3')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Incomplete', '?0')
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(body).toEqual({});
      expect(status).not.toBe(400);
    });

    it('should validate Upload-Complete is a boolean structured field', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', 'true')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-complete'], 'upload-complete must be a structured boolean value');
    });

    it('should validate Upload-Length is a positive integer', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '-100')
        .send(buffer);

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-length'], 'Too small: expected number to be >=1');
    });
  });

  describe('PATCH /upload/:id', () => {
    const uploadId = factory.uuid();

    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).patch(`/upload/${uploadId}`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require Upload-Draft-Interop-Version header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?1')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-draft-interop-version'], 'Invalid input: expected number, received NaN');
    });

    it('should require Upload-Offset header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Complete', '?1')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-offset'], 'Invalid input: expected number, received NaN');
    });

    it('should require Upload-Complete header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/partial-upload')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-complete'], 'is required');
    });

    it('should validate UUID parameter', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch('/upload/invalid-uuid')
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?0')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expect(body).toEqual(
        expect.objectContaining({
          errors: expect.arrayContaining([expect.objectContaining({ message: 'Invalid UUID', path: ['id'] })]),
        }),
      );
    });

    it('should validate Upload-Offset is a non-negative integer', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '-50')
        .set('Upload-Complete', '?0')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-offset'], 'Too small: expected number to be >=0');
    });

    it('should require Content-Type: application/partial-upload for version >= 6', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '6')
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?0')
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('test'));

      expect(status).toBe(400);
      expectValidationIssue(body, ['content-type'], 'must be equal to application/partial-upload');
    });

    it('should allow other Content-Type for version < 6', async () => {
      const { body } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '3')
        .set('Upload-Offset', '0')
        .set('Upload-Incomplete', '?1')
        .set('Content-Type', 'application/octet-stream')
        .send();

      // Will fail for other reasons, but not content-type validation
      expect(body).not.toEqual(
        expect.objectContaining({
          message: expect.arrayContaining([expect.stringContaining('contentType')]),
        }),
      );
    });

    it('should accept Upload-Incomplete header for version 3', async () => {
      const { status } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '3')
        .set('Upload-Offset', '0')
        .set('Upload-Incomplete', '?1')
        .send();

      // Should not fail validation
      expect(status).not.toBe(400);
    });
  });

  describe('POST /upload/:id/truncate', () => {
    const uploadId = factory.uuid();
    const truncateHeaders = { 'Upload-Offset': '64', 'X-Immich-Upload-Expected-Offset': '100' };

    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).post(`/upload/${uploadId}/truncate`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require Upload-Offset header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post(`/upload/${uploadId}/truncate`)
        .set('X-Immich-Upload-Expected-Offset', '100');

      expect(status).toBe(400);
      expectValidationIssue(body, ['upload-offset'], 'Invalid input: expected number, received NaN');
    });

    it('should require X-Immich-Upload-Expected-Offset header', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .post(`/upload/${uploadId}/truncate`)
        .set('Upload-Offset', '64');

      expect(status).toBe(400);
      expectValidationIssue(body, ['x-immich-upload-expected-offset'], 'Invalid input: expected number, received NaN');
    });

    it('should pass the target and expected offsets to the service', async () => {
      const { status } = await request(ctx.getHttpServer()).post(`/upload/${uploadId}/truncate`).set(truncateHeaders);

      expect(status).toBe(204);
      expect(service.truncateUpload).toHaveBeenCalledWith(undefined, expect.anything(), uploadId, {
        target: 64,
        expected: 100,
      });
    });

    it('should validate UUID parameter', async () => {
      const { status } = await request(ctx.getHttpServer()).post('/upload/invalid-uuid/truncate').set(truncateHeaders);

      expect(status).toBe(400);
    });
  });

  describe('DELETE /upload/:id', () => {
    const uploadId = factory.uuid();

    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).delete(`/upload/${uploadId}`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should validate UUID parameter', async () => {
      const { status, body } = await request(ctx.getHttpServer()).delete('/upload/invalid-uuid');

      expect(status).toBe(400);
      expect(body).toEqual(
        expect.objectContaining({
          errors: expect.arrayContaining([expect.objectContaining({ message: 'Invalid UUID', path: ['id'] })]),
        }),
      );
    });
  });

  describe('OPTIONS /upload', () => {
    it('should answer the supported options with 204 without an interop version', async () => {
      const { status, headers } = await request(ctx.getHttpServer()).options('/upload');

      expect(status).toBe(204);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it('should answer the supported options with 200 when the request carries an interop version', async () => {
      const { status, headers, text } = await request(ctx.getHttpServer())
        .options('/upload')
        .set('Upload-Draft-Interop-Version', '3');

      expect(status).toBe(200);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
      expect(text).toBe('');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), '3');
    });
  });

  describe('OPTIONS /upload/:id', () => {
    const uploadId = factory.uuid();

    it('should answer the supported options without authentication', async () => {
      const { status, headers } = await request(ctx.getHttpServer()).options(`/upload/${uploadId}`);

      expect(status).toBe(204);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it('should answer 200 when the request carries an interop version', async () => {
      const { status, headers, text } = await request(ctx.getHttpServer())
        .options(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '3');

      expect(status).toBe(200);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
      expect(text).toBe('');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), '3');
    });

    it('should validate UUID parameter', async () => {
      const { status } = await request(ctx.getHttpServer()).options('/upload/invalid-uuid');

      expect(status).toBe(400);
    });
  });

  describe('OPTIONS /upload/:id/truncate', () => {
    const uploadId = factory.uuid();

    it('should answer the supported options without authentication', async () => {
      const { status, headers } = await request(ctx.getHttpServer()).options(`/upload/${uploadId}/truncate`);

      expect(status).toBe(204);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it('should answer 200 when the request carries an interop version', async () => {
      const { status, text } = await request(ctx.getHttpServer())
        .options(`/upload/${uploadId}/truncate`)
        .set('Upload-Draft-Interop-Version', '3');

      expect(status).toBe(200);
      expect(text).toBe('');
      expect(service.getUploadOptions).toHaveBeenCalledWith(expect.anything(), '3');
    });

    it('should validate UUID parameter', async () => {
      const { status } = await request(ctx.getHttpServer()).options('/upload/invalid-uuid/truncate');

      expect(status).toBe(400);
    });
  });

  describe('HEAD /upload/:id', () => {
    const uploadId = factory.uuid();

    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).head(`/upload/${uploadId}`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require Upload-Draft-Interop-Version header', async () => {
      const { status } = await request(ctx.getHttpServer()).head(`/upload/${uploadId}`);

      expect(status).toBe(400);
    });

    it('should validate UUID parameter', async () => {
      const { status } = await request(ctx.getHttpServer())
        .head('/upload/invalid-uuid')
        .set('Upload-Draft-Interop-Version', '8');

      expect(status).toBe(400);
    });
  });

  // The two 503 answers of the upload lock tell the client when to ask again. The service is mocked and fails the way
  // the lock fails; the answer is written by the real exception filter.
  describe('Retry-After', () => {
    const uploadId = factory.uuid();
    const retryAfter = String(UPLOAD_RETRY_AFTER_SECONDS);
    // An app of its own, with two of the interceptors that app.module.ts puts around every route: on a
    // real server an error passes them on its way to the exception filter.
    let app: ControllerContext;

    beforeAll(async () => {
      app = await controllerSetup(AssetUploadController, [
        { provide: AssetUploadService, useValue: service },
        // The upload interceptor counts the lock refusals.
        { provide: TelemetryRepository, useValue: newTelemetryRepositoryMock() },
        { provide: UploadTelemetryRepository, useValue: newUploadTelemetryRepositoryMock() },
        { provide: UploadTelemetryRepository, useValue: newUploadTelemetryRepositoryMock() },
        { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
        { provide: APP_INTERCEPTOR, useClass: ErrorInterceptor },
      ]);
      return () => app.close();
    });

    const routes = [
      {
        route: 'POST /upload',
        fail: (error: Error) => service.startUpload.mockRejectedValue(error),
        send: () =>
          request(app.getHttpServer())
            .post('/upload')
            .set('Upload-Draft-Interop-Version', '8')
            .set('X-Immich-Asset-Data', makeAssetData())
            .set('Repr-Digest', checksum)
            .set('Upload-Complete', '?1')
            .set('Upload-Length', '1024')
            .send(buffer),
      },
      {
        route: 'PATCH /upload/:id',
        fail: (error: Error) => service.resumeUpload.mockRejectedValue(error),
        send: () =>
          request(app.getHttpServer())
            .patch(`/upload/${uploadId}`)
            .set('Upload-Draft-Interop-Version', '8')
            .set('Upload-Offset', '0')
            .set('Upload-Complete', '?1')
            .set('Content-Type', 'application/partial-upload')
            .send(buffer),
      },
      {
        route: 'HEAD /upload/:id',
        fail: (error: Error) => service.getUploadStatus.mockRejectedValue(error),
        send: () => request(app.getHttpServer()).head(`/upload/${uploadId}`).set('Upload-Draft-Interop-Version', '8'),
      },
      {
        route: 'DELETE /upload/:id',
        fail: (error: Error) => service.cancelUpload.mockRejectedValue(error),
        send: () => request(app.getHttpServer()).delete(`/upload/${uploadId}`),
      },
    ];

    const errors = [
      {
        cause: 'the lock timeout',
        message: 'Upload is busy, try again later',
        // This error is raised in AssetUploadRepository.acquireUuidLock, which needs a database; the medium spec of the
        // repository shows that it is this class with this text.
        create: () => Promise.resolve(new ServiceUnavailableException('Upload is busy, try again later')),
      },
      {
        cause: 'the upload limit',
        message: 'Too many uploads are running, try again later',
        // The real error of the upload limit: a limit of 0 turns every caller away.
        create: () => createUploadLockLimit(0)(() => Promise.resolve()).catch((error: unknown) => error),
      },
    ];

    describe.each(errors)('with the 503 of $cause', ({ message, create }) => {
      it.each(routes)('should be sent by $route, status and body as before', async ({ route, fail, send }) => {
        fail((await create()) as Error);

        const { status, body, headers } = await send();

        expect(status).toBe(503);
        expect(body).toEqual(route.startsWith('HEAD') ? {} : { message });
        expect(headers['retry-after']).toBe(retryAfter);
      });
    });

    it('should not be sent with another error', async () => {
      service.cancelUpload.mockRejectedValue(new BadRequestException('Quota has been exceeded!'));

      const { status, body, headers } = await request(app.getHttpServer()).delete(`/upload/${uploadId}`);

      expect(status).toBe(400);
      expect(body).toEqual({ message: 'Quota has been exceeded!' });
      expect(headers['retry-after']).toBeUndefined();
    });

    it('should not be sent with an answer of the service', async () => {
      const { status, headers } = await request(app.getHttpServer()).delete(`/upload/${uploadId}`);

      expect(status).toBe(200);
      expect(headers['retry-after']).toBeUndefined();
    });
  });
});
