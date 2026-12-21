import fs from 'node:fs';
import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, readJson, toMs, walkFiles, listDir, exists, mtimeMs } from '../util.js';

/** Parse a Roo / Kilo / Cline VS Code `ui_messages.json` task log. */
export function parseRooKiloFile(item, { source, grossInput, nativeId, file }) {
  const target = file || item.path;
  const taskDir = path.dirname(target);
  const sid = nativeId || item.nativeId || path.basename(taskDir);
  let entries;
  try {
    entries = readJson(target);
  } catch (err) {
    throw new ParseError(err.message);
  }
  if (entries && !Array.isArray(entries) && Array.isArray(entries.messages)) entries = entries.messages;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ParseError(`${source} task ${sid} has no messages`);
  }

  let historyModel = null;
  const historyPath = path.join(taskDir, 'api_conversation_history.json');
  if (exists(historyPath)) {
    try {
      const history = readJson(historyPath);
      const list = Array.isArray(history) ? history : Array.isArray(history?.messages) ? history.messages : [];
      for (const msg of list) {
        if (msg && typeof msg === 'object' && msg.role === 'assistant' && (msg.model || msg.modelId)) {
          historyModel = msg.model || msg.modelId;
          break;
        }
      }
    } catch { /* optional */ }
  }

  const builder = createBuilder({ nativeId: sid });
  let usageCount = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const ts = toMs(entry.ts ?? entry.timestamp);
    const kind = entry.type;
    const say = entry.say;
    const ask = entry.ask;
    const text = typeof entry.text === 'string' ? entry.text : '';
    const model = entry.modelInfo?.modelId || entry.modelInfo?.id || historyModel || null;
    if (model && !builder.meta.model) builder.setMeta({ model });

    if (kind === 'say' && say === 'api_req_started') {
      let payload = null;
      try { payload = JSON.parse(text); } catch { payload = null; }
      if (payload && typeof payload === 'object') {
        const tokensIn = Number(payload.tokensIn) || 0;
        const cacheRead = Math.max(0, Number(payload.cacheReads) || 0);
        const cacheWrite = Math.max(0, Number(payload.cacheWrites) || 0);
        const output = Math.max(0, Number(payload.tokensOut) || 0);
        const input = grossInput ? Math.max(0, tokensIn - cacheRead - cacheWrite) : Math.max(0, tokensIn);
        if (input + cacheRead + cacheWrite + output > 0) {
          usageCount += 1;
          builder.addUsage({ ts, model, input, cacheRead, cacheWrite, output, reasoning: 0 });
        }
      }
      continue;
    }
    if (kind === 'say' && say === 'text') {
      if (text.trim()) builder.message('assistant', text, ts);
      continue;
    }
    if ((kind === 'say' && say === 'user_feedback') || (kind === 'ask' && ask === 'followup')) {
      if (text.trim()) builder.message('user', text, ts);
      continue;
    }
    if ((kind === 'say' || kind === 'ask') && (say === 'tool' || ask === 'tool')) {
      let toolName = 'tool';
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && (parsed.tool || parsed.name)) toolName = parsed.tool || parsed.name;
      } catch { /* plain text tool payload */ }
      builder.toolCall({ name: toolName, argsText: text, ts, status: 'unknown' });
      continue;
    }
  }
  if (!builder.hasContent()) throw new ParseError(`${source} task ${sid} has no messages or usage`);
  const result = builder.finish({ nativeId: sid });
  if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = toMs(mtimeMs(target));
  void usageCount;
  return result;
}

/** Discover VS Code globalStorage task logs for an extension id. */
export function discoverVsCodeTasks(ctx, extensionId) {
  const roots = [
    path.join(ctx.home, '.config', 'Code', 'User', 'globalStorage', extensionId, 'tasks'),
    path.join(ctx.env.APPDATA || path.join(ctx.home, 'AppData', 'Roaming'), 'Code', 'User', 'globalStorage', extensionId, 'tasks'),
  ];
  const items = [];
  for (const root of roots) {
    if (!exists(root)) continue;
    for (const entry of listDir(root)) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, 'ui_messages.json');
      if (!exists(file)) continue;
      if (items.some((i) => i.path === file)) continue;
      items.push({ path: file, nativeId: entry.name, sessionKey: entry.name });
    }
  }
  return items.sort((a, b) => a.path.localeCompare(b.path));
}

/** Parse a Cline CLI `*.messages.json` session file. */
export function parseClineCliFile(item) {
  let data;
  try {
    data = readJson(item.path);
  } catch (err) {
    throw new ParseError(err.message);
  }
  const messages = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : null;
  if (!messages || messages.length === 0) throw new ParseError(`cline session ${item.nativeId} has no messages`);
  const nativeId = (data && typeof data === 'object' && !Array.isArray(data) && data.sessionId) || item.nativeId;
  const builder = createBuilder({ nativeId });
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const ts = toMs(msg.timestamp ?? msg.ts ?? msg.time);
    const role = msg.role;
    const model = msg.modelInfo?.id || msg.modelInfo?.modelId || msg.model || null;
    if (model && !builder.meta.model) builder.setMeta({ model });
    const text = contentText(msg.content ?? msg.text ?? msg.message);
    if (role === 'user') {
      if (text.trim()) builder.message('user', text, ts);
      continue;
    }
    if (role !== 'assistant') continue;
    if (text.trim()) builder.message('assistant', text, ts);
    const metrics = msg.metrics && typeof msg.metrics === 'object' ? msg.metrics : null;
    if (metrics) {
      const inputTokens = Number(metrics.inputTokens) || 0;
      const cacheRead = Math.max(0, Number(metrics.cacheReadTokens) || 0);
      const cacheWrite = Math.max(0, Number(metrics.cacheWriteTokens) || 0);
      const output = Math.max(0, Number(metrics.outputTokens) || 0);
      const input = Math.max(0, inputTokens - cacheRead - cacheWrite);
      if (input + cacheRead + cacheWrite + output > 0) {
        builder.addUsage({ ts, model, input, cacheRead, cacheWrite, output, reasoning: 0 });
      }
    }
  }
  if (!builder.hasContent()) throw new ParseError(`cline session ${item.nativeId} has no messages or usage`);
  return builder.finish({ nativeId });
}
