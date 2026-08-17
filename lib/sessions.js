/**
 * 会话日志扫描、解码与 token 用量折叠。
 *
 * 会话日志布局（见 @deepseek-ai/dsh-session-persistence-jsonl）：
 *   <sessionsRoot>/--<normalized-cwd>--/<session-id>/session.jsonl.zstd
 * 压缩格式为「拼接的 Zstandard 帧」：头帧 + 每批 append 一帧；正在写入的会话
 * 最后一帧可能不完整，读取时按帧解码并容忍不完整的尾帧。
 *
 * 用量来源：
 * - assistant/chunk 事件中 chunk.type === 'usage' 的 usage 对象
 *   （{ inputTokens, outputTokens, cacheReadTokens, reasoningTokens }，
 *   inputTokens 为缓存未命中部分，cacheReadTokens 为命中部分，reasoningTokens 属于输出）；
 * - assistant/message 事件 data.usage 非空时作为同 (turn, step) 的兜底样本。
 * 同一 (turn, step) 只保留最后一个样本（与 dsh-token-meter 语义一致，避免重试/最终消息重复计费）。
 *
 * @module dsh-usage/sessions
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import { costFor, emptyBucket, isPeakHour, zonedParts } from './pricing.js';

/** Zstandard 帧魔数（小端 uint32：0xFD2FB528）。 */
const ZSTD_MAGIC = 0xFD2FB528;

/** 打包块行类型（无用量信息，跳过）。 */
const PACKED_TYPES = new Set(['text-chunks', 'reasoning-chunks', 'tool-call-chunks']);

/** 会话日志文件名。 */
const LOG_FILE_NAMES = new Set(['session.jsonl.zstd', 'session.jsonl']);

/** 扫描时的最大目录深度（root/workspace/session/file）。 */
const MAX_DEPTH = 5;

/** DeepSeek Harness 数据根目录（$DSH_HOME 或 ~/.dsh）。 */
export function dshHome() {
  return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
}

/**
 * 扫描拼接式 zstd 帧，返回完整帧的 [start, end) 区间。
 * 结构异常或不完整的尾帧会被忽略（容忍正在写入的会话），
 * 与持久化后端的崩溃恢复语义一致。
 * @param {Buffer} buffer
 * @returns {{start: number, end: number}[]}
 */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset === buffer.length) break;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) break; // 保留位被置位 —— 视为异常尾部
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    let lastBlock = false;
    for (;;) {
      if (buffer.length - offset < 3) break;
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) break; // 保留块类型 —— 异常
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) break;
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (!lastBlock) break; // 尾帧不完整
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/** 读取并解码一个会话日志，返回其 JSONL 文本。 */
export async function decodeSessionLog(filePath) {
  const data = await readFile(filePath);
  if (filePath.endsWith('.zstd')) {
    const frames = scanZstdFrames(data);
    let text = '';
    for (const { start, end } of frames) {
      try {
        text += zstdDecompressSync(data.subarray(start, end)).toString('utf8');
      } catch {
        break; // 帧损坏/不完整 —— 停止
      }
    }
    return text;
  }
  return data.toString('utf8');
}

/** 解析日志首行（session 头），返回 { id, cwd, createdAt } 或 null。 */
export function parseSessionHeader(text) {
  const end = text.indexOf('\n');
  const line = end === -1 ? text : text.slice(0, end);
  try {
    const header = JSON.parse(line);
    if (typeof header === 'object' && header !== null && header.type === 'session') return header;
  } catch {
    // 忽略
  }
  return null;
}

