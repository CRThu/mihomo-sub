import { useMemo, useRef, useState } from 'react';
import { FILTER_PREFIX, SOURCE_PREFIX, hasNativeProviderGroup } from '../../shared/compose.ts';
import {
  BUILTIN_PROXY_TARGET_LIST,
  HEALTH_CHECK_GROUP_TYPES,
  STANDARD_GROUP_TYPES,
} from '../../shared/schema.ts';
import { YamlEditorBox } from './YamlEditorBox.tsx';
import {
  LOAD_BALANCE_STRATEGIES,
  parseProxyGroupsYaml,
  serializeProxyGroupsYaml,
  switchProxyGroupType,
  type ProxyGroupRecord,
} from '../proxyGroups.ts';
import type { RuleSetView, SourceView } from '../types.ts';

interface ProxyGroupsEditorProps {
  content: string;
  onChange: (nextContent: string) => void;
  sources: SourceView[];
  ruleSets: RuleSetView[];
}

const STRATEGY_PANEL_TITLES: Record<string, string> = {
  'url-test': '自动测速参数',
  fallback: '故障转移探测参数',
  'load-balance': '负载均衡与探测参数',
};

function moveItem<T>(list: T[], idx: number, dir: -1 | 1): T[] {
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= list.length) return list;
  const copy = [...list];
  const [picked] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, picked!);
  return copy;
}

function reorderItem<T>(list: T[], fromIdx: number, toIdx: number): T[] {
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= list.length ||
    toIdx >= list.length
  ) {
    return list;
  }
  const copy = [...list];
  const [picked] = copy.splice(fromIdx, 1);
  copy.splice(toIdx, 0, picked!);
  return copy;
}

function isMacroTokenMatching(
  member: string,
  prefix: string,
  item: { id: string; name: string },
): boolean {
  return member === `${prefix}${item.name}` || member === `${prefix}${item.id}`;
}

function setOptionalString(prev: ProxyGroupRecord, key: string, raw: string): ProxyGroupRecord {
  const next = { ...prev };
  if (raw.trim()) next[key] = raw;
  else delete next[key];
  return next;
}

function setOptionalInt(
  prev: ProxyGroupRecord,
  key: string,
  raw: string,
  min: number,
): ProxyGroupRecord {
  const next = { ...prev };
  const trimmed = raw.trim();
  if (!trimmed) {
    delete next[key];
    return next;
  }
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= min) {
    next[key] = Math.round(num);
  }
  return next;
}

function setOptionalExpectedStatus(prev: ProxyGroupRecord, raw: string): ProxyGroupRecord {
  const next = { ...prev };
  const trimmed = raw.trim();
  if (!trimmed) {
    delete next['expected-status'];
  } else if (/^\d+$/.test(trimmed)) {
    next['expected-status'] = Number(trimmed);
  } else {
    next['expected-status'] = trimmed;
  }
  return next;
}

function setOptionalBoolean(prev: ProxyGroupRecord, key: string, raw: string): ProxyGroupRecord {
  const next = { ...prev };
  if (raw === 'true') next[key] = true;
  else if (raw === 'false') next[key] = false;
  else delete next[key];
  return next;
}

