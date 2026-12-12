/* =============================================================================
 * WARP 订阅生成器 — 管理面板逻辑（原生 JS，无框架、无 CDN）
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
        redirected: false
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
        wgAddress: $("wg-address"),
        wgSource: $("wg-source"),
        wgTs: $("wg-ts"),
        masqueDevice: $("masque-device"),
        masqueServer: $("masque-server"),
        masqueAddress: $("masque-address"),
        masqueTs: $("masque-ts"),
        btnInit: $("btn-init"),
        btnReinit: $("btn-reinit"),

        subUrl: $("sub-url"),
        subTokenMasked: $("sub-token-masked"),
        btnCopy: $("btn-copy"),
        btnOpen: $("btn-open"),
        btnResetToken: $("btn-reset-token"),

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

        var wg = body && body.wg ? body.wg : null;
        if (wg) {
            setText(el.wgDevice, wg.deviceId || "—", false);
            setText(el.wgAddress, wg.addressV4 || "—", false);
            setText(el.wgSource, wg.source || "—", false);
            setText(el.wgTs, fmtTs(wg.ts), false);
        } else {
            setText(el.wgDevice, "未注册", true);
            setText(el.wgAddress, "未注册", true);
            setText(el.wgSource, "未注册", true);
            setText(el.wgTs, "未注册", true);
        }

        var masque = body && body.masque ? body.masque : null;
        if (masque) {
            setText(el.masqueDevice, masque.deviceId || "—", false);
            setText(el.masqueServer, masque.serverV4 || "—", false);
            setText(el.masqueAddress, masque.addressV4 || "—", false);
            setText(el.masqueTs, fmtTs(masque.ts), false);
        } else {
            setText(el.masqueDevice, "未注册", true);
            setText(el.masqueServer, "未注册", true);
            setText(el.masqueAddress, "未注册", true);
            setText(el.masqueTs, "未注册", true);
        }

        el.subTokenMasked.textContent = (body && body.subTokenMasked) || "--";

        // 只有两段凭证都齐了才禁用「初始化」；缺一段时要允许用它补齐
        el.btnInit.disabled = !!(wg && masque);
    }

    async function loadStatus(quiet) {
        var r = await api("/api/status");
        if (!r.ok) {
            log("读取状态失败：" + errOf(r), "err");
            return null;
        }
        renderStatus(r.body);
        if (!quiet) {
            log("状态已刷新：initialized=" + (r.body && r.body.initialized ? "true" : "false")
                + "，rawBase=" + ((r.body && r.body.rawBase) || "-"));
        }
        return r.body;
    }

    async function loadSubToken() {
        var r = await api("/api/subtoken");
        if (!r.ok) {
            log("读取订阅 token 失败：" + errOf(r), "err");
            return;
        }
        state.subUrl = (r.body && r.body.subUrl) || "";
        el.subUrl.value = state.subUrl;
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
            el.btnReinit.disabled = false;
        }
    }

    async function onInit() {
        var s = state.status || {};
        var stages = [];
        if (!s.wg) stages.push("wg");
        if (!s.masque) stages.push("masque");
        if (!stages.length) {
            log("凭证已齐全，如需刷新额度请点「再次初始化」", "info");
            return;
        }
        el.btnInit.disabled = true;
        el.btnReinit.disabled = true;
        try {
            await autoInit(stages, "初始化");
        } finally {
            el.btnInit.disabled = false;
            el.btnReinit.disabled = false;
            await loadStatus(true);
        }
    }

    async function onReinit() {
        var ok = window.confirm(
            "再次初始化会重新注册设备凭证，旧凭证将被覆盖，已导入的客户端需要重新拉取订阅。\n\n"
            + "会先自动探测可用代理，可能需要几十秒。\n\n确定继续？");
        if (!ok) return;

        el.btnInit.disabled = true;
        el.btnReinit.disabled = true;
        try {
            await autoInit(["wg", "masque"], "再次初始化");
        } finally {
            el.btnInit.disabled = false;
            el.btnReinit.disabled = false;
            await loadStatus(true);
        }
    }

    /* ------------------------------ 订阅相关 ------------------------------ */

    async function onResetToken() {
        var ok = window.confirm(
            "重置后旧订阅链接会立即失效，所有已导入的客户端都拉不到配置。\n\n确定重置？");
        if (!ok) return;

        el.btnResetToken.disabled = true;
        try {
            var r = await api("/api/subtoken/reset", { method: "POST" });
            if (!r.ok) {
                log("重置订阅 token 失败：" + errOf(r), "err");
                return;
            }
            state.subUrl = (r.body && r.body.subUrl) || "";
            el.subUrl.value = state.subUrl;
            log("订阅 token 已重置，新地址已写入输入框", "ok");
            await loadStatus(true);
        } finally {
            el.btnResetToken.disabled = false;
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
        el.btnReinit.addEventListener("click", onReinit);
        el.btnResetToken.addEventListener("click", onResetToken);

        el.btnCopy.addEventListener("click", async function () {
            var ok = await copyText(el.subUrl.value || state.subUrl);
            log(ok ? "订阅地址已复制到剪贴板" : "复制失败，请手动选中输入框内容", ok ? "ok" : "err");
        });

        el.btnOpen.addEventListener("click", function () {
            var url = el.subUrl.value || state.subUrl;
            if (!url) {
                log("订阅地址尚未就绪", "err");
                return;
            }
            window.open(url, "_blank", "noopener");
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
                log("凭证不完整，请点击「初始化」注册 WARP 设备", "info");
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
