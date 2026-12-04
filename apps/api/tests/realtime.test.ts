import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  AzureSignalRPublisher,
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalQueueBus,
  LocalRealtimePublisher,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import { createApp } from '../src/app.js';
import { loadApiEnv } from '../src/config/env.js';

function createTestRepos(): RepositorySet {
  const db = new LocalStoreDatabase();
  return {
    provider: 'local',
    users: new LocalUserRepository(db),
    jobs: new LocalJobRepository(db),
    jobEvents: new LocalJobEventRepository(db),
    workers: new LocalWorkerRepository(db),
    idempotency: new LocalIdempotencyRepository(db),
    localDb: db,
  };
}

describe('Phase 10: Real-Time Negotiate & Local Stream', () => {
  it('negotiates local SSE endpoint and accepts local-emit notifications', async () => {
    const env = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REALTIME_PROVIDER: 'local',
    });
    const realtimePublisher = new LocalRealtimePublisher();
    const app = createApp(env, {
      repositories: createTestRepos(),
      queuePublisher: new LocalQueueBus(),
      realtimePublisher,
    });

    const reg = await request(app).post('/api/v1/auth/register').send({
      email: 'rt@example.com',
      name: 'Realtime User',
      password: 'Password123',
    });
    const token = reg.body.accessToken as string;
    const userId = reg.body.user.userId as string;

    const neg = await request(app)
      .post('/api/v1/realtime/negotiate')
      .set('Authorization', `Bearer ${token}`);
    expect(neg.status).toBe(200);
    expect(neg.body).toEqual({
      provider: 'local',
      eventsUrl: '/api/v1/realtime/events',
    });

    const received: string[] = [];
    const unsubscribe = realtimePublisher.onJobUpdated((event) => {
      received.push(`${event.jobId}:${event.status}`);
    });

    const emitRes = await request(app)
      .post('/api/v1/realtime/local-emit')
      .send({
        jobId: 'job_123',
        userId,
        status: 'COMPLETED',
        jobType: 'CSV_PROCESSING',
        priority: 'HIGH',
        retryCount: 0,
        workerId: 'worker_high_1',
        correlationId: 'corr_123',
        timestamp: new Date().toISOString(),
      });
    unsubscribe();

    expect(emitRes.status).toBe(202);
    expect(received).toEqual(['job_123:COMPLETED']);
  });

  it('negotiates Azure SignalR Serverless client URL and JWT when REALTIME_PROVIDER=signalr', async () => {
    const env = loadApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REALTIME_PROVIDER: 'signalr',
    });
    const signalrPublisher = new AzureSignalRPublisher({
      connectionString:
        'Endpoint=https://cloudpulse-test.service.signalr.net;AccessKey=test-secret-access-key-0123456789abcdef;Version=1.0;',
      hubName: 'jobs',
    });
    const app = createApp(env, {
      repositories: createTestRepos(),
      queuePublisher: new LocalQueueBus(),
      realtimePublisher: signalrPublisher,
    });

    const reg = await request(app).post('/api/v1/auth/register').send({
      email: 'sig@example.com',
      name: 'SignalR User',
      password: 'Password123',
    });
    const token = reg.body.accessToken as string;

    const neg = await request(app)
      .post('/api/v1/realtime/negotiate')
      .set('Authorization', `Bearer ${token}`);
    expect(neg.status).toBe(200);
    expect(neg.body.provider).toBe('signalr');
    expect(neg.body.url).toBe('https://cloudpulse-test.service.signalr.net/client/?hub=jobs');
    expect(typeof neg.body.accessToken).toBe('string');
    expect((neg.body.accessToken as string).split('.')).toHaveLength(3);
  });
});
