import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDirs, FIXTURES, runCli, withDb, writeJsonl } from './helpers.js';

function setupTier1() {
  const dirs = makeTempDirs('aa-cli-');
  FIXTURES.dsh(dirs.sourceHome);
  FIXTURES.pi(dirs.sourceHome);
  FIXTURES['claude-code'](dirs.sourceHome);
  FIXTURES.hermes(dirs.sourceHome);
  return dirs;
}

test('CLI sync: first run creates sessions, second run reports 0 processed and all skipped', () => {
  const dirs = setupTier1();
  const first = runCli(dirs.env, ['sync', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const s1 = JSON.parse(first.stdout);
  assert.equal(s1.created, 4);
  assert.equal(s1.errors, 0);
  assert.equal(s1.sources.dsh.discovered, 1);
  assert.equal(s1.sources.pi.created, 1);
  const second = runCli(dirs.env, ['sync']);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /processed=0/);
  assert.match(second.stdout, /skipped=4/);
  const third = runCli(dirs.env, ['sync', '--source', 'dsh', '--json']);
  assert.equal(JSON.parse(third.stdout).skipped, 1);
});

test('CLI stats: --by day,model prints a table and JSON with non-zero numbers', () => {
  const dirs = setupTier1();
  runCli(dirs.env, ['sync']);
  const json = runCli(dirs.env, ['stats', '--by', 'day,model', '--from', '2026-12-18', '--to', '2026-12-18', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const data = JSON.parse(json.stdout);
  assert.equal(data.totals.calls, 5);
  assert.ok(data.totals.input > 0);
  assert.ok(data.totals.output > 0);
  assert.ok(data.totals.cost > 0);
  const haiku = data.rows.find((r) => r.model === 'claude-haiku-5-5');
  assert.ok(haiku, 'claude model row present');
  const expectedHaiku = (160 * 0.10 + 55 * 0.50 + 40 * 0.01 + 20 * 0.125) / 1e6;
  assert.ok(Math.abs(haiku.cost - expectedHaiku) < 1e-12, `haiku cost ${haiku.cost} vs ${expectedHaiku}`);

  const table = runCli(dirs.env, ['stats', '--by', 'day,model', '--from', '2026-12-18', '--to', '2026-12-18']);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /deepseek-v4\.1-flash/);
  assert.match(table.stdout, /claude-haiku-5-5/);
  assert.match(table.stdout, /合计/);

  const filtered = runCli(dirs.env, ['stats', '--by', 'day,source,model', '--from', '2026-12-18', '--to', '2026-12-18', '--source', 'dsh', '--json']);
  const filteredData = JSON.parse(filtered.stdout);
  assert.equal(filteredData.totals.calls, 1);
  assert.equal(filteredData.rows.length, 1);
  assert.equal(filteredData.rows[0].source, 'dsh');
});

test('CLI stats recomputes cost after pricing.json is edited (multiplier + missing price)', () => {
  const dirs = setupTier1();
  runCli(dirs.env, ['sync']);
  const pricingPath = path.join(dirs.env.AI_ARCHIVE_HOME, 'pricing.json');
  assert.ok(fs.existsSync(pricingPath), 'pricing.json seeded on first sync');
  const pricing = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
  assert.equal(Object.keys(pricing.models).length, 8);
  pricing.models['deepseek-v4.1-flash'] = { in: 1, out: 4, cacheRead: 0.1, cacheWrite: 0.5, multiplier: 2 };
  delete pricing.models['claude-haiku-5-5'];
  fs.writeFileSync(pricingPath, JSON.stringify(pricing, null, 2));

  const res = runCli(dirs.env, ['stats', '--by', 'model', '--from', '2026-12-18', '--to', '2026-12-18', '--json']);
  const data = JSON.parse(res.stdout);
  const dshRow = data.rows.find((r) => r.model === 'deepseek-v4.1-flash');
  const expected = (1620 * 1 + 280 * 4 + 440 * 0.1 + 55 * 0.5) / 1e6 * 2;
  assert.ok(Math.abs(dshRow.cost - expected) < 1e-12, `deepseek cost ${dshRow.cost} vs ${expected}`);
  const haikuRow = data.rows.find((r) => r.model === 'claude-haiku-5-5');
  assert.equal(haikuRow.unpriced, 2);
  assert.equal(data.totals.calls, 5);
  assert.ok(Math.abs(data.totals.cost - expected) < 1e-12, 'totals exclude unpriced calls');
  const table = runCli(dirs.env, ['stats', '--by', 'model', '--from', '2026-12-18', '--to', '2026-12-18']);
  assert.match(table.stdout, /未定价/);
});

test('CLI rebuild-usage rebuilds daily_model rows', () => {
  const dirs = setupTier1();
  runCli(dirs.env, ['sync']);
  const res = runCli(dirs.env, ['rebuild-usage', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.ok(data.rows >= 3);
  withDb(dirs.env, (db) => {
    const count = db.prepare('SELECT COUNT(*) AS c FROM daily_model').get().c;
    assert.equal(count, data.rows);
    const sum = db.prepare('SELECT SUM(calls) AS c FROM daily_model').get().c;
    assert.equal(sum, 5);
  });
});

test('CLI relations finds parent/child sessions', () => {
  const dirs = makeTempDirs('aa-cli-rel-');
  const prompt = '这个合成任务提示词足够长以便父子会话匹配，长度超过二十个字符没有问题。';
  writeJsonl(path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--a--', 'parent.jsonl'), [
    { type: 'session', version: 3, id: 'parent-x', timestamp: '2026-12-18T09:00:00.000Z', cwd: '/work' },
    { type: 'message', id: 'a1', parentId: null, timestamp: '2026-12-18T09:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'delegate_task', arguments: { prompt } }], model: 'm', usage: { input: 1, output: 1 }, timestamp: 1797555602000 } },
  ]);
  writeJsonl(path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--b--', 'child.jsonl'), [
    { type: 'session', version: 3, id: 'child-x', timestamp: '2026-12-18T09:00:05.000Z', cwd: '/work' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-18T09:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: 1797555606000 } },
  ]);
  runCli(dirs.env, ['sync']);
  const rel = runCli(dirs.env, ['relations', 'pi:child-x', '--json']);
  assert.equal(rel.status, 0, rel.stderr);
  const data = JSON.parse(rel.stdout);
  assert.equal(data.parents.length, 1);
  assert.equal(data.parents[0].sessionId, 'pi:parent-x');
  const parents = JSON.parse(runCli(dirs.env, ['parents', 'pi:child-x', '--json']).stdout);
  assert.equal(parents.parents[0].sessionId, 'pi:parent-x');
  const children = JSON.parse(runCli(dirs.env, ['children', 'pi:parent-x', '--json']).stdout);
  assert.equal(children.children[0].sessionId, 'pi:child-x');
});
