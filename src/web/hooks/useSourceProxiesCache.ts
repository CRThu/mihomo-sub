import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api.ts';
import type { ProxyObject } from '../../shared/schema.ts';
import type { SourceDetailResponse, SourceView } from '../types.ts';

export type SourceProxyCache = Record<string, { version: number; proxies: ProxyObject[] }>;

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError';
}

/**
 * 按 source.version 缓存解析后的原始节点，供订阅链接与节点规则页共享零延迟实时预览。
 */
export function useSourceProxiesCache(
  sourceIds: string[],
  sources: SourceView[],
  onError: (message: string) => void,
): { proxyCache: SourceProxyCache; loading: boolean } {
  const [proxyCache, setProxyCache] = useState<SourceProxyCache>({});
  const [loading, setLoading] = useState(false);
  const proxyCacheRef = useRef(proxyCache);
  proxyCacheRef.current = proxyCache;
  // 记录已失败的 (sourceId -> version)，避免无关的 sources 列表刷新触发死循环重试与重复弹错
  const failedVersionsRef = useRef<Map<string, number>>(new Map());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // 以 ID 字符串作为依赖，避免调用方每次渲染传新数组导致重复触发
  const idsKey = sourceIds.join('\0');

  useEffect(() => {
    // 清理已删除或版本已更新的失败记录，保证源刷新恢复后能立即重新拉取
    const sourceMap = new Map(sources.map((s) => [s.id, s]));
    for (const [id, version] of failedVersionsRef.current) {
      const current = sourceMap.get(id);
      if (!current || current.version !== version) {
        failedVersionsRef.current.delete(id);
      }
    }

    // 同步剔除已删除源的缓存节点，避免大订阅 YAML 在内存中长期残留
    setProxyCache((prev) => {
      let changed = false;
      const next: SourceProxyCache = {};
      for (const [id, entry] of Object.entries(prev)) {
        if (sourceMap.has(id)) {
          next[id] = entry;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    if (!idsKey) {
      setLoading(false);
      return;
    }
    // 停用源不参与节点预览与下发输出，跳过拉取以减少无效请求与内存占用
    const needed = idsKey
      .split('\0')
      .map((id) => sourceMap.get(id))
      .filter((s): s is SourceView => Boolean(s))
      .filter((s) => s.enabled)
      .filter((s) => {
        const cached = proxyCacheRef.current[s.id];
        if (cached && cached.version === s.version) return false;
        if (failedVersionsRef.current.get(s.id) === s.version) return false;
        return true;
      });

    if (needed.length === 0) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);

    Promise.allSettled(
      needed.map(async (s) => {
        const detail = await apiRequest<SourceDetailResponse>(
          `/api/sources/${s.id}?include=proxies`,
          { signal: controller.signal },
        );
        return { id: s.id, version: s.version, proxies: detail.proxies ?? [] };
      }),
    )
      .then((settled) => {
        if (cancelled || controller.signal.aborted) return;
        const fulfilled: Array<{ id: string; version: number; proxies: ProxyObject[] }> = [];
        const errors: string[] = [];
        for (let i = 0; i < settled.length; i += 1) {
          const outcome = settled[i]!;
          const target = needed[i]!;
          if (outcome.status === 'fulfilled') {
            failedVersionsRef.current.delete(target.id);
            fulfilled.push(outcome.value);
          } else {
            if (isAbortError(outcome.reason)) continue;
            failedVersionsRef.current.set(target.id, target.version);
            errors.push(outcome.reason instanceof Error ? outcome.reason.message : '加载订阅源节点失败');
          }
        }
        // 部分成功时立即提交已获取节点，防止单个故障源拖垮兄弟源预览
        if (fulfilled.length > 0) {
          setProxyCache((prev) => {
            const next = { ...prev };
            for (const r of fulfilled) {
              next[r.id] = { version: r.version, proxies: r.proxies };
            }
            return next;
          });
        }
        if (errors.length > 0) {
          onErrorRef.current([...new Set(errors)].join('；'));
        }
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [idsKey, sources]);

  return { proxyCache, loading };
}
