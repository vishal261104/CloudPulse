import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  hashEmailToUserDocId,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import { ForbiddenError, type JobEntity } from '@cloudpulse/domain';
import { createApp } from '../src/app.js';
import { hashPassword, hashToken, verifyPassword } from '../src/auth/password.js';
import { signAccessToken } from '../src/auth/tokens.js';
import { loadApiEnv } from '../src/config/env.js';
import { assertJobOwnership } from '../src/middleware/auth.js';
import { REFRESH_COOKIE_NAME } from '../src/routes/v1/authRoutes.js';

function makeTestContext() {
  const env = loadApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters-long',
    JWT_REFRESH_SECRET: 'test-refresh-secret-min-32-characters-long',
    COOKIE_SECURE: 'false',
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
  const app = createApp(env, { repositories });
  return { env, repositories, app };
}

function extractCookieValue(setCookieHeader: string[] | string | undefined, name: string): string | null {
  const cookies = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const cookie of cookies) {
    if (cookie.startsWith(`${name}=`)) {
      return cookie.slice(name.length + 1).split(';')[0] ?? null;
    }
  }
  return null;
}

describe('Phase 4: Password Hashing & Job Ownership Unit Tests', () => {
  it('hashes and verifies passwords with bcrypt', async () => {
    const hash = await hashPassword('StrongPass123');
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(await verifyPassword('StrongPass123', hash)).toBe(true);
    expect(await verifyPassword('WrongPass123', hash)).toBe(false);
  });

  it('enforces strict job ownership for USER and allows ADMIN', () => {
    const job = { id: 'job_1', userId: 'ten_owner' } as JobEntity;
    expect(() =>
      assertJobOwnership(job, {
        userId: 'ten_owner',
        emailKey: 'usr_1',
        email: 'owner@example.com',
        role: 'USER',
      }),
    ).not.toThrow();

    expect(() =>
      assertJobOwnership(job, {
        userId: 'ten_other',
        emailKey: 'usr_2',
        email: 'other@example.com',
        role: 'USER',
      }),
    ).toThrow(ForbiddenError);

    expect(() =>
      assertJobOwnership(job, {
        userId: 'ten_admin',
        emailKey: 'usr_3',
        email: 'admin@example.com',
        role: 'ADMIN',
      }),
    ).not.toThrow();
  });
});

