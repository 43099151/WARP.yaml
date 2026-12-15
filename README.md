# WARP → mihomo 订阅

在 Cloudflare Workers / Pages 上运行的「WARP 凭证注册 + mihomo 订阅」一体化服务。
零外部依赖：后端只有 `_worker.js` 一个 ESM 文件，管理面板是纯原生 HTML/CSS/JS。

订阅输出包含 **64 个节点**：`CFG.endpoints` 按协议配置 IP 与端口，生成时**交叉展开（笛卡尔积：IP 外层、端口内层）**：

| 协议 | `CFG.endpoints` 配置 | IP × 端口 | 节点数 |
|---|---|---|---|
| AmneziaWG | `162.159.192.1` / `.2` × `2408, 500, 1701, 4500` | 2 × 4 | 8 |
| MASQUE_H2 | `162.159.198.1` / `.2` / `162.159.199.1` / `.2` × `443, 500, 1701, 4500, 4443, 8443, 8095` | 4 × 7 | 28 |
| MASQUE_H3 | 与 MASQUE_H2 共用同一份 MASQUE 配置 | 4 × 7 | 28 |

节点名格式 `<CFG.name>[协议]-序号 端点`，序号按协议各自从 1 递增（全量顺序 AWG 8 → MASQUE_H2 28 → MASQUE_H3 28），端点写作 `ip:port`：

| 节点名示例 | 类型 | 说明 |
|---|---|---|
| `Warp[AmneziaWG]-1 162.159.192.1:2408` … `-8 162.159.192.2:4500` | `wireguard` | AmneziaWG 参数混淆的 WireGuard（缺省端口 2408） |
| `Warp[MASQUE_H2]-1 162.159.198.1:443` … `-28 162.159.199.2:8095` | `masque` | MASQUE over HTTP/2（TCP），缺省端口 443 |
| `Warp[MASQUE_H3]-1 162.159.198.1:443` … `-28 162.159.199.2:8095` | `masque` | MASQUE over HTTP/3（QUIC），缺省端口 443 |

策略组共 3 个，且都覆盖全部 64 个节点：

| 分组 | 类型 | 内容 |
|---|---|---|
| `节点选择` | `select` | `自动选择` + `故障转移` + 全部 64 个节点 + `DIRECT`（共 67 项） |
| `自动选择` | `url-test` | 全部 64 个节点（`interval: 150`、`tolerance: 50`、`url: https://www.gstatic.com/generate_204`） |
| `故障转移` | `fallback` | 全部 64 个节点（按列表顺序用第一个可用节点，不可用时自动落到下一个；`interval: 300`、`url: https://www.gstatic.com/generate_204`） |

---

## 1. 目录结构

```
_worker.js        后端唯一入口，Worker 与 Pages 高级模式共用
wrangler.toml     Workers 部署配置（含 KV 绑定与默认环境变量）
admin/login.html  登录页（未鉴权，反代自 ADMIN_RAW_BASE）
admin/index.html  管理面板
admin/app.css     面板与登录页共用样式
admin/app.js      管理面板逻辑（原生 JS）
README.md         本文档
```

`demo/`、`tools/` 是本地参考资料与本机脚本，不参与线上运行，也不要在部署时上传。

---

## 2. 部署

### 2.1 前置：创建 KV 与设置密码

```bash
# 创建 KV 命名空间，记下输出的 id
npx wrangler kv namespace create KV

# 设置管理员密码（明文，作为一切鉴权的根基；不要写进 wrangler.toml）
npx wrangler secret put ADMIN
```

把 `wrangler.toml` 里 `[[kv_namespaces]] id` 替换成上一步的 id。

### 2.2 Workers 方式

```bash
npx wrangler deploy
```

部署完成后访问 `https://<worker 域名>/`，输入 `ADMIN` 的密码登录。

### 2.3 Pages 高级模式

1. 仓库根目录就是输出目录（`_worker.js` 必须在输出目录根部）。
2. Pages 项目设置里绑定 KV：变量名 **必须是 `KV`**。
3. 环境变量/密钥里加 `ADMIN`（加密）。
4. `wrangler.toml` 里的 `main` 字段会让 wrangler 按 Worker 打包，Pages 部署时请忽略/删除该字段。

