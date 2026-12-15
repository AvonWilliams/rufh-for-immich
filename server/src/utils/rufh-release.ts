import { DateTime } from 'luxon';
import { ReleaseChannel } from 'src/enum.js';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import type { WebsocketRepository } from 'src/repositories/websocket.repository.js';

// The version check announces the fork's releases next to Immich's, and looks for them once a day: the latest release of the fork's repository on
// GitHub, compared with the release tag this image was built from (IMMICH_SOURCE_REF). Release tags are `rufh-v<N>`;
// a test pre-release of release N is `rufh-rc<N>-<k>` and comes before it. Immich's Stable channel counts stable
// releases only; its Release candidate channel counts the pre-releases too. Drafts never count. Any other tag (a
// branch, a test build) announces nothing, and the server does not contact GitHub for it.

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

// `candidate` is k of `rufh-rc<N>-<k>`; release N itself sorts after all of its candidates.
type RufhTag = { release: number; candidate: number };

const parseTag = (tag?: string): RufhTag | undefined => {
  const match = tag?.match(/^rufh-(?:v(\d+)|rc(\d+)-(\d+))$/);
  if (!match) {
    return;
  }
  return match[1]
    ? { release: Number(match[1]), candidate: Infinity }
    : { release: Number(match[2]), candidate: Number(match[3]) };
};

const isAfter = (a: RufhTag, b: RufhTag) =>
  a.release === b.release ? a.candidate > b.candidate : a.release > b.release;

export const isNewerRufhRelease = (
  serverTag: string | undefined,
  latestTag: string | undefined,
  channel: ReleaseChannel,
): boolean => {
  const server = parseTag(serverTag);
  const latest = parseTag(latestTag);
  if (!server || !latest || (latest.candidate !== Infinity && channel !== ReleaseChannel.ReleaseCandidate)) {
    return false;
  }
  return isAfter(latest, server);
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

const fetchJson = async <T>(path: string): Promise<T> => {
  const releases = process.env.RUFH_RELEASE_CHECK_URL || `https://api.github.com/repos/${RUFH_REPOSITORY}/releases`;
  const response = await fetch(releases + path, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'rufh-for-immich' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Release check request failed with status ${response.status}`);
  }
  return response.json();
};

// GitHub's latest release is the newest stable one; with pre-releases, the newest tag among the 30 most recently
// published releases, which iOS builds share.
const fetchLatestRelease = async (channel: ReleaseChannel): Promise<GitHubRelease> => {
  if (channel !== ReleaseChannel.ReleaseCandidate) {
    return fetchJson<GitHubRelease>('/latest');
  }
  let latest: GitHubRelease = {};
  for (const release of await fetchJson<GitHubRelease[]>('?per_page=30')) {
    const tag = parseTag(release.tag_name);
    const current = parseTag(latest.tag_name);
    if (!release.draft && tag && (!current || isAfter(tag, current))) {
      latest = release;
    }
  }
  return latest;
};

// Immich's version check job runs every hour.
const HOURS_BETWEEN_CHECKS = 24;

// Runs in Immich's version check job, before Immich's own lookup. A failure is only logged, so that it never stops
// Immich's lookup. It also waits a day before the next try, and keeps the release found before.
export const checkRufhRelease = async (
  configRepository: ConfigRepository,
  systemMetadataRepository: SystemMetadataRepository,
  websocketRepository: WebsocketRepository,
  logger: LoggingRepository,
  channel: ReleaseChannel,
  enabled = true,
): Promise<void> => {
  if (!enabled || process.env.RUFH_RELEASE_CHECK === 'false') {
    return;
  }

  const serverRelease = configRepository.getEnv().buildMetadata.sourceRef;
  if (!serverRelease || !parseTag(serverRelease)) {
    return;
  }

  try {
    const releaseState = rufhReleaseState(systemMetadataRepository);
    const last = await releaseState.get();
    const now = DateTime.utc();
    if (last?.checkedAt && now.diff(DateTime.fromISO(last.checkedAt)).as('hours') < HOURS_BETWEEN_CHECKS) {
      return;
    }

    const checkedAt = now.toISO();
    const latest = await fetchLatestRelease(channel).catch(async (error: unknown) => {
      await releaseState.set({ ...last, checkedAt });
      throw error;
    });
    const tag = latest.tag_name ?? '';
    const state: RufhReleaseCheckState = { checkedAt };
    const counts = !latest.draft && (!latest.prerelease || channel === ReleaseChannel.ReleaseCandidate);
    if (counts && isNewerRufhRelease(serverRelease, tag, channel)) {
      state.release = {
        checkedAt,
        serverRelease,
        releaseTag: tag,
        releaseName: latest.name?.trim() || tag,
        releaseUrl: `https://github.com/${RUFH_REPOSITORY}/releases/tag/${tag}`,
      };
      logger.log(`Found RUFH for Immich ${tag}`);
      websocketRepository.clientBroadcast('on_new_rufh_release', state.release);
    }
    await releaseState.set(state);
  } catch (error) {
    logger.warn(`Unable to check for a RUFH for Immich release: ${error}`);
  }
};
