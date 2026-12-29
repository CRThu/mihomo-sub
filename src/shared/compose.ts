import { runProfilePipeline, type PipelineNodeItem, type PipelineResult } from './pipeline.ts';
import {
  BUILTIN_PROXY_TARGETS,
  TEMPLATE_SLOTS,
  cleanProxyGroupFieldsForType,
  isPlainObject,
  type Profile,
  type ProxyObject,
  type RuleSet,
  type SourceMeta,
  type TemplateSlot,
  type ValidationIssue,
} from './schema.ts';
import { RESERVED_DEDICATED_KEYS, stringifyYaml, validateTemplateSlotYaml } from './yaml.ts';

export interface TemplateSnippetInput {
  name: string;
  content: string;
}

export interface ComposeInput {
  proxies: ProxyObject[];
  pipelineItems: PipelineNodeItem[];
  templates: Partial<Record<TemplateSlot, TemplateSnippetInput[]>>;
  initialIssues?: ValidationIssue[];
  /** 可选的目标名/ID -> 唯一 ID 映射（由 resolveProxyGroupMacroRefs 产出），防止名称与另一项 ID 冲突串台 */
  filterTargetMap?: Record<string, string>;
  sourceTargetMap?: Record<string, string>;
}

export interface ComposeResult {
  yaml: string;
  document: Record<string, unknown>;
  issues: ValidationIssue[];
  hasErrors: boolean;
}

export const SOURCE_PREFIX = '$SOURCE:';
export const FILTER_PREFIX = '$FILTER:';

export interface ProxyGroupMacroTargets {
  filterTargets: string[];
  sourceTargets: string[];
}

/**
 * 从选中的 proxy-groups 模板经统一合并后，按出现顺序提取去重后的 $FILTER:<target> 与 $SOURCE:<target>。
 * 复用 mergeProxyGroups 单一内核，杜绝后置模板以标量/异型覆盖 proxies 后产生宏采集漂移。
 */
export function collectProxyGroupMacroTargets(
  proxyGroupTemplates: TemplateSnippetInput[],
): ProxyGroupMacroTargets {
  const parsedEntries: Array<{ name: string; doc: Record<string, unknown> }> = [];
  for (const tpl of proxyGroupTemplates) {
    try {
      parsedEntries.push({
        name: tpl.name,
        doc: validateTemplateSlotYaml('proxy-groups', tpl.content),
      });
    } catch {
      // 无效模板会在 composeMihomoConfig 中统一报 INVALID_TEMPLATE
      continue;
    }
  }
  const { combinedGroups } = mergeProxyGroups(parsedEntries, []);
  const filterTargets: string[] = [];
  const sourceTargets: string[] = [];
  const seenFilters = new Set<string>();
  const seenSources = new Set<string>();

  for (const { rawGroup: g } of combinedGroups) {
    if (!isPlainObject(g) || !Array.isArray(g.proxies)) continue;
    for (const entry of g.proxies) {
      if (typeof entry !== 'string') continue;
      if (entry.startsWith(FILTER_PREFIX)) {
        const target = entry.slice(FILTER_PREFIX.length).trim();
        if (target && !seenFilters.has(target)) {
          seenFilters.add(target);
          filterTargets.push(target);
        }
      } else if (entry.startsWith(SOURCE_PREFIX)) {
        const target = entry.slice(SOURCE_PREFIX.length).trim();
        if (target && !seenSources.has(target)) {
          seenSources.add(target);
          sourceTargets.push(target);
        }
      }
    }
  }
  return { filterTargets, sourceTargets };
}

export interface ResolvedMacroRefs {
  ruleSetIds: string[];
  sourceIds: string[];
  filterTargetMap: Record<string, string>;
  sourceTargetMap: Record<string, string>;
  ambiguousFilterTargets: string[];
  ambiguousSourceTargets: string[];
}

