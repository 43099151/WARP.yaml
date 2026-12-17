# 🛰️ Warp.yaml · 一键部署你自己的 WARP 订阅

把 Cloudflare WARP 变成一条能直接粘进 **mihomo / Clash Meta** 的订阅链接。

你只需要在自己 Cloudflare 账号里部署一个 Worker，打开网页点一下「初始化注册」，
它会自动向 Cloudflare 注册 WARP 设备凭证、生成一份 **98 个节点** 的 mihomo 订阅配置，
然后给你一条订阅链接（也可以直接扫码）。之后你只要把链接粘进客户端，就完事了。

> YAML 订阅还会顺带拉一份 **VPN Gate OpenVPN 住宅落地节点**（最多 24 个），
> 由「🏠 落地选择」分组控制，默认首项是「🚀 节点选择」（不套落地，保持原有行为），
> 详见下文「🏠 落地选择」。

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

在「**WARP 凭证**」卡片底部点 **「初始化注册」** → 确认。弹窗会自动走完 2 步：

1. 注册 WireGuard 凭证
2. 注册 MASQUE 凭证

注册请求通过项目配置的注册入口发出：每次随机选择入口顺序，某个入口不成功就自动切到下一个，
入口内部再按版本降级链依次重试。通常 10–40 秒，期间别关页面。跑完显示「初始化完成」，两类凭证变成「已就绪」，订阅链接也同时生效。

### 3. 复制订阅链接

「**订阅分发**」面板里的「订阅地址」就是你的订阅链接：

- **复制链接**：粘到客户端里
- **右侧二维码**：手机扫一下直接导入
- **导入 Clash**：尝试用 `clash://install-config?...` 唤起本机 Clash 客户端
- **导入小火箭**：尝试用 `shadowrocket://add/sub://...` 唤起 Shadowrocket（小火箭）添加订阅

同一条订阅地址会按请求的 User-Agent 自动分流：UA 小写包含 `shadowrocket` 时返回**小火箭专用订阅**
（`wg://` / `masque://` 导入链接的 Base64 列表），其它任何 UA 返回 mihomo YAML，两套内容节点一一对应，
因此面板里两个导入按钮用的都是同一个订阅地址，不需要分别复制。

把链接粘进 mihomo 内核的客户端（Clash Verge Rev / Clash Party / OpenClash / FlClash ≤ 0.9.5 等，
**内核需 ≥ v1.19.25**，建议 **≥ v1.19.29 或更新**）。
默认策略组「🚀 节点选择」会走「⚡ 自动选择」（自动测速挑最快），也可以手动指定某个节点。

> 为什么是 v1.19.25：`type: openvpn` 出站自 mihomo **v1.19.25**（2026-05-16）起才被引入，
> 更早的内核会直接拒绝整份配置（`unsupported proxy type: openvpn`）；
> `data-ciphers` / `ping` / `ping-restart` / `handshake-timeout` / `tls-*`（`tls-auth`、`tls-crypt-v2`、`key-direction`）
> 等落地节点字段则在 **v1.19.27 ~ v1.19.29** 才陆续被解析，所以建议直接升到 v1.19.29 或更新。
> 客户端选型与 FlClash 的版本限制见下方「内核 / 客户端兼容性」。

### 4. 可选：换成住宅 IP 出口（🏠 落地选择）

订阅里的「**🏠 落地选择**」分组默认首项是「**🚀 节点选择**」——不套任何落地，出口就是 WARP，
行为和以前完全一样。把「🏠 落地选择」切到某个 `JP住宅-1` 这样的落地节点，就变成两跳链式出口：

```
客户端 → 🏠 落地选择（选 JP住宅-1）→ 🚀 节点选择（WARP 载体）→ 目标站点
```

- 落地节点来自 **VPN Gate 公共中继**（志愿者家里的宽带），在生成 YAML 订阅时同步拉取，
  最多 **24 个**，命名 `<国家代码>住宅-<序号>`（如 `JP住宅-1`、`KR住宅-1`）；
  `HostName` 以 `public-vpn` 开头的机房节点命名为 `<国家代码>机房-<序号>`（如 `JP机房-1`）。
- 每个落地节点的 `dialer-proxy` 固定指向「🚀 节点选择」：OpenVPN 的 TCP 流先跑在 WARP 隧道里，
  再从志愿者家宽出口落地（直连公共中继容易被识别掐断）。
