import { describe, expect, it } from 'vitest';
import { formatBytes, formatTime, parseUserInfo } from '../../src/web/types.ts';

describe('formatBytes 字节格式化', () => {
  it('覆盖非法值、字节级、小数位与 >=100 取整分支', () => {
    expect(formatBytes(-1)).toBe('-');
    expect(formatBytes(Number.NaN)).toBe('-');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('-');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(120 * 1024)).toBe('120 KB');
  });
});

describe('parseUserInfo 流量格式化', () => {
  const GIB = 1024 ** 3;

  it('存在 total 时显示 A / B', () => {
    expect(parseUserInfo(`upload=${100 * GIB}; download=${370 * GIB}; total=${1024 * GIB}`)).toBe('470 GB / 1.0 TB');
  });

  it('total=0 或缺失时统一显示 A / ∞', () => {
    expect(parseUserInfo(`upload=${200 * GIB}; download=${270 * GIB}; total=0`)).toBe('470 GB / ∞');
    expect(parseUserInfo(`upload=${470 * GIB}`)).toBe('470 GB / ∞');
  });

  it('无流量且无到期时间或字段非法时返回 null', () => {
    expect(parseUserInfo(undefined)).toBeNull();
    expect(parseUserInfo('upload=0; download=0; total=0')).toBeNull();
    expect(parseUserInfo('invalid; upload=abc; total=0')).toBeNull();
  });

  it('带 expire 时用 · 拼接在流量之后', () => {
    const expireSec = Math.floor(new Date('2027-01-01T00:00:00Z').getTime() / 1000);
    const expectedDate = new Date(expireSec * 1000).toLocaleDateString('zh-CN');
    expect(parseUserInfo(`download=${470 * GIB}; expire=${expireSec}`)).toBe(`470 GB / ∞ · 到期 ${expectedDate}`);
  });
});

describe('formatTime 时间格式化', () => {
  it('空值返回占位符 -，非法字符串原样返回，正常 ISO 按本地中文格式输出', () => {
    expect(formatTime(undefined)).toBe('-');
    expect(formatTime('')).toBe('-');
    expect(formatTime('not-a-date')).toBe('not-a-date');
    const iso = '2026-12-28T06:00:00.000Z';
    expect(formatTime(iso)).toBe(new Date(iso).toLocaleString('zh-CN', { hour12: false }));
  });
});
