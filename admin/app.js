/* =============================================================================
 * WARP订阅管理面板 — 管理面板逻辑（原生 JS，无框架、无 CDN）
 *
 * 约定
 *   - 所有请求都带 credentials: "same-origin"，鉴权靠 HttpOnly Cookie。
 *   - 任何接口返回 401 都视为会话失效：提示后跳回登录页。
 *   - 日志统一前缀 [WARP]，最多保留 300 行。
 * ========================================================================== */

(function () {
    "use strict";

    var LOG_MAX = 300;

    var state = {
        status: null,
        subUrl: "",
        redirected: false,
        // 只缓存公钥/私钥两个字段，/api/keys 返回的 token 等敏感字段一律不进内存
        keys: { wg: null, masque: null },
        // 私钥是否明文展开（默认掩码）
        reveal: { wg: false, masque: false }
    };

    /* ------------------------------ DOM 引用 ------------------------------ */

    function $(id) {
        return document.getElementById(id);
    }

    var el = {
        badgeInit: $("badge-init"),
        badgeInitText: $("badge-init-text"),
        btnRefresh: $("btn-refresh"),
        btnLogout: $("btn-logout"),

        wgDevice: $("wg-device"),
        wgTs: $("wg-ts"),
        wgState: $("wg-state"),
        wgPub: $("wg-pub"),
        wgPriv: $("wg-priv"),
        wgPubCopy: $("wg-pub-copy"),
        wgPrivCopy: $("wg-priv-copy"),
        wgPrivToggle: $("wg-priv-toggle"),
        masqueDevice: $("masque-device"),
        masqueTs: $("masque-ts"),
        masqueState: $("masque-state"),
        masquePub: $("masque-pub"),
        masquePriv: $("masque-priv"),
        masquePubCopy: $("masque-pub-copy"),
        masquePrivCopy: $("masque-priv-copy"),
        masquePrivToggle: $("masque-priv-toggle"),
        btnInit: $("btn-init"),

        subUrl: $("sub-url"),
        subQr: $("sub-qr"),
        subQrBox: $("sub-qr-box"),
        btnCopy: $("btn-copy"),
        btnClash: $("btn-clash"),
        btnResetSub: $("btn-reset-sub"),

        initProgress: $("init-progress"),

        logBox: $("log-box"),
        btnLogClear: $("btn-log-clear"),
        btnLogCopy: $("btn-log-copy")
    };

    /* ------------------------------ 日志 ------------------------------ */

    function pad2(n) {
        return n < 10 ? "0" + n : String(n);
    }

    function clockText() {
        var d = new Date();
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    }

    /**
     * 追加一行日志。
     * @param {string} msg 内容
     * @param {"info"|"ok"|"err"} level 级别（仅影响颜色）
     */
    function log(msg, level) {
        var row = document.createElement("div");

        var time = document.createElement("span");
        time.className = "log-time";
        time.textContent = "[" + clockText() + "] ";

        var body = document.createElement("span");
        if (level === "err") body.className = "log-err";
        else if (level === "ok") body.className = "log-ok";
        body.textContent = "[WARP] " + msg;

        row.appendChild(time);
        row.appendChild(body);
        el.logBox.appendChild(row);

        while (el.logBox.childNodes.length > LOG_MAX) {
            el.logBox.removeChild(el.logBox.firstChild);
        }
        el.logBox.scrollTop = el.logBox.scrollHeight;
    }

    /* ------------------------------ 网络层 ------------------------------ */

    function sessionExpired() {
        if (state.redirected) return;
        state.redirected = true;
        log("会话已失效，请重新登录", "err");
        window.setTimeout(function () {
            location.replace("/");
        }, 900);
    }

    /**
     * 统一请求封装。
     * @param {string} path 接口路径
     * @param {{method?: string, body?: object}} [options]
     * @returns {Promise<{status: number, ok: boolean, body: any}>}
     */
    async function api(path, options) {
        var opts = options || {};
        var init = {
            method: opts.method || "GET",
            credentials: "same-origin",
            headers: {}
        };
        if (opts.body !== undefined) {
            init.headers["content-type"] = "application/json";
            init.body = JSON.stringify(opts.body);
        }

        var res;
        try {
            res = await fetch(path, init);
        } catch (e) {
            throw new Error("网络请求失败：" + (e && e.message ? e.message : e));
        }

        var body = null;
        try {
            body = await res.json();
        } catch (e) {
            body = null;
        }

        if (res.status === 401) sessionExpired();

        return { status: res.status, ok: res.status >= 200 && res.status < 300, body: body };
    }

    function errOf(r) {
        if (r && r.body && r.body.error) return r.body.error;
        return "HTTP " + (r ? r.status : "?");
    }

    /* ------------------------------ 小工具 ------------------------------ */

    function fmtTs(ms) {
        var n = Number(ms);
        if (!n) return "—";
        try {
            return new Date(n).toLocaleString("zh-CN", { hour12: false });
        } catch (e) {
            return String(n);
        }
    }

    function setText(node, value, muted) {
        node.textContent = value;
        if (muted) node.classList.add("muted");
        else node.classList.remove("muted");
    }

    /**
     * 密钥掩码：保留少量首尾字符便于用户核对，中段一律遮蔽。
     * 长度不足 12 时连首尾都不露出，避免整串被拼出来。
     * @param {string} k 明文密钥
     * @returns {string}
     */
    function maskKey(k) {
        if (typeof k !== "string" || !k || k.length < 12) return "••••••••";
        return k.slice(0, 6) + "••••••••" + k.slice(k.length - 4);
    }

    /**
     * 复制文本：优先 clipboard API，失败回退 select + execCommand。
     * @param {string} textValue
     * @returns {Promise<boolean>}
     */
    async function copyText(textValue) {
        if (!textValue) return false;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(textValue);
                return true;
            }
        } catch (e) {
            /* 落到下面的回退分支 */
        }
        try {
            var ta = document.createElement("textarea");
            ta.value = textValue;
            ta.setAttribute("readonly", "readonly");
            ta.style.position = "fixed";
            ta.style.top = "-1000px";
            ta.style.left = "-1000px";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            ta.setSelectionRange(0, textValue.length);
            var ok = document.execCommand("copy");
            document.body.removeChild(ta);
            return !!ok;
        } catch (e) {
            return false;
        }
    }

    /* ------------------------------ 状态渲染 ------------------------------ */

    /**
     * 渲染某段凭证的公钥/私钥单元格与配套按钮显隐。
     * 无密钥时单元格降级为「未注册」并隐藏按钮，避免用户点到空内容。
     * @param {"wg"|"masque"} stage 阶段名
     */
    function renderKeys(stage) {
        var isWg = stage === "wg";
        var item = state.keys ? state.keys[stage] : null;
        var hasKey = !!(item && (item.publicKey || item.privateKey));

        var pubCell = isWg ? el.wgPub : el.masquePub;
        var privCell = isWg ? el.wgPriv : el.masquePriv;
        var pubCopy = isWg ? el.wgPubCopy : el.masquePubCopy;
        var privCopy = isWg ? el.wgPrivCopy : el.masquePrivCopy;
        var privToggle = isWg ? el.wgPrivToggle : el.masquePrivToggle;

        if (!hasKey) {
            pubCell.textContent = "未注册";
            pubCell.classList.add("is-empty");
            privCell.textContent = "未注册";
            privCell.classList.add("is-empty");
            pubCopy.hidden = true;
            privCopy.hidden = true;
            privToggle.hidden = true;
            return;
        }

        pubCell.classList.remove("is-empty");
        privCell.classList.remove("is-empty");

        pubCell.textContent = item.publicKey || "—";
        var revealed = !!state.reveal[stage];
        privCell.textContent = revealed ? (item.privateKey || "—") : maskKey(item.privateKey);
        privToggle.textContent = revealed ? "隐藏" : "显示";

        pubCopy.hidden = false;
        privCopy.hidden = false;
        privToggle.hidden = false;
    }

    function renderStatus(body) {
        state.status = body;

        if (body && body.initialized) {
            el.badgeInit.classList.add("is-ok");
            el.badgeInit.classList.remove("is-off");
            el.badgeInitText.textContent = "已初始化";
        } else {
            el.badgeInit.classList.add("is-off");
            el.badgeInit.classList.remove("is-ok");
            el.badgeInitText.textContent = "未初始化";
        }

        // 设备 ID 与注册时间来自脱敏摘要，完整密钥走 /api/keys 单独渲染
        var wg = body && body.wg ? body.wg : null;
        if (wg) {
            setText(el.wgDevice, wg.deviceId || "—", false);
            setText(el.wgTs, fmtTs(wg.ts), false);
        } else {
            setText(el.wgDevice, "未注册", true);
            setText(el.wgTs, "未注册", true);
        }
        el.wgState.textContent = wg ? "已就绪" : "未注册";
        el.wgState.className = "cred-state " + (wg ? "is-ok" : "is-off");

        var masque = body && body.masque ? body.masque : null;
        if (masque) {
            setText(el.masqueDevice, masque.deviceId || "—", false);
            setText(el.masqueTs, fmtTs(masque.ts), false);
        } else {
            setText(el.masqueDevice, "未注册", true);
            setText(el.masqueTs, "未注册", true);
        }
        el.masqueState.textContent = masque ? "已就绪" : "未注册";
        el.masqueState.className = "cred-state " + (masque ? "is-ok" : "is-off");

        // 按钮文案随"KV 是否为空"变化，但永不禁用：齐全时它承担重置入口
        el.btnInit.textContent = (wg || masque) ? "初始化重置" : "初始化注册";
    }

    /**
     * 从 /api/keys 的单段记录里只摘出公钥/私钥。
     * 记录里的 token、deviceId 等一律丢弃：token 属于订阅凭据，不该留在页面内存里。
     * @param {any} rec 接口返回的原始记录
     * @returns {{privateKey: string, publicKey: string}|null}
     */
    function pickKeyPair(rec) {
        if (!rec) return null;
        return {
            privateKey: typeof rec.privateKey === "string" ? rec.privateKey : "",
            publicKey: typeof rec.publicKey === "string" ? rec.publicKey : ""
        };
    }

    /**
     * 读取完整凭证里的公钥/私钥并刷新渲染。
     * 失败只降级为「无密钥」并写日志，不打断状态刷新流程。
     * @returns {Promise<void>}
     */
    async function loadKeys() {
        var r = null;
        try {
            r = await api("/api/keys");
        } catch (e) {
            log("读取凭证密钥失败：" + (e && e.message ? e.message : e), "err");
            state.keys = { wg: null, masque: null };
            state.reveal = { wg: false, masque: false };
            return;
        }

        if (!r.ok) {
            log("读取凭证密钥失败：" + errOf(r), "err");
            state.keys = { wg: null, masque: null };
            state.reveal = { wg: false, masque: false };
            return;
        }

        var body = r.body || {};
        state.keys = {
            wg: pickKeyPair(body.wg),
            masque: pickKeyPair(body.masque)
        };
        // 取到的可能是新私钥（重新注册后），一律回到掩码态
        state.reveal = { wg: false, masque: false };
    }

    async function loadStatus(quiet) {
        var r = await api("/api/status");
        if (!r.ok) {
            log("读取状态失败：" + errOf(r), "err");
            return null;
        }
        renderStatus(r.body);
        // 先清空并按"无密钥"降级渲染，避免刷新瞬间还展示上一轮的旧密钥
        state.keys = { wg: null, masque: null };
        state.reveal = { wg: false, masque: false };
        renderKeys("wg");
        renderKeys("masque");
        // 每次刷新都重新取密钥：注册完成后私钥会变，缓存不能沿用旧值
        await loadKeys();
        renderKeys("wg");
        renderKeys("masque");
        if (!quiet) {
            log("状态已刷新：initialized=" + (r.body && r.body.initialized ? "true" : "false")
                + "，rawBase=" + ((r.body && r.body.rawBase) || "-"));
        }
        return r.body;
    }

    /**
     * 生成并展示订阅链接二维码。
     * 链接只交给 WarpQR 编码，不拼进任何 HTML 属性；失败时清空并隐藏二维码区。
     * @param {string} url 订阅链接
     */
    function renderSubQr(url) {
        if (!el.subQr || !el.subQrBox) return;
        if (!url || !window.WarpQR || typeof window.WarpQR.toSvg !== "function") {
            el.subQrBox.textContent = "";
            el.subQr.hidden = true;
            return;
        }
        try {
            var svg = window.WarpQR.toSvg(url);
            el.subQrBox.innerHTML = svg;
            el.subQr.hidden = false;
        } catch (e) {
            el.subQrBox.textContent = "";
            el.subQr.hidden = true;
            log("生成二维码失败：" + (e && e.message ? e.message : e), "err");
        }
    }

    async function loadSubToken() {
        var r = await api("/api/subtoken");
        if (!r.ok) {
            log("读取订阅链接失败：" + errOf(r), "err");
            return;
        }
        state.subUrl = (r.body && r.body.subUrl) || "";
        el.subUrl.value = state.subUrl;
        renderSubQr(state.subUrl);
    }

    /* ------------------------------ 凭证注册 ------------------------------ */

    var PROXY_SCAN_LIMIT = 400;   // 一次最多拉多少候选
    var PROBE_CONCURRENCY = 6;    // 浏览器侧并发（同域默认 6 连接）
    var PROBE_NEED = 6;           // 凑够几个可用代理就停止探测
    var PROBE_TIMEOUT_MS = 6000;  // 单条探测超时

    /** 升序比较器：按单项延迟排序可用代理。 */
    function byMs(a, b) {
        return a.ms - b.ms;
    }

    /**
     * 限制并发的批量映射（本文件内自实现，绝不全量 Promise.all）。
     * 结果顺序与输入一致；worker 抛错会向上冒泡。
     * @param {any[]} items 输入数组
     * @param {number} limit 并发上限
     * @param {Function} worker 处理函数 (item, index) => Promise<any>
     * @returns {Promise<any[]>}
     */
    async function mapLimit(items, limit, worker) {
        var out = new Array(items.length);
        if (!items.length) return out;
        var n = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
        var cursor = 0;
        var runners = [];
        for (var i = 0; i < n; i++) {
            runners.push((async function () {
                for (;;) {
                    var cur = cursor++;
                    if (cur >= items.length) return;
                    out[cur] = await worker(items[cur], cur);
                }
            })());
        }
        await Promise.all(runners);
        return out;
    }

    /**
     * 拉取代理列表并在浏览器侧逐条探测，凑够 PROBE_NEED 个可用代理即停止。
     * 每次探测都是独立的 POST /api/check（约 1 条 Worker 子请求），
     * 因此不会吃掉 Worker 单次调用 50 条子请求的配额。
     * @returns {Promise<string[]>} 按延迟升序的可用代理链接
     */
    async function findProxies() {
        el.initProgress.textContent = "正在获取代理列表...";
        var r = await api("/api/proxies?limit=" + PROXY_SCAN_LIMIT);
        if (r.status === 401) throw new Error("会话已失效，请重新登录");
        if (!r.ok) throw new Error("代理列表获取失败：" + errOf(r));

        var list = (r.body && r.body.list) || [];
        if (!list.length) throw new Error("代理列表为空");

        var total = list.length;
        var done = 0;
        var found = [];
        var stopped = false;
        log("已获取 " + total + " 个候选代理，开始逐条探测（并发 " + PROBE_CONCURRENCY
            + "，凑够 " + PROBE_NEED + " 个可用即停止）");

        await mapLimit(list, PROBE_CONCURRENCY, async function (link) {
            if (stopped) return;

            var res = await api("/api/check", {
                method: "POST",
                body: { proxies: [link], mode: "connect", timeout: PROBE_TIMEOUT_MS }
            });
            done += 1;

            // 会话失效必须整体中断，由 autoInit 统一提示
            if (res.status === 401) throw new Error("会话已失效，请重新登录");

            if (!res.ok) {
                log("代理探测请求失败：" + errOf(res), "err");
            } else {
                var item = res.body && res.body.results ? res.body.results[0] : null;
                if (item && item.ok) {
                    found.push({
                        link: item.link || link,
                        ms: Number(item.ms) || 0,
                        type: item.type || "",
                        host: item.host || "",
                        port: item.port || 0
                    });
                    log("可用代理 " + (item.link || link) + " " + (item.ms || 0) + "ms", "ok");
                    if (found.length >= PROBE_NEED) stopped = true;
                }
            }

            el.initProgress.textContent = "代理探测 " + done + "/" + total + "，可用 " + found.length;
        });

        if (!found.length) {
            throw new Error("未找到可用代理（已探测 " + done + " 条），请稍后重试");
        }

        found.sort(byMs);
        return found.map(function (x) {
            return x.link;
        });
    }

    /**
     * 分阶段注册：先 wg 再 masque，每阶段完成即刷新状态并写日志。
     * @param {string[]} stages 需要执行的阶段
     * @param {string[]} proxies 候选代理链接（空数组表示用内置池）
     * @param {string} label 日志标签
     */
    async function runRegister(stages, proxies, label) {
        if (!stages.length) {
            log(label + "：无需注册任何阶段", "info");
            return;
        }

        var allOk = true;
        for (var i = 0; i < stages.length; i++) {
            var stage = stages[i];
            el.initProgress.textContent = "注册中（" + stage + "），正在尝试可用代理...";
            log(label + "：开始注册阶段 " + stage
                + (proxies.length ? "，候选代理 " + proxies.length + " 个" : "，使用内置代理池"));

            var r;
            try {
                r = await api("/api/reg", {
                    method: "POST",
                    body: { stage: stage, proxies: proxies }
                });
            } catch (e) {
                allOk = false;
                log("注册阶段 " + stage + " 请求失败：" + (e && e.message ? e.message : e), "err");
                el.initProgress.textContent = "阶段 " + stage + " 请求失败";
                continue;
            }

            if (r.ok) {
                var b = r.body || {};
                var summary = stage === "wg" ? b.wg : b.masque;
                log("阶段 " + stage + " 成功：deviceId=" + ((summary && summary.deviceId) || "?")
                    + "，尝试代理 " + (b.tried || 0) + " 个，耗时 " + (b.elapsed || 0) + "ms", "ok");
                if (b.partial && b.errors) {
                    allOk = false;
                    for (var k = 0; k < b.errors.length; k++) {
                        log("部分失败[" + b.errors[k].stage + "]：" + b.errors[k].message, "err");
                    }
                }
            } else {
                allOk = false;
                log("阶段 " + stage + " 失败：" + errOf(r), "err");
                if (r.body && r.body.hint) log("提示：" + r.body.hint, "err");
                if (r.body && r.body.tries && r.body.tries.length) {
                    for (var t = 0; t < r.body.tries.length; t++) {
                        log("尝试记录：" + r.body.tries[t], "err");
                    }
                }
            }

            await loadStatus(true);
            el.initProgress.textContent = "阶段 " + stage + " 结束";
        }

        await loadStatus(true);
        el.initProgress.textContent = allOk ? "注册流程完成" : "注册流程结束（存在失败阶段，详见日志）";
        log(label + "：流程结束", allOk ? "ok" : "err");
    }

    /**
     * 初始化总流程：取代理列表 → 浏览器侧逐条探测 → 整批交给 /api/reg。
     * 任何失败（含 401 会话失效、无可用代理）都只写日志与进度，不再调 /api/reg。
     * @param {string[]} stages 需要注册的阶段
     * @param {string} label 日志标签
     */
    async function autoInit(stages, label) {
        el.initProgress.textContent = "正在获取代理列表...";
        log(label + "：开始获取代理列表");
        try {
            var proxies = await findProxies();
            el.initProgress.textContent = "已获得 " + proxies.length + " 个可用代理，开始注册...";
            await runRegister(stages, proxies, label);
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            log(label + " 中断：" + msg, "err");
            el.initProgress.textContent = "初始化失败：" + msg;
        } finally {
            el.btnInit.disabled = false;
        }
    }

    /**
     * 单一入口按钮：缺哪段补哪段；两段齐全时转为「初始化重置」。
     * 重置会覆盖旧凭证，因此齐全时必须先确认。
     */
    async function onInit() {
        // 状态未知时不能按"两段都缺"直接去注册：先补取一次状态，仍拿不到就只提示
        if (!state.status) {
            try {
                await loadStatus(true);
            } catch (e) {
                /* 网络异常同样按状态未知处理，由下面统一提示 */
            }
        }
        if (!state.status) {
            log("无法读取当前状态，请稍后重试", "err");
            return;
        }

        var s = state.status;
        var stages = [];
        var label = "初始化注册";

        if (s.wg && s.masque) {
            var ok = window.confirm(
                "重新初始化会重新注册设备凭证，旧凭证将被覆盖，已导入的客户端需要重新拉取订阅。\n\n"
                + "会先自动探测可用代理，可能需要几十秒。\n\n确定继续？");
            if (!ok) return;
            stages = ["wg", "masque"];
            label = "初始化重置";
        } else {
            if (!s.wg) stages.push("wg");
            if (!s.masque) stages.push("masque");
        }

        el.btnInit.disabled = true;
        try {
            await autoInit(stages, label);
        } finally {
            el.btnInit.disabled = false;
            await loadStatus(true);
        }
    }

    /* ------------------------------ 凭证密钥交互 ------------------------------ */

    /**
     * 复制某段凭证的公钥或私钥。密钥值只进剪贴板，日志只记动作与结果。
     * @param {"wg"|"masque"} stage 阶段名
     * @param {"pub"|"priv"} which 复制公钥还是私钥
     */
    async function copyKey(stage, which) {
        var item = state.keys ? state.keys[stage] : null;
        var label = (stage === "wg" ? "WireGuard" : "MASQUE") + (which === "pub" ? " 公钥" : " 私钥");
        var value = item ? (which === "pub" ? item.publicKey : item.privateKey) : "";
        if (!value) {
            log("尚未读取到 " + label + "，请先刷新状态", "err");
            return;
        }
        var ok = await copyText(value);
        log(ok ? label + "已复制到剪贴板" : "复制失败，请手动选中文本复制", ok ? "ok" : "err");
    }

    /**
     * 切换某段私钥的明文/掩码显示。
     * @param {"wg"|"masque"} stage 阶段名
     */
    function toggleReveal(stage) {
        state.reveal[stage] = !state.reveal[stage];
        renderKeys(stage);
    }

    /* ------------------------------ 订阅相关 ------------------------------ */

    async function onResetToken() {
        var ok = window.confirm(
            "重置后旧订阅链接会立即失效，所有已导入的客户端都拉不到配置。\n\n确定重置？");
        if (!ok) return;

        el.btnResetSub.disabled = true;
        try {
            var r = await api("/api/subtoken/reset", { method: "POST" });
            if (!r.ok) {
                log("重置订阅链接失败：" + errOf(r), "err");
                return;
            }
            state.subUrl = (r.body && r.body.subUrl) || "";
            el.subUrl.value = state.subUrl;
            renderSubQr(state.subUrl);
            log("订阅链接已重置，新地址已写入输入框", "ok");
            await loadStatus(true);
        } finally {
            el.btnResetSub.disabled = false;
        }
    }

    async function onLogout() {
        try {
            await api("/api/logout", { method: "POST" });
        } catch (e) {
            /* 退出失败也照样跳转，Cookie 由服务端下发清除 */
        }
        state.redirected = true;
        location.replace("/");
    }

    /* ------------------------------ 事件绑定 ------------------------------ */

    function bind() {
        el.btnRefresh.addEventListener("click", async function () {
            el.btnRefresh.disabled = true;
            try {
                await loadStatus(false);
                await loadSubToken();
            } catch (e) {
                log("刷新失败：" + (e && e.message ? e.message : e), "err");
            } finally {
                el.btnRefresh.disabled = false;
            }
        });

        el.btnLogout.addEventListener("click", onLogout);
        el.btnInit.addEventListener("click", onInit);
        el.btnResetSub.addEventListener("click", onResetToken);

        el.wgPubCopy.addEventListener("click", function () {
            copyKey("wg", "pub");
        });
        el.wgPrivCopy.addEventListener("click", function () {
            copyKey("wg", "priv");
        });
        el.wgPrivToggle.addEventListener("click", function () {
            toggleReveal("wg");
        });
        el.masquePubCopy.addEventListener("click", function () {
            copyKey("masque", "pub");
        });
        el.masquePrivCopy.addEventListener("click", function () {
            copyKey("masque", "priv");
        });
        el.masquePrivToggle.addEventListener("click", function () {
            toggleReveal("masque");
        });

        el.btnCopy.addEventListener("click", async function () {
            var ok = await copyText(el.subUrl.value || state.subUrl);
            log(ok ? "订阅链接已复制到剪贴板" : "复制失败，请手动选中输入框内容", ok ? "ok" : "err");
        });

        el.btnClash.addEventListener("click", function () {
            var url = el.subUrl.value || state.subUrl;
            if (!url) {
                log("订阅链接尚未就绪", "err");
                return;
            }
            // 走 clash:// 协议直接唤起客户端导入，不新开标签页
            window.location.href = "clash://install-config?url=" + encodeURIComponent(url);
            log("正在唤起 Clash 导入订阅", "info");
        });

        el.btnLogClear.addEventListener("click", function () {
            while (el.logBox.firstChild) el.logBox.removeChild(el.logBox.firstChild);
            log("日志已清空", "info");
        });

        el.btnLogCopy.addEventListener("click", async function () {
            var ok = await copyText(el.logBox.textContent || "");
            log(ok ? "日志已复制到剪贴板" : "复制日志失败", ok ? "ok" : "err");
        });
    }

    /* ------------------------------ 启动 ------------------------------ */

    async function boot() {
        bind();
        log("管理面板已加载");

        try {
            var body = await loadStatus(false);
            if (body && body.initialized) {
                log("已检测到完整凭证，可直接拉取订阅", "ok");
            } else {
                log("凭证不完整，请点击「初始化注册」注册 WARP 设备", "info");
            }
            await loadSubToken();
        } catch (e) {
            log("初始化面板失败：" + (e && e.message ? e.message : e), "err");
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot);
    } else {
        boot();
    }
})();
