import fs from 'node:fs';
import path from 'node:path';
import { isoLocal, localMonth, localTimestamp, safeFileName } from './util.js';

function yamlScalar(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (text === '') return "''";
  if (/^[A-Za-z0-9_./:@+-]+$/.test(text) && !/^(true|false|null|~|\d+)$/i.test(text)) return text;
  return JSON.stringify(text);
}

/** Relative archive path for a session: sessions/<source>/<YYYY-MM>/<native_id>.md */
export function sessionRelPath(source, session) {
  const month = localMonth(session.createdAt);
  const stem = safeFileName(session.nativeId || 'session');
  return path.posix.join('sessions', source, month, `${stem}.md`);
}

export function renderFrontmatter({ id, source, session }) {
  const lines = ['---', `id: ${yamlScalar(id)}`, `source: ${yamlScalar(source)}`, `native_id: ${yamlScalar(session.nativeId)}`];
  if (session.model) lines.push(`model: ${yamlScalar(session.model)}`);
  if (session.cwd) lines.push(`cwd: ${yamlScalar(session.cwd)}`);
  lines.push(`created: ${isoLocal(session.createdAt)}`);
  lines.push('---');
  return `${lines.join('\n')}\n`;
}

function eventTime(ts, fallbackTs) {
  return localTimestamp(Number.isFinite(ts) && ts > 0 ? ts : fallbackTs);
}

/** Return the open Markdown code fence at the end of text, or null when balanced. */
function openFenceAtEnd(text) {
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!match) continue;
      const marker = match[1];
      // CommonMark: backtick fences cannot carry backticks in the info string.
      if (marker[0] === '`' && match[2].includes('`')) continue;
      open = { char: marker[0], length: marker.length };
      continue;
    }
    const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
    if (close && close[1][0] === open.char && close[1].length >= open.length) open = null;
  }
  return open;
}

/** Close an unclosed fence inside one content block so later headings stay outside it. */
export function balanceMarkdownFences(text) {
  const open = openFenceAtEnd(text);
  if (!open) return text;
  return `${text}\n${open.char.repeat(open.length)}`;
}

/** Render one message or tool_call block (no trailing blank line normalization beyond a final newline). */
export function renderEvent(ev, fallbackTs) {
  if (ev.kind === 'message') {
    const role = ev.role || 'assistant';
    const text = balanceMarkdownFences((ev.text ?? '').trimEnd());
    return `\n## ${eventTime(ev.ts, fallbackTs)} · ${role}\n\n${text}\n`;
  }
  const lines = [];
  lines.push('');
  lines.push(`## ${eventTime(ev.ts, fallbackTs)} · assistant`);
  lines.push('');
  lines.push(`### tool_call: ${ev.name || 'unknown'}`);
  lines.push('');
  if (ev.argsText && ev.argsText.length > 0) {
    lines.push(balanceMarkdownFences(ev.argsText.trimEnd()));
    lines.push('');
  }
  if (ev.resultText !== null && ev.resultText !== undefined) {
    lines.push(`### tool_result: ${ev.status || 'ok'}`);
    lines.push('');
    lines.push(balanceMarkdownFences(String(ev.resultText).trimEnd()));
    lines.push('');
  } else if (ev.status === 'error') {
    lines.push('### tool_result: error');
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/** Merge messages and toolCalls by seq into one chronological event list. */
export function mergeEvents(messages, toolCalls, { minSeq = -Infinity } = {}) {
  const events = [];
  for (const m of messages) {
    if (m.seq > minSeq) events.push({ kind: 'message', ...m });
  }
  for (const t of toolCalls) {
    if (t.seq > minSeq) events.push({ kind: 'tool_call', ...t });
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

export function renderSessionBody({ id, source, session, messages, toolCalls }, { includeFrontmatter = true } = {}) {
  const parts = [];
  if (includeFrontmatter) parts.push(renderFrontmatter({ id, source, session }));
  else parts.push('\n');
  for (const ev of mergeEvents(messages, toolCalls)) {
    parts.push(renderEvent(ev, session.createdAt));
  }
  let body = parts.join('');
  if (!body.endsWith('\n')) body += '\n';
  return body;
}

/** Append new events after maxSeq to an existing markdown file. */
export function renderAppendBlocks({ session, messages, toolCalls, maxSeq }) {
  const blocks = [];
  for (const ev of mergeEvents(messages, toolCalls, { minSeq: maxSeq })) {
    blocks.push(renderEvent(ev, session.createdAt));
  }
  return blocks.join('');
}

export function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* tmp may not exist */ }
    throw err;
  }
}

export function appendToFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, content, 'utf8');
}
