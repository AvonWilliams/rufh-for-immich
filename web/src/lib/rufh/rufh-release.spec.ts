import { getRufhReleaseLink, type RufhReleaseEvent } from '#lib/rufh/rufh-release.ts';

const release: RufhReleaseEvent = {
  checkedAt: '2026-12-08T12:00:00.000Z',
  serverRelease: 'rufh-rc31-5',
  releaseTag: 'rufh-v31',
  releaseName: 'RUFH for Immich rufh-v31',
  releaseUrl: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
};

describe(getRufhReleaseLink.name, () => {
  it("shows an administrator the release name, linked to the release on the fork's repository", () => {
    expect(getRufhReleaseLink(release, true)).toEqual({
      name: 'RUFH for Immich rufh-v31',
      url: 'https://github.com/AvonWilliams/rufh-for-immich/releases/tag/rufh-v31',
    });
  });

  it('shows nothing to other users, or when there is no newer release', () => {
    expect(getRufhReleaseLink(release, false)).toBeUndefined();
    expect(getRufhReleaseLink(undefined, true)).toBeUndefined();
  });

  it("never links anywhere but the fork's releases", () => {
    expect(
      getRufhReleaseLink({ ...release, releaseUrl: 'https://github.com/immich-app/immich/releases/tag/v3.5.0' }, true),
    ).toBeUndefined();
  });
});
