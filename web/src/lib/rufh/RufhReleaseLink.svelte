<script lang="ts">
  import { authManager } from '#lib/managers/auth-manager.svelte.ts';
  import { rufhReleaseManager } from '#lib/rufh/rufh-release-manager.svelte.ts';
  import { RUFH_RELEASES, RUFH_ROLLBACK_GUIDE, getRufhReleaseLink } from '#lib/rufh/rufh-release.ts';
  import { Icon, Text } from '@immich/ui';
  import { mdiNewBox } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    immichVersion?: string;
    rufhVersion?: string;
  };

  let { immichVersion, rufhVersion }: Props = $props();

  const link = $derived(getRufhReleaseLink(rufhReleaseManager.value, authManager.user.isAdmin));
</script>

{#if immichVersion}
  <div
    role="note"
    class="ms-4 mt-3 min-w-52 rounded-lg border border-amber-500/50 bg-amber-500/10 p-2.5 text-xs text-gray-700 dark:text-gray-300"
  >
    <p>Immich {immichVersion} is out. This server runs RUFH for Immich{rufhVersion ? ` ${rufhVersion}` : ''}.</p>
    <p class="mt-1">
      Don't switch to standard Immich without
      <a href={RUFH_ROLLBACK_GUIDE} target="_blank" rel="noopener noreferrer" class="underline">rolling back RUFH</a>
      first: you may break your database. Check for a
      <a href={RUFH_RELEASES} target="_blank" rel="noopener noreferrer" class="underline">newer RUFH release</a>
      before upgrading the server.
    </p>
  </div>
{/if}

{#if link}
  <a
    href={link.url}
    target="_blank"
    rel="noopener noreferrer"
    class="group ms-4 mt-3 block min-w-52 rounded-lg border border-gray-200/50 bg-white/50 p-2.5 text-sm transition-all duration-200 hover:border-immich-primary/40 hover:bg-immich-primary/5 dark:border-gray-700/50 dark:bg-gray-800/50 dark:hover:border-immich-dark-primary/40 dark:hover:bg-immich-dark-primary/5"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <Icon icon={mdiNewBox} size="16" class="text-immich-primary opacity-80 dark:text-immich-dark-primary" />
        <Text size="tiny" fontWeight="medium" class="text-gray-700 dark:text-gray-300">{link.name}</Text>
      </div>
      <span
        class="text-[11px] text-gray-500 opacity-70 transition-colors group-hover:text-immich-primary group-hover:opacity-100 dark:text-gray-400 dark:group-hover:text-immich-dark-primary"
      >
        {$t('new_update')}!
      </span>
    </div>
  </a>
{/if}
