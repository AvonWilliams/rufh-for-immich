import { Route } from '#lib/route.ts';
import { test } from '#test/unit/fixtures.ts';
import { addMessages } from 'svelte-i18n';
import { expect } from 'vitest';
import { page } from 'vitest/browser';
import Page from '../../routes/admin/system-settings/+page.svelte';
import { load } from '../../routes/admin/system-settings/+page.ts';
import OnboardingServerPrivacy from '../../routes/auth/onboarding/OnboardingServerPrivacy.svelte';

// The fork's release check contacts GitHub (server/src/utils/rufh-release.ts). Its own switch in the settings names
// that server, and the first-run privacy step, which has one switch for both checks, names both servers.

test.beforeAll(() => {
  addMessages('dev', {
    'admin.version_check_implications': 'relies on {server}',
    'admin.rufh_release_check_implications': 'RUFH relies on {server}',
  });
});

test.beforeEach(async ({ router }) => {
  await router.goto(Route.systemSettings());
});

test('each release check switch names the server it contacts', async ({ render, app }) => {
  await render(Page, load);
  await app.admin.settings.open('admin.version_check_settings');

  await expect.element(page.getByText('relies on version.immich.cloud', { exact: true })).toBeVisible();
  await expect.element(page.getByText('RUFH relies on api.github.com', { exact: true })).toBeVisible();
});

test('the first-run privacy step names both servers of the version check', async ({ render }) => {
  await render(OnboardingServerPrivacy, load);

  await expect.element(page.getByText('relies on version.immich.cloud, api.github.com')).toBeVisible();
});
