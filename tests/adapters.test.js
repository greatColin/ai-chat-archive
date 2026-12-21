import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDirs, FIXTURES, runSync, withDb, readArchive, writeJson, writeJsonl, openSourceDb } from './helpers.js';

function usageTotals(db, source) {
  const row = db.prepare(`
    SELECT COUNT(*) AS calls, COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output,
           COALESCE(SUM(cache_read),0) AS cache_read, COALESCE(SUM(cache_write),0) AS cache_write,
           COALESCE(SUM(reasoning),0) AS reasoning
    FROM usage WHERE source = ?
  `).get(source);
  return { ...row };
}

function sessionsOf(db, source) {
  return db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, message_count, status FROM sessions WHERE source = ? ORDER BY id').all(source).map((r) => ({ ...r }));
}

function mdOf(env, db, source) {
  const s = sessionsOf(db, source)[0];
  assert.ok(s, `expected a session for ${source}`);
  assert.ok(s.file_path, `session for ${source} should have a file_path`);
  return { session: s, md: readArchive(env, s.file_path) };
}

async function setupSource(id) {
  const dirs = makeTempDirs(`aa-${id}-`);
  FIXTURES[id](dirs.sourceHome);
  const summary = await runSync(dirs.env, { source: id });
  return { ...dirs, summary };
}

test('all 20 adapters are registered and each parses its fixture into a session with usage', async () => {
  assert.equal(Object.keys(FIXTURES).length, 20);
  for (const [id] of Object.entries(FIXTURES)) {
    const { env, summary } = await setupSource(id);
    assert.equal(summary.errors, 0, `${id}: unexpected errors: ${summary.errorMessages.join('; ')}`);
    assert.equal(summary.created, 1, `${id}: expected 1 created session, got ${JSON.stringify(summary.sources[id])}`);
    withDb(env, (db) => {
      const sessions = sessionsOf(db, id);
      assert.equal(sessions.length, 1, `${id}: session count`);
      assert.equal(sessions[0].status, 'ok', `${id}: status`);
      const u = usageTotals(db, id);
      assert.ok(u.calls >= 1, `${id}: usage rows`);
      assert.ok(u.input + u.output + u.cache_read + u.cache_write > 0, `${id}: token total > 0`);
      const { session, md } = mdOf(env, db, id);
      assert.ok(md.startsWith('---\n'), `${id}: markdown frontmatter`);
      assert.ok(md.includes(`source: ${id}`), `${id}: frontmatter source`);
      const hasContent = db.prepare('SELECT (SELECT COUNT(*) FROM messages WHERE session_id = ?) + (SELECT COUNT(*) FROM tool_calls WHERE session_id = ?) AS c').get(session.id, session.id).c > 0;
      if (hasContent) assert.ok(md.includes('\n## '), `${id}: markdown has at least one message/tool section`);
    });
  }
});

test('sync all 20 synthetic sources together produces no error status', async () => {
  const dirs = makeTempDirs('aa-all-');
  for (const [id, make] of Object.entries(FIXTURES)) make(dirs.sourceHome);
  const summary = await runSync(dirs.env);
  assert.equal(summary.errors, 0, summary.errorMessages.join('\n'));
  assert.equal(summary.created, 20);
  withDb(dirs.env, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE status = 'error'").get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c, 20);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage').get().c >= 20, true);
    const daily = db.prepare('SELECT COUNT(*) AS c FROM daily_model').get().c;
    assert.ok(daily >= 20, 'daily_model rebuilt');
  });
});

test('hermes: skips session_meta, reads session_model_usage read-only, keeps tool calls', async () => {
  const { env } = await setupSource('hermes');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'hermes');
    assert.equal(session.native_id, '20261218_100000_synth1');
    assert.equal(session.title, '合成 Hermes 会话');
    assert.equal(session.model, 'deepseek-v4.1-flash');
    assert.ok(!md.includes('description'), 'session_meta tool definitions must be skipped');
    assert.ok(md.includes('请帮我总结这个合成项目的目录结构'), 'user message is archived');
    assert.ok(md.includes('### tool_call: list_dir'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('a.txt'));
    const u = usageTotals(db, 'hermes');
    assert.equal(u.calls, 1);
    assert.equal(u.input, 1000);
    assert.equal(u.output, 200);
    assert.equal(u.cache_read, 300);
    assert.equal(u.cache_write, 40);
    assert.equal(u.reasoning, 20);
  });
});

