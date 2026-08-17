/**
 * 插件配置解析与校验。
 *
 * 支持的配置键（均可选）：
 * - timezone: string（默认 'Asia/Shanghai'）— 计费时区（峰谷以北京时间为准）。
 * - peakHours: [number, number][]（默认 [[9,12],[14,18]]）— 高峰时段（整点、左闭右开）。
 * - priceTable: { model: { inputCacheHit: [空闲, 高峰], inputCacheMiss: [...], output: [...] } }
 *   （默认见 DEFAULT_PRICE_TABLE）— 模型价格表，单位元/百万 tokens。
 * - sessionsRoot: string | null（默认 $DSH_HOME/sessions）— 会话日志根目录。
 * - includeWorkspaces: 'all' | 'current' | string[]（默认 'all'）— 统计哪些工作区
 *   （'current' 仅统计 cwd 等于当前进程工作目录的会话；数组按 cwd 前缀匹配）。
 *
 * @module dsh-usage/config
 */
import { DEFAULT_PEAK_HOURS, DEFAULT_PRICE_TABLE, DEFAULT_TIMEZONE, normalizePriceTable } from './pricing.js';

const CONFIG_KEYS = new Set(['timezone', 'peakHours', 'priceTable', 'sessionsRoot', 'includeWorkspaces']);

function validatePeakHours(value) {
  if (!Array.isArray(value) || value.length === 0) throw new Error('dsh-usage: peakHours 必须是 [startHour, endHour] 数组');
  return value.map((window) => {
    if (!Array.isArray(window) || window.length !== 2) throw new Error('dsh-usage: peakHours 每项必须是 [startHour, endHour]');
    const [start, end] = window;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) {
      throw new Error(`dsh-usage: 高峰时段 ${JSON.stringify(window)} 非法（须 0<=start<end<=24 的整数）`);
    }
    return Object.freeze([start, end]);
  });
}

/**
 * 解析并校验插件配置。
 * @param {object} [config] - cordis.patch.yml 中传入的 config。
 */
export function resolveConfig(config = {}) {
  if (typeof config !== 'object' || config === null) throw new Error('dsh-usage: config 必须是对象');

  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key));
  if (unknown.length > 0) {
    console.warn(`dsh-usage: 忽略未知配置项：${unknown.join(', ')}`);
  }

  const timezone = config.timezone ?? DEFAULT_TIMEZONE;
  if (typeof timezone !== 'string' || timezone.length === 0) throw new Error('dsh-usage: timezone 必须是 IANA 时区字符串');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new Error(`dsh-usage: 无效的 timezone "${timezone}"`);
  }

  const peakHours = config.peakHours === undefined ? DEFAULT_PEAK_HOURS : validatePeakHours(config.peakHours);

  const priceTable = config.priceTable === undefined ? DEFAULT_PRICE_TABLE : normalizePriceTable(config.priceTable);

  const sessionsRoot = config.sessionsRoot ?? null;
  if (sessionsRoot !== null && typeof sessionsRoot !== 'string') throw new Error('dsh-usage: sessionsRoot 必须是字符串路径');

  const includeWorkspaces = config.includeWorkspaces ?? 'all';
  if (includeWorkspaces !== 'all' && includeWorkspaces !== 'current' && !Array.isArray(includeWorkspaces)) {
    throw new Error("dsh-usage: includeWorkspaces 必须是 'all'、'current' 或 cwd 前缀字符串数组");
  }

  return { timezone, peakHours, priceTable, sessionsRoot, includeWorkspaces };
}
