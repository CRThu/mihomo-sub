import { afterEach, describe, expect, test } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { createEmptyNodeRule } from '../../src/shared/schema.ts';
import { parseYamlObject } from '../../src/shared/yaml.ts';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法获取空闲端口')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(
  baseUrl: string,
  timeoutMs = 10_000,
  getDetail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // 等待子进程完成监听
    }
    await delay(100);
  }
  const detail = getDetail?.().trim();
  throw new Error(
    `服务在 ${timeoutMs}ms 内未就绪：${baseUrl}${detail ? `\n子进程输出：\n${detail}` : ''}`,
  );
}

interface SpawnedServer {
  proc: ChildProcess;
  getOutput: () => string;
  getStderr: () => string;
  stop: (signal?: NodeJS.Signals) => Promise<{
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    forcedKill: boolean;
  }>;
}

function startServerProc(cmd: string, args: string[], env: NodeJS.ProcessEnv): SpawnedServer {
  let serverOutput = '';
  let stderrOutput = '';
  const proc: ChildProcess = spawn(cmd, args, {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.once('error', (err) => {
    serverOutput += `\n[spawn error] ${err.message}`;
    stderrOutput += `\n[spawn error] ${err.message}`;
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    serverOutput = (serverOutput + chunk.toString('utf8')).slice(-4000);
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    serverOutput = (serverOutput + text).slice(-4000);
    stderrOutput = (stderrOutput + text).slice(-4000);
  });

  const destroyPipes = () => {
    // 销毁输出管道并移除监听，避免 Windows 下遗留句柄阻止 Vitest 退出
    proc.stdout?.removeAllListeners();
    proc.stderr?.removeAllListeners();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  };

  const stop = async (signal?: NodeJS.Signals) => {
    let forcedKill = false;
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        proc.once('exit', () => resolve());
        proc.once('error', () => resolve());
      });
      if (signal) {
        proc.kill(signal);
      } else {
        proc.kill();
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          forcedKill = true;
          proc.kill('SIGKILL');
        }
      }, 3000);
      killTimer.unref();
      await exited;
      clearTimeout(killTimer);
    }
    destroyPipes();
    return { exitCode: proc.exitCode, signalCode: proc.signalCode, forcedKill };
  };

  return {
    proc,
    getOutput: () => serverOutput,
    getStderr: () => stderrOutput,
    stop,
  };
}

function rawHttpGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

