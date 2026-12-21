import fs from 'node:fs';
import path from 'node:path';
import { createBuilder, ParseError } from './common.js';
import { readJson, toMs, walkFiles, exists, listDir, mtimeMs, shortHash } from '../util.js';

function cursorRoots(ctx) {
  const roots = [];
  const tokscaleDir = ctx.env.TOKSCALE_CONFIG_DIR
    ? path.resolve(ctx.env.TOKSCALE_CONFIG_DIR)
    : path.join(ctx.home, '.config', 'tokscale');
  roots.push(path.join(tokscaleDir, 'cursor-cache'));
  roots.push(path.join(ctx.home, '.cursor'));
  return roots;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function fileTag(item) {
  const base = path.basename(item.path, path.extname(item.path));
  return `${base}-${shortHash(path.resolve(item.path))}`;
}

function isUsageFile(name) {
  return /^usage([.-].*)?\.(json|csv)$/i.test(name);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

function parseCsvFile(item, builderFactory) {
  const text = fs.readFileSync(item.path, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new ParseError(`cursor usage csv ${path.basename(item.path)} has no rows`);
  const headers = parseCsvLine(lines[0]);
  const index = new Map(headers.map((h, i) => [h.toLowerCase(), i]));
  const col = (...names) => {
    for (const n of names) {
      const i = index.get(n.toLowerCase());
      if (i !== undefined) return i;
    }
    return -1;
  };
  const iDate = col('Date');
  const iModel = col('Model');
  const iKind = col('Kind');
  const iInWithCache = col('Input (w/ Cache Write)');
  const iInNoCache = col('Input (w/o Cache Write)');
  const iCacheRead = col('Cache Read');
  const iOutput = col('Output Tokens');
  if (iDate < 0 || iModel < 0) throw new ParseError(`cursor usage csv ${path.basename(item.path)} is missing Date/Model columns`);

  const groups = new Map();
  for (const line of lines.slice(1)) {
    const fields = parseCsvLine(line);
    const dateRaw = fields[iDate] ?? '';
    const model = (fields[iModel] || '').trim();
    if (!model) continue;
    const kind = iKind >= 0 ? (fields[iKind] || '').trim() : '';
    if (kind && /^(included|free|error)$/i.test(kind)) continue;
    const ts = toMs(dateRaw) ?? toMs(`${dateRaw}T00:00:00`) ?? mtimeMs(item.path);
    const dateKey = new Date(ts).toISOString().slice(0, 10);
    if (!groups.has(dateKey)) groups.set(dateKey, []);
    groups.get(dateKey).push({
      ts,
      model,
      input: iInNoCache >= 0 ? num(fields[iInNoCache]) : num(fields[iInWithCache]),
      cacheWrite: iInWithCache >= 0 ? num(fields[iInWithCache]) : 0,
      cacheRead: iCacheRead >= 0 ? num(fields[iCacheRead]) : 0,
      output: iOutput >= 0 ? num(fields[iOutput]) : 0,
    });
  }
  const sessions = [];
  const tag = fileTag(item);
  for (const [dateKey, rows] of [...groups.entries()].sort()) {
    const nativeId = `cursor-csv-${tag}-${dateKey}`;
    const builder = builderFactory(nativeId);
    builder.setMeta({ createdAt: rows[0].ts, updatedAt: rows[rows.length - 1].ts, model: rows[rows.length - 1].model });
    for (const r of rows) builder.addUsage({ ts: r.ts, model: r.model, input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output, reasoning: 0 });
    sessions.push(builder.finish({ nativeId }));
  }
  return sessions;
}

function parseJsonFile(item, builderFactory) {
  let data;
  try {
    data = readJson(item.path);
  } catch (err) {
    throw new ParseError(err.message);
  }
  let rows = null;
  if (data && !Array.isArray(data) && typeof data === 'object') {
    rows = data.usageEventsDisplay ?? data.events ?? data.usageEvents ?? null;
  } else if (Array.isArray(data)) {
    rows = data;
  }
  if (!Array.isArray(rows)) throw new ParseError(`cursor usage file ${path.basename(item.path)} has no usageEventsDisplay array`);

  // Cursor reports snapshots of the same event multiple times; keep the largest snapshot per identity.
  const byKey = new Map();
  const fallbackTs = mtimeMs(item.path);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    if (!model) continue;
    const tsRaw = row.timestamp;
    const ts = toMs(tsRaw) ?? fallbackTs;
    const conversationId = (typeof row.conversationId === 'string' && row.conversationId.trim()) ? row.conversationId.trim() : null;
    const tu = row.tokenUsage && typeof row.tokenUsage === 'object' ? row.tokenUsage : {};
    const usage = {
      ts,
      model,
      input: num(tu.inputTokens),
      output: num(tu.outputTokens),
      cacheRead: num(tu.cacheReadTokens),
      cacheWrite: num(tu.cacheWriteTokens),
    };
    const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (total === 0) continue;
    const id = row.id ?? row.eventId ?? row.usageEventId ?? null;
    const key = id !== null && id !== undefined
      ? `id:${id}`
      : `${conversationId || 'none'}|${ts}|${model}`;
    const prev = byKey.get(key);
    if (!prev || total > prev.total) {
      byKey.set(key, { conversationId, usage, total });
    }
  }
  if (byKey.size === 0) throw new ParseError(`cursor usage file ${path.basename(item.path)} has no usable events`);

  const groups = new Map();
  const tag = fileTag(item);
  for (const entry of byKey.values()) {
    const sid = entry.conversationId || `cursor-usage-${tag}-${new Date(entry.usage.ts).toISOString().slice(0, 10)}`;
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid).push(entry.usage);
  }
  const sessions = [];
  for (const [sid, list] of groups.entries()) {
    list.sort((a, b) => a.ts - b.ts);
    const builder = builderFactory(sid);
    builder.setMeta({ createdAt: list[0].ts, updatedAt: list[list.length - 1].ts, model: list[list.length - 1].model });
    for (const u of list) {
      builder.addUsage({ ts: u.ts, model: u.model, input: u.input, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output, reasoning: 0 });
    }
    sessions.push(builder.finish({ nativeId: sid }));
  }
  return sessions;
}

export default {
  id: 'cursor',
  label: 'Cursor IDE',

  async discover(ctx) {
    const items = [];
    for (const root of cursorRoots(ctx)) {
      if (!exists(root)) continue;
      for (const entry of listDir(root)) {
        if (!entry.isFile() || !isUsageFile(entry.name)) continue;
        const file = path.join(root, entry.name);
        if (items.some((i) => i.path === file)) continue;
        const nativeId = entry.name.replace(/\.(json|csv)$/i, '');
        items.push({ path: file, nativeId, sessionKey: null, kind: entry.name.endsWith('.csv') ? 'csv' : 'json' });
      }
    }
    return items.sort((a, b) => a.path.localeCompare(b.path));
  },

  async parse(item) {
    const factory = (nativeId) => createBuilder({ nativeId });
    if (item.path.toLowerCase().endsWith('.csv')) return parseCsvFile(item, factory);
    return parseJsonFile(item, factory);
  },
};
