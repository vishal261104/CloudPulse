import { DefaultAzureCredential } from '@azure/identity';
import {
  ServiceBusAdministrationClient,
  ServiceBusClient,
  type ServiceBusMessage,
  type ServiceBusSender,
} from '@azure/service-bus';
import {
  TransientError,
  type IQueuePublisher,
  type JobPriority,
  type OutboxDispatchPayload,
  type QueueMessageOptions,
  type QueueRuntimeMetrics,
} from '@cloudpulse/domain';
import { PRIORITY_SUBSCRIPTIONS } from '../local/localQueue.js';

export interface AzureServiceBusOptions {
  connectionString?: string;
  fullyQualifiedNamespace?: string;
  topicName?: string;
}

export class AzureServiceBusPublisher implements IQueuePublisher {
  private readonly client: ServiceBusClient;
  private readonly adminClient: ServiceBusAdministrationClient;
  private readonly sender: ServiceBusSender;
  private readonly topicName: string;

  constructor(options: AzureServiceBusOptions) {
    this.topicName = options.topicName ?? 'jobs-dispatch';

    if (options.connectionString) {
      this.client = new ServiceBusClient(options.connectionString);
      this.adminClient = new ServiceBusAdministrationClient(options.connectionString);
    } else if (options.fullyQualifiedNamespace) {
      const credential = new DefaultAzureCredential();
      this.client = new ServiceBusClient(options.fullyQualifiedNamespace, credential);
      this.adminClient = new ServiceBusAdministrationClient(
        options.fullyQualifiedNamespace,
        credential,
      );
    } else {
      throw new Error(
        'Either SERVICEBUS_NAMESPACE (Managed Identity) or SERVICEBUS_CONNECTION_STRING is required when QUEUE_PROVIDER=servicebus',
      );
    }

    this.sender = this.client.createSender(this.topicName);
  }

  async publishDispatch(
    payload: OutboxDispatchPayload,
    options: QueueMessageOptions,
  ): Promise<{ sequenceNumber: string | null }> {
    const message: ServiceBusMessage = {
      messageId: options.messageId,
      correlationId: options.correlationId,
      contentType: 'application/json',
      body: payload,
      applicationProperties: {
        priority: payload.priority,
        jobType: payload.jobType,
        dispatchSeq: payload.dispatchSeq,
      },
    };

    try {
      if (options.scheduledEnqueueTimeUtc) {
        const [seq] = await this.sender.scheduleMessages(message, options.scheduledEnqueueTimeUtc);
        return { sequenceNumber: seq ? seq.toString() : null };
      }

      await this.sender.sendMessages(message);
      return { sequenceNumber: null };
    } catch (err) {
      throw new TransientError(
        'Azure Service Bus publish failed',
        'SERVICEBUS_PUBLISH_ERROR',
        { messageId: options.messageId, topicName: this.topicName },
        err,
      );
    }
  }

  async cancelScheduled(sequenceNumber: string): Promise<void> {
    try {
      const LongMod = await import('long');
      const Long = LongMod.default;
      await this.sender.cancelScheduledMessages(Long.fromString(sequenceNumber));
    } catch (err) {
      throw new TransientError(
        'Azure Service Bus cancelScheduledMessages failed',
        'SERVICEBUS_CANCEL_ERROR',
        { sequenceNumber },
        err,
      );
    }
  }

  async getMetrics(): Promise<QueueRuntimeMetrics[]> {
    const priorities: JobPriority[] = ['HIGH', 'NORMAL', 'LOW'];
    const results: QueueRuntimeMetrics[] = [];

    for (const priority of priorities) {
      const subName = PRIORITY_SUBSCRIPTIONS[priority];
      try {
        const props = await this.adminClient.getSubscriptionRuntimeProperties(
          this.topicName,
          subName,
        );
        results.push({
          queueId: subName,
          priority,
          activeMessageCount: props.activeMessageCount,
          scheduledMessageCount: 0,
          deadLetterMessageCount: props.deadLetterMessageCount,
          totalMessageCount: props.totalMessageCount,
        });
      } catch (err) {
        throw new TransientError(
          `Failed to read Service Bus metrics for ${subName}`,
          'SERVICEBUS_METRICS_ERROR',
          { subName },
          err,
        );
      }
    }

    return results;
  }

  async close(): Promise<void> {
    await this.sender.close();
    await this.client.close();
  }
}
