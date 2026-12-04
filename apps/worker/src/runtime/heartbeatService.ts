import os from 'node:os';
import type { IWorkerRepository, JobType, WorkerEntity, WorkerStatus } from '@cloudpulse/domain';

export class HeartbeatService {
  private timer: NodeJS.Timeout | null = null;
  private status: WorkerStatus = 'ACTIVE';
  private activeJobsCount = 0;
  private processedCount = 0;
  private failedCount = 0;
  private totalDurationMs = 0;
  private readonly startedAt = new Date().toISOString();

  constructor(
    private readonly workers: IWorkerRepository,
    private readonly config: {
      workerId: string;
      profile: WorkerEntity['profile'];
      concurrencyLimit: number;
      supportedJobTypes: JobType[];
      intervalMs?: number;
    },
  ) {}

  isDraining(): boolean {
    return this.status === 'DRAINING' || this.status === 'OFFLINE';
  }

  incrementActive(): void {
    this.activeJobsCount += 1;
  }

  decrementActive(): void {
    this.activeJobsCount = Math.max(0, this.activeJobsCount - 1);
  }

  recordSuccess(durationMs: number): void {
    this.processedCount += 1;
    this.totalDurationMs += durationMs;
  }

  recordFailure(): void {
    this.failedCount += 1;
  }

  async sendHeartbeat(): Promise<WorkerEntity> {
    const avg =
      this.processedCount > 0 ? Math.round(this.totalDurationMs / this.processedCount) : 0;
    return this.workers.upsertHeartbeat({
      id: this.config.workerId,
      hostname: os.hostname(),
      profile: this.config.profile,
      supportedJobTypes: this.config.supportedJobTypes,
      status: this.status,
      concurrencyLimit: this.config.concurrencyLimit,
      activeJobsCount: this.activeJobsCount,
      processedCount: this.processedCount,
      failedCount: this.failedCount,
      avgProcessingMs: avg,
      startedAt: this.startedAt,
      lastHeartbeatAt: new Date().toISOString(),
      ttl: 86_400,
    });
  }

  start(): void {
    if (this.timer) return;
    const intervalMs = this.config.intervalMs ?? 15_000;
    void this.sendHeartbeat().catch(() => {});
    this.timer = setInterval(() => {
      void this.sendHeartbeat().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  async drainAndStop(drainTimeoutMs = 20_000): Promise<void> {
    this.status = 'DRAINING';
    await this.sendHeartbeat().catch(() => {});

    const deadline = Date.now() + drainTimeoutMs;
    while (this.activeJobsCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.status = 'OFFLINE';
    await this.sendHeartbeat().catch(() => {});
  }
}
