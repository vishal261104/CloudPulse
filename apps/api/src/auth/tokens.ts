import jwt, { type SignOptions } from 'jsonwebtoken';
import { UnauthorizedError, type UserEntity, type UserRole } from '@cloudpulse/domain';
import type { ApiEnv } from '../config/env.js';

export interface AccessTokenClaims {
  sub: string;
  emailKey: string;
  email: string;
  role: UserRole;
  type: 'access';
}

export interface RefreshTokenClaims {
  sub: string;
  email: string;
  jti: string;
  type: 'refresh';
}

export function signAccessToken(user: UserEntity, env: ApiEnv): string {
  const payload: AccessTokenClaims = {
    sub: user.userId,
    emailKey: user.id,
    email: user.email,
    role: user.role,
    type: 'access',
  };
  const options: SignOptions = {
    expiresIn: env.JWT_ACCESS_TTL as SignOptions['expiresIn'],
    algorithm: 'HS256',
  };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, options);
}

export function verifyAccessToken(token: string, env: ApiEnv): AccessTokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
    }) as Partial<AccessTokenClaims>;

    if (
      decoded.type !== 'access' ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.email !== 'string' ||
      typeof decoded.emailKey !== 'string' ||
      (decoded.role !== 'USER' && decoded.role !== 'ADMIN')
    ) {
      throw new UnauthorizedError('Invalid access token claims');
    }

    return decoded as AccessTokenClaims;
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new UnauthorizedError('Invalid or expired access token');
  }
}

export function signRefreshToken(user: UserEntity, tokenId: string, env: ApiEnv): string {
  const payload: RefreshTokenClaims = {
    sub: user.userId,
    email: user.email,
    jti: tokenId,
    type: 'refresh',
  };
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: `${env.JWT_REFRESH_TTL_DAYS}d`,
    algorithm: 'HS256',
  });
}

export function verifyRefreshToken(token: string, env: ApiEnv): RefreshTokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET, {
      algorithms: ['HS256'],
    }) as Partial<RefreshTokenClaims>;

    if (
      decoded.type !== 'refresh' ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.email !== 'string' ||
      typeof decoded.jti !== 'string'
    ) {
      throw new UnauthorizedError('Invalid refresh token claims');
    }

    return decoded as RefreshTokenClaims;
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new UnauthorizedError('Invalid or expired refresh token');
  }
}
