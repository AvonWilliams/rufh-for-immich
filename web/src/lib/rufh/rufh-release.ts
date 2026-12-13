// The fork's release check (server/src/utils/rufh-release.ts) sends `on_new_rufh_release` when a newer release of
// RUFH for Immich is out. The sidebar shows it to administrators, next to Immich's own releases.

export type RufhReleaseEvent = {
  checkedAt: string;
  serverRelease: string;
  releaseTag: string;
  releaseName: string;
  releaseUrl: string;
};

export const RUFH_RELEASES = 'https://github.com/AvonWilliams/rufh-for-immich/releases/';
export const RUFH_ROLLBACK_GUIDE =
  'https://github.com/AvonWilliams/rufh-for-immich/blob/main/rufh/MIGRATION.md#rollback';

export const getRufhReleaseLink = (release: RufhReleaseEvent | undefined, isAdmin: boolean) => {
  if (!release || !isAdmin || !release.releaseUrl.startsWith(RUFH_RELEASES)) {
    return;
  }
  return { name: release.releaseName, url: release.releaseUrl };
};
