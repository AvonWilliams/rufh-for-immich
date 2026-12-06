import { JobName } from 'src/enum.js';
import { QueueService } from 'src/services/queue.service.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

// The nightly stale-upload cleanup. Its place in the nightly job list is asserted in Immich's own
// queue.service.spec.ts; the switch that turns it off is tested here, apart from that file.

describe(QueueService.name, () => {
  let sut: QueueService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(QueueService));
  });

  describe('handleNightlyJobs', () => {
    it('should not queue the stale partial upload cleanup when it is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ nightlyTasks: { removeStaleUploads: false } });

      await sut.handleNightlyJobs();

      expect(mocks.job.queueAll).toHaveBeenCalledWith(
        expect.not.arrayContaining([{ name: JobName.PartialAssetCleanupQueueAll }]),
      );
    });
  });
});
