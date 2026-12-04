import { randomUUID } from 'node:crypto';
import { hashEmailToUserDocId, normalizeEmail } from '@cloudpulse/azure-adapters';
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  type ITelemetryService,
  type IUserRepository,
  type RefreshTokenRecord,
  type UserEntity,
  type UserRole,
} from '@cloudpulse/domain';
import type { ApiEnv } from '../config/env.js';
import {
  constantTimeHashEquals,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../auth/password.js';
import type {
  ChangePasswordInput,
  LoginInput,
  RegisterInput,
  UpdateProfileInput,
} from '../auth/schemas.js';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../auth/tokens.js';

export interface PublicUserDto {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionResult {
  user: PublicUserDto;
  accessToken: string;
  refreshToken: string;
}

const MAX_STORED_REFRESH_TOKENS = 20;

export function toPublicUserDto(user: UserEntity): PublicUserDto {
  return {
    userId: user.userId,
    email: user.email,
    name: user.name,
    role: user.role,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export class AuthService {
  constructor(
    private readonly users: IUserRepository,
    private readonly telemetry: ITelemetryService,
    private readonly env: ApiEnv,
  ) {}

  private buildRefreshRecord(user: UserEntity, now: Date): {
    rawRefreshToken: string;
    record: RefreshTokenRecord;
  } {
    const tokenId = `rt_${randomUUID()}`;
    const rawRefreshToken = signRefreshToken(user, tokenId, this.env);
    const expiresAt = new Date(now.getTime() + this.env.JWT_REFRESH_TTL_DAYS * 86_400_000);
    return {
      rawRefreshToken,
      record: {
        tokenId,
        tokenHash: hashToken(rawRefreshToken),
        expiresAt: expiresAt.toISOString(),
        revokedAt: null,
      },
    };
  }

  private pruneTokenHistory(tokens: RefreshTokenRecord[], nowMs: number): RefreshTokenRecord[] {
    // Keep active tokens and recently revoked tokens (for reuse detection), capped at MAX_STORED_REFRESH_TOKENS
    const nonExpired = tokens.filter((t) => new Date(t.expiresAt).getTime() > nowMs);
    if (nonExpired.length <= MAX_STORED_REFRESH_TOKENS) return nonExpired;
    return nonExpired.slice(nonExpired.length - MAX_STORED_REFRESH_TOKENS);
  }

  async register(input: RegisterInput): Promise<AuthSessionResult> {
    const email = normalizeEmail(input.email);
    const now = new Date();
    const nowIso = now.toISOString();

    const user: UserEntity = {
      id: hashEmailToUserDocId(email),
      userId: `ten_${randomUUID()}`,
      email,
      name: input.name.trim(),
      passwordHash: await hashPassword(input.password),
      role: 'USER',
      isActive: true,
      refreshTokens: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const { rawRefreshToken, record } = this.buildRefreshRecord(user, now);
    user.refreshTokens.push(record);

    const created = await this.users.create(user);
    const accessToken = signAccessToken(created, this.env);

    this.telemetry.trackEvent('auth_user_registered', { userId: created.userId });

    return {
      user: toPublicUserDto(created),
      accessToken,
      refreshToken: rawRefreshToken,
    };
  }

  async login(input: LoginInput): Promise<AuthSessionResult> {
    const email = normalizeEmail(input.email);
    const user = await this.users.getByEmail(email);
    if (!user) {
      throw new UnauthorizedError('Invalid email or password');
    }
    if (!user.isActive) {
      throw new ForbiddenError('Account is deactivated');
    }

    const validPassword = await verifyPassword(input.password, user.passwordHash);
    if (!validPassword) {
      this.telemetry.trackEvent('auth_login_failed', { userId: user.userId });
      throw new UnauthorizedError('Invalid email or password');
    }

    const now = new Date();
    const { rawRefreshToken, record } = this.buildRefreshRecord(user, now);
    const updatedTokens = this.pruneTokenHistory([...user.refreshTokens, record], now.getTime());

    const updated = await this.users.replaceWithEtag(
      {
        ...user,
        refreshTokens: updatedTokens,
        updatedAt: now.toISOString(),
      },
      user._etag!,
    );

    const accessToken = signAccessToken(updated, this.env);
    this.telemetry.trackEvent('auth_user_logged_in', { userId: updated.userId });

    return {
      user: toPublicUserDto(updated),
      accessToken,
      refreshToken: rawRefreshToken,
    };
  }

  async refresh(rawRefreshToken: string): Promise<AuthSessionResult> {
    if (!rawRefreshToken) {
      throw new UnauthorizedError('Missing refresh token');
    }

    const claims = verifyRefreshToken(rawRefreshToken, this.env);
    const user = await this.users.getByEmail(claims.email);
    if (!user) {
      throw new UnauthorizedError('User session not found');
    }
    if (!user.isActive) {
      throw new ForbiddenError('Account is deactivated');
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const incomingHash = hashToken(rawRefreshToken);
    const existingRecord = user.refreshTokens.find((t) => t.tokenId === claims.jti);

    const isReuseOrTampered =
      !existingRecord ||
      existingRecord.revokedAt !== null ||
      !constantTimeHashEquals(incomingHash, existingRecord.tokenHash);

    if (isReuseOrTampered) {
      // Reuse detection: revoke ALL sessions for this user immediately
      const allRevoked = user.refreshTokens.map((t) => ({
        ...t,
        revokedAt: t.revokedAt ?? nowIso,
      }));
      await this.users.replaceWithEtag(
        { ...user, refreshTokens: allRevoked, updatedAt: nowIso },
        user._etag!,
      );
      this.telemetry.trackEvent('auth_refresh_reuse_detected', { userId: user.userId });
      throw new UnauthorizedError('Refresh token reuse detected; all sessions revoked');
    }

    if (new Date(existingRecord.expiresAt).getTime() <= now.getTime()) {
      throw new UnauthorizedError('Refresh token expired');
    }

    // Rotate: revoke old token, issue new token
    const { rawRefreshToken: nextRefreshToken, record: nextRecord } = this.buildRefreshRecord(
      user,
      now,
    );
    const rotatedTokens = this.pruneTokenHistory(
      [
        ...user.refreshTokens.map((t) =>
          t.tokenId === existingRecord.tokenId ? { ...t, revokedAt: nowIso } : t,
        ),
        nextRecord,
      ],
      now.getTime(),
    );

    const updated = await this.users.replaceWithEtag(
      { ...user, refreshTokens: rotatedTokens, updatedAt: nowIso },
      user._etag!,
    );

    const accessToken = signAccessToken(updated, this.env);
    this.telemetry.trackEvent('auth_token_rotated', { userId: updated.userId });

    return {
      user: toPublicUserDto(updated),
      accessToken,
      refreshToken: nextRefreshToken,
    };
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) return;
    let claims;
    try {
      claims = verifyRefreshToken(rawRefreshToken, this.env);
    } catch {
      return; // Invalid/expired token on logout still clears cookie cleanly
    }

    const user = await this.users.getByEmail(claims.email);
    if (!user || !user._etag) return;

    const nowIso = new Date().toISOString();
    const updatedTokens = user.refreshTokens.map((t) =>
      t.tokenId === claims.jti && t.revokedAt === null ? { ...t, revokedAt: nowIso } : t,
    );

    await this.users.replaceWithEtag(
      { ...user, refreshTokens: updatedTokens, updatedAt: nowIso },
      user._etag,
    );
    this.telemetry.trackEvent('auth_user_logged_out', { userId: user.userId });
  }

  async getProfile(email: string): Promise<PublicUserDto> {
    const user = await this.users.getByEmail(email);
    if (!user) throw new NotFoundError('User not found');
    return toPublicUserDto(user);
  }

  async updateProfile(email: string, input: UpdateProfileInput): Promise<PublicUserDto> {
    const user = await this.users.getByEmail(email);
    if (!user || !user._etag) throw new NotFoundError('User not found');

    const updated = await this.users.replaceWithEtag(
      {
        ...user,
        name: input.name.trim(),
        updatedAt: new Date().toISOString(),
      },
      user._etag,
    );
    return toPublicUserDto(updated);
  }

  async changePassword(email: string, input: ChangePasswordInput): Promise<void> {
    const user = await this.users.getByEmail(email);
    if (!user || !user._etag) throw new NotFoundError('User not found');

    const valid = await verifyPassword(input.currentPassword, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedError('Current password is incorrect');
    }

    const nowIso = new Date().toISOString();
    const revokedAll = user.refreshTokens.map((t) => ({
      ...t,
      revokedAt: t.revokedAt ?? nowIso,
    }));

    await this.users.replaceWithEtag(
      {
        ...user,
        passwordHash: await hashPassword(input.newPassword),
        refreshTokens: revokedAll,
        updatedAt: nowIso,
      },
      user._etag,
    );
    this.telemetry.trackEvent('auth_password_changed', { userId: user.userId });
  }
}
