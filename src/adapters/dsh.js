import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function dshRoot(ctx) {
  const raw = ctx.env.DSH_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.dsh');
}

function usageOf(event) {
  const data = event.data;
  if (data && typeof data.usage === 'object' && data.usage !== null) return data.usage;
  const stream = Array.isArray(data?.stream) ? data.stream : [];
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const usage = stream[i]?.chunk?.usage;
    if (typeof usage === 'object' && usage !== null) return usage;
  }
  return undefined;
}

function toUsageRow(usage, ts, model) {
  return {
    ts,
    model: model || null,
    input: Number(usage.inputTokens) || 0,
    output: Number(usage.outputTokens) || 0,
    cacheRead: Number(usage.cacheReadTokens) || 0,
    cacheWrite: Number(usage.cacheWriteTokens) || 0,
    reasoning: 0,
  };
}

function looksLikeSessionFile(name) {
  return /^session\.v\d+\.jsonl(\.zstd|\.zst)?$/.test(name);
}

export default {
  id: 'dsh',
  label: 'DeepSeek Harness',

  async discover(ctx) {
    const root = dshRoot(ctx);
    const sessionsDir = path.join(root, 'sessions');
    return walkFiles(sessionsDir, (file, name) => looksLikeSessionFile(name), { maxDepth: 4 })
      .sort()
      .map((file) => {
        const parts = file.split(path.sep);
        const dirName = parts[parts.length - 2];
        return { path: file, nativeId: dirName, sessionKey: dirName };
      });
  },

  async parse(item) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`dsh session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`dsh session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    const seenUserIds = new Set();
    const usageEntries = [];
    const usageByStep = new Map();
    let fileSessionId = null;
    let inheritedBefore = 0;
    let currentConfig = null;

    // Inherited fork prefix: events before this seq were copied from another session.
    for (const event of records) {
      if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
        const s = Number(event.seq);
        if (Number.isFinite(s)) inheritedBefore = Math.max(inheritedBefore, s + 1);
      }
    }

    for (const event of records) {
      if (!event || typeof event !== 'object') continue;
      const type = event.type;
      const ts = toMs(event.time ?? event.createdAt);
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const seq = Number(event.seq);

      if (type === 'session') {
        fileSessionId = event.id || fileSessionId;
        builder.setMeta({
          nativeId: fileSessionId || undefined,
          cwd: event.cwd || undefined,
          createdAt: toMs(event.createdAt) ?? undefined,
        });
        continue;
      }
      if (type === 'session/title') {
        if (data.title) builder.setMeta({ title: data.title });
        continue;
      }

      if (type === 'request/header') {
        const cfg = data.header?.config;
        if (cfg && typeof cfg.model === 'string') {
          currentConfig = cfg;
          builder.setMeta({ model: cfg.model });
        }
        continue;
      }
      if (type === 'request/context' || type === 'model/selection') {
        if (typeof data.model === 'string' && data.model) {
          builder.setMeta({ model: data.model });
          if (!currentConfig) currentConfig = { model: data.model };
        }
        continue;
      }
      if (type === 'user/message') {
        const id = data.id || `line:${seq}`;
        const text = contentText(data.content);
        if (text.trim() && !seenUserIds.has(id)) {
          seenUserIds.add(id);
          builder.message('user', text, ts);
        }
        continue;
      }
      if (type === 'agent/inbox/spliced') {
        const inserted = Array.isArray(data.inserted) ? data.inserted : [];
        for (let i = 0; i < inserted.length; i += 1) {
          const item2 = inserted[i];
          if (!item2 || typeof item2 !== 'object' || item2.role !== 'user') continue;
          const id = item2.id || `line:${seq}:ins${i}`;
          const text = contentText(item2.content);
          if (text.trim() && !seenUserIds.has(id)) {
            seenUserIds.add(id);
            builder.message('user', text, ts);
          }
        }
        continue;
      }
      if (type === 'assistant/message' || type === 'assistant/attempt') {
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        if (type === 'assistant/message') {
          const parts = [];
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          for (const block of blocks) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
          }
          const text = parts.join('\n');
          if (text.trim()) builder.message('assistant', text, ts);
        }
        const usage = usageOf(event);
        if (usage && Number.isFinite(seq) && !(seq < inheritedBefore)) {
          const turn = Number(data.turn) || 0;
          const step = Number(data.step) || 0;
          const key = `${turn}:${step}`;
          if (key !== '0:0') {
            if (usageByStep.has(key)) {
              const idx = usageByStep.get(key);
              usageEntries[idx] = toUsageRow(usage, ts, currentConfig?.model);
            } else {
              usageByStep.set(key, usageEntries.length);
              usageEntries.push(toUsageRow(usage, ts, currentConfig?.model));
            }
          } else {
            usageEntries.push(toUsageRow(usage, ts, currentConfig?.model));
          }
        }
        continue;
      }
      if (type === 'tool/call') {
        builder.toolCall({
          name: data.name,
          args: data.arguments,
          callId: data.callId ?? null,
          ts,
        });
        continue;
      }
      if (type === 'tool/result') {
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        const callId = msg.toolCallId || msg.source?.callId || data.callId || null;
        let resultText = contentText(msg.content);
        if (!resultText && data.error !== undefined) {
          try { resultText = typeof data.error === 'string' ? data.error : JSON.stringify(data.error); } catch { resultText = String(data.error); }
        }
        if (!resultText && typeof msg.content === 'string') resultText = msg.content;
        const isError = msg.isError === true || Boolean(data.error);
        builder.toolResult({ callId, name: msg.name || null, resultText, isError: isError ? true : false, ts });
        continue;
      }
    }

    for (const u of usageEntries) {
      builder.addUsage({ ...u, model: u.model || builder.meta.model || null });
    }
    if (!builder.meta.model) {
      const withModel = usageEntries.find((u) => u.model);
      if (withModel) builder.setMeta({ model: withModel.model });
    }
    if (!builder.hasContent()) {
      // Parseable session with no conversation content yet (header / config events only): skip it.
      return null;
    }
    const result = builder.finish({ nativeId: fileSessionId || item.nativeId });
    if (!Number.isFinite(result.session.createdAt) || result.session.createdAt <= 0) {
      result.session.createdAt = mtimeMs(item.path);
    }
    return result;
  },
};