describe('端到端冒烟测试（真实子进程 + 构建前端 + 模拟上游）', () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      await cleanupFns.pop()!();
    }
  });

  test('完整用户路径：首页资源 -> 初始化 -> 导入 -> 规则复用 -> 双订阅下发 -> Token 轮换', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-e2e-'));
    cleanupFns.push(async () => rm(dataDir, { recursive: true, force: true }));

    let upstreamCount = 0;
    let upstreamMode: 'ok' | 'fail' | 'updated' = 'ok';
    const mockUpstream = http.createServer((_req, res) => {
      upstreamCount += 1;
      if (upstreamMode === 'fail') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('upstream unavailable');
        return;
      }
      const hkName = upstreamMode === 'updated' ? '香港 02' : '香港 01';
      res.writeHead(200, {
        'Content-Type': 'text/yaml',
        'Subscription-Userinfo': 'upload=1; download=2; total=100',
      });
      res.end(
        `
proxies:
  - name: ${hkName}
    type: ss
    server: hk.example.com
    port: 8388
    cipher: aes-128-gcm
    password: "00999"
  - name: 官网：example.com
    type: ss
    server: info.example.com
    port: 80
  - name: 美国 01
    type: hysteria2
    server: us.example.com
    port: 443
`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      mockUpstream.once('error', reject);
      mockUpstream.listen(0, '127.0.0.1', () => resolve());
    });
    const upstreamAddr = mockUpstream.address();
    if (!upstreamAddr || typeof upstreamAddr === 'string') {
      mockUpstream.close();
      throw new Error('模拟上游未能绑定 TCP 端口');
    }
    const upstreamPort = upstreamAddr.port;
    cleanupFns.push(async () => {
      // 强制断开 keep-alive 连接，避免关闭模拟上游时挂起
      mockUpstream.closeAllConnections?.();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    });

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const server = startServerProc('bun', ['src/server/index.ts'], {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
    });
    cleanupFns.push(async () => {
      await server.stop();
    });

    await waitForHealth(baseUrl, 10_000, server.getOutput);

    // 1. 验证生产构建前端首页与静态 JS 资源可正常访问
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('mihomo-sub');
    const scriptMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(scriptMatch?.[1]).toBeTruthy();
    const assetRes = await fetch(`${baseUrl}${scriptMatch![1]}`);
    expect(assetRes.status).toBe(200);

    // 2. 初始化管理员并保存 Cookie
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'e2e-password' }),
    });
    expect(setupRes.status).toBe(200);
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('mihomo_sub_session=');

    const api = (p: string, method: string, body?: unknown) =>
      fetch(`${baseUrl}${p}`, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 3. 导入远程源 + 本地完整 YAML
    const remoteRes = await api('/api/sources', 'POST', {
      type: 'remote',
      name: '主力机场',
      url: `http://127.0.0.1:${upstreamPort}/sub`,
      fetchNow: true,
    });
    expect(remoteRes.status).toBe(201);
    const remoteId = ((await remoteRes.json()) as { item: { id: string } }).item.id;

    const localRes = await api('/api/sources', 'POST', {
      type: 'local',
      name: '自建',
      rawYaml: `
mixed-port: 7890
proxies:
  - name: 新加坡自建
    type: trojan
    server: sg.example.com
    port: 443
proxy-groups:
  - name: 主选择
    type: select
    proxies:
      - $ALL
      - DIRECT
rules:
  - MATCH,主选择
`,
    });
    expect(localRes.status).toBe(201);
    const localId = ((await localRes.json()) as { item: { id: string } }).item.id;

    // 4. 提取模板并创建共享 RuleSet
    const extRes = await api(`/api/sources/${localId}/extract-templates`, 'POST', {
      slots: ['base', 'proxy-groups', 'rules'],
      namePrefix: '默认',
    });
    expect(extRes.status).toBe(201);
    const extItems = ((await extRes.json()) as { items: Array<{ id: string; slot: string }> }).items;
    const tpls = Object.fromEntries(extItems.map((t) => [t.slot, t.id]));

    const sharedRule = createEmptyNodeRule();
    sharedRule.exclude = ['官网'];
    sharedRule.prefix = '[{source}] ';
    const rsAllRes = await api('/api/rulesets', 'POST', {
      name: '全部清洗',
      sourceIds: [remoteId, localId],
      config: sharedRule,
    });
    expect(rsAllRes.status).toBe(201);

    const hkFilter = createEmptyNodeRule();
    hkFilter.include = ['香港'];
    hkFilter.prefix = '[{source}] ';
    const rsHkRes = await api('/api/rulesets', 'POST', {
      name: '主力-香港',
      sourceIds: [remoteId],
      config: hkFilter,
    });
    expect(rsHkRes.status).toBe(201);

    // 5. 创建两条引用不同 $FILTER: 的 proxy-groups 模板，再绑定到两条独立订阅链接
    const pgAllId = ((await (
      await api('/api/templates', 'POST', {
        name: '全部策略组',
        slot: 'proxy-groups',
        content: 'proxy-groups:\n  - name: 主选择\n    type: select\n    proxies:\n      - $FILTER:全部清洗\n      - DIRECT\n',
      })
    ).json()) as { item: { id: string } }).item.id;

    const pgHkId = ((await (
      await api('/api/templates', 'POST', {
        name: '香港策略组',
        slot: 'proxy-groups',
        content: 'proxy-groups:\n  - name: 主选择\n    type: select\n    proxies:\n      - $FILTER:主力-香港\n      - DIRECT\n',
      })
    ).json()) as { item: { id: string } }).item.id;

    const p1 = ((await (
      await api('/api/profiles', 'POST', {
        name: '全部设备',
        filename: 'all.yaml',
        templates: { base: [tpls.base], 'proxy-groups': [pgAllId], rules: [tpls.rules] },
      })
    ).json()) as { item: { id: string; token: string } }).item;

    const p2 = ((await (
      await api('/api/profiles', 'POST', {
        name: '仅香港',
        filename: 'hk.yaml',
        templates: { base: [tpls.base], 'proxy-groups': [pgHkId], rules: [tpls.rules] },
      })
    ).json()) as { item: { id: string; token: string } }).item;

    // 6. 拉取两条订阅并校验输出、缓存命中与上游仅抓取 1 次
    const sub1 = await fetch(`${baseUrl}/sub/${p1.token}`);
    expect(sub1.status).toBe(200);
    expect(sub1.headers.get('X-Mihomo-Sub-Cache')).toBe('miss');
    const doc1 = parseYamlObject(await sub1.text());
    expect((doc1.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual([
      '[主力机场] 香港 01',
      '[主力机场] 美国 01',
      '[自建] 新加坡自建',
    ]);

    const sub2 = await fetch(`${baseUrl}/sub/${p2.token}`);
    expect(sub2.status).toBe(200);
    expect(sub2.headers.get('Subscription-Userinfo')).toContain('total=100');
    const doc2 = parseYamlObject(await sub2.text());
    expect((doc2.proxies as Array<{ name: string; password: string }>)[0]?.name).toBe('[主力机场] 香港 01');
    expect((doc2.proxies as Array<{ name: string; password: string }>)[0]?.password).toBe('00999');

    const sub2Cached = await fetch(`${baseUrl}/sub/${p2.token}`);
    expect(sub2Cached.headers.get('X-Mihomo-Sub-Cache')).toBe('hit');
    expect(upstreamCount).toBe(1);

    // 7. 轮换 Token 验证旧链接失效
    const newToken = ((await (await api(`/api/profiles/${p2.id}/rotate-token`, 'POST')).json()) as {
      item: { token: string };
    }).item.token;
    expect((await fetch(`${baseUrl}/sub/${p2.token}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/sub/${newToken}`)).status).toBe(200);

    // 8. 上游失败后保留旧节点缓存与上次成功时间，恢复后更新
    const beforeFailMeta = ((await (await api(`/api/sources/${remoteId}`, 'GET')).json()) as {
      item: { lastSuccessAt?: string };
    }).item;
    expect(beforeFailMeta.lastSuccessAt).toBeDefined();

    upstreamMode = 'fail';
    const failRes = await api(`/api/sources/${remoteId}/refresh`, 'POST');
    const failJson = (await failRes.json()) as {
      ok: boolean;
      error?: string;
      item: { lastSuccessAt?: string; lastError?: string };
    };
    expect(failJson.ok).toBe(false);
    expect(failJson.error).toContain('HTTP 503');
    expect(failJson.item.lastError).toContain('HTTP 503');
    expect(failJson.item.lastSuccessAt).toBe(beforeFailMeta.lastSuccessAt);

    const staleSub = await fetch(`${baseUrl}/sub/${newToken}`);
    expect(staleSub.status).toBe(200);
    expect(staleSub.headers.get('X-Mihomo-Sub-Stale')).toBe(remoteId);
    const staleDoc = parseYamlObject(await staleSub.text());
    expect((staleDoc.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['[主力机场] 香港 01']);

    upstreamMode = 'updated';
    const recoverRes = await api(`/api/sources/${remoteId}/refresh`, 'POST');
    const recoverJson = (await recoverRes.json()) as { ok: boolean; item: { lastError?: string } };
    expect(recoverJson.ok).toBe(true);
    expect(recoverJson.item.lastError).toBeUndefined();

    const recoveredSub = await fetch(`${baseUrl}/sub/${newToken}`);
    expect(recoveredSub.status).toBe(200);
    expect(recoveredSub.headers.get('X-Mihomo-Sub-Stale')).toBeNull();
    const recoveredDoc = parseYamlObject(await recoveredSub.text());
    expect((recoveredDoc.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['[主力机场] 香港 02']);
  });

  test('Node.js 双运行时启动：health、首页 gzip、ADMIN_PASSWORD 种子登录、订阅下发与 SIGTERM 退出', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-node-e2e-'));
    cleanupFns.push(async () => rm(dataDir, { recursive: true, force: true }));

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const seedPassword = 'node-seed-password';
    const server = startServerProc('node', ['src/server/index.ts'], {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
      ADMIN_PASSWORD: seedPassword,
    });
    let stopped = false;
    cleanupFns.push(async () => {
      if (!stopped) {
        await server.stop();
      }
    });

    await waitForHealth(baseUrl, 10_000, server.getOutput);

    // 1. 健康检查 + 首页 + 原始 HTTP 校验 gzip 静态资源解压与基础安全响应头
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRes.headers.get('x-frame-options')).toBe('DENY');
    expect(healthRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(healthRes.headers.get('cache-control')).toBe('no-store');
    expect((await healthRes.json()) as { ok: boolean }).toEqual({ ok: true });

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await htmlRes.text();
    expect(html).toContain('mihomo-sub');
    const scriptMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(scriptMatch?.[1]).toBeTruthy();

    const gzAsset = await rawHttpGet(`${baseUrl}${scriptMatch![1]}`, { 'Accept-Encoding': 'gzip' });
    expect(gzAsset.status).toBe(200);
    expect(gzAsset.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gzAsset.body).length).toBeGreaterThan(1024);

    // 2. ADMIN_PASSWORD 自动初始化管理员，错密码返回 401，重复 setup 返回 403
    expect((await (await fetch(`${baseUrl}/api/auth/status`)).json()) as {
      needsSetup: boolean;
      authenticated: boolean;
    }).toEqual({ needsSetup: false, authenticated: false });
    expect(
      (
        await fetch(`${baseUrl}/api/auth/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'another-password' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'wrong-password' }),
        })
      ).status,
    ).toBe(401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'HTTPS' },
      body: JSON.stringify({ password: seedPassword }),
    });
    expect(loginRes.status).toBe(200);
    // 真实回环 TCP 连接下采信 X-Forwarded-Proto: HTTPS 下发 Secure Cookie
    expect(loginRes.headers.get('set-cookie')).toContain('Secure');
    expect(loginRes.headers.get('cache-control')).toBe('no-store');
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('mihomo_sub_session=');

    const api = (p: string, method: string, body?: unknown) =>
      fetch(`${baseUrl}${p}`, {
        method,
        headers: {
          Cookie: cookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    // 3. 创建本地源、策略组模板与订阅链接，验证 /sub/:token 正常下发
    const localRes = await api('/api/sources', 'POST', {
      type: 'local',
      name: 'Node自建',
      rawYaml: `
proxies:
  - name: 东京 Node
    type: ss
    server: jp-node.example.com
    port: 8388
    cipher: aes-128-gcm
    password: "001"
`,
    });
    expect(localRes.status).toBe(201);
    const localId = ((await localRes.json()) as { item: { id: string } }).item.id;

    const pgRes = await api('/api/templates', 'POST', {
      name: 'Node组',
      slot: 'proxy-groups',
      content: `proxy-groups:\n  - name: 选择\n    type: select\n    proxies:\n      - $SOURCE:${localId}\n      - DIRECT\n`,
    });
    expect(pgRes.status).toBe(201);
    const pgId = ((await pgRes.json()) as { item: { id: string } }).item.id;

    const profRes = await api('/api/profiles', 'POST', {
      name: 'Node订阅',
      filename: 'node.yaml',
      templates: { 'proxy-groups': [pgId] },
    });
    expect(profRes.status).toBe(201);
    const token = ((await profRes.json()) as { item: { token: string } }).item.token;

    const subRes = await fetch(`${baseUrl}/sub/${token}`);
    expect(subRes.status).toBe(200);
    expect(subRes.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(subRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(subRes.headers.get('x-frame-options')).toBe('DENY');
    expect(subRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(subRes.headers.get('cache-control')).toBe('no-store');
    const doc = parseYamlObject(await subRes.text());
    expect((doc.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(['东京 Node']);

    // 4. SIGTERM 退出校验（Windows 上 libuv 将 SIGTERM 映射为终止信号，故同时兼容 exitCode=0 与 signalCode='SIGTERM'）
    const stopResult = await server.stop('SIGTERM');
    stopped = true;
    expect(stopResult.forcedKill).toBe(false);
    expect(stopResult.exitCode === 0 || stopResult.signalCode === 'SIGTERM').toBe(true);
    await expect(fetch(`${baseUrl}/api/health`)).rejects.toThrow();
  });

  test('ADMIN_PASSWORD 少于 6 位时快速非零退出并输出明确错误', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-bad-pw-'));
    cleanupFns.push(async () => rm(dataDir, { recursive: true, force: true }));

    const port = await getFreePort();
    const server = startServerProc('node', ['src/server/index.ts'], {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
      ADMIN_PASSWORD: '12345',
    });
    cleanupFns.push(async () => {
      await server.stop();
    });

    const exited = await new Promise<{ exitCode: number | null; signalCode: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('短 ADMIN_PASSWORD 未在 5000ms 内退出')), 5000);
        timer.unref();
        server.proc.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ exitCode: code, signalCode: signal });
        });
        server.proc.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );

    expect(exited.exitCode).not.toBeNull();
    expect(exited.exitCode).not.toBe(0);
    expect(server.getStderr()).toContain('ADMIN_PASSWORD');
    expect(server.getStderr()).toContain('6');
  });

  test('P2-7 非法 PORT 环境变量快速非零退出并输出明确错误', async () => {
    for (const badPort of ['8787abc', '0', '70000']) {
      const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-bad-port-'));
      cleanupFns.push(async () => rm(dataDir, { recursive: true, force: true }));

      const server = startServerProc('node', ['src/server/index.ts'], {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: badPort,
        DATA_DIR: dataDir,
        STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
      });
      cleanupFns.push(async () => {
        await server.stop();
      });

      const exited = await new Promise<{ exitCode: number | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`非法 PORT=${badPort} 未及时退出`)), 5000);
        timer.unref();
        server.proc.once('exit', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code });
        });
        server.proc.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      expect(exited.exitCode, badPort).not.toBeNull();
      expect(exited.exitCode, badPort).not.toBe(0);
      expect(server.getStderr(), badPort).toContain('PORT');
    }
  });
});
