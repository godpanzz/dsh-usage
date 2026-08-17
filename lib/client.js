/* dsh-usage client bundle（Web 侧栏“今日费用”面板）。
 * 手写 bundle：与官方 client 插件同一格式 —— window.__ModuleLoader__.load({id, factory})。
 * 数据通道：读取 session.list 每行 projections.values.usageToday（宿主端 dsh-usage
 * 注册的会话投影单元），跨会话汇总后在 sidebar.footer.action 槽（设置按钮上方）渲染。
 */
window.__ModuleLoader__.load({
	id: "dsh-usage",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		//#region 样式（主题变量跟随 DSH 设计系统）
		const css = ".du-panel{box-sizing:border-box;display:block;width:100%;margin:0 0 6px;padding:7px 10px 8px;text-align:left;color:var(--dsw-alias-label-primary,#e8e8e8);background:var(--dsw-alias-bg-card,transparent);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:12px;cursor:pointer;font-family:inherit}.du-panel:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}.du-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9a9a9a)}.du-date{white-space:nowrap}.du-total{font-size:16px;line-height:24px;font-weight:650;margin-top:1px;letter-spacing:.2px}.du-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#bdbdbd);margin-top:1px}.du-tok{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9a9a9a);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.du-empty{box-sizing:border-box;width:100%;margin:0 0 6px;padding:6px 10px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9a9a9a);text-align:center;border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.2));border-radius:12px}.du-rail{box-sizing:border-box;width:36px;height:36px;margin:0 0 10px;color:var(--dsw-alias-label-secondary,#bdbdbd);background:0 0;border:none;border-radius:50%;cursor:pointer;font-size:15px;font-weight:650;display:inline-flex;align-items:center;justify-content:center;font-family:inherit}.du-rail:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}";
		const tagId = "dsh-usage/sidebar.module.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-usage";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		//#endregion
		//#region 纯函数：汇总与格式化
		/** 汇总 session.list 各行 projections.values.usageToday。 */
		function sumUsage(items) {
			let totalCost = 0;
			let offPeakCost = 0;
			let peakCost = 0;
			let miss = 0;
			let hit = 0;
			let out = 0;
			let date = null;
			let any = false;
			for (const item of items) {
				const value = item?.projections?.values?.usageToday;
				if (typeof value !== "object" || value === null || typeof value.totals !== "object" || value.totals === null) continue;
				const totals = value.totals;
				any = true;
				totalCost += typeof totals.totalCost === "number" ? totals.totalCost : 0;
				offPeakCost += typeof totals.offPeakCost === "number" ? totals.offPeakCost : 0;
				peakCost += typeof totals.peakCost === "number" ? totals.peakCost : 0;
				miss += typeof totals.miss === "number" ? totals.miss : 0;
				hit += typeof totals.hit === "number" ? totals.hit : 0;
				out += typeof totals.out === "number" ? totals.out : 0;
				if (date === null && typeof value.date === "string") date = value.date;
			}
			return any ? { totalCost, offPeakCost, peakCost, miss, hit, out, date } : null;
		}
		/** 金额：>=1 两位小数，否则最多四位，去除尾零。 */
		function fmtMoney(x) {
			if (x === 0) return "0";
			return String(parseFloat(x >= 1 ? x.toFixed(2) : x.toFixed(4)));
		}
		/** token 数：千/百万缩写。 */
		function fmtTok(n) {
			if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
			if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
			return String(n);
		}
		/** '2026-08-17' -> '08-17'。 */
		function mmdd(date) {
			const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date ?? "");
			return m ? `${m[1]}-${m[2]}` : "";
		}
		//#endregion
		//#region 数据 store（可观察 + 定时刷新）
		const POLL_MS = 20000;
		function createStatsStore(fetchFn) {
			let snapshot = { status: "loading", value: null, error: null };
			const listeners = new Set();
			let timer = null;
			const emit = () => {
				for (const listener of [...listeners]) {
					try {
						listener();
					} catch (error) {
						// 渲染监听器异常不影响刷新循环
					}
				}
			};
			const refresh = async () => {
				try {
					const items = await fetchFn();
					snapshot = { status: "ready", value: items, error: null };
				} catch (error) {
					snapshot = { status: "error", value: snapshot.value, error: error instanceof Error ? error.message : String(error) };
				}
				emit();
			};
			return {
				getSnapshot: () => snapshot,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				refresh,
				start() {
					refresh();
					if (timer === null) timer = setInterval(refresh, POLL_MS);
				},
				stop() {
					if (timer !== null) clearInterval(timer);
					timer = null;
				}
			};
		}
		//#endregion
		//#region 面板组件
		function UsagePanel({ wide, useStats, refresh, t }) {
			const stats = useStats((s) => s);
			const total = react.useMemo(() => sumUsage(stats?.value ?? []), [stats]);
			if (stats?.status === "loading" && total === null) return wide ? react.createElement("div", { className: "du-empty" }, "加载中…") : null;
			if (stats?.status === "error" && total === null) return null;
			if (total === null) return wide ? react.createElement("div", { className: "du-empty" }, "今日暂无用量") : null;
			const title = `今日（${total.date}）token 用量与费用\n费用 ¥${fmtMoney(total.totalCost)}（空闲 ¥${fmtMoney(total.offPeakCost)} · 高峰 ¥${fmtMoney(total.peakCost)}）\n输入 ${fmtTok(total.miss + total.hit)} · 输出 ${fmtTok(total.out)}\n点击刷新`;
			if (!wide) {
				return react.createElement("button", {
					type: "button",
					className: "du-rail",
					title,
					"aria-label": `今日费用 ¥${fmtMoney(total.totalCost)}`,
					onClick: () => refresh()
				}, "¥");
			}
			return react.createElement("button", {
				type: "button",
				className: "du-panel",
				title,
				onClick: () => refresh()
			}, react.createElement("div", { className: "du-head" },
				react.createElement("span", null, "今日费用"),
				react.createElement("span", { className: "du-date" }, mmdd(total.date))
			),
			react.createElement("div", { className: "du-total" }, `¥${fmtMoney(total.totalCost)}`),
			react.createElement("div", { className: "du-sub" }, `空闲 ¥${fmtMoney(total.offPeakCost)} · 高峰 ¥${fmtMoney(total.peakCost)}`),
			react.createElement("div", { className: "du-tok" }, `输入 ${fmtTok(total.miss + total.hit)} · 输出 ${fmtTok(total.out)}`));
		}
		//#endregion
		//#region 插件体
		const inject = ["remote", "slots"];
		function apply(ctx) {
			const store = createStatsStore(async () => {
				const result = await ctx.remote.session.list({});
				if (!result.ok) throw new Error(`${result.error?.code ?? "error"}: ${result.error?.message ?? "session.list failed"}`);
				return result.value.items;
			});
			ctx.effect(() => {
				store.start();
				return () => store.stop();
			}, "dsh-usage: 今日费用轮询");
			ctx.on("connection/reset", () => {
				store.refresh();
			});
			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
				name: "sidebar.footer.action",
				id: "dsh-usage-panel",
				inject: () => ({
					hooks: { stats: store },
					refresh: store.refresh
				})
			}, UsagePanel));
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
