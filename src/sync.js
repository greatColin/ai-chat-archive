import fs from 'node:fs';
import path from 'node:path';
import { ensureArchiveDirs, sourceContext } from './config.js';
import {
  openDb, closeDb, getSessionRow, listSessionRows, loadSessionContent,
  deleteSessionContent, deleteSessionRow, upsertSession, setSessionStatus,
  nextSessionNo, rebuildDailyModel, setMeta,
  getSourceFileState, upsertSourceFileState, deleteSourceFileState,
} from './db.js';
import { renderSessionBody, renderAppendBlocks, sessionRelPath, writeFileAtomic, appendToFile } from './md.js';
import { readPricing } from './pricing.js';
import adaptersDefault from './adapters/index.js';
import { statSafe, shortHash } from './util.js';

function normMessageRow(m) {
  return { seq: Number(m.seq), ts: m.ts === null || m.ts === undefined ? null : Number(m.ts), role: m.role || null, text: m.text ?? '' };
}

function normToolRow(t) {
  return {
    seq: Number(t.seq),
    ts: t.ts === null || t.ts === undefined ? null : Number(t.ts),
    name: t.name || 'unknown',
    argsText: t.argsText ?? '',
    status: t.status || 'unknown',
    resultText: t.resultText ?? null,
  };
}

function normUsageRow(u) {
  return {
    seq: Number(u.seq),
    ts: u.ts === null || u.ts === undefined ? null : Number(u.ts),
    model: u.model || null,
    input: Number(u.input) || 0,
    cacheRead: Number(u.cacheRead) || 0,
    cacheWrite: Number(u.cacheWrite) || 0,
    output: Number(u.output) || 0,
    reasoning: Number(u.reasoning) || 0,
  };
}

function rowKey(row) {
  if (row.text !== undefined) return JSON.stringify([row.seq, row.ts, row.role, row.text]);
  if (row.argsText !== undefined) return JSON.stringify([row.seq, row.ts, row.name, row.argsText, row.status, row.resultText]);
  return JSON.stringify([row.seq, row.ts, row.model, row.input, row.cacheRead, row.cacheWrite, row.output, row.reasoning]);
}

function prefixEqual(oldRows, newRows) {
  if (oldRows.length > newRows.length) return false;
  for (let i = 0; i < oldRows.length; i += 1) {
    if (rowKey(oldRows[i]) !== rowKey(newRows[i])) return false;
  }
  return true;
}

function exactEqual(oldRows, newRows) {
  if (oldRows.length !== newRows.length) return false;
  return prefixEqual(oldRows, newRows);
}

function withTx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function insertMessages(db, sessionId, messages) {
  const stmt = db.prepare('INSERT OR REPLACE INTO messages (session_id, seq, ts, role, text) VALUES (?, ?, ?, ?, ?)');
  for (const m of messages) stmt.run(sessionId, m.seq, m.ts ?? null, m.role ?? null, m.text ?? '');
}

function insertToolCalls(db, sessionId, toolCalls) {
  const stmt = db.prepare('INSERT OR REPLACE INTO tool_calls (session_id, seq, ts, name, args_text, status, result_text) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const t of toolCalls) {
    stmt.run(sessionId, t.seq, t.ts ?? null, t.name ?? null, t.argsText ?? '', t.status ?? 'unknown', t.resultText ?? null);
  }
}

function insertUsage(db, sessionId, source, usage) {
  const stmt = db.prepare('INSERT OR REPLACE INTO usage (session_id, seq, ts, model, source, input, cache_read, cache_write, output, reasoning) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const u of usage) {
    stmt.run(sessionId, u.seq, u.ts ?? null, u.model ?? null, source, u.input ?? 0, u.cacheRead ?? 0, u.cacheWrite ?? 0, u.output ?? 0, u.reasoning ?? 0);
  }
}

function countBySource(db, source) {
  const row = db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE source = ?').get(source);
  return Number(row?.c || 0);
}

function deleteUsageRows(db, sessionId) {
  db.prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
}

/** Stable file identity for an item; null sessionKey items get a path-hash suffix to avoid collisions. */
function itemFileKey(item) {
  const rawKey = item.sessionKey !== undefined && item.sessionKey !== null && String(item.sessionKey).trim() !== ''
    ? String(item.sessionKey)
    : null;
  if (rawKey !== null) return rawKey;
  const base = item.nativeId ? String(item.nativeId) : (item.path ? path.basename(item.path) : 'file');
  return `${base}~${shortHash(path.resolve(String(item.path || base)))}`;
}

