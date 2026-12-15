import { Command, CommandRunner, Option } from 'nest-commander';
import { AssetUploadCliService } from 'src/services/asset-upload-cli.service.js';
import { otherRufhObjectsError } from 'src/utils/rufh-schema.js';

// Admin commands for the resumable-upload state: report what this database keeps, and remove all of it. Returning
// to stock Immich needs neither; they exist for checking a server and for removing every trace of the fork for good.

@Command({
  name: 'rufh-doctor',
  description: 'Report what the resumable-upload fork keeps in this database',
})
export class RufhDoctorCommand extends CommandRunner {
  constructor(private service: AssetUploadCliService) {
    super();
  }

  async run(): Promise<void> {
    try {
      const report = await this.service.rufhReport();
      if (report.legacyRecords > 0) {
        console.log(
          `Old layout: ${report.legacyRecords} fork migration record(s) in Immich's migration list. A stock server ` +
            'will refuse to start on this database. Start this fork build once to move them.',
        );
      } else {
        console.log("Layout: nothing of the fork is in Immich's migration list; a stock server can start here.");
      }
      console.log(`Fork schema "rufh": ${report.forkSchema ? 'present' : 'absent'}`);
      if (report.otherObjects.length > 0) {
        console.log(`Not the fork's, in the schema "rufh" (a purge refuses): ${report.otherObjects.join(', ')}`);
      }
      console.log(`Fork migrations applied: ${report.migrations.length > 0 ? report.migrations.join(', ') : 'none'}`);
      const bytes = report.uploads.reduce((sum, { size }) => sum + Number(size), 0);
      console.log(
        `Unfinished uploads: ${report.uploads.length} (${bytes} bytes declared), ` +
          `${report.presentFiles} with a file on disk`,
      );
      if (report.uploads.length > 0) {
        console.log(`Oldest unfinished upload started ${new Date(report.uploads[0].createdAt).toISOString()}`);
      }
    } catch (error) {
      console.error(error);
      console.error('Unable to report the fork state');
      process.exitCode = 1;
    }
  }
}

@Command({
  name: 'rufh-purge',
  description:
    'Remove everything the resumable-upload fork keeps: unfinished uploads, their files, its schema and its settings',
})
export class RufhPurgeCommand extends CommandRunner {
  constructor(private service: AssetUploadCliService) {
    super();
  }

  @Option({ flags: '-y, --yes', description: 'Really remove; without it, only report what would be removed' })
  parseYes(): boolean {
    return true;
  }

  async run(_params: string[], options: { yes?: boolean }): Promise<void> {
    try {
      if (!options.yes) {
        const report = await this.service.rufhReport();
        if (report.otherObjects.length > 0) {
          console.log(otherRufhObjectsError(report.otherObjects).message);
          return;
        }
        console.log(
          `Would remove ${report.uploads.length} unfinished upload(s), their ${report.presentFiles} file(s) on disk, ` +
            'the "rufh" schema and the fork\'s settings. Finished photos and videos are not touched. ' +
            'Run again with --yes to do it.',
        );
        return;
      }

      const result = await this.service.rufhPurge();
      console.log(
        `Removed ${result.uploads} unfinished upload(s), ${result.filesRemoved} file(s), the "rufh" schema and the ` +
          "fork's settings.",
      );
      console.log(
        'A fork server that is still running now fails on resumable uploads and the storage usage job: switch it to ' +
          'the standard image, or restart it to start the fork afresh.',
      );
      for (const path of result.skipped) {
        console.log(`Not deleted (outside the fork's folders, or a photo uses it): ${path}`);
      }
    } catch (error) {
      console.error(error);
      console.error('Unable to purge the fork state');
      process.exitCode = 1;
    }
  }
}
