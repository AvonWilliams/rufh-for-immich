import { Kysely } from 'kysely';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { UploadStorageRepository } from 'src/repositories/upload-storage.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetUploadService } from 'src/services/asset-upload.service.js';
import { BASE_SERVICE_DEPENDENCIES, BaseService } from 'src/services/base.service.js';
import {
  newMediumAssetUploadRepository,
  newUploadStorageRepositoryMock,
  newUploadTelemetryRepositoryMock,
} from 'test/asset-upload.utils.js';
import { newMediumService } from 'test/medium.factory.js';

type Dependency = (typeof BASE_SERVICE_DEPENDENCIES)[number];

// Immich's newMediumService builds BaseService subclasses only. This builds the upload service from the same medium
// test context: a repository listed in `real` is the context's real one, one listed in `mock` is the context's mock (so
// `ctx.getMock` reaches it), and an unlisted one is undefined, as newMediumService does. The upload repository is
// always real and is returned as `uploads`.
export const newMediumAssetUploadService = (options: {
  database: Kysely<DB>;
  real: Dependency[];
  mock: Dependency[];
}) => {
  const { ctx } = newMediumService(BaseService, options);
  const pick = (key: Dependency) => {
    if (options.mock.includes(key)) {
      return ctx.getMock(key);
    }
    if (options.real.includes(key)) {
      return ctx.get(key);
    }
  };
  const uploads = newMediumAssetUploadRepository(options.database);
  // The upload file operations follow Immich's StorageRepository: real when it is real, a mock when it is mocked.
  const uploadStorage = options.mock.includes(StorageRepository)
    ? newUploadStorageRepositoryMock()
    : new UploadStorageRepository();
  const sut = new AssetUploadService(
    pick(LoggingRepository) as never,
    pick(AccessRepository) as never,
    pick(AlbumRepository) as never,
    pick(AssetRepository) as never,
    uploads,
    pick(ConfigRepository) as never,
    pick(CryptoRepository) as never,
    pick(EventRepository) as never,
    pick(JobRepository) as never,
    pick(SharedLinkRepository) as never,
    pick(StorageRepository) as never,
    pick(SystemMetadataRepository) as never,
    pick(TelemetryRepository) as never,
    uploadStorage as never,
    newUploadTelemetryRepositoryMock() as never,
    pick(WebsocketRepository) as never,
  );
  return { sut, ctx, uploads, uploadStorage: uploadStorage as ReturnType<typeof newUploadStorageRepositoryMock> };
};
