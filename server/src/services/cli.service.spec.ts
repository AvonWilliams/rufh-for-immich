import { jwtVerify } from 'jose';
import { describe, it } from 'vitest';
import { MaintenanceAction, SystemMetadataKey } from 'src/enum.js';
import { CliService } from 'src/services/cli.service.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(CliService.name, () => {
  let sut: CliService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(CliService));
  });

  // The `immich-admin rufh-doctor` and `rufh-purge` commands.
  describe('rufh', () => {
    const inUploads = '/media/upload/u1/ab/cd/upload-1.jpg';
    const state = (overrides = {}) => ({
      legacyRecords: 0,
      legacyTable: false,
      forkSchema: true,
      forkTable: true,
      migrations: ['0001-CreateAssetUpload'],
      uploads: [
        { id: 'upload-1', ownerId: 'u1', path: inUploads, size: 10, createdAt: new Date('2026-11-20') },
        { id: 'upload-2', ownerId: 'u1', path: '/etc/passwd', size: 20, createdAt: new Date('2026-11-21') },
      ],
      ...overrides,
    });

    beforeEach(() => {
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ storage: { ...mockEnvData({}).storage, mediaLocation: '/media' } }),
      );
    });

    it('should count the unfinished files that are on disk', async () => {
      mocks.assetUpload.getRufhState.mockResolvedValue(state());
      mocks.storage.checkFileExists.mockImplementation((path: string) => Promise.resolve(path === inUploads));

      await expect(sut.rufhReport()).resolves.toEqual(expect.objectContaining({ presentFiles: 1, legacyRecords: 0 }));
    });

    it('should refuse to purge the old layout', async () => {
      mocks.assetUpload.getRufhState.mockResolvedValue(
        state({ legacyRecords: 4, legacyTable: true, forkSchema: false }),
      );

      await expect(sut.rufhPurge()).rejects.toThrow(/old layout/);
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetUpload.dropRufhSchema).not.toHaveBeenCalled();
    });

    describe('purge', () => {
      const uploads = state().uploads;
      let rows: typeof uploads;

      beforeEach(() => {
        rows = [...uploads];
        mocks.assetUpload.getRufhState.mockImplementation(() => Promise.resolve(state({ uploads: [...rows] })));
        mocks.assetUpload.withUuidLock.mockImplementation((_, callback) => callback());
        mocks.assetUpload.get.mockImplementation((id) => Promise.resolve(rows.find((row) => row.id === id) as any));
        mocks.assetUpload.remove.mockImplementation((id) => {
          rows = rows.filter((row) => row.id !== id);
          return Promise.resolve();
        });
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.assetUpload.dropRufhSchema.mockResolvedValue(true);
      });

      it('should delete only files inside the upload folder, then drop the schema', async () => {
        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 2, filesRemoved: 1, skipped: ['/etc/passwd'] });
        expect(mocks.storage.unlink).toHaveBeenCalledTimes(1);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(inUploads);
        expect(mocks.assetUpload.dropRufhSchema).toHaveBeenCalledWith(['upload-2']);
      });

      it('should keep the file of an upload that completes before its turn', async () => {
        mocks.assetUpload.withUuidLock.mockImplementation((id, callback) => {
          rows = rows.filter((row) => row.id !== id);
          return callback();
        });

        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 0, filesRemoved: 0, skipped: [] });
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('should stop and remove nothing when an upload is locked', async () => {
        mocks.assetUpload.withUuidLock.mockRejectedValue(new Error('Upload is busy'));

        await expect(sut.rufhPurge()).rejects.toThrow('Upload is busy');
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.assetUpload.remove).not.toHaveBeenCalled();
        expect(mocks.assetUpload.dropRufhSchema).not.toHaveBeenCalled();
      });

      it('should also remove an upload that starts during the purge', async () => {
        const late = { ...uploads[0], id: 'upload-3', path: '/media/upload/u1/ab/cd/upload-3.jpg' };
        mocks.assetUpload.dropRufhSchema.mockImplementationOnce(() => {
          rows.push(late);
          return Promise.resolve(false);
        });

        await expect(sut.rufhPurge()).resolves.toEqual({ uploads: 3, filesRemoved: 2, skipped: ['/etc/passwd'] });
        expect(mocks.storage.unlink).toHaveBeenCalledWith(late.path);
      });

      it('should not count a file that is not on disk', async () => {
        mocks.storage.checkFileExists.mockResolvedValue(false);

        await expect(sut.rufhPurge()).resolves.toEqual(expect.objectContaining({ filesRemoved: 0 }));
      });
    });
  });

  describe('listUsers', () => {
    it('should list users', async () => {
      mocks.user.getList.mockResolvedValue([UserFactory.create({ isAdmin: true })]);
      await expect(sut.listUsers()).resolves.toEqual([expect.objectContaining({ isAdmin: true })]);
      expect(mocks.user.getList).toHaveBeenCalledWith({ withDeleted: true });
    });
  });

  describe('resetAdminPassword', () => {
    it('should only work when there is an admin account', async () => {
      mocks.user.getAdmin.mockResolvedValue(void 0);
      const ask = vitest.fn().mockResolvedValue('new-password');

      await expect(sut.resetAdminPassword(ask)).rejects.toThrowError('Admin account does not exist');

      expect(ask).not.toHaveBeenCalled();
    });

    it('should default to a random password', async () => {
      const admin = UserFactory.create({ isAdmin: true });

      mocks.user.getAdmin.mockResolvedValue(admin);
      mocks.user.update.mockResolvedValue(UserFactory.create({ isAdmin: true }));

      const ask = vitest.fn().mockResolvedValue({ newPassword: undefined, invalidateSessions: false });

      const response = await sut.resetAdminPassword(ask);

      const [id, update] = mocks.user.update.mock.calls[0];

      expect(response.provided).toBe(false);
      expect(ask).toHaveBeenCalled();
      expect(id).toEqual(admin.id);
      expect(update.password).toBeDefined();
      expect(mocks.session.invalidateAll).not.toHaveBeenCalled();
    });

    it('should use the supplied password', async () => {
      const admin = UserFactory.create({ isAdmin: true });

      mocks.user.getAdmin.mockResolvedValue(admin);
      mocks.user.update.mockResolvedValue(admin);

      const ask = vitest.fn().mockResolvedValue({ newPassword: 'new-password', invalidateSessions: false });

      const response = await sut.resetAdminPassword(ask);

      const [id, update] = mocks.user.update.mock.calls[0];

      expect(response.provided).toBe(true);
      expect(ask).toHaveBeenCalled();
      expect(id).toEqual(admin.id);
      expect(update.password).toBeDefined();
    });

    it('should invalidate existing sessions when requested', async () => {
      const admin = UserFactory.create({ isAdmin: true });

      mocks.user.getAdmin.mockResolvedValue(admin);
      mocks.user.update.mockResolvedValue(admin);
      mocks.session.invalidateAll.mockResolvedValue(void 0);

      const ask = vitest.fn().mockResolvedValue({ newPassword: 'new-password', invalidateSessions: true });

      await sut.resetAdminPassword(ask);

      expect(mocks.session.invalidateAll).toHaveBeenCalledWith({ userId: admin.id });
    });
  });

  describe('disablePasswordLogin', () => {
    it('should disable password login', async () => {
      await sut.disablePasswordLogin();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith('system-config', { passwordLogin: { enabled: false } });
    });
  });

  describe('enablePasswordLogin', () => {
    it('should enable password login', async () => {
      await sut.enablePasswordLogin();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith('system-config', {});
    });
  });

  describe('disableMaintenanceMode', () => {
    it('should not do anything if not in maintenance mode', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ isMaintenanceMode: false });
      await expect(sut.disableMaintenanceMode()).resolves.toEqual({
        alreadyDisabled: true,
      });

      expect(mocks.app.sendOneShotAppRestart).toHaveBeenCalledTimes(0);
      expect(mocks.systemMetadata.set).toHaveBeenCalledTimes(0);
      expect(mocks.event.emit).toHaveBeenCalledTimes(0);
    });

    it('should disable maintenance mode', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        isMaintenanceMode: true,
        secret: 'secret',
        action: {
          action: MaintenanceAction.Start,
        },
      });

      await expect(sut.disableMaintenanceMode()).resolves.toEqual({
        alreadyDisabled: false,
      });

      expect(mocks.app.sendOneShotAppRestart).toHaveBeenCalled();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MaintenanceMode, {
        isMaintenanceMode: false,
      });
    });
  });

  describe('enableMaintenanceMode', () => {
    it('should not do anything if in maintenance mode', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        isMaintenanceMode: true,
        secret: 'secret',
        action: {
          action: MaintenanceAction.Start,
        },
      });

      await expect(sut.enableMaintenanceMode()).resolves.toEqual(
        expect.objectContaining({
          alreadyEnabled: true,
        }),
      );

      expect(mocks.app.sendOneShotAppRestart).toHaveBeenCalledTimes(0);
      expect(mocks.systemMetadata.set).toHaveBeenCalledTimes(0);
      expect(mocks.event.emit).toHaveBeenCalledTimes(0);
    });

    it('should enable maintenance mode', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ isMaintenanceMode: false });
      await expect(sut.enableMaintenanceMode()).resolves.toEqual(
        expect.objectContaining({
          alreadyEnabled: false,
        }),
      );

      expect(mocks.app.sendOneShotAppRestart).toHaveBeenCalled();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MaintenanceMode, {
        isMaintenanceMode: true,
        secret: expect.stringMatching(/^\w{128}$/),
        action: {
          action: 'start',
        },
      });
    });

    const RE_LOGIN_URL = /https:\/\/my.immich.app\/maintenance\?token=([A-Za-z0-9-_]*\.[A-Za-z0-9-_]*\.[A-Za-z0-9-_]*)/;

    it('should return a valid login URL', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        isMaintenanceMode: true,
        secret: 'secret',
        action: {
          action: MaintenanceAction.Start,
        },
      });

      const result = await sut.enableMaintenanceMode();

      expect(result).toEqual(
        expect.objectContaining({
          authUrl: expect.stringMatching(RE_LOGIN_URL),
          alreadyEnabled: true,
        }),
      );

      const token = RE_LOGIN_URL.exec(result.authUrl)![1];

      await expect(jwtVerify(token, new TextEncoder().encode('secret'))).resolves.toEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            username: 'cli-admin',
          }),
        }),
      );
    });
  });

  describe('disableOAuthLogin', () => {
    it('should disable oauth login', async () => {
      await sut.disableOAuthLogin();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith('system-config', {});
    });
  });

  describe('enableOAuthLogin', () => {
    it('should enable oauth login', async () => {
      await sut.enableOAuthLogin();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith('system-config', { oauth: { enabled: true } });
    });
  });
});