- **只收 TCP 节点**：mihomo 的 openvpn 出站只有 TCP 拨号路径，UDP 中继不会出现在列表里；
  也**只支持 IPv4**（VPN Gate 只发 v4，模板里 `ipv6: false`）。
- 分组名以 emoji 开头便于一眼区分用途：`🚀 节点选择`（手选 / 跟自动测速）、`⚡ 自动选择`（测速）、
  `🏠 落地选择`（是否套落地）。
- 只有 mihomo **YAML 订阅** 附带落地节点；小火箭（Shadowrocket）订阅不含落地节点，也不会去请求 VPN Gate。
- 拉不到 VPN Gate（网络不通 / 上游超时 / 没有可用节点）时订阅照常返回，落地分组里只剩 `🚀 节点选择`。

**内核 / 客户端兼容性**

- **mihomo 内核 ≥ v1.19.25** 才认识 `type: openvpn`。低于 v1.19.25 的 mihomo / Clash Meta
  会直接拒绝整份配置（报 `unsupported proxy type: openvpn`），连 WARP 节点也用不了——
  这时不是订阅的问题，换用符合版本要求的内核即可。建议 **≥ v1.19.29**（落地节点的
  `data-ciphers` / `ping` / `handshake-timeout` / `tls-*` 字段在该版本起才被解析）。
- ⚠️ **FlClash 0.9.6 起改用 Concord（Rust）内核**：当前版本加载 OpenVPN 节点时会因
  VPN Gate 的客户端证书是 **X.509 v1** 而报 `UnsupportedCertVersion`，把全部落地节点
  set aside（`concord -t` 校验不报错，但运行时落地分组里只剩 `🚀 节点选择`，
  看起来就像 `JP住宅-1` 这类节点全部消失）。
  在 Concord 修好之前，要用落地功能请换 mihomo 内核的客户端：
  **Clash Verge Rev**、**Clash Party**（原 Mihomo Party，实测 v1.19.35 加载通过），
  或 **FlClash ≤ 0.9.5**（仍为 mihomo v1.19.34）。
  FlClash 0.9.6+ 仍可正常用 WARP 节点，只是落地分组里只剩 `🚀 节点选择`。
- 排查方法：客户端日志里搜 `UnsupportedCertVersion`（Concord）
  或 `unsupported proxy type: openvpn`（mihomo 版本过低）；
  也可以在本地直接校验配置：`mihomo -t -f warp.yaml`，输出 `test is successful` 即配置本身没问题。

### 5. 日常维护

| 想做的事 | 怎么做 |
| --- | --- |
| 刷新凭证（额度/注册信息） | 「WARP 凭证」→ **重新初始化**（会重新注册并覆盖现有凭证，客户端重新拉一次订阅即可） |
| 作废旧订阅链接 | 「订阅分发」→ 危险区 **重置链接** → 旧链接立即失效，复制新链接重新导入 |
| 看发生了什么 | 页面底部「运行日志」，保留最近 300 条，可一键复制 |
| 退出登录 | 右上角「退出」 |

### ❓ 常见问题

- **提示「注册服务暂时不可用，请稍后重试」**：上游注册服务偶发不可用或被限流（`error code: 1015`），
  等一会儿再点一次即可；面板里会显示本次已尝试的次数，方便判断是否真的发出过请求。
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
| `KV` | ✅ **必需**（KV 绑定） | — | KV 命名空间，**变量名必须叫 `KV`**。存凭证与订阅 token。没绑时 `/api/*` 返回 `500 未绑定 KV 命名空间`，`/sub` 直接 404 |
| `ADMIN_RAW_BASE` | 可选 | `https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin` | 管理面板静态资源（html/css/js）的来源地址。**建议改成你自己的仓库** `https://raw.githubusercontent.com/<你的用户名>/<仓库名>/refs/heads/main/admin`，别长期依赖别人的仓库 |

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
| `AmneziaWG` | 14 个 CIDR（`8.6.112.0/24`、`8.34.70.0/24`、`8.34.146.0/24`、`8.35.211.0/24`、`8.39.125.0/24`、`8.39.204.0/24`、`8.39.214.0/24`、`8.47.69.0/24`、`162.159.192.0/24`、`162.159.195.0/24`、`188.114.96.0/24`、`188.114.97.0/24`、`188.114.98.0/24`、`188.114.99.0/24`，每次生成订阅时在各自网段内随机取 1 个主机地址，排除 `.0` 与 `.255`）× 3 个端口（`2408, 500, 1701`） | 14 × 3 | 42 | `wireguard` + `amnezia-wg-option` 混淆参数 |
| `MASQUE_H2` | 4 个 IP（`162.159.198.1/.2`、`162.159.199.1/.2`）× 7 个端口（`443, 500, 1701, 4500, 4443, 8443, 8095`） | 4 × 7 | 28 | `masque` + `network: h2`（TCP） |
| `MASQUE_H3` | 与 `MASQUE_H2` 共用同一份 MASQUE 配置 | 4 × 7 | 28 | `masque` + `network: quic`（QUIC） |

