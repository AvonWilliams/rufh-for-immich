import { Route } from '#lib/route.ts';
import { test } from '#test/unit/fixtures.ts';
import { addMessages } from 'svelte-i18n';
import { expect } from 'vitest';
import { page } from 'vitest/browser';
import Page from '../../routes/admin/system-settings/+page.svelte';
import { load } from '../../routes/admin/system-settings/+page.ts';
import OnboardingServerPrivacy from '../../routes/auth/onboarding/OnboardingServerPrivacy.svelte';

// The fork's version check also contacts GitHub (server/src/utils/rufh-release.ts), and Immich's privacy text
// names both servers.

test.beforeAll(() => {
  addMessages('dev', { 'admin.version_check_implications': 'relies on {server}' });
});

test.beforeEach(async ({ router }) => {
  await router.goto(Route.systemSettings());
});

test('the version check setting names both servers it contacts', async ({ render, app }) => {
  await render(Page, load);
  await app.admin.settings.open('admin.version_check_settings');

  await expect.element(page.getByText('relies on version.immich.cloud, api.github.com')).toBeVisible();
});

test('the first-run privacy step names both servers of the version check', async ({ render }) => {
  await render(OnboardingServerPrivacy, load);

  await expect.element(page.getByText('relies on version.immich.cloud, api.github.com')).toBeVisible();
});
