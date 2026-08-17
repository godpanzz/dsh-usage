/**
 * 汇总统计报告：扫描会话日志 → 折叠用量 → 按模型与峰谷时段聚合 → 计费。
 *
 * @module dsh-usage/report
 */
import { join } from 'node:path';
import { dateNDaysAgo, dayRange, zonedParts } from './pricing.js';
import { aggregateSamples, decodeSessionLog, dshHome, foldUsageFromLog, parseSessionHeader, walkSessionFiles } from './sessions.js';

/** 并行处理文件的并发上限。 */
const CONCURRENCY = 8;

/**
 * 处理单个会话日志文件，返回 { samples, count } 或 { error }。
 * 按 includeWorkspaces 过滤；损坏/不完整日志不中断整体统计。
 */
async function processFile(filePath, config) {
  try {
    const text = await decodeSessionLog(filePath);
    if (config.includeWorkspaces !== 'all') {
      const header = parseSessionHeader(text);
      const cwd = header?.cwd;
      if (typeof cwd === 'string') {
        if (config.includeWorkspaces === 'current' && cwd !== process.cwd()) return null;
        if (Array.isArray(config.includeWorkspaces) && !config.includeWorkspaces.some((prefix) => cwd.startsWith(prefix))) return null;
      }
    }
    const samples = foldUsageFromLog(text);
    return { samples, count: samples.size };
  } catch (error) {
    return { error };
  }
}

/**
 * 构建统计报告。
 * @param {object} config - resolveConfig() 的结果。
 * @param {{kind: 'today'|'yesterday'|'date'|'all', date?: string}} rangeSpec
 * @returns {Promise<object>} 报告对象（供 formatReport 渲染）。
 */
export async function buildReport(config, rangeSpec) {
  const now = Date.now();
  const root = config.sessionsRoot ?? join(dshHome(), 'sessions');
  const files = await walkSessionFiles(root);

  let range;
  let rangeLabel;
  if (rangeSpec.kind === 'all') {
    range = { start: 0, end: Number.POSITIVE_INFINITY };
    rangeLabel = '全部历史';
  } else if (rangeSpec.kind === 'today') {
    const p = zonedParts(now, config.timezone);
    range = dayRange(p.year, p.month, p.day, config.timezone);
    rangeLabel = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}（${config.timezone}，今日）`;
  } else if (rangeSpec.kind === 'yesterday') {
    const d = dateNDaysAgo(now, 1, config.timezone);
    range = { start: d.start, end: d.end };
    rangeLabel = `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}（${config.timezone}，昨日）`;
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rangeSpec.date);
    if (!match) throw new Error(`非法日期 "${rangeSpec.date}"，应为 YYYY-MM-DD`);
    const [, year, month, day] = match;
    range = dayRange(Number(year), Number(month), Number(day), config.timezone);
    rangeLabel = `${year}-${month}-${day}（${config.timezone}）`;
  }

  // 以固定并发处理日志文件
  const results = [];
  let cursor = 0;
  const warnings = [];
  while (cursor < files.length) {
    const batch = files.slice(cursor, cursor + CONCURRENCY);
    cursor += CONCURRENCY;
    const settled = await Promise.all(batch.map((file) => processFile(file, config)));
    for (let i = 0; i < settled.length; i += 1) {
      const result = settled[i];
      if (result === null) continue;
      if (result.error) {
        warnings.push(`${batch[i]}: ${result.error?.message ?? String(result.error)}`);
        continue;
      }
      results.push(result);
    }
  }

  const filesScanned = results.length;
  const filesWithUsage = results.filter((r) => r.count > 0).length;
  const allSamples = [];
  for (const result of results) for (const sample of result.samples.values()) allSamples.push(sample);

  const { models, totals, unpriced } = aggregateSamples(allSamples, config, range);

  // 最新样本时间（用于“数据截至”提示）
  let lastSampleTime = 0;
  for (const sample of allSamples) {
    if (sample.time > lastSampleTime) lastSampleTime = sample.time;
  }

  return {
    rangeLabel,
    filesScanned,
    filesWithUsage,
    warnings,
    models,
    totals,
    unpriced,
    lastSampleTime: lastSampleTime || null,
    now,
    timezone: config.timezone,
    peakHours: config.peakHours,
    hasUsage: allSamples.length > 0 && (totals.overall.miss > 0 || totals.overall.hit > 0 || totals.overall.out > 0),
    sampleCount: allSamples.length,
  };
}
