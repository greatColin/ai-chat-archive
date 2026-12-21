import fs from 'node:fs';
import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function peekPiSessionId(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(64 * 1024);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytes).toString('utf8').split(/\r?\n/, 1)[0];
    const obj = JSON.parse(firstLine);
    if (obj && obj.type === 'session' && obj.id) return String(obj.id);
  } catch { /* fall through to filename */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return null;
}

export default {
  id: 'pi',
  label: 'Pi',

  async discover(ctx) {
    const dir = path.join(ctx.home, '.pi', 'agent', 'sessions');
    return walkFiles(dir, (file, name) => name.endsWith('.jsonl'), { maxDepth: 3 })
      .sort()
      .map((file) => {
        const stem = path.basename(file, '.jsonl');
        const nativeId = peekPiSessionId(file) || stem;
        return { path: file, nativeId, sessionKey: nativeId };
      });
  },

  async parse(item) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`pi session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`pi session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    let fileSessionId = null;
    let currentModel = null;

    const flushText = (parts, ts) => {
      const text = parts.join('\n').trim();
      if (text) builder.message('assistant', text, ts);
      parts.length = 0;
    };

    for (const obj of records) {
      if (!obj || typeof obj !== 'object') continue;
      const type = obj.type;
      if (type === 'session') {
        fileSessionId = obj.id || fileSessionId;
        builder.setMeta({
          nativeId: fileSessionId || undefined,
          cwd: obj.cwd || undefined,
          createdAt: toMs(obj.timestamp) ?? undefined,
        });
        continue;
      }
      if (type === 'model_change') {
        currentModel = obj.modelId || currentModel;
        if (currentModel && !builder.meta.model) builder.setMeta({ model: currentModel });
        continue;
      }
      if (type !== 'message') continue;
      const msg = obj.message;
      if (!msg || typeof msg !== 'object') continue;
      const ts = toMs(msg.timestamp) ?? toMs(obj.timestamp);
      const role = msg.role;
      if (role === 'system' || role === 'developer') continue;

      if (role === 'user') {
        const text = contentText(msg.content);
        if (text.trim()) builder.message('user', text, ts);
        continue;
      }
      if (role === 'assistant') {
        const model = msg.model || currentModel;
        if (model && !builder.meta.model) builder.setMeta({ model });
        const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
        if (usage) {
          builder.addUsage({
            ts,
            model: model || null,
            input: usage.input,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            output: usage.output,
            reasoning: usage.reasoning ?? 0,
          });
        }
        const content = msg.content;
        if (typeof content === 'string') {
          if (content.trim()) builder.message('assistant', content, ts);
          continue;
        }
        if (!Array.isArray(content)) continue;
        const parts = [];
        let toolIndex = 0;
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            parts.push(block.text);
          } else if (block.type === 'toolCall') {
            flushText(parts, ts);
            toolIndex += 1;
            builder.toolCall({
              name: block.name,
              args: block.arguments ?? block.input,
              callId: block.id ?? `${obj.id || 'line'}:tc${toolIndex}`,
              ts,
            });
          }
        }
        flushText(parts, ts);
        continue;
      }
      if (role === 'toolResult') {
        const resultText = contentText(msg.content);
        const isError = msg.isError === true ? true : false;
        builder.toolResult({
          callId: msg.toolCallId ?? null,
          name: msg.toolName || null,
          resultText,
          isError,
          ts,
        });
      }
    }

    if (!builder.hasContent()) {
      throw new ParseError(`pi session ${path.basename(item.path)} has no messages or usage`);
    }
    const result = builder.finish({ nativeId: fileSessionId || item.nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
