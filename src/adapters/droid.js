import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, readJson, toMs, walkFiles, exists, mtimeMs } from '../util.js';

function droidRoot(ctx) {
  const raw = ctx.env.FACTORY_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.factory');
}

function transcriptPath(settingsPath) {
  return settingsPath.replace(/\.settings\.json$/, '.jsonl');
}

function normalizeModel(settings) {
  if (settings.model && settings.model !== 'auto') return settings.model;
  return settings.effectiveFactoryRouterModel?.modelId || settings.model || null;
}

export default {
  id: 'droid',
  label: 'Droid',

  async discover(ctx) {
    const root = droidRoot(ctx);
    const dir = path.join(root, 'sessions');
    return walkFiles(dir, (file, name) => name.endsWith('.settings.json'), { maxDepth: 3 }).sort()
      .map((file) => {
        const nativeId = path.basename(file).replace(/\.settings\.json$/, '');
        return { path: file, nativeId, sessionKey: nativeId };
      });
  },

  async parse(item) {
    let settings;
    try {
      settings = readJson(item.path);
    } catch (err) {
      throw new ParseError(err.message);
    }
    if (!settings || typeof settings !== 'object') throw new ParseError(`droid session ${item.nativeId} has invalid settings`);
    const model = normalizeModel(settings);
    const builder = createBuilder({
      nativeId: item.nativeId,
      model,
      cwd: settings.cwd || settings.workspaceRoot || null,
      title: settings.title || null,
      createdAt: toMs(settings.createdAt) ?? undefined,
    });

    const jsonl = transcriptPath(item.path);
    let lastTs = null;
    if (exists(jsonl)) {
      const { records } = parseJsonlFile(jsonl);
      for (const record of records) {
        if (!record || typeof record !== 'object') continue;
        const ts = toMs(record.timestamp ?? record.ts ?? record.createdAt);
        if (ts) lastTs = ts;
        if (record.type && record.type !== 'message' && !record.role) continue;
        const msg = record.message && typeof record.message === 'object' ? record.message : record;
        const role = msg.role || record.role;
        const content = msg.content ?? msg.text;
        if (role === 'user') {
          const text = contentText(content);
          if (text.trim()) builder.message('user', text, ts);
        } else if (role === 'assistant') {
          if (typeof content === 'string') {
            if (content.trim()) builder.message('assistant', content, ts);
          } else if (Array.isArray(content)) {
            const parts = [];
            for (const block of content) {
              if (!block || typeof block !== 'object') continue;
              if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
              else if (block.type === 'tool_use' || block.type === 'toolCall') {
                const text = parts.join('\n').trim();
                if (text) { builder.message('assistant', text, ts); parts.length = 0; }
                builder.toolCall({ name: block.name, args: block.input ?? block.arguments, callId: block.id ?? null, ts });
              }
            }
            const text = parts.join('\n').trim();
            if (text) builder.message('assistant', text, ts);
          }
          if (msg.model && !builder.meta.model) builder.setMeta({ model: msg.model });
        } else if (role === 'tool' || role === 'toolResult') {
          builder.toolResult({ callId: msg.tool_call_id ?? msg.toolCallId ?? null, name: msg.name || msg.toolName || null, resultText: contentText(content), isError: msg.isError === true || msg.is_error === true ? true : false, ts });
        }
      }
    }

    const tu = settings.tokenUsage && typeof settings.tokenUsage === 'object' ? settings.tokenUsage : null;
    if (tu) {
      const input = Math.max(0, Number(tu.inputTokens ?? tu.input_tokens) || 0);
      const output = Math.max(0, Number(tu.outputTokens ?? tu.output_tokens) || 0);
      const cacheRead = Math.max(0, Number(tu.cacheReadTokens ?? tu.cache_read_tokens) || 0);
      const cacheWrite = Math.max(0, Number(tu.cacheCreationTokens ?? tu.cache_creation_tokens) || 0);
      const reasoning = Math.max(0, Number(tu.thinkingTokens ?? tu.thinking_tokens) || 0);
      if (input + output + cacheRead + cacheWrite + reasoning > 0) {
        builder.addUsage({
          ts: lastTs ?? toMs(settings.tokenUsageUpdatedAt) ?? toMs(mtimeMs(item.path)),
          model,
          input,
          cacheRead,
          cacheWrite,
          output,
          reasoning,
        });
      }
    }
    if (!builder.hasContent()) throw new ParseError(`droid session ${item.nativeId} has no messages or usage`);
    const result = builder.finish({ nativeId: item.nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
