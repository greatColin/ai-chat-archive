import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeTempDirs, writeFile, writeJson, writeJsonl, touchFuture, runSync, withDb, readArchive, listFiles } from './helpers.js';
import { sanitizeContent, sanitizeToolResult, sanitizeToolArgs, contentText, textFromBytes, safeFileName, TOOL_RESULT_LIMIT } from '../src/util.js';
import { createBuilder } from '../src/adapters/common.js';
import { findParents, findChildren } from '../src/queries.js';

function piFile(home) {
  return path.join(home, '.pi', 'agent', 'sessions', '--work-demo--', '2026-12-18T10-00-00-000Z_33333333-4444-4555-8666-777777777777.jsonl');
}

const PI_BASE = [
  { type: 'session', version: 3, id: '33333333-4444-4555-8666-777777777777', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/demo' },
  { type: 'model_change', id: 'mc1', parentId: null, timestamp: '2026-12-18T10:00:00.500Z', provider: 'deepseek', modelId: 'deepseek-v4.1-flash' },
  { type: 'message', id: 'u1', parentId: 'mc1', timestamp: '2026-12-18T10:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '第一条合成消息-原始版本' }], timestamp: 1797560001000 } },
  { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-18T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '第一条合成回复' }], model: 'deepseek-v4.1-flash', usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, reasoning: 5 }, timestamp: 1797560002000 } },
];

function appendPi(home, records) {
  const file = piFile(home);
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = ''; }
  const text = existing + records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(file, text);
  touchFuture(file, 5);
  return file;
}

test('first sync creates archive md + db rows; second sync skips everything', async () => {
  const dirs = makeTempDirs('aa-sync-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  const s1 = await runSync(dirs.env);
  assert.equal(s1.created, 1);
  assert.equal(s1.errors, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    assert.equal(session.id, 'pi:33333333-4444-4555-8666-777777777777');
    assert.equal(session.source, 'pi');
    assert.equal(session.no, 1);
    assert.equal(session.status, 'ok');
    assert.equal(session.message_count, 2);
    assert.match(session.file_path, /^sessions\/pi\/2026-12\/33333333-4444-4555-8666-777777777777\.md$/);
    const md = readArchive(dirs.env, session.file_path);
    assert.ok(md.startsWith('---\nid: pi:33333333-4444-4555-8666-777777777777\nsource: pi\nnative_id: 33333333-4444-4555-8666-777777777777\n'));
    assert.ok(md.includes('model: deepseek-v4.1-flash'));
    assert.ok(md.includes('cwd: /work/demo'));
    assert.match(md, /created: 2026-12-18T\d\d:\d\d:\d\d[+-]\d\d:\d\d/);
    assert.ok(!md.includes('\nupdated:'));
    assert.ok(!md.includes('\ncount:'));
    assert.ok(md.includes('## 2026-12-18 10:00:01 · user') || md.includes('· user\n\n第一条合成消息-原始版本'));
    assert.ok(md.includes('### ' ) === false);
    // usage stored once with reasoning not double-counted into output
    const usage = db.prepare('SELECT * FROM usage').get();
    assert.equal(usage.input, 100);
    assert.equal(usage.output, 20);
    assert.equal(usage.cache_read, 10);
    assert.equal(usage.reasoning, 5);
  });
  const s2 = await runSync(dirs.env);
  assert.equal(s2.processed, 0);
  assert.equal(s2.skipped, 1);
  assert.equal(s2.created + s2.appended + s2.rewritten, 0);
});

test('append: new events append to md tail (frontmatter unchanged) and only new rows are added', async () => {
  const dirs = makeTempDirs('aa-append-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  await runSync(dirs.env);
  const dbSession = withDb(dirs.env, (db) => db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get());
  const before = readArchive(dirs.env, dbSession.file_path);
  const frontmatter = before.split('---\n')[1];

  appendPi(dirs.sourceHome, [
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-18T10:01:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '追加的合成用户消息' }], timestamp: 1797560060000 } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-12-18T10:01:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '追加的合成助理回复' }], model: 'deepseek-v4.1-flash', usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, timestamp: 1797560062000 } },
  ]);
  const s2 = await runSync(dirs.env);
  assert.equal(s2.appended, 1, JSON.stringify(s2));
  assert.equal(s2.rewritten, 0);
  assert.equal(s2.created, 0);
  const after = readArchive(dirs.env, dbSession.file_path);
  assert.ok(after.startsWith(before), 'existing md prefix must stay untouched when appending');
  assert.ok(after.includes('追加的合成用户消息'));
  assert.ok(after.includes('追加的合成助理回复'));
  assert.equal(after.split('---\n').length - 1, 2, 'frontmatter is written only once');
  assert.equal(after.split('---\n')[1], frontmatter, 'frontmatter byte-identical after append');
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    assert.equal(session.message_count, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage').get().c, 2);
    const u = db.prepare('SELECT SUM(input) AS i, SUM(output) AS o FROM usage').get();
    assert.equal(u.i, 150);
    assert.equal(u.o, 30);
    const titles = db.prepare('SELECT MAX(ts) AS t FROM messages').get();
    assert.ok(titles.t > 0);
  });
  const s3 = await runSync(dirs.env);
  assert.equal(s3.processed, 0);
  assert.equal(s3.skipped, 1);
});

