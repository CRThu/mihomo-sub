import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createApp, getClientIp, isPrivateOrLoopbackIp, normalizeSubPath } from '../../src/server/app.ts';
import * as authMod from '../../src/server/auth.ts';
import { SourceScheduler } from '../../src/server/scheduler.ts';
import { YamlStore } from '../../src/server/store.ts';
import { createEmptyNodeRule } from '../../src/shared/schema.ts';
import { parseYamlObject } from '../../src/shared/yaml.ts';

const UPSTREAM_YAML = `
proxies:
  - name: 香港 01
    type: ss
    server: hk1.example.com
    port: 8388
    cipher: aes-128-gcm
    password: "00123"
  - name: 剩余流量：50GB
    type: ss
    server: info.example.com
    port: 80
  - name: 日本 01
    type: vless
    server: jp1.example.com
    port: 443
`;

const LOCAL_FULL_YAML = `
mixed-port: 7890
mode: rule
dns:
  enable: true
  enhanced-mode: fake-ip
tun:
  enable: true
  stack: system
proxies:
  - name: 自建新加坡
    type: trojan
    server: sg.example.com
    port: 443
proxy-groups:
  - name: 节点选择
    type: select
    proxies:
      - $ALL
      - DIRECT
rules:
  - GEOIP,CN,DIRECT
  - MATCH,节点选择
`;

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie');
  if (!raw) throw new Error('响应缺少 set-cookie');
  return raw.split(';')[0]!;
}

