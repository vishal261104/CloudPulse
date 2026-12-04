import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LocalQueueBus } from '@cloudpulse/azure-adapters';
import type { JobPriority } from '@cloudpulse/domain';
import { createWorkerRuntime, loadWorkerEnv } from './index.js';
import { registerWorkerSignalHandlers } from './runtime/gracefulShutdown.js';

/** Load root `.env` into `process.env` when running locally via Node 22+. */
function loadRootEnvFile(): void {
  if (process.env.NODE_ENV === 'test') return;
  const envPath = resolve(import.meta.dirname, '../../../.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
}

/** Run the local polling worker loop for outbox dispatch, priority queues, and DLQ reconciliation. */
async function startLocalWorker(): Promise<void> {
  loadRootEnvFile();
  const env = loadWorkerEnv();
  if (env.QUEUE_PROVIDER !== 'local') {
    throw new Error(
      'localDevRunner is only for QUEUE_PROVIDER=local. For Azure Service Bus, use Azure Functions host.',
    );
  }

  const runtime = await createWorkerRuntime(env);
  const bus = runtime.queuePublisher as LocalQueueBus;

  runtime.heartbeat.start();
  let stopped = false;

  registerWorkerSignalHandlers({
    heartbeat: runtime.heartbeat,
    telemetry: runtime.telemetry,
    logger: runtime.logger,
    onClose: async () => {
      stopped = true;
    },
  });

  runtime.logger.info(
    {
      workerId: runtime.workerId,
      dbProvider: runtime.repositories.provider,
      queueProvider: env.QUEUE_PROVIDER,
      storageProvider: env.STORAGE_PROVIDER,
    },
    'CloudPulse local worker loop started (polling outbox + priority queues)',
  );

  const priorities: JobPriority[] = ['HIGH', 'NORMAL', 'LOW'];

  const poll = async (): Promise<void> => {
    if (stopped || runtime.heartbeat.isDraining()) return;

    try {
      // 1. Dispatch pending outbox records (local Change Feed equivalent)
      const pending = await runtime.repositories.jobs.listPendingOutbox(25);
      if (pending.length > 0) {
        await runtime.outboxDispatcher.processBatch(pending);
      }

      // 2. Process priority queues in HIGH -> NORMAL -> LOW order
      for (const priority of priorities) {
        const msg = bus.receiveNext(priority);
        if (!msg) continue;

        await runtime.workerRunner.processMessage({
          payload: msg.body,
          deliveryCount: msg.deliveryCount,
          actions: {
            complete: async () => {
              bus.completeMessage(priority, msg.lockToken!);
            },
            abandon: async () => {
              bus.abandonMessage(priority, msg.lockToken!);
            },
            deadLetter: async (reason, description) => {
              bus.deadLetterMessage(priority, msg.lockToken!, reason, description);
            },
          },
        });
      }

      // 3. Reconcile any dead-lettered messages
      for (const priority of priorities) {
        const dlqMsg = bus.receiveDeadLetter(priority);
        if (dlqMsg) {
          await runtime.dlqMonitor.handleDeadLetter({
            payload: dlqMsg.body,
            deadLetterReason: dlqMsg.deadLetterReason,
            deadLetterErrorDescription: dlqMsg.deadLetterErrorDescription,
            deliveryCount: dlqMsg.deliveryCount,
          });
        }
      }
    } catch (err) {
      runtime.logger.error({ err }, 'Error in local worker poll iteration');
    }

    if (!stopped) {
      setTimeout(() => void poll(), 400);
    }
  };

  void poll();
}

startLocalWorker().catch((err) => {
  console.error('Fatal local worker startup error:', err);
  process.exit(1);
});