test('rewrite: edited earlier message rebuilds md atomically and replaces rows', async () => {
  const dirs = makeTempDirs('aa-rewrite-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  await runSync(dirs.env);
  const file = piFile(dirs.sourceHome);
  const edited = PI_BASE.map((r) => (r.id === 'u1'
    ? { ...r, message: { ...r.message, content: [{ type: 'text', text: '第一条合成消息-重写版本' }] } }
    : r));
  writeJsonl(file, edited);
  touchFuture(file, 10);
  const s2 = await runSync(dirs.env);
  assert.equal(s2.rewritten, 1, JSON.stringify(s2));
  assert.equal(s2.appended, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    const md = readArchive(dirs.env, session.file_path);
    assert.ok(md.includes('第一条合成消息-重写版本'));
    assert.ok(!md.includes('第一条合成消息-原始版本'));
    assert.equal((md.match(/## /g) || []).length, 2, 'no duplicated sections after rewrite');
    assert.equal(md.split('---\n').length - 1, 2, 'only one frontmatter block');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 2);
    const first = db.prepare("SELECT text FROM messages WHERE role='user'").get();
    assert.equal(first.text, '第一条合成消息-重写版本');
    // no temp files left behind
    const files = listFiles(path.join(dirs.env.AI_ARCHIVE_HOME, 'sessions'));
    assert.ok(files.every((f) => !f.endsWith('.tmp')));
  });
});

test('rewrite moves md when created month changes and removes the old file', async () => {
  const dirs = makeTempDirs('aa-move-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  await runSync(dirs.env);
  const oldPath = withDb(dirs.env, (db) => db.prepare('SELECT file_path FROM sessions').get().file_path);
  const file = piFile(dirs.sourceHome);
  const moved = PI_BASE.map((r) => (r.type === 'session'
    ? { ...r, timestamp: '2026-11-02T08:00:00.000Z' }
    : r.type === 'message'
      ? { ...r, timestamp: r.timestamp.replace('2026-12-18', '2026-11-02'), message: { ...r.message, timestamp: r.id === 'u1' ? 1793577601000 : 1793577602000 } }
      : r));
  writeJsonl(file, moved);
  touchFuture(file, 10);
  const s2 = await runSync(dirs.env);
  assert.equal(s2.rewritten, 1);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    assert.match(session.file_path, /^sessions\/pi\/2026-11\//);
    assert.ok(fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, session.file_path)));
  });
  assert.ok(!fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, oldPath)), 'old archive file removed after move');
});

test('missing: disappearing source file marks status=missing but keeps archive; restore recovers', async () => {
  const dirs = makeTempDirs('aa-missing-');
  const file = writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  const saved = fs.readFileSync(file, 'utf8');
  await runSync(dirs.env);
  const mdPath = withDb(dirs.env, (db) => db.prepare('SELECT file_path FROM sessions').get().file_path);
  fs.unlinkSync(file);
  const s2 = await runSync(dirs.env);
  assert.equal(s2.missing, 1);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    assert.equal(session.status, 'missing');
    assert.ok(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c === 2, 'rows retained');
    assert.ok(fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, mdPath)), 'archived md retained');
  });
  const s3 = await runSync(dirs.env);
  assert.equal(s3.missing, 0, 'already missing sessions are not counted repeatedly');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, saved);
  touchFuture(file, 10);
  const s4 = await runSync(dirs.env);
  assert.equal(s4.missing, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions').get();
    assert.equal(session.status, 'ok');
  });
});

test('parse error is isolated, recorded as status=error, and recovers after the file is fixed', async () => {
  const dirs = makeTempDirs('aa-error-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  const badFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--work-demo--', 'broken.jsonl');
  writeFile(badFile, '{not valid json\n???\n');
  const dshDir = path.join(dirs.sourceHome, '.dsh', 'sessions', '--x--', 'u1');
  writeFile(path.join(dshDir, 'session.v4.jsonl.zstd'), 'garbage not zstd');
  const s1 = await runSync(dirs.env);
  assert.ok(s1.errors >= 1);
  assert.ok(s1.errorMessages.some((m) => m.includes('broken')), 'error log mentions file name only');
  assert.equal(s1.sources.pi.created, 1, 'good pi file still processed');
  withDb(dirs.env, (db) => {
    const broken = db.prepare("SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions WHERE native_id = 'broken'").get();
    assert.ok(broken);
    assert.equal(broken.status, 'error');
    const rows = db.prepare('SELECT status, COUNT(*) AS c FROM sessions GROUP BY status').all();
    const map = Object.fromEntries(rows.map((r) => [r.status, r.c]));
    assert.ok(map.ok >= 1, JSON.stringify(map));
  });
  // Fix the broken file: now it is a valid pi session.
  writeJsonl(badFile, [
    { type: 'session', version: 3, id: 'broken', timestamp: '2026-12-18T11:00:00.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-18T11:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '修复后的合成消息' }], timestamp: 1797562801000 } },
  ]);
  touchFuture(badFile, 10);
  const s2 = await runSync(dirs.env);
  assert.equal(s2.errors, 1, 'the still-broken dsh file keeps its error; only the fixed pi file recovers');
  assert.ok(s2.errorMessages.every((m) => !m.includes('broken')), 'fixed pi file no longer errors');
  withDb(dirs.env, (db) => {
    const broken = db.prepare("SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions WHERE native_id = 'broken'").get();
    assert.equal(broken.status, 'ok');
    assert.ok(broken.file_path && fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, broken.file_path)));
    const md = readArchive(dirs.env, broken.file_path);
    assert.ok(md.includes('修复后的合成消息'));
  });
});

test('torn trailing line in a JSONL file is tolerated without marking an error', async () => {
  const dirs = makeTempDirs('aa-torn-');
  const content = `${PI_BASE.map((r) => JSON.stringify(r)).join('\n')}\n{"type":"message","id":"partial`;
  writeFile(piFile(dirs.sourceHome), content);
  const s1 = await runSync(dirs.env);
  assert.equal(s1.errors, 0);
  assert.equal(s1.created, 1);
  withDb(dirs.env, (db) => {
    const md = readArchive(dirs.env, db.prepare('SELECT file_path FROM sessions').get().file_path);
    assert.ok(md.includes('第一条合成消息-原始版本'));
  });
});