管理面板的静态文件由 `_worker.js` 反代 `ADMIN_RAW_BASE` 提供，所以
`admin/*` 需要已经推送到 `ADMIN_RAW_BASE` 指向的分支路径上（默认是
`https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin`）。
如果 raw 不可达，登录页会回退到 `_worker.js` 内置的精简版本，仍然可以登录。

---

## 3. 环境变量

| 名称 | 必需 | 默认值 | 说明 |
|---|---|---|---|
| `ADMIN` | 是 | — | 管理员密码。未绑定时所有鉴权接口返回 503 `未配置 ADMIN` |
| `KV` | 是 | — | KV 命名空间（变量名固定为 `KV`）。未绑定时返回 500 `未绑定 KV 命名空间` |
| `ADMIN_RAW_BASE` | 否 | `https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin` | 管理页静态资源源地址 |
| `PROXY_ATTEMPTS` | 否 | `6` | 单次注册最多尝试几个代理 |
| `PROXY_TRY_MS` | 否 | `7000` | 单个代理超时（毫秒） |
| `PROXY_BUDGET_MS` | 否 | `22000` | 单次注册总预算（毫秒） |
| `CHECK_CONCURRENCY` | 否 | `12` | 代理检测默认并发 |
| `CHECK_TIMEOUT_MS` | 否 | `8000` | 代理检测单项超时（毫秒） |

### KV 键名

| Key | 值 | 说明 |
|---|---|---|
| `warp:wg:v1` | `JSON.stringify(dev)` | AmneziaWG 设备凭证（含私钥） |
| `warp:masque:v1` | `JSON.stringify(dev)` | MASQUE 设备凭证（含私钥） |
| `auth:subToken` | `JSON.stringify({token, ts})` | 订阅 token |
| `proxy:ok` | `JSON.stringify({ts, list:[{type,host,port,ms}]})` | 已知可用代理，最多 40 条（按 `host:port` 合并写、按 `ms` 升序） |
| `auth:fail:<IP>` | 失败次数字符串 | 登录失败计数，TTL 600s |

---

## 4. 鉴权设计

- `host = new URL(request.url).hostname`（不含端口与协议）
- `ua = request.headers.get("user-agent") || ""`
- 会话标记 `AUTH_KEY = md5(ADMIN + host + ua)`
- 登录：比较 `md5(输入密码 + host + ua)` 与 `AUTH_KEY`，**常数时间比较**（逐字符异或累加，不提前返回）
- 成功下发 `Set-Cookie: warp_auth=<AUTH_KEY>; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`
  并返回 `{ok:true, key:"<AUTH_KEY>"}`（给 curl / 脚本用 header）
- 会话校验优先级：`Cookie: warp_auth` → `X-Auth-Key` 头 → `Authorization: Bearer <key>`
- 防爆破：同一 `CF-Connecting-IP` 连续失败 10 次后，10 分钟内一律 429
- `/admin*` 未鉴权且 `Accept` 含 `text/html` 时 302 回 `/`，其余返回 401
- `/api*`（除 `/api/login`）未鉴权一律 401 `{ok:false,error:"未授权"}`

订阅 token 与管理员会话标记解耦：

```
token = md5(md5(ADMIN + host + ua) + String(Date.now()))   // 32 位小写 hex
```

因此 `/sub?token=...` 不需要 Cookie，可以喂给任意客户端；重置后旧链接立即失效。

---

## 5. 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/` | 否 | 登录页（反代 raw，失败回退内置页） |
| POST | `/api/login` | 否 | `{"password":"..."}` |
| POST | `/api/logout` | 是 | 清除 cookie |
| GET | `/api/status` | 是 | 面板状态；缺 token 时自动创建（幂等） |
| GET | `/api/subtoken` | 是 | `{ok:true, token, subUrl}`（明文） |
| POST | `/api/subtoken/reset` | 是 | 重新生成 token |
| GET | `/api/proxies` | 是 | 代理列表；`limit`（默认 400，1..2000）、`shuffle`（默认 1，`0` 则不打散） |
| POST | `/api/check` | 是 | 单条/少量代理探测；注册前由面板在浏览器侧逐条调用 |
| POST | `/api/reg` | 是 | 注册 WARP 凭证 |
| GET | `/api/keys` | 是 | 导出完整凭证（**唯一含私钥的接口**） |
| GET | `/sub?token=...` | token | mihomo 配置；token 缺失/错误一律 404 |
| GET | `/admin` | 是 | 301 → `/admin/` |
| GET | `/admin/*` | 是 | 反代 `ADMIN_RAW_BASE` |

