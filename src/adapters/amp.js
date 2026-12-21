import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, readJson, toMs, walkFiles, exists, mtimeMs } from '../util.js';

function ampRoots(ctx) {
  const roots = [];
  const cfg = ctx.env.TOKSCALE_CONFIG_DIR
    ? path.resolve(ctx.env.TOKSCALE_CONFIG_DIR)
    : path.join(ctx.home, '.config', 'tokscale');
  roots.push(path.join(cfg, 'amp-cache', 'threads'));
  roots.push(path.join(ctx.home, '.local', 'share', 'amp', 'threads'));
  return roots;
}

function addLedgerUsage(builder, events, fallbackTs, fallbackModel) {
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const tokens = ev.tokens && typeof ev.tokens === 'object' ? ev.tokens : null;
    if (!tokens) continue;
    const input = Math.max(0, Number(tokens.input) || 0);
    const output = Math.max(0, Number(tokens.output) || 0);
    const cacheRead = Math.max(0, Number(tokens.cacheReadInputTokens ?? tokens.cacheRead) || 0);
    const cacheWrite = Math.max(0, Number(tokens.cacheCreationInputTokens ?? tokens.cacheWrite) || 0);
    if (input + output + cacheRead + cacheWrite === 0) continue;
    builder.addUsage({
      ts: toMs(ev.timestamp) ?? fallbackTs,
      model: ev.model || fallbackModel || null,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning: 0,
    });
  }
}

export default {
  id: 'amp',
  label: 'Amp',

  async discover(ctx) {
    const items = [];
    for (const root of ampRoots(ctx)) {
      if (!exists(root)) continue;
      for (const file of walkFiles(root, (f, name) => name.startsWith('T-') && name.endsWith('.json'), { maxDepth: 2 })) {
        if (items.some((i) => i.path === file)) continue;
        const nativeId = path.basename(file, '.json');
        items.push({ path: file, nativeId, sessionKey: nativeId });
      }
    }
    return items.sort((a, b) => a.path.localeCompare(b.path));
  },

  async parse(item) {
    let thread;
    try {
      thread = readJson(item.path);
    } catch (err) {
      throw new ParseError(err.message);
    }
    if (!thread || typeof thread !== 'object') throw new ParseError(`amp thread ${item.nativeId} is invalid`);
    const nativeId = thread.id || item.nativeId;
    const created = toMs(thread.created ?? thread.createdAt ?? thread.timestamp);
    const builder = createBuilder({ nativeId, createdAt: created ?? mtimeMs(item.path) });

    const messages = Array.isArray(thread.messages) ? thread.messages : [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const ts = toMs(msg.timestamp ?? msg.created ?? msg.time) ?? created;
      const role = msg.role;
      const text = contentText(msg.content ?? msg.message ?? msg.text);
      if (role === 'user' && text.trim()) builder.message('user', text, ts);
      else if ((role === 'assistant' || role === 'model') && text.trim()) builder.message('assistant', text, ts);
      if (msg.model && !builder.meta.model) builder.setMeta({ model: msg.model });
    }

    const ledgerEvents = Array.isArray(thread.usageLedger?.events)
      ? thread.usageLedger.events
      : Array.isArray(thread.usage_ledger?.events) ? thread.usage_ledger.events : [];
    if (ledgerEvents.length > 0) {
      addLedgerUsage(builder, ledgerEvents, created ?? mtimeMs(item.path), builder.meta.model || thread.model || null);
    } else {
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || !msg.usage || typeof msg.usage !== 'object') continue;
        const u = msg.usage;
        builder.addUsage({
          ts: toMs(msg.timestamp ?? msg.created) ?? created ?? mtimeMs(item.path),
          model: msg.model || builder.meta.model || thread.model || null,
          input: u.inputTokens ?? u.input ?? 0,
          cacheRead: u.cacheReadInputTokens ?? u.cacheRead ?? 0,
          cacheWrite: u.cacheCreationInputTokens ?? u.cacheWrite ?? 0,
          output: u.outputTokens ?? u.output ?? 0,
          reasoning: 0,
        });
      }
    }

    if (!builder.hasContent()) throw new ParseError(`amp thread ${item.nativeId} has no messages or usage`);
    const result = builder.finish({ nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
