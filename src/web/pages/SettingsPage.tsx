import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { ApiError, apiRequest } from '../api.ts';

interface SettingsPageProps {
  subPath: string;
  onSubPathChanged: (nextSubPath: string) => void;
  onRestored: () => Promise<void>;
  notify: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function SettingsPage({
  subPath,
  onSubPathChanged,
  onRestored,
  notify,
}: SettingsPageProps) {
  const [draftSubPath, setDraftSubPath] = useState(subPath);
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraftSubPath(subPath);
  }, [subPath]);

  const saveSubPath = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draftSubPath.trim();
    if (!trimmed) {
      notify('error', '请填写订阅路径');
      return;
    }
    if (
      trimmed !== subPath &&
      !window.confirm('修改订阅路径后，旧路径下的订阅地址将立即失效，确定继续吗？')
    ) {
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest<{ subPath: string }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ subPath: trimmed }),
      });
      setDraftSubPath(res.subPath);
      onSubPathChanged(res.subPath);
      notify('success', `订阅路径已更新为 ${res.subPath}`);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        notify('error', err instanceof Error ? err.message : '保存订阅路径失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmNewPassword) {
      notify('error', '两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      await apiRequest('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ newPassword }),
      });
      setNewPassword('');
      setConfirmNewPassword('');
      notify('success', '管理员密码已修改，其他旧会话已失效');
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        notify('error', err instanceof Error ? err.message : '修改密码失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const exportBackup = async () => {
    setBusy(true);
    let objectUrl: string | null = null;
    try {
      // 走 apiRequest 以统一拦截 401 会话过期，避免原生 <a> 导航直接把页面切到原始 JSON
      const yaml = await apiRequest<string>('/api/backup');
      const blob = new Blob([yaml], { type: 'text/yaml;charset=utf-8' });
      objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `mihomo-sub-backup-${new Date().toISOString().slice(0, 10)}.yaml`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        notify('error', err instanceof Error ? err.message : '导出备份失败');
      }
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setBusy(false);
    }
  };

  const importBackup = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!window.confirm('导入备份将覆盖当前全部订阅源、节点筛选、模板与订阅链接（不影响登录密码），确定继续吗？')) {
      return;
    }
    setBusy(true);
    try {
      const yaml = await file.text();
      await apiRequest('/api/backup', {
        method: 'POST',
        body: JSON.stringify({ yaml }),
      });
      await onRestored();
      notify('success', '备份已恢复');
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        notify('error', err instanceof Error ? err.message : '导入备份失败');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-5">
      <form onSubmit={saveSubPath} className="card p-5 space-y-4">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-slate-900">订阅路径</h2>
          <p className="text-xs text-slate-500">
            自定义下发前缀（如 <code>/sub</code> 或 <code>/custom/feed</code>），保存后立即生效且旧路径失效；禁止 <code>/</code> 与系统保留前缀。
          </p>
        </div>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-600">订阅路径前缀</span>
          <input
            type="text"
            className="input font-mono text-xs"
            placeholder="/sub"
            value={draftSubPath}
            onChange={(e) => setDraftSubPath(e.target.value)}
            required
          />
        </label>
        <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
          <code className="truncate">{window.location.origin}{draftSubPath.trim() ? `/${draftSubPath.trim().replace(/^\/+|\/+$/g, '')}` : subPath}/&lt;token&gt;</code>
          <button type="submit" disabled={busy} className="btn-primary text-xs shrink-0">
            保存
          </button>
        </div>
      </form>

      <form onSubmit={changePassword} className="card p-5 space-y-4">
        <h2 className="text-base font-semibold text-slate-900">修改管理员密码</h2>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-600">新密码（至少 6 位）</span>
          <input
            type="password"
            className="input"
            autoComplete="new-password"
            minLength={6}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            required
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-600">确认新密码</span>
          <input
            type="password"
            className="input"
            autoComplete="new-password"
            minLength={6}
            value={confirmNewPassword}
            onChange={(e) => setConfirmNewPassword(e.target.value)}
            required
          />
        </label>
        <div className="flex justify-end">
          <button type="submit" disabled={busy} className="btn-primary text-xs">
            修改密码
          </button>
        </div>
      </form>

      <div className="card p-5 space-y-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">备份与恢复</h2>
          <p className="text-xs text-slate-500">包含订阅路径、全部订阅源（含 UA / 超时 / 刷新间隔）、缓存、节点筛选、模板与订阅链接（含 Token），不含管理员密码。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void exportBackup()}
            className="btn-secondary text-xs"
          >
            导出备份
          </button>
          <label
            className={`btn-secondary text-xs ${busy ? 'pointer-events-none opacity-60' : ''}`}
          >
            导入备份
            <input
              type="file"
              disabled={busy}
              accept=".yaml,.yml,text/yaml"
              className="hidden"
              onChange={(e) => void importBackup(e)}
            />
          </label>
        </div>
      </div>
    </div>
  );
}
