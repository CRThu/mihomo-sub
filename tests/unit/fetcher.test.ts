import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_USER_AGENT } from '../../src/shared/schema.ts';
import { MAX_UPSTREAM_BYTES, refreshRemoteSource, validateRemoteUrl } from '../../src/server/fetcher.ts';
import { AppError, YamlStore } from '../../src/server/store.ts';

const VALID_YAML_V1 = `
proxies:
  - name: 香港 01
    type: ss
    server: hk1.example.com
    port: 8388
`;

const VALID_YAML_V2 = `
proxies:
  - name: 日本 02
    type: vless
    server: jp2.example.com
    port: 443
`;

function asFetch(fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
  return fn as unknown as typeof fetch;
}

describe('refreshRemoteSource 远程拉取与失败保护', () => {
  let tempDir = '';
  let store: YamlStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-fetch-'));
    store = new YamlStore(tempDir);
    await store.init();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function createRemote(id: string, timeoutSeconds = 5) {
    const now = new Date().toISOString();
    return store.createSource({
      id,
      name: '测试机场',
      type: 'remote',
      url: 'https://example.com/sub.yaml',
      userAgent: 'clash-verge/v2.6.0',
      fetchTimeoutSeconds: timeoutSeconds,
      refreshIntervalMinutes: 60,
      enabled: true,
      proxyCount: 0,
      version: 1,
      hasTemplateCandidate: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  test('首次拉取失败：无缓存且 lastSuccessAt 保持为空，显式记录 lastError', async () => {
    await createRemote('src_never_ok');
    const mockFetch = asFetch(async () =>
      new Response('upstream down', { status: 503, statusText: 'Service Unavailable' }));

    const result = await refreshRemoteSource(store, 'src_never_ok', mockFetch);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTP 503');
    expect(result.source.lastError).toContain('HTTP 503');
    expect(result.source.lastSuccessAt).toBeUndefined();
    expect(result.source.lastFetchedAt).toBeDefined();
    expect(result.source.proxyCount).toBe(0);
    expect(await store.getSourceRawYaml('src_never_ok')).toBeNull();
  });

  test('成功后遇 HTTP 503 / 非法 YAML / 网络异常 / 超时：保留旧缓存、lastSuccessAt 与 version', async () => {
    await createRemote('src_fallback', 1);

    const okFetch = asFetch(async () =>
      new Response(VALID_YAML_V1, {
        status: 200,
        headers: { 'Subscription-Userinfo': 'upload=10; download=20; total=100' },
      }));
    const first = await refreshRemoteSource(store, 'src_fallback', okFetch);
    expect(first.ok).toBe(true);
    expect(first.source.proxyCount).toBe(1);
    expect(first.source.detectedSlots).toEqual([]);
    expect(first.source.lastSuccessAt).toBeDefined();
    expect(first.source.lastError).toBeUndefined();
    const initialSuccessAt = first.source.lastSuccessAt;
    const initialVersion = first.source.version;

    const failureCases: Array<{ label: string; impl: typeof fetch; expectText: string }> = [
      {
        label: 'HTTP 503',
        impl: asFetch(async () => new Response('boom', { status: 503 })),
        expectText: 'HTTP 503',
      },
      {
        label: '非法 HTML',
        impl: asFetch(async () => new Response('<html>blocked</html>', { status: 200 })),
        expectText: 'YAML',
      },
      {
        label: '网络异常',
        impl: asFetch(async () => {
          throw new Error('ECONNRESET');
        }),
        expectText: 'ECONNRESET',
      },
      {
        label: '拉取超时',
        impl: asFetch(async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const abortErr = new Error('aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          })),
        expectText: '拉取超时（>1s）',
      },
    ];

    for (const tc of failureCases) {
      const failed = await refreshRemoteSource(store, 'src_fallback', tc.impl);
      expect(failed.ok, tc.label).toBe(false);
      expect(failed.error, tc.label).toContain(tc.expectText);
      expect(failed.source.lastError, tc.label).toContain(tc.expectText);
      expect(failed.source.lastSuccessAt, tc.label).toBe(initialSuccessAt);
      expect(failed.source.version, tc.label).toBe(initialVersion);
      expect(failed.source.proxyCount, tc.label).toBe(1);
      expect(failed.source.userInfo, tc.label).toBe('upload=10; download=20; total=100');
      expect(await store.getSourceRawYaml('src_fallback'), tc.label).toBe(VALID_YAML_V1);
    }

    // 恢复正常后清除 lastError 并刷新缓存与版本
    const recoverFetch = asFetch(async () =>
      new Response(VALID_YAML_V2, {
        status: 200,
        headers: { 'Subscription-Userinfo': 'upload=30; download=40; total=100' },
      }));
    const recovered = await refreshRemoteSource(store, 'src_fallback', recoverFetch);
    expect(recovered.ok).toBe(true);
    expect(recovered.source.lastError).toBeUndefined();
    expect(recovered.source.version).toBe(initialVersion + 1);
    expect(recovered.source.userInfo).toBe('upload=30; download=40; total=100');
    expect(await store.getSourceRawYaml('src_fallback')).toBe(VALID_YAML_V2);
  });

  test('非法 URL / 不支持协议 / 本地源 / 不存在源均显式报错', async () => {
    const now = new Date().toISOString();
    await store.createSource({
      id: 'src_bad_url',
      name: '坏URL',
      type: 'remote',
      url: 'not-a-url',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 0,
      enabled: true,
      proxyCount: 0,
      version: 1,
      hasTemplateCandidate: false,
      createdAt: now,
      updatedAt: now,
    });
    await store.createSource({
      id: 'src_ftp',
      name: 'FTP源',
      type: 'remote',
      url: 'ftp://example.com/sub.yaml',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 0,
      enabled: true,
      proxyCount: 0,
      version: 1,
      hasTemplateCandidate: false,
      createdAt: now,
      updatedAt: now,
    });
    await store.createSource(
      {
        id: 'src_local',
        name: '本地源',
        type: 'local',
        fetchTimeoutSeconds: 5,
        refreshIntervalMinutes: 0,
        enabled: true,
        proxyCount: 0,
        version: 1,
        hasTemplateCandidate: false,
        createdAt: now,
        updatedAt: now,
      },
      VALID_YAML_V1,
    );

    await expect(refreshRemoteSource(store, 'src_missing')).rejects.toThrow('不存在');
    await expect(refreshRemoteSource(store, 'src_local')).rejects.toThrow('不是远程订阅');
    await expect(refreshRemoteSource(store, 'src_bad_url')).rejects.toThrow('格式无效');
    await expect(refreshRemoteSource(store, 'src_ftp')).rejects.toThrow('仅支持 http / https');
  });

  test('空白 User-Agent 回退默认值，无/空白 userinfo 归一化为 undefined，非 Error 异常转为字符串', async () => {
    const now = new Date().toISOString();
    await store.createSource({
      id: 'src_default_ua',
      name: '默认UA源',
      type: 'remote',
      url: 'https://example.com/default.yaml',
      userAgent: '   ',
      fetchTimeoutSeconds: 5,
      refreshIntervalMinutes: 0,
      enabled: true,
      proxyCount: 0,
      version: 1,
      hasTemplateCandidate: false,
      createdAt: now,
      updatedAt: now,
    });

    let seenUserAgent = '';
    const okFetch = asFetch(async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenUserAgent = headers.get('User-Agent') ?? '';
      return new Response(VALID_YAML_V1, {
        status: 200,
        headers: { 'Subscription-Userinfo': '   ' },
      });
    });

    const okRes = await refreshRemoteSource(store, 'src_default_ua', okFetch);
    expect(okRes.ok).toBe(true);
    expect(seenUserAgent).toBe(DEFAULT_USER_AGENT);
    expect(okRes.source.userInfo).toBeUndefined();

    const nonErrorFetch = asFetch(async () => {
      throw 'raw socket hangup';
    });
    const failRes = await refreshRemoteSource(store, 'src_default_ua', nonErrorFetch);
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toBe('raw socket hangup');
    expect(failRes.source.lastError).toBe('raw socket hangup');
  });

  test('P1-7 同一 store 并发拉取去重，且不同 store 实例相互隔离', async () => {
    await createRemote('src_dedup');
    const otherDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-fetch-other-'));
    try {
      const otherStore = new YamlStore(otherDir);
      await otherStore.init();
      const now = new Date().toISOString();
      await otherStore.createSource({
        id: 'src_dedup',
        name: '隔离测试源',
        type: 'remote',
        url: 'https://example.com/other.yaml',
        fetchTimeoutSeconds: 5,
        refreshIntervalMinutes: 60,
        enabled: true,
        proxyCount: 0,
        version: 1,
        hasTemplateCandidate: false,
        createdAt: now,
        updatedAt: now,
      });

      let hits = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const mockFetch = asFetch(async () => {
        hits += 1;
        await gate;
        return new Response(VALID_YAML_V1, { status: 200 });
      });

      const p1 = refreshRemoteSource(store, 'src_dedup', mockFetch);
      const p2 = refreshRemoteSource(store, 'src_dedup', mockFetch);
      const pOther = refreshRemoteSource(otherStore, 'src_dedup', mockFetch);
      release();
      const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
      expect(hits).toBe(2);
      expect(r1.ok && r2.ok && rOther.ok).toBe(true);
      expect(r1).toEqual(r2);
      expect(store.getSource('src_dedup')?.version).toBe(2);
      expect(otherStore.getSource('src_dedup')?.version).toBe(2);
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  test('P1-7 拉取期间修改 URL 或停用源：成功与失败结果均跳过写回', async () => {
    await createRemote('src_race_ok');
    await store.updateSource(
      'src_race_ok',
      (prev) => ({ ...prev, proxyCount: 1, version: 2 }),
      VALID_YAML_V1,
    );

    // 1. 拉取成功期间修改 URL
    const editUrlOkFetch = asFetch(async () => {
      await store.updateSource('src_race_ok', (prev) => ({
        ...prev,
        url: 'https://example.com/new.yaml',
        version: prev.version + 1,
      }));
      return new Response(VALID_YAML_V2, { status: 200 });
    });
    const res1 = await refreshRemoteSource(store, 'src_race_ok', editUrlOkFetch);
    expect(res1.ok).toBe(false);
    expect(res1.error).toContain('跳过');
    expect(res1.source.url).toBe('https://example.com/new.yaml');
    expect(res1.source.version).toBe(3);
    expect(res1.source.lastError).toBeUndefined();
    expect(await store.getSourceRawYaml('src_race_ok')).toBe(VALID_YAML_V1);

    // 2. 拉取失败期间停用源
    const disableFailFetch = asFetch(async () => {
      await store.updateSource('src_race_ok', (prev) => ({
        ...prev,
        enabled: false,
        version: prev.version + 1,
      }));
      return new Response('boom', { status: 503 });
    });
    const res2 = await refreshRemoteSource(store, 'src_race_ok', disableFailFetch);
    expect(res2.ok).toBe(false);
    expect(res2.error).toContain('跳过');
    expect(res2.source.enabled).toBe(false);
    expect(res2.source.lastError).toBeUndefined();
    expect(res2.source.version).toBe(4);
    expect(await store.getSourceRawYaml('src_race_ok')).toBe(VALID_YAML_V1);
  });

  test('P1-2 限制上游响应体字节上限（Content-Length 与流式分块）并在失败响应时取消流', async () => {
    await createRemote('src_limit');

    // 1. Content-Length 超限：提前拦截并 cancel body
    let clCanceled = false;
    const clBody = new ReadableStream<Uint8Array>({
      cancel() {
        clCanceled = true;
      },
    });
    const clFetch = asFetch(async () =>
      new Response(clBody, {
        status: 200,
        headers: { 'Content-Length': String(MAX_UPSTREAM_BYTES + 1) },
      }));
    const clRes = await refreshRemoteSource(store, 'src_limit', clFetch);
    expect(clRes.ok).toBe(false);
    expect(clRes.error).toContain('上游响应体过大');
    expect(clCanceled).toBe(true);

    // 2. 无 Content-Length 的流式分块超限：读到超限立即中断并 cancel
    let streamCanceled = false;
    let chunkCount = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024).fill(0x20);
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunkCount += 1;
        controller.enqueue(chunk);
        if (chunkCount >= 10) controller.close();
      },
      cancel() {
        streamCanceled = true;
      },
    });
    const streamFetch = asFetch(async () => new Response(hugeStream, { status: 200 }));
    const streamRes = await refreshRemoteSource(store, 'src_limit', streamFetch);
    expect(streamRes.ok).toBe(false);
    expect(streamRes.error).toContain('上游响应体过大');
    expect(streamCanceled).toBe(true);
    expect(chunkCount).toBeLessThan(10);

    // 3. !response.ok 时主动取消响应体释放连接
    let errCanceled = false;
    const errBody = new ReadableStream<Uint8Array>({
      cancel() {
        errCanceled = true;
      },
    });
    const errFetch = asFetch(async () => new Response(errBody, { status: 502, statusText: 'Bad Gateway' }));
    const errRes = await refreshRemoteSource(store, 'src_limit', errFetch);
    expect(errRes.ok).toBe(false);
    expect(errRes.error).toContain('HTTP 502');
    expect(errCanceled).toBe(true);

    // 4. response.body === null 回退路径按 UTF-8 字节长度校验
    const nullBodyFetch = asFetch(async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        body: null,
        text: async () => '中'.repeat(Math.ceil(MAX_UPSTREAM_BYTES / 3) + 10),
      }) as unknown as Response);
    const nullBodyRes = await refreshRemoteSource(store, 'src_limit', nullBodyFetch);
    expect(nullBodyRes.ok).toBe(false);
    expect(nullBodyRes.error).toContain('上游响应体过大');
  });

  test('validateRemoteUrl 仅放行 http/https 并对非法 URL/协议抛 400 AppError', () => {
    expect(validateRemoteUrl('https://example.com/sub.yaml').protocol).toBe('https:');
    expect(validateRemoteUrl('http://127.0.0.1:8080/sub').protocol).toBe('http:');
    for (const [raw, expectedMsg] of [
      ['not-a-url', '格式无效'],
      ['ftp://example.com/sub', '仅支持 http / https'],
    ] as const) {
      let caught: unknown;
      try {
        validateRemoteUrl(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).status).toBe(400);
      expect((caught as AppError).message).toContain(expectedMsg);
    }
  });
});
