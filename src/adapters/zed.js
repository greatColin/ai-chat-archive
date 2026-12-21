import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBuilder, ParseError, collectContent, applyToolCallsField, applyToolResult } from './common.js';
import { decompressZstd, toMs, exists } from '../util.js';

function zedDbPaths(ctx) {
  const home = ctx.home;
  const xdg = ctx.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const localAppData = ctx.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    path.join(xdg, 'zed', 'threads', 'threads.db'),
    path.join(localAppData, 'Zed', 'threads', 'threads.db'),
    path.join(home, 'Library', 'Application Support', 'Zed', 'threads', 'threads.db'),
  ];
}

function findDb(ctx) {
  for (const p of zedDbPaths(ctx)) {
    if (exists(p)) return p;
  }
  return null;
}

function decodeThreadData(dataType, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!dataType || dataType === 'json') return buf.toString('utf8');
  if (dataType === 'zstd') return decompressZstd(buf).toString('utf8');
  throw new ParseError(`unsupported zed thread data_type: ${dataType}`);
}

export default {
  id: 'zed',
  label: 'Zed',

  async discover(ctx) {
    const dbPath = findDb(ctx);
    if (!dbPath) return [];
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare('SELECT id FROM threads ORDER BY updated_at').all();
      return rows.filter((r) => r.id).map((r) => ({
        kind: 'sqlite', path: dbPath, nativeId: String(r.id), sessionKey: String(r.id),
      }));
    } catch {
      return [];
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  },

  async parse(item) {
    let db;
    try {
      db = new DatabaseSync(item.path, { readOnly: true });
    } catch (err) {
      throw new ParseError(`cannot open zed threads database: ${err.message}`);
    }
    try {
      const row = db.prepare('SELECT * FROM threads WHERE id = ?').get(item.nativeId);
      if (!row) throw new ParseError(`zed thread ${item.nativeId} not found`);
      let text;
      try {
        text = decodeThreadData(row.data_type, row.data);
      } catch (err) {
        throw new ParseError(err.message);
      }
      let thread;
      try {
        thread = JSON.parse(text);
      } catch (err) {
        throw new ParseError(`zed thread ${item.nativeId} is not valid JSON: ${err.message}`);
      }
      if (!thread || typeof thread !== 'object') throw new ParseError(`zed thread ${item.nativeId} is invalid`);
      if (thread.imported === true) throw new ParseError(`zed thread ${item.nativeId} is imported (skipped)`);

      const modelInfo = thread.model && typeof thread.model === 'object' ? thread.model : {};
      const model = modelInfo.model || thread.model_id || null;
      const ts = toMs(thread.updated_at) ?? toMs(row.updated_at) ?? toMs(row.created_at) ?? null;
      const builder = createBuilder({
        nativeId: item.nativeId,
        title: thread.title || row.summary || null,
        cwd: row.folder_paths || thread.cwd || null,
        model,
        createdAt: ts,
        updatedAt: ts,
      });

      const messages = Array.isArray(thread.messages) ? thread.messages : [];
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const role = String(msg.role ?? msg.type ?? '').toLowerCase();
        const content = msg.content ?? msg.text ?? msg.chunks ?? msg.segments ?? msg.parts ?? '';
        const contentList = Array.isArray(content) ? content : [content];
        const hasExplicitResult = contentList.some((it) => it && typeof it === 'object' && (
          it.ToolResult !== undefined || it.tool_result !== undefined || it.toolResult !== undefined
          || it.toolResponse !== undefined || it.tool_response !== undefined
          || it.type === 'tool_result' || it.type === 'toolResult'
          || it.type === 'toolResponse' || it.type === 'tool_response'
          || it.type === 'function_response' || it.type === 'functionResponse'
        ));
        const msgTs = toMs(msg.timestamp ?? msg.created_at ?? msg.createdAt) ?? ts;
        const msgText = collectContent(content, builder, { ts: msgTs });
        applyToolCallsField(builder, msg, msgTs);
        if (role === 'user' || role === 'human') {
          if (msgText.trim()) builder.message('user', msgText, msgTs);
        } else if (role === 'assistant' || role === 'model') {
          if (msgText.trim()) builder.message('assistant', msgText, msgTs);
        } else if (role === 'tool' || role === 'function') {
          if (!hasExplicitResult) {
            applyToolResult(builder, {
              callId: msg.tool_call_id ?? msg.toolCallId ?? msg.tool_use_id ?? msg.toolUseId ?? null,
              name: msg.name ?? msg.tool_name ?? msg.toolName ?? null,
              content: msgText,
              is_error: msg.is_error === true || msg.isError === true,
              ts: msgTs,
            }, { ts: msgTs });
          }
        } else if (role === 'system' || role === 'developer') {
          // system prompts are not archived
        } else if (msgText.trim()) {
          builder.message(role || 'assistant', msgText, msgTs);
        }
      }

      const requestUsage = thread.request_token_usage && typeof thread.request_token_usage === 'object'
        ? thread.request_token_usage : null;
      let added = 0;
      if (requestUsage) {
        for (const entry of Object.values(requestUsage)) {
          if (!entry || typeof entry !== 'object') continue;
          const input = Math.max(0, Number(entry.input_tokens) || 0);
          const output = Math.max(0, Number(entry.output_tokens) || 0);
          const cacheRead = Math.max(0, Number(entry.cache_read_input_tokens) || 0);
          const cacheWrite = Math.max(0, Number(entry.cache_creation_input_tokens) || 0);
          if (input + output + cacheRead + cacheWrite === 0) continue;
          builder.addUsage({ ts, model, input, cacheRead, cacheWrite, output, reasoning: 0 });
          added += 1;
        }
      }
      if (added === 0 && thread.cumulative_token_usage && typeof thread.cumulative_token_usage === 'object') {
        const c = thread.cumulative_token_usage;
        const input = Math.max(0, Number(c.input_tokens) || 0);
        const output = Math.max(0, Number(c.output_tokens) || 0);
        const cacheRead = Math.max(0, Number(c.cache_read_input_tokens) || 0);
        const cacheWrite = Math.max(0, Number(c.cache_creation_input_tokens) || 0);
        if (input + output + cacheRead + cacheWrite > 0) {
          builder.addUsage({ ts, model, input, cacheRead, cacheWrite, output, reasoning: 0 });
        }
      }
      if (!builder.hasContent()) throw new ParseError(`zed thread ${item.nativeId} has no messages or usage`);
      return builder.finish({ nativeId: item.nativeId });
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  },
};