export function ProxyGroupsEditor({
  content,
  onChange,
  sources,
  ruleSets,
}: ProxyGroupsEditorProps) {
  const parsedInitial = useMemo(() => parseProxyGroupsYaml(content), [content]);
  const [mode, setMode] = useState<'visual' | 'yaml'>(() => (parsedInitial.ok ? 'visual' : 'yaml'));
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [dragState, setDragState] = useState<{
    groupKey: string;
    fromIdx: number;
    overIdx: number;
  } | null>(null);

  // 为每张策略组卡片分配稳定 key，避免修改组名或上下移动时丢失输入焦点
  const nextKeyRef = useRef(0);
  const groupKeysRef = useRef<string[]>([]);
  const allocKey = () => {
    nextKeyRef.current += 1;
    return `pg-${nextKeyRef.current}`;
  };

  // 同命名空间内出现重名时自动改用 id，消除同层同名歧义
  const filterNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rs of ruleSets) counts.set(rs.name, (counts.get(rs.name) ?? 0) + 1);
    return counts;
  }, [ruleSets]);

  const sourceNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sources) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
    return counts;
  }, [sources]);

  const tokenForFilter = (item: { id: string; name: string }) =>
    (filterNameCounts.get(item.name) ?? 0) > 1
      ? `${FILTER_PREFIX}${item.id}`
      : `${FILTER_PREFIX}${item.name}`;

  const tokenForSource = (item: { id: string; name: string }) =>
    (sourceNameCounts.get(item.name) ?? 0) > 1
      ? `${SOURCE_PREFIX}${item.id}`
      : `${SOURCE_PREFIX}${item.name}`;

  const knownFilterTokens = useMemo(() => {
    const set = new Set<string>();
    for (const rs of ruleSets) {
      set.add(rs.id);
      set.add(rs.name);
    }
    return set;
  }, [ruleSets]);

  const knownSourceTokens = useMemo(() => {
    const set = new Set<string>();
    for (const s of sources) {
      set.add(s.id);
      set.add(s.name);
    }
    return set;
  }, [sources]);

  const effectiveMode: 'visual' | 'yaml' = parsedInitial.ok ? mode : 'yaml';

  const commit = (nextGroups: ProxyGroupRecord[], extraRoot: Record<string, unknown>) => {
    onChange(serializeProxyGroupsYaml(nextGroups, extraRoot));
  };

  const handleSwitchMode = (nextMode: 'visual' | 'yaml') => {
    if (nextMode === 'visual' && !parsedInitial.ok) return;
    setMode(nextMode);
  };

  if (parsedInitial.ok) {
    while (groupKeysRef.current.length < parsedInitial.groups.length) {
      groupKeysRef.current.push(allocKey());
    }
    if (groupKeysRef.current.length > parsedInitial.groups.length) {
      groupKeysRef.current.length = parsedInitial.groups.length;
    }
  }

  const updateGroupAt = (
    idx: number,
    updater: (prev: ProxyGroupRecord) => ProxyGroupRecord,
  ) => {
    if (!parsedInitial.ok) return;
    const next = parsedInitial.groups.map((g, i) => (i === idx ? updater(g) : g));
    commit(next, parsedInitial.extraRoot);
  };

  const toggleMemberAt = (idx: number, token: string, matchFn?: (m: string) => boolean) => {
    updateGroupAt(idx, (prev) => {
      const current = Array.isArray(prev.proxies) ? [...prev.proxies] : [];
      const matcher = matchFn ?? ((m: string) => m === token);
      const exists = current.some(matcher);
      const nextProxies = exists ? current.filter((m) => !matcher(m)) : [...current, token];
      return { ...prev, proxies: nextProxies };
    });
  };

  const addCustomMember = (rowKey: string, idx: number) => {
    const token = (customInputs[rowKey] ?? '').trim();
    if (!token) return;
    updateGroupAt(idx, (prev) => {
      const current = Array.isArray(prev.proxies) ? [...prev.proxies] : [];
      if (current.includes(token)) return prev;
      return { ...prev, proxies: [...current, token] };
    });
    setCustomInputs((prev) => ({ ...prev, [rowKey]: '' }));
  };

  const addGroup = () => {
    if (!parsedInitial.ok) return;
    groupKeysRef.current.push(allocKey());
    commit(
      [...parsedInitial.groups, { name: '', type: 'select', proxies: [] }],
      parsedInitial.extraRoot,
    );
  };

  const removeGroupAt = (idx: number) => {
    if (!parsedInitial.ok) return;
    groupKeysRef.current.splice(idx, 1);
    commit(
      parsedInitial.groups.filter((_, i) => i !== idx),
      parsedInitial.extraRoot,
    );
  };

  const moveGroupAt = (idx: number, dir: -1 | 1) => {
    if (!parsedInitial.ok) return;
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= parsedInitial.groups.length) return;
    groupKeysRef.current = moveItem(groupKeysRef.current, idx, dir);
    commit(moveItem(parsedInitial.groups, idx, dir), parsedInitial.extraRoot);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-600">
          {effectiveMode === 'visual' ? '策略组配置' : 'YAML 内容（含顶层键）'}
        </span>
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
          <button
            type="button"
            disabled={!parsedInitial.ok}
            title={!parsedInitial.ok ? `当前 YAML 无法切换可视化：${parsedInitial.error}` : undefined}
            onClick={() => handleSwitchMode('visual')}
            className={`rounded-md px-2.5 py-0.5 transition-colors ${
              effectiveMode === 'visual'
                ? 'bg-white font-medium text-slate-900 shadow-xs cursor-pointer'
                : parsedInitial.ok
                  ? 'text-slate-600 hover:text-slate-900 cursor-pointer'
                  : 'text-slate-300 cursor-not-allowed'
            }`}
          >
            可视化
          </button>
          <button
            type="button"
            onClick={() => handleSwitchMode('yaml')}
            className={`rounded-md px-2.5 py-0.5 cursor-pointer transition-colors ${
              effectiveMode === 'yaml'
                ? 'bg-white font-medium text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            YAML
          </button>
        </div>
      </div>

      {!parsedInitial.ok && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          当前 YAML 暂无法切换可视化：{parsedInitial.error}
        </p>
      )}

      {effectiveMode === 'yaml' || !parsedInitial.ok ? (
        <div className="space-y-2">
          <p className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-xs text-blue-800">
            动态引用：<code>$FILTER:名称或ID</code>（节点筛选列表）、<code>$SOURCE:名称或ID</code>（原始订阅源），订阅链接会自动汇总对应节点；也可填写其他策略组名或 <code>DIRECT</code> / <code>REJECT</code> 等内置目标。
          </p>
          <YamlEditorBox
            value={content}
            onChange={onChange}
            heightClass="h-[460px]"
            ariaLabel="策略组 YAML 内容编辑器"
          />
        </div>
      ) : (
        <div className="space-y-3">
          {parsedInitial.groups.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
              暂无策略组，点击下方「添加策略组」。
            </p>
          ) : (
            parsedInitial.groups.map((group, idx) => {
              const rowKey = groupKeysRef.current[idx] ?? `fallback-${idx}`;
              const groupName = group.name ?? '';
              const groupType = group.type ?? 'select';
              const showHealthCheck = HEALTH_CHECK_GROUP_TYPES.has(groupType);
              const members = Array.isArray(group.proxies) ? group.proxies : [];
              const typeOptions = (STANDARD_GROUP_TYPES as readonly string[]).includes(groupType)
                ? [...STANDARD_GROUP_TYPES]
                : [...STANDARD_GROUP_TYPES, groupType];
              const otherGroupNames = parsedInitial.groups
                .map((g, i) => (i !== idx ? (g.name ?? '').trim() : ''))
                .filter((n, i, arr) => Boolean(n) && arr.indexOf(n) === i);
              const hasExtraFields = hasNativeProviderGroup(group);

              return (
                <section
                  key={rowKey}
                  aria-label={`策略组 ${idx + 1}`}
                  className="overflow-hidden rounded-lg border border-slate-200 bg-white"
                >
                  {/* 顶部标题条：序号与组名预览 + 横排排序/删除按钮，杜绝右侧窄列折行 */}
                  <div className="flex items-center justify-between gap-3 border-b border-slate-200/80 bg-slate-50 px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="font-mono text-xs tabular-nums text-slate-400">
                        #{idx + 1}
                      </span>
                      <span className="truncate text-sm font-semibold text-slate-800">
                        {groupName.trim() || '未命名策略组'}
                      </span>
                      <span className="shrink-0 rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600">
                        {groupType}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveGroupAt(idx, -1)}
                        className="btn-secondary min-w-[32px] whitespace-nowrap px-2.5 py-1.5 text-xs sm:min-w-0 sm:px-2 sm:py-0.5"
                        aria-label="上移策略组"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={idx === parsedInitial.groups.length - 1}
                        onClick={() => moveGroupAt(idx, 1)}
                        className="btn-secondary min-w-[32px] whitespace-nowrap px-2.5 py-1.5 text-xs sm:min-w-0 sm:px-2 sm:py-0.5"
                        aria-label="下移策略组"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => removeGroupAt(idx)}
                        className="btn-danger whitespace-nowrap px-2.5 py-1.5 text-xs sm:py-0.5"
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  {/* 卡片主体 */}
                  <div className="space-y-3.5 p-3.5">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
                      <label className="block space-y-1">
                        <span className="text-xs font-medium text-slate-600">策略组名称</span>
                        <input
                          type="text"
                          placeholder="如：节点选择 / 香港自动"
                          className="input text-xs font-medium"
                          value={groupName}
                          onChange={(e) =>
                            updateGroupAt(idx, (prev) => ({ ...prev, name: e.target.value }))
                          }
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="text-xs font-medium text-slate-600">策略组策略</span>
                        <select
                          className="input font-mono text-xs"
                          value={groupType}
                          onChange={(e) =>
                            updateGroupAt(idx, (prev) => switchProxyGroupType(prev, e.target.value))
                          }
                        >
                          {typeOptions.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {/* 仅非 select 策略展示对应的官方 Mihomo 探测与策略子项 */}
                    {showHealthCheck && (
                      <div className="space-y-2.5 rounded-lg border border-slate-200/80 bg-slate-50/70 p-3">
                        <span className="block text-xs font-medium text-slate-500">
                          {STRATEGY_PANEL_TITLES[groupType] ?? '策略探测参数'}
                        </span>
                        <div className="grid gap-2.5 sm:grid-cols-12">
                          {groupType === 'load-balance' && (
                            <label className="block space-y-1 sm:col-span-4">
                              <span className="text-xs text-slate-600">负载均衡策略</span>
                              <select
                                className="input py-1 font-mono text-xs"
                                value={typeof group.strategy === 'string' ? group.strategy : ''}
                                onChange={(e) =>
                                  updateGroupAt(idx, (prev) =>
                                    setOptionalString(prev, 'strategy', e.target.value),
                                  )
                                }
                              >
                                <option value="">默认（consistent-hashing）</option>
                                {LOAD_BALANCE_STRATEGIES.map((s) => (
                                  <option key={s.value} value={s.value}>
                                    {s.label}
                                  </option>
                                ))}
                                {typeof group.strategy === 'string' &&
                                  group.strategy &&
                                  !LOAD_BALANCE_STRATEGIES.some((s) => s.value === group.strategy) && (
                                    <option value={group.strategy}>{group.strategy}</option>
                                  )}
                              </select>
                            </label>
                          )}

                          <label
                            className={`block space-y-1 ${
                              groupType === 'load-balance'
                                ? 'sm:col-span-5'
                                : groupType === 'url-test'
                                  ? 'sm:col-span-6'
                                  : 'sm:col-span-9'
                            }`}
                          >
                            <span className="text-xs text-slate-600">测速 URL</span>
                            <input
                              type="text"
                              placeholder="https://www.gstatic.com/generate_204"
                              className="input py-1 font-mono text-xs"
                              value={typeof group.url === 'string' ? group.url : ''}
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalString(prev, 'url', e.target.value),
                                )
                              }
                            />
                          </label>

                          <label className="block space-y-1 sm:col-span-3">
                            <span className="text-xs text-slate-600">间隔（秒）</span>
                            <input
                              type="number"
                              min={0}
                              placeholder="300"
                              className="input py-1 font-mono text-xs tabular-nums"
                              value={typeof group.interval === 'number' ? group.interval : ''}
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalInt(prev, 'interval', e.target.value, 0),
                                )
                              }
                            />
                          </label>

                          {groupType === 'url-test' && (
                            <label className="block space-y-1 sm:col-span-3">
                              <span className="text-xs text-slate-600">容差（ms）</span>
                              <input
                                type="number"
                                min={0}
                                placeholder="0（如 50）"
                                className="input py-1 font-mono text-xs tabular-nums"
                                value={typeof group.tolerance === 'number' ? group.tolerance : ''}
                                onChange={(e) =>
                                  updateGroupAt(idx, (prev) =>
                                    setOptionalInt(prev, 'tolerance', e.target.value, 0),
                                  )
                                }
                              />
                            </label>
                          )}
                        </div>

                        <div className="grid gap-2.5 sm:grid-cols-4">
                          <label className="block space-y-1">
                            <span className="text-xs text-slate-600">超时（ms）</span>
                            <input
                              type="number"
                              min={1}
                              placeholder="5000"
                              className="input py-1 font-mono text-xs tabular-nums"
                              value={typeof group.timeout === 'number' ? group.timeout : ''}
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalInt(prev, 'timeout', e.target.value, 1),
                                )
                              }
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-xs text-slate-600">最大失败次数</span>
                            <input
                              type="number"
                              min={1}
                              placeholder="5"
                              className="input py-1 font-mono text-xs tabular-nums"
                              value={
                                typeof group['max-failed-times'] === 'number'
                                  ? group['max-failed-times']
                                  : ''
                              }
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalInt(prev, 'max-failed-times', e.target.value, 1),
                                )
                              }
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-xs text-slate-600">期望状态码</span>
                            <input
                              type="text"
                              placeholder="如 204 或 200/204"
                              className="input py-1 font-mono text-xs"
                              value={
                                typeof group['expected-status'] === 'string' ||
                                typeof group['expected-status'] === 'number'
                                  ? String(group['expected-status'])
                                  : ''
                              }
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalExpectedStatus(prev, e.target.value),
                                )
                              }
                            />
                          </label>
                          <label className="block space-y-1">
                            <span className="text-xs text-slate-600">懒加载（lazy）</span>
                            <select
                              className="input py-1 text-xs"
                              value={typeof group.lazy === 'boolean' ? String(group.lazy) : ''}
                              onChange={(e) =>
                                updateGroupAt(idx, (prev) =>
                                  setOptionalBoolean(prev, 'lazy', e.target.value),
                                )
                              }
                            >
                              <option value="">默认（true）</option>
                              <option value="true">开启（true）</option>
                              <option value="false">关闭（false）</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    )}

                    {hasExtraFields && (
                      <p className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-500">
                        已配置原生 provider / include-all，未展示字段（如 icon / hidden / disable-udp）将在 YAML 视图原样保留。
                      </p>
                    )}

                    {/* 当前已选成员（自然内边距防裁剪，原生拖拽排序 + 移除） */}
                    <div className="space-y-2">
                      <span className="text-xs font-medium text-slate-600">
                        {members.length > 1
                          ? `当前成员（${members.length}，可拖动排序）`
                          : `当前成员（${members.length}）`}
                      </span>
                      {members.length === 0 ? (
                        <p className="text-xs text-slate-400">
                          {hasExtraFields ? '未显式指定 proxies 成员。' : '尚未选择成员，可从下方点击添加。'}
                        </p>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {members.map((m, mIdx) => {
                            const isLegacyDirective = m === '$ALL' || m.startsWith('$MATCH:');
                            const isFilter = m.startsWith(FILTER_PREFIX);
                            const isSource = m.startsWith(SOURCE_PREFIX);
                            const isMissingFilter =
                              isFilter && !knownFilterTokens.has(m.slice(FILTER_PREFIX.length).trim());
                            const isMissingSource =
                              isSource && !knownSourceTokens.has(m.slice(SOURCE_PREFIX.length).trim());
                            const isDraggingThis =
                              dragState?.groupKey === rowKey && dragState.fromIdx === mIdx;
                            const isDropTarget =
                              dragState?.groupKey === rowKey &&
                              dragState.overIdx === mIdx &&
                              dragState.fromIdx !== mIdx;

                            const chipTone = isLegacyDirective
                              ? 'border-red-300 bg-red-50 text-red-700'
                              : isMissingFilter || isMissingSource
                                ? 'border-amber-300 bg-amber-50 text-amber-800'
                                : isFilter
                                  ? 'border-blue-200 bg-blue-50 text-blue-800'
                                  : isSource
                                    ? 'border-slate-300 bg-slate-100 text-slate-800'
                                    : 'border-slate-200 bg-white text-slate-700';

                            return (
                              <span
                                key={`${m}-${mIdx}`}
                                draggable={members.length > 1}
                                onDragStart={(e) => {
                                  if (members.length <= 1) return;
                                  e.dataTransfer.effectAllowed = 'move';
                                  e.dataTransfer.setData('text/plain', String(mIdx));
                                  setDragState({ groupKey: rowKey, fromIdx: mIdx, overIdx: mIdx });
                                }}
                                onDragOver={(e) => {
                                  if (dragState?.groupKey !== rowKey) return;
                                  e.preventDefault();
                                  e.dataTransfer.dropEffect = 'move';
                                  if (dragState.overIdx !== mIdx) {
                                    setDragState({ ...dragState, overIdx: mIdx });
                                  }
                                }}
                                onDrop={(e) => {
                                  if (dragState?.groupKey !== rowKey) return;
                                  e.preventDefault();
                                  const fromIdx = dragState.fromIdx;
                                  setDragState(null);
                                  if (fromIdx === mIdx) return;
                                  updateGroupAt(idx, (prev) => ({
                                    ...prev,
                                    proxies: reorderItem(
                                      Array.isArray(prev.proxies) ? prev.proxies : [],
                                      fromIdx,
                                      mIdx,
                                    ),
                                  }));
                                }}
                                onDragEnd={() => setDragState(null)}
                                title={
                                  isLegacyDirective
                                    ? '已移除该占位符，请改用 $FILTER: 或 $SOURCE:'
                                    : isMissingFilter
                                      ? '未找到匹配的节点筛选列表'
                                      : isMissingSource
                                        ? '未找到匹配的订阅源'
                                        : members.length > 1
                                          ? '按住拖动调整顺序'
                                          : undefined
                                }
                                className={`inline-flex max-w-full select-none items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs leading-snug transition-colors ${chipTone} ${
                                  members.length > 1 ? 'cursor-grab active:cursor-grabbing' : ''
                                } ${isDraggingThis ? 'opacity-40' : ''} ${
                                  isDropTarget ? 'border-blue-400 ring-2 ring-blue-300' : ''
                                }`}
                              >
                                <span className="break-all font-mono text-xs">{m}</span>
                                <button
                                  type="button"
                                  draggable={false}
                                  aria-label={`移除 ${m}`}
                                  className="shrink-0 text-xs leading-none opacity-60 hover:opacity-100 cursor-pointer"
                                  onClick={() =>
                                    updateGroupAt(idx, (prev) => ({
                                      ...prev,
                                      proxies: (Array.isArray(prev.proxies) ? prev.proxies : []).filter(
                                        (_, j) => j !== mIdx,
                                      ),
                                    }))
                                  }
                                >
                                  ×
                                </button>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* 快捷勾选区 */}
                    <div className="space-y-2 border-t border-slate-200/70 pt-3 text-xs">
                      {ruleSets.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-16 shrink-0 text-xs text-slate-500">节点筛选</span>
                          {ruleSets.map((rs) => {
                            const token = tokenForFilter(rs);
                            const active = members.some((m) =>
                              isMacroTokenMatching(m, FILTER_PREFIX, rs),
                            );
                            return (
                              <button
                                key={rs.id}
                                type="button"
                                onClick={() =>
                                  toggleMemberAt(idx, token, (m) =>
                                    isMacroTokenMatching(m, FILTER_PREFIX, rs),
                                  )
                                }
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs leading-snug cursor-pointer transition-colors ${
                                  active
                                    ? 'border-blue-600 bg-blue-600 text-white'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:text-blue-700'
                                }`}
                              >
                                <span>{rs.name}</span>
                                <span
                                  className={`font-mono tabular-nums ${
                                    active ? 'text-blue-100' : 'text-slate-400'
                                  }`}
                                >
                                  {rs.proxyCount}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {sources.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-16 shrink-0 text-xs text-slate-500">订阅源</span>
                          {sources.map((s) => {
                            const token = tokenForSource(s);
                            const active = members.some((m) =>
                              isMacroTokenMatching(m, SOURCE_PREFIX, s),
                            );
                            return (
                              <button
                                key={s.id}
                                type="button"
                                onClick={() =>
                                  toggleMemberAt(idx, token, (m) =>
                                    isMacroTokenMatching(m, SOURCE_PREFIX, s),
                                  )
                                }
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs leading-snug cursor-pointer transition-colors ${
                                  active
                                    ? 'border-slate-800 bg-slate-800 text-white'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-400 hover:text-slate-900'
                                }`}
                              >
                                <span>{s.name}</span>
                                <span
                                  className={`font-mono tabular-nums ${
                                    active ? 'text-slate-300' : 'text-slate-400'
                                  }`}
                                >
                                  {s.proxyCount}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="w-16 shrink-0 text-xs text-slate-500">内置快捷</span>
                        {BUILTIN_PROXY_TARGET_LIST.map((token) => {
                          const active = members.includes(token);
                          return (
                            <button
                              key={token}
                              type="button"
                              onClick={() => toggleMemberAt(idx, token)}
                              className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-xs leading-snug cursor-pointer transition-colors ${
                                active
                                  ? 'border-slate-800 bg-slate-800 text-white'
                                  : 'border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900'
                              }`}
                            >
                              {token}
                            </button>
                          );
                        })}
                      </div>

                      {otherGroupNames.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-16 shrink-0 text-xs text-slate-500">其他组</span>
                          {otherGroupNames.map((otherName) => {
                            const active = members.includes(otherName);
                            return (
                              <button
                                key={otherName}
                                type="button"
                                onClick={() => toggleMemberAt(idx, otherName)}
                                className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs leading-snug cursor-pointer transition-colors ${
                                  active
                                    ? 'border-slate-800 bg-slate-800 text-white'
                                    : 'border-slate-200 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900'
                                }`}
                              >
                                {otherName}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className="flex items-center gap-2 pt-1">
                        <input
                          type="text"
                          placeholder="输入其他策略组名或精确节点名"
                          className="input min-w-0 flex-1 py-1 text-xs"
                          value={customInputs[rowKey] ?? ''}
                          onChange={(e) =>
                            setCustomInputs((prev) => ({ ...prev, [rowKey]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addCustomMember(rowKey, idx);
                            }
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => addCustomMember(rowKey, idx)}
                          className="btn-secondary shrink-0 whitespace-nowrap px-3 py-1 text-xs"
                        >
                          添加
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              );
            })
          )}

          <button
            type="button"
            onClick={addGroup}
            className="btn-secondary w-full py-2 text-xs"
          >
            添加策略组
          </button>
        </div>
      )}
    </div>
  );
}