WARP 系合计 **98 个节点**。缺省端口：AmneziaWG `2408`、MASQUE `443`；配置缺失或端口非法时自动回退缺省值。
节点名冲突时会追加 `-2` / `-3`（mihomo 不允许重名节点）。

此外，YAML 订阅还会附带最多 **24 个 VPN Gate OpenVPN 落地节点**（`JP住宅-1` 这类命名，见下方「住宅落地」），
所以一份完整 YAML 订阅的 `proxies` 通常是 **98 个 WARP 节点 + 最多 24 个落地节点 = 最多 122 个节点**；
拉不到 VPN Gate 时就是 98 个节点（与是否带落地节点无关，WARP 节点数不变）。

`ips` 的每个条目既可以是普通 IP（如 `162.159.198.1`，原样使用），也可以是 IPv4 CIDR（如
`162.159.192.0/24`）：CIDR 条目在**每次请求 `/sub` 时**于该网段内随机取 1 个主机地址（prefix ≤ 30
排除网络地址与广播地址，`/31`、`/32` 不过滤，`/32` 即该地址本身），但仍然只算 1 个 IP，节点数与
展开顺序不变；所以用 CIDR 配置的节点每次拉订阅拿到的 `server` 会不一样。非法 CIDR
（如 `999.1.1.1/24`、`1.2.3.4/33`）不会把带 `/` 的原始串写进节点，而是回退该协议缺省 IP。

策略组共 **3 个**（分组名以 emoji 开头，便于在客户端里一眼区分用途）：

| 分组 | 类型 | 内容 |
| --- | --- | --- |
| `🚀 节点选择` | `select` | `⚡ 自动选择` + 全部 98 个 WARP 节点 + `DIRECT`（共 100 项） |
| `⚡ 自动选择` | `url-test` | 全部 98 个 WARP 节点（`interval: 150`、`tolerance: 50`、`url: https://www.gstatic.com/generate_204`） |
| `🏠 落地选择` | `select` | `🚀 节点选择` + 全部 VPN Gate 落地节点（最多 24 个），**默认第一项是 `🚀 节点选择`**（不套落地） |

`rules:` 里 `RULE-SET,proxy-domain,...` 与兜底 `MATCH,...` 指向 `🏠 落地选择`，其余规则不变
（内网 / 私有域名 / 国内域名 / 国内 IP / `GEOIP,CN` 一律 `DIRECT`，广告 `REJECT`）。
所以落地分组保持默认首项 `🚀 节点选择` 时，代理流量走「🏠 落地选择 → 🚀 节点选择 → ⚡ 自动选择」，
与只保留 WARP 时的行为等价；把「🏠 落地选择」切到某个 `JP住宅-1` 这类节点才是链式出口。

订阅正文由 `_worker.js` 内嵌的 `MIHOMO_TEMPLATE` 渲染，占位符只有四个：`__PROXIES__`（WARP 节点列表）、
`__NODE_NAMES__`（分组里的 WARP 节点名）、`__VPNGATE_PROXIES__`（落地节点列表，无节点时整行删除）、
`__LANDING_PROXIES__`（落地分组的成员，渲染为 `["🚀 节点选择"]` 或 `["🚀 节点选择", "JP住宅-1", ...]`），
**按行替换、注释行不动**；渲染完还会自检一遍，若仍有 `__XXX__` 残留会直接报错。
MASQUE 节点的 `sni` 从内置的域名池随机取（`随机SNI域名()`），所以每次拉订阅拿到的 `sni` 会不一样，属正常现象。

