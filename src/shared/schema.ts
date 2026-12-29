import { z } from 'zod';

export const TEMPLATE_SLOTS = [
  'base',
  'dns',
  'sniffer',
  'tun',
  'proxy-providers',
  'proxy-groups',
  'rule-providers',
  'rules',
] as const;
export type TemplateSlot = (typeof TEMPLATE_SLOTS)[number];

export const STALE_POLICIES = ['stale-with-header', 'fail'] as const;
export type StalePolicy = (typeof STALE_POLICIES)[number];

export const BUILTIN_PROXY_TARGET_LIST = [
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'COMPATIBLE',
] as const;
export const BUILTIN_PROXY_TARGETS = new Set<string>(BUILTIN_PROXY_TARGET_LIST);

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

// 切换至探测类策略组时填入的显式默认值（expected-status 与 tolerance 保持留空交由用户/内核决定）
export const DEFAULT_HEALTH_CHECK_PARAMS = {
  url: 'https://www.gstatic.com/generate_204',
  interval: 300,
  timeout: 5000,
  'max-failed-times': 5,
  lazy: true,
} as const;
export const DEFAULT_LOAD_BALANCE_STRATEGY = 'consistent-hashing';

/** 清理不适用于目标标准策略组类型的专有字段并返回被清理字段名；未知自定义类型保持原样避免误删扩展参数 */
export function cleanProxyGroupFieldsForType(
  group: Record<string, unknown>,
  nextType: string,
): string[] {
  if (!(STANDARD_GROUP_TYPES as readonly string[]).includes(nextType)) {
    return [];
  }
  const removed: string[] = [];
  if (!HEALTH_CHECK_GROUP_TYPES.has(nextType)) {
    for (const key of HEALTH_CHECK_ONLY_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(group, key)) {
        delete group[key];
        removed.push(key);
      }
    }
  }
  if (nextType !== 'url-test' && Object.prototype.hasOwnProperty.call(group, 'tolerance')) {
    delete group.tolerance;
    removed.push('tolerance');
  }
  if (nextType !== 'load-balance' && Object.prototype.hasOwnProperty.call(group, 'strategy')) {
    delete group.strategy;
    removed.push('strategy');
  }
  return removed;
}

export const MAX_REFRESH_INTERVAL_MINUTES = 10080;
export const MAX_FILTER_PATTERNS = 200;
export const MAX_REPLACEMENTS = 100;
export const MAX_REGEX_LENGTH = 512;
export const MAX_REPLACEMENT_TO_LENGTH = 256;
export const MAX_NODE_NAME_LENGTH = 512;

export const RenameReplaceRuleSchema = z.object({
  from: z.string().max(MAX_REGEX_LENGTH, `替换正则长度不能超过 ${MAX_REGEX_LENGTH} 字符`),
  to: z.string().max(MAX_REPLACEMENT_TO_LENGTH, `替换文本长度不能超过 ${MAX_REPLACEMENT_TO_LENGTH} 字符`),
  enabled: z.boolean().default(true),
});
export type RenameReplaceRule = z.infer<typeof RenameReplaceRuleSchema>;

export const NodeRuleConfigSchema = z.object({
  // 限制规则条数与模式长度，避免超大正则集合阻塞筛选；不限制订阅节点数量
  include: z
    .array(z.string().max(MAX_REGEX_LENGTH, `筛选正则长度不能超过 ${MAX_REGEX_LENGTH} 字符`))
    .max(MAX_FILTER_PATTERNS, `包含条件最多 ${MAX_FILTER_PATTERNS} 条`)
    .default([]),
  exclude: z
    .array(z.string().max(MAX_REGEX_LENGTH, `筛选正则长度不能超过 ${MAX_REGEX_LENGTH} 字符`))
    .max(MAX_FILTER_PATTERNS, `排除条件最多 ${MAX_FILTER_PATTERNS} 条`)
    .default([]),
  prefix: z.string().default(''),
  suffix: z.string().default(''),
  replacements: z
    .array(RenameReplaceRuleSchema)
    .max(MAX_REPLACEMENTS, `替换规则最多 ${MAX_REPLACEMENTS} 条`)
    .default([]),
});
export type NodeRuleConfig = z.infer<typeof NodeRuleConfigSchema>;

export function createEmptyNodeRule(): NodeRuleConfig {
  return {
    include: [],
    exclude: [],
    prefix: '',
    suffix: '',
    replacements: [],
  };
}

export const SourceMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['remote', 'local']),
  url: z.string().optional(),
  userAgent: z.string().optional(),
  fetchTimeoutSeconds: z.number().int().min(1).max(120).default(15),
  refreshIntervalMinutes: z.number().int().min(0).max(MAX_REFRESH_INTERVAL_MINUTES).default(0),
  enabled: z.boolean().default(true),
  proxyCount: z.number().int().min(0).default(0),
  version: z.number().int().min(1).default(1),
  lastFetchedAt: z.string().optional(),
  lastSuccessAt: z.string().optional(),
  lastError: z.string().optional(),
  userInfo: z.string().optional(),
  hasTemplateCandidate: z.boolean().default(false),
  // 缓存可提取槽位列表，打开提取弹窗时可直接零请求瞬开；旧数据缺省时前端按需回退查询
  detectedSlots: z.array(z.enum(TEMPLATE_SLOTS)).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SourceMeta = z.infer<typeof SourceMetaSchema>;

export const RuleSetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  // 绑定 1 个或多个订阅源；在 proxy-groups 模板中通过 $FILTER:<名称或ID> 引用（订阅链接不直接勾选）
  sourceIds: z.array(z.string()).default([]),
  config: NodeRuleConfigSchema,
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RuleSet = z.infer<typeof RuleSetSchema>;

export const TemplateMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  slot: z.enum(TEMPLATE_SLOTS),
  description: z.string().default(''),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TemplateMeta = z.infer<typeof TemplateMetaSchema>;

export interface TemplateWithContent extends TemplateMeta {
  content: string;
}

export const ProfileTemplatesMapSchema = z.object({
  base: z.array(z.string()).optional(),
  dns: z.array(z.string()).optional(),
  sniffer: z.array(z.string()).optional(),
  tun: z.array(z.string()).optional(),
  'proxy-providers': z.array(z.string()).optional(),
  'proxy-groups': z.array(z.string()).optional(),
  'rule-providers': z.array(z.string()).optional(),
  rules: z.array(z.string()).optional(),
});

export const ProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  token: z.string().min(16),
  enabled: z.boolean().default(true),
  filename: z.string().min(1).default('mihomo.yaml'),
  updateIntervalHours: z.number().int().min(1).max(168).default(24),
  stalePolicy: z.enum(STALE_POLICIES).default('stale-with-header'),
  templates: ProfileTemplatesMapSchema.default({}),
  version: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const DEFAULT_USER_AGENT = 'clash-verge/v2.6.0';
export const DEFAULT_REFRESH_INTERVAL_MINUTES = 360;
export const DEFAULT_FETCH_TIMEOUT_SECONDS = 15;
export const DEFAULT_SUB_PATH = '/sub';

export type ProxyObject = Record<string, unknown> & {
  name: string;
  type: string;
};

export interface ValidationIssue {
  level: 'error' | 'warning';
  code: string;
  message: string;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 构造无歧义稳定节点标识，JSON 元组可避免来源 ID 或节点名包含 :: / # 时发生碰撞 */
export function buildNodeKey(sourceId: string, rawName: string, occurrence: number): string {
  return JSON.stringify([sourceId, rawName, occurrence]);
}
