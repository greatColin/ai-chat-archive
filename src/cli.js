#!/usr/bin/env node
import process from 'node:process';
import { ensureArchiveDirs, archivePaths } from './config.js';
import { openDb, closeDb } from './db.js';
import { sync, rebuildUsage } from './sync.js';
import { costOf, readPricing } from './pricing.js';
import { getRelations, parseWindow, loadUsageRows } from './queries.js';
import { startServer } from './server.js';
import { localDate } from './util.js';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function padCell(value, width) {
  const text = String(value ?? '');
  const chars = [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return text + ' '.repeat(Math.max(0, width - chars));
}

function printTable(headers, rows) {
  const widths = headers.map((h, i) => {
    const cellChars = (v) => [...String(v ?? '')].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
    return Math.max(cellChars(h), ...rows.map((r) => cellChars(r[i])));
  });
  const line = headers.map((h, i) => padCell(h, widths[i])).join('  ');
  console.log(line);
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    console.log(row.map((cell, i) => padCell(cell, widths[i])).join('  '));
  }
}

function fmtTokens(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtCost(value) {
  if (value === null || value === undefined) return '未定价';
  return `$${Number(value).toFixed(4)}`;
}

async function cmdSync(flags) {
  const env = process.env;
  ensureArchiveDirs(env);
  const summary = await sync({
    env,
    source: typeof flags.source === 'string' ? flags.source : null,
    rebuild: flags.rebuild === true,
    log: (msg) => console.error(msg),
  });
  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`sync done in ${summary.durationMs}ms: discovered=${summary.discovered} created=${summary.created} appended=${summary.appended} rewritten=${summary.rewritten} unchanged=${summary.unchanged} skipped=${summary.skipped} errors=${summary.errors} missing=${summary.missing} processed=${summary.processed}`);
  for (const [id, s] of Object.entries(summary.sources)) {
    if (s.discovered === 0 && s.sessions === 0) continue;
    console.log(`  ${id}: discovered=${s.discovered} created=${s.created} appended=${s.appended} rewritten=${s.rewritten} unchanged=${s.unchanged} skipped=${s.skipped} errors=${s.errors} missing=${s.missing} sessions=${s.sessions}`);
  }
  if (summary.errors > 0) process.exitCode = 0;
}

async function cmdServe(flags) {
  const port = flags.port ? Number(flags.port) : 8790;
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const { port: actualPort } = await startServer({ port, host });
  console.log(`ai-chat-archive web: http://${host}:${actualPort}/`);
}

function cmdStats(flags) {
  const env = process.env;
  const paths = ensureArchiveDirs(env);
  const db = openDb(paths.dbPath);
  try {
    const { pricing, error } = readPricing(paths.pricingPath);
    const window = parseWindow({
      from: flags.from,
      to: flags.to,
      source: typeof flags.source === 'string' ? flags.source : undefined,
      model: typeof flags.model === 'string' ? flags.model : undefined,
      granularity: flags.granularity,
    });
    const rows = loadUsageRows(db, window);
    const by = String(flags.by || 'day,model').split(',').map((s) => s.trim()).filter(Boolean);
    const valid = ['day', 'source', 'model'];
    for (const key of by) {
      if (!valid.includes(key)) throw new Error(`unsupported --by value: ${key} (use day,source,model)`);
    }
    const groups = new Map();
    for (const row of rows) {
      const parts = by.map((key) => {
        if (key === 'day') return localDate(row.ts);
        if (key === 'source') return row.source || '';
        return row.model || '';
      });
      const groupKey = parts.join('\u0000');
      if (!groups.has(groupKey)) {
        const g = { key: Object.fromEntries(by.map((k, i) => [k, parts[i]])), calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, cost: 0, grossCost: 0, unpriced: 0 };
        groups.set(groupKey, g);
      }
      const g = groups.get(groupKey);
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
        g.unpriced += 1;
      }
    }
    const list = [...groups.values()].sort((a, b) => {
      for (const k of by) {
        const cmp = String(a.key[k]).localeCompare(String(b.key[k]));
        if (cmp !== 0) return k === 'day' ? -cmp : cmp;
      }
      return 0;
    });
    const totals = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, grossCost: 0 };
    for (const g of list) {
      totals.calls += g.calls;
      totals.input += g.input;
      totals.cacheRead += g.cacheRead;
      totals.cacheWrite += g.cacheWrite;
      totals.output += g.output;
      totals.cost += g.cost;
      totals.grossCost += g.grossCost;
    }
    if (flags.json) {
      console.log(JSON.stringify({ by, rows: list.map((g) => ({ ...g.key, ...g })), totals, pricingError: error }, null, 2));
      return;
    }
    if (error) console.error(`pricing warning: ${error}`);
    if (list.length === 0) {
      console.log('no usage rows in the selected range');
      return;
    }
    const headers = [...by, '调用', '输入', '缓存读', '缓存写', '输出', '费用', '原价'];
    const tableRows = list.map((g) => [
      ...by.map((k) => g.key[k]),
      fmtTokens(g.calls),
      fmtTokens(g.input),
      fmtTokens(g.cacheRead),
      fmtTokens(g.cacheWrite),
      fmtTokens(g.output),
      g.unpriced === g.calls ? '未定价' : fmtCost(g.cost),
      g.unpriced === g.calls ? '未定价' : fmtCost(g.grossCost),
    ]);
    printTable(headers, tableRows);
    console.log('');
    console.log(`合计: calls=${fmtTokens(totals.calls)} input=${fmtTokens(totals.input)} cache_read=${fmtTokens(totals.cacheRead)} cache_write=${fmtTokens(totals.cacheWrite)} output=${fmtTokens(totals.output)} cost=${fmtCost(totals.cost)} gross=${fmtCost(totals.grossCost)}`);
  } finally {
    closeDb(db);
  }
}

