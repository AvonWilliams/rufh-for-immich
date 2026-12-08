import { serverVersion } from 'src/constants.js';
import { ReleaseChannel, SystemMetadataKey } from 'src/enum.js';
import { RufhReleaseService } from 'src/services/rufh-release.service.js';
import { RUFH_RELEASE_CHECK_STATE } from 'src/utils/rufh-release.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const release = {
  checkedAt: '2026-12-08T12:00:00.000Z',
  serverRelease: 'rufh-rc31-5',
  releaseTag: 'rufh-v31',
  releaseName: 'rufh-v31',
  releaseUrl: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
};

describe(RufhReleaseService.name, () => {
  let sut: RufhReleaseService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(RufhReleaseService));
    mocks.config.getEnv.mockReturnValue(mockEnvData({ buildMetadata: { sourceRef: 'rufh-rc31-5' } }));
  });

  describe('onWebsocketConnection', () => {
    const stored = (found: typeof release, channel = ReleaseChannel.Stable) =>
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          key === (RUFH_RELEASE_CHECK_STATE as never)
            ? ({ checkedAt: found.checkedAt, release: found } as any)
            : ({ newVersionCheck: { enabled: true, channel } } as any),
        ),
      );

    it('should send a newer fork release to the client that connects', async () => {
      stored(release);

      await sut.onWebsocketConnection({ userId: 'user-1' });

      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_new_rufh_release', 'user-1', release);
    });

    // The last check may have run on an older image, or failed since: what it found is sent only while still newer.
    it.each(['rufh-v31', 'rufh-v32', 'main'])(
      'should send nothing when this server, built from %s, is not older than the stored release',
      async (sourceRef) => {
        mocks.config.getEnv.mockReturnValue(mockEnvData({ buildMetadata: { sourceRef } }));
        stored(release);

        await sut.onWebsocketConnection({ userId: 'user-1' });

        expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
      },
    );

    it.each([
      [ReleaseChannel.ReleaseCandidate, true],
      [ReleaseChannel.Stable, false],
    ])('should send a stored pre-release on the %s channel: %s', async (channel, sent) => {
      const candidate = { ...release, releaseTag: 'rufh-rc31-6', releaseName: 'rufh-rc31-6' };
      stored(candidate, channel);

      await sut.onWebsocketConnection({ userId: 'user-1' });

      expect(mocks.websocket.clientSend).toHaveBeenCalledTimes(sent ? 1 : 0);
    });

    it('should send nothing when no newer release was found', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);

      await sut.onWebsocketConnection({ userId: 'user-1' });

      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });

    it("should send nothing when Immich's version check is turned off", async () => {
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          key === SystemMetadataKey.SystemConfig
            ? ({ newVersionCheck: { enabled: false } } as any)
            : ({ checkedAt: release.checkedAt, release } as any),
        ),
      );

      await sut.onWebsocketConnection({ userId: 'user-1' });

      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });
  });

  // A standard server records the Immich release it found; Immich sends that to every client that connects, so the
  // official app would announce it. The fork records its own version there instead.
  describe('onBootstrap', () => {
    it('should replace an Immich release a standard server recorded with this server version', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ checkedAt: '2026-12-01T00:00:00.000Z', releaseVersion: 'v3.5.0' });

      await sut.onBootstrap();

      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.VersionCheckState, {
        checkedAt: '2026-12-01T00:00:00.000Z',
        releaseVersion: `v${serverVersion}`,
      });
    });

    it('should leave the record alone when it already names this server version, or there is none', async () => {
      mocks.systemMetadata.get.mockResolvedValueOnce({ checkedAt: 'x', releaseVersion: `v${serverVersion}` });
      await sut.onBootstrap();
      mocks.systemMetadata.get.mockResolvedValueOnce(null);
      await sut.onBootstrap();

      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });
  });
});
