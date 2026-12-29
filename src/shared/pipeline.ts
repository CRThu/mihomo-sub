import {
  MAX_NODE_NAME_LENGTH,
  MAX_REGEX_LENGTH,
  MAX_REPLACEMENT_TO_LENGTH,
  buildNodeKey,
  type NodeRuleConfig,
  type ProxyObject,
  type ValidationIssue,
} from './schema.ts';

export interface PipelineSourceInput {
  id: string;
  name: string;
  proxies: ProxyObject[];
}

export interface PipelineFilterListInput {
  id: string;
  name: string;
  config: NodeRuleConfig;
  sources: PipelineSourceInput[];
}

export interface ProfilePipelineInput {
  rawSources: PipelineSourceInput[];
  filterLists: PipelineFilterListInput[];
}

export interface PipelineNodeItem {
  key: string;
  sourceId: string;
  sourceName: string;
  listId?: string;
  listName?: string;
  rawName: string;
  type: string;
  finalName: string;
  status: 'kept' | 'dropped';
  droppedReason?: string;
  steps: string[];
  renamedForCollision: boolean;
  sourceDuplicate: boolean;
  proxy?: ProxyObject;
}

export interface PipelineStats {
  total: number;
  kept: number;
  dropped: number;
  collisions: number;
  sourceDuplicates: number;
}

export interface PipelineResult {
  items: PipelineNodeItem[];
  proxies: ProxyObject[];
  issues: ValidationIssue[];
  stats: PipelineStats;
}

interface InternalCandidate {
  key: string;
  sourceId: string;
  sourceName: string;
  listId?: string;
  listName?: string;
  rawName: string;
  type: string;
  currentName: string;
  proxy: ProxyObject;
  status: 'kept' | 'dropped';
  droppedReason?: string;
  steps: string[];
  renamedForCollision: boolean;
  sourceDuplicate: boolean;
}

interface CompiledMatcher {
  raw: string;
  test: (value: string) => boolean;
}

