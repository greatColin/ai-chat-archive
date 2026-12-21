import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function claudeRoot(ctx) {
  const raw = ctx.env.CLAUDE_CONFIG_DIR;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.claude');
}

export default {
  id: 'claude-code',
  label: 'Claude Code',

  async discover(ctx) {
    const root = claudeRoot(ctx);
    const projectsDir = path.join(root, 'projects');
    return walkFiles(projectsDir, (file, name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'), { maxDepth: 4 })
      .sort()
      .map((file) => {
        const name = path.basename(file).replace(/\.jsonl(\.zst)?$/, '');
        return { path: file, nativeId: name, sessionKey: name };
      });
  },

  async parse(item) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`claude-code session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`claude-code session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    const seenMessageIds = new Set();
    const seenToolIds = new Set();
    let fileSessionId = null;

    const flushText = (parts, ts) => {
      const text = parts.join('\n').trim();
      if (text) builder.message('assistant', text, ts);
      parts.length = 0;
    };

    for (const obj of records) {
      if (!obj || typeof obj !== 'object') continue;
      const type = obj.type;
      if (type !== 'user' && type !== 'assistant') continue;
      const ts = toMs(obj.timestamp) ?? toMs(obj.message?.timestamp);
      fileSessionId = obj.sessionId || fileSessionId;
      builder.setMeta({ cwd: obj.cwd || undefined, nativeId: fileSessionId || undefined });
      const msg = obj.message && typeof obj.message === 'object' ? obj.message : {};
      const content = msg.content;

      if (type === 'user') {
        if (msg.role && msg.role !== 'user') continue;
        if (obj.isMeta === true) continue;
        if (typeof content === 'string') {
          if (content.trim()) builder.message('user', content, ts);
          continue;
        }
        if (Array.isArray(content)) {
          const textParts = [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'tool_result') {
              const raw = typeof block.content === 'string' ? block.content : contentText(block.content);
              const callId = block.tool_use_id ?? null;
              const isError = block.is_error === true ? true : (block.is_error === false ? false : null);
              builder.toolResult({ callId, name: block.name || null, resultText: raw, isError, ts });
            } else if (block.type === 'text' && typeof block.text === 'string') {
              textParts.push(block.text);
            }
          }
          const text = textParts.join('\n').trim();
          if (text) builder.message('user', text, ts);
        }
        continue;
      }

      // assistant
      if (msg.model && !builder.meta.model) builder.setMeta({ model: msg.model });
      const msgId = msg.id || obj.requestId || obj.uuid || null;
      if (msg.usage && typeof msg.usage === 'object') {
        const dedupeKey = msg.id ? `id:${msg.id}` : obj.requestId ? `req:${obj.requestId}` : obj.uuid ? `uuid:${obj.uuid}` : null;
        if (dedupeKey === null || !seenMessageIds.has(dedupeKey)) {
          if (dedupeKey !== null) seenMessageIds.add(dedupeKey);
          const u = msg.usage;
          builder.addUsage({
            ts,
            model: msg.model || builder.meta.model || null,
            input: u.input_tokens,
            cacheRead: u.cache_read_input_tokens,
            cacheWrite: u.cache_creation_input_tokens,
            output: u.output_tokens,
            reasoning: u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens ?? 0,
          });
        }
      }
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
        } else if (block.type === 'tool_use') {
          flushText(parts, ts);
          const key = block.id ? `tool:${block.id}` : `${msgId || 'line'}:tu${toolIndex}`;
          toolIndex += 1;
          if (seenToolIds.has(key)) continue;
          seenToolIds.add(key);
          builder.toolCall({
            name: block.name,
            args: block.input,
            callId: block.id ?? null,
            ts,
          });
        }
      }
      flushText(parts, ts);
    }

    if (!builder.hasContent()) {
      throw new ParseError(`claude-code session ${path.basename(item.path)} has no messages or usage`);
    }
    const result = builder.finish({ nativeId: fileSessionId || item.nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
