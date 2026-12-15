import { DateTime } from 'luxon';
import { ReleaseChannel } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { RUFH_RELEASE_CHECK_STATE, checkRufhRelease, isNewerRufhRelease } from 'src/utils/rufh-release.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

// The fork announces its own releases: the latest release of AvonWilliams/rufh-for-immich on Immich's release channel
// (stable releases, or with Release candidate also test pre-releases), compared with the release tag this image was
// built from, as release numbers.

const githubAnswer = (answer: unknown, status = 200) =>
  vitest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(answer, { status }));

const { Stable, ReleaseCandidate } = ReleaseChannel;

describe('isNewerRufhRelease', () => {
  it.each([
    ['rufh-rc31-5', 'rufh-v31', Stable, true],
    ['rufh-rc31-5', 'rufh-v32', Stable, true],
    ['rufh-rc31-5', 'rufh-v30', Stable, false],
    ['rufh-v30', 'rufh-v31', Stable, true],
    ['rufh-v31', 'rufh-v31', Stable, false],
    ['rufh-v31', 'rufh-v30', Stable, false],
    ['rufh-v31', 'rufh-rc32-1', Stable, false],
    ['rufh-rc31-5', 'rufh-rc31-6', Stable, false],
    ['rufh-staging-14', 'rufh-v99', Stable, false],
    ['main', 'rufh-v99', Stable, false],
    [undefined, 'rufh-v99', Stable, false],
    ['rufh-v31', 'v3.5.0', Stable, false],
    ['rufh-v31', 'rufh-rc32-1', ReleaseCandidate, true],
    ['rufh-v31', 'rufh-rc31-9', ReleaseCandidate, false],
    ['rufh-rc31-5', 'rufh-rc31-6', ReleaseCandidate, true],
    ['rufh-rc31-5', 'rufh-rc31-5', ReleaseCandidate, false],
    ['rufh-rc31-5', 'rufh-rc31-4', ReleaseCandidate, false],
    ['rufh-rc31-5', 'rufh-v31', ReleaseCandidate, true],
    ['rufh-rc31-5', 'rufh-rc30-9', ReleaseCandidate, false],
    ['main', 'rufh-rc99-1', ReleaseCandidate, false],
  ])('server %s, latest %s, channel %s: %s', (server, latest, channel, expected) => {
    expect(isNewerRufhRelease(server, latest, channel)).toBe(expected);
  });
});

describe('checkRufhRelease', () => {
  let mocks: ServiceMocks;
  const check = (channel = Stable, enabled = true) =>
    checkRufhRelease(
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.websocket as never,
      mocks.logger as never,
      channel,
      enabled,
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

  it('should never count a draft', async () => {
    githubAnswer({ tag_name: 'rufh-v32', name: 'rufh-v32', draft: true, prerelease: false });

    await check();

    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it('should not count a pre-release on the stable channel', async () => {
    githubAnswer({ tag_name: 'rufh-v32', name: 'rufh-v32', draft: false, prerelease: true });

    await check();

    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it('should announce the newest pre-release on the release candidate channel, never a draft', async () => {
    const fetch = githubAnswer([
      { tag_name: 'rufh-rc31-9', name: 'rufh-rc31-9', draft: true, prerelease: true },
      { tag_name: 'rufh-rc31-6', name: 'rufh-rc31-6', draft: false, prerelease: true },
      { tag_name: 'rufh-rc31-7', name: 'Test pre-release rc31-7', draft: false, prerelease: true },
      { tag_name: 'rufh-v30', name: 'rufh-v30', draft: false, prerelease: false },
      { tag_name: 'v9.9.9', name: 'v9.9.9', draft: false, prerelease: true },
    ]);

    await check(ReleaseCandidate);

    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/AvonWilliams/rufh-for-immich/releases?per_page=30',
      expect.anything(),
    );
    expect(mocks.websocket.clientBroadcast).toHaveBeenCalledWith('on_new_rufh_release', {
      checkedAt: expect.any(String),
      serverRelease: 'rufh-rc31-5',
      releaseTag: 'rufh-rc31-7',
      releaseName: 'Test pre-release rc31-7',
      releaseUrl: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-rc31-7',
    });
  });

  it('should announce a newer stable release on the release candidate channel too', async () => {
    githubAnswer([
      { tag_name: 'rufh-rc31-7', name: 'rufh-rc31-7', draft: false, prerelease: true },
      { tag_name: 'rufh-v31', name: 'rufh-v31', draft: false, prerelease: false },
    ]);

    await check(ReleaseCandidate);

    expect(mocks.websocket.clientBroadcast).toHaveBeenCalledWith(
      'on_new_rufh_release',
      expect.objectContaining({ releaseTag: 'rufh-v31' }),
    );
  });

  it('should announce nothing on the release candidate channel when only drafts are newer', async () => {
    githubAnswer([
      { tag_name: 'rufh-rc31-9', name: 'rufh-rc31-9', draft: true, prerelease: true },
      { tag_name: 'rufh-v30', name: 'rufh-v30', draft: false, prerelease: false },
    ]);

    await check(ReleaseCandidate);

    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
    expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RUFH_RELEASE_CHECK_STATE, { checkedAt: expect.any(String) });
  });

  it('should not contact GitHub when this image has no release tag', async () => {
    mocks.config.getEnv.mockReturnValue(mockEnvData({ buildMetadata: { sourceRef: 'main' } }));
    const fetch = githubAnswer({ tag_name: 'rufh-v99', draft: false, prerelease: false });

    await check();

    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it('should not contact GitHub when the fork release check is disabled', async () => {
    const fetch = githubAnswer({ tag_name: 'rufh-v99', draft: false, prerelease: false });

    await check(Stable, false);

    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    [23, false],
    [25, true],
  ])('should look again %s hours after the last check: %s', async (hours, looks) => {
    mocks.systemMetadata.get.mockResolvedValue({ checkedAt: DateTime.utc().minus({ hours }).toISO() } as never);
    const fetch = githubAnswer({ tag_name: 'rufh-v31', name: 'rufh-v31', draft: false, prerelease: false });

    await check();

    expect(fetch).toHaveBeenCalledTimes(looks ? 1 : 0);
  });

  it('should only log a warning when GitHub does not answer, and wait a day as after a check that worked', async () => {
    const release = {
      checkedAt: '2026-12-01T00:00:00.000Z',
      serverRelease: 'rufh-rc31-5',
      releaseTag: 'rufh-v31',
      releaseName: 'rufh-v31',
      releaseUrl: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
    };
    mocks.systemMetadata.get.mockResolvedValue({ checkedAt: '2026-12-01T00:00:00.000Z', release } as never);
    githubAnswer({ message: 'rate limited' }, 403);

    await expect(check()).resolves.toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalled();
    expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RUFH_RELEASE_CHECK_STATE, {
      checkedAt: expect.not.stringMatching(/^2026-12-01/),
      release,
    });
    expect(mocks.websocket.clientBroadcast).not.toHaveBeenCalled();
  });
});