describe('Phase 4: Auth & RBAC Integration Tests', () => {
  it('registers a user, hashes refresh token in DB, sets HttpOnly cookie, and blocks duplicates', async () => {
    const { app, repositories } = makeTestContext();

    const res = await request(app).post('/api/v1/auth/register').send({
      email: 'Alice@Example.com',
      name: 'Alice Chen',
      password: 'Password123',
    });

    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeTypeOf('string');
    expect(res.body.user.email).toBe('alice@example.com');
    expect(res.body.user.role).toBe('USER');
    expect(res.body.user.passwordHash).toBeUndefined();

    const rawCookie = extractCookieValue(res.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(rawCookie).toBeTruthy();
    const setCookieStr = String(res.headers['set-cookie']);
    expect(setCookieStr).toContain('HttpOnly');
    expect(setCookieStr).toContain('SameSite=Strict');

    // Verify stored refresh token is hashed, never plaintext
    const storedUser = await repositories.users.getByEmail('alice@example.com');
    expect(storedUser?.refreshTokens).toHaveLength(1);
    expect(storedUser?.refreshTokens[0]?.tokenHash).toBe(hashToken(rawCookie!));
    expect(storedUser?.refreshTokens[0]?.tokenHash).not.toBe(rawCookie);

    // Duplicate email (different casing) returns 409
    const dupRes = await request(app).post('/api/v1/auth/register').send({
      email: 'alice@example.com',
      name: 'Alice 2',
      password: 'Password123',
    });
    expect(dupRes.status).toBe(409);
  });

  it('validates registration input with Zod', async () => {
    const { app } = makeTestContext();
    const res = await request(app).post('/api/v1/auth/register').send({
      email: 'not-an-email',
      name: 'A',
      password: 'weak',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rotates refresh tokens and revokes all sessions on refresh token reuse', async () => {
    const { app } = makeTestContext();
    const agent = request.agent(app);

    const regRes = await agent.post('/api/v1/auth/register').send({
      email: 'bob@example.com',
      name: 'Bob Builder',
      password: 'Password123',
    });
    const token1Cookie = extractCookieValue(regRes.headers['set-cookie'], REFRESH_COOKIE_NAME)!;

    // First refresh rotates token1 -> token2
    const refreshRes1 = await agent.post('/api/v1/auth/refresh');
    expect(refreshRes1.status).toBe(200);
    const token2Cookie = extractCookieValue(refreshRes1.headers['set-cookie'], REFRESH_COOKIE_NAME)!;
    expect(token2Cookie).not.toBe(token1Cookie);

    // Replay old token1 -> triggers reuse detection & revokes entire family
    const replayRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${token1Cookie}`);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.message).toMatch(/reuse detected/i);

    // Token2 must now also be revoked
    const token2AfterBreach = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${token2Cookie}`);
    expect(token2AfterBreach.status).toBe(401);
  });

  it('revokes refresh token on logout and clears cookie', async () => {
    const { app } = makeTestContext();
    const regRes = await request(app).post('/api/v1/auth/register').send({
      email: 'carol@example.com',
      name: 'Carol Danvers',
      password: 'Password123',
    });
    const refreshCookie = extractCookieValue(regRes.headers['set-cookie'], REFRESH_COOKIE_NAME)!;

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshCookie}`);
    expect(logoutRes.status).toBe(204);

    // Using logged-out refresh token must fail
    const afterLogout = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshCookie}`);
    expect(afterLogout.status).toBe(401);
  });

  it('supports profile read/update and revokes sessions on password change', async () => {
    const { app } = makeTestContext();
    const regRes = await request(app).post('/api/v1/auth/register').send({
      email: 'dave@example.com',
      name: 'Dave',
      password: 'Password123',
    });
    const accessToken = regRes.body.accessToken as string;
    const refreshCookie = extractCookieValue(regRes.headers['set-cookie'], REFRESH_COOKIE_NAME)!;

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.name).toBe('Dave');

    const patchRes = await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: 'Dave Updated' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.user.name).toBe('Dave Updated');

    const pwRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ currentPassword: 'Password123', newPassword: 'NewPassword456' });
    expect(pwRes.status).toBe(204);

    // Old refresh token invalidated after password change
    const refreshAfterPw = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${refreshCookie}`);
    expect(refreshAfterPw.status).toBe(401);

    // New password works for login
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: 'dave@example.com',
      password: 'NewPassword456',
    });
    expect(loginRes.status).toBe(200);
  });

  it('enforces RBAC on /api/v1/admin/users (401 unauth, 403 USER, 200 ADMIN)', async () => {
    const { app, env, repositories } = makeTestContext();

    // Unauthenticated -> 401
    const unauth = await request(app).get('/api/v1/admin/users');
    expect(unauth.status).toBe(401);

    // Regular USER -> 403
    const regUser = await request(app).post('/api/v1/auth/register').send({
      email: 'user@example.com',
      name: 'Regular User',
      password: 'Password123',
    });
    const userRes = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${regUser.body.accessToken}`);
    expect(userRes.status).toBe(403);

    // ADMIN -> 200 without leaking passwordHash or refreshTokens
    const adminEntity = await repositories.users.create({
      id: hashEmailToUserDocId('admin@example.com'),
      userId: 'ten_admin',
      email: 'admin@example.com',
      name: 'Platform Admin',
      passwordHash: await hashPassword('AdminPass123'),
      role: 'ADMIN',
      isActive: true,
      refreshTokens: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const adminToken = signAccessToken(adminEntity, env);

    const adminRes = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.items.length).toBeGreaterThanOrEqual(2);
    expect(adminRes.body.items[0].passwordHash).toBeUndefined();
    expect(adminRes.body.items[0].refreshTokens).toBeUndefined();
  });
});
