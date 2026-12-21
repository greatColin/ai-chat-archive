import { costOf, readPricing, normalizePricing, savePricing } from './pricing.js';
import { localDate, localDateBounds, localTimestamp } from './util.js';

const DELEGATE_TOOLS = ['delegate_task', 'Task', 'subagent', 'subagent_fork', 'spawn_agent'];
const DELEGATE_SQL_LIST = DELEGATE_TOOLS.map((t) => `'${t}'`).join(',');

function parseDateParam(value, endOfDay) {
  if (value === null || value === undefined || value === '') return null;
  const str = String(value).trim();
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return n > 1e11 ? n : n * 1000;
  }
  const bounds = localDateBounds(str, endOfDay);
  if (bounds !== null) return bounds;
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseWindow(params = {}) {
  const get = (key) => {
    if (typeof params.get === 'function') return params.get(key);
    const v = params[key];
    if (Array.isArray(v)) return v[0];
    return v;
  };
  const getAll = (key) => {
    if (typeof params.getAll === 'function') return params.getAll(key);
    const v = params[key];
    if (v === undefined || v === null) return [];
    return Array.isArray(v) ? v : [v];
  };
  const from = parseDateParam(get('from'), false);
  const to = parseDateParam(get('to'), true);
  let sources = [];
  for (const raw of getAll('sources').concat(getAll('source'))) {
    for (const part of String(raw).split(',')) {
      const trimmed = part.trim();
      if (trimmed && !sources.includes(trimmed)) sources.push(trimmed);
    }
  }
  const model = get('model') ? String(get('model')) : null;
  const granularityRaw = get('granularity') ? String(get('granularity')) : 'auto';
  const granularity = ['auto', 'hour', 'day'].includes(granularityRaw) ? granularityRaw : 'auto';
  return { from, to, sources, model, granularity };
}

function whereClause(window, alias = 'u') {
  const clauses = [];
  const params = [];
  if (window.from !== null && window.from !== undefined) {
    clauses.push(`${alias}.ts >= ?`);
    params.push(window.from);
  }
  if (window.to !== null && window.to !== undefined) {
    clauses.push(`${alias}.ts <= ?`);
    params.push(window.to);
  }
  if (window.sources && window.sources.length > 0) {
    clauses.push(`${alias}.source IN (${window.sources.map(() => '?').join(',')})`);
    params.push(...window.sources);
  }
  if (window.model) {
    clauses.push(`${alias}.model = ?`);
    params.push(window.model);
  }
  return { clause: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function loadUsageRows(db, window = {}) {
  const { clause, params } = whereClause(window);
  const rows = db.prepare(`
    SELECT session_id, ts, model, source, input, cache_read, cache_write, output, reasoning
    FROM usage u ${clause} ORDER BY ts
  `).all(...params);
  return rows.map((r) => ({
    sessionId: r.session_id,
    ts: Number(r.ts) || 0,
    model: r.model || '',
    source: r.source || '',
    input: Number(r.input) || 0,
    cacheRead: Number(r.cache_read) || 0,
    cacheWrite: Number(r.cache_write) || 0,
    output: Number(r.output) || 0,
    reasoning: Number(r.reasoning) || 0,
  }));
}

function emptyTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, tokens: 0, calls: 0, cost: 0, grossCost: 0, unpricedCalls: 0 };
}

function addRowToTotals(totals, row, models) {
  totals.input += row.input;
  totals.output += row.output;
  totals.cacheRead += row.cacheRead;
  totals.cacheWrite += row.cacheWrite;
  totals.reasoning += row.reasoning;
  totals.tokens += row.input + row.output + row.cacheRead + row.cacheWrite;
  totals.calls += 1;
  const priced = costOf(models, row.model, {
    input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite,
  });
  if (priced) {
    totals.cost += priced.cost;
    totals.grossCost += priced.costOriginal;
  } else {
    totals.unpricedCalls += 1;
  }
}

function finalizeTotals(totals) {
  const denom = totals.input + totals.cacheWrite + totals.cacheRead;
  totals.cacheHitRate = denom > 0 ? totals.cacheRead / denom : 0;
  totals.priced = totals.unpricedCalls === 0;
  return totals;
}

