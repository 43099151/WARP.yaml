/* =============================================================================
 * WARP订阅管理面板 — WARP -> mihomo 订阅生成（Cloudflare Workers / Pages 单文件后端）
 *
 * 设计要点
 *   1. 单文件自包含（ESM），零外部依赖：Worker 与 Pages 高级模式共用同一入口。
 *   2. 鉴权不落库明文密码：会话标记 = md5(ADMIN + host + ua)，
 *      登录时用常数时间比较 md5(输入密码 + host + ua)，命中即下发 HttpOnly Cookie。
 *   3. 订阅 token 与管理员会话标记解耦：/sub?token=... 只要 token 对就出配置，
 *      因此 token 可以单独重置（旧链接立即失效）。
 *   4. 注册 WARP 凭证：先直连 fetch 走版本降级链，全被 1015 限流后改走
 *      cloudflare:sockets + 公共代理（SOCKS5 / HTTP CONNECT）+ 手写 TLS 1.3。
 *
 * 环境绑定
 *   ADMIN            必需，管理员密码明文（一切鉴权的根基）
 *   KV               必需，KV 命名空间
 *   ADMIN_RAW_BASE   可选，管理页静态资源源地址
 *   PROXY_ATTEMPTS   可选，注册时最多尝试几个代理，默认 6
 *   PROXY_TRY_MS     可选，单个代理超时毫秒，默认 7000
 *   PROXY_BUDGET_MS  可选，单个注册请求总预算毫秒，默认 22000
 *   CHECK_CONCURRENCY 可选，代理检测默认并发，默认 12
 *   CHECK_TIMEOUT_MS  可选，代理检测单项超时毫秒，默认 8000
 *
 * 路由
 *   GET  /                    登录页（反代 raw，失败回退内置页）
 *   POST /api/login           登录
 *   POST /api/logout          退出
 *   GET  /api/status          面板状态（自动创建订阅 token）
 *   GET  /api/subtoken        取当前订阅 token（明文）
 *   POST /api/subtoken/reset  重置订阅 token
 *   GET  /api/proxies         代理列表（注册前由面板在浏览器侧逐条探测）
 *   POST /api/check           单条代理探测（面板初始化时逐条调用，结果合并进 proxy:ok）
 *   POST /api/reg             注册 WARP 凭证
 *   GET  /api/keys            导出完整凭证（含私钥，仅管理员）
 *   GET  /sub?token=...       订阅配置
 *   GET  /admin               301 -> /admin/
 *   GET  /admin/*             反代管理页静态资源
 * ========================================================================== */

import { connect } from "cloudflare:sockets";

/* ------------------------------ 1. 常量 ------------------------------ */

const DEFAULT_RAW_BASE =
    "https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin";

// 注册端点降级链：版本号必须与 CF-Client-Version 对应，否则直接被拒。
const REG_ENDPOINTS = [
    { base: "https://api.cloudflareclient.com/v0a4471", ver: "a-6.35-4471", ua: "WARP for Android" },
    { base: "https://api.cloudflareclient.com/v0a2158", ver: "a-6.11-2223", ua: "okhttp/3.12.1" },
    { base: "https://api.cloudflareclient.com/v0a1922", ver: "a-6.10-1922", ua: "okhttp/3.12.1" },
    { base: "https://api.cloudflareclient.com/v0i1909051800", ver: "a-6.5-1909", ua: "okhttp/3.12.1" },
];

// 边缘（peer）侧的固定常量
const EDGE_SNI = "consumer-masque.cloudflareclient.com";
const EDGE_URI = "https://cloudflareaccess.com";
const WG_SERVER_PUBLIC_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
// 边缘 pinning 公钥（PKIX DER -> base64）。PATCH 响应会给出，这里只作兜底。
const EDGE_PUBLIC_KEY_FALLBACK =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEIaU7MToJm9NKp8YfGxR6r+/h4mcG7SxI8tsW8OR1A5tv/zCzVbCRRh2t87/kxnP6lAy0lkr7qYwu+ox+k3dr6w==";

const API_HOST = "api.cloudflareclient.com";
const CHECK_HTTP_HOST = "cp.cloudflare.com";
const CLIENT_VERSION = "a-6.35-4471";
const USER_AGENT = "WARP for Android";

// 公共代理源（形状：[{ip, port, protocol}]）
const PROXY_SRC = [
    "https://raw.githubusercontent.com/EDT-Pages/Proxy-List/refs/heads/main/data/socks5.json",
    "https://raw.githubusercontent.com/EDT-Pages/Proxy-List/refs/heads/main/data/http.json",
];

// KV 键名（全项目统一，勿改）
const KV_WG = "warp:wg:v1";
const KV_MASQUE = "warp:masque:v1";
const KV_SUB_TOKEN = "auth:subToken";
const KV_PROXY_OK = "proxy:ok";
const KV_AUTH_FAIL = "auth:fail:";

const COOKIE_NAME = "warp_auth";
const COOKIE_MAX_AGE = 2592000;          // 30 天
const LOGIN_FAIL_LIMIT = 10;             // 同一 IP 连续失败上限
const LOGIN_FAIL_TTL = 600;              // 失败计数窗口（秒）

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const TEXT_HEADERS = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };

const te = new TextEncoder();

/* ------------------------------ 2. MD5 ------------------------------ */
/* Workers 无内置 MD5，这里实现标准 RFC 1321。仅用于派发会话标记与订阅 token，
 * 不承载密码学强度需求（真正保护的是 HttpOnly Cookie 与 ADMIN 明文）。 */

const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/** 32 位字按小端序输出 8 位十六进制。 */
function hexLE(v) {
    let out = "";
    for (let i = 0; i < 4; i++) out += ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
    return out;
}

/**
 * 计算字符串（UTF-8 编码）的 MD5，返回 32 位小写十六进制。
 * @param {unknown} input 任意值，内部转字符串
 * @returns {string}
 */
function md5(input) {
    const bytes = te.encode(String(input === null || input === undefined ? "" : input));
    const len = bytes.length;
    // 填充后长度：len + 1 + pad + 8，向上取 64 的整数倍
    const total = ((len + 8) >> 6) * 64 + 64;
    const buf = new Uint8Array(total);
    buf.set(bytes, 0);
    buf[len] = 0x80;
    const view = new DataView(buf.buffer);
    const bits = len * 8;
    view.setUint32(total - 8, bits >>> 0, true);
    view.setUint32(total - 4, Math.floor(bits / 4294967296), true);

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const M = new Uint32Array(16);
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);
        let A = a0, B = b0, C = c0, D = d0;
        for (let i = 0; i < 64; i++) {
            let F, g;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
            else { F = C ^ (B | ~D); g = (7 * i) % 16; }
            F = (F + A + MD5_K[i] + M[g]) >>> 0;
            A = D; D = C; C = B;
            const s = MD5_S[i];
            B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
        }
        a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
}

/* ------------------------------ 3. 小工具 ------------------------------ */

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const cat = (...a) => {
    let n = 0;
    for (const x of a) n += x.length;
    const o = new Uint8Array(n);
    let i = 0;
    for (const x of a) { o.set(x, i); i += x.length; }
    return o;
};
const u8 = (v) => new Uint8Array([v]);
const u16 = (v) => new Uint8Array([(v >> 8) & 255, v & 255]);
const u24 = (v) => new Uint8Array([(v >> 16) & 255, (v >> 8) & 255, v & 255]);

function json(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function text(body, status = 200) {
    return new Response(body, { status, headers: TEXT_HEADERS });
}
/** 订阅类 404：不返回任何提示，避免暴露凭证状态。 */
function subNotFound() {
    return new Response("Not Found", { status: 404, headers: TEXT_HEADERS });
}

/** 解析正整数环境变量，非法则取默认值。 */
function num(value, dflt) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

function rawBase(env) {
    const v = env && typeof env.ADMIN_RAW_BASE === "string" ? env.ADMIN_RAW_BASE.trim() : "";
    return (v || DEFAULT_RAW_BASE).replace(/\/+$/, "");
}

/** 常数时间字符串比较：逐字符异或累加，不提前返回。 */
function safeEqual(a, b) {
    const x = String(a === null || a === undefined ? "" : a);
    const y = String(b === null || b === undefined ? "" : b);
    const n = Math.max(x.length, y.length);
    let diff = x.length ^ y.length;
    for (let i = 0; i < n; i++) {
        diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
    }
    return diff === 0;
}

function shuffle(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const t = out[i]; out[i] = out[j]; out[j] = t;
    }
    return out;
}

/** 限制并发的批量映射；结果顺序与输入一致。 */
async function mapLimit(items, limit, worker) {
    const out = new Array(items.length);
    if (!items.length) return out;
    let cursor = 0;
    const n = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
    const runners = [];
    for (let i = 0; i < n; i++) {
        runners.push((async () => {
            for (; ;) {
                const cur = cursor++;
                if (cur >= items.length) return;
                out[cur] = await worker(items[cur], cur);
            }
        })());
    }
    await Promise.all(runners);
    return out;
}

/** Promise 超时包装；超时前调用 onTimeout 做资源清理。 */
function withTimeout(promise, ms, onTimeout) {
    let timer = 0;
    const guard = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            try { if (onTimeout) onTimeout(); } catch { /* 清理失败忽略 */ }
            reject(new Error(`超时（${ms}ms）`));
        }, ms);
    });
    return Promise.race([promise, guard]).finally(() => {
        try { clearTimeout(timer); } catch { /* 忽略 */ }
    });
}

async function kvJson(env, key) {
    try {
        const raw = await env.KV.get(key);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        return obj && typeof obj === "object" ? obj : null;
    } catch {
        return null;
    }
}

async function kvPutJson(env, key, value, options) {
    try {
        await env.KV.put(key, JSON.stringify(value), options);
        return true;
    } catch {
        return false;
    }
}

function errText(e) {
    if (!e) return "未知错误";
    const msg = e && e.message ? e.message : String(e);
    return msg.length > 200 ? msg.slice(0, 200) + "..." : msg;
}

/* ------------------------------ 4. 鉴权 ------------------------------ */

/** 请求维度指纹宿主：hostname 不含端口与协议，ua 缺省为空串。 */
function requestHost(request) {
    try {
        return new URL(request.url).hostname;
    } catch {
        return "";
    }
}
function requestUa(request) {
    return request.headers.get("user-agent") || "";
}

/** 会话标记 AUTH_KEY = md5(ADMIN + host + ua)。 */
function authKey(env, host, ua) {
    return md5(String(env.ADMIN) + host + ua);
}

function readCookie(request, name) {
    const raw = request.headers.get("cookie") || "";
    if (!raw) return "";
    const parts = raw.split(";");
    for (const part of parts) {
        const item = part.trim();
        if (!item) continue;
        const eq = item.indexOf("=");
        if (eq < 0) continue;
        if (item.slice(0, eq).trim() === name) return item.slice(eq + 1).trim();
    }
    return "";
}

/**
 * 校验会话：Cookie -> X-Auth-Key -> Authorization: Bearer 依次尝试。
 * @returns {boolean}
 */
function requireAuth(request, env, host, ua) {
    if (!env || !env.ADMIN) return false;
    const expect = authKey(env, host === undefined ? requestHost(request) : host,
        ua === undefined ? requestUa(request) : ua);
    const candidates = [];
    const cookie = readCookie(request, COOKIE_NAME);
    if (cookie) candidates.push(cookie);
    const header = request.headers.get("x-auth-key");
    if (header) candidates.push(header.trim());
    const authz = request.headers.get("authorization") || "";
    const m = authz.match(/^Bearer\s+(.+)$/i);
    if (m) candidates.push(m[1].trim());
    for (const c of candidates) {
        if (safeEqual(c, expect)) return true;
    }
    return false;
}

function sessionCookie(value, maxAge) {
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

/* ------------------------------ 5. 订阅 token ------------------------------ */

function newSubToken(env, host, ua) {
    // 严格规则：md5(md5(ADMIN + host + ua) + String(Date.now()))
    return deriveSubToken(env, host, ua, Date.now());
}

/** 按规则在指定毫秒时间戳上计算 token（可复算，不使用随机数）。 */
function deriveSubToken(env, host, ua, ts) {
    return md5(md5(String(env.ADMIN) + host + ua) + String(ts));
}

/**
 * 生成"保证与上一条记录不同"的 token，并返回 { token, ts }。
 * 同一毫秒内连续重置会算出相同的 time-based 值，故时间戳取 max(now, 旧 ts + 1)，
 * 沿时间轴确定性递推（不引入随机数，保持 md5(派生键 + 时间戳) 的可复算性）；
 * 若仍有碰撞（理论上的 md5 碰撞），继续递推，最多再尝试 5 次。
 */
function uniqueSubToken(env, host, ua, previous) {
    const prevTs = previous && Number.isFinite(previous.ts) && previous.ts > 0 ? previous.ts : 0;
    const prevToken = previous && typeof previous.token === "string" ? previous.token : "";
    let ts = Math.max(Date.now(), prevTs + 1);
    let token = deriveSubToken(env, host, ua, ts);
    for (let i = 0; i < 5 && prevToken && token === prevToken; i++) {
        ts += 1;
        token = deriveSubToken(env, host, ua, ts);
    }
    return { token, ts };
}

/** 读取订阅 token 记录（含时间戳）；缺失或损坏时返回 { token: "", ts: 0 }。 */
async function readSubTokenRecord(env) {
    const raw = await env.KV.get(KV_SUB_TOKEN);
    if (!raw) return { token: "", ts: 0 };
    try {
        const obj = JSON.parse(raw);
        const token = obj && typeof obj.token === "string" ? obj.token : "";
        const ts = obj && Number.isFinite(obj.ts) ? obj.ts : 0;
        return { token, ts };
    } catch {
        return { token: "", ts: 0 };
    }
}

/** 读取订阅 token；缺失（或值损坏）时按规则生成并写入 KV（幂等）。 */
async function ensureSubToken(env, host, ua) {
    const previous = await readSubTokenRecord(env);
    if (previous.token) return previous.token;
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    return next.token;
}

async function readSubToken(env) {
    const raw = await env.KV.get(KV_SUB_TOKEN);
    if (!raw) return "";
    try {
        const obj = JSON.parse(raw);
        return obj && typeof obj.token === "string" ? obj.token : "";
    } catch {
        return "";
    }
}

function maskToken(token) {
    const t = String(token || "");
    if (t.length <= 12) return t;
    return `${t.slice(0, 8)}...${t.slice(-4)}`;
}
function maskId(id) {
    const t = String(id || "");
    if (!t) return "";
    return t.length <= 8 ? t : `${t.slice(0, 8)}...`;
}

/* ============================================================================
 * 6. 代理地址解析（支持 scheme://[user:pass@]host:port，IPv6 需方括号）
 * ========================================================================== */

const BASE64_AUTH_RE = /^(?:[A-Z0-9+/]{4})*(?:[A-Z0-9+/]{2}==|[A-Z0-9+/]{3}=)?$/i;

function safeDecode(value) {
    try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * 解析代理链接。
 * @param {string} input 形如 socks5://user:pass@1.2.3.4:1080 或 http://[2001:db8::1]:8080
 * @returns {{type: string, host: string, port: number, username: (string|null), password: (string|null)}}
 */
function parseProxyAddress(input) {
    const raw = String(input === null || input === undefined ? "" : input).trim();
    if (!raw) throw new Error("代理地址为空");
    let body = raw.split("#")[0].trim();

    let type = "http";
    const m = body.match(/^(socks5h|socks5|socks4|https|http):\/\//i);
    if (m) {
        type = /^socks/i.test(m[1]) ? "socks5" : "http";
        body = body.slice(m[0].length);
    }
    body = body.replace(/\/+$/, "");
    if (!body) throw new Error("代理地址缺少主机部分");

    const defaultPort = type === "socks5" ? 1080 : 8080;

    const at = body.lastIndexOf("@");
    let authPart = "";
    let hostPart = body;
    if (at !== -1) {
        authPart = body.slice(0, at);
        hostPart = body.slice(at + 1);
    }

    let username = null;
    let password = null;
    if (authPart) {
        let a = authPart.replace(/%3D/gi, "=");
        if (!a.includes(":") && BASE64_AUTH_RE.test(a)) {
            try { a = atob(a); } catch { /* 保留原值 */ }
        }
        const ci = a.indexOf(":");
        if (ci === -1) throw new Error("代理认证需为 username:password 形式");
        username = safeDecode(a.slice(0, ci));
        password = safeDecode(a.slice(ci + 1));
    }

    let host = hostPart.trim();
    let port = defaultPort;
    if (host.startsWith("[")) {
        const close = host.indexOf("]");
        if (close === -1) throw new Error("IPv6 地址缺少右方括号");
        const inner = host.slice(1, close);
        const tail = host.slice(close + 1);
        host = inner;
        if (tail.startsWith(":")) {
            const digits = tail.slice(1).replace(/[^\d]/g, "");
            port = digits === "" ? defaultPort : Number(digits);
        }
    } else {
        const colonCount = (host.match(/:/g) || []).length;
        if (colonCount === 1) {
            const sep = host.lastIndexOf(":");
            const digits = host.slice(sep + 1).replace(/[^\d]/g, "");
            host = host.slice(0, sep);
            port = digits === "" ? defaultPort : Number(digits);
        } else if (colonCount > 1) {
            throw new Error("IPv6 地址必须用方括号包裹，例如 [2001:db8::1]:1080");
        }
    }

    host = safeDecode(host.trim());
    if (!host) throw new Error("缺少代理主机名");
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("端口必须是 1-65535 之间的整数");
    }
    return { type, host, port, username, password };
}

/** 归一化为展示链接。 */
function formatProxyLink(p) {
    const auth = p.username !== null && p.username !== undefined
        ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password === null || p.password === undefined ? "" : p.password)}@`
        : "";
    const host = p.host.includes(":") ? `[${p.host}]` : p.host;
    return `${p.type}://${auth}${host}:${p.port}`;
}

