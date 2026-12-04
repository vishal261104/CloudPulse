import pino from 'pino';
import { metrics, trace, SpanStatusCode } from '@opentelemetry/api';
import { shutdownAzureMonitor, useAzureMonitor } from '@azure/monitor-opentelemetry';
import type { ITelemetryService } from '@cloudpulse/domain';

export interface LoggerOptions {
  serviceName: string;
  level?: string;
  destination?: pino.DestinationStream;
}

export type AppLogger = pino.Logger;

export function createLogger(options: LoggerOptions): AppLogger {
  return pino(
    {
      level: options.level ?? process.env.LOG_LEVEL ?? 'info',
      base: { service: options.serviceName },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          'password',
          'passwordHash',
          'token',
          'refreshToken',
          'authorization',
          'req.headers.authorization',
          'req.headers.cookie',
        ],
        censor: '[REDACTED]',
      },
    },
    options.destination,
  );
}

export function withCorrelation(
  logger: AppLogger,
  correlationId: string,
  extra?: Record<string, unknown>,
): AppLogger {
  return logger.child({ correlationId, ...extra });
}

let azureMonitorInitialized = false;

/**
 * Initializes Azure Monitor OpenTelemetry distro when APPLICATIONINSIGHTS_CONNECTION_STRING is configured.
 * Safe to call multiple times; subsequent calls are no-ops.
 */
export function initializeAzureMonitor(connectionString?: string): boolean {
  if (azureMonitorInitialized || !connectionString || connectionString.trim().length === 0) {
    return azureMonitorInitialized;
  }
  useAzureMonitor({
    azureMonitorExporterOptions: {
      connectionString: connectionString.trim(),
    },
    instrumentationOptions: {
      http: { enabled: true },
    },
  });
  azureMonitorInitialized = true;
  return true;
}

export class StructuredTelemetryService implements ITelemetryService {
  constructor(protected readonly logger: AppLogger) {}

  trackEvent(name: string, properties?: Record<string, string | number | boolean>): void {
    this.logger.info({ telemetryType: 'event', eventName: name, ...properties }, `event:${name}`);
  }

  trackMetric(name: string, value: number, properties?: Record<string, string>): void {
    this.logger.info(
      { telemetryType: 'metric', metricName: name, value, ...properties },
      `metric:${name}`,
    );
  }

  trackException(error: Error, properties?: Record<string, string>): void {
    this.logger.error(
      { telemetryType: 'exception', err: error, ...properties },
      `exception:${error.message}`,
    );
  }

  async flush(): Promise<void> {
    // No-op for synchronous pino stdout stream.
  }
}

/**
 * Dual-sink telemetry service: logs structured JSON via Pino AND emits OpenTelemetry spans/metrics
 * exported to Azure Application Insights when initialized.
 */
export class AppInsightsTelemetryService extends StructuredTelemetryService {
  private readonly tracer = trace.getTracer('cloudpulse');
  private readonly meter = metrics.getMeter('cloudpulse');

  override trackEvent(name: string, properties?: Record<string, string | number | boolean>): void {
    super.trackEvent(name, properties);
    const span = this.tracer.startSpan(`event.${name}`);
    if (properties) {
      for (const [k, v] of Object.entries(properties)) {
        span.setAttribute(k, v);
      }
    }
    span.end();
  }

  override trackMetric(name: string, value: number, properties?: Record<string, string>): void {
    super.trackMetric(name, value, properties);
    const histogram = this.meter.createHistogram(`cloudpulse.${name}`);
    histogram.record(value, properties);
  }

  override trackException(error: Error, properties?: Record<string, string>): void {
    super.trackException(error, properties);
    const span = this.tracer.startSpan(`exception.${error.name}`);
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    if (properties) {
      for (const [k, v] of Object.entries(properties)) {
        span.setAttribute(k, v);
      }
    }
    span.end();
  }

  override async flush(): Promise<void> {
    if (azureMonitorInitialized) {
      await shutdownAzureMonitor().catch(() => {});
      azureMonitorInitialized = false;
    }
  }
}

export function createTelemetryService(
  logger: AppLogger,
  connectionString?: string,
): ITelemetryService {
  if (initializeAzureMonitor(connectionString)) {
    return new AppInsightsTelemetryService(logger);
  }
  return new StructuredTelemetryService(logger);
}
