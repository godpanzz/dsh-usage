/**
 * 测试夹具：生成合成会话日志（zstd / 明文两种格式），时间相对“今日（北京时）”
 * 动态生成，保证测试在任何日期运行都成立。期望值见 EXPECTED_* 常量。
 *
 * 场景设计：
 * - session-a（zstd）：deepseek-v4-flash，今日空闲时段 1M/1M/1M（费用 6.05），
 *   今日高峰时段第一次用量被同一步第二次用量覆盖（last-wins，费用 9.70）；
 *   含一行 packed 行（text-chunks），验证折叠跳过。
 * - session-b（明文）：deepseek-chat（价格表外模型）——昨日 100K/50K（不计入今日，
 *   计入 all），今日 10K/5K（计入今日、不计费）。
 *
 * 期望今日 totals：miss=3,010,000 · hit=2,000,000 · out=1,405,000 · 空闲 6.05 · 高峰 9.70 · 合计 15.75
 * 期望全部 totals：miss=3,110,000 · hit=2,000,000 · out=1,455,000 · 合计 15.75
 *
 * @module dsh-usage/test/fixtures
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { dayRange, zonedParts } from '../lib/pricing.js';

const TZ = 'Asia/Shanghai';
const FLASH = 'deepseek-v4-flash';
const UNPRICED = 'deepseek-chat';

/** 期望的今日 totals（跨两会话汇总）。 */
export const EXPECTED_TODAY = {
  miss: 3_010_000,
  hit: 2_000_000,
  out: 1_405_000,
  offPeakCost: 6.05,
  peakCost: 9.7,
  totalCost: 15.75,
};

/** 期望的全部历史 totals。 */
export const EXPECTED_ALL = {
  miss: 3_110_000,
  hit: 2_000_000,
  out: 1_455_000,
  totalCost: 15.75,
};

export const EXPECTED_UNPRICED = [UNPRICED];

/** 构建一条会话事件。 */
function ev(type, seq, time, data = {}) {
  return { type, seq, time, data };
}

/** 生成 JSONL 文本。 */
function jsonl(events) {
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

/**
 * 创建夹具会话根目录，返回 { root, tOff, tPeak, tYesterday, todayLabel }。
 * tOff = 今日北京 08:00（空闲），tPeak = 今日北京 15:00（高峰），
 * tYesterday = 昨日北京 12:00。
 */
export async function createFixtureRoot() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-usage-fixture-'));
  const now = Date.now();
  const parts = zonedParts(now, TZ);
  const { start: dayStart } = dayRange(parts.year, parts.month, parts.day, TZ);
  const hour = 3600 * 1000;
  const tOff = dayStart + 8 * hour; // 今日 08:00（空闲）
  const tPeak = dayStart + 15 * hour; // 今日 15:00（高峰）
  const tYesterday = dayStart - 24 * hour + 12 * hour; // 昨日 12:00
  const t0 = dayStart + 30 * 60 * 1000;

  // ---- session-a（zstd 压缩；目录名即会话 id，符合持久化布局）----
  const dirA = join(root, '--fixture--', 'session-a');
  await mkdir(dirA, { recursive: true });
  const headerA = {
    type: 'session', version: 0, id: 'session-a', createdAt: t0,
    cwd: root, delegationDepth: 0,
  };
  const eventsA = [
    headerA,
    ev('request/header', 1, t0, { header: { config: { provider: 'deepseek-official', model: FLASH } } }),
    ev('turn/start', 2, t0, { turn: 1 }),
    ev('step/start', 3, tOff, { turn: 1, step: 1 }),
    ev('assistant/chunk', 4, tOff, { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, reasoningTokens: 100_000 } } }),
    ev('assistant/message', 5, tOff, { turn: 1, step: 1, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-official', model: FLASH } }, usage: null }),
    ev('step/end', 6, tOff, { turn: 1, step: 1 }),
    ev('turn/end', 7, tOff, { turn: 1, step: 1 }),
    // packed 行（无用量信息，必须被折叠跳过）
    ev('text-chunks', 8, tOff, { turn: 2, step: 1, seq0: 0, time0: tOff, dt: [] }),
    ev('turn/start', 9, tPeak, { turn: 2 }),
    ev('step/start', 10, tPeak, { turn: 2, step: 1 }),
    ev('assistant/chunk', 11, tPeak, { turn: 2, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 500_000 } } }),
    // 同一步第二次用量：last-wins，覆盖上面这条
    ev('assistant/chunk', 12, tPeak, { turn: 2, step: 1, chunk: { type: 'usage', usage: { inputTokens: 2_000_000, outputTokens: 400_000, cacheReadTokens: 1_000_000 } } }),
    ev('assistant/message', 13, tPeak, { turn: 2, step: 1, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-official', model: FLASH } }, usage: null }),
    ev('step/end', 14, tPeak, { turn: 2, step: 1 }),
    ev('turn/end', 15, tPeak, { turn: 2, step: 1 }),
  ];
  await writeFile(join(dirA, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(jsonl(eventsA), 'utf8')));

  // ---- session-b（明文 jsonl；价格表外模型）----
  const dirB = join(root, '--fixture--', 'session-b');
  await mkdir(dirB, { recursive: true });
  const headerB = {
    type: 'session', version: 0, id: 'session-b', createdAt: t0,
    cwd: root, delegationDepth: 0,
  };
  const eventsB = [
    headerB,
    ev('request/header', 1, tYesterday, { header: { config: { provider: 'deepseek-official', model: UNPRICED } } }),
    ev('turn/start', 2, tYesterday, { turn: 1 }),
    ev('step/start', 3, tYesterday, { turn: 1, step: 1 }),
    ev('assistant/chunk', 4, tYesterday, { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 0 } } }),
    ev('assistant/message', 5, tYesterday, { turn: 1, step: 1, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-official', model: UNPRICED } }, usage: null }),
    ev('step/end', 6, tYesterday, { turn: 1, step: 1 }),
    ev('turn/end', 7, tYesterday, { turn: 1, step: 1 }),
    ev('turn/start', 8, tOff, { turn: 2 }),
    ev('step/start', 9, tOff, { turn: 2, step: 1 }),
    ev('assistant/chunk', 10, tOff, { turn: 2, step: 1, chunk: { type: 'usage', usage: { inputTokens: 10_000, outputTokens: 5_000, cacheReadTokens: 0 } } }),
    ev('assistant/message', 11, tOff, { turn: 2, step: 1, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-official', model: UNPRICED } }, usage: null }),
    ev('step/end', 12, tOff, { turn: 2, step: 1 }),
    ev('turn/end', 13, tOff, { turn: 2, step: 1 }),
  ];
  await writeFile(join(dirB, 'session.jsonl'), jsonl(eventsB), 'utf8');

  return { root, tOff, tPeak, tYesterday };
}
