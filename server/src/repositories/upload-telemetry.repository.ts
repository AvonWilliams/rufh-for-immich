import { Injectable } from '@nestjs/common';
import { MetricService } from 'nestjs-otel';
import { ImmichTelemetry } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';

// The upload failure counter carries the reason as an attribute, which Immich's MetricGroupRepository does not pass
// on. It uses the same MetricService and the same switch as Immich's `api` metrics group.
@Injectable()
export class UploadTelemetryRepository {
  private enabled: boolean;

  constructor(
    private metricService: MetricService,
    configRepository: ConfigRepository,
  ) {
    this.enabled = configRepository.getEnv().telemetry.metrics.has(ImmichTelemetry.Api);
  }

  countFailure(reason: string): void {
    if (this.enabled) {
      this.metricService.getCounter('immich.uploads.failed').add(1, { reason });
    }
  }
}
