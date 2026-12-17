import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redis } from '../../src/lib/redis';
import { authClientIpBucket, authRateLimit } from '../../src/modules/auth/rate-limit';

function rateLimitedApp(bucket: string, trustProxy: false | number, policy: { ipLimit: number; accountLimit: number; identityField: 'email' }) {
  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(express.json());
  app.post('/limited', authRateLimit(bucket, policy), (req, res) => res.json({ ip: req.ip }));
  return app;
}

async function removeBucketKeys(bucket: string): Promise<void> {
  let cursor = '0';
  const pattern = `codesentinel:auth-rate:${bucket}:*`;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = next;
    if (keys.length) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('independent Redis authentication rate-limit buckets', () => {
  const buckets = ['account-shared', 'ip-shared', 'independent', 'spoofed-forwarded'];

  beforeAll(async () => {
    if (redis.status === 'wait') await redis.connect();
    expect(await redis.ping()).toBe('PONG');
  });

  afterAll(async () => {
    await Promise.all(buckets.map(removeBucketKeys));
  });

  it('shares an account bucket across IPs and normalized email variants', async () => {
    const app = rateLimitedApp('account-shared', 1, { ipLimit: 10, accountLimit: 2, identityField: 'email' });
    const email = '  PERSON@example.test  ';
    await request(app).post('/limited').set('X-Forwarded-For', '198.51.100.10').send({ email }).expect(200);
    await request(app).post('/limited').set('X-Forwarded-For', '198.51.100.20').send({ email: 'person@EXAMPLE.test' }).expect(200);
    await request(app).post('/limited').set('X-Forwarded-For', '198.51.100.30').send({ email: 'person@example.test' }).expect(429);
  });

  it('shares an IP bucket across account identities and ignores spoofed forwarding when proxy trust is disabled', async () => {
    const app = rateLimitedApp('ip-shared', false, { ipLimit: 2, accountLimit: 10, identityField: 'email' });
    const first = await request(app).post('/limited').set('X-Forwarded-For', '203.0.113.1').send({ email: 'one@example.test' }).expect(200);
    const second = await request(app).post('/limited').set('X-Forwarded-For', '203.0.113.2').send({ email: 'two@example.test' }).expect(200);
    expect(first.body.ip).toBe(second.body.ip);
    await request(app).post('/limited').set('X-Forwarded-For', '203.0.113.3').send({ email: 'three@example.test' }).expect(429);
  });

  it('enforces IP and account limits independently', async () => {
    const app = rateLimitedApp('independent', 1, { ipLimit: 3, accountLimit: 1, identityField: 'email' });
    await request(app).post('/limited').set('X-Forwarded-For', '192.0.2.1').send({ email: 'same@example.test' }).expect(200);
    await request(app).post('/limited').set('X-Forwarded-For', '192.0.2.2').send({ email: 'same@example.test' }).expect(429);
    await request(app).post('/limited').set('X-Forwarded-For', '192.0.2.2').send({ email: 'different@example.test' }).expect(200);
    await request(app).post('/limited').set('X-Forwarded-For', '192.0.2.2').send({ email: 'third@example.test' }).expect(200);
    await request(app).post('/limited').set('X-Forwarded-For', '192.0.2.2').send({ email: 'fourth@example.test' }).expect(429);
  });

  it('groups IPv6 clients in the same /56 and separates different /56 subnets', () => {
    expect(authClientIpBucket('2001:db8:abcd:1200::1')).toBe(authClientIpBucket('2001:db8:abcd:12ff::1'));
    expect(authClientIpBucket('2001:db8:abcd:1200::1')).not.toBe(authClientIpBucket('2001:db8:abcd:1300::1'));
  });
});
