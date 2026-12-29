import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api.ts';
import { ProxyGroupsEditor } from '../components/ProxyGroupsEditor.tsx';
import { YamlEditorBox } from '../components/YamlEditorBox.tsx';
import {
  TEMPLATE_SLOTS,
  type TemplateSlot,
} from '../../shared/schema.ts';
import type { RuleSetView, SourceView, TemplateView } from '../types.ts';

const SLOT_EXAMPLES: Record<TemplateSlot, string> = {
  base: 'mixed-port: 7890\nallow-lan: false\nmode: rule\nlog-level: info\n',
  dns: 'dns:\n  enable: true\n  enhanced-mode: fake-ip\n  nameserver:\n    - 223.5.5.5\n',
  sniffer: 'sniffer:\n  enable: true\n  sniff:\n    TLS:\n      ports: [443]\n',
  tun: 'tun:\n  enable: true\n  stack: system\n  auto-route: true\n',
  'proxy-providers':
    'proxy-providers:\n  provider1:\n    type: http\n    url: https://example.com/sub\n    path: ./proxy_providers/provider1.yaml\n    interval: 3600\n',
  'proxy-groups':
    'proxy-groups:\n  - name: 节点选择\n    type: select\n    proxies:\n      - DIRECT\n',
  'rule-providers':
    'rule-providers:\n  direct:\n    type: http\n    behavior: domain\n    url: https://example.com/direct.yaml\n    path: ./rule_providers/direct.yaml\n    interval: 86400\n',
  rules: 'rules:\n  - GEOIP,CN,DIRECT\n  - MATCH,节点选择\n',
};

interface SlotPreset {
  label: string;
  title: string;
  content: string;
}

const SLOT_PRESETS: Partial<Record<TemplateSlot, SlotPreset[]>> = {
  'rule-providers': [
    {
      label: '预设：clash-rules-mrs',
      title: 'CRThu/clash-rules-mrs',
      content: [
        'rule-providers:',
        '  cncidr:',
        '    behavior: ipcidr',
        '    format: mrs',
        '    interval: 86400',
        '    path: ./ruleset/cncidr.mrs',
        '    type: http',
        '    url: https://cdn.jsdelivr.net/gh/CRThu/clash-rules-mrs@release/loyalsoldier/cncidr.mrs',
        '  direct:',
        '    behavior: domain',
        '    format: mrs',
        '    interval: 86400',
        '    path: ./ruleset/direct.mrs',
        '    type: http',
        '    url: https://cdn.jsdelivr.net/gh/CRThu/clash-rules-mrs@release/loyalsoldier/direct.mrs',
        '  lancidr:',
        '    behavior: ipcidr',
        '    format: mrs',
        '    interval: 86400',
        '    path: ./ruleset/lancidr.mrs',
        '    type: http',
        '    url: https://cdn.jsdelivr.net/gh/CRThu/clash-rules-mrs@release/loyalsoldier/lancidr.mrs',
        '  private:',
        '    behavior: domain',
        '    format: mrs',
        '    interval: 86400',
        '    path: ./ruleset/private.mrs',
        '    type: http',
        '    url: https://cdn.jsdelivr.net/gh/CRThu/clash-rules-mrs@release/loyalsoldier/private.mrs',
        '',
      ].join('\n'),
    },
  ],
  rules: [
    {
      label: '预设：clash-rules-mrs',
      title: '配套规则集（MATCH,PROXY）',
      content: [
        'rules:',
        '  - RULE-SET,private,DIRECT',
        '  - RULE-SET,lancidr,DIRECT,no-resolve',
        '  - RULE-SET,direct,DIRECT',
        '  - RULE-SET,cncidr,DIRECT',
        '  - MATCH,PROXY',
        '',
      ].join('\n'),
    },
  ],
};

