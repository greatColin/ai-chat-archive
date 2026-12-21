import path from 'node:path';
import { createBuilder, ParseError, collectContent, applyToolCall, applyToolCallsField, applyToolResult, isToolResultBlock } from './common.js';
import { parseJsonlFile, readJson, toMs, walkFiles, exists, mtimeMs } from '../util.js';

function readDefaultModel(ctx) {
  const file = path.join(ctx.home, '.kimi', 'config.json');
  if (!exists(file)) return null;
  try {
    const cfg = readJson(file);
    return cfg?.model || cfg?.default_model || null;
  } catch {
    return null;
  }
}

function kimiSessionId(file, isCode) {
  const parts = file.split(path.sep);
  if (isCode) {
    const idx = parts.lastIndexOf('agents');
    if (idx >= 2) return parts[idx - 2];
    return path.basename(path.dirname(file));
  }
  return path.basename(path.dirname(file));
}

function tokensFromStatus(payload) {
  const u = payload.token_usage && typeof payload.token_usage === 'object' ? payload.token_usage : payload.usage;
  if (!u || typeof u !== 'object') return null;
  const input = Math.max(0, Number(u.input_other ?? u.inputOther ?? u.input) || 0);
  const output = Math.max(0, Number(u.output) || 0);
  const cacheRead = Math.max(0, Number(u.input_cache_read ?? u.inputCacheRead) || 0);
  const cacheWrite = Math.max(0, Number(u.input_cache_creation ?? u.inputCacheCreation) || 0);
  const reasoning = Math.max(0, Number(u.reasoning) || 0);
  if (input + output + cacheRead + cacheWrite + reasoning === 0) return null;
  return { input, output, cacheRead, cacheWrite, reasoning };
}

