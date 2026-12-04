import pino from 'pino';
import type { ITelemetryService } from '@azureflow/domain';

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

export class StructuredTelemetryService implements ITelemetryService {
  constructor(private readonly logger: AppLogger) {}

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
    // No-op for synchronous pino stdout stream; overridden in App Insights adapter (Phase 14).
  }
}
