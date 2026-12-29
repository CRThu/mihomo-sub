import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../api.ts';
import { YamlEditorBox } from '../components/YamlEditorBox.tsx';
import { useSourceProxiesCache } from '../hooks/useSourceProxiesCache.ts';
import {
  collectProxyGroupMacroTargets,
  composeProfileStructureYaml,
  evaluateProfileSnapshot,
  resolveProxyGroupMacroRefs,
  type TemplateSnippetInput,
} from '../../shared/compose.ts';
import {
  TEMPLATE_SLOTS,
  type ProxyObject,
  type StalePolicy,
  type TemplateSlot,
} from '../../shared/schema.ts';
import type { AppProfile, RuleSetView, SourceView, TemplateView } from '../types.ts';

interface ProfilesPageProps {
  profiles: AppProfile[];
  sources: SourceView[];
  ruleSets: RuleSetView[];
  templates: TemplateView[];
  subPath: string;
  onChanged: () => Promise<void>;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const LOADING_SUPPRESSED_WARNING_CODES = new Set([
  'EMPTY_FILTER_DIRECTIVE',
  'EMPTY_SOURCE_DIRECTIVE',
  'EMPTY_PROXY_GROUP_OMITTED',
  'NO_PROXIES_OUTPUT',
]);

function moveItem<T>(list: T[], idx: number, dir: -1 | 1): T[] {
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= list.length) return list;
  const copy = [...list];
  const [picked] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, picked!);
  return copy;
}

