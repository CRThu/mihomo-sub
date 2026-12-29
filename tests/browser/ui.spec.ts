import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const SAMPLE_FULL_YAML = `mixed-port: 7890
dns:
  enable: true
proxy-providers:
  demo-provider:
    type: http
    url: https://example.com/provider.yaml
proxies:
  - name: 香港 01
    type: ss
    server: hk.example.com
    port: 8388
  - name: 剩余流量：20GB
    type: ss
    server: info.example.com
    port: 80
  - name: 日本 01
    type: vless
    server: jp.example.com
    port: 443
proxy-groups:
  - name: 节点选择
    type: select
    proxies:
      - DIRECT
rule-providers:
  direct-domain:
    type: http
    behavior: domain
    url: https://example.com/direct.yaml
rules:
  - MATCH,节点选择
`;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配空闲端口')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // 等待子进程完成端口监听
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`测试服务未在 ${timeoutMs}ms 内就绪：${baseUrl}`);
}

test.describe('浏览器真实交互 E2E（Playwright Chromium）', () => {
  let dataDir = '';
  let baseUrl = '';
  let serverProc: ChildProcess | null = null;

  test.beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-pw-'));
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    serverProc = spawn('bun', ['src/server/index.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: dataDir,
        STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
      },
      stdio: 'pipe',
    });
    await waitForHealth(baseUrl);
  });

  test.afterAll(async () => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
      await new Promise((resolve) => serverProc?.once('exit', resolve));
    }
    if (dataDir) {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test('初始化 -> 导入 YAML -> 提取模板 -> 新建规则集 -> 实时预览与手工改名 -> 下发校验 -> 刷新持久化', async ({
    page,
    request,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedResponses: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. 首次初始化管理员密码
    await page.goto(baseUrl);
    await expect(page.getByText('首次启动，请设置管理员密码')).toBeVisible();
    await page.getByLabel('管理员密码').fill('pw-admin-123');
    await page.getByLabel('确认密码').fill('pw-admin-123');
    await page.getByRole('button', { name: '初始化' }).click();

    // 2. 验证顶部导航顺序（按配置流程排布）且空实例默认跳转到 /sources
    const navLinks = page.locator('header nav a');
    await expect(navLinks).toHaveText(['订阅源', '节点筛选', '模板片段', '订阅链接', '设置']);
    await expect(page).toHaveURL(`${baseUrl}/sources`);
    await expect(page.getByRole('heading', { name: '导入订阅源' })).toBeVisible();
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
    const ghIconLink = page.getByRole('link', { name: 'GitHub 仓库' });
    await expect(ghIconLink).toHaveAttribute('href', 'https://github.com/CRTHu/mihomo-sub');
    const repoLink = page.getByRole('link', { name: '@CRTHu' });
    await expect(repoLink).toHaveAttribute('href', 'https://github.com/CRTHu/mihomo-sub');
    const pkg = JSON.parse(await readFile(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };
    await expect(page.locator('footer')).toContainText(`v${pkg.version}`);

    // 3. 导入本地完整 Clash Verge YAML（统一使用 CodeMirror YamlEditorBox）
    await page.getByRole('button', { name: '本地订阅', exact: true }).click();
    await page.getByPlaceholder('如：机场A / 家里自建').fill('演示机场');
    const importCm = page.locator('.cm-content[aria-label="本地 YAML 内容编辑器"]');
    await expect(importCm).toBeVisible();
    await importCm.click();
    await page.keyboard.insertText(SAMPLE_FULL_YAML);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('3 节点')).toBeVisible();
    await expect(page.getByText('本地', { exact: true })).toBeVisible();
    await expect(page.getByText('本地 YAML')).toHaveCount(0);
    await expect(page.getByText('拉取正常')).toHaveCount(0);
    await expect(page.getByText('缓存正常')).toHaveCount(0);
    await expect(page.getByText(/版本 v|UA：|超时：|刷新：/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '节点', exact: true })).toBeVisible();

    // 3.5 验证编辑订阅源弹窗（CodeMirror 6 + 顶部 Ctrl+F 搜索栏不裁切 + 修改落盘）
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const editModal = page.locator('form').filter({ hasText: '编辑订阅源' });
    const cmContent = editModal.locator('.cm-content[data-yaml-editor="true"]');
    await expect(cmContent).toBeVisible();
    await expect(cmContent).toContainText('香港 01');
    await expect(editModal).toContainText('YAML · UTF-8');
    await cmContent.click();
    await page.keyboard.press('Control+f');
    const searchPanel = editModal.locator('.cm-panel.cm-search');
    await expect(searchPanel).toBeVisible();
    await expect(searchPanel.getByRole('button', { name: '上一个', exact: true })).toBeVisible();
    await expect(searchPanel.getByRole('button', { name: '下一个', exact: true })).toBeVisible();
    await expect(searchPanel.getByRole('button', { name: 'all', exact: true })).toHaveCount(0);
    const replaceBtn = searchPanel.getByRole('button', { name: '替换', exact: true });
    await expect(replaceBtn).toBeVisible();
    const panelBox = await searchPanel.boundingBox();
    const replaceBox = await replaceBtn.boundingBox();
    expect(panelBox && replaceBox).toBeTruthy();
    expect(replaceBox!.y + replaceBox!.height).toBeLessThanOrEqual(panelBox!.y + panelBox!.height + 1);
    await page.keyboard.press('Escape');
    await cmContent.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('# edited-marker');
    await editModal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅源已更新')).toBeVisible();

    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(editModal.locator('.cm-content[data-yaml-editor="true"]')).toContainText('# edited-marker');
    await editModal.getByRole('button', { name: '取消', exact: true }).click();

    // 4. 提取为独立模板片段并确认（卡片按钮与弹窗确认按钮同名，且应命中元数据零请求打开）
    const extractDetailRequests: string[] = [];
    const onReq = (req: { url: () => string; method: () => string }) => {
      if (req.method() === 'GET' && /\/api\/sources\/src_/.test(req.url())) {
        extractDetailRequests.push(req.url());
      }
    };
    page.on('request', onReq);
    await page.getByRole('button', { name: '提取', exact: true }).click();
    const extractModal = page.locator('.card').filter({ hasText: '提取可复用模板片段' });
    await expect(extractModal).toBeVisible();
    page.off('request', onReq);
    expect(extractDetailRequests).toEqual([]);
    await extractModal.getByRole('button', { name: '提取', exact: true }).click();
    await expect(page.getByText('已提取 6 个独立模板片段')).toBeVisible();

    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/templates`);
    await expect(page.getByText('模板片段（6）')).toBeVisible();
    const slotChips = page.locator('.card').first().locator('button').filter({
      hasText: /^(全部|base|dns|sniffer|tun|proxy-providers|proxy-groups|rule-providers|rules)$/,
    });
    await expect(slotChips).toHaveText([
      '全部',
      'base',
      'dns',
      'sniffer',
      'tun',
      'proxy-providers',
      'proxy-groups',
      'rule-providers',
      'rules',
    ]);

    // 5. 新建绑定源的节点筛选列表（上下分布 + 右侧真实产出预览 + 默认正则 + 无批量开关/排序/协议白名单）
    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/filters`);
    await expect(page.getByText('批量开关')).toHaveCount(0);
    await expect(page.getByText('协议白名单')).toHaveCount(0);
    await expect(page.getByText('使用正则匹配')).toHaveCount(0);
    await expect(page.getByText('排序方式')).toHaveCount(0);
    // 默认不选中任何订阅源，手动勾选后再预览
    const sourceCheckbox = page.getByRole('checkbox', { name: /演示机场/ });
    await expect(sourceCheckbox).not.toBeChecked();
    await sourceCheckbox.check();
    await expect(page.getByText('节点列表预览')).toBeVisible();
    await expect(page.getByText('输入 3')).toBeVisible();
    await expect(page.getByText('保留 3')).toBeVisible();

    await page.getByPlaceholder('如：香港节点 / 港新专线').fill('通用清洗');
    const excludeBox = page.getByPlaceholder('剩余流量|到期\n官网');
    // 验证末尾回车不会被受控输入框吞掉
    await excludeBox.click();
    await page.keyboard.type('剩余流量');
    await page.keyboard.press('Enter');
    await expect(excludeBox).toHaveValue('剩余流量\n');
    await page.keyboard.type('[invalid');
    await expect(page.getByText(/第 2 行正则无效/)).toBeVisible();
    await excludeBox.fill('剩余流量\n到期');
    await expect(page.getByText('保留 2')).toBeVisible();
    await expect(page.getByText('剔除 1')).toBeVisible();
    await page.getByPlaceholder('如 [{source}] ').fill('[{source}] ');
    await expect(page.getByPlaceholder('如 [{index}]')).toBeVisible();
    await expect(page.getByText('[演示机场] 香港 01')).toBeVisible();
    await expect(page.locator('th', { hasText: '#' })).toBeVisible();
    await expect(page.locator('th', { hasText: /^来源$/ })).toBeVisible();
    await expect(page.locator('th', { hasText: /^协议$/ })).toBeVisible();
    // 校验拆列右对齐后，不同协议宽度（ss / vless）下「来源」与「协议」两列右边缘均齐平
    const previewRows = page.locator('tbody tr');
    const ssSourceBox = await previewRows.nth(0).locator('td').nth(2).locator('span').boundingBox();
    const vlessSourceBox = await previewRows.nth(2).locator('td').nth(2).locator('span').boundingBox();
    const ssProtoBox = await previewRows.nth(0).locator('td').nth(3).locator('span').boundingBox();
    const vlessProtoBox = await previewRows.nth(2).locator('td').nth(3).locator('span').boundingBox();
    expect(ssSourceBox && vlessSourceBox && ssProtoBox && vlessProtoBox).toBeTruthy();
    expect(
      Math.abs(ssSourceBox!.x + ssSourceBox!.width - (vlessSourceBox!.x + vlessSourceBox!.width)),
    ).toBeLessThan(0.5);
    expect(
      Math.abs(ssProtoBox!.x + ssProtoBox!.width - (vlessProtoBox!.x + vlessProtoBox!.width)),
    ).toBeLessThan(0.5);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('节点筛选已创建')).toBeVisible();
    await expect(page.getByText('已有节点筛选（1）')).toBeVisible();
    await expect(page.getByText('来源：演示机场')).toBeVisible();
    await expect(page.getByText('2 节点')).toBeVisible();
    await expect(page.getByText(/排 2 · 前缀/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '克隆', exact: true })).toBeVisible();
    await expect(page.getByText('v1', { exact: true })).toHaveCount(0);

    // 5.5 回到模板片段验证 proxy-groups 可视化配置（标签、右侧操作栏、Mihomo 官方子项、$FILTER: 宏、拖拽排序）与 YAML 无损切换
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/templates`);
    await page.getByText('演示机场 - proxy-groups', { exact: true }).click();
    await expect(page.getByRole('button', { name: '可视化', exact: true })).toBeVisible();
    await expect(page.getByLabel('策略组名称')).toHaveValue('节点选择');
    await expect(page.getByLabel('策略组策略')).toHaveValue('select');
    await expect(page.getByRole('button', { name: '$ALL', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '+ $MATCH', exact: true })).toHaveCount(0);

    // 新增 url-test 组验证官方探测参数直出（无更多参数噪音），再加 load-balance 组验证 strategy 子项
    const selectCard = page.getByRole('region', { name: '策略组 1' });
    await expect(selectCard.getByText('自动测速参数')).toHaveCount(0);
    await expect(selectCard.getByText('更多参数')).toHaveCount(0);
    await expect(selectCard.getByRole('button', { name: '删除', exact: true })).toBeVisible();
    // 校验顶部操作栏的「删除」按钮单行呈现不折行
    const delBox = await selectCard.getByRole('button', { name: '删除', exact: true }).boundingBox();
    expect(delBox && delBox.height < 36).toBe(true);

    await page.getByRole('button', { name: '添加策略组', exact: true }).click();
    const autoCard = page.getByRole('region', { name: '策略组 2' });
    await autoCard.getByLabel('策略组名称').fill('自动测速');
    await autoCard.getByLabel('策略组策略').selectOption('url-test');
    await expect(autoCard.getByText('自动测速参数')).toBeVisible();
    await expect(autoCard.getByText('测速 URL')).toBeVisible();
    await expect(autoCard.getByText('容差（ms）')).toBeVisible();
    await expect(autoCard.getByLabel('超时（ms）')).toBeVisible();
    await expect(autoCard.getByLabel('最大失败次数')).toBeVisible();
    await autoCard.getByLabel('容差（ms）').fill('50');
    await autoCard.getByLabel('超时（ms）').fill('5000');
    await autoCard.getByLabel('最大失败次数').fill('3');
    await autoCard.getByLabel('期望状态码').fill('204');
    await autoCard.getByLabel('懒加载（lazy）').selectOption('true');
    // 勾选节点筛选（$FILTER:）与内置目标，验证移除 ←/→ 箭头并支持拖拽排序
    await autoCard.getByRole('button', { name: /通用清洗/ }).click();
    await expect(autoCard.getByText('$FILTER:通用清洗')).toBeVisible();
    await autoCard.getByRole('button', { name: 'DIRECT', exact: true }).click();
    await expect(autoCard.getByRole('button', { name: /前移|后移/ })).toHaveCount(0);
    const chipFilter = autoCard.locator('span[draggable="true"]', { hasText: '$FILTER:通用清洗' });
    const chipDirect = autoCard.locator('span[draggable="true"]', { hasText: 'DIRECT' });
    await chipDirect.dragTo(chipFilter);
    await expect(autoCard.locator('span[draggable="true"]').first()).toContainText('DIRECT');

    // 再加一个 load-balance 组校验 strategy 子项
    await page.getByRole('button', { name: '添加策略组', exact: true }).click();
    const lbCard = page.getByRole('region', { name: '策略组 3' });
    await lbCard.getByLabel('策略组名称').fill('负载均衡');
    await lbCard.getByLabel('策略组策略').selectOption('load-balance');
    await expect(lbCard.getByText('负载均衡与探测参数')).toBeVisible();
    await lbCard.getByLabel('负载均衡策略').selectOption('round-robin');
    await lbCard.getByRole('button', { name: 'DIRECT', exact: true }).click();

    // 切换 YAML 视图（CodeMirror 6）校验已同步生成标准 YAML；写坏语法时阻止切回可视化
    await page.getByRole('button', { name: 'YAML', exact: true }).click();
    const pgCm = page.locator('.cm-content[aria-label="策略组 YAML 内容编辑器"]');
    await expect(pgCm).toContainText('type: url-test');
    await expect(pgCm).toContainText('tolerance: 50');
    await expect(pgCm).toContainText('timeout: 5000');
    await expect(pgCm).toContainText('max-failed-times: 3');
    await expect(pgCm).toContainText('expected-status: 204');
    await expect(pgCm).toContainText('lazy: true');
    await expect(pgCm).toContainText('$FILTER:通用清洗');
    await expect(pgCm).toContainText('strategy: round-robin');
    await pgCm.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.keyboard.insertText('proxy-groups: [unclosed');
    await expect(page.getByText(/当前 YAML 暂无法切换可视化/)).toBeVisible();
    await expect(page.getByRole('button', { name: '可视化', exact: true })).toBeDisabled();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+v');
    await expect(page.getByRole('button', { name: '可视化', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已保存')).toBeVisible();
    // 保存后右侧编辑面板须保留当前模板，不应被清空
    await expect(page.getByRole('heading', { name: '编辑模板片段' })).toBeVisible();
    await expect(pgCm).toContainText('strategy: round-robin');
    await page.getByRole('button', { name: '可视化', exact: true }).click();

    // 6. 新建订阅链接（默认 mihomo-sub-1 / mihomo-sub-1.yaml，改名联动），仅勾选模板片段
    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/profiles`);
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(page.getByText('选择节点列表')).toHaveCount(0);
    await expect(page.getByLabel('订阅名称')).toHaveValue('mihomo-sub-1');
    await expect(page.getByLabel('客户端显示文件名')).toHaveValue('mihomo-sub-1.yaml');
    await page.getByLabel('订阅名称').fill('main-profile');
    await expect(page.getByLabel('客户端显示文件名')).toHaveValue('main-profile.yaml');
    await page.getByLabel('订阅名称').fill('mihomo-sub-1');
    await expect(page.getByLabel('客户端显示文件名')).toHaveValue('mihomo-sub-1.yaml');

    const checkTemplate = async (label: string) => {
      await page.getByRole('checkbox', { name: label, exact: true }).check();
    };
    await checkTemplate('演示机场 - base');
    await checkTemplate('演示机场 - dns');
    await checkTemplate('演示机场 - proxy-providers');
    await checkTemplate('演示机场 - proxy-groups');
    await checkTemplate('演示机场 - rule-providers');
    await checkTemplate('演示机场 - rules');

    await expect(page.getByText('由 proxy-groups 汇总')).toBeVisible();
    await expect(page.getByText('自动引入：')).toHaveCount(0);
    await expect(page.getByText('空策略组处理')).toHaveCount(0);
    await expect(page.getByText('节点重名策略')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '重置', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '复制', exact: true })).toBeVisible();
    await expect(page.getByText('通用清洗（2）')).toBeVisible();
    await expect(page.getByText('节点 2')).toBeVisible();
    await expect(page.getByText(/剔除 \d+/)).toHaveCount(0);

    // 默认停留在「结构预览」（CodeMirror 6 只读预览，proxies/proxy-groups 保留宏，rules 展开）
    const structPreview = page.locator('.cm-content[aria-label="YAML 预览"]');
    await expect(structPreview).toContainText('mixed-port: 7890');
    await expect(structPreview).toContainText('proxy-providers:');
    await expect(structPreview).toContainText('rule-providers:');
    await expect(structPreview).toContainText('$FILTER:通用清洗');
    await expect(structPreview).not.toContainText('[演示机场] 香港 01');
    await expect(page.getByText('只读 · YAML · Ctrl+F 搜索')).toBeVisible();

    // 切到「完整输出」校验真实展开后的节点 YAML、折叠箭头点击宽度与只读态 Ctrl+F 搜索
    await page.getByRole('button', { name: '完整输出', exact: true }).click();
    const fullPreview = page.locator('.cm-content[aria-label="YAML 预览"]');
    await expect(fullPreview).toContainText('[演示机场] 香港 01');
    await expect(fullPreview).toContainText('[演示机场] 日本 01');
    const foldBox = await page.locator('.cm-foldGutter .cm-gutterElement').nth(1).boundingBox();
    expect(foldBox && foldBox.width >= 22).toBe(true);
    await fullPreview.click();
    await page.keyboard.press('Control+f');
    const roSearch = page.locator('.cm-panel.cm-search');
    await expect(roSearch).toBeVisible();
    await expect(roSearch.getByRole('button', { name: '替换', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 切换到只读「节点明细」确认仅展示最终保留节点名、无原名箭头、无剔除节点与手工改名/隐藏按钮
    await page.getByRole('button', { name: '节点明细' }).click();
    await expect(page.getByText('[演示机场] 香港 01')).toBeVisible();
    await expect(page.getByText('→')).toHaveCount(0);
    await expect(page.getByText('剩余流量：20GB')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '改名' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '隐藏' })).toHaveCount(0);

    // 7. 保存配置并直接请求页面展示的 /sub/:token 核验后端输出一致
    await page.getByRole('button', { name: '完整输出', exact: true }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅配置已保存')).toBeVisible();
    await expect(page.getByText('未保存', { exact: true })).toHaveCount(0);

    const subUrl = (await page.locator('code').first().textContent())?.trim() ?? '';
    expect(subUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/sub\/[A-Za-z0-9_-]{16,}$/);
    const subRes = await request.get(subUrl);
    expect(subRes.status()).toBe(200);
    expect(subRes.headers()['profile-update-interval']).toBe('24');
    expect(subRes.headers()['content-disposition']).toContain('mihomo-sub-1.yaml');
    const subText = await subRes.text();
    expect(subText).toContain('[演示机场] 香港 01');
    expect(subText).toContain('[演示机场] 日本 01');
    expect(subText).not.toContain('剩余流量：20GB');

    // 8. 刷新、直达路径、浏览器后退与根路径/未知路径重定向
    await page.reload();
    await expect(page).toHaveURL(`${baseUrl}/profiles`);
    await expect(page.getByText('mihomo-sub-1')).toBeVisible();
    await page.getByRole('button', { name: '完整输出', exact: true }).click();
    await expect(page.locator('.cm-content[aria-label="YAML 预览"]')).toContainText('[演示机场] 香港 01');

    // 8.5 回到模板片段确认引用名以内联 tag 形式呈现（不占独立「引用：」行）
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await expect(page.getByText(/^引用：/)).toHaveCount(0);
    await expect(page.locator('span[title="引用：mihomo-sub-1"]').first()).toBeVisible();

    // 8.55 回到订阅源确认已有列表置顶、导入表单默认折叠、引用以第一行内联气泡展示
    await page.getByRole('link', { name: '订阅源', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/sources`);
    await expect(page.getByRole('heading', { name: '已有订阅源（1）' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '导入订阅源' })).toHaveCount(0);
    await expect(page.getByText(/^被订阅引用：/)).toHaveCount(0);
    const demoSourceRow = page.locator('div.p-4').filter({ hasText: '演示机场' });
    await expect(demoSourceRow.locator('span[title^="引用："]')).toContainText('通用清洗');

    // 8.6 设置页动态修改订阅路径（/sub -> /my-feed）即时生效
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/settings`);
    await page.getByLabel('订阅路径前缀').fill('/my-feed');
    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅路径已更新为 /my-feed')).toBeVisible();
    const token = subUrl.split('/').pop()!;
    expect((await request.get(`${baseUrl}/my-feed/${token}`)).status()).toBe(200);
    expect((await request.get(`${baseUrl}/sub/${token}`)).status()).toBe(404);

    await page.goto(`${baseUrl}/filters`);
    await expect(page).toHaveURL(`${baseUrl}/filters`);
    await expect(page.getByText('已有节点筛选（1）')).toBeVisible();

    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await expect(page).toHaveURL(`${baseUrl}/templates`);
    await page.goBack();
    await expect(page).toHaveURL(`${baseUrl}/filters`);
    await expect(page.getByText('已有节点筛选（1）')).toBeVisible();

    await page.goto(baseUrl);
    await expect(page).toHaveURL(`${baseUrl}/profiles`);
    await expect(page.getByText('mihomo-sub-1')).toBeVisible();

    await page.goto(`${baseUrl}/unknown-route`);
    await expect(page).toHaveURL(`${baseUrl}/profiles`);
    await expect(page.getByText('mihomo-sub-1')).toBeVisible();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(failedResponses).toEqual([]);
  });

  test('远程订阅失败回退：拉取失败徽标、错误文案、保留上次成功时间与节点、恢复后转正常', async ({ page }) => {
    let mode: 'ok' | 'fail' = 'ok';
    const upstream = http.createServer((_req, res) => {
      if (mode === 'fail') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('upstream boom');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/yaml',
        'Subscription-Userinfo': 'upload=0; download=470000000000; total=0',
      });
      res.end(
        `proxies:\n  - name: 远程香港\n    type: ss\n    server: hk.remote.example\n    port: 8388\n`,
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const addr = upstream.address();
    if (!addr || typeof addr === 'string') {
      upstream.close();
      throw new Error('模拟上游启动失败');
    }

    try {
      await page.goto(baseUrl);
      await page.getByLabel('管理员密码').fill('pw-admin-123');
      await page.getByRole('button', { name: '登录' }).click();
      await page.getByRole('link', { name: '订阅源', exact: true }).click();
      await expect(page).toHaveURL(`${baseUrl}/sources`);
      await expect(page.getByRole('heading', { name: '导入订阅源' })).toHaveCount(0);
      await page.getByRole('button', { name: '新建', exact: true }).click();
      await expect(page.getByRole('heading', { name: '导入订阅源' })).toBeVisible();
      await page.getByRole('button', { name: '远程订阅', exact: true }).click();

      const createForm = page.locator('form').first();
      await createForm.getByPlaceholder('如：机场A / 家里自建').fill('远程测试源');
      await createForm.getByPlaceholder('https://...').fill(`http://127.0.0.1:${addr.port}/sub`);
      await createForm.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByRole('heading', { name: '导入订阅源' })).toHaveCount(0);

      const card = page.locator('div.p-4').filter({ hasText: '远程测试源' });
      await expect(card.getByText('拉取正常')).toBeVisible();
      await expect(card.getByRole('button', { name: '提取', exact: true })).toBeDisabled();
      await expect(card).toContainText('/ ∞');
      const successTextBefore = (await card.getByText(/最近成功：/).textContent())?.trim() ?? '';
      expect(successTextBefore).toMatch(/最近成功：\d{4}\//);

      // 切换上游返回 HTTP 503 并点击刷新
      mode = 'fail';
      await card.getByRole('button', { name: '刷新', exact: true }).click();
      await expect(card.getByText('拉取失败')).toBeVisible();
      await expect(card.getByText('拉取正常')).toHaveCount(0);
      await expect(card.getByText(/错误：.*HTTP 503/)).toBeVisible();
      expect((await card.getByText(/最近成功：/).textContent())?.trim()).toBe(successTextBefore);

      // 查看节点仍保留上次成功的缓存节点
      await card.getByRole('button', { name: '节点', exact: true }).click();
      const nodeModal = page.locator('.card').filter({ hasText: '原始节点' });
      await expect(nodeModal.getByText('远程香港')).toBeVisible();
      await nodeModal.getByRole('button', { name: '关闭' }).click();

      // 恢复上游后刷新回到拉取正常且清除错误
      mode = 'ok';
      await card.getByRole('button', { name: '刷新', exact: true }).click();
      await expect(card.getByText('拉取正常')).toBeVisible();
      await expect(card.getByText('拉取失败')).toHaveCount(0);
      await expect(card.getByText(/错误：/)).toHaveCount(0);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

interface ExpectedHttpRule {
  method: string;
  urlPattern: RegExp;
  status: number;
}

interface IsolatedServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startIsolatedServer(): Promise<IsolatedServer> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mihomo-sub-pw-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn('bun', ['src/server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: path.resolve(process.cwd(), 'dist/web'),
    },
    stdio: 'pipe',
    windowsHide: true,
  });
  let stderrTail = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  try {
    await waitForHealth(baseUrl);
  } catch (err) {
    proc.kill();
    await new Promise((resolve) => proc.once('exit', resolve));
    proc.stdout?.removeAllListeners();
    proc.stderr?.removeAllListeners();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    await rm(dataDir, { recursive: true, force: true });
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${stderrTail}`);
  }
  return {
    baseUrl,
    close: async () => {
      if (proc.exitCode === null && !proc.killed) {
        const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
        proc.kill();
        await exited;
      }
      proc.stdout?.removeAllListeners();
      proc.stderr?.removeAllListeners();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function trackPageErrors(page: Page, expectedHttp: ExpectedHttpRule[] = []) {
  const pageErrors: string[] = [];
  const unexpectedConsoleErrors: string[] = [];
  const unexpectedResponses: string[] = [];
  const matchedExpected: string[] = [];
  const expectedStatuses = new Set(expectedHttp.map((r) => r.status));

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const resourceMatch = text.match(/Failed to load resource: the server responded with a status of (\d{3})/);
    if (resourceMatch && expectedStatuses.has(Number(resourceMatch[1]))) {
      return;
    }
    unexpectedConsoleErrors.push(text);
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    const method = res.request().method();
    const url = res.url();
    const hit = expectedHttp.find(
      (rule) => rule.method === method && rule.status === status && rule.urlPattern.test(url),
    );
    const label = `${method} ${status} ${url}`;
    if (hit) matchedExpected.push(label);
    else unexpectedResponses.push(label);
  });

  return {
    assertClean: () => {
      expect(pageErrors, 'unexpected pageerror').toEqual([]);
      expect(unexpectedConsoleErrors, 'unexpected console.error').toEqual([]);
      expect(unexpectedResponses, 'unexpected HTTP >=400').toEqual([]);
    },
    matchedExpected,
  };
}

async function setupAdmin(page: Page, baseUrl: string, password = 'pw-admin-123'): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByText('首次启动，请设置管理员密码')).toBeVisible();
  await page.getByLabel('管理员密码').fill(password);
  await page.getByLabel('确认密码').fill(password);
  await page.getByRole('button', { name: '初始化' }).click();
  await expect(page).toHaveURL(`${baseUrl}/sources`);
}

async function importLocalSource(
  page: Page,
  name: string,
  yamlText: string,
): Promise<void> {
  const createHeading = page.getByRole('heading', { name: '导入订阅源' });
  if (!(await createHeading.isVisible())) {
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(createHeading).toBeVisible();
  }
  await page.getByRole('button', { name: '本地订阅', exact: true }).click();
  await page.getByPlaceholder('如：机场A / 家里自建').fill(name);
  const cm = page.locator('.cm-content[aria-label="本地 YAML 内容编辑器"]');
  await expect(cm).toBeVisible();
  await cm.click();
  await page.keyboard.insertText(yamlText);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('本地 YAML 订阅源已导入')).toBeVisible();
}

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    srv.close();
    throw new Error('模拟上游启动失败');
  }
  return {
    url: `http://127.0.0.1:${addr.port}/sub`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test.describe('认证与设置：错误提示、改密、登出与备份恢复', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('初始化校验 -> 错误密码登录 -> 改密校验与会话保持 -> 备份导出/异常拒绝/恢复 -> 登出', async ({
    page,
    context,
    request,
  }) => {
    const tracker = trackPageErrors(page, [
      { method: 'POST', urlPattern: /\/api\/auth\/login$/, status: 401 },
      { method: 'POST', urlPattern: /\/api\/backup$/, status: 400 },
    ]);

    // 1. 初始化页校验：短密码（HTML5 minLength）与两次密码不一致
    await page.goto(srv.baseUrl);
    await expect(page.getByText('首次启动，请设置管理员密码')).toBeVisible();
    const setupPwdInput = page.getByLabel('管理员密码');
    const setupConfirmInput = page.getByLabel('确认密码');
    await setupPwdInput.fill('12345');
    expect(await setupPwdInput.evaluate((el) => (el as HTMLInputElement).validity.tooShort)).toBe(true);
    await setupPwdInput.fill('pw-admin-123');
    await setupConfirmInput.fill('pw-mismatch-456');
    await page.getByRole('button', { name: '初始化' }).click();
    await expect(page.getByText('两次输入的密码不一致')).toBeVisible();

    await setupConfirmInput.fill('pw-admin-123');
    await page.getByRole('button', { name: '初始化' }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/sources`);

    // 2. 导入一个本地订阅源以便校验备份导出与恢复
    await importLocalSource(
      page,
      '备份测试源',
      `proxies:\n  - name: 备份节点-1\n    type: ss\n    server: bk.example.com\n    port: 8388\n`,
    );
    await expect(page.locator('div.p-4').filter({ hasText: '备份测试源' })).toBeVisible();

    // 3. 登出跳转登录页，验证错误密码提示 401
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByText('登录管理后台')).toBeVisible();
    await page.getByLabel('管理员密码').fill('wrong-password-999');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByText('密码错误')).toBeVisible();
    expect(tracker.matchedExpected.some((e) => e.includes('401') && e.includes('/api/auth/login'))).toBe(true);

    // 4. 正确密码登录进入设置页，校验修改密码长度限制与改密成功（当前会话保持有效、旧 Cookie 失效）
    await page.getByLabel('管理员密码').fill('pw-admin-123');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('heading', { name: /已有订阅源/ })).toBeVisible();
    await expect(page).toHaveURL(`${srv.baseUrl}/sources`);
    const oldCookies = await context.cookies();
    const oldSessionCookie = oldCookies.find((c) => c.name === 'mihomo_sub_session');
    expect(oldSessionCookie).toBeTruthy();

    await page.getByRole('link', { name: '设置', exact: true }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/settings`);

    const newPwdInput = page.getByLabel('新密码（至少 6 位）');
    const confirmNewPwdInput = page.getByLabel('确认新密码');
    await newPwdInput.fill('short');
    await confirmNewPwdInput.fill('short');
    expect(await newPwdInput.evaluate((el) => (el as HTMLInputElement).validity.tooShort)).toBe(true);
    await page.getByRole('button', { name: '修改密码' }).click();
    await expect(page.getByText('管理员密码已修改，其他旧会话已失效')).toHaveCount(0);

    await newPwdInput.fill('new-admin-456');
    await confirmNewPwdInput.fill('mismatch-789');
    await page.getByRole('button', { name: '修改密码' }).click();
    await expect(page.getByText('两次输入的密码不一致')).toBeVisible();
    await expect(page.getByText('管理员密码已修改，其他旧会话已失效')).toHaveCount(0);

    await confirmNewPwdInput.fill('new-admin-456');
    await page.getByRole('button', { name: '修改密码' }).click();
    await expect(page.getByText('管理员密码已修改，其他旧会话已失效')).toBeVisible();
    await expect(newPwdInput).toHaveValue('');
    await expect(confirmNewPwdInput).toHaveValue('');

    // 刷新后当前会话仍有效，而改密前采集的旧 Cookie 已被吊销
    await page.reload();
    await expect(page).toHaveURL(`${srv.baseUrl}/settings`);
    await expect(page.getByRole('heading', { name: '修改管理员密码' })).toBeVisible();
    const oldCookieRes = await request.get(`${srv.baseUrl}/api/sources`, {
      headers: { Cookie: `${oldSessionCookie!.name}=${oldSessionCookie!.value}` },
    });
    expect(oldCookieRes.status()).toBe(401);

    // 5. 导出备份触发真实 YAML 下载并校验内容
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出备份', exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^mihomo-sub-backup-\d{4}-\d{2}-\d{2}\.yaml$/);
    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const backupYaml = await readFile(downloadPath!, 'utf8');
    expect(backupYaml).toContain('备份测试源');
    expect(backupYaml).toContain('备份节点-1');

    // 6. 导入非法 YAML 备份被拒绝并弹出错误提示
    const backupFileInput = page.locator('label', { hasText: '导入备份' }).locator('input[type="file"]');
    page.once('dialog', (d) => {
      expect(d.message()).toContain('导入备份将覆盖当前全部');
      void d.accept();
    });
    await backupFileInput.setInputFiles({
      name: 'invalid-backup.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from('version: [unclosed', 'utf8'),
    });
    await expect(page.getByRole('status').filter({ hasText: /YAML|备份|解析|格式/ })).toBeVisible();
    expect(tracker.matchedExpected.some((e) => e.includes('400') && e.includes('/api/backup'))).toBe(true);

    // 7. 删除源后导入合法备份，验证数据完整恢复
    await page.getByRole('link', { name: '订阅源', exact: true }).click();
    const srcCard = page.locator('div.p-4').filter({ hasText: '备份测试源' });
    await expect(srcCard).toBeVisible();
    page.once('dialog', (d) => void d.accept());
    await srcCard.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('订阅源已删除')).toBeVisible();
    await expect(srcCard).toHaveCount(0);

    await page.getByRole('link', { name: '设置', exact: true }).click();
    page.once('dialog', (d) => void d.accept());
    await backupFileInput.setInputFiles({
      name: download.suggestedFilename(),
      mimeType: 'text/yaml',
      buffer: Buffer.from(backupYaml, 'utf8'),
    });
    await expect(page.getByText('备份已恢复')).toBeVisible();

    await page.getByRole('link', { name: '订阅源', exact: true }).click();
    await expect(page.locator('div.p-4').filter({ hasText: '备份测试源' })).toBeVisible();

    // 8. 登出前校验安全响应头与 Cookie 可用，登出后确认旧 Cookie 立即失效（sessionSecret 轮换）且旧密码失效
    const preLogoutCookie = (await context.cookies()).find((c) => c.name === 'mihomo_sub_session');
    expect(preLogoutCookie).toBeTruthy();
    const preLogoutCookieHeader = { Cookie: `${preLogoutCookie!.name}=${preLogoutCookie!.value}` };
    const beforeLogoutRes = await request.get(`${srv.baseUrl}/api/sources`, {
      headers: preLogoutCookieHeader,
    });
    expect(beforeLogoutRes.status()).toBe(200);
    expect(beforeLogoutRes.headers()['x-content-type-options']).toBe('nosniff');
    expect(beforeLogoutRes.headers()['x-frame-options']).toBe('DENY');
    expect(beforeLogoutRes.headers()['referrer-policy']).toBe('no-referrer');
    expect(beforeLogoutRes.headers()['cache-control']).toBe('no-store');

    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByText('登录管理后台')).toBeVisible();
    const afterLogoutRes = await request.get(`${srv.baseUrl}/api/sources`, {
      headers: preLogoutCookieHeader,
    });
    expect(afterLogoutRes.status()).toBe(401);
    expect(afterLogoutRes.headers()['cache-control']).toBe('no-store');
    await page.getByLabel('管理员密码').fill('pw-admin-123');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByText('密码错误')).toBeVisible();
    await page.getByLabel('管理员密码').fill('new-admin-456');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('heading', { name: /已有订阅源/ })).toBeVisible();
    await expect(page).toHaveURL(`${srv.baseUrl}/sources`);

    tracker.assertClean();
  });
});

