import { describe, expect, test } from 'vitest';
import {
  collectProxyGroupMacroTargets,
  composeMihomoConfig,
  composeProfileStructureYaml,
  evaluateProfileSnapshot,
  hasNativeProviderGroup,
  resolveProxyGroupMacroRefs,
} from '../../src/shared/compose.ts';
import { runProfilePipeline } from '../../src/shared/pipeline.ts';
import {
  BUILTIN_PROXY_TARGETS,
  BUILTIN_PROXY_TARGET_LIST,
  createEmptyNodeRule,
} from '../../src/shared/schema.ts';

describe('Mihomo YAML 多模板合成与 $FILTER:/$SOURCE: 自动推导', () => {
  test('collectProxyGroupMacroTargets 与 resolveProxyGroupMacroRefs 分离命名空间并识别同层歧义', () => {
    const targets = collectProxyGroupMacroTargets([
      {
        name: '基础组',
        content: `
proxy-groups:
  - name: 主选择
    type: select
    proxies:
      - $SOURCE:同名对象
      - $FILTER:同名对象
      - $SOURCE:同名对象
      - DIRECT
`,
      },
      {
        name: '坏组',
        content: 'proxy-groups: [unclosed',
      },
      {
        name: '扩展组',
        content: `
proxy-groups:
  - name: 备用
    type: select
    proxies:
      - $FILTER:重复筛选
      - $SOURCE:重复源
      - $FILTER:rs_jp
`,
      },
    ]);

    expect(targets.sourceTargets).toEqual(['同名对象', '重复源']);
    expect(targets.filterTargets).toEqual(['同名对象', '重复筛选', 'rs_jp']);

    const resolved = resolveProxyGroupMacroRefs(
      targets,
      [
        { id: 'rs_same', name: '同名对象' },
        { id: 'rs_jp', name: '东瀛筛选' },
        { id: 'rs_dup_1', name: '重复筛选' },
        { id: 'rs_dup_2', name: '重复筛选' },
      ],
      [
        { id: 'src_same', name: '同名对象' },
        { id: 'src_dup_1', name: '重复源' },
        { id: 'src_dup_2', name: '重复源' },
      ],
    );

    // 跨命名空间同名（节点筛选与订阅源同名）不冲突
    expect(resolved.ruleSetIds).toEqual(['rs_same', 'rs_jp']);
    expect(resolved.sourceIds).toEqual(['src_same']);
    // 仅同命名空间内部重名触发歧义
    expect(resolved.ambiguousFilterTargets).toEqual(['重复筛选']);
    expect(resolved.ambiguousSourceTargets).toEqual(['重复源']);
  });

  test('展开 $SOURCE:（仅直通源节点）与 $FILTER:（筛选节点），按序合并无冲突多模板', () => {
    const filterRule = createEmptyNodeRule();
    filterRule.prefix = '[筛选] ';
    const pipeline = runProfilePipeline({
      rawSources: [
        {
          id: 'src_hk',
          name: '港湾',
          proxies: [
            { name: '香港 01', type: 'ss', server: 'hk1.example.com', port: 443 },
            { name: '美国 01', type: 'vless', server: 'us1.example.com', port: 443 },
          ],
        },
      ],
      filterLists: [
        {
          id: 'rs_hk_filter',
          name: '港湾',
          config: filterRule,
          sources: [
            {
              id: 'src_hk',
              name: '港湾',
              proxies: [{ name: '香港 01', type: 'ss', server: 'hk1.example.com', port: 443 }],
            },
          ],
        },
        {
          id: 'rs_jp',
          name: '东瀛筛选',
          config: createEmptyNodeRule(),
          sources: [
            {
              id: 'src_jp',
              name: '东瀛',
              proxies: [{ name: '日本 01', type: 'trojan', server: 'jp1.example.com', port: 443 }],
            },
          ],
        },
      ],
    });

    const result = composeMihomoConfig({
      proxies: pipeline.proxies,
      pipelineItems: pipeline.items,
      templates: {
        base: [
          { name: '端口', content: 'mixed-port: 7890\n' },
          { name: '模式', content: 'mode: rule\n' },
        ],
        dns: [
          { name: 'DNS-A', content: 'dns:\n  enable: true\n' },
          { name: 'DNS-B', content: 'dns:\n  ipv6: false\n' },
        ],
        'proxy-providers': [
          { name: 'PP-A', content: 'proxy-providers:\n  p1:\n    type: http\n' },
          { name: 'PP-B', content: 'proxy-providers:\n  p2:\n    type: file\n' },
        ],
        'proxy-groups': [
          {
            name: '主组',
            content: `
proxy-groups:
  - name: 节点选择
    type: select
    proxies:
      - 筛选组引用
      - $SOURCE:港湾
      - $SOURCE:港湾
      - DIRECT
`,
          },
          {
            name: '补充组',
            content: `
proxy-groups:
  - name: 筛选组引用
    type: select
    proxies:
      - $FILTER:港湾
      - $FILTER:东瀛筛选
  - name: 硬编码提醒组
    type: select
    proxies:
      - 已过期旧节点
      - DIRECT
`,
          },
        ],
        'rule-providers': [
          { name: 'RP-A', content: 'rule-providers:\n  cn:\n    type: http\n' },
          { name: 'RP-B', content: 'rule-providers:\n  ads:\n    type: http\n' },
        ],
        rules: [
          { name: '前置', content: 'rules:\n  - DOMAIN-SUFFIX,example.com,DIRECT\n' },
          { name: '兜底', content: 'rules:\n  - MATCH,节点选择\n  - DOMAIN-SUFFIX,after-match.test,DIRECT\n' },
        ],
      },
    });

    expect(result.hasErrors).toBe(false);
    expect(result.document['mixed-port']).toBe(7890);
    expect(result.document.mode).toBe('rule');
    expect(result.document.dns).toEqual({ enable: true, ipv6: false });
    expect(result.document['proxy-providers']).toEqual({ p1: { type: 'http' }, p2: { type: 'file' } });
    expect(result.document['rule-providers']).toEqual({ cn: { type: 'http' }, ads: { type: 'http' } });
    expect(result.document.rules).toEqual([
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'MATCH,节点选择',
      'DOMAIN-SUFFIX,after-match.test,DIRECT',
    ]);
    const groups = result.document['proxy-groups'] as Array<{ name: string; proxies: string[] }>;
    expect(groups.map((g) => g.name)).toEqual(['节点选择', '筛选组引用', '硬编码提醒组']);
    // $SOURCE:港湾 只展开直通原始节点，不混入同名筛选列表副本
    expect(groups[0]?.proxies).toEqual(['筛选组引用', '香港 01', '美国 01', 'DIRECT']);
    // $FILTER:港湾 与 $FILTER:东瀛筛选 仅展开对应筛选列表
    expect(groups[1]?.proxies).toEqual(['[筛选] 香港 01', '日本 01']);
    expect(result.issues.some((i) => i.code === 'UNKNOWN_GROUP_MEMBER')).toBe(true);
  });

  test('全槽位统一合并语义：对象递归深合并、列表追加去重、标量/异型覆盖与同名策略组原地合并（含跨类型清理）', () => {
    const result = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [
          {
            name: 'B1',
            content: 'mode: rule\nlog-level: info\nhosts:\n  a.example.com: 1.1.1.1\n  b.example.com: 2.2.2.2\n',
          },
          {
            name: 'B2',
            content: 'mode: global\nhosts:\n  b.example.com: 3.3.3.3\n  c.example.com: 4.4.4.4\n',
          },
        ],
        dns: [
          {
            name: 'D1',
            content: `
dns:
  enable: true
  fake-ip-filter:
    - '*.lan'
    - '+.local'
  nameserver-policy:
    '+.ts.net': 100.100.100.100
  x-meta:
    a: 1
    b: 2
  x-list-obj:
    - a: 1
      b: 2
    - null
`,
          },
          {
            name: 'D2',
            content: `
dns:
  fake-ip-filter:
    - '+.local'
    - '+.dirvt.com'
  nameserver-policy:
    '+.dirvt.com':
      - https://doh.example/dns-query
  x-meta: scalar-override
  x-list-obj:
    - b: 2
      a: 1
    - a: 3
      b: 4
    - null
`,
          },
        ],
        'rule-providers': [
          { name: 'RP1', content: 'rule-providers:\n  cn:\n    type: http\n    interval: 86400\n' },
          { name: 'RP2', content: 'rule-providers:\n  cn:\n    type: file\n' },
        ],
        'proxy-groups': [
          {
            name: 'PG1',
            content: `
proxy-groups:
  - name: 主组
    type: url-test
    url: https://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
    proxies:
      - DIRECT
  - name: 末组
    type: select
    proxies:
      - REJECT
  - name: 切类型组
    type: url-test
    url: https://www.gstatic.com/generate_204
    interval: 120
    tolerance: 30
    proxies:
      - DIRECT
`,
          },
          {
            name: 'PG2',
            content: `
proxy-groups:
  - name: 主组
    type: fallback
    interval: 60
    proxies:
      - DIRECT
      - REJECT
  - name: 切类型组
    type: select
    proxies:
      - COMPATIBLE
`,
          },
        ],
        rules: [
          { name: 'R1', content: 'rules:\n  - DOMAIN,a.example.com,DIRECT\n  - DOMAIN,b.example.com,DIRECT\n' },
          { name: 'R2', content: 'rules:\n  - DOMAIN,a.example.com,DIRECT\n  - MATCH,主组\n' },
        ],
      },
    });

    expect(result.hasErrors).toBe(false);
    expect(result.document.mode).toBe('global');
    expect(result.document.hosts).toEqual({
      'a.example.com': '1.1.1.1',
      'b.example.com': '3.3.3.3',
      'c.example.com': '4.4.4.4',
    });
    expect(result.document.dns).toEqual({
      enable: true,
      'fake-ip-filter': ['*.lan', '+.local', '+.dirvt.com'],
      'nameserver-policy': {
        '+.ts.net': '100.100.100.100',
        '+.dirvt.com': ['https://doh.example/dns-query'],
      },
      'x-meta': 'scalar-override',
      'x-list-obj': [{ a: 1, b: 2 }, null, { a: 3, b: 4 }],
    });
    expect(result.document['rule-providers']).toEqual({
      cn: { type: 'file', interval: 86400 },
    });
    // rules 追加去重并保留首次出现顺序
    expect(result.document.rules).toEqual([
      'DOMAIN,a.example.com,DIRECT',
      'DOMAIN,b.example.com,DIRECT',
      'MATCH,主组',
    ]);
    // 同名策略组保持原位置原地合并，跨 type 清理不适用字段
    const groups = result.document['proxy-groups'] as Array<Record<string, unknown>>;
    expect(groups.map((g) => g.name)).toEqual(['主组', '末组', '切类型组']);
    expect(groups[0]).toEqual({
      name: '主组',
      type: 'fallback',
      url: 'https://www.gstatic.com/generate_204',
      interval: 60,
      proxies: ['DIRECT', 'REJECT'],
    });
    expect(groups[2]).toEqual({
      name: '切类型组',
      type: 'select',
      proxies: ['DIRECT', 'COMPATIBLE'],
    });

    const overridden = result.issues.filter((i) => i.code === 'TEMPLATE_KEY_OVERRIDDEN' && i.level === 'warning');
    expect(overridden.some((i) => i.message.includes('mode') && i.message.includes('B1') && i.message.includes('B2'))).toBe(true);
    expect(overridden.some((i) => i.message.includes('hosts.b.example.com'))).toBe(true);
    expect(overridden.some((i) => i.message.includes('x-meta'))).toBe(true);
    expect(overridden.some((i) => i.message.includes('cn.type'))).toBe(true);
    // 无交集的子键合并不得产生多余容器键警告
    expect(overridden.some((i) => i.message.includes('「nameserver-policy」'))).toBe(false);

    const arrayMerged = result.issues.filter((i) => i.code === 'TEMPLATE_ARRAY_MERGED' && i.level === 'warning');
    expect(arrayMerged.some((i) => i.message.includes('fake-ip-filter'))).toBe(true);
    expect(arrayMerged.some((i) => i.message.includes('x-list-obj'))).toBe(true);

    const pgMerged = result.issues.filter((i) => i.code === 'PROXY_GROUP_MERGED' && i.level === 'warning');
    expect(pgMerged).toHaveLength(2);
    expect(pgMerged[0]?.message).toContain('fallback');
    expect(pgMerged[1]?.message).toContain('select');

    // __proto__ 键安全写入自身属性，不得替换 document 原型、污染 Object.prototype 或欺骗 mode/proxy-providers 校验
    const protoRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [
          { name: 'P1', content: '{"__proto__":{"polluted":"yes","mode":"global"}}\n' },
          { name: 'P2', content: '{"__proto__":{"polluted":"no","mode":"global","proxy-providers":{"fake":{}}}}\n' },
        ],
      },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(protoRes.document)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(protoRes.document, '__proto__')).toBe(true);
    expect(protoRes.document.polluted).toBeUndefined();
    expect(protoRes.document.mode).toBeUndefined();
    expect(protoRes.yaml).toContain('__proto__:');
    expect(protoRes.issues.some((i) => i.code === 'NO_RULES_OUTPUT')).toBe(true);
    expect(protoRes.issues.some((i) => i.code === 'NO_PROXIES_OUTPUT')).toBe(true);
    expect(protoRes.hasErrors).toBe(false);

    const nullProtoRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [{ name: 'PN', content: '{"__proto__": null, "mode": "rule"}\n' }],
      },
    });
    expect(Object.getPrototypeOf(nullProtoRes.document)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(nullProtoRes.document, '__proto__')).toBe(true);
    const nullProtoStruct = composeProfileStructureYaml({
      base: [{ name: 'PN', content: '{"__proto__": null, "mode": "rule"}\n' }],
    });
    expect(nullProtoStruct).toContain('__proto__: null');

    // canonicalValueKey 必须对嵌套数组与对象键/值无碰撞
    const collisionRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        dns: [
          {
            name: 'C1',
            content: `
dns:
  x-nested:
    - ["a,string:b"]
    - ["a", "b"]
  x-objs:
    - a: '1,"b":number:2'
    - a: "1"
      b: 2
    - a: '1,"b":string:2'
`,
          },
          {
            name: 'C2',
            content: `
dns:
  x-nested:
    - ["c"]
  x-objs:
    - a: "1"
      b: "2"
    - c: 3
`,
          },
        ],
      },
    });
    const cDns = collisionRes.document.dns as Record<string, unknown>;
    expect(cDns['x-nested']).toEqual([['a,string:b'], ['a', 'b'], ['c']]);
    expect(cDns['x-objs']).toEqual([
      { a: '1,"b":number:2' },
      { a: '1', b: 2 },
      { a: '1,"b":string:2' },
      { a: '1', b: '2' },
      { c: 3 },
    ]);

    // keyOwners 路径编码不得混淆含点键名，且 rules 单模板保留重复、多模板去重并告警
    const dotKeyRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [
          { name: 'T1', content: 'hosts:\n  a:\n    "b.c": 1.1.1.1\n' },
          { name: 'T2', content: 'hosts:\n  "a.b":\n    c: 2.2.2.2\n' },
          { name: 'T3', content: 'hosts:\n  a:\n    "b.c": 3.3.3.3\n' },
        ],
        rules: [
          { name: 'R1', content: 'rules:\n  - DOMAIN,dup.example.com,DIRECT\n  - DOMAIN,dup.example.com,DIRECT\n' },
        ],
      },
    });
    const dotWarn = dotKeyRes.issues.find((i) => i.code === 'TEMPLATE_KEY_OVERRIDDEN');
    expect(dotWarn?.message).toContain('T1');
    expect(dotWarn?.message).not.toContain('T2');
    expect(dotKeyRes.document.rules).toEqual([
      'DOMAIN,dup.example.com,DIRECT',
      'DOMAIN,dup.example.com,DIRECT',
    ]);

    const multiRuleDupRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        rules: [
          { name: 'R1', content: 'rules:\n  - DOMAIN,a.example.com,DIRECT\n' },
          { name: 'R2', content: 'rules:\n  - DOMAIN,a.example.com,DIRECT\n  - MATCH,DIRECT\n' },
        ],
      },
    });
    expect(multiRuleDupRes.document.rules).toEqual(['DOMAIN,a.example.com,DIRECT', 'MATCH,DIRECT']);
    expect(
      multiRuleDupRes.issues.some((i) => i.code === 'TEMPLATE_ARRAY_MERGED' && i.level === 'warning'),
    ).toBe(true);

    // 跨自定义未知类型 smart 不误报已清理；非数组 proxies 与非字符串 type 显式报错阻止下发，且宏采集不漂移
    const customAndInvalid = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          {
            name: 'PG1',
            content: `
proxy-groups:
  - name: 自定义切类型
    type: url-test
    tolerance: 50
    proxies: [DIRECT]
  - name: 非数组覆盖
    type: select
    proxies:
      - $FILTER:被覆盖宏
  - name: 非字符串类型
    type: select
    proxies: [DIRECT]
`,
          },
          {
            name: 'PG2',
            content: `
proxy-groups:
  - name: 自定义切类型
    type: smart
  - name: 非数组覆盖
    proxies: DIRECT
  - name: 非字符串类型
    type: 123
`,
          },
        ],
      },
    });
    expect(customAndInvalid.hasErrors).toBe(true);
    expect(customAndInvalid.issues.filter((i) => i.code === 'INVALID_PROXY_GROUP')).toHaveLength(2);
    const smartWarn = customAndInvalid.issues.find(
      (i) => i.code === 'PROXY_GROUP_MERGED' && i.message.includes('自定义切类型'),
    );
    expect(smartWarn?.message).toContain('类型改为 smart');
    expect(smartWarn?.message).not.toContain('已清理');
    const customGroup = (customAndInvalid.document['proxy-groups'] as Array<Record<string, unknown>>)[0];
    expect(customGroup?.tolerance).toBe(50);

    const targetsAfterOverride = collectProxyGroupMacroTargets([
      {
        name: 'PG1',
        content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:被覆盖宏\n',
      },
      {
        name: 'PG2',
        content: 'proxy-groups:\n  - name: G\n    proxies: DIRECT\n',
      },
    ]);
    expect(targetsAfterOverride).toEqual({ filterTargets: [], sourceTargets: [] });
  });

  test('孤立空策略组自动省略，被其他组或 rules 引用的空策略组回退 DIRECT 并警告', () => {
    const pipeline = runProfilePipeline({
      rawSources: [],
      filterLists: [
        {
          id: 'rs_only',
          name: '仅筛选',
          config: createEmptyNodeRule(),
          sources: [
            {
              id: 'src_inner',
              name: '内部源',
              proxies: [{ name: '节点A', type: 'ss', server: 'a.example.com', port: 443 }],
            },
          ],
        },
      ],
    });

    const emptyHandling = composeMihomoConfig({
      proxies: pipeline.proxies,
      pipelineItems: pipeline.items,
      templates: {
        'proxy-groups': [
          {
            name: '空组与引用测试',
            content: `
proxy-groups:
  - name: 孤立空组
    type: select
    proxies:
      - $SOURCE:仅筛选
      - $FILTER:不存在
  - name: 规则引用空组
    type: select
    proxies:
      - $FILTER:不存在
  - name: 组引用空组
    type: select
  - name: 主选择
    type: select
    proxies:
      - 组引用空组
      - DIRECT
`,
          },
        ],
        rules: [
          {
            name: '规则',
            content: 'rules:\n  - DOMAIN-SUFFIX,example.com,规则引用空组,no-resolve\n  - MATCH,主选择\n',
          },
        ],
      },
    });
    expect(emptyHandling.hasErrors).toBe(false);
    const outGroups = emptyHandling.document['proxy-groups'] as Array<{
      name: string;
      proxies: string[];
    }>;
    // 孤立空组被省略，被 rules 或其他组引用的空组回退 DIRECT
    expect(outGroups.map((g) => g.name)).toEqual(['规则引用空组', '组引用空组', '主选择']);
    expect(outGroups[0]?.proxies).toEqual(['DIRECT']);
    expect(outGroups[1]?.proxies).toEqual(['DIRECT']);
    expect(emptyHandling.issues.some((i) => i.code === 'EMPTY_SOURCE_DIRECTIVE')).toBe(true);
    expect(emptyHandling.issues.some((i) => i.code === 'EMPTY_FILTER_DIRECTIVE')).toBe(true);
    expect(
      emptyHandling.issues.some((i) => i.code === 'EMPTY_PROXY_GROUP_OMITTED' && i.level === 'warning'),
    ).toBe(true);
    expect(
      emptyHandling.issues.filter((i) => i.code === 'EMPTY_PROXY_GROUP_FALLBACK' && i.level === 'warning'),
    ).toHaveLength(2);

    const legacyDirective = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          {
            name: '旧占位符',
            content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $ALL\n      - $MATCH:HK\n      - "$FILTER:   "\n      - "$SOURCE:   "\n',
          },
        ],
      },
    });
    expect(legacyDirective.hasErrors).toBe(true);
    expect(legacyDirective.issues.filter((i) => i.code === 'UNSUPPORTED_GROUP_DIRECTIVE')).toHaveLength(2);
    expect(legacyDirective.issues.filter((i) => i.code === 'INVALID_FILTER_DIRECTIVE')).toHaveLength(1);
    expect(legacyDirective.issues.filter((i) => i.code === 'INVALID_SOURCE_DIRECTIVE')).toHaveLength(1);

    const providerRes = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          {
            name: 'Provider组',
            content: 'proxy-groups:\n  - name: Provider组\n    type: select\n    include-all: true\n',
          },
        ],
      },
    });
    expect(providerRes.hasErrors).toBe(false);
  });

  test('composeProfileStructureYaml 在 proxies 与 proxy-groups 保留宏并展开 rules', () => {
    const yaml = composeProfileStructureYaml({
      base: [{ name: '基础', content: 'mixed-port: 7890\n' }],
      dns: [{ name: 'DNS', content: 'dns:\n  enable: true\n' }],
      'proxy-groups': [
        {
          name: '主组',
          content: `
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - $FILTER:m.jp
      - $SOURCE:oc1
      - DIRECT
`,
        },
        {
          name: '重名冲突组',
          content: `
proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - REJECT
`,
        },
      ],
      rules: [
        { name: '规则', content: 'rules:\n  - GEOIP,CN,DIRECT\n  - MATCH,PROXY\n' },
      ],
    });

    expect(yaml).toContain('mixed-port: 7890');
    expect(yaml).toContain('proxies:\n  - $FILTER:m.jp\n  - $SOURCE:oc1');
    expect(yaml).toContain('proxy-groups:\n  - name: PROXY');
    expect(yaml).toContain('- $FILTER:m.jp');
    expect(yaml).toContain('- $SOURCE:oc1');
    expect(yaml).toContain('- REJECT');
    expect(yaml).toContain('rules:\n  - GEOIP,CN,DIRECT\n  - MATCH,PROXY');

    const empty = composeProfileStructureYaml({});
    expect(empty).toContain('proxies: []');
  });

  test('缺失 rules / 非法条目 / 未知目标发出警告或错误，存在 proxy-providers 时跳过空节点警告', () => {
    const noRules = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [{ name: '基础', content: 'mode: rule\n' }],
        'proxy-providers': [{ name: 'PP', content: 'proxy-providers:\n  p1:\n    type: http\n' }],
      },
    });
    expect(noRules.hasErrors).toBe(false);
    expect(noRules.issues.some((i) => i.code === 'NO_RULES_OUTPUT' && i.level === 'warning')).toBe(true);
    expect(noRules.issues.some((i) => i.code === 'NO_PROXIES_OUTPUT')).toBe(false);

    const globalMode = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: { base: [{ name: '全局', content: 'mode: global\n' }] },
    });
    expect(globalMode.issues.some((i) => i.code === 'NO_RULES_OUTPUT')).toBe(false);
    expect(globalMode.issues.some((i) => i.code === 'NO_PROXIES_OUTPUT')).toBe(true);

    const badRules = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          { name: 'G', content: 'proxy-groups:\n  - name: 节点选择\n    type: select\n    proxies: [DIRECT]\n' },
        ],
        rules: [
          {
            name: '异常规则',
            content: `
rules:
  - INVALID_NO_COMMA
  - DOMAIN-SUFFIX,example.com,不存在的组
  - MATCH,节点选择
  - 123
`,
          },
        ],
      },
    });
    expect(badRules.hasErrors).toBe(true);
    expect(
      badRules.issues.some((i) => i.code === 'INVALID_RULE_ENTRY' && i.level === 'warning'),
    ).toBe(true);
    expect(
      badRules.issues.some((i) => i.code === 'UNKNOWN_RULE_TARGET' && i.level === 'warning'),
    ).toBe(true);
    expect(
      badRules.issues.some((i) => i.code === 'INVALID_RULE_ENTRY' && i.level === 'error'),
    ).toBe(true);
  });

  test('解析 SUB-RULE 与 AND/OR/NOT 复合规则并拦截畸形写法', () => {
    const res = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          {
            name: '组',
            content: `
proxy-groups:
  - name: 复合引用空组
    type: select
    proxies:
      - $FILTER:无匹配
  - name: 正常组
    type: select
    proxies:
      - DIRECT
`,
          },
        ],
        rules: [
          {
            name: '复合规则',
            content: `
rules:
  - SUB-RULE,(NETWORK,TCP),sub-rules-name
  - SUB-RULE,缺目标
  - AND,((DOMAIN-SUFFIX,example.com),(NETWORK,UDP)),复合引用空组
  - OR,((DOMAIN,a.example.com),(DOMAIN,b.example.com)),不存在逻辑目标
  - NOT,((DOMAIN,c.example.com)),正常组
  - AND,缺目标
`,
          },
        ],
      },
    });

    expect(res.hasErrors).toBe(false);
    // 被 AND 引用的空组应识别为引用并回退 DIRECT
    expect(res.document['proxy-groups']).toEqual([
      { name: '复合引用空组', type: 'select', proxies: ['DIRECT'] },
      { name: '正常组', type: 'select', proxies: ['DIRECT'] },
    ]);
    const malformed = res.issues.filter((i) => i.code === 'INVALID_RULE_ENTRY' && i.level === 'warning');
    expect(malformed).toHaveLength(2);
    expect(
      res.issues.some((i) => i.code === 'UNKNOWN_RULE_TARGET' && i.message.includes('不存在逻辑目标')),
    ).toBe(true);
  });

  test('模板解析失败与策略组异常成员显式报错', () => {
    const result = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        dns: [{ name: '坏DNS', content: 'foo: bar\n' }],
        sniffer: [{ name: '嗅探', content: 'sniffer:\n  enable: true\n' }],
        'proxy-groups': [
          {
            name: '边界组',
            content: `
proxy-groups:
  - not-an-object
  - name: 成员异常组
    type: select
    proxies:
      - 123
`,
          },
        ],
      },
    });

    expect(result.hasErrors).toBe(true);
    const codes = new Set(result.issues.map((i) => i.code));
    expect(codes.has('INVALID_TEMPLATE')).toBe(true);
    expect(codes.has('INVALID_PROXY_GROUP')).toBe(true);
    expect(codes.has('INVALID_GROUP_MEMBER')).toBe(true);
    expect(result.document.sniffer).toEqual({ enable: true });
  });

  test('覆盖宏目标畸形条目、同源按名与 ID 重复引用去重、rule-providers 结构预览与规则空目标边界', () => {
    const targets = collectProxyGroupMacroTargets([
      {
        name: '边界组',
        content: `
proxy-groups:
  - not-an-object
  - name: 无proxies数组
    type: select
  - name: 混入非字符串
    type: select
    proxies:
      - 123
      - $FILTER:rs_a
      - $FILTER:筛选A
      - $SOURCE:src_a
      - $SOURCE:源A
`,
      },
    ]);
    expect(targets.filterTargets).toEqual(['rs_a', '筛选A']);
    expect(targets.sourceTargets).toEqual(['src_a', '源A']);

    const resolved = resolveProxyGroupMacroRefs(
      targets,
      [{ id: 'rs_a', name: '筛选A' }],
      [{ id: 'src_a', name: '源A' }],
    );
    expect(resolved.ruleSetIds).toEqual(['rs_a']);
    expect(resolved.sourceIds).toEqual(['src_a']);

    const previewYaml = composeProfileStructureYaml({
      'rule-providers': [{ name: 'RP', content: 'rule-providers:\n  cn:\n    type: http\n' }],
    });
    expect(previewYaml).toContain('rule-providers:\n  cn:\n    type: http');

    const res = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        'proxy-groups': [
          {
            name: '组',
            content: `
proxy-groups:
  - type: select
    proxies: []
  - name: 孤立缺proxies
    type: select
  - name: Provider组
    type: select
    use:
      - p1
`,
          },
        ],
        rules: [
          {
            name: '空与畸形规则',
            content: `
rules:
  - "   "
  - "MATCH,"
  - "DOMAIN-SUFFIX,example.com,"
  - "DOMAIN-SUFFIX,example.com,DIRECT,src"
`,
          },
        ],
      },
    });
    expect(res.hasErrors).toBe(false);
    expect(res.issues.filter((i) => i.code === 'EMPTY_PROXY_GROUP_OMITTED')).toHaveLength(2);
    expect(
      res.issues.some(
        (i) => i.code === 'EMPTY_PROXY_GROUP_OMITTED' && i.message.includes('孤立缺proxies') && i.message.includes('缺少 proxies'),
      ),
    ).toBe(true);
    expect(
      res.issues.some((i) => i.code === 'EMPTY_PROXY_GROUP_OMITTED' && i.message.includes('#0')),
    ).toBe(true);
    expect(res.issues.filter((i) => i.code === 'INVALID_RULE_ENTRY')).toHaveLength(3);
  });

  test('P1-9 宏展开严格按唯一 ID 匹配，防止某项名称等于另一项 ID 时交叉污染', () => {
    const pipeline = runProfilePipeline({
      rawSources: [
        {
          id: 'src_a',
          name: 'src_b',
          proxies: [{ name: '误串来源A', type: 'ss', server: 'a.example.com', port: 443 }],
        },
        {
          id: 'src_b',
          name: '真实源B',
          proxies: [{ name: '正确来源B', type: 'ss', server: 'b.example.com', port: 443 }],
        },
      ],
      filterLists: [
        {
          id: 'rs_a',
          name: 'rs_b',
          config: createEmptyNodeRule(),
          sources: [
            {
              id: 'src_1',
              name: 'S1',
              proxies: [{ name: '误串筛选A', type: 'ss', server: 'f1.example.com', port: 443 }],
            },
          ],
        },
        {
          id: 'rs_b',
          name: '真实筛选B',
          config: createEmptyNodeRule(),
          sources: [
            {
              id: 'src_2',
              name: 'S2',
              proxies: [{ name: '正确筛选B', type: 'ss', server: 'f2.example.com', port: 443 }],
            },
          ],
        },
      ],
    });

    const templates = {
      'proxy-groups': [
        {
          name: '防串台',
          content: `
proxy-groups:
  - name: G
    type: select
    proxies:
      - $FILTER:rs_b
      - $SOURCE:src_b
`,
        },
      ],
    };

    // 1. 不传 targetMap 时也应按 ID 优先推导，不发生名称与 ID 交叉污染
    const derivedRes = composeMihomoConfig({
      proxies: pipeline.proxies,
      pipelineItems: pipeline.items,
      templates,
    });
    expect((derivedRes.document['proxy-groups'] as Array<{ proxies: string[] }>)[0]?.proxies).toEqual([
      '正确筛选B',
      '正确来源B',
    ]);

    // 2. 显式传入 targetMap（例如歧义键未映射）时不得泄露任何未映射项
    const ambiguousMapRes = composeMihomoConfig({
      proxies: pipeline.proxies,
      pipelineItems: pipeline.items,
      templates,
      filterTargetMap: {},
      sourceTargetMap: { src_b: 'src_b' },
    });
    expect((ambiguousMapRes.document['proxy-groups'] as Array<{ proxies: string[] }>)[0]?.proxies).toEqual([
      '正确来源B',
    ]);
  });

  test('同名策略组合并时收集全部宏源，并检测策略组循环引用与 base 保留键警告', () => {
    const targets = collectProxyGroupMacroTargets([
      {
        name: 'T1',
        content: 'proxy-groups:\n  - name: PROXY\n    type: select\n    proxies:\n      - $SOURCE:src_used\n',
      },
      {
        name: 'T2',
        content: 'proxy-groups:\n  - name: PROXY\n    type: select\n    proxies:\n      - $SOURCE:src_extra\n      - $FILTER:rs_extra\n',
      },
    ]);
    expect(targets.sourceTargets).toEqual(['src_used', 'src_extra']);
    expect(targets.filterTargets).toEqual(['rs_extra']);

    const res = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        base: [{ name: '基础含保留键', content: 'mode: rule\ndns:\n  enable: false\nproxies: []\n' }],
        'proxy-groups': [
          {
            name: '循环组',
            content: `
proxy-groups:
  - name: SELF
    type: select
    proxies:
      - SELF
  - name: A
    type: select
    proxies:
      - B
  - name: B
    type: select
    proxies:
      - A
`,
          },
        ],
      },
    });
    expect(res.hasErrors).toBe(false);
    const baseWarnings = res.issues.filter((i) => i.code === 'BASE_RESERVED_KEY' && i.level === 'warning');
    expect(baseWarnings.map((w) => w.message).join('|')).toContain('dns');
    expect(baseWarnings.map((w) => w.message).join('|')).toContain('proxies');
    const cycleWarnings = res.issues.filter((i) => i.code === 'PROXY_GROUP_CYCLE' && i.level === 'warning');
    expect(cycleWarnings.some((w) => w.message.includes('SELF -> SELF'))).toBe(true);
    expect(cycleWarnings.some((w) => w.message.includes('A -> B -> A'))).toBe(true);
  });

  test('P1-18 evaluateProfileSnapshot 统一完成宏推导、去重 sourceIds、缺失模板错误与陈旧源状态', () => {
    const now = '2026-12-28T06:00:00.000Z';
    const sources = [
      {
        id: 'src_1',
        name: '远程源',
        type: 'remote' as const,
        url: 'https://example.com/sub.yaml',
        fetchTimeoutSeconds: 15,
        refreshIntervalMinutes: 60,
        enabled: true,
        proxyCount: 1,
        version: 1,
        lastError: 'HTTP 502',
        userInfo: 'upload=1; download=2; total=10',
        hasTemplateCandidate: false,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const ruleSets = [
      {
        id: 'rs_1',
        name: '筛选1',
        description: '',
        sourceIds: ['src_1', 'src_1'],
        config: createEmptyNodeRule(),
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const snapshot = evaluateProfileSnapshot({
      profile: { templates: { 'proxy-groups': ['tpl_pg', 'tpl_missing'] } },
      sources,
      ruleSets,
      templates: {
        tpl_pg: {
          name: '主组',
          content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:筛选1\n',
        },
      },
      sourceProxiesById: {
        src_1: [{ name: 'HK-1', type: 'ss', server: 'hk.example.com', port: 443 }],
      },
      missingTemplateIds: ['tpl_missing'],
    });

    expect(snapshot.derivedRuleSetIds).toEqual(['rs_1']);
    expect(snapshot.derivedSourceIds).toEqual([]);
    expect(snapshot.pipeline.stats.kept).toBe(1);
    expect(snapshot.staleSources.map((s) => s.id)).toEqual(['src_1']);
    expect(snapshot.singleSourceUserInfo).toBe('upload=1; download=2; total=10');
    expect(snapshot.composed.hasErrors).toBe(true);
    expect(snapshot.composed.issues.some((i) => i.code === 'MISSING_TEMPLATE')).toBe(true);

    // 支持显式传入 staleSources 覆盖
    const overridden = evaluateProfileSnapshot({
      profile: { templates: { 'proxy-groups': ['tpl_pg'] } },
      sources,
      ruleSets,
      templates: {
        tpl_pg: {
          name: '主组',
          content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:筛选1\n',
        },
      },
      sourceProxiesById: {
        src_1: [{ name: 'HK-1', type: 'ss', server: 'hk.example.com', port: 443 }],
      },
      staleSources: [],
    });
    expect(overridden.staleSources).toEqual([]);
    expect(overridden.composed.hasErrors).toBe(false);
  });

  test('BUILTIN_PROXY_TARGET_LIST 与 BUILTIN_PROXY_TARGETS 同步，hasNativeProviderGroup 覆盖全部原生字段', () => {
    expect(BUILTIN_PROXY_TARGETS.size).toBe(BUILTIN_PROXY_TARGET_LIST.length);
    for (const target of BUILTIN_PROXY_TARGET_LIST) {
      expect(BUILTIN_PROXY_TARGETS.has(target)).toBe(true);
    }

    expect(hasNativeProviderGroup({})).toBe(false);
    expect(hasNativeProviderGroup({ use: [] })).toBe(false);
    expect(hasNativeProviderGroup({ use: ['p1'] })).toBe(true);
    expect(hasNativeProviderGroup({ 'include-all': true })).toBe(true);
    expect(hasNativeProviderGroup({ 'include-all-proxies': true })).toBe(true);
    expect(hasNativeProviderGroup({ 'include-all-providers': true })).toBe(true);
  });

  test('P2-11 拦截空匹配值规则、空括号与括号失衡复合规则，放行合法嵌套复合规则', () => {
    const res = composeMihomoConfig({
      proxies: [],
      pipelineItems: [],
      templates: {
        rules: [
          {
            name: '畸形规则',
            content: `
rules:
  - DOMAIN,,DIRECT
  - SUB-RULE,,sub-rules-name
  - AND,((DOMAIN,a.example.com),DIRECT
  - OR,)(DOMAIN,a.example.com)(,DIRECT
  - NOT,DOMAIN,a.example.com,DIRECT
  - AND,(),DIRECT
  - OR,(   ),DIRECT
  - AND,((DOMAIN,a.example.com),()),DIRECT
  - AND,((DOMAIN-SUFFIX,ok.example.com),(NETWORK,UDP)),DIRECT
  - NOT,((DOMAIN,single.example.com)),DIRECT
`,
          },
        ],
      },
    });
    expect(res.hasErrors).toBe(false);
    const invalid = res.issues.filter((i) => i.code === 'INVALID_RULE_ENTRY');
    expect(invalid).toHaveLength(8);
    for (let idx = 0; idx < 8; idx += 1) {
      expect(invalid.map((i) => i.message).join('|')).toContain(`rules[${idx}]`);
    }
  });
});