test('--source filter only syncs that source and does not mark other sources missing', async () => {
  const dirs = makeTempDirs('aa-source-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  const dshDir = path.join(dirs.sourceHome, '.dsh', 'sessions', '--x--', 'u1');
  writeFile(path.join(dshDir, 'session.v4.jsonl.zstd'), 'garbage');
  const s1 = await runSync(dirs.env, { source: 'pi' });
  assert.equal(s1.created, 1);
  assert.equal(s1.sources.dsh, undefined, 'dsh not scanned when filtered');
  fs.unlinkSync(piFile(dirs.sourceHome));
  const s2 = await runSync(dirs.env, { source: 'dsh' });
  withDb(dirs.env, (db) => {
    const pi = db.prepare("SELECT status FROM sessions WHERE source = 'pi'").get();
    assert.equal(pi.status, 'ok', 'pi must not be marked missing when only dsh is synced');
  });
  const s3 = await runSync(dirs.env, { source: 'pi' });
  assert.equal(s3.missing, 1);
});

test('--rebuild reparses and rewrites every unchanged session', async () => {
  const dirs = makeTempDirs('aa-rebuild-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  const dshDir = path.join(dirs.sourceHome, '.dsh', 'sessions', '--x--', 'u1');
  writeFile(path.join(dshDir, 'session.v4.jsonl.zstd'), 'garbage');
  await runSync(dirs.env, { source: 'pi' });
  const s2 = await runSync(dirs.env, { source: 'pi', rebuild: true });
  assert.equal(s2.created, 0);
  assert.equal(s2.rewritten, 1);
  assert.equal(s2.skipped, 0);
  assert.equal(s2.processed, 1);
});

test('source SQLite databases stay byte-identical (read-only) and get no sidecar files', async () => {
  const dirs = makeTempDirs('aa-ro-');
  const { FIXTURES } = await import('./helpers.js');
  FIXTURES.hermes(dirs.sourceHome);
  FIXTURES.goose(dirs.sourceHome);
  FIXTURES.zed(dirs.sourceHome);
  const dbs = [
    path.join(dirs.sourceHome, '.hermes', 'state.db'),
    path.join(dirs.sourceHome, '.local', 'share', 'goose', 'sessions', 'sessions.db'),
    path.join(dirs.sourceHome, '.local', 'share', 'zed', 'threads', 'threads.db'),
  ];
  const before = new Map();
  for (const f of dbs) {
    before.set(f, {
      hash: crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'),
      mtime: fs.statSync(f).mtimeMs,
      files: fs.readdirSync(path.dirname(f)).sort(),
    });
  }
  const s1 = await runSync(dirs.env);
  assert.equal(s1.errors, 0);
  for (const f of dbs) {
    const b = before.get(f);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), b.hash, `${path.basename(f)} unchanged`);
    assert.equal(fs.statSync(f).mtimeMs, b.mtime, `${path.basename(f)} mtime unchanged`);
    assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), b.files, `${path.basename(f)} no wal/shm created`);
  }
  const s2 = await runSync(dirs.env);
  assert.equal(s2.processed, 0);
  assert.equal(s2.skipped, 3);
});

test('sanitization: data URI images, tool result truncation, binary placeholder', () => {
  assert.equal(sanitizeContent('before ![x](data:image/png;base64,AAAA////) after'), 'before ![x](<image omitted>) after');
  assert.ok(!sanitizeContent('data:image/jpeg;base64,' + 'A'.repeat(500)).includes('AAAA'));
  const big = 'x'.repeat(TOOL_RESULT_LIMIT + 1234);
  const cut = sanitizeToolResult(big);
  assert.ok(cut.startsWith('x'.repeat(100)));
  assert.ok(cut.includes(`[truncated: original ${big.length} chars]`));
  assert.ok(cut.length < big.length + 60);
  assert.equal(sanitizeToolResult('short'), 'short');
  // Integration: md must contain the sanitized placeholders, never the raw base64 payload.
  const dirs = makeTempDirs('aa-sanitize-');
  const records = [
    { type: 'session', version: 3, id: 'san1', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-18T10:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: `看这张图 data:image/png;base64,${'Q'.repeat(2000)}` }], timestamp: 1797560001000 } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-18T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: 'm1', usage: { input: 1, output: 1 }, timestamp: 1797560002000 } },
    { type: 'message', id: 't1', parentId: 'a1', timestamp: '2026-12-18T10:00:03.000Z', message: { role: 'toolResult', toolCallId: 'call_x', toolName: 'read', content: [{ type: 'text', text: 'y'.repeat(TOOL_RESULT_LIMIT + 500) }], isError: false, timestamp: 1797560003000 } },
  ];
  writeJsonl(piFile(dirs.sourceHome), records);
  return runSync(dirs.env).then((summary) => {
    assert.equal(summary.errors, 0);
    withDb(dirs.env, (db) => {
      const md = readArchive(dirs.env, db.prepare('SELECT file_path FROM sessions').get().file_path);
      assert.ok(md.includes('<image omitted>'));
      assert.ok(!md.includes('QQQQQQQQQQ'));
      assert.ok(md.includes('[truncated: original '));
    });
  });
});

test('parent-child relations are resolved at query time from tool args + user prompt text', async () => {
  const dirs = makeTempDirs('aa-rel-');
  const prompt = '请分析这个合成仓库的构建脚本为什么会在 Windows 上失败，并给出验证步骤。';
  const promptLong = `${prompt} 补充：只做只读检查，不要修改任何文件，不要运行会写入磁盘的命令，最后汇报根因和证据。`;
  const parentFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--work-demo--', 'parent.jsonl');
  writeJsonl(parentFile, [
    { type: 'session', version: 3, id: 'parent-sess', timestamp: '2026-12-18T09:00:00.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-18T09:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '派个子代理查一下' }], timestamp: 1797555601000 } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-18T09:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_del', name: 'delegate_task', arguments: { prompt: promptLong, cwd: '/work/demo' } }], model: 'm', usage: { input: 10, output: 5 }, timestamp: 1797555602000 } },
  ]);
  const childFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--other--', 'child.jsonl');
  writeJsonl(childFile, [
    { type: 'session', version: 3, id: 'child-sess', timestamp: '2026-12-18T09:00:05.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'cu1', parentId: null, timestamp: '2026-12-18T09:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: promptLong }], timestamp: 1797555606000 } },
    { type: 'message', id: 'ca1', parentId: 'cu1', timestamp: '2026-12-18T09:00:09.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '子代理回复' }], model: 'm', usage: { input: 20, output: 10 }, timestamp: 1797555609000 } },
  ]);
  // Unrelated session with same prompt much later: must not match because of the 24h window.
  const laterFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--other--', 'later.jsonl');
  writeJsonl(laterFile, [
    { type: 'session', version: 3, id: 'later-sess', timestamp: '2026-12-20T09:00:00.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'lu1', parentId: null, timestamp: '2026-12-20T09:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: promptLong }], timestamp: 1797728401000 } },
  ]);
  await runSync(dirs.env);
  withDb(dirs.env, (db) => {
    const parents = findParents(db, 'pi:child-sess');
    assert.equal(parents.length, 1);
    assert.equal(parents[0].sessionId, 'pi:parent-sess');
    assert.equal(parents[0].toolName, 'delegate_task');
    const children = findChildren(db, 'pi:parent-sess');
    assert.equal(children.length, 1);
    assert.equal(children[0].sessionId, 'pi:child-sess');
    assert.equal(findParents(db, 'pi:later-sess').length, 0, 'outside 24h window');
    assert.equal(findChildren(db, 'pi:child-sess').length, 0);
  });
});

