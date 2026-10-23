import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { serializeDictionary } from 'structured-headers';
import request from 'supertest';
import type { Request, Response } from 'express';
import { AssetUploadController } from 'src/controllers/asset-upload.controller.js';
import { ErrorInterceptor } from 'src/middleware/error.interceptor.js';
import { LoggingInterceptor } from 'src/middleware/logging.interceptor.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { createUploadLockLimit } from 'src/utils/upload-limit.js';
import { UPLOAD_RETRY_AFTER_SECONDS } from 'src/utils/upload-retry.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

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
  const service = mockBaseService(AssetUploadService);

  beforeAll(async () => {
    ctx = await controllerSetup(AssetUploadController, [{ provide: AssetUploadService, useValue: service }]);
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
    service.getUploadStatus.mockImplementation((_, res, __, ___) => {
      res.send();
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

  describe('OPTIONS /upload/:id', () => {
    const uploadId = factory.uuid();

    beforeEach(() => {
      service.getUploadOptions.mockImplementation((res) => {
        res
          .status(204)
          .setHeader('Accept-Patch', 'application/partial-upload')
          .setHeader('Upload-Limit', 'min-size=1, max-size=2')
          .send();
        return Promise.resolve();
      });
    });

    it('should answer the supported options without authentication', async () => {
      const { status, headers } = await request(ctx.getHttpServer()).options(`/upload/${uploadId}`);

      expect(status).toBe(204);
      expect(headers['accept-patch']).toBe('application/partial-upload');
      expect(headers['upload-limit']).toBe('min-size=1, max-size=2');
    });

    it('should validate UUID parameter', async () => {
      const { status } = await request(ctx.getHttpServer()).options('/upload/invalid-uuid');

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

  // RUFH-FIX [step 26]: the 30 s socket timeout only guards the time in which the body arrives (issue #10)
  describe('socket timeout', () => {
    const uploadId = factory.uuid();
    type Seen = { atStart?: number; whileReceiving?: number; afterBody?: number; afterFinish?: number };

    // stands for the service: reads the body like `pipe` does and notes what the socket timeout is at each point.
    // Nothing waits for a timer: the value is read from the socket.
    const readBody = async (seen: Seen, req: Readable, res: Response) => {
      const { socket } = req as Request;
      seen.atStart = socket.timeout;
      req.on('data', () => (seen.whileReceiving = socket.timeout));
      await once(req, 'end');
      seen.afterBody = socket.timeout;
      res.send();
    };

    // stands for the service on a route with no request body: notes the socket timeout when the handler runs.
    const noteStart = (seen: Seen, res: Response): Promise<void> => {
      seen.atStart = res.socket?.timeout;
      res.send();
      return Promise.resolve();
    };

    // stands for the service on an early-return path: answers without reading the request body and notes the socket
    // timeout after the response has been flushed. The controller clears the idle timeout on `finish`, so this must
    // read 0, not 30 s, otherwise the armed timeout leaks onto the keep-alive socket. The socket is captured up front
    // because `res.socket` is already gone when `finish` fires.
    const answerEarly = (seen: Seen, res: Response): Promise<void> => {
      const { socket } = res;
      res.once('finish', () => {
        seen.afterFinish = socket?.timeout;
      });
      res.send();
      return Promise.resolve();
    };

    it('should stop when the body of a PATCH has arrived, and not before', async () => {
      const seen: Seen = {};
      service.resumeUpload.mockImplementation((_, req, res) => readBody(seen, req, res));

      const { status } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(buffer);

      expect(status).toBe(200);
      expect(seen).toEqual({ atStart: 30_000, whileReceiving: 30_000, afterBody: 0 });
    });

    it('should stop for a last PATCH without data', async () => {
      const seen: Seen = {};
      service.resumeUpload.mockImplementation((_, req, res) => readBody(seen, req, res));

      const { status } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send();

      expect(status).toBe(200);
      expect(seen).toEqual({ atStart: 30_000, afterBody: 0 });
    });

    it('should stop when the body of a POST has arrived, and not before', async () => {
      const seen: Seen = {};
      service.startUpload.mockImplementation((_, req, res) => readBody(seen, req, res));

      const { status } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(201);
      expect(seen).toEqual({ atStart: 30_000, whileReceiving: 30_000, afterBody: 0 });
    });

    it('should not arm the socket timeout on DELETE (no body)', async () => {
      const seen: Seen = {};
      service.cancelUpload.mockImplementation((_, __, res) => noteStart(seen, res));

      const { status } = await request(ctx.getHttpServer()).delete(`/upload/${uploadId}`);

      expect(status).toBe(200);
      expect(seen.atStart).toBeUndefined();
    });

    it('should not arm the socket timeout on HEAD (no body)', async () => {
      const seen: Seen = {};
      service.getUploadStatus.mockImplementation((_, res) => noteStart(seen, res));

      const { status } = await request(ctx.getHttpServer())
        .head(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8');

      expect(status).toBe(200);
      expect(seen.atStart).toBeUndefined();
    });

    it('should clear the socket timeout when a POST answers early without reading the body', async () => {
      const seen: Seen = {};
      service.startUpload.mockImplementation((_, __, res) => answerEarly(seen, res));

      const { status } = await request(ctx.getHttpServer())
        .post('/upload')
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData())
        .set('Repr-Digest', checksum)
        .set('Upload-Complete', '?1')
        .set('Upload-Length', '1024')
        .send(buffer);

      expect(status).toBe(201);
      expect(seen).toEqual({ afterFinish: 0 });
    });

    it('should clear the socket timeout when a PATCH answers early without reading the body', async () => {
      const seen: Seen = {};
      service.resumeUpload.mockImplementation((_, __, res) => answerEarly(seen, res));

      const { status } = await request(ctx.getHttpServer())
        .patch(`/upload/${uploadId}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '0')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(buffer);

      expect(status).toBe(200);
      expect(seen).toEqual({ afterFinish: 0 });
    });
  });

  // RUFH-FIX [step 31]: the two 503 answers of the upload lock tell the client when to ask again (issue #6). The
  // service is mocked and fails the way the lock fails; the answer is written by the real exception filter.
  describe('Retry-After', () => {
    const uploadId = factory.uuid();
    const retryAfter = String(UPLOAD_RETRY_AFTER_SECONDS);
    // an app of its own, with the two interceptors that app.module.ts puts around every route as well: the error
    // passes them on its way to the exception filter on a real server
    let app: ControllerContext;

    beforeAll(async () => {
      app = await controllerSetup(AssetUploadController, [
        { provide: AssetUploadService, useValue: service },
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
        // made in DatabaseRepository.acquireUuidLock, which needs a database: the medium spec of the repository shows
        // that it is this class with this text
        create: () => Promise.resolve(new ServiceUnavailableException('Upload is busy, try again later')),
      },
      {
        cause: 'the upload limit',
        message: 'Too many uploads are running, try again later',
        // the real error of step 29: a limit of 0 turns every caller away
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
