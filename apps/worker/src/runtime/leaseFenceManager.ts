import { randomUUID } from 'node:crypto';
import { executionLeaseDocId } from '@cloudpulse/azure-adapters';
import {
  ConflictError,
  type ExecutionLeaseEntity,
  type IIdempotencyRepository,
} from '@cloudpulse/domain';

export type LeaseAcquireResult =
  | {
      acquired: true;
      lease: ExecutionLeaseEntity;
      isTakeover: boolean;
    }
  | {
      acquired: false;
      reason: 'ALREADY_COMPLETED' | 'ACTIVE_LEASE_HELD';
    };

export class LeaseFenceManager {
  constructor(private readonly idempotency: IIdempotencyRepository) {}

  async acquireOrStealLease(
    jobId: string,
    dispatchSeq: number,
    workerId: string,
    leaseDurationMs: number,
  ): Promise<LeaseAcquireResult> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + leaseDurationMs).toISOString();
    const executionId = `exe_${randomUUID()}`;

    const existing = await this.idempotency.getExecutionLease(jobId);

    if (!existing) {
      const candidate: ExecutionLeaseEntity = {
        id: executionLeaseDocId(jobId),
        partitionKey: jobId,
        docType: 'EXECUTION_LEASE',
        jobId,
        leaseEpoch: 1,
        dispatchSeq,
        executionId,
        workerId,
        leaseStatus: 'LOCKED',
        leaseExpiresAt: expiresIso,
        updatedAt: nowIso,
        ttl: 604_800,
      };
      try {
        const created = await this.idempotency.createExecutionLease(candidate);
        return { acquired: true, lease: created, isTakeover: false };
      } catch (err) {
        if (err instanceof ConflictError) {
          return { acquired: false, reason: 'ACTIVE_LEASE_HELD' };
        }
        throw err;
      }
    }

    if (existing.leaseStatus === 'COMPLETED' && dispatchSeq <= existing.dispatchSeq) {
      return { acquired: false, reason: 'ALREADY_COMPLETED' };
    }

    const existingExpiresMs = new Date(existing.leaseExpiresAt).getTime();
    const isExpired = existingExpiresMs <= nowMs;
    const isNewerDispatch = dispatchSeq > existing.dispatchSeq;

    if (existing.leaseStatus === 'LOCKED' && !isExpired && !isNewerDispatch) {
      return { acquired: false, reason: 'ACTIVE_LEASE_HELD' };
    }

    // Expired crash lease OR newer retry/replay dispatch -> bump monotonic leaseEpoch
    try {
      const stolen = await this.idempotency.replaceExecutionLease(
        {
          ...existing,
          leaseEpoch: existing.leaseEpoch + 1,
          dispatchSeq: Math.max(existing.dispatchSeq, dispatchSeq),
          executionId,
          workerId,
          leaseStatus: 'LOCKED',
          leaseExpiresAt: expiresIso,
          updatedAt: nowIso,
        },
        existing._etag!,
      );
      return { acquired: true, lease: stolen, isTakeover: true };
    } catch (err) {
      if (err instanceof ConflictError) {
        return { acquired: false, reason: 'ACTIVE_LEASE_HELD' };
      }
      throw err;
    }
  }

  async renewLease(
    jobId: string,
    leaseEpoch: number,
    executionId: string,
    leaseDurationMs: number,
  ): Promise<ExecutionLeaseEntity> {
    const existing = await this.idempotency.getExecutionLease(jobId);
    if (
      !existing ||
      existing.leaseStatus !== 'LOCKED' ||
      existing.leaseEpoch !== leaseEpoch ||
      existing.executionId !== executionId
    ) {
      throw new ConflictError('Worker fenced out during lease renewal', {
        reason: 'LEASE_FENCED',
      });
    }

    const nowMs = Date.now();
    return this.idempotency.replaceExecutionLease(
      {
        ...existing,
        leaseExpiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      },
      existing._etag!,
    );
  }

  async completeLease(jobId: string, leaseEpoch: number, executionId: string): Promise<void> {
    const existing = await this.idempotency.getExecutionLease(jobId);
    if (
      !existing ||
      existing.leaseEpoch !== leaseEpoch ||
      existing.executionId !== executionId
    ) {
      return;
    }
    await this.idempotency
      .replaceExecutionLease(
        {
          ...existing,
          leaseStatus: 'COMPLETED',
          updatedAt: new Date().toISOString(),
        },
        existing._etag!,
      )
      .catch((err) => {
        if (!(err instanceof ConflictError)) throw err;
      });
  }
}
