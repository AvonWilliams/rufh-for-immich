import type { RufhReleaseEvent } from '#lib/rufh/rufh-release.ts';
import { websocketEvents } from '#lib/stores/websocket.ts';

class RufhReleaseManager {
  value = $state<RufhReleaseEvent | undefined>();

  constructor() {
    websocketEvents.on('on_new_rufh_release', (event) => (this.value = event));
  }
}

export const rufhReleaseManager = new RufhReleaseManager();