test('parent-child matching supports 60-char prefix fallback when prompt was truncated in args', async () => {
  const dirs = makeTempDirs('aa-rel-prefix-');
  const prompt = '这是一个超过六十个字符的很长的合成子代理任务提示词，用来验证父会话工具参数里只保留了前六十个字符时仍然能匹配到子会话的用户消息文本。';
  const prefix = prompt.slice(0, 60);
  const parentFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--work-demo--', 'parent.jsonl');
  writeJsonl(parentFile, [
    { type: 'session', version: 3, id: 'parent-prefix', timestamp: '2026-12-18T09:00:00.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'a1', parentId: null, timestamp: '2026-12-18T09:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_x', name: 'subagent', arguments: { prompt: `${prefix}…` } }], model: 'm', usage: { input: 1, output: 1 }, timestamp: 1797555602000 } },
  ]);
  const childFile = path.join(dirs.sourceHome, '.pi', 'agent', 'sessions', '--work-demo--', 'child2.jsonl');
  writeJsonl(childFile, [
    { type: 'session', version: 3, id: 'child-prefix', timestamp: '2026-12-18T09:00:05.000Z', cwd: '/work/demo' },
    { type: 'message', id: 'cu1', parentId: null, timestamp: '2026-12-18T09:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: prompt }], timestamp: 1797555606000 } },
  ]);
  await runSync(dirs.env);
  withDb(dirs.env, (db) => {
    const parents = findParents(db, 'pi:child-prefix');
    assert.equal(parents.length, 1);
    assert.equal(parents[0].sessionId, 'pi:parent-prefix');
  });
});


test('consistency: failed md writes do not leave ok DB state and retries repair create/append/rewrite', async () => {
  const hookOnce = (method, predicate) => {
    const orig = fs[method];
    let tripped = false;
    fs[method] = function (...args) {
      if (!tripped && predicate(...args)) {
        tripped = true;
        throw new Error(`simulated ${method} failure`);
      }
      return orig.apply(this, args);
    };
    return { restore() { fs[method] = orig; }, get tripped() { return tripped; } };
  };
  const isArchiveMd = (file) => String(file).endsWith('.md') && String(file).includes(`${path.sep}sessions${path.sep}`);

  // Create path
  const dirs = makeTempDirs('aa-consist-create-');
  writeJsonl(piFile(dirs.sourceHome), PI_BASE);
  let hook = hookOnce('renameSync', (src, dest) => isArchiveMd(dest));
  try {
    const s1 = await runSync(dirs.env);
    assert.equal(hook.tripped, true);
    assert.equal(s1.errors, 1);
    assert.equal(s1.created, 0);
  } finally { hook.restore(); }
  withDb(dirs.env, (db) => {
    const rows = db.prepare('SELECT status, file_path, message_count FROM sessions').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].message_count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 0);
  });
  const s2 = await runSync(dirs.env);
  assert.equal(s2.errors, 0);
  assert.equal(s2.rewritten, 1);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT status, file_path, message_count FROM sessions').get();
    assert.equal(session.status, 'ok');
    assert.equal(session.message_count, 2);
    assert.ok(readArchive(dirs.env, session.file_path).includes('第一条合成消息-原始版本'));
  });
  const s3 = await runSync(dirs.env);
  assert.equal(s3.processed, 0);
  assert.equal(s3.skipped, 1);

  // Append path
  const beforeAppend = readArchive(dirs.env, withDb(dirs.env, (db) => db.prepare('SELECT file_path FROM sessions').get().file_path));
  appendPi(dirs.sourceHome, [
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-18T10:01:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '追加失败测试用户消息' }], timestamp: 1797560060000 } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-12-18T10:01:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '追加失败测试助理回复' }], model: 'deepseek-v4.1-flash', usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, timestamp: 1797560062000 } },
  ]);
  hook = hookOnce('appendFileSync', (file) => isArchiveMd(file));
  try {
    const s4 = await runSync(dirs.env);
    assert.equal(hook.tripped, true);
    assert.equal(s4.errors, 1);
    assert.equal(s4.appended, 0);
  } finally { hook.restore(); }
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT status, message_count, file_path FROM sessions').get();
    assert.equal(session.status, 'error');
    assert.equal(session.message_count, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 2);
    assert.equal(readArchive(dirs.env, session.file_path), beforeAppend, 'failed append leaves md unchanged');
  });
  const s5 = await runSync(dirs.env);
  assert.equal(s5.errors, 0);
  assert.equal(s5.rewritten, 1);
  assert.equal(s5.appended, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT status, message_count, file_path FROM sessions').get();
    assert.equal(session.status, 'ok');
    assert.equal(session.message_count, 4);
    const md = readArchive(dirs.env, session.file_path);
    assert.equal((md.match(/追加失败测试用户消息/g) || []).length, 1);
    assert.equal((md.match(/追加失败测试助理回复/g) || []).length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 4);
  });

  // Rewrite path
  const dirs2 = makeTempDirs('aa-consist-rewrite-');
  writeJsonl(piFile(dirs2.sourceHome), PI_BASE);
  await runSync(dirs2.env);
  const file = piFile(dirs2.sourceHome);
  const edited = PI_BASE.map((r) => (r.id === 'u1'
    ? { ...r, message: { ...r.message, content: [{ type: 'text', text: '重写失败后的新消息' }] } }
    : r));
  writeJsonl(file, edited);
  touchFuture(file, 10);
  hook = hookOnce('renameSync', (src, dest) => isArchiveMd(dest));
  try {
    const r1 = await runSync(dirs2.env);
    assert.equal(hook.tripped, true);
    assert.equal(r1.errors, 1);
    assert.equal(r1.rewritten, 0);
  } finally { hook.restore(); }
  withDb(dirs2.env, (db) => {
    const session = db.prepare('SELECT status, file_path FROM sessions').get();
    assert.equal(session.status, 'error');
    const md = readArchive(dirs2.env, session.file_path);
    assert.ok(md.includes('第一条合成消息-原始版本'));
    assert.ok(!md.includes('重写失败后的新消息'));
    assert.equal(db.prepare('SELECT text FROM messages ORDER BY seq').get().text, '第一条合成消息-原始版本');
  });
  const r2 = await runSync(dirs2.env);
  assert.equal(r2.errors, 0);
  assert.equal(r2.rewritten, 1);
  withDb(dirs2.env, (db) => {
    const session = db.prepare('SELECT status, file_path FROM sessions').get();
    assert.equal(session.status, 'ok');
    const md = readArchive(dirs2.env, session.file_path);
    assert.ok(md.includes('重写失败后的新消息'));
    assert.ok(!md.includes('第一条合成消息-原始版本'));
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 2);
  });
  const r3 = await runSync(dirs2.env);
  assert.equal(r3.processed, 0);
  assert.equal(r3.skipped, 1);
});

