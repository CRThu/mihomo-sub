import { extractMihomoSections, parseYamlObject } from '../shared/yaml.ts';
import {
  DEFAULT_FETCH_TIMEOUT_SECONDS,
  DEFAULT_USER_AGENT,
  type SourceMeta,
  type TemplateSlot,
} from '../shared/schema.ts';
import { AppError, type YamlStore } from './store.ts';

export function validateRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(400, `订阅 URL 格式无效：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(400, `仅支持 http / https 订阅链接，不支持协议：${parsed.protocol}`);
  }
  return parsed;
}

export interface FetchSourceResult {
  source: SourceMeta;
  ok: boolean;
  error?: string;
}

// 按 store 实例隔离在途拉取表，使手动刷新与定时任务复用同一 Promise 且隔离测试实例
const inFlightByStore = new WeakMap<YamlStore, Map<string, Promise<FetchSourceResult>>>();

function getStoreInFlightMap(store: YamlStore): Map<string, Promise<FetchSourceResult>> {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map();
    inFlightByStore.set(store, map);
  }
  return map;
}

export const MAX_UPSTREAM_BYTES = 20 * 1024 * 1024;
const SKIPPED_STALE_FETCH_ERROR = '订阅源在拉取期间已修改或停用，已跳过本次结果';

function formatUpstreamSizeLimitError(maxBytes: number): Error {
  return new Error(`上游响应体过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
}

/** 按 UTF-8 字节流式读取上游响应体，超过上限立即中断连接，避免恶意大包打爆内存 */
async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number = MAX_UPSTREAM_BYTES,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length')?.trim();
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw formatUpstreamSizeLimitError(maxBytes);
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw formatUpstreamSizeLimitError(maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw formatUpstreamSizeLimitError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

/**
 * 拉取远程订阅源并先做完整 YAML + proxies 校验。
 * 校验失败时绝不覆盖上一次成功缓存，只显式记录 lastError 供管理台与下发策略判断。
 */
export async function refreshRemoteSource(
  store: YamlStore,
  sourceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchSourceResult> {
  const inFlight = getStoreInFlightMap(store);
  const existing = inFlight.get(sourceId);
  if (existing) {
    return existing;
  }

  const current = store.getSource(sourceId);
  if (!current) {
    throw new AppError(404, `订阅源不存在：${sourceId}`);
  }
  if (current.type !== 'remote' || !current.url) {
    throw new AppError(400, `订阅源「${current.name}」不是远程订阅，无法拉取更新`);
  }

  const expectedUrl = current.url;
  const parsedUrl = validateRemoteUrl(expectedUrl);
  const userAgent = current.userAgent?.trim() || DEFAULT_USER_AGENT;
  const timeoutSeconds = current.fetchTimeoutSeconds ?? DEFAULT_FETCH_TIMEOUT_SECONDS;
  const timeoutMs = timeoutSeconds * 1000;
  const attemptedAt = new Date().toISOString();

  const task = (async (): Promise<FetchSourceResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(parsedUrl.toString(), {
        method: 'GET',
        headers: { 'User-Agent': userAgent },
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`上游返回 HTTP ${response.status} ${response.statusText}`.trim());
      }
      const text = await readResponseTextWithLimit(response, MAX_UPSTREAM_BYTES);
      const extracted = extractMihomoSections(parseYamlObject(text));
      const userInfo = response.headers.get('subscription-userinfo')?.trim() || undefined;
      const now = new Date().toISOString();

      let skipped = false;
      const updated = await store.updateSource(
        sourceId,
        (prev) => ({
          ...prev,
          proxyCount: extracted.proxies.length,
          hasTemplateCandidate: Object.keys(extracted.sections).length > 0,
          detectedSlots: Object.keys(extracted.sections) as TemplateSlot[],
          lastFetchedAt: attemptedAt,
          lastSuccessAt: now,
          lastError: undefined,
          userInfo,
          version: prev.version + 1,
          updatedAt: now,
        }),
        text,
        {
          // 拉取途中若 URL 被修改或源被停用，放弃写回以免旧响应覆盖新配置
          shouldCommit: (prev) => {
            if (prev.url !== expectedUrl || !prev.enabled) {
              skipped = true;
              return false;
            }
            return true;
          },
        },
      );
      if (skipped) {
        return { source: updated, ok: false, error: SKIPPED_STALE_FETCH_ERROR };
      }
      return { source: updated, ok: true };
    } catch (err) {
      const errorMsg =
        err instanceof Error && err.name === 'AbortError'
          ? `拉取超时（>${timeoutSeconds}s）`
          : err instanceof Error
            ? err.message
            : String(err);

      let skipped = false;
      const updated = await store.updateSource(
        sourceId,
        (prev) => ({
          ...prev,
          lastFetchedAt: attemptedAt,
          lastError: errorMsg,
          updatedAt: attemptedAt,
        }),
        undefined,
        {
          shouldCommit: (prev) => {
            if (prev.url !== expectedUrl || !prev.enabled) {
              skipped = true;
              return false;
            }
            return true;
          },
        },
      );
      if (skipped) {
        return { source: updated, ok: false, error: SKIPPED_STALE_FETCH_ERROR };
      }
      return { source: updated, ok: false, error: errorMsg };
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    if (inFlight.get(sourceId) === task) {
      inFlight.delete(sourceId);
    }
  });

  inFlight.set(sourceId, task);
  return task;
}
