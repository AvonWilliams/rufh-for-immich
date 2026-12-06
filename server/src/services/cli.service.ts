import { schemaDiff } from '@immich/sql-tools';
import { Injectable } from '@nestjs/common';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { SALT_ROUNDS } from 'src/constants.js';
import { MaintenanceAuthDto } from 'src/dtos/maintenance.dto.js';
import { UserAdminResponseDto, mapUserAdmin } from 'src/dtos/user.dto.js';
import { MaintenanceAction, StorageFolder, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { createMaintenanceLoginUrl, generateMaintenanceSecret } from 'src/utils/maintenance.js';
import { getExternalDomain } from 'src/utils/misc.js';
import { detectMediaLocation } from 'src/utils/storage.js';

export type SchemaReport = {
  migrations: MigrationStatus[];
  drift: ReturnType<typeof schemaDiff>;
};

type MigrationStatus = {
  name: string;
  status: 'applied' | 'missing' | 'deleted';
};

@Injectable()
export class CliService extends BaseService {
  // `immich-admin rufh-doctor`: the fork's layout and its unfinished uploads.
  async rufhReport() {
    const state = await this.assetUploadRepository.getRufhState();
    const present = await Promise.all(state.uploads.map(({ path }) => this.storageRepository.checkFileExists(path)));
    return { ...state, presentFiles: present.filter(Boolean).length };
  }

  // `immich-admin rufh-purge`: removes every unfinished upload with its file, then the fork's schema. Each upload is
  // removed under its upload lock and only when its row still exists, because a server that is still running can
  // complete it meanwhile: the asset then owns the file. A file is deleted only when its path is inside the upload
  // folder, so a bad row can never point the purge at anything else. The old layout (fork records still in Immich's
  // track) is refused: starting this fork once moves it first.
  async rufhPurge() {
    let state = await this.assetUploadRepository.getRufhState();
    if (state.legacyRecords > 0) {
      throw new Error(
        "This database still has the fork's old layout. Start this fork build once (it moves the layout), then purge.",
      );
    }

    const { storage } = this.configRepository.getEnv();
    const mediaLocation = detectMediaLocation(storage.mediaLocation, (path) => this.storageRepository.existsSync(path));
    const uploadFolder = resolve(mediaLocation, StorageFolder.Upload) + sep;

    let uploads = 0;
    let filesRemoved = 0;
    const skipped = new Map<string, string>();
    const removeUpload = async (id: string, ownerId: string) => {
      const upload = await this.assetUploadRepository.get(id, ownerId);
      if (!upload) {
        return;
      }
      uploads++;
      if (!resolve(upload.path).startsWith(uploadFolder)) {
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
        return { uploads, filesRemoved, skipped: skipped.values().toArray() };
      }
      await setTimeout(200);
      state = await this.assetUploadRepository.getRufhState();
    }
    throw new Error('The server is busy with uploads. Stop the uploads, then run the purge again.');
  }

  async schemaReport(): Promise<SchemaReport> {
    const allFiles = await this.storageRepository.readdir(join(import.meta.dirname, '../schema/migrations'));
    const files = allFiles.filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3));
    const rows = await this.databaseRepository.getMigrations();
    const filesSet = new Set(files);
    const rowsSet = new Set(rows.map((item) => item.name));
    const combined = [...filesSet, ...rowsSet].toSorted();

    const migrations: MigrationStatus[] = [];

    for (const name of combined) {
      if (filesSet.has(name) && rowsSet.has(name)) {
        migrations.push({ name, status: 'applied' });
        continue;
      }

      if (filesSet.has(name) && !rowsSet.has(name)) {
        migrations.push({ name, status: 'missing' });
        continue;
      }

      if (!filesSet.has(name) && rowsSet.has(name)) {
        migrations.push({ name, status: 'deleted' });
      }
    }

    const drift = await this.databaseRepository.getSchemaDrift();

    return { migrations, drift };
  }

  async listUsers(): Promise<UserAdminResponseDto[]> {
    const users = await this.userRepository.getList({ withDeleted: true });
    return users.map((user) => mapUserAdmin(user));
  }

  async resetAdminPassword(
    ask: (admin: UserAdminResponseDto) => Promise<{ newPassword: string | undefined; invalidateSessions: boolean }>,
  ) {
    const admin = await this.userRepository.getAdmin();
    if (!admin) {
      throw new Error('Admin account does not exist');
    }

    const { newPassword: providedPassword, invalidateSessions } = await ask(mapUserAdmin(admin));
    const password = providedPassword || this.cryptoRepository.randomBytesAsText(24);
    const hashedPassword = await this.cryptoRepository.hashBcrypt(password, SALT_ROUNDS);

    await this.userRepository.update(admin.id, { password: hashedPassword });

    if (invalidateSessions) {
      await this.sessionRepository.invalidateAll({ userId: admin.id });
    }

    return { admin, password, provided: !!providedPassword };
  }

  async disablePasswordLogin(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    config.passwordLogin.enabled = false;
    await this.updateConfig(config);
  }

  async enablePasswordLogin(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    config.passwordLogin.enabled = true;
    await this.updateConfig(config);
  }

  async disableMaintenanceMode(): Promise<{ alreadyDisabled: boolean }> {
    const currentState = (await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode)) ?? {
      isMaintenanceMode: false as const,
    };

    if (!currentState.isMaintenanceMode) {
      return {
        alreadyDisabled: true,
      };
    }

    const state = { isMaintenanceMode: false as const };
    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, state);
    await this.appRepository.sendOneShotAppRestart(state);

    return {
      alreadyDisabled: false,
    };
  }

  async enableMaintenanceMode(): Promise<{ authUrl: string; alreadyEnabled: boolean }> {
    const { server } = await this.getConfig({ withCache: true });
    const baseUrl = getExternalDomain(server);

    const payload: MaintenanceAuthDto = {
      username: 'cli-admin',
    };

    const state = (await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode)) ?? {
      isMaintenanceMode: false as const,
    };

    if (state.isMaintenanceMode) {
      return {
        authUrl: await createMaintenanceLoginUrl(baseUrl, payload, state.secret),
        alreadyEnabled: true,
      };
    }

    const secret = generateMaintenanceSecret();

    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, {
      isMaintenanceMode: true,
      secret,
      action: {
        action: MaintenanceAction.Start,
      },
    });

    await this.appRepository.sendOneShotAppRestart({
      isMaintenanceMode: true,
    });

    return {
      authUrl: await createMaintenanceLoginUrl(baseUrl, payload, secret),
      alreadyEnabled: false,
    };
  }

  async grantAdminAccess(email: string): Promise<void> {
    const user = await this.userRepository.getByEmail(email);
    if (!user) {
      throw new Error('User does not exist');
    }

    await this.userRepository.update(user.id, { isAdmin: true });
  }

  async revokeAdminAccess(email: string): Promise<void> {
    const user = await this.userRepository.getByEmail(email);
    if (!user) {
      throw new Error('User does not exist');
    }

    await this.userRepository.update(user.id, { isAdmin: false });
  }

  async disableOAuthLogin(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    config.oauth.enabled = false;
    await this.updateConfig(config);
  }

  async enableOAuthLogin(): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    config.oauth.enabled = true;
    await this.updateConfig(config);
  }

  async getSampleFilePaths(): Promise<string[]> {
    const [assets, people, users] = await Promise.all([
      this.assetRepository.getFileSamples(),
      this.personRepository.getFileSamples(),
      this.userRepository.getFileSamples(),
    ]);

    const paths = Array.from(people, (person) => person.thumbnailPath);

    for (const user of users) {
      paths.push(user.profileImagePath);
    }

    for (const asset of assets) {
      paths.push(asset.path);
    }

    return paths.filter(Boolean) as string[];
  }

  async migrateFilePaths({
    oldValue,
    newValue,
    confirm,
  }: {
    oldValue: string;
    newValue: string;
    confirm: (data: { sourceFolder: string; targetFolder: string }) => Promise<boolean>;
  }): Promise<boolean> {
    let sourceFolder = oldValue;
    if (sourceFolder.startsWith('./')) {
      sourceFolder = sourceFolder.slice(2);
    }

    const targetFolder = newValue;
    if (!isAbsolute(targetFolder)) {
      throw new Error('Target media location must be an absolute path');
    }

    if (!(await confirm({ sourceFolder, targetFolder }))) {
      return false;
    }

    await this.databaseRepository.migrateFilePaths(sourceFolder, targetFolder);

    return true;
  }

  cleanup() {
    return this.databaseRepository.shutdown();
  }
}
