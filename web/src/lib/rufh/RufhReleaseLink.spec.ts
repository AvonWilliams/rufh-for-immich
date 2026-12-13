import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import { factory } from '#test/unit/factories.ts';
import { expect } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page } from 'vitest/browser';
import RufhReleaseLink from './RufhReleaseLink.svelte';

test.beforeEach(() => authManager.setUser(factory.user()));

test('warns about a new Immich release with both versions and the way back', async () => {
  await render(RufhReleaseLink, { immichVersion: 'v3.5.0', rufhVersion: 'rufh-v35' });

  await expect
    .element(page.getByText('Immich v3.5.0 is out. This server runs RUFH for Immich rufh-v35.'))
    .toBeVisible();
  await expect
    .element(page.getByRole('link', { name: 'rolling back RUFH' }))
    .toHaveAttribute('href', expect.stringContaining('MIGRATION.md#rollback'));
});

test('leaves the RUFH version out when the server does not give one', async () => {
  await render(RufhReleaseLink, { immichVersion: 'v3.5.0' });

  await expect.element(page.getByText('Immich v3.5.0 is out. This server runs RUFH for Immich.')).toBeVisible();
});

test('shows no warning when there is no new Immich release', async () => {
  await render(RufhReleaseLink, { rufhVersion: 'rufh-v35' });

  await expect.element(page.getByRole('note')).not.toBeInTheDocument();
});