function cmdRebuildUsage(flags) {
  const env = process.env;
  ensureArchiveDirs(env);
  const result = rebuildUsage({ env });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`daily_model rebuilt: ${result.rows} row(s)`);
}

function cmdRelations(flags, positional) {
  const mode = positional[0];
  const sessionId = positional[1] || (typeof flags.session === 'string' ? flags.session : null);
  if (!sessionId) throw new Error('usage: node src/cli.js relations <sessionId>');
  const env = process.env;
  const paths = ensureArchiveDirs(env);
  const db = openDb(paths.dbPath);
  try {
    const rel = getRelations(db, sessionId);
    const output = mode === 'parents' ? { sessionId, parents: rel.parents } : mode === 'children' ? { sessionId, children: rel.children } : rel;
    if (flags.json) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    if (mode !== 'parents' && mode !== 'children') {
      console.log(`session: ${sessionId}`);
      console.log(`parents: ${rel.parents.length}`);
      for (const p of rel.parents) console.log(`  ${p.sessionId}  [${p.toolName}]  title=${p.title ?? ''}`);
      console.log(`children: ${rel.children.length}`);
      for (const c of rel.children) console.log(`  ${c.sessionId}  [${c.toolName}]  title=${c.title ?? ''}`);
    } else {
      const list = output.parents || output.children || [];
      console.log(`${mode}: ${list.length}`);
      for (const item of list) console.log(`  ${item.sessionId}  [${item.toolName}]  title=${item.title ?? ''}`);
    }
  } finally {
    closeDb(db);
  }
}

function printHelp() {
  console.log(`ai-chat-archive CLI

Usage:
  node src/cli.js sync [--source <id>] [--rebuild] [--json]
  node src/cli.js serve [--port 8790] [--host 127.0.0.1]
  node src/cli.js stats --by day,model --from 2026-12-01 --to 2026-12-19 [--source <id>] [--model <name>] [--json]
  node src/cli.js rebuild-usage [--json]
  node src/cli.js relations <sessionId> [--json]
  node src/cli.js parents <sessionId> [--json]
  node src/cli.js children <sessionId> [--json]

Environment:
  AI_ARCHIVE_HOME          archive directory (default ~/ai-archive)
  AI_ARCHIVE_SOURCE_HOME   root used to discover source agent homes (default ~)
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help';
  const { positional, flags } = parseArgs(argv.slice(1));
  switch (command) {
    case 'sync':
      await cmdSync(flags);
      break;
    case 'serve':
      await cmdServe(flags);
      break;
    case 'stats':
      cmdStats(flags);
      break;
    case 'rebuild-usage':
      cmdRebuildUsage(flags);
      break;
    case 'relations':
    case 'parents':
    case 'children': {
      const relPositional = [command, ...positional];
      cmdRelations(flags, relPositional);
      break;
    }
    case '--help':
    case '-h':
    case 'help':
      printHelp();
      break;
    default:
      console.error(`unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
