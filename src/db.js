import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  no INTEGER,
  source TEXT NOT NULL,
  native_id TEXT NOT NULL,
  title TEXT,
  cwd TEXT,
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  file_path TEXT,
  file_size INTEGER,
  file_mtime_ns INTEGER,
  message_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ts INTEGER, role TEXT,
  text TEXT,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS tool_calls (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ts INTEGER, name TEXT,
  args_text TEXT,
  status TEXT,
  result_text TEXT,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(name);

CREATE TABLE IF NOT EXISTS usage (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ts INTEGER, model TEXT, source TEXT,
  input INTEGER DEFAULT 0,
  cache_read INTEGER DEFAULT 0,
  cache_write INTEGER DEFAULT 0,
  output INTEGER DEFAULT 0,
  reasoning INTEGER DEFAULT 0,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage(model, ts);

CREATE TABLE IF NOT EXISTS daily_model (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER,
  PRIMARY KEY (date, source, model)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS source_files (
  source TEXT NOT NULL,
  file_key TEXT NOT NULL,
  file_path TEXT,
  file_size INTEGER,
  file_mtime_ns INTEGER,
  session_native_ids TEXT,
  updated_at INTEGER,
  PRIMARY KEY (source, file_key)
);
`;

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  return db;
}

export function closeDb(db) {
  try { db.close(); } catch { /* already closed */ }
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function getSourceFileState(db, source, fileKey) {
  const stmt = db.prepare('SELECT * FROM source_files WHERE source = ? AND file_key = ?');
  stmt.setReadBigInts(true);
  const row = stmt.get(source, fileKey);
  if (!row) return null;
  let nativeIds = [];
  try {
    const parsed = JSON.parse(row.session_native_ids || '[]');
    if (Array.isArray(parsed)) nativeIds = parsed.map(String);
  } catch { nativeIds = []; }
  return {
    ...row,
    file_size: row.file_size === null || row.file_size === undefined ? null : Number(row.file_size),
    file_mtime_ns: row.file_mtime_ns === null || row.file_mtime_ns === undefined ? null : BigInt(row.file_mtime_ns),
    session_native_ids: nativeIds,
  };
}

export function upsertSourceFileState(db, { source, fileKey, filePath, fileSize, fileMtimeNs, nativeIds }) {
  db.prepare(`
    INSERT INTO source_files (source, file_key, file_path, file_size, file_mtime_ns, session_native_ids, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, file_key) DO UPDATE SET
      file_path = excluded.file_path,
      file_size = excluded.file_size,
      file_mtime_ns = excluded.file_mtime_ns,
      session_native_ids = excluded.session_native_ids,
      updated_at = excluded.updated_at
  `).run(
    source, String(fileKey), filePath ?? null, fileSize ?? null, fileMtimeNs ?? null,
    JSON.stringify([...new Set((nativeIds || []).map(String))]), Date.now(),
  );
}

export function deleteSourceFileState(db, source, fileKey) {
  db.prepare('DELETE FROM source_files WHERE source = ? AND file_key = ?').run(source, String(fileKey));
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
}

export function nextSessionNo(db) {
  const row = db.prepare('SELECT COALESCE(MAX(no), 0) AS m FROM sessions').get();
  return Number(row.m) + 1;
}

/** Read one sessions row with mtime as BigInt. */
export function getSessionRow(db, id) {
  const stmt = db.prepare('SELECT * FROM sessions WHERE id = ?');
  stmt.setReadBigInts(true);
  const row = stmt.get(id);
  if (!row) return null;
  return { ...row, file_size: row.file_size === null ? null : Number(row.file_size), file_mtime_ns: row.file_mtime_ns === null ? null : BigInt(row.file_mtime_ns) };
}

export function listSessionRows(db, source = null) {
  const stmt = source
    ? db.prepare('SELECT * FROM sessions WHERE source = ?')
    : db.prepare('SELECT * FROM sessions');
  if (source) stmt.setReadBigInts(true); else stmt.setReadBigInts(true);
  const rows = source ? stmt.all(source) : stmt.all();
  return rows.map((row) => ({
    ...row,
    file_size: row.file_size === null ? null : Number(row.file_size),
    file_mtime_ns: row.file_mtime_ns === null ? null : BigInt(row.file_mtime_ns),
  }));
}

export function loadSessionContent(db, sessionId) {
  const messages = db.prepare('SELECT seq, ts, role, text FROM messages WHERE session_id = ? ORDER BY seq').all(sessionId);
  const toolCalls = db.prepare('SELECT seq, ts, name, args_text, status, result_text FROM tool_calls WHERE session_id = ? ORDER BY seq').all(sessionId)
    .map((r) => ({ seq: r.seq, ts: r.ts, name: r.name, argsText: r.args_text, status: r.status, resultText: r.result_text }));
  const usage = db.prepare('SELECT seq, ts, model, source, input, cache_read, cache_write, output, reasoning FROM usage WHERE session_id = ? ORDER BY seq').all(sessionId)
    .map((r) => ({
      seq: r.seq, ts: r.ts, model: r.model, source: r.source,
      input: r.input, cacheRead: r.cache_read, cacheWrite: r.cache_write, output: r.output, reasoning: r.reasoning,
    }));
  return {
    messages: messages.map((r) => ({ seq: r.seq, ts: r.ts, role: r.role, text: r.text })),
    toolCalls,
    usage,
  };
}

export function deleteSessionContent(db, sessionId) {
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
}

export function deleteSessionRow(db, sessionId) {
  deleteSessionContent(db, sessionId);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function upsertSession(db, record) {
  db.prepare(`
    INSERT INTO sessions (id, no, source, native_id, title, cwd, model, created_at, updated_at, file_path, file_size, file_mtime_ns, message_count, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      native_id = excluded.native_id,
      title = excluded.title,
      cwd = excluded.cwd,
      model = excluded.model,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      file_path = excluded.file_path,
      file_size = excluded.file_size,
      file_mtime_ns = excluded.file_mtime_ns,
      message_count = excluded.message_count,
      status = excluded.status
  `).run(
    record.id, record.no ?? null, record.source, record.nativeId, record.title ?? null, record.cwd ?? null,
    record.model ?? null, record.createdAt, record.updatedAt ?? null, record.filePath ?? null,
    record.fileSize ?? null, record.fileMtimeNs ?? null, record.messageCount ?? 0, record.status ?? 'ok',
  );
}

export function setSessionStatus(db, id, status, extra = {}) {
  const current = getSessionRow(db, id);
  if (!current) return false;
  upsertSession(db, {
    id: current.id,
    no: current.no,
    source: current.source,
    nativeId: current.native_id,
    title: extra.title !== undefined ? extra.title : current.title,
    cwd: extra.cwd !== undefined ? extra.cwd : current.cwd,
    model: extra.model !== undefined ? extra.model : current.model,
    createdAt: current.created_at,
    updatedAt: extra.updatedAt !== undefined ? extra.updatedAt : current.updated_at,
    filePath: extra.filePath !== undefined ? extra.filePath : current.file_path,
    fileSize: extra.fileSize !== undefined ? extra.fileSize : current.file_size,
    fileMtimeNs: extra.fileMtimeNs !== undefined ? extra.fileMtimeNs : current.file_mtime_ns,
    messageCount: extra.messageCount !== undefined ? extra.messageCount : current.message_count,
    status,
  });
  return true;
}

/**
 * Recompute daily_model entirely from usage (local-timezone date buckets).
 * Returns the number of rows written.
 */
export function rebuildDailyModel(db) {
  const rows = db.prepare(`
    SELECT ts, source, model, input, cache_read, cache_write, output
    FROM usage
  `).all();
  const buckets = new Map();
  for (const row of rows) {
    if (!row.ts) continue;
    const date = dateInLocalTimezone(Number(row.ts));
    const key = `${date}\u0000${row.source || ''}\u0000${row.model || ''}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { date, source: row.source || '', model: row.model || '', calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0 };
      buckets.set(key, bucket);
    }
    bucket.calls += 1;
    bucket.input += Number(row.input) || 0;
    bucket.cache_read += Number(row.cache_read) || 0;
    bucket.cache_write += Number(row.cache_write) || 0;
    bucket.output += Number(row.output) || 0;
  }
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM daily_model');
    const insert = db.prepare(`
      INSERT INTO daily_model (date, source, model, calls, input, cache_read, cache_write, output)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const b of buckets.values()) {
      insert.run(b.date, b.source, b.model, b.calls, b.input, b.cache_read, b.cache_write, b.output);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return buckets.size;
}

function dateInLocalTimezone(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