/** 校验单个正则模式并返回错误信息，合法时返回 null（前后端共用校验） */
export function getRegexError(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) {
    return `正则长度超过上限（${MAX_REGEX_LENGTH} 字符）`;
  }
  try {
    new RegExp(pattern, 'iu');
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function compileMatcherList(
  patterns: string[],
  label: string,
  issues: ValidationIssue[],
): CompiledMatcher[] {
  const result: CompiledMatcher[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_REGEX_LENGTH) {
      issues.push({
        level: 'error',
        code: 'INVALID_REGEX',
        message: `${label}中的正则长度超过上限（${MAX_REGEX_LENGTH} 字符）`,
      });
      continue;
    }
    try {
      const regex = new RegExp(trimmed, 'iu');
      result.push({ raw: trimmed, test: (v) => regex.test(v) });
    } catch (err) {
      issues.push({
        level: 'error',
        code: 'INVALID_REGEX',
        message: `${label}中的正则「${trimmed}」无效：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return result;
}

const RENAME_VAR_REGEX = /\{(source|type)\}/g;
// 限制补零宽度在 1..10（10 置于交替前避免被 [1-9] 提前截断），防止恶意超大宽度耗尽内存
const INDEX_PLACEHOLDER_REGEX = /\{index(?::0?(10|[1-9]))?\}/g;

/** 单次扫描替换 {source}/{type}，杜绝替换值含另一占位符时的二次串扰与正则反向引用注入 */
function resolveRenameVars(
  template: string,
  sourceName: string,
  type: string,
  escapeDollar: boolean,
): string {
  return template.replace(RENAME_VAR_REGEX, (_, token: string) => {
    const value = token === 'source' ? sourceName : type;
    return escapeDollar ? value.replaceAll('$', '$$$$') : value;
  });
}

function cloneProxy(proxy: ProxyObject): ProxyObject {
  // 深拷贝避免缓存中的原始节点对象被改名原地污染
  return structuredClone(proxy);
}

function appendSourceCandidates(
  source: PipelineSourceInput,
  listMeta: { id: string; name: string } | undefined,
  issues: ValidationIssue[],
): { candidates: InternalCandidate[]; duplicateCount: number } {
  const candidates: InternalCandidate[] = [];
  const occurrences = new Map<string, number>();
  let duplicateCount = 0;

  for (const rawProxy of source.proxies) {
    const count = (occurrences.get(rawProxy.name) ?? 0) + 1;
    occurrences.set(rawProxy.name, count);
    const isDup = count > 1;
    if (isDup) {
      duplicateCount += 1;
      issues.push({
        level: 'warning',
        code: 'SOURCE_DUPLICATE_NAME',
        message: `来源「${source.name}」内部存在重名节点「${rawProxy.name}」（第 ${count} 个）`,
      });
    }

    // 筛选列表使用 listId@sourceId 命名空间，与原始源节点标识物理隔离
    const keyPrefix = listMeta ? `${listMeta.id}@${source.id}` : source.id;
    const key = buildNodeKey(keyPrefix, rawProxy.name, count);

    candidates.push({
      key,
      sourceId: source.id,
      sourceName: source.name,
      listId: listMeta?.id,
      listName: listMeta?.name,
      rawName: rawProxy.name,
      type: rawProxy.type,
      currentName: rawProxy.name,
      proxy: cloneProxy(rawProxy),
      status: 'kept',
      steps: [],
      renamedForCollision: false,
      sourceDuplicate: isDup,
    });
  }

  return { candidates, duplicateCount };
}

function applyFilterConfig(
  candidates: InternalCandidate[],
  label: string,
  config: NodeRuleConfig,
  issues: ValidationIssue[],
): void {
  const includeMatchers = compileMatcherList(config.include, `${label}包含条件`, issues);
  const excludeMatchers = compileMatcherList(config.exclude, `${label}排除条件`, issues);

  const compiledReplacements: Array<{
    apply: (name: string, sourceName: string, type: string) => string;
  }> = [];
  for (const rule of config.replacements) {
    if (!rule.enabled || !rule.from) continue;
    if (rule.from.length > MAX_REGEX_LENGTH) {
      issues.push({
        level: 'error',
        code: 'INVALID_REGEX',
        message: `${label}中的替换正则长度超过上限（${MAX_REGEX_LENGTH} 字符）`,
      });
      continue;
    }
    if (rule.to.length > MAX_REPLACEMENT_TO_LENGTH) {
      issues.push({
        level: 'error',
        code: 'INVALID_REGEX',
        message: `${label}中的替换文本长度超过上限（${MAX_REPLACEMENT_TO_LENGTH} 字符）`,
      });
      continue;
    }
    try {
      const regex = new RegExp(rule.from, 'giu');
      compiledReplacements.push({
        apply: (name, sourceName, type) =>
          name.replace(regex, resolveRenameVars(rule.to, sourceName, type, true)),
      });
    } catch (err) {
      issues.push({
        level: 'error',
        code: 'INVALID_REGEX',
        message: `${label}中的替换正则「${rule.from}」无效：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const item of candidates) {
    if (includeMatchers.length > 0 && !includeMatchers.some((m) => m.test(item.currentName))) {
      item.status = 'dropped';
      item.droppedReason = `${label}：未命中包含条件`;
      continue;
    }
    const matchedExclude = excludeMatchers.find((m) => m.test(item.currentName));
    if (matchedExclude) {
      item.status = 'dropped';
      item.droppedReason = `${label}：命中排除条件「${matchedExclude.raw}」`;
      continue;
    }

    const beforeStage = item.currentName;
    for (const rep of compiledReplacements) {
      const nextName = rep.apply(item.currentName, item.sourceName, item.type);
      // 阻断 $&$& 等自放大替换链导致单节点名指数膨胀与内存溢出
      if (nextName.length > MAX_NODE_NAME_LENGTH) {
        issues.push({
          level: 'warning',
          code: 'NODE_NAME_EXPANSION_STOPPED',
          message: `${label}中节点「${item.rawName}」替换后名称超过 ${MAX_NODE_NAME_LENGTH} 字符，已跳过后续替换`,
        });
        break;
      }
      item.currentName = nextName;
    }
    // 先完成主体替换并兜底空名，再拼统一前后缀，保证 ^.+$ 全量改名不会冲掉前缀/后缀
    item.currentName = item.currentName.trim() || item.rawName;
    const prefixText = config.prefix
      ? resolveRenameVars(config.prefix, item.sourceName, item.type, false)
      : '';
    const suffixText = config.suffix
      ? resolveRenameVars(config.suffix, item.sourceName, item.type, false)
      : '';
    if (prefixText || suffixText) {
      const affixed = prefixText + item.currentName + suffixText;
      if (affixed.length > MAX_NODE_NAME_LENGTH) {
        issues.push({
          level: 'warning',
          code: 'NODE_NAME_EXPANSION_STOPPED',
          message: `${label}中节点「${item.rawName}」拼接前后缀后超过 ${MAX_NODE_NAME_LENGTH} 字符，已跳过前后缀`,
        });
      } else {
        item.currentName = affixed;
      }
    }
    if (item.currentName !== beforeStage) {
      item.steps.push(`${label}改名`);
    }
  }

  // 在筛选列表内部解析 {index} 与 {index:02}..{index:10}，保证预览与下发命名严格一致
  let keptIndex = 0;
  for (const item of candidates) {
    if (item.status !== 'kept') continue;
    keptIndex += 1;
    if (item.currentName.includes('{index')) {
      item.currentName = item.currentName.replace(INDEX_PLACEHOLDER_REGEX, (_, widthStr?: string) => {
        const raw = String(keptIndex);
        return widthStr ? raw.padStart(Number(widthStr), '0') : raw;
      });
    }
  }
}

/**
 * 订阅节点流水线（单一权威内核，前后端共用）：
 * - 每个筛选列表（RuleSet）仅处理自己绑定的订阅源，产出命名节点列表
 * - 原始订阅源直接透传，不施加任何筛选/改名
 * - 合并所有由 proxy-groups 引用的列表后统一应用重名冲突策略
 */
export function runProfilePipeline(input: ProfilePipelineInput): PipelineResult {
  const issues: ValidationIssue[] = [];
  const allCandidates: InternalCandidate[] = [];
  let sourceDuplicates = 0;

  for (const fl of input.filterLists) {
    const listCandidates: InternalCandidate[] = [];
    // 按 source.id 去重，防止同一筛选列表误绑重复订阅源导致节点被翻倍计入
    const seenListSourceIds = new Set<string>();
    for (const source of fl.sources) {
      if (seenListSourceIds.has(source.id)) continue;
      seenListSourceIds.add(source.id);
      const { candidates, duplicateCount } = appendSourceCandidates(
        source,
        { id: fl.id, name: fl.name },
        issues,
      );
      sourceDuplicates += duplicateCount;
      listCandidates.push(...candidates);
    }
    applyFilterConfig(listCandidates, `节点筛选「${fl.name}」`, fl.config, issues);
    allCandidates.push(...listCandidates);
  }

  const seenRawSourceIds = new Set<string>();
  for (const source of input.rawSources) {
    if (seenRawSourceIds.has(source.id)) continue;
    seenRawSourceIds.add(source.id);
    const { candidates, duplicateCount } = appendSourceCandidates(
      source,
      undefined,
      issues,
    );
    sourceDuplicates += duplicateCount;
    allCandidates.push(...candidates);
  }

  const keptItems = allCandidates.filter((c) => c.status === 'kept');
  const droppedItems = allCandidates.filter((c) => c.status === 'dropped');

  const finalNameCounts = new Map<string, number>();
  for (const item of keptItems) {
    finalNameCounts.set(item.currentName, (finalNameCounts.get(item.currentName) ?? 0) + 1);
  }
  const collidingNames = [...finalNameCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name);

  let collisions = 0;
  if (collidingNames.length > 0) {
    // 预填充全部原始节点名，避免重名补 #2/#3 时抢占原本唯一的字面量名称（如 "HK #2"）
    const usedNames = new Set<string>(keptItems.map((item) => item.currentName));
    const seenNames = new Set<string>();
    for (const item of keptItems) {
      if (!seenNames.has(item.currentName)) {
        seenNames.add(item.currentName);
        continue;
      }
      collisions += 1;
      let suffixNum = 2;
      let candidateName = `${item.currentName} #${suffixNum}`;
      while (usedNames.has(candidateName)) {
        suffixNum += 1;
        candidateName = `${item.currentName} #${suffixNum}`;
      }
      const originalConflictName = item.currentName;
      item.currentName = candidateName;
      item.renamedForCollision = true;
      item.steps.push('重名自动补序号');
      usedNames.add(candidateName);
      seenNames.add(candidateName);
      issues.push({
        level: 'warning',
        code: 'NAME_COLLISION_RESOLVED',
        message: `节点名「${originalConflictName}」重复，已自动重命名为「${candidateName}」`,
      });
    }
  }

  const finalProxies: ProxyObject[] = [];
  for (const item of keptItems) {
    item.proxy.name = item.currentName;
    finalProxies.push(item.proxy);
  }

  const toPublicItem = (c: InternalCandidate): PipelineNodeItem => ({
    key: c.key,
    sourceId: c.sourceId,
    sourceName: c.sourceName,
    listId: c.listId,
    listName: c.listName,
    rawName: c.rawName,
    type: c.type,
    finalName: c.currentName,
    status: c.status,
    droppedReason: c.droppedReason,
    steps: c.steps,
    renamedForCollision: c.renamedForCollision,
    sourceDuplicate: c.sourceDuplicate,
    proxy: c.status === 'kept' ? c.proxy : undefined,
  });

  return {
    items: [...keptItems.map(toPublicItem), ...droppedItems.map(toPublicItem)],
    proxies: finalProxies,
    issues,
    stats: {
      total: allCandidates.length,
      kept: keptItems.length,
      dropped: droppedItems.length,
      collisions,
      sourceDuplicates,
    },
  };
}

/** 预览单个节点筛选列表的产出（复用同一内核，确保所见即所得） */
export function runFilterListPreview(input: PipelineFilterListInput): PipelineResult {
  return runProfilePipeline({
    rawSources: [],
    filterLists: [input],
  });
}
