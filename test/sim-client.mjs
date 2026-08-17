import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const react = require('react');

globalThis.window = {
  __ModuleLoader__: { load: (def) => { globalThis.__def = def; } },
};
const src = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
new Function(src)();

const { apply } = globalThis.__def.factory((id) => {
  if (id === 'react') return react;
  throw new Error('unexpected require ' + id);
});

const usageRow = {
  sessionId: 'x',
  projections: {
    asOfSeq: 9,
    values: {
      usageToday: {
        date: '2026-08-17',
        totals: { miss: 1, hit: 2, out: 3, offPeakCost: 0.1, peakCost: 0.2, totalCost: 0.3 },
      },
    },
  },
};

let registered = null;
const ctx = {
  remote: {
    session: {
      list: async () => ({ ok: true, value: { items: [usageRow] } }),
    },
  },
  effect: (fn) => {
    const cleanup = fn();
    return () => { if (typeof cleanup === 'function') cleanup(); };
  },
  on: () => () => {},
  slots: {
    inject: (name, register) => {
      if (name === 'sidebar.footer.action') registered = register();
    },
    register: (options) => options,
  },
};

apply(ctx);
console.log('registered:', registered && { id: registered.id, name: registered.name });
const face = registered.inject();
console.log('inject face keys:', Object.keys(face), '| hooks keys:', Object.keys(face.hooks || {}));

const store = face.hooks.stats;
console.log('initial status:', store.getSnapshot().status);
await new Promise((r) => setTimeout(r, 80));
const snap = store.getSnapshot();
console.log('after refresh status:', snap.status, '| items:', snap.value?.length);
store.stop();
console.log('sim OK');