test.describe('订阅源管理：编辑远程源、节点弹窗、停用与删除引用保护', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('远程源编辑并持久化 -> 节点弹窗查看/关闭 -> 删除取消/成功 vs 409 引用拦截', async ({ page }) => {
    let lastUserAgent = '';
    const upstream = await startMockUpstream((req, res) => {
      lastUserAgent = String(req.headers['user-agent'] ?? '');
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end(
        `proxies:\n  - name: 远程节点-A\n    type: ss\n    server: a.remote.test\n    port: 8388\n  - name: 远程节点-B\n    type: vless\n    server: b.remote.test\n    port: 443\n`,
      );
    });
    const tracker = trackPageErrors(page, [
      { method: 'DELETE', urlPattern: /\/api\/sources\/src_/, status: 409 },
    ]);

    try {
      await setupAdmin(page, srv.baseUrl);
      await page.getByRole('button', { name: '远程订阅', exact: true }).click();
      const createForm = page.locator('form').first();
      await createForm.getByPlaceholder('如：机场A / 家里自建').fill('远端原名');
      await createForm.getByPlaceholder('https://...').fill(upstream.url);
      await createForm.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('远程订阅源已添加并拉取成功')).toBeVisible();

      const oldCard = page.locator('div.p-4').filter({ hasText: '远端原名' });
      await expect(oldCard.getByText('2 节点')).toBeVisible();

      // 节点弹窗展示全部节点并正常关闭
      await oldCard.getByRole('button', { name: '节点', exact: true }).click();
      const nodeModal = page.locator('.card').filter({ hasText: '原始节点（2）' });
      await expect(nodeModal).toBeVisible();
      await expect(nodeModal.getByText('远程节点-A')).toBeVisible();
      await expect(nodeModal.getByText('a.remote.test:8388')).toBeVisible();
      await expect(nodeModal.getByText('远程节点-B')).toBeVisible();
      await expect(nodeModal.getByText('b.remote.test:443')).toBeVisible();
      await nodeModal.getByRole('button', { name: '关闭' }).click();
      await expect(nodeModal).toHaveCount(0);

      // 编辑远程源名称、User-Agent、超时与刷新间隔，并核验刷新请求携带新 UA
      await oldCard.getByRole('button', { name: '编辑', exact: true }).click();
      const editForm = page.locator('form').filter({ hasText: '编辑订阅源 · 远程订阅' });
      await expect(editForm).toBeVisible();
      await editForm.getByLabel('名称').fill('远端新名');
      await editForm.getByLabel('User-Agent').fill('custom-mihomo-ua/2.0');
      await editForm.getByLabel('拉取超时（秒）').fill('25');
      await editForm.getByLabel('刷新间隔（分钟，0=手动）').fill('90');
      await editForm.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('订阅源已更新')).toBeVisible();

      const renamedCard = page.locator('div.p-4').filter({ hasText: '远端新名' });
      await expect(renamedCard).toBeVisible();
      await renamedCard.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(editForm.getByLabel('名称')).toHaveValue('远端新名');
      await expect(editForm.getByLabel('User-Agent')).toHaveValue('custom-mihomo-ua/2.0');
      await expect(editForm.getByLabel('拉取超时（秒）')).toHaveValue('25');
      await expect(editForm.getByLabel('刷新间隔（分钟，0=手动）')).toHaveValue('90');
      await editForm.getByRole('button', { name: '取消', exact: true }).click();

      await renamedCard.getByRole('button', { name: '刷新', exact: true }).click();
      await expect(page.getByText('「远端新名」刷新成功')).toBeVisible();
      expect(lastUserAgent).toBe('custom-mihomo-ua/2.0');

      // 停用/启用切换
      await renamedCard.getByRole('button', { name: '停用', exact: true }).click();
      await expect(renamedCard.getByText('已停用', { exact: true })).toBeVisible();
      await renamedCard.getByRole('button', { name: '启用', exact: true }).click();
      await expect(renamedCard.getByText('已停用', { exact: true })).toHaveCount(0);

      // 删除未引用源：取消确认保留，确认后彻底删除
      page.once('dialog', (d) => {
        expect(d.message()).toContain('远端新名');
        void d.dismiss();
      });
      await renamedCard.getByRole('button', { name: '删除', exact: true }).click();
      await expect(renamedCard).toBeVisible();

      page.once('dialog', (d) => void d.accept());
      await renamedCard.getByRole('button', { name: '删除', exact: true }).click();
      await expect(page.getByText('订阅源已删除')).toBeVisible();
      await expect(renamedCard).toHaveCount(0);

      // 引用保护：本地源被节点筛选引用后 DELETE 返回 409 且错误提示可见
      await importLocalSource(
        page,
        '受保护源',
        `proxies:\n  - name: 节点-P1\n    type: ss\n    server: p1.example.com\n    port: 8388\n`,
      );
      await page.getByRole('link', { name: '节点筛选', exact: true }).click();
      await page.getByPlaceholder('如：香港节点 / 港新专线').fill('保护引用筛选');
      await page.getByRole('checkbox', { name: /受保护源/ }).check();
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('节点筛选已创建')).toBeVisible();

      await page.getByRole('link', { name: '订阅源', exact: true }).click();
      const protectedCard = page.locator('div.p-4').filter({ hasText: '受保护源' });
      page.once('dialog', (d) => void d.accept());
      await protectedCard.getByRole('button', { name: '删除', exact: true }).click();
      await expect(page.getByText(/订阅源仍被以下配置引用.*保护引用筛选/)).toBeVisible();
      await expect(protectedCard).toBeVisible();
      expect(tracker.matchedExpected.some((e) => e.includes('409') && e.includes('/api/sources/'))).toBe(true);

      tracker.assertClean();
    } finally {
      await upstream.close();
    }
  });
});

