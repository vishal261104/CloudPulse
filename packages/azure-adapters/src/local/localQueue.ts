import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type IQueuePublisher,
  type JobPriority,
  type OutboxDispatchPayload,
  type QueueMessageOptions,
  type QueueRuntimeMetrics,
} from '@cloudpulse/domain';

export const PRIORITY_SUBSCRIPTIONS: Record<JobPriority, string> = {
  HIGH: 'sub-high',
  NORMAL: 'sub-normal',
  LOW: 'sub-low',
};

export interface LocalQueueMessage {
  messageId: string;
  correlationId: string;
  body: OutboxDispatchPayload;
  applicationProperties: {
    priority: JobPriority;
    jobType: string;
    dispatchSeq: number;
  };
  sequenceNumber: string;
  enqueuedAtMs: number;
  visibleAtMs: number;
  deliveryCount: number;
  lockToken: string | null;
  lockExpiresAtMs: number | null;
  deadLetterReason?: string;
  deadLetterErrorDescription?: string;
}

/**
 * Local in-memory Service Bus simulator implementing Topic->Subscription priority routing,
 * messageId duplicate detection (10-minute window), scheduled messages & cancellation,
 * peekLock visibility timeouts, and native $deadletterqueue routing.
 * Explicitly NOT Azure Service Bus.
 */
export class LocalQueueBus implements IQueuePublisher {
  private readonly subscriptions = new Map<JobPriority, LocalQueueMessage[]>([
    ['HIGH', []],
    ['NORMAL', []],
    ['LOW', []],
  ]);
  private readonly deadLetterQueues = new Map<JobPriority, LocalQueueMessage[]>([
    ['HIGH', []],
    ['NORMAL', []],
    ['LOW', []],
  ]);
  private readonly dedupHistory = new Map<string, number>();
  private seqCounter = 1n;

  constructor(
    private readonly options: {
      dedupWindowMs?: number;
      maxDeliveryCount?: number;
      lockDurationMs?: number;
      persistFilePath?: string;
    } = {},
  ) {
    this.syncFromDisk();
  }

