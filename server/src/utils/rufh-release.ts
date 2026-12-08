import { DateTime } from 'luxon';
import { serverVersion } from 'src/constants.js';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { VersionResponse } from 'src/repositories/server-info.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import type { WebsocketRepository } from 'src/repositories/websocket.repository.js';

// The version check announces the fork's releases instead of Immich's: the latest stable release of the fork's
// repository on GitHub, compared with the release tag this image was built from (IMMICH_SOURCE_REF). Release tags are
// `rufh-v<N>`; a test pre-release of release N is `rufh-rc<N>-<k>`. Any other tag (a branch, a test build) announces
// nothing, and the server does not contact GitHub for it.

export const RUFH_REPOSITORY = 'AvonWilliams/rufh-for-immich';
export const RUFH_RELEASE_CHECK_STATE = 'rufh-release-check-state';

export type RufhReleaseEvent = {
  checkedAt: string;
  serverRelease: string;
  releaseTag: string;
  releaseName: string;
  releaseUrl: string;
};

// Kept in Immich's system_metadata table under a key of the fork's own; `release` is set only when it is newer.
export type RufhReleaseCheckState = { checkedAt: string; release?: RufhReleaseEvent };

type GitHubRelease = { tag_name?: string; name?: string | null; draft?: boolean; prerelease?: boolean };

const parseTag = (tag?: string) => {
  const match = tag?.match(/^rufh-(?:v(\d+)|rc(\d+)-\d+)$/);
  if (!match) {
    return;
  }
  return match[1] ? { release: Number(match[1]), candidate: false } : { release: Number(match[2]), candidate: true };
};

// A test pre-release of release N is told about release N; release N is told about N+1 and later.
export const isNewerRufhRelease = (serverTag: string | undefined, latestTag: string): boolean => {
  const server = parseTag(serverTag);
  const latest = parseTag(latestTag);
  if (!server || !latest || latest.candidate) {
    return false;
  }
  return server.candidate ? latest.release >= server.release : latest.release > server.release;
};

// The system_metadata repository is typed for Immich's own keys; the fork's key is read and written through this.
export const rufhReleaseState = (systemMetadataRepository: SystemMetadataRepository) => {
  const repository = systemMetadataRepository as unknown as {
    get(key: string): Promise<RufhReleaseCheckState | null>;
    set(key: string, value: RufhReleaseCheckState): Promise<void>;
  };
  return {
    get: () => repository.get(RUFH_RELEASE_CHECK_STATE),
    set: (value: RufhReleaseCheckState) => repository.set(RUFH_RELEASE_CHECK_STATE, value),
  };
};

const fetchLatestRelease = async (): Promise<GitHubRelease> => {
  const url = process.env.RUFH_RELEASE_CHECK_URL || `https://api.github.com/repos/${RUFH_REPOSITORY}/releases/latest`;
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'rufh-for-immich' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Release check request failed with status ${response.status}`);
  }
  return response.json();
};

// Runs in Immich's version check job in place of Immich's release lookup. It answers that job with this server's own
// version, so Immich records no newer Immich release and sends none to the official app or Immich's web notice.
export const checkRufhRelease = async (
  configRepository: ConfigRepository,
  systemMetadataRepository: SystemMetadataRepository,
  websocketRepository: WebsocketRepository,
  logger: LoggingRepository,
): Promise<VersionResponse> => {
  const checkedAt = DateTime.utc().toISO();
  const own = { version: `v${serverVersion}`, published_at: checkedAt };
  const serverRelease = configRepository.getEnv().buildMetadata.sourceRef;
  if (!parseTag(serverRelease)) {
    return own;
  }

  const latest = await fetchLatestRelease();
  const tag = latest.tag_name ?? '';
  const state: RufhReleaseCheckState = { checkedAt };
  if (!latest.draft && !latest.prerelease && isNewerRufhRelease(serverRelease, tag)) {
    state.release = {
      checkedAt,
      serverRelease: serverRelease!,
      releaseTag: tag,
      releaseName: latest.name?.trim() || tag,
      releaseUrl: `https://github.com/${RUFH_REPOSITORY}/releases/tag/${tag}`,
    };
    logger.log(`Found RUFH for Immich ${tag}`);
    websocketRepository.clientBroadcast('on_new_rufh_release', state.release);
  }
  await rufhReleaseState(systemMetadataRepository).set(state);
  return own;
};