test.describe('节点筛选：空源校验、编辑、克隆、删除引用拦截与停用源预览', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('空 sourceIds 校验 -> 创建/编辑/克隆/删除 -> 409 引用拦截 -> 停用源排除预览', async ({ page }) => {
    const tracker = trackPageErrors(page, [
      { method: 'DELETE', urlPattern: /\/api\/rulesets\/rs_/, status: 409 },
    ]);

    await setupAdmin(page, srv.baseUrl);
    await importLocalSource(
      page,
      '源-Alpha',
      `proxies:\n  - name: Alpha-1\n    type: ss\n    server: a1.example.com\n    port: 8388\n  - name: Alpha-2\n    type: ss\n    server: a2.example.com\n    port: 8388\n`,
    );
    await importLocalSource(
      page,
      '源-Beta',
      `proxies:\n  - name: Beta-1\n    type: vless\n    server: b1.example.com\n    port: 443\n`,
    );

    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    const editorCard = page.locator('.card').first();
    const listCard = page.locator('.card').nth(1);

    // 1. 空 sourceIds 校验
    await editorCard.getByPlaceholder('如：香港节点 / 港新专线').fill('未选源筛选');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('请至少绑定一个订阅源')).toBeVisible();
    await expect(listCard.getByText('已有节点筛选（0）')).toBeVisible();

    // 2. 绑定两源并调序、添加替换规则、创建筛选
    await editorCard.getByRole('checkbox', { name: /源-Alpha/ }).check();
    await editorCard.getByRole('checkbox', { name: /源-Beta/ }).check();
    await expect(editorCard.getByText('输入 3')).toBeVisible();
    await editorCard.getByRole('button', { name: '下移', exact: true }).first().click();
    await expect(editorCard.locator('tbody tr').first()).toContainText('Beta-1');
    await editorCard.getByRole('button', { name: '+ 添加替换', exact: true }).click();
    await editorCard.getByPlaceholder('正则查找').fill('Alpha-');
    await editorCard.getByPlaceholder('替换为').fill('A');
    await expect(editorCard.getByText('A1', { exact: true })).toBeVisible();
    await editorCard.getByPlaceholder('如：香港节点 / 港新专线').fill('双源筛选');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('节点筛选已创建')).toBeVisible();
    await expect(listCard.getByText('已有节点筛选（1）')).toBeVisible();

    // 3. 编辑已有筛选
    const primaryRow = listCard.locator('div.p-4').filter({ hasText: '双源筛选' });
    await primaryRow.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(editorCard.getByRole('heading', { name: '编辑节点筛选' })).toBeVisible();
    await editorCard.getByPlaceholder('用途备注').fill('已更新备注');
    await editorCard.getByPlaceholder('如 [{source}] ').fill('[{source}] ');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText(/节点筛选已更新/)).toBeVisible();
    await expect(primaryRow.getByText('已更新备注')).toBeVisible();

    // 4. 克隆筛选并保存
    await primaryRow.getByRole('button', { name: '克隆', exact: true }).click();
    await expect(editorCard.getByRole('heading', { name: '新建节点筛选' })).toBeVisible();
    await expect(editorCard.getByPlaceholder('如：香港节点 / 港新专线')).toHaveValue('双源筛选-copy');
    await expect(editorCard.getByText('未保存', { exact: true })).toBeVisible();
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('节点筛选已创建')).toBeVisible();
    await expect(listCard.getByText('已有节点筛选（2）')).toBeVisible();

    // 5. 删除未引用克隆（先取消保留，再确认删除）
    const cloneRow = listCard.locator('div.p-4').filter({ hasText: '双源筛选-copy' });
    page.once('dialog', (d) => void d.dismiss());
    await cloneRow.getByRole('button', { name: '删除', exact: true }).click();
    await expect(cloneRow).toBeVisible();
    page.once('dialog', (d) => void d.accept());
    await cloneRow.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('节点筛选已删除')).toBeVisible();
    await expect(listCard.getByText('已有节点筛选（1）')).toBeVisible();

    // 6. 被订阅链接引用的筛选禁止删除（409）
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByLabel('名称', { exact: true }).fill('引用筛选策略组');
    await page.getByRole('region', { name: '策略组 1' }).getByRole('button', { name: /双源筛选/ }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();

    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByRole('checkbox', { name: '引用筛选策略组', exact: true }).check();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅配置已保存')).toBeVisible();

    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    const refRow = listCard.locator('div.p-4').filter({ hasText: '双源筛选' });
    await expect(refRow.getByText(/引用：mihomo-sub-1/)).toBeVisible();
    page.once('dialog', (d) => void d.accept());
    await refRow.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText(/节点筛选仍被以下订阅链接引用.*mihomo-sub-1/)).toBeVisible();
    await expect(refRow).toBeVisible();
    expect(tracker.matchedExpected.some((e) => e.includes('409') && e.includes('/api/rulesets/'))).toBe(true);

    // 7. 停用 源-Alpha 后回到节点筛选编辑预览，应排除已停用源的节点
    await page.getByRole('link', { name: '订阅源', exact: true }).click();
    const alphaCard = page.locator('div.p-4').filter({ hasText: '源-Alpha' });
    await alphaCard.getByRole('button', { name: '停用', exact: true }).click();
    await expect(alphaCard.getByText('已停用', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    await refRow.getByRole('button', { name: '编辑', exact: true }).click();
    const alphaOption = editorCard.locator('div.rounded-lg').filter({ hasText: '源-Alpha' }).first();
    await expect(alphaOption.getByText('已停用', { exact: true })).toBeVisible();
    await expect(editorCard.getByText('输入 1')).toBeVisible();
    await expect(editorCard.getByText('保留 1')).toBeVisible();
    await expect(editorCard.locator('tbody')).toContainText('Beta-1');
    await expect(editorCard.locator('tbody')).not.toContainText('Alpha-1');

    tracker.assertClean();
  });
});

