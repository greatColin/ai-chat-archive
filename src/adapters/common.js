import { argsToText, sanitizeContent, sanitizeToolArgs, sanitizeToolResult, contentText, textFromBytes, binaryPlaceholder, binaryByteLength, localTimestamp } from '../util.js';

export class ParseError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ParseError';
  }
}

function normRole(role) {
  if (role === 'user' || role === 'human') return 'user';
  if (role === 'assistant' || role === 'ai' || role === 'model') return 'assistant';
  if (role === 'system' || role === 'developer') return 'system';
  return role || 'assistant';
}

function normStatus(status, isError, hasResult) {
  if (status === 'ok' || status === 'error' || status === 'unknown') return status;
  if (isError === true) return 'error';
  if (isError === false) return 'ok';
  if (hasResult) return 'ok';
  return 'unknown';
}

/**
 * Builds the normalized session shape adapters return:
 * { session, messages, toolCalls, usage }
 *
 * Event seq numbers increase in emission order for messages and tool calls;
 * tool results are merged into the matching tool_call row (matched by callId,
 * or attached to the last open call when no id is supplied).
 */
export function createBuilder(meta = {}) {
  const sessionMeta = {
    nativeId: meta.nativeId ?? null,
    title: meta.title ?? null,
    cwd: meta.cwd ?? null,
    model: meta.model ?? null,
    createdAt: meta.createdAt ?? null,
    updatedAt: meta.updatedAt ?? null,
  };
  const events = [];
  const usage = [];
  const openCalls = new Map();
  const pendingResults = new Map();
  let seq = 0;
  let lastEventTs = null;

  function noteTs(ts) {
    if (Number.isFinite(ts) && ts > 0) {
      lastEventTs = lastEventTs === null ? ts : Math.max(lastEventTs, ts);
      if (sessionMeta.createdAt === null || ts < sessionMeta.createdAt) sessionMeta.createdAt = ts;
      if (sessionMeta.updatedAt === null || ts > sessionMeta.updatedAt) sessionMeta.updatedAt = ts;
    }
  }

  function setMeta(patch = {}) {
    for (const key of ['nativeId', 'title', 'cwd', 'model']) {
      if (patch[key] !== undefined && patch[key] !== null && patch[key] !== '') sessionMeta[key] = patch[key];
    }
    if (patch.createdAt !== undefined && patch.createdAt !== null && sessionMeta.createdAt === null) {
      sessionMeta.createdAt = patch.createdAt;
    }
    if (patch.updatedAt !== undefined && patch.updatedAt !== null) {
      if (sessionMeta.updatedAt === null || patch.updatedAt > sessionMeta.updatedAt) sessionMeta.updatedAt = patch.updatedAt;
    }
    if (patch.model !== undefined && patch.model !== null && patch.model !== '') sessionMeta.model = patch.model;
  }

  function message(role, text, ts = null) {
    let rawText = '';
    if (typeof text === 'string') rawText = text;
    else if (text !== null && text !== undefined) rawText = contentText(text) || String(text);
    const clean = sanitizeContent(rawText).trim();
    if (!clean) return null;
    noteTs(ts);
    const ev = { kind: 'message', seq: seq++, ts: ts ?? lastEventTs ?? null, role: normRole(role), text: clean };
    events.push(ev);
    return ev;
  }

  function toolCall({ name, args, argsText, ts = null, callId = null, status = 'unknown', resultText = null, isError = null }) {
    noteTs(ts);
    const ev = {
      kind: 'tool_call',
      seq: seq++,
      ts: ts ?? lastEventTs ?? null,
      name: name ? String(name) : 'unknown',
      argsText: argsText !== undefined ? sanitizeToolArgs(argsText) : sanitizeToolArgs(args),
      status: 'unknown',
      resultText: null,
      resultTs: null,
    };
    const key = callId !== null && callId !== undefined ? String(callId) : null;
    if (key !== null) {
      ev.callId = key;
      openCalls.set(key, ev);
    }
    events.push(ev);
    if (key !== null && pendingResults.has(key)) {
      const pending = pendingResults.get(key);
      pendingResults.delete(key);
      applyResult(ev, pending);
    } else if (resultText !== null || isError !== null) {
      applyResult(ev, { resultText, isError, status, ts });
    }
    return ev;
  }

  function applyResult(ev, { resultText, isError, status, ts }) {
    const hasResult = resultText !== null && resultText !== undefined;
    let rawText = '';
    if (hasResult) {
      if (typeof resultText === 'string') rawText = resultText;
      else {
        const decoded = textFromBytes(resultText);
        rawText = decoded !== null ? decoded : contentText(resultText) || String(resultText);
      }
    }
    ev.resultText = hasResult ? sanitizeToolResult(rawText) : null;
    ev.status = normStatus(status, isError, hasResult);
    if (ts !== undefined && ts !== null) ev.resultTs = ts;
    if (Number.isFinite(ev.resultTs)) noteTs(ev.resultTs);
    delete ev.callId;
  }

  function toolResult({ callId = null, name = null, resultText = null, isError = null, status = null, ts = null }) {
    noteTs(ts);
    const key = callId !== null && callId !== undefined ? String(callId) : null;
    if (key !== null && openCalls.has(key)) {
      const ev = openCalls.get(key);
      openCalls.delete(key);
      applyResult(ev, { resultText, isError, status, ts });
      if (!ev.name || ev.name === 'unknown') {
        if (name) ev.name = String(name);
      }
      return ev;
    }
    // Try the most recent still-open call (many sources omit call ids on results).
    let fallback = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev.kind === 'tool_call' && ev.resultText === null) { fallback = ev; break; }
    }
    if (fallback) {
      applyResult(fallback, { resultText, isError, status, ts });
      if ((!fallback.name || fallback.name === 'unknown') && name) fallback.name = String(name);
      return fallback;
    }
    if (key !== null) {
      pendingResults.set(key, { name, resultText, isError, status, ts });
      return null;
    }
    // Orphan result with no call: keep it as an unknown tool call so nothing is lost.
    return toolCall({ name: name || 'unknown', args: '', ts, status: normStatus(status, isError, true), resultText, isError });
  }

  function addUsage({ ts = null, model = null, input = 0, cacheRead = 0, cacheWrite = 0, output = 0, reasoning = 0 }) {
    noteTs(ts);
    usage.push({
      seq: usage.length,
      ts: ts ?? lastEventTs ?? null,
      model: model || sessionMeta.model || null,
      input: Math.max(0, Math.trunc(Number(input) || 0)),
      cacheRead: Math.max(0, Math.trunc(Number(cacheRead) || 0)),
      cacheWrite: Math.max(0, Math.trunc(Number(cacheWrite) || 0)),
      output: Math.max(0, Math.trunc(Number(output) || 0)),
      reasoning: Math.max(0, Math.trunc(Number(reasoning) || 0)),
    });
  }

  function finish(extraMeta = {}) {
    setMeta(extraMeta);
    // Results whose tool call never appeared still belong in the archive.
    for (const [, pending] of pendingResults) {
      toolCall({
        name: pending.name || 'unknown',
        args: '',
        ts: pending.ts,
        status: pending.status,
        resultText: pending.resultText,
        isError: pending.isError,
      });
    }
    pendingResults.clear();
    const messages = [];
    const toolCalls = [];
    for (const ev of events) {
      if (ev.kind === 'message') {
        messages.push({ seq: ev.seq, ts: ev.ts, role: ev.role, text: ev.text });
      } else {
        toolCalls.push({
          seq: ev.seq,
          ts: ev.ts,
          name: ev.name,
          argsText: ev.argsText,
          status: ev.status,
          resultText: ev.resultText,
        });
      }
    }
    const fallbackTs = Date.now();
    const createdAt = sessionMeta.createdAt ?? (messages[0]?.ts ?? toolCalls[0]?.ts ?? usage[0]?.ts ?? fallbackTs);
    const lastTs = Math.max(
      sessionMeta.updatedAt ?? 0,
      messages[messages.length - 1]?.ts ?? 0,
      toolCalls[toolCalls.length - 1]?.ts ?? 0,
      usage[usage.length - 1]?.ts ?? 0,
    );
    const updatedAt = lastTs > 0 ? lastTs : createdAt;
    sessionMeta.createdAt = createdAt;
    sessionMeta.updatedAt = updatedAt;
    if (!sessionMeta.updatedAt || sessionMeta.updatedAt < createdAt) sessionMeta.updatedAt = createdAt;
    return {
      session: {
        nativeId: sessionMeta.nativeId,
        title: sessionMeta.title || null,
        cwd: sessionMeta.cwd || null,
        model: sessionMeta.model || null,
        createdAt,
        updatedAt: sessionMeta.updatedAt,
      },
      messages,
      toolCalls,
      usage,
    };
  }

  function hasContent() {
    return events.length > 0 || usage.length > 0;
  }

  return {
    message,
    toolCall,
    toolResult,
    usage: addUsage,
    addUsage,
    setMeta,
    noteTs,
    finish,
    hasContent,
    get meta() { return sessionMeta; },
    debug(ts) { return `${localTimestamp(ts)}`; },
  };
}


