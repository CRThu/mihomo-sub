import { describe, expect, test } from 'vitest';
import {
  extractMihomoSections,
  extractProxies,
  parseYamlObject,
  stringifyYaml,
  validateTemplateSlotYaml,
} from '../../src/shared/yaml.ts';

describe('YAML 1.2 解析与拆解', () => {
  test('保留 yes/no/on/off 与引号前导零字段，不发生 YAML 1.1 误转', () => {
    const raw = `
proxies:
  - name: "yes"
    type: vless
    server: example.com
    port: 443
    reality-opts:
      short-id: "001234"
    password: "on"
`;
    const doc = parseYamlObject(raw);
    const proxies = extractProxies(doc);
    expect(proxies).toHaveLength(1);
    expect(proxies[0]?.name).toBe('yes');
    expect(proxies[0]?.password).toBe('on');
    expect((proxies[0]?.['reality-opts'] as Record<string, unknown>)['short-id']).toBe('001234');

    const reparsed = parseYamlObject(stringifyYaml(doc));
    const reProxies = extractProxies(reparsed);
    expect((reProxies[0]?.['reality-opts'] as Record<string, unknown>)['short-id']).toBe('001234');
  });

  test('正确展开 <<: *anchor 合并锚点', () => {
    const raw = `
base-proxy: &base
  type: ss
  cipher: aes-128-gcm
  password: secret
  udp: true
proxies:
  - name: 香港 01
    <<: *base
    server: hk.example.com
    port: 8388
`;
    const proxies = extractProxies(parseYamlObject(raw));
    expect(proxies[0]?.type).toBe('ss');
    expect(proxies[0]?.cipher).toBe('aes-128-gcm');
    expect(proxies[0]?.udp).toBe(true);
    expect(proxies[0]?.['<<']).toBeUndefined();
  });

  test('拒绝空内容、非对象根节点与缺少 name/type 的节点', () => {
    expect(() => parseYamlObject('   ')).toThrow();
    expect(() => parseYamlObject('- a\n- b')).toThrow();
    expect(() => parseYamlObject('a: [1, 2')).toThrow();
    expect(extractProxies({})).toEqual([]);
    expect(extractProxies({ proxies: null })).toEqual([]);
    expect(() => extractProxies({ proxies: 'not-array' })).toThrow();
    expect(() => extractProxies({ proxies: ['not-object'] })).toThrow('proxies[0] 不是有效对象');
    expect(() => extractProxies({ proxies: [{ type: 'ss' }] })).toThrow();
    expect(() => extractProxies({ proxies: [{ name: 'n1' }] })).toThrow();
  });

  test('完整 Clash Verge YAML 拆解后保留所有未知顶层键到 base', () => {
    const full = `
mixed-port: 7890
external-controller: 127.0.0.1:9090
geodata-mode: true
dns:
  enable: true
sniffer:
  enable: true
tun:
  enable: false
proxy-providers:
  provider1:
    type: http
proxies:
  - name: JP 01
    type: trojan
    server: jp.example.com
    port: 443
proxy-groups:
  - name: 节点选择
    type: select
    proxies:
      - JP 01
rule-providers:
  reject:
    type: http
rules:
  - MATCH,节点选择
`;
    const extracted = extractMihomoSections(parseYamlObject(full));
    expect(extracted.proxies).toHaveLength(1);
    expect(extracted.sections.base?.['mixed-port']).toBe(7890);
    expect(extracted.sections.base?.['external-controller']).toBe('127.0.0.1:9090');
    expect(extracted.sections.base?.['geodata-mode']).toBe(true);
    expect(extracted.sections.base?.['proxy-providers']).toBeUndefined();
    expect(extracted.sections.dns).toEqual({ dns: { enable: true } });
    expect(extracted.sections.sniffer).toEqual({ sniffer: { enable: true } });
    expect(extracted.sections.tun).toEqual({ tun: { enable: false } });
    expect(extracted.sections['proxy-providers']).toEqual({
      'proxy-providers': { provider1: { type: 'http' } },
    });
    expect(extracted.sections['proxy-groups']).toBeDefined();
    expect(extracted.sections['rule-providers']).toEqual({
      'rule-providers': { reject: { type: 'http' } },
    });
    expect(extracted.sections.rules).toEqual({
      rules: ['MATCH,节点选择'],
    });
  });

  test('校验模板片段槽位结构', () => {
    expect(() => validateTemplateSlotYaml('proxy-groups', 'foo: bar')).toThrow();
    expect(() => validateTemplateSlotYaml('rules', 'foo: bar')).toThrow();
    expect(() => validateTemplateSlotYaml('rules', 'rule-providers:\n  cn:\n    type: http')).toThrow();
    expect(() => validateTemplateSlotYaml('rule-providers', 'rules:\n  - MATCH,DIRECT')).toThrow();
    expect(() => validateTemplateSlotYaml('proxy-providers', 'proxy-providers: []')).toThrow();
    expect(() => validateTemplateSlotYaml('dns', 'dns: 123')).toThrow();
    expect(validateTemplateSlotYaml('dns', 'dns:\n  enable: true')).toEqual({ dns: { enable: true } });
    expect(validateTemplateSlotYaml('proxy-providers', 'proxy-providers:\n  p1:\n    type: http')).toEqual({
      'proxy-providers': { p1: { type: 'http' } },
    });
    expect(validateTemplateSlotYaml('rule-providers', 'rule-providers:\n  cn:\n    type: http')).toEqual({
      'rule-providers': { cn: { type: 'http' } },
    });
  });

  test('放行 300/1000 节点平面锚点合并与菱形共享锚点，拦截循环别名与嵌套炸弹', () => {
    const buildFlatAnchor = (count: number) => {
      const lines = [
        'common: &common',
        '  type: ss',
        '  cipher: aes-128-gcm',
        '  password: secret',
        '  udp: true',
        'proxies:',
      ];
      for (let i = 0; i < count; i += 1) {
        lines.push(`  - name: Node-${i}`, '    <<: *common', `    server: n${i}.example.com`, '    port: 443');
      }
      return lines.join('\n');
    };

    const p300 = extractProxies(parseYamlObject(buildFlatAnchor(300)));
    expect(p300).toHaveLength(300);
    expect(p300[299]?.cipher).toBe('aes-128-gcm');
    expect(p300[299]?.['<<']).toBeUndefined();

    const p1000 = extractProxies(parseYamlObject(buildFlatAnchor(1000)));
    expect(p1000).toHaveLength(1000);
    expect(p1000[999]?.udp).toBe(true);

    // 非成环菱形共享锚点应正常解析
    const diamond = parseYamlObject('shared: &s\n  k: 1\na: *s\nb: *s\n');
    expect(diamond.a).toEqual({ k: 1 });
    expect(diamond.b).toEqual({ k: 1 });

    // 循环引用必须显式抛错，防止 stringifyYaml/JSON.stringify 栈溢出
    expect(() => parseYamlObject('p: &p\n  loop: *p\n')).toThrow('循环引用');
    expect(() => parseYamlObject('a: &a\n  - *a\n')).toThrow('循环引用');

    // 嵌套十亿笑声炸弹必须在上限处快速阻断
    const laughLines = ['a0: &a0 ["x", "y"]'];
    for (let i = 1; i <= 12; i += 1) {
      laughLines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`);
    }
    laughLines.push('root: *a12');
    expect(() => parseYamlObject(laughLines.join('\n'))).toThrow('别名展开次数超过上限');
  });

  test('P2-8 extractMihomoSections 跳过 null/空值专用槽位', () => {
    const extracted = extractMihomoSections(
      parseYamlObject('mixed-port: 7890\ndns:\nsniffer: null\ntun:\nproxy-providers:\nproxy-groups:\nrule-providers:\nrules:\nproxies: []\n'),
    );
    expect(extracted.proxies).toEqual([]);
    expect(Object.keys(extracted.sections)).toEqual(['base']);
    expect(extracted.sections.base).toEqual({ 'mixed-port': 7890 });
  });
});
