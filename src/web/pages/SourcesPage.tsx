import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { apiRequest } from '../api.ts';
import type { YamlEditorHandle } from '../components/YamlEditor.tsx';
import { YamlEditorBox, loadYamlEditor } from '../components/YamlEditorBox.tsx';
import {
  DEFAULT_FETCH_TIMEOUT_SECONDS,
  DEFAULT_REFRESH_INTERVAL_MINUTES,
  DEFAULT_USER_AGENT,
  TEMPLATE_SLOTS,
  type TemplateSlot,
} from '../../shared/schema.ts';
import {
  formatTime,
  parseUserInfo,
  type SourceDetailResponse,
  type SourceView,
} from '../types.ts';

interface SourcesPageProps {
  sources: SourceView[];
  onChanged: () => Promise<void>;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function SourcesPage({ sources, onChanged, notify }: SourcesPageProps) {
  const [mode, setMode] = useState<'remote' | 'local'>('remote');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [userAgent, setUserAgent] = useState(DEFAULT_USER_AGENT);
  const [fetchTimeoutSeconds, setFetchTimeoutSeconds] = useState(DEFAULT_FETCH_TIMEOUT_SECONDS);
  const [refreshInterval, setRefreshInterval] = useState(DEFAULT_REFRESH_INTERVAL_MINUTES);
  const [rawYaml, setRawYaml] = useState('');
  const [busy, setBusy] = useState(false);

  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [inspectDetail, setInspectDetail] = useState<SourceDetailResponse | null>(null);
  const [inspectLoadingId, setInspectLoadingId] = useState<string | null>(null);
  const [extractTarget, setExtractTarget] = useState<SourceDetailResponse | null>(null);
  const [extractLoadingId, setExtractLoadingId] = useState<string | null>(null);
  const [selectedSlots, setSelectedSlots] = useState<TemplateSlot[]>([]);
  const [extractPrefix, setExtractPrefix] = useState('');

  const [editingSource, setEditingSource] = useState<SourceView | null>(null);
  const [editName, setEditName] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editUserAgent, setEditUserAgent] = useState(DEFAULT_USER_AGENT);
  const [editTimeoutSeconds, setEditTimeoutSeconds] = useState(DEFAULT_FETCH_TIMEOUT_SECONDS);
  const [editRefreshInterval, setEditRefreshInterval] = useState(DEFAULT_REFRESH_INTERVAL_MINUTES);
  const [editRawYaml, setEditRawYaml] = useState('');
  const [editYamlKey, setEditYamlKey] = useState(0);
  const [editYamlLoading, setEditYamlLoading] = useState(false);
  const editYamlRef = useRef<YamlEditorHandle | null>(null);
  const editReqIdRef = useRef(0);
  const inspectReqIdRef = useRef(0);
  const extractReqIdRef = useRef(0);

