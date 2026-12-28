import { parseDocument, stringify } from 'yaml';
import {
  isPlainObject,
  type ProxyObject,
  type TemplateSlot,
} from './schema.ts';

// yaml@2.9.1 仅在 doc.toJS() 中读取 maxAliasCount；实测 2000 可放行 1000-1500 节点平面 <<: *anchor，
// 并在数毫秒内拦截嵌套十亿笑声炸弹
const MAX_YAML_ALIAS_COUNT = 2000;

const YAML_PARSE_OPTIONS = {
  schema: 'core' as const,
  // 机场与 Clash Verge 配置常使用 <<: *anchor 复用字段
  merge: true,
  uniqueKeys: false,
};

const YAML_STRINGIFY_OPTIONS = {
  indent: 2,
  // 避免长 URL / 规则行被硬折行破坏可读性
  lineWidth: 0,
  sortMapEntries: false,
  aliasDuplicateObjects: false,
};

// 迭代式三色 DFS 检测锚点成环（visiting 判环 + verified 防菱形 DAG 重复遍历），且避免超深对象栈溢出
function assertNoCircularReference(root: unknown): void {
  if (typeof root !== 'object' || root === null) return;
  const visiting = new WeakSet<object>();
  const verified = new WeakSet<object>();
  const stack: Array<{ node: object; exiting: boolean }> = [{ node: root, exiting: false }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, exiting } = frame;
    if (exiting) {
      visiting.delete(node);
      verified.add(node);
      continue;
    }
    if (verified.has(node)) continue;
    visiting.add(node);
    stack.push({ node, exiting: true });

    const children = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
    for (const child of children) {
      if (typeof child !== 'object' || child === null) continue;
      if (visiting.has(child)) {
        throw new Error('YAML 存在循环引用（锚点别名成环），无法安全处理');
      }
      if (!verified.has(child)) {
        stack.push({ node: child, exiting: false });
      }
    }
  }
}

/**
 * 以 YAML 1.2 core schema 解析文本为普通对象。
 * 保留 "yes"/"no"/"on"/"off" 与引号数字（如 short-id: "00123"）为原始字符串。
 */
export function parseYamlObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('YAML 内容为空');
  }
  const doc = parseDocument(trimmed, YAML_PARSE_OPTIONS);
  if (doc.errors.length > 0) {
    throw new Error(`YAML 解析失败：${doc.errors[0]?.message ?? '未知语法错误'}`);
  }
  let value: unknown;
  try {
    value = doc.toJS({ mapAsMap: false, maxAliasCount: MAX_YAML_ALIAS_COUNT });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Excessive alias count')) {
      throw new Error(`YAML 别名展开次数超过上限（${MAX_YAML_ALIAS_COUNT}），已拒绝解析`);
    }
    throw new Error(`YAML 解析失败：${msg}`);
  }
  if (!isPlainObject(value)) {
    throw new Error('YAML 根节点必须是对象（映射）');
  }
  assertNoCircularReference(value);
  return value;
}

export function stringifyYaml(data: unknown): string {
  return stringify(data, YAML_STRINGIFY_OPTIONS);
}

/** 校验并提取 proxies 数组中的有效节点对象 */
export function extractProxies(doc: Record<string, unknown>): ProxyObject[] {
  const raw = doc.proxies;
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error('YAML 中 proxies 字段必须是数组');
  }
  const proxies: ProxyObject[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      throw new Error(`proxies[${i}] 不是有效对象`);
    }
    const name = item.name;
    const type = item.type;
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error(`proxies[${i}] 缺少有效的 name 字段`);
    }
    if (typeof type !== 'string' || !type.trim()) {
      throw new Error(`proxies[${i}]（${name}）缺少有效的 type 字段`);
    }
    proxies.push(item as ProxyObject);
  }
  return proxies;
}

export interface ExtractedMihomoConfig {
  proxies: ProxyObject[];
  sections: Partial<Record<TemplateSlot, Record<string, unknown>>>;
}

export const RESERVED_DEDICATED_KEYS = new Set([
  'proxies',
  'dns',
  'sniffer',
  'tun',
  'proxy-providers',
  'proxy-groups',
  'rule-providers',
  'rules',
]);

const OBJECT_TEMPLATE_SLOTS = new Set<TemplateSlot>([
  'dns',
  'sniffer',
  'tun',
  'proxy-providers',
  'rule-providers',
]);

/**
 * 将完整的 Clash Verge / Mihomo 配置拆解为节点列表与可复用的模板片段。
 * 其余顶层键全部归入 base，确保导入时不会静默丢失配置项。
 */
export function extractMihomoSections(doc: Record<string, unknown>): ExtractedMihomoConfig {
  const proxies = extractProxies(doc);
  const sections: Partial<Record<TemplateSlot, Record<string, unknown>>> = {};

  const base: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!RESERVED_DEDICATED_KEYS.has(key)) {
      base[key] = value;
    }
  }
  if (Object.keys(base).length > 0) {
    sections.base = base;
  }

  // 空值槽位（如 `dns:\n`）解析为 null，跳过以避免产出无法通过槽位校验的空模板
  if (doc.dns !== undefined && doc.dns !== null) {
    sections.dns = { dns: doc.dns };
  }
  if (doc.sniffer !== undefined && doc.sniffer !== null) {
    sections.sniffer = { sniffer: doc.sniffer };
  }
  if (doc.tun !== undefined && doc.tun !== null) {
    sections.tun = { tun: doc.tun };
  }
  if (doc['proxy-providers'] !== undefined && doc['proxy-providers'] !== null) {
    sections['proxy-providers'] = { 'proxy-providers': doc['proxy-providers'] };
  }
  if (doc['proxy-groups'] !== undefined && doc['proxy-groups'] !== null) {
    sections['proxy-groups'] = { 'proxy-groups': doc['proxy-groups'] };
  }
  if (doc['rule-providers'] !== undefined && doc['rule-providers'] !== null) {
    sections['rule-providers'] = { 'rule-providers': doc['rule-providers'] };
  }
  if (doc.rules !== undefined && doc.rules !== null) {
    sections.rules = { rules: doc.rules };
  }

  return { proxies, sections };
}

/** 校验模板片段 YAML 至少包含对应槽位应有的结构 */
export function validateTemplateSlotYaml(slot: TemplateSlot, text: string): Record<string, unknown> {
  const parsed = parseYamlObject(text);
  if (slot === 'proxy-groups' || slot === 'rules') {
    if (!Array.isArray(parsed[slot])) {
      throw new Error(`模板片段 ${slot} 必须包含数组字段 ${slot}`);
    }
  } else if (OBJECT_TEMPLATE_SLOTS.has(slot)) {
    if (!(slot in parsed) || !isPlainObject(parsed[slot])) {
      throw new Error(`模板片段 ${slot} 必须包含对象字段 ${slot}`);
    }
  }
  return parsed;
}
