import { SystemConfigService } from 'src/services/system-config.service.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

// The resumable upload's settings (`backup.upload`) go through Immich's layered config like any other: each one has
// its own default, stored value and environment variable. Kept apart from Immich's own system-config.service.spec.ts,
// so that a rebase never has to merge the two.

describe(SystemConfigService.name, () => {
  let sut: SystemConfigService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(SystemConfigService));
  });

  it('should default every upload setting', async () => {
    const config = await sut.getAdminConfig();

    expect(config.backup.upload).toEqual({
      maxAgeHours: 72,
      maxAppendSize: 104_857_600,
      requestIdleTimeoutMs: 30_000,
      resumeRecover: true,
    });
    expect(config.nightlyTasks.removeStaleUploads).toBe(true);
  });

  it('should apply one stored upload setting and default the others', async () => {
    mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { maxAppendSize: 2 } } });

    const config = await sut.getAdminConfig();

    expect(config.backup.upload).toEqual({
      maxAgeHours: 72,
      maxAppendSize: 2,
      requestIdleTimeoutMs: 30_000,
      resumeRecover: true,
    });
  });

  // A config row stored before resumeRecover existed still loads, with recovery on.
  it('should keep recovery on for a stored row written before the setting existed', async () => {
    mocks.systemMetadata.get.mockResolvedValue({
      backup: { upload: { maxAgeHours: 24, maxAppendSize: 104_857_600, requestIdleTimeoutMs: 30_000 } },
    });

    const config = await sut.getAdminConfig();

    expect(config.backup.upload.maxAgeHours).toBe(24);
    expect(config.backup.upload.resumeRecover).toBe(true);
  });

  it('should keep a stored false for recovery', async () => {
    mocks.systemMetadata.get.mockResolvedValue({ backup: { upload: { resumeRecover: false } } });

    const config = await sut.getAdminConfig();

    expect(config.backup.upload.resumeRecover).toBe(false);
  });

  it('should set an upload setting from its own environment variable', async () => {
    mocks.config.getEnv.mockReturnValue(
      mockEnvData({ configOverrides: { IMMICH_CONFIG_BACKUP_UPLOAD_MAX_APPEND_SIZE: '5' } }),
    );

    const config = await sut.getAdminConfig();

    expect(config.backup.upload.maxAppendSize).toBe(5);
    expect(config.backup.upload.maxAgeHours).toBe(72);
  });
});
