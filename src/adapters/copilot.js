import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, toMs, walkFiles } from '../util.js';

function copilotRoot(ctx) {
  const raw = ctx.env.COPILOT_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.copilot');
}

function usageFromRecord(u) {
  if (!u || typeof u !== 'object') return null;
  const inputTokens = Number(u.inputTokens) || 0;
  const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(u.cacheWriteTokens) || 0);
  const output = Math.max(0, Number(u.outputTokens) || 0);
  const reasoning = Math.max(0, Number(u.reasoningTokens) || 0);
  const input = Math.max(0, inputTokens - cacheRead - cacheWrite);
  if (input + cacheRead + cacheWrite + output + reasoning === 0) return null;
  return { model: u.model || u.copilot_usage_model || null, input, cacheRead, cacheWrite, output, reasoning };
}

export default {
  id: 'copilot',
  label: 'GitHub Copilot',

  async discover(ctx) {
    const root = copilotRoot(ctx);
    const dir = path.join(root, 'session-state');
    return walkFiles(dir, (file, name) => name === 'events.jsonl', { maxDepth: 2 })
      .sort()
      .map((file) => {
        const nativeId = path.basename(path.dirname(file));
        return { path: file, nativeId, sessionKey: nativeId };
      });
  },

  async parse(item) {
    const { records, totalLines } = parseJsonlFile(item.path);
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`copilot session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`copilot session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    let fileSessionId = null;
    let usageRecords = 0;
    const shutdownUsage = [];

    for (const event of records) {
      if (!event || typeof event !== 'object') continue;
      const type = event.type;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const ts = toMs(event.timestamp);
      if (type === 'session.start') {
        fileSessionId = data.sessionId || fileSessionId;
        builder.setMeta({
          nativeId: fileSessionId || undefined,
          cwd: data.context?.cwd || data.cwd || undefined,
          model: data.model || data.selectedModel || undefined,
          createdAt: ts ?? undefined,
        });
        continue;
      }
      if (type === 'session.usage_record') {
        const usage = usageFromRecord(data.usage);
        if (usage) {
          usageRecords += 1;
          if (usage.model && !builder.meta.model) builder.setMeta({ model: usage.model });
          builder.addUsage({ ts, ...usage });
        }
        continue;
      }
      if (type === 'session.shutdown') {
        const metrics = data.modelMetrics && typeof data.modelMetrics === 'object' ? data.modelMetrics : {};
        for (const [modelName, entry] of Object.entries(metrics)) {
          const usage = usageFromRecord({ ...(entry?.usage || {}), model: modelName });
          if (usage) shutdownUsage.push({ ts, ...usage });
        }
        continue;
      }
      if (type === 'user.message') {
        const text = contentText(data.content ?? data.text ?? data.message);
        if (text.trim()) builder.message('user', text, ts);
        continue;
      }
      if (type === 'assistant.message') {
        const text = contentText(data.content ?? data.text ?? data.message);
        if (text.trim()) builder.message('assistant', text, ts);
        const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
        for (const call of toolRequests) {
          if (!call || typeof call !== 'object') continue;
          builder.toolCall({
            name: call.name || call.toolName,
            args: call.arguments ?? call.input,
            callId: call.toolCallId ?? call.id ?? null,
            ts,
          });
        }
        continue;
      }
      if (type === 'tool.execution_start') {
        builder.toolCall({
          name: data.toolName || data.name,
          args: data.arguments !== undefined ? data.arguments : data.input,
          callId: data.toolCallId ?? data.callId ?? null,
          ts,
        });
        continue;
      }
      if (type === 'tool.execution_complete') {
        let resultText = '';
        if (typeof data.result === 'string') resultText = data.result;
        else if (data.result && typeof data.result === 'object') {
          resultText = contentText(data.result.content ?? data.result) || JSON.stringify(data.result);
        }
        if (!resultText && typeof data.output === 'string') resultText = data.output;
        const isError = data.success === false || data.isError === true || data.error !== undefined && data.error !== null;
        builder.toolResult({
          callId: data.toolCallId ?? data.callId ?? null,
          name: data.toolName || null,
          resultText,
          isError: isError ? true : (data.success === true ? false : null),
          ts,
        });
        continue;
      }
    }

    if (usageRecords === 0) {
      for (const u of shutdownUsage) {
        if (u.model && !builder.meta.model) builder.setMeta({ model: u.model });
        builder.addUsage(u);
      }
    }

    if (!builder.hasContent()) throw new ParseError(`copilot session ${path.basename(item.path)} has no messages or usage`);
    return builder.finish({ nativeId: fileSessionId || item.nativeId });
  },
};
