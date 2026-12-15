import { Injectable } from '@nestjs/common';
import { OnEvent } from 'src/decorators.js';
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
    if (!newVersionCheck.enabled || !newVersionCheck.rufhEnabled) {
      return;
    }

    // The last check may have run on an older image or another channel, and a failed check keeps what it found.
    const state = await rufhReleaseState(this.systemMetadataRepository).get();
    const { sourceRef } = this.configRepository.getEnv().buildMetadata;
    if (state?.release && isNewerRufhRelease(sourceRef, state.release.releaseTag, newVersionCheck.channel)) {
      this.websocketRepository.clientSend('on_new_rufh_release', userId, state.release);
    }
  }
}
