import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import { createApp } from '../src/app.js';
import { loadApiEnv } from '../src/config/env.js';

describe('Phase 8: Worker Monitoring API (/api/v1/workers)', () => {
  it('lists workers with ACTIVE, STALE, and OFFLINE health classification and returns 404 for unknown ID', async () => {
    const env = loadApiEnv({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const db = new LocalStoreDatabase();
    const repositories: RepositorySet = {
      provider: 'local',
      users: new LocalUserRepository(db),
      jobs: new LocalJobRepository(db),
      jobEvents: new LocalJobEventRepository(db),
      workers: new LocalWorkerRepository(db),
      idempotency: new LocalIdempotencyRepository(db),
      localDb: db,
    };
    const app = createApp(env, { repositories });

    const reg = await request(app).post('/api/v1/auth/register').send({
      email: 'ops@example.com',
      name: 'Ops User',
      password: 'Password123',
    });
    const token = reg.body.accessToken as string;

    const now = Date.now();
    await repositories.workers.upsertHeartbeat({
      id: 'worker_high_1',
      hostname: 'pod-1',
      profile: 'high',
      supportedJobTypes: ['PDF_PROCESSING'],
      status: 'ACTIVE',
      concurrencyLimit: 8,
      activeJobsCount: 4,
      processedCount: 120,
      failedCount: 2,
      avgProcessingMs: 450,
      startedAt: new Date(now - 600_000).toISOString(),
      lastHeartbeatAt: new Date(now - 5_000).toISOString(),
      ttl: 86_400,
    });
    await repositories.workers.upsertHeartbeat({
      id: 'worker_low_stale',
      hostname: 'pod-2',
      profile: 'low',
      supportedJobTypes: ['CSV_PROCESSING'],
      status: 'ACTIVE',
      concurrencyLimit: 2,
      activeJobsCount: 1,
      processedCount: 10,
      failedCount: 0,
      avgProcessingMs: 800,
      startedAt: new Date(now - 600_000).toISOString(),
      lastHeartbeatAt: new Date(now - 120_000).toISOString(),
      ttl: 86_400,
    });
    await repositories.workers.upsertHeartbeat({
      id: 'worker_norm_off',
      hostname: 'pod-3',
      profile: 'normal',
      supportedJobTypes: ['IMAGE_COMPRESSION'],
      status: 'OFFLINE',
      concurrencyLimit: 4,
      activeJobsCount: 0,
      processedCount: 50,
      failedCount: 1,
      avgProcessingMs: 300,
      startedAt: new Date(now - 600_000).toISOString(),
      lastHeartbeatAt: new Date(now - 10_000).toISOString(),
      ttl: 86_400,
    });

    const listRes = await request(app)
      .get('/api/v1/workers')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.summary).toEqual({
      total: 3,
      active: 1,
      stale: 1,
      draining: 0,
      offline: 1,
      totalActiveJobs: 4,
      totalCapacity: 8,
      utilizationPercent: 50,
    });

    const oneRes = await request(app)
      .get('/api/v1/workers/worker_high_1')
      .set('Authorization', `Bearer ${token}`);
    expect(oneRes.status).toBe(200);
    expect(oneRes.body.worker.healthStatus).toBe('ACTIVE');

    const missingRes = await request(app)
      .get('/api/v1/workers/unknown_worker')
      .set('Authorization', `Bearer ${token}`);
    expect(missingRes.status).toBe(404);
  });
});
