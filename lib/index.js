/**
 * dsh-usage — DSH 插件：统计今日（或指定日期）token 用量与费用。
 *
 * 功能：
 * - 扫描 $DSH_HOME/sessions 下所有会话日志（JSONL / zstd），折叠每次模型调用的
 *   usage（输入未命中 / 输入命中 / 输出），按模型归集；
 * - 按 DeepSeek 峰谷定价（北京时间高峰 09:00–12:00、14:00–18:00，其余空闲半价）
 *   计算费用；
 * - 注册 `/usage` 命令：`/usage [today|yesterday|YYYY-MM-DD|all]`（默认今日）；
 * - 注册 `usageToday` 会话投影单元：每个会话“今日”的用量与费用随
 *   session.list / session.history 的 projections 下发，供 Web 左侧栏面板展示。
 *
 * @module dsh-usage
 */
import { resolveConfig } from './config.js';
import { buildReport } from './report.js';
import { formatReport } from './format.js';
import { usageTodayProjectionDefinition } from './projection.js';

const name = 'dsh-usage';
const inject = ['commands'];

const USAGE_TEXT = '/usage [today|yesterday|YYYY-MM-DD|all]（默认统计今日）';

/**
 * 执行 /usage 命令。
 * @param {object} invocation - { rawInput, agent, ... }。
 * @param {object} ctx - 插件上下文。
 * @param {object} config - 解析后的配置。
 */
async function executeUsage(invocation, ctx, config) {
  const raw = String(invocation.rawInput ?? '').trim();
  let rangeSpec;
  if (raw === '' || raw === 'today') {
    rangeSpec = { kind: 'today' };
  } else if (raw === 'yesterday') {
    rangeSpec = { kind: 'yesterday' };
  } else if (raw === 'all') {
    rangeSpec = { kind: 'all' };
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    rangeSpec = { kind: 'date', date: raw };
  } else {
    return { kind: 'error', text: `无法识别的参数 “${raw}”。用法：${USAGE_TEXT}` };
  }
  try {
    const report = await buildReport(config, rangeSpec);
    return { kind: 'success', text: formatReport(report, config) };
  } catch (error) {
    return { kind: 'error', text: `统计失败：${error?.message ?? String(error)}` };
  }
}

/**
 * 插件入口：注册全局 `/usage` 命令与 `usageToday` 会话投影单元。
 * @param {object} ctx - 插件上下文（含 commands 服务）。
 * @param {object} [config] - cordis.patch.yml 中的 config。
 */
function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  ctx.commands.register({
    name: 'usage',
    description: '统计今日（或指定日期）token 用量与费用，按模型价格与峰谷计费',
    input: { hint: '[today|yesterday|YYYY-MM-DD|all]' },
    handler: (invocation) => executeUsage(invocation, ctx, resolved),
  });
  // 会话投影：把“今日费用”随 session.list / session.history 下发到 Web 端。
  // 没有 sessionProjections 的组合（如 headless）不会注册，命令仍可用。
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register(usageTodayProjectionDefinition(resolved));
  });
}

export { apply, inject, name };