/** 把前端上送的代理链接数组解析成候选池；非法项静默跳过。 */
function parseCandidates(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of arr) {
        try {
            const p = parseProxyAddress(raw);
            const key = `${p.type}/${p.host}:${p.port}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ kind: p.type, host: p.host, port: p.port, username: p.username, password: p.password });
        } catch { /* 跳过非法项 */ }
    }
    return out;
}

/* ============================================================================
 * 7. 传输层：cloudflare:sockets 包装 + 代理隧道 + 手写 TLS 1.3
 * ==========================================================================
 * 为什么必须自己实现 TLS：
 *   api.cloudflareclient.com 只接受 SNI = api.cloudflareclient.com。实测：
 *     SNI 正确 -> 400/200；不发 SNI -> handshake_failure；SNI=代理 IP -> handshake_failure。
 *   而 connect() 的 hostname 同时决定 DNS 与 SNI，只能填代理地址；
 *   socket.startTls() 没有 SNI 可调，必然失败。所以这里自建最小 TLS 1.3 客户端。
 *   只支持 TLS_AES_128_GCM_SHA256，跳过证书校验（仅用于注册，不承载业务数据）。
 * ========================================================================== */

const CRLF2 = new Uint8Array([13, 10, 13, 10]);

function indexOfBytes(hay, needle) {
    outer:
    for (let i = 0; i + needle.length <= hay.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (hay[i + j] !== needle[j]) continue outer;
        }
        return i;
    }
    return -1;
}

const latin1 = (b) => String.fromCharCode.apply(null, b.slice(0, 200));

/** 把 connect() 返回的 Socket 包成 read/write 传输层。 */
function sockTransport(sock) {
    const reader = sock.readable.getReader();
    const writer = sock.writable.getWriter();
    let buf = new Uint8Array(0);
    let dead = false;
    const pull = async () => {
        if (dead) throw new Error("socket 已关闭");
        const r = await reader.read();
        if (r.done) { dead = true; throw new Error("socket 已关闭"); }
        buf = cat(buf, r.value);
    };
    return {
        take(n) {
            const o = buf.slice(0, n);
            buf = buf.slice(n);
            return o;
        },
        async read(n) {
            while (buf.length < n) await pull();
            return this.take(n);
        },
        async readUntil(sep, max = 8192) {
            for (; ;) {
                const i = indexOfBytes(buf, sep);
                if (i >= 0) return this.take(i + sep.length);
                if (buf.length > max) throw new Error("响应头过长");
                await pull();
            }
        },
        write(b) { return writer.write(b); },
        // 断开时用 abort/cancel：close() 在流已出错时会抛 ERR_INVALID_STATE
        close() {
            try { reader.cancel().catch(() => { }); } catch { /* 忽略 */ }
            try { writer.abort().catch(() => { }); } catch { /* 忽略 */ }
            try { sock.close(); } catch { /* 忽略 */ }
        },
    };
}

async function httpTunnel(t, host, port, username, password) {
    let head = `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n`;
    if (username !== null && username !== undefined) {
        const raw = `${username}:${password === null || password === undefined ? "" : password}`;
        head += `Proxy-Authorization: Basic ${btoa(raw)}\r\n`;
    }
    await t.write(te.encode(head + "\r\n"));
    const res = await t.readUntil(CRLF2);
    const line = latin1(res).split("\r\n")[0];
    if (!/^HTTP\/1\.[01]\s+2\d\d/.test(line)) {
        throw new Error("代理拒绝 CONNECT：" + line.slice(0, 60));
    }
}

async function socks5Tunnel(t, host, port, username, password) {
    const wantsAuth = username !== null && username !== undefined;
    await t.write(wantsAuth ? new Uint8Array([5, 2, 0, 2]) : new Uint8Array([5, 1, 0]));
    const greet = await t.read(2);
    if (greet[0] !== 5) throw new Error("SOCKS5 协商响应非法");
    if (greet[1] === 2) {
        if (!wantsAuth) throw new Error("SOCKS5 要求用户名密码认证");
        const u = te.encode(String(username));
        const p = te.encode(String(password === null || password === undefined ? "" : password));
        if (u.length > 255 || p.length > 255) throw new Error("SOCKS5 用户名或密码过长");
        const msg = new Uint8Array(3 + u.length + p.length);
        msg[0] = 1;
        msg[1] = u.length;
        msg.set(u, 2);
        msg[2 + u.length] = p.length;
        msg.set(p, 3 + u.length);
        await t.write(msg);
        const r = await t.read(2);
        if (r[1] !== 0) throw new Error("SOCKS5 用户名密码认证被拒绝");
    } else if (greet[1] !== 0) {
        throw new Error("SOCKS5 不支持的认证方式 " + greet[1]);
    }

    const h = te.encode(host);
    await t.write(cat(u8(5), u8(1), u8(0), u8(3), u8(h.length), h, u16(port)));
    const head = await t.read(4);
    if (head[1] !== 0) throw new Error("SOCKS5 连接失败 rep=" + head[1]);
    const atyp = head[3];
    if (atyp === 1) await t.read(6);
    else if (atyp === 4) await t.read(18);
    else {
        const l = await t.read(1);
        await t.read(l[0] + 2);
    }
}

/** 在已建立的 TCP 连接上打隧道到 host:port。 */
async function openTunnel(t, proxy, host, port) {
    if (proxy.kind === "socks5" || proxy.type === "socks5") {
        await socks5Tunnel(t, host, port, proxy.username, proxy.password);
    } else {
        await httpTunnel(t, host, port, proxy.username, proxy.password);
    }
}

/* --------------------- 7.1 TLS 1.3（最小实现） --------------------- */

async function hmacH(k, d) {
    const K = await crypto.subtle.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", K, d));
}
const sha256H = async (d) => new Uint8Array(await crypto.subtle.digest("SHA-256", d));
const hkdfExtract = (salt, ikm) => hmacH(salt.length ? salt : new Uint8Array(32), ikm);
async function hkdfExpand(prk, info, len) {
    let t = new Uint8Array(0);
    let o = new Uint8Array(0);
    let i = 1;
    while (o.length < len) {
        t = await hmacH(prk, cat(t, info, u8(i)));
        o = cat(o, t);
        i++;
    }
    return o.slice(0, len);
}
async function tlsExpandLabel(sec, lbl, ctx, len) {
    const L = te.encode("tls13 " + lbl);
    return hkdfExpand(sec, cat(u16(len), u8(L.length), L, u8(ctx.length), ctx), len);
}
const tlsDerive = (sec, lbl, th) => tlsExpandLabel(sec, lbl, th, 32);
const tlsRecord = (type, p) => cat(u8(type), u8(3), u8(3), u16(p.length), p);
const seqInc = (s) => {
    const n = s.slice();
    for (let i = n.length - 1; i >= 0; i--) {
        n[i]++;
        if (n[i] !== 0) break;
    }
    return n;
};
const nonceXor = (iv, s) => {
    const n = iv.slice();
    for (let i = 0; i < 8; i++) n[iv.length - 8 + i] ^= s[i];
    return n;
};
async function gcmEnc(k, iv, s, aad, pt) {
    const K = await crypto.subtle.importKey("raw", k, "AES-GCM", false, ["encrypt"]);
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceXor(iv, s), additionalData: aad }, K, pt));
}
async function gcmDec(k, iv, s, aad, ct) {
    const K = await crypto.subtle.importKey("raw", k, "AES-GCM", false, ["decrypt"]);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonceXor(iv, s), additionalData: aad }, K, ct));
}

async function tlsReadRecord(t) {
    const h = await t.read(5);
    const len = (h[3] << 8) | h[4];
    return { type: h[0], payload: len ? await t.read(len) : new Uint8Array(0) };
}

/**
 * 在已打通的明文隧道上完成 TLS 1.3 握手，返回可读写明文的会话。
 * @param {object} t sockTransport 传输层
 * @param {string} serverName SNI
 * @param {{priv: Uint8Array, pub: Uint8Array}} kp 复用的临时 X25519 密钥（省一半开销）
 */
async function tls13Handshake(t, serverName, kp) {
    const cPriv = kp.priv;
    const cPub = kp.pub;
    const random = crypto.getRandomValues(new Uint8Array(32));
    const sid = crypto.getRandomValues(new Uint8Array(32));
    const sn = te.encode(serverName);
    const SIG = [0x0403, 0x0503, 0x0603, 0x0804, 0x0805, 0x0806, 0x0401, 0x0501, 0x0601];
    const sig = cat(u16(SIG.length * 2), ...SIG.map((x) => u16(x)));
    const ext = cat(
        u16(0), u16(sn.length + 5), u16(sn.length + 3), u8(0), u16(sn.length), sn,   // server_name
        u16(11), u16(2), u8(1), u8(0),                                               // ec_point_formats
        u16(10), u16(4), u16(2), u16(29),                                            // supported_groups: x25519
        u16(13), u16(sig.length), sig,                                               // signature_algorithms
        u16(50), u16(sig.length), sig,                                               // signature_algorithms_cert
        u16(43), u16(3), u8(2), u16(0x0304),                                         // supported_versions
        u16(35), u16(0),                                                             // session_ticket
        u16(51), u16(38), u16(36), u16(29), u16(32), cPub                            // key_share: x25519
    );
    const SUITES = [0x1301, 0x1302, 0x1303, 0xc02b, 0xc02f, 0xcca9, 0xcca8];
    const body = cat(u16(0x0303), random, u8(32), sid, u16(SUITES.length * 2),
        ...SUITES.map((x) => u16(x)), u8(1), u8(0), u16(ext.length), ext);
    const ch = cat(u8(1), u24(body.length), body);
    await t.write(tlsRecord(22, ch));

    let tr = ch;
    let sc = new Uint8Array(8);
    let ss = new Uint8Array(8);

    let sh = null;
    for (; ;) {
        const r = await tlsReadRecord(t);
        if (r.type === 22) { sh = r.payload; break; }
        if (r.type === 20) continue;
        if (r.type === 21) throw new Error("TLS alert " + r.payload[1]);
        throw new Error("意外记录类型 " + r.type);
    }
    tr = cat(tr, sh);

    let i = 6 + 32;
    const sidLen = sh[i];
    i += 1 + sidLen;
    const cipher = (sh[i] << 8) | sh[i + 1];
    i += 3;
    const et = (sh[i] << 8) | sh[i + 1];
    i += 2;
    const end = i + et;
    let ks = null;
    while (i + 4 <= end) {
        const ty = (sh[i] << 8) | sh[i + 1];
        const l = (sh[i + 2] << 8) | sh[i + 3];
        const d = sh.slice(i + 4, i + 4 + l);
        if (ty === 51) ks = d.slice(4);
        i += 4 + l;
    }
    if (cipher !== 0x1301) throw new Error("对端选的不是 AES_128_GCM_SHA256：" + cipher.toString(16));
    if (!ks) throw new Error("服务端未给 x25519 key_share");

    const shared = x25519(cPriv, b2n(ks));
    const th0 = await sha256H(tr);
    const hi = await hkdfExtract(new Uint8Array(0), new Uint8Array(32));
    const dv = await tlsDerive(hi, "derived", await sha256H(new Uint8Array(0)));
    const hs = await hkdfExtract(dv, shared);
    const cHs = await tlsDerive(hs, "c hs traffic", th0);
    const sHs = await tlsDerive(hs, "s hs traffic", th0);
    const E = new Uint8Array(0);
    const cK = await tlsExpandLabel(cHs, "key", E, 16);
    const cI = await tlsExpandLabel(cHs, "iv", E, 12);
    const sK = await tlsExpandLabel(sHs, "key", E, 16);
    const sI = await tlsExpandLabel(sHs, "iv", E, 12);
    const cF = await tlsExpandLabel(cHs, "finished", E, 32);

    let buf = new Uint8Array(0);
    let fin = false;
    while (!fin) {
        const r = await tlsReadRecord(t);
        if (r.type === 20) continue;
        if (r.type === 21) throw new Error("TLS alert " + r.payload[1]);
        if (r.type !== 23) throw new Error("握手期意外记录 " + r.type);
        const aad = cat(u8(23), u8(3), u8(3), u16(r.payload.length));
        let pt = await gcmDec(sK, sI, ss, aad, r.payload);
        ss = seqInc(ss);
        const inner = pt[pt.length - 1];
        pt = pt.slice(0, pt.length - 1);
        if (inner !== 22) throw new Error("内层类型 " + inner);
        buf = cat(buf, pt);
        let j = 0;
        while (j + 4 <= buf.length) {
            const l = (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3];
            if (j + 4 + l > buf.length) break;
            const m = buf.slice(j, j + 4 + l);
            tr = cat(tr, m);
            if (m[0] === 20) fin = true;
            j += 4 + l;
        }
        buf = buf.slice(j);
    }

    const thAll = await sha256H(tr);
    const vf = await hmacH(cF, thAll);
    const finMsg = cat(u8(20), u24(32), vf);
    await t.write(tlsRecord(20, u8(1)));                        // 兼容性 CCS
    const fp = cat(finMsg, u8(22));
    const fc = await gcmEnc(cK, cI, sc, cat(u8(23), u8(3), u8(3), u16(fp.length + 16)), fp);
    sc = seqInc(sc);
    await t.write(tlsRecord(23, fc));

    const thAp = await sha256H(tr);                             // ClientHello..server Finished
    const dv2 = await tlsDerive(hs, "derived", await sha256H(new Uint8Array(0)));
    const ms = await hkdfExtract(dv2, new Uint8Array(32));
    const cAp = await tlsDerive(ms, "c ap traffic", thAp);
    const sAp = await tlsDerive(ms, "s ap traffic", thAp);
    const cAK = await tlsExpandLabel(cAp, "key", E, 16);
    const cAI = await tlsExpandLabel(cAp, "iv", E, 12);
    const sAK = await tlsExpandLabel(sAp, "key", E, 16);
    const sAI = await tlsExpandLabel(sAp, "iv", E, 12);
    sc = new Uint8Array(8);                                     // 换密钥 -> 序列号归零
    ss = new Uint8Array(8);

    return {
        async write(pt) {
            const inner = cat(pt, u8(23));
            const aad = cat(u8(23), u8(3), u8(3), u16(inner.length + 16));
            const ct = await gcmEnc(cAK, cAI, sc, aad, inner);
            sc = seqInc(sc);
            return t.write(tlsRecord(23, ct));
        },
        async read() {
            for (; ;) {
                const r = await tlsReadRecord(t);
                if (r.type === 21) return { type: 21, data: r.payload };
                if (r.type !== 23) continue;
                const pt = await gcmDec(sAK, sAI, ss, cat(u8(23), u8(3), u8(3), u16(r.payload.length)), r.payload);
                ss = seqInc(ss);
                return { type: 23, data: pt.slice(0, pt.length - 1) };
            }
        },
    };
}

/* --------------------- 7.2 HTTP/1.1 响应解析 --------------------- */

function dechunk(p) {
    let o = "";
    let i = 0;
    for (; ;) {
        const e = p.indexOf("\r\n", i);
        if (e < 0) break;
        const n = parseInt(p.slice(i, e).trim(), 16);
        if (!n || Number.isNaN(n)) break;
        o += p.slice(e + 2, e + 2 + n);
        i = e + 2 + n + 2;
    }
    return o;
}

function parseHttpResp(raw) {
    const k = raw.indexOf("\r\n\r\n");
    if (k < 0) return { status: 0, body: raw };
    const head = raw.slice(0, k);
    let body = raw.slice(k + 4);
    if (head.toLowerCase().includes("chunked")) body = dechunk(body);
    const m = head.match(/^HTTP\/1\.[01] (\d+)/);
    return { status: m ? Number(m[1]) : 0, body };
}

async function tlsHttpRequest(sess, path, method, headers, bodyStr) {
    let req = `${method} ${path} HTTP/1.1\r\nHost: ${API_HOST}\r\nconnection: close\r\n`;
    for (const k of Object.keys(headers)) req += `${k}: ${headers[k]}\r\n`;
    if (bodyStr !== null && bodyStr !== undefined) {
        req += `content-length: ${te.encode(bodyStr).length}\r\n`;
    }
    req += "\r\n";
    const parts = [te.encode(req)];
    if (bodyStr !== null && bodyStr !== undefined) parts.push(te.encode(bodyStr));
    await sess.write(cat(...parts));

    const chunks = [];
    let total = 0;
    for (; ;) {
        try {
            const r = await sess.read();
            if (r.type !== 23) break;
            chunks.push(r.data);
            total += r.data.length;
            if (total > (1 << 20)) break;
        } catch { break; }
    }
    return parseHttpResp(new TextDecoder().decode(cat(...chunks)));
}

/* ------------------- 7.3 X25519 / P-256 密钥对 ------------------- */

const P25519 = (2n ** 255n) - 19n;
const A24 = 121665n;
const md = (a, m = P25519) => { const r = a % m; return r < 0n ? r + m : r; };
const pw = (b, e, m = P25519) => {
    let r = 1n;
    let base = md(b, m);
    let exp = e;
    while (exp > 0n) {
        if (exp & 1n) r = md(r * base, m);
        base = md(base * base, m);
        exp >>= 1n;
    }
    return r;
};
const b2n = (b) => {
    let r = 0n;
    for (let i = b.length - 1; i >= 0; i--) r = (r << 8n) | BigInt(b[i]);
    return r;
};
const n2b = (n, len) => {
    const o = new Uint8Array(len);
    let v = n;
    for (let i = 0; i < len; i++) { o[i] = Number(v & 0xffn); v >>= 8n; }
    return o;
};

function x25519(scalar, base = 9n) {
    const k = Uint8Array.from(scalar);
    k[0] &= 248;
    k[31] &= 127;
    k[31] |= 64;                       // WireGuard/X25519 标准 clamp
    const K = b2n(k);
    let x2 = 1n, z2 = 0n, x3 = base, z3 = 1n, swap = 0n;
    for (let t = 254; t >= 0; t--) {
        const kt = (K >> BigInt(t)) & 1n;
        swap ^= kt;
        if (swap) {
            const tx = x2; x2 = x3; x3 = tx;
            const tz = z2; z2 = z3; z3 = tz;
        }
        swap = kt;
        const A = md(x2 + z2);
        const AA = md(A * A);
        const Bv = md(x2 - z2);
        const BB = md(Bv * Bv);
        const E = md(AA - BB);
        const Cv = md(x3 + z3);
        const D = md(x3 - z3);
        const DA = md(D * A);
        const CB = md(Cv * Bv);
        x3 = md((DA + CB) * (DA + CB));
        z3 = md(base * md((DA - CB) * (DA - CB)));
        x2 = md(AA * BB);
        z2 = md(E * md(AA + A24 * E));
    }
    if (swap) {
        const tx = x2; x2 = x3; x3 = tx;
        const tz = z2; z2 = z3; z3 = tz;
    }
    return n2b(md(x2 * pw(z2, P25519 - 2n)), 32);
}

function newWgKeyPair() {
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    return { privateKey: b64(seed), publicKey: b64(x25519(seed)) };
}

// SEC1 ECPrivateKey = 30 77 | 02 01 01 | 04 20 <seed32> | a0 0a <OID> | a1 44 03 42 00 <point65>
function buildSec1(seed32, point65) {
    return new Uint8Array([
        0x30, 0x77, 0x02, 0x01, 0x01, 0x04, 0x20, ...seed32,
        0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
        0xa1, 0x44, 0x03, 0x42, 0x00, ...point65,
    ]);
}

async function newMasqueKeyPair() {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey)); // 91B PKIX
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);                  // d = 32B base64url
    const seed = b64url(jwk.d);
    const point65 = spki.slice(spki.length - 65);                                     // 04 || X || Y
    return { sec1B64: b64(buildSec1(seed, point65)), spkiB64: b64(spki) };
}

function assertWgPrivateKey(k) {
    let n = -1;
    try { n = ub64(k).length; } catch { /* 非法 base64 */ }
    if (n !== 32) {
        throw new Error(`WG private-key 必须是 32 字节 base64，当前 ${n < 0 ? "不是合法 base64" : n + " 字节"}`
            + (n === 121 ? "（这是 MASQUE 的 P-256 SEC1 私钥，二者不通用）" : ""));
    }
}

function pemToB64Der(pem) {
    if (!pem) return "";
    if (!pem.includes("-----")) return pem.replace(/\s+/g, "");
    return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

/* ============================================================================
 * 8. 代理池（源拉取 + 已知可用优先）
 * ========================================================================== */

function proxyEntryKey(e) {
    const kind = e && (e.kind || e.type) ? (e.kind || e.type) : "http";
    return `${kind}/${e.host}:${e.port}`;
}

/**
 * 把公共源返回的原始条目（[{ip, port, protocol}]）归一化成代理链接数组。
 * 缺 ip 或端口越界的条目直接丢弃；IPv6 用方括号包裹。
 * @param {unknown} arr 公共源 JSON
 * @returns {string[]} 形如 socks5://1.2.3.4:1080 / http://[2001:db8::1]:8080
 */
function linksFromSourceEntries(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const p of arr) {
        if (!p || !p.ip) continue;
        const port = Number(p.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        const host = String(p.ip).trim();
        if (!host) continue;
        const kind = p.protocol === "socks5" ? "socks5" : "http";
        const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
        out.push(`${kind}://${shown}:${port}`);
    }
    return out;
}