  const handleUploadFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setRawYaml(text);
    if (!name.trim()) {
      setName(file.name.replace(/\.(yaml|yml)$/i, ''));
    }
    e.target.value = '';
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === 'remote') {
        const res = await apiRequest<{ fetchOk?: boolean; fetchError?: string }>('/api/sources', {
          method: 'POST',
          body: JSON.stringify({
            type: 'remote',
            name: name.trim(),
            url: url.trim(),
            userAgent: userAgent.trim() || DEFAULT_USER_AGENT,
            fetchTimeoutSeconds: Number(fetchTimeoutSeconds) || DEFAULT_FETCH_TIMEOUT_SECONDS,
            refreshIntervalMinutes: Number(refreshInterval) || 0,
            enabled: true,
            fetchNow: true,
          }),
        });
        if (res.fetchOk === false) {
          notify('error', `订阅源已保存，但首次拉取失败：${res.fetchError}`);
        } else {
          notify('success', '远程订阅源已添加并拉取成功');
        }
      } else {
        await apiRequest('/api/sources', {
          method: 'POST',
          body: JSON.stringify({
            type: 'local',
            name: name.trim(),
            rawYaml,
            enabled: true,
          }),
        });
        notify('success', '本地 YAML 订阅源已导入');
      }
      setName('');
      setUrl('');
      setUserAgent(DEFAULT_USER_AGENT);
      setFetchTimeoutSeconds(DEFAULT_FETCH_TIMEOUT_SECONDS);
      setRawYaml('');
      setShowCreateForm(false);
      await onChanged();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '添加失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async (source: SourceView) => {
    setRefreshingId(source.id);
    try {
      const res = await apiRequest<{ ok: boolean; error?: string }>(`/api/sources/${source.id}/refresh`, {
        method: 'POST',
      });
      await onChanged();
      if (res.ok) {
        notify('success', `「${source.name}」刷新成功`);
      } else {
        notify('error', `「${source.name}」刷新失败：${res.error}`);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '刷新失败');
    } finally {
      setRefreshingId(null);
    }
  };

  const handleToggleEnabled = async (source: SourceView) => {
    try {
      await apiRequest(`/api/sources/${source.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: !source.enabled }),
      });
      await onChanged();
      notify('success', source.enabled ? '已停用该订阅源' : '已启用该订阅源');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '更新失败');
    }
  };

  const handleDelete = async (source: SourceView) => {
    if (!window.confirm(`确定删除订阅源「${source.name}」吗？缓存文件将一并移除。`)) return;
    try {
      await apiRequest(`/api/sources/${source.id}`, { method: 'DELETE' });
      await onChanged();
      notify('success', '订阅源已删除');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '删除失败');
    }
  };

  const openEdit = async (source: SourceView) => {
    // 打开编辑弹窗时取消尚未返回的节点/提取请求，避免慢响应覆盖当前弹窗
    inspectReqIdRef.current += 1;
    extractReqIdRef.current += 1;
    setInspectLoadingId(null);
    setExtractLoadingId(null);
    const reqId = editReqIdRef.current + 1;
    editReqIdRef.current = reqId;
    setEditingSource(source);
    setEditName(source.name);
    setEditUrl(source.url ?? '');
    setEditUserAgent(source.userAgent || DEFAULT_USER_AGENT);
    setEditTimeoutSeconds(source.fetchTimeoutSeconds ?? DEFAULT_FETCH_TIMEOUT_SECONDS);
    setEditRefreshInterval(source.refreshIntervalMinutes);
    setEditRawYaml('');
    setEditYamlKey((k) => k + 1);
    if (source.type === 'local') {
      setEditYamlLoading(true);
      try {
        // 并行拉取 YAML 内容与编辑器分包，消除串行瀑布等待
        const [detail] = await Promise.all([
          apiRequest<SourceDetailResponse>(`/api/sources/${source.id}?include=raw`),
          loadYamlEditor(),
        ]);
        if (editReqIdRef.current !== reqId) return;
        setEditRawYaml(detail.rawYaml ?? '');
        setEditYamlKey((k) => k + 1);
      } catch (err) {
        if (editReqIdRef.current !== reqId) return;
        notify('error', err instanceof Error ? err.message : '读取 YAML 失败');
        setEditingSource(null);
      } finally {
        if (editReqIdRef.current === reqId) {
          setEditYamlLoading(false);
        }
      }
    } else {
      setEditYamlLoading(false);
    }
  };

  const closeEdit = () => {
    editReqIdRef.current += 1;
    setEditYamlLoading(false);
    setEditingSource(null);
  };

  const handleEditUploadFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setEditRawYaml(text);
    setEditYamlKey((k) => k + 1);
    e.target.value = '';
  };

  const submitEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingSource || editYamlLoading) return;
    const nextLocalYaml =
      editingSource.type === 'local' ? (editYamlRef.current?.getValue() ?? editRawYaml) : '';
    if (editingSource.type === 'local' && !nextLocalYaml.trim()) {
      notify('error', 'YAML 内容不能为空');
      return;
    }
    setBusy(true);
    try {
      const body =
        editingSource.type === 'remote'
          ? {
              name: editName.trim(),
              url: editUrl.trim(),
              userAgent: editUserAgent.trim() || DEFAULT_USER_AGENT,
              fetchTimeoutSeconds: Number(editTimeoutSeconds) || DEFAULT_FETCH_TIMEOUT_SECONDS,
              refreshIntervalMinutes: Number(editRefreshInterval) || 0,
            }
          : {
              name: editName.trim(),
              rawYaml: nextLocalYaml,
            };
      await apiRequest(`/api/sources/${editingSource.id}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      closeEdit();
      await onChanged();
      notify('success', '订阅源已更新');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '更新失败');
    } finally {
      setBusy(false);
    }
  };

  const openInspect = async (source: SourceView) => {
    extractReqIdRef.current += 1;
    setExtractLoadingId(null);
    const reqId = ++inspectReqIdRef.current;
    setInspectLoadingId(source.id);
    try {
      const detail = await apiRequest<SourceDetailResponse>(`/api/sources/${source.id}?include=proxies`);
      if (inspectReqIdRef.current !== reqId) return;
      setInspectDetail(detail);
    } catch (err) {
      if (inspectReqIdRef.current !== reqId) return;
      notify('error', err instanceof Error ? err.message : '读取节点失败');
    } finally {
      if (inspectReqIdRef.current === reqId) {
        setInspectLoadingId(null);
      }
    }
  };

  const closeInspect = () => {
    inspectReqIdRef.current += 1;
    setInspectLoadingId(null);
    setInspectDetail(null);
  };

  const openExtract = async (source: SourceView) => {
    inspectReqIdRef.current += 1;
    setInspectLoadingId(null);
    const reqId = ++extractReqIdRef.current;
    // 优先使用列表元数据里已缓存的槽位，实现零请求瞬开；旧数据缺省时回退按需拉取
    if (source.detectedSlots && source.detectedSlots.length > 0) {
      setExtractLoadingId(null);
      setExtractTarget({ item: source, detectedSlots: source.detectedSlots });
      setExtractPrefix(source.name);
      setSelectedSlots(source.detectedSlots);
      return;
    }
    setExtractLoadingId(source.id);
    try {
      const detail = await apiRequest<SourceDetailResponse>(`/api/sources/${source.id}?include=slots`);
      if (extractReqIdRef.current !== reqId) return;
      setExtractTarget(detail);
      setExtractPrefix(source.name);
      setSelectedSlots(detail.detectedSlots ?? []);
    } catch (err) {
      if (extractReqIdRef.current !== reqId) return;
      notify('error', err instanceof Error ? err.message : '读取配置片段失败');
    } finally {
      if (extractReqIdRef.current === reqId) {
        setExtractLoadingId(null);
      }
    }
  };

  const closeExtract = () => {
    extractReqIdRef.current += 1;
    setExtractLoadingId(null);
    setExtractTarget(null);
  };

  const submitExtract = async () => {
    if (!extractTarget || selectedSlots.length === 0) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ items: unknown[] }>(
        `/api/sources/${extractTarget.item.id}/extract-templates`,
        {
          method: 'POST',
          body: JSON.stringify({
            slots: selectedSlots,
            namePrefix: extractPrefix.trim() || undefined,
          }),
        },
      );
      setExtractTarget(null);
      await onChanged();
      notify('success', `已提取 ${res.items.length} 个独立模板片段`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '提取失败');
    } finally {
      setBusy(false);
    }
  };

  const isCreateOpen = showCreateForm || sources.length === 0;

  return (
    <div className="space-y-6">
      {/* 已有订阅源置顶，点击「新建」按需展开导入区；无数据时自动展开 */}
      <div className="card overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-3 flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-900">
            已有订阅源（<span className="tabular-nums">{sources.length}</span>）
          </h2>
          {sources.length > 0 && (
            <button
              type="button"
              onClick={() => setShowCreateForm((v) => !v)}
              className={showCreateForm ? 'btn-secondary text-xs py-1.5 sm:py-1' : 'btn-primary text-xs py-1.5 sm:py-1'}
            >
              {showCreateForm ? '收起' : '新建'}
            </button>
          )}
        </div>

        {isCreateOpen && (
          <div className="border-b border-slate-200 bg-slate-50/50 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">导入订阅源</h3>
                <p className="text-xs text-slate-500">
                  每个订阅源独立缓存，多个下发链接引用同一来源时共享同一份节点缓存。
                </p>
              </div>
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setMode('remote')}
                  className={`rounded-md px-3 py-1.5 sm:py-1 cursor-pointer ${
                    mode === 'remote' ? 'bg-white font-medium text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  远程订阅
                </button>
                <button
                  type="button"
                  onClick={() => setMode('local')}
                  className={`rounded-md px-3 py-1.5 sm:py-1 cursor-pointer ${
                    mode === 'local' ? 'bg-white font-medium text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  本地订阅
                </button>
              </div>
            </div>

            <form onSubmit={handleCreate} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-600">名称</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="如：机场A / 家里自建"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </label>
                {mode === 'remote' && (
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">刷新间隔（分钟，0=手动）</span>
                    <input
                      type="number"
                      min={0}
                      max={10080}
                      className="input font-mono tabular-nums"
                      value={refreshInterval}
                      onChange={(e) => setRefreshInterval(Number(e.target.value))}
                    />
                  </label>
                )}
              </div>

              {mode === 'remote' ? (
                <div className="grid gap-3 sm:grid-cols-4">
                  <label className="block space-y-1 sm:col-span-2">
                    <span className="text-xs font-medium text-slate-600">订阅链接</span>
                    <input
                      type="url"
                      className="input font-mono text-xs"
                      placeholder="https://..."
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      required
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">User-Agent</span>
                    <input
                      type="text"
                      className="input font-mono text-xs"
                      value={userAgent}
                      onChange={(e) => setUserAgent(e.target.value)}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">拉取超时（秒）</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      className="input font-mono tabular-nums"
                      value={fetchTimeoutSeconds}
                      onChange={(e) => setFetchTimeoutSeconds(Number(e.target.value))}
                    />
                  </label>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-600">Clash Verge / Mihomo YAML 内容</span>
                    <label className="btn-secondary text-xs py-1">
                      上传文件
                      <input
                        type="file"
                        accept=".yaml,.yml,text/yaml"
                        className="hidden"
                        onChange={(e) => void handleUploadFile(e)}
                      />
                    </label>
                  </div>
                  <YamlEditorBox
                    value={rawYaml}
                    onChange={setRawYaml}
                    heightClass="h-[220px]"
                    ariaLabel="本地 YAML 内容编辑器"
                    placeholder={'proxies:\n  - name: 香港 01\n    type: ss\n    server: example.com\n    port: 443'}
                  />
                </div>
              )}

              <div className="flex justify-end gap-2">
                {sources.length > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setShowCreateForm(false)}
                  >
                    取消
                  </button>
                )}
                <button type="submit" disabled={busy} className="btn-primary">
                  {busy ? '处理中...' : '保存'}
                </button>
              </div>
            </form>
          </div>
        )}

        {sources.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">还没有订阅源，先在上方导入一个。</div>
        ) : (
          <div className="divide-y divide-slate-100">
            {sources.map((source) => {
              const userInfoText = parseUserInfo(source.userInfo);
              const metaParts = [
                `最近成功：${formatTime(source.lastSuccessAt)}`,
                ...(userInfoText ? userInfoText.split(' · ') : []),
              ];
              return (
                <div key={source.id} className="p-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium leading-5 text-slate-900 truncate">{source.name}</span>
                      <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 text-xs leading-snug text-slate-600">
                        {source.type === 'remote' ? '远程' : '本地'}
                      </span>
                      <span className="inline-flex items-center rounded bg-blue-50 px-1.5 py-0.5 font-mono text-xs leading-snug tabular-nums text-blue-700">
                        {source.proxyCount} 节点
                      </span>
                      {!source.enabled && (
                        <span className="inline-flex items-center rounded bg-slate-200 px-1.5 py-0.5 text-xs leading-snug text-slate-600">
                          已停用
                        </span>
                      )}
                      {source.type === 'remote' &&
                        (source.lastError ? (
                          <span className="inline-flex items-center rounded bg-red-50 px-1.5 py-0.5 text-xs leading-snug text-red-700">
                            拉取失败
                          </span>
                        ) : source.lastSuccessAt ? (
                          <span className="inline-flex items-center rounded bg-emerald-50 px-1.5 py-0.5 text-xs leading-snug text-emerald-700">
                            拉取正常
                          </span>
                        ) : null)}
                      {source.referencedBy.length > 0 && (
                        <span
                          title={`引用：${source.referencedBy.map((r) => r.name).join('、')}`}
                          className="inline-flex max-w-[200px] items-center truncate rounded bg-indigo-50 px-1.5 py-0.5 text-xs leading-snug text-indigo-700"
                        >
                          {source.referencedBy.length === 1
                            ? source.referencedBy[0]!.name
                            : `${source.referencedBy[0]!.name} +${source.referencedBy.length - 1}`}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-xs text-slate-500">
                      {metaParts.map((part, idx) => (
                        <span key={idx} className="inline-flex items-baseline gap-2.5 tabular-nums">
                          {idx > 0 && (
                            <span aria-hidden="true" className="text-slate-300">
                              ·
                            </span>
                          )}
                          <span>{part}</span>
                        </span>
                      ))}
                    </div>

                    {source.lastError && (
                      <p className="text-xs text-red-600 break-words">错误：{source.lastError}</p>
                    )}
                  </div>

                  <div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap sm:items-center sm:shrink-0">
                    <button
                      type="button"
                      disabled={source.type !== 'remote' || refreshingId === source.id}
                      title={source.type !== 'remote' ? '本地订阅无需刷新' : undefined}
                      onClick={() => void handleRefresh(source)}
                      className="btn-secondary text-xs min-w-[60px] whitespace-nowrap"
                    >
                      {refreshingId === source.id ? '刷新中' : '刷新'}
                    </button>
                    <button
                      type="button"
                      onMouseEnter={() => {
                        if (source.type === 'local') void loadYamlEditor();
                      }}
                      onClick={() => void openEdit(source)}
                      className="btn-secondary text-xs min-w-[60px] whitespace-nowrap"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={inspectLoadingId === source.id}
                      onClick={() => void openInspect(source)}
                      className="btn-secondary text-xs min-w-[60px] whitespace-nowrap"
                    >
                      {inspectLoadingId === source.id ? '读取中' : '节点'}
                    </button>
                    <button
                      type="button"
                      disabled={!source.hasTemplateCandidate || extractLoadingId === source.id}
                      title={!source.hasTemplateCandidate ? '当前订阅不含可提取模板' : undefined}
                      onClick={() => void openExtract(source)}
                      className="btn-secondary text-xs min-w-[60px] whitespace-nowrap"
                    >
                      {extractLoadingId === source.id ? '读取中' : '提取'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleToggleEnabled(source)}
                      className="btn-secondary text-xs min-w-[60px] whitespace-nowrap"
                    >
                      {source.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(source)}
                      className="btn-danger text-xs min-w-[60px] whitespace-nowrap"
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

      {/* 节点查看弹窗 */}
      {inspectDetail && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="card flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
              <h3 className="text-sm font-semibold">
                {inspectDetail.item.name} · 原始节点（{(inspectDetail.proxies ?? []).length}）
              </h3>
              <button type="button" className="btn-secondary text-xs" onClick={closeInspect}>
                关闭
              </button>
            </div>
            <div className="overflow-auto p-4">
              {(inspectDetail.proxies ?? []).length === 0 ? (
                <p className="text-sm text-slate-400">暂无节点</p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-1.5 pr-3">名称</th>
                      <th className="py-1.5 pr-3">协议</th>
                      <th className="py-1.5">地址</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(inspectDetail.proxies ?? []).map((p, idx) => (
                      <tr key={idx}>
                        <td className="py-1.5 pr-3 font-medium text-slate-800">{p.name}</td>
                        <td className="py-1.5 pr-3 font-mono text-slate-600">{p.type}</td>
                        <td className="py-1.5 font-mono text-slate-500">
                          {typeof p.server === 'string' ? `${p.server}:${String(p.port ?? '')}` : '-'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 编辑订阅源弹窗 */}
      {editingSource && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={submitEdit}
            className={`card flex w-full flex-col gap-4 p-4 sm:p-5 ${
              editingSource.type === 'local' ? 'max-w-5xl max-h-[90dvh]' : 'max-w-2xl'
            }`}
          >
            <h3 className="text-sm font-semibold">
              编辑订阅源 · {editingSource.type === 'remote' ? '远程订阅' : '本地订阅'}
            </h3>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600">名称</span>
              <input
                type="text"
                className="input"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                required
              />
            </label>
            {editingSource.type === 'remote' ? (
              <>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-600">订阅链接</span>
                  <input
                    type="url"
                    className="input font-mono text-xs"
                    value={editUrl}
                    onChange={(e) => setEditUrl(e.target.value)}
                    required
                  />
                </label>
                <div className="grid gap-3 sm:grid-cols-3">
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">User-Agent</span>
                    <input
                      type="text"
                      className="input font-mono text-xs"
                      value={editUserAgent}
                      onChange={(e) => setEditUserAgent(e.target.value)}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">拉取超时（秒）</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      className="input font-mono tabular-nums"
                      value={editTimeoutSeconds}
                      onChange={(e) => setEditTimeoutSeconds(Number(e.target.value))}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-slate-600">刷新间隔（分钟，0=手动）</span>
                    <input
                      type="number"
                      min={0}
                      max={10080}
                      className="input font-mono tabular-nums"
                      value={editRefreshInterval}
                      onChange={(e) => setEditRefreshInterval(Number(e.target.value))}
                    />
                  </label>
                </div>
              </>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
                <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-xs">
                  <span className="font-mono text-xs text-slate-700 truncate">
                    {editName || editingSource.name}.yaml
                  </span>
                  <label className="btn-secondary py-0.5 px-2.5 text-xs shrink-0">
                    上传替换
                    <input
                      type="file"
                      accept=".yaml,.yml,text/yaml"
                      className="hidden"
                      onChange={(e) => void handleEditUploadFile(e)}
                    />
                  </label>
                </div>
                {editYamlLoading ? (
                  <div className="flex h-[52dvh] min-h-[280px] items-center justify-center bg-white text-xs text-slate-400 sm:h-[60vh] sm:min-h-[340px]">
                    正在加载 YAML...
                  </div>
                ) : (
                  <YamlEditorBox
                    key={editYamlKey}
                    ref={editYamlRef}
                    borderless
                    heightClass="h-[52dvh] min-h-[280px] sm:h-[60vh] sm:min-h-[340px]"
                    initialValue={editRawYaml}
                    ariaLabel="YAML 内容编辑器"
                  />
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={closeEdit}>
                取消
              </button>
              <button type="submit" disabled={busy || editYamlLoading} className="btn-primary">
                {busy ? '保存中...' : '保存'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 提取模板弹窗 */}
      {extractTarget && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="card w-full max-w-md p-5 space-y-4">
            <h3 className="text-sm font-semibold">从「{extractTarget.item.name}」提取可复用模板片段</h3>
            <label className="block space-y-1">
              <span className="text-xs text-slate-500">模板名称前缀</span>
              <input
                type="text"
                className="input"
                value={extractPrefix}
                onChange={(e) => setExtractPrefix(e.target.value)}
              />
            </label>
            <div className="space-y-1.5">
              <span className="text-xs text-slate-500">选择要提取的槽位</span>
              {TEMPLATE_SLOTS.filter((slot) => (extractTarget.detectedSlots ?? []).includes(slot)).map((slot) => (
                <label key={slot} className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedSlots.includes(slot)}
                    onChange={(e) =>
                      setSelectedSlots((prev) =>
                        e.target.checked ? [...prev, slot] : prev.filter((s) => s !== slot),
                      )
                    }
                  />
                  <span className="font-mono text-xs">{slot}</span>
                </label>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={closeExtract}>
                取消
              </button>
              <button
                type="button"
                disabled={busy || selectedSlots.length === 0}
                className="btn-primary"
                onClick={() => void submitExtract()}
              >
                提取
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
