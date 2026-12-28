import { refreshRemoteSource } from './fetcher.ts';
import { AppError, type YamlStore } from './store.ts';

/**
 * 轻量后台定时刷新调度器：按各订阅源独立的 refreshIntervalMinutes 触发，
 * 在途请求去重统一交由 fetcher 层按 (store, sourceId) 维护。
 */
export class SourceScheduler {
  private readonly store: YamlStore;
  private readonly activeRuns = new Set<Promise<string[]>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tickIntervalMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(store: YamlStore, options?: { tickIntervalMs?: number; fetchImpl?: typeof fetch }) {
    this.store = store;
    this.tickIntervalMs = options?.tickIntervalMs ?? 60_000;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => {
        console.error('[mihomo-sub] scheduler tick failed:', err);
      });
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** 等待所有已启动的调度拉取周期结束（供优雅退出或测试清理调用） */
  async waitForIdle(): Promise<void> {
    while (this.activeRuns.size > 0) {
      await Promise.allSettled([...this.activeRuns]);
    }
  }

  async runOnce(nowMs: number = Date.now()): Promise<string[]> {
    const run = (async () => {
      const triggered: string[] = [];
      const sources = this.store.listSources();

      await Promise.all(
        sources.map(async (source) => {
          if (!source.enabled || source.type !== 'remote' || source.refreshIntervalMinutes <= 0) {
            return;
          }

          const lastMs = source.lastFetchedAt ? Date.parse(source.lastFetchedAt) : 0;
          if (source.lastFetchedAt && !Number.isFinite(lastMs)) {
            // 非法时间戳显式跳过并告警，避免被当作 0 触发高频盲目重试
            console.warn(
              `[mihomo-sub] scheduler skipped source with invalid lastFetchedAt: ${source.id} (${source.lastFetchedAt})`,
            );
            return;
          }
          const intervalMs = source.refreshIntervalMinutes * 60_000;
          if (lastMs > 0 && nowMs - lastMs < intervalMs) {
            return;
          }

          triggered.push(source.id);
          try {
            await refreshRemoteSource(this.store, source.id, this.fetchImpl);
          } catch (err) {
            // 订阅源在拉取期间被删除属预期竞态，其余异常显式记录避免 unhandledRejection
            if (err instanceof AppError && err.status === 404) {
              return;
            }
            console.error('[mihomo-sub] scheduler refresh failed:', source.id, err);
          }
        }),
      );

      return triggered;
    })();

    this.activeRuns.add(run);
    try {
      return await run;
    } finally {
      this.activeRuns.delete(run);
    }
  }
}
