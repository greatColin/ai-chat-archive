import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, readJson, toMs, walkFiles, exists, mtimeMs, listDir } from '../util.js';

function grokRoot(ctx) {
  const raw = ctx.env.GROK_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.grok');
}

function usageFromObject(u) {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens) || 0;
  const output = Number(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens) || 0;
  const cacheRead = Number(u.cacheReadTokens ?? u.cachedReadTokens ?? u.cachedPromptTokens ?? u.cached_prompt_tokens ?? u.cache_read_input_tokens) || 0;
  const cacheWrite = Number(u.cacheWriteTokens ?? u.cacheCreationTokens ?? u.cache_creation_input_tokens) || 0;
  const reasoning = Number(u.reasoningTokens ?? u.reasoning_tokens ?? u.thoughtTokens ?? u.thinkingTokens) || 0;
  if (input + output + cacheRead + cacheWrite + reasoning === 0) return null;
  // Grok inputTokens includes cached reads; surface uncached input in our schema.
  return { input: Math.max(0, input - cacheRead), cacheRead, cacheWrite, output, reasoning };
}

function parseUpdates(item) {
  const { records, totalLines } = parseJsonlFile(item.path);
  if (totalLines > 0 && records.length === 0) throw new ParseError(`grok session ${item.nativeId} has no parseable records`);
  if (records.length === 0) throw new ParseError(`grok session ${item.nativeId} is empty`);
  const builder = createBuilder({ nativeId: item.nativeId });
  let fileSessionId = null;
  let model = null;
  let prevTotal = 0;
  let pendingRole = null;
  let pendingText = [];
  let pendingTs = null;
  const flush = () => {
    const text = pendingText.join('').trim();
    if (text && pendingRole) builder.message(pendingRole, text, pendingTs);
    pendingRole = null;
    pendingText = [];
    pendingTs = null;
  };

  for (const line of records) {
    if (!line || typeof line !== 'object') continue;
    if (line.method !== 'session/update' && !line.params) continue;
    const params = line.params && typeof line.params === 'object' ? line.params : {};
    const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
    const update = params.update && typeof params.update === 'object' ? params.update : {};
    const ts = toMs(meta.agentTimestampMs ?? meta.timestamp ?? line.timestamp);
    fileSessionId = params.sessionId || fileSessionId;
    const modelId = update._meta?.modelId || meta.modelId || update.model || line.model || null;
    if (modelId && !builder.meta.model) { model = modelId; builder.setMeta({ model: modelId }); }
    const kind = update.sessionUpdate || update.type || '';
    const text = contentText(update.content ?? update.text ?? update.delta ?? update.message)
      || (typeof update.content === 'string' ? update.content : '');

    if (kind === 'user_message_chunk' || kind === 'user_message') {
      if (pendingRole !== 'user') { flush(); pendingRole = 'user'; }
      pendingText.push(text || '');
      pendingTs = pendingTs ?? ts;
    } else if (kind === 'agent_message_chunk' || kind === 'agent_message' || kind === 'assistant_message') {
      if (pendingRole !== 'assistant') { flush(); pendingRole = 'assistant'; }
      pendingText.push(text || '');
      pendingTs = pendingTs ?? ts;
    } else if (kind === 'tool_call' || kind === 'tool_call_update' || update.toolCallId) {
      const callId = update.toolCallId || update.callId || update.id || null;
      const name = update.title || update.name || update.toolName || (kind === 'tool_call_update' ? null : 'tool');
      const statusRaw = update.status;
      const status = statusRaw === 'completed' || statusRaw === 'ok' ? 'ok' : (statusRaw === 'failed' || statusRaw === 'error' ? 'error' : 'unknown');
      const resultText = contentText(update.content ?? update.rawOutput ?? update.result) || (typeof update.rawOutput === 'string' ? update.rawOutput : '');
      if (kind === 'tool_call' || (name && !update.result)) {
        flush();
        if (kind === 'tool_call_update' && callId) {
          builder.toolResult({ callId, name, resultText: resultText || update.output || '', isError: status === 'error' ? true : (status === 'ok' ? false : null), status, ts });
        } else {
          builder.toolCall({
            name,
            args: update.rawInput ?? update.input ?? update.arguments,
            callId,
            ts,
            status: resultText ? status : 'unknown',
            resultText: resultText || null,
            isError: status === 'error' ? true : null,
          });
        }
      } else if (kind === 'tool_call_update' && callId) {
        flush();
        builder.toolResult({ callId, resultText: resultText || update.output || '', isError: status === 'error' ? true : (status === 'ok' ? false : null), status, ts });
      }
    }

    const usageObj = meta.usage ?? update.usage ?? params.usage;
    const usage = usageFromObject(usageObj);
    if (usage) {
      builder.addUsage({ ts, model: modelId || builder.meta.model, ...usage });
    } else if (typeof meta.totalTokens === 'number') {
      const delta = meta.totalTokens - prevTotal;
      if (delta > 0) {
        builder.addUsage({ ts, model: modelId || builder.meta.model, input: delta, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
        prevTotal = meta.totalTokens;
      }
    }
  }
  flush();
  if (!builder.hasContent()) throw new ParseError(`grok session ${item.nativeId} has no messages or usage`);
  return builder.finish({ nativeId: fileSessionId || item.nativeId });
}

function parseAgentHostUsage(item) {
  let data;
  try {
    data = readJson(item.path);
  } catch (err) {
    throw new ParseError(err.message);
  }
  const dir = path.dirname(item.path);
  let meta = {};
  const metaPath = path.join(dir, 'meta.json');
  if (exists(metaPath)) {
    try { meta = readJson(metaPath); } catch { meta = {}; }
  }
  const builder = createBuilder({
    nativeId: item.nativeId,
    title: meta.title || null,
    cwd: meta.cwd || null,
    model: meta.model || null,
    createdAt: toMs(meta.createdAt ?? meta.created) ?? mtimeMs(item.path),
  });
  const rows = Array.isArray(data) ? data : Array.isArray(data?.events) ? data.events : [data];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const u = usageFromObject(row.usage && typeof row.usage === 'object' ? row.usage : row);
    if (!u) continue;
    builder.addUsage({
      ts: toMs(row.timestamp ?? row.time) ?? toMs(meta.updatedAt) ?? mtimeMs(item.path),
      model: row.model || meta.model || null,
      ...u,
    });
  }
  if (!builder.hasContent()) throw new ParseError(`grok usage snapshot ${item.nativeId} has no usage`);
  return builder.finish({ nativeId: item.nativeId });
}

function parseUnifiedLog(item) {
  const { records, totalLines } = parseJsonlFile(item.path);
  if (totalLines > 0 && records.length === 0) throw new ParseError('grok unified log has no parseable records');
  const groups = new Map();
  for (const line of records) {
    if (!line || typeof line !== 'object') continue;
    if (line.msg !== 'shell.turn.inference_done' && !line.ctx) continue;
    const ctx = line.ctx && typeof line.ctx === 'object' ? line.ctx : {};
    const sid = line.sid || line.session_id || line.sessionId || 'unified-log';
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid).push({ line, ctx });
  }
  if (groups.size === 0) throw new ParseError('grok unified log has no inference records');
  const sessions = [];
  for (const [sid, entries] of groups.entries()) {
    const builder = createBuilder({ nativeId: sid });
    for (const { line, ctx } of entries) {
      const prompt = Number(ctx.prompt_tokens ?? ctx.promptTokens) || 0;
      const cached = Number(ctx.cached_prompt_tokens ?? ctx.cachedPromptTokens) || 0;
      const output = Number(ctx.completion_tokens ?? ctx.completionTokens) || 0;
      const reasoning = Number(ctx.reasoning_tokens ?? ctx.reasoningTokens) || 0;
      const input = Math.max(0, prompt - cached);
      if (input + cached + output + reasoning === 0) continue;
      builder.addUsage({
        ts: toMs(line.ts ?? line.timestamp) ?? mtimeMs(item.path),
        model: ctx.model || ctx.modelId || line.model || null,
        input,
        cacheRead: cached,
        cacheWrite: 0,
        output,
        reasoning,
      });
    }
    if (builder.hasContent()) sessions.push(builder.finish({ nativeId: sid }));
  }
  if (sessions.length === 0) throw new ParseError('grok unified log has no usable usage');
  return sessions;
}