test.describe('模板片段与策略组编辑器：手动创建、槽位筛选、删组/排序、YAML 校验拦截与 409 删除保护', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('手动创建/槽位筛选/删除与 409 拦截 + ProxyGroupsEditor 排序/删除/非法 YAML 保存拦截', async ({
    page,
  }) => {
    const tracker = trackPageErrors(page, [
      { method: 'DELETE', urlPattern: /\/api\/templates\/tpl_/, status: 409 },
      { method: 'PUT', urlPattern: /\/api\/templates\/tpl_/, status: 400 },
    ]);

    await setupAdmin(page, srv.baseUrl);
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    const listCard = page.locator('.card').first();
    const editorCard = page.locator('.card').nth(1);

    // 1. 按槽位芯片新建 DNS 模板与 base 模板
    await listCard.getByRole('button', { name: 'dns', exact: true }).click();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    await expect(editorCard.getByLabel('槽位类型')).toHaveValue('dns');
    await editorCard.getByLabel('名称').fill('手动-DNS');
    await editorCard.getByLabel('备注').fill('测试 DNS 模板');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();
    await expect(editorCard.getByLabel('槽位类型')).toBeDisabled();

    await listCard.getByRole('button', { name: 'base', exact: true }).click();
    await expect(listCard.getByText(/暂无该分类模板/)).toBeVisible();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    await expect(editorCard.getByLabel('槽位类型')).toHaveValue('base');
    await editorCard.getByLabel('名称').fill('手动-Base');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();

    await listCard.getByRole('button', { name: '全部', exact: true }).click();
    await expect(listCard.getByText('模板片段（2）')).toBeVisible();

    // 2. 删除未引用模板（先取消保留，再确认删除）
    await listCard.getByText('手动-DNS', { exact: true }).click();
    page.once('dialog', (d) => void d.dismiss());
    await editorCard.getByRole('button', { name: '删除', exact: true }).click();
    await expect(listCard.getByText('手动-DNS', { exact: true })).toBeVisible();

    page.once('dialog', (d) => void d.accept());
    await editorCard.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('模板片段已删除')).toBeVisible();
    await expect(listCard.getByText('模板片段（1）')).toBeVisible();

    // 3. ProxyGroupsEditor 新增 3 组 -> ↑/↓ 排序 -> 删除组 -> 非法 YAML 阻止切换可视化与后端 400 拦截
    await listCard.getByRole('button', { name: 'proxy-groups', exact: true }).click();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    await editorCard.getByLabel('名称', { exact: true }).fill('策略组排序测试');

    const group1 = editorCard.getByRole('region', { name: '策略组 1' });
    await group1.getByLabel('策略组名称').fill('主选择');
    await editorCard.getByRole('button', { name: '添加策略组', exact: true }).click();
    const group2 = editorCard.getByRole('region', { name: '策略组 2' });
    await group2.getByLabel('策略组名称').fill('次测速');
    await editorCard.getByRole('button', { name: '添加策略组', exact: true }).click();
    const group3 = editorCard.getByRole('region', { name: '策略组 3' });
    await group3.getByLabel('策略组名称').fill('末均衡');

    // 验证边界禁用态与 ↑/↓ 重排
    await expect(group1.getByRole('button', { name: '上移策略组' })).toBeDisabled();
    await expect(group3.getByRole('button', { name: '下移策略组' })).toBeDisabled();
    await group3.getByRole('button', { name: '上移策略组' }).click();
    await expect(editorCard.getByRole('region', { name: '策略组 2' }).getByLabel('策略组名称')).toHaveValue('末均衡');
    await expect(editorCard.getByRole('region', { name: '策略组 3' }).getByLabel('策略组名称')).toHaveValue('次测速');
    await editorCard.getByRole('region', { name: '策略组 1' }).getByRole('button', { name: '下移策略组' }).click();
    await expect(editorCard.getByRole('region', { name: '策略组 1' }).getByLabel('策略组名称')).toHaveValue('末均衡');
    await expect(editorCard.getByRole('region', { name: '策略组 2' }).getByLabel('策略组名称')).toHaveValue('主选择');

    // 删除中间策略组（主选择）
    await editorCard.getByRole('region', { name: '策略组 2' }).getByRole('button', { name: '删除', exact: true }).click();
    await expect(editorCard.getByRole('region', { name: '策略组 3' })).toHaveCount(0);
    await expect(editorCard.getByRole('region', { name: '策略组 1' }).getByLabel('策略组名称')).toHaveValue('末均衡');
    await expect(editorCard.getByRole('region', { name: '策略组 2' }).getByLabel('策略组名称')).toHaveValue('次测速');

    // 先保存一次合法状态，再切到 YAML 写坏语法验证阻止切换可视化且保存被后端 400 拒绝
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();

    await editorCard.getByRole('button', { name: 'YAML', exact: true }).click();
    const pgCm = editorCard.locator('.cm-content[aria-label="策略组 YAML 内容编辑器"]');
    await expect(pgCm).toContainText('name: 末均衡');
    await expect(pgCm).toContainText('name: 次测速');
    const validYaml = (await pgCm.textContent()) ?? '';
    expect(validYaml.indexOf('末均衡')).toBeLessThan(validYaml.indexOf('次测速'));

    await pgCm.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText('rules: []\n');
    await expect(editorCard.getByText(/当前 YAML 暂无法切换可视化/)).toBeVisible();
    await expect(editorCard.getByRole('button', { name: '可视化', exact: true })).toBeDisabled();
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /proxy-groups/ })).toBeVisible();
    expect(tracker.matchedExpected.some((e) => e.includes('400') && e.includes('/api/templates/'))).toBe(true);

    // 4. 在订阅链接中引用该模板后尝试删除应触发 409 拦截（当前编辑器因 400 仍处于未保存态，确认离开）
    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.accept();
    });
    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByRole('checkbox', { name: '策略组排序测试', exact: true }).check();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅配置已保存')).toBeVisible();

    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await listCard.getByText('策略组排序测试', { exact: true }).click();
    const editorHeader = editorCard.locator('div.border-b').first();
    page.once('dialog', (d) => void d.accept());
    await editorHeader.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText(/模板片段仍被以下订阅链接引用.*mihomo-sub-1/)).toBeVisible();
    await expect(listCard.getByText('策略组排序测试', { exact: true })).toBeVisible();
    expect(tracker.matchedExpected.some((e) => e.includes('409') && e.includes('/api/templates/'))).toBe(true);

    // 5. rule-providers / rules 槽位预设标签一键带入与覆盖确认（其他槽位不显示）
    await listCard.getByRole('button', { name: 'base', exact: true }).click();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    await expect(editorCard.getByRole('button', { name: '预设：clash-rules-mrs' })).toHaveCount(0);

    await listCard.getByRole('button', { name: 'rule-providers', exact: true }).click();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    const tplCm = editorCard.locator('.cm-content[aria-label="模板 YAML 内容编辑器"]');
    await editorCard.getByRole('button', { name: '预设：clash-rules-mrs' }).click();
    await expect(tplCm).toContainText('format: mrs');
    await expect(tplCm).toContainText('CRThu/clash-rules-mrs@release/loyalsoldier/cncidr.mrs');
    await editorCard.getByLabel('名称', { exact: true }).fill('MRS-规则集');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(listCard.getByText('MRS-规则集', { exact: true })).toBeVisible();

    await listCard.getByRole('button', { name: 'rules', exact: true }).click();
    await listCard.getByRole('button', { name: '新建', exact: true }).click();
    await tplCm.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('rules:\n  - MATCH,DIRECT');
    // 已有自定义内容时：取消保留原内容，确认才覆盖为预设
    page.once('dialog', (d) => {
      expect(d.message()).toContain('预设：clash-rules-mrs');
      void d.dismiss();
    });
    await editorCard.getByRole('button', { name: '预设：clash-rules-mrs' }).click();
    await expect(tplCm).toContainText('MATCH,DIRECT');

    page.once('dialog', (d) => void d.accept());
    await editorCard.getByRole('button', { name: '预设：clash-rules-mrs' }).click();
    await expect(tplCm).toContainText('RULE-SET,private,DIRECT');
    await expect(tplCm).toContainText('MATCH,PROXY');
    await editorCard.getByLabel('名称', { exact: true }).fill('MRS-分流规则');
    await editorCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(listCard.getByText('MRS-分流规则', { exact: true })).toBeVisible();

    tracker.assertClean();
  });
});