function resolveTargetsInNamespace(
  targets: string[],
  items: Array<{ id: string; name: string }>,
): { ids: string[]; targetMap: Record<string, string>; ambiguousTargets: string[] } {
  const ids: string[] = [];
  const targetMap: Record<string, string> = {};
  const ambiguousTargets: string[] = [];
  const seen = new Set<string>();

  for (const target of targets) {
    const byId = items.find((item) => item.id === target);
    if (byId) {
      targetMap[target] = byId.id;
      if (!seen.has(byId.id)) {
        seen.add(byId.id);
        ids.push(byId.id);
      }
      continue;
    }

    const byName = items.filter((item) => item.name === target);
    if (byName.length > 1) {
      ambiguousTargets.push(target);
      continue;
    }
    if (byName.length === 1) {
      const id = byName[0]!.id;
      targetMap[target] = id;
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }

  return { ids, targetMap, ambiguousTargets };
}

/** 按独立命名空间解析 $FILTER:（节点筛选）与 $SOURCE:（原始订阅源）；同层重名歧义显式上报 */
export function resolveProxyGroupMacroRefs(
  targets: ProxyGroupMacroTargets,
  ruleSets: Array<{ id: string; name: string }>,
  sources: Array<{ id: string; name: string }>,
): ResolvedMacroRefs {
  const resolvedFilters = resolveTargetsInNamespace(targets.filterTargets, ruleSets);
  const resolvedSources = resolveTargetsInNamespace(targets.sourceTargets, sources);
  return {
    ruleSetIds: resolvedFilters.ids,
    sourceIds: resolvedSources.ids,
    filterTargetMap: resolvedFilters.targetMap,
    sourceTargetMap: resolvedSources.targetMap,
    ambiguousFilterTargets: resolvedFilters.ambiguousTargets,
    ambiguousSourceTargets: resolvedSources.ambiguousTargets,
  };
}

function setOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

function canonicalValueKey(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return `${typeof value}:${typeof value === 'string' ? JSON.stringify(value) : String(value)}`;
  }
  if (Array.isArray(value)) {
    return `array:${JSON.stringify(value.map(canonicalValueKey))}`;
  }
  const obj = value as Record<string, unknown>;
  const entries = Object.keys(obj)
    .sort()
    .map((k) => [k, canonicalValueKey(obj[k])]);
  return `object:${JSON.stringify(entries)}`;
}

function mergeArraysUnique(
  base: unknown[],
  incoming: unknown[],
): { merged: unknown[]; removedCount: number } {
  const merged: unknown[] = [];
  const seen = new Set<string>();
  const combined = [...base, ...incoming];
  let removedCount = 0;
  for (const item of combined) {
    const key = canonicalValueKey(item);
    if (seen.has(key)) {
      removedCount += 1;
      continue;
    }
    seen.add(key);
    merged.push(structuredClone(item));
  }
  return { merged, removedCount };
}

function recordLeafOwners(
  segments: string[],
  value: unknown,
  owner: string,
  keyOwners: Map<string, string>,
): void {
  const ownerKey = JSON.stringify(segments);
  keyOwners.set(ownerKey, owner);
  if (!isPlainObject(value)) {
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    recordLeafOwners([...segments, k], v, owner, keyOwners);
  }
}

/**
 * 统一递归合并语义（所有槽位共用）：
 * - 对象 + 对象：递归深合并子键
 * - 数组 + 数组：按顺序追加去重（保留首次出现位置）
 * - 标量或类型不一致：后者覆盖前者
 */
function deepMergeObject(
  target: Record<string, unknown>,
  incoming: Record<string, unknown>,
  owner: string,
  pathSegments: string[],
  slotLabel: string,
  keyOwners?: Map<string, string>,
  issues?: ValidationIssue[],
): void {
  for (const [key, nextVal] of Object.entries(incoming)) {
    const nextSegments = [...pathSegments, key];
    const ownerKey = JSON.stringify(nextSegments);
    const displayPath = nextSegments.join('.');
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      setOwnProp(target, key, structuredClone(nextVal));
      if (keyOwners) recordLeafOwners(nextSegments, nextVal, owner, keyOwners);
      continue;
    }

    const prevVal = target[key];
    const prevOwner = keyOwners?.get(ownerKey) ?? '前置模板';
    if (isPlainObject(prevVal) && isPlainObject(nextVal)) {
      deepMergeObject(target[key] as Record<string, unknown>, nextVal, owner, nextSegments, slotLabel, keyOwners, issues);
      continue;
    }

    if (Array.isArray(prevVal) && Array.isArray(nextVal)) {
      const { merged } = mergeArraysUnique(prevVal, nextVal);
      setOwnProp(target, key, merged);
      keyOwners?.set(ownerKey, owner);
      issues?.push({
        level: 'warning',
        code: 'TEMPLATE_ARRAY_MERGED',
        message: `槽位 ${slotLabel} 中的列表「${displayPath}」已按顺序追加去重（模板「${prevOwner}」与「${owner}」）`,
      });
      continue;
    }

    setOwnProp(target, key, structuredClone(nextVal));
    if (keyOwners) recordLeafOwners(nextSegments, nextVal, owner, keyOwners);
    issues?.push({
      level: 'warning',
      code: 'TEMPLATE_KEY_OVERRIDDEN',
      message: `槽位 ${slotLabel} 中的「${displayPath}」已由模板「${owner}」覆盖（原来源：「${prevOwner}」）`,
    });
  }
}

function mergeObjectSlot(
  slot: Exclude<TemplateSlot, 'proxy-groups' | 'rules'>,
  entries: Array<{ name: string; doc: Record<string, unknown> }>,
  issues: ValidationIssue[],
): Record<string, unknown> | undefined {
  if (entries.length === 0) return undefined;
  const merged: Record<string, unknown> = {};
  const keyOwners = new Map<string, string>();

  for (const entry of entries) {
    const sourceObj = slot === 'base' ? entry.doc : (entry.doc[slot] as Record<string, unknown>);
    deepMergeObject(merged, sourceObj, entry.name, [], slot, keyOwners, issues);
  }

  return merged;
}