function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** Emit one normalized tool call from a variety of source shapes. */
export function applyToolCall(builder, raw, { ts = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  let holder = raw.toolCall ?? raw.tool_call ?? raw.ToolUse ?? raw.tool_use ?? raw.toolUse
    ?? raw.ToolCall ?? raw.functionCall ?? raw.function_call ?? raw.function;
  if (!holder || typeof holder !== 'object') holder = raw;
  let value = holder.value && typeof holder.value === 'object' ? holder.value : holder;
  if (value.function && typeof value.function === 'object') value = value.function;
  const name = firstDefined(value.name, raw.name, holder.name, raw.toolName, raw.tool_name, holder.toolName, holder.tool_name);
  let args = firstDefined(value.arguments, value.args, value.input, value.parameters,
    raw.arguments, raw.args, raw.input, raw.parameters);
  if (args === undefined && typeof value === 'string') args = value;
  const callId = firstDefined(
    holder !== raw ? firstDefined(holder.id, holder.callId, holder.call_id, holder.tool_call_id, holder.tool_use_id) : null,
    raw.id, raw.callId, raw.call_id, raw.toolCallId, raw.tool_call_id, raw.tool_use_id, raw.toolUseId,
    holder.id, holder.callId, holder.call_id, holder.tool_call_id, holder.tool_use_id,
    value.id, value.call_id,
  );
  if (!name && args === undefined) return null;
  return builder.toolCall({ name: name || 'unknown', args, callId, ts });
}

/** Emit one normalized tool result from a variety of source shapes. */
export function applyToolResult(builder, raw, { ts = null } = {}) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    return builder.toolResult({ callId: null, resultText: raw, isError: false, ts });
  }
  if (typeof raw !== 'object') return null;
  let holder = raw.toolResult ?? raw.tool_result ?? raw.ToolResult ?? raw.toolResponse
    ?? raw.tool_response ?? raw.functionResponse ?? raw.function_response ?? raw.functionResult ?? raw.function_result;
  if (!holder || typeof holder !== 'object') holder = raw;
  let value = holder.value && typeof holder.value === 'object' && holder.value !== holder ? holder.value : holder;
  const status = firstDefined(raw.status, holder.status, value.status, null);
  const explicitError = raw.is_error === true || raw.isError === true || raw.error === true
    || holder.is_error === true || holder.isError === true || holder.error === true
    || value.is_error === true || value.isError === true || value.error === true;
  const isError = explicitError || status === 'error' || status === 'failed'
    ? true
    : ((status === 'ok' || status === 'completed' || status === 'success') ? false : null);
  const candidateKeys = ['content', 'result', 'response', 'output', 'text'];
  let payload;
  for (const source of [raw, holder, value]) {
    for (const key of candidateKeys) {
      const candidate = source?.[key];
      if (candidate !== undefined && candidate !== null && candidate !== raw && candidate !== holder) {
        payload = candidate;
        break;
      }
    }
    if (payload !== undefined) break;
  }
  if (payload === undefined) payload = value;
  let resultText = contentText(payload);
  if (!resultText && typeof payload === 'string') resultText = payload;
  if (!resultText && payload && typeof payload === 'object') resultText = safeJson(payload);
  const callId = firstDefined(
    raw.tool_use_id, raw.tool_useId, raw.toolCallId, raw.tool_call_id, raw.call_id, raw.callId,
    holder.tool_use_id, holder.tool_call_id, holder.toolCallId, holder.call_id, holder.callId,
    raw.id, holder.id, value.id,
  );
  const name = firstDefined(raw.name, raw.tool_name, raw.toolName, holder.name, holder.tool_name, holder.toolName, value.name);
  return builder.toolResult({
    callId,
    name,
    resultText,
    isError,
    status: isError === true ? 'error' : (isError === false ? 'ok' : undefined),
    ts,
  });
}

