import fs from 'node:fs';
import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { contentText, parseJsonlFile, toMs, walkFiles, mtimeMs } from '../util.js';

function codexRoot(ctx) {
  const raw = ctx.env.CODEX_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(ctx.home, '.codex');
}

function nativeIdFromName(name) {
  const stem = name.replace(/\.jsonl.*$/, '');
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
  return m ? m[1] : stem;
}

/** Peek the session id from the leading session_meta line without reading a huge file whole. */
function readFirstLine(file, maxBytes = 8 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (total < maxBytes) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytes <= 0) break;
      const slice = buf.subarray(0, bytes);
      const nl = slice.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(slice.subarray(0, nl));
        break;
      }
      chunks.push(Buffer.from(slice));
      total += bytes;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function peekSessionId(file) {
  const line = readFirstLine(file).trim();
  if (!line) return null;
  try {
    const obj = JSON.parse(line);
    if (obj && obj.type === 'session_meta' && obj.payload) {
      return obj.payload.session_id || obj.payload.id || null;
    }
  } catch { /* fall through to filename */ }
  return null;
}

function outputText(output) {
  if (output === null || output === undefined) return '';
  if (typeof output === 'string') return output;
  if (Array.isArray(output) || typeof output === 'object') {
    const text = contentText(output);
    if (text) return text;
    try { return JSON.stringify(output); } catch { return String(output); }
  }
  return String(output);
}

export default {
  id: 'codex',
  label: 'Codex CLI',

  async discover(ctx) {
    const root = codexRoot(ctx);
    const files = [
      ...walkFiles(path.join(root, 'sessions'), (file, name) => name.endsWith('.jsonl'), { maxDepth: 6 }),
      ...walkFiles(path.join(root, 'archived_sessions'), (file, name) => name.endsWith('.jsonl'), { maxDepth: 3 }),
    ].sort();
    // Several rollout files can belong to one session id (branches / compacted segments).
    const groups = new Map();
    for (const file of files) {
      const id = peekSessionId(file) || nativeIdFromName(path.basename(file));
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(file);
    }
    return [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([id, paths]) => ({
        path: paths[0],
        extraPaths: paths.slice(1),
        nativeId: id,
        sessionKey: id,
      }));
  },

  async parse(item) {
    const paths = [item.path, ...(Array.isArray(item.extraPaths) ? item.extraPaths : [])];
    let records = [];
    let totalLines = 0;
    for (const file of paths) {
      const parsed = parseJsonlFile(file);
      records = records.concat(parsed.records);
      totalLines += parsed.totalLines;
    }
    if (totalLines > 0 && records.length === 0) {
      throw new ParseError(`codex session ${path.basename(item.path)} has no parseable records`);
    }
    if (records.length === 0) throw new ParseError(`codex session ${path.basename(item.path)} is empty`);

    const builder = createBuilder({ nativeId: item.nativeId });
    let fileSessionId = null;
    let currentModel = null;
    let lastTs = null;
    const seenMessageIds = new Set();
    const seenCallIds = new Set();
    const seenUsageKeys = new Set();

    for (const obj of records) {
      if (!obj || typeof obj !== 'object') continue;
      const type = obj.type;
      const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
      const ts = toMs(payload.timestamp ?? obj.timestamp);
      if (ts) lastTs = ts;

      if (type === 'session_meta') {
        fileSessionId = payload.session_id || payload.id || fileSessionId;
        builder.setMeta({
          nativeId: fileSessionId || undefined,
          cwd: payload.cwd || undefined,
          createdAt: toMs(payload.timestamp) ?? ts ?? undefined,
        });
        continue;
      }
      if (type === 'turn_context') {
        if (payload.cwd) builder.setMeta({ cwd: payload.cwd });
        if (payload.model) {
          currentModel = payload.model;
          if (!builder.meta.model) builder.setMeta({ model: currentModel });
        }
        continue;
      }
      if (type === 'event_msg' && payload.type === 'thread_settings_applied') {
        const m = payload.thread_settings?.model;
        if (m) {
          currentModel = m;
          if (!builder.meta.model) builder.setMeta({ model: m });
        }
        continue;
      }
      if (type === 'event_msg' && payload.type === 'token_count') {
        const usage = payload.info?.last_token_usage;
        if (usage && typeof usage === 'object') {
          const rawInput = Number(usage.input_tokens) || 0;
          const cacheRead = Number(usage.cached_input_tokens) || 0;
          const cacheWrite = Number(usage.cache_write_input_tokens) || 0;
          const output = Number(usage.output_tokens) || 0;
          const reasoning = Number(usage.reasoning_output_tokens) || 0;
          const key = `${ts ?? lastTs}|${rawInput}|${cacheRead}|${cacheWrite}|${output}|${reasoning}`;
          if (!seenUsageKeys.has(key) && rawInput + cacheRead + cacheWrite + output + reasoning > 0) {
            seenUsageKeys.add(key);
            builder.addUsage({
              ts: ts ?? lastTs,
              model: currentModel || builder.meta.model || null,
              input: Math.max(0, rawInput - cacheRead - cacheWrite),
              cacheRead,
              cacheWrite,
              output,
              reasoning,
            });
          }
        }
        continue;
      }
      if (type !== 'response_item') continue;
      const ptype = payload.type;
      const role = payload.role;

      if (ptype === 'message') {
        if (role === 'system' || role === 'developer') continue;
        const idKey = payload.id ? `msg:${payload.id}` : null;
        if (idKey && seenMessageIds.has(idKey)) continue;
        const text = contentText(payload.content);
        if (!text.trim()) continue;
        if (idKey) seenMessageIds.add(idKey);
        if (role === 'user') builder.message('user', text, ts);
        else if (role === 'assistant') builder.message('assistant', text, ts);
        continue;
      }
      if (ptype === 'agent_message') {
        const idKey = payload.id ? `agent:${payload.id}` : null;
        if (idKey && seenMessageIds.has(idKey)) continue;
        const text = contentText(payload.content) || (typeof payload.text === 'string' ? payload.text : '');
        if (!text.trim()) continue;
        if (idKey) seenMessageIds.add(idKey);
        builder.message('assistant', text, ts);
        continue;
      }
      if (ptype === 'function_call' || ptype === 'custom_tool_call' || ptype === 'local_shell_call') {
        const callId = payload.call_id ?? payload.id ?? null;
        const dedupe = callId ? `call:${callId}` : null;
        if (dedupe && seenCallIds.has(dedupe)) continue;
        if (dedupe) seenCallIds.add(dedupe);
        builder.toolCall({
          name: payload.name || (ptype === 'local_shell_call' ? 'local_shell' : 'unknown'),
          args: payload.arguments ?? payload.input ?? payload.action,
          callId,
          ts,
        });
        continue;
      }
      if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output') {
        builder.toolResult({
          callId: payload.call_id ?? null,
          name: payload.name || null,
          resultText: outputText(payload.output),
          isError: payload.is_error === true ? true : false,
          ts,
        });
        continue;
      }
    }

    if (!builder.hasContent()) {
      throw new ParseError(`codex session ${path.basename(item.path)} has no messages or usage`);
    }
    const result = builder.finish({ nativeId: fileSessionId || item.nativeId });
    if (!result.session.createdAt || result.session.createdAt <= 0) result.session.createdAt = mtimeMs(item.path);
    return result;
  },
};
