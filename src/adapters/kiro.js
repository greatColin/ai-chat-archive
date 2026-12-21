import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlText, readJson, toMs, walkFiles, listDir, exists, mtimeMs, readMaybeZstd } from '../util.js';

function kiroRoot(ctx) {
  const raw = ctx.env.KIRO_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.kiro');
}

function textFromKiroContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') { parts.push(part); continue; }
      if (!part || typeof part !== 'object') continue;
      const kind = part.kind || part.type;
      if (typeof part.data === 'string' && (kind === undefined || /text|message|output/i.test(String(kind)))) parts.push(part.data);
      else if (typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object' && typeof content.data === 'string') return content.data;
  return contentText(content);
}

export default {
  id: 'kiro',
  label: 'Kiro',

  async discover(ctx) {
    const root = kiroRoot(ctx);
    const sessionsDir = path.join(root, 'sessions');
    const items = [];
    // Kiro IDE: sessions/<workspace>/sess_<uuid>/session.json + messages.jsonl
    for (const file of walkFiles(sessionsDir, (f, name) => name === 'session.json', { maxDepth: 4 })) {
      if (file.split(path.sep).includes('cli')) continue;
      const dir = path.dirname(file);
      const nativeId = path.basename(dir);
      items.push({ path: file, nativeId, sessionKey: nativeId, kind: 'ide' });
    }
    // Kiro CLI: sessions/cli/<id>.json + <id>.jsonl
    const cliDir = path.join(sessionsDir, 'cli');
    for (const entry of listDir(cliDir)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const nativeId = entry.name.replace(/\.json$/, '');
      items.push({ path: path.join(cliDir, entry.name), nativeId, sessionKey: nativeId, kind: 'cli' });
    }
    return items.sort((a, b) => a.path.localeCompare(b.path));
  },

  async parse(item) {
    let header;
    try {
      header = readJson(item.path);
    } catch (err) {
      throw new ParseError(err.message);
    }
    if (!header || typeof header !== 'object') throw new ParseError(`kiro session ${item.nativeId} has an invalid header`);
    const nativeId = header.session_id || header.sessionId || header.id || item.nativeId;
    const model = header.session_state?.rts_model_state?.model_info?.model_id
      || header.modelId || header.model || null;
    const cwd = header.cwd || (Array.isArray(header.workspacePaths) ? header.workspacePaths[0] : null) || null;
    const builder = createBuilder({
      nativeId,
      model,
      cwd,
      createdAt: toMs(header.createdAt ?? header.created_at) ?? undefined,
    });

    const messagesPath = item.kind === 'cli'
      ? item.path.replace(/\.json$/, '.jsonl')
      : path.join(path.dirname(item.path), 'messages.jsonl');
    let sawRecords = false;
    if (exists(messagesPath)) {
      const text = readMaybeZstd(messagesPath);
      const { records, totalLines } = parseJsonlText(text);
      if (totalLines > 0 && records.length === 0) throw new ParseError(`kiro messages ${path.basename(messagesPath)} has no parseable records`);
      for (const entry of records) {
        if (!entry || typeof entry !== 'object') continue;
        sawRecords = true;
        const ts = toMs(entry.data?.meta?.timestamp ?? entry.timestamp ?? entry.ts);
        const kind = entry.kind || entry.type;
        const data = entry.data && typeof entry.data === 'object' ? entry.data : entry;
        if (kind === 'Prompt' || kind === 'user' || data.role === 'user') {
          const t = textFromKiroContent(data.content ?? data.message ?? data.text);
          if (t.trim()) builder.message('user', t, ts);
          continue;
        }
        if (kind === 'AssistantMessage' || kind === 'assistant' || data.role === 'assistant') {
          const t = textFromKiroContent(data.content ?? data.message ?? data.text);
          if (t.trim()) builder.message('assistant', t, ts);
          continue;
        }
        if (kind === 'ToolResults' || kind === 'tool_result') {
          const t = textFromKiroContent(data.content ?? data.result ?? data.text);
          builder.toolResult({ callId: data.tool_use_id ?? data.callId ?? null, name: data.name || null, resultText: t, isError: data.is_error === true ? true : false, ts });
          continue;
        }
        if (kind === 'ToolUse' || kind === 'tool_call') {
          builder.toolCall({ name: data.name || data.tool, args: data.args ?? data.input ?? data.arguments, callId: data.id ?? data.callId ?? null, ts });
        }
      }
    }

    const turns = header.session_state?.conversation_metadata?.user_turn_metadatas
      || header.user_turn_metadatas || [];
    if (Array.isArray(turns)) {
      for (const turn of turns) {
        if (!turn || typeof turn !== 'object') continue;
        const cacheRead = Math.max(0, Number(turn.cache_read_input_token_count ?? turn.cacheReadInputTokens) || 0);
        const cacheWrite = Math.max(0, Number(turn.cache_write_input_token_count ?? turn.cacheWriteInputTokens) || 0);
        const rawInput = Math.max(0, Number(turn.input_token_count ?? turn.inputTokens) || 0);
        const input = Math.max(0, rawInput - cacheRead - cacheWrite);
        const output = Math.max(0, Number(turn.output_token_count ?? turn.outputTokens) || 0);
        if (input + cacheRead + cacheWrite + output > 0) {
          builder.addUsage({
            ts: toMs(turn.end_timestamp ?? turn.timestamp) ?? toMs(header.lastModifiedAt) ?? toMs(mtimeMs(item.path)),
            model: model || null,
            input,
            cacheRead,
            cacheWrite,
            output,
            reasoning: 0,
          });
        }
      }
    }

    if (!builder.hasContent()) {
      if (!sawRecords) throw new ParseError(`kiro session ${path.basename(item.path)} has no messages or usage`);
      throw new ParseError(`kiro session ${path.basename(item.path)} has no messages or usage`);
    }
    const result = builder.finish({ nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
