import { afterEach, describe, expect, it, vi } from 'vitest';
import { RufhDoctorCommand, RufhPurgeCommand } from 'src/commands/rufh.command.js';

describe('RUFH admin commands', () => {
  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
  });

  it('should return a failing exit code when the doctor service fails', async () => {
    const service = { rufhReport: vi.fn().mockRejectedValue(new Error('report failed')) };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await new RufhDoctorCommand(service as never).run();

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(new Error('report failed'));
    expect(console.error).toHaveBeenCalledWith('Unable to report the fork state');
  });

  it('should return a failing exit code when the purge service fails', async () => {
    const service = { rufhPurge: vi.fn().mockRejectedValue(new Error('purge failed')) };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await new RufhPurgeCommand(service as never).run([], { yes: true });

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(new Error('purge failed'));
    expect(console.error).toHaveBeenCalledWith('Unable to purge the fork state');
  });
});