AmneziaWG 节点的 `amnezia-wg-option` 不写死全局值：`jc`（4–6）、`jmin`（10–50）、`jmax`（`jmin+20`–100）
与 `i1`（伪装 DNS A 应答；域名池为 Cloudflare 托管且国内可访问的站点，如 cloudflare / ifanr / made-in-china /
shopify / canva / udemy / paypal / digitalocean / namecheap / gitlab / shein，TTL 取常见档位）
按「设备私钥 + 端点」做 md5 派生——同一节点每次生成稳定，不同节点、不同账号各不相同，避免全网共用一套固定混淆指纹。
`s1/s2` 固定 0、`h1..h4` 固定 1–4，保持标准 WireGuard 握手类型字（改了 WARP 服务端不认）。

订阅响应头：

```
content-type: application/x-yaml; charset=utf-8
content-disposition: attachment; filename="Warp.yaml"
Profile-web-page-url: https://<当前请求的 host>
Cache-Control: no-store
profile-update-interval: 24
```

### 住宅落地（VPN Gate OpenVPN）

YAML 订阅在生成时同步取一份 VPN Gate 的公共中继列表，渲染成 mihomo **原生 openvpn 出站**节点
（`.ovpn` 里的 `ca` / `cert` / `key` 全部内联，所以不需要额外进程或 sidecar），放进「🏠 落地选择」分组：

- **来源**：`https://www.vpngate.net/api/iphone/` 的 CSV（第 14 列是整份 `.ovpn` 的 base64），请求带
  `User-Agent: Warp.yaml`，**6 秒超时**，只认 2xx 响应；CSV 最多解析 600 行。
- **解析与过滤**：解 base64 → 解析 `.ovpn`（行级指令 + 内联块 `ca/cert/key/tls-auth/tls-crypt/tls-crypt-v2`）。
  只保留 **TCP**（`proto` 归一：`tcp` / `tcp-client` / `tcp4` / `tcp6` 按 TCP；`udp` / `udp4` / `udp6` 直接丢弃；
  未知或缺失按 TCP）且 **`ca` / `cert` / `key` 三个内联块齐全** 的节点；`remote` 的第一条为落地地址
  （没写端口按 1194，写了非法端口则丢弃该节点）。按 `host|port` 去重。
- **分类与排序**：离线先验——`HostName` 以 `public-vpn` 开头视为**机房**（排后），其余按**家宽**（排前）；
  再按 `Score` 降序 → `Speed` 降序 → `Ping` 升序（≤0 / 缺失视为无穷）→ host 升序 → port 升序。
- **选点与命名**：最多 24 个。先按排序顺序取**每个国家的第一个**（保证国家覆盖），再按排序顺序补满；
  命名 `<国家代码>住宅-<序号>`（家宽节点，如 `JP住宅-1`、`KR住宅-1`）/
  `<国家代码>机房-<序号>`（`public-vpn` 前缀的机房节点，如 `JP机房-1`）；
  国家代码 = `CountryShort` 大写后只留 `[A-Z0-9]`，为空则 `XX`；序号按「国家代码 + 类别」在最终选点顺序里从 1 递增。
- **节点字段**：`type: openvpn`、`server`、`port`、`proto: tcp`、`dev: tun`（缺省）、`cipher`、`data-ciphers`
  （flow 列表）、`auth`、`ca`、`cert`、`key`、可选的 `tls-auth` / `tls-crypt` / `tls-crypt-v2`（三者互斥，按
  `tls-crypt-v2` > `tls-crypt` > `tls-auth` 只输出一个）、`key-direction`、`comp-lzo`（`no` 或缺省则不写）、
  `ping` / `ping-restart`（缺省 10 / 60；若 `ping-restart <= ping` 则取 `ping*6`）、`handshake-timeout: 30`、
  `udp: true`、以及固定指向「🚀 节点选择」的 `dialer-proxy`。字符串值一律双引号转义，PEM 的换行保留为 `\n`。
- **缓存**：KV `vpngate:pool:v2` 存 `{at, nodes}`。有节点时 **3 小时**内直接用缓存；拉到 0 个有效节点或拉取失败时
  写 `{at, nodes: []}` 做 **5 分钟**负缓存（避免每次拉订阅都打上游）。缓存内容损坏、节点字段不全
  或节点名不是新格式（`JP住宅-1` / `JP机房-1`）时视为未命中（旧 key `vpngate:pool:v1` 不再读取）。