function resolvedCreatedAt(session) {
  return Number.isFinite(session?.createdAt) && session.createdAt > 0 ? session.createdAt : Date.now();
}

/**
 * Incrementally scan sources and update the archive (md files + SQLite index).
 * Returns a summary object.
 */
export async function sync(options = {}) {
  const env = options.env || process.env;
  const onlySource = options.source || null;
  const rebuild = Boolean(options.rebuild);
  const log = options.log || ((msg) => process.stderr.write(`${msg}\n`));
  const adapterList = options.adapters || adaptersDefault;
  const startedAt = Date.now();
  const paths = ensureArchiveDirs(env);
  const db = openDb(paths.dbPath);
  readPricing(paths.pricingPath); // seed pricing.json on first use
  const ctx = sourceContext(env);

  const summary = {
    startedAt,
    source: onlySource,
    rebuild,
    discovered: 0,
    skipped: 0,
    created: 0,
    appended: 0,
    rewritten: 0,
    unchanged: 0,
    errors: 0,
    missing: 0,
    processed: 0,
    sources: {},
    errorMessages: [],
  };

  const logSyncError = (adapter, label, err) => {
    summary.errors += 1;
    const msg = `[${adapter.id}] sync error (${label}): ${err.message}`;
    summary.errorMessages.push(msg);
    log(msg);
  };

  const markRowError = (adapter, nativeId) => {
    const id = `${adapter.id}:${nativeId}`;
    const existing = getSessionRow(db, id);
    if (!existing) return null;
    if (existing.status !== 'error') setSessionStatus(db, id, 'error');
    return existing;
  };

  const markError = (adapter, info, err) => {
    logSyncError(adapter, info.label || path.basename(info.path || 'unknown'), err);
    try {
      const id = `${adapter.id}:${info.recordNativeId}`;
      const stat = info.path ? statSafe(info.path) : null;
      const fileSize = info.fileSize !== undefined ? info.fileSize : (stat ? Number(stat.size) : null);
      const fileMtimeNs = info.fileMtimeNs !== undefined ? info.fileMtimeNs : (stat ? stat.mtimeNs : null);
      const existing = getSessionRow(db, id);
      if (existing) {
        setSessionStatus(db, id, 'error');
      } else {
        upsertSession(db, {
          id,
          no: nextSessionNo(db),
          source: adapter.id,
          nativeId: String(info.recordNativeId),
          title: null,
          cwd: null,
          model: null,
          createdAt: Date.now(),
          updatedAt: null,
          filePath: null,
          fileSize,
          fileMtimeNs,
          messageCount: 0,
          status: 'error',
        });
      }
    } catch (dbErr) {
      log(`[${adapter.id}] could not record error status: ${dbErr.message}`);
    }
  };

  const upsertRecord = (id, source, result, meta, existing) => {
    const session = result.session;
    const createdAt = resolvedCreatedAt(session);
    const updatedAt = Number.isFinite(session.updatedAt) && session.updatedAt > 0 ? session.updatedAt : createdAt;
    const relPath = sessionRelPath(source, { ...session, createdAt });
    const no = existing?.no ?? nextSessionNo(db);
    upsertSession(db, {
      id,
      no,
      source,
      nativeId: String(session.nativeId),
      title: session.title ?? null,
      cwd: session.cwd ?? null,
      model: session.model ?? null,
      createdAt,
      updatedAt,
      filePath: relPath,
      fileSize: meta.fileSize,
      fileMtimeNs: meta.fileMtimeNs,
      messageCount: result.messages.length,
      status: 'ok',
    });
    return relPath;
  };

  for (const adapter of adapterList) {
    if (onlySource && adapter.id !== onlySource) continue;
    const sourceSummary = { discovered: 0, skipped: 0, created: 0, appended: 0, rewritten: 0, unchanged: 0, errors: 0, missing: 0, sessions: 0 };
    summary.sources[adapter.id] = sourceSummary;

    let items;
    try {
      items = await adapter.discover(ctx);
      if (!Array.isArray(items)) items = [];
    } catch (err) {
      summary.errors += 1;
      sourceSummary.errors += 1;
      const msg = `[${adapter.id}] discover error: ${err.message}`;
      summary.errorMessages.push(msg);
      log(msg);
      continue; // discovery failure does not mark existing sessions missing
    }
    sourceSummary.discovered = items.length;
    summary.discovered += items.length;

    const existingRows = listSessionRows(db, adapter.id);
    const byNativeId = new Map(existingRows.map((r) => [String(r.native_id), r]));
    const touched = new Set();

    for (const item of items) {
      if (!item || !item.path) continue;
      const statPaths = Array.isArray(item.extraPaths) && item.extraPaths.length > 0 ? [item.path, ...item.extraPaths] : [item.path];
      let fileSize = 0;
      let fileMtimeNs = null;
      for (const p of statPaths) {
        const st = statSafe(p);
        if (!st) continue;
        fileSize += Number(st.size);
        if (fileMtimeNs === null || st.mtimeNs > fileMtimeNs) fileMtimeNs = st.mtimeNs;
      }
      if (fileMtimeNs === null) fileSize = null;
      const rawKey = item.sessionKey !== undefined && item.sessionKey !== null && String(item.sessionKey).trim() !== ''
        ? String(item.sessionKey)
        : null;
      const itemKey = itemFileKey(item);
      const existingHint = rawKey !== null ? byNativeId.get(rawKey) : null;
      const fileState = getSourceFileState(db, adapter.id, itemKey);
      const priorNativeIds = fileState ? fileState.session_native_ids : [];

      // File-level skip: works for single- and multi-session items, including null sessionKey sources.
      if (!rebuild) {
        const state = fileState;
        const sameStat = state && state.file_size !== null && fileSize !== null
          && state.file_size === fileSize
          && state.file_mtime_ns !== null && fileMtimeNs !== null
          && state.file_mtime_ns === fileMtimeNs;
        if (sameStat && state.session_native_ids.length > 0) {
          let allOk = true;
          for (const nid of state.session_native_ids) {
            const row = getSessionRow(db, `${adapter.id}:${nid}`);
            if (!row || row.status !== 'ok' || !row.file_path || !fs.existsSync(path.join(paths.home, row.file_path))) {
              allOk = false;
              break;
            }
          }
          if (allOk) {
            for (const nid of state.session_native_ids) touched.add(nid);
            sourceSummary.skipped += 1;
            summary.skipped += 1;
            continue;
          }
        }
      }

      if (
        !rebuild && existingHint &&
        existingHint.status === 'ok' &&
        existingHint.file_size === fileSize &&
        existingHint.file_mtime_ns === fileMtimeNs &&
        existingHint.file_path &&
        fs.existsSync(path.join(paths.home, existingHint.file_path))
      ) {
        sourceSummary.skipped += 1;
        summary.skipped += 1;
        touched.add(rawKey);
        try {
          upsertSourceFileState(db, {
            source: adapter.id, fileKey: itemKey, filePath: item.path,
            fileSize, fileMtimeNs, nativeIds: [String(existingHint.native_id)],
          });
        } catch { /* file state is an optimization; legacy skip still worked */ }
        continue;
      }

      let parsed;
      try {
        parsed = await adapter.parse(item, ctx);
      } catch (err) {
        sourceSummary.errors += 1;
        const label = item.nativeId || path.basename(item.path);
        let markedPrior = 0;
        for (const nid of priorNativeIds) {
          const existing = markRowError(adapter, nid);
          if (existing) {
            touched.add(String(existing.native_id));
            markedPrior += 1;
          }
        }
        if (markedPrior > 0) {
          // Existing sessions from this file fail as a parse error, not as missing.
          logSyncError(adapter, label, err);
          try {
            upsertSourceFileState(db, {
              source: adapter.id, fileKey: itemKey, filePath: item.path,
              fileSize, fileMtimeNs, nativeIds: priorNativeIds,
            });
          } catch { /* state is best-effort */ }
        } else {
          markError(adapter, {
            recordNativeId: itemKey,
            label,
            path: item.path,
            fileSize,
            fileMtimeNs,
          }, err);
          touched.add(itemKey);
          try {
            upsertSourceFileState(db, {
              source: adapter.id, fileKey: itemKey, filePath: item.path,
              fileSize, fileMtimeNs, nativeIds: [itemKey],
            });
          } catch { /* ignore */ }
        }
        continue;
      }
      const results = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean);
      if (results.length === 0) {
        if (rawKey !== null) touched.add(rawKey); else touched.add(itemKey);
        sourceSummary.skipped += 1;
        summary.skipped += 1;
        continue;
      }

      let itemHadError = false;
      const itemNativeIds = [];
      const successfulNativeIds = new Set();
      for (const result of results) {
        let nativeId = null;
        try {
          nativeId = String(
            (result && result.session && result.session.nativeId !== undefined && result.session.nativeId !== null)
              ? result.session.nativeId
              : (item.sessionKey ?? item.nativeId ?? path.basename(item.path)),
          );
          if (!result || !result.session) throw new Error('parse result is missing session');
          result.session.nativeId = nativeId;
          itemNativeIds.push(nativeId);
          touched.add(nativeId);
          const id = `${adapter.id}:${nativeId}`;
          const existing = getSessionRow(db, id);
          const meta = { fileSize, fileMtimeNs, item };
          const messages = (Array.isArray(result.messages) ? result.messages : []).map(normMessageRow).sort((a, b) => a.seq - b.seq);
          const toolCalls = (Array.isArray(result.toolCalls) ? result.toolCalls : []).map(normToolRow).sort((a, b) => a.seq - b.seq);
          const usage = (Array.isArray(result.usage) ? result.usage : []).map(normUsageRow).sort((a, b) => a.seq - b.seq);
          const createdAt = resolvedCreatedAt(result.session);
          const normalizedSession = { ...result.session, createdAt };
          const normalized = { session: normalizedSession, messages, toolCalls, usage };
          const mdAbs = existing?.file_path ? path.join(paths.home, existing.file_path) : null;
          const mdExists = Boolean(mdAbs) && fs.existsSync(mdAbs);
          const relPath = sessionRelPath(adapter.id, normalizedSession);
          const newAbs = path.join(paths.home, relPath);

          if (!existing) {
            // Write markdown first: a failed edit must not leave an "ok" DB row that skips on retry.
            writeFileAtomic(newAbs, renderSessionBody({ id, source: adapter.id, session: normalizedSession, messages, toolCalls }));
            withTx(db, () => {
              upsertRecord(id, adapter.id, normalized, meta, null);
              insertMessages(db, id, messages);
              insertToolCalls(db, id, toolCalls);
              insertUsage(db, id, adapter.id, usage);
            });
            sourceSummary.created += 1;
            summary.created += 1;
            successfulNativeIds.add(nativeId);
            continue;
          }

          const old = loadSessionContent(db, id);
          const oldMessages = old.messages.map(normMessageRow).sort((a, b) => a.seq - b.seq);
          const oldToolCalls = old.toolCalls.map(normToolRow).sort((a, b) => a.seq - b.seq);
          const oldUsage = old.usage.map(normUsageRow).sort((a, b) => a.seq - b.seq);

          if (!rebuild && existing.status === 'ok' && mdExists &&
              exactEqual(oldMessages, messages) && exactEqual(oldToolCalls, toolCalls) && exactEqual(oldUsage, usage)) {
            // Metadata / file stats may still have changed; archive body is identical.
            withTx(db, () => {
              upsertRecord(id, adapter.id, normalized, meta, existing);
            });
            sourceSummary.unchanged += 1;
            summary.unchanged += 1;
            successfulNativeIds.add(nativeId);
            continue;
          }

          const maxOldSeq = Math.max(
            oldMessages.length ? oldMessages[oldMessages.length - 1].seq : -1,
            oldToolCalls.length ? oldToolCalls[oldToolCalls.length - 1].seq : -1,
          );
          const newEventsSeq = [
            ...messages.slice(oldMessages.length).map((m) => m.seq),
            ...toolCalls.slice(oldToolCalls.length).map((t) => t.seq),
          ];
          const appendable = !rebuild && existing.status === 'ok' && mdExists &&
            prefixEqual(oldMessages, messages) && prefixEqual(oldToolCalls, toolCalls) &&
            (messages.length > oldMessages.length || toolCalls.length > oldToolCalls.length) &&
            newEventsSeq.every((s) => s > maxOldSeq);

          if (appendable) {
            const blocks = renderAppendBlocks({ session: normalizedSession, messages, toolCalls, maxSeq: maxOldSeq });
            if (blocks) appendToFile(mdAbs, blocks);
            withTx(db, () => {
              upsertRecord(id, adapter.id, normalized, meta, existing);
              insertMessages(db, id, messages.slice(oldMessages.length));
              insertToolCalls(db, id, toolCalls.slice(oldToolCalls.length));
              deleteUsageRows(db, id);
              insertUsage(db, id, adapter.id, usage);
            });
            sourceSummary.appended += 1;
            summary.appended += 1;
            successfulNativeIds.add(nativeId);
            continue;
          }

          // Rewrite: full md rebuild (tmp + rename), replace all rows.
          writeFileAtomic(newAbs, renderSessionBody({ id, source: adapter.id, session: normalizedSession, messages, toolCalls }));
          withTx(db, () => {
            upsertRecord(id, adapter.id, normalized, meta, existing);
            deleteSessionContent(db, id);
            insertMessages(db, id, messages);
            insertToolCalls(db, id, toolCalls);
            insertUsage(db, id, adapter.id, usage);
          });
          if (existing.file_path && existing.file_path !== relPath) {
            try { fs.unlinkSync(path.join(paths.home, existing.file_path)); } catch { /* old file already gone */ }
          }
          sourceSummary.rewritten += 1;
          summary.rewritten += 1;
          successfulNativeIds.add(nativeId);
        } catch (err) {
          itemHadError = true;
          let recordNativeId;
          try {
            recordNativeId = String(
              nativeId ?? (result && result.session && result.session.nativeId) ?? itemKey,
            );
          } catch {
            recordNativeId = nativeId ? String(nativeId) : itemKey;
          }
          if (nativeId) touched.add(nativeId);
          sourceSummary.errors += 1;
          if (recordNativeId === itemKey && priorNativeIds.length > 0) {
            // An unidentified result failed in a file with known sessions: mark those
            // sessions error below instead of creating a misleading file placeholder row.
            logSyncError(adapter, recordNativeId, err);
          } else {
            markError(adapter, {
              recordNativeId,
              label: recordNativeId,
              path: item.path,
              fileSize,
              fileMtimeNs,
            }, err);
            touched.add(recordNativeId);
          }
          if (!(recordNativeId === itemKey && priorNativeIds.length > 0) && !itemNativeIds.includes(recordNativeId)) {
            itemNativeIds.push(recordNativeId);
          }
        }
      }

      if (itemHadError) {
        // Old sessions of this file that did not refresh are errors (never missing).
        for (const nid of priorNativeIds) {
          if (successfulNativeIds.has(nid)) continue;
          const existing = markRowError(adapter, nid);
          if (existing) touched.add(String(existing.native_id));
        }
        const managedIds = [...new Set([...priorNativeIds, ...itemNativeIds, itemKey])];
        try {
          upsertSourceFileState(db, {
            source: adapter.id,
            fileKey: itemKey,
            filePath: item.path,
            fileSize,
            fileMtimeNs,
            nativeIds: managedIds,
          });
        } catch (stateErr) {
          log(`[${adapter.id}] could not record file state: ${stateErr.message}`);
        }
      } else if (itemNativeIds.length > 0) {
        try {
          upsertSourceFileState(db, {
            source: adapter.id,
            fileKey: itemKey,
            filePath: item.path,
            fileSize,
            fileMtimeNs,
            nativeIds: itemNativeIds,
          });
        } catch (stateErr) {
          log(`[${adapter.id}] could not record file state: ${stateErr.message}`);
        }
        // A fixed multi-session file no longer needs its old placeholder error row.
        if (!itemNativeIds.includes(itemKey)) {
          try {
            const placeholder = getSessionRow(db, `${adapter.id}:${itemKey}`);
            if (placeholder && placeholder.status === 'error' && !placeholder.file_path) {
              deleteSessionRow(db, placeholder.id);
            }
          } catch { /* cleanup only */ }
        }
      }
    }

    // Sessions previously indexed for this source that were not seen this run are missing.
    for (const row of existingRows) {
      if (touched.has(String(row.native_id))) continue;
      if (row.status === 'missing') continue;
      if (setSessionStatus(db, row.id, 'missing')) {
        sourceSummary.missing += 1;
        summary.missing += 1;
      }
    }
    sourceSummary.sessions = countBySource(db, adapter.id);
  }

  summary.processed = summary.created + summary.appended + summary.rewritten;
  rebuildDailyModel(db);
  summary.finishedAt = Date.now();
  summary.durationMs = summary.finishedAt - summary.startedAt;
  setMeta(db, 'last_sync_at', String(summary.finishedAt));
  setMeta(db, 'last_sync_summary', JSON.stringify(summary));
  closeDb(db);
  return summary;
}

export function rebuildUsage(options = {}) {
  const env = options.env || process.env;
  const paths = ensureArchiveDirs(env);
  const db = openDb(paths.dbPath);
  try {
    const count = rebuildDailyModel(db);
    return { rows: count };
  } finally {
    closeDb(db);
  }
}
