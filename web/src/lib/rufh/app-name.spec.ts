import { test } from '#test/unit/fixtures.ts';
import { expect } from 'vitest';
import SharedLinkErrorPage from '../components/pages/SharedLinkErrorPage.svelte';

// Immich's own pages call the browser tab Immich, and a rebase can bring that back.

test('the browser tab names the fork', async ({ render }) => {
  await render(SharedLinkErrorPage, () => Promise.resolve({}));

  await expect.poll(() => document.title).toBe('error - RUFH for Immich');
});
