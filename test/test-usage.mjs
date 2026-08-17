/**
 * 独立测试：不依赖 DSH 运行环境，直接用真实会话日志验证折叠/计费/渲染。
 * 运行：node test/test-usage.mjs
 */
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
import { aggregateSamples, dshHome, foldUsageFromLog, scanZstdFrames } from '../lib/sessions.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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

// 1. zstd 帧扫描：真实日志文件应产生 >= 1 个完整帧
for (const name of ['session-077cfca7-f84c-4f14-908d-f9618d0ec437', 'session-33d043d3-c633-414e-81c5-86f9c19cc807']) {
  const data = await readFile(join(dshHome(), 'sessions', '--Users-t1plus-Documents-dsharnees--', name, 'session.jsonl.zstd'));
  const frames = scanZstdFrames(data);
  check(`帧扫描 ${name.slice(0, 20)}… 完整帧数=${frames.length}`, frames.length >= 1);
}

// 2. 峰谷判断
check('09:00 高峰', isPeakHour(9, DEFAULT_PEAK_HOURS));
check('11:59 高峰', isPeakHour(11, DEFAULT_PEAK_HOURS));
check('12:00 空闲', !isPeakHour(12, DEFAULT_PEAK_HOURS));
check('14:00 高峰', isPeakHour(14, DEFAULT_PEAK_HOURS));
check('17:59 高峰', isPeakHour(17, DEFAULT_PEAK_HOURS));
check('18:00 空闲', !isPeakHour(18, DEFAULT_PEAK_HOURS));
check('08:59 空闲', !isPeakHour(8, DEFAULT_PEAK_HOURS));

// 3. 时区与日界
const parts = zonedParts(1786962147533, 'Asia/Shanghai');
check('epoch→北京时 2026-08-17 18:22', parts.year === 2026 && parts.month === 8 && parts.day === 17 && parts.hour === 18 && parts.minute === 22, JSON.stringify(parts));
const range = dayRange(2026, 8, 17, 'Asia/Shanghai');
const rStart = new Date(range.start).toISOString();
const rEnd = new Date(range.end).toISOString();
check('北京 2026-08-17 日界 [08-16T16:00Z, 08-17T16:00Z)', rStart === '2026-08-16T16:00:00.000Z' && rEnd === '2026-08-17T16:00:00.000Z', `${rStart} → ${rEnd}`);

// 4. 计费
const price = { inputCacheHit: [0.05, 0.1], inputCacheMiss: [1.5, 3.0], output: [4.5, 9.0] };
const cOff = costFor({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }, price, 'offPeak');
check('空闲 1M 输入未命中+命中+输出 = 1.5+0.05+4.5 = 6.05', Math.abs(cOff.total - 6.05) < 1e-9, String(cOff.total));
const cPk = costFor({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }, price, 'peak');
check('高峰 1M 各桶 = 3+0.1+9 = 12.1', Math.abs(cPk.total - 12.1) < 1e-9, String(cPk.total));

// 5. 配置校验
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

console.log('\n== 集成测试（真实会话日志）==');

const todayReport = await buildReport(cfg, { kind: 'today' });
console.log('今日统计（2026-08-17 北京时间）：');
console.log(`  扫描日志 ${todayReport.filesScanned} 个，含用量 ${todayReport.filesWithUsage} 个，样本 ${todayReport.sampleCount} 条`);
console.log(`  总 tokens：输入未命中 ${todayReport.totals.overall.miss} · 输入命中 ${todayReport.totals.overall.hit} · 输出 ${todayReport.totals.overall.out}`);
console.log(`  总费用：${todayReport.totals.overall.total.toFixed(6)} 元（空闲 ${todayReport.totals.offPeak.total.toFixed(6)} · 高峰 ${todayReport.totals.peak.total.toFixed(6)}）`);
check('今日存在用量', todayReport.hasUsage);
check('今日模型均为 deepseek-v4-flash', todayReport.models.size >= 1 && [...todayReport.models.keys()].every((m) => m === 'deepseek-v4-flash'), [...todayReport.models.keys()].join(','));

// 手工对照：session1 全部空闲（18:22+ 北京时）
// miss=19900 hit=205056 out=4802 → 1.5*19900/1e6 + 0.05*205056/1e6 + 4.5*4802/1e6
const expect1 = (1.5 * 19900 + 0.05 * 205056 + 4.5 * 4802) / 1e6;
const model = todayReport.models.get('deepseek-v4-flash');
const offPeak = model.periods.offPeak;
const s1Cost = offPeak.missCost + offPeak.hitCost + offPeak.outCost;
console.log(`  session1 期望空闲费用 ≈ ${expect1.toFixed(6)}，统计空闲费用 ≥ ${s1Cost.toFixed(6)}（含 session2 空闲部分）`);
check('session1 手工对照（空闲费用上界一致）', s1Cost >= expect1 - 1e-9);

const allReport = await buildReport(cfg, { kind: 'all' });
console.log(`\n全部历史：费用 ${allReport.totals.overall.total.toFixed(6)} 元，样本 ${allReport.sampleCount} 条`);
check('全部历史 ≥ 今日', allReport.totals.overall.total >= todayReport.totals.overall.total - 1e-9);

const yReport = await buildReport(cfg, { kind: 'yesterday' });
console.log(`昨日统计范围：${yReport.rangeLabel}，用量 ${yReport.hasUsage}`);
const dReport = await buildReport(cfg, { kind: 'date', date: '2026-08-17' });
check('日期参数与今日一致', JSON.stringify(dReport.totals.overall) === JSON.stringify(todayReport.totals.overall));

// 渲染
console.log('\n== 渲染输出（今日）==');
console.log('----------------------------------------');
console.log(formatReport(todayReport, cfg));
console.log('----------------------------------------');

console.log('\n== 渲染输出（全部历史）==');
console.log('----------------------------------------');
console.log(formatReport(allReport, cfg));
console.log('----------------------------------------');

console.log(failures === 0 ? '\n全部测试通过 ✅' : `\n${failures} 项测试失败 ❌`);
process.exit(failures === 0 ? 0 : 1);
