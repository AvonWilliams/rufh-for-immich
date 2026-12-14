import { Logo, ThemePreference, logoManager, themeManager } from '@immich/ui';
import { afterEach, expect, test } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page } from 'vitest/browser';
import { setRufhLogo } from './logo.ts';

// The pages draw the logo from @immich/ui, which brings Immich's own flower.

afterEach(() => {
  logoManager.resetLogos();
  themeManager.setPreference(ThemePreference.System);
});

for (const variant of ['icon', 'inline'] as const) {
  test(`the ${variant} logo is the fork's, and follows the theme`, async () => {
    const immichLogo = logoManager.getLogo(variant, themeManager.value);
    setRufhLogo();
    themeManager.setPreference(ThemePreference.Light);
    await render(Logo, { variant });

    const image = page.getByAltText('Immich logo');
    const light = image.element().getAttribute('src');
    expect(light).not.toBe(immichLogo);

    themeManager.setPreference(ThemePreference.Dark);
    await expect.element(image).not.toHaveAttribute('src', light);
  });
}