test('dsh: reads multi-frame zstd, usage settles per step, reasoning skipped, inherits content', async () => {
  const { env } = await setupSource('dsh');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'dsh');
    assert.equal(session.native_id, '11111111-2222-4333-8444-555555555555');
    assert.equal(session.title, '合成 DSH 会话');
    assert.equal(session.model, 'deepseek-v4.1-flash');
    assert.ok(md.includes('合成 dsh 用户消息'));
    assert.ok(md.includes('合成 dsh 回复'));
    assert.ok(md.includes('### tool_call: pwsh'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(!md.includes('hidden'), 'reasoning blocks are not archived');
    assert.equal((md.match(/### tool_call:/g) || []).length, 1, 'tool-call blocks must not duplicate tool/call events');
    const u = usageTotals(db, 'dsh');
    assert.equal(u.calls, 1, 'assistant/attempt for same step does not double count');
    assert.equal(u.input, 500);
    assert.equal(u.output, 50);
    assert.equal(u.cache_read, 100);
    assert.equal(u.cache_write, 10);
  });
});

test('claude-code: dedupes usage per message id, merges sidechain, pairs tool_result, skips thinking', async () => {
  const { env } = await setupSource('claude-code');
  withDb(env, (db) => {
    const { md } = mdOf(env, db, 'claude-code');
    assert.ok(md.includes('合成 claude 用户问题'));
    assert.ok(md.includes('合成 claude 回复'));
    assert.ok(md.includes('合成 sidechain 回复'));
    assert.ok(!md.includes('secret thought'));
    assert.ok(md.includes('### tool_call: Read'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('file contents'));
    const u = usageTotals(db, 'claude-code');
    assert.equal(u.calls, 2);
    assert.equal(u.input, 160);
    assert.equal(u.output, 55);
    assert.equal(u.cache_read, 40);
    assert.equal(u.cache_write, 20);
  });
});

test('pi: parses session, model_change, usage and tool pairing', async () => {
  const { env } = await setupSource('pi');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'pi');
    assert.equal(session.native_id, '33333333-4444-4555-8666-777777777777');
    assert.equal(session.model, 'deepseek-v4.1-flash');
    assert.ok(md.includes('合成 pi 用户问题'));
    assert.ok(md.includes('合成 pi 回复'));
    assert.ok(md.includes('### tool_call: bash'));
    assert.ok(md.includes('"command": "echo hi"'));
    assert.ok(md.includes('### tool_result: ok'));
    const u = usageTotals(db, 'pi');
    assert.equal(u.input, 120);
    assert.equal(u.output, 30);
    assert.equal(u.cache_read, 40);
    assert.equal(u.cache_write, 5);
    assert.equal(u.reasoning, 10);
  });
});

test('codex: uses last_token_usage with cached input, tool call pair, model from turn_context', async () => {
  const { env } = await setupSource('codex');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'codex');
    assert.equal(session.native_id, '44444444-5555-4666-8777-888888888888');
    assert.equal(session.model, 'gpt-6.2-sol');
    assert.ok(md.includes('合成 codex 用户问题'));
    assert.ok(md.includes('合成 codex 回复'));
    assert.ok(md.includes('### tool_call: shell'));
    assert.ok(md.includes('ok-output'));
    const u = usageTotals(db, 'codex');
    assert.equal(u.calls, 1);
    assert.equal(u.input, 400);
    assert.equal(u.cache_read, 600);
    assert.equal(u.output, 50);
    assert.equal(u.reasoning, 10);
  });
});

test('opencode: legacy storage messages, parts, tool state and token buckets', async () => {
  const { env } = await setupSource('opencode');
  withDb(env, (db) => {
    const { md } = mdOf(env, db, 'opencode');
    assert.ok(md.includes('合成 opencode 问题'));
    assert.ok(md.includes('合成 opencode 回复'));
    assert.ok(md.includes('### tool_call: bash'));
    assert.ok(md.includes('/work/demo'));
    const u = usageTotals(db, 'opencode');
    assert.equal(u.input, 200);
    assert.equal(u.output, 40);
    assert.equal(u.cache_read, 50);
    assert.equal(u.cache_write, 10);
    assert.equal(u.reasoning, 5);
  });
});

