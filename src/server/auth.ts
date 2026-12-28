import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { AuthData } from './store.ts';

export const SESSION_COOKIE_NAME = 'mihomo_sub_session';
// 单管理员自托管面板使用 1 天短会话，降低 Cookie 泄露后的暴露窗口
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
const SCRYPT_PREFIX = 'scrypt';
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 64;

// 限制并发 scrypt 派生数量，防止公网并发爆破耗尽内存或阻塞事件循环
export const MAX_CONCURRENT_SCRYPT = 2;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_LOCK_MS = 300_000;
const LOGIN_TRACKER_MAX_ENTRIES = 1000;

let activeScryptCount = 0;

export class ScryptBusyError extends Error {
  constructor(message = '认证服务繁忙，请稍后重试') {
    super(message);
    this.name = 'ScryptBusyError';
  }
}

/** 立即熔断超额 scrypt 计算，避免无界排队放大资源消耗 */
export async function withScryptLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeScryptCount >= MAX_CONCURRENT_SCRYPT) {
    throw new ScryptBusyError();
  }
  activeScryptCount += 1;
  try {
    return await fn();
  } finally {
    activeScryptCount -= 1;
  }
}

interface LoginAttemptEntry {
  count: number;
  windowStart: number;
  lockedUntil: number;
}

export interface LoginRateLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  lockMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
}

/**
 * 基于内存有界 Map 的按 IP 登录失败限流器：
 * - 60s 窗口内连续失败 5 次锁定 300s
 * - 超过 maxEntries 时按插入顺序淘汰最旧项，防止伪造源 IP 撑爆内存
 */
export class LoginRateLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, LoginAttemptEntry>();

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
    this.windowMs = options.windowMs ?? LOGIN_WINDOW_MS;
    this.lockMs = options.lockMs ?? LOGIN_LOCK_MS;
    this.maxEntries = options.maxEntries ?? LOGIN_TRACKER_MAX_ENTRIES;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  check(ip: string): { allowed: boolean; retryAfterSeconds?: number } {
    const entry = this.entries.get(ip);
    if (!entry) return { allowed: true };

    const now = this.nowMs();
    if (entry.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
      };
    }

    if (entry.lockedUntil > 0 || now - entry.windowStart >= this.windowMs) {
      this.entries.delete(ip);
    }
    return { allowed: true };
  }

  recordFailure(ip: string): void {
    const now = this.nowMs();
    const existing = this.entries.get(ip);
    if (existing) {
      if (existing.lockedUntil > now) {
        return;
      }
      if (existing.lockedUntil === 0 && now - existing.windowStart < this.windowMs) {
        existing.count += 1;
        if (existing.count >= this.maxFailures) {
          existing.lockedUntil = now + this.lockMs;
        }
        return;
      }
      this.entries.delete(ip);
    }

    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(ip, {
      count: 1,
      windowStart: now,
      lockedUntil: 1 >= this.maxFailures ? now + this.lockMs : 0,
    });
  }

  reset(ip: string): void {
    this.entries.delete(ip);
  }
}

function deriveScrypt(password: string, salt: Buffer): Promise<Buffer> {
  return withScryptLimit(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, SCRYPT_KEY_BYTES, (err, key) => {
          if (err) reject(err);
          else resolve(key);
        });
      }),
  );
}

export function generateSessionSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function generateSubscriptionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 使用 Node.js 原生 scrypt 生成密码哈希，兼容 Node.js 与 Bun 双运行时 */
export async function createAuthData(password: string): Promise<AuthData> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await deriveScrypt(password, salt);
  return {
    passwordHash: `${SCRYPT_PREFIX}$${salt.toString('base64url')}$${derived.toString('base64url')}`,
    sessionSecret: generateSessionSecret(),
    updatedAt: new Date().toISOString(),
  };
}

export async function verifyAdminPassword(password: string, hash: string): Promise<boolean> {
  const parts = hash.split('$');
  if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX || !parts[1] || !parts[2]) {
    return false;
  }
  const salt = Buffer.from(parts[1], 'base64url');
  const expected = Buffer.from(parts[2], 'base64url');
  if (salt.length === 0 || expected.length !== SCRYPT_KEY_BYTES) {
    return false;
  }
  const actual = await deriveScrypt(password, salt);
  return timingSafeEqual(actual, expected);
}

function signPayload(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function createSessionCookieValue(secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Date.now() + SESSION_TTL_SECONDS * 1000 }),
    'utf8',
  ).toString('base64url');
  const signature = signPayload(payload, secret);
  return `${payload}.${signature}`;
}

export function verifySessionCookieValue(cookieValue: string | undefined, secret: string): boolean {
  if (!cookieValue) return false;
  const dotIdx = cookieValue.indexOf('.');
  if (dotIdx <= 0) return false;
  const payload = cookieValue.slice(0, dotIdx);
  const sig = cookieValue.slice(dotIdx + 1);
  const expected = signPayload(payload, secret);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return false;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}

export function constantTimeEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    // 仍做等长比对，减少长度差异造成的时序信息泄露
    timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}