function parseTemplateSlots(
  templates: Partial<Record<TemplateSlot, TemplateSnippetInput[]>>,
  issues: ValidationIssue[],
): Partial<Record<TemplateSlot, Array<{ name: string; doc: Record<string, unknown> }>>> {
  const parsedSlots: Partial<Record<TemplateSlot, Array<{ name: string; doc: Record<string, unknown> }>>> = {};
  for (const slot of TEMPLATE_SLOTS) {
    const list = templates[slot];
    if (!list || list.length === 0) continue;
    const parsedList: Array<{ name: string; doc: Record<string, unknown> }> = [];
    for (const tpl of list) {
      try {
        parsedList.push({
          name: tpl.name,
          doc: validateTemplateSlotYaml(slot, tpl.content),
        });
      } catch (err) {
        issues.push({
          level: 'error',
          code: 'INVALID_TEMPLATE',
          message: `模板「${tpl.name}」(${slot}) 解析失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    if (parsedList.length > 0) {
      parsedSlots[slot] = parsedList;
    }
  }
  return parsedSlots;
}

function mergeProxyGroups(
  pgEntries: Array<{ name: string; doc: Record<string, unknown> }>,
  issues: ValidationIssue[],
): { combinedGroups: Array<{ tplName: string; rawGroup: unknown }>; groupNameSet: Set<string> } {
  const combinedGroups: Array<{ tplName: string; rawGroup: unknown }> = [];
  const groupNameSet = new Set<string>();
  const groupIndexByName = new Map<string, number>();

  for (const entry of pgEntries) {
    const rawGroups = entry.doc['proxy-groups'] as unknown[];
    for (const g of rawGroups) {
      if (isPlainObject(g) && typeof g.name === 'string' && g.name.trim()) {
        const existingIdx = groupIndexByName.get(g.name);
        if (existingIdx !== undefined) {
          const existing = combinedGroups[existingIdx]!;
          const target = existing.rawGroup as Record<string, unknown>;
          const prevType = target.type;
          const incomingType = g.type;
          deepMergeObject(target, g, entry.name, [], 'proxy-groups');
          let typeNote = '';
          // 后者显式修改策略类型时，清理不适用于新标准类型的专有字段并如实提示
          if (typeof incomingType === 'string' && incomingType !== prevType) {
            const removed = cleanProxyGroupFieldsForType(target, incomingType);
            typeNote =
              removed.length > 0
                ? `，类型改为 ${incomingType} 并已清理 ${removed.join(' / ')}`
                : `，类型改为 ${incomingType}`;
          }
          issues.push({
            level: 'warning',
            code: 'PROXY_GROUP_MERGED',
            message: `策略组「${g.name}」已由模板「${entry.name}」与「${existing.tplName}」按序合并${typeNote}`,
          });
          existing.tplName = entry.name;
          continue;
        }
        groupIndexByName.set(g.name, combinedGroups.length);
        groupNameSet.add(g.name);
        combinedGroups.push({ tplName: entry.name, rawGroup: structuredClone(g) });
        continue;
      }
      combinedGroups.push({
        tplName: entry.name,
        rawGroup: structuredClone(g),
      });
    }
  }

  return { combinedGroups, groupNameSet };
}

const RULE_TRAILING_MODIFIERS = new Set(['no-resolve', 'src']);

type ParsedRuleEntry =
  | { kind: 'ok'; policy?: string }
  | { kind: 'non-string' }
  | { kind: 'malformed' };

function hasBalancedCompoundParens(expr: string): boolean {
  let depth = 0;
  let sawOpen = false;
  // 记录每层括号内是否出现过非空白内容，拦截 `()` / `(   )` / `((DOMAIN,a.com),())` 等空分组
  const hasContentStack: boolean[] = [];
  for (const ch of expr) {
    if (ch === '(') {
      if (hasContentStack.length > 0) {
        hasContentStack[hasContentStack.length - 1] = true;
      }
      depth += 1;
      sawOpen = true;
      hasContentStack.push(false);
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0 || !hasContentStack.pop()) return false;
    } else if (hasContentStack.length > 0 && ch.trim() !== '') {
      hasContentStack[hasContentStack.length - 1] = true;
    }
  }
  return sawOpen && depth === 0;
}

function parseRuleEntry(raw: unknown): ParsedRuleEntry {
  if (typeof raw !== 'string') return { kind: 'non-string' };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'malformed' };
  const parts = trimmed.split(',').map((p) => p.trim());
  while (
    parts.length > 0 &&
    RULE_TRAILING_MODIFIERS.has(parts[parts.length - 1]!.toLowerCase())
  ) {
    parts.pop();
  }
  if (parts.length < 2 || !parts[0]) return { kind: 'malformed' };
  const ruleType = parts[0].toUpperCase();
  if (ruleType === 'MATCH') {
    return parts[1] ? { kind: 'ok', policy: parts[1] } : { kind: 'malformed' };
  }
  if (!parts[1]) return { kind: 'malformed' };
  if (ruleType === 'SUB-RULE') {
    return parts.length >= 3 && parts[2] ? { kind: 'ok' } : { kind: 'malformed' };
  }
  if (ruleType === 'AND' || ruleType === 'OR' || ruleType === 'NOT') {
    const policy = parts[parts.length - 1];
    if (parts.length < 3 || !policy) return { kind: 'malformed' };
    const expr = parts.slice(1, -1).join(',');
    return hasBalancedCompoundParens(expr) ? { kind: 'ok', policy } : { kind: 'malformed' };
  }
  return parts.length >= 3 && parts[2]
    ? { kind: 'ok', policy: parts[2] }
    : { kind: 'malformed' };
}

function collectRuleReferencedTargets(rules: unknown[] | undefined): Set<string> {
  const targets = new Set<string>();
  if (!rules) return targets;
  for (const raw of rules) {
    const parsed = parseRuleEntry(raw);
    if (parsed.kind === 'ok' && parsed.policy) {
      targets.add(parsed.policy);
    }
  }
  return targets;
}

function mergeRulesSlot(
  rulesEntries: Array<{ name: string; doc: Record<string, unknown> }> | undefined,
  issues?: ValidationIssue[],
): unknown[] | undefined {
  if (!rulesEntries || rulesEntries.length === 0) return undefined;
  // 单模板保持原样，避免与对象槽位语义冲突而静默改写单份规则
  if (rulesEntries.length === 1) {
    return structuredClone(rulesEntries[0]!.doc.rules as unknown[]);
  }
  let mergedRules = structuredClone(rulesEntries[0]!.doc.rules as unknown[]);
  let totalRemoved = 0;
  for (let i = 1; i < rulesEntries.length; i += 1) {
    const entry = rulesEntries[i]!;
    const { merged, removedCount } = mergeArraysUnique(mergedRules, entry.doc.rules as unknown[]);
    mergedRules = merged;
    totalRemoved += removedCount;
  }
  if (totalRemoved > 0) {
    issues?.push({
      level: 'warning',
      code: 'TEMPLATE_ARRAY_MERGED',
      message: `槽位 rules 多模板合并已按顺序追加并去重 ${totalRemoved} 条重复规则`,
    });
  }
  return mergedRules;
}

/**
 * 生成订阅链接的「结构预览」YAML（仅用于界面预览，不替代真实下发校验）：
 * proxies 列出从 proxy-groups 汇总的 $FILTER:/$SOURCE: 宏，proxy-groups 保留宏不展开，rules 保持展开。
 */
export function composeProfileStructureYaml(
  templates: Partial<Record<TemplateSlot, TemplateSnippetInput[]>>,
): string {
  const scratchIssues: ValidationIssue[] = [];
  const parsedSlots = parseTemplateSlots(templates, scratchIssues);
  const document: Record<string, unknown> = {};

  const mergedBase = mergeObjectSlot('base', parsedSlots.base ?? [], scratchIssues);
  if (mergedBase) {
    for (const [k, v] of Object.entries(mergedBase)) {
      setOwnProp(document, k, v);
    }
  }

  for (const slot of ['dns', 'sniffer', 'tun', 'proxy-providers'] as const) {
    const merged = mergeObjectSlot(slot, parsedSlots[slot] ?? [], scratchIssues);
    if (merged) document[slot] = merged;
  }

  const macroTargets = collectProxyGroupMacroTargets(templates['proxy-groups'] ?? []);
  document.proxies = [
    ...macroTargets.filterTargets.map((t) => `${FILTER_PREFIX}${t}`),
    ...macroTargets.sourceTargets.map((t) => `${SOURCE_PREFIX}${t}`),
  ];

  const pgEntries = parsedSlots['proxy-groups'];
  if (pgEntries && pgEntries.length > 0) {
    const { combinedGroups } = mergeProxyGroups(pgEntries, scratchIssues);
    document['proxy-groups'] = combinedGroups.map((item) => structuredClone(item.rawGroup));
  }

  const mergedRuleProviders = mergeObjectSlot(
    'rule-providers',
    parsedSlots['rule-providers'] ?? [],
    scratchIssues,
  );
  if (mergedRuleProviders) document['rule-providers'] = mergedRuleProviders;

  const mergedRules = mergeRulesSlot(parsedSlots.rules);
  if (mergedRules) document.rules = mergedRules;

  return stringifyYaml(document);
}

/** 判定策略组是否通过 Mihomo 原生 provider / include-all 机制动态填充成员 */
export function hasNativeProviderGroup(group: Record<string, unknown>): boolean {
  return (
    (Array.isArray(group.use) && group.use.length > 0) ||
    group['include-all'] === true ||
    group['include-all-proxies'] === true ||
    group['include-all-providers'] === true
  );
}

/**
 * 合并多模板片段与处理后的 proxies，展开策略组 $FILTER: / $SOURCE: 占位符并执行校验。
 * 全槽位统一合并语义：对象递归深合并、数组按序追加去重（保留首次出现位置）、标量/异型后者覆盖前者；
 * proxy-groups 按 name 原地递归合并，跨 type 自动清理不适用字段；覆盖与合并均附 warning 提示。
 */
export function composeMihomoConfig(input: ComposeInput): ComposeResult {
  const issues: ValidationIssue[] = [...(input.initialIssues ?? [])];
  const parsedSlots = parseTemplateSlots(input.templates, issues);

  const keptItems = input.pipelineItems.filter((item) => item.status === 'kept');
  const keptNameSet = new Set(keptItems.map((item) => item.finalName));

  // 严格通过 target -> 唯一 ID 映射展开宏，避免某项名称恰好等于另一项 ID 时发生交叉污染
  const fallbackTargets =
    !input.filterTargetMap || !input.sourceTargetMap
      ? collectProxyGroupMacroTargets(input.templates['proxy-groups'] ?? [])
      : null;

  const resolvedFilterTargets = (() => {
    if (input.filterTargetMap) return input.filterTargetMap;
    const entriesMap = new Map<string, { id: string; name: string }>();
    for (const item of keptItems) {
      if (item.listId && !entriesMap.has(item.listId)) {
        entriesMap.set(item.listId, { id: item.listId, name: item.listName ?? '' });
      }
    }
    return resolveTargetsInNamespace(fallbackTargets!.filterTargets, [...entriesMap.values()])
      .targetMap;
  })();

  const resolvedSourceTargets = (() => {
    if (input.sourceTargetMap) return input.sourceTargetMap;
    const entriesMap = new Map<string, { id: string; name: string }>();
    for (const item of keptItems) {
      if (!item.listId && !entriesMap.has(item.sourceId)) {
        entriesMap.set(item.sourceId, { id: item.sourceId, name: item.sourceName });
      }
    }
    return resolveTargetsInNamespace(fallbackTargets!.sourceTargets, [...entriesMap.values()])
      .targetMap;
  })();

  const document: Record<string, unknown> = {};
  const mergedBase = mergeObjectSlot('base', parsedSlots.base ?? [], issues);
  if (mergedBase) {
    for (const key of Object.keys(mergedBase)) {
      if (RESERVED_DEDICATED_KEYS.has(key)) {
        issues.push({
          level: 'warning',
          code: 'BASE_RESERVED_KEY',
          message: `base 模板包含专用槽位保留键「${key}」，可能被对应槽位覆盖，建议迁移至专用模板槽位`,
        });
      }
    }
    for (const [k, v] of Object.entries(mergedBase)) {
      setOwnProp(document, k, v);
    }
  }

  for (const slot of ['dns', 'sniffer', 'tun', 'proxy-providers'] as const) {
    const merged = mergeObjectSlot(slot, parsedSlots[slot] ?? [], issues);
    if (merged) document[slot] = merged;
  }

  document.proxies = structuredClone(input.proxies);

  const mergedRules = mergeRulesSlot(parsedSlots.rules, issues);
  const pgEntries = parsedSlots['proxy-groups'];
  if (pgEntries && pgEntries.length > 0) {
    const { combinedGroups, groupNameSet } = mergeProxyGroups(pgEntries, issues);

    const pendingGroups: Array<{
      group: Record<string, unknown>;
      groupName: string;
      isEmpty: boolean;
      isMissingProxies: boolean;
    }> = [];

    for (let i = 0; i < combinedGroups.length; i += 1) {
      const { rawGroup } = combinedGroups[i]!;
      if (!isPlainObject(rawGroup)) {
        issues.push({
          level: 'error',
          code: 'INVALID_PROXY_GROUP',
          message: `proxy-groups[${i}] 不是有效对象`,
        });
        continue;
      }

      const group = structuredClone(rawGroup);
      const groupName = typeof group.name === 'string' ? group.name : `#${i}`;
      const hasNativeProvider = hasNativeProviderGroup(group);

      if (
        Object.prototype.hasOwnProperty.call(group, 'type') &&
        group.type !== undefined &&
        typeof group.type !== 'string'
      ) {
        issues.push({
          level: 'error',
          code: 'INVALID_PROXY_GROUP',
          message: `策略组「${groupName}」的 type 必须是字符串`,
        });
        continue;
      }

      if (
        Object.prototype.hasOwnProperty.call(group, 'proxies') &&
        group.proxies !== undefined &&
        !Array.isArray(group.proxies)
      ) {
        issues.push({
          level: 'error',
          code: 'INVALID_PROXY_GROUP',
          message: `策略组「${groupName}」的 proxies 必须是数组`,
        });
        continue;
      }

      if (Array.isArray(group.proxies)) {
        const expanded: string[] = [];
        const seen = new Set<string>();
        const pushUnique = (name: string) => {
          if (!seen.has(name)) {
            seen.add(name);
            expanded.push(name);
          }
        };

        for (const entry of group.proxies) {
          if (typeof entry !== 'string') {
            issues.push({
              level: 'error',
              code: 'INVALID_GROUP_MEMBER',
              message: `策略组「${groupName}」存在非字符串成员：${String(entry)}`,
            });
            continue;
          }

          if (entry === '$ALL' || entry.startsWith('$MATCH:')) {
            issues.push({
              level: 'error',
              code: 'UNSUPPORTED_GROUP_DIRECTIVE',
              message: `策略组「${groupName}」使用了已移除的占位符「${entry}」，请改用 $FILTER:<节点筛选> 或 $SOURCE:<订阅源>`,
            });
            continue;
          }

          if (entry.startsWith(FILTER_PREFIX)) {
            const target = entry.slice(FILTER_PREFIX.length).trim();
            if (!target) {
              issues.push({
                level: 'error',
                code: 'INVALID_FILTER_DIRECTIVE',
                message: `策略组「${groupName}」中的「$FILTER:」缺少目标名称或 ID`,
              });
              continue;
            }
            const targetId = Object.prototype.hasOwnProperty.call(resolvedFilterTargets, target)
              ? resolvedFilterTargets[target]
              : undefined;
            const matched = targetId
              ? keptItems.filter((item) => item.listId === targetId)
              : [];
            if (matched.length === 0) {
              issues.push({
                level: 'warning',
                code: 'EMPTY_FILTER_DIRECTIVE',
                message: `策略组「${groupName}」中的「${entry}」未匹配到任何保留节点`,
              });
            }
            for (const item of matched) pushUnique(item.finalName);
            continue;
          }

          if (entry.startsWith(SOURCE_PREFIX)) {
            const target = entry.slice(SOURCE_PREFIX.length).trim();
            if (!target) {
              issues.push({
                level: 'error',
                code: 'INVALID_SOURCE_DIRECTIVE',
                message: `策略组「${groupName}」中的「$SOURCE:」缺少目标名称或 ID`,
              });
              continue;
            }
            // 仅展开原始订阅源直通节点（排除筛选列表衍生副本，避免双重引入）
            const targetId = Object.prototype.hasOwnProperty.call(resolvedSourceTargets, target)
              ? resolvedSourceTargets[target]
              : undefined;
            const matched = targetId
              ? keptItems.filter((item) => !item.listId && item.sourceId === targetId)
              : [];
            if (matched.length === 0) {
              issues.push({
                level: 'warning',
                code: 'EMPTY_SOURCE_DIRECTIVE',
                message: `策略组「${groupName}」中的「${entry}」未匹配到任何保留节点`,
              });
            }
            for (const item of matched) pushUnique(item.finalName);
            continue;
          }

          if (
            !BUILTIN_PROXY_TARGETS.has(entry) &&
            !groupNameSet.has(entry) &&
            !keptNameSet.has(entry)
          ) {
            issues.push({
              level: 'warning',
              code: 'UNKNOWN_GROUP_MEMBER',
              message: `策略组「${groupName}」引用了不存在的节点/组「${entry}」，建议改用 $FILTER: 或 $SOURCE:`,
            });
          }
          pushUnique(entry);
        }

        group.proxies = expanded;
        pendingGroups.push({
          group,
          groupName,
          isEmpty: expanded.length === 0 && !hasNativeProvider,
          isMissingProxies: false,
        });
      } else {
        pendingGroups.push({
          group,
          groupName,
          isEmpty: !hasNativeProvider,
          isMissingProxies: !hasNativeProvider,
        });
      }
    }

    // 孤立空组自动省略；仍被其他非空组或 rules 引用的空组回退 DIRECT，防止 Mihomo 拒载
    const referencedTargets = collectRuleReferencedTargets(mergedRules);
    for (const item of pendingGroups) {
      if (item.isEmpty || !Array.isArray(item.group.proxies)) continue;
      for (const member of item.group.proxies) {
        if (typeof member === 'string' && member !== item.groupName) {
          referencedTargets.add(member);
        }
      }
    }

    const resolvedGroups: Record<string, unknown>[] = [];
    for (const item of pendingGroups) {
      if (!item.isEmpty) {
        resolvedGroups.push(item.group);
        continue;
      }
      if (referencedTargets.has(item.groupName)) {
        item.group.proxies = ['DIRECT'];
        resolvedGroups.push(item.group);
        issues.push({
          level: 'warning',
          code: 'EMPTY_PROXY_GROUP_FALLBACK',
          message: item.isMissingProxies
            ? `策略组「${item.groupName}」缺少 proxies 且仍被引用，已回退为 DIRECT`
            : `策略组「${item.groupName}」筛选后为空但仍被引用，已回退为 DIRECT`,
        });
      } else {
        issues.push({
          level: 'warning',
          code: 'EMPTY_PROXY_GROUP_OMITTED',
          message: item.isMissingProxies
            ? `策略组「${item.groupName}」缺少 proxies 且未被引用，已自动省略`
            : `策略组「${item.groupName}」筛选后为空且未被引用，已自动省略`,
        });
      }
    }

    document['proxy-groups'] = resolvedGroups;
  }

  const mergedRuleProviders = mergeObjectSlot(
    'rule-providers',
    parsedSlots['rule-providers'] ?? [],
    issues,
  );
  if (mergedRuleProviders) document['rule-providers'] = mergedRuleProviders;

  if (mergedRules) document.rules = mergedRules;

  const finalGroupNames = new Set<string>();
  const finalGroupDeps = new Map<string, string[]>();
  if (Array.isArray(document['proxy-groups'])) {
    for (const g of document['proxy-groups']) {
      if (isPlainObject(g) && typeof g.name === 'string' && g.name.trim()) {
        finalGroupNames.add(g.name);
      }
    }
    for (const g of document['proxy-groups']) {
      if (!isPlainObject(g) || typeof g.name !== 'string' || !g.name.trim()) continue;
      if (!Array.isArray(g.proxies)) continue;
      finalGroupDeps.set(
        g.name,
        g.proxies.filter((m): m is string => typeof m === 'string' && finalGroupNames.has(m)),
      );
    }
  }

  // 三色 DFS 检测策略组自引用与循环依赖（仅警告，避免误伤现有历史配置）
  const visitState = new Map<string, 1 | 2>();
  const pathStack: string[] = [];
  const reportedCycles = new Set<string>();
  const detectGroupCycles = (name: string) => {
    visitState.set(name, 1);
    pathStack.push(name);
    for (const next of finalGroupDeps.get(name) ?? []) {
      const state = visitState.get(next);
      if (state === 1) {
        const startIdx = pathStack.indexOf(next);
        const cycle = [...pathStack.slice(startIdx), next];
        const sig = cycle.join(' -> ');
        if (!reportedCycles.has(sig)) {
          reportedCycles.add(sig);
          issues.push({
            level: 'warning',
            code: 'PROXY_GROUP_CYCLE',
            message: `策略组存在循环引用：${sig}`,
          });
        }
      } else if (state === undefined) {
        detectGroupCycles(next);
      }
    }
    pathStack.pop();
    visitState.set(name, 2);
  };
  for (const name of finalGroupNames) {
    if (visitState.get(name) === undefined) {
      detectGroupCycles(name);
    }
  }

  const mode =
    Object.prototype.hasOwnProperty.call(document, 'mode') && typeof document.mode === 'string'
      ? document.mode.toLowerCase()
      : 'rule';
  if (!mergedRules || mergedRules.length === 0) {
    if (mode !== 'global' && mode !== 'direct') {
      issues.push({
        level: 'warning',
        code: 'NO_RULES_OUTPUT',
        message: '当前配置未包含任何分流规则（rules）',
      });
    }
  } else {
    for (let i = 0; i < mergedRules.length; i += 1) {
      const raw = mergedRules[i];
      const parsed = parseRuleEntry(raw);
      if (parsed.kind === 'non-string') {
        issues.push({
          level: 'error',
          code: 'INVALID_RULE_ENTRY',
          message: `rules[${i}] 不是字符串：${String(raw)}`,
        });
      } else if (parsed.kind === 'malformed') {
        issues.push({
          level: 'warning',
          code: 'INVALID_RULE_ENTRY',
          message: `rules[${i}] 格式异常（缺少逗号或目标策略）：${String(raw)}`,
        });
      } else if (
        parsed.policy &&
        !BUILTIN_PROXY_TARGETS.has(parsed.policy) &&
        !finalGroupNames.has(parsed.policy) &&
        !keptNameSet.has(parsed.policy)
      ) {
        issues.push({
          level: 'warning',
          code: 'UNKNOWN_RULE_TARGET',
          message: `rules[${i}] 引用了不存在的策略组/节点「${parsed.policy}」`,
        });
      }
    }
  }

  const hasProxyProviders =
    Object.prototype.hasOwnProperty.call(document, 'proxy-providers') &&
    isPlainObject(document['proxy-providers']) &&
    Object.keys(document['proxy-providers']).length > 0;
  if (keptItems.length === 0 && !hasProxyProviders) {
    issues.push({
      level: 'warning',
      code: 'NO_PROXIES_OUTPUT',
      message: '当前配置集输出 0 个节点，请在 proxy-groups 模板中引用 $FILTER: 或 $SOURCE:',
    });
  }

  const hasErrors = issues.some((i) => i.level === 'error');
  return {
    yaml: stringifyYaml(document),
    document,
    issues,
    hasErrors,
  };
}

export interface EvaluateProfileSnapshotInput {
  profile: Pick<Profile, 'templates'>;
  sources: SourceMeta[];
  ruleSets: RuleSet[];
  /** 按模板 ID 索引的模板片段映射（含名称与 YAML 内容） */
  templates: Record<string, TemplateSnippetInput>;
  /** 预加载的各订阅源解析节点表 */
  sourceProxiesById: Record<string, ProxyObject[]>;
  /** 可选的缺失模板 ID 列表，传入时会追加 MISSING_TEMPLATE 错误 */
  missingTemplateIds?: string[];
  /** 可选的陈旧订阅源覆盖列表；未传时自动从启用远程源的 lastError 推导 */
  staleSources?: SourceMeta[];
}

export interface ProfileSnapshotResult {
  derivedSourceIds: string[];
  derivedRuleSetIds: string[];
  pipeline: PipelineResult;
  composed: ComposeResult;
  staleSources: SourceMeta[];
  singleSourceUserInfo?: string;
}

/**
 * 纯函数评估订阅链接快照（前后端唯一权威编排入口）：
 * 统一完成宏引用推导、节点筛选流水线、歧义/缺失错误注入与 Mihomo 配置拼装。
 */
export function evaluateProfileSnapshot(
  input: EvaluateProfileSnapshotInput,
): ProfileSnapshotResult {
  const { profile, sources, ruleSets, templates, sourceProxiesById } = input;
  const templateMap: Partial<Record<TemplateSlot, TemplateSnippetInput[]>> = {};
  for (const slot of TEMPLATE_SLOTS) {
    const tids = profile.templates[slot] ?? [];
    const list: TemplateSnippetInput[] = [];
    for (const tid of tids) {
      const tpl = templates[tid];
      if (tpl) list.push(tpl);
    }
    if (list.length > 0) templateMap[slot] = list;
  }

  const targets = collectProxyGroupMacroTargets(templateMap['proxy-groups'] ?? []);
  const {
    sourceIds: derivedSourceIds,
    ruleSetIds: derivedRuleSetIds,
    filterTargetMap,
    sourceTargetMap,
    ambiguousFilterTargets,
    ambiguousSourceTargets,
  } = resolveProxyGroupMacroRefs(targets, ruleSets, sources);

  const rawSourceMetas = derivedSourceIds
    .map((id) => sources.find((s) => s.id === id))
    .filter((s): s is SourceMeta => Boolean(s));

  const referencedRuleSets = derivedRuleSetIds
    .map((id) => ruleSets.find((r) => r.id === id))
    .filter((r): r is RuleSet => Boolean(r));

  // 收集直接引用源与筛选列表间接引用的全部去重订阅源，用于 staleSources 与单源流量头推导
  const allUsedSourceMap = new Map<string, SourceMeta>();
  for (const s of rawSourceMetas) allUsedSourceMap.set(s.id, s);
  for (const rs of referencedRuleSets) {
    for (const sid of new Set(rs.sourceIds)) {
      const meta = sources.find((s) => s.id === sid);
      if (meta) allUsedSourceMap.set(meta.id, meta);
    }
  }
  const allUsedSources = [...allUsedSourceMap.values()];

  const staleSources =
    input.staleSources ??
    allUsedSources.filter((s) => s.enabled && s.type === 'remote' && Boolean(s.lastError));

  const rawSources = rawSourceMetas
    .filter((s) => s.enabled)
    .map((s) => ({
      id: s.id,
      name: s.name,
      proxies: sourceProxiesById[s.id] ?? [],
    }));

  const filterLists = referencedRuleSets.map((rs) => {
    const boundSources = [...new Set(rs.sourceIds)]
      .map((sid) => sources.find((s) => s.id === sid))
      .filter((meta): meta is SourceMeta => Boolean(meta && meta.enabled))
      .map((meta) => ({
        id: meta.id,
        name: meta.name,
        proxies: sourceProxiesById[meta.id] ?? [],
      }));
    return {
      id: rs.id,
      name: rs.name,
      config: rs.config,
      sources: boundSources,
    };
  });

  const pipeline = runProfilePipeline({ rawSources, filterLists });

  const initialIssues: ValidationIssue[] = [...pipeline.issues];
  for (const tid of input.missingTemplateIds ?? []) {
    initialIssues.push({
      level: 'error',
      code: 'MISSING_TEMPLATE',
      message: `引用的模板片段不存在：${tid}`,
    });
  }
  for (const target of ambiguousFilterTargets) {
    initialIssues.push({
      level: 'error',
      code: 'AMBIGUOUS_FILTER_DIRECTIVE',
      message: `「$FILTER:${target}」同时匹配了多个节点筛选列表，请改用唯一 ID`,
    });
  }
  for (const target of ambiguousSourceTargets) {
    initialIssues.push({
      level: 'error',
      code: 'AMBIGUOUS_SOURCE_DIRECTIVE',
      message: `「$SOURCE:${target}」同时匹配了多个订阅源，请改用唯一 ID`,
    });
  }

  const composed = composeMihomoConfig({
    proxies: pipeline.proxies,
    pipelineItems: pipeline.items,
    templates: templateMap,
    initialIssues,
    filterTargetMap,
    sourceTargetMap,
  });

  const activeSources = allUsedSources.filter((s) => s.enabled);
  const singleSourceUserInfo =
    activeSources.length === 1 ? activeSources[0]?.userInfo : undefined;

  return {
    derivedSourceIds,
    derivedRuleSetIds,
    pipeline,
    composed,
    staleSources,
    singleSourceUserInfo,
  };
}
