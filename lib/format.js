/**
 * 报告渲染：把 buildReport() 的结果格式化成适合 Web 聊天展示的文本。
 *
 * @module dsh-usage/format
 */
import { zonedParts } from './pricing.js';

/** 表格列宽（字符）。 */
const W = { model: 20, miss: 14, hit: 14, out: 12, cost: 14 };
const SEP = '  ';

const padEnd = (s, width) => (s.length >= width ? s : s + ' '.repeat(width - s.length));
const padStart = (s, width) => (s.length >= width ? s : s.padStart(width));

/** 千分位整数。 */
export function fmtInt(n) {
  return Math.trunc(n).toLocaleString('en-US');
}

/** 金额：>=1 显示 2 位小数，否则最多 4 位；去除多余的尾零。 */
export function fmtMoney(x) {
  if (x === 0) return '0';
  return String(parseFloat(x >= 1 ? x.toFixed(2) : x.toFixed(4)));
}

/** 高峰时段文案，如 “09:00–12:00、14:00–18:00”。 */
export function fmtPeakHours(peakHours) {
  return peakHours.map(([start, end]) => `${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00`).join('、');
}

/** 北京时间 HH:MM。 */
export function fmtClock(ms, timezone) {
  const p = zonedParts(ms, timezone);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** 累计两个桶。 */
function addBuckets(a, b) {
  return {
    miss: a.miss + b.miss,
    hit: a.hit + b.hit,
    out: a.out + b.out,
    missCost: a.missCost + b.missCost,
    hitCost: a.hitCost + b.hitCost,
    outCost: a.outCost + b.outCost,
    total: a.total + b.total,
  };
}

function bucketHasTokens(bucket) {
  return bucket.miss > 0 || bucket.hit > 0 || bucket.out > 0;
}

/** 一行数据：<label> <miss> <hit> <out> <cost>。 */
function dataRow(label, bucket, includeCost = true) {
  const parts = [
    padEnd(label, W.model),
    padStart(fmtInt(bucket.miss), W.miss),
    padStart(fmtInt(bucket.hit), W.hit),
    padStart(fmtInt(bucket.out), W.out),
    includeCost ? padStart(fmtMoney(bucket.total), W.cost) : padStart('—', W.cost),
  ];
  return parts.join(SEP);
}

/**
 * 渲染报告文本。
 * @param {object} report - buildReport() 的返回值。
 * @param {object} config - 解析后的配置（用于说明文字）。
 */
export function formatReport(report, config) {
  const lines = [];
  lines.push('📊 DSH Token 用量与费用');
  lines.push(`统计范围：${report.rangeLabel}`);
  lines.push(`峰谷计费：高峰 ${fmtPeakHours(config.peakHours)}；其余为空闲时段（半价）`);
  lines.push(`会话日志：扫描 ${report.filesScanned} 个，其中 ${report.filesWithUsage} 个含用量事件`);

  if (!report.hasUsage) {
    if (report.lastSampleTime) {
      lines.push('');
      lines.push('该时段内暂无 token 用量记录。');
      lines.push(`（数据截至 ${fmtClock(report.lastSampleTime, config.timezone)} ${config.timezone}）`);
    } else {
      lines.push('');
      lines.push('未找到任何 token 用量记录（确认会话日志目录存在且已产生用量）。');
    }
    return lines.join('\n');
  }

  const { models, totals, unpriced } = report;

  // 表头
  const header = [
    padEnd('模型/时段', W.model),
    padEnd('输入未命中', W.miss),
    padEnd('输入命中', W.hit),
    padEnd('输出', W.out),
    padEnd('费用(CNY)', W.cost),
  ].join(SEP);
  lines.push('');
  lines.push(header);

  const modelNames = [...models.keys()].sort();
  for (const modelName of modelNames) {
    const model = models.get(modelName);
    lines.push(modelName.length >= W.model ? modelName : padEnd(modelName, W.model).trimEnd());
    const offPeak = model.periods.offPeak;
    const peak = model.periods.peak;
    if (bucketHasTokens(offPeak)) lines.push(dataRow('  空闲(半价)', offPeak, model.priced));
    if (bucketHasTokens(peak)) lines.push(dataRow('  高峰', peak, model.priced));
    const subtotal = addBuckets(offPeak, peak);
    lines.push(dataRow('  小计', subtotal, model.priced));
    lines.push('');
  }

  // 合计
  const totalLabel = report.rangeLabel.includes('今日') ? '合计（今日）' : '合计';
  const totalWidth = W.model + W.miss + W.hit + W.out + SEP.length * 4;
  lines.push(`${padEnd(totalLabel, totalWidth)}${padStart(`¥${fmtMoney(totals.overall.total)}`, W.cost)}`);
  lines.push(`  空闲 ¥${fmtMoney(totals.offPeak.total)} · 高峰 ¥${fmtMoney(totals.peak.total)}`);
  lines.push('');

  // 未配置价格的模型
  if (unpriced.length > 0) {
    const details = unpriced
      .map((modelName) => {
        const model = models.get(modelName);
        const sum = addBuckets(model.periods.offPeak, model.periods.peak);
        return `${modelName}（输入 ${fmtInt(sum.miss + sum.hit)} · 输出 ${fmtInt(sum.out)}）`;
      })
      .join('、');
    lines.push(`未配置价格的模型：${details} — 可在插件 config.priceTable 中补充价格。`);
    lines.push('');
  }

  if (report.warnings.length > 0) {
    for (const warning of report.warnings.slice(0, 3)) lines.push(`⚠️ ${warning}`);
    if (report.warnings.length > 3) lines.push(`⚠️ 另有 ${report.warnings.length - 3} 个日志读取告警`);
    lines.push('');
  }

  if (report.lastSampleTime) {
    lines.push(`（数据截至 ${fmtClock(report.lastSampleTime, config.timezone)} ${config.timezone}）`);
  }
  lines.push('价格依据：DeepSeek 官方定价（元/百万 tokens，峰谷计费 2026-08-17 生效）；可在插件配置中修改。');
  return lines.join('\n');
}