export default {
  id: 'kimi',
  label: 'Kimi CLI',

  async discover(ctx) {
    const items = [];
    const kimiDir = path.join(ctx.home, '.kimi', 'sessions');
    for (const file of walkFiles(kimiDir, (f, name) => name === 'wire.jsonl', { maxDepth: 4 })) {
      const nativeId = kimiSessionId(file, false);
      items.push({ path: file, nativeId, sessionKey: nativeId, code: false });
    }
    const codeDir = path.join(ctx.home, '.kimi-code', 'sessions');
    for (const file of walkFiles(codeDir, (f, name) => name === 'wire.jsonl', { maxDepth: 6 })) {
      const session = kimiSessionId(file, true);
      const agent = path.basename(path.dirname(file));
      const nativeId = agent && agent !== 'main' ? `${session}-${agent}` : session;
      items.push({ path: file, nativeId, sessionKey: nativeId, code: true });
    }
    return items.sort((a, b) => a.path.localeCompare(b.path));
  },

  async parse(item, ctx) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) throw new ParseError(`kimi session ${item.nativeId} has no parseable records`);
    if (records.length === 0) throw new ParseError(`kimi session ${item.nativeId} is empty`);
    const defaultModel = readDefaultModel(ctx || { home: '' });
    const builder = createBuilder({ nativeId: item.nativeId, model: defaultModel || undefined });
    let fileSessionId = null;
    const statusByMessageId = new Map();
    const statusOrder = [];
    const TOOL_CALL_TYPES = new Set(['tool_call', 'tool-call', 'tool_use', 'tool-use', 'tooluse', 'toolcall', 'tool.call', 'tool.use', 'function_call', 'function-call', 'functioncall']);
    const TOOL_RESULT_TYPES = new Set(['tool_result', 'tool-result', 'tool_response', 'tool-response', 'toolresponse', 'toolresult', 'tool.result', 'tool.response', 'function_response', 'function-response', 'functionresponse']);

    for (const line of records) {
      if (!line || typeof line !== 'object') continue;
      if (line.type === 'metadata') {
        fileSessionId = line.session_id || line.sessionId || fileSessionId;
        continue;
      }
      // Native kimi-code wire format
      if (line.type === 'usage.record' && line.usage) {
        if (line.usageScope === 'session') continue;
        const u = line.usage;
        const input = Math.max(0, Number(u.inputOther) || 0);
        const output = Math.max(0, Number(u.output) || 0);
        const cacheRead = Math.max(0, Number(u.inputCacheRead) || 0);
        const cacheWrite = Math.max(0, Number(u.inputCacheCreation) || 0);
        if (input + output + cacheRead + cacheWrite === 0) continue;
        builder.addUsage({
          ts: toMs(line.time) ?? mtimeMs(item.path),
          model: line.model || defaultModel || null,
          input, cacheRead, cacheWrite, output, reasoning: 0,
        });
        continue;
      }

      const typeLower = String(line.type || '').toLowerCase();
      const role = String(line.role || (typeLower === 'user.message' ? 'user' : (typeLower === 'assistant.message' ? 'assistant' : '')) || '').toLowerCase();
      const lineTs = toMs(line.time ?? line.timestamp ?? line.ts);

      if (TOOL_CALL_TYPES.has(typeLower)) {
        applyToolCall(builder, line, { ts: lineTs ?? mtimeMs(item.path) });
        continue;
      }
      if (TOOL_RESULT_TYPES.has(typeLower)) {
        applyToolResult(builder, line, { ts: lineTs ?? mtimeMs(item.path) });
        continue;
      }

      const isMessageRecord = typeLower === 'message' || typeLower === 'user.message' || typeLower === 'assistant.message'
        || (line.role && (line.content !== undefined || line.message !== undefined || line.text !== undefined));
      if (isMessageRecord) {
        const ts = lineTs ?? mtimeMs(item.path);
        applyToolCallsField(builder, line, ts);
        if (line.message && typeof line.message === 'object' && !Array.isArray(line.message)) {
          applyToolCallsField(builder, line.message, ts);
        }
        let rawContent = line.content ?? line.text ?? line.parts;
        if (rawContent === undefined) {
          if (typeof line.message === 'string') rawContent = line.message;
          else if (line.message && typeof line.message === 'object') rawContent = line.message.content ?? line.message.text ?? line.message;
        }
        const contentItems = Array.isArray(rawContent) ? rawContent : (rawContent === undefined ? [] : [rawContent]);
        const hasExplicitResult = contentItems.some(isToolResultBlock);
        if (role === 'tool' || role === 'function') {
          const resultText = collectContent(rawContent, builder, { ts });
          if (!hasExplicitResult) {
            applyToolResult(builder, {
              callId: line.tool_call_id ?? line.toolCallId ?? line.call_id ?? line.callId ?? line.tool_use_id ?? line.toolUseId ?? null,
              name: line.name ?? line.tool_name ?? line.toolName ?? null,
              content: resultText,
              is_error: line.is_error === true || line.isError === true,
              status: line.status,
              ts,
            }, { ts });
          }
        } else if (role !== 'system' && role !== 'developer') {
          const text = collectContent(rawContent, builder, { ts });
          if (text.trim()) builder.message(role || 'assistant', text, ts);
        }
        continue;
      }

      // Legacy kimi-cli StatusUpdate format
      const message = line.message && typeof line.message === 'object' ? line.message : null;
      if (message && message.type === 'StatusUpdate') {
        const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
        const tokens = tokensFromStatus(payload);
        if (tokens) {
          const ts = toMs(line.timestamp) ?? mtimeMs(item.path);
          const key = payload.message_id || `line:${statusOrder.length}`;
          if (statusByMessageId.has(key)) {
            const entry = statusByMessageId.get(key);
            const prevTotal = entry.total;
            const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
            if (total >= prevTotal) {
              entry.tokens = tokens;
              entry.ts = ts;
              entry.total = total;
            }
          } else {
            const entry = { key, tokens, ts, total: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite };
            statusByMessageId.set(key, entry);
            statusOrder.push(entry);
          }
        }
      }
    }

    for (const entry of statusOrder) {
      builder.addUsage({
        ts: entry.ts,
        model: builder.meta.model || defaultModel || null,
        ...entry.tokens,
      });
    }
    if (!builder.hasContent()) throw new ParseError(`kimi session ${item.nativeId} has no messages or usage`);
    return builder.finish({ nativeId: fileSessionId || item.nativeId });
  },
};
