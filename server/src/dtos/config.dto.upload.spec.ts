import { AdminConfigDto, defaults } from 'src/dtos/config.dto.js';

// The fork's settings are optional with a default in the admin config, so a body from a client that does not know
// them (Immich's own web, app or CLI, through PUT /system-config) still validates. Kept apart from Immich's own
// config.dto.spec.ts, so that a rebase never has to merge the two.

const withoutForkSettings = () => {
  const { upload: _upload, ...backup } = defaults.backup;
  const { removeStaleUploads: _removeStaleUploads, ...nightlyTasks } = defaults.nightlyTasks;
  return { ...defaults, backup, nightlyTasks };
};

describe('admin config: the upload settings', () => {
  it('should accept a config without them and fill in their defaults', () => {
    const config = AdminConfigDto.schema.parse(withoutForkSettings());

    expect(config.backup.upload).toEqual(defaults.backup.upload);
    expect(config.nightlyTasks.removeStaleUploads).toBe(true);
  });

  it('should fall back to true when a stored config has no resumeRecover', () => {
    const { resumeRecover: _resumeRecover, ...upload } = defaults.backup.upload;
    const config = { ...defaults, backup: { ...defaults.backup, upload } };

    expect(AdminConfigDto.schema.parse(config).backup.upload.resumeRecover).toBe(true);
  });

  it('should keep an explicit false', () => {
    const config = {
      ...defaults,
      backup: { ...defaults.backup, upload: { ...defaults.backup.upload, resumeRecover: false } },
    };

    expect(AdminConfigDto.schema.parse(config).backup.upload.resumeRecover).toBe(false);
  });
});
