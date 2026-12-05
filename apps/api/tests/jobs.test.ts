import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  LocalBlobStorageService,
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  hashEmailToUserDocId,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import { ConflictError } from '@cloudpulse/domain';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { signAccessToken } from '../src/auth/tokens.js';
import { loadApiEnv } from '../src/config/env.js';

function makeTestEnv(overrides: Record<string, string> = {}) {
  return loadApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters-long',
    JWT_REFRESH_SECRET: 'test-refresh-secret-min-32-characters-long',
    COOKIE_SECURE: 'false',
    ...overrides,
  });
}

async function makeContext() {
  const env = makeTestEnv();
  const db = new LocalStoreDatabase();
  const storage = new LocalBlobStorageService();
  const repositories: RepositorySet = {
    provider: 'local',
    users: new LocalUserRepository(db),
    jobs: new LocalJobRepository(db),
    jobEvents: new LocalJobEventRepository(db),
    workers: new LocalWorkerRepository(db),
    idempotency: new LocalIdempotencyRepository(db),
    localDb: db,
  };
  const app = createApp(env, { repositories, storage });

  const regA = await request(app).post('/api/v1/auth/register').send({
    email: 'usera@example.com',
    name: 'User A',
    password: 'Password123',
  });
  const regB = await request(app).post('/api/v1/auth/register').send({
    email: 'userb@example.com',
    name: 'User B',
    password: 'Password123',
  });

  const adminEntity = await repositories.users.create({
    id: hashEmailToUserDocId('admin@example.com'),
    userId: 'ten_admin',
    email: 'admin@example.com',
    name: 'Admin',
    passwordHash: await hashPassword('AdminPass123'),
    role: 'ADMIN',
    isActive: true,
    refreshTokens: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const adminToken = signAccessToken(adminEntity, env);

  return {
    env,
    app,
    repositories,
    storage,
    userAToken: regA.body.accessToken as string,
    userAId: regA.body.user.userId as string,
    userBToken: regB.body.accessToken as string,
    adminToken,
  };
}

describe('Phase 5: Job Submission & Management APIs', () => {
  it('submits all 5 job types, uploads blobs, and creates atomic OUTBOX records', async () => {
    const { app, userAToken, repositories } = await makeContext();

    // 1. PDF_PROCESSING (multipart)
    const pdfRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .field('jobType', 'PDF_PROCESSING')
      .field('jobName', 'Invoice PDF')
      .field('priority', 'HIGH')
      .field('payload', JSON.stringify({ operation: 'extract_text' }))
      .attach('file', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'), 'invoice.pdf');
    expect(pdfRes.status).toBe(202);
    expect(pdfRes.body.job.status).toBe('QUEUED');
    expect(pdfRes.body.job.inputFile.blobPath).toContain('invoice.pdf');

    // 2. IMAGE_COMPRESSION (multipart PNG magic bytes)
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imgRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .field('jobType', 'IMAGE_COMPRESSION')
      .field('jobName', 'Avatar Compress')
      .field('payload', JSON.stringify({ quality: 80, format: 'webp' }))
      .attach('file', pngBuf, 'avatar.png');
    expect(imgRes.status).toBe(202);

    // 3. CSV_PROCESSING (inlineCsv)
    const csvRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'CSV_PROCESSING',
        jobName: 'Sales CSV',
        payload: { operation: 'normalize', inlineCsv: 'id,amount\n1,100\n' },
      });
    expect(csvRes.status).toBe(202);

    // 4. BULK_EMAIL_SIMULATION
    const emailRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Newsletter Blast',
        priority: 'LOW',
        payload: {
          recipients: ['a@example.com', 'b@example.com'],
          subject: 'Monthly Update',
          templateBody: 'Hello subscribers!',
        },
      });
    expect(emailRes.status).toBe(202);

    // 5. FILE_TRANSFORMATION + future scheduledAt -> SCHEDULED
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const txRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'FILE_TRANSFORMATION',
        jobName: 'Future Transform',
        scheduledAt: futureIso,
        payload: { targetFormat: 'json', inlineContent: 'hello world' },
      });
    expect(txRes.status).toBe(202);
    expect(txRes.body.job.status).toBe('SCHEDULED');

    // Verify 5 pending OUTBOX records exist (API did NOT publish directly to Service Bus)
    const pendingOutbox = await repositories.jobs.listPendingOutbox(20);
    expect(pendingOutbox).toHaveLength(5);
  });

  it('rejects invalid payloads, missing files, bad magic bytes, and past scheduledAt', async () => {
    const { app, userAToken } = await makeContext();

    // Missing file for PDF_PROCESSING
    const noFile = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({ jobType: 'PDF_PROCESSING', jobName: 'No File', payload: {} });
    expect(noFile.status).toBe(400);

    // Bad PDF magic header
    const badMagic = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .field('jobType', 'PDF_PROCESSING')
      .field('jobName', 'Fake PDF')
      .attach('file', Buffer.from('NOT_A_PDF'), 'fake.pdf');
    expect(badMagic.status).toBe(400);
    expect(badMagic.body.error.message).toMatch(/%PDF-/);

    // Past scheduledAt
    const pastRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Past Job',
        scheduledAt: '2020-01-01T00:00:00.000Z',
        payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
      });
    expect(pastRes.status).toBe(400);
  });

  it('handles Idempotency-Key replay and rejects payload mismatch', async () => {
    const { app, userAToken, repositories } = await makeContext();
    const payload = {
      jobType: 'BULK_EMAIL_SIMULATION',
      jobName: 'Idempotent Email',
      payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
    };

    const first = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .set('Idempotency-Key', 'client-req-100')
      .send(payload);
    expect(first.status).toBe(202);
    expect(first.body.idempotentReplay).toBe(false);

    const replay = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .set('Idempotency-Key', 'client-req-100')
      .send(payload);
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.job.id).toBe(first.body.job.id);

    // Still only 1 outbox record
    expect(await repositories.jobs.listPendingOutbox()).toHaveLength(1);

    // Different payload with same Idempotency-Key -> 409
    const mismatch = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .set('Idempotency-Key', 'client-req-100')
      .send({ ...payload, jobName: 'Different Name' });
    expect(mismatch.status).toBe(409);
  });

  it('enforces authentication, cross-user isolation, and ADMIN access', async () => {
    const { app, userAToken, userBToken, adminToken } = await makeContext();

    // Unauthenticated -> 401
    const unauth = await request(app).get('/api/v1/jobs');
    expect(unauth.status).toBe(401);

    // User A creates a job
    const createRes = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Private Job',
        payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
      });
    const jobId = createRes.body.job.id as string;

    // User B cannot read, cancel, or retry User A's job
    const bGet = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set('Authorization', `Bearer ${userBToken}`);
    expect(bGet.status).toBe(404);

    const bCancel = await request(app)
      .post(`/api/v1/jobs/${jobId}/cancel`)
      .set('Authorization', `Bearer ${userBToken}`);
    expect(bCancel.status).toBe(404);

    // Admin can inspect User A's job and list across users
    const adminGet = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminGet.status).toBe(200);
    expect(adminGet.body.job.id).toBe(jobId);

    const adminList = await request(app)
      .get('/api/v1/admin/jobs')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect(adminList.body.items).toHaveLength(1);
  });

  it('supports cancellation, cooperative PROCESSING cancel, retry, and state machine guards', async () => {
    const { app, userAToken, userAId, repositories } = await makeContext();

    const res = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Cancel & Retry Test',
        payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
      });
    const jobId = res.body.job.id as string;

    // Cancel QUEUED -> CANCELLED
    const cancelRes = await request(app)
      .post(`/api/v1/jobs/${jobId}/cancel`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.job.status).toBe('CANCELLED');

    // Retrying CANCELLED job must fail via state machine (409)
    const retryCancelled = await request(app)
      .post(`/api/v1/jobs/${jobId}/retry`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(retryCancelled.status).toBe(409);

    // Create a second job and simulate FAILED state -> manual retry -> QUEUED + new OUTBOX
    const res2 = await request(app)
      .post('/api/v1/jobs')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobType: 'BULK_EMAIL_SIMULATION',
        jobName: 'Retryable Job',
        payload: { recipients: ['a@example.com'], subject: 'Hi', templateBody: 'Body' },
      });
    const job2 = (await repositories.jobs.getById(res2.body.job.id, userAId))!;
    const failedJob = await repositories.jobs.replaceWithEtag(
      { ...job2, status: 'FAILED' },
      job2._etag!,
    );

    const retryRes = await request(app)
      .post(`/api/v1/jobs/${failedJob.id}/retry`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(retryRes.status).toBe(202);
    expect(retryRes.body.job.status).toBe('QUEUED');
    expect(retryRes.body.job.dispatchSeq).toBe(2);

    // Simulate PROCESSING cooperative cancellation
    const loaded2 = (await repositories.jobs.getById(failedJob.id, userAId))!;
    await repositories.jobs.replaceWithEtag({ ...loaded2, status: 'PROCESSING' }, loaded2._etag!);
    const coopCancel = await request(app)
      .post(`/api/v1/jobs/${failedJob.id}/cancel`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(coopCancel.status).toBe(200);
    expect(coopCancel.body.job.status).toBe('PROCESSING');
    expect(coopCancel.body.job.cancellationRequested).toBe(true);

    // History timeline recorded all transitions
    const historyRes = await request(app)
      .get(`/api/v1/jobs/${failedJob.id}/history`)
      .set('Authorization', `Bearer ${userAToken}`);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.events.map((e: { eventType: string }) => e.eventType)).toEqual([
      'JOB_CREATED',
      'MANUAL_RETRY_REQUESTED',
      'CANCELLATION_REQUESTED',
    ]);
  });

  it('paginates and filters user jobs and detects concurrent ETag updates', async () => {
    const { app, userAToken, userAId, repositories } = await makeContext();

    await request(app)
      .post('/api/v1/jobs/batch')
      .set('Authorization', `Bearer ${userAToken}`)
      .send({
        jobs: [
          {
            jobType: 'BULK_EMAIL_SIMULATION',
            jobName: 'Batch 1',
            priority: 'HIGH',
            payload: { recipients: ['a@example.com'], subject: '1', templateBody: '1' },
          },
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'Batch 2',
            priority: 'LOW',
            payload: { operation: 'normalize', inlineCsv: 'a\n1\n' },
          },
          {
            jobType: 'BULK_EMAIL_SIMULATION',
            jobName: 'Batch 3',
            priority: 'NORMAL',
            payload: { recipients: ['b@example.com'], subject: '3', templateBody: '3' },
          },
        ],
      });

    const page1 = await request(app)
      .get('/api/v1/jobs?limit=2')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.continuationToken).toBe('2');

    const filtered = await request(app)
      .get('/api/v1/jobs?jobType=CSV_PROCESSING')
      .set('Authorization', `Bearer ${userAToken}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.items).toHaveLength(1);
    expect(filtered.body.items[0].jobName).toBe('Batch 2');

    // Concurrent ETag conflict check
    const firstJob = await repositories.jobs.getById(page1.body.items[0].id, userAId);
    const staleEtag = firstJob!._etag!;
    await repositories.jobs.replaceWithEtag({ ...firstJob!, jobName: 'Updated First' }, staleEtag);
    await expect(
      repositories.jobs.replaceWithEtag({ ...firstJob!, status: 'CANCELLED' }, staleEtag),
    ).rejects.toThrow(ConflictError);
  });

  it('enforces production secret/cookie validation and per-route auth rate limiting', async () => {
    // Production rejects default dev secrets and insecure cookies
    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        COOKIE_SECURE: 'false',
      }),
    ).toThrow(/Invalid API environment/);

    expect(() =>
      loadApiEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'real-prod-access-secret-at-least-32-chars',
        JWT_REFRESH_SECRET: 'real-prod-refresh-secret-at-least-32-chars',
        COOKIE_SECURE: 'true',
      }),
    ).not.toThrow();

    // Per-route auth rate limiter returns 429 when AUTH_RATE_LIMIT_MAX is exceeded in non-test mode
    const strictEnv = loadApiEnv({
      NODE_ENV: 'development',
      LOG_LEVEL: 'silent',
      AUTH_RATE_LIMIT_MAX: '2',
    });
    const strictApp = createApp(strictEnv);

    await request(strictApp).post('/api/v1/auth/login').send({ email: 'a@b.com', password: 'x' });
    await request(strictApp).post('/api/v1/auth/login').send({ email: 'a@b.com', password: 'x' });
    const limited = await request(strictApp)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.com', password: 'x' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('supports multipart batch file uploads for CSV processing and file transformation', async () => {
    const { app, userAToken } = await makeContext();

    // 1. Multi-file 1-to-1 batch CSV upload
    const csvBatchRes = await request(app)
      .post('/api/v1/jobs/batch')
      .set('Authorization', `Bearer ${userAToken}`)
      .field(
        'jobs',
        JSON.stringify([
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'CSV Batch 1',
            priority: 'NORMAL',
            payload: { operation: 'normalize' },
          },
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'CSV Batch 2',
            priority: 'HIGH',
            payload: { operation: 'aggregate' },
          },
        ]),
      )
      .attach('files', Buffer.from('dept,amt\neng,10\n'), {
        filename: 'one.csv',
        contentType: 'text/csv',
      })
      .attach('files', Buffer.from('dept,amt\nsales,20\n'), {
        filename: 'two.csv',
        contentType: 'text/csv',
      });

    expect(csvBatchRes.status).toBe(202);
    expect(csvBatchRes.body.count).toBe(2);
    expect(csvBatchRes.body.jobs[0].inputFile.blobPath).toContain('one.csv');
    expect(csvBatchRes.body.jobs[1].inputFile.blobPath).toContain('two.csv');

    // 2. Single shared file across multiple FILE_TRANSFORMATION batch jobs
    const txBatchRes = await request(app)
      .post('/api/v1/jobs/batch')
      .set('Authorization', `Bearer ${userAToken}`)
      .field(
        'jobs',
        JSON.stringify([
          {
            jobType: 'FILE_TRANSFORMATION',
            jobName: 'TX Batch 1',
            priority: 'LOW',
            payload: { targetFormat: 'json', uppercase: false, trimWhitespace: true },
          },
          {
            jobType: 'FILE_TRANSFORMATION',
            jobName: 'TX Batch 2',
            priority: 'LOW',
            payload: { targetFormat: 'json', uppercase: false, trimWhitespace: true },
          },
        ]),
      )
      .attach('files', Buffer.from('line1\nline2\n'), {
        filename: 'shared.txt',
        contentType: 'text/plain',
      });

    expect(txBatchRes.status).toBe(202);
    expect(txBatchRes.body.count).toBe(2);
    expect(txBatchRes.body.jobs[0].inputFile.blobPath).toContain('shared.txt');
    expect(txBatchRes.body.jobs[1].inputFile.blobPath).toContain('shared.txt');

    // 3. Mismatched file count vs batch size returns 400
    const mismatchRes = await request(app)
      .post('/api/v1/jobs/batch')
      .set('Authorization', `Bearer ${userAToken}`)
      .field(
        'jobs',
        JSON.stringify([
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'Mismatch 1',
            priority: 'NORMAL',
            payload: { operation: 'normalize' },
          },
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'Mismatch 2',
            priority: 'NORMAL',
            payload: { operation: 'normalize' },
          },
          {
            jobType: 'CSV_PROCESSING',
            jobName: 'Mismatch 3',
            priority: 'NORMAL',
            payload: { operation: 'normalize' },
          },
        ]),
      )
      .attach('files', Buffer.from('a\n1\n'), {
        filename: 'f1.csv',
        contentType: 'text/csv',
      })
      .attach('files', Buffer.from('a\n2\n'), {
        filename: 'f2.csv',
        contentType: 'text/csv',
      });

    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.body.error.code).toBe('VALIDATION_ERROR');
  });
});