function bucketStart(ts, unit) {
  const d = new Date(ts);
  if (unit === 'hour') {
    d.setMinutes(0, 0, 0);
  } else {
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function nextBucket(ts, unit) {
  const d = new Date(ts);
  if (unit === 'hour') d.setHours(d.getHours() + 1);
  else d.setDate(d.getDate() + 1);
  return d.getTime();
}

function bucketKey(ts, unit) {
  if (unit === 'hour') {
    const d = new Date(ts);
    return `${localDate(ts)} ${String(d.getHours()).padStart(2, '0')}:00`;
  }
  return localDate(ts);
}

function chooseUnit(granularity, spanMs) {
  if (granularity === 'hour' || granularity === 'day') return granularity;
  return spanMs > 2 * 24 * 3600_000 ? 'day' : 'hour';
}

export function computeBuckets(rows, window, { granularity = 'auto', now = Date.now(), modelFilter = null } = {}) {
  const filtered = modelFilter ? rows.filter((r) => r.model === modelFilter) : rows;
  let minTs = null;
  let maxTs = null;
  for (const r of rows) {
    if (!r.ts) continue;
    if (minTs === null || r.ts < minTs) minTs = r.ts;
    if (maxTs === null || r.ts > maxTs) maxTs = r.ts;
  }
  const fromProvided = window.from !== null && window.from !== undefined;
  const toProvided = window.to !== null && window.to !== undefined;
  const startBase = fromProvided ? window.from : (minTs !== null ? minTs : null);
  const endBase = toProvided ? window.to : (maxTs !== null ? maxTs : (fromProvided ? Math.max(now, window.from) : null));
  if (startBase === null || endBase === null) return { unit: granularity === 'hour' ? 'hour' : 'day', buckets: [] };
  const span = Math.max(0, endBase - startBase);
  const unit = chooseUnit(granularity, span);
  let start = bucketStart(startBase, unit);
  let end = bucketStart(endBase, unit);
  const maxBuckets = unit === 'hour' ? 744 : 3660;
  let count = 0;
  const starts = [];
  for (let t = start; t <= end; t = nextBucket(t, unit)) {
    starts.push(t);
    count += 1;
    if (count > 200000) break; // safety valve
  }
  if (starts.length > maxBuckets) starts.splice(0, starts.length - maxBuckets);
  const map = new Map(starts.map((t) => [t, {
    ts: t, key: bucketKey(t, unit), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, cost: 0, grossCost: 0,
  }]));
  // Re-read bucket range after trimming.
  const first = starts[0];
  const last = starts[starts.length - 1];
  for (const r of filtered) {
    if (!r.ts) continue;
    if (r.ts < first || r.ts > last + (unit === 'hour' ? 3600_000 : 86400_000)) continue;
    const b = bucketStart(r.ts, unit);
    const bucket = map.get(b);
    if (!bucket) continue;
    bucket.input += r.input;
    bucket.output += r.output;
    bucket.cacheRead += r.cacheRead;
    bucket.cacheWrite += r.cacheWrite;
    bucket.calls += 1;
  }
  return { unit, buckets: starts.map((t) => map.get(t)) };
}

export function pricingContext(pricingPath) {
  const { pricing, error } = readPricing(pricingPath);
  return { pricing, error };
}

export function getOverview(db, params, pricingPath) {
  const window = parseWindow(params);
  const { pricing, error } = pricingContext(pricingPath);
  const rows = loadUsageRows(db, window);
  const totals = emptyTotals();
  for (const row of rows) addRowToTotals(totals, row, pricing.models);
  finalizeTotals(totals);
  const { unit, buckets } = computeBuckets(rows, window, { granularity: window.granularity });
  // Fill bucket costs from model-level costs.
  const byBucket = new Map(buckets.map((b) => [b.ts, b]));
  for (const row of rows) {
    if (!row.ts) continue;
    const b = bucketStart(row.ts, unit);
    const bucket = byBucket.get(b);
    if (!bucket) continue;
    const priced = costOf(pricing.models, row.model, row);
    if (priced) {
      bucket.cost += priced.cost;
      bucket.grossCost += priced.costOriginal;
    }
  }
  return {
    from: window.from,
    to: window.to,
    sources: window.sources,
    granularity: unit,
    currency: pricing.currency,
    pricingError: error,
    totals,
    buckets,
  };
}

export function getModels(db, params, pricingPath) {
  const window = parseWindow(params);
  const { pricing, error } = pricingContext(pricingPath);
  const rows = loadUsageRows(db, window);
  const groups = new Map();
  let totalTokens = 0;
  for (const row of rows) {
    const key = row.model || '';
    if (!groups.has(key)) {
      groups.set(key, {
        model: key, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, tokens: 0, calls: 0,
        cost: 0, grossCost: 0, priced: false, multiplier: null,
      });
    }
    const g = groups.get(key);
    g.input += row.input;
    g.output += row.output;
    g.cacheRead += row.cacheRead;
    g.cacheWrite += row.cacheWrite;
    g.reasoning += row.reasoning;
    const t = row.input + row.output + row.cacheRead + row.cacheWrite;
    g.tokens += t;
    g.calls += 1;
    totalTokens += t;
    const priced = costOf(pricing.models, row.model, row);
    if (priced) {
      g.cost += priced.cost;
      g.grossCost += priced.costOriginal;
      g.multiplier = priced.multiplier;
    }
  }
  const list = [...groups.values()].map((g) => {
    const price = pricing.models[g.model];
    const priced = Boolean(price);
    return {
      ...g,
      priced,
      cost: priced ? g.cost : null,
      grossCost: priced ? g.grossCost : null,
      multiplier: priced ? (price.multiplier ?? 1) : null,
      share: totalTokens > 0 ? g.tokens / totalTokens : 0,
    };
  });
  list.sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
  return { currency: pricing.currency, pricingError: error, models: list, totalTokens };
}

export function getModelTrend(db, params, pricingPath) {
  const window = parseWindow(params);
  const { pricing } = pricingContext(pricingPath);
  let model = window.model;
  if (!model) {
    const models = getModels(db, params, pricingPath).models;
    model = models[0]?.model || '';
  }
  const rows = loadUsageRows(db, { ...window, model: model || null });
  if (!model && rows.length > 0) {
    // Model '' fallback: filter rows with empty model.
    const emptyRows = rows.filter((r) => r.model === '');
    const { unit, buckets } = computeBuckets(emptyRows, window, { granularity: window.granularity });
    return { model: '', granularity: unit, buckets };
  }
  const { unit, buckets } = computeBuckets(rows, window, { granularity: window.granularity });
  const byBucket = new Map(buckets.map((b) => [b.ts, b]));
  for (const row of rows) {
    const bucket = byBucket.get(bucketStart(row.ts, unit));
    if (!bucket) continue;
    const priced = costOf(pricing.models, row.model, row);
    if (priced) {
      bucket.cost += priced.cost;
      bucket.grossCost += priced.costOriginal;
    }
  }
  return { model: model || '', granularity: unit, buckets };
}

export function getBreakdown(db, params, pricingPath) {
  const window = parseWindow(params);
  const { pricing, error } = pricingContext(pricingPath);
  const rows = loadUsageRows(db, window);
  const groups = new Map();
  for (const row of rows) {
    if (!row.ts) continue;
    const date = localDate(row.ts);
    const key = `${date}\u0000${row.source}\u0000${row.model}`;
    if (!groups.has(key)) {
      groups.set(key, {
        date, source: row.source, model: row.model, calls: 0, input: 0, cacheRead: 0, cacheWrite: 0,
        output: 0, reasoning: 0, cost: 0, grossCost: 0, priced: true,
      });
    }
    const g = groups.get(key);
    g.calls += 1;
    g.input += row.input;
    g.cacheRead += row.cacheRead;
    g.cacheWrite += row.cacheWrite;
    g.output += row.output;
    g.reasoning += row.reasoning;
    const priced = costOf(pricing.models, row.model, row);
    if (priced) {
      g.cost += priced.cost;
      g.grossCost += priced.costOriginal;
    } else {
      g.priced = false;
    }
  }
  const list = [...groups.values()].map((g) => ({
    ...g,
    cost: g.priced ? g.cost : null,
    grossCost: g.priced ? g.grossCost : null,
  }));
  list.sort((a, b) => b.date.localeCompare(a.date) || a.source.localeCompare(b.source) || a.model.localeCompare(b.model));
  return { currency: pricing.currency, pricingError: error, rows: list };
}

export function getPricing(db, pricingPath) {
  const { pricing, error } = readPricing(pricingPath);
  const known = new Set(Object.keys(pricing.models));
  let unpriced = [];
  try {
    unpriced = db.prepare("SELECT DISTINCT model FROM usage WHERE model IS NOT NULL AND model <> '' ORDER BY model").all()
      .map((r) => r.model)
      .filter((m) => !known.has(m));
  } catch { /* empty db */ }
  return { currency: pricing.currency, models: pricing.models, unpriced, error };
}

export function updatePricing(db, pricingPath, raw) {
  const { pricing, error } = normalizePricing(raw);
  if (pricing === null) return { ok: false, error };
  savePricing(pricingPath, pricing);
  return { ok: true, ...getPricing(db, pricingPath) };
}

function normalizeText(text) {
  return String(text || '').trim();
}

function matchesPrompt(argsText, childText) {
  if (!argsText || !childText) return false;
  const text = normalizeText(childText);
  if (text.length <= 20) return false;
  if (argsText.includes(text)) return true;
  if (text.length > 60 && argsText.includes(text.slice(0, 60))) return true;
  return false;
}

/** Find candidate parent sessions for a child session at query time (no relation table). */
export function findParents(db, childSessionId) {
  const childMsgs = db.prepare("SELECT seq, ts, text FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ts").all(childSessionId);
  const parents = new Map();
  for (const msg of childMsgs) {
    const text = normalizeText(msg.text);
    if (text.length <= 20 || !msg.ts) continue;
    const windowStart = msg.ts - 86400000;
    const candidates = db.prepare(`
      SELECT t.session_id, t.name, t.seq, t.ts, t.args_text, s.title, s.source, s.created_at
      FROM tool_calls t
      LEFT JOIN sessions s ON s.id = t.session_id
      WHERE t.name IN (${DELEGATE_SQL_LIST})
        AND t.session_id != ?
        AND t.ts <= ? AND t.ts > ?
      ORDER BY t.ts DESC
    `).all(childSessionId, msg.ts, windowStart);
    for (const cand of candidates) {
      if (!matchesPrompt(cand.args_text, text)) continue;
      const delta = msg.ts - cand.ts;
      const prev = parents.get(cand.session_id);
      if (!prev || delta < prev.delta) {
        parents.set(cand.session_id, {
          sessionId: cand.session_id,
          title: cand.title || null,
          source: cand.source || null,
          toolName: cand.name || null,
          toolSeq: cand.seq,
          toolTs: cand.ts,
          matchedChars: Math.min(text.length, 60),
          deltaMs: delta,
        });
      }
    }
  }
  return [...parents.values()].sort((a, b) => a.deltaMs - b.deltaMs);
}

/** Find child sessions created by a parent's delegation tool calls. */
export function findChildren(db, parentSessionId) {
  const calls = db.prepare(`
    SELECT seq, ts, name, args_text FROM tool_calls
    WHERE session_id = ? AND name IN (${DELEGATE_SQL_LIST})
  `).all(parentSessionId);
  const children = new Map();
  for (const call of calls) {
    if (!call.ts || !call.args_text) continue;
    const rows = db.prepare(`
      SELECT c.session_id, c.ts, c.text, s.title, s.source
      FROM messages c
      LEFT JOIN sessions s ON s.id = c.session_id
      WHERE c.role = 'user'
        AND c.session_id != ?
        AND c.ts >= ? AND c.ts < ?
        AND length(c.text) > 20
      ORDER BY c.ts ASC
    `).all(parentSessionId, call.ts, call.ts + 86400000);
    for (const row of rows) {
      if (!matchesPrompt(call.args_text, row.text)) continue;
      const prev = children.get(row.session_id);
      const delta = row.ts - call.ts;
      if (!prev || delta < prev.deltaMs) {
        children.set(row.session_id, {
          sessionId: row.session_id,
          title: row.title || null,
          source: row.source || null,
          toolName: call.name,
          toolSeq: call.seq,
          toolTs: call.ts,
          matchedChars: Math.min(normalizeText(row.text).length, 60),
          deltaMs: delta,
        });
      }
    }
  }
  return [...children.values()].sort((a, b) => a.deltaMs - b.deltaMs);
}

export function getRelations(db, sessionId) {
  const parents = findParents(db, sessionId);
  const children = findChildren(db, sessionId);
  return { sessionId, parents, children };
}

export function getSessionInfo(db, sessionId) {
  const row = db.prepare('SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, message_count, status FROM sessions WHERE id = ?').get(sessionId);
  if (!row) return null;
  return {
    id: row.id, no: row.no, source: row.source, nativeId: row.native_id, title: row.title, cwd: row.cwd,
    model: row.model, createdAt: row.created_at, updatedAt: row.updated_at, filePath: row.file_path,
    messageCount: row.message_count, status: row.status,
  };
}

export function getSessions(db, { sources = [], limit = 100, search = '' } = {}) {
  const clauses = [];
  const params = [];
  if (sources.length > 0) {
    clauses.push(`source IN (${sources.map(() => '?').join(',')})`);
    params.push(...sources);
  }
  if (search) {
    clauses.push('(title LIKE ? OR native_id LIKE ? OR id LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, message_count, status
    FROM sessions ${where} ORDER BY COALESCE(updated_at, created_at) DESC LIMIT ?
  `).all(...params, Number(limit) || 100);
  return rows.map((row) => ({
    id: row.id, no: row.no, source: row.source, nativeId: row.native_id, title: row.title, cwd: row.cwd,
    model: row.model, createdAt: row.created_at, updatedAt: row.updated_at, filePath: row.file_path,
    messageCount: row.message_count, status: row.status,
  }));
}

export function formatLocal(ts) {
  return localTimestamp(ts);
}
