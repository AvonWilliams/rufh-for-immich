import { serverVersion } from 'src/constants.js';
import { BaseService } from 'src/services/base.service.js';
import { RUFH_RELEASE_CHECK_STATE, checkRufhRelease, isNewerRufhRelease } from 'src/utils/rufh-release.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

// The fork announces its own releases: the latest stable release of AvonWilliams/rufh-for-immich, compared with the
// release tag this image was built from, as release numbers.

const githubAnswer = (release: Record<string, unknown>, status = 200) =>
  vitest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(release, { status }));

describe('isNewerRufhRelease', () => {
  it.each([
    ['rufh-rc31-5', 'rufh-v31', true],
    ['rufh-rc31-5', 'rufh-v32', true],
    ['rufh-rc31-5', 'rufh-v30', false],
    ['rufh-v30', 'rufh-v31', true],
    ['rufh-v31', 'rufh-v31', false],
    ['rufh-v31', 'rufh-v30', false],
    ['rufh-v31', 'rufh-rc32-1', false],
    ['rufh-staging-14', 'rufh-v99', false],
    ['main', 'rufh-v99', false],
    [undefined, 'rufh-v99', false],
    ['rufh-v31', 'v3.5.0', false],
  ])('server %s, latest %s: %s', (server, latest, expected) => {
    expect(isNewerRufhRelease(server, latest)).toBe(expected);
  });
});

describe('checkRufhRelease', () => {
  let mocks: ServiceMocks;
  const check = () =>
    checkRufhRelease(
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.websocket as never,
      mocks.logger as never,
    );

  beforeEach(() => {
    ({ mocks } = newTestService(BaseService));
    mocks.config.getEnv.mockReturnValue(mockEnvData({ buildMetadata: { sourceRef: 'rufh-rc31-5' } }));
  });

  afterEach(() => vitest.restoreAllMocks());

  it('should announce a newer release with its name and a link to it on the fork repository', async () => {
    const fetch = githubAnswer({
      tag_name: 'rufh-v31',
      name: 'RUFH for Immich rufh-v31',
      html_url: 'https://github.com/immich-app/immich/releases/tag/v9.9.9',
      draft: false,
      prerelease: false,
    });

    await check();

    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/AvonWilliams/rufh-for-immich/releases/latest',
      expect.anything(),
    );
    const event = {
      checkedAt: expect.any(String),
      serverRelease: 'rufh-rc31-5',
      releaseTag: 'rufh-v31',
      releaseName: 'RUFH for Immich rufh-v31',
      releaseUrl: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
    };
    expect(mocks.websocket.clientBroadcast).toHaveBeenCalledWith('on_new_rufh_release', event);
    expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RUFH_RELEASE_CHECK_STATE, {
      checkedAt: expect.any(String),
      release: event,
    });
  });

  it('should announce nothing when the latest release is not newer', async () => {
    githubAnswer({ tag_name: 'rufh-v30', name: 'rufh-v30', draft: false, prerelease: false });

    await check();

    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
    expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RUFH_RELEASE_CHECK_STATE, { checkedAt: expect.any(String) });
  });

  it('should never count a draft or a pre-release', async () => {
    githubAnswer({ tag_name: 'rufh-v32', name: 'rufh-v32', draft: false, prerelease: true });

    await check();

    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it('should not contact GitHub when this image has no release tag', async () => {
    mocks.config.getEnv.mockReturnValue(mockEnvData({ buildMetadata: { sourceRef: 'main' } }));
    const fetch = githubAnswer({ tag_name: 'rufh-v99', draft: false, prerelease: false });

    await check();

    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it("should give Immich's check this server's own version, so it never announces an Immich release", async () => {
    githubAnswer({ tag_name: 'rufh-v31', name: 'rufh-v31', draft: false, prerelease: false });

    await expect(check()).resolves.toEqual({ version: `v${serverVersion}`, published_at: expect.any(String) });
  });

  it('should fail when GitHub does not answer, so the check counts as failed', async () => {
    githubAnswer({ message: 'rate limited' }, 403);

    await expect(check()).rejects.toThrow();
    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });
});
