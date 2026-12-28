import { serve } from '@hono/node-server';
import { createApp, normalizeSubPath } from './app.ts';
import { createAuthData } from './auth.ts';
import { SourceScheduler } from './scheduler.ts';
import { YamlStore } from './store.ts';

async function main(): Promise<void> {
  const rawPort = (process.env.PORT ?? '8787').trim();
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`环境变量 PORT 非法：${rawPort}（必须为 1-65535 的整数）`);
  }
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`环境变量 PORT 超出有效范围：${rawPort}（必须为 1-65535 的整数）`);
  }
  const host = process.env.HOST ?? '0.0.0.0';
  const dataDir = process.env.DATA_DIR ?? './data';
  const staticDir = process.env.STATIC_DIR ?? './dist/web';
  const subPath = normalizeSubPath(process.env.SUB_PATH);

  const store = new YamlStore(dataDir);
  await store.init();

  // 若首次启动且配置了 ADMIN_PASSWORD，则自动完成管理员初始化
  const seedPassword = process.env.ADMIN_PASSWORD?.trim();
  if (!store.getAuth() && seedPassword) {
    if (seedPassword.length < 6) {
      throw new Error('环境变量 ADMIN_PASSWORD 长度至少为 6 位');
    }
    await store.saveAuth(await createAuthData(seedPassword));
    console.log('[mihomo-sub] 已通过 ADMIN_PASSWORD 初始化管理员密码');
  }

  const scheduler = new SourceScheduler(store);
  scheduler.start();

  const app = createApp({ store, staticDir, subPath });
  const server = serve(
    {
      fetch: app.fetch,
      hostname: host,
      port,
    },
    (info) => {
      console.log(
        `[mihomo-sub] 服务已启动：http://${host}:${info.port} (dataDir=${store.dataDir}, subPath=${subPath})`,
      );
    },
  );

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler.stop();
    // 防止 keep-alive 长连接或挂起请求阻塞进程退出，同时尽力排空在途刷新与串行写队列
    const forceExitTimer = setTimeout(() => process.exit(0), 2000);
    forceExitTimer.unref();
    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    void Promise.allSettled([
      serverClosed,
      scheduler.waitForIdle(),
      store.flushWrites(),
    ]).then(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[mihomo-sub] 启动失败：', err);
  process.exit(1);
});
