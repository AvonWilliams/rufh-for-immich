import { Injectable } from '@nestjs/common';
import { resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { StorageFolder } from 'src/enum.js';
import { AssetUploadRepository } from 'src/repositories/asset-upload.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { otherRufhObjectsError } from 'src/utils/rufh-schema.js';
import { detectMediaLocation } from 'src/utils/storage.js';
import { UPLOAD_PARTIAL_FOLDER } from 'src/utils/upload-path.js';

// The work behind `immich-admin rufh-doctor` and `rufh-purge` (commands/rufh.command.ts).
@Injectable()
export class AssetUploadCliService {
  constructor(
    private readonly assetUploadRepository: AssetUploadRepository,
    private readonly configRepository: ConfigRepository,
    private readonly storageRepository: StorageRepository,
  ) {}

  // `immich-admin rufh-doctor`: the fork's layout and its unfinished uploads.
  async rufhReport() {
    const state = await this.assetUploadRepository.getRufhState();
    const present = await Promise.all(state.uploads.map(({ path }) => this.storageRepository.checkFileExists(path)));
    return { ...state, presentFiles: present.filter(Boolean).length };
  }

  // `immich-admin rufh-purge`: removes every unfinished upload with its file, then the fork's schema and the fork's
  // settings. Each upload is removed under its upload lock and only when its row still exists, because a server that is
  // still running can complete it meanwhile: the asset then owns the file. A file is deleted only when its path is
  // inside the partials folder or the upload folder (where an older build kept it), so a bad row can never point the
  // purge at anything else, and never when a photo uses it. Then the folders left empty in the partials folder go: a
  // photo that an older build completed after a rollback can have its original there (the next start of this build
  // moves it out). The old layout (fork records still in Immich's track) is refused: starting
  // this fork once moves it first. So is a schema that holds more than the fork's tables.
  async rufhPurge() {
    let state = await this.assetUploadRepository.getRufhState();
    if (state.legacyRecords > 0) {
      throw new Error(
        "This database still has the fork's old layout. Start this fork build once (it moves the layout), then purge.",
      );
    }
    if (state.otherObjects.length > 0) {
      throw otherRufhObjectsError(state.otherObjects);
    }

    const { storage } = this.configRepository.getEnv();
    const mediaLocation = detectMediaLocation(storage.mediaLocation, (path) => this.storageRepository.existsSync(path));
    const partialFolder = resolve(mediaLocation, UPLOAD_PARTIAL_FOLDER);
    const folders = [partialFolder + sep, resolve(mediaLocation, StorageFolder.Upload) + sep];

    let uploads = 0;
    let filesRemoved = 0;
    const skipped = new Map<string, string>();
    const removeUpload = async (id: string, ownerId: string) => {
      const upload = await this.assetUploadRepository.get(id, ownerId);
      if (!upload) {
        return;
      }
      uploads++;
      if (
        folders.every((folder) => !resolve(upload.path).startsWith(folder)) ||
        (await this.assetUploadRepository.isAssetFile(upload.path))
      ) {
        skipped.set(id, upload.path);
        return;
      }
      if (await this.storageRepository.checkFileExists(upload.path)) {
        await this.storageRepository.unlink(upload.path);
        filesRemoved++;
      }
      await this.assetUploadRepository.remove(id, ownerId);
    };

    // Uploads can start while the earlier ones are removed, so the schema goes only when no other row is left. A lock
    // that the running server holds at that moment is tried again, for 10 seconds at least.
    for (let round = 0; round < 50; round++) {
      for (const { id, ownerId } of state.uploads) {
        if (!skipped.has(id)) {
          await this.assetUploadRepository.withUuidLock(id, () => removeUpload(id, ownerId));
        }
      }
      if (await this.assetUploadRepository.dropRufhSchema(skipped.keys().toArray())) {
        if (await this.storageRepository.checkFileExists(partialFolder)) {
          await this.storageRepository.removeEmptyDirs(partialFolder, true);
        }
        return { uploads, filesRemoved, skipped: skipped.values().toArray() };
      }
      await setTimeout(200);
      state = await this.assetUploadRepository.getRufhState();
    }
    throw new Error('The server is busy with uploads. Stop the uploads, then run the purge again.');
  }
}