test('traceability: null/missing sessionKey and multi-session partial failures leave stable error rows', async () => {
  // Cursor: two broken usage.json files with the same basename in different roots must not collide.
  const dirs = makeTempDirs('aa-trace-cursor-');
  const c1 = writeFile(path.join(dirs.sourceHome, '.config', 'tokscale', 'cursor-cache', 'usage.json'), '{not json\n');
  writeFile(path.join(dirs.sourceHome, '.cursor', 'usage.json'), '{not json\n');
  const s1 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(s1.errors, 2);
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, native_id, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === 'error'));
    assert.equal(new Set(rows.map((r) => r.id)).size, 2);
    assert.ok(rows.every((r) => String(r.native_id).startsWith('usage~')));
  });
  const s2 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(s2.errors, 2);
  withDb(dirs.env, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE source = 'cursor'").get().c, 2);
  });
  writeJson(c1, {
    usageEventsDisplay: [{ id: 'fix1', conversationId: 'conv-fixed', timestamp: '1797560000000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } }],
  });
  const s3 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(s3.errors, 1);
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, native_id, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.id === 'cursor:conv-fixed' && r.status === 'ok'));
    assert.equal(rows.filter((r) => r.status === 'error').length, 1);
  });

  // Grok unified log has sessionKey null: stable error id across retries.
  const dirs2 = makeTempDirs('aa-trace-grok-');
  writeFile(path.join(dirs2.sourceHome, '.grok', 'logs', 'unified.jsonl'), 'not json\n');
  const g1 = await runSync(dirs2.env, { source: 'grok' });
  assert.equal(g1.errors, 1);
  let grokId;
  withDb(dirs2.env, (db) => {
    const row = db.prepare("SELECT id, native_id, status FROM sessions WHERE source = 'grok'").get();
    assert.ok(row);
    assert.equal(row.status, 'error');
    assert.ok(String(row.native_id).startsWith('unified-log~'));
    grokId = row.id;
  });
  const g2 = await runSync(dirs2.env, { source: 'grok' });
  assert.equal(g2.errors, 1);
  withDb(dirs2.env, (db) => {
    const rows = db.prepare("SELECT id FROM sessions WHERE source = 'grok'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, grokId);
  });

  // Multi-session item: one result throwing still leaves an identifiable error row; resync skips after fix.
  const dirs3 = makeTempDirs('aa-trace-multi-');
  const fakeFile = writeFile(path.join(dirs3.sourceHome, 'fake', 'multi.jsonl'), '{}\n');
  let failBad = true;
  let parseCalls = 0;
  const adapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: fakeFile, nativeId: 'multi-file', sessionKey: null }]; },
    async parse() {
      parseCalls += 1;
      const okResult = {
        session: { nativeId: 'ok-1', createdAt: 1797560000000, updatedAt: 1797560001000 },
        messages: [{ seq: 0, ts: 1797560000000, role: 'user', text: '多会话正常消息' }],
        toolCalls: [],
        usage: [{ seq: 0, ts: 1797560000000, model: 'm', input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }],
      };
      const badResult = {
        session: { nativeId: 'bad-1', createdAt: 1797560000000, updatedAt: 1797560001000 },
        get messages() { if (failBad) throw new Error('simulated partial result failure'); return []; },
        toolCalls: [],
        usage: [],
      };
      return [okResult, badResult];
    },
  };
  const m1 = await runSync(dirs3.env, { adapters: [adapter] });
  assert.equal(m1.errors, 1);
  assert.equal(parseCalls, 1);
  withDb(dirs3.env, (db) => {
    const rows = db.prepare('SELECT id, status FROM sessions ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.id), ['fake:bad-1', 'fake:ok-1']);
    assert.equal(rows.find((r) => r.id === 'fake:ok-1').status, 'ok');
    assert.equal(rows.find((r) => r.id === 'fake:bad-1').status, 'error');
  });
  const m2 = await runSync(dirs3.env, { adapters: [adapter] });
  assert.equal(m2.errors, 1);
  assert.equal(parseCalls, 2);
  failBad = false;
  const m3 = await runSync(dirs3.env, { adapters: [adapter] });
  assert.equal(m3.errors, 0);
  assert.equal(parseCalls, 3);
  withDb(dirs3.env, (db) => {
    const rows = db.prepare('SELECT id, status FROM sessions ORDER BY id').all();
    assert.ok(rows.every((r) => r.status === 'ok'));
  });
  const m4 = await runSync(dirs3.env, { adapters: [adapter] });
  assert.equal(m4.errors, 0);
  assert.equal(m4.processed, 0);
  assert.equal(m4.skipped, 1);
  assert.equal(parseCalls, 3, 'normal resync must not reparse unchanged null-sessionKey files');
});

