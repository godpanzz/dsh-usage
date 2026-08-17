/**
 * 测试 dsh-usage 面板相关逻辑（CI 可用，基于合成夹具）：
 * 1) 宿主投影单元 usageToday 的 view() 与 /usage 命令的今日 totals 一致；
 * 2) client bundle 可被 __ModuleLoader__ 加载并导出 apply/inject；
 * 3) 跨会话汇总与 schema 校验。
 * 运行：node test/test-panel.mjs
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { resolveConfig } from '../lib/config.js';
import { buildReport } from '../lib/report.js';
import { decodeSessionLog } from '../lib/sessions.js';
import { usageTodayProjectionDefinition, usageTodaySchema } from '../lib/projection.js';
import { createFixtureRoot, EXPECTED_TODAY } from './fixtures.mjs';

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✅ ${label}`);
  } else {
    failures += 1;
    console.log(`  ❌ ${label} ${detail}`);
  }
}

console.log('== 1. 投影单元 vs /usage 命令（夹具，今日 totals 一致性）==');

const config = resolveConfig({});
const definition = usageTodayProjectionDefinition(config);
const { root } = await createFixtureRoot();
try {
  const report = await buildReport(resolveConfig({ sessionsRoot: root }), { kind: 'today' });
  const cmd = report.totals.overall;

  // 把两个夹具日志的事件喂给投影单元
  let state = definition.init();
  for (const name of ['session-a', 'session-b']) {
    const ext = name === 'session-a' ? 'session.jsonl.zstd' : 'session.jsonl';
    const text = await decodeSessionLog(join(root, '--fixture--', name, ext));
    for (const line of text.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (typeof event !== 'object' || event === null || typeof event.type !== 'string') continue;
      state = definition.apply(state, event);
    }
  }
  const projected = definition.view(state);

  check('总费用一致', Math.abs(projected.totals.totalCost - cmd.total) < 1e-6, `${projected.totals.totalCost} vs ${cmd.total}`);
  check('输入未命中一致', projected.totals.miss === cmd.miss, `${projected.totals.miss} vs ${cmd.miss}`);
  check('输入命中一致', projected.totals.hit === cmd.hit, `${projected.totals.hit} vs ${cmd.hit}`);
  check('输出一致', projected.totals.out === cmd.out, `${projected.totals.out} vs ${cmd.out}`);
  check('高峰费用一致', Math.abs(projected.totals.peakCost - report.totals.peak.total) < 1e-6, `${projected.totals.peakCost} vs ${report.totals.peak.total}`);
  check('空闲费用一致', Math.abs(projected.totals.offPeakCost - report.totals.offPeak.total) < 1e-6, `${projected.totals.offPeakCost} vs ${report.totals.offPeak.total}`);
  check('日期格式 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(projected.date), projected.date);
  check('模型含 deepseek-v4-flash', 'deepseek-v4-flash' in projected.models, JSON.stringify(Object.keys(projected.models)));

  // 同引用门控：无关事件返回原状态（同引用）
  const init = definition.init();
  const applied = definition.apply(init, { type: 'user/message', data: {} });
  check('无关事件同引用', applied === init);

  // schema 校验
  const parsed = usageTodaySchema.parse(projected);
  check('usageTodaySchema.parse 通过', parsed.date === projected.date);
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log('\n== 2. client bundle ==');

globalThis.window = {
  __ModuleLoader__: { load: (def) => { globalThis.__captured = def; } },
};
const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
new Function(clientSource)();
check('bundle 注册了 load（id=dsh-usage）', typeof globalThis.__captured === 'object' && globalThis.__captured.id === 'dsh-usage');
const def = globalThis.__captured;

// factory 需要 react —— 用 node_modules 里的 react（devDependency）
let react;
try {
  const require = createRequire(import.meta.url);
  react = require('react');
} catch {
  react = null;
}
if (react) {
  const moduleExports = def.factory((id) => {
    if (id === 'react') return react;
    throw new Error(`unexpected require: ${id}`);
  });
  check('client 导出 apply/inject', typeof moduleExports.apply === 'function' && Array.isArray(moduleExports.inject), JSON.stringify(moduleExports.inject));
  check('inject 含 remote/slots', moduleExports.inject.includes('remote') && moduleExports.inject.includes('slots'));
} else {
  console.log('  （未安装 react（devDependency），跳过 factory 导出验证）');
}

console.log('\n== 3. 跨会话汇总（session.list projections 求和）==');

const rows = [
  { sessionId: 'a', projections: { asOfSeq: 5, values: { usageToday: { date: '2026-08-17', totals: { miss: 100, hit: 200, out: 50, offPeakCost: 1.0, peakCost: 2.0, totalCost: 3.0 } } } } },
  { sessionId: 'b', projections: { asOfSeq: 9, values: { usageToday: { date: '2026-08-17', totals: { miss: 10, hit: 0, out: 5, offPeakCost: 0.5, peakCost: 0, totalCost: 0.5 } } } } },
  { sessionId: 'c', projections: undefined },
];
// 与 client.js 中 sumUsage 等价的手工复算
let totalCost = 0, offPeakCost = 0, peakCost = 0, miss = 0, hit = 0, out = 0, date = null;
for (const item of rows) {
  const v = item?.projections?.values?.usageToday;
  if (typeof v !== 'object' || v === null || typeof v.totals !== 'object') continue;
  totalCost += v.totals.totalCost; offPeakCost += v.totals.offPeakCost; peakCost += v.totals.peakCost;
  miss += v.totals.miss; hit += v.totals.hit; out += v.totals.out; date = date ?? v.date;
}
check('跨会话汇总：费用 3.5', Math.abs(totalCost - 3.5) < 1e-9, String(totalCost));
check('跨会话汇总：token', miss === 110 && hit === 200 && out === 55, `${miss}/${hit}/${out}`);
check('date 取首个非空', date === '2026-08-17', String(date));

// 汇总也应与夹具期望一致（模拟客户端视角：两个夹具会话的投影求和）
{
  const cfg = resolveConfig({});
  const def2 = usageTodayProjectionDefinition(cfg);
  const { root: root2 } = await createFixtureRoot();
  try {
    let state = def2.init();
    for (const name of ['session-a', 'session-b']) {
      const ext = name === 'session-a' ? 'session.jsonl.zstd' : 'session.jsonl';
      const text = await decodeSessionLog(join(root2, '--fixture--', name, ext));
      for (const line of text.split('\n')) {
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event?.type === 'string') state = def2.apply(state, event);
      }
    }
    const v = def2.view(state).totals;
    check('投影汇总 = 夹具期望', Math.abs(v.totalCost - EXPECTED_TODAY.totalCost) < 1e-9 && v.miss === EXPECTED_TODAY.miss, `${v.totalCost}/${v.miss}`);
  } finally {
    await rm(root2, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项失败 ❌`);
process.exit(failures === 0 ? 0 : 1);
