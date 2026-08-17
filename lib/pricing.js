/**
 * 模型价格表与峰谷（错峰）计费规则。
 *
 * 价格依据：DeepSeek 官方「模型 & 价格」页（https://api-docs.deepseek.com/zh-cn/quick_start/pricing），
 * 峰谷定价于 2026-08-17 生效：高峰时段为北京时间 09:00–12:00、14:00–18:00，
 * 其余为空闲时段，空闲时段价格为高峰时段价格的一半。
 *
 * 价格单位：元（CNY）/ 百万 tokens。
 * 每个计费桶为一个二元数组：[空闲时段价, 高峰时段价]。
 *
 * @module dsh-usage/pricing
 */

/** 默认模型价格表（CNY/百万 tokens）。 */
export const DEFAULT_PRICE_TABLE = Object.freeze({
  'deepseek-v4-flash': Object.freeze({
    // 输入 · 缓存命中
    inputCacheHit: Object.freeze([0.05, 0.1]),
    // 输入 · 缓存未命中
    inputCacheMiss: Object.freeze([1.5, 3.0]),
    // 输出
    output: Object.freeze([4.5, 9.0]),
  }),
  'deepseek-v4-pro': Object.freeze({
    inputCacheHit: Object.freeze([0.15, 0.3]),
    inputCacheMiss: Object.freeze([4.5, 9.0]),
    output: Object.freeze([13.5, 27.0]),
  }),
});

/** 默认高峰时段（北京时间，[开始小时, 结束小时)，整点区间）。 */
export const DEFAULT_PEAK_HOURS = Object.freeze([
  Object.freeze([9, 12]),
  Object.freeze([14, 18]),
]);

/** 默认时区：峰谷计费以北京时间为准。 */
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** 一个（模型, 时段）桶内累计的 token 与费用。 */
export function emptyBucket() {
  return {
    miss: 0, // 输入 · 缓存未命中 tokens
    hit: 0, // 输入 · 缓存命中 tokens
    out: 0, // 输出 tokens
    missCost: 0,
    hitCost: 0,
    outCost: 0,
    total: 0,
  };
}

/** 判断某小时是否处于高峰时段。 */
export function isPeakHour(hour, peakHours = DEFAULT_PEAK_HOURS) {
  for (const [start, end] of peakHours) {
    if (hour >= start && hour < end) return true;
  }
  return false;
}

/**
 * 按 IANA 时区把 epoch 毫秒拆成当地时间字段。
 * @param {number} ms - epoch 毫秒。
 * @param {string} timezone - IANA 时区，如 'Asia/Shanghai'。
 */
export function zonedParts(ms, timezone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const part of dtf.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** 时区偏移（当地墙钟 - UTC），毫秒。 */
export function tzOffsetMs(ms, timezone) {
  const p = zonedParts(ms, timezone);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUTC - ms;
}

/** 指定时区下某日历日的 [start, end) epoch 毫秒区间。 */
export function dayRange(year, month, day, timezone) {
  const noonUTC = Date.UTC(year, month - 1, day, 12);
  const offset = tzOffsetMs(noonUTC, timezone);
  const start = Date.UTC(year, month - 1, day) - offset;
  return { start, end: start + 24 * 60 * 60 * 1000 };
}

/** 距今 n 天（按时区日历）的日期与区间。 */
export function dateNDaysAgo(now, n, timezone) {
  const p = zonedParts(now, timezone);
  const todayNoonUTC = Date.UTC(p.year, p.month - 1, p.day, 12);
  const targetNoonUTC = todayNoonUTC - n * 86400000;
  const q = zonedParts(targetNoonUTC, timezone);
  const offset = tzOffsetMs(targetNoonUTC, timezone);
  const start = Date.UTC(q.year, q.month - 1, q.day) - offset;
  return { year: q.year, month: q.month, day: q.day, start, end: start + 86400000 };
}

/**
 * 计算一份 usage 在指定时段（'offPeak' | 'peak'）的费用。
 * 说明：reasoningTokens 是输出的一部分，不额外计费；cacheWriteTokens 未计费（DeepSeek 暂未对缓存写入收费）。
 * @param {object} usage - { inputTokens, outputTokens, cacheReadTokens, ... }。
 * @param {object} price - { inputCacheHit: [offPeak, peak], inputCacheMiss: [...], output: [...] }。
 * @param {'offPeak'|'peak'} period
 */
export function costFor(usage, price, period) {
  const index = period === 'peak' ? 1 : 0;
  const missTokens = usage.inputTokens ?? 0;
  const hitTokens = usage.cacheReadTokens ?? 0;
  const outTokens = usage.outputTokens ?? 0;
  const missCost = (missTokens / 1e6) * price.inputCacheMiss[index];
  const hitCost = (hitTokens / 1e6) * price.inputCacheHit[index];
  const outCost = (outTokens / 1e6) * price.output[index];
  return { missTokens, hitTokens, outTokens, missCost, hitCost, outCost, total: missCost + hitCost + outCost };
}

/** 校验并规范化一份自定义价格表；非法则抛错。 */
export function normalizePriceTable(table) {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error('dsh-usage: priceTable 必须是对象 { model: { inputCacheHit, inputCacheMiss, output } }');
  }
  const out = {};
  for (const [model, buckets] of Object.entries(table)) {
    if (typeof buckets !== 'object' || buckets === null) throw new Error(`dsh-usage: 模型 "${model}" 的价格必须是对象`);
    const normalized = {};
    for (const key of ['inputCacheHit', 'inputCacheMiss', 'output']) {
      const value = buckets[key];
      if (!Array.isArray(value) || value.length !== 2 || !value.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
        throw new Error(`dsh-usage: 模型 "${model}" 的 ${key} 必须是 [空闲价, 高峰价] 两个非负数字`);
      }
      normalized[key] = Object.freeze([value[0], value[1]]);
    }
    out[model] = Object.freeze(normalized);
  }
  return out;
}