test('gemini: json chat session with cached tokens and thoughts', async () => {
  const { env } = await setupSource('gemini');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'gemini');
    assert.equal(session.native_id, 'gemini-synth-1');
    assert.equal(session.model, 'gemini-2.5-pro');
    assert.ok(md.includes('合成 gemini 回复'));
    const u = usageTotals(db, 'gemini');
    assert.equal(u.input, 200);
    assert.equal(u.cache_read, 100);
    assert.equal(u.output, 60);
    assert.equal(u.reasoning, 15);
  });
});

test('copilot: session-state events, usage record input is gross of cache', async () => {
  const { env } = await setupSource('copilot');
  withDb(env, (db) => {
    const { md } = mdOf(env, db, 'copilot');
    assert.ok(md.includes('合成 copilot 问题'));
    assert.ok(md.includes('合成 copilot 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    const u = usageTotals(db, 'copilot');
    assert.equal(u.input, 600);
    assert.equal(u.cache_read, 300);
    assert.equal(u.cache_write, 100);
    assert.equal(u.output, 40);
    assert.equal(u.reasoning, 10);
  });
});

test('cursor: usage export groups by conversation and keeps largest snapshot per event', async () => {
  const { env } = await setupSource('cursor');
  withDb(env, (db) => {
    const sessions = sessionsOf(db, 'cursor');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].native_id, 'conv-synth-1');
    const u = usageTotals(db, 'cursor');
    assert.equal(u.calls, 2);
    assert.equal(u.input, 350);
    assert.equal(u.output, 35);
    assert.equal(u.cache_read, 40);
    assert.equal(u.cache_write, 5);
  });
});

test('cline: tokensIn is disjoint from cache buckets', async () => {
  const { env } = await setupSource('cline');
  withDb(env, (db) => {
    const { md } = mdOf(env, db, 'cline');
    assert.ok(md.includes('合成 cline 问题'));
    assert.ok(md.includes('合成 cline 回复'));
    const u = usageTotals(db, 'cline');
    assert.equal(u.input, 100);
    assert.equal(u.cache_read, 30);
    assert.equal(u.cache_write, 5);
    assert.equal(u.output, 20);
  });
});

test('roocode and kilocode: tokensIn is gross of cache', async () => {
  for (const id of ['roocode', 'kilocode']) {
    const { env } = await setupSource(id);
    withDb(env, (db) => {
      const u = usageTotals(db, id);
      assert.equal(u.input, 65, id);
      assert.equal(u.cache_read, 30, id);
      assert.equal(u.cache_write, 5, id);
      assert.equal(u.output, 20, id);
    });
  }
});

test('kiro: IDE session header turns + messages.jsonl', async () => {
  const { env } = await setupSource('kiro');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'kiro');
    assert.equal(session.native_id, 'kiro-synth-1');
    assert.equal(session.model, 'claude-haiku-5-5');
    assert.ok(md.includes('合成 kiro 问题'));
    assert.ok(md.includes('合成 kiro 回复'));
    const u = usageTotals(db, 'kiro');
    assert.equal(u.input, 380);
    assert.equal(u.cache_read, 100);
    assert.equal(u.cache_write, 20);
    assert.equal(u.output, 40);
  });
});

test('amp: usageLedger events and messages', async () => {
  const { env } = await setupSource('amp');
  withDb(env, (db) => {
    const { md } = mdOf(env, db, 'amp');
    assert.ok(md.includes('合成 amp 问题'));
    assert.ok(md.includes('合成 amp 回复'));
    const u = usageTotals(db, 'amp');
    assert.equal(u.input, 100);
    assert.equal(u.cache_read, 30);
    assert.equal(u.cache_write, 5);
    assert.equal(u.output, 20);
  });
});

test('goose: SQLite sessions/messages/usage_ledger read only', async () => {
  const { env } = await setupSource('goose');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'goose');
    assert.equal(session.native_id, 'goose-synth-1');
    assert.equal(session.model, 'deepseek-v4.1-flash');
    assert.ok(md.includes('合成 goose 问题'));
    assert.ok(md.includes('合成 goose 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    assert.ok(md.includes('"path": "a.txt"'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('合成 goose 工具结果全文'));
    const u = usageTotals(db, 'goose');
    assert.equal(u.input, 300);
    assert.equal(u.output, 50);
    assert.equal(u.reasoning, 10);
  });
});