/** Handle OpenAI-style tool_calls / function_call fields on a message object. */
export function applyToolCallsField(builder, obj, ts = null) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of ['tool_calls', 'toolCalls', 'tool_use', 'toolUses', 'toolCallsList']) {
    const list = obj[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === 'object') applyToolCall(builder, entry, { ts });
    }
  }
  for (const key of ['function_call', 'functionCall', 'tool_call', 'toolCall']) {
    const one = obj[key];
    if (one && typeof one === 'object' && !Array.isArray(one)) {
      applyToolCall(builder, { ...one, id: firstDefined(one.id, obj.tool_call_id, obj.toolCallId, obj.id) }, { ts });
    }
  }
}

/** Recognize any content block that represents a tool result (including functionResponse variants). */
export function isToolResultBlock(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const type = raw.type;
  return type === 'tool_result' || type === 'toolResult'
    || type === 'function_response' || type === 'functionResponse'
    || type === 'function_result' || type === 'functionResult'
    || type === 'toolResponse' || type === 'tool_response' || type === 'tool_result_error'
    || raw.ToolResult !== undefined || raw.tool_result !== undefined || raw.toolResult !== undefined
    || raw.toolResponse !== undefined || raw.tool_response !== undefined
    || raw.functionResponse !== undefined || raw.function_response !== undefined
    || raw.FunctionResponse !== undefined || raw.FunctionResult !== undefined
    || raw.functionResult !== undefined || raw.function_result !== undefined;
}

