import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { refreshRemoteSource } from '../../src/server/fetcher.ts';
import { SourceScheduler } from '../../src/server/scheduler.ts';
import { AppError, YamlStore } from '../../src/server/store.ts';

describe('SourceScheduler 定时调度生命周期', () => {
  let tempDir = '';
  let store: YamlStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-sched-'));
    store = new YamlStore(tempDir);
    await store.init();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test('start 幂等、定时触发到期拉取且 stop 干净停止', async () => {
    await store.createSource(
      {
        id: 'src_tick',
        name: '定时测试源',
        type: 'remote',
        url: 'https://example.com/sub.yaml',
        userAgent: 'clash-verge/v2.6.0',
        fetchTimeoutSeconds: 5,
        refreshIntervalMinutes: 1,
        enabled: true,
        proxyCount: 0,
        hasTemplateCandidate: false,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      undefined,
    );

    let hits = 0;
    const mockFetch = (async () => {
      hits += 1;
      return new Response(
        'proxies:\n  - name: HK\n    type: ss\n    server: hk.example.com\n    port: 443\n',
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const scheduler = new SourceScheduler(store, {
      tickIntervalMs: 25,
      fetchImpl: mockFetch,
    });
    try {
      scheduler.start();
      // 重复调用 start 不应创建第二个定时器
      scheduler.start();
      // 等待首次定时触发及磁盘落盘完成，避免在途异步写入与断言/清理竞态
      await vi.waitFor(
        () => {
          expect(hits).toBeGreaterThanOrEqual(1);
          expect(store.getSource('src_tick')?.proxyCount).toBe(1);
        },
        { timeout: 3000, interval: 20 },
      );
      scheduler.stop();
      const hitsAfterStop = hits;

      // 重复 stop 幂等且停止后不再触发
      scheduler.stop();
      await new Promise((r) => setTimeout(r, 80));
      expect(hits).toBe(hitsAfterStop);
    } finally {
      scheduler.stop();
    }
  });

  test('P0-2 runOnce 忽略拉取途中被删除的 404，并捕获记录其他异常', async () => {
    await store.createSource({
      id: 'src_del',
      name: '途中删除源',
      type: 'remote',
      url: 'https://example.com/del.yaml',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 1,
      enabled: true,
      proxyCount: 0,
      hasTemplateCandidate: false,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const delFetch = (async () => {
      await store.deleteSource('src_del');
      return new Response(
        'proxies:\n  - name: HK\n    type: ss\n    server: hk.example.com\n    port: 443\n',
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const delScheduler = new SourceScheduler(store, { fetchImpl: delFetch });
      await expect(delScheduler.runOnce()).resolves.toEqual(['src_del']);
      expect(errSpy).not.toHaveBeenCalled();

      // 非 404 异常必须被捕获并记录，避免定时任务产生 unhandledRejection
      await store.createSource({
        id: 'src_boom',
        name: '异常源',
        type: 'remote',
        url: 'https://example.com/boom.yaml',
        fetchTimeoutSeconds: 5,
        refreshIntervalMinutes: 1,
        enabled: true,
        proxyCount: 0,
        hasTemplateCandidate: false,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const updateSpy = vi.spyOn(store, 'updateSource').mockRejectedValue(new AppError(500, 'disk boom'));
      const boomFetch = (async () =>
        new Response(
          'proxies:\n  - name: HK\n    type: ss\n    server: hk.example.com\n    port: 443\n',
          { status: 200 },
        )) as unknown as typeof fetch;
      const boomScheduler = new SourceScheduler(store, { fetchImpl: boomFetch });
      try {
        await expect(boomScheduler.runOnce()).resolves.toEqual(['src_boom']);
        expect(errSpy).toHaveBeenCalledTimes(1);
      } finally {
        updateSpy.mockRestore();
      }
    } finally {
      errSpy.mockRestore();
    }
  });

  test('P1-7 调度器与手动刷新共享同一在途请求', async () => {
    await store.createSource({
      id: 'src_shared',
      name: '共享拉取源',
      type: 'remote',
      url: 'https://example.com/shared.yaml',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 1,
      enabled: true,
      proxyCount: 0,
      hasTemplateCandidate: false,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let hits = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetch = (async () => {
      hits += 1;
      await gate;
      return new Response(
        'proxies:\n  - name: HK\n    type: ss\n    server: hk.example.com\n    port: 443\n',
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const scheduler = new SourceScheduler(store, { fetchImpl: slowFetch });
    const manualPromise = refreshRemoteSource(store, 'src_shared', slowFetch);
    const tickPromise = scheduler.runOnce();
    release();
    const [manualRes] = await Promise.all([manualPromise, tickPromise]);
    expect(hits).toBe(1);
    expect(manualRes.ok).toBe(true);
    expect(store.getSource('src_shared')?.version).toBe(2);
  });

  test('P3-2/P2-7 非法 lastFetchedAt 显式跳过不盲目重试，waitForIdle 等待在途 tick 收尾', async () => {
    await store.createSource({
      id: 'src_bad_ts',
      name: '损坏时间戳源',
      type: 'remote',
      url: 'https://example.com/bad-ts.yaml',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 1,
      lastFetchedAt: 'not-a-valid-date',
      enabled: true,
      proxyCount: 0,
      hasTemplateCandidate: false,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await store.createSource({
      id: 'src_idle',
      name: '排空测试源',
      type: 'remote',
      url: 'https://example.com/idle.yaml',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 1,
      enabled: true,
      proxyCount: 0,
      hasTemplateCandidate: false,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let finished = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchSpy = (async () => {
      await gate;
      finished = true;
      return new Response(
        'proxies:\n  - name: HK\n    type: ss\n    server: hk.example.com\n    port: 443\n',
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const scheduler = new SourceScheduler(store, { fetchImpl: fetchSpy });
      const runPromise = scheduler.runOnce();
      let idleResolved = false;
      const idlePromise = scheduler.waitForIdle().then(() => {
        idleResolved = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(idleResolved).toBe(false);
      release();
      const triggered = await runPromise;
      await idlePromise;
      expect(finished).toBe(true);
      expect(idleResolved).toBe(true);
      expect(triggered).toEqual(['src_idle']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
