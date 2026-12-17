import { createHmac } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { env } from '../../config/env';
import { redis } from '../../lib/redis';
import { normalizeEmail } from '../users/email';

export interface AuthRateLimitPolicy {
  ipLimit: number;
  accountLimit: number;
  identityField?: 'email' | 'token';
  windowMs?: number;
}

const incrementScript = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n";

function hmacKey(value: string): string {
  return createHmac('sha256', env.SESSION_SECRET).update(value).digest('hex');
}

export function authClientIpBucket(ip: string): string {
  return hmacKey(ipKeyGenerator(ip, 56));
}

export function authAccountBucket(email: string): string {
  const normalized = normalizeEmail(email);
  return hmacKey(normalized);
}

function accountIdentity(request: Request, field: AuthRateLimitPolicy['identityField']): string {
  if (field === 'email') {
    const candidate = request.body?.email;
    if (typeof candidate === 'string') {
      try { return authAccountBucket(candidate); } catch { /* Invalid addresses still share a bounded account bucket. */ }
    }
  }
  if (field === 'token') {
    const candidate = request.body?.token;
    if (typeof candidate === 'string' && candidate.length > 0) return hmacKey(candidate);
  }
  return hmacKey('missing-account-identity');
}

export function authRateLimit(bucket: string, policy: AuthRateLimitPolicy): RequestHandler {
  const windowMs = policy.windowMs ?? 60_000;
  return (request, response, next) => {
    const ipKey = `codesentinel:auth-rate:${bucket}:ip:${authClientIpBucket(request.ip ?? 'unknown')}`;
    const accountKey = `codesentinel:auth-rate:${bucket}:account:${accountIdentity(request, policy.identityField)}`;
    void Promise.all([
      redis.eval(incrementScript, 1, ipKey, windowMs),
      redis.eval(incrementScript, 1, accountKey, windowMs),
    ]).then(([ipCount, accountCount]) => {
      if (Number(ipCount) > policy.ipLimit || Number(accountCount) > policy.accountLimit) {
        response.status(429).json({ error: { message: 'Too many requests. Try again later.', statusCode: 429 } });
        return;
      }
      next();
    }).catch(next);
  };
}