interface TemplatesPageProps {
  templates: TemplateView[];
  sources: SourceView[];
  ruleSets: RuleSetView[];
  onChanged: () => Promise<void>;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function TemplatesPage({
  templates,
  sources,
  ruleSets,
  onChanged,
  notify,
  onDirtyChange,
}: TemplatesPageProps) {
  const [filterSlot, setFilterSlot] = useState<TemplateSlot | 'all'>('all');
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [name, setName] = useState('');
  const [slot, setSlot] = useState<TemplateSlot>('proxy-groups');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState(SLOT_EXAMPLES['proxy-groups']);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const editingIdRef = useRef<string | 'new' | null>(editingId);
  editingIdRef.current = editingId;
  const actionReqIdRef = useRef(0);
  const editSeqRef = useRef(0);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const filtered = filterSlot === 'all' ? templates : templates.filter((t) => t.slot === filterSlot);
  const slotPresets = SLOT_PRESETS[slot] ?? [];

  const confirmDiscard = (message = '当前模板片段有未保存修改，确定放弃吗？') => {
    if (!dirty) return true;
    return window.confirm(message);
  };

  const handleApplyPreset = (preset: SlotPreset) => {
    if (busy || content === preset.content) return;
    // 未修改的默认示例与空内容直接填充，避免新建时多一次确认；其余内容需确认防误覆盖
    if (content.trim() !== '' && content !== SLOT_EXAMPLES[slot]) {
      if (!window.confirm(`确定用「${preset.label}」覆盖当前 YAML 内容吗？`)) return;
    }
    editSeqRef.current += 1;
    setContent(preset.content);
    setDirty(true);
  };

  const startNew = (defaultSlot: TemplateSlot = 'proxy-groups') => {
    if (busy) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    editingIdRef.current = 'new';
    setEditingId('new');
    setName('');
    setSlot(defaultSlot);
    setDescription('');
    setContent(SLOT_EXAMPLES[defaultSlot]);
    setDirty(false);
  };

  const startEdit = (tpl: TemplateView) => {
    if (busy) return;
    if (editingId === tpl.id) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    editingIdRef.current = tpl.id;
    setEditingId(tpl.id);
    setName(tpl.name);
    setSlot(tpl.slot);
    setDescription(tpl.description);
    setContent(tpl.content);
    setDirty(false);
  };

  const handleCancel = () => {
    if (busy) return;
    if (!confirmDiscard()) return;
    actionReqIdRef.current += 1;
    editingIdRef.current = null;
    setEditingId(null);
    setDirty(false);
  };

  const handleSave = async () => {
    if (!name.trim()) {
      notify('error', '请填写模板名称');
      return;
    }
    const targetId = editingId;
    if (!targetId) return;
    const reqId = ++actionReqIdRef.current;
    const saveEditSeq = editSeqRef.current;
    setBusy(true);
    try {
      if (targetId === 'new') {
        const res = await apiRequest<{ item: TemplateView }>('/api/templates', {
          method: 'POST',
          body: JSON.stringify({ name: name.trim(), slot, description: description.trim(), content }),
        });
        await onChanged();
        if (actionReqIdRef.current === reqId && editingIdRef.current === targetId && editSeqRef.current === saveEditSeq) {
          editingIdRef.current = res.item.id;
          setEditingId(res.item.id);
          setName(res.item.name);
          setDescription(res.item.description);
          setContent(res.item.content);
          setDirty(false);
        }
        notify('success', '模板片段已创建');
      } else {
        const res = await apiRequest<{ item: TemplateView }>(`/api/templates/${targetId}`, {
          method: 'PUT',
          body: JSON.stringify({ name: name.trim(), description: description.trim(), content }),
        });
        await onChanged();
        if (actionReqIdRef.current === reqId && editingIdRef.current === targetId && editSeqRef.current === saveEditSeq) {
          setName(res.item.name);
          setDescription(res.item.description);
          setContent(res.item.content);
          setDirty(false);
        }
        notify('success', '模板片段已保存');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (tpl: TemplateView) => {
    if (!window.confirm(`确定删除模板片段「${tpl.name}」吗？`)) return;
    const targetId = tpl.id;
    const reqId = ++actionReqIdRef.current;
    setBusy(true);
    try {
      await apiRequest(`/api/templates/${targetId}`, { method: 'DELETE' });
      await onChanged();
      if (actionReqIdRef.current === reqId && editingIdRef.current === targetId) {
        editingIdRef.current = null;
        setEditingId(null);
        setDirty(false);
      }
      notify('success', '模板片段已删除');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      <div className="card min-w-0 overflow-hidden lg:col-span-4 self-start">
        <div className="border-b border-slate-200 p-3 space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-800">模板片段（{templates.length}）</h2>
            <button
              type="button"
              disabled={busy}
              onClick={() => startNew(filterSlot === 'all' ? 'proxy-groups' : filterSlot)}
              className="btn-primary text-xs py-1.5 sm:py-1"
            >
              新建
            </button>
          </div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => setFilterSlot('all')}
              className={`rounded px-2.5 py-1.5 sm:px-2 sm:py-0.5 text-xs cursor-pointer ${
                filterSlot === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
              }`}
            >
              全部
            </button>
            {TEMPLATE_SLOTS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setFilterSlot(s)}
                className={`rounded px-2.5 py-1.5 sm:px-2 sm:py-0.5 font-mono text-xs cursor-pointer ${
                  filterSlot === s ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        {filtered.length === 0 ? (
          <p className="p-5 text-xs text-slate-400">
            暂无该分类模板。可在「订阅源」中导入完整 Clash Verge YAML 后一键提取。
          </p>
        ) : (
          <div className="divide-y divide-slate-100">
            {filtered.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                disabled={busy}
                className={`block w-full p-3.5 text-left cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  editingId === tpl.id ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                }`}
                onClick={() => startEdit(tpl)}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-sm text-slate-900">{tpl.name}</span>
                    {tpl.referencedBy.length > 0 && (
                      <span
                        title={`引用：${tpl.referencedBy.map((r) => r.name).join('、')}`}
                        className="shrink-0 max-w-[120px] truncate rounded bg-blue-50 px-1.5 py-0.5 text-xs leading-snug text-blue-700"
                      >
                        {tpl.referencedBy.length === 1
                          ? tpl.referencedBy[0]!.name
                          : `${tpl.referencedBy[0]!.name} +${tpl.referencedBy.length - 1}`}
                      </span>
                    )}
                  </div>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-snug text-slate-600 shrink-0">
                    {tpl.slot}
                  </span>
                </div>
                {tpl.description && <p className="mt-0.5 text-xs text-slate-500 truncate">{tpl.description}</p>}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="card min-w-0 p-4 sm:p-5 lg:col-span-8">
        {editingId === null ? (
          <div className="py-12 text-center text-sm text-slate-400">
            <span className="lg:hidden">选择上方模板片段编辑，或点击「新建」。</span>
            <span className="hidden lg:inline">选择左侧模板片段编辑，或点击「新建」。</span>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-slate-900">
                  {editingId === 'new' ? '新建模板片段' : '编辑模板片段'}
                </h3>
                {dirty && (
                  <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
                    未保存
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {editingId !== 'new' && (
                  <button
                    type="button"
                    disabled={busy}
                    className="btn-danger text-xs"
                    onClick={() => {
                      const found = templates.find((t) => t.id === editingId);
                      if (found) void handleDelete(found);
                    }}
                  >
                    删除
                  </button>
                )}
                <button type="button" disabled={busy} className="btn-secondary text-xs" onClick={handleCancel}>
                  取消
                </button>
                <button type="button" disabled={busy} className="btn-primary text-xs" onClick={() => void handleSave()}>
                  {busy ? '保存中...' : '保存'}
                </button>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">名称</span>
                <input
                  type="text"
                  className="input"
                  value={name}
                  onChange={(e) => {
                    editSeqRef.current += 1;
                    setName(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">槽位类型</span>
                <select
                  className="input font-mono text-xs"
                  disabled={editingId !== 'new' || busy}
                  value={slot}
                  onChange={(e) => {
                    const nextSlot = e.target.value as TemplateSlot;
                    if (nextSlot === slot) return;
                    if (!confirmDiscard('当前模板片段有未保存修改，切换槽位类型会重置 YAML 内容，确定继续吗？')) {
                      return;
                    }
                    editSeqRef.current += 1;
                    setSlot(nextSlot);
                    setContent(SLOT_EXAMPLES[nextSlot]);
                    setDirty(Boolean(name.trim() || description.trim()));
                  }}
                >
                  {TEMPLATE_SLOTS.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">备注</span>
                <input
                  type="text"
                  className="input"
                  value={description}
                  onChange={(e) => {
                    editSeqRef.current += 1;
                    setDescription(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
            </div>

            {slot === 'proxy-groups' ? (
              <ProxyGroupsEditor
                key={editingId}
                content={content}
                onChange={(nextContent) => {
                  editSeqRef.current += 1;
                  setContent(nextContent);
                  setDirty(true);
                }}
                sources={sources}
                ruleSets={ruleSets}
              />
            ) : (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-600">YAML 内容（含顶层键）</span>
                  {slotPresets.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {slotPresets.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={busy}
                          title={preset.title}
                          onClick={() => handleApplyPreset(preset)}
                          className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 sm:py-0.5 text-xs font-medium text-blue-700 hover:border-blue-300 hover:bg-blue-100 cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <svg
                            aria-hidden="true"
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            className="h-3.5 w-3.5 shrink-0"
                          >
                            <path d="M8 3.25v9.5M3.25 8h9.5" />
                          </svg>
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <YamlEditorBox
                  key={editingId}
                  value={content}
                  onChange={(nextContent) => {
                    editSeqRef.current += 1;
                    setContent(nextContent);
                    setDirty(true);
                  }}
                  heightClass="h-[460px]"
                  ariaLabel="模板 YAML 内容编辑器"
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
