import type { ITelemetryService } from '@cloudpulse/domain';
import type { AppLogger } from '@cloudpulse/telemetry';
import type { HeartbeatService } from './heartbeatService.js';

export interface GracefulShutdownOptions {
  heartbeat?: HeartbeatService;
  telemetry: ITelemetryService;
  logger: AppLogger;
  onClose?: () => Promise<void>;
  drainTimeoutMs?: number;
  exitFn?: (code: number) => void;
}

export function createGracefulShutdownHandler(options: GracefulShutdownOptions) {
  let shuttingDown = false;
  const exit = options.exitFn ?? ((code: number) => process.exit(code));

  return async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    options.logger.info({ signal }, 'Worker graceful shutdown initiated');

    try {
      if (options.heartbeat) {
        await options.heartbeat.drainAndStop(options.drainTimeoutMs ?? 20_000);
      }
      if (options.onClose) {
        await options.onClose();
      }
      await options.telemetry.flush();
      options.logger.info('Worker graceful shutdown completed cleanly');
      exit(0);
    } catch (err) {
      options.logger.error({ err }, 'Error during worker graceful shutdown');
      exit(1);
    }
  };
}

export function registerWorkerSignalHandlers(options: GracefulShutdownOptions): () => Promise<void> {
  const handler = createGracefulShutdownHandler(options);
  process.on('SIGTERM', () => void handler('SIGTERM'));
  process.on('SIGINT', () => void handler('SIGINT'));
  return () => handler('MANUAL');
}
