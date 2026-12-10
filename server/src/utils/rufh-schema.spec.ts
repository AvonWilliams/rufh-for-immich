import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUFH_SETTINGS } from 'src/utils/rufh-schema.js';

// `rufh-purge` and `rufh/revert-to-immich.sh` must remove the same fork settings: the first runs inside the server,
// the second without its image. The server reads the constants below; this test pins the script to them.
describe('RUFH settings cleanup', () => {
  it('removes the same settings as rufh/revert-to-immich.sh', () => {
    const script = readFileSync(join(import.meta.dirname, '../../../rufh/revert-to-immich.sh'), 'utf8');

    for (const [section, key] of RUFH_SETTINGS.configSections) {
      expect(script).toContain(`#- '{${section},${key}}'`);
    }
    for (const key of RUFH_SETTINGS.metadataKeys) {
      expect(script).toContain(`'${key}'`);
    }
  });
});
