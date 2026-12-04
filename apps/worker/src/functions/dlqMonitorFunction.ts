import '@azure/functions-extensions-servicebus';
import { app, type InvocationContext } from '@azure/functions';
import {
  messageBodyAsJson,
  type ServiceBusMessageContext,
} from '@azure/functions-extensions-servicebus';
import type { OutboxDispatchPayload } from '@cloudpulse/domain';
import type { DlqMonitorService } from '../ops/dlqMonitor.js';

const DLQ_SUBSCRIPTIONS = [
  { name: 'dlqMonitorHigh', subscriptionName: 'sub-high/$deadletterqueue' },
  { name: 'dlqMonitorNormal', subscriptionName: 'sub-normal/$deadletterqueue' },
  { name: 'dlqMonitorLow', subscriptionName: 'sub-low/$deadletterqueue' },
] as const;

export function registerDlqMonitorFunctions(getMonitor: () => Promise<DlqMonitorService>): void {
  const topicName = process.env.SERVICEBUS_TOPIC_NAME ?? 'jobs-dispatch';

  for (const sub of DLQ_SUBSCRIPTIONS) {
    app.serviceBusTopic(sub.name, {
      connection: 'ServiceBusConnection',
      topicName,
      subscriptionName: sub.subscriptionName,
      sdkBinding: true,
      cardinality: 'one',
      handler: async (sbContext: ServiceBusMessageContext, context: InvocationContext) => {
        const message = sbContext.messages[0];
        if (!message) return;

        const monitor = await getMonitor();
        const payload = messageBodyAsJson<OutboxDispatchPayload>(message);
        const result = await monitor.handleDeadLetter({
          payload,
          deadLetterReason: message.deadLetterReason ?? undefined,
          deadLetterErrorDescription: message.deadLetterErrorDescription ?? undefined,
          deliveryCount: message.deliveryCount,
        });

        if (result.action === 'ETAG_CONFLICT_RETRY') {
          context.warn(`DLQ ETag conflict for job ${payload.jobId}, abandoning for retry`);
          await sbContext.actions.abandon(message);
          return;
        }

        await sbContext.actions.complete(message);
      },
    });
  }
}
