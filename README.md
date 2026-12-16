# 🛰️ Warp.yaml · 一键部署你自己的 WARP 订阅

把 Cloudflare WARP 变成一条能直接粘进 **mihomo / Clash Meta** 的订阅链接。

你只需要在自己 Cloudflare 账号里部署一个 Worker（免费版就够），打开网页点一下「初始化注册」，
它会自动向 Cloudflare 注册 WARP 设备凭证、生成一份 **92 个节点** 的 mihomo 订阅配置，
然后给你一条订阅链接（也可以直接扫码）。之后你只要把链接粘进客户端，就完事了。

- 跑在**你自己的** Cloudflare 账号上，凭证只存在你自己的 KV 里
- 不用买服务器、不用装环境、不用找机场
- 管理面板有密码登录，订阅链接泄漏了一键就能作废重建

项目源码：[CMToolbox/Warp.yaml](https://github.com/CMToolbox/Warp.yaml)

---

## 🚀 一键部署（约 2 分钟）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CMToolbox/Warp.yaml)

**开始前准备**：一个 Cloudflare 账号 + 一个 GitHub 账号。
（按钮会把本仓库复制一份到你自己的 GitHub 下，再交给 Cloudflare 构建部署。）

### 点完按钮做什么

1. 按提示登录 Cloudflare，并授权 GitHub。
2. 在 Cloudflare 的部署配置页里确认三样东西：

   | 配置项 | 说明 |
   | --- | --- |
   | **仓库名 / Worker 名称** | 默认 `warp-yaml`，不改也能用 |
   | **KV 命名空间名称** | 这就是「绑定 KV」那一步：填个名字（如 `warp-yaml-KV`），Cloudflare 会自动在你的账号里创建 KV 命名空间、绑定成 `KV`，并顺手把 `wrangler.toml` 里的 `id` 改写成你账号下的真实 id。**不用手建 KV，也不用手改 id** |
   | **管理员密码 `ADMIN`** | 唯一必需填写的机密。部署页会按仓库里的 `.dev.vars.example` 把它列为「密钥 / Secret」，直接在页面上填 |

3. 点 **Deploy**，等 1–2 分钟。完成后会给你 `https://warp-yaml.<你的子域>.workers.dev` 这样的地址。

### 万一部署页没让你填 ADMIN（30 秒补上）

Cloudflare 部署页的字段会随版本调整。如果没出现 `ADMIN` 的填写框，部署完照着补一下就行（约 30 秒）：

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers 和 Pages (Workers & Pages)** → 点开你刚部署的 Worker（默认名 `warp-yaml`）。
2. **设置 (Settings)** → **变量和机密 (Variables and Secrets)** → **添加 (Add)** → 类型选 **机密 / Secret** → 变量名填 `ADMIN`（大小写必须一致）→ 值填你的管理员密码 → 保存。
3. 按页面提示点一次 **部署 (Deploy)**，让改动生效。

> 如果部署页也没提到 KV：同一页面的 **绑定 (Bindings)** → **添加** → **KV 命名空间**，
> 变量名填 `KV`（必须一字不差），选一个命名空间（没有就点「创建」新建一个），然后重新部署一次。

⚠️ 这两个东西缺一个都用不了：没配 `ADMIN` → 所有接口返回 `503 未配置 ADMIN`；
没绑 `KV` → 接口返回 `500 未绑定 KV 命名空间`。

### 备选部署方式（想折腾的看这里）

**命令行 wrangler**

```bash
# 1) 创建 KV，记下输出里的 id
npx wrangler kv namespace create KV

# 2) 把这个 id 填进 wrangler.toml 的 [[kv_namespaces]] id
#    （仓库里原有的 id 是作者账号的默认值，必须换成你自己的）

# 3) 设置管理员密码（别写进 wrangler.toml）
npx wrangler secret put ADMIN

# 4) 部署
npx wrangler deploy
```

**Cloudflare Pages（高级模式）**：Deploy Button 官方只支持 Workers，Pages 得手动来 —
把仓库根目录当输出目录上传（`_worker.js` 必须在根目录），Pages 项目设置里把 KV 绑定变量名设为 `KV`、
再加一个加密变量 `ADMIN`。如果走 wrangler 上传，记得先删掉 `wrangler.toml` 里的 `main` 字段。

---

## 📖 使用教程

### 1. 打开并登录

访问你的 Worker 地址（`https://<你的域名>/`），输入 `ADMIN` 的密码 → 点「登录并进入面板」。
登录态是 30 天有效的 Cookie；同一 IP 连续输错 10 次会被锁 10 分钟。

### 2. 初始化（第一次必须做）

在「**WARP 凭证**」卡片底部点 **「初始化注册」** → 确认。弹窗会自动走完 4 步：

1. 获取候选代理
2. 探测可用代理（浏览器逐条测速，凑够 6 个可用就停）
3. 注册 WireGuard 凭证
4. 注册 MASQUE 凭证

通常 20–60 秒，期间别关页面。跑完显示「初始化完成」，两类凭证变成「已就绪」，订阅链接也同时生效。

### 3. 复制订阅链接

「**订阅分发**」面板里的「订阅地址」就是你的订阅链接：

- **复制链接**：粘到客户端里
- **右侧二维码**：手机扫一下直接导入
- **导入 Clash**：尝试用 `clash://install-config?...` 唤起本机 Clash 客户端

把链接粘进 mihomo 内核的客户端（Clash Verge Rev / FlClash / OpenClash 等，**内核需 ≥ v1.18**）。
默认策略组「节点选择」会走「自动选择」（自动测速挑最快），也可以手动指定某个节点。

### 4. 日常维护

| 想做的事 | 怎么做 |
| --- | --- |
| 刷新凭证（额度/注册信息） | 「WARP 凭证」→ **重新初始化**（会重新探测代理并覆盖现有凭证，客户端重新拉一次订阅即可） |
| 作废旧订阅链接 | 「订阅分发」→ 危险区 **重置链接** → 旧链接立即失效，复制新链接重新导入 |
| 看发生了什么 | 页面底部「运行日志」，保留最近 300 条，可一键复制 |
| 退出登录 | 右上角「退出」 |

### ❓ 常见问题

- **初始化提示 CPU 超限 / `1102 exceeded CPU`**：免费版 Worker 单次只有 10ms CPU，一次注册要做 X25519
  运算和 TLS 1.3 握手，容易超。多点几次重试、换个时段；想稳定就升级付费版（30s CPU）。
- **提示「代理源不可用」或「未找到可用代理」**：注册依赖公开的 SOCKS5 / HTTP 代理池，公共代理时好时坏，
  等一会儿再试。
- **只能看到登录框、样式全没了**：管理面板的页面/样式/脚本是从 `ADMIN_RAW_BASE` 反代下来的，
  raw 拉不到时就只剩内置的精简登录页（依然能登录，接口可用 curl 调）。确认仓库是公开的，
  或把 `ADMIN_RAW_BASE` 改成你自己的仓库地址。
- **登录一直 401 / 429**：401 是密码错，429 是失败太多被限流 10 分钟。
- **订阅返回 404**：`token` 不对（或刚被重置过），回面板重新复制链接。

---

## ⚙️ 环境变量与绑定

| 名称 | 是否必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ADMIN` | ✅ **必填**（机密 / Secret） | — | 管理员密码，一切鉴权的根基。没配时所有 `/api/*` 返回 `503 未配置 ADMIN`。请用强密码，**不要**写进 `wrangler.toml` |
| `KV` | ✅ **必需**（KV 绑定） | — | KV 命名空间，**变量名必须叫 `KV`**。存凭证、订阅 token、代理缓存。没绑时 `/api/*` 返回 `500 未绑定 KV 命名空间`，`/sub` 直接 404 |
| `ADMIN_RAW_BASE` | 可选 | `https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin` | 管理面板静态资源（html/css/js）的来源地址。**建议改成你自己的仓库** `https://raw.githubusercontent.com/<你的用户名>/<仓库名>/refs/heads/main/admin`，别长期依赖别人的仓库 |
| `PROXY_ATTEMPTS` | 可选 | `6` | 单次注册最多尝试几个公共代理 |
| `PROXY_TRY_MS` | 可选 | `7000` | 单个代理超时（毫秒） |
| `PROXY_BUDGET_MS` | 可选 | `22000` | 单次注册的总时间预算（毫秒） |
| `CHECK_CONCURRENCY` | 可选 | `12` | 代理检测默认并发数 |
| `CHECK_TIMEOUT_MS` | 可选 | `8000` | 代理检测单项超时（毫秒） |

> 💡 在 Dashboard 里改完变量或绑定，都要再点一次 **部署 (Deploy)** 才生效。
> 可选变量留空也没关系，代码里都有默认值。

---

<details>
<summary>🔧 实现原理与技术细节（想深入的同学点开）</summary>

### 一个文件的后端

后端只有一个 `_worker.js`（ESM，零外部依赖），管理面板是纯原生 HTML / CSS / JS，没有框架也没有打包。

```
_worker.js         后端唯一入口（Worker 与 Pages 高级模式共用），含 mihomo 订阅模板
wrangler.toml      Workers 部署配置（KV 绑定 + 默认环境变量）
admin/login.html   登录页（反代自 ADMIN_RAW_BASE，拉不到时回退内置精简版）
admin/index.html   管理面板
admin/app.css      面板与登录页共用样式
admin/app.js       面板逻辑（原生 JS）
admin/qr.js        订阅链接二维码生成
.dev.vars.example  机密模板：一键部署时用于提示填 ADMIN，本地 wrangler dev 打底
README.md          本文档
```

`demo/`、`tools/`、`test/`、`api/` 是本地参考资料与本机脚本，不参与线上运行（已在 `.gitignore` 里）。

### 订阅是怎么生成的

`CFG.endpoints` 给每个协议配一组 `ips` 和一组 `ports`，生成时**交叉展开（笛卡尔积：IP 外层、端口内层）**，
节点名格式是 `协议-序号`（序号按协议各自从 1 递增，节点名不含端点，端点写在节点的 `server` / `port` 里）：

| 协议 | `CFG.endpoints` 配置 | IP × 端口 | 节点数 | 节点类型 |
| --- | --- | --- | --- | --- |
| `AmneziaWG` | 3 个 IP（`162.159.192.x` / `162.159.195.x` / `188.114.96.x`，末段随机）× 12 个端口（`2408, 500, 1701, 4500, 854, 859, 864, 878, 880, 890, 894, 908`） | 3 × 12 | 36 | `wireguard` + `amnezia-wg-option` 混淆参数 |
| `MASQUE_H2` | 4 个 IP（`162.159.198.1/.2`、`162.159.199.1/.2`）× 7 个端口（`443, 500, 1701, 4500, 4443, 8443, 8095`） | 4 × 7 | 28 | `masque` + `network: h2`（TCP） |
| `MASQUE_H3` | 与 `MASQUE_H2` 共用同一份 MASQUE 配置 | 4 × 7 | 28 | `masque` + `network: quic`（QUIC） |

合计 **92 个节点**。缺省端口：AmneziaWG `2408`、MASQUE `443`；配置缺失或端口非法时自动回退缺省值。
节点名冲突时会追加 `-2` / `-3`（mihomo 不允许重名节点）。

策略组共 **2 个**，且都覆盖全部 92 个节点：

| 分组 | 类型 | 内容 |
| --- | --- | --- |
| `节点选择` | `select` | `自动选择` + 全部 92 个节点 + `DIRECT`（共 94 项） |
| `自动选择` | `url-test` | 全部 92 个节点（`interval: 150`、`tolerance: 50`、`url: https://www.gstatic.com/generate_204`） |

订阅正文由 `_worker.js` 内嵌的 `MIHOMO_TEMPLATE` 渲染，占位符只有两个：`__PROXIES__`（节点列表）
与 `__NODE_NAMES__`（分组里的节点名），**按行替换、注释行不动**；渲染完还会自检一遍，若仍有 `__XXX__` 残留会直接报错。
MASQUE 节点的 `sni` 从内置的域名池随机取（`随机SNI域名()`），所以每次拉订阅拿到的 `sni` 会不一样，属正常现象。

订阅响应头：

```
content-type: application/x-yaml; charset=utf-8
content-disposition: attachment; filename="Warp.yaml"
Profile-web-page-url: https://<当前请求的 host>
Cache-Control: no-store
profile-update-interval: 24
```

### 接口一览

| 方法 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| GET | `/` | 否 | 登录页（反代 raw，失败回退内置页） |
| POST | `/api/login` | 否 | `{"password":"..."}`，成功下发 Cookie 并返回 `key` |
| POST | `/api/logout` | 是 | 清除 Cookie |
| GET | `/api/status` | 是 | 面板状态（缺订阅 token 时自动创建，幂等） |
| GET | `/api/subtoken` | 是 | `{ok, token, subUrl}`（明文） |
| POST | `/api/subtoken/reset` | 是 | 重新生成订阅 token |
| GET | `/api/proxies` | 是 | 公共代理候选列表（`limit` 默认 400，`shuffle` 默认 1） |
| POST | `/api/check` | 是 | 探测代理（面板在浏览器侧逐条调用，通过项合并进 `proxy:ok`） |
| POST | `/api/reg` | 是 | 注册凭证（`stage`: `wg` / `masque` / `all`） |
| GET | `/api/keys` | 是 | 导出完整凭证（**唯一含私钥的接口**） |
| GET | `/sub?token=...` | token | mihomo 订阅；token 缺失/错误一律 404，不返回任何提示 |
| GET | `/admin` | 是 | 301 → `/admin/` |
| GET | `/admin/*` | 是 | 反代 `ADMIN_RAW_BASE` 的静态资源（缓存 300s） |

除 `/api/keys` 外，任何响应体都不会出现 `privateKey` 或设备 `token`，`deviceId` 一律脱敏成「前 8 位 + `...`」。

### 鉴权与订阅 token

- 会话标记 `AUTH_KEY = md5(ADMIN + hostname + User-Agent)`，登录时比较 `md5(输入密码 + hostname + UA)`，
  用**常数时间比较**（逐字符异或累加，不提前返回）。
- 会话可从三处任取其一：`Cookie: warp_auth`（`HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`）、
  `X-Auth-Key` 头、`Authorization: Bearer <key>`。后两者是给脚本 / curl 用的。
- 防爆破：同一 `CF-Connecting-IP` 连续失败 10 次后，接下来 10 分钟内一律 429。
- `/admin*` 未鉴权且 `Accept` 含 `text/html` 时 302 回 `/`，其余返回 401；`/api*`（除 `/api/login`）未鉴权一律 401。

订阅 token 与管理员会话**解耦**：

```
token = md5(md5(ADMIN + host + UA) + String(Date.now()))   // 32 位小写 hex
```

所以 `/sub?token=...` 不需要 Cookie，可以喂给任意客户端；重置后旧链接立即 404。

### KV 键名

| Key | 值 | 说明 |
| --- | --- | --- |
| `warp:wg:v1` | JSON | AmneziaWG 设备凭证（含私钥） |
| `warp:masque:v1` | JSON | MASQUE 设备凭证（含私钥） |
| `auth:subToken` | `{token, ts}` | 订阅 token |
| `proxy:ok` | `{ts, list:[{type,host,port,ms}]}` | 已知可用代理，最多 40 条，按延迟升序合并写 |
| `auth:fail:<IP>` | 失败次数 | 登录失败计数，TTL 600s |

### 注册链路

1. 先用 `fetch()` 直连 4 个 `api.cloudflareclient.com/v0xxxxxx` 版本端点依次降级（遇 429 / `error code: 1015` 换下一个）。
2. 全被限流 → 改用 `cloudflare:sockets` 连公共代理 → SOCKS5 或 HTTP `CONNECT` 打隧道 →
   **手写 TLS 1.3**（SNI 固定 `api.cloudflareclient.com`，只支持 `TLS_AES_128_GCM_SHA256`）→ 发 HTTP/1.1 请求。
   自己写 TLS 是因为 `connect()` 的 hostname 同时决定 DNS 与 SNI，而该接口只接受正确的 SNI。
3. 一次注册最多尝试 `PROXY_ATTEMPTS` 个代理、总预算 `PROXY_BUDGET_MS`；已知可用代理（`proxy:ok`）会排在前面优先试。
4. 同一 isolate 内重复点击会去重（`PENDING.wg` / `PENDING.masque`）。

**为什么代理探测放在浏览器侧**：Worker 单次调用最多 50 条子请求，而一次注册本身就要占用若干条
（直连降级链 + 隧道）。如果在 Worker 里一次扫几十个代理再注册，配额会被探测吃光，注册必然失败。
所以 `/api/proxies` 只负责取列表（2 条子请求），探测由面板逐条发起（每条只花 1 条子请求），凑够 6 个可用再整批交给 `/api/reg`。

### 已知限制

1. **免费版 CPU 只有 10ms**。一次注册要完成 X25519 运算与 TLS 1.3 握手（多次 HMAC / HKDF / AES-GCM），
   很容易触发 `1102 exceeded CPU`。缓解：让面板在浏览器侧先探好代理再整批注册、把 `stage` 拆开（先 `wg` 再 `masque`）、
   或升级付费版（30s CPU）。
2. **注册接口有 IP 级限流**。Worker 的共享出口几乎必然 `error code: 1015`，所以实际链路大概率落在公共代理上；
   公共代理质量波动很大，需要接受偶发失败并重试。
3. **私钥保存在 KV 里**。`GET /api/keys` 会明文返回私钥，仅限管理员自用导出；请确保 `ADMIN` 足够强，并只在可信网络下调用。
4. **管理页静态资源依赖 `ADMIN_RAW_BASE`**。仓库未公开或 raw 不可达时，只有内置的精简登录页可用，完整面板加载不出来
   （登录仍可用，接口可用 curl 调）。
5. **订阅 token 没有过期时间**，只随「重置链接」变化；泄露后请立即重置。

### 脚本化调用

```bash
BASE=https://example.workers.dev

# 登录拿会话 key
KEY=$(curl -sS -X POST "$BASE/api/login" \
  -H 'content-type: application/json' \
  -d '{"password":"你的ADMIN密码"}' | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).key))')

# 看状态 / 取代理候选
curl -sS "$BASE/api/status"  -H "X-Auth-Key: $KEY"
curl -sS "$BASE/api/proxies?limit=400" -H "X-Auth-Key: $KEY"

# 单条探测（通过项会合并进 proxy:ok）
curl -sS -X POST "$BASE/api/check" -H "X-Auth-Key: $KEY" -H 'content-type: application/json' \
  -d '{"proxies":["http://1.2.3.4:8080"],"mode":"connect","timeout":6000}'

# 分阶段注册（把 CPU 摊到两个请求里，更省配额）
curl -sS -X POST "$BASE/api/reg" -H "X-Auth-Key: $KEY" -H 'content-type: application/json' \
  -d '{"stage":"wg","proxies":["http://1.2.3.4:8080"]}'

# 拉订阅
curl -sSL "$BASE/sub?token=<订阅 token>" -o warp.yaml
```

</details>

---

## 📜 开源声明

- 本项目源码公开托管于 [CMToolbox/Warp.yaml](https://github.com/CMToolbox/Warp.yaml)，以源代码公开的形式发布，
  **仅供学习交流与个人自用**。
- 欢迎提交 Issue / Pull Request 一起改进；转载、引用或二次分发时请注明出处并保留本声明。
- 仓库暂未附带正式的 `LICENSE` 许可证文件，**默认保留所有权利**；如需商用或二次分发，请先联系作者获得许可。
- 二次修改或部署时请保留管理面板与文档中的项目出处说明，不要冒充原创或用于误导他人。

---

## ⚠️ 免责声明

- 本项目**仅用于学习交流与个人自用**。请自行确认所在国家/地区的法律法规，**不得用于任何违法或侵害他人权益的用途**。
- 你部署的实例运行在你自己的 Cloudflare 账号下，由此产生的流量、配额、费用以及一切后果，**由使用者自行承担**。
- 注册 WARP 凭证时，服务会通过公开仓库里的第三方 SOCKS5 / HTTP 代理转发请求。这些公共代理**不受我们控制**，
  可能看到或篡改你的流量元数据，请勿在不可信的网络路径上传输敏感信息。
- WARP 凭证的**私钥保存在你的 KV 里**，`/api/keys` 可以明文导出。请：使用强 `ADMIN` 密码、
  开启 Cloudflare 账号的二次验证、不要把 KV 或面板地址分享给他人、只在可信网络下导出密钥。
- 订阅链接里的 `token` 等价于凭据，**请勿公开分享**；一旦泄漏请立刻在面板里「重置链接」。
- 免费版 Worker 存在 CPU 限额与注册接口的 IP 级限流，功能可能偶发失败，不属于缺陷。
- 本项目与 Cloudflare、Cloudflare WARP、mihomo（Clash Meta）官方均无任何关联，也未获得其背书。
- 使用本项目即表示你已阅读并同意以上条款；**因使用本项目造成的任何直接或间接损失，作者不承担责任**。
