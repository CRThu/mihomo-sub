import { useState, type FormEvent } from 'react';
import { apiRequest } from '../api.ts';

export function AuthPage({
  needsSetup,
  onSuccess,
}: {
  needsSetup: boolean;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (needsSetup && password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      await apiRequest(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-1 items-center justify-center bg-slate-50 p-4">
      <div className="card w-full max-w-sm p-6 space-y-5">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold text-slate-900">mihomo-sub</h1>
          <p className="text-sm text-slate-500">
            {needsSetup ? '首次启动，请设置管理员密码（至少 6 位）' : '登录管理后台'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-600">管理员密码</span>
            <input
              type="password"
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoFocus
              required
              minLength={6}
            />
          </label>

          {needsSetup && (
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-600">确认密码</span>
              <input
                type="password"
                className="input"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
                minLength={6}
              />
            </label>
          )}

          {error && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </p>
          )}

          <button type="submit" disabled={busy} className="btn-primary w-full">
            {busy ? '提交中...' : needsSetup ? '初始化' : '登录'}
          </button>
        </form>
      </div>
    </div>
  );
}