除 `/api/keys` 外，任何响应体都不会出现 `privateKey` 或设备 `token`；`deviceId` 一律脱敏为「前 8 位 + `...`」。

### 5.1 `GET /api/status`

```json
{
  "ok": true,
  "initialized": true,
  "kv": true,
  "admin": true,
  "rawBase": "https://raw.githubusercontent.com/.../admin",
  "subTokenMasked": "abc12345...ef01",
  "subUrlMasked": "https://host/sub?token=abc12345...ef01",
  "wg": { "deviceId": "1a2b3c4d...", "addressV4": "172.16.0.2", "source": "registered", "ts": 1730000000000 },
  "masque": { "deviceId": "5e6f7a8b...", "serverV4": "162.159.198.2", "addressV4": "172.16.0.2", "ts": 1730000000000 },
  "proxySources": ["https://raw.githubusercontent.com/EDT-Pages/.../socks5.json", "..."],
  "checkDefaults": { "concurrency": 12, "timeout": 8000 }
}
```

`initialized` 为 `true` 表示 `warp:wg:v1` 与 `warp:masque:v1` 都存在。

### 5.2 `GET /api/proxies`

取公共代理源的候选列表，供注册前探测使用（探测在**浏览器侧**逐条进行，见 5.3）。

| 参数 | 默认 | 说明 |
|---|---|---|
| `limit` | `400` | 返回条数上限，钳制在 `1..2000` |
| `shuffle` | `1` | 值为 `0` 时按源顺序返回、不打散 |

- 并行拉取两个 `PROXY_SRC`（`Promise.allSettled`，共 2 条子请求），只统计成功的源；
  两个源都失败 → 502 `{"ok":false,"error":"代理源不可用"}`；只成功一个则正常返回。
- 每条归一化为 `socks5://ip:port`（源里 `protocol` 为 `socks5`）或 `http://ip:port`（其余）；
  缺 `ip`/`port` 的条目丢弃；IPv6 自动用方括号包裹。
- 按 `type://host:port` 去重后统计 `total`，再打散取前 `limit` 条。

```json
{ "ok": true, "total": 1832, "returned": 400,
  "sources": ["https://raw.githubusercontent.com/EDT-Pages/.../socks5.json", "..."],
  "list": ["socks5://1.2.3.4:1080", "http://5.6.7.8:8080"] }
```

### 5.3 `POST /api/check`

```json
{
  "src": true,
  "proxies": ["socks5://1.2.3.4:1080", "http://user:pass@5.6.7.8:8080"],
  "limit": 60,
  "concurrency": 12,
  "timeout": 8000,
  "mode": "connect"
}
```

- `proxies` 非空 → 只测这些；`src: true` 且 `proxies` 为空 → 拉两个公共源、随机打散后取前 `limit` 条。
- `mode`：
  - `connect`（默认）只做隧道握手（SOCKS5 无认证协商 + CONNECT 到 `api.cloudflareclient.com:443`；
    HTTP 走 `CONNECT ... HTTP/1.1`，读到 `2xx` 即通过）。不做 TLS。
  - `http` 隧道打通后再走明文端到端验证：
    `GET /generate_204 HTTP/1.1` + `Host: cp.cloudflare.com`，状态码 200/204/301/302 视为通过。
  - `both` 两者都做，`ok = connect && http`。
- 响应：

```json
{ "ok": true, "mode": "connect", "total": 60, "checked": 60, "passed": 21,
  "results": [ { "link": "http://1.2.3.4:8080", "type": "http", "host": "1.2.3.4",
                 "port": 8080, "ok": true, "ms": 412 } ] }
```