export default {
  id: 'grok',
  label: 'Grok Build',

  async discover(ctx) {
    const root = grokRoot(ctx);
    const items = [];
    const sessionsDir = path.join(root, 'sessions');
    for (const file of walkFiles(sessionsDir, (f, name) => name === 'updates.jsonl', { maxDepth: 4 })) {
      const nativeId = path.basename(path.dirname(file));
      items.push({ kind: 'updates', path: file, nativeId, sessionKey: nativeId });
    }
    const agentHostDir = path.join(root, 'agent-host', 'sessions');
    for (const dirEntry of listDir(agentHostDir)) {
      if (!dirEntry.isDirectory()) continue;
      const file = path.join(agentHostDir, dirEntry.name, 'usage.json');
      if (!exists(file)) continue;
      items.push({ kind: 'usage', path: file, nativeId: dirEntry.name, sessionKey: dirEntry.name });
    }
    const unified = path.join(root, 'logs', 'unified.jsonl');
    if (exists(unified)) items.push({ kind: 'unified', path: unified, nativeId: 'unified-log', sessionKey: null });
    return items.sort((a, b) => a.path.localeCompare(b.path));
  },

  async parse(item) {
    if (item.kind === 'usage') return parseAgentHostUsage(item);
    if (item.kind === 'unified') return parseUnifiedLog(item);
    return parseUpdates(item);
  },
};