test('grok: updates.jsonl chunks, tool call and usage', async () => {
  const { env } = await setupSource('grok');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'grok');
    assert.equal(session.native_id, 'grok-synth-1');
    assert.equal(session.model, 'grok-4');
    assert.ok(md.includes('合成 grok 问题'));
    assert.ok(md.includes('合成 grok 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(!md.includes('hidden thought'));
    const u = usageTotals(db, 'grok');
    assert.equal(u.input, 220);
    assert.equal(u.cache_read, 80);
    assert.equal(u.output, 40);
    assert.equal(u.reasoning, 10);
  });
});

test('kimi: wire.jsonl StatusUpdate tokens deduped by message id, model from config', async () => {
  const { env } = await setupSource('kimi');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'kimi');
    assert.equal(session.native_id, 'kimi-synth-1');
    assert.equal(session.model, 'kimi-k2');
    assert.ok(md.includes('合成 kimi 问题'));
    assert.ok(md.includes('合成 kimi 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    assert.ok(md.includes('{"path":"a.txt"}'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('合成 kimi 工具结果全文'));
    const u = usageTotals(db, 'kimi');
    assert.equal(u.calls, 1);
    assert.equal(u.input, 100);
    assert.equal(u.output, 50);
    assert.equal(u.cache_read, 20);
    assert.equal(u.cache_write, 5);
  });
});

test('qwen: JSONL with usageMetadata, cached prompt subtracted', async () => {
  const { env } = await setupSource('qwen');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'qwen');
    assert.equal(session.native_id, 'qwen-synth-1');
    assert.equal(session.model, 'deepseek-v4.1-flash');
    assert.ok(md.includes('合成 qwen 问题'));
    assert.ok(md.includes('合成 qwen 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    assert.ok(md.includes('{"path":"a.txt"}'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('合成 qwen 工具结果全文'));
    const u = usageTotals(db, 'qwen');
    assert.equal(u.input, 300);
    assert.equal(u.cache_read, 100);
    assert.equal(u.output, 50);
    assert.equal(u.reasoning, 10);
  });
});

test('zed: threads.db zstd payload decoded, request_token_usage summed', async () => {
  const { env } = await setupSource('zed');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'zed');
    assert.equal(session.native_id, 'zed-synth-1');
    assert.equal(session.model, 'claude-haiku-5-5');
    assert.equal(session.title, '合成 Zed 线程');
    assert.ok(md.includes('合成 zed 问题'));
    assert.ok(md.includes('合成 zed 回复'));
    assert.ok(md.includes('### tool_call: read_file'));
    assert.ok(md.includes('"path": "a.txt"'));
    assert.ok(md.includes('### tool_result: ok'));
    assert.ok(md.includes('合成 zed 工具结果全文'));
    const u = usageTotals(db, 'zed');
    assert.equal(u.input, 120);
    assert.equal(u.output, 30);
    assert.equal(u.cache_read, 40);
    assert.equal(u.cache_write, 5);
  });
});

test('droid: settings tokenUsage + transcript messages', async () => {
  const { env } = await setupSource('droid');
  withDb(env, (db) => {
    const { session, md } = mdOf(env, db, 'droid');
    assert.equal(session.native_id, 'droid-synth-1');
    assert.equal(session.model, 'claude-haiku-5-5');
    assert.ok(md.includes('合成 droid 问题'));
    assert.ok(md.includes('合成 droid 回复'));
    const u = usageTotals(db, 'droid');
    assert.equal(u.input, 200);
    assert.equal(u.output, 40);
    assert.equal(u.cache_read, 30);
    assert.equal(u.cache_write, 10);
    assert.equal(u.reasoning, 5);
  });
});


