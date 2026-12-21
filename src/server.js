import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archivePaths, ensureArchiveDirs } from './config.js';
import { openDb, closeDb, getMeta } from './db.js';
import {
  getOverview, getModels, getModelTrend, getBreakdown, getPricing, updatePricing,
  getRelations, getSessionInfo, getSessions,
} from './queries.js';
import { sync } from './sync.js';
import { adapters } from './adapters/index.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function withDb(env, fn) {
  const paths = archivePaths(env);
  const db = openDb(paths.dbPath);
  try {
    return fn(db, paths);
  } finally {
    closeDb(db);
  }
}

export function createApp({ env = process.env } = {}) {
  const state = {
    running: false,
    current: null,
    lastSync: null,
    lastError: null,
    logs: [],
    runPromise: null,
  };

  function loadLastSync() {
    if (state.lastSync) return state.lastSync;
    try {
      ensureArchiveDirs(env);
      const paths = archivePaths(env);
      const db = openDb(paths.dbPath);
      try {
        const raw = getMeta(db, 'last_sync_summary');
        if (raw) state.lastSync = JSON.parse(raw);
      } finally {
        closeDb(db);
      }
    } catch { /* no archive yet */ }
    return state.lastSync;
  }

  function statusPayload() {
    return {
      running: state.running,
      current: state.current,
      lastSync: loadLastSync(),
      lastError: state.lastError,
      logs: state.logs.slice(-40),
    };
  }

  function startSync(rebuild) {
    if (state.running) return statusPayload();
    state.running = true;
    state.current = rebuild ? 'rebuild' : 'sync';
    state.lastError = null;
    state.logs = [];
    const run = async () => {
      try {
        const summary = await sync({
          env,
          rebuild,
          log: (msg) => {
            state.logs.push(msg);
            if (state.logs.length > 200) state.logs.shift();
          },
        });
        state.lastSync = summary;
      } catch (err) {
        state.lastError = err.message;
        state.logs.push(`sync failed: ${err.message}`);
      } finally {
        state.running = false;
        state.current = null;
      }
    };
    state.runPromise = run();
    return statusPayload();
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const staticEntry = STATIC_FILES[pathname];
      if (staticEntry) {
        const file = path.join(PUBLIC_DIR, staticEntry.file);
        try {
          const content = fs.readFileSync(file);
          res.writeHead(200, { 'content-type': staticEntry.type, 'cache-control': 'no-cache' });
          res.end(content);
        } catch {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found');
        }
        return;
      }
    }

    if (!pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/overview') {
      return sendJson(res, 200, withDb(env, (db, paths) => getOverview(db, url.searchParams, paths.pricingPath)));
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      return sendJson(res, 200, withDb(env, (db, paths) => getModels(db, url.searchParams, paths.pricingPath)));
    }
    if (req.method === 'GET' && pathname === '/api/model-trend') {
      return sendJson(res, 200, withDb(env, (db, paths) => getModelTrend(db, url.searchParams, paths.pricingPath)));
    }
    if (req.method === 'GET' && pathname === '/api/breakdown') {
      return sendJson(res, 200, withDb(env, (db, paths) => getBreakdown(db, url.searchParams, paths.pricingPath)));
    }
    if (req.method === 'GET' && pathname === '/api/pricing') {
      return sendJson(res, 200, withDb(env, (db, paths) => getPricing(db, paths.pricingPath)));
    }
    if (req.method === 'POST' && pathname === '/api/pricing') {
      let body;
      try {
        const text = await readBody(req);
        body = JSON.parse(text);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: `invalid JSON: ${err.message}` });
      }
      const result = withDb(env, (db, paths) => updatePricing(db, paths.pricingPath, body));
      if (!result.ok) return sendJson(res, 400, { error: result.error });
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && pathname === '/api/sync/status') {
      return sendJson(res, 200, statusPayload());
    }
    if (req.method === 'POST' && pathname === '/api/sync') {
      const status = startSync(false);
      return sendJson(res, 202, status);
    }
    if (req.method === 'POST' && pathname === '/api/rebuild') {
      const status = startSync(true);
      return sendJson(res, 202, status);
    }
    if (req.method === 'GET' && pathname === '/api/relations') {
      const sessionId = url.searchParams.get('session') || url.searchParams.get('session_id');
      if (!sessionId) return sendJson(res, 400, { error: 'missing session parameter' });
      return sendJson(res, 200, withDb(env, (db) => {
        const info = getSessionInfo(db, sessionId);
        return { ...getRelations(db, sessionId), session: info };
      }));
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sources = (url.searchParams.get('sources') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const limit = Number(url.searchParams.get('limit') || 100);
      const search = url.searchParams.get('search') || '';
      return sendJson(res, 200, withDb(env, (db) => ({ sessions: getSessions(db, { sources, limit, search }) })));
    }
    if (req.method === 'GET' && pathname === '/api/sources') {
      return sendJson(res, 200, withDb(env, (db) => {
        const counts = new Map();
        try {
          for (const row of db.prepare('SELECT source, COUNT(*) AS c FROM sessions GROUP BY source').all()) {
            counts.set(row.source, Number(row.c) || 0);
          }
        } catch { /* empty db */ }
        const usageSources = new Set();
        try {
          for (const row of db.prepare('SELECT DISTINCT source FROM usage').all()) {
            if (row.source) usageSources.add(row.source);
          }
        } catch { /* empty db */ }
        return {
          sources: adapters.map((a) => ({
            id: a.id,
            label: a.label,
            sessions: counts.get(a.id) || 0,
            hasUsage: usageSources.has(a.id),
          })),
        };
      }));
    }
    sendJson(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handleRequest(req, res)).catch((err) => {
      try {
        sendJson(res, 500, { error: String(err?.message || err) });
      } catch { /* response already sent */ }
    });
  });

  return { server, state, startSync, statusPayload };
}

export function startServer({ port = 8790, host = '127.0.0.1', env = process.env } = {}) {
  ensureArchiveDirs(env);
  const app = createApp({ env });
  return new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, () => {
      const address = app.server.address();
      resolve({
        server: app.server,
        port: typeof address === 'object' && address ? address.port : port,
        host,
        state: app.state,
        app,
        close: () => new Promise((res2) => app.server.close(() => res2())),
      });
    });
  });
}