test('save rules: tool args get data-URI/base64 sanitization and binary bytes become placeholders', async () => {
  const dataUri = `data:image/png;base64,${'A'.repeat(1200)}`;
  const argsText = sanitizeToolArgs({ image: dataUri, command: 'keep-me', blob: Buffer.from([0, 1, 2, 3, 4, 5]) });
  assert.ok(argsText.includes('<image omitted>'));
  assert.ok(!argsText.includes('AAAA'));
  assert.ok(argsText.includes('keep-me'));
  assert.ok(argsText.includes('<binary 6 bytes>'));
  assert.ok(sanitizeToolArgs({ screenshot: 'A'.repeat(120), note: 'ok' }).includes('<image omitted>'));
  assert.equal(sanitizeContent(`前缀 iVBORw0KGgo${'B'.repeat(120)} 后缀`), '前缀 <image omitted> 后缀');
  assert.equal(textFromBytes(Buffer.from([0xff, 0xfe, 0x00, 0x01])), '<binary 4 bytes>');
  assert.equal(textFromBytes(Buffer.from('plain utf8', 'utf8')), 'plain utf8');
  assert.equal(contentText([{ type: 'binary', data: Buffer.from([1, 2, 3]) }]), '<binary 3 bytes>');

  const dirs = makeTempDirs('aa-save-rules-');
  const fakeFile = writeFile(path.join(dirs.sourceHome, 'fake', 'bin.jsonl'), '{}\n');
  const adapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: fakeFile, nativeId: 'bin-1', sessionKey: 'bin-1' }]; },
    async parse() {
      const b = createBuilder({ nativeId: 'bin-1', createdAt: 1797560000000 });
      b.message('user', contentText(Buffer.from([0x00, 0x01, 0x02, 0xff])), 1797560000000);
      b.message('user', `看这张图 data:image/png;base64,${'Q'.repeat(800)}`, 1797560000100);
      b.toolCall({
        name: 'save',
        args: { image: dataUri, note: '保留这个参数', binary: Buffer.from([0x00, 0x01, 0x02, 0x03]) },
        callId: 'call_bin',
        ts: 1797560000200,
      });
      b.toolResult({ callId: 'call_bin', resultText: Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x01]), isError: false, ts: 1797560000300 });
      return b.finish({ nativeId: 'bin-1' });
    },
  };
  const summary = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(summary.errors, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT file_path FROM sessions').get();
    const md = readArchive(dirs.env, session.file_path);
    assert.ok(md.includes('<image omitted>'));
    assert.ok(!md.includes('QQQQQQQQ'));
    assert.ok(!md.includes('AAAAAAAA'));
    assert.ok(md.includes('<binary 4 bytes>'));
    assert.ok(md.includes('<binary 5 bytes>'));
    assert.ok(md.includes('保留这个参数'));
    const tc = db.prepare('SELECT args_text, result_text FROM tool_calls').get();
    assert.ok(tc.args_text.includes('<image omitted>'));
    assert.ok(!tc.args_text.includes('AAAA'));
    assert.ok(tc.args_text.includes('<binary 4 bytes>'));
    assert.ok(tc.args_text.includes('保留这个参数'));
    assert.ok(!tc.result_text.includes('\uFFFD'));
    assert.ok(tc.result_text.includes('<binary 5 bytes>'));
  });
});

test('stability: cursor no-conversationId files stay separate, long native ids do not collide, resync skips', async () => {
  assert.equal(safeFileName('simple-id'), 'simple-id');
  const longA = `${'L'.repeat(200)}A`;
  const longB = `${'L'.repeat(200)}B`;
  assert.notEqual(safeFileName(longA), safeFileName(longB));
  assert.ok(safeFileName(longA).length <= 180);

  const dirs = makeTempDirs('aa-stable-cursor-');
  const cacheDir = path.join(dirs.sourceHome, '.config', 'tokscale', 'cursor-cache');
  for (const name of ['usage-a.json', 'usage-b.json']) {
    writeJson(path.join(cacheDir, name), {
      usageEventsDisplay: [
        { id: 'ev1', timestamp: '1797560000000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      ],
    });
  }
  const s1 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(s1.errors, 0);
  assert.equal(s1.created, 2);
  withDb(dirs.env, (db) => {
    const sessions = db.prepare("SELECT id, file_path, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((s) => s.status === 'ok'));
    assert.notEqual(sessions[0].file_path, sessions[1].file_path);
    for (const s of sessions) assert.ok(fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, s.file_path)));
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM usage WHERE source = 'cursor'").get().c, 2);
  });
  const s2 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(s2.processed, 0);
  assert.equal(s2.skipped, 2);

  const dirs2 = makeTempDirs('aa-stable-long-');
  const fakeFile = writeFile(path.join(dirs2.sourceHome, 'fake', 'long.jsonl'), '{}\n');
  const longAdapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: fakeFile, nativeId: 'long-file', sessionKey: 'long-file' }]; },
    async parse() {
      return [longA, longB].map((id) => ({
        session: { nativeId: id, createdAt: 1797560000000, updatedAt: 1797560001000 },
        messages: [{ seq: 0, ts: 1797560000000, role: 'user', text: `长 id 会话 ${id.slice(-1)}` }],
        toolCalls: [],
        usage: [],
      }));
    },
  };
  const l1 = await runSync(dirs2.env, { adapters: [longAdapter] });
  assert.equal(l1.errors, 0);
  assert.equal(l1.created, 2);
  withDb(dirs2.env, (db) => {
    const rows = db.prepare('SELECT id, file_path, status FROM sessions ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].file_path, rows[1].file_path);
    for (const row of rows) {
      assert.equal(row.status, 'ok');
      assert.ok(fs.existsSync(path.join(dirs2.env.AI_ARCHIVE_HOME, row.file_path)));
      assert.ok(path.basename(row.file_path).length <= 180);
    }
  });
});

