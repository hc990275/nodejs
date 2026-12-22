# Kata-Tunnel（kata-nodejs）使用说明

**启动入口文件**（clone 整个仓库后从仓库根目录启动时的路径；面板「启动文件」栏填这个。点击代码块右上角按钮可复制）：

```text
nodejs-main/kata-nodejs/index.js
```

## 1. 本地启动

Node.js 20+（推荐 24），无第三方运行依赖，无需 `npm install`。

```sh
git clone https://github.com/hc990275/nodejs.git
cd nodejs/kata-nodejs
cp .env.example .env
npm test          # 可选：回归测试
npm start         # 启动
```

从仓库根目录直接启动（可点击复制）：

```sh
node --max-old-space-size=96 nodejs-main/kata-nodejs/index.js
```

访问：首页 `http://服务器地址:端口/`；管理后台 `http://服务器地址:端口/admin`。服务监听 `0.0.0.0`，本地测试请通过防火墙或隔离环境限制访问。

## 2. 面板部署（KataBump / Lunes / 翼龙）

1. 新建 Node.js 运行环境服务器，记下面板分配的业务端口（与 SFTP 端口不同）。
2. 通过 SFTP 连接容器（根目录通常是 `/home/container`），上传 `index.js`、`package.json`、整个 `src/`；首次部署把 `.env.example` 复制为 `.env` 并填写配置。不要上传 `test/`，也不要只传 `index.js`（缺 `src/` 会启动失败）。
3. 面板注入 `SERVER_PORT` 时，`.env` 中 `SERVER_PORT`、`PORT` 留空，程序自动探测端口；手动部署才显式填写。
4. 启动命令（点击代码块右上角按钮复制）：

   只上传子目录时：

   ```sh
   node --max-old-space-size=96 /home/container/index.js
   ```

   clone 整个仓库时：

   ```sh
   node --max-old-space-size=96 /home/container/nodejs-main/kata-nodejs/index.js
   ```
5. 点击启动，打开首页与 `/admin`，观察约两分钟确认稳定，不要只看面板 Running。公网建议走 HTTPS 反代或 Cloudflare Tunnel。

## 3. 首次设置管理员密码

- 已预置 `ADMIN_PASSWORD`：直接用该密码从 HTTPS 后台登录。
- 未预置（留空）：通过 HTTPS 打开 `/admin`，会强制弹窗设置 10–256 位管理员密码，确认后才能进入；未设置前无法访问后台。成功后密码写入 `.env` 并自动进入。请由管理员本人尽快完成，避免他人抢先设置。旧 `ADMIN_SETUP_TOKEN` 已忽略。

## 4. 配置项（.env）

复制 `.env.example` 为 `.env` 后按需修改：

| 配置键 | 用途 |
| --- | --- |
| `SERVER_PORT` / `PORT` | 业务端口。面板注入时留空，程序自动探测；手动部署才填 |
| `ADMIN_PASSWORD` | 管理员密码。留空则走首次设置弹窗 |
| `SUB_DOMAIN` | 首选公网域名或 IP。留空则用隧道域名或自动探测的公网 IPv4 |
| `SERVER_IP` | 公网 IPv4 回退值。留空自动探测 |
| `DEFAULT_ALLOW_REGISTER` | 首次启动是否开放注册，`true` / `false` |
| `DEFAULT_DAYS` | 新注册用户默认有效天数 |
| `DEFAULT_TRAFFIC_GB` | 新注册用户默认流量（GB） |
| `IP_REGISTER_COOLDOWN_SEC` | 同 IP 两次注册间隔秒数 |
| `IP_DAILY_REGISTER_LIMIT` | 同 IP 24 小时注册上限 |
| `ARGO_TOKEN` | Cloudflare Tunnel Token；后台可直接粘贴 `service install` / `tunnel run --token` 整段命令自动提取，填了才启动隧道 |
| `ARGO_DOMAIN` | 隧道公开域名；未填则订阅不生成隧道节点 |
| `ENABLE_ECH` | 是否启用 ECH，`true` / `false` |
| `ECH_SNI` | ECH 查询用的 SNI 域名 |
| `ECH_DNS` | 查询 ECH 配置的 DoH 地址 |
| `CLIENT_FINGERPRINT` | TLS 客户端指纹（如 chrome） |
| `SUBAPI` | 订阅转换后端，`local` 表示本地转换 |
| `SUBCONFIG` | Clash 分流规则模板地址 |
| `WETEST_API_URL` | 三网优选 API 地址，留空则不拉取并提示同步失败，不影响隧道 |

后台「系统设置」修改会写回 `.env` 并热加载，无需重启。配置与数据按入口文件所在目录定位（`kata-nodejs/.env`、`kata-nodejs/data/`）。

## 5. 后台与隧道

- 用户管理：添加/封禁/解封/续期/删除；封禁与删除会断开该用户连接。改管理员密码后旧会话失效。重启核心会影响所有在线连接。
- 隧道 Token：后台「隧道穿透与系统变量」的 Token 框可粘贴 `cloudflared service install ...`、`cloudflared tunnel run --token ...` 或 brew/apt/yum 安装命令，自动提取 `eyJ` 开头的 Token。
- 点「打通隧道」建立连接并显示已连通/未连通；连通后若未填 `ARGO_DOMAIN` 会弹窗提示填写。域名只能手动填。`cloudflared` 本地已存在会直接复用，缺失才下载（国内走镜像，海外走官方直连）。
- 探针管理：后台上传 `komari-agent` 与 SHA-256、填监控面板地址与 Token，点「启动 Komari」；「随应用启动」默认关闭；高级命令可粘贴脚本手动执行。私有配置在 `data/probe-private/`，不入 Git。

## 6. 订阅地址

`/sub?token=用户UUID`，可加参数切换格式（不带参数按客户端 UA 识别）：

| target | 格式 | 适用客户端 |
| :--- | :--- | :--- |
| `base64`（默认） | 通用 VLESS URI | v2rayN / v2rayNG / Shadowrocket / Hiddify / Karing |
| `clash` | Mihomo / Clash Meta YAML | Clash Verge Rev / Clash Party / FlClash / Stash / OpenClash |
| `singbox` | sing-box JSON | sing-box / Throne / GUI.for.SingBox |
| `surge` | Surge 配置 | Surge / Surfboard |
| `qx` / `quantumultx` | Quantumult X 配置 | Quantumult X |
| `loon` | Loon 配置 | Loon |

UUID 是访问凭据，不要公开分享。

## 7. 更新与备份

1. 更新前备份 `index.js`、`package.json`、`src/`，以及 `.env`、`data/`。
2. 升级时保留现有 `.env` 和 `data/`，不要用示例覆盖。
3. 上传新版本、校验、重启、查看控制台和页面；失败则恢复旧文件与对应备份。

## 8. 测试与排障

```sh
node --check index.js
npm test
```

- 模块找不到：补传 `src/` 全部模块，检查大小写与目录层级。
- 页面打不开：核对业务端口、容器监听、防火墙、域名回源端口。
- 无法登录或提示 429：核对密码，等限速窗口；`NODE_ENV=production` 时必须 HTTPS。
- 订阅不可用：检查用户是否封禁/到期/超额，再检查域名、TLS、WebSocket 回源。
- 隧道不通：确认 `ARGO_TOKEN` 与 `ARGO_DOMAIN` 已保存；Token 才触发隧道。
- 面板提示「停止 60 秒后再重启」：按启动失败处理，先读控制台错误。
