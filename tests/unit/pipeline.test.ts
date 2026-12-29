import { describe, expect, test } from 'vitest';
import {
  getRegexError,
  runFilterListPreview,
  runProfilePipeline,
} from '../../src/shared/pipeline.ts';
import {
  MAX_FILTER_PATTERNS,
  MAX_NODE_NAME_LENGTH,
  MAX_REGEX_LENGTH,
  MAX_REPLACEMENTS,
  MAX_REPLACEMENT_TO_LENGTH,
  NodeRuleConfigSchema,
  RuleSetSchema,
  SourceMetaSchema,
  buildNodeKey,
  createEmptyNodeRule,
  type ProxyObject,
} from '../../src/shared/schema.ts';

function makeProxy(name: string, type = 'ss', extra: Record<string, unknown> = {}): ProxyObject {
  return { name, type, server: `${name}.example.com`, port: 443, ...extra };
}

describe('节点筛选与订阅合并流水线', () => {
  test('各筛选列表仅作用于自身绑定的订阅源，原始源原样透传且不污染原对象', () => {
    const rawA = makeProxy('香港 01', 'ss', { udp: false });
    const srcA = {
      id: 'src_a',
      name: '机场A',
      proxies: [rawA, makeProxy('剩余流量：10GB', 'ss')],
    };
    const srcB = {
      id: 'src_b',
      name: '机场B',
      proxies: [makeProxy('日本 01', 'vless'), makeProxy('美国 01', 'vless')],
    };
    const srcRaw = {
      id: 'src_c',
      name: '自建',
      proxies: [makeProxy('家里专线', 'trojan')],
    };

    const ruleA = createEmptyNodeRule();
    ruleA.exclude = ['剩余流量|到期'];
    ruleA.prefix = '[{source}] ';
    ruleA.replacements = [
      { from: '香港', to: 'HK', enabled: true },
      { from: 'disabled', to: 'X', enabled: false },
      { from: '\\s+0(\\d)', to: '-$1', enabled: true },
    ];
    ruleA.suffix = ' #{index}';

    const ruleB = createEmptyNodeRule();
    ruleB.include = ['日本'];
    ruleB.prefix = '[B-JP] ';

    const previewA = runFilterListPreview({
      id: 'rs_a',
      name: 'A-filter',
      config: ruleA,
      sources: [srcA],
    });
    expect(previewA.proxies.map((p) => p.name)).toEqual(['[机场A] HK-1 #1']);

    const res = runProfilePipeline({
      filterLists: [
        { id: 'rs_a', name: 'A-filter', config: ruleA, sources: [srcA] },
        { id: 'rs_b', name: 'B-jp', config: ruleB, sources: [srcB] },
      ],
      rawSources: [srcRaw],
    });

    expect(rawA.name).toBe('香港 01');
    expect(rawA.udp).toBe(false);
    expect(res.stats.total).toBe(5);
    expect(res.stats.kept).toBe(3);
    expect(res.stats.dropped).toBe(2);
    // 筛选列表在内部已解析 {index}，合入订阅后与独立预览结果严格一致
    expect(res.proxies.map((p) => p.name)).toEqual([
      '[机场A] HK-1 #1',
      '[B-JP] 日本 01',
      '家里专线',
    ]);
    expect(res.items.find((i) => i.rawName === '日本 01')?.listName).toBe('B-jp');
    expect(res.items.find((i) => i.rawName === '家里专线')?.listName).toBeUndefined();
    expect(res.items.find((i) => i.rawName === '剩余流量：10GB')?.droppedReason).toContain(
      '剩余流量|到期',
    );
  });

  test('同源内部与跨源重名自动补 #2/#3 并上报警告', () => {
    const srcA = {
      id: 'src_a',
      name: 'A',
      proxies: [makeProxy('香港 01'), makeProxy('香港 01'), makeProxy('香港 01 #2')],
    };
    const srcB = {
      id: 'src_b',
      name: 'B',
      proxies: [makeProxy('香港 01')],
    };

    const suffixRes = runProfilePipeline({
      filterLists: [],
      rawSources: [srcA, srcB],
    });

    expect(suffixRes.stats.sourceDuplicates).toBe(1);
    expect(suffixRes.proxies.map((p) => p.name)).toEqual([
      '香港 01',
      '香港 01 #3',
      '香港 01 #2',
      '香港 01 #4',
    ]);
    expect(new Set(suffixRes.items.map((i) => i.key)).size).toBe(4);
    expect(suffixRes.issues.some((i) => i.code === 'SOURCE_DUPLICATE_NAME')).toBe(true);
    expect(suffixRes.issues.some((i) => i.code === 'NAME_COLLISION_RESOLVED' && i.level === 'warning')).toBe(true);

    // P1-11: ['HK', 'HK', 'HK #2'] 不得改写原本唯一的字面量 'HK #2'
    const literalRes = runProfilePipeline({
      filterLists: [],
      rawSources: [
        {
          id: 'src_lit',
          name: 'Lit',
          proxies: [makeProxy('HK'), makeProxy('HK'), makeProxy('HK #2')],
        },
      ],
    });
    expect(literalRes.proxies.map((p) => p.name)).toEqual(['HK', 'HK #3', 'HK #2']);
  });

  test('筛选与替换中的非法正则显式报错而不崩溃，且量词逗号与 Unicode 国旗可正常匹配', () => {
    expect(getRegexError('HK\\d{1,3}')).toBeNull();
    expect(getRegexError('[invalid')).not.toBeNull();

    const rule = createEmptyNodeRule();
    rule.include = ['[invalid'];
    rule.exclude = ['(unclosed'];
    rule.replacements = [{ from: '[bad-rep', to: '', enabled: true }];

    const res = runFilterListPreview({
      id: 'rs_bad',
      name: '坏规则',
      config: rule,
      sources: [{ id: 's', name: 'S', proxies: [makeProxy('HK01', 'ss'), makeProxy('US99', 'vless')] }],
    });

    const regexErrors = res.issues.filter((i) => i.code === 'INVALID_REGEX' && i.level === 'error');
    expect(regexErrors.length).toBe(3);

    const quantifierRule = createEmptyNodeRule();
    quantifierRule.include = ['^HK\\d{1,2}$'];
    const qRes = runFilterListPreview({
      id: 'rs_q',
      name: '量词',
      config: quantifierRule,
      sources: [{ id: 's', name: 'S', proxies: [makeProxy('HK01'), makeProxy('HK123')] }],
    });
    expect(qRes.proxies.map((p) => p.name)).toEqual(['HK01']);

    // Unicode u 标志支持 \u{...} 码点范围一次性剥离国旗表情
    expect(getRegexError('[\\u{1F1E6}-\\u{1F1FF}]{2}\\s*')).toBeNull();
    const flagRule = createEmptyNodeRule();
    flagRule.replacements = [{ from: '[\\u{1F1E6}-\\u{1F1FF}]{2}\\s*', to: '', enabled: true }];
    const flagRes = runFilterListPreview({
      id: 'rs_flag',
      name: '去国旗',
      config: flagRule,
      sources: [
        {
          id: 's',
          name: 'S',
          proxies: [makeProxy('🇯🇵 日本 12 家宽'), makeProxy('🇭🇰 香港 01')],
        },
      ],
    });
    expect(flagRes.proxies.map((p) => p.name)).toEqual(['日本 12 家宽', '香港 01']);
  });

  test('旧版 YAML 中的废弃字段在 Schema 解析时会被安全忽略且 sourceIds 默认为空数组', () => {
    const parsedConfig = NodeRuleConfigSchema.parse({
      include: ['hk'],
      exclude: [],
      useRegex: false,
      protocols: ['vless'],
      prefix: '[A] ',
      suffix: '',
      replacements: [{ from: 'hk', to: 'HK', isRegex: false, enabled: true }],
      patch: { udp: 'true', skipCertVerify: 'false', tfo: 'keep' },
      sortMode: 'name',
      collisionPolicy: 'error',
    });

    expect(parsedConfig).toEqual({
      include: ['hk'],
      exclude: [],
      prefix: '[A] ',
      suffix: '',
      replacements: [{ from: 'hk', to: 'HK', enabled: true }],
    });

    const parsedRuleSet = RuleSetSchema.parse({
      id: 'rs_legacy',
      name: '旧规则',
      config: parsedConfig,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsedRuleSet.sourceIds).toEqual([]);
  });

  test('跳过空白筛选模式，替换清空节点名时回退原始名称', () => {
    const rule = createEmptyNodeRule();
    rule.include = ['   ', 'HK'];
    rule.exclude = ['   '];
    rule.prefix = '[{type}] ';
    rule.replacements = [
      { from: '.*', to: '   ', enabled: true },
      { from: '', to: 'ignored', enabled: true },
    ];
    const res = runFilterListPreview({
      id: 'rs_edge',
      name: '边界',
      config: rule,
      sources: [{ id: 's', name: 'S', proxies: [makeProxy('HK-01', 'vless'), makeProxy('US-01', 'ss')] }],
    });
    expect(res.proxies.map((p) => p.name)).toEqual(['[vless] HK-01']);
    expect(res.stats.dropped).toBe(1);
  });

  test('重命名支持替换中解析 {source}/{type}（单次防串扰与防 $ 注入）、{index:02} 补零及先替换后拼前后缀', () => {
    const rule = createEmptyNodeRule();
    rule.prefix = '{source}.';
    rule.suffix = ' [{type}]';
    rule.replacements = [
      { from: '^.*?(\\d+(?:\\.\\d+)?)倍.*$', to: '美国{index:02} [$1X]', enabled: true },
      { from: '^(?!美国\\{index).*$', to: '美国{index:03}', enabled: true },
    ];
    const proxies = Array.from({ length: 10 }, (_, i) =>
      makeProxy(i === 0 ? 'us01-0.1倍' : `us${i + 1}`, 'vless'),
    );
    const res = runFilterListPreview({
      id: 'rs_rename',
      name: '美国',
      config: rule,
      sources: [{ id: 's1', name: 'pqjc', proxies }],
    });
    expect(res.proxies.map((p) => p.name)).toEqual([
      'pqjc.美国01 [0.1X] [vless]',
      'pqjc.美国002 [vless]',
      'pqjc.美国003 [vless]',
      'pqjc.美国004 [vless]',
      'pqjc.美国005 [vless]',
      'pqjc.美国006 [vless]',
      'pqjc.美国007 [vless]',
      'pqjc.美国008 [vless]',
      'pqjc.美国009 [vless]',
      'pqjc.美国010 [vless]',
    ]);

    // 宽度 1..10 合法且 10 不被 [1-9] 截断；0 / 00 / 002 / 11 / 99 保留字面量；单次替换防 {type}/$1 串扰
    const safeRule = createEmptyNodeRule();
    safeRule.prefix = '$$ ';
    safeRule.suffix = ' $$';
    safeRule.replacements = [
      {
        from: '^(node)(\\d+)$',
        to: '{source}|{type}|$2|{index:1}|{index:10}|{index:010}|{index:0}|{index:00}|{index:002}|{index:011}|{index:99}',
        enabled: true,
      },
    ];
    const safeRes = runFilterListPreview({
      id: 'rs_safe',
      name: '防串扰',
      config: safeRule,
      sources: [{ id: 's2', name: '{type}-A$2', proxies: [makeProxy('node7', 'trojan')] }],
    });
    expect(safeRes.proxies.map((p) => p.name)).toEqual([
      '$$ {type}-A$2|trojan|7|1|0000000001|0000000001|{index:0}|{index:00}|{index:002}|{index:011}|{index:99} $$',
    ]);

    // 触发替换膨胀截断后，超长前后缀不得绕过 MAX_NODE_NAME_LENGTH
    const affixBombRule = createEmptyNodeRule();
    affixBombRule.prefix = 'P'.repeat(400);
    affixBombRule.suffix = 'S'.repeat(400);
    affixBombRule.replacements = [{ from: '.*', to: '$&$&', enabled: true }];
    const affixBombRes = runFilterListPreview({
      id: 'rs_affix_bomb',
      name: '前后缀上限',
      config: affixBombRule,
      sources: [{ id: 's3', name: 'S', proxies: [makeProxy('N'.repeat(300))] }],
    });
    expect(
      affixBombRes.issues.filter((i) => i.code === 'NODE_NAME_EXPANSION_STOPPED').length,
    ).toBeGreaterThanOrEqual(2);
    expect(affixBombRes.proxies[0]!.name.length).toBeLessThanOrEqual(MAX_NODE_NAME_LENGTH);
  });

  test('P1-4/P2-10/P2-22 校验上限、无歧义 nodeKey、防替换膨胀、去重 sourceIds 且不截断千级节点', () => {
    // buildNodeKey 使用 JSON 元组避免 :: / # 碰撞
    expect(buildNodeKey('a::b', 'c', 1)).not.toBe(buildNodeKey('a', 'b::c', 1));
    expect(buildNodeKey('a', 'b#2', 1)).not.toBe(buildNodeKey('a', 'b', 2));

    // refreshIntervalMinutes 上限 10080
    const baseSource = {
      id: 'src_1',
      name: 'S',
      type: 'remote' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(SourceMetaSchema.safeParse({ ...baseSource, refreshIntervalMinutes: 10080 }).success).toBe(true);
    expect(SourceMetaSchema.safeParse({ ...baseSource, refreshIntervalMinutes: 10081 }).success).toBe(false);

    // NodeRuleConfigSchema 数量与长度上限
    expect(
      NodeRuleConfigSchema.safeParse({
        include: Array.from({ length: MAX_FILTER_PATTERNS + 1 }, () => 'hk'),
      }).success,
    ).toBe(false);
    expect(
      NodeRuleConfigSchema.safeParse({
        exclude: ['a'.repeat(MAX_REGEX_LENGTH + 1)],
      }).success,
    ).toBe(false);
    expect(
      NodeRuleConfigSchema.safeParse({
        replacements: Array.from({ length: MAX_REPLACEMENTS + 1 }, () => ({ from: 'a', to: 'b' })),
      }).success,
    ).toBe(false);
    expect(
      NodeRuleConfigSchema.safeParse({
        replacements: [{ from: 'a', to: 'b'.repeat(MAX_REPLACEMENT_TO_LENGTH + 1) }],
      }).success,
    ).toBe(false);

    // pipeline 直接调用时拦截超长正则与 $&$& 指数膨胀链
    const overLen = 'a'.repeat(MAX_REGEX_LENGTH + 1);
    expect(getRegexError(overLen)).toContain(String(MAX_REGEX_LENGTH));
    const bombRule = createEmptyNodeRule();
    bombRule.include = [overLen];
    bombRule.replacements = Array.from({ length: 12 }, () => ({
      from: '.*',
      to: '$&$&',
      enabled: true,
    }));
    const bombRes = runFilterListPreview({
      id: 'rs_bomb',
      name: '膨胀测试',
      config: bombRule,
      sources: [{ id: 's', name: 'S', proxies: [makeProxy('HongKong-01')] }],
    });
    expect(bombRes.issues.some((i) => i.code === 'INVALID_REGEX' && i.level === 'error')).toBe(true);
    expect(bombRes.issues.some((i) => i.code === 'NODE_NAME_EXPANSION_STOPPED' && i.level === 'warning')).toBe(true);
    expect(bombRes.proxies[0]!.name.length).toBeLessThanOrEqual(MAX_NODE_NAME_LENGTH);

    // 重复 source 传入时按 id 去重，且 1200 个正常节点完整保留不截断
    const bigProxies = Array.from({ length: 1200 }, (_, i) => makeProxy(`Node-${i}`));
    const bigSrc = { id: 'src_big', name: 'Big', proxies: bigProxies };
    const bigRes = runProfilePipeline({
      rawSources: [bigSrc, bigSrc],
      filterLists: [
        {
          id: 'rs_big',
          name: 'BigFilter',
          config: createEmptyNodeRule(),
          sources: [bigSrc, bigSrc],
        },
      ],
    });
    expect(bigRes.stats.total).toBe(2400);
    expect(bigRes.stats.kept).toBe(2400);
    expect(bigRes.proxies).toHaveLength(2400);
  });
});
