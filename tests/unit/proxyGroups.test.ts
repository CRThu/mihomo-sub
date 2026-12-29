import { describe, expect, test } from 'vitest';
import {
  LOAD_BALANCE_STRATEGIES,
  parseProxyGroupsYaml,
  serializeProxyGroupsYaml,
  switchProxyGroupType,
} from '../../src/web/proxyGroups.ts';

describe('proxy-groups 可视化模型与 YAML 双向转换', () => {
  test('正常解析与回写，完整保留未知根字段、策略组进阶字段与尾随空格', () => {
    const raw = `
x-custom: keep-me
proxy-groups:
  - name: "节点选择 "
    type: select
    icon: https://example.com/icon.png
    hidden: false
    filter: HK|SG
    proxies:
      - $FILTER:通用清洗
      - $SOURCE:备用源
      - DIRECT
  - name: 自动测速
    type: url-test
    url: https://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
    timeout: 5000
    max-failed-times: 3
    expected-status: 204
    lazy: true
    disable-udp: false
    proxies:
      - $FILTER:香港专线
  - name: 负载均衡
    type: load-balance
    strategy: consistent-hashing
    url: https://cp.cloudflare.com
    interval: 300
    expected-status: 200/204
    proxies:
      - $SOURCE:主力源
`;

    const parsed = parseProxyGroupsYaml(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.extraRoot).toEqual({ 'x-custom': 'keep-me' });
    expect(parsed.groups).toHaveLength(3);
    expect(parsed.groups[0]?.name).toBe('节点选择 ');
    expect(parsed.groups[0]?.icon).toBe('https://example.com/icon.png');
    expect(parsed.groups[0]?.hidden).toBe(false);
    expect(parsed.groups[0]?.filter).toBe('HK|SG');
    expect(parsed.groups[1]?.tolerance).toBe(50);
    expect(parsed.groups[1]?.timeout).toBe(5000);
    expect(parsed.groups[1]?.['max-failed-times']).toBe(3);
    expect(parsed.groups[1]?.['expected-status']).toBe(204);
    expect(parsed.groups[1]?.lazy).toBe(true);
    expect(parsed.groups[1]?.['disable-udp']).toBe(false);
    expect(parsed.groups[2]?.strategy).toBe('consistent-hashing');
    expect(parsed.groups[2]?.['expected-status']).toBe('200/204');
    expect(LOAD_BALANCE_STRATEGIES.map((s) => s.value)).toEqual([
      'consistent-hashing',
      'round-robin',
      'sticky-sessions',
    ]);

    const serialized = serializeProxyGroupsYaml(parsed.groups, parsed.extraRoot);
    const reparsed = parseProxyGroupsYaml(serialized);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;

    expect(reparsed.extraRoot).toEqual({ 'x-custom': 'keep-me' });
    expect(reparsed.groups).toEqual(parsed.groups);
  });

  test('非法 YAML 或结构不兼容时显式返回错误而非静默丢弃', () => {
    expect(parseProxyGroupsYaml('proxy-groups: [unclosed').ok).toBe(false);
    expect(parseProxyGroupsYaml('foo: bar').ok).toBe(false);
    expect(parseProxyGroupsYaml('proxy-groups: not-an-array').ok).toBe(false);

    const badItem = parseProxyGroupsYaml('proxy-groups:\n  - just-a-string\n');
    expect(badItem.ok).toBe(false);
    if (!badItem.ok) expect(badItem.error).toContain('proxy-groups[0]');

    const badName = parseProxyGroupsYaml('proxy-groups:\n  - name: 123\n    type: select\n');
    expect(badName.ok).toBe(false);
    if (!badName.ok) expect(badName.error).toContain('name');

    const badType = parseProxyGroupsYaml('proxy-groups:\n  - name: test\n    type: 456\n');
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.error).toContain('type');

    const nonArrayProxies = parseProxyGroupsYaml(
      'proxy-groups:\n  - name: test\n    type: select\n    proxies: DIRECT\n',
    );
    expect(nonArrayProxies.ok).toBe(false);
    if (!nonArrayProxies.ok) expect(nonArrayProxies.error).toContain('proxies');

    const badMember = parseProxyGroupsYaml(
      'proxy-groups:\n  - name: test\n    type: select\n    proxies:\n      - 123\n',
    );
    expect(badMember.ok).toBe(false);
    if (!badMember.ok) expect(badMember.error).toContain('proxies');
  });

  test('支持空策略组列表、空组名及未定义 proxies 字段', () => {
    const empty = parseProxyGroupsYaml('proxy-groups: []\n');
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(empty.groups).toEqual([]);

    const serialized = serializeProxyGroupsYaml([{ name: '', type: 'select', proxies: [] }]);
    const reparsed = parseProxyGroupsYaml(serialized);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.groups).toEqual([{ name: '', type: 'select', proxies: [] }]);

    const noProxies = parseProxyGroupsYaml('proxy-groups:\n  - name: 外部集合\n    type: select\n    use:\n      - p1\n');
    expect(noProxies.ok).toBe(true);
    if (!noProxies.ok) return;
    expect(noProxies.groups[0]?.proxies).toBeUndefined();
  });

  test('switchProxyGroupType 清理隐藏的专有字段、按需填入显式默认值并保留共享及自定义字段', () => {
    const baseShared = {
      name: '测试组',
      proxies: ['$FILTER:香港'],
      use: ['p1'],
      'include-all': true,
      'include-all-proxies': true,
      'include-all-providers': false,
      filter: 'HK',
      'exclude-filter': '倍率',
      'disable-udp': true,
      hidden: false,
      icon: 'https://example.com/icon.png',
      'x-custom': 'keep',
    };

    // select -> url-test / fallback / load-balance：仅对未设置项填入默认值，expected-status 与 tolerance 留空
    const selectGroup = { ...baseShared, type: 'select' };
    const selectToFallback = switchProxyGroupType(selectGroup, 'fallback');
    expect(selectToFallback).toEqual({
      ...baseShared,
      type: 'fallback',
      url: 'https://www.gstatic.com/generate_204',
      interval: 300,
      timeout: 5000,
      'max-failed-times': 5,
      lazy: true,
    });
    expect('expected-status' in selectToFallback).toBe(false);
    expect('tolerance' in selectToFallback).toBe(false);
    expect('strategy' in selectToFallback).toBe(false);
    // 切换不得污染原对象
    expect('url' in selectGroup).toBe(false);

    const selectToLb = switchProxyGroupType(selectGroup, 'load-balance');
    expect(selectToLb.strategy).toBe('consistent-hashing');
    expect(selectToLb.url).toBe('https://www.gstatic.com/generate_204');

    // 同类型切换保持原样，不强行补写用户清空的字段
    expect(switchProxyGroupType(selectGroup, 'select')).toEqual(selectGroup);
    expect(switchProxyGroupType({ ...baseShared, type: 'fallback' }, 'fallback')).toEqual({
      ...baseShared,
      type: 'fallback',
    });

    const loadBalance = {
      ...baseShared,
      type: 'load-balance',
      strategy: 'round-robin',
      url: 'https://cp.cloudflare.com',
      interval: 300,
      timeout: 5000,
      'max-failed-times': 3,
      'expected-status': 204,
      lazy: true,
    };
    const toSelect = switchProxyGroupType(loadBalance, 'select');
    expect(toSelect).toEqual({ ...baseShared, type: 'select' });
    // 原对象不得被原地修改
    expect(loadBalance.strategy).toBe('round-robin');

    const urlTest = {
      ...baseShared,
      type: 'url-test',
      url: 'https://www.gstatic.com/generate_204',
      interval: 120,
      tolerance: 50,
      timeout: 3000,
      'max-failed-times': 2,
      'expected-status': '200/204',
      lazy: false,
    };
    const toFallback = switchProxyGroupType(urlTest, 'fallback');
    expect(toFallback).toEqual({
      ...baseShared,
      type: 'fallback',
      url: 'https://www.gstatic.com/generate_204',
      interval: 120,
      timeout: 3000,
      'max-failed-times': 2,
      'expected-status': '200/204',
      lazy: false,
    });
    expect('tolerance' in toFallback).toBe(false);

    const toLoadBalance = switchProxyGroupType(urlTest, 'load-balance');
    expect(toLoadBalance).toEqual({
      ...baseShared,
      type: 'load-balance',
      strategy: 'consistent-hashing',
      url: 'https://www.gstatic.com/generate_204',
      interval: 120,
      timeout: 3000,
      'max-failed-times': 2,
      'expected-status': '200/204',
      lazy: false,
    });
    expect('tolerance' in toLoadBalance).toBe(false);

    // 切向未知自定义类型时不误删原字段且不注入默认值
    const toCustom = switchProxyGroupType(urlTest, 'smart');
    expect(toCustom).toEqual({ ...urlTest, type: 'smart' });

    // YAML 空键解析为 null（如 url:\n / interval:\n / strategy:\n）时同样应补默认值；type 为 undefined 切换时正常补全
    const nullFieldsToLb = switchProxyGroupType(
      {
        name: '空值组',
        type: 'select',
        url: null,
        interval: null,
        timeout: null,
        strategy: null,
        proxies: ['DIRECT'],
      },
      'load-balance',
    );
    expect(nullFieldsToLb).toEqual({
      name: '空值组',
      type: 'load-balance',
      url: 'https://www.gstatic.com/generate_204',
      interval: 300,
      timeout: 5000,
      'max-failed-times': 5,
      lazy: true,
      strategy: 'consistent-hashing',
      proxies: ['DIRECT'],
    });
    const undefTypeToUrlTest = switchProxyGroupType(
      { name: '无类型组', proxies: ['DIRECT'] },
      'url-test',
    );
    expect(undefTypeToUrlTest.url).toBe('https://www.gstatic.com/generate_204');
    expect(undefTypeToUrlTest.interval).toBe(300);

    // 解析已有 YAML 时不得静默补写默认值
    const parsedSparse = parseProxyGroupsYaml(
      'proxy-groups:\n  - name: 精简组\n    type: fallback\n    interval: 60\n    proxies: [DIRECT]\n',
    );
    expect(parsedSparse.ok).toBe(true);
    if (!parsedSparse.ok) return;
    expect(parsedSparse.groups[0]).toEqual({
      name: '精简组',
      type: 'fallback',
      interval: 60,
      proxies: ['DIRECT'],
    });
  });
});