/** 递归发现所有 session.jsonl* 日志文件。 */
export async function walkSessionFiles(root, depth = 0) {
  if (depth > MAX_DEPTH) return [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await walkSessionFiles(full, depth + 1)));
    } else if (entry.isFile() && LOG_FILE_NAMES.has(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/**
 * 折叠一份日志文本中的用量样本。
 * @param {string} text - JSONL 文本。
 * @returns {Map<string, {time: number, provider: string|null, model: string|null, usage: object}>}
 *   键为 `${turn}:${step}`，值为该步最后报告的用量样本。
 */
export function foldUsageFromLog(text) {
  let currentProvider = null;
  let currentModel = null;
  const samples = new Map();
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event !== 'object' || event === null || typeof event.type !== 'string') continue;
    if (PACKED_TYPES.has(event.type)) continue;
    const time = typeof event.time === 'number' ? event.time : 0;
    switch (event.type) {
      case 'request/header': {
        const header = event.data?.header;
        const config = header?.config;
        if (config) {
          if (typeof config.provider === 'string' && config.provider) currentProvider = config.provider;
          if (typeof config.model === 'string' && config.model) currentModel = config.model;
        }
        break;
      }
      case 'assistant/message': {
        const data = event.data;
        if (!data || typeof data.turn !== 'number' || typeof data.step !== 'number') break;
        const source = data.message?.source;
        const model = source?.kind === 'model' && typeof source.model === 'string' ? source.model : currentModel;
        if (data.usage && typeof data.usage === 'object') {
          samples.set(`${data.turn}:${data.step}`, {
            time,
            provider: source?.kind === 'model' ? (source.provider ?? currentProvider) : currentProvider,
            model,
            usage: data.usage,
          });
        }
        break;
      }
      case 'assistant/chunk': {
        const data = event.data;
        if (!data || typeof data.turn !== 'number' || typeof data.step !== 'number') break;
        const chunk = data.chunk;
        if (chunk?.type !== 'usage' || !chunk.usage || typeof chunk.usage !== 'object') break;
        samples.set(`${data.turn}:${data.step}`, {
          time,
          provider: currentProvider,
          model: currentModel,
          usage: chunk.usage,
        });
        break;
      }
      default:
        break;
    }
  }
  return samples;
}

/**
 * 汇总样本到（模型 × 时段）桶，并计算费用。
 * @param {Iterable<{time: number, provider: string|null, model: string|null, usage: object}>} samples
 * @param {{timezone: string, peakHours: [number, number][], priceTable: object}} config - 解析后的配置。
 * @param {{start: number, end: number}} range - 统计区间 [start, end) epoch 毫秒。
 * @returns {{models: Map<string, object>, totals: {offPeak: object, peak: object, overall: object}, unpriced: string[]}}
 */
export function aggregateSamples(samples, config, range) {
  const { timezone, peakHours, priceTable } = config;
  const models = new Map();
  const totals = { offPeak: emptyBucket(), peak: emptyBucket() };
  const unpriced = new Set();

  for (const sample of samples) {
    if (sample.model === null || sample.model === undefined) continue;
    if (!(sample.time >= range.start && sample.time < range.end)) continue;
    const parts = zonedParts(sample.time, timezone);
    const period = isPeakHour(parts.hour, peakHours) ? 'peak' : 'offPeak';
    const price = priceTable[sample.model];

    let model = models.get(sample.model);
    if (!model) {
      model = {
        provider: sample.provider ?? null,
        priced: Boolean(price),
        periods: { offPeak: emptyBucket(), peak: emptyBucket() },
      };
      models.set(sample.model, model);
    }
    if (sample.provider && model.provider !== sample.provider) {
      model.provider = model.provider ? `${model.provider},${sample.provider}` : sample.provider;
    }
    if (!price) unpriced.add(sample.model);

    const bucket = model.periods[period];
    const total = totals[period];
    if (price) {
      const cost = costFor(sample.usage, price, period);
      bucket.miss += cost.missTokens;
      bucket.hit += cost.hitTokens;
      bucket.out += cost.outTokens;
      bucket.missCost += cost.missCost;
      bucket.hitCost += cost.hitCost;
      bucket.outCost += cost.outCost;
      bucket.total += cost.total;
      total.miss += cost.missTokens;
      total.hit += cost.hitTokens;
      total.out += cost.outTokens;
      total.missCost += cost.missCost;
      total.hitCost += cost.hitCost;
      total.outCost += cost.outCost;
      total.total += cost.total;
    } else {
      const miss = sample.usage.inputTokens ?? 0;
      const hit = sample.usage.cacheReadTokens ?? 0;
      const out = sample.usage.outputTokens ?? 0;
      bucket.miss += miss;
      bucket.hit += hit;
      bucket.out += out;
      total.miss += miss;
      total.hit += hit;
      total.out += out;
    }
  }

  totals.overall = {
    miss: totals.offPeak.miss + totals.peak.miss,
    hit: totals.offPeak.hit + totals.peak.hit,
    out: totals.offPeak.out + totals.peak.out,
    missCost: totals.offPeak.missCost + totals.peak.missCost,
    hitCost: totals.offPeak.hitCost + totals.peak.hitCost,
    outCost: totals.offPeak.outCost + totals.peak.outCost,
    total: totals.offPeak.total + totals.peak.total,
  };

  return { models, totals, unpriced: [...unpriced] };
}
