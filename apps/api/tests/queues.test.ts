import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalQueueBus,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import { createApp } from '../src/app.js';
import { loadApiEnv } from '../src/config/env.js';

describe('Phase 6: Queue Metrics API & Backpressure', () => {
  it('exposes /api/v1/queues endpoints and enforces backpressure threshold', async () => {
    const env = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      MAX_QUEUE_DEPTH_BACKPRESSURE: '2',
    });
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
    const queuePublisher = new LocalQueueBus();
    const app = createApp(env, { repositories, queuePublisher });

    const reg = await request(app).post('/api/v1/auth/register').send({
      email: 'q@example.com',
      name: 'Queue User',
      password: 'Password123',
    });
    const token = reg.body.accessToken as string;

    await queuePublisher.publishDispatch(
      {
        jobId: 'j1',
        userId: 'u1',
        jobType: 'PDF_PROCESSING',
        priority: 'HIGH',
        scheduledAt: null,
        dispatchSeq: 1,
        correlationId: 'c1',
      },
      { messageId: 'm1', correlationId: 'c1' },
    );

    const listRes = await request(app)
      .get('/api/v1/queues')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.queues).toHaveLength(3);

    const metricsRes = await request(app)
      .get('/api/v1/queues/sub-high/metrics')
      .set('Authorization', `Bearer ${token}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.metrics.activeMessageCount).toBe(1);

    // Push depth to threshold (2) -> job submission returns 429 backpressure
    await queuePublisher.publishDispatch(
      {
        jobId: 'j2',
        userId: 'u1',
        jobType: 'PDF_PROCESSING',
        priority: 'NORMAL',
        scheduledAt: null,
        dispatchSeq: 1,
        correlationId: 'c2',
      },
      { messageId: 'm2', correlationId: 'c2' },
    );

    const bpRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Blocked by Backpressure',
        payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
      });
    expect(bpRes.status).toBe(429);
    expect(bpRes.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
