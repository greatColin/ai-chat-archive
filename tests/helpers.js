import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sync } from '../src/sync.js';
import { openDb, closeDb } from '../src/db.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'src', 'cli.js');

export function makeTempDirs(prefix = 'aa-test-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const archive = path.join(base, 'archive');
  const sourceHome = path.join(base, 'home');
  fs.mkdirSync(archive, { recursive: true });
  fs.mkdirSync(sourceHome, { recursive: true });
  const env = {
    ...process.env,
    AI_ARCHIVE_HOME: archive,
    AI_ARCHIVE_SOURCE_HOME: sourceHome,
  };
  return { base, archive, sourceHome, env };
}

export function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function writeJson(file, value) {
  return writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeJsonl(file, records) {
  return writeFile(file, `${records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);
}

export function touchFuture(file, seconds = 5) {
  const future = new Date(Date.now() + seconds * 1000);
  fs.utimesSync(file, future, future);
}

/** Synchronous wrapper so each test can call sync with its own env. */
export async function runSync(env, options = {}) {
  return sync({ env, log: () => {}, ...options });
}

export function withDb(env, fn) {
  const db = openDb(path.join(env.AI_ARCHIVE_HOME, 'index.db'));
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

export function runCli(env, args, options = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: options.timeout || 60000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

export function readArchive(env, relPath) {
  return fs.readFileSync(path.join(env.AI_ARCHIVE_HOME, relPath), 'utf8');
}

export function listFiles(dir) {
  const out = [];
  const visit = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  if (fs.existsSync(dir)) visit(dir);
  return out;
}

/** A small multi-frame zstd artifact, mimicking dsh's append-only zstd frames. */
export function writeZstdFrames(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const parts = [];
  for (const rec of records) {
    const line = `${typeof rec === 'string' ? rec : JSON.stringify(rec)}\n`;
    parts.push(zlib.zstdCompressSync(Buffer.from(line, 'utf8')));
  }
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

export function openSourceDb(file) {
  const db = new DatabaseSync(file);
  return db;
}

/* ------------------------------------------------------------------ */
/* Synthetic fixtures (no real private conversations)                  */
/* ------------------------------------------------------------------ */

const TS = (iso) => iso;

export const FIXTURES = {
  hermes(home) {
    const dir = path.join(home, '.hermes');
    writeJsonl(path.join(dir, 'sessions', '20261218_100000_synth1.jsonl'), [
      { role: 'session_meta', session_id: '20261218_100000_synth1', cwd: '/work/demo', model: 'deepseek-v4.1-flash', title: '合成 Hermes 会话', timestamp: '2026-12-18T10:00:00+08:00', tools: [{ name: 'x', description: 'y'.repeat(200) }] },
      { role: 'user', content: '请帮我总结这个合成项目的目录结构', timestamp: '2026-12-18T10:00:01+08:00' },
      { role: 'assistant', content: '我先看一下目录。', timestamp: '2026-12-18T10:00:02+08:00', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }] },
      { role: 'tool', tool_call_id: 'call_1', name: 'list_dir', content: 'a.txt\nb.txt', timestamp: '2026-12-18T10:00:03+08:00' },
      { role: 'assistant', content: '目录里有两个合成文件。', timestamp: '2026-12-18T10:00:04+08:00' },
      { role: 'user', content: '好的，谢谢', timestamp: '2026-12-18T10:00:05+08:00' },
    ]);
    const db = openSourceDb(path.join(dir, 'state.db'));
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT, model TEXT, started_at REAL, message_count INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        reasoning_tokens INTEGER, title TEXT
      );
      CREATE TABLE session_model_usage (
        session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '',
        billing_base_url TEXT NOT NULL DEFAULT '', billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, first_seen REAL, last_seen REAL,
        PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
      );
    `);
    db.prepare("INSERT INTO sessions (id, source, model, started_at, message_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, title) VALUES (?, 'subagent', 'deepseek-v4.1-flash', ?, 6, 1000, 200, 300, 40, 20, '合成 Hermes 会话')")
      .run('20261218_100000_synth1', 1797560000);
    db.prepare("INSERT INTO session_model_usage (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, first_seen, last_seen) VALUES (?, 'deepseek-v4.1-flash', 1000, 200, 300, 40, 20, ?, ?)")
      .run('20261218_100000_synth1', 1797560000, 1797564000);
    db.close();
  },

  dsh(home) {
    const sessionDir = path.join(home, '.dsh', 'sessions', '--work-demo--', '11111111-2222-4333-8444-555555555555');
    writeZstdFrames(path.join(sessionDir, 'session.v4.jsonl.zstd'), [
      { type: 'session', version: 4, id: '11111111-2222-4333-8444-555555555555', createdAt: 1797560000000, cwd: '/work/demo', isSeeded: false, delegationDepth: 0 },
      { type: 'request/context', seq: 1, time: 1797560001000, data: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
      { type: 'user/message', seq: 2, time: 1797560002000, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '合成 dsh 用户消息' }] } },
      { type: 'assistant/attempt', seq: 3, time: 1797560002500, data: { turn: 1, step: 1, usage: { inputTokens: 999, outputTokens: 999 } } },
      { type: 'assistant/message', seq: 4, time: 1797560003000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '合成 dsh 回复' }, { type: 'tool-call', id: 'call_d1', name: 'pwsh', arguments: '{"command":"ls"}' }] }, usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 10 } } },
      { type: 'tool/call', seq: 5, time: 1797560004000, data: { turn: 1, step: 1, callId: 'call_d1', name: 'pwsh', arguments: '{"command":"ls"}' } },
      { type: 'tool/result', seq: 6, time: 1797560005000, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_d1', content: [{ type: 'text', text: 'file-a\nfile-b' }], isError: false } } },
      { type: 'session/title', seq: 7, time: 1797560007000, data: { title: '合成 DSH 会话' } },
    ]);
  },

  'claude-code'(home) {
    const dir = path.join(home, '.claude', 'projects', 'C--work-demo');
    writeJsonl(path.join(dir, '22222222-3333-4444-8555-666666666666.jsonl'), [
      { type: 'user', uuid: 'u1', parentUuid: null, isSidechain: false, sessionId: '22222222-3333-4444-8555-666666666666', cwd: '/work/demo', timestamp: '2026-12-18T10:00:00.000Z', message: { role: 'user', content: '合成 claude 用户问题' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', isSidechain: false, sessionId: '22222222-3333-4444-8555-666666666666', cwd: '/work/demo', timestamp: '2026-12-18T10:00:02.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: '合成 claude 回复' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/work/demo/a.txt' } }], usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 } } },
      { type: 'assistant', uuid: 'a1b', parentUuid: 'a1', isSidechain: false, sessionId: '22222222-3333-4444-8555-666666666666', cwd: '/work/demo', timestamp: '2026-12-18T10:00:02.500Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'thinking', thinking: 'secret thought' }], usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 } } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1b', isSidechain: true, sessionId: '22222222-3333-4444-8555-666666666666', cwd: '/work/demo', timestamp: '2026-12-18T10:00:03.000Z', message: { id: 'msg_2', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: '合成 sidechain 回复' }], usage: { input_tokens: 60, cache_creation_input_tokens: 0, cache_read_input_tokens: 10, output_tokens: 15 } } },
      { type: 'user', uuid: 'u2', parentUuid: 'a2', isSidechain: false, sessionId: '22222222-3333-4444-8555-666666666666', cwd: '/work/demo', timestamp: '2026-12-18T10:00:04.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents', is_error: false }] } },
    ]);
  },

  pi(home) {
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--work-demo--');
    writeJsonl(path.join(dir, '2026-12-18T10-00-00-000Z_33333333-4444-4555-8666-777777777777.jsonl'), [
      { type: 'session', version: 3, id: '33333333-4444-4555-8666-777777777777', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/demo' },
      { type: 'model_change', id: 'mc1', parentId: null, timestamp: '2026-12-18T10:00:00.500Z', provider: 'deepseek', modelId: 'deepseek-v4.1-flash' },
      { type: 'message', id: 'u1', parentId: 'mc1', timestamp: '2026-12-18T10:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '合成 pi 用户问题' }], timestamp: 1797560001000 } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-18T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 't' }, { type: 'text', text: '合成 pi 回复' }, { type: 'toolCall', id: 'call_p1', name: 'bash', arguments: { command: 'echo hi' } }], api: 'openai', provider: 'deepseek', model: 'deepseek-v4.1-flash', usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 5, reasoning: 10, totalTokens: 195 }, timestamp: 1797560002000 } },
      { type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-12-18T10:00:03.000Z', message: { role: 'toolResult', toolCallId: 'call_p1', toolName: 'bash', content: [{ type: 'text', text: 'hi' }], isError: false, timestamp: 1797560003000 } },
    ]);
  },

  codex(home) {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '18');
    const records = [
      { timestamp: '2026-12-18T10:00:00.000Z', type: 'session_meta', payload: { id: 'r1', session_id: '44444444-5555-4666-8777-888888888888', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/demo', model_provider: 'openai', base_instructions: { text: 'x'.repeat(1000) } } },
      { timestamp: '2026-12-18T10:00:01.000Z', type: 'turn_context', payload: { cwd: '/work/demo', model: 'gpt-6.2-sol' } },
      { timestamp: '2026-12-18T10:00:02.000Z', type: 'response_item', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: '合成 codex 用户问题' }] } },
      { timestamp: '2026-12-18T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call', id: 'fc1', call_id: 'call_c1', name: 'shell', arguments: '{"cmd":"ls"}' } },
      { timestamp: '2026-12-18T10:00:04.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_c1', output: 'ok-output' } },
      { timestamp: '2026-12-18T10:00:05.000Z', type: 'response_item', payload: { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: '合成 codex 回复' }] } },
      { timestamp: '2026-12-18T10:00:05.100Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1060 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1060 } } } },
    ];
    writeJsonl(path.join(dir, 'rollout-2026-12-18T10-00-00-44444444-5555-4666-8777-888888888888.jsonl'), records);
  },

  opencode(home) {
    const root = path.join(home, '.local', 'share', 'opencode', 'storage');
    writeJson(path.join(root, 'message', 'ses_synth', 'msg_1.json'), {
      id: 'msg_1', sessionID: 'ses_synth', role: 'user', time: { created: 1797560000000 }, content: '合成 opencode 问题',
    });
    writeJson(path.join(root, 'message', 'ses_synth', 'msg_2.json'), {
      id: 'msg_2', sessionID: 'ses_synth', role: 'assistant', modelID: 'claude-haiku-5-5', providerID: 'anthropic',
      time: { created: 1797560002000 }, tokens: { input: 200, output: 40, reasoning: 5, cache: { read: 50, write: 10 } },
    });
    writeJson(path.join(root, 'part', 'msg_2', 'prt_1.json'), { id: 'prt_1', type: 'text', text: '合成 opencode 回复' });
    writeJson(path.join(root, 'part', 'msg_2', 'prt_2.json'), { id: 'prt_2', type: 'tool', tool: 'bash', callID: 'call_o1', state: { status: 'completed', input: { command: 'pwd' }, output: '/work/demo' } });
  },

  gemini(home) {
    const dir = path.join(home, '.gemini', 'tmp', 'proj1', 'chats');
    writeJson(path.join(dir, 'session-synth-1.json'), {
      sessionId: 'gemini-synth-1', projectHash: 'abc', startTime: '2026-12-18T10:00:00.000Z', lastUpdated: '2026-12-18T10:01:00.000Z',
      messages: [
        { id: '1', timestamp: '2026-12-18T10:00:01.000Z', type: 'user', content: '合成 gemini 用户问题' },
        { id: '2', timestamp: '2026-12-18T10:00:05.000Z', type: 'gemini', model: 'gemini-2.5-pro', content: '合成 gemini 回复', tokens: { input: 300, output: 60, cached: 100, thoughts: 15, total: 375 } },
      ],
    });
  },

  copilot(home) {
    const dir = path.join(home, '.copilot', 'session-state', 'copilot-synth-1');
    writeJsonl(path.join(dir, 'events.jsonl'), [
      { type: 'session.start', data: { sessionId: 'copilot-synth-1', context: { cwd: '/work/demo' } }, id: 'e0', timestamp: '2026-12-18T10:00:00.000Z' },
      { type: 'user.message', data: { content: '合成 copilot 问题' }, id: 'e1', timestamp: '2026-12-18T10:00:01.000Z' },
      { type: 'assistant.message', data: { content: '合成 copilot 回复', toolRequests: [{ toolCallId: 'call_cp1', name: 'read_file', arguments: { path: 'a.txt' } }] }, id: 'e2', timestamp: '2026-12-18T10:00:02.000Z' },
      { type: 'tool.execution_complete', data: { toolCallId: 'call_cp1', toolName: 'read_file', success: true, result: { content: 'content' } }, id: 'e3', timestamp: '2026-12-18T10:00:03.000Z' },
      { type: 'session.usage_record', data: { usage: { model: 'gpt-6.2-sol', inputTokens: 1000, outputTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 100, reasoningTokens: 10 } }, id: 'e4', timestamp: '2026-12-18T10:00:04.000Z' },
    ]);
  },

  cursor(home) {
    const dir = path.join(home, '.config', 'tokscale', 'cursor-cache');
    writeJson(path.join(dir, 'usage.json'), {
      usageEventsDisplay: [
        { id: 'ev1', conversationId: 'conv-synth-1', timestamp: '1797560000000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5 } },
        { id: 'ev1', conversationId: 'conv-synth-1', timestamp: '1797560000000', model: 'claude-haiku-5-5', tokenUsage: { inputTokens: 150, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 5 } },
        { id: 'ev2', conversationId: 'conv-synth-1', timestamp: '1797560010000', model: 'gpt-6.2-sol', tokenUsage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      ],
    });
  },

  cline(home) {
    const tasks = path.join(home, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks');
    writeJson(path.join(tasks, 'cline-synth-1', 'ui_messages.json'), [
      { ts: 1797560000000, type: 'say', say: 'text', text: '合成 cline 回复' },
      { ts: 1797560001000, type: 'say', say: 'user_feedback', text: '合成 cline 问题' },
      { ts: 1797560002000, type: 'say', say: 'api_req_started', text: JSON.stringify({ cost: 0.01, tokensIn: 100, tokensOut: 20, cacheReads: 30, cacheWrites: 5, apiProtocol: 'anthropic' }), modelInfo: { modelId: 'claude-haiku-5-5' } },
    ]);
    writeJson(path.join(tasks, 'cline-synth-1', 'api_conversation_history.json'), [{ role: 'assistant', model: 'claude-haiku-5-5' }]);
  },

  roocode(home) {
    const tasks = path.join(home, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks');
    writeJson(path.join(tasks, 'roo-synth-1', 'ui_messages.json'), [
      { ts: 1797560000000, type: 'say', say: 'user_feedback', text: '合成 roo 问题' },
      { ts: 1797560001000, type: 'say', say: 'text', text: '合成 roo 回复' },
      { ts: 1797560002000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 100, tokensOut: 20, cacheReads: 30, cacheWrites: 5 }), modelInfo: { modelId: 'gpt-6.2-sol' } },
    ]);
  },

  kilocode(home) {
    const tasks = path.join(home, '.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks');
    writeJson(path.join(tasks, 'kilo-synth-1', 'ui_messages.json'), [
      { ts: 1797560000000, type: 'say', say: 'user_feedback', text: '合成 kilo 问题' },
      { ts: 1797560001000, type: 'say', say: 'text', text: '合成 kilo 回复' },
      { ts: 1797560002000, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 100, tokensOut: 20, cacheReads: 30, cacheWrites: 5 }), modelInfo: { modelId: 'gpt-6.2-sol' } },
    ]);
  },

  kiro(home) {
    const dir = path.join(home, '.kiro', 'sessions', 'ws1', 'sess_synth_1');
    writeJson(path.join(dir, 'session.json'), {
      session_id: 'kiro-synth-1', cwd: '/work/demo',
      session_state: { rts_model_state: { model_info: { model_id: 'claude-haiku-5-5' } }, conversation_metadata: { user_turn_metadatas: [{ input_token_count: 500, output_token_count: 40, cache_read_input_token_count: 100, cache_write_input_token_count: 20, end_timestamp: 1797560005000 }] } },
      createdAt: '2026-12-18T10:00:00.000Z',
    });
    writeJsonl(path.join(dir, 'messages.jsonl'), [
      { kind: 'Prompt', data: { message_id: 'm1', content: [{ kind: 'text', data: '合成 kiro 问题' }], meta: { timestamp: 1797560000 } } },
      { kind: 'AssistantMessage', data: { message_id: 'm2', content: [{ kind: 'text', data: '合成 kiro 回复' }], meta: { timestamp: 1797560002 } } },
    ]);
  },

  amp(home) {
    const dir = path.join(home, '.config', 'tokscale', 'amp-cache', 'threads');
    writeJson(path.join(dir, 'T-synth-1.json'), {
      id: 'T-synth-1', created: 1797560000000,
      messages: [
        { role: 'user', content: '合成 amp 问题' },
        { role: 'assistant', content: '合成 amp 回复' },
      ],
      usageLedger: { events: [{ timestamp: '2026-12-18T10:00:05.000Z', model: 'claude-haiku-5-5', tokens: { input: 100, output: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 5 } }] },
    });
  },

  goose(home) {
    const file = path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = openSourceDb(file);
    db.exec(`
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
    db.prepare("INSERT INTO sessions (id, name, model_config_json, provider_name, created_at, updated_at, working_dir) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run('goose-synth-1', '合成 Goose 会话', JSON.stringify({ model_name: 'deepseek-v4.1-flash' }), 'deepseek', '2026-12-18T10:00:00Z', '2026-12-18T10:05:00Z', '/work/demo');
    const msg = db.prepare('INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)');
    msg.run('goose-synth-1', 'user', JSON.stringify([{ type: 'text', text: '合成 goose 问题' }]), 1797560000);
    msg.run('goose-synth-1', 'assistant', JSON.stringify([
      { type: 'text', text: '合成 goose 回复' },
      { type: 'toolRequest', id: 'call_goose_1', toolCall: { status: 'ok', value: { name: 'read_file', arguments: { path: 'a.txt' } } } },
    ]), 1797560002);
    msg.run('goose-synth-1', 'user', JSON.stringify([
      { type: 'toolResponse', id: 'call_goose_1', toolResult: { status: 'ok', value: { content: [{ type: 'text', text: '合成 goose 工具结果全文' }], isError: false } } },
    ]), 1797560003);
    db.prepare('INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cost_source) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('goose-synth-1', 1797560005, 'deepseek-v4.1-flash', 300, 50, 360, 'reported');
    db.close();
  },

  grok(home) {
    const dir = path.join(home, '.grok', 'sessions', '%2Fwork%2Fdemo', 'grok-synth-1');
    writeJsonl(path.join(dir, 'updates.jsonl'), [
      { method: 'session/update', params: { sessionId: 'grok-synth-1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '合成 grok 问题' } }, _meta: { agentTimestampMs: 1797560000000, modelId: 'grok-4' } } },
      { method: 'session/update', params: { sessionId: 'grok-synth-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '合成 grok 回复' } }, _meta: { agentTimestampMs: 1797560001000, modelId: 'grok-4' } } },
      { method: 'session/update', params: { sessionId: 'grok-synth-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_g1', title: 'read_file', rawInput: { path: 'a.txt' }, status: 'completed', rawOutput: 'data' }, _meta: { agentTimestampMs: 1797560002000, modelId: 'grok-4' } } },
      { method: 'session/update', params: { sessionId: 'grok-synth-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden thought' } }, _meta: { agentTimestampMs: 1797560003000, totalTokens: 120, usage: { inputTokens: 300, outputTokens: 40, cachedReadTokens: 80, reasoningTokens: 10 }, modelId: 'grok-4' } } },
    ]);
  },

  kimi(home) {
    const dir = path.join(home, '.kimi', 'sessions', 'group-1', 'kimi-synth-1');
    writeJsonl(path.join(dir, 'wire.jsonl'), [
      { type: 'metadata', session_id: 'kimi-synth-1' },
      { type: 'message', role: 'user', content: '合成 kimi 问题', time: 1797560000000 },
      { type: 'message', role: 'assistant', content: '合成 kimi 回复', tool_calls: [{ id: 'call_k1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }], time: 1797560001000 },
      { type: 'message', role: 'tool', tool_call_id: 'call_k1', name: 'read_file', content: '合成 kimi 工具结果全文', time: 1797560001500 },
      { timestamp: 1797560002.0, message: { type: 'StatusUpdate', payload: { message_id: 'chatcmpl-synth-1', token_usage: { input_other: 100, output: 50, input_cache_read: 20, input_cache_creation: 5 } } } },
    ]);
    writeJson(path.join(home, '.kimi', 'config.json'), { model: 'kimi-k2' });
  },

  qwen(home) {
    const dir = path.join(home, '.qwen', 'projects', 'demo', 'chats');
    writeJsonl(path.join(dir, 'qwen-synth-1.jsonl'), [
      { type: 'session_start', sessionId: 'qwen-synth-1', timestamp: '2026-12-18T10:00:00.000Z', cwd: '/work/demo', model: 'deepseek-v4.1-flash' },
      { type: 'user', timestamp: '2026-12-18T10:00:01.000Z', message: '合成 qwen 问题' },
      { type: 'assistant', timestamp: '2026-12-18T10:00:02.000Z', model: 'deepseek-v4.1-flash', message: '合成 qwen 回复', tool_calls: [{ id: 'call_q1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 60, thoughtsTokenCount: 10, cachedContentTokenCount: 100, totalTokenCount: 460 } },
      { type: 'tool', timestamp: '2026-12-18T10:00:03.000Z', tool_call_id: 'call_q1', name: 'read_file', content: '合成 qwen 工具结果全文' },
    ]);
  },

  zed(home) {
    const file = path.join(home, '.local', 'share', 'zed', 'threads', 'threads.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = openSourceDb(file);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL,
        data_type TEXT NOT NULL, data BLOB NOT NULL
      );
    `);
    const thread = {
      version: '0.3.0', title: '合成 Zed 线程', updated_at: '2026-12-18T10:00:05Z',
      messages: [
        { id: 'zm1', role: 'user', timestamp: '2026-12-18T10:00:01Z', content: [{ type: 'text', text: '合成 zed 问题' }] },
        { id: 'zm2', role: 'assistant', timestamp: '2026-12-18T10:00:02Z', content: [
          { type: 'text', text: '合成 zed 回复' },
          { type: 'tool_use', id: 'call_z1', name: 'read_file', input: { path: 'a.txt' } },
        ] },
        { id: 'zm3', role: 'user', timestamp: '2026-12-18T10:00:03Z', content: [
          { type: 'tool_result', tool_use_id: 'call_z1', content: [{ type: 'text', text: '合成 zed 工具结果全文' }], is_error: false },
        ] },
      ],
      request_token_usage: { 'user-1': { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } },
      cumulative_token_usage: { input_tokens: 999, output_tokens: 999 },
      model: { provider: 'zed.dev', model: 'claude-haiku-5-5' }, imported: false,
    };
    const data = zlib.zstdCompressSync(Buffer.from(JSON.stringify(thread), 'utf8'));
    db.prepare('INSERT INTO threads (id, summary, updated_at, data_type, data) VALUES (?, ?, ?, ?, ?)')
      .run('zed-synth-1', '合成 Zed 线程', '2026-12-18T10:00:05Z', 'zstd', data);
    db.close();
  },

  droid(home) {
    const dir = path.join(home, '.factory', 'sessions');
    writeJson(path.join(dir, 'droid-synth-1.settings.json'), {
      model: 'claude-haiku-5-5',
      tokenUsage: { inputTokens: 200, outputTokens: 40, cacheCreationTokens: 10, cacheReadTokens: 30, thinkingTokens: 5 },
    });
    writeJsonl(path.join(dir, 'droid-synth-1.jsonl'), [
      { type: 'message', timestamp: '2026-12-18T10:00:00.000Z', message: { role: 'user', content: '合成 droid 问题' } },
      { type: 'message', timestamp: '2026-12-18T10:00:03.000Z', message: { role: 'assistant', modelId: 'claude-haiku-5-5', content: [{ type: 'text', text: '合成 droid 回复' }] } },
    ]);
  },
};

export const SOURCE_IDS = Object.keys(FIXTURES);
