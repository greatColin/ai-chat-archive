import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDirs, FIXTURES, writeJsonl, touchFuture } from './helpers.js';
import { startServer } from '../src/server.js';

async function pollSync(base, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const res = await fetch(`${base}/api/sync/status`);
    const status = await res.json();
    if (!status.running) return status;
    if (Date.now() - start > timeoutMs) throw new Error('sync polling timed out');
    await new Promise((r) => setTimeout(r, 80));
  }
}

test('HTTP API: overview/models/trend/breakdown/pricing/sync/rebuild with filters', async (t) => {
  const dirs = makeTempDirs('aa-api-');
  FIXTURES.dsh(dirs.sourceHome);
  FIXTURES.pi(dirs.sourceHome);
  FIXTURES['claude-code'](dirs.sourceHome);
  // Initial sync through the API to exercise POST /api/sync.
  const srv = await startServer({ port: 0, env: dirs.env });
  t.after(async () => { await srv.close(); });
  const base = `http://127.0.0.1:${srv.port}`;

  // Static assets
  const html = await fetch(`${base}/`);
  assert.equal(html.status, 200);
  const htmlText = await html.text();
  assert.match(htmlText, /模型 × 天明细/);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/style.css`)).status, 200);
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);

  // Trigger sync and poll status
  const started = await fetch(`${base}/api/sync`, { method: 'POST' });
  assert.equal(started.status, 202);
  const status = await pollSync(base);
  assert.equal(status.running, false);
  assert.equal(status.lastSync.created, 3);
  assert.equal(status.lastSync.errors, 0);
  assert.ok(Array.isArray(status.logs));

  const range = 'from=2026-12-18&to=2026-12-18';
  const overview = await (await fetch(`${base}/api/overview?${range}`)).json();
  assert.equal(overview.totals.calls, 4);
  assert.equal(overview.totals.input, 500 + 120 + 160);
  assert.equal(overview.totals.output, 50 + 30 + 55);
  assert.equal(overview.totals.cacheRead, 100 + 40 + 40);
  assert.equal(overview.totals.cacheWrite, 10 + 5 + 20);
  assert.ok(overview.totals.cost > 0);
  assert.ok(overview.totals.grossCost > 0);
  assert.ok(Math.abs(overview.totals.cacheHitRate - 180 / (780 + 180 + 35)) < 1e-12);
  assert.equal(overview.totals.tokens, 780 + 135 + 180 + 35);

  // Granularity: auto picks hour for a single-day range; explicit day gives one bucket.
  const hourOv = await (await fetch(`${base}/api/overview?${range}&granularity=auto`)).json();
  assert.equal(hourOv.granularity, 'hour');
  assert.equal(hourOv.buckets.length, 24);
  assert.equal(hourOv.buckets.reduce((n, b) => n + b.calls, 0), 4);
  const dayOv = await (await fetch(`${base}/api/overview?${range}&granularity=day`)).json();
  assert.equal(dayOv.granularity, 'day');
  assert.equal(dayOv.buckets.length, 1);
  assert.equal(dayOv.buckets[0].calls, 4);
  assert.ok(dayOv.buckets[0].cost > 0);

  // Source filter changes numbers
  const dshOnly = await (await fetch(`${base}/api/overview?${range}&sources=dsh`)).json();
  assert.equal(dshOnly.totals.calls, 1);
  assert.equal(dshOnly.totals.input, 500);
  const multi = await (await fetch(`${base}/api/overview?${range}&sources=pi,claude-code`)).json();
  assert.equal(multi.totals.calls, 3);

  const models = await (await fetch(`${base}/api/models?${range}`)).json();
  assert.equal(models.models.length, 2);
  const deepseek = models.models.find((m) => m.model === 'deepseek-v4.1-flash');
  assert.equal(deepseek.calls, 2);
  assert.equal(deepseek.input, 620);
  assert.equal(deepseek.priced, true);
  assert.ok(deepseek.cost > 0);
  assert.ok(deepseek.share > 0 && deepseek.share < 1);
  assert.ok(Math.abs(models.models.reduce((n, m) => n + m.share, 0) - 1) < 1e-9);
  const dshModels = await (await fetch(`${base}/api/models?${range}&sources=dsh`)).json();
  assert.equal(dshModels.models.length, 1);

  const trend = await (await fetch(`${base}/api/model-trend?${range}&granularity=day&model=claude-haiku-5-5`)).json();
  assert.equal(trend.model, 'claude-haiku-5-5');
  assert.equal(trend.buckets.length, 1);
  assert.equal(trend.buckets[0].input + trend.buckets[0].output + trend.buckets[0].cacheRead + trend.buckets[0].cacheWrite, 275);
  assert.ok(trend.buckets[0].cost > 0);

  const breakdown = await (await fetch(`${base}/api/breakdown?${range}&group=day,model`)).json();
  assert.equal(breakdown.rows.length, 3);
  const dates = new Set(breakdown.rows.map((r) => r.date));
  assert.deepEqual([...dates], ['2026-12-18']);
  const row = breakdown.rows.find((r) => r.model === 'claude-haiku-5-5');
  assert.equal(row.source, 'claude-code');
  assert.equal(row.calls, 2);
  assert.equal(row.input, 160);
  const dshBreakdown = await (await fetch(`${base}/api/breakdown?${range}&sources=dsh`)).json();
  assert.equal(dshBreakdown.rows.length, 1);
  assert.equal(dshBreakdown.rows[0].source, 'dsh');

  // Pricing read + validation + save
  const pricing = await (await fetch(`${base}/api/pricing`)).json();
  assert.equal(Object.keys(pricing.models).length, 8);
  assert.equal(pricing.currency, 'USD');
  const bad = await fetch(`${base}/api/pricing`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ currency: 'USD', models: { 'm1': { in: -1, out: 1, cacheRead: 0, cacheWrite: 0, multiplier: 1 } } }),
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /in must be a number >= 0/);
  const malformed = await fetch(`${base}/api/pricing`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(malformed.status, 400);

  const newPricing = {
    currency: 'USD',
    models: {
      'deepseek-v4.1-flash': { in: 1, out: 4, cacheRead: 0.1, cacheWrite: 0.5, multiplier: 2 },
    },
  };
  const saved = await fetch(`${base}/api/pricing`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(newPricing),
  });
  assert.equal(saved.status, 200);
  const savedData = await saved.json();
  assert.deepEqual(savedData.unpriced, ['claude-haiku-5-5']);
  assert.equal(savedData.error, null);

  const afterPricing = await (await fetch(`${base}/api/overview?${range}`)).json();
  const expectedDeepseek = (620 * 1 + 80 * 4 + 140 * 0.1 + 15 * 0.5) / 1e6 * 2;
  assert.ok(Math.abs(afterPricing.totals.cost - expectedDeepseek) < 1e-12, `${afterPricing.totals.cost} vs ${expectedDeepseek}`);
  assert.equal(afterPricing.totals.unpricedCalls, 2);
  const afterModels = await (await fetch(`${base}/api/models?${range}`)).json();
  const haiku = afterModels.models.find((m) => m.model === 'claude-haiku-5-5');
  assert.equal(haiku.priced, false);
  assert.equal(haiku.cost, null);
  const dshAfter = await (await fetch(`${base}/api/overview?${range}&sources=dsh`)).json();
  assert.equal(dshAfter.totals.unpricedCalls, 0);
  assert.ok(Math.abs(dshAfter.totals.cost - ((500 * 1 + 50 * 4 + 100 * 0.1 + 10 * 0.5) / 1e6 * 2)) < 1e-12);
  // Multiplier shows original price in models payload
  const deepseekAfter = afterModels.models.find((m) => m.model === 'deepseek-v4.1-flash');
  assert.equal(deepseekAfter.multiplier, 2);
  assert.ok(Math.abs(deepseekAfter.cost / 2 - deepseekAfter.grossCost) < 1e-12);

  // Incremental sync through the UI API: append a message to the pi source.
  const piFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--work-demo--', '2026-12-18T10-00-00-000Z_33333333-4444-4555-8666-777777777777.jsonl');
  fs.appendFileSync(piFile, `${JSON.stringify({ type: 'message', id: 'u2', parentId: 'tr1', timestamp: '2026-12-18T10:05:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'API 追加消息' }], timestamp: 1797589500000 } })}\n`);
  touchFuture(piFile, 10);
  const sync2 = await fetch(`${base}/api/sync`, { method: 'POST' });
  assert.equal(sync2.status, 202);
  const status2 = await pollSync(base);
  assert.equal(status2.lastSync.appended, 1);
  assert.equal(status2.lastSync.created, 0);
  const overview2 = await (await fetch(`${base}/api/overview?${range}&sources=pi`)).json();
  assert.equal(overview2.totals.calls, 1, 'appended user message adds no usage call');

  // Rebuild
  const rebuild = await fetch(`${base}/api/rebuild`, { method: 'POST' });
  assert.equal(rebuild.status, 202);
  const status3 = await pollSync(base);
  assert.equal(status3.lastSync.rebuild, true);
  assert.equal(status3.lastSync.created, 0);
  assert.ok(status3.lastSync.rewritten >= 3);

  // Sources endpoint
  const sources = await (await fetch(`${base}/api/sources`)).json();
  assert.equal(sources.sources.length, 20);
  const dshSource = sources.sources.find((s) => s.id === 'dsh');
  assert.equal(dshSource.sessions, 1);
  assert.equal(dshSource.hasUsage, true);

  // Relations endpoint returns empty lists for an unknown session instead of failing
  const rel = await (await fetch(`${base}/api/relations?session=pi:nope`)).json();
  assert.equal(rel.sessionId, 'pi:nope');
  assert.deepEqual(rel.parents, []);
  assert.deepEqual(rel.children, []);
  assert.equal((await fetch(`${base}/api/relations`)).status, 400);
});
