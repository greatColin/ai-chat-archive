import path from 'node:path';
import { createBuilder, ParseError, collectContent, applyToolCallsField, applyToolResult } from './common.js';
import { parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function qwenRoot(ctx) {
  const raw = ctx.env.QWEN_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.qwen');
}

function usageFromMetadata(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const prompt = Math.max(0, Number(meta.promptTokenCount ?? meta.prompt_tokens ?? meta.input_tokens) || 0);
  const candidates = Math.max(0, Number(meta.candidatesTokenCount ?? meta.candidates_tokens ?? meta.output_tokens) || 0);
  const thoughts = Math.max(0, Number(meta.thoughtsTokenCount ?? meta.thoughts_tokens ?? meta.reasoning) || 0);
  const cacheRead = Math.max(0, Number(meta.cachedContentTokenCount ?? meta.cached_tokens ?? meta.cache_read) || 0);
  const total = meta.totalTokenCount !== undefined ? Number(meta.totalTokenCount) : undefined;
  const input = cacheRead <= prompt ? prompt - cacheRead : prompt;
  let output = candidates;
  let reasoning = thoughts;
  if (thoughts > 0 && total !== undefined && total > 0) {
    if (total === prompt + candidates) {
      reasoning = Math.min(thoughts, candidates);
      output = candidates - reasoning;
    }
  }
  if (input + cacheRead + output + reasoning === 0) return null;
  return { input, cacheRead, cacheWrite: 0, output, reasoning };
}

function contentValueOf(line, payload) {
  if (line.content !== undefined) return line.content;
  if (line.text !== undefined) return line.text;
  if (line.parts !== undefined) return line.parts;
  if (typeof line.message === 'string') return line.message;
  if (payload && payload !== line) {
    if (payload.content !== undefined) return payload.content;
    if (payload.parts !== undefined) return payload.parts;
    if (payload.text !== undefined) return payload.text;
  }
  return '';
}

export default {
  id: 'qwen',
  label: 'Qwen CLI',

  async discover(ctx) {
    const root = qwenRoot(ctx);
    const files = walkFiles(path.join(root, 'projects'), (file, name) => {
      if (!name.endsWith('.jsonl')) return false;
      return file.split(path.sep).join('/').includes('/chats/');
    }, { maxDepth: 4 });
    return files.sort().map((file) => {
      const stem = path.basename(file, '.jsonl');
      const project = path.basename(path.dirname(path.dirname(file)));
      const nativeId = `${project}-${stem}`;
      return { path: file, nativeId, sessionKey: nativeId };
    });
  },

  async parse(item) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) throw new ParseError(`qwen session ${item.nativeId} has no parseable records`);
    if (records.length === 0) throw new ParseError(`qwen session ${item.nativeId} is empty`);
    const builder = createBuilder({ nativeId: item.nativeId });
    let fileSessionId = null;
    let fallbackModel = null;

    for (const line of records) {
      if (!line || typeof line !== 'object') continue;
      fileSessionId = line.sessionId || line.session_id || fileSessionId;
      fallbackModel = line.model || fallbackModel;
      if (line.type === 'session_start' || line.type === 'init') {
        builder.setMeta({
          cwd: line.cwd || undefined,
          model: line.model || undefined,
          createdAt: toMs(line.timestamp) ?? undefined,
        });
        continue;
      }
      const payload = line.message && typeof line.message === 'object' && !Array.isArray(line.message) ? line.message : line;
      const type = String(line.type || line.role || payload.type || payload.role || '').toLowerCase();
      const role = String(line.role || payload.role || type || '').toLowerCase();
      const ts = toMs(line.timestamp ?? line.time ?? line.ts ?? payload.timestamp ?? payload.time);
      const model = line.model || fallbackModel || payload.model || null;
      if (model && !builder.meta.model) builder.setMeta({ model });

      const content = contentValueOf(line, payload);

      if (type === 'tool' || type === 'tool_result' || type === 'tool-result' || type === 'tool_response'
          || type === 'toolresponse' || type === 'toolresult' || type === 'function'
          || type === 'function_response' || type === 'functionresponse' || role === 'tool' || role === 'function') {
        applyToolResult(builder, {
          callId: line.tool_call_id ?? line.toolCallId ?? line.call_id ?? line.callId ?? line.tool_use_id ?? payload.tool_call_id ?? payload.tool_callId,
          name: line.name ?? line.tool_name ?? line.toolName ?? payload.name ?? payload.tool_name ?? null,
          content: content || line.output || line.result || payload.output || payload.result || '',
          is_error: line.is_error === true || line.isError === true || payload.is_error === true || payload.isError === true || line.status === 'error',
          status: line.status ?? payload.status,
          ts,
        }, { ts });
        continue;
      }

      // Extract top-level OpenAI/Gemini-style tool call fields on both the record and its message.
      applyToolCallsField(builder, line, ts);
      if (payload !== line) applyToolCallsField(builder, payload, ts);

      if (type === 'user' || type === 'human' || role === 'user' || role === 'human') {
        const text = collectContent(content, builder, { ts });
        if (text.trim()) builder.message('user', text, ts);
      } else if (type === 'assistant' || type === 'model' || type === 'gemini' || role === 'assistant' || role === 'model') {
        const text = collectContent(content, builder, { ts });
        if (text.trim()) builder.message('assistant', text, ts);
        const usage = usageFromMetadata(line.usageMetadata ?? line.usage ?? payload.usageMetadata ?? payload.usage);
        if (usage) builder.addUsage({ ts, model, ...usage });
      } else if (type === 'tool_call' || type === 'tool-use' || type === 'tool_use' || type === 'toolcall'
          || type === 'function_call' || type === 'function-call' || type === 'functioncall' || role === 'tool_call') {
        // Tool-call-only record; applyToolCallsField already handled common object shapes.
        if (!Array.isArray(line.tool_calls) && !Array.isArray(line.toolCalls) && !Array.isArray(payload.tool_calls) && !Array.isArray(payload.toolCalls)) {
          collectContent([line], builder, { ts });
        }
      }
    }
    if (!builder.hasContent()) throw new ParseError(`qwen session ${item.nativeId} has no messages or usage`);
    const result = builder.finish({ nativeId: fileSessionId || item.nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
