import { Injectable } from '@nestjs/common';
import { serverVersion } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { ImmichWorker, SystemMetadataKey } from 'src/enum.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { isNewerRufhRelease, rufhReleaseState } from 'src/utils/rufh-release.js';

// The client side of the fork's release check (utils/rufh-release.ts): a newer fork release found by the last check
// is sent to each client that connects, as Immich does with its own releases.
@Injectable()
export class RufhReleaseService extends BaseService {
  @OnEvent({ name: 'WebsocketConnect' })
  async onWebsocketConnection({ userId }: ArgOf<'WebsocketConnect'>) {
    const { newVersionCheck } = await this.getConfig({ withCache: true });
    if (!newVersionCheck.enabled) {
      return;
    }

    // The last check may have run on an older image or another channel, and a failed check keeps what it found.
    const state = await rufhReleaseState(this.systemMetadataRepository).get();
    const { sourceRef } = this.configRepository.getEnv().buildMetadata;
    if (state?.release && isNewerRufhRelease(sourceRef, state.release.releaseTag, newVersionCheck.channel)) {
      this.websocketRepository.clientSend('on_new_rufh_release', userId, state.release);
    }
  }

  // A standard server records the Immich release it found, and Immich sends that record to every client that
  // connects, so the official app would announce it. Before any client connects, the record names this server's own
  // version instead, as the fork's check does.
  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Api] })
  async onBootstrap() {
    const record = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);
    const own = `v${serverVersion}`;
    if (record && record.releaseVersion !== own) {
      await this.systemMetadataRepository.set(SystemMetadataKey.VersionCheckState, { ...record, releaseVersion: own });
    }
  }
}
