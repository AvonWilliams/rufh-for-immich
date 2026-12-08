import 'package:hooks_riverpod/hooks_riverpod.dart';

// A newer release of RUFH for Immich, as the fork's server announces it with `on_new_rufh_release`. Only a link to
// the fork's own releases is taken.
class RufhRelease {
  const RufhRelease({required this.name, required this.url});

  final String name;
  final String url;
}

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
