import { EventEmitter } from 'node:events';
import type { IRealtimePublisher, JobStatusNotification } from '@cloudpulse/domain';

export interface LocalRealtimeOptions {
  /** Optional internal API endpoint so a separate local worker process can notify the API SSE stream. */
  bridgeEndpointUrl?: string;
}

/**
 * In-process EventEmitter + optional cross-process HTTP bridge for local development without Azure SignalR.
 */
export class LocalRealtimePublisher implements IRealtimePublisher {
  private readonly emitter = new EventEmitter();
  private readonly bridgeEndpointUrl?: string;

  constructor(options: LocalRealtimeOptions = {}) {
    this.emitter.setMaxListeners(100);
    this.bridgeEndpointUrl = options.bridgeEndpointUrl;
  }

  onJobUpdated(listener: (notification: JobStatusNotification) => void): () => void {
    this.emitter.on('jobUpdated', listener);
    return () => {
      this.emitter.off('jobUpdated', listener);
    };
  }

  emitLocal(notification: JobStatusNotification): void {
    this.emitter.emit('jobUpdated', notification);
  }

  async publishJobUpdate(notification: JobStatusNotification): Promise<void> {
    this.emitLocal(notification);

    if (!this.bridgeEndpointUrl) {
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    timeout.unref();

    try {
      await fetch(this.bridgeEndpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notification),
        signal: controller.signal,
      });
    } catch {
      // Best-effort local bridge: API may not be running during unit tests or CLI runs.
    } finally {
      clearTimeout(timeout);
    }
  }
}