结果按 `ms` 升序，失败项排在最后；单项失败绝不会让整个请求 500。
检测通过的项会**合并**写入 `proxy:ok`：读出现有 `list` → 按 `host:port` 去重（本次结果覆盖旧 `ms`）
→ 按 `ms` 升序 → 保留前 40 条 → 写回并更新 `ts`。
合并写正是为面板「一条代理一次 `/api/check`」的探测方式准备的：逐条探测时每次只通过 1 条，
覆盖写会把历史可用代理全部抹掉，后续 `/api/reg` 就没有已知可用代理可优先复用。

浏览器侧的面板只按单条调用本接口（`{"proxies":["http://1.2.3.4:8080"],"mode":"connect","timeout":6000}`），
面板上不再提供独立的「代理检测」功能。

### 5.4 `POST /api/reg`

```json
{ "stage": "all", "proxies": ["http://1.2.3.4:8080"] }
```

- `stage`: `wg` | `masque` | `all`（默认 `all`）。`all` 顺序执行两段，
  某段失败时该段报错，已成功的段仍写入 KV。
- `proxies`: 前端已检测通过的代理链接；为空时回退到内置池（拉公共源 + `proxy:ok` 优先）。
- 降级链路：
  1. `fetch()` 直连，4 个 `REG_ENDPOINTS` 版本依次降级（遇 429 / `error code: 1015` 换下一个）；
  2. 全部被限流 → `cloudflare:sockets` 连代理 → SOCKS5 / HTTP CONNECT 隧道 →
     手写 TLS 1.3（SNI 固定 `api.cloudflareclient.com`）→ 发 HTTP/1.1 请求。
- 响应（成功）：

```json
{ "ok": true, "stage": "all",
  "wg": { "deviceId": "1a2b3c4d...", "addressV4": "172.16.0.2", "source": "registered", "ts": 1730000000000 },
  "masque": { "deviceId": "5e6f7a8b...", "serverV4": "162.159.198.2", "addressV4": "172.16.0.2", "ts": 1730000000000 },
  "tried": 4, "elapsed": 9123 }
```

- 响应（全失败）：429（限流类）或 502，形如
  `{ "ok": false, "error": "...", "hint": "...", "tried": 6, "tries": ["wg[RATE_LIMITED] ..."] }`
- 并发去重：同一 isolate 内重复点击只发一次请求（`PENDING.wg` / `PENDING.masque`）。

### 5.5 `GET /sub?token=...`

- `pathname` 必须是 `/sub`，且 `token` 与 `auth:subToken` 中的值常数时间相等，否则 404（不泄露提示）。
- 凭证缺失同样 404。
- 响应头：

```
content-type: application/x-yaml; charset=utf-8
content-disposition: attachment; filename="Warp.yaml"
Profile-web-page-url: https://<当前请求的 host>
Cache-Control: no-store
profile-update-interval: 24
```

- 订阅正文由 `_worker.js` 内嵌的 `MIHOMO_TEMPLATE` 模板渲染（直接编辑该常量里的 YAML 即可；占位符
  `__PROXIES__` / `__NODE_NAMES__` 由 `renderMihomoConfig()` 按行替换，注释行不参与替换）。节点端点来自
  `CFG.endpoints`（按协议配置 `ips` / `ports`，生成时 IP 外层、端口内层交叉展开，默认 64 节点：
  AmneziaWG 2×4=8、MASQUE_H2 与 MASQUE_H3 各 4×7=28），缺省端口 AmneziaWG `2408` / MASQUE `443`（配置缺失或
  非法时回退缺省 IP / 端口）。分组为 `节点选择`（select：`自动选择` + `故障转移` + 全部节点 + `DIRECT`）、
  `自动选择`（url-test）、`故障转移`（fallback：全部节点按顺序优先，失效自动换下一个），rules 的代理目标指向 `节点选择`。

### 5.6 `/admin/*` 静态反代