- **降级**：拉取 / 解析 / KV 读写任何一步失败都不会让订阅失败——响应仍是 200 的正常 YAML，只是落地分组里只剩 `🚀 节点选择`。
- **仅 YAML**：小火箭订阅分支不请求 VPN Gate，也不含落地节点。
- **链路**：落地节点的 `dialer-proxy` 指向「🚀 节点选择」，所以选中某个落地节点后是
  「🚀 节点选择（WARP 载体）→ VPN Gate OpenVPN 出口」两跳；「🏠 落地选择」保持默认首项 `🚀 节点选择` 时不套落地。
- **限制（都是上游事实，不是配置问题）**：mihomo 的 openvpn 出站**只有 TCP**（UDP 中继一律不可用；节点块里的
  `udp: true` 只是 mihomo outbound 的能力宣告，不代表能走 UDP）；**只支持 IPv4**（VPN Gate 只发 v4，订阅里
  `ipv6: false`）；公共中继由志愿者提供，随时可能下线、限速或拒绝握手，列表本身也会几小时换一批，
  所以不要把它当稳定专线；分类靠 `HostName` 先验（`public-vpn` 前缀判机房），不排除任何节点、只影响排序。

### 接口一览

| 方法 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| GET | `/` | 否 | 登录页（反代 raw，失败回退内置页）；已持有有效会话时 302 → `/admin/` |
| POST | `/api/login` | 否 | `{"password":"..."}`，成功下发 Cookie 并返回 `key` |
| POST | `/api/logout` | 是 | 清除 Cookie |
| GET | `/api/status` | 是 | 面板状态（缺订阅 token 时自动创建，幂等） |
| GET | `/api/subtoken` | 是 | `{ok, token, subUrl}`（明文） |
| POST | `/api/subtoken/reset` | 是 | 重新生成订阅 token |
| POST | `/api/reg` | 是 | 注册凭证（`stage`: `wg` / `masque` / `all`） |
| GET | `/api/keys` | 是 | 导出完整凭证（**唯一含私钥的接口**） |
| GET | `/sub?token=...` | token | 订阅配置；token 缺失/错误一律 404，不返回任何提示。按请求 UA 分流：UA 小写包含 `shadowrocket` 返回小火箭订阅（`wg://` / `masque://` 链接的 Base64 列表，`text/plain`），其余 UA 返回 mihomo YAML |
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
- `/` 与 `/index.html`（登录页）在已持有有效会话时直接 `302` 到 `/admin/`，不再重复要求输入密码；
  该跳转与登录页响应均为 `Cache-Control: no-store`，不会被浏览器 / CDN 缓存后误发给未登录用户。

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
| `auth:fail:<IP>` | 失败次数 | 登录失败计数，TTL 600s |
| `vpngate:pool:v2` | `{at, nodes}` | VPN Gate 落地节点池快照：有节点缓存 3 小时，失败 / 空结果负缓存 5 分钟（TTL 10800s / 300s） |

### 注册链路

1. 注册请求通过项目在 `_worker.js` 中配置的注册入口发出，全部 `fetch()` 直连
   （入口地址属内部实现细节，不在文档中列出）。
2. **每次**注册 API 调用（WireGuard 的 `POST /reg`（以及可能需要的 `PATCH /reg/{id}`）、MASQUE 的 `POST /reg` + `PATCH /reg/{id}`）
   前都会先用 `crypto.getRandomValues` 做 Fisher-Yates 打乱入口顺序，先试第一个，让请求尽量分散。
3. 入口内部按 4 个版本端点依次降级（`/v0a4471`、`/v0a2158`、`/v0a1922`、`/v0i1909051800`，`CF-Client-Version` 与路径严格对应）：
   遇 429 / `error code: 1015`、其它非 2xx 或响应不是 JSON 就换下一个版本端点；
   网络异常（该入口当前整体不可达）则直接换下一个入口；一个入口的全部版本都失败后才换下一个入口。
4. 所有入口都失败则抛 `RegError`（被限流过是 `RATE_LIMITED`，返回 429；否则是 `FAILED`，返回 502），
   对外只给出中性文案（被限流：`注册服务繁忙，请稍后重试（已尝试 N 次）`；其它：`注册服务暂时不可用，请稍后重试（已尝试 N 次）`），
   不包含入口地址、路径与上游响应正文；响应里带 `tried`（上游请求次数）与 `tries`（各阶段失败记录）。
5. 同一 isolate 内重复点击会去重（`PENDING.wg` / `PENDING.masque`）。

### 已知限制

