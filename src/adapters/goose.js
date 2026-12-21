import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBuilder, ParseError, collectContent, applyToolCallsField, applyToolResult, isToolResultBlock } from './common.js';
import { toMs, exists, mtimeMs } from '../util.js';

function gooseDbPaths(ctx) {
  const paths = [];
  if (ctx.env.GOOSE_PATH_ROOT) paths.push(path.join(ctx.env.GOOSE_PATH_ROOT, 'data', 'sessions', 'sessions.db'));
  paths.push(path.join(ctx.home, '.local', 'share', 'goose', 'sessions', 'sessions.db'));
  const appData = ctx.env.APPDATA || path.join(ctx.home, 'AppData', 'Roaming');
  paths.push(path.join(appData, 'Block', 'goose', 'sessions', 'sessions.db'));
  paths.push(path.join(ctx.home, 'Library', 'Application Support', 'Block', 'goose', 'sessions', 'sessions.db'));
  return [...new Set(paths)];
}

function openReadOnly(file) {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

function tryAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } catch {
    return null;
  }
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function parseModelConfig(json) {
  if (!json) return null;
  try {
    const obj = typeof json === 'string' ? JSON.parse(json) : json;
    return obj?.model_name || obj?.model || null;
  } catch {
    return null;
  }
}

function contentItems(contentJson) {
  if (contentJson === null || contentJson === undefined) return [];
  if (typeof contentJson === 'string') {
    try {
      const parsed = JSON.parse(contentJson);
      if (typeof parsed === 'string') return [{ type: 'text', text: parsed }];
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object') return [parsed];
      return [];
    } catch {
      return [{ type: 'text', text: contentJson }];
    }
  }
  if (Array.isArray(contentJson)) return contentJson;
  if (typeof contentJson === 'object') return [contentJson];
  return [{ type: 'text', text: String(contentJson) }];
}

function hasExplicitToolResult(items) {
  return items.some(isToolResultBlock);
}

export default {
  id: 'goose',
  label: 'Goose',

  async discover(ctx) {
    const items = [];
    for (const dbPath of gooseDbPaths(ctx)) {
      if (!exists(dbPath)) continue;
      const db = openReadOnly(dbPath);
      if (!db) continue;
      try {
        const rows = tryAll(db, 'SELECT id FROM sessions ORDER BY created_at') || [];
        for (const row of rows) {
          if (!row.id) continue;
          items.push({ kind: 'sqlite', path: dbPath, nativeId: String(row.id), sessionKey: String(row.id) });
        }
        break; // first usable database wins
      } finally {
        try { db.close(); } catch { /* ignore */ }
      }
    }
    return items;
  },

  async parse(item) {
    const db = openReadOnly(item.path);
    if (!db) throw new ParseError(`cannot open goose database ${path.basename(item.path)}`);
    try {
      if (!tableExists(db, 'sessions')) throw new ParseError('goose database has no sessions table');
      const row = tryAll(db, 'SELECT * FROM sessions WHERE id = ?', [item.nativeId])?.[0];
      if (!row) throw new ParseError(`goose session ${item.nativeId} not found`);
      const model = parseModelConfig(row.model_config_json) || row.model || null;
      const created = toMs(row.created_at) ?? toMs(row.created_timestamp) ?? mtimeMs(item.path);
      const builder = createBuilder({
        nativeId: String(row.id ?? item.nativeId),
        title: row.name || row.title || row.description || null,
        cwd: row.working_dir || row.cwd || null,
        model,
        createdAt: created,
        updatedAt: toMs(row.updated_at) ?? undefined,
      });

      if (tableExists(db, 'messages')) {
        const messages = tryAll(db, 'SELECT * FROM messages WHERE session_id = ? ORDER BY created_timestamp, id', [item.nativeId]) || [];
        for (const msg of messages) {
          const role = String(msg.role || '').toLowerCase();
          if (role === 'system' || role === 'developer') continue;
          const ts = toMs(msg.created_timestamp ?? msg.created_at ?? msg.timestamp) ?? created;
          const items = contentItems(msg.content_json ?? msg.content ?? msg.text);
          const text = collectContent(items, builder, { ts });
          applyToolCallsField(builder, msg, ts);
          if (role === 'tool' || role === 'function') {
            if (!hasExplicitToolResult(items)) {
              applyToolResult(builder, {
                callId: msg.tool_call_id ?? msg.toolCallId ?? msg.tool_use_id ?? msg.call_id ?? null,
                name: msg.name ?? msg.tool_name ?? msg.toolName ?? null,
                content: text,
                is_error: msg.is_error === true || msg.isError === true,
                ts,
              }, { ts });
            }
          } else if (role === 'assistant') {
            if (text.trim()) builder.message('assistant', text, ts);
          } else if (role === 'user') {
            if (text.trim()) builder.message('user', text, ts);
          } else if (text.trim()) {
            builder.message(role, text, ts);
          }
        }
      }

      let ledgerRows = [];
      if (tableExists(db, 'usage_ledger')) {
        ledgerRows = (tryAll(db, 'SELECT * FROM usage_ledger WHERE session_id = ? ORDER BY created_timestamp, id', [item.nativeId]) || [])
          .filter((l) => (Number(l.input_tokens) || 0) + (Number(l.output_tokens) || 0) + (Number(l.total_tokens) || 0) > 0);
      }
      if (ledgerRows.length > 0) {
        for (const l of ledgerRows) {
          const input = Math.max(0, Number(l.input_tokens) || 0);
          const output = Math.max(0, Number(l.output_tokens) || 0);
          const total = Math.max(0, Number(l.total_tokens) || 0);
          builder.addUsage({
            ts: toMs(l.created_timestamp) ?? created,
            model: l.model || model || null,
            input,
            cacheRead: 0,
            cacheWrite: 0,
            output,
            reasoning: total > input + output ? total - input - output : 0,
          });
        }
      } else {
        const input = Math.max(0, Number(row.accumulated_input_tokens ?? row.input_tokens) || 0);
        const output = Math.max(0, Number(row.accumulated_output_tokens ?? row.output_tokens) || 0);
        const total = Math.max(0, Number(row.accumulated_total_tokens ?? row.total_tokens) || 0);
        if (input + output + total > 0) {
          builder.addUsage({
            ts: created,
            model,
            input,
            cacheRead: 0,
            cacheWrite: 0,
            output,
            reasoning: total > input + output ? total - input - output : 0,
          });
        }
      }

      if (!builder.hasContent()) throw new ParseError(`goose session ${item.nativeId} has no messages or usage`);
      return builder.finish({ nativeId: String(row.id ?? item.nativeId) });
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  },
};
