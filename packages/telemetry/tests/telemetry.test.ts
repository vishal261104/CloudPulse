import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  createTelemetryService,
  StructuredTelemetryService,
  withCorrelation,
} from '../src/index.js';

describe('Telemetry Logger', () => {
  it('attaches correlationId and redacts sensitive fields', () => {
    const stream = new PassThrough();
    let output = '';
    stream.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const base = createLogger({ serviceName: 'api-test', level: 'info', destination: stream });
    const reqLog = withCorrelation(base, 'corr_123');
    reqLog.info({ authorization: 'Bearer secret', userId: 'ten_1' }, 'request received');

    const parsed = JSON.parse(output.trim());
    expect(parsed.service).toBe('api-test');
    expect(parsed.correlationId).toBe('corr_123');
    expect(parsed.authorization).toBe('[REDACTED]');
    expect(parsed.userId).toBe('ten_1');
  });

  it('tracks structured events via ITelemetryService', async () => {
    const stream = new PassThrough();
    let output = '';
    stream.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const logger = createLogger({ serviceName: 'worker-test', destination: stream });
    const telemetry = new StructuredTelemetryService(logger);
    telemetry.trackMetric('job_duration_ms', 420, { jobType: 'PDF_PROCESSING' });
    await telemetry.flush();

    const parsed = JSON.parse(output.trim());
    expect(parsed.telemetryType).toBe('metric');
    expect(parsed.metricName).toBe('job_duration_ms');
    expect(parsed.value).toBe(420);
  });

  it('falls back to StructuredTelemetryService when App Insights connection string is empty', async () => {
    const stream = new PassThrough();
    const logger = createLogger({ serviceName: 'fallback-test', destination: stream });
    const telemetry = createTelemetryService(logger, '');
    expect(telemetry).toBeInstanceOf(StructuredTelemetryService);
    await telemetry.flush();
  });
});
