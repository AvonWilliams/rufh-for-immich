import 'dart:async';

import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/providers/rufh_release.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:url_launcher/url_launcher_string.dart';

// Tells an administrator that a newer release of RUFH for Immich is out, with a link to it, in place of Immich's
// own update notice, which the fork's server never triggers.
class RufhReleaseNotice extends ConsumerWidget {
  const RufhReleaseNotice({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final release = ref.watch(rufhReleaseProvider);
    final isAdmin = ref.watch(currentUserProvider)?.isAdmin ?? false;
    if (release == null || !isAdmin) {
      return const SizedBox.shrink();
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Container(
        width: double.infinity,
        decoration: BoxDecoration(
          color: context.primaryColor.withAlpha(25),
          borderRadius: const BorderRadius.all(Radius.circular(8)),
          border: Border.all(color: context.primaryColor.withAlpha(50), width: 0.75),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          children: [
            Expanded(
              child: Text('${context.t.server_update_available}\n${release.name}', style: context.textTheme.labelLarge),
            ),
            const SizedBox(width: 8),
            TextButton(
              onPressed: () => unawaited(launchUrlString(release.url, mode: LaunchMode.externalApplication)),
              child: Text(context.t.view),
            ),
          ],
        ),
      ),
    );
  }
}
