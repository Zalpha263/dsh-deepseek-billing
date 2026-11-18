window.__ModuleLoader__.load({
	id: "dsh-deepseek-billing",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/* dsh-deepseek-billing — Client 半区（手写 __ModuleLoader__ 单文件 bundle）
		 *
		 * 为什么不能拆文件：DSH 的 module loader 把本文件当 CommonJS 工厂执行
		 * （factory(require)），没有相对 import 的解析器；任何 require("./x")
		 * 在宿主里都会变成运行时错误。所以这里的「分模块」只能靠分节与命名函数。
		 *
		 * 分节语义（改动时按职责对号入座，不要再「写到哪算哪」）：
		 *   § 1 常量与格式化 —— 纯值 + 纯函数（token / 金额 / 倒计时 / 点名文案）
		 *   § 2 取数          —— remote 命名空间贡献与调用封装（含 { ok, value } 信封）
		 *   § 3 状态          —— localStorage 缓存、Host 权威副本合并、面板实例状态
		 *   § 4 视图          —— 样式、纯 DOM 原语、骨架、明细 / 表单渲染
		 *   § 5 副作用        —— 轮询与定时器、右侧栏两阶段注册、apply 编排
		 *
		 * 两条硬约束（改这里之前先读）：
		 *   ① 客户端不参与计价：只把 Host 的 summary 格式化上屏；
		 *   ② 轮询必须同时有 in-flight 锁与响应 sessionId 校验（见 § 5 createPoller）。
		 *
		 * 会话 id 由右侧栏标签正文的标准 props 提供（session 作用域槽位），
		 * 不再用 conversation.session.header.utilities 探针 + 全局变量绕行。
		 */
		const React = require("react");

		/* 面板内容用【纯 DOM 构建】（与 file-explorer 同模式）：
		   React root 写入宿主管理的容器时，宿主卸载后会同步执行 el.textContent=''，
		   与 React 异步提交竞争，触发 react-dom 的 removeChild NotFoundError（未捕获
		   异常会打断应用渲染，表现为多标签切换卡死）。纯 DOM 的同步构建/清空无此竞争。 */

		/* ================= § 1 常量与格式化 ================= */
		const PANEL_ID = "deepseek-billing";
		const PANEL_TITLE = "峰谷计费";
		const PANEL_ICON = "💰";
		const LS_PREFIX = "dsh-deepseek-billing.";
		const CACHE_INTERVAL_MS = 5000;
		const TICK_MS = 1000;
		/* Host 侧 state.json 由客户端防抖保存；localStorage 仍是立即写入的缓存。 */
		const HOST_SAVE_DEBOUNCE_MS = 300;
		/* 页脚点名最多列几个模型名：再多会撑爆窄面板，剩下的用「等」收尾。 */
		const MAX_MODEL_NAMES = 3;

		/* 价表单一真源在宿主：客户端从 summary 的 meta.priceModels 拿行与默认价，
		   不再自带一份会漂移的副本。三档 × 峰谷 = 六个独立输入框——缓存命中输入与
		   未命中输入的官方价差约 30 倍，共用一个「输入」价会把命中调用高估。 */
		const PRICE_FIELDS = [
			["peakMissIn", "高峰 · 未命中输入"],
			["peakCacheHitIn", "高峰 · 缓存命中输入"],
			["peakOut", "高峰 · 输出"],
			["valleyMissIn", "闲时 · 未命中输入"],
			["valleyCacheHitIn", "闲时 · 缓存命中输入"],
			["valleyOut", "闲时 · 输出"]
		];
		const PRICE_FIELD_KEYS = PRICE_FIELDS.map(function (f) { return f[0]; });

		/** token 数按千收成 k：面板可用宽度只有 200–420px，原始位数会把明细行挤爆。 */
		function fmtTokens(n) {
			const v = Number(n) || 0;
			return v >= 10000 ? Math.round(v / 1000) + "k" : String(v);
		}
		/** 人民币固定 4 位小数：单次调用常落在小数点后 3–4 位，少一位就被四舍五入成 0。 */
		function fmtCny(v) {
			return "¥" + (Math.round(v * 10000) / 10000).toLocaleString("zh-CN", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
		}
		/** 美元按宿主给的汇率换算并固定 6 位（≈0.0001 元），与 CNY 的展示精度对齐。 */
		function fmtUsd(v, rate) {
			const usd = rate > 0 ? v / rate : 0;
			return "$" + (Math.round(usd * 1000000) / 1000000).toLocaleString("en-US", { minimumFractionDigits: 6, maximumFractionDigits: 6 });
		}
		/** 倒计时 hh:mm:ss；已过换档时刻（宿主尚未刷新）显示 00:00:00 而不是负数。 */
		function fmtHms(msLeft) {
			if (msLeft <= 0) return "00:00:00";
			const s = Math.floor(msLeft / 1000);
			const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
			return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
		}

		/** 明细行的「数字 + tok」后缀（明细卡里出现 8 次，统一在这里带单位）。 */
		function fmtTok(n) { return fmtTokens(n) + " tok"; }

		/** 计费口径的 token 总量：命中 + 未命中 + 缓存写入 + 输出（含推理）。
		    reasoning 是 out 的细分，只展示不重复累加。 */
		function billedTokens(tok) {
			return tok ? (tok.inHit || 0) + (tok.inMiss || 0) + (tok.inWrite || 0) + (tok.out || 0) : 0;
		}

		/** summary 的 status 在旧宿主/加载失败时可能缺失，统一取空对象再读字段。 */
		function statusOf(data) { return (data && data.status) || {}; }
		/** 峰谷徽标类名：骨架期与数据期共用，避免先闪一下别的颜色。 */
		function badgeClass(peak) { return "pvcst-badge " + (peak ? "peak" : "valley"); }
		/** 徽标文案：峰/谷 + 周末/法定假日后缀（两者可叠加，如周末里的法定假日）。 */
		function badgeText(status) {
			const peak = status.phase === "peak";
			return (peak ? "梁文峰 · 高峰" : "梁文谷 · 闲时") +
				(status.weekendAllValley ? "（周末）" : "") +
				(status.holiday ? "（法定假日）" : "");
		}

		/** 页脚点名：最多列 MAX_MODEL_NAMES 个，其余用「等」收尾（长列表会撑爆窄面板）。 */
		function nameList(items, toText) {
			if (!Array.isArray(items) || items.length === 0) return "";
			return items.slice(0, MAX_MODEL_NAMES).map(toText).join("、") +
				(items.length > MAX_MODEL_NAMES ? " 等" : "");
		}
		/** Host 载荷里的数组字段可能缺失（旧宿主），统一收敛成数组。 */
		function asArray(value) { return Array.isArray(value) ? value : []; }
		/** 错误文案：Remote 拒绝时抛的可能是 Error，也可能是字符串。 */
		function errText(err) { return String((err && err.message) || err); }

		/* ================= § 2 取数 · Remote 命名空间贡献 ================= */
		// `remote.deepseekBilling` 由本入口挂载（不能出现在 inject，否则自锁）。0.1.7 起 strict codec 必须带 create() 工厂（两端 Gateway 都调用 codec.create().parse(value)），旧 codec.schema 字段已无人读取。
		function passthroughSchema() {
			return { parse: (value) => value };
		}
		function strictCodec(typeSymbol) {
			return { mode: "strict", typeSymbol, create: () => passthroughSchema() };
		}
		const CONTRIBUTION = {
			package: "dsh-deepseek-billing",
			descriptors: [
				{
					id: "dsh-deepseek-billing#deepseekBilling/summary",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "summary",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "input", wire: "input", source: "json", codec: strictCodec("dsh-deepseek-billing#deepseekBilling/summary:input") }
					],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/summary:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				{
					id: "dsh-deepseek-billing#deepseekBilling/status",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "status",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/status:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				{
					id: "dsh-deepseek-billing#deepseekBilling/setPrices",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "setPrices",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "input", wire: "input", source: "json", codec: strictCodec("dsh-deepseek-billing#deepseekBilling/setPrices:input") }
					],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/setPrices:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				{
					id: "dsh-deepseek-billing#deepseekBilling/setPricingMode",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "setPricingMode",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "input", wire: "input", source: "json", codec: strictCodec("dsh-deepseek-billing#deepseekBilling/setPricingMode:input") }
					],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/setPricingMode:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				{
					id: "dsh-deepseek-billing#deepseekBilling/setRate",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "setRate",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "input", wire: "input", source: "json", codec: strictCodec("dsh-deepseek-billing#deepseekBilling/setRate:input") }
					],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/setRate:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				/* Host 持久化：桌面宿主每次重启换 origin，localStorage 会丢；
				   宿主是权威副本，localStorage 只是缓存。旧宿主没有这两个方法时
				   客户端静默回退 localStorage-only。 */
				{
					id: "dsh-deepseek-billing#deepseekBilling/loadClientState",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "loadClientState",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/loadClientState:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				},
				{
					id: "dsh-deepseek-billing#deepseekBilling/saveClientState",
					service: "deepseekBilling",
					namespace: "deepseekBilling",
					method: "saveClientState",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "state", wire: "state", source: "json", codec: strictCodec("dsh-deepseek-billing#deepseekBilling/saveClientState:state") }
					],
					result: strictCodec("dsh-deepseek-billing#deepseekBilling/saveClientState:result"),
					sourceLocation: { file: "dsh-deepseek-billing/lib/client.js", line: 1, column: 1 }
				}
			]
		};

		// Remote 调用封装：命名空间方法返回 { ok, value } 信封。
		function unwrap(result) {
			if (result && result.ok === true) return result.value;
			const error = result && result.error;
			throw new Error((error && error.message) || "deepseekBilling remote call failed");
		}
		let applyCtx = null;
		function ctxGetRemote() {
			if (applyCtx === null) return undefined;
			return applyCtx.get("remote.deepseekBilling");
		}
		function remote() {
			const call = function (method) {
				const args = Array.prototype.slice.call(arguments, 1);
				return Promise.resolve().then(() => {
					const ns = ctxGetRemote();
					if (ns === undefined) throw new Error("deepseekBilling namespace unavailable");
					return ns[method].apply(ns, args);
				}).then(unwrap);
			};
			return {
				summary: (input) => call("summary", input),
				status: () => call("status"),
				setPrices: (input) => call("setPrices", input),
				setPricingMode: (input) => call("setPricingMode", input),
				setRate: (input) => call("setRate", input),
				loadClientState: () => call("loadClientState"),
				saveClientState: (state) => call("saveClientState", state)
			};
		}

		/* ================= § 3 状态 · localStorage 缓存 + Host 权威副本 ================= */
		/* localStorage["dsh-deepseek-billing.state"] = { v: 2, mode, prices[, rate] }
		     prices: { <族键或模型 id> : 六个字段 }
		   非 v:2 的旧载荷整体忽略并清除：它只承载手动覆盖，重填一次即可；
		   继续读它就得保留三套历史结构解析（价表真源与运行时真源都在宿主）。

		   桌面版每次重启换 GUI origin，localStorage 会丢，所以 Host 是权威副本：
		   启动先读 localStorage 快速首屏，再 loadClientState()；宿主有值则覆盖内存与
		   localStorage。每次保存立即写 localStorage，再 300ms 防抖 saveClientState()。
		   旧宿主没有这两个 Remote 方法时静默回退 localStorage-only。 */
		const STATE_KEY = "state";
		let hostSaveEnabled = true;
		let hostSaveTimer = null;

		/* ---- 本地存储原语：所有键都带统一前缀，读写失败一律静默降级 ---- */
		function lsGet(key, fallback) {
			try {
				const raw = window.localStorage.getItem(LS_PREFIX + key);
				return raw === null ? fallback : JSON.parse(raw);
			} catch (err) { return fallback; }
		}
		function lsSet(key, value) {
			try { window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value)); } catch (err) {}
		}
		function lsClear() {
			/* 清空全部手动值：连旧版本遗留的 prices 键一起清掉，然后让 Host 侧
			   state.json 也落成空状态（见 scheduleHostSave）。 */
			try {
				window.localStorage.removeItem(LS_PREFIX + "prices");
				window.localStorage.removeItem(LS_PREFIX + "rate");
				window.localStorage.removeItem(LS_PREFIX + STATE_KEY);
			} catch (err) {}
			scheduleHostSave();
		}

		/** v2 是唯一被接受的本地载荷版本（历史结构解析成本见上）。 */
		function isV2State(value) {
			return value !== null && typeof value === "object" && !Array.isArray(value) && value.v === 2;
		}
		/** 读本地 v2 状态；遇到旧版本载荷顺手清掉，避免下次启动再解析一遍。 */
		function readLocalState() {
			const saved = lsGet(STATE_KEY, null);
			if (!isV2State(saved)) {
				if (saved !== null) { try { window.localStorage.removeItem(LS_PREFIX + STATE_KEY); } catch (err) {} }
				return null;
			}
			return saved;
		}
		/** 汇率只接受正有限数：0/负数/NaN 会让 USD 展示除零或翻符号。 */
		function normalizeRate(value) {
			const n = Number(value);
			return Number.isFinite(n) && n > 0 ? n : null;
		}
		function localRate() {
			return normalizeRate(lsGet("rate", null));
		}
		/** 把任意来源（本地/宿主）归一成 v2 形状，缺字段补默认值。 */
		function stateShape(source) {
			const prices = source && source.prices && typeof source.prices === "object" && !Array.isArray(source.prices)
				? source.prices
				: {};
			return {
				v: 2,
				mode: source && source.mode === "manual" ? "manual" : "official",
				prices: prices
			};
		}
		/** 当前应持久化的状态（localStorage 的 v2 载荷 + 独立 rate 键）。 */
		function currentState() {
			const state = stateShape(readLocalState());
			const rate = localRate();
			if (rate !== null) state.rate = rate;
			return state;
		}
		function writeLocalState(state) {
			lsSet(STATE_KEY, state);
		}
		/** 300ms 防抖保存到 Host；宿主没有该方法（旧宿主）时静默停用。 */
		function scheduleHostSave() {
			if (!hostSaveEnabled) return;
			if (hostSaveTimer !== null) { try { window.clearTimeout(hostSaveTimer); } catch (err) {} }
			hostSaveTimer = window.setTimeout(function () {
				hostSaveTimer = null;
				remote().saveClientState(currentState()).catch(function () {
					hostSaveEnabled = false;
				});
			}, HOST_SAVE_DEBOUNCE_MS);
		}
		function lsSetMode(mode) {
			const next = currentState();
			next.mode = mode === "manual" ? "manual" : "official";
			writeLocalState(next);
			scheduleHostSave();
		}
		function lsSetPrices(prices) {
			const next = currentState();
			next.prices = prices;
			writeLocalState(next);
			scheduleHostSave();
		}
		/** 把一份 v2 状态灌入宿主（逐个字段提交；价格恢复内置由 reset 另行处理）。 */
		function applyStateToHost(r, state) {
			const jobs = [];
			jobs.push(r.setPricingMode({ mode: state.mode === "manual" ? "manual" : "official" }));
			const prices = state.prices && typeof state.prices === "object" && !Array.isArray(state.prices) ? state.prices : {};
			for (const model of Object.keys(prices)) {
				const row = prices[model];
				if (!row || typeof row !== "object") continue;
				for (const field of PRICE_FIELD_KEYS) {
					const v = row[field];
					if (v === undefined || v === null || v === "") continue;
					const n = Number(v);
					if (!Number.isFinite(n) || n < 0) continue;
					jobs.push(r.setPrices({ model: model, field: field, value: n }));
				}
			}
			const rate = normalizeRate(state.rate);
			if (rate !== null) jobs.push(r.setRate({ rate: rate }));
			return Promise.all(jobs);
		}
		/** 启动合并：localStorage 首屏 → 宿主权威覆盖。任何失败都静默回退。 */
		async function hydrateClientState(r) {
			const local = readLocalState();
			if (local !== null) {
				try { await applyStateToHost(r, local); } catch (err) {}
			}
			let host = null;
			try {
				const loaded = await r.loadClientState();
				host = loaded && isV2State(loaded.state) ? loaded.state : null;
			} catch (err) {
				/* 旧宿主没有 loadClientState：localStorage-only。 */
				hostSaveEnabled = false;
				return;
			}
			if (host === null) {
				/* 宿主没有副本（首次升级/文件缺失）：把本地值补写过去。 */
				if (local !== null) scheduleHostSave();
				return;
			}
			try {
				/* 宿主权威：先清掉从 localStorage 灌进去的旧值，再按宿主状态重建。 */
				await r.setPrices({ reset: true });
				await applyStateToHost(r, host);
			} catch (err) {}
			const next = stateShape(host);
			const hostRate = normalizeRate(host.rate);
			if (hostRate !== null) next.rate = hostRate;
			writeLocalState(next);
			try {
				if (hostRate !== null) lsSet("rate", hostRate);
				else window.localStorage.removeItem(LS_PREFIX + "rate");
			} catch (err) {}
		}

		/* ---- 面板实例状态（每个 tab body 一个，切换会话即重建） ---- */
		function createPanelState() {
			return {
				data: null,
				err: null,
				now: Date.now(),
				currency: lsGet("currency", "cny") === "usd" ? "usd" : "cny",
				showForm: false,
				alive: true,
				timers: [],
				flashTimer: null,
				zones: null,
				poll: null
			};
		}

		/* ================= § 4 视图 · 面板构建与渲染 ================= */
		/* 样式只注入一次（<style id> 固定），dispose 时按节点移除；重复 apply 不会叠加。 */
		function cssBlock() {
			/* 毛玻璃表层（color-mix(bg-layer-2 86%, transparent) + blur + border-l2）；
			   窄宽度用容器查询逐级遮挡次要内容，而不是让内容画到卡片外面。 */
			const css = `
.pvcst-root { container-type: inline-size; container-name: pvcst; min-width: 0; width: 100%; max-width: 100%; }
.pvcst-body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Microsoft YaHei", sans-serif; color: var(--dsw-alias-label-primary); padding: 12px 14px; font-size: 12px; box-sizing: border-box; flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.pvcst-card { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 86%, transparent); backdrop-filter: blur(20px) saturate(180%); -webkit-backdrop-filter: blur(20px) saturate(180%); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; overflow: hidden; min-width: 0; max-width: 100%; box-sizing: border-box; }
.pvcst-title { font-size: 13px; font-weight: 600; letter-spacing: 0.2px; color: var(--dsw-alias-label-secondary); margin-bottom: 8px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pvcst-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-width: 0; }
.pvcst-head > .pvcst-title { flex: 1 1 auto; margin-bottom: 0; }
.pvcst-statusrow { display: flex; align-items: center; gap: 10px; min-width: 0; }
.pvcst-costrow { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; min-width: 0; }
.pvcst-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 9px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); min-width: 0; }
.pvcst-row > :first-child { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pvcst-row > :last-child { flex: 0 0 auto; white-space: nowrap; }
.pvcst-rowlabel { font-size: 12px; }
.pvcst-rowval { font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.pvcst-rowlabel.pvcst-strong { font-weight: 600; }
.pvcst-rowval.pvcst-strong { font-size: 13px; font-weight: 700; }
.pvcst-row-plain { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 9px 0; min-width: 0; }
.pvcst-label { color: var(--dsw-alias-label-secondary); }
.pvcst-key { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pvcst-countdown { flex: 0 0 auto; margin-left: auto; }
.pvcst-badge { display: inline-flex; align-items: center; flex: 0 1 auto; min-width: 0; max-width: 100%; padding: 6px 12px; border-radius: 999px; color: #fff; font-size: 13px; font-weight: 700; letter-spacing: 0.3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pvcst-badge.peak { background: var(--dsw-alias-state-error-primary); }
.pvcst-badge.valley { background: var(--dsw-alias-state-success-primary); }
.pvcst-coin { font-size: 22px; flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pvcst-btn { font-size: 11.5px; font-weight: 500; line-height: 16px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 5px 10px; cursor: pointer; flex: 0 0 auto; white-space: nowrap; }
.pvcst-input { width: 56px; height: 26px; box-sizing: border-box; font-size: 11.5px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 0 6px; flex: 0 0 auto; }
.pvcst-foot { font-size: 11.5px; color: var(--dsw-alias-label-secondary); line-height: 1.7; min-width: 0; overflow-wrap: anywhere; }
.pvcst-err { font-size: 12px; color: var(--dsw-alias-state-error-primary); padding: 8px 4px; }
.pvcst-form { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 86%, transparent); backdrop-filter: blur(20px) saturate(180%); -webkit-backdrop-filter: blur(20px) saturate(180%); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 12px; overflow: hidden; min-width: 0; }
.pvcst-formtitle { font-size: 12.5px; font-weight: 600; margin-bottom: 8px; color: var(--dsw-alias-label-primary); }
.pvcst-formmodel { font-size: 12.5px; font-weight: 600; margin-bottom: 6px; color: var(--dsw-alias-label-primary); }
.pvcst-formrow { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; min-width: 0; }
.pvcst-formrow > .pvcst-label { flex: 1 1 auto; min-width: 0; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pvcst-btnrow { display: flex; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
/* 计价模式的选中态（内置价表优先 / 只用手动价）。 */
.pvcst-btn-on { background: var(--dsw-alias-brand-primary); color: #fff; border-color: var(--dsw-alias-brand-primary); }
/* 窄宽度逐级遮挡：次要内容直接隐藏，而不是被挤到卡片外（宿主面板同款策略） */
@container pvcst (width<=320px) {
  .pvcst-body { padding: 10px 10px; }
  .pvcst-card { padding: 12px 12px; }
  .pvcst-form { padding: 10px 10px; }
  /* 换档时间提示（「距下一换档 … · 北京时间」）任何宽度都保留，只收紧字号 */
  .pvcst-sub { font-size: 11px; }
  .pvcst-badge { padding: 5px 10px; }
}
@container pvcst (width<=250px) {
  .pvcst-note { display: none; }
  .pvcst-key { font-size: 13px; }
  .pvcst-coin { font-size: 18px; }
  .pvcst-rowlabel { font-size: 11.5px; }
  .pvcst-rowval { font-size: 12px; }
  .pvcst-rowval.pvcst-strong { font-size: 12.5px; }
}
@container pvcst (width<=190px) {
  .pvcst-countdown { display: none; }
  .pvcst-costrow { flex-wrap: wrap; }
  .pvcst-formrow { flex-wrap: wrap; }
  .pvcst-formrow > .pvcst-input { width: 100%; }
}
/* 面板渲染在官方右侧栏的 pane body 里，宽度由列几何决定（首开 = frame 的 45%，
   下限 300px）。明细行本来就是「标签左 / 数值右」两端布局（.pvcst-row），窄宽度下
   把字号和间距收一档，让「输入 · 缓存命中 63245k tok」这类行仍能一行放下并截断。
   下面这档覆盖 320–420px 区间 —— 那正是右侧栏最常见的可用宽度。 */
@container pvcst (width<=420px) {
  .pvcst-body { padding: 10px 12px; }
  .pvcst-card { padding: 12px 13px; margin-bottom: 10px; }
  .pvcst-row { padding: 8px 0; gap: 6px; }
  .pvcst-rowlabel { font-size: 11.5px; }
  .pvcst-rowval { font-size: 12px; }
  .pvcst-rowval.pvcst-strong { font-size: 12.5px; }
  .pvcst-head { gap: 6px; }
  .pvcst-title { font-size: 12.5px; }
  .pvcst-key { font-size: 14px; }
  .pvcst-coin { font-size: 20px; }
  .pvcst-foot { font-size: 11px; line-height: 1.6; }
}
/* 极窄兜底：明细行改为上下两段，避免标签与数值在 200px 以下互相挤压。 */
@container pvcst (width<=240px) {
  .pvcst-row, .pvcst-row-plain { flex-wrap: wrap; gap: 2px; }
  .pvcst-row > :first-child { flex: 1 1 100%; }
  .pvcst-row > :last-child { flex: 0 0 auto; margin-left: auto; }
  .pvcst-costrow { flex-wrap: wrap; }
  .pvcst-countdown { display: none; }
}
/* 官方右侧栏标签正文的宿主容器：面板自行撑满可用高度 */
.pvcst-tabhost { height: 100%; min-height: 0; display: flex; flex-direction: column; overflow: auto; }
`;
			const style = document.createElement("style");
			style.id = "dsh-deepseek-billing-css";
			style.textContent = css;
			document.head.appendChild(style);
			return () => { if (style.parentNode) style.parentNode.removeChild(style); };
		}

		/* ---- 纯 DOM 原语：h() 是这里唯一的建节点入口 ---- */
		/* CSSOM 会丢弃无单位的数值——`el.style.fontSize = 11` 会被转成字符串 "11"
		   （非法长度）而静默忽略。对非无单位属性补 px，否则内联字号/宽度不生效。 */
		const UNITLESS_STYLE_PROPS = {
			flex: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, fontWeight: 1, lineHeight: 1,
			opacity: 1, order: 1, zIndex: 1, zoom: 1, tabSize: 1, columnCount: 1, columns: 1,
			aspectRatio: 1, fillOpacity: 1, strokeOpacity: 1, strokeWidth: 1,
			gridRow: 1, gridColumn: 1, animationIterationCount: 1, WebkitLineClamp: 1
		};
		/** 数值型内联样式补 px；无单位属性（flex/opacity 等）原样透传。 */
		function cssLength(prop, value) {
			if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return value;
			return UNITLESS_STYLE_PROPS[prop] === 1 ? value : value + "px";
		}
		/** 建节点的唯一入口：className / text / html / style / on* 走捷径，其余落到
		     setAttribute；子节点里的 falsy 直接跳过，便于 `cond && el` 条件渲染。 */
		function h(tag, props, children) {
			const el = document.createElement(tag);
			if (props) {
				for (const k of Object.keys(props)) {
					const v = props[k];
					if (v === undefined || v === null) continue;
					if (k === "className") el.className = v;
					else if (k === "style" && typeof v === "object") {
						for (const p of Object.keys(v)) {
							const pv = v[p];
							if (pv === undefined || pv === null) continue;
							el.style[p] = cssLength(p, pv);
						}
					}
					else if (k === "text") el.textContent = v;
					else if (k === "html") el.innerHTML = v;
					else if (typeof v === "function") el.addEventListener(k.slice(0, 2) === "on" ? k.slice(2).toLowerCase() : k, v);
					else el.setAttribute(k, String(v));
				}
			}
			if (children !== undefined && children !== null) {
				if (Array.isArray(children)) for (const c of children) if (c) el.appendChild(c);
				else if (typeof children === "string") el.textContent = children;
				else el.appendChild(children);
			}
			return el;
		}

		/* ---- 骨架：三张卡先占位，数据回来只改文本，不重建 DOM ---- */
		function buildStatusCard() {
			return h("div", { className: "pvcst-card" }, [
				h("div", { className: "pvcst-statusrow" }, [
					h("span", { className: "pvcst-badge valley", text: "…" }),
					h("span", { className: "pvcst-key pvcst-countdown", text: "--:--:--" })
				]),
				h("div", { className: "pvcst-foot pvcst-sub", style: { marginTop: 10 }, text: "…" })
			]);
		}
		function buildCostCard() {
			/* 只保留标题 + 总额 + 币种切换（含零金额原因说明位） */
			return h("div", { className: "pvcst-card" }, [
				h("div", { className: "pvcst-title", text: "本次窗口费用" }),
				h("div", { className: "pvcst-costrow" }, [
					h("span", { className: "pvcst-key pvcst-coin", text: "…" }),
					h("button", { type: "button", className: "pvcst-btn", text: "切 USD" })
				]),
				h("div", { className: "pvcst-foot pvcst-note", style: { marginTop: 4 }, text: "" })
			]);
		}
		/** 明细卡：标题行 = 「Token 明细」+ 右侧刷新按钮；按钮回传给事件接线做 ✓ 反馈。 */
		function buildDetailCard() {
			const refreshBtn = h("button", { type: "button", className: "pvcst-btn", style: { padding: "2px 8px", lineHeight: "14px", fontSize: 11 }, text: "↻ 刷新", title: "手动刷新" });
			const detailCard = h("div", { className: "pvcst-card" }, [
				h("div", { className: "pvcst-head" }, [
					h("div", { className: "pvcst-title", text: "Token 明细" }),
					refreshBtn
				]),
				h("div", null)
			]);
			return { detailCard, refreshBtn };
		}
		/** 骨架上的三处交互：刷新（含短暂 ✓）、币种切换、价格配置展开。 */
		function wireSkeletonEvents(st, refreshBtn) {
			refreshBtn.addEventListener("click", function () {
				if (st.poll) st.poll();
				/* 反馈：短暂显示 ✓ 后恢复 */
				refreshBtn.textContent = "✓";
				if (st.flashTimer !== null) window.clearTimeout(st.flashTimer);
				st.flashTimer = window.setTimeout(function () { refreshBtn.textContent = "↻ 刷新"; st.flashTimer = null; }, 800);
			});
			st.zones.cnyBtn.addEventListener("click", function () {
				st.currency = st.currency === "cny" ? "usd" : "cny";
				lsSet("currency", st.currency);
				renderData(st);
			});
			st.zones.formToggle.children[0].addEventListener("click", function () {
				st.showForm = !st.showForm;
				renderForm(st);
			});
		}
		/** 搭骨架并登记各卡内的可写节点（zones 是渲染层唯一入口）。 */
		function buildSkeleton(st) {
			const body = h("div", { className: "pvcst-body" });
			const statusCard = buildStatusCard();
			const costCard = buildCostCard();
			const detail = buildDetailCard();
			const detailCard = detail.detailCard;
			const foot = h("div", { className: "pvcst-foot pvcst-note", text: "…" });
			body.appendChild(statusCard);
			body.appendChild(costCard);
			body.appendChild(detailCard);
			body.appendChild(foot);
			/* 价格配置区（延迟创建） */
			const formToggle = h("div", { style: { marginTop: 6 } }, [
				h("button", { type: "button", className: "pvcst-btn", text: "价格配置" })
			]);
			const formContainer = h("div");
			body.appendChild(formToggle);
			body.appendChild(formContainer);
			st.zones = { body, statusCard, costCard, detailCard, foot, formToggle, formContainer, coin: costCard.children[1].children[0], cnyBtn: costCard.children[1].children[1], costNote: costCard.children[2], countdown: statusCard.children[0].children[1], badge: statusCard.children[0].children[0], sub: statusCard.children[1], refreshBtn: detail.refreshBtn };
			wireSkeletonEvents(st, detail.refreshBtn);
			return body;
		}

		/* ---- 明细渲染：主函数只做编排，四块内容各自一个函数 ---- */
		/** 明细行：标签左 / 数值右；strong 用于「总消耗」，last 去掉末行分隔线。 */
		function tokenRow(label, value, opts) {
			const strong = opts && opts.strong === true;
			const props = { className: "pvcst-row" };
			if (opts && opts.last === true) props.style = { borderBottom: "none" };
			return h("div", props, [
				h("span", { className: "pvcst-label pvcst-rowlabel" + (strong ? " pvcst-strong" : ""), text: label }),
				h("span", { className: "pvcst-rowval" + (strong ? " pvcst-strong" : ""), text: value })
			]);
		}
		/** 未打开会话时的占位：不聚合「最近活动会话」，只提示先打开一个。 */
		function renderEmptyPanel(z) {
			z.badge.textContent = "峰谷计费";
			z.sub.textContent = "打开一个会话后开始计价";
			z.coin.textContent = "—";
			z.costNote.textContent = "等待会话…";
			const rows = z.detailCard.children[1];
			rows.textContent = "";
			z.foot.textContent = "会话 —";
		}
		/** 峰谷徽标 + 换档时刻（固定按北京时间展示，不跟随浏览器时区）。 */
		function renderStatusLine(z, d) {
			const status = statusOf(d);
			z.badge.textContent = badgeText(status);
			z.badge.className = badgeClass(status.phase === "peak");
			z.sub.textContent = "距下一换档 " + (status.endsAt ? new Date(status.endsAt).toLocaleTimeString("zh-CN", { hour12: false }) : "—") + " · 北京时间";
		}
		/**
		 * 费用卡：CNY/USD 双币展示 + 「钱为什么是 0」的一句话原因。
		 * 只做展示格式化：汇率与总额都由 Host 给，客户端不参与计价。
		 */
		function renderCostLine(st, z, d) {
			const rate = (d.meta && d.meta.fxRate) || 7.16; /* 宿主没给汇率时的兜底展示值 */
			const total = (d.cost && d.cost.totalCny) || 0;
			z.coin.textContent = st.currency === "cny" ? fmtCny(total) : fmtUsd(total, rate);
			z.cnyBtn.textContent = st.currency === "cny" ? "切 USD" : "切 CNY";
			/* 预估值说明：本地按价表估算，实际以 API 平台账单为准。 */
			const note = ["本地预估价 · 实际以 API 平台账单为准"];
			const callsInfo = d.calls || {};
			if (callsInfo.nonDeep > 0) {
				note.push(callsInfo.nonDeep + " 次调用使用了未识别的模型名，不计价");
			} else if (callsInfo.unpriced > 0) {
				note.push(callsInfo.unpriced + " 次调用发生在 2026-08-17 峰谷定价前，无价可计（Token 已计入明细）");
			}
			z.costNote.textContent = note.join(" · ");
			/* 悬浮显示全量口径 */
			z.costNote.title = "按官方价表与本地会话流估算（不含 Web 搜索/标题生成等平台侧调用），实际金额以 API 平台账单为准";
		}
		/** Token 明细：五个桶 + 计费口径总量，再按「主会话 / 子代理」拆两行。 */
		function renderTokenRows(z, d) {
			const rows = z.detailCard.children[1];
			rows.textContent = "";
			const tok = d.tokens || {};
			const detail = [
				["输入 · 缓存命中", tok.inHit],
				["输入 · 未命中", tok.inMiss],
				["输入 · 缓存写入", tok.inWrite],
				["输出（含推理）", tok.out],
				["推理 tokens", tok.reasoning]
			];
			for (const item of detail) rows.appendChild(tokenRow(item[0], fmtTok(item[1])));
			/* 总消耗 = 缓存命中 + 未命中 + 缓存写入 + 输出（含推理；计费口径），
			   再按「主会话 / 子代理」拆两行 —— 子代理往往才是花得多的那一半。 */
			rows.appendChild(tokenRow("总消耗", fmtTok(billedTokens(tok)), { strong: true }));
			rows.appendChild(tokenRow("主会话消耗", fmtTok(billedTokens(tok.main))));
			rows.appendChild(tokenRow("子代理总消耗", fmtTok(billedTokens(tok.children)), { last: true }));
		}
		/**
		 * 页脚：只交代「这笔钱按哪版价算」+ 会话身份，外加「钱没算进来」的点名
		 * （非官方渠道、官方模型缺价、读不出的会话日志）。点名必须可见 ——
		 * 静默漏掉用量等于让用户无从发现「少算的钱」。
		 */
		function renderFootNotes(z, d) {
			const calls = d.calls || {};
			const meta = d.meta || {};
			const notes = [];
			const recognized = asArray(d.recognizedModels);
			if (calls.recognized > 0) {
				const why = recognized.length > 0 && recognized[0].reason === "manual-incomplete" ? "（只用手动价模式下尚未配置）" : "";
				notes.push("⚠ " + calls.recognized + " 次官方模型算不出价" + why + "：" + nameList(recognized, function (r) { return r.label || r.model; }));
			}
			const nonOfficial = asArray(d.nonOfficialModels);
			if (calls.nonOfficial > 0) {
				notes.push("⚠ " + calls.nonOfficial + " 次走非官方渠道，未计价：" + nameList(nonOfficial, function (x) { return x.model + "×" + x.count; }));
			}
			const holiday = meta.holiday && typeof meta.holiday === "object" ? meta.holiday : null;
			if (holiday !== null && holiday.calibrated === false) {
				notes.push("⚠ " + holiday.year + " 年放假安排未内置，节假日按高峰计");
			}
			/* Host 明确上报了读不出的会话（migration-required / 日志读取失败）：
			   这类用量没有计入，必须可见，不能静默当 0。 */
			const degraded = asArray(d.degraded);
			if (degraded.length > 0) {
				const reason = degraded[0] && degraded[0].reason ? degraded[0].reason : "原因未知";
				notes.push("⚠ " + degraded.length + " 个会话日志不可读（" + reason + "），其用量未计入");
			}
			const epoch = meta.epoch && typeof meta.epoch === "object" ? meta.epoch : null;
			z.foot.textContent = "价表：" + (epoch ? epoch.source : "—") +
				" · 会话 " + String(d.sessionId || "").slice(-8) +
				((d.childCount || 0) > 0 ? " · 含 " + d.childCount + " 个子代理会话" : "") +
				(notes.length ? " · " + notes.join(" · ") : "");
		}
		/** 数据到达后的整卡刷新；骨架只建一次，这里只改文本与明细行。 */
		function renderData(st) {
			const z = st.zones;
			if (!z || !st.alive) return;
			const d = st.data;
			if (!d) {
				z.coin.textContent = st.err ? "加载失败" : "…";
				return;
			}
			if (d.empty === true) {
				renderEmptyPanel(z);
				return;
			}
			renderStatusLine(z, d);
			renderCostLine(st, z, d);
			renderTokenRows(z, d);
			renderFootNotes(z, d);
		}

		/** 秒针：只递减倒计时，不重新请求（换档提示按 endsAt 在本地走）。 */
		function renderTicker(st) {
			if (!st.zones || !st.alive) return;
			const d = st.data;
			const remain = d && d.status && d.status.endsAt ? d.status.endsAt - st.now : 0;
			st.zones.countdown.textContent = fmtHms(remain);
		}

		/* ---- 价格配置表单：展开时才构建，收起时只留切换按钮 ---- */
		/**
		 * 行的真源是**官方模型目录**（宿主 meta.priceModels，按族分组，族下挂着该族
		 * 当前的全部官方模型名）；默认价来自「该时刻生效的价表纪元」，手动覆盖则以
		 * 整行六个值呈现。客户端不再持有一份会漂移的价表副本。
		 * 六个输入框刻意不共用「输入」价：缓存命中与未命中的官方价差约 30 倍。
		 */
		function renderForm(st) {
			const z = st.zones;
			z.formContainer.textContent = "";
			z.formToggle.children[0].textContent = st.showForm ? "收起价格配置" : "价格配置";
			if (!st.showForm) return;
			const meta = st.data && st.data.meta ? st.data.meta : {};
			const models = asArray(meta.priceModels);
			const mode = meta.pricingMode === "manual" ? "manual" : "official";
			const box = h("div", { className: "pvcst-form", style: { marginTop: 10 } });
			box.appendChild(h("div", { className: "pvcst-formtitle", text: "计价方式与手动价格" }));
			/* modeMsg 由三个子块共享：模式切换、恢复内置价、保存/清空都往这里写反馈。 */
			const modeMsg = h("div", { className: "pvcst-foot", style: { margin: "6px 0" } });
			appendPricingModeSection(box, mode, st, modeMsg);
			if (models.length === 0) {
				box.appendChild(h("div", { className: "pvcst-foot", text: "暂时拿不到价表（宿主未返回 priceModels）。" }));
				z.formContainer.appendChild(box);
				return;
			}
			const inputs = {};
			appendModelRows(box, models, st, modeMsg, inputs);
			const msg = h("div", { className: "pvcst-foot", style: { marginTop: 4 } });
			appendFormActions(box, models, inputs, st, msg);
			box.appendChild(h("div", { className: "pvcst-foot", style: { marginTop: 8 }, text: "单位：元 / 每 1M tokens · 高峰默认 = 闲时 × " + (meta.peakMultiplier === undefined ? 2 : meta.peakMultiplier) + "（可单独覆盖）· 留空 = 清除该字段的手动值" }));
			box.appendChild(msg);
			z.formContainer.appendChild(box);
		}

		/** 计价模式二选一（内置优先 / 只用手动），带选中态与切换反馈。 */
		function appendPricingModeSection(box, mode, st, modeMsg) {
			const officialBtn = h("button", { type: "button", className: "pvcst-btn" + (mode === "official" ? " pvcst-btn-on" : ""), text: "内置价表优先" });
			const manualBtn = h("button", { type: "button", className: "pvcst-btn" + (mode === "manual" ? " pvcst-btn-on" : ""), text: "只用手动价" });
			const applyMode = function (next) {
				remote().setPricingMode({ mode: next }).then(function () {
					lsSetMode(next);
					modeMsg.textContent = next === "manual"
						? "已切换：只用手动价 —— 未手动配置的模型不计价并会点名"
						: "已切换：内置价表优先 —— 未填字段回落当前纪元价";
					if (st.poll) st.poll();
				}).catch(function (e) { modeMsg.textContent = "切换失败：" + errText(e); });
			};
			officialBtn.addEventListener("click", function () { applyMode("official"); });
			manualBtn.addEventListener("click", function () { applyMode("manual"); });
			box.appendChild(h("div", { className: "pvcst-btnrow" }, [officialBtn, manualBtn]));
			box.appendChild(modeMsg);
		}

		/** 每个价族一行：来源徽标（手动/缺价/内置 [+推断]）+ 目录模型名 + 六个价输入框。 */
		function appendModelRows(box, models, st, modeMsg, inputs) {
			for (const row of models) {
				const key = row.key;
				const cell = h("div", { style: { margin: "10px 0" } });
				const badges = [];
				badges.push(row.manual ? "手动" : (row.needsPrice ? "缺价" : "内置"));
				if (row.inferred === true) badges.push("推断");
				cell.appendChild(h("div", { className: "pvcst-formmodel", text: (row.label || key) + "（" + badges.join(" · ") + "）" }));
				if (Array.isArray(row.models) && row.models.length > 0) {
					cell.appendChild(h("div", { className: "pvcst-foot", text: "官方目录：" + row.models.join("、") }));
				}
				/* 手动记录存在就显示手动值，否则显示当前纪元价（两者都为空则留空）。 */
				const values = (row.manual && row.override) ? row.override : (row.base || {});
				for (const [field, label] of PRICE_FIELDS) {
					const v = values && values[field] !== undefined && values[field] !== null ? String(values[field]) : "";
					const input = h("input", { type: "number", step: "0.01", min: "0", className: "pvcst-input", value: v });
					inputs[key + ":" + field] = input;
					cell.appendChild(h("div", { className: "pvcst-formrow" }, [
						h("span", { className: "pvcst-label", text: label }),
						input
					]));
				}
				if (row.manual) appendResetPriceButton(cell, row, key, st, modeMsg);
				box.appendChild(cell);
			}
		}

		/** 手动行才有「恢复内置价」：清掉该族的宿主覆盖，同时删掉本地缓存里的那一行。 */
		function appendResetPriceButton(cell, row, key, st, modeMsg) {
			const resetBtn = h("button", { type: "button", className: "pvcst-btn", text: "恢复内置价" });
			resetBtn.addEventListener("click", function () {
				remote().setPrices({ model: key, clear: true }).then(function () {
					const saved = readLocalState();
					const prices = Object.assign({}, (saved && saved.prices) || {});
					delete prices[key];
					lsSetPrices(prices);
					modeMsg.textContent = "已恢复内置价：" + (row.label || key);
					if (st.poll) st.poll();
				}).catch(function (e) { modeMsg.textContent = "恢复失败：" + errText(e); });
			});
			cell.appendChild(h("div", { className: "pvcst-btnrow" }, [resetBtn]));
		}

		/**
		 * 保存 / 清空。保存是「整行快照」：把该行可见的六个值整体写为手动记录，
		 * 不留「一半内置一半手动」的中间态；留空表示清除该字段。逐字段串行提交
		 * （宿主一次只接受一个字段），全部成功后才落本地 —— RPC 失败时不会「假保存」，
		 * 下次打开也就不会回填一份宿主并不存在的价格。
		 */
		function appendFormActions(box, models, inputs, st, msg) {
			const saveBtn = h("button", { type: "button", className: "pvcst-btn", text: "保存" });
			const clearBtn = h("button", { type: "button", className: "pvcst-btn", text: "清空全部手动值" });
			saveBtn.addEventListener("click", function () {
				let p = Promise.resolve();
				const next = {};
				for (const row of models) {
					const key = row.key;
					const snapshot = {};
					for (const field of PRICE_FIELD_KEYS) {
						const el = inputs[key + ":" + field];
						const raw = el.value.trim();
						if (raw === "") {
							p = p.then(function () { return remote().setPrices({ model: key, field: field, value: null }); });
							continue;
						}
						const v = Number(raw);
						if (!Number.isFinite(v) || v < 0) continue;
						snapshot[field] = v;
						p = p.then(function () { return remote().setPrices({ model: key, field: field, value: v }); });
					}
					if (Object.keys(snapshot).length > 0) next[key] = snapshot;
				}
				/* 宿主写成功后才落本地：RPC 失败时本地状态不会先「假保存」。 */
				p.then(function () {
					lsSetPrices(next);
					msg.textContent = "已保存（行内六值整体生效）";
				}).catch(function (e) { msg.textContent = "保存失败：" + errText(e); });
			});
			clearBtn.addEventListener("click", function () {
				remote().setPrices({ reset: true }).then(function () {
					lsClear();
					msg.textContent = "已清空全部手动值，回到内置价表";
					if (st.poll) st.poll();
				}).catch(function (e) { msg.textContent = "清空失败：" + errText(e); });
			});
			box.appendChild(h("div", { className: "pvcst-btnrow" }, [saveBtn, clearBtn]));
		}

		/* ================= § 5 副作用 · 面板挂载与轮询 ================= */
		/* 面板挂在 session 作用域的 tab body 里，会话 id 来自标准 props（sessionId），
		   不再依赖全局 currentSessionId 或会话头部探针。
		   props.sessionId 变化时 React 会重跑 effect：旧面板立即 dispose（清定时器、
		   置 alive=false），因此旧会话的 in-flight 响应回来时会被丢弃。 */

		/**
		 * 轮询器：每 5s 取一次 summary，两道竞态保护缺一不可 ——
		 *   ① in-flight 锁：慢请求未回来时 interval 不再叠加请求，否则宿主侧聚合会
		 *      越堆越多，面板数字也会按返回顺序乱跳；
		 *   ② sessionId 校验：请求发出时的会话 id 必须与响应里的 sessionId 一致，
		 *      否则丢弃。切标签时旧面板先 dispose、新面板另起轮询，但旧请求可能最后
		 *      才回来，校验是把「上一个会话的数字」挡在当前面板之外的唯一手段。
		 */
		function createPoller(st, sessionId) {
			let inFlight = false;
			const requestedId = sessionId === null || sessionId === undefined ? "" : String(sessionId);
			return function poll() {
				if (!st.alive || inFlight) return;
				inFlight = true;
				remote().summary({ sessionId: sessionId }).then(function (r) {
					inFlight = false;
					if (!st.alive) return;
					const answered = r && r.sessionId !== undefined && r.sessionId !== null ? String(r.sessionId) : "";
					if (answered !== requestedId) return;
					st.data = r;
					st.err = null;
					renderData(st);
					renderTicker(st);
				}).catch(function (e) {
					inFlight = false;
					if (!st.alive) return;
					st.err = errText(e);
					st.data = null;
					renderData(st);
				});
			};
		}

		/**
		 * 把面板挂到宿主容器里（纯 DOM，同步构建）。返回 dispose：停轮询/秒针、
		 * 让 in-flight 响应作废（alive=false）、同步清空容器。
		 */
		function mountPanel(el, sessionId) {
			el.textContent = "";
			const st = createPanelState();
			const body = buildSkeleton(st);
			const root = h("div", { className: "pvcst-root" }, [body]);
			el.appendChild(root);
			renderTicker(st);
			renderForm(st);
			/* 轮询 + 秒针：5s 取数、1s 走表，倒计时不必等下一次请求。 */
			const poll = createPoller(st, sessionId);
			st.poll = poll;
			poll();
			const t1 = window.setInterval(poll, CACHE_INTERVAL_MS);
			const t2 = window.setInterval(function () {
				if (!st.alive) return;
				st.now = Date.now();
				renderTicker(st);
			}, TICK_MS);
			st.timers.push(t1, t2);
			return function () {
				st.alive = false;
				if (st.flashTimer !== null) window.clearTimeout(st.flashTimer);
				for (const t of st.timers) { try { window.clearInterval(t); } catch (err) {} }
				st.timers = [];
				/* 同步清空容器，宿主随后也会做一次（幂等） */
				try { el.textContent = ""; } catch (err) {}
			};
		}

		/* ================= § 5 副作用 · 官方右侧栏标签注册 ================= */
		/* 规范来自 @deepseek-ai/dsh-client-ui-sidebar-right 的 README「扩展席位」：
		   两阶段注册 —— ① 标签类型 ctx.sidebarRightTabs.register({ id, kind, title,
		   guide, priority })（静态声明，返回 disposer；**同一个 id 第二次注册会 throw**）；
		   ② 正文 ctx.slots.register({ name: 'sidebar.right.pane.tab', key: definition.id }, Body)。
		   正文先行、类型后行：slots.register 在槽位尚未声明时会抛错，而类型注册失败无法
		   回滚，所以让可能失败的一步先发生在无副作用的一侧。

		   注册必须**依赖驱动 + 有界重试**：apply 时一次性 ctx.get("sidebarRightTabs")
		   拿不到就 return 会静默丢注册 —— 客户端各 entry 的 apply 顺序/并发并不保证，
		   服务（以及 sidebar.right.pane.tab 槽位）可能晚一拍才出现，现象就是右侧栏
		   「开始」页再也不出现本插件胶囊、只在 console 留一行。
		   标签标题由 register({title}) 提供；不再重复注册 sidebar.right.pane.tab.title
		   （官方规则：没有 title 座位时用打开时捕获的文本，那个座位永远显示不到）。 */
		function createOfficialTabRegistrar(ctx) {
			let lastError = null;
			function fail(reason) {
				lastError = reason;
				return null;
			}
			/** 尝试注册一次：成功返回 disposer，失败返回 null 并把原因记进 lastError。 */
			function register() {
				const tabs = ctx.get("sidebarRightTabs");
				const slotsService = ctx.get("slots");
				if (tabs === undefined || tabs === null || typeof tabs.register !== "function") {
					return fail("sidebarRightTabs 服务此刻不可用（entry 的 apply 顺序/并发不保证，稍后重试即可）");
				}
				if (slotsService === undefined || slotsService === null || typeof slotsService.register !== "function") {
					return fail("slots 服务此刻不可用");
				}
				/* tab body 是 session 作用域槽位：标准 props 含 sessionId。
				   正文仍用纯 DOM 构建（React 只负责把容器挂上去），避免与宿主
				   卸载时的 textContent='' 竞争。sessionId 变化时 effect 重跑：
				   旧面板被 dispose，旧会话的 in-flight 响应随之作废。 */
				const body = function BillingPanelBody(props) {
					const sessionId = props && props.sessionId !== undefined && props.sessionId !== null
						? String(props.sessionId)
						: null;
					const boxRef = React.useRef(null);
					React.useEffect(function () {
						const box = boxRef.current;
						if (box === null) return undefined;
						const dispose = mountPanel(box, sessionId);
						return function () { try { if (typeof dispose === "function") dispose(); else box.textContent = ""; } catch (err) {} };
					}, [sessionId]);
					return React.createElement("div", { ref: boxRef, className: "pvcst-tabhost" });
				};
				/* 正文先行：slots.register 在槽位尚未声明时会抛错，此处必须自己兜住 ——
				   否则异常会冒泡出 ctx.effect 并中断整个 apply。
				   此时没有任何注册落地，直接放弃，交给上层重试，不留半注册。 */
				let disposeBody = null;
				try {
					disposeBody = slotsService.register({ name: "sidebar.right.pane.tab", key: PANEL_ID }, body);
				} catch (err) {
					return fail("槽位 sidebar.right.pane.tab 尚未声明：" + errText(err));
				}
				let disposeType = null;
				try {
					disposeType = tabs.register({
						id: PANEL_ID,
						kind: PANEL_ID,
						priority: "extension",
						title: function () { return PANEL_TITLE; },
						/* 右侧栏「开始」引导页上的入口胶囊：没有它用户只能在标签条的 + 里找 */
						guide: [{
							order: 110,
							title: function () { return PANEL_TITLE; },
							description: function () { return "查看 DeepSeek 峰谷时段计费明细"; },
							icon: function BillingGuideIcon() { return React.createElement("span", null, PANEL_ICON); }
						}]
					});
				} catch (err) {
					const reason = "sidebarRightTabs.register 被拒绝：" + errText(err);
					try { if (typeof disposeBody === "function") disposeBody(); } catch (e2) {}
					return fail(reason);
				}
				lastError = null;
				return function () {
					try { if (typeof disposeType === "function") disposeType(); } catch (err) {}
					try { if (typeof disposeBody === "function") disposeBody(); } catch (err) {}
				};
			}
			return { register, lastError: function () { return lastError; } };
		}

		/*
		 * 依赖驱动（服务出现即回调、消失即 dispose，宿主自己的插件也是这个写法）+
		 * 有界重试（槽位可能比服务更晚声明）；重试用尽后打印一次可诊断的原因。
		 */
		function attachOfficialTab(ctx) {
			const registrar = createOfficialTabRegistrar(ctx);
			ctx.effect(function officialSidebarTab() {
				const RETRY_DELAYS = [0, 50, 120, 300, 700, 1200, 2000, 3000, 5000, 8000];
				let retryTimer = null;
				let retryIndex = 0;
				let disposed = false;
				let disposeTab = null;
				const tryAttach = () => {
					retryTimer = null;
					if (disposed || disposeTab !== null) return;
					const dispose = registrar.register();
					if (dispose !== null) { disposeTab = dispose; retryIndex = 0; return; }
					if (retryIndex >= RETRY_DELAYS.length) {
						const reason = registrar.lastError();
						console.error("[dsh-deepseek-billing] 官方右侧栏入口注册失败，右侧栏「开始」页不会出现「" + PANEL_TITLE + "」：" +
							(reason === null ? "原因未知" : reason) +
							"（已重试 " + RETRY_DELAYS.length + " 次；其余功能不受影响）");
						return;
					}
					retryTimer = setTimeout(tryAttach, RETRY_DELAYS[retryIndex]);
					retryIndex += 1;
				};
				let disposeInject = null;
				if (typeof ctx.inject === "function") {
					disposeInject = ctx.inject(["sidebarRightTabs"], function () {
						retryIndex = 0;
						tryAttach();
						return function () { if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; } };
					});
				}
				tryAttach();
				return function () {
					disposed = true;
					if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
					try { if (typeof disposeInject === "function") disposeInject(); } catch (err) {}
					try { if (typeof disposeTab === "function") disposeTab(); } catch (err) {}
				};
			});
		}

		/* ================= § 5 副作用 · apply 编排 ================= */
		/** 入口：注入样式 → 挂 remote 贡献并合并状态 → 注册右侧栏标签。 */
		async function apply(ctx) {
			try {
				applyCtx = ctx;
				const cssDispose = cssBlock();
				ctx.effect(function () { return cssDispose; });

				// 挂载 remote 命名空间（本入口自装，不能出现在 inject —— 会自锁）。
				// 失败不致命：面板仍注册，仅摘要调用会显示加载失败。
				try {
					const disposeMount = await ctx.remote.$mount(CONTRIBUTION);
					ctx.effect(function () { return () => { try { disposeMount(); } catch (err) {} }; });
					/* 启动合并：localStorage 首屏 → Host state.json 权威覆盖（旧宿主静默回退）。 */
					hydrateClientState(remote()).catch(function () {});
				} catch (err) {
					console.error("[dsh-deepseek-billing] remote namespace mount failed:", err);
				}

				attachOfficialTab(ctx);
			} catch (err) {
				console.error("[dsh-deepseek-billing] apply failed:", err);
			}
		}

		exports.apply = apply;
		exports.inject = ["slots", "remote"];
		return module.exports;
	}
});