describe('服务端集成测试（真实 YAML 存储 + 模拟上游 + 多订阅复用）', () => {
  let tempDir = '';
  let mockUpstream: http.Server;
  let upstreamPort = 0;
  let upstreamMode: 'ok' | 'fail' | 'invalid-html' = 'ok';
  let upstreamHits = 0;
  let lastUpstreamUa: string | null = null;
  let upstreamDelayMs = 0;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-int-'));
    upstreamMode = 'ok';
    upstreamHits = 0;
    lastUpstreamUa = null;
    upstreamDelayMs = 0;
    mockUpstream = http.createServer((req, res) => {
      upstreamHits += 1;
      lastUpstreamUa = req.headers['user-agent'] ?? null;
      const respond = () => {
        if (res.writableEnded || res.destroyed) return;
        if (upstreamMode === 'fail') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('boom');
          return;
        }
        if (upstreamMode === 'invalid-html') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>challenge</html>');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/yaml',
          'Subscription-Userinfo': 'upload=100; download=200; total=1000; expire=1900000000',
        });
        res.end(UPSTREAM_YAML);
      };
      if (upstreamDelayMs > 0) {
        setTimeout(respond, upstreamDelayMs).unref();
      } else {
        respond();
      }
    });
    await new Promise<void>((resolve, reject) => {
      mockUpstream.once('error', reject);
      mockUpstream.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockUpstream.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('模拟上游未能绑定 TCP 端口');
    }
    upstreamPort = addr.port;
  });

  afterEach(async () => {
    // 强制断开 keep-alive 连接，避免关闭测试 HTTP 服务时挂起
    mockUpstream.closeAllConnections?.();
    await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  test('完整生命周期：鉴权、共享缓存、规则复用、指纹失效、引用保护、失败策略与重启持久化', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    // 1. 健康检查公开，管理接口未初始化时返回 401
    expect((await app.request('/api/health')).status).toBe(200);
    expect((await app.request('/api/sources')).status).toBe(401);

    // 2. 初始化管理员密码，且不允许重复 setup
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(setupRes.status).toBe(200);
    let cookie = extractCookie(setupRes);

    const dupSetupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'another-password' }),
    });
    expect(dupSetupRes.status).toBe(403);

    const authedJson = async (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 3. 创建远程订阅源与本地完整 Clash Verge YAML 源（默认 UA/超时归源管理，/api/settings 仅管理 subPath）
    const initSettings = (await (await authedJson('/api/settings', 'GET')).json()) as {
      subPath: string;
    };
    expect(initSettings).toEqual({ subPath: '/sub' });
    const remoteRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '主机场',
      url: `http://127.0.0.1:${upstreamPort}/sub`,
      refreshIntervalMinutes: 60,
      fetchTimeoutSeconds: 8,
      fetchNow: true,
    });
    expect(remoteRes.status).toBe(201);
    const remoteData = (await remoteRes.json()) as {
      item: { id: string; proxyCount: number; userAgent?: string; fetchTimeoutSeconds: number };
      fetchOk: boolean;
    };
    expect(remoteData.fetchOk).toBe(true);
    expect(remoteData.item.proxyCount).toBe(3);
    expect(remoteData.item.userAgent).toBe('clash-verge/v2.6.0');
    expect(remoteData.item.fetchTimeoutSeconds).toBe(8);
    expect(lastUpstreamUa).toBe('clash-verge/v2.6.0');
    expect(upstreamHits).toBe(1);

    const localRes = await authedJson('/api/sources', 'POST', {
      type: 'local',
      name: '自建',
      rawYaml: LOCAL_FULL_YAML,
    });
    expect(localRes.status).toBe(201);
    const localData = (await localRes.json()) as {
      item: { id: string; detectedSlots?: string[] };
      detectedSlots: string[];
    };
    expect(localData.detectedSlots).toContain('proxy-groups');
    expect(localData.detectedSlots).toContain('tun');
    expect(localData.item.detectedSlots).toEqual(localData.detectedSlots);

    // 按需 include 查询分支 + 非法参数拦截 + 无参向后兼容
    const onlyProxiesRes = await authedJson(`/api/sources/${localData.item.id}?include=proxies`, 'GET');
    expect(onlyProxiesRes.status).toBe(200);
    const onlyProxies = (await onlyProxiesRes.json()) as Record<string, unknown>;
    expect(Array.isArray(onlyProxies.proxies)).toBe(true);
    expect('rawYaml' in onlyProxies).toBe(false);
    expect('detectedSlots' in onlyProxies).toBe(false);

    const onlyRawRes = await authedJson(`/api/sources/${localData.item.id}?include=raw`, 'GET');
    expect(onlyRawRes.status).toBe(200);
    const onlyRaw = (await onlyRawRes.json()) as Record<string, unknown>;
    expect(typeof onlyRaw.rawYaml).toBe('string');
    expect('proxies' in onlyRaw).toBe(false);
    expect('detectedSlots' in onlyRaw).toBe(false);

    const onlySlotsRes = await authedJson(`/api/sources/${localData.item.id}?include=slots`, 'GET');
    expect(onlySlotsRes.status).toBe(200);
    const onlySlots = (await onlySlotsRes.json()) as Record<string, unknown>;
    expect(Array.isArray(onlySlots.detectedSlots)).toBe(true);
    expect('proxies' in onlySlots).toBe(false);
    expect('rawYaml' in onlySlots).toBe(false);

    const fullRes = await authedJson(`/api/sources/${localData.item.id}`, 'GET');
    const fullDetail = (await fullRes.json()) as Record<string, unknown>;
    expect('proxies' in fullDetail && 'detectedSlots' in fullDetail && 'rawYaml' in fullDetail).toBe(true);

    expect((await authedJson(`/api/sources/${localData.item.id}?include=unknown`, 'GET')).status).toBe(400);
    expect((await authedJson('/api/sources/src_nonexistent', 'GET')).status).toBe(404);
    expect((await authedJson(`/api/sources/${remoteData.item.id}`, 'PUT', { rawYaml: 'proxies: []' })).status).toBe(400);

    // 大响应 gzip 压缩 + PUT 更新本地 YAML 后 detectedSlots 同步重算
    const paddedYaml = `${LOCAL_FULL_YAML}\n${'# pad-line\n'.repeat(150)}`;
    const gzRawRes = await authedJson(`/api/sources/${localData.item.id}`, 'PUT', { rawYaml: paddedYaml });
    expect(gzRawRes.status).toBe(200);
    const gzFetchRes = await app.request(`/api/sources/${localData.item.id}?include=raw`, {
      headers: { Cookie: cookie, 'Accept-Encoding': 'gzip' },
    });
    expect(gzFetchRes.status).toBe(200);
    expect(gzFetchRes.headers.get('content-encoding')).toBe('gzip');

    const noTunYaml = LOCAL_FULL_YAML.replace(/tun:\n  enable: true\n  stack: system\n/, '');
    const updLocalRes = await authedJson(`/api/sources/${localData.item.id}`, 'PUT', { rawYaml: noTunYaml });
    expect(updLocalRes.status).toBe(200);
    const updLocalData = (await updLocalRes.json()) as { item: { detectedSlots?: string[] } };
    expect(updLocalData.item.detectedSlots).not.toContain('tun');
    // 还原含 tun 的 YAML 以保持后续断言不变
    expect((await authedJson(`/api/sources/${localData.item.id}`, 'PUT', { rawYaml: LOCAL_FULL_YAML })).status).toBe(200);

    // 4. 从本地 YAML 提取可复用模板片段
    const extRes = await authedJson(`/api/sources/${localData.item.id}/extract-templates`, 'POST', {
      slots: ['base', 'dns', 'tun', 'proxy-groups', 'rules'],
      namePrefix: '通用',
    });
    expect(extRes.status).toBe(201);
    const extData = (await extRes.json()) as { items: Array<{ id: string; slot: string }> };
    const tplBySlot = Object.fromEntries(extData.items.map((t) => [t.slot, t.id]));

    // 5. 创建绑定源的节点筛选列表（各列表仅作用于自身绑定的源）
    const cleanRule = createEmptyNodeRule();
    cleanRule.exclude = ['剩余流量'];
    cleanRule.prefix = '[{source}] ';
    const rsAllRes = await authedJson('/api/rulesets', 'POST', {
      name: '全部清洗',
      sourceIds: [remoteData.item.id, localData.item.id],
      config: cleanRule,
    });
    expect(rsAllRes.status).toBe(201);

    const onlyHkRule = createEmptyNodeRule();
    onlyHkRule.include = ['香港'];
    onlyHkRule.prefix = '[{source}] ';
    const rsHkRes = await authedJson('/api/rulesets', 'POST', {
      name: '主机场-香港',
      sourceIds: [remoteData.item.id],
      config: onlyHkRule,
    });
    expect(rsHkRes.status).toBe(201);
    const rsHkId = ((await rsHkRes.json()) as { item: { id: string } }).item.id;

    // 校验引用不存在订阅源会被拒绝
    expect(
      (
        await authedJson('/api/rulesets', 'POST', {
          name: '非法引用',
          sourceIds: ['src_missing'],
          config: createEmptyNodeRule(),
        })
      ).status,
    ).toBe(400);

    // 6. 创建独立 proxy-groups 模板（通过 $FILTER: 自动引用对应节点筛选列表），再绑定到两条订阅链接
    const pgAllId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '电脑版策略组',
          slot: 'proxy-groups',
          content: 'proxy-groups:\n  - name: 节点选择\n    type: select\n    proxies:\n      - $FILTER:全部清洗\n      - DIRECT\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;

    const pgHkId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '手机香港策略组',
          slot: 'proxy-groups',
          content: 'proxy-groups:\n  - name: 节点选择\n    type: select\n    proxies:\n      - $FILTER:主机场-香港\n      - DIRECT\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;

    const profARes = await authedJson('/api/profiles', 'POST', {
      name: '电脑版',
      filename: 'desktop.yaml',
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        tun: [tplBySlot.tun],
        'proxy-groups': [pgAllId],
        rules: [tplBySlot.rules],
      },
    });
    expect(profARes.status).toBe(201);
    const profA = ((await profARes.json()) as { item: { id: string; token: string } }).item;

    const profBRes = await authedJson('/api/profiles', 'POST', {
      name: '手机香港',
      filename: 'phone-hk.yaml',
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [pgHkId],
        rules: [tplBySlot.rules],
      },
    });
    expect(profBRes.status).toBe(201);
    const profB = ((await profBRes.json()) as { item: { id: string; token: string } }).item;

    // 7. 独立下发端点验证 + 响应头 + 输出缓存命中 + 共享源无重复上游拉取
    const subA1 = await app.request(`/sub/${profA.token}`);
    expect(subA1.status).toBe(200);
    expect(subA1.headers.get('X-Mihomo-Sub-Cache')).toBe('miss');
    expect(subA1.headers.get('Content-Disposition')).toContain('desktop.yaml');
    expect(subA1.headers.get('Subscription-Userinfo')).toBeNull();
    const docA = parseYamlObject(await subA1.text());
    expect((docA.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual([
      '[主机场] 香港 01',
      '[主机场] 日本 01',
      '[自建] 自建新加坡',
    ]);
    expect(docA.tun).toBeDefined();

    const subA2 = await app.request(`/sub/${profA.token}`);
    expect(subA2.headers.get('X-Mihomo-Sub-Cache')).toBe('hit');

    const subB1 = await app.request(`/sub/${profB.token}`);
    expect(subB1.status).toBe(200);
    expect(subB1.headers.get('Subscription-Userinfo')).toContain('total=1000');
    const docB = parseYamlObject(await subB1.text());
    expect((docB.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['[主机场] 香港 01']);
    expect(docB.tun).toBeUndefined();
    expect(upstreamHits).toBe(1);

    // 8. 修改「主机场-香港」筛选列表 -> 下发缓存立即失效重算
    const updatedHkRule = { ...onlyHkRule, prefix: '<{source}> ' };
    expect((await authedJson(`/api/rulesets/${rsHkId}`, 'PUT', { config: updatedHkRule })).status).toBe(200);
    const subB2 = await app.request(`/sub/${profB.token}`);
    expect(subB2.headers.get('X-Mihomo-Sub-Cache')).toBe('miss');
    const docB2 = parseYamlObject(await subB2.text());
    expect((docB2.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['<主机场> 香港 01']);

    // 8.5 预览接口、多模板合并与冲突 422 阻止下发
    const previewRes = await authedJson(`/api/profiles/${profB.id}/preview`, 'GET');
    expect(previewRes.status).toBe(200);
    const previewData = (await previewRes.json()) as {
      yaml: string;
      stats: { kept: number };
      items: Array<{ status: string }>;
    };
    expect(previewData.stats.kept).toBe(1);
    expect(previewData.items).toHaveLength(1);
    expect(previewData.items.every((i) => i.status === 'kept')).toBe(true);
    expect(previewData.yaml).toContain('<主机场> 香港 01');

    expect((await authedJson(`/api/templates/${tplBySlot.rules}`, 'PUT', { content: 'rules: not-array\n' })).status).toBe(400);
    const extraRuleId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '前置规则',
          slot: 'rules',
          content: 'rules:\n  - DOMAIN-SUFFIX,first.example.com,DIRECT\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const updTplRes = await authedJson(`/api/templates/${tplBySlot.rules}`, 'PUT', {
      content: 'rules:\n  - DOMAIN-SUFFIX,example.com,DIRECT\n  - MATCH,节点选择\n',
    });
    expect(updTplRes.status).toBe(200);
    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [pgHkId],
        rules: [extraRuleId, tplBySlot.rules],
      },
    });
    const afterTplSub = await app.request(`/sub/${profB.token}`);
    expect(afterTplSub.headers.get('X-Mihomo-Sub-Cache')).toBe('miss');
    const mergedRulesDoc = parseYamlObject(await afterTplSub.text());
    expect(mergedRulesDoc.rules).toEqual([
      'DOMAIN-SUFFIX,first.example.com,DIRECT',
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'MATCH,节点选择',
    ]);

    // 多模板统一合并：base 标量覆盖、dns 对象深合并与数组去重、同名策略组原地合并且均输出 warning
    const patchBaseId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '覆盖基础',
          slot: 'base',
          content: 'mode: global\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const baseDnsId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '基础DNS含列表',
          slot: 'dns',
          content: 'dns:\n  enable: true\n  enhanced-mode: fake-ip\n  fake-ip-filter:\n    - "*.lan"\n    - "+.local"\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const patchDnsId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '补丁DNS',
          slot: 'dns',
          content: 'dns:\n  fake-ip-filter:\n    - "+.local"\n    - "+.dirvt.com"\n  nameserver-policy:\n    +.dirvt.com: 100.100.100.100\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const patchPgId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '补丁策略组',
          slot: 'proxy-groups',
          content: 'proxy-groups:\n  - name: 节点选择\n    proxies:\n      - $SOURCE:自建\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base, patchBaseId],
        dns: [baseDnsId, patchDnsId],
        'proxy-groups': [pgHkId, patchPgId],
        rules: [tplBySlot.rules],
      },
    });
    const mergedSubRes = await app.request(`/sub/${profB.token}`);
    expect(mergedSubRes.status).toBe(200);
    const mergedSubDoc = parseYamlObject(await mergedSubRes.text());
    expect(mergedSubDoc.mode).toBe('global');
    expect(mergedSubDoc.dns).toEqual({
      enable: true,
      'enhanced-mode': 'fake-ip',
      'fake-ip-filter': ['*.lan', '+.local', '+.dirvt.com'],
      'nameserver-policy': { '+.dirvt.com': '100.100.100.100' },
    });
    expect((mergedSubDoc['proxy-groups'] as Array<{ name: string; proxies: string[] }>)[0]?.proxies).toEqual([
      '<主机场> 香港 01',
      'DIRECT',
      '自建新加坡',
    ]);
    const mergedPreview = (await (
      await authedJson(`/api/profiles/${profB.id}/preview`, 'GET')
    ).json()) as { issues: Array<{ level: string; code: string }> };
    expect(mergedPreview.issues.some((i) => i.code === 'TEMPLATE_KEY_OVERRIDDEN' && i.level === 'warning')).toBe(true);
    expect(mergedPreview.issues.some((i) => i.code === 'TEMPLATE_ARRAY_MERGED' && i.level === 'warning')).toBe(true);
    expect(mergedPreview.issues.some((i) => i.code === 'PROXY_GROUP_MERGED' && i.level === 'warning')).toBe(true);

    // 真正结构错误（如策略组含非字符串成员）仍显式返回 422 阻止下发
    const brokenPgId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '非法策略组',
          slot: 'proxy-groups',
          content: 'proxy-groups:\n  - name: 节点选择\n    type: select\n    proxies:\n      - 123\n',
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [brokenPgId],
        rules: [tplBySlot.rules],
      },
    });
    expect((await app.request(`/sub/${profB.token}`)).status).toBe(422);

    // 恢复正常单模板组合
    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [pgHkId],
        rules: [tplBySlot.rules],
      },
    });

    // 9. 引用保护：阻止删除仍被引用的 Source / 筛选列表（通过 proxy-groups $FILTER: / $SOURCE: 推导） / Template
    expect((await authedJson(`/api/sources/${remoteData.item.id}`, 'DELETE')).status).toBe(409);
    expect((await authedJson(`/api/rulesets/${rsHkId}`, 'DELETE')).status).toBe(409);
    expect((await authedJson(`/api/templates/${tplBySlot.rules}`, 'DELETE')).status).toBe(409);

    // 10. 上游返回 HTTP 503 / 非法 HTML 时保留旧缓存与 lastSuccessAt，显式记录 lastError；验证 stalePolicy
    const beforeFailSource = store.getSource(remoteData.item.id)!;
    expect(beforeFailSource.lastSuccessAt).toBeDefined();

    upstreamMode = 'fail';
    const fail503Res = await authedJson(`/api/sources/${remoteData.item.id}/refresh`, 'POST');
    const fail503Data = (await fail503Res.json()) as {
      ok: boolean;
      error?: string;
      item: { lastError?: string; lastSuccessAt?: string };
    };
    expect(fail503Data.ok).toBe(false);
    expect(fail503Data.error).toContain('HTTP 503');
    expect(fail503Data.item.lastError).toContain('HTTP 503');
    expect(fail503Data.item.lastSuccessAt).toBe(beforeFailSource.lastSuccessAt);

    const stale503SubRes = await app.request(`/sub/${profB.token}`);
    expect(stale503SubRes.status).toBe(200);
    expect(stale503SubRes.headers.get('X-Mihomo-Sub-Stale')).toBe(remoteData.item.id);
    const stale503Doc = parseYamlObject(await stale503SubRes.text());
    expect((stale503Doc.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['<主机场> 香港 01']);

    upstreamMode = 'invalid-html';
    const failRefreshRes = await authedJson(`/api/sources/${remoteData.item.id}/refresh`, 'POST');
    const failRefreshData = (await failRefreshRes.json()) as {
      ok: boolean;
      error?: string;
      item: { lastError?: string; lastSuccessAt?: string };
    };
    expect(failRefreshData.ok).toBe(false);
    expect(failRefreshData.item.lastError).toBeDefined();
    expect(failRefreshData.item.lastSuccessAt).toBe(beforeFailSource.lastSuccessAt);

    const staleSubRes = await app.request(`/sub/${profB.token}`);
    expect(staleSubRes.status).toBe(200);
    expect(staleSubRes.headers.get('X-Mihomo-Sub-Stale')).toBe(remoteData.item.id);
    const staleHtmlDoc = parseYamlObject(await staleSubRes.text());
    expect((staleHtmlDoc.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['<主机场> 香港 01']);

    // 局部 PUT 必须保留未传字段，避免被默认值静默清空
    const patchRes = await authedJson(`/api/profiles/${profB.id}`, 'PUT', { stalePolicy: 'fail' });
    const patchedB = ((await patchRes.json()) as { item: { templates: Record<string, string[]> } }).item;
    expect(patchedB.templates['proxy-groups']).toEqual([pgHkId]);
    expect((await app.request(`/sub/${profB.token}`)).status).toBe(502);

    // 10.5 首次拉取即失败（无任何旧缓存）——通过 proxy-groups 直接引用原始源
    const neverOkRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '从未成功',
      url: `http://127.0.0.1:${upstreamPort}/never-ok`,
      fetchNow: true,
    });
    expect(neverOkRes.status).toBe(201);
    const neverOkData = (await neverOkRes.json()) as {
      fetchOk: boolean;
      item: { id: string; lastSuccessAt?: string; lastError?: string; proxyCount: number };
    };
    expect(neverOkData.fetchOk).toBe(false);
    expect(neverOkData.item.lastSuccessAt).toBeUndefined();
    expect(neverOkData.item.lastError).toBeDefined();
    expect(neverOkData.item.proxyCount).toBe(0);

    const neverOkPgId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '空缓存源组',
          slot: 'proxy-groups',
          content: `proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:${neverOkData.item.id}\n      - DIRECT\n`,
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const neverOkProfRes = await authedJson('/api/profiles', 'POST', {
      name: '空缓存回退',
      stalePolicy: 'stale-with-header',
      templates: { 'proxy-groups': [neverOkPgId] },
    });
    expect(neverOkProfRes.status).toBe(201);
    const neverOkProf = ((await neverOkProfRes.json()) as { item: { id: string; token: string } }).item;
    // 直接被订阅链接引用的订阅源也应受 409 删除保护
    expect((await authedJson(`/api/sources/${neverOkData.item.id}`, 'DELETE')).status).toBe(409);

    const neverOkSubUseCache = await app.request(`/sub/${neverOkProf.token}`);
    expect(neverOkSubUseCache.status).toBe(200);
    expect(neverOkSubUseCache.headers.get('X-Mihomo-Sub-Stale')).toBe(neverOkData.item.id);
    expect((parseYamlObject(await neverOkSubUseCache.text()).proxies as unknown[]) ?? []).toEqual([]);

    await authedJson(`/api/profiles/${neverOkProf.id}`, 'PUT', { stalePolicy: 'fail' });
    expect((await app.request(`/sub/${neverOkProf.token}`)).status).toBe(502);
    await authedJson(`/api/profiles/${neverOkProf.id}`, 'DELETE');
    await authedJson(`/api/templates/${neverOkPgId}`, 'DELETE');
    await authedJson(`/api/sources/${neverOkData.item.id}`, 'DELETE');

    // 11. 调度器仅在到期时拉取并恢复正常
    const scheduler = new SourceScheduler(store);
    upstreamMode = 'ok';
    const notDue = await scheduler.runOnce(Date.now() + 1000);
    expect(notDue).toEqual([]);
    const due = await scheduler.runOnce(Date.now() + 61 * 60_000);
    expect(due).toEqual([remoteData.item.id]);
    expect(store.getSource(remoteData.item.id)?.lastError).toBeUndefined();

    // 12. 孤立空策略组自动省略（200 下发）；被 rules 引用的空策略组回退 DIRECT（200 下发）
    const noMatchRule = createEmptyNodeRule();
    noMatchRule.include = ['根本不存在'];
    const emptyFilterRes = await authedJson('/api/rulesets', 'POST', {
      name: '空匹配',
      sourceIds: [remoteData.item.id],
      config: noMatchRule,
    });
    expect(emptyFilterRes.status).toBe(201);

    const isolatedGroupRes = await authedJson('/api/templates', 'POST', {
      name: '孤立香港组',
      slot: 'proxy-groups',
      content: 'proxy-groups:\n  - name: 香港专线\n    type: select\n    proxies:\n      - $FILTER:空匹配\n',
    });
    expect(isolatedGroupRes.status).toBe(201);
    const isolatedGroupId = ((await isolatedGroupRes.json()) as { item: { id: string } }).item.id;

    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [isolatedGroupId],
        rules: [tplBySlot.rules],
      },
    });
    const isolatedSubRes = await app.request(`/sub/${profB.token}`);
    expect(isolatedSubRes.status).toBe(200);
    expect(parseYamlObject(await isolatedSubRes.text())['proxy-groups']).toEqual([]);

    const refRuleRes = await authedJson('/api/templates', 'POST', {
      name: '引用空组规则',
      slot: 'rules',
      content: 'rules:\n  - MATCH,香港专线\n',
    });
    const refRuleId = ((await refRuleRes.json()) as { item: { id: string } }).item.id;
    await authedJson(`/api/profiles/${profB.id}`, 'PUT', {
      templates: {
        base: [tplBySlot.base],
        dns: [tplBySlot.dns],
        'proxy-groups': [isolatedGroupId],
        rules: [refRuleId],
      },
    });
    const fallbackSubRes = await app.request(`/sub/${profB.token}`);
    expect(fallbackSubRes.status).toBe(200);
    expect(parseYamlObject(await fallbackSubRes.text())['proxy-groups']).toEqual([
      { name: '香港专线', type: 'select', proxies: ['DIRECT'] },
    ]);

    // 13. 重置 Token 使旧链接立即失效
    const rotateRes = await authedJson(`/api/profiles/${profA.id}/rotate-token`, 'POST');
    const newTokenA = ((await rotateRes.json()) as { item: { token: string } }).item.token;
    expect(newTokenA).not.toBe(profA.token);
    expect((await app.request(`/sub/${profA.token}`)).status).toBe(404);
    expect((await app.request(`/sub/${newTokenA}`)).status).toBe(200);

    // 14. 会话有效期 1 天；已登录可直接改密并轮换会话密钥使旧 Cookie 失效
    expect(setupRes.headers.get('set-cookie')).toContain('Max-Age=86400');
    const pwRes = await authedJson('/api/auth/password', 'POST', {
      newPassword: 'new-strong-password',
    });
    expect(pwRes.status).toBe(200);
    const oldCookie = cookie;
    cookie = extractCookie(pwRes);
    expect((await app.request('/api/sources', { headers: { Cookie: oldCookie } })).status).toBe(401);
    expect((await authedJson('/api/sources', 'GET')).status).toBe(200);

    // 15. 备份导出不含密码哈希/会话密钥，且显式包含生效的默认 subPath，可完整恢复到全新目录
    const backupRes = await authedJson('/api/backup', 'GET');
    const backupYaml = await backupRes.text();
    expect(backupYaml).not.toContain('passwordHash');
    expect(backupYaml).not.toContain('sessionSecret');
    expect(backupYaml).toContain('subPath: /sub');
    expect(backupYaml).toContain('fetchTimeoutSeconds: 8');

    const restoreDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-restore-'));
    try {
      const restoredStore = new YamlStore(restoreDir);
      await restoredStore.init();
      await restoredStore.importBackupYaml(backupYaml);
      expect(restoredStore.getSettings()).toEqual({ subPath: '/sub' });
      expect(restoredStore.listSources()).toHaveLength(2);
      expect(restoredStore.listProfiles()).toHaveLength(2);
      expect(restoredStore.listRuleSets()).toHaveLength(3);
    } finally {
      await rm(restoreDir, { recursive: true, force: true });
    }

    // 16. 模拟服务重启：新 YamlStore 从同一目录重新加载一致状态
    const reloadedStore = new YamlStore(tempDir);
    await reloadedStore.init();
    expect(reloadedStore.listProfiles().find((p) => p.id === profA.id)?.token).toBe(newTokenA);
    expect(reloadedStore.listSources()).toHaveLength(2);
  });

  test('Cookie Secure 标记按请求协议自动判断（兼顾内网 HTTP 与外网反代 HTTPS）', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(setupRes.status).toBe(200);
    expect(setupRes.headers.get('set-cookie')).not.toContain('Secure');

    const httpsLoginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(httpsLoginRes.status).toBe(200);
    expect(httpsLoginRes.headers.get('set-cookie')).toContain('Secure');
  });

  test('自定义 SUB_PATH 归一化、保留前缀拦截与独立下发路由', async () => {
    expect(normalizeSubPath(undefined)).toBe('/sub');
    expect(normalizeSubPath('custom/clash/')).toBe('/custom/clash');
    expect(() => normalizeSubPath('/')).toThrow();
    expect(() => normalizeSubPath('/api')).toThrow();
    expect(() => normalizeSubPath('/assets/foo')).toThrow();
    expect(() => normalizeSubPath('/sources')).toThrow();
    expect(() => normalizeSubPath('/filters')).toThrow();
    expect(() => normalizeSubPath('/templates')).toThrow();
    expect(() => normalizeSubPath('/profiles')).toThrow();
    expect(() => normalizeSubPath('/settings')).toThrow();
    expect(() => normalizeSubPath('/a/../b')).toThrow();

    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, subPath: 'my-sub/' });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);

    const createRes = await app.request('/api/profiles', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '自定义路径' }),
    });
    const prof = ((await createRes.json()) as { item: { token: string } }).item;

    const listRes = await app.request('/api/profiles', { headers: { Cookie: cookie } });
    const listData = (await listRes.json()) as { subPath: string };
    expect(listData.subPath).toBe('/my-sub');

    expect((await app.request(`/my-sub/${prof.token}`)).status).toBe(200);
    expect((await app.request(`/sub/${prof.token}`)).status).toBe(404);

    // 运行时通过 /api/settings 动态修改 subPath，无需重启立即生效且拒绝保留前缀
    const getSettingsRes = await app.request('/api/settings', { headers: { Cookie: cookie } });
    expect(getSettingsRes.status).toBe(200);
    expect(((await getSettingsRes.json()) as { subPath: string }).subPath).toBe('/my-sub');

    const badSettingsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subPath: '/api' }),
    });
    expect(badSettingsRes.status).toBe(400);

    const updSettingsRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subPath: 'live/feed/' }),
    });
    expect(updSettingsRes.status).toBe(200);
    expect(((await updSettingsRes.json()) as { subPath: string }).subPath).toBe('/live/feed');

    expect((await app.request(`/live/feed/${prof.token}`)).status).toBe(200);
    expect((await app.request(`/my-sub/${prof.token}`)).status).toBe(404);

    const backupYaml = await store.exportBackupYaml();
    expect(backupYaml).toContain('subPath: /live/feed');
    const restoreDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-settings-restore-'));
    try {
      const restored = new YamlStore(restoreDir);
      await restored.init();
      await restored.importBackupYaml(backupYaml);
      expect(restored.getSettings().subPath).toBe('/live/feed');
    } finally {
      await rm(restoreDir, { recursive: true, force: true });
    }
  });

  test('静态目录防路径穿越与 gzip / immutable 缓存头', async () => {
    const staticRoot = path.join(tempDir, 'web');
    await mkdir(path.join(staticRoot, 'assets'), { recursive: true });
    await writeFile(path.join(staticRoot, 'index.html'), '<html><body>ok</body></html>');
    await writeFile(path.join(staticRoot, 'assets', 'chunk-abc.js'), 'console.log("x");'.repeat(150));

    const store = new YamlStore(tempDir);
    await store.init();
    await store.saveAuth({
      passwordHash: 'hash',
      sessionSecret: 'a'.repeat(40),
      updatedAt: new Date().toISOString(),
    });
    const app = createApp({ store, staticDir: staticRoot });
    const res = await app.request('/../auth.yaml');
    expect([403, 404]).toContain(res.status);

    const indexRes = await app.request('/');
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('cache-control')).toBe('no-cache');

    const spaRouteRes = await app.request('/filters');
    expect(spaRouteRes.status).toBe(200);
    expect(spaRouteRes.headers.get('content-type')).toContain('text/html');

    // 多段非静态路径（如已停用/更换的旧订阅路径）必须返回 404，不能回退到 index.html
    expect((await app.request('/old-sub/some-token')).status).toBe(404);

    const assetRes = await app.request('/assets/chunk-abc.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-encoding')).toBe('gzip');
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const rawAssetRes = await app.request('/assets/chunk-abc.js');
    expect(rawAssetRes.status).toBe(200);
    expect(rawAssetRes.headers.get('content-encoding')).toBeNull();
  });

  test('管理接口边界、节点筛选计数缓存、模板列表与备份恢复闭环', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    // 初始化前：auth/status 提示 needsSetup，login 返回 409
    const preStatus = (await (await app.request('/api/auth/status')).json()) as {
      needsSetup: boolean;
      authenticated: boolean;
    };
    expect(preStatus).toEqual({ needsSetup: true, authenticated: false });
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'secret-password' }),
        })
      ).status,
    ).toBe(409);

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    let cookie = extractCookie(setupRes);

    // auth/status 登录后为 true，错误密码返回 401，logout 清理会话
    expect(
      (await (await app.request('/api/auth/status', { headers: { Cookie: cookie } })).json()) as {
        needsSetup: boolean;
        authenticated: boolean;
      },
    ).toEqual({ needsSetup: false, authenticated: true });
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'wrong-password' }),
        })
      ).status,
    ).toBe(401);
    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await app.request('/api/sources', { headers: { Cookie: cookie } })).status).toBe(401);

    // 登出轮换 sessionSecret 后需重新登录获取新会话
    const reloginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(reloginRes.status).toBe(200);
    cookie = extractCookie(reloginRes);

    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 非法 JSON 与 Zod 校验错误均返回 400
    expect(
      (
        await app.request('/api/sources', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: '{not-json',
        })
      ).status,
    ).toBe(400);
    expect((await authedJson('/api/sources', 'POST', { type: 'local', name: '' })).status).toBe(400);

    // 非法协议与损坏本地 YAML 返回 400
    expect(
      (
        await authedJson('/api/sources', 'POST', {
          type: 'remote',
          name: '坏协议',
          url: 'file:///etc/passwd',
          fetchNow: false,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedJson('/api/sources', 'POST', {
          type: 'local',
          name: '坏YAML',
          rawYaml: 'proxies: [unclosed',
        })
      ).status,
    ).toBe(400);

    // 创建不自动拉取的远程源与正常本地源，校验 PUT 坏协议/坏 YAML 及提取空槽位 400
    const noFetchRemoteRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '手动源',
      url: `http://127.0.0.1:${upstreamPort}/sub`,
      fetchNow: false,
    });
    expect(noFetchRemoteRes.status).toBe(201);
    const remoteId = ((await noFetchRemoteRes.json()) as { item: { id: string } }).item.id;
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { url: 'ftp://example.com/a' })).status).toBe(400);

    const localRes = await authedJson('/api/sources', 'POST', {
      type: 'local',
      name: '本地源',
      rawYaml: LOCAL_FULL_YAML,
    });
    const localId = ((await localRes.json()) as { item: { id: string } }).item.id;
    expect((await authedJson(`/api/sources/${localId}`, 'PUT', { rawYaml: 'proxies: bad' })).status).toBe(400);
    expect(
      (
        await authedJson(`/api/sources/${localId}/extract-templates`, 'POST', {
          slots: ['rule-providers'],
        })
      ).status,
    ).toBe(400);

    // GET /api/rulesets 触发节点筛选计数、指纹缓存命中与停用源跳过
    const rsRes = await authedJson('/api/rulesets', 'POST', {
      name: '本地筛选',
      sourceIds: [localId],
      config: createEmptyNodeRule(),
    });
    const rsId = ((await rsRes.json()) as { item: { id: string } }).item.id;
    expect(store.getRuleSet(rsId)?.name).toBe('本地筛选');

    const rsList1 = (await (await authedJson('/api/rulesets', 'GET')).json()) as {
      items: Array<{ id: string; proxyCount: number; referencedBy: Array<{ name: string }> }>;
    };
    expect(rsList1.items[0]?.proxyCount).toBe(1);
    // 二次查询命中指纹缓存
    const rsList2 = (await (await authedJson('/api/rulesets', 'GET')).json()) as {
      items: Array<{ id: string; proxyCount: number }>;
    };
    expect(rsList2.items[0]?.proxyCount).toBe(1);
    // 停用源后指纹失效，proxyCount 归零
    await authedJson(`/api/sources/${localId}`, 'PUT', { enabled: false });
    const rsList3 = (await (await authedJson('/api/rulesets', 'GET')).json()) as {
      items: Array<{ id: string; proxyCount: number }>;
    };
    expect(rsList3.items[0]?.proxyCount).toBe(0);
    await authedJson(`/api/sources/${localId}`, 'PUT', { enabled: true });

    // GET /api/templates、GET /api/templates/:id、404 与非法槽位 400
    expect(
      (
        await authedJson('/api/templates', 'POST', {
          name: '坏规则',
          slot: 'rules',
          content: 'rules: not-array\n',
        })
      ).status,
    ).toBe(400);
    const tplRes = await authedJson('/api/templates', 'POST', {
      name: '筛选组',
      slot: 'proxy-groups',
      content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:本地筛选\n',
    });
    const tplId = ((await tplRes.json()) as { item: { id: string } }).item.id;
    expect((await authedJson(`/api/templates/${tplId}`, 'GET')).status).toBe(200);
    expect((await authedJson('/api/templates/tpl_missing', 'GET')).status).toBe(404);

    const profRes = await authedJson('/api/profiles', 'POST', {
      name: '引用验证',
      templates: { 'proxy-groups': [tplId] },
    });
    const profId = ((await profRes.json()) as { item: { id: string } }).item.id;

    const tplList = (await (await authedJson('/api/templates', 'GET')).json()) as {
      items: Array<{ id: string; referencedBy: Array<{ id: string; name: string }> }>;
    };
    expect(tplList.items.find((t) => t.id === tplId)?.referencedBy).toEqual([
      { id: profId, name: '引用验证' },
    ]);
    const rsListRef = (await (await authedJson('/api/rulesets', 'GET')).json()) as {
      items: Array<{ id: string; proxyCount: number; referencedBy: Array<{ id: string; name: string }> }>;
    };
    expect(rsListRef.items[0]?.proxyCount).toBe(1);
    expect(rsListRef.items[0]?.referencedBy).toEqual([{ id: profId, name: '引用验证' }]);

    // 校验 /preview 中的 staleSources 字段
    upstreamMode = 'fail';
    await authedJson(`/api/sources/${remoteId}/refresh`, 'POST');
    const stalePgId = (
      (await (
        await authedJson('/api/templates', 'POST', {
          name: '远端组',
          slot: 'proxy-groups',
          content: `proxy-groups:\n  - name: R\n    type: select\n    proxies:\n      - $SOURCE:${remoteId}\n`,
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const staleProfId = (
      (await (
        await authedJson('/api/profiles', 'POST', {
          name: '告警预览',
          templates: { 'proxy-groups': [stalePgId] },
        })
      ).json()) as { item: { id: string } }
    ).item.id;
    const previewRes = await authedJson(`/api/profiles/${staleProfId}/preview`, 'GET');
    const preview = (await previewRes.json()) as {
      staleSources: Array<{ id: string; name: string; lastError?: string }>;
    };
    expect(preview.staleSources).toHaveLength(1);
    expect(preview.staleSources[0]?.id).toBe(remoteId);
    expect(preview.staleSources[0]?.lastError).toContain('HTTP 503');

    // 未知 /api/* 与多段 /sub/a/b 返回 404
    expect((await authedJson('/api/not-exists', 'GET')).status).toBe(404);
    expect((await app.request('/sub/a/b')).status).toBe(404);

    // POST /api/backup 恢复闭环（包含 subPath）
    await authedJson('/api/settings', 'PUT', { subPath: '/restored' });
    const exported = await (await authedJson('/api/backup', 'GET')).text();
    await authedJson('/api/settings', 'PUT', { subPath: '/sub' });
    const importRes = await authedJson('/api/backup', 'POST', { yaml: exported });
    expect(importRes.status).toBe(200);
    expect(
      (await (await authedJson('/api/settings', 'GET')).json()) as { subPath: string },
    ).toEqual({ subPath: '/restored' });
  });

  test('鉴权边界：短密码校验、未初始化状态、直接 HTTPS Cookie、改密与登出使旧会话失效', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    // 未初始化：受保护接口返回 401 且附带 needsSetup；login 返回 409
    const uninitRes = await app.request('/api/sources');
    expect(uninitRes.status).toBe(401);
    expect((await uninitRes.json()) as { needsSetup?: boolean }).toMatchObject({ needsSetup: true });
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'secret-password' }),
        })
      ).status,
    ).toBe(409);

    // setup 密码不足 6 位 & 非对象 JSON 根值均返回 400 且不写入 auth
    expect(
      (
        await app.request('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: '12345' }),
        })
      ).status,
    ).toBe(400);
    const badRootRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '123',
    });
    expect(badRootRes.status).toBe(400);
    expect(((await badRootRes.json()) as { error: string }).error).toContain('参数');
    expect(store.getAuth()).toBeNull();

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(setupRes.status).toBe(200);
    const setupCookieHeader = setupRes.headers.get('set-cookie') ?? '';
    expect(setupCookieHeader).toContain('HttpOnly');
    expect(setupCookieHeader).toContain('SameSite=Lax');
    expect(setupCookieHeader).toContain('Path=/');
    expect(setupCookieHeader).toContain('Max-Age=86400');
    const cookie = extractCookie(setupRes);

    // login 短密码 400、错误密码 401、直接 https:// 请求下发 Secure Cookie
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: '123' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'wrong-password' }),
        })
      ).status,
    ).toBe(401);
    const directHttpsLogin = await app.request('https://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(directHttpsLogin.status).toBe(200);
    expect(directHttpsLogin.headers.get('set-cookie')).toContain('Secure');

    // 篡改会话 Cookie 返回未登录 401 与 authenticated: false
    const badCookie = 'mihomo_sub_session=tampered.token';
    expect(
      (await (await app.request('/api/auth/status', { headers: { Cookie: badCookie } })).json()) as {
        needsSetup: boolean;
        authenticated: boolean;
      },
    ).toEqual({ needsSetup: false, authenticated: false });
    expect((await app.request('/api/sources', { headers: { Cookie: badCookie } })).status).toBe(401);

    // 改密不足 6 位返回 400 且原会话仍有效
    expect(
      (
        await app.request('/api/auth/password', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ newPassword: 'short' }),
        })
      ).status,
    ).toBe(400);
    expect((await app.request('/api/sources', { headers: { Cookie: cookie } })).status).toBe(200);

    // 改密成功：旧会话与旧密码立即失效，新会话与新密码生效
    const changeRes = await app.request('/api/auth/password', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: 'new-strong-password' }),
    });
    expect(changeRes.status).toBe(200);
    const newCookie = extractCookie(changeRes);
    expect((await app.request('/api/sources', { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await app.request('/api/sources', { headers: { Cookie: newCookie } })).status).toBe(200);
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'secret-password' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'new-strong-password' }),
        })
      ).status,
    ).toBe(200);

    // 登出后返回匹配属性的清理 Cookie 并使旧会话立即失效（未携带有效会话时不得踢下线管理员）
    const anonLogoutRes = await app.request('/api/auth/logout', { method: 'POST' });
    expect(anonLogoutRes.status).toBe(200);
    expect((await app.request('/api/sources', { headers: { Cookie: newCookie } })).status).toBe(200);

    const logoutRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: newCookie },
    });
    expect(logoutRes.status).toBe(200);
    const logoutSetCookie = logoutRes.headers.get('set-cookie') ?? '';
    expect(logoutSetCookie).toContain('Max-Age=0');
    expect(logoutSetCookie).toContain('HttpOnly');
    expect(logoutSetCookie).toContain('SameSite=Lax');
    expect(logoutSetCookie).toContain('Path=/');
    expect((await app.request('/api/sources', { headers: { Cookie: newCookie } })).status).toBe(401);
  });

  test('订阅源 PUT 配置生效、未拉取详情/提取、直接引用展示与常规 DELETE/404 生命周期', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 缺失资源 ID 统一返回 404
    expect((await authedJson('/api/sources/src_missing', 'PUT', { name: 'x' })).status).toBe(404);
    expect((await authedJson('/api/sources/src_missing', 'DELETE')).status).toBe(404);
    expect((await authedJson('/api/sources/src_missing/refresh', 'POST')).status).toBe(404);
    expect(
      (await authedJson('/api/sources/src_missing/extract-templates', 'POST', { slots: ['base'] })).status,
    ).toBe(404);
    expect((await authedJson('/api/rulesets/rs_missing', 'PUT', { name: 'x' })).status).toBe(404);
    expect((await authedJson('/api/rulesets/rs_missing', 'DELETE')).status).toBe(404);
    expect((await authedJson('/api/templates/tpl_missing', 'PUT', { name: 'x' })).status).toBe(404);
    expect((await authedJson('/api/templates/tpl_missing', 'DELETE')).status).toBe(404);
    expect((await authedJson('/api/profiles/prof_missing', 'PUT', { name: 'x' })).status).toBe(404);
    expect((await authedJson('/api/profiles/prof_missing', 'DELETE')).status).toBe(404);
    expect((await authedJson('/api/profiles/prof_missing/rotate-token', 'POST')).status).toBe(404);
    expect((await authedJson('/api/profiles/prof_missing/preview', 'GET')).status).toBe(404);

    // 未拉取远程源：GET 返回空数组/null，extract-templates 返回 400
    const remoteRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '待拉取源',
      url: `http://127.0.0.1:${upstreamPort}/sub`,
      fetchNow: false,
    });
    expect(remoteRes.status).toBe(201);
    const remoteId = ((await remoteRes.json()) as { item: { id: string } }).item.id;

    const unfetchedDetail = (await (await authedJson(`/api/sources/${remoteId}`, 'GET')).json()) as {
      proxies: unknown[];
      detectedSlots: string[];
      rawYaml: string | null;
    };
    expect(unfetchedDetail.proxies).toEqual([]);
    expect(unfetchedDetail.detectedSlots).toEqual([]);
    expect(unfetchedDetail.rawYaml).toBeNull();
    expect(
      (await authedJson(`/api/sources/${remoteId}/extract-templates`, 'POST', { slots: ['base'] })).status,
    ).toBe(400);

    // PUT 非法 URL/协议/超时/刷新间隔均返回 400
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { url: 'not-a-url' })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { url: 'file:///etc/passwd' })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { url: 'ws://example.com/sub' })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { fetchTimeoutSeconds: 0 })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { fetchTimeoutSeconds: 121 })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { refreshIntervalMinutes: -1 })).status).toBe(400);
    expect((await authedJson(`/api/sources/${remoteId}`, 'PUT', { refreshIntervalMinutes: 10081 })).status).toBe(400);

    // PUT 更新 userAgent/fetchTimeoutSeconds/refreshIntervalMinutes，上游刷新收到新 UA
    const updRes = await authedJson(`/api/sources/${remoteId}`, 'PUT', {
      userAgent: 'custom-mihomo/9.9.9',
      fetchTimeoutSeconds: 15,
      refreshIntervalMinutes: 120,
    });
    expect(updRes.status).toBe(200);
    const updSource = ((await updRes.json()) as {
      item: { userAgent?: string; fetchTimeoutSeconds: number; refreshIntervalMinutes: number };
    }).item;
    expect(updSource.userAgent).toBe('custom-mihomo/9.9.9');
    expect(updSource.fetchTimeoutSeconds).toBe(15);
    expect(updSource.refreshIntervalMinutes).toBe(120);

    const refresh1 = await authedJson(`/api/sources/${remoteId}/refresh`, 'POST');
    expect(refresh1.status).toBe(200);
    expect(((await refresh1.json()) as { ok: boolean }).ok).toBe(true);
    expect(lastUpstreamUa).toBe('custom-mihomo/9.9.9');

    // 空白 UA 回退默认值，刷新时上游收到默认 UA
    const resetUaRes = await authedJson(`/api/sources/${remoteId}`, 'PUT', { userAgent: '   ' });
    expect(resetUaRes.status).toBe(200);
    expect(((await resetUaRes.json()) as { item: { userAgent?: string } }).item.userAgent).toBe(
      'clash-verge/v2.6.0',
    );
    await authedJson(`/api/sources/${remoteId}/refresh`, 'POST');
    expect(lastUpstreamUa).toBe('clash-verge/v2.6.0');

    // 创建本地源：刷新本地源返回 400
    const localRes = await authedJson('/api/sources', 'POST', {
      type: 'local',
      name: '临时本地',
      rawYaml: LOCAL_FULL_YAML,
    });
    const localId = ((await localRes.json()) as { item: { id: string } }).item.id;
    expect((await authedJson(`/api/sources/${localId}/refresh`, 'POST')).status).toBe(400);

    // 缺省 config 创建筛选列表并局部更新（不传 config 保留原有 config）
    const rsRes = await authedJson('/api/rulesets', 'POST', {
      name: '默认筛选',
      sourceIds: [localId],
    });
    expect(rsRes.status).toBe(201);
    const rsId = ((await rsRes.json()) as { item: { id: string; config: { include: string[] } } }).item.id;
    const rsPatch = await authedJson(`/api/rulesets/${rsId}`, 'PUT', { name: '默认筛选-改' });
    expect(rsPatch.status).toBe(200);
    expect(((await rsPatch.json()) as { item: { name: string; config: unknown } }).item.name).toBe(
      '默认筛选-改',
    );

    // 模板通过 $SOURCE: 直接引用 remoteId，GET /api/sources 返回 referencedBy 中的订阅链接
    const tplRes = await authedJson('/api/templates', 'POST', {
      name: '直连组',
      slot: 'proxy-groups',
      content: `proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:${remoteId}\n`,
    });
    const tplId = ((await tplRes.json()) as { item: { id: string } }).item.id;
    const profRes = await authedJson('/api/profiles', 'POST', {
      name: '直连订阅',
      templates: { 'proxy-groups': [tplId] },
    });
    const prof = ((await profRes.json()) as { item: { id: string; token: string } }).item;

    const listWithRef = (await (await authedJson('/api/sources', 'GET')).json()) as {
      items: Array<{ id: string; referencedBy: Array<{ id: string; name: string }> }>;
    };
    expect(listWithRef.items.find((s) => s.id === remoteId)?.referencedBy).toEqual([
      { id: prof.id, name: '直连订阅' },
    ]);

    // 解除引用后按序正常 DELETE (200) 并确认不可再访问
    expect((await authedJson(`/api/profiles/${prof.id}`, 'DELETE')).status).toBe(200);
    expect((await app.request(`/sub/${prof.token}`)).status).toBe(404);
    expect((await authedJson(`/api/profiles/${prof.id}`, 'DELETE')).status).toBe(404);

    expect((await authedJson(`/api/templates/${tplId}`, 'DELETE')).status).toBe(200);
    expect((await authedJson(`/api/templates/${tplId}`, 'GET')).status).toBe(404);

    expect((await authedJson(`/api/rulesets/${rsId}`, 'DELETE')).status).toBe(200);
    expect((await authedJson(`/api/rulesets/${rsId}`, 'DELETE')).status).toBe(404);

    expect((await authedJson(`/api/sources/${localId}`, 'DELETE')).status).toBe(200);
    expect((await authedJson(`/api/sources/${localId}`, 'GET')).status).toBe(404);

    expect((await authedJson(`/api/sources/${remoteId}`, 'DELETE')).status).toBe(200);
    expect((await authedJson(`/api/sources/${remoteId}`, 'GET')).status).toBe(404);
  });

  test('POST /api/backup 拒绝非法 YAML、缺字段、错版本与非法 ID 且不覆盖现有数据', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 准备已有基线数据
    await authedJson('/api/settings', 'PUT', { subPath: '/keep-me' });
    const srcRes = await authedJson('/api/sources', 'POST', {
      type: 'local',
      name: '保留源',
      rawYaml: LOCAL_FULL_YAML,
    });
    const srcId = ((await srcRes.json()) as { item: { id: string } }).item.id;
    await authedJson('/api/rulesets', 'POST', { name: '保留筛选', sourceIds: [srcId] });
    const tplRes = await authedJson('/api/templates', 'POST', {
      name: '保留模板',
      slot: 'rules',
      content: 'rules:\n  - MATCH,DIRECT\n',
    });
    const tplId = ((await tplRes.json()) as { item: { id: string } }).item.id;
    const profRes = await authedJson('/api/profiles', 'POST', {
      name: '保留订阅',
      templates: { rules: [tplId] },
    });
    const profToken = ((await profRes.json()) as { item: { token: string } }).item.token;

    const badPayloads = [
      '',
      'formatVersion: [unclosed',
      '- not-an-object\n',
      'formatVersion: 1\nexportedAt: "2026-01-01T00:00:00.000Z"\n',
      'formatVersion: 2\nexportedAt: "2026-01-01T00:00:00.000Z"\nsources: []\nsourceCaches: {}\nruleSets: []\ntemplates: []\nprofiles: []\n',
      'formatVersion: 1\nexportedAt: "2026-01-01T00:00:00.000Z"\nsources: []\nsourceCaches:\n  "../evil": "x"\nruleSets: []\ntemplates: []\nprofiles: []\n',
      'formatVersion: 1\nexportedAt: "2026-01-01T00:00:00.000Z"\nsources:\n  - id: src_no_cache\n    name: 缺缓存本地源\n    type: local\n    fetchTimeoutSeconds: 15\n    refreshIntervalMinutes: 0\n    enabled: true\n    proxyCount: 0\n    version: 1\n    hasTemplateCandidate: false\n    createdAt: "2026-01-01T00:00:00.000Z"\n    updatedAt: "2026-01-01T00:00:00.000Z"\nsourceCaches: {}\nruleSets: []\ntemplates: []\nprofiles: []\n',
    ];
    for (const yaml of badPayloads) {
      expect((await authedJson('/api/backup', 'POST', { yaml })).status).toBe(400);
    }

    // 校验现有全部数据与 subPath 未被破坏
    expect(store.listSources().map((s) => s.name)).toEqual(['保留源']);
    expect(store.listRuleSets().map((r) => r.name)).toEqual(['保留筛选']);
    expect(store.listTemplateMetas().map((t) => t.name)).toEqual(['保留模板']);
    expect(store.listProfiles().map((p) => p.name)).toEqual(['保留订阅']);
    expect((await (await authedJson('/api/settings', 'GET')).json()) as { subPath: string }).toEqual({
      subPath: '/keep-me',
    });
    expect((await app.request(`/keep-me/${profToken}`)).status).toBe(200);

    // 导入无 settings 字段的备份时自动补齐并切换为默认 /sub
    const noSettingsYaml =
      'formatVersion: 1\nexportedAt: "2026-01-01T00:00:00.000Z"\nsources: []\nsourceCaches: {}\nruleSets: []\ntemplates: []\nprofiles:\n  - id: pf_def\n    name: 默认路径订阅\n    description: ""\n    token: tok_default_sub_01234567\n    enabled: true\n    filename: mihomo.yaml\n    updateIntervalHours: 24\n    stalePolicy: stale-with-header\n    templates: {}\n    version: 1\n    createdAt: "2026-01-01T00:00:00.000Z"\n    updatedAt: "2026-01-01T00:00:00.000Z"\n';
    expect((await authedJson('/api/backup', 'POST', { yaml: noSettingsYaml })).status).toBe(200);
    expect((await (await authedJson('/api/settings', 'GET')).json()) as { subPath: string }).toEqual({
      subPath: '/sub',
    });
    expect((await app.request('/sub/tok_default_sub_01234567')).status).toBe(200);
    expect((await app.request('/keep-me/tok_default_sub_01234567')).status).toBe(404);
  });

  test('settings.yaml 存在非法 subPath 时 HTTP 层安全回退至启动默认路径', async () => {
    await writeFile(path.join(tempDir, 'settings.yaml'), 'subPath: /api\n', 'utf8');
    expect(normalizeSubPath('   ')).toBe('/sub');
    expect(() => normalizeSubPath('/a//b')).toThrow();

    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, subPath: '/env-fallback', staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);

    expect(
      (await (await app.request('/api/settings', { headers: { Cookie: cookie } })).json()) as {
        subPath: string;
      },
    ).toEqual({ subPath: '/env-fallback' });

    const profRes = await app.request('/api/profiles', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '回退测试' }),
    });
    const token = ((await profRes.json()) as { item: { token: string } }).item.token;
    expect((await app.request(`/env-fallback/${token}`)).status).toBe(200);
    expect((await app.request(`/sub/${token}`)).status).toBe(404);

    // 导出备份时应输出安全回退后的生效路径，而非磁盘上损坏的 /api
    const backupYaml = await (await app.request('/api/backup', { headers: { Cookie: cookie } })).text();
    expect(backupYaml).toContain('subPath: /env-fallback');
    expect(backupYaml).not.toContain('subPath: /api');
    const restoreDir = await mkdtemp(path.join(tempDir, 'env-restore-'));
    const restoredStore = new YamlStore(restoreDir);
    await restoredStore.init();
    await restoredStore.importBackupYaml(backupYaml);
    const restoredApp = createApp({ store: restoredStore, staticDir: path.join(tempDir, 'no-static') });
    expect((await restoredApp.request(`/env-fallback/${token}`)).status).toBe(200);
    expect((await restoredApp.request(`/sub/${token}`)).status).toBe(404);
  });

  test('并发 refresh 与并发写操作保持串行一致且无 500', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    const remoteRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '并发源',
      url: `http://127.0.0.1:${upstreamPort}/sub`,
      fetchNow: false,
    });
    const remoteId = ((await remoteRes.json()) as { item: { id: string } }).item.id;

    upstreamDelayMs = 25;
    const ops = await Promise.all([
      ...Array.from({ length: 5 }, () => authedJson(`/api/sources/${remoteId}/refresh`, 'POST')),
      authedJson(`/api/sources/${remoteId}`, 'PUT', { refreshIntervalMinutes: 30 }),
      authedJson(`/api/sources/${remoteId}`, 'PUT', { fetchTimeoutSeconds: 20 }),
      authedJson('/api/rulesets', 'POST', { name: '并发筛选-1', sourceIds: [remoteId] }),
      authedJson('/api/rulesets', 'POST', { name: '并发筛选-2', sourceIds: [remoteId] }),
      authedJson('/api/rulesets', 'POST', { name: '并发筛选-3', sourceIds: [remoteId] }),
    ]);

    for (const res of ops) {
      expect(res.status).toBeLessThan(500);
      expect([200, 201]).toContain(res.status);
    }

    const finalSource = store.getSource(remoteId)!;
    // P1-7: 5 次并发 refresh 共享同一在途拉取（仅 1 次上游请求），加 2 次 PUT 共 version = 4
    expect(upstreamHits).toBe(1);
    expect(finalSource.version).toBe(4);
    expect(finalSource.refreshIntervalMinutes).toBe(30);
    expect(finalSource.fetchTimeoutSeconds).toBe(20);
    expect(finalSource.proxyCount).toBe(3);
    expect(store.listRuleSets().map((r) => r.name).sort()).toEqual([
      '并发筛选-1',
      '并发筛选-2',
      '并发筛选-3',
    ]);
  });

  test('P1-5/P0-1/P1-10 并发 setup 竞态、登录改密竞态、备份设置校验与歧义引用 409 保护', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    // 1. 并发 setup 只能成功一个（另一个返回 403）
    const setupResults = await Promise.all([
      app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'first-password' }),
      }),
      app.request('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'second-password' }),
      }),
    ]);
    expect(setupResults.map((r) => r.status).sort()).toEqual([200, 403]);
    const winnerCookie = extractCookie(setupResults.find((r) => r.status === 200)!);

    // 2. 登录异步校验期间并发轮换 sessionSecret -> 拒绝签发旧密钥会话（401）
    const verifySpy = vi.spyOn(authMod, 'verifyAdminPassword').mockImplementationOnce(async () => {
      const next = await authMod.createAuthData('rotated-password');
      await store.saveAuth(next);
      return true;
    });
    try {
      const racedLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'any-password' }),
      });
      expect(racedLogin.status).toBe(401);
      expect(((await racedLogin.json()) as { error: string }).error).toContain('会话已变更');
    } finally {
      verifySpy.mockRestore();
    }

    // 使用最新密码重新登录
    const relogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'rotated-password' }),
    });
    expect(relogin.status).toBe(200);
    const cookie = extractCookie(relogin);
    expect(winnerCookie).not.toBe(cookie);

    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 3. POST /api/backup 拒绝保留前缀 subPath 且不破坏现有 settings
    expect((await authedJson('/api/settings', 'PUT', { subPath: '/safe-sub' })).status).toBe(200);
    const badBackupYaml = [
      'formatVersion: 1',
      'exportedAt: "2026-01-01T00:00:00.000Z"',
      'settings:',
      '  subPath: /api',
      'sources: []',
      'sourceCaches: {}',
      'ruleSets: []',
      'templates: []',
      'profiles: []',
    ].join('\n');
    expect((await authedJson('/api/backup', 'POST', { yaml: badBackupYaml })).status).toBe(400);
    expect((await (await authedJson('/api/settings', 'GET')).json()) as { subPath: string }).toEqual({
      subPath: '/safe-sub',
    });

    // 4. 歧义重名 $SOURCE: / $FILTER: 同样触发 409 删除保护
    const s1 = ((await (
      await authedJson('/api/sources', 'POST', { type: 'local', name: '重名源', rawYaml: LOCAL_FULL_YAML })
    ).json()) as { item: { id: string } }).item.id;
    const r1 = ((await (
      await authedJson('/api/rulesets', 'POST', { name: '重名筛选', sourceIds: [] })
    ).json()) as { item: { id: string } }).item.id;
    await authedJson('/api/sources', 'POST', { type: 'local', name: '重名源', rawYaml: LOCAL_FULL_YAML });
    await authedJson('/api/rulesets', 'POST', { name: '重名筛选', sourceIds: [] });
    const tplId = ((await (
      await authedJson('/api/templates', 'POST', {
        name: '歧义组',
        slot: 'proxy-groups',
        content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:重名源\n      - $FILTER:重名筛选\n',
      })
    ).json()) as { item: { id: string } }).item.id;
    await authedJson('/api/profiles', 'POST', { name: '歧义引用', templates: { 'proxy-groups': [tplId] } });

    expect((await authedJson(`/api/sources/${s1}`, 'DELETE')).status).toBe(409);
    expect((await authedJson(`/api/rulesets/${r1}`, 'DELETE')).status).toBe(409);
  });

  test('未预期非 AppError 异常统一返回 500 JSON 且不泄露内部堆栈', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);

    const listSpy = vi.spyOn(store, 'listSources').mockImplementationOnce(() => {
      throw new Error('simulated secret internal failure');
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await app.request('/api/sources', { headers: { Cookie: cookie } });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body).toEqual({ error: '服务器内部错误' });
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  test('静态资源边界：缺失资源、目录回退/404、未知 MIME、小文件不压缩、缓存失效、HEAD 与缺失 index.html', async () => {
    const staticRoot = path.join(tempDir, 'web-edge');
    await mkdir(path.join(staticRoot, 'assets', 'subdir'), { recursive: true });
    const bigIndex = `<html><body>${'spa-shell '.repeat(150)}</body></html>`;
    const bigJsPath = path.join(staticRoot, 'assets', 'app.js');
    await writeFile(path.join(staticRoot, 'index.html'), bigIndex);
    await writeFile(bigJsPath, 'console.log("v1");'.repeat(100));
    await writeFile(path.join(staticRoot, 'assets', 'tiny.css'), 'body{margin:0}');
    await writeFile(path.join(staticRoot, 'notes.txt'), 'plain-text-'.repeat(150));

    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: staticRoot });

    // 缺失资源、嵌套目录、未知 MIME 与小文件不压缩
    expect((await app.request('/assets/missing.js')).status).toBe(404);
    expect((await app.request('/assets/subdir')).status).toBe(404);

    const dirFallback = await app.request('/assets');
    expect(dirFallback.status).toBe(200);
    expect(dirFallback.headers.get('content-type')).toContain('text/html');

    const unknownMime = await app.request('/notes.txt', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(unknownMime.status).toBe(200);
    expect(unknownMime.headers.get('content-type')).toBe('application/octet-stream');
    expect(unknownMime.headers.get('content-encoding')).toBeNull();

    const tinyCss = await app.request('/assets/tiny.css', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(tinyCss.status).toBe(200);
    expect(tinyCss.headers.get('content-type')).toContain('text/css');
    expect(tinyCss.headers.get('content-encoding')).toBeNull();

    // 大 index.html 走 SPA 回退时按 Accept-Encoding gzip 压缩
    const spaGz = await app.request('/profiles', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(spaGz.status).toBe(200);
    expect(spaGz.headers.get('content-encoding')).toBe('gzip');

    // HEAD 请求返回头且无响应体
    const headRes = await app.request('/assets/app.js', { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toContain('text/javascript');
    expect(await headRes.text()).toBe('');

    // 文件内容与 mtime 更新后 gzip 缓存失效并返回新内容
    expect(await (await app.request('/assets/app.js')).text()).toContain('v1');
    await writeFile(bigJsPath, 'console.log("v2");'.repeat(100));
    const future = new Date(Date.now() + 5000);
    await utimes(bigJsPath, future, future);
    const updatedJs = await app.request('/assets/app.js');
    expect(updatedJs.status).toBe(200);
    expect(await updatedJs.text()).toContain('v2');

    // 编码路径穿越不得泄露外部文件
    for (const badPath of ['/%2e%2e/auth.yaml', '/..%5cauth.yaml']) {
      const travRes = await app.request(badPath);
      expect([403, 404]).toContain(travRes.status);
      expect(await travRes.text()).not.toContain('sessionSecret');
    }

    // 静态目录存在但缺少 index.html：根路径与 SPA 路由均统一返回未构建提示（404）
    const emptyStatic = path.join(tempDir, 'empty-web');
    await mkdir(emptyStatic, { recursive: true });
    const emptyApp = createApp({ store, staticDir: emptyStatic });
    const rootNotBuiltRes = await emptyApp.request('/');
    expect(rootNotBuiltRes.status).toBe(404);
    expect(await rootNotBuiltRes.text()).toContain('Web UI not built yet');
    const notBuiltRes = await emptyApp.request('/profiles');
    expect(notBuiltRes.status).toBe(404);
    expect(await notBuiltRes.text()).toContain('Web UI not built yet');

    // 未配置 staticDir -> 根路径直接 404
    const apiOnlyApp = createApp({ store });
    expect((await apiOnlyApp.request('/')).status).toBe(404);
  });

  test('订阅预览、/sub/:token 响应头完整性、禁用态、多源陈旧告警与非法/歧义引用', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 空 token 返回 404
    expect((await app.request('/sub/')).status).toBe(404);

    // 准备两个远程源和一个 rules 模板
    const src1Id = ((await (
      await authedJson('/api/sources', 'POST', {
        type: 'remote',
        name: '源一',
        url: `http://127.0.0.1:${upstreamPort}/one`,
        fetchNow: true,
      })
    ).json()) as { item: { id: string } }).item.id;
    const src2Id = ((await (
      await authedJson('/api/sources', 'POST', {
        type: 'remote',
        name: '源二',
        url: `http://127.0.0.1:${upstreamPort}/two`,
        fetchNow: true,
      })
    ).json()) as { item: { id: string } }).item.id;

    const rulesTplId = ((await (
      await authedJson('/api/templates', 'POST', {
        name: '规则模板',
        slot: 'rules',
        content: 'rules:\n  - MATCH,DIRECT\n',
      })
    ).json()) as { item: { id: string } }).item.id;

    // 非法引用：不存在模板 / 模板槽位不匹配均返回 400
    expect(
      (await authedJson('/api/profiles', 'POST', { name: '坏引用', templates: { rules: ['tpl_nope'] } }))
        .status,
    ).toBe(400);
    expect(
      (await authedJson('/api/profiles', 'POST', { name: '错槽位', templates: { base: [rulesTplId] } }))
        .status,
    ).toBe(400);

    const dualPgId = ((await (
      await authedJson('/api/templates', 'POST', {
        name: '双源组',
        slot: 'proxy-groups',
        content: `proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:${src1Id}\n      - $SOURCE:${src2Id}\n`,
      })
    ).json()) as { item: { id: string } }).item.id;

    const profRes = await authedJson('/api/profiles', 'POST', {
      name: '头校验',
      filename: '手机 "配置\\测试.yaml',
      updateIntervalHours: 12,
      templates: { 'proxy-groups': [dualPgId], rules: [rulesTplId] },
    });
    expect(profRes.status).toBe(201);
    const prof = ((await profRes.json()) as { item: { id: string; token: string } }).item;

    // 错槽位 PUT 返回 400
    expect(
      (await authedJson(`/api/profiles/${prof.id}`, 'PUT', { templates: { base: [rulesTplId] } })).status,
    ).toBe(400);

    // 预览缓存 miss -> hit
    const preview1 = (await (await authedJson(`/api/profiles/${prof.id}/preview`, 'GET')).json()) as {
      cacheHit: boolean;
      hasErrors: boolean;
    };
    expect(preview1.cacheHit).toBe(false);
    expect(preview1.hasErrors).toBe(false);
    const preview2 = (await (await authedJson(`/api/profiles/${prof.id}/preview`, 'GET')).json()) as {
      cacheHit: boolean;
    };
    expect(preview2.cacheHit).toBe(true);

    // 验证 /sub/:token 完整响应头（多源时无 Subscription-Userinfo）
    const subRes = await app.request(`/sub/${prof.token}`);
    expect(subRes.status).toBe(200);
    expect(subRes.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(subRes.headers.get('cache-control')).toBe('no-store');
    expect(subRes.headers.get('profile-update-interval')).toBe('12');
    expect(subRes.headers.get('x-mihomo-sub-cache')).toBe('hit');
    expect(subRes.headers.get('subscription-userinfo')).toBeNull();
    const disposition = subRes.headers.get('content-disposition') ?? '';
    expect(disposition).toContain('attachment;');
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).not.toContain('\\"');
    expect(disposition).toContain('%E6%89%8B%E6%9C%BA');

    // 双源均失败时 X-Mihomo-Sub-Stale 列出全部陈旧源；fail 策略返回 502
    upstreamMode = 'fail';
    await authedJson(`/api/sources/${src1Id}/refresh`, 'POST');
    await authedJson(`/api/sources/${src2Id}/refresh`, 'POST');
    const staleSub = await app.request(`/sub/${prof.token}`);
    expect(staleSub.status).toBe(200);
    expect(staleSub.headers.get('x-mihomo-sub-stale')).toBe(`${src1Id},${src2Id}`);

    await authedJson(`/api/profiles/${prof.id}`, 'PUT', { stalePolicy: 'fail' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fail502 = await app.request(`/sub/${prof.token}`);
      expect(fail502.status).toBe(502);
      const failText = await fail502.text();
      expect(failText).toBe('上游订阅刷新失败，请检查管理台状态');
      expect(failText).not.toContain('源一');
      expect(failText).not.toContain('源二');
      expect(failText).not.toContain('HTTP 503');
      expect(failText).not.toContain('127.0.0.1');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('源一');
    } finally {
      warnSpy.mockRestore();
    }

    // 禁用订阅链接后 /sub/:token 返回 404
    await authedJson(`/api/profiles/${prof.id}`, 'PUT', { enabled: false });
    expect((await app.request(`/sub/${prof.token}`)).status).toBe(404);
    await authedJson(`/api/profiles/${prof.id}`, 'PUT', { enabled: true, stalePolicy: 'stale-with-header' });

    // 重名筛选列表通过 $FILTER: 引用时 preview 报告 hasErrors 且 /sub/:token 返回 422
    await authedJson('/api/rulesets', 'POST', { name: '重名筛选', sourceIds: [src1Id] });
    await authedJson('/api/rulesets', 'POST', { name: '重名筛选', sourceIds: [src2Id] });
    const ambigPgId = ((await (
      await authedJson('/api/templates', 'POST', {
        name: '歧义组',
        slot: 'proxy-groups',
        content: 'proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $FILTER:重名筛选\n',
      })
    ).json()) as { item: { id: string } }).item.id;
    await authedJson(`/api/profiles/${prof.id}`, 'PUT', {
      templates: { 'proxy-groups': [ambigPgId], rules: [rulesTplId] },
    });
    const ambigPreview = (await (await authedJson(`/api/profiles/${prof.id}/preview`, 'GET')).json()) as {
      hasErrors: boolean;
      issues: Array<{ code: string }>;
    };
    expect(ambigPreview.hasErrors).toBe(true);
    expect(ambigPreview.issues.some((i) => i.code === 'AMBIGUOUS_FILTER_DIRECTIVE')).toBe(true);
    const warn422Spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fail422 = await app.request(`/sub/${prof.token}`);
      expect(fail422.status).toBe(422);
      const fail422Text = await fail422.text();
      expect(fail422Text).toBe('订阅配置存在错误，请在管理台查看详情');
      expect(fail422Text).not.toContain('重名筛选');
      expect(warn422Spy).toHaveBeenCalledTimes(1);
      expect(String(warn422Spy.mock.calls[0]?.[0])).toContain('重名筛选');
    } finally {
      warn422Spy.mockRestore();
    }
  });

  test('P1-2 分级请求体上限：鉴权 16KB、常规 API 1MB、大 YAML 接口放行 1.5MB 并拦截超 20MB', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    // /api/auth/* > 16 KB -> 413 JSON
    const authOverRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'a'.repeat(17 * 1024) }),
    });
    expect(authOverRes.status).toBe(413);
    expect(((await authOverRes.json()) as { error: string }).error).toContain('16 KB');

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);

    // 常规 /api/profiles > 1 MB -> 413 JSON
    const profOverRes = await app.request('/api/profiles', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '超大', description: 'x'.repeat(1024 * 1024 + 100) }),
    });
    expect(profOverRes.status).toBe(413);
    expect(((await profOverRes.json()) as { error: string }).error).toContain('1 MB');

    // /api/sources 放行 1.5 MB 合法 YAML
    const commentPad = `# ${'p'.repeat(98)}\n`.repeat(16_000);
    const largeValidYaml = `proxies:\n  - name: 大文件节点\n    type: ss\n    server: big.example.com\n    port: 443\n${commentPad}`;
    expect(Buffer.byteLength(largeValidYaml, 'utf8')).toBeGreaterThan(1.5 * 1024 * 1024);
    const okLargeRes = await app.request('/api/sources', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'local', name: '1.5MB订阅', rawYaml: largeValidYaml }),
    });
    expect(okLargeRes.status).toBe(201);

    // /api/sources > 20 MB -> 413 JSON（覆盖 Content-Length 快路径与实际超大包）
    const hugeRes = await app.request('/api/sources', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'Content-Length': String(20 * 1024 * 1024 + 1),
      },
      body: JSON.stringify({ type: 'local', name: '超限订阅', rawYaml: 'proxies: []' }),
    });
    expect(hugeRes.status).toBe(413);
    expect(((await hugeRes.json()) as { error: string }).error).toContain('20 MB');

    const hugePayloadRes = await app.request('/api/templates', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '超限模板',
        slot: 'base',
        content: `x: ${'a'.repeat(20 * 1024 * 1024 + 10)}`,
      }),
    });
    expect(hugePayloadRes.status).toBe(413);
    expect(((await hugePayloadRes.json()) as { error: string }).error).toContain('20 MB');
  });

  test('公网加固：可信反代判定、XFF/Proto 防伪造、登录限流与并发熔断、安全响应头', async () => {
    // 1. isPrivateOrLoopbackIp 覆盖 IPv4/IPv6/mapped/zone/非法字符串
    for (const priv of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '169.254.1.2',
      '0.0.0.0',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::FFFF:10.0.0.2',
      '::ffff:7f00:1',
    ]) {
      expect(isPrivateOrLoopbackIp(priv), priv).toBe(true);
    }
    for (const pub of [
      '8.8.8.8',
      '172.15.255.255',
      '172.32.0.1',
      '203.0.113.5',
      '2001:db8::1',
      'fec0::1',
      '::ffff:8.8.8.8',
      '::ffff:0808:0808',
      'not-an-ip',
      '',
    ]) {
      expect(isPrivateOrLoopbackIp(pub), pub).toBe(false);
    }

    // 2. getClientIp 与 isSecureRequest 仅在私网/回环 peer 下采信 XFF 最右合法 IP 及 X-Forwarded-Proto
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const seenIps: string[] = [];
    // createApp 末尾已注册兜底 app.get('*')，故使用独立 Hono 实例直测 getClientIp
    const ipProbe = new Hono();
    ipProbe.get('/__test_ip', (c) => {
      seenIps.push(getClientIp(c));
      return c.text('ok');
    });
    const privateEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
    const publicEnv = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };

    await ipProbe.request('/__test_ip', { headers: { 'X-Forwarded-For': '1.1.1.1, 198.51.100.7, bad-ip' } }, privateEnv);
    await ipProbe.request('/__test_ip', { headers: { 'X-Forwarded-For': '1.1.1.1, 198.51.100.7' } }, publicEnv);
    await ipProbe.request('/__test_ip', { headers: { 'X-Forwarded-For': '1.1.1.1' } });
    expect(seenIps).toEqual(['198.51.100.7', '203.0.113.9', 'unknown']);

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    expect(setupRes.status).toBe(200);
    // 安全响应头与 API Cache-Control: no-store
    expect(setupRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(setupRes.headers.get('x-frame-options')).toBe('DENY');
    expect(setupRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(setupRes.headers.get('cache-control')).toBe('no-store');

    // 公网 peer 伪造 X-Forwarded-Proto: https 被忽略；私网 peer 大小写不敏感 HTTPS 被采信
    const spoofProtoRes = await app.request(
      'http://example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ password: 'secret-password' }),
      },
      publicEnv,
    );
    expect(spoofProtoRes.status).toBe(200);
    expect(spoofProtoRes.headers.get('set-cookie')).not.toContain('Secure');

    const trustedProtoRes = await app.request(
      'http://example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'HTTPS, http' },
        body: JSON.stringify({ password: 'secret-password' }),
      },
      privateEnv,
    );
    expect(trustedProtoRes.status).toBe(200);
    expect(trustedProtoRes.headers.get('set-cookie')).toContain('Secure');

    // 3. 登录限流：4 次失败后成功会重置计数；连续 5 次失败返回 429 + Retry-After；伪造最左 XFF 无法绕过
    const loginAttempt = (password: string, xff: string) =>
      app.request(
        '/api/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff },
          body: JSON.stringify({ password }),
        },
        privateEnv,
      );

    for (let i = 0; i < 4; i += 1) {
      expect((await loginAttempt('wrong-pass', `10.0.0.${i}, 198.51.100.20`)).status).toBe(401);
    }
    expect((await loginAttempt('secret-password', '198.51.100.20')).status).toBe(200);
    for (let i = 0; i < 5; i += 1) {
      expect((await loginAttempt('wrong-pass', `10.0.1.${i}, 198.51.100.20`)).status).toBe(401);
    }
    const blockedRes = await loginAttempt('secret-password', '9.9.9.9, 198.51.100.20');
    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await blockedRes.json()) as { error: string }).error).toContain('过多');
    // 其他客户端 IP 不受影响
    expect((await loginAttempt('secret-password', '198.51.100.21')).status).toBe(200);

    // 4. ScryptBusyError 映射为 429 + Retry-After
    const busySpy = vi.spyOn(authMod, 'verifyAdminPassword').mockRejectedValueOnce(new authMod.ScryptBusyError());
    try {
      const busyRes = await loginAttempt('secret-password', '198.51.100.22');
      expect(busyRes.status).toBe(429);
      expect(busyRes.headers.get('retry-after')).toBe('1');
    } finally {
      busySpy.mockRestore();
    }
  });

  test('GET /api/sources 与 GET /api/rulesets 通过单次 buildProfileReferenceIndex 返回准确引用', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    const srcA = ((await (await authedJson('/api/sources', 'POST', { type: 'local', name: '源A', rawYaml: LOCAL_FULL_YAML })).json()) as { item: { id: string } }).item.id;
    const srcB = ((await (await authedJson('/api/sources', 'POST', { type: 'local', name: '源B', rawYaml: LOCAL_FULL_YAML })).json()) as { item: { id: string } }).item.id;
    const rsA = ((await (await authedJson('/api/rulesets', 'POST', { name: '筛选A', sourceIds: [srcA] })).json()) as { item: { id: string } }).item.id;
    const rsB = ((await (await authedJson('/api/rulesets', 'POST', { name: '筛选B', sourceIds: [srcB] })).json()) as { item: { id: string } }).item.id;
    const tplId = ((await (
      await authedJson('/api/templates', 'POST', {
        name: '组合组',
        slot: 'proxy-groups',
        content: `proxy-groups:\n  - name: G\n    type: select\n    proxies:\n      - $SOURCE:${srcA}\n      - $FILTER:${rsB}\n`,
      })
    ).json()) as { item: { id: string } }).item.id;
    const profId = ((await (
      await authedJson('/api/profiles', 'POST', { name: '总订阅', templates: { 'proxy-groups': [tplId] } })
    ).json()) as { item: { id: string } }).item.id;

    const indexSpy = vi.spyOn(store, 'buildProfileReferenceIndex');
    try {
      const sourcesData = (await (await authedJson('/api/sources', 'GET')).json()) as {
        items: Array<{ id: string; referencedBy: Array<{ id: string; name: string }> }>;
      };
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(sourcesData.items.find((s) => s.id === srcA)?.referencedBy).toEqual([
        { id: rsA, name: '筛选：筛选A' },
        { id: profId, name: '总订阅' },
      ]);
      expect(sourcesData.items.find((s) => s.id === srcB)?.referencedBy).toEqual([
        { id: rsB, name: '筛选：筛选B' },
      ]);

      const ruleSetsData = (await (await authedJson('/api/rulesets', 'GET')).json()) as {
        items: Array<{ id: string; referencedBy: Array<{ id: string; name: string }> }>;
      };
      expect(indexSpy).toHaveBeenCalledTimes(2);
      expect(ruleSetsData.items.find((r) => r.id === rsA)?.referencedBy).toEqual([]);
      expect(ruleSetsData.items.find((r) => r.id === rsB)?.referencedBy).toEqual([
        { id: profId, name: '总订阅' },
      ]);
    } finally {
      indexSpy.mockRestore();
    }
  });

  test('P2-8/P2-13/P3-1 提取去重与原子预校验、无变更跳过升版、换 URL 清缓存及控制字符/文件名防护', async () => {
    const store = new YamlStore(tempDir);
    await store.init();
    const app = createApp({ store, staticDir: path.join(tempDir, 'no-static') });

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'secret-password' }),
    });
    const cookie = extractCookie(setupRes);
    const authedJson = (p: string, method: string, body?: unknown) =>
      app.request(p, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 1. P2-8: extract-templates 先去重并校验全部槽位，缺失槽位时零创建
    const localId = ((await (
      await authedJson('/api/sources', 'POST', {
        type: 'local',
        name: '提取源',
        rawYaml: LOCAL_FULL_YAML,
      })
    ).json()) as { item: { id: string } }).item.id;
    expect(
      (await authedJson(`/api/sources/${localId}/extract-templates`, 'POST', { slots: ['base', 'rule-providers'] }))
        .status,
    ).toBe(400);
    expect(store.listTemplateMetas()).toEqual([]);

    const dedupExtRes = await authedJson(`/api/sources/${localId}/extract-templates`, 'POST', {
      slots: ['base', 'base'],
      namePrefix: '去重',
    });
    expect(dedupExtRes.status).toBe(201);
    expect(((await dedupExtRes.json()) as { items: unknown[] }).items).toHaveLength(1);
    expect(store.listTemplateMetas()).toHaveLength(1);

    // 2. P2-13: 空 PUT / 同值 PUT 不升版；更换远程 URL 升版并清空缓存与历史状态
    const remoteRes = await authedJson('/api/sources', 'POST', {
      type: 'remote',
      name: '换址源',
      url: `http://127.0.0.1:${upstreamPort}/one`,
      fetchNow: true,
    });
    const remoteItem = ((await remoteRes.json()) as { item: { id: string; version: number; proxyCount: number } }).item;
    expect(remoteItem.proxyCount).toBe(3);

    const noop1 = ((await (await authedJson(`/api/sources/${remoteItem.id}`, 'PUT', {})).json()) as {
      item: { version: number };
    }).item;
    expect(noop1.version).toBe(remoteItem.version);
    const noop2 = ((await (
      await authedJson(`/api/sources/${remoteItem.id}`, 'PUT', { name: '换址源', userAgent: '   ' })
    ).json()) as { item: { version: number } }).item;
    expect(noop2.version).toBe(remoteItem.version);

    const changed = ((await (
      await authedJson(`/api/sources/${remoteItem.id}`, 'PUT', {
        url: `http://127.0.0.1:${upstreamPort}/two`,
      })
    ).json()) as {
      item: {
        version: number;
        proxyCount: number;
        lastFetchedAt?: string;
        lastSuccessAt?: string;
        lastError?: string;
        userInfo?: string;
      };
    }).item;
    expect(changed.version).toBe(remoteItem.version + 1);
    expect(changed.proxyCount).toBe(0);
    expect(changed.lastFetchedAt).toBeUndefined();
    expect(changed.lastSuccessAt).toBeUndefined();
    expect(changed.lastError).toBeUndefined();
    expect(changed.userInfo).toBeUndefined();
    expect(await store.getSourceRawYaml(remoteItem.id)).toBeNull();

    // 3. P3-1: 拒绝 userAgent / filename 控制字符；路径分隔符与分号在下载头安全归一化
    expect(
      (
        await authedJson('/api/sources', 'POST', {
          type: 'remote',
          name: '坏UA',
          url: `http://127.0.0.1:${upstreamPort}/ua`,
          userAgent: 'bad\r\nX-Injected: 1',
          fetchNow: false,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedJson(`/api/sources/${remoteItem.id}`, 'PUT', {
          userAgent: 'bad\nua',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await authedJson('/api/profiles', 'POST', {
          name: '坏文件名',
          filename: 'a\r\nb.yaml',
        })
      ).status,
    ).toBe(400);

    const sepProfRes = await authedJson('/api/profiles', 'POST', {
      name: '分隔符文件名',
      filename: 'dir/sub\\test;evil.yaml',
    });
    expect(sepProfRes.status).toBe(201);
    const sepProf = ((await sepProfRes.json()) as { item: { token: string; filename: string } }).item;
    expect(sepProf.filename).toBe('dir_sub_test;evil.yaml');

    const dlRes = await app.request(`/sub/${sepProf.token}`);
    expect(dlRes.status).toBe(200);
    const cd = dlRes.headers.get('content-disposition') ?? '';
    expect(cd).toContain('filename="dir_sub_test_evil.yaml"');
    expect(cd).not.toContain('test;evil');
  });
});
