import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/providers/api.provider.dart';

// A newer release of RUFH for Immich, as the fork's server announces it with `on_new_rufh_release`. Only a link to
// the fork's own releases is taken.
class RufhRelease {
  const RufhRelease({required this.name, required this.url});

  final String name;
  final String url;
}

const rufhRollbackGuide = 'https://github.com/AvonWilliams/rufh-for-immich/blob/main/rufh/MIGRATION.md#rollback';
const _rufhReleases = 'https://github.com/AvonWilliams/rufh-for-immich/releases/';

RufhRelease? parseRufhRelease(dynamic data) {
  if (data is! Map) {
    return null;
  }
  final name = data['releaseName'];
  final url = data['releaseUrl'];
  if (name is! String || url is! String || !url.startsWith(_rufhReleases)) {
    return null;
  }
  return RufhRelease(name: name, url: url);
}

final rufhReleaseProvider = StateProvider<RufhRelease?>((ref) => null);

// The release of RUFH for Immich that the server runs, or null on a standard server.
final rufhServerReleaseProvider = FutureProvider.autoDispose<String?>((ref) async {
  final about = await ref.watch(apiServiceProvider).serverInfoApi.getAboutInfo();
  final release = about?.sourceRef.orElse(null);
  return release != null && release.startsWith('rufh-') ? release : null;
});