- 源：`${ADMIN_RAW_BASE}/${file}`；`/admin/` 之后的相对路径为空时取 `index.html`；含 `..` → 403。
- 缓存：`fetch(url, { cf: { cacheEverything: true, cacheTtl: 300 } })`。
- 响应头重建：按扩展名给正确 `Content-Type`；不带 raw 的 CSP / `X-Content-Type-Options` /
  `X-Frame-Options` / `Content-Encoding` / `Content-Length`；`Cache-Control: public, max-age=300, must-revalidate`；
  不设 `Access-Control-Allow-Origin`（同源使用）。

---

## 6. 使用流程

1. 访问 `/`，用 `ADMIN` 登录。
2. 「WARP 凭证」卡片点「初始化」，面板自动完成三步：
   1. `GET /api/proxies?limit=400` 取候选代理列表；
   2. 浏览器侧**一条代理一次** `POST /api/check` 逐条探测（并发 6、单条超时 6000ms），
      凑够 6 个可用代理即停止，进度显示在卡片内的进度行；
   3. 把可用代理整批作为 `proxies` 交给 `/api/reg`，按 `stage` 依次注册 `wg` 与 `masque`。
   若探测阶段失败（代理源不可用 / 没有可用代理 / 会话失效），面板只写日志与进度，**不会**调 `/api/reg`。
3. 想刷新额度时点「再次初始化」，流程同上（会重新探测代理，可能需要几十秒）。
4. 「订阅」卡片复制订阅地址，粘到 mihomo / Clash Meta 客户端里。
5. 想作废旧链接时点「重置订阅 token」。

> **为什么探测放在浏览器侧？**
> Worker 单次调用最多 50 条子请求，而一次注册本身要占用若干条（直连降级链 + 代理隧道）。
> 如果在 Worker 里一次扫几十个代理再注册，配额会被探测吃光，注册必然失败。
> 因此 `/api/proxies` 只负责取列表（2 条子请求），探测交给浏览器逐条发起（每次 1 条子请求）。

---

## 7. 脚本化调用示例

```bash
BASE=https://example.workers.dev

# 登录拿 AUTH_KEY
KEY=$(curl -sS -X POST "$BASE/api/login" \
  -H 'content-type: application/json' \
  -d '{"password":"你的ADMIN密码"}' | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).key))')

# 状态
curl -sS "$BASE/api/status" -H "X-Auth-Key: $KEY"

# 取候选代理列表（默认 400 条、打散）
curl -sS "$BASE/api/proxies?limit=400" -H "X-Auth-Key: $KEY"

# 单条探测（面板就是这么逐条调的；通过项会合并进 proxy:ok）
curl -sS -X POST "$BASE/api/check" \
  -H "X-Auth-Key: $KEY" -H 'content-type: application/json' \
  -d '{"proxies":["http://1.2.3.4:8080"],"mode":"connect","timeout":6000}'

# 分阶段注册（省 CPU），proxies 传已探测通过的链接
curl -sS -X POST "$BASE/api/reg" \
  -H "X-Auth-Key: $KEY" -H 'content-type: application/json' \
  -d '{"stage":"wg","proxies":["http://1.2.3.4:8080"]}'

# 拉订阅
curl -sSL "$BASE/sub?token=<订阅 token>" -o warp.yaml
```

---

## 8. 已知限制

1. **免费版 CPU 只有 10ms**。一次注册要完成 X25519 运算与手写 TLS 1.3 握手
   （多次 HMAC / HKDF / AES-GCM），很容易触发 `1102 exceeded CPU`。
   缓解手段：`stage` 分段调用、让面板在浏览器侧先探好代理再整批交给 `/api/reg`、
   或升级付费版（30s CPU）。
2. **注册接口有 IP 级限流**。Worker 共享出口几乎必然 `error code: 1015`，
   因此实际链路大概率落在公共代理上；公共代理质量波动很大，需要接受偶发失败并重试。
3. **私钥保存在 KV 里**。`GET /api/keys` 会明文返回私钥，仅限管理员自用导出；
   请确保 `ADMIN` 足够强，并只在可信网络下调用。
4. **管理页静态资源依赖 `ADMIN_RAW_BASE`**。仓库未推送或 raw 不可达时，
   只有内置的精简登录页可用，完整面板无法加载（登录仍然可用，可用 curl 调接口）。
5. **订阅 token 无过期时间**，只随重置变化；泄露后请立即重置。