  private syncFromDisk(): void {
    const path = this.options.persistFilePath;
    if (!path || !existsSync(path)) return;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        subscriptions?: Record<JobPriority, LocalQueueMessage[]>;
        dlq?: Record<JobPriority, LocalQueueMessage[]>;
        dedup?: Array<[string, number]>;
        seqCounter?: string;
      };
      if (raw.subscriptions) {
        this.subscriptions.set('HIGH', raw.subscriptions.HIGH ?? []);
        this.subscriptions.set('NORMAL', raw.subscriptions.NORMAL ?? []);
        this.subscriptions.set('LOW', raw.subscriptions.LOW ?? []);
      }
      if (raw.dlq) {
        this.deadLetterQueues.set('HIGH', raw.dlq.HIGH ?? []);
        this.deadLetterQueues.set('NORMAL', raw.dlq.NORMAL ?? []);
        this.deadLetterQueues.set('LOW', raw.dlq.LOW ?? []);
      }
      if (raw.dedup) {
        this.dedupHistory.clear();
        for (const [k, v] of raw.dedup) this.dedupHistory.set(k, v);
      }
      if (raw.seqCounter) {
        this.seqCounter = BigInt(raw.seqCounter);
      }
    } catch {
      // Ignore transient concurrent read/write race in local file dev mode
    }
  }

  private flushToDisk(): void {
    const path = this.options.persistFilePath;
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        subscriptions: {
          HIGH: this.subscriptions.get('HIGH') ?? [],
          NORMAL: this.subscriptions.get('NORMAL') ?? [],
          LOW: this.subscriptions.get('LOW') ?? [],
        },
        dlq: {
          HIGH: this.deadLetterQueues.get('HIGH') ?? [],
          NORMAL: this.deadLetterQueues.get('NORMAL') ?? [],
          LOW: this.deadLetterQueues.get('LOW') ?? [],
        },
        dedup: Array.from(this.dedupHistory.entries()),
        seqCounter: this.seqCounter.toString(),
      }),
      'utf8',
    );
  }

  private get dedupWindowMs(): number {
    return this.options.dedupWindowMs ?? 10 * 60_000;
  }

  private get maxDeliveryCount(): number {
    return this.options.maxDeliveryCount ?? 5;
  }

  private get lockDurationMs(): number {
    return this.options.lockDurationMs ?? 60_000;
  }

  private pruneDedup(nowMs: number): void {
    for (const [id, expiresAt] of this.dedupHistory.entries()) {
      if (expiresAt <= nowMs) this.dedupHistory.delete(id);
    }
  }

  async publishDispatch(
    payload: OutboxDispatchPayload,
    options: QueueMessageOptions,
  ): Promise<{ sequenceNumber: string | null }> {
    this.syncFromDisk();
    const nowMs = Date.now();
    this.pruneDedup(nowMs);

    // Service Bus Duplicate Detection by messageId
    if (this.dedupHistory.has(options.messageId)) {
      return { sequenceNumber: null };
    }
    this.dedupHistory.set(options.messageId, nowMs + this.dedupWindowMs);

    const sequenceNumber = (this.seqCounter++).toString();
    const visibleAtMs = options.scheduledEnqueueTimeUtc
      ? options.scheduledEnqueueTimeUtc.getTime()
      : nowMs;

    const msg: LocalQueueMessage = {
      messageId: options.messageId,
      correlationId: options.correlationId,
      body: structuredClone(payload),
      applicationProperties: {
        priority: payload.priority,
        jobType: payload.jobType,
        dispatchSeq: payload.dispatchSeq,
      },
      sequenceNumber,
      enqueuedAtMs: nowMs,
      visibleAtMs,
      deliveryCount: 0,
      lockToken: null,
      lockExpiresAtMs: null,
    };

    this.subscriptions.get(payload.priority)!.push(msg);
    this.flushToDisk();

    return {
      sequenceNumber: options.scheduledEnqueueTimeUtc ? sequenceNumber : null,
    };
  }

  async cancelScheduled(sequenceNumber: string): Promise<void> {
    const nowMs = Date.now();
    for (const list of this.subscriptions.values()) {
      const idx = list.findIndex(
        (m) => m.sequenceNumber === sequenceNumber && m.visibleAtMs > nowMs && !m.lockToken,
      );
      if (idx !== -1) {
        list.splice(idx, 1);
        return;
      }
    }
  }

  async getMetrics(): Promise<QueueRuntimeMetrics[]> {
    this.syncFromDisk();
    const nowMs = Date.now();
    const priorities: JobPriority[] = ['HIGH', 'NORMAL', 'LOW'];
    return priorities.map((priority) => {
      const msgs = this.subscriptions.get(priority)!;
      const dlq = this.deadLetterQueues.get(priority)!;
      let activeMessageCount = 0;
      let scheduledMessageCount = 0;
      for (const m of msgs) {
        if (m.visibleAtMs > nowMs) scheduledMessageCount++;
        else activeMessageCount++;
      }
      const deadLetterMessageCount = dlq.length;
      return {
        queueId: PRIORITY_SUBSCRIPTIONS[priority],
        priority,
        activeMessageCount,
        scheduledMessageCount,
        deadLetterMessageCount,
        totalMessageCount: activeMessageCount + scheduledMessageCount + deadLetterMessageCount,
      };
    });
  }

  /** Local peekLock receive helper for testing & local worker runtime. */
  receiveNext(priority: JobPriority, nowMs = Date.now()): LocalQueueMessage | null {
    this.syncFromDisk();
    const list = this.subscriptions.get(priority)!;
    for (let i = 0; i < list.length; i++) {
      const msg = list[i]!;
      const lockExpired = msg.lockExpiresAtMs !== null && msg.lockExpiresAtMs <= nowMs;
      if (msg.lockToken && !lockExpired) continue;
      if (msg.visibleAtMs > nowMs) continue;

      if (msg.deliveryCount >= this.maxDeliveryCount) {
        list.splice(i, 1);
        msg.lockToken = null;
        msg.lockExpiresAtMs = null;
        msg.deadLetterReason = 'MaxDeliveryCountExceeded';
        msg.deadLetterErrorDescription = `Exceeded maxDeliveryCount=${this.maxDeliveryCount}`;
        this.deadLetterQueues.get(priority)!.push(msg);
        i--;
        continue;
      }

      msg.deliveryCount += 1;
      msg.lockToken = `lock_${randomUUID()}`;
      msg.lockExpiresAtMs = nowMs + this.lockDurationMs;
      this.flushToDisk();
      return structuredClone(msg);
    }
    this.flushToDisk();
    return null;
  }

  completeMessage(priority: JobPriority, lockToken: string): boolean {
    this.syncFromDisk();
    const list = this.subscriptions.get(priority)!;
    const idx = list.findIndex((m) => m.lockToken === lockToken);
    if (idx === -1) return false;
    list.splice(idx, 1);
    this.flushToDisk();
    return true;
  }

  abandonMessage(priority: JobPriority, lockToken: string): boolean {
    this.syncFromDisk();
    const list = this.subscriptions.get(priority)!;
    const msg = list.find((m) => m.lockToken === lockToken);
    if (!msg) return false;
    msg.lockToken = null;
    msg.lockExpiresAtMs = null;
    this.flushToDisk();
    return true;
  }

  deadLetterMessage(
    priority: JobPriority,
    lockToken: string,
    reason: string,
    description: string,
  ): boolean {
    this.syncFromDisk();
    const list = this.subscriptions.get(priority)!;
    const idx = list.findIndex((m) => m.lockToken === lockToken);
    if (idx === -1) return false;
    const [msg] = list.splice(idx, 1);
    msg!.lockToken = null;
    msg!.lockExpiresAtMs = null;
    msg!.deadLetterReason = reason;
    msg!.deadLetterErrorDescription = description;
    this.deadLetterQueues.get(priority)!.push(msg!);
    this.flushToDisk();
    return true;
  }

  receiveDeadLetter(priority: JobPriority): LocalQueueMessage | null {
    this.syncFromDisk();
    const dlq = this.deadLetterQueues.get(priority)!;
    const msg = dlq.shift();
    this.flushToDisk();
    return msg ? structuredClone(msg) : null;
  }

  peekDeadLetter(priority: JobPriority): LocalQueueMessage[] {
    return structuredClone(this.deadLetterQueues.get(priority)!);
  }
}
