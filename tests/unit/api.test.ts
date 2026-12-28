import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError, apiRequest, setUnauthorizedHandler } from '../../src/web/api.ts';

function mockFetchOnce(impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('apiRequest 前端请求封装', () => {
  afterEach(() => {
    setUnauthorizedHandler(null);
    vi.unstubAllGlobals();
  });

  test('GET 请求不强加 Content-Type，携带 same-origin 并解析 JSON', async () => {
    const fetchMock = mockFetchOnce(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    );

    const data = await apiRequest<{ ok: boolean }>('/api/sources');
    expect(data).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/sources');
    expect(init?.credentials).toBe('same-origin');
    const headers = init?.headers as Headers;
    expect(headers.has('Content-Type')).toBe(false);
  });

  test('POST 带 body 默认补齐 application/json，且保留自定义 Content-Type 与其他请求头', async () => {
    const fetchMock = mockFetchOnce(async () =>
      new Response(JSON.stringify({ id: '1' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await apiRequest('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: 'demo' }),
    });
    const defaultHeaders = fetchMock.mock.calls[0]![1]?.headers as Headers;
    expect(defaultHeaders.get('Content-Type')).toBe('application/json');

    fetchMock.mockResolvedValueOnce(
      new Response('saved', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );
    const text = await apiRequest<string>('/api/backup', {
      method: 'POST',
      body: 'formatVersion: 1\n',
      headers: {
        'Content-Type': 'text/yaml',
        'X-Custom': 'keep-me',
      },
    });
    expect(text).toBe('saved');
    const customHeaders = fetchMock.mock.calls[1]![1]?.headers as Headers;
    expect(customHeaders.get('Content-Type')).toBe('text/yaml');
    expect(customHeaders.get('X-Custom')).toBe('keep-me');
  });

  test('401 仅在非 /api/auth/* 路径触发 unauthorizedHandler，未注册 handler 时安全抛错', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    mockFetchOnce(async () =>
      new Response(JSON.stringify({ error: '未登录' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiRequest('/api/sources')).rejects.toMatchObject({
      name: 'Error',
      status: 401,
      message: '未登录',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    mockFetchOnce(async () =>
      new Response(JSON.stringify({ error: '密码错误' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiRequest('/api/auth/login', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      status: 401,
      message: '密码错误',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    setUnauthorizedHandler(null);
    mockFetchOnce(async () => new Response('unauthorized', { status: 401 }));
    await expect(apiRequest('/api/profiles')).rejects.toBeInstanceOf(ApiError);
  });

  test('错误响应依次支持 JSON error、非 JSON 文本与空/坏载荷兜底提示', async () => {
    mockFetchOnce(async () =>
      new Response(JSON.stringify({ error: '校验失败' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiRequest('/api/test')).rejects.toThrow('校验失败');

    // JSON 缺 error 字段或内容损坏时回退到状态码提示
    mockFetchOnce(async () =>
      new Response(JSON.stringify({ detail: 'other' }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiRequest('/api/test')).rejects.toThrow('请求失败 (422)');

    mockFetchOnce(async () =>
      new Response('{bad-json', {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(apiRequest('/api/test')).rejects.toThrow('请求失败 (500)');

    mockFetchOnce(async () =>
      new Response('网关超时', {
        status: 504,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );
    await expect(apiRequest('/api/test')).rejects.toThrow('网关超时');

    mockFetchOnce(async () => new Response('', { status: 502 }));
    await expect(apiRequest('/api/test')).rejects.toThrow('请求失败 (502)');

    // 无 Content-Type 且 body 为 null 时兜底到状态码提示
    mockFetchOnce(async () => new Response(null, { status: 503 }));
    await expect(apiRequest('/api/test')).rejects.toThrow('请求失败 (503)');

    // text() 读取失败时同样兜底到状态码提示
    mockFetchOnce(async () => ({
      ok: false,
      status: 500,
      headers: new Headers(),
      text: async () => {
        throw new Error('stream broken');
      },
    }) as unknown as Response);
    await expect(apiRequest('/api/test')).rejects.toThrow('请求失败 (500)');
  });

  test('非 JSON 成功响应（含无 Content-Type）返回原始文本', async () => {
    mockFetchOnce(async () =>
      new Response('mixed-port: 7890\n', {
        status: 200,
        headers: { 'Content-Type': 'text/yaml; charset=utf-8' },
      }),
    );
    expect(await apiRequest<string>('/api/backup')).toBe('mixed-port: 7890\n');

    mockFetchOnce(async () => new Response('plain-ok', { status: 200 }));
    expect(await apiRequest<string>('/api/health')).toBe('plain-ok');
  });
});
