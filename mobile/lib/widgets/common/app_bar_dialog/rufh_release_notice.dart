import 'dart:async';

import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/models/server_info/server_info.model.dart';
import 'package:immich_mobile/providers/rufh_release.provider.dart';
import 'package:immich_mobile/providers/server_info.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:url_launcher/url_launcher_string.dart';

// Tells an administrator that a newer release of RUFH for Immich is out, with a link to it.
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

// Under Immich's own update notice, on a server that runs RUFH for Immich: names both versions, and warns an
// administrator not to switch to standard Immich without rolling back first.
class RufhUpgradeWarning extends ConsumerWidget {
  const RufhUpgradeWarning({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final ServerInfo(:serverVersion, :latestVersion) = ref.watch(serverInfoProvider);
    final isAdmin = ref.watch(currentUserProvider)?.isAdmin ?? false;
    if (!isAdmin || latestVersion == null || latestVersion <= serverVersion) {
      return const SizedBox.shrink();
    }
    final rufhRelease = ref.watch(rufhServerReleaseProvider).valueOrNull;
    if (rufhRelease == null) {
      return const SizedBox.shrink();
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Immich v$latestVersion is out. This server runs RUFH for Immich $rufhRelease. '
            "Don't switch to standard Immich without rolling back RUFH first: you may break your database. "
            'Check for a newer RUFH release before upgrading the server.',
            style: context.textTheme.bodySmall,
          ),
          TextButton(
            onPressed: () => unawaited(launchUrlString(rufhRollbackGuide, mode: LaunchMode.externalApplication)),
            child: const Text('How to roll back'),
          ),
        ],
      ),
    );
  }
}
