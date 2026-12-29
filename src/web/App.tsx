import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiRequest, setUnauthorizedHandler } from './api.ts';
import { ToastBanner, type ToastMessage } from './components/Toast.tsx';
import { AuthPage } from './pages/AuthPage.tsx';
import { ProfilesPage } from './pages/ProfilesPage.tsx';
import { RuleSetsPage } from './pages/RuleSetsPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SourcesPage } from './pages/SourcesPage.tsx';
import { TemplatesPage } from './pages/TemplatesPage.tsx';
import type { AppProfile, AuthStatus, RuleSetView, SourceView, TemplateView } from './types.ts';

type TabKey = 'profiles' | 'sources' | 'rulesets' | 'templates' | 'settings';

const NAV_ITEMS: Array<{ key: TabKey; path: string; label: string }> = [
  { key: 'sources', path: '/sources', label: '订阅源' },
  { key: 'rulesets', path: '/filters', label: '节点筛选' },
  { key: 'templates', path: '/templates', label: '模板片段' },
  { key: 'profiles', path: '/profiles', label: '订阅链接' },
  { key: 'settings', path: '/settings', label: '设置' },
];

function normalizePathname(pathname: string): string {
  if (pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function getTabFromPathname(pathname: string): TabKey | null {
  const normalized = normalizePathname(pathname);
  return NAV_ITEMS.find((item) => item.path === normalized)?.key ?? null;
}

function getPathForTab(tab: TabKey): string {
  return NAV_ITEMS.find((item) => item.key === tab)?.path ?? '/sources';
}

const REPO_URL = 'https://github.com/CRTHu/mihomo-sub';

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function AppFooter() {
  return (
    <footer className="py-5 text-center text-xs text-slate-400">
      <a
        href={REPO_URL}
        target="_blank"
        rel="noreferrer"
        className="hover:text-slate-600 hover:underline transition-colors"
      >
        @CRTHu
      </a>
      <span className="mx-1.5">·</span>
      <span className="font-mono tabular-nums">v{__APP_VERSION__}</span>
    </footer>
  );
}

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>(() => getTabFromPathname(window.location.pathname) ?? 'sources');
  const currentTabRef = useRef<TabKey>(tab);
  currentTabRef.current = tab;
  const initializedTabRef = useRef(false);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);
  const hasUnsavedRef = useRef(false);
  const [sources, setSources] = useState<SourceView[]>([]);
  const [ruleSets, setRuleSets] = useState<RuleSetView[]>([]);
  const [templates, setTemplates] = useState<TemplateView[]>([]);
  const [profiles, setProfiles] = useState<AppProfile[]>([]);
  const [subPath, setSubPath] = useState('/sub');
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const notify = useCallback((kind: 'success' | 'error' | 'info', text: string) => {
    setToast({ id: Date.now() + Math.random(), kind, text });
  }, []);

  const handleDirtyChange = useCallback((dirty: boolean) => {
    hasUnsavedRef.current = dirty;
    setHasUnsaved(dirty);
  }, []);

  // 登出或 401 会话过期时彻底清理内存中的业务数据与路径，防止下次登录复用旧状态或跳回无关页
  const resetSessionState = useCallback(
    (expired: boolean) => {
      initializedTabRef.current = false;
      setDataLoaded(false);
      handleDirtyChange(false);
      setSources([]);
      setRuleSets([]);
      setTemplates([]);
      setProfiles([]);
      setSubPath('/sub');
      setAuth({ needsSetup: false, authenticated: false });
      if (expired) {
        notify('error', '登录已过期，请重新登录');
      } else {
        setToast(null);
      }
      if (window.location.pathname !== '/') {
        window.history.replaceState(null, '', '/');
      }
    },
    [handleDirtyChange, notify],
  );

  const loadAuth = useCallback(async () => {
    setAuthError(null);
    try {
      const status = await apiRequest<AuthStatus>('/api/auth/status');
      setAuth(status);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '无法连接服务');
    }
  }, []);

  const loadAll = useCallback(async () => {
    const [sRes, rRes, tRes, pRes] = await Promise.all([
      apiRequest<{ items: SourceView[] }>('/api/sources'),
      apiRequest<{ items: RuleSetView[] }>('/api/rulesets'),
      apiRequest<{ items: TemplateView[] }>('/api/templates'),
      apiRequest<{ items: AppProfile[]; subPath: string }>('/api/profiles'),
    ]);
    setSources(sRes.items);
    setRuleSets(rRes.items);
    setTemplates(tRes.items);
    setProfiles(pRes.items);
    setSubPath(pRes.subPath);
    // 仅在首次登录后确定初始页：直达有效路径时保留，访问 / 或未知路径则按是否有订阅链接自动跳转
    if (!initializedTabRef.current) {
      initializedTabRef.current = true;
      const urlTab = getTabFromPathname(window.location.pathname);
      const targetTab: TabKey = urlTab ?? (pRes.items.length === 0 ? 'sources' : 'profiles');
      setTab(targetTab);
      const targetPath = getPathForTab(targetTab);
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, '', targetPath);
      }
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      resetSessionState(true);
    });
    void loadAuth();
    return () => setUnauthorizedHandler(null);
  }, [loadAuth, resetSessionState]);

  useEffect(() => {
    if (auth?.authenticated) {
      let active = true;
      loadAll()
        .catch((err) => {
          // 401 已由 unauthorizedHandler 统一提示登录过期，避免覆盖提示文案
          if (active && !(err instanceof ApiError && err.status === 401)) {
            notify('error', err instanceof Error ? err.message : '加载数据失败');
          }
        })
        .finally(() => {
          if (active) setDataLoaded(true);
        });
      return () => {
        active = false;
      };
    } else {
      initializedTabRef.current = false;
      setDataLoaded(false);
    }
  }, [auth?.authenticated, loadAll, notify]);

  const navigateTab = useCallback(
    (next: TabKey) => {
      if (next === currentTabRef.current) return;
      if (hasUnsavedRef.current && !window.confirm('当前页面有未保存修改，确定离开吗？')) {
        return;
      }
      handleDirtyChange(false);
      setTab(next);
      const nextPath = getPathForTab(next);
      if (window.location.pathname !== nextPath) {
        window.history.pushState(null, '', nextPath);
      }
    },
    [handleDirtyChange],
  );

  useEffect(() => {
    if (!hasUnsaved) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsaved]);

  useEffect(() => {
    const onPopState = () => {
      if (!auth?.authenticated || !initializedTabRef.current) return;
      const urlTab = getTabFromPathname(window.location.pathname);
      const nextTab = urlTab ?? (profiles.length === 0 ? 'sources' : 'profiles');
      if (nextTab === currentTabRef.current) {
        if (!urlTab) {
          window.history.replaceState(null, '', getPathForTab(nextTab));
        }
        return;
      }
      if (hasUnsavedRef.current && !window.confirm('当前页面有未保存修改，确定离开吗？')) {
        // 浏览器已切换地址栏，取消离开时把 URL 还原至当前页签路径
        window.history.pushState(null, '', getPathForTab(currentTabRef.current));
        return;
      }
      handleDirtyChange(false);
      setTab(nextTab);
      if (!urlTab) {
        window.history.replaceState(null, '', getPathForTab(nextTab));
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [auth?.authenticated, profiles.length, handleDirtyChange]);

  const handleLogout = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    resetSessionState(false);
  };

  if (!auth) {
    if (authError) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 p-4">
          <div className="card w-full max-w-sm space-y-4 p-6 text-center">
            <h1 className="text-base font-semibold text-slate-900">无法连接服务</h1>
            <p className="break-words text-sm text-red-600">{authError}</p>
            <button type="button" onClick={() => void loadAuth()} className="btn-primary text-xs">
              重试
            </button>
          </div>
          <ToastBanner toast={toast} onClose={() => setToast(null)} />
        </div>
      );
    }
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-slate-400">
        正在加载...
      </div>
    );
  }

  if (auth.needsSetup || !auth.authenticated) {
    return (
      <div className="flex min-h-screen flex-col bg-slate-50">
        <AuthPage
          needsSetup={auth.needsSetup}
          onSuccess={() => {
            setAuth({ needsSetup: false, authenticated: true });
          }}
        />
        <AppFooter />
        <ToastBanner toast={toast} onClose={() => setToast(null)} />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3">
          <span className="shrink-0 whitespace-nowrap text-base font-bold tracking-tight text-slate-900">
            mihomo-sub
          </span>

          <div className="flex shrink-0 items-center gap-2 md:order-3">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub 仓库"
              title="CRTHu/mihomo-sub"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
            >
              <GitHubIcon className="h-4.5 w-4.5" />
            </a>
            <button type="button" onClick={() => void handleLogout()} className="btn-secondary text-xs whitespace-nowrap">
              退出登录
            </button>
          </div>

          <nav className="-mx-1 flex w-full items-center gap-1 overflow-x-auto px-1 pb-0.5 md:order-2 md:mx-0 md:w-auto md:flex-1 md:overflow-visible md:px-0 md:pb-0">
            {NAV_ITEMS.map((item) => (
              <a
                key={item.key}
                href={item.path}
                aria-current={tab === item.key ? 'page' : undefined}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  navigateTab(item.key);
                }}
                className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-2 text-sm transition-colors md:px-3 md:py-1.5 ${
                  tab === item.key
                    ? 'bg-slate-900 font-medium text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {item.label}
              </a>
            ))}
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5">
        {!dataLoaded ? (
          <div className="py-16 text-center text-sm text-slate-400">正在加载数据...</div>
        ) : (
          <>
            {tab === 'profiles' && (
              <ProfilesPage
                profiles={profiles}
                sources={sources}
                ruleSets={ruleSets}
                templates={templates}
                subPath={subPath}
                onChanged={loadAll}
                notify={notify}
                onDirtyChange={handleDirtyChange}
              />
            )}
            {tab === 'sources' && (
              <SourcesPage sources={sources} onChanged={loadAll} notify={notify} />
            )}
            {tab === 'rulesets' && (
              <RuleSetsPage
                ruleSets={ruleSets}
                sources={sources}
                onChanged={loadAll}
                notify={notify}
                onDirtyChange={handleDirtyChange}
              />
            )}
            {tab === 'templates' && (
              <TemplatesPage
                templates={templates}
                sources={sources}
                ruleSets={ruleSets}
                onChanged={loadAll}
                notify={notify}
                onDirtyChange={handleDirtyChange}
              />
            )}
            {tab === 'settings' && (
              <SettingsPage
                subPath={subPath}
                onSubPathChanged={setSubPath}
                onRestored={loadAll}
                notify={notify}
              />
            )}
          </>
        )}
      </main>

      <AppFooter />

      <ToastBanner toast={toast} onClose={() => setToast(null)} />
    </div>
  );
}