/** 按 type://host:port 去重，保持首次出现的顺序。 */
function uniqueLinks(links) {
    const seen = new Set();
    const out = [];
    for (const link of links) {
        const key = String(link);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

/**
 * 拉取单个公共代理源。
 * @param {string} url 源地址
 * @returns {Promise<{url: string, links: string[]}>} 失败时抛错，由调用方决定是否降级
 */
async function fetchOneProxySource(url) {
    const r = await fetch(url, { headers: { "user-agent": "curl/8" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const arr = await r.json();
    if (!Array.isArray(arr)) throw new Error("响应不是数组");
    return { url, links: linksFromSourceEntries(arr) };
}

/**
 * 并行拉取全部公共源（Promise.allSettled，共 PROXY_SRC.length 条子请求）。
 * 只保留成功的源；两个都失败时 sources 为空数组。
 * @returns {Promise<{sources: string[], links: string[]}>}
 */
async function loadProxySources() {
    const settled = await Promise.allSettled(PROXY_SRC.map((u) => fetchOneProxySource(u)));
    const sources = [];
    const links = [];
    for (const item of settled) {
        if (!item || item.status !== "fulfilled" || !item.value) continue;
        sources.push(item.value.url);
        for (const link of item.value.links) links.push(link);
    }
    return { sources, links };
}

/** 拉取两个公共源并随机打散，返回 [{kind, host, port}]。 */
async function proxyPool(env) {
    const list = [];
    const seen = new Set();
    for (const u of PROXY_SRC) {
        try {
            const r = await fetch(u, { headers: { "user-agent": "curl/8" } });
            if (!r.ok) continue;
            const arr = await r.json();
            if (!Array.isArray(arr)) continue;
            for (const p of arr) {
                if (!p || !p.ip) continue;
                const port = Number(p.port);
                if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
                const kind = p.protocol === "socks5" ? "socks5" : "http";
                const key = `${kind}/${p.ip}:${port}`;
                if (seen.has(key)) continue;
                seen.add(key);
                list.push({ kind, host: String(p.ip), port });
            }
        } catch { /* 单个源失败不影响另一个 */ }
    }
    return shuffle(list);
}

/** 把 KV proxy:ok 的已知可用项排到最前，其余按 http / socks5 分桶打散。 */
async function orderCandidates(env, pool) {
    const known = await kvJson(env, KV_PROXY_OK);
    const msMap = new Map();
    for (const e of (known && Array.isArray(known.list) ? known.list : [])) {
        if (!e || !e.host || !e.port) continue;
        msMap.set(proxyEntryKey(e), Number(e.ms) || 0);
    }
    const hit = [];
    const restHttp = [];
    const restSocks = [];
    for (const p of pool) {
        const key = `${p.kind}/${p.host}:${p.port}`;
        if (msMap.has(key)) hit.push(p);
        else if (p.kind === "http") restHttp.push(p);
        else restSocks.push(p);
    }
    hit.sort((a, b) => msMap.get(`${a.kind}/${a.host}:${a.port}`) - msMap.get(`${b.kind}/${b.host}:${b.port}`));
    return [...hit, ...shuffle(restHttp), ...shuffle(restSocks)];
}

async function rememberGoodProxy(env, entry) {
    const known = await kvJson(env, KV_PROXY_OK);
    const prev = known && Array.isArray(known.list) ? known.list : [];
    const key = proxyEntryKey(entry);
    const next = [entry, ...prev.filter((e) => proxyEntryKey(e) !== key)].slice(0, 40);
    await kvPutJson(env, KV_PROXY_OK, { ts: Date.now(), list: next });
}

/* ============================================================================
 * 9. 代理列表 / 代理检测（GET /api/proxies、POST /api/check）
 * ==========================================================================
 * 为什么探测放在浏览器侧：
 *   Worker 单次调用最多 50 条子请求，一次注册本身就要占用若干条（直连降级链 +
 *   隧道）。若在 Worker 内一次扫几十个代理再注册，配额会被探测吃光，注册必然失败。
 *   因此 /api/proxies 只负责取列表（2 条子请求），面板在浏览器里逐条调 /api/check
 *   （每次 1 条子请求），凑够几条可用代理后整批交给 /api/reg。
 * ========================================================================== */

/** 拉取两个公共源并转成链接字符串数组（去重；供 /api/check 的 src 模式复用）。 */
async function fetchSourceLinks() {
    const { links } = await loadProxySources();
    return uniqueLinks(links);
}

/**
 * GET /api/proxies：取公共源代理列表（注册前由面板在浏览器侧逐条探测）。
 * 参数：limit（默认 400，钳制 1..2000）、shuffle（默认 1，值 0 则不打散）。
 */
async function handleProxies(env, url) {
    const limit = Math.min(Math.max(1, num(url.searchParams.get("limit"), 400)), 2000);
    const shuffleParam = url.searchParams.get("shuffle");
    const wantShuffle = !(shuffleParam !== null && String(shuffleParam).trim() === "0");

    const { sources, links } = await loadProxySources();
    if (!sources.length) return json({ ok: false, error: "代理源不可用" }, 502);

    const unique = uniqueLinks(links);
    const ordered = wantShuffle ? shuffle(unique) : unique;
    const list = ordered.slice(0, limit);
    return json({
        ok: true,
        total: unique.length,
        returned: list.length,
        sources,
        list,
    });
}

/**
 * 检测单个代理。
 * @param {string} link 代理链接
 * @param {"connect"|"http"|"both"} mode 检测模式
 * @param {number} timeoutMs 单项超时
 */
async function checkOne(link, mode, timeoutMs) {
    const started = Date.now();
    const base = { link: String(link), type: "", host: "", port: 0, ok: false, ms: 0 };

    let proxy = null;
    try {
        proxy = parseProxyAddress(link);
        base.type = proxy.type;
        base.host = proxy.host;
        base.port = proxy.port;
        base.link = formatProxyLink(proxy);
    } catch (e) {
        base.error = errText(e);
        base.ms = Date.now() - started;
        return base;
    }

    /** 一次独立的 TCP 连接 + 隧道；kind=connect 只握手，kind=http 走明文端到端。 */
    const runStage = async (kind) => {
        let sock = null;
        let tr = null;
        try {
            const task = (async () => {
                sock = connect({ hostname: proxy.host, port: proxy.port });
                tr = sockTransport(sock);
                if (kind === "connect") {
                    await openTunnel(tr, proxy, API_HOST, 443);
                    return;
                }
                await openTunnel(tr, proxy, CHECK_HTTP_HOST, 80);
                await tr.write(te.encode(
                    `GET /generate_204 HTTP/1.1\r\nHost: ${CHECK_HTTP_HOST}\r\nConnection: close\r\n\r\n`));
                const head = await tr.readUntil(CRLF2, 4096);
                const line = latin1(head).split("\r\n")[0];
                const m = line.match(/^HTTP\/1\.[01]\s+(\d{3})/);
                if (!m) throw new Error("代理回包不是 HTTP 响应");
                const code = Number(m[1]);
                if (code === 200 || code === 204 || code === 301 || code === 302) return;
                throw new Error(`HTTP 状态码 ${code}`);
            })();
            await withTimeout(task, timeoutMs, () => { try { if (tr) tr.close(); } catch { /* 忽略 */ } });
        } finally {
            try { if (tr) tr.close(); } catch { /* 忽略 */ }
            try { if (sock) sock.close(); } catch { /* 忽略 */ }
        }
    };

    const wantConnect = mode !== "http";
    const wantHttp = mode !== "connect";
    const errs = [];
    let ok = true;

    if (wantConnect) {
        try { await runStage("connect"); } catch (e) { ok = false; errs.push(`connect: ${errText(e)}`); }
    }
    if (ok && wantHttp) {
        try { await runStage("http"); } catch (e) { ok = false; errs.push(`http: ${errText(e)}`); }
    }

    base.ms = Date.now() - started;
    base.ok = ok;
    if (!ok) base.error = errs.join("；") || "检测失败";
    return base;
}

async function handleCheck(env, request) {
    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    if (!payload || typeof payload !== "object") payload = {};

    const mode = payload.mode === "http" || payload.mode === "both" ? payload.mode : "connect";
    const limit = Math.min(Math.max(1, num(payload.limit, 60)), 500);
    const concurrency = Math.min(Math.max(1, num(payload.concurrency, num(env.CHECK_CONCURRENCY, 12))), 64);
    const timeoutMs = Math.min(Math.max(500, num(payload.timeout, num(env.CHECK_TIMEOUT_MS, 8000))), 60000);

    let items = [];
    if (Array.isArray(payload.proxies) && payload.proxies.length) {
        items = payload.proxies.map((x) => String(x)).filter((x) => x.trim());
    } else if (payload.src) {
        const links = await fetchSourceLinks();
        items = shuffle(links).slice(0, limit);
    }

    // 去重（同一条只测一次）
    const seen = new Set();
    const unique = [];
    for (const it of items) {
        if (seen.has(it)) continue;
        seen.add(it);
        unique.push(it);
    }

    const results = await mapLimit(unique, concurrency, async (link) => {
        try {
            return await checkOne(link, mode, timeoutMs);
        } catch (e) {
            // 单项绝不冒泡成整体 500
            return { link: String(link), type: "", host: "", port: 0, ok: false, ms: 0, error: errText(e) };
        }
    });

    results.sort((a, b) => {
        const ao = a.ok ? 0 : 1;
        const bo = b.ok ? 0 : 1;
        if (ao !== bo) return ao - bo;
        if (ao === 0) return a.ms - b.ms;
        return 0;
    });

    const passed = results.filter((r) => r.ok);
    if (passed.length) {
        // 合并写：面板逐条探测时每次只通过 1 条，直接覆盖会把历史可用代理全部抹掉，
        // 因此按 host:port 合并（本次结果覆盖旧 ms），再按 ms 升序保留前 40 条。
        const known = await kvJson(env, KV_PROXY_OK);
        const prev = known && Array.isArray(known.list) ? known.list : [];
        const merged = new Map();
        for (const e of prev) {
            if (!e || !e.host || !e.port) continue;
            merged.set(`${e.host}:${e.port}`, {
                type: e.type === "socks5" ? "socks5" : "http",
                host: e.host,
                port: Number(e.port) || 0,
                ms: Number(e.ms) || 0,
            });
        }
        for (const r of passed) {
            merged.set(`${r.host}:${r.port}`, {
                type: r.type === "socks5" ? "socks5" : "http",
                host: r.host,
                port: r.port,
                ms: r.ms,
            });
        }
        const list = [...merged.values()]
            .sort((a, b) => a.ms - b.ms)
            .slice(0, 40);
        await kvPutJson(env, KV_PROXY_OK, { ts: Date.now(), list });
    }

    return json({
        ok: true,
        mode,
        total: unique.length,
        checked: results.length,
        passed: passed.length,
        results,
    });
}

/* ============================================================================
 * 10. 注册 WARP 凭证
 * ========================================================================== */

class RegError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "RegError";
        this.code = code;
    }
}

/** 第一步请求体：warp_enabled 必须写在 POST 里，否则隧道无出口流量。 */
const 第一步请求体 = (wgPub) => ({
    key: wgPub,
    install_id: "",
    fcm_token: "",
    tos: new Date().toISOString(),
    model: "PC",
    serial_number: [...crypto.getRandomValues(new Uint8Array(8))]
        .map((b) => b.toString(16).padStart(2, "0")).join(""),
    key_type: "curve25519",
    tunnel_type: "wireguard",
    locale: "en_US",
    warp_enabled: true,
});

function isRateLimited(status, bodyText) {
    return status === 429 || /error code:\s*1015/i.test(bodyText || "");
}

/**
 * 经代理完成一次 WARP API 调用。
 * @param {object} env 环境
 * @param {string} path 例如 "/reg"
 * @param {string} method POST / PATCH
 * @param {object|null} body 请求体对象
 * @param {string|null} token 设备 token（PATCH 时需要）
 * @param {Array<{kind:string,host:string,port:number}>} candidates 前端上送的已测代理，空则回退内置池
 * @param {{tries:number}} stats 尝试计数（供上层汇报）
 */
async function regViaProxy(env, path, method, body, token, candidates, stats) {
    let pool = Array.isArray(candidates) && candidates.length ? candidates.slice() : [];
    for (const p of pool) {
        if (!p.kind) p.kind = p.type === "socks5" ? "socks5" : "http";
    }
    if (!pool.length) pool = await proxyPool(env);
    if (!pool.length) {
        throw new RegError("NO_PROXY", "代理池为空（拉取 proxy-list 失败，且未提供候选代理）");
    }

    const ordered = await orderCandidates(env, pool);
    const tries = Math.min(ordered.length, num(env.PROXY_ATTEMPTS, 6));
    const perTry = num(env.PROXY_TRY_MS, 7000);
    const budget = num(env.PROXY_BUDGET_MS, 22000);
    const deadline = Date.now() + budget;

    const bodyStr = body ? JSON.stringify(body) : null;
    const headers = {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "cf-client-version": CLIENT_VERSION,
    };
    if (token) headers.authorization = `Bearer ${token}`;

    // 一次请求只用一份临时 X25519 密钥（每次握手都新生成会显著吃 CPU）
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const kp = { priv: seed, pub: x25519(seed) };

    let lastErr = "";
    for (let i = 0; i < tries; i++) {
        if (Date.now() > deadline) { lastErr = lastErr || "总时长超限"; break; }
        const p = ordered[i];
        const attemptStart = Date.now();
        let sock = null;
        let tr = null;
        if (stats) stats.tries += 1;
        try {
            const attempt = (async () => {
                sock = connect({ hostname: p.host, port: p.port });
                tr = sockTransport(sock);
                await openTunnel(tr, p, API_HOST, 443);
                const sess = await tls13Handshake(tr, API_HOST, kp);
                return await tlsHttpRequest(sess, path, method, headers, bodyStr);
            })();
            const res = await withTimeout(attempt, perTry, () => { try { if (tr) tr.close(); } catch { /* 忽略 */ } });

            if (res.status >= 200 && res.status < 300) {
                let parsed = null;
                try {
                    parsed = JSON.parse(res.body);
                } catch {
                    throw new RegError("API_ERROR", `响应不是 JSON：${res.body.slice(0, 160)}`);
                }
                await rememberGoodProxy(env, {
                    type: p.kind, host: p.host, port: p.port, ms: Date.now() - attemptStart,
                });
                return parsed;
            }

            // 能拿到 WARP 自家格式的错误体，说明请求已经到达 API —— 换代理没意义，直接抛
            try {
                const j = JSON.parse(res.body);
                if (j && (j.errors || j.success !== undefined)) {
                    throw new RegError("API_ERROR",
                        `${method} ${path} -> HTTP ${res.status}: ${res.body.slice(0, 200)}`);
                }
            } catch (e) {
                if (e instanceof RegError) throw e;
            }
            lastErr = `HTTP ${res.status}: ${res.body.slice(0, 120)}`;
        } catch (e) {
            if (e instanceof RegError) {
                // 已到达 API 的业务错误：不再换代理
                try { if (tr) tr.close(); } catch { /* 忽略 */ }
                try { if (sock) sock.close(); } catch { /* 忽略 */ }
                throw e;
            }
            lastErr = errText(e);
        } finally {
            try { if (tr) tr.close(); } catch { /* 忽略 */ }
            try { if (sock) sock.close(); } catch { /* 忽略 */ }
        }
    }
    throw new RegError("PROXY_EXHAUSTED",
        `尝试 ${tries} 个代理未成功（预算 ${Math.round(budget / 1000)}s），最后一次：${lastErr || "无"}`);
}

/**
 * 依次尝试 REG_ENDPOINTS 直连；全被限流则改走代理隧道。
 * @returns {Promise<object>} 上游 JSON
 */
async function regCall(env, path, method, body, token, candidates, stats) {
    let lastText = "";
    let lastStatus = 0;

    for (const ep of REG_ENDPOINTS) {
        const headers = {
            "Content-Type": "application/json",
            "User-Agent": ep.ua,
            "CF-Client-Version": ep.ver,
        };
        if (token) headers.Authorization = `Bearer ${token}`;

        let res;
        let bodyText;
        try {
            res = await fetch(ep.base + path, {
                method,
                headers,
                body: body ? JSON.stringify(body) : undefined,
            });
            bodyText = await res.text();
        } catch (e) {
            lastText = `网络错误：${errText(e)}`;
            lastStatus = 0;
            continue;
        }

        if (isRateLimited(res.status, bodyText)) {
            lastStatus = 429;
            lastText = bodyText;
            continue;                    // 换下一个版本端点再试
        }
        if (!res.ok) {
            throw new RegError("API_ERROR",
                `${method} ${path} -> HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
        }
        try {
            return JSON.parse(bodyText);
        } catch {
            throw new RegError("API_ERROR", `响应不是 JSON：${bodyText.slice(0, 200)}`);
        }
    }

    // 直连全部被限流（Workers 共享出口被 1015 盯防）-> 改走代理隧道
    try {
        return await regViaProxy(env, path, method, body, token, candidates, stats);
    } catch (e) {
        if (e instanceof RegError && e.code === "API_ERROR") throw e;
        throw new RegError("RATE_LIMITED",
            `直连被限流（HTTP ${lastStatus || 429} / error code 1015），代理也没成功：${errText(e)}`);
    }
}

/** AWG 用：只做第一步，保持 tunnel_type=wireguard。 */
async function registerWireguard(env, candidates, stats) {
    const kp = newWgKeyPair();
    const j = await regCall(env, "/reg", "POST", 第一步请求体(kp.publicKey), null, candidates, stats);
    const dev = {
        privateKey: kp.privateKey,
        publicKey: kp.publicKey,
        serverPublicKey: (j.config && j.config.peers && j.config.peers[0] && j.config.peers[0].public_key)
            || WG_SERVER_PUBLIC_KEY,
        addressV4: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v6) || "",
        deviceId: j.id,
        token: j.token,
        warpEnabled: !!j.warp_enabled,
        source: "registered",
        ts: Date.now(),
    };
    if (!dev.warpEnabled && dev.deviceId) {
        try {
            await regCall(env, `/reg/${dev.deviceId}`, "PATCH", { warp_enabled: true }, dev.token, candidates, stats);
            dev.warpEnabled = true;
        } catch { /* 保持 false，上层可见 */ }
    }
    return dev;
}

/** MASQUE 用：第一步建 wireguard 设备 -> 第二步 PATCH 换成 secp256r1/masque。 */
async function registerMasque(env, candidates, stats) {
    const throwaway = newWgKeyPair();
    const j1 = await regCall(env, "/reg", "POST", 第一步请求体(throwaway.publicKey), null, candidates, stats);

    const kp = await newMasqueKeyPair();
    const j2 = await regCall(env, `/reg/${j1.id}`, "PATCH", {
        key: kp.spkiB64,
        key_type: "secp256r1",
        tunnel_type: "masque",
    }, j1.token, candidates, stats);

    const peer = (j2.config && j2.config.peers && j2.config.peers[0]) || {};
    const ep = peer.endpoint || {};
    const host = String(ep.v4 || "").split(":")[0] || "162.159.198.2";

    return {
        privateKey: kp.sec1B64,
        publicKey: pemToB64Der(peer.public_key) || EDGE_PUBLIC_KEY_FALLBACK,
        serverV4: host,
        ports: ep.ports || [443],
        addressV4: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v6) || "",
        deviceId: j2.id,
        token: j1.token,
        keyType: j2.key_type,
        tunnelType: j2.tunnel_type,
        source: "registered",
        ts: Date.now(),
    };
}

// 同一 isolate 内的注册去重
const PENDING = Object.create(null);

async function dedupe(key, fn) {
    if (PENDING[key]) return PENDING[key];
    const p = (async () => fn())();
    PENDING[key] = p;
    try {
        return await p;
    } finally {
        if (PENDING[key] === p) PENDING[key] = null;
    }
}

/** 凭证摘要（绝不包含 privateKey / token）。 */
function wgSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        addressV4: dev.addressV4 || "",
        source: dev.source || "",
        ts: Number(dev.ts) || 0,
    };
}
function masqueSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        serverV4: dev.serverV4 || "",
        addressV4: dev.addressV4 || "",
        ts: Number(dev.ts) || 0,
    };
}

const CPU_HINT = "免费版 Worker CPU 只有 10ms，一次注册要完成 X25519 握手与 TLS 1.3 握手，"
    + "容易触发 1102 exceeded CPU；建议升级付费版（30s CPU），或用 stage 分段（先 wg 再 masque）降低单次开销；"
    + "面板初始化时会自动探测可用代理（浏览器侧逐条调 /api/check，不占 Worker 子请求配额），"
    + "也可手工 GET /api/proxies 取列表后逐条调 /api/check，再把结果作为 proxies 传给 /api/reg。";

async function handleReg(env, request) {
    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    if (!payload || typeof payload !== "object") payload = {};

    const stage = payload.stage === "wg" || payload.stage === "masque" ? payload.stage : "all";
    const candidates = parseCandidates(payload.proxies);
    const started = Date.now();
    const stats = { tries: 0 };
    const errors = [];

    let wgDev = null;
    let masqueDev = null;

    const runWg = async () => {
        try {
            const dev = await dedupe("wg", async () => {
                const d = await registerWireguard(env, candidates, stats);
                await kvPutJson(env, KV_WG, d);
                return d;
            });
            wgDev = dev;
        } catch (e) {
            errors.push({ stage: "wg", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    const runMasque = async () => {
        try {
            const dev = await dedupe("masque", async () => {
                const d = await registerMasque(env, candidates, stats);
                await kvPutJson(env, KV_MASQUE, d);
                return d;
            });
            masqueDev = dev;
        } catch (e) {
            errors.push({ stage: "masque", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    if (stage === "wg") await runWg();
    else if (stage === "masque") await runMasque();
    else {
        await runWg();
        await runMasque();
    }

    const elapsed = Date.now() - started;
    const wantWg = stage === "wg" || stage === "all";
    const wantMasque = stage === "masque" || stage === "all";
    const gotWg = !!(wgDev || (await kvJson(env, KV_WG)));
    const gotMasque = !!(masqueDev || (await kvJson(env, KV_MASQUE)));

    const anySucceeded = (wantWg && wgDev) || (wantMasque && masqueDev);
    if (!anySucceeded) {
        const rateLimited = errors.some((e) => e.code === "RATE_LIMITED" || e.code === "PROXY_EXHAUSTED" || e.code === "NO_PROXY");
        return json({
            ok: false,
            stage,
            error: errors.length ? errors.map((e) => `${e.stage}: ${e.message}`).join(" / ") : "注册失败",
            hint: CPU_HINT,
            tried: stats.tries,
            tries: errors.map((e) => `${e.stage}[${e.code}] ${e.message}`),
        }, rateLimited ? 429 : 502);
    }

    const body = {
        ok: true,
        stage,
        wg: wgSummary(wgDev || (wantWg ? await kvJson(env, KV_WG) : null)),
        masque: masqueSummary(masqueDev || (wantMasque ? await kvJson(env, KV_MASQUE) : null)),
        tried: stats.tries,
        elapsed,
    };
    if (errors.length) {
        body.partial = true;
        body.errors = errors;
        body.hint = CPU_HINT;
        body.initialized = gotWg && gotMasque;
    }
    return json(body);
}

function 随机SNI域名() {
    const 域名列表 = [
        // 主站与分享（4）
        "www.temu.com", "m.temu.com", "app.temu.com", "share.temu.com",
        // 区域站点（27）
        "us.temu.com", "us-ds.temu.com", "uk.temu.com", "eu.temu.com",
        "de.temu.com", "fr.temu.com", "it.temu.com", "es.temu.com",
        "nl.temu.com", "pl.temu.com", "pt.temu.com", "se.temu.com",
        "at.temu.com", "ch.temu.com", "be.temu.com",
        "ca.temu.com", "mx.temu.com", "br.temu.com",
        "au.temu.com", "nz.temu.com", "jp.temu.com", "kr.temu.com",
        "sg.temu.com", "za.temu.com", "qa.temu.com",
        "global.temu.com", "locale.temu.com",
        // 流量网关（23，统一 403）
        "gslb.temu.com", "gw-gslb-us.temu.com",
        "gw-us.temu.com", "gw-eu.temu.com", "gw-euo.temu.com", "gw-usg.temu.com",
        "gw-default-us.temu.com", "gw-b-us.temu.com", "us-gw-b.temu.com",
        "gw-c-us.temu.com", "gw-c-us-ds.temu.com", "gw-c-us-isp.temu.com",
        "gw-c-eu.temu.com", "gw-c-eu-ds.temu.com", "gw-c-eu-isp.temu.com", "gw-c-euo.temu.com",
        "gw-c-jp.temu.com", "gw-c-sg.temu.com", "gw-c-br.temu.com", "gw-c-qa.temu.com",
        "gw-cp-us-isp.temu.com",
        "gw-cfile-us.temu.com", "gw-cfile-eu.temu.com",
        // API 接口（6，403 需鉴权）
        "api.temu.com", "api-us.temu.com", "api-usg.temu.com",
        "api-eu.temu.com", "api-euo.temu.com", "openapi.temu.com",
        // 商家与联盟（9）
        "seller.temu.com", "seller-eu.temu.com",
        "agentseller.temu.com", "agentseller-us.temu.com", "agentseller-eu.temu.com",
        "agentpartner.temu.com", "supplier.temu.com",
        "partner.temu.com", "influencer-program.temu.com",
        // 广告与埋点（13，多为 204）
        "ads.temu.com", "us.ads.temu.com",
        "adtk-us.temu.com", "adtk-eu.temu.com",
        "matk-us-ds.temu.com", "matk-br-ds.temu.com", "us.matk.temu.com", "ca.matk.temu.com", "br.matk.temu.com",
        "pftk-us.temu.com", "pftk-eu.temu.com", "us.pftk.temu.com", "eu.pftk.temu.com",
        "thtk-us.temu.com", "thtk-eu.temu.com", "thtk-br.temu.com", "us.thtk.temu.com", "eu.thtk.temu.com", "br.thtk.temu.com",
        "gtm.temu.com", "gtm-us.temu.com", "dbm.temu.com",
        // 邮件系统（10）
        "mxmail.temu.com", "mxmail-us.temu.com", "mxmail-usg.temu.com",
        "mxmail-eu.temu.com", "mxmail-in.temu.com",
        "mxmail-market.temu.com", "mxmail-market-us.temu.com", "mxmail-market-or.temu.com",
        "mail-252-217.temu.com", "mail-78-163.temu.com",
        // 邮件投递 MTA（4，SendGrid 随机主机名）
        "o1.ptr1163.order.temu.com", "o1.ptr4103.order.temu.com",
        "o2.ptr1101.order.temu.com", "o5.ptr9479.order.temu.com",
        // 文件 / 证书 / 订单（1）
        "logistics.temu.com",
        "pos-u.file.temu.com", "pos-eu.file.temu.com",
        // 内部与运维（6）
        "doh.temu.com", "docs.temu.com", "careers.temu.com",
        "jobs.temu.com", "research.temu.com", "tax-da.temu.com",
        // Cloudflare 前端（1，当前 530）
        "www-cf.temu.com",
        // ── 以下 35 条当前 NXDOMAIN，仅存于证书日志，需要时取消注释 ──
        // "customer.temu.com", "file.temu.com", "order.temu.com",
        // "orders.temu.com", "user.temu.com",
        // "matk.temu.com", "pftk.temu.com", "thtk.temu.com",
        // "apissl.payssl.temu.com", "devssl.payssl.temu.com", "devsign.payssl.temu.com",
        // "finssl.payssl.temu.com", "finsign.payssl.temu.com",
        // "financessl.payssl.temu.com", "financesign.payssl.temu.com",
        // "prodssl.payssl.temu.com", "prodsign.payssl.temu.com",
        // "product.payssl.temu.com", "productsign.payssl.temu.com",
        // "testssl.payssl.temu.com", "testsign.payssl.temu.com",
        // "www.mxmail.temu.com", "www.mxmail-us.temu.com", "www.mxmail-usg.temu.com",
        // "www.mxmail-eu.temu.com", "www.mxmail-in.temu.com",
        // "www.mxmail-market.temu.com", "www.mxmail-market-us.temu.com",
        // "www.mxmail-market-or.temu.com",
        // "www.doh.temu.com", "www.gtm.temu.com", "www.gtm-us.temu.com",
        // "www.research.temu.com", "www.tax-da.temu.com", "2fwww.temu.com"
    ];

    return 域名列表[Math.floor(Math.random() * 域名列表.length)];
}

/* ============================================================================
 * 11. mihomo 订阅配置：模板内嵌 + 行级渲染（节点参数沿用 demo/注册warp.js 的已验证取值）
 * ========================================================================== */

// 说明：ipv6 等全局字段由下方 MIHOMO_TEMPLATE 决定；CFG.enableIpv6 只控制节点内的 ipv6: 字段，
// 打开它时需把模板里的 ipv6: false 同步改成 true。
const CFG = {
    mtu: 1280,
    dns: ["1.1.1.1", "8.8.8.8"],
    masquePort: 443,
    enableIpv6: false,
    伪装包: "0x858000010001000000000669636c6f756403636f6d0000010001c00c000100010000105a00044d583737",
    // 端点配置：**按协议区分 IP 与端口，生成时交叉展开（笛卡尔积：IP 外层、端口内层）**。
    // 即 每个 IP × 每个端口 = 一个节点，序号按协议各自从 1 递增：
    //   AmneziaWG: 2 IP × 4 端口 = 8 个
    //   MASQUE   : 4 IP × 7 端口 = 28 个（MASQUE_H2 与 MASQUE_H3 共用这份配置，各 28 个 = 56 个）
    //   合计 64 个节点。
    // 写法：ips 是 IP 字符串数组，ports 是端口数组（数字或字符串均可）；端口一律由 ports 决定
    // （ips 里误写成 "ip:端口" 时只取 ip 部分）。缺配置 / 缺 ips 回退该协议缺省 IP，缺 ports
    // 回退缺省端口（AmneziaWG 2408、MASQUE 443）；非法端口同样回退。改这里即可换 IP / 端口。
    endpoints: {
        AmneziaWG: {
            ips: ["162.159.192." + (Math.floor(Math.random() * 253) + 1), "162.159.195." + (Math.floor(Math.random() * 253) + 1), "188.114.96." + (Math.floor(Math.random() * 253) + 1)],
            ports: [2408, 500, 1701, 4500, 854, 859, 864, 878, 880, 890, 894, 908],
        },
        MASQUE: {
            ips: ["162.159.198.1", "162.159.198.2", "162.159.199.1", "162.159.199.2"],
            ports: [443, 500, 1701, 4500, 4443, 8443, 8095],
        },
    },
};

/* ---- 协议标签与端点缺省值（只在这一处定义，改这里即可全局换名 / 换缺省端口） ---- */

/** AmneziaWG 协议标签（节点名后缀 + 策略组名）。 */
const PROTOCOL_AWG = "AmneziaWG";
/** MASQUE over HTTP/2 协议标签。 */
const PROTOCOL_H2 = "MASQUE_H2";
/** MASQUE over HTTP/3 协议标签。 */
const PROTOCOL_H3 = "MASQUE_H3";
/** 协议固定顺序：决定节点块顺序与节点名顺序。 */
const PROTOCOL_ORDER = [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3];
/** 端口合法区间（含两端）。 */
const PORT_MIN = 1;
const PORT_MAX = 65535;
/** AmneziaWG 缺省端口（端点未显式写端口时使用）。 */
const AWG_DEFAULT_PORT = 2408;
/** MASQUE 缺省端口（CFG.masquePort 缺失/非法时的兜底）。 */
const MASQUE_DEFAULT_PORT = 443;
/** AmneziaWG 缺省端点 IP（端点参数为空时沿用原硬编码值）。 */
const AWG_DEFAULT_IP = "162.159.192.1";
/** MASQUE 缺省端点 IP（设备记录没有 serverV4 时使用）。 */
const MASQUE_DEFAULT_IP = "162.159.198.2";
/** CFG.endpoints 里 MASQUE_H2 / MASQUE_H3 共用的配置键（也可为某协议单独写同名键覆盖）。 */
const MASQUE_ENDPOINT_KEY = "MASQUE";

// mihomo 订阅模板：直接编辑下方 YAML 即可
//（__PROXIES__ / __NODE_NAMES__ 由 renderMihomoConfig 按行替换，注释行不参与替换）。
const MIHOMO_TEMPLATE = `
# ============================================================================
# mihomo 基础订阅模板（Warp.yaml 项目内置）
# ----------------------------------------------------------------------------
# 用途：
#   本文件是「模板」，不是可直接使用的成品配置。生成器（_worker.js）读取本文件，
#   完成占位符替换后输出最终订阅 YAML。分区顺序 = 最终输出字段顺序，请勿随意重排。
#
# 节点与分组约定（端点来自 _worker.js 的 CFG.endpoints，改端点只改那里）：
#   端点按协议区分 IP 与端口并交叉展开（IP 外层、端口内层），序号按协议各自从 1 递增
#   默认 64 个节点：AmneziaWG 2 IP×4 端口 = 8；MASQUE_H2 / MASQUE_H3 各 4 IP×7 端口 = 28（共 56）
#   节点名格式：协议-序号（不含端点，端点见各节点 server/port 字段）
#   例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1（同协议内序号各自从 1 递增）
#   协议固定三种：AmneziaWG、MASQUE_H2、MASQUE_H3（改标签见 PROTOCOL_* 常量）
#   分组共 3 个，且都覆盖全部节点：节点选择（select：自动选择 + 故障转移 + 全部节点 + DIRECT）、
#   自动选择（url-test）、故障转移（fallback：全部节点，按顺序用第一个可用节点，失效自动换下一个）。
#   节点名含连字符与下划线（如 MASQUE_H2-1），流式列表里一律保持双引号（生成器已用 JSON.stringify 输出）。
#
# 占位符（只有这两个，名字固定，请勿新增第三个；按行替换，注释行不参与替换）：
#   __PROXIES__     位于 proxies: 之下，独占一行（保留 2 空格缩进）。
#                   生成时被替换为节点列表项，每项以 "- " 开头、整体缩进 2 空格。
#   __NODE_NAMES__  位于 proxy-groups 各分组的 proxies: 流式列表内（节点选择 / 自动选择 / 故障转移，共 3 次）。
#                   生成时被替换为 "节点A", "节点B" 形式的逗号分隔带引号列表。
#
# 校验（生成后必做，替换后的成品文件）：
#   mihomo -t -f ./warp.yaml
#
# 自检（替换是否漏做；注释行里出现占位符名属正常，故先剔除注释行）：
#   grep -vE '^[[:space:]]*#' ./warp.yaml | grep -nE '__[A-Z0-9_]+__'   # 必须无输出
#
# 兼容性：mihomo 内核 >= v1.18（含 Meta 分支）；已按 Clash Verge Rev / FlClash /
#   OpenClash 的通用字段写，未使用任何只有单一客户端才认的私有字段。
#
# 注意：本文件单独运行会因 proxies 为空（仍是占位符字符串）而报错，属预期行为。
# ============================================================================

# ---------------------------------------------------------------------------
# 1. 运行入口（客户端全局行为，通常不需要改）
# ---------------------------------------------------------------------------
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
# 降低延迟测量误差：统一用同一次握手结果，避免 urltest 抖动
unified-delay: true
tcp-concurrent: true
find-process-mode: strict
# TLS 指纹：全局字段 global-client-fingerprint 已被官方弃用，
# 需要指纹伪装请在节点内用 client-fingerprint 设置（本模板不注入）
# 仅监听本机，避免把控制端口暴露到局域网
external-controller: 127.0.0.1:9090
# 需要远程管理面板时取消下一行注释，并换成自己的强随机口令
# secret: "CHANGE_ME_TO_A_LONG_RANDOM_SECRET"

profile:
  # 记住每个分组上一次手选的节点
  store-selected: true
  # 记住 fake-ip 映射，减少重启后 DNS 抖动
  store-fake-ip: true

# ---------------------------------------------------------------------------
# 2. geodata（GEOIP 规则与 geosite: 策略依赖，必须有）
# ---------------------------------------------------------------------------
geox-url:
  geoip: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat"
  geosite: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat"
  mmdb: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb"
geo-auto-update: true
geo-update-interval: 24

# ---------------------------------------------------------------------------
# 3. DNS（fake-ip + 国内 DoH 解析，并按 geosite 分流国内外域名）
# ---------------------------------------------------------------------------
dns:
  enable: true
  ipv6: false
  # 只监听本机；需要给局域网其它设备提供 DNS（如路由器场景）时再改为 0.0.0.0:1053
  # （TUN 场景由 dns-hijack 在进程内处理，不依赖该端口对外可达）
  listen: 127.0.0.1:1053
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  # 这些域名不能走 fake-ip：局域网、NTP、STUN、腾讯登录态校验
  fake-ip-filter:
    - "+.lan"
    - "+.local"
    - "+.localhost"
    - "localhost.ptlogin2.qq.com"
    - "+.ntp.org"
    - "time.*.com"
    - "+.stun.*"
  # 引导 DNS 只能是纯 IP，不能填 DoH 域名（鸡生蛋问题）
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 业务 DNS：国内 DoH，无代理时也能直连解析
  nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  # 解析代理节点域名时用国内 DNS，避免节点域名走代理造成死锁
  proxy-server-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 按 geosite 分流：国内域名用国内 DoH，海外域名用海外 DoH（避免解析被污染）
  nameserver-policy:
    "geosite:cn":
      - https://dns.alidns.com/dns-query
      - https://doh.pub/dns-query
    "geosite:geolocation-!cn":
      - https://cloudflare-dns.com/dns-query
      - https://dns.google/dns-query

# ---------------------------------------------------------------------------
# 4. TUN（默认关闭；客户端需要全局接管流量时改为 true）
# ---------------------------------------------------------------------------
tun:
  enable: false
  stack: mixed
  # 网卡名：不填由内核按平台自动取名（macOS 只接受 utun* 前缀，指定别的名字会启动失败）
  # device: mihomo
  auto-route: true
  auto-detect-interface: true
  dns-hijack:
    - "any:53"
    - "tcp://any:53"
  # 需要强制接管（含系统级应用）时取消注释
  # strict-route: true

# ---------------------------------------------------------------------------
# 5. sniffer（从 TLS/HTTP 握手还原真实域名，提升规则命中率）
# ---------------------------------------------------------------------------
sniffer:
  enable: true
  force-dns-mapping: true
  parse-pure-ip: true
  override-destination: false
  sniff:
    HTTP:
      ports: [80, 8080-8880]
    TLS:
      ports: [443, 8443]
    QUIC:
      ports: [443, 8443]
  # 这些域名的流量不做嗅探（设备云、苹果推送）
  skip-domain:
    - "Mijia Cloud"
    - "+.push.apple.com"

# ---------------------------------------------------------------------------
# 6. proxies（占位符：生成时整行替换为节点列表，每项 2 空格缩进 + "- " 开头）
# ---------------------------------------------------------------------------
proxies:
  __PROXIES__

# ---------------------------------------------------------------------------
# 7. proxy-groups（分组名被 rules 与生成器引用，改名需同步改 rules）
#    共 3 个分组，且都覆盖全部节点（节点名自带协议 / 序号，便于手选与排障）：
#    节点选择（手选，含自动选择 / 故障转移 / DIRECT）→ 自动选择（测速）/ 故障转移（顺序优先，失效换下一个）
# ---------------------------------------------------------------------------
proxy-groups:
  # 主选择器：默认跟随「自动选择」，也可手选具体节点、切到故障转移或直连
  - name: 节点选择
    type: select
    proxies: [自动选择, __NODE_NAMES__, DIRECT]
  # 延迟自动测速：全部节点里挑当前最快的
  - name: 自动选择
    type: url-test
    url: "https://www.gstatic.com/generate_204"
    interval: 150
    tolerance: 50
    proxies: [__NODE_NAMES__]

# ---------------------------------------------------------------------------
# 8. rule-providers（规则集在线拉取 + 本地缓存，无需内置大文件）
#    镜像切换：把下方 URL 中的
#      https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/
#    整体替换为
#      https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/
#    即从 jsDelivr 换回 GitHub 直连（两条链路均已实测可用）。
#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「节点选择」；
#    节点全不可用时规则集永远拉不下来（ruleCount 恒为 0），分流形同失效。
#    jsDelivr 国内可直连，故显式 proxy: DIRECT：没有可用节点也能拉到规则集。
#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 节点选择。
# ---------------------------------------------------------------------------
rule-providers:
  # 内网 / RFC1918 网段（CIDR 列表，避免局域网流量被 MATCH 丢进代理）
  lan-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/lan-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/private.yaml"
  private:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/private.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.yaml"
  ads:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/ads.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ads-all.yaml"
  cn-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.yaml"
  cn-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.yaml"
  proxy-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/proxy-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.yaml"

# ---------------------------------------------------------------------------
# 9. rules（自上而下首次命中即生效，顺序不可变）
#    RULE-SET 里的 name 必须与上方 rule-providers 的 key 逐字一致；
#    target 必须是已存在的分组名，或内置策略 DIRECT / REJECT。
# ---------------------------------------------------------------------------
rules:
  # 内网 / RFC1918 网段直连，必须在最前
  - RULE-SET,lan-ip,DIRECT,no-resolve
  # 局域网 / 私有域名直连
  - RULE-SET,private,DIRECT
  # 广告拦截
  - RULE-SET,ads,REJECT
  # 国内域名直连
  - RULE-SET,cn-domain,DIRECT
  # 国内 IP 直连（no-resolve：不触发额外 DNS 解析）
  - RULE-SET,cn-ip,DIRECT,no-resolve
  # 境外域名走代理
  - RULE-SET,proxy-domain,节点选择
  # geodata 兜底：国内 IP 仍直连
  - GEOIP,CN,DIRECT
  # 其余全部走代理
  - MATCH,节点选择

`;

const withMask = (addr, mask) => (!addr ? "" : addr.includes("/") ? addr : addr + mask);

/**
 * 端口归一化：只接受 1..65535 的整数（字符串数字亦可），其余一律返回 0。
 * @param {unknown} value 端口原值（number / string / undefined）
 * @returns {number} 合法端口，或 0 表示「无效」
 */
function normalizePort(value) {
    if (value === null || value === undefined || value === "") return 0;
    const text = String(value).trim();
    if (!/^\d{1,5}$/.test(text)) return 0;
    const port = Number(text);
    if (port < PORT_MIN || port > PORT_MAX) return 0;
    return port;
}

/**
 * 解析端点参数，支持 "ip"、"ip:port"、"[ipv6]:port" 与 {ip, port}，并自动 trim。
 *
 * 回退规则（稳健性）：
 *   - 端口缺失 / 非法（非整数、越界、非数字）→ 用 defaultPort
 *   - ip 缺失 / 非法（空串、含空白）→ ip 用 fallback.ip（显式给过合法端口时保留该端口）
 *
 * @param {string|{ip?: string, port?: number|string}|null|undefined} endpoint 端点原值
 * @param {number} defaultPort 端点没写端口时使用的端口
 * @param {{ip: string, port: number}} fallback 端点为空/非法时的兜底端点
 * @returns {{ip: string, port: number}} 解析后的端点
 */
function parseEndpoint(endpoint, defaultPort, fallback) {
    let ip = "";
    let portRaw;

    if (typeof endpoint === "string") {
        const text = endpoint.trim();
        if (text) {
            const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(text);
            if (bracketed) {
                // [ipv6]:port 形式
                ip = bracketed[1].trim();
                portRaw = bracketed[2];
            } else {
                const first = text.indexOf(":");
                const last = text.lastIndexOf(":");
                if (first === -1) {
                    ip = text;
                } else if (first === last) {
                    // 恰好一个冒号才是 ip:port；首个冒号在 0 位说明缺 ip（如 ":443"），交给兜底
                    ip = text.slice(0, first).trim();
                    portRaw = text.slice(first + 1).trim();
                } else {
                    // 多个冒号 → 裸 IPv6，不拆端口
                    ip = text;
                }
            }
        }
    } else if (endpoint && typeof endpoint === "object") {
        ip = typeof endpoint.ip === "string" ? endpoint.ip.trim() : "";
        portRaw = endpoint.port;
    }

    const port = normalizePort(portRaw) || normalizePort(defaultPort) || fallback.port;
    if (!ip || /\s/.test(ip)) return { ip: fallback.ip, port };
    return { ip, port };
}

/**
 * 取某协议的缺省端点（端点参数为空或非法时的兜底）。
 * AmneziaWG 用 162.159.192.1:2408；MASQUE 用 dev.serverV4（缺则 162.159.198.2）:443。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 兜底）
 * @returns {{ip: string, port: number}}
 */
function defaultEndpoint(protocol, masque) {
    if (protocol === PROTOCOL_AWG) return { ip: AWG_DEFAULT_IP, port: AWG_DEFAULT_PORT };
    return {
        ip: (masque && masque.serverV4) || MASQUE_DEFAULT_IP,
        port: normalizePort(CFG.masquePort) || MASQUE_DEFAULT_PORT,
    };
}

/**
 * 取某协议的端点配置块（CFG.endpoints 里的 {ips, ports}）。
 * 查找顺序：先按协议名取（如 MASQUE_H2 可单独覆盖），MASQUE 系列再落到共用的 MASQUE 键。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @returns {{ips?: unknown[], ports?: unknown[]}|null} 端点配置块，缺失时 null
 */
function endpointConfig(protocol) {
    const all = CFG.endpoints && typeof CFG.endpoints === "object" && !Array.isArray(CFG.endpoints)
        ? CFG.endpoints
        : {};
    const own = all[protocol];
    if (own && typeof own === "object") return own;
    if (protocol === PROTOCOL_AWG) return null;
    const shared = all[MASQUE_ENDPOINT_KEY];
    return shared && typeof shared === "object" ? shared : null;
}

/**
 * 把某协议的端点配置交叉展开成节点端点列表（**IP 外层、端口内层**的笛卡尔积）。
 *
 * 稳健性：配置缺失 / ips 为空 → 回退该协议缺省 IP；ports 为空 → 回退该协议缺省端口；
 * 每个组合都过一遍 parseEndpoint，非法 ip / 端口按协议缺省值回退。
 * 因此无论配置怎么缺，都会至少返回 1 个端点（该协议的缺省单端点）。
 *
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 缺省 IP）
 * @returns {Array<{ip: string, port: number}>} 展开后的端点列表，长度 ≥ 1
 */
function expandEndpoints(protocol, masque) {
    const fallback = defaultEndpoint(protocol, masque);
    const config = endpointConfig(protocol);
    const rawIps = config && Array.isArray(config.ips) ? config.ips : [];
    const rawPorts = config && Array.isArray(config.ports) ? config.ports : [];
    const ips = rawIps.length ? rawIps : [fallback.ip];
    const ports = rawPorts.length ? rawPorts : [fallback.port];

    const endpoints = [];
    for (const ip of ips) {
        // ip 条目本身也过一遍 parseEndpoint：误写成 "ip:端口" 时只取 ip 部分，端口一律以 ports 为准
        const ipOnly = parseEndpoint(ip, fallback.port, fallback).ip;
        for (const port of ports) {
            endpoints.push(parseEndpoint({ ip: ipOnly, port }, fallback.port, fallback));
        }
    }
    return endpoints;
}

/**
 * 分配唯一节点名：与已用名冲突时追加 -2 / -3 …（Clash/mihomo 不允许重名节点，
 * 重名会导致整份配置加载失败）。
 * @param {Set<string>} used 已用名集合（原地更新）
 * @param {string} base 基础名
 * @returns {string} 唯一节点名
 */
function uniqueNodeName(used, base) {
    if (!used.has(base)) {
        used.add(base);
        return base;
    }
    for (let i = 2; i <= 99; i += 1) {
        const candidate = `${base}-${i}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    throw new Error(`节点名冲突过多，无法为 ${base} 分配唯一名称`);
}

/**
 * 生成一个 AmneziaWG（wireguard + amnezia-wg-option）节点。
 *
 * @param {object} dev AmneziaWG 设备记录（KV warp:wg:v1，含 privateKey）
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint]
 *        连接端点：字符串 "ip" 或 "ip:port"，或对象 {ip, port}。
 *        省略/为空时回退 162.159.192.1；端口缺失/非法时回退 2408。
 * @param {string} [name] 节点名；省略时用纯协议标签 AmneziaWG
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG) {
    assertWgPrivateKey(dev.privateKey);
    const fallback = defaultEndpoint(PROTOCOL_AWG, undefined);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const v6 = CFG.enableIpv6 && dev.addressV6 ? `\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";
    const allowed = v6 ? "['0.0.0.0/0', '::/0']" : "['0.0.0.0/0']";
    return `
  - name: ${JSON.stringify(String(name))}
    type: wireguard
    private-key: "${dev.privateKey}"${v6}
    ip: 172.16.0.2
    peers:
      - server: ${target.ip}
        port: ${target.port}
        public-key: "${dev.serverPublicKey || WG_SERVER_PUBLIC_KEY}"
        allowed-ips: ${allowed}
        persistent-keepalive: 25
    amnezia-wg-option: {jc: 6, jmin: 10, jmax: 50, s1: 0, s2: 0, h1: 1, h2: 2, h3: 3, h4: 4, i1: "<r 2><b ${CFG.伪装包}>"}
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE 节点（network 决定 quic → H3 / h2 → H2）。
 *
 * @param {object} dev MASQUE 设备记录（KV warp:masque:v1，含 publicKey）
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint]
 *        连接端点："ip" / "ip:port" / {ip, port}；省略时用 dev.serverV4 || 162.159.198.2，
 *        端口缺失/非法时回退 CFG.masquePort || 443（不再取 dev.ports[0]）。
 * @param {string} name 节点名
 * @param {"quic"|"h2"} network 传输网络
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function masqueNode(dev, endpoint, name, network) {
    if (!dev || !dev.publicKey) throw new Error("MASQUE 设备缺少边缘公钥，无法 pinning");
    const protocol = network === "h2" ? PROTOCOL_H2 : PROTOCOL_H3;
    const fallback = defaultEndpoint(protocol, dev);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const v6 = CFG.enableIpv6 && dev.addressV6 ? `\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";
    return `
  - name: ${JSON.stringify(String(name))}
    type: masque
    server: ${target.ip}
    port: ${target.port}${network === "h2" ? "\n    network: h2" : "\n    network: quic"}
    uri: ${EDGE_URI}
    sni: ${随机SNI域名()}
    private-key: "${dev.privateKey}"
    public-key: "${dev.publicKey}"${v6}
    ip: ${withMask(dev.addressV4, "/32")}
    congestion-controller: bbr
    ip-stack:
      mode: gvisor
    handshake-timeout: 5
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE over HTTP/3（QUIC）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H3
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3) {
    return masqueNode(dev, endpoint, name, "quic");
}

/**
 * 生成一个 MASQUE over HTTP/2（TCP）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H2
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2) {
    return masqueNode(dev, endpoint, name, "h2");
}

/**
 * 按协议分派到对应的节点生成函数。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {{ip: string, port: number}} endpoint 已解析的端点
 * @param {string} name 节点名
 * @returns {string} YAML 列表项文本
 */
function renderProxy(protocol, wg, masque, endpoint, name) {
    if (protocol === PROTOCOL_AWG) return GetAmneziaWG(wg, endpoint, name);
    if (protocol === PROTOCOL_H2) return GetMASQUEH2(masque, endpoint, name);
    return GetMASQUEH3(masque, endpoint, name);
}

/**
 * 生成全部节点（按 CFG.endpoints 交叉展开：IP 外层、端口内层）与平铺的节点名列表。
 *
 * 默认配置下：AmneziaWG 2 IP × 4 端口 = 8 个，MASQUE_H2 4 IP × 7 端口 = 28 个，
 * MASQUE_H3 同为 28 个，合计 64 个节点。
 * 命名约定：`协议-序号`（序号按协议各自从 1 递增，节点名不含端点，端点见各节点 server/port），
 * 例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1。
 * 节点块顺序与节点名顺序一致：AmneziaWG → MASQUE_H2 → MASQUE_H3。
 * 全部节点名经 Set 去重（冲突时追加 -2 / -3 …），保证不出现重名节点。
 *
 * @param {object} wg AmneziaWG 设备记录（KV warp:wg:v1）
 * @param {object} masque MASQUE 设备记录（KV warp:masque:v1）
 * @returns {{proxies: string, nodeNames: string[]}}
 *          proxies 首字符为 "\n"；nodeNames 顺序与 proxies 中的节点顺序一致。
 */
function 生成proxies(wg, masque) {
    const used = new Set();
    const nodeNames = [];
    const blocks = [];

    for (const protocol of PROTOCOL_ORDER) {
        // 每协议独立展开（序号各自从 1 起）；配置缺失/为空时 expandEndpoints 回退该协议缺省单端点
        expandEndpoints(protocol, masque).forEach((endpoint, index) => {
            const baseName = `${protocol}-${index + 1}`;
            const name = uniqueNodeName(used, baseName);
            nodeNames.push(name);
            blocks.push(renderProxy(protocol, wg, masque, endpoint, name));
        });
    }
    return { proxies: blocks.join(""), nodeNames };
}

/**
 * 把节点名列表渲染成流式列表里的带引号节点名（`"A", "B"`）。
 * JSON.stringify 天然带双引号并转义特殊字符；节点名含连字符与下划线，统一带引号更安全。
 * @param {string[]} nodeNames 节点名列表
 * @returns {string} 逗号分隔的带引号节点名；非数组按空列表处理
 */
function renderNodeNames(nodeNames) {
    const names = Array.isArray(nodeNames) ? nodeNames : [];
    return names.map((n) => JSON.stringify(String(n))).join(", ");
}

/**
 * 按 MIHOMO_TEMPLATE 头部注释的占位符约定，把模板 + 节点数据渲染成最终订阅。
 * 按行处理并跳过注释行：模板头注释里写着占位符名本身，全局 replaceAll 会污染注释。
 *
 * @param {string} template MIHOMO_TEMPLATE 原文
 * @param {{proxies: string, nodeNames: string[]}} data
 *        proxies: 节点块文本，首字符为 "\n"（"\n  - name: ..."）；
 *        nodeNames: 平铺的节点名列表，注入 __NODE_NAMES__
 * @returns {string} 可被 mihomo 直接加载的完整 YAML
 */
function renderMihomoConfig(template, { proxies, nodeNames }) {
    if (!proxies || !proxies.trim()) throw new Error("proxies block is empty");
    const names = renderNodeNames(nodeNames);
    const out = template
        .split("\n")
        .map((line) => {
            if (/^\s*#/.test(line)) return line;
            if (line.trim() === "__PROXIES__") return proxies.trimEnd().replace(/^\n/, "");
            return line.split("__NODE_NAMES__").join(names);
        })
        .join("\n");
    const dataLines = out
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
    // 字符类含 0-9：万一以后模板里出现带数字的占位符名（如 __NODE_NAMES_MASQUE_H2__）也能拦住
    if (/__[A-Z0-9_]+__/.test(dataLines)) throw new Error("subscription template not fully rendered");
    return out;
}

/**
 * 生成最终订阅 YAML：按 CFG.endpoints 交叉展开（默认 8 + 28 + 28 = 64 个节点）+ 3 个策略组。
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @returns {string} 可被 mihomo 直接加载的完整 YAML（确定性输出，无时间戳）
 */
function 生成完整配置(wg, masque) {
    const { proxies, nodeNames } = 生成proxies(wg, masque);
    return renderMihomoConfig(MIHOMO_TEMPLATE, { proxies, nodeNames });
}

/* ============================================================================
 * 12. 管理页静态反代
 * ========================================================================== */

const MIME = {
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    mjs: "application/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    txt: "text/plain; charset=utf-8",
    map: "application/json; charset=utf-8",
};

async function serveAdminAsset(env, url) {
    const base = rawBase(env);
    let file = url.pathname.slice("/admin/".length);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);

    let upstream;
    try {
        upstream = await fetch(`${base}/${file}`, { cf: { cacheEverything: true, cacheTtl: 300 } });
    } catch (e) {
        return text(`上游请求失败：${errText(e)}`, 502);
    }
    if (!upstream.ok) return text(`上游返回 ${upstream.status}`, upstream.status);

    const ext = file.split(".").pop().toLowerCase();
    // 构造全新响应头：天然丢掉 raw 的 CSP / X-Content-Type-Options / X-Frame-Options /
    // Content-Encoding / Content-Length，也不需要 ACAO（同源使用）。
    const headers = new Headers();
    headers.set("content-type", MIME[ext] || "application/octet-stream");
    headers.set("cache-control", "public, max-age=300, must-revalidate");
    return new Response(upstream.body, { status: 200, headers });
}

/* ============================================================================
 * 13. 登录页（反代失败时回退内置页）
 * ========================================================================== */

function fallbackLoginHtml() {
    return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>管理员登录 · WARP.yaml</title>
<script>
/* 主题在绘制前确定，避免闪烁：缓存优先，首次加载跟随系统并立即写入缓存。 */
(function () {
    "use strict";
    var KEY = "warp.theme";
    var root = document.documentElement;
    var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

    function isTheme(v) { return v === "light" || v === "dark"; }
    function readStored() {
        try { var v = window.localStorage.getItem(KEY); return isTheme(v) ? v : null; } catch (e) { return null; }
    }
    function writeStored(t) {
        try { window.localStorage.setItem(KEY, t); } catch (e) { /* 缓存不可写 */ }
    }
    function systemTheme() { return media && media.matches ? "dark" : "light"; }

    function syncControls(theme) {
        var next = theme === "dark" ? "light" : "dark";
        var nextLabel = next === "dark" ? "夜间模式" : "日间模式";
        var buttons = document.querySelectorAll("[data-theme-toggle]");
        for (var i = 0; i < buttons.length; i++) {
            var btn = buttons[i];
            btn.setAttribute("aria-label", "切换到" + nextLabel);
            btn.setAttribute("title", "切换到" + nextLabel);
            var label = btn.querySelector("[data-theme-label]");
            if (label) label.textContent = nextLabel;
        }
    }
    function applyTheme(theme, persist) {
        if (!isTheme(theme)) return;
        root.setAttribute("data-theme", theme);
        root.style.colorScheme = theme;
        if (persist) writeStored(theme);
        syncControls(theme);
    }
    function toggleTheme() {
        applyTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark", true);
    }

    var initial = readStored();
    if (!initial) { initial = systemTheme(); writeStored(initial); }
    applyTheme(initial, false);

    function initTheme() {
        applyTheme(readStored() || systemTheme(), false);
        var buttons = document.querySelectorAll("[data-theme-toggle]");
        for (var i = 0; i < buttons.length; i++) buttons[i].addEventListener("click", toggleTheme);
        window.addEventListener("storage", function (ev) {
            if (ev.key !== KEY) return;
            if (isTheme(ev.newValue)) applyTheme(ev.newValue, false);
        });
        if (media) {
            var onChange = function (ev) {
                if (readStored()) return;
                applyTheme(ev.matches ? "dark" : "light", false);
            };
            if (media.addEventListener) media.addEventListener("change", onChange);
            else if (media.addListener) media.addListener(onChange);
        }
    }

    function initLogin() {
        var form = document.getElementById("login-form");
        var input = document.getElementById("password");
        var shell = document.getElementById("password-shell");
        var toggle = document.getElementById("toggle-password");
        var errBox = document.getElementById("login-error");
        var errText = document.getElementById("login-error-text");
        var btn = document.getElementById("login-btn");
        var btnText = document.getElementById("login-btn-text");
        if (!form || !input || !btn) return;

        var loading = false;

        function showError(msg) {
            errText.textContent = msg;
            errBox.hidden = false;
            if (shell) shell.classList.add("is-invalid");
            input.setAttribute("aria-invalid", "true");
        }
        function clearError() {
            errBox.hidden = true;
            errText.textContent = "";
            if (shell) shell.classList.remove("is-invalid");
            input.removeAttribute("aria-invalid");
        }
        function setLoading(on) {
            loading = !!on;
            btn.disabled = !!on;
            btn.classList.toggle("is-loading", !!on);
            btnText.textContent = on ? "正在验证…" : "登录并进入面板";
            input.readOnly = !!on;
            if (toggle) toggle.disabled = !!on;
        }

        if (toggle) {
            toggle.addEventListener("click", function () {
                var show = input.type === "password";
                input.type = show ? "text" : "password";
                toggle.classList.toggle("is-visible", show);
                toggle.setAttribute("aria-pressed", show ? "true" : "false");
                var label = show ? "隐藏密码" : "显示密码";
                toggle.setAttribute("aria-label", label);
                toggle.title = label;
                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                var len = input.value.length;
                try { input.setSelectionRange(len, len); } catch (e) { /* 忽略 */ }
            });
        }

        input.addEventListener("input", function () {
            if (!errBox.hidden) clearError();
        });

        form.addEventListener("submit", function (ev) {
            ev.preventDefault();
            if (loading) return;
            var password = input.value;
            if (!password) {
                showError("请输入管理员密码");
                input.focus();
                return;
            }
            clearError();
            setLoading(true);

            fetch("/api/login", {
                method: "POST",
                credentials: "same-origin",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ password: password })
            })
                .then(function (res) {
                    return res.json().catch(function () {
                        return { ok: false, error: "响应解析失败（HTTP " + res.status + "）" };
                    }).then(function (body) {
                        return { status: res.status, body: body };
                    });
                })
                .then(function (r) {
                    if (r.status === 200 && r.body && r.body.ok) {
                        location.replace("/admin/");
                        return;
                    }
                    if (r.status === 401) showError("密码错误");
                    else if (r.status === 429) showError((r.body && r.body.error) || "尝试次数过多，请 10 分钟后再试");
                    else showError((r.body && r.body.error) || ("登录失败（HTTP " + r.status + "）"));
                    setLoading(false);
                    input.select();
                })
                .catch(function (e) {
                    showError("网络错误：" + (e && e.message ? e.message : e));
                    setLoading(false);
                });
        });

        if (window.matchMedia && window.matchMedia("(min-width: 721px)").matches) {
            try { input.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () { initTheme(); initLogin(); });
    } else {
        initTheme();
        initLogin();
    }
})();
<\/script>
<style>
:root,html[data-theme="light"]{color-scheme:light;--bg:#f1ede4;--surface:#fffdf8;--surface-2:#f8f3e9;--surface-3:#eee8dc;--ink:#151a20;--ink-2:#3a454f;--muted:#535e68;--faint:#5f6a74;--line:#e4dccd;--line-strong:#cdc3b1;--accent:#bf4515;--accent-strong:#9f350c;--accent-soft:rgba(191,69,21,.10);--accent-glow:rgba(191,69,21,.28);--on-accent:#fffaf5;--danger:#b3261e;--danger-text:#9e1c15;--danger-soft:rgba(179,38,30,.09);--grid:rgba(21,26,32,.045);--glow:rgba(255,166,104,.20);--shadow:0 28px 70px -40px rgba(52,34,12,.42);--brand-bg:#151a20;--brand-fg:#fffaf5;--font:"Inter","SF Pro Text",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;--mono:"JetBrains Mono",ui-monospace,"Cascadia Mono",Consolas,monospace}
html[data-theme="dark"]{color-scheme:dark;--bg:#0b0f14;--surface:#11171e;--surface-2:#161e27;--surface-3:#1d2732;--ink:#eef3f6;--ink-2:#c9d3db;--muted:#9aa8b5;--faint:#7f8fa0;--line:rgba(255,255,255,.085);--line-strong:rgba(255,255,255,.16);--accent:#ff7f4d;--accent-strong:#ff9a70;--accent-soft:rgba(255,127,77,.13);--accent-glow:rgba(255,127,77,.30);--on-accent:#1d0c05;--danger:#ff7b72;--danger-text:#ff9b94;--danger-soft:rgba(255,123,114,.12);--grid:rgba(255,255,255,.032);--glow:rgba(255,127,77,.10);--shadow:0 34px 80px -40px rgba(0,0,0,.82);--brand-bg:#f4efe5;--brand-fg:#151a20}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
html,body{margin:0;padding:0}
body{min-height:100vh;color:var(--ink);font-family:var(--font);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased;background-color:var(--bg);background-image:radial-gradient(1000px 520px at 82% -12%,var(--glow),transparent 64%),linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:auto,48px 48px,48px 48px;background-attachment:fixed}
button,input{font-family:inherit}
button{-webkit-tap-highlight-color:transparent}
:where(a,button,[tabindex]):focus-visible{outline:2px solid var(--accent);outline-offset:2px}
::selection{background:var(--accent);color:var(--on-accent)}
a{color:var(--accent)}
[hidden]{display:none!important}
.icon{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;vertical-align:middle}
.icon-fill{fill:currentColor;stroke:none}
.skip-link{position:fixed;left:16px;top:-80px;z-index:300;padding:10px 14px;border-radius:10px;background:var(--ink);color:var(--bg);font-size:13px;font-weight:600;text-decoration:none;transition:top .16s ease}
.skip-link:focus{top:12px}
.page{display:flex;flex-direction:column;justify-content:center;gap:16px;width:100%;max-width:1120px;min-height:100vh;margin:0 auto;padding:16px 20px 26px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;max-width:460px;min-height:44px;margin:0 auto}
.brand{display:inline-flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;min-width:0}
.brand-mark{position:relative;display:grid;place-items:center;width:34px;height:34px;flex:none;border-radius:10px;background:var(--brand-bg);color:var(--brand-fg);overflow:hidden}
.brand-mark::after{content:"";position:absolute;right:-7px;top:-7px;width:16px;height:16px;border-radius:50%;background:var(--accent);opacity:.9}
.brand-mark svg{position:relative;z-index:1;width:21px;height:21px;display:block}
.brand-word{font-family:var(--mono);font-size:16.5px;font-weight:700;letter-spacing:-.03em;line-height:1;white-space:nowrap}
.brand-word em{font-style:normal;font-weight:600;color:var(--accent)}
.top-actions{display:flex;align-items:center;gap:8px}
.icon-link{display:grid;place-items:center;width:40px;height:40px;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--muted);text-decoration:none;transition:background .15s ease,color .15s ease,border-color .15s ease}
.icon-link:hover{border-color:var(--line-strong);background:var(--surface-2);color:var(--ink)}
.icon-link .icon{width:17px;height:17px}
.theme-toggle{display:inline-flex;align-items:center;gap:7px;height:40px;padding:0 13px 0 11px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink-2);font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.theme-toggle:hover{border-color:var(--line-strong);background:var(--surface-2);color:var(--ink)}
.theme-toggle .icon{width:17px;height:17px}
.theme-toggle .icon-sun{display:none}
html[data-theme="dark"] .theme-toggle .icon-sun{display:block}
html[data-theme="dark"] .theme-toggle .icon-moon{display:none}
.card{width:100%;max-width:460px;margin:0 auto;padding:34px 32px 24px;border:1px solid var(--line);border-radius:24px;background:var(--surface);box-shadow:var(--shadow)}
.eyebrow{display:flex;align-items:center;gap:8px;margin-bottom:14px;color:var(--accent);font-family:var(--mono);font-size:10.5px;font-weight:650;letter-spacing:.16em;line-height:1;text-transform:uppercase}
.eyebrow::before{content:"";width:18px;height:1.5px;border-radius:2px;background:currentColor}
.card h1{margin:0 0 8px;font-size:29px;font-weight:750;line-height:1.22;letter-spacing:-.03em;color:var(--ink)}
.lede{margin:0 0 24px;color:var(--muted);font-size:14px;line-height:1.65}
.field-label{display:block;margin-bottom:8px;color:var(--ink-2);font-size:13px;font-weight:650}
.input-shell{position:relative}
.input-shell .field-icon{position:absolute;left:15px;top:50%;width:18px;height:18px;color:var(--faint);transform:translateY(-50%);pointer-events:none;transition:color .15s ease}
.input-shell input{display:block;width:100%;height:52px;padding:0 52px 0 44px;border:1px solid var(--line-strong);border-radius:13px;background:var(--surface-2);color:var(--ink);font-size:15px;outline:none;transition:border-color .15s ease,background .15s ease,box-shadow .15s ease}
.input-shell input::placeholder{color:var(--faint)}
.input-shell input:hover{border-color:var(--muted)}
.input-shell input:focus{border-color:var(--accent);background:var(--surface);box-shadow:0 0 0 4px var(--accent-soft)}
.input-shell:focus-within .field-icon{color:var(--accent)}
.input-shell.is-invalid input{border-color:var(--danger);box-shadow:0 0 0 4px var(--danger-soft)}
.input-shell.is-invalid .field-icon{color:var(--danger-text)}
.input-action{position:absolute;right:6px;top:50%;display:grid;place-items:center;width:40px;height:40px;padding:0;border:0;border-radius:10px;background:transparent;color:var(--muted);cursor:pointer;transform:translateY(-50%);transition:background .15s ease,color .15s ease}
.input-action:hover{background:var(--surface-3);color:var(--ink)}
.input-action .icon{width:18px;height:18px}
.input-action .icon-eye-off{display:none}
.input-action.is-visible .icon-eye{display:none}
.input-action.is-visible .icon-eye-off{display:block}
.form-error{display:flex;align-items:flex-start;gap:7px;margin-top:10px;color:var(--danger-text);font-size:12.5px;line-height:1.5}
.form-error .icon{width:15px;height:15px;margin-top:1.5px}
.btn-auth{display:inline-flex;align-items:center;justify-content:center;gap:9px;width:100%;height:52px;margin-top:18px;padding:0 18px;border:0;border-radius:13px;background:var(--accent);color:var(--on-accent);font-size:15px;font-weight:650;line-height:1;cursor:pointer;box-shadow:0 12px 26px -14px var(--accent-glow);transition:background .15s ease,transform .15s ease,box-shadow .15s ease,opacity .15s ease}
.btn-auth:hover:not(:disabled){background:var(--accent-strong);transform:translateY(-1px)}
.btn-auth:active:not(:disabled){transform:translateY(0)}
.btn-auth:disabled{opacity:.78;cursor:progress}
.btn-auth .arrow{width:18px;height:18px;transition:transform .15s ease}
.btn-auth:hover:not(:disabled) .arrow{transform:translateX(3px)}
.btn-auth .spinner,.btn-auth.is-loading .arrow{display:none}
.btn-auth.is-loading .spinner{display:inline-block}
.spinner{display:inline-block;width:16px;height:16px;flex:none;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:spin .75s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin:22px 0 0;color:var(--faint);font-size:11.5px;line-height:1.5}
.foot-lock{display:inline-flex;align-items:center;gap:5px}
.foot-lock .icon{width:13px;height:13px}
.foot-link{display:inline-flex;align-items:center;gap:5px;color:var(--muted);font-weight:600;text-decoration:none}
.foot-link:hover{color:var(--ink);text-decoration:underline;text-underline-offset:3px}
.foot-link .icon{width:14px;height:14px}
@media (max-width:560px){
.page{padding:12px 14px 20px;gap:12px}
.card{padding:26px 20px 20px;border-radius:20px}
.card h1{font-size:25px}
.input-shell input{height:50px;padding-left:42px;font-size:16px}
.btn-auth{height:50px;margin-top:16px}
}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
}
</style>
</head>
<body>

<a class="skip-link" href="#login-form">跳到登录表单</a>

<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">
    <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></symbol>
    <symbol id="i-moon" viewBox="0 0 24 24"><path d="M20.5 13.2A8.6 8.6 0 1 1 10.8 3.5a7 7 0 0 0 9.7 9.7z"/></symbol>
    <symbol id="i-lock" viewBox="0 0 24 24"><rect x="4" y="10.5" width="16" height="10.5" rx="2.2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><path d="M12 14.8v2.4"/></symbol>
    <symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></symbol>
    <symbol id="i-eye-off" viewBox="0 0 24 24"><path d="m3.5 3.5 17 17"/><path d="M10.6 5.7A10.9 10.9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17.3 17.3 0 0 1-3.2 4.1"/><path d="M6.7 6.8C4 8.8 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.5 4.8-1.3"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></symbol>
    <symbol id="i-arrow-right" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></symbol>
    <symbol id="i-github" viewBox="0 0 24 24"><path d="M12 .8C5.7.8.6 5.9.6 12.2c0 5 3.3 9.3 7.8 10.8.6.1.8-.2.8-.6v-2.1c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.7 1.2 3.3.9.1-.7.4-1.2.7-1.5-2.5-.3-5.2-1.3-5.2-5.6 0-1.2.4-2.2 1.1-3-.1-.3-.5-1.4.1-3 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.7.1 3 .7.8 1.1 1.8 1.1 3 0 4.3-2.7 5.3-5.2 5.6.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6a11.4 11.4 0 0 0 7.8-10.8C23.4 5.9 18.3.8 12 .8z"/></symbol>
    <symbol id="i-arrow-up-right" viewBox="0 0 24 24"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></symbol>
    <symbol id="i-alert-circle" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.2"/><path d="M12 16.3h.01"/></symbol>
    <symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 21.5s7.8-3.6 7.8-9.8V5.2L12 2.2 4.2 5.2v6.5c0 6.2 7.8 9.8 7.8 9.8z"/><path d="m8.7 11.9 2.3 2.3 4.4-4.6"/></symbol>
</svg>

<div class="page">
    <header class="top">
        <a class="brand" href="/" aria-label="WARP.yaml 登录页">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M4.5 8.5 8 16l4-7 4 7 3.5-7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </span>
            <span class="brand-word">WARP<em>.yaml</em></span>
        </a>
        <div class="top-actions">
            <a class="icon-link" href="https://github.com/CMToolbox/Warp.yaml" target="_blank" rel="noopener noreferrer" aria-label="项目源码（GitHub，新窗口打开）" title="项目源码（GitHub）">
                <svg class="icon icon-fill" aria-hidden="true"><use href="#i-github"></use></svg>
            </a>
            <button class="theme-toggle" type="button" data-theme-toggle aria-label="切换到夜间模式" title="切换到夜间模式">
                <svg class="icon icon-moon" aria-hidden="true"><use href="#i-moon"></use></svg>
                <svg class="icon icon-sun" aria-hidden="true"><use href="#i-sun"></use></svg>
                <span class="theme-label" data-theme-label>夜间模式</span>
            </button>
        </div>
    </header>

    <main class="card">
        <div class="eyebrow">Admin Access</div>
        <h1>管理员登录</h1>
        <p class="lede">输入管理员密码，进入订阅控制台。</p>

        <form id="login-form" novalidate>
            <label class="field-label" for="password">管理员密码</label>
            <div class="input-shell" id="password-shell">
                <svg class="icon field-icon" aria-hidden="true"><use href="#i-lock"></use></svg>
                <input id="password" name="password" type="password" autocomplete="current-password"
                       placeholder="请输入管理员密码" required aria-describedby="login-error">
                <button class="input-action" id="toggle-password" type="button"
                        aria-label="显示密码" aria-pressed="false" title="显示密码">
                    <svg class="icon icon-eye" aria-hidden="true"><use href="#i-eye"></use></svg>
                    <svg class="icon icon-eye-off" aria-hidden="true"><use href="#i-eye-off"></use></svg>
                </button>
            </div>

            <div class="form-error" id="login-error" role="alert" hidden>
                <svg class="icon" aria-hidden="true"><use href="#i-alert-circle"></use></svg>
                <span id="login-error-text"></span>
            </div>

            <button class="btn-auth" id="login-btn" type="submit">
                <span class="spinner" aria-hidden="true"></span>
                <span id="login-btn-text">登录并进入面板</span>
                <svg class="icon arrow" aria-hidden="true"><use href="#i-arrow-right"></use></svg>
            </button>
        </form>

        <p class="foot">
            <span class="foot-lock">
                <svg class="icon" aria-hidden="true"><use href="#i-shield"></use></svg>
                仅限管理员访问
            </span>
            <a class="foot-link" href="https://github.com/CMToolbox/Warp.yaml" target="_blank" rel="noopener noreferrer">
                <svg class="icon icon-fill" aria-hidden="true"><use href="#i-github"></use></svg>
                <span>项目源码</span>
                <svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg>
            </a>
        </p>
    </main>
</div>

</body>
</html>`;
}

/* ============================================================================
 * 14. 接口实现
 * ========================================================================== */

async function handleLogin(request, env, host, ua) {
    if (request.method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const failKey = `${KV_AUTH_FAIL}${ip}`;

    // 防爆破：先看失败次数
    let fails = 0;
    try { fails = Number(await env.KV.get(failKey)) || 0; } catch { fails = 0; }
    if (fails >= LOGIN_FAIL_LIMIT) {
        return json({ ok: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
    }

    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    const password = payload && typeof payload.password === "string" ? payload.password : "";

    const expect = authKey(env, host, ua);
    const candidate = md5(password + host + ua);
    if (!password || !safeEqual(candidate, expect)) {
        try { await env.KV.put(failKey, String(fails + 1), { expirationTtl: LOGIN_FAIL_TTL }); } catch { /* 忽略 */ }
        return json({ ok: false, error: "密码错误" }, 401);
    }

    try { await env.KV.delete(failKey); } catch { /* 忽略 */ }
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie(expect, COOKIE_MAX_AGE));
    return new Response(JSON.stringify({ ok: true, key: expect }), { status: 200, headers });
}

function handleLogout() {
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie("", 0));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function handleStatus(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    const masked = maskToken(token);
    return json({
        ok: true,
        initialized: !!(wg && masque),
        kv: !!(env && env.KV),
        admin: !!(env && env.ADMIN),
        rawBase: rawBase(env),
        subTokenMasked: masked,
        subUrlMasked: `${url.origin}/sub?token=${masked}`,
        wg: wgSummary(wg),
        masque: masqueSummary(masque),
        proxySources: PROXY_SRC.slice(),
        checkDefaults: {
            concurrency: num(env.CHECK_CONCURRENCY, 12),
            timeout: num(env.CHECK_TIMEOUT_MS, 8000),
        },
    });
}

async function handleSubToken(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}` });
}

async function handleSubTokenReset(env, url, host, ua) {
    // 先取当前记录，确保新 token 与旧值不同（同一毫秒内连续重置也成立）
    const previous = await readSubTokenRecord(env);
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    const token = next.token;
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}` });
}

async function handleKeys(env) {
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    return json({ ok: true, wg: wg || null, masque: masque || null });
}

async function handleSub(env, url) {
    if (!env || !env.KV) return subNotFound();
    // 必须先出现非空的 token 参数，才允许读取 KV，避免被爬虫爆破 KV 空间
    if (!url.searchParams.has("token")) return subNotFound();
    const token = url.searchParams.get("token") || "";
    if (!token) return subNotFound();
    const stored = await readSubToken(env);
    if (!stored || !safeEqual(token, stored)) return subNotFound();

    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    if (!wg || !masque) return subNotFound();

    let body = "";
    try {
        body = 生成完整配置(wg, masque);
    } catch {
        // 凭证损坏同样不给提示，避免暴露内部状态
        return subNotFound();
    }
    return new Response(body, {
        status: 200,
        headers: {
            "content-type": "application/x-yaml; charset=utf-8",
            "content-disposition": 'attachment; filename="Warp.yaml"',
            "Profile-web-page-url": url.protocol + "//" + url.host,
            "Cache-Control": "no-store",
            "profile-update-interval": "24",
        },
    });
}

/* ============================================================================
 * 15. 路由总入口
 * ========================================================================== */

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const pathname = url.pathname;
        const host = url.hostname;
        const ua = requestUa(request);
        const method = request.method.toUpperCase();

        try {
            /* ---- 订阅：唯一免鉴权但需要 token ---- */
            if (pathname === "/sub") {
                if (method !== "GET" && method !== "HEAD") return subNotFound();
                return await handleSub(env, url);
            }

            /* ---- 登录页 / ---- */
            if (pathname === "/" || pathname === "/index.html") {
                if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
                const base = rawBase(env);
                try {
                    const r = await fetch(`${base}/login.html`, { cf: { cacheEverything: true, cacheTtl: 300 } });
                    if (r.ok) {
                        const body = await r.text();
                        return new Response(method === "HEAD" ? null : body, {
                            status: 200,
                            headers: {
                                "content-type": "text/html; charset=utf-8",
                                "cache-control": "public, max-age=60",
                            },
                        });
                    }
                } catch { /* 上游不可达 -> 用内置页 */ }
                const fallback = fallbackLoginHtml();
                return new Response(method === "HEAD" ? null : fallback, { status: 200, headers: HTML_HEADERS });
            }

            /* ---- /admin：先鉴权，再重定向到 /admin/ ---- */
            if (pathname === "/admin" || pathname.startsWith("/admin/")) {
                if (!env || !env.ADMIN) return text("未配置 ADMIN", 503);
                if (!requireAuth(request, env, host, ua)) {
                    const accept = request.headers.get("accept") || "";
                    if (accept.includes("text/html")) {
                        return new Response(null, { status: 302, headers: { location: "/" } });
                    }
                    return text("未授权", 401);
                }
                if (pathname === "/admin") {
                    return new Response(null, { status: 301, headers: { location: "/admin/" } });
                }
                return await serveAdminAsset(env, url);
            }

            /* ---- /api 前缀 ---- */
            if (pathname === "/api" || pathname.startsWith("/api/")) {
                if (!env || !env.ADMIN) return json({ ok: false, error: "未配置 ADMIN" }, 503);
                if (!env.KV) return json({ ok: false, error: "未绑定 KV 命名空间" }, 500);

                if (pathname === "/api/login") {
                    return await handleLogin(request, env, host, ua);
                }

                if (!requireAuth(request, env, host, ua)) {
                    return json({ ok: false, error: "未授权" }, 401);
                }

                if (pathname === "/api/logout") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return handleLogout();
                }
                if (pathname === "/api/status") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleStatus(env, url, host, ua);
                }
                if (pathname === "/api/subtoken") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleSubToken(env, url, host, ua);
                }
                if (pathname === "/api/subtoken/reset") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleSubTokenReset(env, url, host, ua);
                }
                if (pathname === "/api/proxies") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleProxies(env, url);
                }
                if (pathname === "/api/check") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleCheck(env, request);
                }
                if (pathname === "/api/reg") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleReg(env, request);
                }
                if (pathname === "/api/keys") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleKeys(env);
                }
                return json({ ok: false, error: "未知接口" }, 404);
            }

            /* ---- 其余 ---- */
            return text("Not Found", 404);
        } catch (e) {
            if (e && e.code === "RATE_LIMITED") {
                return json({ ok: false, error: errText(e), hint: CPU_HINT }, 429);
            }
            return json({ ok: false, error: `内部错误：${errText(e)}` }, 500);
        }
    },
};

// 供本机自检脚本复用（不参与线上路由）
export {
    md5,
    parseProxyAddress,
    生成完整配置,
    renderMihomoConfig,
    checkOne,
    safeEqual,
    // 节点生成与端点解析：供自检脚本直接验证 IP / 端口导入能力
    GetAmneziaWG,
    GetMASQUEH3,
    GetMASQUEH2,
    parseEndpoint,
};
