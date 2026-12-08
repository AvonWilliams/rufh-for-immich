import { dirname, join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { UploadStorageRepository } from 'src/repositories/upload-storage.repository.js';

// Unfinished uploads are kept in this folder of the media location, outside the folders Immich's integrity check walks,
// so Immich never meets a file without an asset. A finished upload moves to the path Immich's own upload gives an
// original.
export const UPLOAD_PARTIAL_FOLDER = 'rufh-partial';

export const getPartialUploadFolder = () => join(StorageCore.getMediaLocation(), UPLOAD_PARTIAL_FOLDER);

export const getPartialUploadPath = (ownerId: string, id: string, extension: string) =>
  join(getPartialUploadFolder(), ownerId, id.slice(0, 2), id.slice(2, 4), `${id}${extension}`);

export const getFinalUploadPath = (ownerId: string, id: string, extension: string) =>
  StorageCore.getNestedPath(StorageFolder.Upload, ownerId, `${id}${extension}`);

// A rename, or a durable copy when the two folders are on different filesystems.
export const moveUploadFile = async (
  storage: StorageRepository,
  uploadStorage: UploadStorageRepository,
  source: string,
  target: string,
) => {
  if (source === target) {
    return;
  }
  await uploadStorage.mkdir(dirname(target));
  try {
    await storage.rename(source, target);
  } catch (error: any) {
    if (error?.code !== 'EXDEV') {
      throw error;
    }
    await storage.copyFile(source, target);
    await uploadStorage.syncFileHandle(target);
    await storage.unlink(source);
  }
};
