import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBuilder, ParseError } from './common.js';
import { contentText, readJson, toMs, listDir, exists } from '../util.js';

function opencodeRoot(ctx) {
  const raw = ctx.env.OPENCODE_DATA_DIR;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.local', 'share', 'opencode');
}

function decodeTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning ?? 0,
    cacheRead: cache.read ?? tokens.cache_read ?? tokens.cacheRead ?? 0,
    cacheWrite: cache.write ?? tokens.cache_write ?? tokens.cacheWrite ?? 0,
  };
}

function modelOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  return msg.modelID || msg.modelId || msg.model?.id || (typeof msg.model === 'string' ? msg.model : null);
}

function messageText(data) {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return '';
  const direct = typeof data.content === 'string' ? data.content : contentText(data.content);
  if (direct) return direct;
  if (typeof data.text === 'string') return data.text;
  return '';
}

function parseLegacySession(item, ctx) {
  const dir = item.path;
  const files = listDir(dir).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => path.join(dir, e.name));
  if (files.length === 0) throw new ParseError(`opencode legacy session ${item.nativeId} is empty`);
  const root = path.dirname(path.dirname(dir)); // storage/message/<sid> -> storage
  const messagesRaw = [];
  let bad = 0;
  for (const file of files) {
    try {
      messagesRaw.push({ file, data: readJson(file) });
    } catch {
      bad += 1;
    }
  }
  if (messagesRaw.length === 0) throw new ParseError(`opencode session ${item.nativeId} has no parseable messages`);
  messagesRaw.sort((a, b) => {
    const ta = toMs(a.data?.time?.created) ?? 0;
    const tb = toMs(b.data?.time?.created) ?? 0;
    return ta - tb || a.file.localeCompare(b.file);
  });

  const builder = createBuilder({ nativeId: item.nativeId });
  const sessionMetaFile = path.join(root, 'session', `${item.nativeId}.json`);
  if (exists(sessionMetaFile)) {
    try {
      const meta = readJson(sessionMetaFile);
      builder.setMeta({ title: meta.title, cwd: meta.directory || meta.cwd, createdAt: toMs(meta.time?.created) });
    } catch { /* optional metadata */ }
  }

  for (const { data: msg } of messagesRaw) {
    if (!msg || typeof msg !== 'object') continue;
    const ts = toMs(msg.time?.created);
    const role = msg.role;
    const model = modelOf(msg);
    if (model && !builder.meta.model) builder.setMeta({ model });
    const partsDir = path.join(root, 'part', msg.id || '');
    const partFiles = msg.id
      ? listDir(partsDir).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => path.join(partsDir, e.name))
      : [];
    const parts = [];
    for (const pf of partFiles.sort()) {
      try { parts.push(readJson(pf)); } catch { /* skip corrupt part */ }
    }
    parts.sort((a, b) => (a.id || '').localeCompare(b.id || ''));

    if (role === 'user') {
      const text = messageText(msg);
      if (text.trim()) builder.message('user', text, ts);
      continue;
    }
    if (role !== 'assistant') continue;
    const tok = decodeTokens(msg.tokens);
    if (tok) {
      builder.addUsage({
        ts,
        model: model || builder.meta.model || null,
        input: tok.input,
        cacheRead: tok.cacheRead,
        cacheWrite: tok.cacheWrite,
        output: tok.output,
        reasoning: tok.reasoning,
      });
    }
    let emitted = false;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        if (part.text.trim()) { builder.message('assistant', part.text, ts); emitted = true; }
      } else if (part.type === 'tool') {
        const state = part.state && typeof part.state === 'object' ? part.state : {};
        const status = state.status === 'completed' ? 'ok' : state.status === 'error' ? 'error' : 'unknown';
        const hasOutput = state.output !== undefined && state.output !== null;
        if (state.input !== undefined) {
          builder.toolCall({
            name: part.tool || part.name,
            args: state.input,
            callId: part.callID || part.callId || null,
            ts,
            status,
            resultText: hasOutput ? (typeof state.output === 'string' ? state.output : JSON.stringify(state.output)) : null,
            isError: status === 'error' ? true : null,
          });
          emitted = true;
        }
      }
    }
    if (!emitted) {
      const text = messageText(msg);
      if (text.trim()) builder.message('assistant', text, ts);
    }
  }
  if (!builder.hasContent()) throw new ParseError(`opencode session ${item.nativeId} has no messages or usage`);
  const result = builder.finish({ nativeId: item.nativeId });
  void bad;
  void ctx;
  return result;
}

