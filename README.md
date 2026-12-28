<div align="center">

# mihomo-sub

面向 Clash Verge / Mihomo 的轻量化自托管订阅管理与转换工具

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/CRTHu/mihomo-sub)](https://github.com/CRTHu/mihomo-sub/releases)
[![CI](https://github.com/CRTHu/mihomo-sub/actions/workflows/ci.yml/badge.svg)](https://github.com/CRTHu/mihomo-sub/actions/workflows/ci.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%26%20Node.js%20%E2%89%A5%2022.18-f472b6.svg)](#快速开始)
[![Docker](https://img.shields.io/badge/Deploy-Docker-2496ed.svg)](docker-compose.yml)

</div>

## 核心特性

- **纯 YAML，零数据库**：配置与缓存均以可读 YAML 文件原子落盘，支持一键导入/导出备份（不含管理员密码）。
- **四层解耦与共享复用**：订阅源、节点筛选、模板片段、订阅链接相互独立，多条下发链接共享缓存与规则。
- **可视化策略组与双命名空间宏**：`proxy-groups` 支持可视化表单、拖拽排序、Mihomo 探测参数与 `$FILTER:` / `$SOURCE:` 动态引用，与 YAML 切换时保留未知/进阶字段（不保留注释、锚点与 merge key 排版）。
- **实时预览与校验**：内置浅色 CodeMirror 6 编辑器（`Ctrl+F` 搜索与折叠），提供「结构预览 / 完整输出 / 节点明细」，配置冲突阻止下发、异常项显式告警。
- **容灾与安全隔离**：上游失败时可保留旧缓存并附带告警，管理后台 Cookie 鉴权与订阅下发路由完全隔离，支持后台动态修改订阅路径前缀与一键重置 Token。

## 页面预览

> 以下截图均使用脱敏演示数据生成。

| 订阅源 | 节点筛选 |
| --- | --- |
| ![订阅源页面](img/sources.png) | ![节点筛选页面](img/filters.png) |

| 模板片段（策略组可视化） | 订阅链接与 YAML 预览 |
| --- | --- |
| ![模板片段策略组可视化](img/templates-proxy-groups.png) | ![订阅链接与 YAML 预览](img/profiles.png) |

## 快速开始

### 方式一：Docker / GHCR（推荐）

直接拉取预构建镜像启动（需先推送首个 `v*` Tag 并在 GitHub Packages 将包设为 Public）：

```bash
docker run -d --name mihomo-sub --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v ./data:/data \
  ghcr.io/crthu/mihomo-sub:latest
```

或使用 [docker-compose.yml](docker-compose.yml)：

```bash
docker compose up -d
```

> - 默认仅绑定 `127.0.0.1:8787:8787`（配合 Caddy / Nginx 反向代理）；如需局域网直连，请将端口映射改为 `"8787:8787"`。
> - 国内网络如拉取 `ghcr.io` 较慢，请为 Docker 配置代理或自行替换为 GHCR 镜像代理前缀。
> - 如需本地源码构建，请克隆仓库后取消 `docker-compose.yml` 中 `build: .` 的注释并执行 `docker compose up -d --build`。

### 方式二：本地 Node.js（≥ 22.18）

```bash
git clone https://github.com/CRTHu/mihomo-sub.git
cd mihomo-sub
npm install
npm run build
npm run start:node
```

> Node.js `22.6` – `22.17` 请改为执行 `node --experimental-strip-types src/server/index.ts`。

### 方式三：本地 Bun

```bash
git clone https://github.com/CRTHu/mihomo-sub.git
cd mihomo-sub
bun install --frozen-lockfile
bun run build
bun run start
```

启动后访问 `http://localhost:8787`，首次打开按提示设置管理员密码即可使用。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `DATA_DIR` | `./data` | YAML 数据与缓存目录（Docker 镜像 / Compose 挂载并设为 `/data`） |
| `STATIC_DIR` | `./dist/web` | 构建后的前端静态资源目录（Docker 镜像内设为 `/app/dist/web`） |
| `SUB_PATH` | `/sub` | 订阅下发路径前缀（也可在后台「设置」动态修改并即时生效） |
| `ADMIN_PASSWORD` | 空 | 可选，首次启动自动初始化管理员密码（至少 6 位） |

> [!IMPORTANT]
> - 暴露公网时请前置 Caddy / Nginx / Cloudflare Tunnel 启用 HTTPS，并透传 `X-Forwarded-Proto: https`（仅信任私网/回环反代传入的 `X-Forwarded-Proto` 与 `X-Forwarded-For`，据此为登录 Cookie 设置 `Secure` 并按客户端 IP 限流：60 秒内失败 5 次锁定 5 分钟）。
> - 若挂载的 `./data` 目录写入报权限错误，请先执行 `sudo chown -R 1000:1000 ./data`（容器内 `/data` 权限为 `700`，`/app` 只读）。
> - 自定义 `SUB_PATH` 禁止使用 `/`、`/api`、`/assets` 及前端页面路径（`/sources`、`/filters`、`/templates`、`/profiles`、`/settings`）。

## 架构概览

1. **订阅源（Sources）**：远程 URL（独立缓存与定时刷新）或本地 YAML；导入完整配置时自动识别可提取槽位。
2. **节点筛选（RuleSets）**：绑定 1 个或多个订阅源，执行「正则筛选 → 重命名」并实时预览。
3. **模板片段（Templates）**：按 8 个 Mihomo 槽位独立存储（`base` / `dns` / `sniffer` / `tun` / `proxy-providers` / `proxy-groups` / `rule-providers` / `rules`）。
4. **订阅链接（Profiles）**：每条链接拥有独立随机 Token、启停开关、更新间隔与失效策略；由所选 `proxy-groups` 模板自动汇总节点并合并输出。

<details>
<summary>查看数据目录结构（<code>/data</code>）</summary>

```text
/data
├── auth.yaml             # 管理员密码哈希与会话签名密钥
├── settings.yaml         # 运行时设置（自定义订阅路径前缀）
├── sources.yaml          # 订阅源元信息（UA / 超时 / 刷新间隔 / 状态）
├── cache/<id>.yaml       # 远程/本地订阅源原始 YAML 缓存
├── rulesets.yaml         # 节点筛选配置
├── templates.yaml        # 模板片段元信息
├── templates/<id>.yaml   # 各槽位原始 YAML 片段
└── profiles.yaml         # 下发订阅链接配置
```

</details>

## 本地开发

```bash
bun install

# 开发模式
bun run dev:server
bun run dev:web

# 检查与构建
bun run typecheck
bun run build

# 测试
bun run test:unit
bun run test:integration
bun run test:coverage
bun run test:e2e
bun run test:browser

# 版本自增并打 Tag（加 --no-git 仅改版本号；随后 git push --follow-tags 触发 CI、多架构 GHCR 推送与 Release）
bun run bump patch
```

## License

基于 [Apache License 2.0](LICENSE) 开源 · Copyright 2026 CRTHu
