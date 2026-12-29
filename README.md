<div align="center">

# mihomo-sub

面向 Mihomo 内核 Clash 系客户端的轻量化自托管订阅管理与转换工具

[![License](https://img.shields.io/badge/License-Apache_2.0--NC-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/CRTHu/mihomo-sub)](https://github.com/CRTHu/mihomo-sub/releases)
[![CI](https://github.com/CRTHu/mihomo-sub/actions/workflows/ci.yml/badge.svg)](https://github.com/CRTHu/mihomo-sub/actions/workflows/ci.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%26%20Node.js%20%E2%89%A5%2022.18-f472b6.svg)](#快速开始)
[![Docker](https://img.shields.io/badge/Deploy-Docker-2496ed.svg)](docker-compose.yml)

</div>

如果你使用 **Mihomo 内核的 Clash 系应用**（如 Clash Verge Rev、FlClash、Clash Mi、CMFA、OpenClash 等），想要一个比 `Sub-Store` 更轻量、不依赖公共 `subconverter` / `ACL4SSR` 在线转换（避免将原始订阅链接与节点信息交给第三方服务）的纯 YAML 自托管工具，这个仓库就是为此做的；`rule-providers` / `rules` 编辑器已内置 [clash-rules-mrs](https://github.com/CRThu/clash-rules-mrs) 预设标签，点一下即可带入。

## 核心特性

- **开箱即用，零数据库**：提供 Docker / GHCR 镜像一键部署，也支持本地 Node.js / Bun 直接运行；所有配置与缓存均为可读 YAML 文件，支持一键导入/导出备份（不含管理员密码）。
- **多机场组合与容灾**：同时管理多个远程订阅和本地 YAML 节点，支持定时自动刷新；上游拉取失败时保留旧缓存并给出提示，避免订阅突然失效。
- **节点筛选与批量重命名**：把多个订阅源按勾选顺序组合，支持正则保留/剔除、顺序查找替换、统一前后缀（支持 `{source}` / `{type}` / `{index}` 等变量），改动实时预览最终节点列表。
- **模板拼接与策略组可视化**：将 `dns` / `tun` / `rules` 等配置拆成独立片段按需勾选组合（重复项自动深合并）；`proxy-groups` 提供表单编辑、拖拽排序、切换策略类型时自动填入常用测速参数，并可随时切回 YAML 编辑。
- **多链接下发与预览排错**：内置浅色 CodeMirror 6 编辑器（支持 `Ctrl+F` 搜索与折叠）和「结构预览 / 完整输出 / 节点明细」，语法与结构错误阻止下发；可按设备或场景生成多条独立 Token 链接，后台带登录保护，支持自定义订阅路径前缀和一键重置 Token。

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

直接拉取预构建镜像启动：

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
2. **节点筛选（RuleSets）**：绑定 1 个或多个订阅源，按「正则筛选 → 替换 → 统一前后缀」执行并实时预览；替换与前后缀均支持 `{source}` / `{type}` / `{index}` / `{index:02}` 变量（按先 `{source}/{type}`、后 `{index}` 展开，补零宽度 `1–10`；单节点总长上限 `512` 字符）。
3. **模板片段（Templates）**：按 8 个 Mihomo 槽位独立存储（`base` / `dns` / `sniffer` / `tun` / `proxy-providers` / `proxy-groups` / `rule-providers` / `rules`）。其中 `proxy-groups` 支持可视化表单与 YAML 切换（保留未知/进阶字段，不保留注释、锚点与 merge key 排版）、`$FILTER:` / `$SOURCE:` 动态引用，以及切换策略类型时自动填入未设置的常用默认项。
4. **订阅链接（Profiles）**：每条链接拥有独立随机 Token、启停开关、更新间隔与失效策略；由所选 `proxy-groups` 模板自动汇总节点，并将各槽位所选模板统一合并（对象递归深合并、多模板列表按序追加去重、同名策略组原地递归合并且不静默补默认值、标量/异型后者覆盖；覆盖与去重合并均输出告警，语法/类型结构错误阻止下发）。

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

基于 [Apache 2.0-NC](LICENSE) 协议发布（源码可用，非 OSI 开源协议）· Copyright 2026 CRTHu