test('goose and kimi: functionResponse blocks are recognized as tool results without duplicates', async () => {
  const dirs = makeTempDirs('aa-fnresp-');
  const gooseFile = path.join(dirs.sourceHome, '.local', 'share', 'goose', 'sessions', 'sessions.db');
  fs.mkdirSync(path.dirname(gooseFile), { recursive: true });
  const gdb = openSourceDb(gooseFile);
  gdb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, name TEXT, model_config_json TEXT, provider_name TEXT, created_at TEXT,
      updated_at TEXT, working_dir TEXT, total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INTEGER
    );
    CREATE TABLE usage_ledger (
      id INTEGER PRIMARY KEY, session_id TEXT, created_timestamp INTEGER, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost_source TEXT
    );
  `);
  gdb.prepare("INSERT INTO sessions (id, name, model_config_json, provider_name, created_at, updated_at, working_dir) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run('goose-fr-1', '合成 Goose functionResponse 会话', JSON.stringify({ model_name: 'deepseek-v4.1-flash' }), 'deepseek', '2026-12-18T10:00:00Z', '2026-12-18T10:05:00Z', '/work/demo');
  const gm = gdb.prepare('INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)');
  gm.run('goose-fr-1', 'user', JSON.stringify([{ type: 'text', text: '合成 goose functionResponse 问题' }]), 1797560000);
  gm.run('goose-fr-1', 'assistant', JSON.stringify([
    { type: 'text', text: '合成 goose functionResponse 回复' },
    { type: 'toolRequest', id: 'call_goose_fr', toolCall: { status: 'ok', value: { name: 'read_file', arguments: { path: 'a.txt' } } } },
  ]), 1797560001);
  gm.run('goose-fr-1', 'tool', JSON.stringify([
    { type: 'functionResponse', id: 'call_goose_fr', name: 'read_file', response: { content: [{ type: 'text', text: '合成 goose functionResponse 结果全文' }] } },
  ]), 1797560002);
  gdb.prepare('INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cost_source) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('goose-fr-1', 1797560003, 'deepseek-v4.1-flash', 30, 5, 35, 'reported');
  gdb.close();

  const kimiFile = path.join(dirs.sourceHome, '.kimi', 'sessions', 'group-fr', 'kimi-fr-1', 'wire.jsonl');
  writeJsonl(kimiFile, [
    { type: 'metadata', session_id: 'kimi-fr-1' },
    { type: 'message', role: 'user', content: '合成 kimi functionResponse 问题', time: 1797560000000 },
    {
      type: 'message', role: 'assistant', content: '合成 kimi functionResponse 回复',
      tool_calls: [
        { id: 'call_k_fr1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call_k_fr2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } },
      ],
      time: 1797560001000,
    },
    {
      type: 'message', role: 'tool',
      content: [{ type: 'functionResponse', tool_call_id: 'call_k_fr1', name: 'read_file', response: { content: [{ type: 'text', text: '合成 kimi functionResponse 块结果' }] } }],
      time: 1797560001500,
    },
    { type: 'functionResponse', tool_call_id: 'call_k_fr2', name: 'read_file', response: { content: [{ type: 'text', text: '合成 kimi functionResponse 行结果' }] }, time: 1797560001600 },
    { type: 'usage.record', time: 1797560002000, model: 'kimi-k2', usage: { inputOther: 20, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } },
  ]);
  writeJson(path.join(dirs.sourceHome, '.kimi', 'config.json'), { model: 'kimi-k2' });

  const summary = await runSync(dirs.env);
  assert.equal(summary.errors, 0, summary.errorMessages.join('; '));
  withDb(dirs.env, (db) => {
    const goose = db.prepare("SELECT id, file_path, status FROM sessions WHERE source = 'goose'").get();
    assert.equal(goose.status, 'ok');
    const gtc = db.prepare('SELECT name, status, result_text FROM tool_calls WHERE session_id = ?').all(goose.id);
    assert.equal(gtc.length, 1, 'no duplicate orphan tool result for goose functionResponse');
    assert.equal(gtc[0].status, 'ok');
    assert.ok(gtc[0].result_text.includes('合成 goose functionResponse 结果全文'));
    const gmd = readArchive(dirs.env, goose.file_path);
    assert.equal((gmd.match(/### tool_result: ok/g) || []).length, 1);
    assert.ok(gmd.includes('合成 goose functionResponse 结果全文'));

    const kimi = db.prepare("SELECT id, file_path, status FROM sessions WHERE source = 'kimi'").get();
    assert.equal(kimi.status, 'ok');
    const ktc = db.prepare('SELECT name, status, result_text FROM tool_calls WHERE session_id = ? ORDER BY seq').all(kimi.id);
    assert.equal(ktc.length, 2, 'one tool call per kimi functionResponse');
    assert.ok(ktc.every((t) => t.status === 'ok'));
    assert.ok(ktc.some((t) => t.result_text.includes('合成 kimi functionResponse 块结果')));
    assert.ok(ktc.some((t) => t.result_text.includes('合成 kimi functionResponse 行结果')));
    const kmd = readArchive(dirs.env, kimi.file_path);
    assert.equal((kmd.match(/### tool_result: ok/g) || []).length, 2);
  });
});
