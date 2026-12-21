import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBuilder, ParseError } from './common.js';
import { contentBlocks, contentText, parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function hermesRoot(ctx) {
  const raw = ctx.env.HERMES_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.hermes');
}

function openStateDb(root) {
  const dbPath = path.join(root, 'state.db');
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  } catch {
    return false;
  }
}

function tryQuery(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row }));
  } catch {
    return null;
  }
}

function readUsage(db, sessionId) {
  if (!db) return [];
  const rows = [];
  if (tableExists(db, 'session_model_usage')) {
    const list = tryQuery(db, `
      SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             reasoning_tokens, first_seen, last_seen
      FROM session_model_usage WHERE session_id = ?
    `, [sessionId]) || [];
    for (const r of list) {
      const ts = toMs(r.last_seen) ?? toMs(r.first_seen);
      rows.push({
        ts,
        model: r.model || null,
        input: r.input_tokens,
        output: r.output_tokens,
        cacheRead: r.cache_read_tokens,
        cacheWrite: r.cache_write_tokens,
        reasoning: r.reasoning_tokens,
      });
    }
  }
  if (rows.length === 0 && tableExists(db, 'sessions')) {
    const info = tryQuery(db, 'SELECT * FROM sessions WHERE id = ?', [sessionId]);
    const s = info && info[0];
    if (s) {
      const hasTokens = Number(s.input_tokens || 0) + Number(s.output_tokens || 0) +
        Number(s.cache_read_tokens || 0) + Number(s.cache_write_tokens || 0) +
        Number(s.reasoning_tokens || 0) > 0;
      if (hasTokens) {
        rows.push({
          ts: toMs(s.updated_at) ?? toMs(s.ended_at) ?? toMs(s.started_at),
          model: s.model || null,
          input: s.input_tokens,
          output: s.output_tokens,
          cacheRead: s.cache_read_tokens,
          cacheWrite: s.cache_write_tokens,
          reasoning: s.reasoning_tokens,
        });
      }
    }
  }
  return rows;
}

export default {
  id: 'hermes',
  label: 'Hermes Agent',

  async discover(ctx) {
    const root = hermesRoot(ctx);
    const sessionsDir = path.join(root, 'sessions');
    return walkFiles(sessionsDir, (file, name) => name.endsWith('.jsonl'))
      .sort()
      .map((file) => ({
        path: file,
        nativeId: path.basename(file, '.jsonl'),
        sessionKey: path.basename(file, '.jsonl'),
      }));
  },

  async parse(item, ctx = {}) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`hermes session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`hermes session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    let fileSessionId = null;

    for (const raw of records) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.role === 'session_meta' || raw.type === 'session_meta') {
        const meta = raw.data && typeof raw.data === 'object' ? raw.data : raw;
        fileSessionId = meta.session_id || meta.sessionId || meta.id || fileSessionId;
        builder.setMeta({
          nativeId: fileSessionId || undefined,
          cwd: meta.cwd || meta.workspace || meta.working_dir || undefined,
          model: meta.model || meta.model_name || undefined,
          title: meta.title || undefined,
          createdAt: toMs(meta.timestamp ?? meta.created_at ?? meta.started_at ?? raw.timestamp) ?? undefined,
          updatedAt: toMs(meta.updated_at ?? meta.last_activity) ?? undefined,
        });
        continue;
      }
      const envelope = raw.message && typeof raw.message === 'object' && raw.role === undefined ? raw.message : raw;
      const role = envelope.role;
      if (!role) continue;
      const ts = toMs(raw.timestamp ?? raw.time ?? raw.ts ?? envelope.timestamp ?? envelope.time ?? envelope.ts);
      if (role === 'system' || role === 'developer') continue;

      if (role === 'user') {
        const text = contentText(envelope.content);
        if (text.trim()) builder.message('user', text, ts);
        continue;
      }
      if (role === 'assistant') {
        const content = envelope.content;
        let text = contentText(content);
        if (Array.isArray(content)) {
          const blocks = contentBlocks(content);
          const toolUse = blocks.filter((b) => b.type === 'tool_use' || b.type === 'toolCall' || b.type === 'tool-call');
          for (const block of toolUse) {
            builder.toolCall({
              name: block.name,
              args: block.input ?? block.arguments ?? block.args,
              callId: block.id ?? block.callId ?? null,
              ts,
            });
          }
        }
        if (text.trim()) builder.message('assistant', text, ts);
        const toolCalls = Array.isArray(envelope.tool_calls) ? envelope.tool_calls : [];
        for (const call of toolCalls) {
          if (!call || typeof call !== 'object') continue;
          builder.toolCall({
            name: call.function?.name ?? call.name,
            args: call.function?.arguments ?? call.arguments ?? call.input,
            callId: call.id ?? call.call_id ?? null,
            ts,
          });
        }
        continue;
      }
      if (role === 'tool' || role === 'function') {
        const name = envelope.name || envelope.tool_name || null;
        const callId = envelope.tool_call_id ?? envelope.call_id ?? envelope.toolCallId ?? null;
        const resultText = typeof envelope.content === 'string' ? envelope.content : contentText(envelope.content);
        const isError = envelope.is_error === true || envelope.isError === true || envelope.status === 'error';
        builder.toolResult({
          callId,
          name,
          resultText,
          isError: isError ? true : (envelope.status === 'ok' || envelope.status === 'success' ? false : null),
          ts,
        });
      }
    }

    // Session-level aggregated usage lives in state.db (session_model_usage).
    const root = hermesRoot(ctx);
    const db = openStateDb(root);
    try {
      const usageSessionId = fileSessionId || item.nativeId || builder.meta.nativeId;
      const usageRows = readUsage(db, usageSessionId);
      for (const u of usageRows) {
        builder.addUsage({
          ts: u.ts ?? builder.meta.updatedAt ?? toMs(mtimeMs(item.path)),
          model: u.model || builder.meta.model || null,
          input: u.input,
          cacheRead: u.cacheRead,
          cacheWrite: u.cacheWrite,
          output: u.output,
          reasoning: u.reasoning,
        });
      }
      if (usageRows.length > 0 && !builder.meta.model) {
        builder.setMeta({ model: usageRows.find((u) => u.model)?.model || undefined });
      }
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }

    if (!builder.hasContent()) {
      throw new ParseError(`hermes session ${path.basename(item.path)} has no messages or usage`);
    }
    return builder.finish({ nativeId: fileSessionId || item.nativeId });
  },
};
