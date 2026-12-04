import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadApiEnv } from '../src/config/env.js';

describe('API Bootstrap & Health', () => {
  const env = loadApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
  });
  const app = createApp(env);

  it('returns 200 on /health with active providers and correlation ID', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toMatch(/^corr_/);
    expect(res.body.status).toBe('ok');
    expect(res.body.providers).toEqual({
      db: 'local',
      queue: 'local',
      storage: 'local',
      realtime: 'local',
    });
  });

  it('preserves caller X-Correlation-Id header', async () => {
    const res = await request(app).get('/ready').set('x-correlation-id', 'corr_client_42');
    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toBe('corr_client_42');
  });

  it('rejects invalid environment config via Zod', () => {
    expect(() => loadApiEnv({ API_PORT: '99999' })).toThrow(/Invalid API environment/);
  });
});
