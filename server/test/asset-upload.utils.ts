import { Kysely } from 'kysely';
import { Mocked, vitest } from 'vitest';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UploadStorageRepository } from 'src/repositories/upload-storage.repository.js';
import { UploadTelemetryRepository } from 'src/repositories/upload-telemetry.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetUploadCliService } from 'src/services/asset-upload-cli.service.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { RepositoryInterface } from 'src/types.js';
import { AutoMocked, ServiceMocks, automock, getMocks } from 'test/utils.js';

// Test helpers for the fork's upload services. They take their repositories directly, not through Immich's
// BaseService, so Immich's newTestService cannot build them; these build them from the same mocks.

export type UploadServiceMocks = ServiceMocks & {
  assetUpload: AutoMocked<AssetUploadRepository>;
  uploadStorage: Mocked<RepositoryInterface<UploadStorageRepository>>;
  uploadTelemetry: Mocked<RepositoryInterface<UploadTelemetryRepository>>;
};

export const newAssetUploadRepositoryMock = () => {
  // eslint-disable-next-line no-sparse-arrays
  const mock = automock(AssetUploadRepository, { args: [, { setContext: () => {} }], strict: false });
  mock.withUuidLock.mockImplementation((_id, callback) => callback());
  return mock;
};

export const newUploadStorageRepositoryMock = (): Mocked<RepositoryInterface<UploadStorageRepository>> => ({
  createWriteStream: vitest.fn(),
  createOrAppendWriteStream: vitest.fn(),
  syncWriteStream: vitest.fn().mockResolvedValue(undefined),
  truncate: vitest.fn(),
  truncateAndSync: vitest.fn().mockResolvedValue(undefined),
  syncFileHandle: vitest.fn().mockResolvedValue(undefined),
  mkdir: vitest.fn(),
});

export const newUploadTelemetryRepositoryMock = (): Mocked<RepositoryInterface<UploadTelemetryRepository>> => ({
  countFailure: vitest.fn(),
});

export const getUploadMocks = (): UploadServiceMocks => ({
  ...getMocks(),
  assetUpload: newAssetUploadRepositoryMock(),
  uploadStorage: newUploadStorageRepositoryMock(),
  uploadTelemetry: newUploadTelemetryRepositoryMock(),
});

export const newAssetUploadTestService = () => {
  const mocks = getUploadMocks();
  const sut = new AssetUploadService(
    mocks.logger as never,
    mocks.access as never,
    mocks.album as never,
    mocks.asset as never,
    mocks.assetUpload as never,
    mocks.config as never,
    mocks.crypto as never,
    mocks.event as never,
    mocks.job as never,
    mocks.sharedLink as never,
    mocks.storage as never,
    mocks.systemMetadata as never,
    mocks.telemetry as never,
    mocks.uploadStorage as never,
    mocks.uploadTelemetry as never,
    mocks.websocket as never,
  );
  return { sut, mocks };
};

export const newAssetUploadCliTestService = () => {
  const mocks = getUploadMocks();
  const sut = new AssetUploadCliService(mocks.assetUpload as never, mocks.config as never, mocks.storage as never);
  return { sut, mocks };
};

// A real upload repository on a medium test database.
export const newMediumAssetUploadRepository = (database: Kysely<DB>) =>
  new AssetUploadRepository(database, LoggingRepository.create());
