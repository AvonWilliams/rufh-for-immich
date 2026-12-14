import { Theme, logoManager, themeManager } from '@immich/ui';
import iconDark from './assets/icon-dark.svg';
import iconLight from './assets/icon-light.svg';
import logoDark from './assets/logo-dark.svg';
import logoLight from './assets/logo-light.svg';

/** Shows the fork's logo wherever the pages draw Immich's. */
export const setRufhLogo = () =>
  logoManager.setLogo({
    ...logoManager.logos,
    unstacked: { light: logoLight, dark: logoDark },
    // The library keeps one icon for both themes.
    get icon() {
      return themeManager.value === Theme.Dark ? iconDark : iconLight;
    },
  });
