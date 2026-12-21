import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, readJson, toMs, walkFiles, mtimeMs, exists } from '../util.js';

function geminiRoot(ctx) {
  const raw = ctx.env.GEMINI_CLI_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.gemini');
}

function firstNum(tokens, keys) {
  for (const key of keys) {
    if (tokens[key] !== undefined && tokens[key] !== null && Number.isFinite(Number(tokens[key]))) return Number(tokens[key]);
  }
  return 0;
}

function tokensToUsage(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const rawInput = firstNum(tokens, ['input', 'input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokenCount']);
  const cached = firstNum(tokens, ['cached', 'cached_tokens', 'cachedContentTokenCount', 'cacheRead']);
  const output = firstNum(tokens, ['output', 'output_tokens', 'outputTokens', 'completion_tokens', 'candidatesTokenCount']);
  const thoughts = firstNum(tokens, ['thoughts', 'reasoning', 'thoughts_tokens', 'thoughtsTokenCount']);
  const input = Math.max(0, rawInput - cached);
  if (input + cached + output + thoughts === 0) return null;
  return { input, cacheRead: cached, cacheWrite: 0, output, reasoning: thoughts };
}

function addToolCallsFromMessage(builder, msg, ts) {
  const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    builder.toolCall({
      name: call.name || call.function?.name,
      args: call.args ?? call.arguments ?? call.input ?? call.function?.arguments,
      callId: call.id ?? call.callId ?? null,
      ts,
      status: call.result !== undefined ? (call.isError ? 'error' : 'ok') : 'unknown',
      resultText: call.result !== undefined ? (typeof call.result === 'string' ? call.result : JSON.stringify(call.result)) : null,
      isError: call.isError === true ? true : null,
    });
  }
}

function parseJsonSession(data, builder, fallbackTs) {
  const messages = Array.isArray(data.messages) ? data.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const ts = toMs(msg.timestamp) ?? fallbackTs;
    const type = msg.type || msg.role;
    const model = msg.model || data.model || null;
    if (model && !builder.meta.model) builder.setMeta({ model });
    if (type === 'user' || type === 'human') {
      const text = contentText(msg.content ?? msg.message ?? msg.text ?? msg.parts);
      if (text.trim()) builder.message('user', text, ts);
      continue;
    }
    if (type === 'gemini' || type === 'assistant' || type === 'model') {
      const text = contentText(msg.content ?? msg.message ?? msg.text ?? msg.parts);
      if (text.trim()) builder.message('assistant', text, ts);
      const usage = tokensToUsage(msg.tokens ?? msg.usageMetadata ?? msg.usage);
      if (usage) builder.addUsage({ ts, model, ...usage });
      addToolCallsFromMessage(builder, msg, ts);
    }
  }
}

export default {
  id: 'gemini',
  label: 'Gemini CLI',

  async discover(ctx) {
    const root = geminiRoot(ctx);
    const tmpDir = path.join(root, 'tmp');
    const files = walkFiles(tmpDir, (file, name) => {
      if (!(name.endsWith('.json') || name.endsWith('.jsonl'))) return false;
      const norm = file.split(path.sep).join('/');
      return norm.includes('/chats/') || name.startsWith('session-');
    }, { maxDepth: 4 });
    return files.sort().map((file) => {
      const nativeId = path.basename(file).replace(/\.(json|jsonl)$/, '');
      return { path: file, nativeId, sessionKey: nativeId };
    });
  },

  async parse(item) {
    const fallbackTs = mtimeMs(item.path);
    const builder = createBuilder({
      nativeId: item.nativeId,
      createdAt: fallbackTs,
    });
    if (item.path.endsWith('.jsonl')) {
      const { records, totalLines } = parseJsonlFile(item.path);
      if (totalLines > 0 && records.length === 0) throw new ParseError(`gemini session ${path.basename(item.path)} has no parseable records`);
      if (records.length === 0) throw new ParseError(`gemini session ${path.basename(item.path)} is empty`);
      let fileSessionId = null;
      let model = null;
      for (const line of records) {
        if (!line || typeof line !== 'object') continue;
        fileSessionId = line.session_id || line.sessionId || fileSessionId;
        if (line.type === 'init' || line.type === 'session_start') {
          model = line.model || model;
          if (line.cwd) builder.setMeta({ cwd: line.cwd });
          if (line.timestamp) builder.setMeta({ createdAt: toMs(line.timestamp) });
          continue;
        }
        const ts = toMs(line.timestamp);
        const role = line.type || line.role;
        const modelId = line.model || model || null;
        if (modelId && !builder.meta.model) builder.setMeta({ model: modelId });
        if (role === 'user' || role === 'human') {
          const text = contentText(line.content ?? line.message ?? line.text);
          if (text.trim()) builder.message('user', text, ts);
        } else if (role === 'gemini' || role === 'assistant' || role === 'model' || role === 'message') {
          const text = contentText(line.content ?? line.message ?? line.text);
          if (text.trim()) builder.message('assistant', text, ts);
          const usage = tokensToUsage(line.tokens ?? line.usageMetadata ?? line.usage);
          if (usage) builder.addUsage({ ts, model: modelId, ...usage });
          addToolCallsFromMessage(builder, line, ts);
        }
      }
      if (!builder.hasContent()) throw new ParseError(`gemini session ${path.basename(item.path)} has no messages or usage`);
      return builder.finish({ nativeId: fileSessionId || item.nativeId });
    }

    let data;
    try {
      data = readJson(item.path);
    } catch (err) {
      throw new ParseError(err.message);
    }
    if (Array.isArray(data)) {
      // Headless JSONL-shaped array of events
      for (const line of data) {
        if (!line || typeof line !== 'object') continue;
        const ts = toMs(line.timestamp);
        const role = line.type || line.role;
        if (role === 'user' || role === 'human') {
          const text = contentText(line.content ?? line.message ?? line.text);
          if (text.trim()) builder.message('user', text, ts);
        } else if (role === 'gemini' || role === 'assistant' || role === 'model') {
          const text = contentText(line.content ?? line.message ?? line.text);
          if (text.trim()) builder.message('assistant', text, ts);
          const usage = tokensToUsage(line.tokens ?? line.usageMetadata ?? line.usage);
          if (usage) builder.addUsage({ ts, model: line.model || null, ...usage });
        }
      }
    } else if (data && typeof data === 'object') {
      const fileSessionId = data.sessionId || data.session_id || null;
      builder.setMeta({
        nativeId: fileSessionId || undefined,
        createdAt: toMs(data.startTime) ?? fallbackTs,
        updatedAt: toMs(data.lastUpdated) ?? undefined,
      });
      if (data.model && !builder.meta.model) builder.setMeta({ model: data.model });
      parseJsonSession(data, builder, fallbackTs);
    }
    if (!builder.hasContent()) throw new ParseError(`gemini session ${path.basename(item.path)} has no messages or usage`);
    return builder.finish({ nativeId: builder.meta.nativeId || item.nativeId });
  },
};
