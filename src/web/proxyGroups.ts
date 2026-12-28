import { isPlainObject } from '../shared/schema.ts';
import { parseYamlObject, stringifyYaml } from '../shared/yaml.ts';

export const STANDARD_GROUP_TYPES = ['select', 'url-test', 'fallback', 'load-balance'] as const;

export const HEALTH_CHECK_GROUP_TYPES = new Set<string>(['url-test', 'fallback', 'load-balance']);

const HEALTH_CHECK_ONLY_FIELDS = [
  'url',
  'interval',
  'timeout',
  'max-failed-times',
  'expected-status',
  'lazy',
] as const;

// 对齐 Mihomo 手册 load-balance.strategy 可选值
export const LOAD_BALANCE_STRATEGIES = [
  { value: 'consistent-hashing', label: 'consistent-hashing（一致性哈希）' },
  { value: 'round-robin', label: 'round-robin（轮询）' },
  { value: 'sticky-sessions', label: 'sticky-sessions（粘性会话）' },
] as const;

export type ProxyGroupRecord = Record<string, unknown> & {
  name?: string;
  type?: string;
  proxies?: string[];
};

export type ParseProxyGroupsResult =
  | {
      ok: true;
      groups: ProxyGroupRecord[];
      extraRoot: Record<string, unknown>;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * 将 proxy-groups YAML 解析为可视化编辑器结构，同时保留未知根字段与每个策略组的进阶字段。
 * 若结构包含非对象组或非字符串 proxies 成员，显式返回错误以避免静默丢弃字段。
 */
export function parseProxyGroupsYaml(text: string): ParseProxyGroupsResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseYamlObject(text);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'YAML 解析失败',
    };
  }

  const rawGroups = parsed['proxy-groups'];
  if (!Array.isArray(rawGroups)) {
    return {
      ok: false,
      error: 'proxy-groups 必须是数组',
    };
  }

  const groups: ProxyGroupRecord[] = [];
  for (let i = 0; i < rawGroups.length; i += 1) {
    const item = rawGroups[i];
    if (!isPlainObject(item)) {
      return {
        ok: false,
        error: `proxy-groups[${i}] 不是有效对象，请在 YAML 视图编辑`,
      };
    }
    if (item.name !== undefined && typeof item.name !== 'string') {
      return {
        ok: false,
        error: `proxy-groups[${i}].name 必须是字符串`,
      };
    }
    if (item.type !== undefined && typeof item.type !== 'string') {
      return {
        ok: false,
        error: `proxy-groups[${i}].type 必须是字符串`,
      };
    }
    if (item.proxies !== undefined) {
      if (!Array.isArray(item.proxies) || item.proxies.some((m) => typeof m !== 'string')) {
        return {
          ok: false,
          error: `proxy-groups[${i}].proxies 包含非字符串项，请在 YAML 视图编辑`,
        };
      }
    }
    groups.push(structuredClone(item) as ProxyGroupRecord);
  }

  const extraRoot: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== 'proxy-groups') {
      extraRoot[key] = structuredClone(value);
    }
  }

  return { ok: true, groups, extraRoot };
}

export function serializeProxyGroupsYaml(
  groups: ProxyGroupRecord[],
  extraRoot: Record<string, unknown> = {},
): string {
  return stringifyYaml({
    ...extraRoot,
    'proxy-groups': groups,
  });
}

/**
 * 切换策略组类型时清理新类型不适用的标准字段，防止界面隐藏后仍残留脏配置写入 YAML。
 * 目标为自定义/未知类型时保留原字段，避免误删非标准扩展参数。
 */
export function switchProxyGroupType(
  group: ProxyGroupRecord,
  nextType: string,
): ProxyGroupRecord {
  const next: ProxyGroupRecord = { ...group, type: nextType };
  if (group.type === nextType) return next;
  if (!(STANDARD_GROUP_TYPES as readonly string[]).includes(nextType)) {
    return next;
  }

  if (!HEALTH_CHECK_GROUP_TYPES.has(nextType)) {
    for (const key of HEALTH_CHECK_ONLY_FIELDS) {
      delete next[key];
    }
  }
  if (nextType !== 'url-test') {
    delete next.tolerance;
  }
  if (nextType !== 'load-balance') {
    delete next.strategy;
  }
  return next;
}