test('null sessionKey cursor/grok files with old sessions mark them error (not missing) on parse failure and recover', async () => {
  // Cursor usage.json: one null-sessionKey file producing two sessions.
  const dirs = makeTempDirs('aa-nullkey-cursor-');
  const cursorFile = path.join(dirs.sourceHome, '.cursor', 'usage.json');
  const cursorPayload = {
    usageEventsDisplay: [
      { id: 'ev1', conversationId: 'conv-a', timestamp: '1797560000000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { id: 'ev2', conversationId: 'conv-b', timestamp: '1797560001000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    ],
  };
  writeJson(cursorFile, cursorPayload);
  const c1 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(c1.errors, 0);
  assert.equal(c1.created, 2);
  let savedPaths;
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, file_path, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.deepEqual(rows.map((r) => r.id), ['cursor:conv-a', 'cursor:conv-b']);
    assert.ok(rows.every((r) => r.status === 'ok'));
    savedPaths = rows.map((r) => r.file_path);
  });
  writeFile(cursorFile, '{broken json\n');
  touchFuture(cursorFile, 10);
  const c2 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(c2.errors, 1);
  assert.equal(c2.missing, 0);
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, native_id, file_path, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.equal(rows.length, 2, 'no misleading placeholder row for a file with known sessions');
    assert.deepEqual(rows.map((r) => r.id), ['cursor:conv-a', 'cursor:conv-b']);
    assert.ok(rows.every((r) => r.status === 'error' && r.status !== 'missing'));
    assert.ok(rows.every((r, i) => r.file_path === savedPaths[i] && fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, r.file_path))));
  });
  const c3 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(c3.errors, 1);
  assert.equal(c3.missing, 0);
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === 'error'));
  });
  cursorPayload.usageEventsDisplay[0].tokenUsage.inputTokens = 111;
  writeJson(cursorFile, cursorPayload);
  touchFuture(cursorFile, 30);
  const c4 = await runSync(dirs.env, { source: 'cursor' });
  assert.equal(c4.errors, 0);
  assert.equal(c4.missing, 0);
  withDb(dirs.env, (db) => {
    const rows = db.prepare("SELECT id, status FROM sessions WHERE source = 'cursor' ORDER BY id").all();
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['cursor:conv-a', 'ok'], ['cursor:conv-b', 'ok']]);
    assert.equal(db.prepare("SELECT SUM(input) AS i FROM usage WHERE source = 'cursor'").get().i, 161);
  });

  // Grok unified log: one null-sessionKey file producing two sessions.
  const dirs2 = makeTempDirs('aa-nullkey-grok-');
  const grokFile = path.join(dirs2.sourceHome, '.grok', 'logs', 'unified.jsonl');
  const grokLines = [
    { msg: 'shell.turn.inference_done', sid: 'grok-a', ts: 1797560000000, ctx: { prompt_tokens: 100, completion_tokens: 10, model: 'grok-4' } },
    { msg: 'shell.turn.inference_done', sid: 'grok-b', ts: 1797560001000, ctx: { prompt_tokens: 50, completion_tokens: 5, model: 'grok-4' } },
  ];
  writeJsonl(grokFile, grokLines);
  const g1 = await runSync(dirs2.env, { source: 'grok' });
  assert.equal(g1.errors, 0);
  assert.equal(g1.created, 2);
  writeFile(grokFile, 'not json\n');
  touchFuture(grokFile, 10);
  const g2 = await runSync(dirs2.env, { source: 'grok' });
  assert.equal(g2.errors, 1);
  assert.equal(g2.missing, 0);
  withDb(dirs2.env, (db) => {
    const rows = db.prepare("SELECT id, status FROM sessions WHERE source = 'grok' ORDER BY id").all();
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['grok:grok-a', 'error'], ['grok:grok-b', 'error']]);
  });
  grokLines[0].ctx.prompt_tokens = 120;
  writeJsonl(grokFile, grokLines);
  touchFuture(grokFile, 30);
  const g3 = await runSync(dirs2.env, { source: 'grok' });
  assert.equal(g3.errors, 0);
  assert.equal(g3.missing, 0);
  withDb(dirs2.env, (db) => {
    const rows = db.prepare("SELECT id, status FROM sessions WHERE source = 'grok' ORDER BY id").all();
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['grok:grok-a', 'ok'], ['grok:grok-b', 'ok']]);
    assert.equal(db.prepare("SELECT SUM(input) AS i FROM usage WHERE source = 'grok'").get().i, 170);
  });
});