/**
 * Walk a content value / block array, emit any tool calls/results it contains,
 * and return the plain text portion (thinking blocks stay omitted).
 */
export function collectContent(blocks, builder, { ts = null } = {}) {
  const list = Array.isArray(blocks) ? blocks : (blocks === null || blocks === undefined ? [] : [blocks]);
  const texts = [];
  for (const raw of list) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'string') { texts.push(raw); continue; }
    const decoded = textFromBytes(raw);
    if (decoded !== null) { texts.push(decoded); continue; }
    if (typeof raw !== 'object') continue;
    if (typeof raw.Text === 'string') { texts.push(raw.Text); continue; }
    if (raw.Image !== undefined || raw.image !== undefined) { texts.push('<image omitted>'); continue; }
    const type = raw.type;
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof raw.text === 'string') texts.push(raw.text);
      continue;
    }
    if (type === 'thinking' || type === 'reasoning' || type === 'redacted_thinking' || type === 'thought') continue;
    if (type === 'image' || type === 'input_image' || type === 'image_url' || type === 'imageUrl') {
      texts.push('<image omitted>');
      continue;
    }
    if (type === 'binary' || type === 'file_binary') {
      const data = raw.data ?? raw.bytes ?? raw.buffer ?? raw.value;
      const byteCount = binaryByteLength(data);
      if (byteCount !== null) texts.push(binaryPlaceholder(byteCount));
      else if (typeof data === 'string' && data.length > 0) texts.push(binaryPlaceholder(Buffer.byteLength(data, 'base64')));
      else texts.push(binaryPlaceholder(0));
      continue;
    }
    const isCall = type === 'tool_use' || type === 'tool_call' || type === 'toolCall'
      || type === 'function_call' || type === 'functionCall'
      || type === 'toolRequest' || type === 'tool_request'
      || raw.toolCall !== undefined || raw.toolUse !== undefined || raw.ToolUse !== undefined || raw.ToolCall !== undefined
      || raw.tool_call !== undefined || raw.tool_use !== undefined
      || (raw.functionCall !== undefined && typeof raw.functionCall === 'object')
      || (raw.function_call !== undefined && typeof raw.function_call === 'object');
    if (isCall) {
      applyToolCall(builder, raw, { ts });
      continue;
    }
    if (isToolResultBlock(raw)) {
      applyToolResult(builder, raw, { ts });
      continue;
    }
    if (typeof raw.text === 'string') { texts.push(raw.text); continue; }
    if (raw.content !== undefined) {
      const nested = contentText(raw.content);
      if (nested) texts.push(nested);
    }
  }
  return texts.join('\n');
}

/** Filter out empty normalized sessions. */
export function finalizeSessions(list) {
  const out = [];
  for (const item of list) {
    if (!item) continue;
    if (item.messages.length === 0 && item.toolCalls.length === 0 && item.usage.length === 0) continue;
    out.push(item);
  }
  return out;
}
