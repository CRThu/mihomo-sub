import { describe, expect, test } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  LoginRateLimiter,
  MAX_CONCURRENT_SCRYPT,
  ScryptBusyError,
  constantTimeEquals,
  createAuthData,
  createSessionCookieValue,
  generateSessionSecret,
  generateSubscriptionToken,
  verifyAdminPassword,
  verifySessionCookieValue,
  withScryptLimit,
} from '../../src/server/auth.ts';

describe('密码哈希（scrypt）、会话签名与常量时间比对', () => {
  const secret = 'test-session-secret-0123456789abcdef';

  test('generateSessionSecret 与 generateSubscriptionToken 返回随机 base64url 字符串', () => {
    const s1 = generateSessionSecret();
    const s2 = generateSessionSecret();
    const t1 = generateSubscriptionToken();
    const t2 = generateSubscriptionToken();
    expect(s1.length).toBeGreaterThanOrEqual(40);
    expect(t1.length).toBeGreaterThanOrEqual(40);
    expect(s1).not.toBe(s2);
    expect(t1).not.toBe(t2);
  });

  test('createAuthData 与 verifyAdminPassword 正确校验密码并拒绝非法哈希格式', async () => {
    const auth = await createAuthData('strong-pass-123');
    expect(auth.passwordHash.startsWith('scrypt$')).toBe(true);
    expect(await verifyAdminPassword('strong-pass-123', auth.passwordHash)).toBe(true);
    expect(await verifyAdminPassword('wrong-pass', auth.passwordHash)).toBe(false);
    expect(await verifyAdminPassword('strong-pass-123', '$argon2id$legacy')).toBe(false);
    expect(await verifyAdminPassword('strong-pass-123', 'scrypt$$abc')).toBe(false);
    expect(await verifyAdminPassword('strong-pass-123', 'scrypt$bad$short')).toBe(false);
  });

  test('verifySessionCookieValue 校验正常、过期、篡改及损坏 payload', () => {
    const valid = createSessionCookieValue(secret);
    expect(verifySessionCookieValue(valid, secret)).toBe(true);
    expect(verifySessionCookieValue(undefined, secret)).toBe(false);
    expect(verifySessionCookieValue('only-one-part', secret)).toBe(false);
    expect(verifySessionCookieValue(`${valid}x`, secret)).toBe(false);

    const expiredPayload = Buffer.from(JSON.stringify({ exp: Date.now() - 10_000 }), 'utf8').toString('base64url');
    const expiredSig = createHmac('sha256', secret).update(expiredPayload).digest('base64url');
    expect(verifySessionCookieValue(`${expiredPayload}.${expiredSig}`, secret)).toBe(false);

    const badJsonPayload = Buffer.from('{bad-json', 'utf8').toString('base64url');
    const badJsonSig = createHmac('sha256', secret).update(badJsonPayload).digest('base64url');
    expect(verifySessionCookieValue(`${badJsonPayload}.${badJsonSig}`, secret)).toBe(false);
  });

  test('constantTimeEquals 正确处理相等、同长不等与异长不等', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true);
    expect(constantTimeEquals('abc', 'abd')).toBe(false);
    expect(constantTimeEquals('short', 'much-longer-string')).toBe(false);
  });

  test('LoginRateLimiter 5 次失败锁定 300s、窗口过期、成功重置及 max=1000 容量淘汰', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({ nowMs: () => now });

    expect(limiter.check('1.2.3.4')).toEqual({ allowed: true });
    for (let i = 0; i < 4; i += 1) {
      limiter.recordFailure('1.2.3.4');
      expect(limiter.check('1.2.3.4').allowed).toBe(true);
    }

    // 第 5 次失败触发 300s 锁定
    limiter.recordFailure('1.2.3.4');
    const locked = limiter.check('1.2.3.4');
    expect(locked.allowed).toBe(false);
    expect(locked.retryAfterSeconds).toBe(300);

    // 锁定期间其他 IP 不受影响，且继续记录失败不会延长锁定
    expect(limiter.check('5.6.7.8').allowed).toBe(true);
    now += 100_000;
    limiter.recordFailure('1.2.3.4');
    expect(limiter.check('1.2.3.4')).toEqual({ allowed: false, retryAfterSeconds: 200 });

    // 锁定期满后自动恢复
    now += 200_000;
    expect(limiter.check('1.2.3.4')).toEqual({ allowed: true });

    // 60s 窗口过期后重新计数，不与旧失败累加
    for (let i = 0; i < 4; i += 1) limiter.recordFailure('9.9.9.9');
    now += 60_000;
    limiter.recordFailure('9.9.9.9');
    expect(limiter.check('9.9.9.9').allowed).toBe(true);

    // reset 立即清除失败记录
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('reset.ip');
    expect(limiter.check('reset.ip').allowed).toBe(false);
    limiter.reset('reset.ip');
    expect(limiter.check('reset.ip').allowed).toBe(true);

    // 超过 1000 条记录时按插入顺序淘汰最旧项
    const capLimiter = new LoginRateLimiter({ maxFailures: 1, nowMs: () => now });
    capLimiter.recordFailure('ip-0');
    expect(capLimiter.check('ip-0').allowed).toBe(false);
    for (let i = 1; i <= 1000; i += 1) {
      capLimiter.recordFailure(`ip-${i}`);
    }
    expect(capLimiter.check('ip-0').allowed).toBe(true);
    expect(capLimiter.check('ip-1').allowed).toBe(false);
    expect(capLimiter.check('ip-1000').allowed).toBe(false);
  });

  test('withScryptLimit 与并发 scrypt 限制最多 2 个并发并立即抛出 ScryptBusyError', async () => {
    expect(MAX_CONCURRENT_SCRYPT).toBe(2);
    let releaseA!: () => void;
    let releaseB!: () => void;
    const p1 = withScryptLimit(() => new Promise<string>((resolve) => { releaseA = () => resolve('a'); }));
    const p2 = withScryptLimit(() => new Promise<string>((resolve) => { releaseB = () => resolve('b'); }));
    await expect(withScryptLimit(async () => 'c')).rejects.toBeInstanceOf(ScryptBusyError);

    releaseA();
    releaseB();
    expect(await Promise.all([p1, p2])).toEqual(['a', 'b']);

    // 异常退出后计数器必须在 finally 归还，后续调用恢复正常
    await expect(
      withScryptLimit(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await withScryptLimit(async () => 'ok')).toBe('ok');

    // 真实 createAuthData/verifyAdminPassword 同时发起 3 个请求，超额者立即抛 ScryptBusyError
    const auth = await createAuthData('concurrent-pass');
    const settled = await Promise.allSettled([
      verifyAdminPassword('concurrent-pass', auth.passwordHash),
      verifyAdminPassword('concurrent-pass', auth.passwordHash),
      verifyAdminPassword('concurrent-pass', auth.passwordHash),
    ]);
    const busyCount = settled.filter(
      (r) => r.status === 'rejected' && r.reason instanceof ScryptBusyError,
    ).length;
    expect(busyCount).toBeGreaterThanOrEqual(1);
    expect(await verifyAdminPassword('concurrent-pass', auth.passwordHash)).toBe(true);
  });
});