1. **注册依赖上游注册服务的可用性**。上游偶发不可用或被 Cloudflare 限流（`error code: 1015`）；
   代码会在多个入口间随机切换并在入口内降级版本，但仍需要接受偶发失败并重试。
2. **私钥保存在 KV 里**。`GET /api/keys` 会明文返回私钥，仅限管理员自用导出；请确保 `ADMIN` 足够强，并只在可信网络下调用。
3. **管理页静态资源依赖 `ADMIN_RAW_BASE`**。仓库未公开或 raw 不可达时，只有内置的精简登录页可用，完整面板加载不出来
   （登录仍可用，接口可用 curl 调）。
4. **订阅 token 没有过期时间**，只随「重置链接」变化；泄露后请立即重置。
5. **VPN Gate 落地节点是公共中继，不保证可用**。中继由志愿者提供、列表几小时换一批，节点可能随时下线、
   限速、端口不可达或握手被拒（`AUTH_FAILED`）。拉不到列表时落地分组里只剩 `🚀 节点选择`，订阅照常可用；
   分组默认首项就是 `🚀 节点选择`（不套落地），所以不选落地节点时完全不受影响。
6. **落地端点只支持 TCP，且只支持 IPv4**。mihomo 的 openvpn 出站只有 TCP 拨号路径，UDP 中继不会入池；
   VPN Gate 只发 IPv4 地址，订阅里 `ipv6: false`。
7. **家宽 / 机房只是按 `HostName` 做的离线先验**：`HostName` 以 `public-vpn` 开头判为机房（排序靠后），
   其余按家宽（排序靠前）。没有做 IP 画像交叉验证，也不排除机房节点，只影响排序。
8. **落地节点依赖 VPN Gate 公共 API**（`www.vpngate.net`），它的可用性、限流与字段变更不受本项目控制；
   请求超时 6 秒，失败会做 5 分钟负缓存，避免每次拉订阅都卡在超时上。
9. **FlClash 0.9.6+（Concord 内核）暂不兼容落地节点**。VPN Gate 发的是 **X.509 v1** 客户端证书，
   Concord 的 TLS 路径会报 `UnsupportedCertVersion` 并把全部落地节点 set aside，
   表现就是落地分组里只剩 `🚀 节点选择`——这属于内核兼容性问题，**不是订阅本身有问题**
   （同一份配置用 mihomo v1.19.35 `-t` 校验通过，122 个节点全部被接受）。
   在 Concord 修复前请用 mihomo 内核客户端（Clash Verge Rev / Clash Party / FlClash ≤ 0.9.5）。
   另外内核最低版本要求为 **v1.19.25**（`type: openvpn` 自该版本引入，低版本会拒绝整份配置），
   建议 **≥ v1.19.29**。

### 脚本化调用

```bash
BASE=https://example.workers.dev

# 登录拿会话 key
KEY=$(curl -sS -X POST "$BASE/api/login" \
  -H 'content-type: application/json' \
  -d '{"password":"你的ADMIN密码"}' | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).key))')

# 看状态
curl -sS "$BASE/api/status"  -H "X-Auth-Key: $KEY"

# 分阶段注册（先 wg 再 masque，无需传任何代理/入口参数）
curl -sS -X POST "$BASE/api/reg" -H "X-Auth-Key: $KEY" -H 'content-type: application/json' \
  -d '{"stage":"wg"}'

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
- 注册 WARP 凭证时，请求会经由项目配置的上游注册服务转发。
  上游服务由第三方提供，其可用性与限流策略**不受我们控制**，也可能随时变更或不可用；
  请勿在不可信的网络路径上传输敏感信息，介意的话可以自行替换 `_worker.js` 里的 `REG_PROXIES`。
- WARP 凭证的**私钥保存在你的 KV 里**，`/api/keys` 可以明文导出。请：使用强 `ADMIN` 密码、
  开启 Cloudflare 账号的二次验证、不要把 KV 或面板地址分享给他人、只在可信网络下导出密钥。
- 订阅链接里的 `token` 等价于凭据，**请勿公开分享**；一旦泄漏请立刻在面板里「重置链接」。
- 注册接口存在 IP 级限流，功能可能偶发失败，不属于缺陷。
- 本项目与 Cloudflare、Cloudflare WARP、mihomo（Clash Meta）官方均无任何关联，也未获得其背书。
- 使用本项目即表示你已阅读并同意以上条款；**因使用本项目造成的任何直接或间接损失，作者不承担责任**。
