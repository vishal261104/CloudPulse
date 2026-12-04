import { describe, expect, it } from 'vitest';
import type { OutboxDispatchPayload } from '@cloudpulse/domain';
import { LocalQueueBus } from '../src/index.js';

function makePayload(overrides: Partial<OutboxDispatchPayload> = {}): OutboxDispatchPayload {
  return {
    jobId: 'job_1',
    userId: 'ten_1',
    jobType: 'PDF_PROCESSING',
    priority: 'HIGH',
    scheduledAt: null,
    dispatchSeq: 1,
    correlationId: 'corr_1',
    ...overrides,
  };
}

describe('Phase 6: LocalQueueBus (Service Bus Parity)', () => {
  it('routes messages by priority subscription and reports accurate metrics', async () => {
    const bus = new LocalQueueBus();
    await bus.publishDispatch(makePayload({ jobId: 'j1', priority: 'HIGH' }), {
      messageId: 'outbox_j1_1',
      correlationId: 'c1',
    });
    await bus.publishDispatch(makePayload({ jobId: 'j2', priority: 'LOW' }), {
      messageId: 'outbox_j2_1',
      correlationId: 'c2',
    });

    const metrics = await bus.getMetrics();
    const high = metrics.find((m) => m.queueId === 'sub-high')!;
    const normal = metrics.find((m) => m.queueId === 'sub-normal')!;
    const low = metrics.find((m) => m.queueId === 'sub-low')!;

    expect(high.activeMessageCount).toBe(1);
    expect(normal.activeMessageCount).toBe(0);
    expect(low.activeMessageCount).toBe(1);
  });

  it('deduplicates identical messageId within the duplicate detection window', async () => {
    const bus = new LocalQueueBus();
    const payload = makePayload();
    await bus.publishDispatch(payload, { messageId: 'outbox_dup_1', correlationId: 'c1' });
    await bus.publishDispatch(payload, { messageId: 'outbox_dup_1', correlationId: 'c1' });

    const metrics = await bus.getMetrics();
    expect(metrics.find((m) => m.queueId === 'sub-high')!.activeMessageCount).toBe(1);
  });

  it('schedules future messages and cancels them by sequenceNumber', async () => {
    const bus = new LocalQueueBus();
    const future = new Date(Date.now() + 60_000);
    const { sequenceNumber } = await bus.publishDispatch(makePayload({ priority: 'NORMAL' }), {
      messageId: 'outbox_sched_1',
      correlationId: 'c1',
      scheduledEnqueueTimeUtc: future,
    });

    expect(sequenceNumber).toBeTruthy();
    expect(bus.receiveNext('NORMAL')).toBeNull();

    let metrics = await bus.getMetrics();
    expect(metrics.find((m) => m.queueId === 'sub-normal')!.scheduledMessageCount).toBe(1);

    await bus.cancelScheduled(sequenceNumber!);
    metrics = await bus.getMetrics();
    expect(metrics.find((m) => m.queueId === 'sub-normal')!.scheduledMessageCount).toBe(0);
  });

  it('moves poison messages to dead-letter queue after maxDeliveryCount', async () => {
    const bus = new LocalQueueBus({ maxDeliveryCount: 2, lockDurationMs: 100 });
    await bus.publishDispatch(makePayload({ priority: 'HIGH' }), {
      messageId: 'outbox_poison_1',
      correlationId: 'c1',
    });

    const t0 = Date.now();
    const d1 = bus.receiveNext('HIGH', t0 + 10)!;
    expect(d1.deliveryCount).toBe(1);
    bus.abandonMessage('HIGH', d1.lockToken!);

    const d2 = bus.receiveNext('HIGH', t0 + 20)!;
    expect(d2.deliveryCount).toBe(2);
    bus.abandonMessage('HIGH', d2.lockToken!);

    // 3rd receive exceeds maxDeliveryCount=2 and routes to DLQ
    expect(bus.receiveNext('HIGH', t0 + 30)).toBeNull();
    const dlqMsg = bus.receiveDeadLetter('HIGH');
    expect(dlqMsg?.messageId).toBe('outbox_poison_1');
    expect(dlqMsg?.deadLetterReason).toBe('MaxDeliveryCountExceeded');
  });
});
