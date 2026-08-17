/**
 * dsh-usage 类型声明（供 TypeScript 消费者使用；运行时为纯 ESM JS）。
 */

/** 一个 (模型, 时段) 桶。 */
export interface UsageBucket {
  /** 输入 · 缓存未命中 tokens */
  miss: number;
  /** 输入 · 缓存命中 tokens */
  hit: number;
  /** 输出 tokens */
  out: number;
  /** 费用（CNY） */
  cost: number;
}

export interface ModelUsage {
  offPeak: UsageBucket;
  peak: UsageBucket;
  totalCost: number;
}

/** usageToday 会话投影单元的值（随 session.list / session.history 下发）。 */
export interface UsageTodayProjection {
  /** 该值覆盖的日历日（配置时区），如 '2026-08-17'。 */
  date: string;
  timezone: string;
  models: Record<string, ModelUsage>;
  totals: {
    miss: number;
    hit: number;
    out: number;
    offPeakCost: number;
    peakCost: number;
    totalCost: number;
  };
}

export type Period = 'offPeak' | 'peak';

export interface PriceBucket {
  /** [空闲时段价, 高峰时段价]，元/百万 tokens。 */
  inputCacheHit: [number, number];
  inputCacheMiss: [number, number];
  output: [number, number];
}

export interface UsageConfig {
  timezone?: string;
  peakHours?: [number, number][];
  priceTable?: Record<string, PriceBucket>;
  sessionsRoot?: string | null;
  includeWorkspaces?: 'all' | 'current' | string[];
}

/** 宿主插件入口。 */
export function apply(ctx: any, config?: UsageConfig): void;

/** 客户端（Web）插件入口。 */
export namespace client {
  function apply(ctx: any): void;
}
