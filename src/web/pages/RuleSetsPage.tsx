import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../api.ts';
import { NodeRuleEditor } from '../components/NodeRuleEditor.tsx';
import { useSourceProxiesCache } from '../hooks/useSourceProxiesCache.ts';
import { runFilterListPreview } from '../../shared/pipeline.ts';
import { createEmptyNodeRule, type NodeRuleConfig } from '../../shared/schema.ts';
import type { RuleSetView, SourceView } from '../types.ts';

interface RuleSetsPageProps {
  ruleSets: RuleSetView[];
  sources: SourceView[];
  onChanged: () => Promise<void>;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

function moveItem<T>(list: T[], idx: number, dir: -1 | 1): T[] {
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= list.length) return list;
  const copy = [...list];
  const [item] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, item!);
  return copy;
}

export function RuleSetsPage({
  ruleSets,
  sources,
  onChanged,
  notify,
  onDirtyChange,
}: RuleSetsPageProps) {
  const [editingId, setEditingId] = useState<string | 'new'>('new');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [config, setConfig] = useState<NodeRuleConfig>(createEmptyNodeRule);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewFilter, setPreviewFilter] = useState<'all' | 'kept' | 'dropped'>('all');
  const editingIdRef = useRef<string | 'new'>(editingId);
  editingIdRef.current = editingId;
  const actionReqIdRef = useRef(0);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  // 默认不预选任何订阅源；仅在源被删除时剔除失效 ID
  useEffect(() => {
    setSourceIds((prev) => {
      const next = prev.filter((id) => sources.some((s) => s.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [sources]);

  const handleProxyLoadError = useCallback(
    (msg: string) => notify('error', msg),
    [notify],
  );
  const { proxyCache, loading: previewLoading } = useSourceProxiesCache(
    sourceIds,
    sources,
    handleProxyLoadError,
  );

  const resetToNew = () => {
    editingIdRef.current = 'new';
    setEditingId('new');
    setName('');
    setDescription('');
    setSourceIds([]);
    setConfig(createEmptyNodeRule());
    setDirty(false);
  };

  const confirmDiscard = () => {
    if (!dirty) return true;
    return window.confirm('当前筛选配置有未保存修改，确定放弃吗？');
  };

  const startNew = () => {
    if (busy) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    resetToNew();
  };

  const startEdit = (rs: RuleSetView) => {
    if (busy) return;
    if (editingId === rs.id) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    editingIdRef.current = rs.id;
    setEditingId(rs.id);
    setName(rs.name);
    setDescription(rs.description);
    setSourceIds([...rs.sourceIds]);
    setConfig(structuredClone(rs.config));
    setDirty(false);
  };

  const startCopy = (rs: RuleSetView) => {
    if (busy) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    editingIdRef.current = 'new';
    setEditingId('new');
    setName(`${rs.name}-copy`);
    setDescription(rs.description);
    setSourceIds([...rs.sourceIds]);
    setConfig(structuredClone(rs.config));
    setDirty(true);
  };

  const handleSave = async () => {
    if (!name.trim()) {
      notify('error', '请填写节点筛选名称');
      return;
    }
    if (sourceIds.length === 0) {
      notify('error', '请至少绑定一个订阅源');
      return;
    }
    // 复用 runFilterListPreview 的正则校验结果，阻止将无效正则写入存储
    const regexError = preview.issues.find((i) => i.code === 'INVALID_REGEX');
    if (regexError) {
      notify('error', `无法保存：${regexError.message}`);
      return;
    }
    const targetId = editingId;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      if (targetId === 'new') {
        await apiRequest('/api/rulesets', {
          method: 'POST',
          body: JSON.stringify({
            name: name.trim(),
            description: description.trim(),
            sourceIds,
            config,
          }),
        });
        notify('success', '节点筛选已创建');
      } else {
        await apiRequest(`/api/rulesets/${targetId}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: name.trim(),
            description: description.trim(),
            sourceIds,
            config,
          }),
        });
        notify('success', '节点筛选已更新，关联订阅缓存将在下次下发时自动重算');
      }
      await onChanged();
      if (actionReqIdRef.current === reqId && editingIdRef.current === targetId) {
        resetToNew();
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (rs: RuleSetView) => {
    if (!window.confirm(`确定删除节点筛选「${rs.name}」吗？`)) return;
    const targetId = rs.id;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      await apiRequest(`/api/rulesets/${targetId}`, { method: 'DELETE' });
      await onChanged();
      if (actionReqIdRef.current === reqId && editingIdRef.current === targetId) {
        resetToNew();
      }
      notify('success', '节点筛选已删除');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleSource = (id: string) => {
    setSourceIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    setDirty(true);
  };

  // 与后端共享 runFilterListPreview，右侧预览即为「订阅链接」实际拿到的命名节点列表
  const preview = useMemo(() => {
    const boundSources = sourceIds
      .map((id) => sources.find((s) => s.id === id))
      .filter((s): s is SourceView => Boolean(s))
      .filter((s) => s.enabled)
      .map((s) => ({
        id: s.id,
        name: s.name,
        proxies: proxyCache[s.id]?.proxies ?? [],
      }));
    return runFilterListPreview({
      id: editingId === 'new' ? 'preview' : editingId,
      name: name.trim() || '当前筛选',
      config,
      sources: boundSources,
    });
  }, [sourceIds, sources, proxyCache, editingId, name, config]);

  const visibleItems = useMemo(() => {
    if (previewFilter === 'kept') return preview.items.filter((i) => i.status === 'kept');
    if (previewFilter === 'dropped') return preview.items.filter((i) => i.status === 'dropped');
    return preview.items;
  }, [preview.items, previewFilter]);

  const editingTarget = editingId === 'new' ? null : ruleSets.find((r) => r.id === editingId) ?? null;

  return (
    <div className="space-y-6">
      {/* 上方工作区：左配置 + 右产出节点列表实时预览 */}
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <h2 className="text-base font-semibold text-slate-900">
              {editingId === 'new' ? '新建节点筛选' : '编辑节点筛选'}
            </h2>
            {editingTarget && (
              <span className="truncate text-sm text-slate-500">{editingTarget.name}</span>
            )}
            {dirty && (
              <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                未保存
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {editingId !== 'new' && (
              <>
                <button type="button" disabled={busy} className="btn-secondary text-xs" onClick={startNew}>
                  新建
                </button>
                {editingTarget && (
                  <button
                    type="button"
                    disabled={busy}
                    className="btn-danger text-xs"
                    onClick={() => void handleDelete(editingTarget)}
                  >
                    删除
                  </button>
                )}
              </>
            )}
            {(editingId !== 'new' || dirty) && (
              <button type="button" disabled={busy} className="btn-secondary text-xs" onClick={startNew}>
                取消
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              className="btn-primary text-xs"
              onClick={() => void handleSave()}
            >
              {busy ? '保存中...' : '保存'}
            </button>
          </div>
        </div>

        <div className="grid lg:grid-cols-12">
          {/* 左半：名称 + 绑定订阅源 + 筛选与重命名（min-w-0 防止窄屏 Grid 被内部宽内容撑破并被 overflow-hidden 裁切） */}
          <div className="min-w-0 space-y-4 border-b border-slate-200 p-4 sm:p-5 lg:col-span-6 lg:border-b-0 lg:border-r">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">筛选列表名称</span>
                <input
                  type="text"
                  className="input"
                  placeholder="如：香港节点 / 港新专线"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">说明（可选）</span>
                <input
                  type="text"
                  className="input"
                  placeholder="用途备注"
                  value={description}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
            </div>

            <div className="space-y-2 border-t border-slate-100 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h4 className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
                  绑定订阅源（按勾选顺序输出）
                </h4>
                {sourceIds.length === 0 && (
                  <span className="text-xs text-amber-600">请至少选择一个订阅源</span>
                )}
              </div>
              {sources.length === 0 ? (
                <p className="text-xs text-slate-400">暂无订阅源，请先在「订阅源」导入。</p>
              ) : (
                <div className="space-y-1.5">
                  {sources.map((s) => {
                    const checked = sourceIds.includes(s.id);
                    const idx = sourceIds.indexOf(s.id);
                    return (
                      <div
                        key={s.id}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                          checked
                            ? 'border-blue-200 bg-blue-50/50'
                            : 'border-slate-100 bg-slate-50/70'
                        }`}
                      >
                        <label className="flex min-w-0 flex-1 items-center gap-2 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSource(s.id)}
                          />
                          <span className="flex min-w-0 items-baseline gap-2">
                            <span className="truncate font-medium text-slate-800">{s.name}</span>
                            <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">{s.proxyCount} 节点</span>
                          </span>
                          {!s.enabled && (
                            <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-xs leading-snug text-slate-600">
                              已停用
                            </span>
                          )}
                        </label>
                        {checked && sourceIds.length > 1 && (
                          <div className="flex shrink-0 gap-1">
                            <button
                              type="button"
                              className="px-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                              onClick={() => {
                                setSourceIds((prev) => moveItem(prev, idx, -1));
                                setDirty(true);
                              }}
                              aria-label="上移"
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="px-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                              onClick={() => {
                                setSourceIds((prev) => moveItem(prev, idx, 1));
                                setDirty(true);
                              }}
                              aria-label="下移"
                            >
                              ↓
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-slate-100 pt-3">
              <NodeRuleEditor
                value={config}
                onChange={(next) => {
                  setConfig(next);
                  setDirty(true);
                }}
              />
            </div>
          </div>

          {/* 右半：实时节点列表预览（即为订阅链接可引用的最终产出） */}
          <div className="flex min-w-0 flex-col gap-3 bg-slate-50/50 p-4 sm:p-5 lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-sm font-semibold text-slate-800">节点列表预览</span>
                <span className="text-slate-500">输入 {preview.stats.total}</span>
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700">
                  保留 {preview.stats.kept}
                </span>
                <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-slate-600">
                  剔除 {preview.stats.dropped}
                </span>
                {previewLoading && <span className="text-xs text-slate-400">加载中...</span>}
              </div>
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
                {(
                  [
                    ['all', '全部'],
                    ['kept', '保留'],
                    ['dropped', '剔除'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setPreviewFilter(key)}
                    className={`rounded-md px-2.5 py-1.5 sm:py-0.5 cursor-pointer ${
                      previewFilter === key
                        ? 'bg-white font-medium text-slate-900 shadow-xs'
                        : 'text-slate-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {preview.issues.some((i) => i.level === 'error') && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 space-y-1">
                {preview.issues
                  .filter((i) => i.level === 'error')
                  .map((issue, idx) => (
                    <p key={idx} className="text-xs text-red-700">
                      ✖ {issue.message}
                    </p>
                  ))}
              </div>
            )}

            <div className="max-h-[480px] min-h-[260px] flex-1 overflow-auto rounded-lg border border-slate-200 bg-white">
              {sources.length === 0 ? (
                <p className="p-8 text-center text-xs text-slate-400">
                  导入订阅源后即可绑定并实时预览筛选结果。
                </p>
              ) : sourceIds.length === 0 ? (
                <p className="p-8 text-center text-xs text-slate-400">
                  <span className="lg:hidden">请在上方勾选至少一个订阅源。</span>
                  <span className="hidden lg:inline">请在左侧勾选至少一个订阅源。</span>
                </p>
              ) : previewLoading && preview.items.length === 0 ? (
                <p className="p-8 text-center text-xs text-slate-400">正在读取节点...</p>
              ) : visibleItems.length === 0 ? (
                <p className="p-8 text-center text-xs text-slate-400">当前筛选视图下没有节点。</p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 border-b border-slate-200 bg-white text-slate-500">
                    <tr>
                      <th className="w-10 select-none px-2 py-2 text-center font-medium">#</th>
                      <th className="py-2 pr-2 font-medium">节点</th>
                      <th className="w-px select-none whitespace-nowrap px-2 py-2 text-right font-medium">来源</th>
                      <th className="w-px select-none whitespace-nowrap py-2 pl-1 pr-3 text-right font-medium">协议</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(() => {
                      // 仅对保留节点连续编号，与 {index} 占位符取值严格一致
                      let keptIndex = 0;
                      return visibleItems.map((item) => {
                        const isDropped = item.status === 'dropped';
                        if (!isDropped) keptIndex += 1;
                        return (
                          <tr
                            key={item.key}
                            title={isDropped ? item.droppedReason : undefined}
                            className={isDropped ? 'bg-slate-50/70 text-slate-400' : 'hover:bg-slate-50'}
                          >
                            <td className="w-10 select-none px-2 py-2 text-center font-mono text-xs leading-none tabular-nums text-slate-400">
                              {isDropped ? '-' : keptIndex}
                            </td>
                            <td className="min-w-0 py-2 pr-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className={isDropped ? 'line-through' : 'text-slate-500'}>
                                  {item.rawName}
                                </span>
                                {!isDropped && item.finalName !== item.rawName && (
                                  <>
                                    <span className="select-none text-slate-300">→</span>
                                    <span className="font-medium text-slate-900">{item.finalName}</span>
                                  </>
                                )}
                                {item.renamedForCollision && (
                                  <span className="inline-flex select-none items-center rounded bg-amber-100 px-1.5 py-0.5 text-xs leading-snug text-amber-800">
                                    重名补号
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="w-px select-none whitespace-nowrap px-2 py-2 text-right">
                              <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600">
                                {item.sourceName}
                              </span>
                            </td>
                            <td className="w-px select-none whitespace-nowrap py-2 pl-1 pr-3 text-right">
                              <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600">
                                {item.type}
                              </span>
                            </td>
                          </tr>
                        );
                      });
                    })()}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 下方列表：已有节点筛选 */}
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3">
          <h2 className="text-base font-semibold text-slate-900">已有节点筛选（{ruleSets.length}）</h2>
          <p className="text-xs text-slate-500">
            每个筛选列表绑定指定订阅源，请在 <code>proxy-groups</code> 模板中通过 <code>$FILTER:名称或ID</code> 引用，由「订阅链接」自动汇总节点。
          </p>
        </div>
        {ruleSets.length === 0 ? (
          <p className="p-8 text-center text-sm text-slate-400">
            暂无已保存的节点筛选，可在上方绑定订阅源后新建。
          </p>
        ) : (
          <div className="divide-y divide-slate-100">
            {ruleSets.map((rs) => {
              const isEditing = editingId === rs.id;
              const boundSourceNames = rs.sourceIds
                .map((sid) => sources.find((s) => s.id === sid)?.name ?? sid)
                .filter(Boolean);
              return (
                <div
                  key={rs.id}
                  className={`flex flex-wrap items-center justify-between gap-3 p-4 transition-colors ${
                    isEditing ? 'bg-blue-50/60' : 'hover:bg-slate-50/60'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium leading-5 text-slate-900">{rs.name}</span>
                      {boundSourceNames.length > 0 ? (
                        <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 text-xs leading-snug text-slate-600">
                          来源：{boundSourceNames.join('、')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded bg-amber-50 px-1.5 py-0.5 text-xs leading-snug text-amber-700">
                          未绑定源
                        </span>
                      )}
                      <span className="inline-flex items-center rounded bg-blue-50 px-1.5 py-0.5 font-mono text-xs leading-snug tabular-nums text-blue-700">
                        {rs.proxyCount} 节点
                      </span>
                      {rs.referencedBy.length > 0 && (
                        <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 text-xs leading-snug text-slate-600">
                          引用：{rs.referencedBy.map((r) => r.name).join('、')}
                        </span>
                      )}
                    </div>
                    {rs.description && (
                      <p className="truncate text-xs text-slate-500">{rs.description}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      className="btn-secondary min-w-[60px] whitespace-nowrap py-1 text-xs"
                      onClick={() => startCopy(rs)}
                    >
                      克隆
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      className="btn-secondary min-w-[60px] whitespace-nowrap py-1 text-xs"
                      onClick={() => startEdit(rs)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      className="btn-danger min-w-[60px] whitespace-nowrap py-1 text-xs"
                      onClick={() => void handleDelete(rs)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
