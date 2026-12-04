import '@azure/functions-extensions-servicebus';
import { app, type InvocationContext } from '@azure/functions';
import {
  messageBodyAsJson,
  type ServiceBusMessageContext,
} from '@azure/functions-extensions-servicebus';
import type { JobPriority, OutboxDispatchPayload } from '@cloudpulse/domain';
import type { WorkerRunner } from '../runtime/workerRunner.js';

const PRIORITY_TRIGGERS: Array<{
  profile: 'high' | 'normal' | 'low';
  priority: JobPriority;
  functionName: string;
  subscriptionName: string;
}> = [
  {
    profile: 'high',
    priority: 'HIGH',
    functionName: 'workerHighPriority',
    subscriptionName: 'sub-high',
  },
  {
    profile: 'normal',
    priority: 'NORMAL',
    functionName: 'workerNormalPriority',
    subscriptionName: 'sub-normal',
  },
  {
    profile: 'low',
    priority: 'LOW',
    functionName: 'workerLowPriority',
    subscriptionName: 'sub-low',
  },
];

export function registerPriorityWorkerFunctions(
  activeProfile: 'ops' | 'high' | 'normal' | 'low' | 'all',
  getRunner: () => Promise<WorkerRunner>,
): void {
  const topicName = process.env.SERVICEBUS_TOPIC_NAME ?? 'jobs-dispatch';

  for (const trigger of PRIORITY_TRIGGERS) {
    if (activeProfile !== 'all' && activeProfile !== trigger.profile) {
      continue;
    }

    app.serviceBusTopic(trigger.functionName, {
      connection: 'ServiceBusConnection',
      topicName,
      subscriptionName: trigger.subscriptionName,
      sdkBinding: true,
      cardinality: 'one',
      handler: async (sbContext: ServiceBusMessageContext, context: InvocationContext) => {
        const message = sbContext.messages[0];
        if (!message) return;

        const runner = await getRunner();
        const payload = messageBodyAsJson<OutboxDispatchPayload>(message);

        const outcome = await runner.processMessage({
          payload,
          deliveryCount: message.deliveryCount ?? 1,
          actions: {
            complete: () => sbContext.actions.complete(message),
            abandon: () => sbContext.actions.abandon(message),
            deadLetter: (reason, description) =>
              sbContext.actions.deadletter(message, {
                deadLetterReason: reason,
                deadLetterErrorDescription: description,
              }),
            renewLock: () => sbContext.actions.renewMessageLock(message),
          },
        });

        context.log(`Worker ${trigger.functionName} processed job ${payload.jobId}: ${outcome}`);
      },
    });
  }
}