test('multi-session partial failure keeps other old sessions ok and marks failed old session error', async () => {
  const dirs = makeTempDirs('aa-multi-old-error-');
  const fakeFile = path.join(dirs.sourceHome, 'fake', 'multi.jsonl');
  writeFile(fakeFile, 'v1\n');
  let failB = false;
  let version = 1;
  const adapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: fakeFile, nativeId: 'multi-file', sessionKey: null }]; },
    async parse() {
      const resultA = {
        session: { nativeId: 'a-1', createdAt: 1797560000000, updatedAt: 1797560001000 },
        messages: [{ seq: 0, ts: 1797560000000, role: 'user', text: `A 会话v${version}` }],
        toolCalls: [],
        usage: [{ seq: 0, ts: 1797560000000, model: 'm', input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 }],
      };
      const resultB = {
        session: { nativeId: 'b-1', createdAt: 1797560000000, updatedAt: 1797560001000 },
        get messages() {
          if (failB) throw new Error('simulated old session failure');
          return [{ seq: 0, ts: 1797560000000, role: 'user', text: `B 会话v${version}` }];
        },
        toolCalls: [],
        usage: [],
      };
      return [resultA, resultB];
    },
  };
  const m1 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(m1.errors, 0);
  assert.equal(m1.created, 2);
  failB = true;
  version = 2;
  writeFile(fakeFile, 'v2\n');
  touchFuture(fakeFile, 10);
  const m2 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(m2.errors, 1);
  assert.equal(m2.missing, 0);
  withDb(dirs.env, (db) => {
    const rows = db.prepare('SELECT id, status, file_path FROM sessions ORDER BY id').all();
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['fake:a-1', 'ok'], ['fake:b-1', 'error']]);
    assert.ok(rows.every((r) => r.file_path && fs.existsSync(path.join(dirs.env.AI_ARCHIVE_HOME, r.file_path))));
    assert.ok(readArchive(dirs.env, rows[1].file_path).includes('B 会话v1'), 'old archived content kept while error');
  });
  failB = false;
  version = 3;
  writeFile(fakeFile, 'v3\n');
  touchFuture(fakeFile, 30);
  const m3 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(m3.errors, 0);
  assert.equal(m3.missing, 0);
  withDb(dirs.env, (db) => {
    const rows = db.prepare('SELECT id, status, file_path FROM sessions ORDER BY id').all();
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['fake:a-1', 'ok'], ['fake:b-1', 'ok']]);
    assert.ok(readArchive(dirs.env, rows[0].file_path).includes('A 会话v3'));
    assert.ok(readArchive(dirs.env, rows[1].file_path).includes('B 会话v3'));
  });
});

test('binary cleaning recognizes JSON-deserialized Buffer/Uint8Array/ArrayBuffer shapes across messages, args, results', async () => {
  const bufferJson = JSON.parse(JSON.stringify(Buffer.from([0, 1, 2, 3])));
  const u8Json = JSON.parse(JSON.stringify(new Uint8Array([4, 5, 6])));
  const arrayBufferJson = { type: 'ArrayBuffer', data: [7, 8, 9, 10, 11] };
  assert.equal(textFromBytes(bufferJson), '<binary 4 bytes>');
  assert.equal(textFromBytes(u8Json), '<binary 3 bytes>');
  assert.equal(textFromBytes(arrayBufferJson), '<binary 5 bytes>');
  assert.equal(textFromBytes({ type: 'ArrayBuffer', byteLength: 12 }), '<binary 12 bytes>');
  assert.equal(contentText([bufferJson, u8Json, arrayBufferJson]), '<binary 4 bytes>\n<binary 3 bytes>\n<binary 5 bytes>');
  assert.equal(contentText({ type: 'binary', data: bufferJson }), '<binary 4 bytes>');
  const argsText = sanitizeToolArgs({ buffer: bufferJson, u8: u8Json, ab: arrayBufferJson, note: '保留参数' });
  assert.ok(argsText.includes('<binary 4 bytes>'));
  assert.ok(argsText.includes('<binary 3 bytes>'));
  assert.ok(argsText.includes('<binary 5 bytes>'));
  assert.ok(argsText.includes('保留参数'));
  assert.ok(!argsText.includes('"type": "Buffer"'));
  assert.ok(!argsText.includes('"data"'));
  const jsonString = `前缀 ${JSON.stringify(bufferJson)} 后缀`;
  const sanitizedString = sanitizeContent(jsonString);
  assert.ok(sanitizedString.includes('<binary 4 bytes>'));
  assert.ok(!sanitizedString.includes('0,1,2,3'));

  const dirs = makeTempDirs('aa-json-binary-');
  const fakeFile = writeFile(path.join(dirs.sourceHome, 'fake', 'binjson.jsonl'), '{}\n');
  const adapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: fakeFile, nativeId: 'binjson-1', sessionKey: 'binjson-1' }]; },
    async parse() {
      const b = createBuilder({ nativeId: 'binjson-1', createdAt: 1797560000000 });
      b.message('user', bufferJson, 1797560000000);
      b.message('assistant', [u8Json], 1797560000100);
      b.toolCall({
        name: 'save_json_binary',
        args: { buffer: bufferJson, u8: u8Json, ab: arrayBufferJson, note: '保留参数' },
        callId: 'call_json_bin',
        ts: 1797560000200,
      });
      b.toolResult({ callId: 'call_json_bin', resultText: JSON.stringify(arrayBufferJson), isError: false, ts: 1797560000300 });
      return b.finish({ nativeId: 'binjson-1' });
    },
  };
  const summary = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(summary.errors, 0);
  withDb(dirs.env, (db) => {
    const session = db.prepare('SELECT file_path FROM sessions').get();
    const md = readArchive(dirs.env, session.file_path);
    const messages = db.prepare('SELECT text FROM messages ORDER BY seq').all().map((r) => r.text).join('\n');
    const tc = db.prepare('SELECT args_text, result_text FROM tool_calls').get();
    assert.ok(messages.includes('<binary 4 bytes>'), 'message Buffer placeholder present');
    assert.ok(messages.includes('<binary 3 bytes>'), 'message Uint8Array placeholder present');
    assert.ok(tc.args_text.includes('<binary 4 bytes>'));
    assert.ok(tc.args_text.includes('<binary 3 bytes>'));
    assert.ok(tc.args_text.includes('<binary 5 bytes>'));
    assert.ok(tc.result_text.includes('<binary 5 bytes>'));
    for (const text of [md, messages, tc.args_text, tc.result_text]) {
      assert.ok(!text.includes('"type": "Buffer"'));
      assert.ok(!text.includes('"data"'));
      assert.ok(!text.includes('[0,1,2,3]'));
      assert.ok(!text.includes('0,\n'));
    }
    assert.ok(md.includes('保留参数'));
  });
});