test.describe('订阅链接管理：多配置切换、未保存提示、Token 重置、删除与警告卡片', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('缺规则/零节点警告卡片 -> 新建第二订阅 -> 未保存切换拦截 -> 重置 Token -> 删除订阅', async ({
    page,
    request,
  }) => {
    const tracker = trackPageErrors(page);
    await setupAdmin(page, srv.baseUrl);
    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/profiles`);

    // 1. 新建首条空配置，验证缺失 rules 与 0 节点警告卡片同时出现
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(page.getByText('已新建订阅链接')).toBeVisible();
    const warningCard = page.getByRole('status').filter({ hasText: '配置警告' });
    await expect(warningCard).toBeVisible();
    await expect(warningCard).toContainText('配置警告（2）');
    await expect(warningCard).toContainText('当前配置未包含任何分流规则（rules）');
    await expect(warningCard).toContainText('当前配置集输出 0 个节点');

    // 2. 新建第二条订阅，验证未保存修改切换拦截
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(page.getByLabel('订阅名称')).toHaveValue('mihomo-sub-2');
    await page.getByLabel('订阅名称').fill('mihomo-sub-2-dirty');
    await expect(page.getByText('未保存', { exact: true })).toBeVisible();
    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.dismiss();
    });
    await page.getByRole('button', { name: 'mihomo-sub-1', exact: true }).click();
    await expect(page.getByLabel('订阅名称')).toHaveValue('mihomo-sub-2-dirty');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅配置已保存')).toBeVisible();

    // 3. 记录旧订阅 URL 并核验 200，然后验证重置 Token（先取消保留，再确认轮换）
    const oldSubUrl = (await page.locator('code').first().textContent())?.trim() ?? '';
    expect(oldSubUrl).toMatch(/\/sub\/[A-Za-z0-9_-]{16,}$/);
    expect((await request.get(oldSubUrl)).status()).toBe(200);

    page.once('dialog', (d) => {
      expect(d.message()).toContain('旧订阅链接会立即失效');
      void d.dismiss();
    });
    await page.getByRole('button', { name: '重置', exact: true }).click();
    expect((await page.locator('code').first().textContent())?.trim()).toBe(oldSubUrl);

    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: '重置', exact: true }).click();
    await expect(page.getByText('订阅 Token 已重置，旧链接已失效')).toBeVisible();
    const newSubUrl = (await page.locator('code').first().textContent())?.trim() ?? '';
    expect(newSubUrl).not.toBe(oldSubUrl);
    expect((await request.get(oldSubUrl)).status()).toBe(404);
    expect((await request.get(newSubUrl)).status()).toBe(200);

    // 4. 删除第二条订阅（先取消保留，再确认删除并回退到首条）
    page.once('dialog', (d) => {
      expect(d.message()).toContain('mihomo-sub-2-dirty');
      void d.dismiss();
    });
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByRole('button', { name: 'mihomo-sub-2-dirty', exact: true })).toBeVisible();

    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await expect(page.getByText('订阅链接已删除')).toBeVisible();
    await expect(page.getByRole('button', { name: 'mihomo-sub-2-dirty', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('订阅名称')).toHaveValue('mihomo-sub-1');
    expect((await request.get(newSubUrl)).status()).toBe(404);

    tracker.assertClean();
  });
});

test.describe('P1 回归防护：认证重试、未保存确认、保存竞态、剪贴板回退、弹窗竞态与节点缓存容错', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('P1-15 auth/status 失败展示错误卡片并支持重试恢复', async ({ page }) => {
    const tracker = trackPageErrors(page, [
      { method: 'GET', urlPattern: /\/api\/auth\/status$/, status: 503 },
    ]);
    let shouldFail = true;
    await page.route('**/api/auth/status', async (route) => {
      if (shouldFail) {
        shouldFail = false;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: '服务暂时不可用' }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(srv.baseUrl);
    await expect(page.getByRole('heading', { name: '无法连接服务' })).toBeVisible();
    await expect(page.getByText('服务暂时不可用')).toBeVisible();
    await expect(page.getByText('正在加载...')).toHaveCount(0);

    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page.getByText('首次启动，请设置管理员密码')).toBeVisible();
    await page.unroute('**/api/auth/status');
    tracker.assertClean();
  });

  test('P1-17/P1-20/P1-12/P1-13/P1-14/P1-16 交互防护与回归校验', async ({ page }) => {
    const tracker = trackPageErrors(page, [
      { method: 'GET', urlPattern: /\/api\/sources\/src_.*\?include=proxies$/, status: 500 },
    ]);

    await setupAdmin(page, srv.baseUrl);
    await importLocalSource(
      page,
      '源-好',
      `proxies:\n  - name: Good-Node\n    type: ss\n    server: good.example.com\n    port: 8388\n`,
    );
    await importLocalSource(
      page,
      '源-坏',
      `proxies:\n  - name: Bad-Node\n    type: ss\n    server: bad.example.com\n    port: 8388\n`,
    );

    // P1-13: 延迟「节点」弹窗响应并在返回前打开「编辑」，慢响应不得覆盖编辑弹窗
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });
    let inspectStarted!: () => void;
    const inspectStartedPromise = new Promise<void>((resolve) => {
      inspectStarted = resolve;
    });
    const inspectRoutePattern = /\/api\/sources\/src_[^/?]+\?include=proxies$/;
    await page.route(inspectRoutePattern, async (route) => {
      const response = await route.fetch();
      inspectStarted();
      await inspectGate;
      await route.fulfill({ response });
    });

    const goodCard = page.locator('div.p-4').filter({ hasText: '源-好' });
    await goodCard.getByRole('button', { name: '节点', exact: true }).click();
    await inspectStartedPromise;
    await goodCard.getByRole('button', { name: '编辑', exact: true }).click();
    const editForm = page.locator('form').filter({ hasText: '编辑订阅源 · 本地订阅' });
    await expect(editForm).toBeVisible();
    releaseInspect();
    await page.waitForTimeout(150);
    await expect(editForm).toBeVisible();
    await expect(page.locator('.card').filter({ hasText: '原始节点' })).toHaveCount(0);
    await editForm.getByRole('button', { name: '取消', exact: true }).click();
    await page.unroute(inspectRoutePattern);

    // P1-20: 节点筛选页文案已同步为 $FILTER:名称或ID 且不再指引在订阅链接直接勾选
    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    await expect(page.getByText('$FILTER:名称或ID')).toBeVisible();
    await expect(page.getByText('可在「订阅链接」直接勾选组合')).toHaveCount(0);

    // P1-17: 模板片段页脏状态徽标、切换/取消/新建确认与新建切换槽位确认
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    const tplList = page.locator('.card').first();
    const tplEditor = page.locator('.card').nth(1);

    await tplList.getByRole('button', { name: '新建', exact: true }).click();
    await tplEditor.getByLabel('名称', { exact: true }).fill('模板-A');
    await expect(tplEditor.getByText('未保存', { exact: true })).toBeVisible();
    await tplEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();
    await expect(tplEditor.getByText('未保存', { exact: true })).toHaveCount(0);

    // 修改后取消：拒绝确认保留，接受确认退出
    await tplEditor.getByLabel('名称', { exact: true }).fill('模板-A-未保存');
    await expect(tplEditor.getByText('未保存', { exact: true })).toBeVisible();
    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.dismiss();
    });
    await tplEditor.getByRole('button', { name: '取消', exact: true }).click();
    await expect(tplEditor.getByLabel('名称', { exact: true })).toHaveValue('模板-A-未保存');

    page.once('dialog', (d) => void d.accept());
    await tplEditor.getByRole('button', { name: '取消', exact: true }).click();
    await expect(tplEditor.getByText('选择左侧模板片段编辑，或点击「新建」。')).toBeVisible();

    // 新建时修改内容后切换槽位类型：拒绝保留原槽位，接受切换并重置为示例
    await tplList.getByRole('button', { name: '新建', exact: true }).click();
    await tplEditor.getByLabel('名称', { exact: true }).fill('模板-B');
    const slotSelect = tplEditor.getByLabel('槽位类型');
    await expect(slotSelect).toHaveValue('proxy-groups');
    page.once('dialog', (d) => {
      expect(d.message()).toContain('切换槽位类型');
      void d.dismiss();
    });
    await slotSelect.selectOption('dns');
    await expect(slotSelect).toHaveValue('proxy-groups');

    page.once('dialog', (d) => void d.accept());
    await slotSelect.selectOption('dns');
    await expect(slotSelect).toHaveValue('dns');
    await expect(tplEditor.locator('.cm-content[aria-label="模板 YAML 内容编辑器"]')).toContainText('dns:');

    // 切回 proxy-groups 并创建一个同时引用 源-好 和 源-坏 的模板供 P1-16 验证
    page.once('dialog', (d) => void d.accept());
    await slotSelect.selectOption('proxy-groups');
    await tplEditor.getByLabel('名称', { exact: true }).fill('双源宏模板');
    const pgGroup1 = tplEditor.getByRole('region', { name: '策略组 1' });
    await pgGroup1.getByRole('button', { name: /源-好/ }).click();
    await pgGroup1.getByRole('button', { name: /源-坏/ }).click();
    await tplEditor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();

    // 获取 源-坏 ID 以模拟单源拉取失败
    const sourcesRes = await page.request.get(`${srv.baseUrl}/api/sources`);
    const sourcesData = (await sourcesRes.json()) as { items: Array<{ id: string; name: string }> };
    const badSourceId = sourcesData.items.find((s) => s.name === '源-坏')!.id;

    let badFetchCount = 0;
    const badProxyPattern = new RegExp(`/api/sources/${badSourceId}\\?include=proxies$`);
    await page.route(badProxyPattern, async (route) => {
      badFetchCount += 1;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: '坏源读取失败' }),
      });
    });

    // P1-12 & P1-16: 进入订阅链接页，新建订阅并勾选双源宏模板
    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByRole('checkbox', { name: '双源宏模板', exact: true }).check();
    await page.getByRole('button', { name: '节点明细', exact: true }).click();
    // P1-16: 源-坏 500 不得影响 源-好 节点展示
    await expect(page.getByText('Good-Node')).toBeVisible();
    await expect(page.getByText('坏源读取失败')).toBeVisible();
    expect(badFetchCount).toBe(1);

    // P1-12: 保存期间禁用切换/新建/删除/重置按钮，且保存后即使 /api/profiles 延迟返回也不回弹为旧名
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putStarted!: () => void;
    const putStartedPromise = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    let delayNextProfilesGet = false;
    await page.route('**/api/profiles/*', async (route) => {
      if (route.request().method() === 'PUT') {
        const response = await route.fetch();
        putStarted();
        await putGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/profiles', async (route) => {
      if (route.request().method() === 'GET' && delayNextProfilesGet) {
        delayNextProfilesGet = false;
        const response = await route.fetch();
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });

    const nameInput = page.getByLabel('订阅名称');
    await nameInput.fill('save-no-revert');
    delayNextProfilesGet = true;
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await putStartedPromise;
    await expect(page.getByRole('button', { name: '新建', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '重置', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'mihomo-sub-1', exact: true })).toBeDisabled();
    releasePut();
    await page.waitForTimeout(80);
    // onChanged() 尚未完成时 draft 不得回弹为 mihomo-sub-1
    await expect(nameInput).toHaveValue('save-no-revert');
    await expect(page.getByText('订阅配置已保存')).toBeVisible();
    await expect(nameInput).toHaveValue('save-no-revert');
    await expect(page.getByText('未保存', { exact: true })).toHaveCount(0);
    await page.unroute('**/api/profiles/*');
    await page.unroute('**/api/profiles');

    // P1-16: 保存触发 loadAll() 刷新了 sources 数组引用，但不应重复请求同一版本的坏源
    expect(badFetchCount).toBe(1);
    await page.unroute(badProxyPattern);

    // P1-14: 无 navigator.clipboard 时回退至 execCommand('copy')，失败时给出手动复制提示
    const copiedResult = await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: undefined,
        configurable: true,
      });
      const calls: string[] = [];
      (window as unknown as { __copyCalls: string[]; __copyReturn: boolean }).__copyCalls = calls;
      (window as unknown as { __copyReturn: boolean }).__copyReturn = true;
      document.execCommand = (cmd: string) => {
        calls.push(cmd);
        return (window as unknown as { __copyReturn: boolean }).__copyReturn;
      };
      return calls.length;
    });
    expect(copiedResult).toBe(0);

    await page.getByRole('button', { name: '复制', exact: true }).click();
    await expect(page.getByText('订阅链接已复制')).toBeVisible();
    const copyCalls = await page.evaluate(
      () => (window as unknown as { __copyCalls: string[] }).__copyCalls,
    );
    expect(copyCalls).toEqual(['copy']);

    await page.evaluate(() => {
      (window as unknown as { __copyReturn: boolean }).__copyReturn = false;
    });
    await page.getByRole('button', { name: '复制', exact: true }).click();
    await expect(page.getByText('复制失败，请手动选中复制')).toBeVisible();

    tracker.assertClean();
  });
});

test.describe('Batch2 前端回归：favicon、api 异常、脏状态守卫、正则拦截、备份 Blob 与预览复用', () => {
  let srv: IsolatedServer;

  test.beforeAll(async () => {
    srv = await startIsolatedServer();
  });

  test.afterAll(async () => {
    await srv.close();
  });

  test('favicon、无效正则阻止保存、备份文案与 Blob 401、预览不销毁 CM、脏状态守卫、登出重置 URL 与 password 401', async ({
    page,
  }) => {
    const tracker = trackPageErrors(page, [
      { method: 'POST', urlPattern: /\/api\/auth\/password$/, status: 401 },
      { method: 'GET', urlPattern: /\/api\/backup$/, status: 401 },
      { method: 'GET', urlPattern: /\/api\/backup$/, status: 502 },
    ]);

    await setupAdmin(page, srv.baseUrl);

    // 1. P3: 页面包含内联 SVG favicon，无 /favicon.ico 404
    const iconHref = await page.locator('link[rel="icon"]').getAttribute('href');
    expect(iconHref).toMatch(/^data:image\/svg\+xml,/);

    await importLocalSource(
      page,
      '回归源-1',
      `proxies:\n  - name: R1-HK\n    type: ss\n    server: r1.example.com\n    port: 8388\n`,
    );

    // 2. P2-21: 节点筛选页存在无效正则时阻止保存
    await page.getByRole('link', { name: '节点筛选', exact: true }).click();
    await page.getByPlaceholder('如：香港节点 / 港新专线').fill('坏正则筛选');
    await page.getByRole('checkbox', { name: /回归源-1/ }).check();
    await page.getByPlaceholder('剩余流量|到期\n官网').fill('[unclosed');
    await expect(page.getByText(/第 1 行正则无效/)).toBeVisible();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText(/无法保存.*正则/)).toBeVisible();
    await expect(page.getByText('已有节点筛选（0）')).toBeVisible();

    // P2-17: 脏状态切换导航拦截（取消保留在 /filters，浏览器后退取消还原 /filters）
    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.dismiss();
    });
    await page.getByRole('link', { name: '订阅源', exact: true }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/filters`);

    let backDialogSeen = false;
    page.once('dialog', (d) => {
      backDialogSeen = true;
      expect(d.message()).toContain('未保存修改');
      void d.dismiss();
    });
    await page.goBack();
    await expect(page).toHaveURL(`${srv.baseUrl}/filters`);
    expect(backDialogSeen).toBe(true);

    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.accept();
    });
    await page.getByRole('link', { name: '模板片段', exact: true }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/templates`);

    // 创建一个策略组模板供 ProfilesPage 预览复用验证
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByLabel('名称', { exact: true }).fill('预览复用策略组');
    await page.getByRole('region', { name: '策略组 1' }).getByRole('button', { name: /回归源-1/ }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('模板片段已创建')).toBeVisible();

    // 3. P2-18: ProfilesPage 切换结构预览/完整输出不销毁 CodeMirror 实例；间隔清空不秒回 24；新建守卫
    await page.getByRole('link', { name: '订阅链接', exact: true }).click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByRole('checkbox', { name: '预览复用策略组', exact: true }).check();
    await expect(page.locator('.cm-content[aria-label="YAML 预览"]')).toContainText('$SOURCE:回归源-1');

    // 给当前 CodeMirror 实例根节点打标记，切换页签后验证引用完全一致（未销毁重建）
    await page.evaluate(() => {
      const el = document.querySelector('.cm-editor');
      if (el) (window as unknown as { __cmNode?: Element }).__cmNode = el;
    });
    await page.getByRole('button', { name: '完整输出', exact: true }).click();
    await expect(page.locator('.cm-content[aria-label="YAML 预览"]')).toContainText('R1-HK');
    const sameCmInstance = await page.evaluate(
      () => document.querySelector('.cm-editor') === (window as unknown as { __cmNode?: Element }).__cmNode,
    );
    expect(sameCmInstance).toBe(true);

    // 清空更新间隔输入框时不应立刻被强制改回 24
    const intervalInput = page.getByLabel('更新间隔（小时）');
    await intervalInput.fill('');
    await expect(intervalInput).toHaveValue('');
    await intervalInput.fill('12');
    await expect(intervalInput).toHaveValue('12');

    // 未保存时点击「新建」弹出确认，取消则保留当前草稿
    page.once('dialog', (d) => {
      expect(d.message()).toContain('未保存修改');
      void d.dismiss();
    });
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await expect(page.getByLabel('订阅名称')).toHaveValue('mihomo-sub-1');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('订阅配置已保存')).toBeVisible();

    // 4. P2-21: 设置页文案已更新为「节点筛选」，且导出备份为 Blob 下载 button
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/settings`);
    await expect(page.getByText(/缓存、节点筛选、模板与订阅链接/)).toBeVisible();
    await expect(page.getByRole('link', { name: '导出备份', exact: true })).toHaveCount(0);
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出备份', exact: true }).click(),
    ]);
    expect(dl.suggestedFilename()).toMatch(/^mihomo-sub-backup-\d{4}-\d{2}-\d{2}\.yaml$/);

    // 5. P2-17: 登出清空 URL 至 /，且重新登录后默认跳转到 /profiles（因已存在订阅链接）
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByText('登录管理后台')).toBeVisible();
    await expect(page).toHaveURL(`${srv.baseUrl}/`);
    await page.getByLabel('管理员密码').fill('pw-admin-123');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/profiles`);

    // 6. P2-16: /api/auth/password 返回 401 触发未授权登出并清空 URL
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await page.route('**/api/auth/password', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: '登录已过期' }),
      });
    });
    await page.getByLabel('新密码（至少 6 位）').fill('new-pass-999');
    await page.getByLabel('确认新密码').fill('new-pass-999');
    await page.getByRole('button', { name: '修改密码' }).click();
    await expect(page.getByText('登录管理后台')).toBeVisible();
    await expect(page.getByText('登录已过期，请重新登录')).toBeVisible();
    await expect(page).toHaveURL(`${srv.baseUrl}/`);
    await page.unroute('**/api/auth/password');

    // 7. P2-16: apiRequest 对 HTML 错误页脱敏且对 200 HTML 显式抛错（直接用浏览器内 fetch+api 模块语义验证）
    await page.getByLabel('管理员密码').fill('pw-admin-123');
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page).toHaveURL(`${srv.baseUrl}/profiles`);
    await page.getByRole('link', { name: '设置', exact: true }).click();
    await page.route('**/api/backup', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body>SSO Login</body></html>',
      });
    });
    await page.getByRole('button', { name: '导出备份', exact: true }).click();
    await expect(page.getByText(/服务返回了异常页面/)).toBeVisible();
    await page.unroute('**/api/backup');

    await page.route('**/api/backup', async (route) => {
      await route.fulfill({
        status: 502,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body><h1>502 Secret Gateway</h1></body></html>',
      });
    });
    await page.getByRole('button', { name: '导出备份', exact: true }).click();
    await expect(page.getByText('请求失败 (502)：服务返回了异常页面')).toBeVisible();
    await expect(page.getByText(/Secret Gateway/)).toHaveCount(0);
    await page.unroute('**/api/backup');

    await page.route('**/api/backup', async (route) => {
      await route.fulfill({
        status: 401,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body><h1>401 Secret Gateway</h1></body></html>',
      });
    });
    await page.getByRole('button', { name: '导出备份', exact: true }).click();
    await expect(page.getByText('登录管理后台')).toBeVisible();
    await expect(page.getByText(/Secret Gateway/)).toHaveCount(0);
    await expect(page.getByText('登录已过期，请重新登录')).toBeVisible();
    await page.unroute('**/api/backup');

    tracker.assertClean();
  });

  test('ProfilesPage 展示 staleSources 上游拉取失败警告与已停用订阅源徽标', async ({ page }) => {
    let mode: 'ok' | 'fail' = 'ok';
    const upstream = await startMockUpstream((_req, res) => {
      if (mode === 'fail') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('upstream down');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end(
        `proxies:\n  - name: 远程-STALE\n    type: ss\n    server: stale.example.com\n    port: 8388\n`,
      );
    });
    const tracker = trackPageErrors(page);

    try {
      await page.goto(srv.baseUrl);
      await page.getByLabel('管理员密码').fill('pw-admin-123');
      await page.getByRole('button', { name: '登录' }).click();
      await page.getByRole('link', { name: '订阅源', exact: true }).click();

      await page.getByRole('button', { name: '新建', exact: true }).click();
      await page.getByRole('button', { name: '远程订阅', exact: true }).click();
      const createForm = page.locator('form').first();
      await createForm.getByPlaceholder('如：机场A / 家里自建').fill('易失远程源');
      await createForm.getByPlaceholder('https://...').fill(upstream.url);
      await createForm.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('远程订阅源已添加并拉取成功')).toBeVisible();

      // 切换上游失败并刷新，使该源带上 lastError
      mode = 'fail';
      const staleCard = page.locator('div.p-4').filter({ hasText: '易失远程源' });
      await staleCard.getByRole('button', { name: '刷新', exact: true }).click();
      await expect(staleCard.getByText('拉取失败')).toBeVisible();

      // 停用 回归源-1
      const localCard = page.locator('div.p-4').filter({ hasText: '回归源-1' });
      await localCard.getByRole('button', { name: '停用', exact: true }).click();
      await expect(localCard.getByText('已停用', { exact: true })).toBeVisible();

      // 创建同时引用 易失远程源 和 回归源-1 的策略组模板并在订阅链接中查看
      await page.getByRole('link', { name: '模板片段', exact: true }).click();
      await page.getByRole('button', { name: '新建', exact: true }).click();
      await page.getByLabel('名称', { exact: true }).fill('陈旧与停用测试组');
      const pg1 = page.getByRole('region', { name: '策略组 1' });
      await pg1.getByRole('button', { name: /易失远程源/ }).click();
      await pg1.getByRole('button', { name: /回归源-1/ }).click();
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await expect(page.getByText('模板片段已创建')).toBeVisible();

      await page.getByRole('link', { name: '订阅链接', exact: true }).click();
      await page.getByRole('checkbox', { name: '预览复用策略组', exact: true }).uncheck();
      await page.getByRole('checkbox', { name: '陈旧与停用测试组', exact: true }).check();

      // 已停用徽标与 stale-with-header 警告横幅
      await expect(page.locator('span', { hasText: '回归源-1（1）' }).getByText('已停用')).toBeVisible();
      const staleWarn = page.getByRole('status').filter({ hasText: '上游拉取失败（1，当前沿用缓存并附带警告）' });
      await expect(staleWarn).toBeVisible();
      await expect(staleWarn).toContainText('易失远程源');

      // 切换为 fail 策略后应升级为红色 alert 提示返回 502
      await page.getByLabel('上游拉取失败策略').selectOption('fail');
      const staleAlert = page.getByRole('alert').filter({ hasText: '上游拉取失败（1，当前策略将返回 502 错误）' });
      await expect(staleAlert).toBeVisible();
      await expect(staleAlert).toContainText('易失远程源');

      tracker.assertClean();
    } finally {
      await upstream.close();
    }
  });
});
