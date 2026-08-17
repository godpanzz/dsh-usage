/**
 * sessionProjections 投影单元：usageToday —— 每个会话“今日（峰谷计费）”的用量与费用。
 *
 * 状态：全量样本数组（每个 (turn, step) 最后一次报告的 usage，带事件时间与当时模型），
 * 纯 JSON，可被 dsh-session-projection-cache 持久化；view() 在服务时刻按当前
 * “今日”日界（配置时区）重新计算费用，因此无论会话是热是冷、跨午夜与否，
 * 快照永远反映当前这一天的用量，且高峰/空闲划分按事件实际发生时间判定。
 *
 * 该单元挂在 ctx.sessionProjections 上（dsh-base 已挂载注册表，web-app 已挂载
 * 持久化缓存）；会话列表（session.list）与历史尾页（session.history）都会携带
 * 每个注册单元的 values.usageToday，客户端据此汇总展示。
 *
 * @module dsh-usage/projection
 */
import { z } from 'zod';
import { costFor, dayRange, isPeakHour, zonedParts } from './pricing.js';

const pad = (n) => String(n).padStart(2, '0');

/** 一个 (模型, 时段) 桶的 wire 形状。 */
const bucketSchema = z.object({
  miss: z.number(),
  hit: z.number(),
  out: z.number(),
  cost: z.number(),
}).strict();

const modelSchema = z.object({
  offPeak: bucketSchema,
  peak: bucketSchema,
  totalCost: z.number(),
}).strict();

/** usageToday 单元的 wire 值。 */
export const usageTodaySchema = z.object({
  /** 该值覆盖的日历日（配置时区），如 '2026-08-17'。 */
  date: z.string(),
  timezone: z.string(),
  models: z.record(z.string(), modelSchema),
  totals: z.object({
    miss: z.number(),
    hit: z.number(),
    out: z.number(),
    offPeakCost: z.number(),
    peakCost: z.number(),
    totalCost: z.number(),
  }).strict(),
}).strict();

const empty = () => ({ miss: 0, hit: 0, out: 0, cost: 0 });

/**
 * 依据当前“今日”日界，把样本状态折叠成费用视图。
 * @param {{model: string|null, samples: Array<{key: string, time: number, model: string|null, usage: object}>}} state
 * @param {object} config - resolveConfig() 的结果。
 */
export function viewUsageToday(state, config) {
  const now = Date.now();
  const parts = zonedParts(now, config.timezone);
  const range = dayRange(parts.year, parts.month, parts.day, config.timezone);
  const date = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
  const models = new Map();
  const totals = { miss: 0, hit: 0, out: 0, offPeakCost: 0, peakCost: 0, totalCost: 0 };

  for (const sample of state.samples) {
    if (!(sample.time >= range.start && sample.time < range.end)) continue;
    if (typeof sample.model !== 'string') continue;
    const local = zonedParts(sample.time, config.timezone);
    const period = isPeakHour(local.hour, config.peakHours) ? 'peak' : 'offPeak';
    const price = config.priceTable[sample.model];

    let model = models.get(sample.model);
    if (!model) {
      model = { offPeak: empty(), peak: empty() };
      models.set(sample.model, model);
    }
    const bucket = model[period];
    if (price) {
      const cost = costFor(sample.usage, price, period);
      bucket.miss += cost.missTokens;
      bucket.hit += cost.hitTokens;
      bucket.out += cost.outTokens;
      bucket.cost += cost.total;
      totals.miss += cost.missTokens;
      totals.hit += cost.hitTokens;
      totals.out += cost.outTokens;
      if (period === 'peak') totals.peakCost += cost.total;
      else totals.offPeakCost += cost.total;
      totals.totalCost += cost.total;
    } else {
      const miss = sample.usage.inputTokens ?? 0;
      const hit = sample.usage.cacheReadTokens ?? 0;
      const out = sample.usage.outputTokens ?? 0;
      bucket.miss += miss;
      bucket.hit += hit;
      bucket.out += out;
      totals.miss += miss;
      totals.hit += hit;
      totals.out += out;
    }
  }

  const modelValues = {};
  for (const [model, buckets] of models) {
    modelValues[model] = {
      offPeak: buckets.offPeak,
      peak: buckets.peak,
      totalCost: buckets.offPeak.cost + buckets.peak.cost,
    };
  }

  return {
    date,
    timezone: config.timezone,
    models: modelValues,
    totals,
  };
}

/**
 * 创建 usageToday 投影单元定义。
 * @param {object} config - resolveConfig() 的结果（view 关闭引用它）。
 */
export function usageTodayProjectionDefinition(config) {
  return {
    key: 'usageToday',
    schema: usageTodaySchema,
    init: () => ({ model: null, samples: [] }),
    /**
     * 逐事件折叠：request/header 追踪当前模型；assistant/chunk 与
     * assistant/message 的 usage 作为该 (turn, step) 的样本（同一
     * (turn, step) 只保留最后一次，日志保证同类样本相邻）。
     * 无关事件必须原样返回 state（同引用门控）。
     */
    apply: (state, event) => {
      if (event.type === 'request/header') {
        const model = event.data?.header?.config?.model;
        if (typeof model === 'string' && model && model !== state.model) {
          return { ...state, model };
        }
        return state;
      }
      let turn;
      let step;
      let usage;
      if (event.type === 'assistant/chunk') {
        const data = event.data;
        if (data?.chunk?.type !== 'usage' || typeof data.chunk.usage !== 'object' || data.chunk.usage === null) return state;
        turn = data.turn;
        step = data.step;
        usage = data.chunk.usage;
      } else if (event.type === 'assistant/message') {
        const data = event.data;
        if (typeof data?.usage !== 'object' || data.usage === null) return state;
        turn = data.turn;
        step = data.step;
        usage = data.usage;
      } else {
        return state;
      }
      if (typeof turn !== 'number' || typeof step !== 'number') return state;
      const key = `${turn}:${step}`;
      const sample = { key, time: event.time, model: state.model, usage };
      const samples = state.samples;
      const last = samples.length > 0 ? samples[samples.length - 1] : undefined;
      if (last !== undefined && last.key === key) {
        return { ...state, samples: [...samples.slice(0, -1), sample] };
      }
      return { ...state, samples: [...samples, sample] };
    },
    view: (state) => viewUsageToday(state, config),
    stateVersion: 1,
  };
}
