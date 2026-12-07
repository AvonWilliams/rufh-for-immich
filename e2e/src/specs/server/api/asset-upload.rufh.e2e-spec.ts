import { getMyUser, LoginResponseDto, Permission, SharedLinkType } from '@immich/sdk';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { Socket } from 'socket.io-client';
import { createUserDto } from 'src/fixtures.js';
import { app, asBearerAuth, baseUrl, utils } from 'src/utils.js';
import { serializeDictionary } from 'structured-headers';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Helpers for the recovery truncate route.
async function startIncompleteUpload(owner: LoginResponseDto, total: Buffer, firstPart: Buffer, assetData: string) {
  const response = await request(app)
    .post('/upload')
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .set('Upload-Draft-Interop-Version', '8')
    .set('X-Immich-Asset-Data', assetData)
    .set('Repr-Digest', `sha=:${createHash('sha1').update(total).digest('base64')}:`)
    .set('Upload-Complete', '?0')
    .set('Upload-Length', total.length.toString())
    .send(firstPart);

  expect(response.status).toBe(201);
  return response.headers['location'];
}

const truncateUpload = (token: string, uploadResource: string, target: number, expected: number) =>
  request(baseUrl)
    .post(`${uploadResource}/truncate`)
    .set('Authorization', `Bearer ${token}`)
    .set('Upload-Offset', target.toString())
    .set('X-Immich-Upload-Expected-Offset', expected.toString());

const headUpload = (token: string, uploadResource: string) =>
  request(baseUrl)
    .head(uploadResource)
    .set('Authorization', `Bearer ${token}`)
    .set('Upload-Draft-Interop-Version', '8');

// The same requests through a shared link, which carries the link key instead of a user access token.
const startThroughLink = (key: string, total: Buffer, firstPart: Buffer, assetData: string) =>
  request(app)
    .post(`/upload?key=${key}`)
    .set('Upload-Draft-Interop-Version', '8')
    .set('X-Immich-Asset-Data', assetData)
    .set('Repr-Digest', `sha=:${createHash('sha1').update(total).digest('base64')}:`)
    .set('Upload-Complete', '?0')
    .set('Upload-Length', total.length.toString())
    .send(firstPart);

const headThroughLink = (key: string, uploadResource: string) =>
  request(baseUrl).head(`${uploadResource}?key=${key}`).set('Upload-Draft-Interop-Version', '8');

// An album link, because an individual link with no assets is rejected at creation.
const createUploadLink = async (accessToken: string, email: string) => {
  const owner = await utils.userSetup(accessToken, { ...createUserDto.user1, email });
  const album = await utils.createAlbum(owner.accessToken, { albumName: 'shared link uploads' });
  const link = await utils.createSharedLink(owner.accessToken, {
    type: SharedLinkType.Album,
    albumId: album.id,
    allowUpload: true,
  });
  return { owner, link };
};

// <media>/upload/<owner>/<xx>/<yy>/<file> of an original; the standard upload names the file after an id of its own.
const ownerFolder = (path: string) => dirname(dirname(dirname(path)));

function makeAssetData(overrides?: Partial<Record<string, unknown>>) {
  return serializeDictionary({
    filename: 'test-image.jpg',
    'device-asset-id': 'rufh',
    'device-id': 'test',
    'file-created-at': new Date('2025-01-02T00:00:00Z').toISOString(),
    'file-modified-at': new Date('2025-01-01T00:00:00Z').toISOString(),
    'is-favorite': true,
    'icloud-id': 'example-icloud-id',
    ...overrides,
  });
}