function parseSqliteSession(item) {
  let db;
  try {
    db = new DatabaseSync(item.path, { readOnly: true });
  } catch (err) {
    throw new ParseError(`cannot open opencode database: ${err.message}`);
  }
  try {
    const builder = createBuilder({ nativeId: item.nativeId });
    let rows = null;
    for (const sql of [
      'SELECT id, session_id, data FROM session_message WHERE session_id = ?',
      'SELECT id, session_id, data FROM message WHERE session_id = ?',
    ]) {
      try { rows = db.prepare(sql).all(item.nativeId).map((r) => ({ ...r })); break; } catch { /* try next schema */ }
    }
    if (!rows) throw new ParseError('opencode database has no supported message table');
    // Session metadata if present.
    for (const sql of [
      'SELECT * FROM session_v2 WHERE id = ?',
      'SELECT * FROM session WHERE id = ?',
    ]) {
      try {
        const meta = db.prepare(sql).get(item.nativeId);
        if (meta) {
          const m = { ...meta };
          builder.setMeta({ title: m.title, cwd: m.directory || m.cwd, createdAt: toMs(m.created_at ?? m.time_created) });
          break;
        }
      } catch { /* schema variant absent */ }
    }
    const parsed = [];
    for (const row of rows) {
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      parsed.push({ id: row.id, data });
    }
    parsed.sort((a, b) => {
      const ta = toMs(a.data?.time?.created ?? a.data?.created) ?? 0;
      const tb = toMs(b.data?.time?.created ?? b.data?.created) ?? 0;
      return ta - tb || String(a.id).localeCompare(String(b.id));
    });
    for (const { data } of parsed) {
      if (!data || typeof data !== 'object') continue;
      const role = data.role || data.type;
      const ts = toMs(data.time?.created ?? data.created ?? data.timestamp);
      const model = modelOf(data);
      if (model && !builder.meta.model) builder.setMeta({ model });
      if (role === 'user') {
        const text = messageText(data);
        if (text.trim()) builder.message('user', text, ts);
      } else if (role === 'assistant') {
        const tok = decodeTokens(data.tokens);
        if (tok) {
          builder.addUsage({ ts, model: model || null, input: tok.input, cacheRead: tok.cacheRead, cacheWrite: tok.cacheWrite, output: tok.output, reasoning: tok.reasoning });
        }
        const text = messageText(data);
        if (text.trim()) builder.message('assistant', text, ts);
      }
    }
    if (!builder.hasContent()) throw new ParseError(`opencode session ${item.nativeId} has no messages or usage`);
    return builder.finish({ nativeId: item.nativeId });
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export default {
  id: 'opencode',
  label: 'OpenCode',

  async discover(ctx) {
    const root = opencodeRoot(ctx);
    const items = [];
    const dbCandidates = [ctx.env.OPENCODE_DB, path.join(root, 'opencode.db'), path.join(root, 'opencode-next.db')].filter(Boolean);
    for (const dbPath of dbCandidates) {
      if (!exists(dbPath)) continue;
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        let ids = null;
        for (const sql of ['SELECT DISTINCT session_id AS id FROM session_message', 'SELECT DISTINCT session_id AS id FROM message']) {
          try { ids = db.prepare(sql).all().map((r) => r.id).filter(Boolean); break; } catch { /* next schema */ }
        }
        if (ids) {
          for (const id of ids.sort()) items.push({ kind: 'sqlite', path: dbPath, nativeId: id, sessionKey: id });
        }
      } catch { /* ignore unreadable db */ } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
    const messageRoot = path.join(root, 'storage', 'message');
    for (const entry of listDir(messageRoot)) {
      if (!entry.isDirectory()) continue;
      if (items.some((i) => i.nativeId === entry.name)) continue;
      items.push({ kind: 'legacy', path: path.join(messageRoot, entry.name), nativeId: entry.name, sessionKey: entry.name });
    }
    return items;
  },

  async parse(item, ctx) {
    if (item.kind === 'legacy') return parseLegacySession(item, ctx);
    return parseSqliteSession(item);
  },
};