export function ProfilesPage({
  profiles,
  sources,
  ruleSets,
  templates,
  subPath,
  onChanged,
  notify,
  onDirtyChange,
}: ProfilesPageProps) {
  const [activeId, setActiveId] = useState<string | null>(profiles[0]?.id ?? null);
  const [draft, setDraft] = useState<AppProfile | null>(profiles[0] ? structuredClone(profiles[0]) : null);
  const [intervalDraft, setIntervalDraft] = useState<string>(() =>
    profiles[0] ? String(profiles[0].updateIntervalHours) : '24',
  );
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewTab, setPreviewTab] = useState<'structure' | 'full' | 'nodes'>('structure');
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const actionReqIdRef = useRef(0);
  const editSeqRef = useRef(0);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const handleProxyLoadError = useCallback(
    (msg: string) => notify('error', msg),
    [notify],
  );

  const templatesById = useMemo(() => {
    const map: Record<string, TemplateSnippetInput> = {};
    for (const t of templates) {
      map[t.id] = { name: t.name, content: t.content };
    }
    return map;
  }, [templates]);

  // 仅用于推导待预加载节点缓存的源 ID；完整宏解析、流水线与冲突校验统一委托 evaluateProfileSnapshot
  const neededSourceIds = useMemo(() => {
    if (!draft) return [] as string[];
    const pgSnippets = (draft.templates['proxy-groups'] ?? [])
      .map((tid) => templatesById[tid])
      .filter((t): t is TemplateSnippetInput => Boolean(t));
    const targets = collectProxyGroupMacroTargets(pgSnippets);
    const refs = resolveProxyGroupMacroRefs(targets, ruleSets, sources);
    const set = new Set<string>(refs.sourceIds);
    for (const rid of refs.ruleSetIds) {
      const rs = ruleSets.find((r) => r.id === rid);
      if (!rs) continue;
      for (const sid of rs.sourceIds) set.add(sid);
    }
    return [...set];
  }, [draft?.templates, templatesById, ruleSets, sources]);

  const { proxyCache, loading: proxiesLoading } = useSourceProxiesCache(
    neededSourceIds,
    sources,
    handleProxyLoadError,
  );

  useEffect(() => {
    if (!activeId && profiles.length > 0) {
      setActiveId(profiles[0]!.id);
      setDraft(structuredClone(profiles[0]!));
      setIntervalDraft(String(profiles[0]!.updateIntervalHours));
      setDirty(false);
    } else if (activeId) {
      const serverProfile = profiles.find((p) => p.id === activeId);
      if (!serverProfile) {
        const fallback = profiles[0] ?? null;
        setActiveId(fallback?.id ?? null);
        setDraft(fallback ? structuredClone(fallback) : null);
        setIntervalDraft(fallback ? String(fallback.updateIntervalHours) : '24');
        setDirty(false);
      } else if (!dirty) {
        setDraft(structuredClone(serverProfile));
        setIntervalDraft(String(serverProfile.updateIntervalHours));
      }
    }
  }, [profiles, activeId, dirty]);

  const updateDraft = (updater: (prev: AppProfile) => AppProfile) => {
    editSeqRef.current += 1;
    setDraft((prev) => (prev ? updater(prev) : prev));
    setDirty(true);
  };

  const selectProfile = (profile: AppProfile) => {
    if (busy) return;
    if (dirty && !window.confirm('当前有未保存修改，确定切换订阅链接吗？')) return;
    actionReqIdRef.current += 1;
    activeIdRef.current = profile.id;
    setActiveId(profile.id);
    setDraft(structuredClone(profile));
    setIntervalDraft(String(profile.updateIntervalHours));
    setDirty(false);
  };

  const createProfile = async () => {
    if (busy) return;
    if (dirty && !window.confirm('当前有未保存修改，确定新建订阅链接吗？')) return;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      const idx = profiles.length + 1;
      const res = await apiRequest<{ item: AppProfile }>('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({
          name: `mihomo-sub-${idx}`,
          filename: `mihomo-sub-${idx}.yaml`,
          templates: {},
        }),
      });
      await onChanged();
      if (actionReqIdRef.current === reqId) {
        activeIdRef.current = res.item.id;
        setActiveId(res.item.id);
        setDraft(structuredClone(res.item));
        setIntervalDraft(String(res.item.updateIntervalHours));
        setDirty(false);
      }
      notify('success', '已新建订阅链接');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    const targetId = draft.id;
    const reqId = ++actionReqIdRef.current;
    const saveEditSeq = editSeqRef.current;
    setBusy(true);
    try {
      const res = await apiRequest<{ item: AppProfile }>(`/api/profiles/${targetId}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: draft.name,
          description: draft.description,
          enabled: draft.enabled,
          filename: draft.filename,
          updateIntervalHours: draft.updateIntervalHours,
          stalePolicy: draft.stalePolicy,
          templates: draft.templates,
        }),
      });
      if (actionReqIdRef.current === reqId && activeIdRef.current === targetId && editSeqRef.current === saveEditSeq) {
        setDraft(structuredClone(res.item));
        setIntervalDraft(String(res.item.updateIntervalHours));
      }
      // 先刷新父级 profiles 再清 dirty，避免 useEffect 读到旧 props 把 draft 回滚为保存前内容
      await onChanged();
      if (actionReqIdRef.current === reqId && activeIdRef.current === targetId && editSeqRef.current === saveEditSeq) {
        setDirty(false);
      }
      notify('success', '订阅配置已保存');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const rotateToken = async () => {
    if (!draft) return;
    if (!window.confirm('重置后，旧订阅链接会立即失效，确定继续吗？')) return;
    const targetId = draft.id;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      const res = await apiRequest<{ item: AppProfile }>(`/api/profiles/${targetId}/rotate-token`, {
        method: 'POST',
      });
      if (actionReqIdRef.current === reqId && activeIdRef.current === targetId) {
        setDraft((prev) => (prev && prev.id === targetId ? { ...prev, token: res.item.token, version: res.item.version } : prev));
      }
      await onChanged();
      notify('success', '订阅 Token 已重置，旧链接已失效');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '重置失败');
    } finally {
      setBusy(false);
    }
  };

  const deleteProfile = async () => {
    if (!draft) return;
    if (!window.confirm(`确定删除订阅链接「${draft.name}」吗？`)) return;
    const targetId = draft.id;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      await apiRequest(`/api/profiles/${targetId}`, { method: 'DELETE' });
      if (actionReqIdRef.current === reqId && activeIdRef.current === targetId) {
        activeIdRef.current = null;
        setDirty(false);
        setActiveId(null);
        setDraft(null);
      }
      await onChanged();
      notify('success', '订阅链接已删除');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const subUrl = draft ? `${window.location.origin}${subPath}/${draft.token}` : '';

  const fallbackCopyText = (text: string): boolean => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.setAttribute('aria-hidden', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      textarea.remove();
    }
  };

  const copyText = async (text: string, label: string) => {
    // 非 HTTPS 内网环境无 navigator.clipboard 或 writeText 被拒时，回退至 off-screen textarea + execCommand
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        notify('success', `${label}已复制`);
        return;
      } catch {
        // 继续尝试兼容回退
      }
    }
    if (fallbackCopyText(text)) {
      notify('success', `${label}已复制`);
    } else {
      notify('error', '复制失败，请手动选中复制');
    }
  };

  const toggleSlotTemplate = (slot: TemplateSlot, templateId: string, checked: boolean) => {
    updateDraft((prev) => {
      const current = prev.templates[slot] ?? [];
      const nextList = checked
        ? current.includes(templateId)
          ? current
          : [...current, templateId]
        : current.filter((id) => id !== templateId);
      const nextTemplates = { ...prev.templates };
      if (nextList.length > 0) nextTemplates[slot] = nextList;
      else delete nextTemplates[slot];
      return { ...prev, templates: nextTemplates };
    });
  };

  const moveSlotTemplate = (slot: TemplateSlot, idx: number, dir: -1 | 1) => {
    updateDraft((prev) => {
      const current = prev.templates[slot] ?? [];
      return {
        ...prev,
        templates: {
          ...prev.templates,
          [slot]: moveItem(current, idx, dir),
        },
      };
    });
  };

  // 仅在模板或来源/筛选内容变化时重算完整 YAML，避免改订阅名/文件名/间隔时重跑整份大配置
  const templatesRef = draft?.templates;
  const evaluation = useMemo(() => {
    if (!templatesRef) return null;

    const sourceProxiesById: Record<string, ProxyObject[]> = {};
    for (const sid of neededSourceIds) {
      sourceProxiesById[sid] = proxyCache[sid]?.proxies ?? [];
    }

    const missingTemplateIds: string[] = [];
    const templateMap: Partial<Record<TemplateSlot, TemplateSnippetInput[]>> = {};
    for (const slot of TEMPLATE_SLOTS) {
      const ids = templatesRef[slot] ?? [];
      const list: TemplateSnippetInput[] = [];
      for (const tid of ids) {
        const found = templatesById[tid];
        if (found) list.push(found);
        else missingTemplateIds.push(tid);
      }
      if (list.length > 0) templateMap[slot] = list;
    }

    // 与后端 /sub 下发路径共享同一权威快照评估内核，保证报错、警告与陈旧源口径完全一致
    const snapshot = evaluateProfileSnapshot({
      profile: { templates: templatesRef },
      sources,
      ruleSets,
      templates: templatesById,
      sourceProxiesById,
      missingTemplateIds,
    });
    const structureYaml = composeProfileStructureYaml(templateMap);

    return { ...snapshot, structureYaml };
  }, [templatesRef, neededSourceIds, sources, ruleSets, templatesById, proxyCache]);

  const keptItems = useMemo(
    () => (evaluation ? evaluation.pipeline.items.filter((item) => item.status === 'kept') : []),
    [evaluation],
  );

  const errorIssues = useMemo(
    () => (evaluation ? evaluation.composed.issues.filter((i) => i.level === 'error') : []),
    [evaluation],
  );
  const warningIssues = useMemo(
    () =>
      evaluation
        ? evaluation.composed.issues.filter(
            (i) =>
              i.level === 'warning' &&
              !(proxiesLoading && LOADING_SUPPRESSED_WARNING_CODES.has(i.code)),
          )
        : [],
    [evaluation, proxiesLoading],
  );

  const staleSources = evaluation?.staleSources ?? [];

  const derivedBadges = useMemo(() => {
    if (!evaluation) return [];
    const staleIds = new Set(evaluation.staleSources.map((s) => s.id));
    const items: Array<{ label: string; kind: 'filter' | 'source'; disabled?: boolean; stale?: boolean }> = [];
    for (const rid of evaluation.derivedRuleSetIds) {
      const rs = ruleSets.find((r) => r.id === rid);
      if (rs) items.push({ label: `${rs.name}（${rs.proxyCount}）`, kind: 'filter' });
    }
    for (const sid of evaluation.derivedSourceIds) {
      const s = sources.find((src) => src.id === sid);
      if (s) {
        items.push({
          label: `${s.name}（${s.proxyCount}）`,
          kind: 'source',
          disabled: !s.enabled,
          stale: staleIds.has(s.id),
        });
      }
    }
    return items;
  }, [evaluation, ruleSets, sources]);

  return (
    <div className="space-y-4">
      {/* 顶部订阅切换栏 */}
      <div className="card p-3 flex flex-wrap items-center gap-2">
        {profiles.map((p) => (
          <button
            key={p.id}
            type="button"
            disabled={busy}
            onClick={() => selectProfile(p)}
            className={`rounded-lg border px-3 py-1.5 text-sm cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
              activeId === p.id
                ? 'border-blue-500 bg-blue-50 font-medium text-blue-700'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {p.name}
            {!p.enabled && <span className="ml-1.5 text-xs text-slate-400">(已停用)</span>}
          </button>
        ))}
        <button type="button" disabled={busy} onClick={() => void createProfile()} className="btn-primary text-xs">
          新建
        </button>
      </div>

      {!draft || !evaluation ? (
        <div className="card p-12 text-center text-sm text-slate-400">
          点击「新建」创建你的第一条 Clash Verge / Mihomo 下发地址。
        </div>
      ) : (
        <>
          {/* 订阅链接操作条 */}
          <div className="card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                <input
                  type="text"
                  className="input max-w-xs font-semibold"
                  value={draft.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    updateDraft((p) => {
                      const prevDefault = `${p.name}.yaml`;
                      const shouldSyncFilename = p.filename === prevDefault;
                      return {
                        ...p,
                        name: nextName,
                        filename: shouldSyncFilename && nextName.trim() ? `${nextName.trim()}.yaml` : p.filename,
                      };
                    });
                  }}
                  aria-label="订阅名称"
                />
                <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) => updateDraft((p) => ({ ...p, enabled: e.target.checked }))}
                  />
                  启用
                </label>
                {dirty && (
                  <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                    未保存
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button type="button" disabled={busy} onClick={() => void deleteProfile()} className="btn-danger text-xs">
                  删除
                </button>
                <button type="button" disabled={busy} onClick={() => void saveDraft()} className="btn-primary text-xs">
                  {busy ? '保存中...' : '保存'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
              <span className="text-xs font-medium text-slate-500 shrink-0">订阅地址</span>
              <code className="min-w-0 flex-1 truncate text-xs text-slate-800">{subUrl}</code>
              <button
                type="button"
                disabled={busy}
                className="btn-secondary text-xs py-1.5 sm:py-1"
                onClick={() => void rotateToken()}
              >
                重置
              </button>
              <button
                type="button"
                className="btn-secondary text-xs py-1.5 sm:py-1"
                onClick={() => void copyText(subUrl, '订阅链接')}
              >
                复制
              </button>
            </div>
          </div>

          {/* 左右分栏：模板组合 + 实时预览 */}
          <div className="grid gap-5 lg:grid-cols-12 items-start">
            <div className="min-w-0 space-y-4 lg:col-span-5">
              {/* 1. 选择模板片段（每个槽位支持 0/1/多个；对象深合并、列表追加去重、同名组原地合并并告警） */}
              <div className="card p-4 space-y-3">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-slate-800">1. 选择模板片段</h3>
                  <p className="text-xs text-slate-500">
                    每个槽位可勾选 1 个或多个模板并排序；对象递归深合并、多模板列表按序追加去重、同名策略组原地合并（标量/异型后者覆盖），覆盖与合并均告警；节点由 <code>proxy-groups</code> 里的 <code>$FILTER:</code> / <code>$SOURCE:</code> 自动汇总。
                  </p>
                </div>

                <div className="space-y-2.5">
                  {TEMPLATE_SLOTS.map((slot) => {
                    const options = templates.filter((t) => t.slot === slot);
                    const selectedIds = draft.templates[slot] ?? [];
                    return (
                      <Fragment key={slot}>
                        {slot === 'proxy-groups' && (
                          <div className="space-y-1.5 rounded-lg border border-slate-200/80 bg-white p-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-xs font-medium text-slate-700">proxies</span>
                              <span className="text-xs text-slate-400">
                                由 <code>proxy-groups</code> 汇总
                              </span>
                            </div>
                            {derivedBadges.length === 0 ? (
                              <p className="text-xs text-slate-400">
                                尚未引入（请在 <code>proxy-groups</code> 中引用 <code>$FILTER:</code> 或 <code>$SOURCE:</code>）
                              </p>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {derivedBadges.map((b, i) => (
                                  <span
                                    key={`${b.kind}-${b.label}-${i}`}
                                    className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs leading-snug border ${
                                      b.disabled
                                        ? 'bg-slate-100 text-slate-500 border-slate-200'
                                        : b.stale
                                          ? 'bg-amber-50 text-amber-800 border-amber-300'
                                          : b.kind === 'filter'
                                            ? 'bg-blue-50 text-blue-700 border-blue-200/80'
                                            : 'bg-slate-100 text-slate-700 border-slate-200'
                                    }`}
                                  >
                                    <span>{b.label}</span>
                                    {b.disabled && (
                                      <span className="rounded bg-slate-200 px-1 text-slate-600">
                                        已停用
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                        <div className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/50 p-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs font-medium text-slate-700">{slot}</span>
                            {selectedIds.length > 0 && (
                              <span className="text-xs tabular-nums text-slate-400">已选 {selectedIds.length}</span>
                            )}
                          </div>
                          {options.length === 0 ? (
                            <p className="text-xs text-slate-400">暂无 <code>{slot}</code> 模板</p>
                          ) : (
                            <div className="space-y-1">
                              {options.map((tpl) => {
                                const checked = selectedIds.includes(tpl.id);
                                const idx = selectedIds.indexOf(tpl.id);
                                return (
                                  <div
                                    key={tpl.id}
                                    className={`flex items-center justify-between gap-2 rounded border px-2 py-1 ${
                                      checked
                                        ? 'border-blue-200 bg-blue-50/60'
                                        : 'border-slate-200/70 bg-white'
                                    }`}
                                  >
                                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs">
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={(e) => toggleSlotTemplate(slot, tpl.id, e.target.checked)}
                                      />
                                      <span className="truncate text-slate-800">{tpl.name}</span>
                                    </label>
                                    {checked && selectedIds.length > 1 && (
                                      <div className="flex shrink-0 items-center gap-1">
                                        <span className="font-mono text-xs tabular-nums text-slate-400">#{idx + 1}</span>
                                        <button
                                          type="button"
                                          disabled={idx === 0}
                                          onClick={() => moveSlotTemplate(slot, idx, -1)}
                                          className="px-1 text-xs text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                                          aria-label={`上移 ${tpl.name}`}
                                        >
                                          ↑
                                        </button>
                                        <button
                                          type="button"
                                          disabled={idx === selectedIds.length - 1}
                                          onClick={() => moveSlotTemplate(slot, idx, 1)}
                                          className="px-1 text-xs text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                                          aria-label={`下移 ${tpl.name}`}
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
                      </Fragment>
                    );
                  })}
                </div>
              </div>

              {/* 2. 下发选项 */}
              <div className="card p-4 space-y-2.5">
                <h3 className="text-sm font-semibold text-slate-800">2. 下发选项</h3>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-500">客户端显示文件名</span>
                    <input
                      type="text"
                      className="input font-mono text-xs"
                      value={draft.filename}
                      onChange={(e) => updateDraft((p) => ({ ...p, filename: e.target.value }))}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs text-slate-500">更新间隔（小时）</span>
                    <input
                      type="number"
                      min={1}
                      max={168}
                      className="input font-mono text-xs tabular-nums"
                      value={intervalDraft}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setIntervalDraft(raw);
                        if (raw.trim() === '') return;
                        const parsed = Number(raw);
                        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 168) {
                          updateDraft((p) => ({ ...p, updateIntervalHours: parsed }));
                        }
                      }}
                      onBlur={() => {
                        // 失焦时若仍为空或越界则恢复至最近有效值，避免清空重输瞬间被强行改回 24
                        const raw = intervalDraft.trim();
                        const parsed = Number(raw);
                        if (!raw || !Number.isInteger(parsed) || parsed < 1 || parsed > 168) {
                          setIntervalDraft(String(draft.updateIntervalHours));
                        }
                      }}
                    />
                  </label>
                  <label className="block space-y-1 sm:col-span-2">
                    <span className="text-xs text-slate-500">上游拉取失败策略</span>
                    <select
                      className="input text-xs"
                      value={draft.stalePolicy}
                      onChange={(e) => updateDraft((p) => ({ ...p, stalePolicy: e.target.value as StalePolicy }))}
                    >
                      <option value="stale-with-header">沿用缓存并警告</option>
                      <option value="fail">显式返回 502 错误</option>
                    </select>
                  </label>
                </div>
              </div>
            </div>

            {/* 右栏：实时 YAML 预览与只读节点明细 */}
            <div className="card min-w-0 overflow-hidden lg:col-span-7 lg:sticky lg:top-4">
              <div className="border-b border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {proxiesLoading && keptItems.length === 0 ? (
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-500 font-medium">
                      节点加载中...
                    </span>
                  ) : (
                    <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700 font-medium">
                      节点 {keptItems.length}
                    </span>
                  )}
                  {proxiesLoading && keptItems.length > 0 && (
                    <span className="text-slate-400">加载中...</span>
                  )}
                  {evaluation.pipeline.stats.collisions > 0 && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">
                      重名 {evaluation.pipeline.stats.collisions}
                    </span>
                  )}
                </div>

                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setPreviewTab('structure')}
                    className={`rounded-md px-2.5 py-1.5 sm:py-1 cursor-pointer ${
                      previewTab === 'structure' ? 'bg-white font-medium text-slate-900 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    结构预览
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewTab('full')}
                    className={`rounded-md px-2.5 py-1.5 sm:py-1 cursor-pointer ${
                      previewTab === 'full' ? 'bg-white font-medium text-slate-900 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    完整输出
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewTab('nodes')}
                    className={`rounded-md px-2.5 py-1.5 sm:py-1 cursor-pointer ${
                      previewTab === 'nodes' ? 'bg-white font-medium text-slate-900 shadow-xs' : 'text-slate-600'
                    }`}
                  >
                    节点明细
                  </button>
                </div>
              </div>

              {(errorIssues.length > 0 || staleSources.length > 0 || warningIssues.length > 0) && (
                <div className="border-b border-slate-200 px-4 py-3 space-y-2 max-h-48 overflow-auto">
                  {errorIssues.length > 0 && (
                    <div
                      role="alert"
                      className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 space-y-1"
                    >
                      <p className="font-semibold">配置错误（{errorIssues.length}，将阻止 /sub 下发）</p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {errorIssues.map((issue, i) => (
                          <li key={i}>{issue.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {staleSources.length > 0 && (
                    <div
                      role={draft.stalePolicy === 'fail' ? 'alert' : 'status'}
                      className={`rounded-lg border px-3 py-2 text-xs space-y-1 ${
                        draft.stalePolicy === 'fail'
                          ? 'border-red-200 bg-red-50 text-red-800'
                          : 'border-amber-200 bg-amber-50 text-amber-800'
                      }`}
                    >
                      <p className="font-semibold">
                        {draft.stalePolicy === 'fail'
                          ? `上游拉取失败（${staleSources.length}，当前策略将返回 502 错误）`
                          : `上游拉取失败（${staleSources.length}，当前沿用缓存并附带警告）`}
                      </p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {staleSources.map((src) => (
                          <li key={src.id}>
                            {src.name}：{src.lastError ?? '最近一次拉取失败'}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {warningIssues.length > 0 && (
                    <div
                      role="status"
                      className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-1"
                    >
                      <p className="font-semibold">配置警告（{warningIssues.length}）</p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {warningIssues.map((issue, i) => (
                          <li key={i}>{issue.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {previewTab === 'structure' || previewTab === 'full' ? (
                <YamlEditorBox
                  key={draft.id}
                  borderless
                  readOnly
                  heightClass="h-[72vh] min-h-[420px]"
                  value={previewTab === 'structure' ? evaluation.structureYaml : evaluation.composed.yaml}
                  ariaLabel="YAML 预览"
                />
              ) : (
                <div className="max-h-[68vh] overflow-auto">
                  {keptItems.length === 0 ? (
                    <p className="p-8 text-center text-sm text-slate-400">
                      <span className="lg:hidden">请在上方</span>
                      <span className="hidden lg:inline">请在左侧</span>
                      选择包含 <code>$FILTER:</code> 或 <code>$SOURCE:</code> 引用的 <code>proxy-groups</code> 模板。
                    </p>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-white border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="w-10 select-none px-2 py-2 text-center font-medium">#</th>
                          <th className="py-2 pr-2 font-medium">节点</th>
                          <th className="w-px select-none whitespace-nowrap px-2 py-2 text-right font-medium">来源</th>
                          <th className="w-px select-none whitespace-nowrap py-2 pl-1 pr-3 text-right font-medium">协议</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {keptItems.map((item, idx) => (
                          <tr key={item.key} className="hover:bg-slate-50">
                            <td className="w-10 select-none px-2 py-2 text-center font-mono text-xs leading-none tabular-nums text-slate-400">
                              {idx + 1}
                            </td>
                            <td className="py-2 pr-2 min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-slate-900">{item.finalName}</span>
                              </div>
                            </td>
                            <td className="w-px select-none whitespace-nowrap px-2 py-2 text-right">
                              <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600">
                                {item.listName ?? item.sourceName}
                              </span>
                            </td>
                            <td className="w-px select-none whitespace-nowrap py-2 pl-1 pr-3 text-right">
                              <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600">
                                {item.type}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