// The fork's cases of the resumable upload routes. They sit apart from asset-upload.e2e-spec.ts (the pull request's
// spec, with the fork's changes to its own cases), so that its file stays close to the pull request. This file repeats
// its setup.
describe('/upload', () => {
  let websocket: Socket;
  let admin: LoginResponseDto;
  let user: LoginResponseDto;
  let quotaUser: LoginResponseDto;

  let assetData: string;

  beforeAll(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup({ onboarding: false });
    websocket = await utils.connectWebsocket(admin.accessToken);
    user = await utils.userSetup(admin.accessToken, createUserDto.user1);
    quotaUser = await utils.userSetup(admin.accessToken, createUserDto.userQuota);
    assetData = makeAssetData();
  });

  afterAll(() => {
    utils.disconnectWebsocket(websocket);
  });

  describe('startUpload', () => {
    describe('over quota', () => {
      // The start below goes over the quota user's 512 bytes because 500 of them are already in use, as the quota
      // test of the pull request's spec leaves them.
      beforeAll(async () => {
        const content = randomBytes(500);
        const { status } = await request(app)
          .post('/upload')
          .set('Authorization', `Bearer ${quotaUser.accessToken}`)
          .set('Upload-Draft-Interop-Version', '8')
          .set('X-Immich-Asset-Data', assetData)
          .set('Repr-Digest', `sha=:${createHash('sha1').update(content).digest('base64')}:`)
          .set('Upload-Complete', '?1')
          .set('Content-Type', 'image/jpeg')
          .set('Upload-Length', '500')
          .send(content);
        expect(status).toBe(200);
      });

      // The refusal is a problem body, and it keeps the message a client that compares the string reads.
      it('should refuse an over-quota start with a problem body', async () => {
        const content = randomBytes(200);

        const { body, headers, status } = await request(app)
          .post('/upload')
          .set('Authorization', `Bearer ${quotaUser.accessToken}`)
          .set('Upload-Draft-Interop-Version', '8')
          .set('X-Immich-Asset-Data', assetData)
          .set('Repr-Digest', `sha=:${createHash('sha1').update(content).digest('base64')}:`)
          .set('Upload-Complete', '?0')
          .set('Content-Type', 'image/jpeg')
          .set('Upload-Length', '200')
          .send(content);

        expect(status).toBe(400);
        expect(headers['content-type']).toBe('application/problem+json; charset=utf-8');
        expect(body).toEqual({
          type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
          title: 'Quota has been exceeded!',
          message: 'Quota has been exceeded!',
        });
      });
    });
  });

  // Keep-on-460 is opt-in and applies only to the completing PATCH.
  describe('checksum mismatch recovery', () => {
    // A fresh quota user, because the shared quotaUser is already at its limit by this point.
    let recoveryQuotaUser: LoginResponseDto;

    beforeAll(async () => {
      recoveryQuotaUser = await utils.userSetup(admin.accessToken, {
        ...createUserDto.userQuota,
        email: 'recovery-quota@immich.cloud',
        quotaSizeInBytes: 4096,
      });
    });

    const startIncomplete = async (owner: LoginResponseDto, total: Buffer, firstPart: Buffer) => {
      const response = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(total).digest('base64')}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', total.length.toString())
        .send(firstPart);

      expect(response.status).toBe(201);
      return response.headers['location'];
    };

    it('should keep the upload and answer the offset when the completing PATCH opted in', async () => {
      const total = randomBytes(2048);
      const corruptTail = Buffer.from(total.subarray(1024));
      corruptTail[0] ^= 0xff;
      const uploadResource = await startIncomplete(user, total, total.subarray(0, 1024));

      const mismatch = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .set('X-Immich-Upload-Resume', '?1')
        .send(corruptTail);

      expect(mismatch.status).toBe(460);
      expect(mismatch.headers['upload-offset']).toBe('2048');
      expect(mismatch.headers['upload-complete']).toBe('?0');
      expect(mismatch.headers['cache-control']).toBe('no-store');
      expect(mismatch.text).toBe('File on server does not match provided checksum');

      const headResponse = await request(baseUrl)
        .head(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8');

      expect(headResponse.status).toBe(204);
      expect(headResponse.headers['upload-offset']).toBe('2048');
      expect(headResponse.headers['upload-complete']).toBe('?0');
    });

    it('should delete the upload when the completing PATCH did not opt in', async () => {
      const total = randomBytes(2048);
      const corruptTail = Buffer.from(total.subarray(1024));
      corruptTail[0] ^= 0xff;
      const uploadResource = await startIncomplete(user, total, total.subarray(0, 1024));

      const mismatch = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(corruptTail);

      expect(mismatch.status).toBe(460);
      expect(mismatch.headers['upload-offset']).toBeUndefined();

      // Polled, because the 460 is sent before `onCancel` finishes, so the first HEAD can still see the row.
      await expect
        .poll(async () => {
          const headResponse = await request(baseUrl)
            .head(uploadResource)
            .set('Authorization', `Bearer ${user.accessToken}`)
            .set('Upload-Draft-Interop-Version', '8');
          return headResponse.status;
        })
        .toBe(404);
    });

    it('should delete the upload on a single-request complete POST', async () => {
      const content = randomBytes(1024);
      // the declared checksum is that of different bytes, so this request completes with a mismatch
      const declaredChecksum = createHash('sha1').update(randomBytes(1024)).digest('base64');
      const { quotaUsageInBytes: quotaBefore } = await getMyUser({
        headers: asBearerAuth(recoveryQuotaUser.accessToken),
      });

      const { status, headers } = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${recoveryQuotaUser.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${declaredChecksum}:`)
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'image/jpeg')
        .set('Upload-Length', content.length.toString())
        .send(content);

      expect(status).toBe(460);
      expect(headers['location']).toBeUndefined();

      // the row and its quota reservation are gone: the legacy delete still releases the reservation. Polled, because
      // the 460 is sent before `onCancel` finishes, so the first read can still see the reservation.
      await expect
        .poll(async () => {
          const { quotaUsageInBytes } = await getMyUser({ headers: asBearerAuth(recoveryQuotaUser.accessToken) });
          return quotaUsageInBytes;
        })
        .toBe(quotaBefore);
    });
  });

  // The recovery truncate route.
  describe('truncateUpload', () => {
    it('should answer 409 with the authoritative offset on a stale expected offset, then accept the retry', async () => {
      const firstPart = randomBytes(1024);
      const total = Buffer.concat([firstPart, randomBytes(1024)]);
      const uploadResource = await startIncompleteUpload(user, total, firstPart, assetData);

      const stale = await truncateUpload(user.accessToken, uploadResource, 512, 1023);

      expect(stale.status).toBe(409);
      expect(stale.headers['upload-offset']).toBe('1024');
      expect(stale.headers['cache-control']).toBe('no-store');
      expect(stale.body).toEqual(
        expect.objectContaining({
          type: 'https://iana.org/assignments/http-problem-types#mismatching-upload-offset',
          'expected-offset': 1024,
          'provided-offset': 1023,
        }),
      );

      const retry = await truncateUpload(user.accessToken, uploadResource, 512, 1024);

      expect(retry.status).toBe(204);
      expect(retry.text).toBe('');
      expect(retry.headers['upload-offset']).toBe('512');
      expect(retry.headers['upload-limit']).toMatch(
        /^min-size=1, max-age=\d+, max-append-size=\d+, resume-recover=\?1, peek=\?1$/,
      );
      expect(retry.headers['cache-control']).toBe('no-store');

      const after = await headUpload(user.accessToken, uploadResource);
      expect(after.status).toBe(204);
      expect(after.headers['upload-offset']).toBe('512');
    });

    it('should answer 204 when the target already equals the current offset', async () => {
      const firstPart = randomBytes(1024);
      const uploadResource = await startIncompleteUpload(user, firstPart, firstPart, assetData);

      const response = await truncateUpload(user.accessToken, uploadResource, 1024, 1024);

      expect(response.status).toBe(204);
      expect(response.headers['upload-offset']).toBe('1024');

      const after = await headUpload(user.accessToken, uploadResource);
      expect(after.status).toBe(204);
      expect(after.headers['upload-offset']).toBe('1024');
    });

    it('should truncate to zero', async () => {
      const firstPart = randomBytes(1024);
      const uploadResource = await startIncompleteUpload(user, firstPart, firstPart, assetData);

      const response = await truncateUpload(user.accessToken, uploadResource, 0, 1024);

      expect(response.status).toBe(204);
      expect(response.headers['upload-offset']).toBe('0');

      const after = await headUpload(user.accessToken, uploadResource);
      expect(after.status).toBe(204);
      expect(after.headers['upload-offset']).toBe('0');
    });

    it('should let the client re-append a clean tail after a kept mismatch', async () => {
      const total = randomBytes(2048);
      const corruptTail = Buffer.from(total.subarray(1024));
      corruptTail[0] ^= 0xff;
      const uploadResource = await startIncompleteUpload(user, total, total.subarray(0, 1024), assetData);

      const mismatch = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .set('X-Immich-Upload-Resume', '?1')
        .send(corruptTail);

      expect(mismatch.status).toBe(460);
      expect(mismatch.headers['upload-offset']).toBe('2048');

      const truncated = await truncateUpload(user.accessToken, uploadResource, 1024, 2048);
      expect(truncated.status).toBe(204);
      expect(truncated.headers['upload-offset']).toBe('1024');

      const retry = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .set('X-Immich-Upload-Resume', '?1')
        .send(total.subarray(1024));

      expect(retry.status).toBe(200);
      expect(retry.body).toEqual({ id: expect.any(String) });

      const downloaded = await utils.downloadAsset(user.accessToken, retry.body.id);
      expect(total.compare(await downloaded.bytes())).toBe(0);
    });

    it('should answer 404 for an upload that does not exist', async () => {
      const response = await request(baseUrl)
        .post(`/api/upload/${randomUUID()}/truncate`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Offset', '0')
        .set('X-Immich-Upload-Expected-Offset', '0');

      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
    });

    it('should answer 400 when the target is past the current offset', async () => {
      const firstPart = randomBytes(1024);
      const uploadResource = await startIncompleteUpload(user, firstPart, firstPart, assetData);

      const response = await truncateUpload(user.accessToken, uploadResource, 1025, 1024);

      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual(
        expect.objectContaining({
          type: 'https://iana.org/assignments/http-problem-types#target-out-of-range',
          target: 1025,
          'current-offset': 1024,
        }),
      );
    });

    it('should answer 400 completed-upload when the id belongs to an asset', async () => {
      const content = randomBytes(1024);
      const upload = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(content).digest('base64')}:`)
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'image/jpeg')
        .set('Upload-Length', content.length.toString())
        .send(content);

      expect(upload.status).toBe(200);

      const response = await request(baseUrl)
        .post(`/api/upload/${upload.body.id}/truncate`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Offset', '0')
        .set('X-Immich-Upload-Expected-Offset', '0');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        expect.objectContaining({
          type: 'https://iana.org/assignments/http-problem-types#completed-upload',
        }),
      );
    });
  });

  // An unfinished upload is not an asset, so the endpoints that standard apps, web and CLI use do not see it. A
  // standard upload of the same file goes through, and the unfinished upload then ends as "completed".
  describe('unfinished upload and the standard upload endpoints', () => {
    it('should not expose an unfinished upload as an asset or as a duplicate', async () => {
      const content = randomBytes(2048);
      const sha1 = createHash('sha1').update(content).digest();
      const startResponse = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', makeAssetData({ filename: 'unfinished.jpg' }))
        .set('Repr-Digest', `sha=:${sha1.toString('base64')}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', '2048')
        .send(content.subarray(0, 1024));
      expect(startResponse.status).toBe(201);
      const uploadResource = startResponse.headers['location'];
      const uploadId = uploadResource.split('/').pop();

      const assetResponse = await request(app)
        .get(`/assets/${uploadId}`)
        .set('Authorization', `Bearer ${user.accessToken}`);
      expect(assetResponse.status).toBe(400);

      const checkResponse = await request(app)
        .post('/assets/bulk-upload-check')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ assets: [{ id: 'local-id', checksum: sha1.toString('hex') }] });
      expect(checkResponse.status).toBe(200);
      expect(checkResponse.body).toEqual({ results: [{ id: 'local-id', action: 'accept' }] });

      const legacyResponse = await request(app)
        .post('/assets')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('x-immich-checksum', sha1.toString('hex'))
        .field('fileCreatedAt', new Date().toISOString())
        .field('fileModifiedAt', new Date().toISOString())
        .attach('assetData', content, 'unfinished.jpg');
      expect(legacyResponse.status).toBe(201);
      expect(legacyResponse.body).toEqual({ id: expect.any(String), status: 'created' });
      expect(legacyResponse.body.id).not.toBe(uploadId);

      const patchResponse = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(content.subarray(1024));
      expect(patchResponse.status).toBe(400);
      expect(patchResponse.body).toEqual({
        type: 'https://iana.org/assignments/http-problem-types#completed-upload',
        title: 'upload is already completed',
      });

      const headResponse = await request(baseUrl)
        .head(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8');
      expect(headResponse.status).toBe(404);
    });
  });

  // An unfinished upload is kept outside the upload folder; the finished one gets the path the standard upload gives.
  describe('where the finished file is stored', () => {
    it('should store a finished resumable upload where the standard upload stores an original', async () => {
      const content = randomBytes(2048);
      const uploadResource = await startIncompleteUpload(user, content, content.subarray(0, 1024), assetData);
      const uploadId: string = uploadResource.replace('/api/upload/', '');

      const patchResponse = await request(baseUrl)
        .patch(uploadResource)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(content.subarray(1024));
      expect(patchResponse.status).toBe(200);

      const resumable = await request(app).get(`/assets/${uploadId}`).set(asBearerAuth(user.accessToken));
      const standard = await utils.createAsset(user.accessToken);
      const original = await request(app).get(`/assets/${standard.id}`).set(asBearerAuth(user.accessToken));
      expect(resumable.body.originalPath).toMatch(`/${uploadId.slice(0, 2)}/${uploadId.slice(2, 4)}/${uploadId}.jpg`);
      expect(ownerFolder(resumable.body.originalPath)).toBe(ownerFolder(original.body.originalPath));
    });
  });

  // Callers that must be refused, end to end: an API key without the upload permission, a guest of a link that was
  // deleted, and a completion repeated on an unchanged kept upload.
  describe('adversarial callers', () => {
    it('should refuse every upload route to an API key without asset.upload, and leave the upload alone', async () => {
      const owner = await utils.userSetup(admin.accessToken, {
        ...createUserDto.user1,
        email: 'link-key-owner@immich.cloud',
      });
      const total = randomBytes(2048);
      const uploadResource = await startIncompleteUpload(owner, total, total.subarray(0, 1024), assetData);
      const { secret } = await utils.createApiKey(owner.accessToken, [Permission.AssetRead]);
      const asKey = (test: request.Test) => test.set('x-api-key', secret).set('Upload-Draft-Interop-Version', '8');

      const start = await asKey(request(app).post('/upload'))
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(randomBytes(16)).digest('base64')}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', '16')
        .send(Buffer.alloc(0));
      const head = await asKey(request(baseUrl).head(uploadResource));
      const patch = await asKey(request(baseUrl).patch(uploadResource))
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(total.subarray(1024));
      const truncate = await asKey(request(baseUrl).post(`${uploadResource}/truncate`))
        .set('Upload-Offset', '512')
        .set('X-Immich-Upload-Expected-Offset', '1024');
      const cancel = await asKey(request(baseUrl).delete(uploadResource));

      expect([start.status, head.status, patch.status, truncate.status, cancel.status]).toEqual([
        403, 403, 403, 403, 403,
      ]);
      const ownerHead = await headUpload(owner.accessToken, uploadResource);
      expect(ownerHead.status).toBe(204);
      expect(ownerHead.headers['upload-offset']).toBe('1024');
    });

    it('should let an API key with asset.upload start an upload', async () => {
      const owner = await utils.userSetup(admin.accessToken, {
        ...createUserDto.user1,
        email: 'link-key-upload@immich.cloud',
      });
      const { secret } = await utils.createApiKey(owner.accessToken, [Permission.AssetUpload]);
      const total = randomBytes(64);

      const start = await request(app)
        .post('/upload')
        .set('x-api-key', secret)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(total).digest('base64')}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', total.length.toString())
        .send(total.subarray(0, 32));

      expect(start.status).toBe(201);
    });

    it('should refuse the guest of a deleted link, and keep the owner in charge of its upload', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-revoked@immich.cloud');
      const total = randomBytes(2048);
      const start = await startThroughLink(link.key, total, total.subarray(0, 1024), assetData);
      expect(start.status).toBe(201);
      const uploadResource = start.headers['location'];

      const removed = await request(app)
        .delete(`/shared-links/${link.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(removed.status).toBe(204);

      const guestHead = await headThroughLink(link.key, uploadResource);
      const guestStart = await startThroughLink(link.key, randomBytes(64), Buffer.alloc(0), assetData);
      expect(guestHead.status).toBe(401);
      expect(guestStart.status).toBe(401);
      const ownerHead = await headUpload(owner.accessToken, uploadResource);
      expect(ownerHead.status).toBe(204);
      expect(ownerHead.headers['upload-offset']).toBe('1024');
    });

    it('should answer a repeated completion of an unchanged kept upload the same way, and keep it', async () => {
      const owner = await utils.userSetup(admin.accessToken, {
        ...createUserDto.user1,
        email: 'link-repeat@immich.cloud',
      });
      const total = randomBytes(4096);
      const wrong = createHash('sha1').update(randomBytes(16)).digest('base64');
      const start = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${wrong}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', total.length.toString())
        .send(total);
      expect(start.status).toBe(201);
      const uploadResource = start.headers['location'];
      const complete = () =>
        request(baseUrl)
          .patch(uploadResource)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .set('Upload-Draft-Interop-Version', '8')
          .set('Upload-Offset', total.length.toString())
          .set('Upload-Complete', '?1')
          .set('x-immich-upload-resume', '?1')
          .set('Content-Type', 'application/partial-upload')
          .send(Buffer.alloc(0));

      const first = await complete();
      const second = await complete();

      expect([first.status, second.status]).toEqual([460, 460]);
      expect(second.headers['upload-offset']).toBe(first.headers['upload-offset']);
      expect(second.headers['upload-offset']).toBe(total.length.toString());
      const head = await headUpload(owner.accessToken, uploadResource);
      expect(head.status).toBe(204);
    });
  });

  // A guest reaches only the uploads its link started, a guest collision with an owner upload carries no address,
  // and one link cannot hold more than ten unfinished uploads. Each test makes its own user, so the per-user and
  // per-link caps cannot leak between tests.
  describe('shared link scope and caps', () => {
    it('should not let a guest reach an owner upload', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-scope-owner@immich.cloud');
      const total = randomBytes(2048);
      const uploadResource = await startIncompleteUpload(owner, total, total.subarray(0, 1024), assetData);

      const guestHead = await headThroughLink(link.key, uploadResource);
      expect(guestHead.status).toBe(404);

      const guestPatch = await request(baseUrl)
        .patch(`${uploadResource}?key=${link.key}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('Upload-Offset', '1024')
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'application/partial-upload')
        .send(total.subarray(1024));
      expect(guestPatch.status).toBe(404);

      const guestDelete = await request(baseUrl).delete(`${uploadResource}?key=${link.key}`);
      expect(guestDelete.status).toBe(404);

      const guestTruncate = await request(baseUrl)
        .post(`${uploadResource}/truncate?key=${link.key}`)
        .set('Upload-Offset', '512')
        .set('X-Immich-Upload-Expected-Offset', '1024');
      expect(guestTruncate.status).toBe(404);

      const ownerHead = await headUpload(owner.accessToken, uploadResource);
      expect(ownerHead.status).toBe(204);
      expect(ownerHead.headers['upload-offset']).toBe('1024');
    });

    it('should let a guest reach its own upload', async () => {
      const { link } = await createUploadLink(admin.accessToken, 'link-scope-guest@immich.cloud');
      const total = randomBytes(2048);
      const start = await startThroughLink(link.key, total, total.subarray(0, 1024), assetData);
      expect(start.status).toBe(201);
      const uploadResource = start.headers['location'];

      const head = await headThroughLink(link.key, uploadResource);
      expect(head.status).toBe(204);
      expect(head.headers['upload-offset']).toBe('1024');

      const cancel = await request(baseUrl).delete(`${uploadResource}?key=${link.key}`);
      expect(cancel.status).toBe(204);
    });

    it('should hide the owner upload from a guest that starts the same checksum', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-collision-owner@immich.cloud');
      const total = randomBytes(2048);
      await startIncompleteUpload(owner, total, total.subarray(0, 1024), assetData);

      const guest = await startThroughLink(link.key, total, total.subarray(0, 1024), assetData);

      expect(guest.status).toBe(409);
      expect(guest.headers['content-type']).toBe('application/problem+json; charset=utf-8');
      expect(guest.body).toEqual({
        type: 'https://iana.org/assignments/http-problem-types#incomplete-upload',
        title: 'an unfinished upload already exists for this file',
      });
      expect(guest.headers['location']).toBeUndefined();
      expect(guest.headers['upload-offset']).toBeUndefined();
    });

    it('should point an owner at the guest upload with the same checksum', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-collision-guest@immich.cloud');
      const total = randomBytes(2048);
      const guestStart = await startThroughLink(link.key, total, total.subarray(0, 1024), assetData);
      expect(guestStart.status).toBe(201);
      const guestLocation = guestStart.headers['location'];

      const ownerStart = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(total).digest('base64')}:`)
        .set('Upload-Complete', '?0')
        .set('Upload-Length', total.length.toString())
        .send(total.subarray(0, 1024));

      expect(ownerStart.status).toBe(409);
      expect(ownerStart.headers['location']).toBe(guestLocation);
      expect(ownerStart.headers['upload-offset']).toBe('1024');
    });

    it('should refuse an eleventh unfinished upload through one link', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-caps@immich.cloud');

      for (let index = 0; index < 10; index++) {
        const total = randomBytes(32);
        const start = await startThroughLink(link.key, total, total.subarray(0, 16), assetData);
        expect(start.status).toBe(201);
      }

      const eleventhTotal = randomBytes(32);
      const eleventh = await startThroughLink(link.key, eleventhTotal, eleventhTotal.subarray(0, 16), assetData);

      expect(eleventh.status).toBe(429);
      expect(eleventh.headers['content-type']).toBe('application/problem+json; charset=utf-8');
      expect(eleventh.headers['retry-after']).toBeUndefined();
      expect(eleventh.body).toEqual({
        type: 'https://iana.org/assignments/http-problem-types#too-many-unfinished-uploads',
        title: 'too many unfinished uploads',
      });

      // The owner's own uploads have their own cap, so a full link does not block them.
      const ownerTotal = randomBytes(32);
      const ownerStart = await startIncompleteUpload(owner, ownerTotal, ownerTotal.subarray(0, 16), assetData);
      expect(ownerStart).toMatch(/^\/api\/upload\/[a-zA-Z0-9-]+$/);
    });

    it('should not answer a guest HEAD for an owner asset outside the link', async () => {
      const { owner, link } = await createUploadLink(admin.accessToken, 'link-completed-asset@immich.cloud');
      const content = randomBytes(1024);
      const completed = await request(app)
        .post('/upload')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Upload-Draft-Interop-Version', '8')
        .set('X-Immich-Asset-Data', assetData)
        .set('Repr-Digest', `sha=:${createHash('sha1').update(content).digest('base64')}:`)
        .set('Upload-Complete', '?1')
        .set('Content-Type', 'image/jpeg')
        .set('Upload-Length', content.length.toString())
        .send(content);
      expect(completed.status).toBe(200);
      expect(completed.body).toEqual(expect.objectContaining({ id: expect.any(String) }));

      const head = await headThroughLink(link.key, `/api/upload/${completed.body.id}`);
      expect(head.status).toBe(404);
    });
  });
});
