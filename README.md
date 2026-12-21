# Duakboard

基于上游 [imduaky/duakboard](https://github.com/imduaky/duakboard) 二次改造的 **自托管全栈版** Clash / Mihomo / sing-box 面板。

## 与上游的关系

本仓库（`sgpublic/duakboard`）是 [imduaky/duakboard](https://github.com/imduaky/duakboard) 的衍生分支（Fork）：

- **保留内容**：完整保留上游优秀的商务浅色/深色界面风格、单列响应式布局、规则流可视化以及对 Clash REST / Mihomo / sing-box（Clash API 与原生 gRPC-Web API）的全面能力覆盖。
- **核心定位差异**：上游 `imduaky/duakboard` 是一款纯前端静态 SPA（实例信息存放在浏览器 `localStorage`，由浏览器直连各个 Clash/sing-box 接口）；本分支面向**个人服务器自托管场景**，将其改造为**前后端一体化应用**，解决多端同步、跨域/内网穿透、Token 暴露与公网访问鉴权问题。

## 改造目标与核心差异

| 维度 | 上游 `imduaky/duakboard`（纯前端） | 本分支 `sgpublic/duakboard`（自托管全栈） |
| --- | --- | --- |
| **多实例存储** | 保存在各设备浏览器 `localStorage` | 统一持久化至后端 SQLite 数据库，多设备共享配置 |
| **接口调用方式** | 浏览器直连上游 Clash / sing-box 地址 | 所有 HTTP REST、WebSocket 与原生 sing-box gRPC-Web/WS 均由后端代理发起，消除浏览器 CORS 与混合内容限制，内网核心无需直接暴露 |
| **API Token 安全** | 浏览器本地明文保存并随前端请求发送 | Token 仅存后端 SQLite，转发时由后端自动注入，前端接口脱敏不返回明文 |
| **访问控制** | 无登录认证 | 内置基于 **Better Auth** 的单用户安全登录系统（首次初始化后永久锁死注册、服务端 SQLite Session、`HttpOnly` / `SameSite=Lax` Cookie 即时吊销、`scrypt` 密码哈希、登录限流、CSRF 防护与 WebSocket 握手鉴权） |
| **部署与缓存** | 纯静态托管 / 离线 zip 包 | 一体化 Node.js 服务托管前端与 API（接口与入口 HTML 禁用缓存、带哈希静态资源长期缓存），提供多架构 Docker 镜像自动发布至 GHCR |

## 技术栈

- **前端**：React 19、Vite、TypeScript、Radix Dialog
- **后端**：Node.js、Hono、Better Auth、SQLite（`better-sqlite3`）、`ws`
- **包管理**：pnpm

## 快速部署（Docker）

每次推送 `v*` 标签会自动构建 `linux/amd64` 与 `linux/arm64` 双架构镜像并发布至 GitHub Container Registry。

### 使用 `docker run`

```bash
docker run -d \
  --name duakboard \
  --restart unless-stopped \
  -p 3001:3001 \
  -v $(pwd)/data:/app/data \
  ghcr.io/sgpublic/duakboard:latest
```

### 使用 `docker-compose.yml`

```yaml
services:
  duakboard:
    image: ghcr.io/sgpublic/duakboard:latest
    container_name: duakboard
    restart: unless-stopped
    ports:
      - "3001:3001"
    volumes:
      - ./data:/app/data
    environment:
      # 如通过 Nginx / Caddy / Cloudflare 等反向代理暴露 HTTPS 域名，建议配置：
      # DUAKBOARD_TRUSTED_ORIGINS: "https://dash.example.com"
      PORT: "3001"
```

启动后访问 `http://<你的服务器>:3001`：
1. **首次访问**会自动进入「初始化管理员账号」页面，创建唯一的管理员用户名与密码（至少 8 位）。
2. 初始化完成后**注册入口即永久关闭**，后续仅允许该管理员登录，并可在「设置 -> 账号安全」中修改密码或退出登录。
3. 登录后即可在侧边栏添加多个 Clash / Mihomo / sing-box 实例，后端会自动持久化并代理所有接口调用。

### 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 后端监听地址 |
| `PORT` | `3001` | 后端监听端口 |
| `DUAKBOARD_DB_PATH` | `./data/duakboard.db` | SQLite 数据库文件路径（Docker 中默认为 `/app/data/duakboard.db`） |
| `BETTER_AUTH_SECRET` | 自动生成并持久化于 `data/.auth-secret` | Session 签名密钥（至少 32 字符），建议持久化 `/app/data` 目录 |
| `DUAKBOARD_TRUSTED_ORIGINS` | _（空）_ | 反向代理场景下的受信任 Origin 列表，多个以英文逗号分隔 |

## 本地开发与构建

```bash
# 安装依赖
pnpm install

# 启动前后端联合开发（Vite 自动将 /api 与 WebSocket 代理至本地 3001 端口）
pnpm dev

# 类型检查（前端 + 后端）
pnpm typecheck

# 生产构建（生成 dist/ 与 dist-server/）
pnpm build

# 启动生产服务（同时托管前端静态资源与后端 API）
pnpm start
```

## API 覆盖范围

保留上游参考 [zashboard](https://github.com/Zephyruso/zashboard) 设计的完整 API 覆盖，所有请求均按所选实例经由后端代理执行，并根据 `/version` 返回值动态裁剪后端支持的能力项：

- 版本探测、运行配置读写/重载/应用、Geo 数据更新、DNS 查询、Fake-IP 与 DNS 缓存清理
- 代理组与节点切换、单节点/分组/订阅提供者延迟测试与更新、固定节点移除
- 规则与规则集查看、规则启用/禁用（含 reFind UUID 规则操作）
- 连接列表、单个/全部关闭连接、Smart 拦截与原始连接快照
- `traffic`、`memory`、`connections`、`logs` WebSocket 实时流
- 核心/UI 维护更新、配置同步及 Smart/Honk 扩展查询
- 原生 sing-box 服务状态、网络质量测试、STUN、Tailscale / Taildrop、USB/IP、VPN 认证与双向流操作

## 说明与致谢

- 本项目（含上游与本次全栈改造）均在大量 AI 辅助下完成，并计划继续沿此方式演进。
- 感谢上游项目 [imduaky/duakboard](https://github.com/imduaky/duakboard) 与 [zashboard](https://github.com/Zephyruso/zashboard) 提供的设计基础与 API 契约参考。
- 本项目遵循 [MIT License](./LICENSE) 开源协议。
