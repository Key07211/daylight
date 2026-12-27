// Run with node tests/reliability-benchmark.mjs. All fixtures are disposable.
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createApp } from '../server/app.mjs';
import { emptyData } from '../server/store.mjs';
import { taskInput } from '../server/validation.mjs';

async function measure(count, length) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'daylight-bench-'));
  const filename = join(dataDir, 'store.json');
  const data = emptyData();
  data.runs = Array.from({ length: 100 }, (_, id) => ({
    id: String(id), status: 'succeeded', output: 'x'.repeat(length),
  }));
  data.tasks = Array.from({ length: count }, (_, id) => ({
    id: String(id), ...taskInput({ title: 'Reminder', reminderAt: '2025-01-01T00:00:00Z' }, null, []),
  }));
  const rename = fs.renameSync;
  let app;
  try {
    fs.writeFileSync(filename, JSON.stringify(data));
    const start = performance.now();
    app = await createApp({ dataDir, codexInfo: { available: false }, startScheduler: false, notify() {} });
    const openMs = performance.now() - start;
    const url = await app.listen(0);
    const response = await fetch(url + '/api/bootstrap');
    const bytes = (await response.arrayBuffer()).byteLength;
    let commits = 0;
    fs.renameSync = (from, to) => {
      if (to === filename) commits++;
      return rename(from, to);
    };
    const before = performance.now();
    app.scheduler.tick();
    const tickMs = performance.now() - before;
    return { count, length, bytes, commits, tickMs, openMs, storeBytes: fs.statSync(filename).size };
  } finally {
    fs.renameSync = rename;
    await app?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

for (const count of [10, 100]) {
  for (const length of [0, 128 * 1024]) {
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await measure(count, length));
    const median = key => rows.map(row => row[key]).sort((a, b) => a - b)[1].toFixed(2);
    console.log({ ...rows[0], tickMs: median('tickMs'), openMs: median('openMs') });
  }
}
