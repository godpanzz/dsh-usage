/**
 * dsh-usage 测试套件（CI 可用）：单元测试 + 基于合成夹具的集成测试。
 * 运行：node test/test-usage.mjs
 * 可选：DSH_USAGE_REAL=1 时额外与本机 ~/.dsh 真实会话日志交叉核对。
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { buildReport } from '../lib/report.js';
import { formatReport } from '../lib/format.js';
import {
  DEFAULT_PEAK_HOURS,
  dayRange,
  isPeakHour,
  zonedParts,
  costFor,
} from '../lib/pricing.js';
import { dshHome, foldUsageFromLog, scanZstdFrames, decodeSessionLog } from '../lib/sessions.js';
import { createFixtureRoot, EXPECTED_ALL, EXPECTED_TODAY, EXPECTED_UNPRICED } from './fixtures.mjs';

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✅ ${label}`);
  } else {
    failures += 1;
    console.log(`  ❌ ${label} ${detail}`);
  }
}

console.log('== 单元测试 ==');

// 1. 峰谷判断
check('09:00 高峰', isPeakHour(9, DEFAULT_PEAK_HOURS));
check('11:59 高峰', isPeakHour(11, DEFAULT_PEAK_HOURS));
check('12:00 空闲', !isPeakHour(12, DEFAULT_PEAK_HOURS));
check('14:00 高峰', isPeakHour(14, DEFAULT_PEAK_HOURS));
check('17:59 高峰', isPeakHour(17, DEFAULT_PEAK_HOURS));
check('18:00 空闲', !isPeakHour(18, DEFAULT_PEAK_HOURS));
check('08:59 空闲', !isPeakHour(8, DEFAULT_PEAK_HOURS));

// 2. 时区与日界
const range = dayRange(2026, 8, 17, 'Asia/Shanghai');
const rStart = new Date(range.start).toISOString();
const rEnd = new Date(range.end).toISOString();
check('北京 2026-08-17 日界 [08-16T16:00Z, 08-17T16:00Z)', rStart === '2026-08-16T16:00:00.000Z' && rEnd === '2026-08-17T16:00:00.000Z', `${rStart} → ${rEnd}`);

// 3. 计费
const price = { inputCacheHit: [0.05, 0.1], inputCacheMiss: [1.5, 3.0], output: [4.5, 9.0] };
const cOff = costFor({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }, price, 'offPeak');
check('空闲 1M 各桶 = 1.5+0.05+4.5 = 6.05', Math.abs(cOff.total - 6.05) < 1e-9, String(cOff.total));
const cPk = costFor({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }, price, 'peak');
check('高峰 1M 各桶 = 3+0.1+9 = 12.1', Math.abs(cPk.total - 12.1) < 1e-9, String(cPk.total));

// 4. 配置校验
try {
  resolveConfig({ timezone: 'Mars/Olympus' });
  check('无效时区应抛错', false);
} catch {
  check('无效时区应抛错', true);
}
try {
  resolveConfig({ priceTable: { 'deepseek-v4-flash': { inputCacheHit: [-1, 1] } } });
  check('非法价格应抛错', false);
} catch {
  check('非法价格应抛错', true);
}
const cfg = resolveConfig({});
check('默认配置解析成功', cfg.timezone === 'Asia/Shanghai' && cfg.peakHours.length === 2 && cfg.sessionsRoot === null);

console.log('\n== 集成测试（合成夹具，日期无关）==');

const { root } = await createFixtureRoot();
try {
  const config = resolveConfig({ sessionsRoot: root });

  // zstd 帧扫描：夹具文件应解出完整帧
  const data = await readFile(join(root, '--fixture--', 'session-a', 'session.jsonl.zstd'));
  const frames = scanZstdFrames(data);
  check('zstd 帧扫描 ≥1 帧', frames.length >= 1, `frames=${frames.length}`);

  // 折叠：跳过 packed 行、同一步 last-wins
  const aSamples = foldUsageFromLog(await decodeSessionLog(join(root, '--fixture--', 'session-a', 'session.jsonl.zstd')));
  check('session-a 折叠样本 = 2（packed 行被跳过、last-wins 生效）', aSamples.size === 2, `samples=${aSamples.size}`);

  // 今日报表（fixture）
  const todayReport = await buildReport(config, { kind: 'today' });
  const t = todayReport.totals.overall;
  check('今日 输入未命中', t.miss === EXPECTED_TODAY.miss, `${t.miss} vs ${EXPECTED_TODAY.miss}`);
  check('今日 输入命中', t.hit === EXPECTED_TODAY.hit, `${t.hit} vs ${EXPECTED_TODAY.hit}`);
  check('今日 输出', t.out === EXPECTED_TODAY.out, `${t.out} vs ${EXPECTED_TODAY.out}`);
  check('今日 空闲费用', Math.abs(todayReport.totals.offPeak.total - EXPECTED_TODAY.offPeakCost) < 1e-9, `${todayReport.totals.offPeak.total} vs ${EXPECTED_TODAY.offPeakCost}`);
  check('今日 高峰费用', Math.abs(todayReport.totals.peak.total - EXPECTED_TODAY.peakCost) < 1e-9, `${todayReport.totals.peak.total} vs ${EXPECTED_TODAY.peakCost}`);
  check('今日 总费用', Math.abs(t.total - EXPECTED_TODAY.totalCost) < 1e-9, `${t.total} vs ${EXPECTED_TODAY.totalCost}`);
  check('今日 未计费模型', JSON.stringify(todayReport.unpriced) === JSON.stringify(EXPECTED_UNPRICED), JSON.stringify(todayReport.unpriced));

  // 全部历史
  const allReport = await buildReport(config, { kind: 'all' });
  const a = allReport.totals.overall;
  check('全部 输入未命中', a.miss === EXPECTED_ALL.miss, `${a.miss} vs ${EXPECTED_ALL.miss}`);
  check('全部 输入命中', a.hit === EXPECTED_ALL.hit, `${a.hit} vs ${EXPECTED_ALL.hit}`);
  check('全部 输出', a.out === EXPECTED_ALL.out, `${a.out} vs ${EXPECTED_ALL.out}`);
  check('全部 总费用', Math.abs(a.total - EXPECTED_ALL.totalCost) < 1e-9, `${a.total} vs ${EXPECTED_ALL.totalCost}`);

  // 昨日（应只含 session-b 昨日样本，且未计费）
  const yReport = await buildReport(config, { kind: 'yesterday' });
  check('昨日存在用量', yReport.hasUsage);
  check('昨日 输入未命中 = 100K', yReport.totals.overall.miss === 100_000, String(yReport.totals.overall.miss));

  // 渲染不抛错
  const text = formatReport(todayReport, config);
  check('渲染输出非空且含合计', text.includes('合计') && text.includes('¥'), text.slice(0, 40));

  // 可选：真实数据交叉核对（仅本机，DSH_USAGE_REAL=1）
  if (process.env.DSH_USAGE_REAL === '1') {
    console.log('\n== 真实数据交叉核对（DSH_USAGE_REAL=1）==');
    const realCfg = resolveConfig({});
    const realReport = await buildReport(realCfg, { kind: 'today' });
    const { usageTodayProjectionDefinition } = await import('../lib/projection.js');
    const { readdir } = await import('node:fs/promises');
    const sessionsDir = join(dshHome(), 'sessions');
    const def = usageTodayProjectionDefinition(realCfg);
    let state = def.init();
    const files = [];
    async function walk(dir, depth = 0) {
      if (depth > 4) return;
      const es = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of es) {
        const full = join(dir, e.name);
        if (e.isDirectory()) await walk(full, depth + 1);
        else if (e.isFile() && (e.name === 'session.jsonl.zstd' || e.name === 'session.jsonl')) files.push(full);
      }
    }
    await walk(sessionsDir);
    for (const f of files) {
      const text2 = await decodeSessionLog(f);
      for (const line of text2.split('\n')) {
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event?.type === 'string') state = def.apply(state, event);
      }
    }
    const proj = def.view(state);
    check('真实数据：投影 vs 命令 总费用一致', Math.abs(proj.totals.totalCost - realReport.totals.overall.total) < 1e-6, `${proj.totals.totalCost} vs ${realReport.totals.overall.total}`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(failures === 0 ? '\n全部测试通过 ✅' : `\n${failures} 项测试失败 ❌`);
process.exit(failures === 0 ? 0 : 1);
