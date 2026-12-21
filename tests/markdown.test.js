import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDirs, writeFile, runSync, withDb, readArchive } from './helpers.js';
import { renderEvent, balanceMarkdownFences } from '../src/md.js';

const TS = 1797560000000;

/** Return generated headings that appear while a Markdown code fence is open. */
function generatedHeadingsInFence(markdown) {
  const bad = [];
  let open = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (match) {
        const marker = match[1];
        if (!(marker[0] === '`' && match[2].includes('`'))) {
          open = { char: marker[0], length: marker.length };
        }
      }
      continue;
    }
    const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
    if (close && close[1][0] === open.char && close[1].length >= open.length) {
      open = null;
      continue;
    }
    if (/^(## \d{4}-\d\d-\d\d |### tool_(call|result): )/.test(line)) bad.push(line);
  }
  return { bad, open };
}

test('balanceMarkdownFences closes unclosed backtick/tilde fences and leaves balanced text unchanged', () => {
  const normal = '正常正文\n\n```js\nconst x = 1;\n```\n\n后文';
  assert.equal(balanceMarkdownFences(normal), normal);
  assert.equal(balanceMarkdownFences('行内 `code` 不受影响'), '行内 `code` 不受影响');
  assert.equal(balanceMarkdownFences('```code``` 不是围栏'), '```code``` 不是围栏');

  assert.equal(balanceMarkdownFences('开头\n```js\n未闭合'), '开头\n```js\n未闭合\n```');
  assert.equal(balanceMarkdownFences('~~~sh\necho hi'), '~~~sh\necho hi\n~~~');
  assert.equal(balanceMarkdownFences('````\n四反引号'), '````\n四反引号\n````');
  assert.equal(balanceMarkdownFences('```\n~~~\n仍在外层'), '```\n~~~\n仍在外层\n```');

  // CRLF content: opening fence ending in CRLF plus LF closer is a normal closed block.
  const crlfClosed = '正文\r\n```\r\nconst a = 1;\r\n```\n后续正文';
  assert.equal(balanceMarkdownFences(crlfClosed), crlfClosed);
  assert.equal(balanceMarkdownFences('正文\r\n```\r\n未闭合'), '正文\r\n```\r\n未闭合\n```');
});

test('renderEvent keeps message, tool args and tool result fences inside their own blocks', () => {
  const message = renderEvent({ kind: 'message', role: 'user', ts: TS, text: '回复正文\n```\n未闭合消息' }, TS);
  assert.equal(generatedHeadingsInFence(message).open, null);
  assert.ok(message.includes('未闭合消息\n```\n'));

  const tool = renderEvent({
    kind: 'tool_call',
    ts: TS,
    name: 'bash',
    status: 'ok',
    argsText: '~~~sh\necho args',
    resultText: '```\nresult text',
  }, TS);
  const scan = generatedHeadingsInFence(tool);
  assert.deepEqual(scan.bad, []);
  assert.equal(scan.open, null);
  assert.ok(tool.includes('echo args\n~~~\n'));
  assert.ok(tool.includes('result text\n```\n'));
  assert.ok(tool.indexOf('~~~\n\n### tool_result: ok') > 0, 'args fence closes before tool_result heading');
});

test('sync create/append/rewrite balance fences without changing stored SQLite content', async () => {
  const dirs = makeTempDirs('aa-md-fence-');
  const sourceFile = writeFile(path.join(dirs.sourceHome, 'fake', 'md.jsonl'), 'v1\n');
  const normalText = '普通正文\n\n```js\nconst ok = 1;\n```\n\n结尾';
  const adapter = {
    id: 'fake',
    label: 'Fake',
    async discover() { return [{ path: sourceFile, nativeId: 'md-1', sessionKey: 'md-1' }]; },
    async parse() {
      const version = fs.readFileSync(sourceFile, 'utf8').trim();
      const firstText = version === 'v3'
        ? `改后正文\n~~~\n未闭合改写围栏 ${version}`
        : normalText;
      const messages = [
        { seq: 0, ts: TS, role: 'user', text: firstText },
        { seq: 3, ts: TS + 3000, role: 'assistant', text: '````\n未闭合四反引号消息' },
      ];
      if (version === 'v2' || version === 'v3') {
        messages.push({ seq: 4, ts: TS + 4000, role: 'assistant', text: '追加正文\n```\n未闭合追加围栏' });
      }
      const toolCalls = [{
        seq: 2,
        ts: TS + 2000,
        name: 'bash',
        argsText: '~~~sh\necho tool-args',
        status: 'ok',
        resultText: '```\ntool-result-body',
      }];
      return [{
        session: { nativeId: 'md-1', createdAt: TS, updatedAt: TS + 1000 },
        messages,
        toolCalls,
        usage: [],
      }];
    },
  };

  const s1 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(s1.created, 1);
  assert.equal(s1.errors, 0);
  let relPath;
  let created;
  withDb(dirs.env, (db) => {
    const row = db.prepare('SELECT file_path FROM sessions WHERE id = ?').get('fake:md-1');
    relPath = row.file_path;
    created = readArchive(dirs.env, relPath);
    assert.ok(created.includes('普通正文\n\n```js\nconst ok = 1;\n```\n\n结尾'), 'balanced body is preserved');
    assert.deepEqual(generatedHeadingsInFence(created), { bad: [], open: null });
    const msg = db.prepare("SELECT text FROM messages WHERE session_id = 'fake:md-1' AND seq = 0").get();
    assert.equal(msg.text, normalText, 'SQLite message text unchanged');
    const tc = db.prepare("SELECT args_text, result_text FROM tool_calls WHERE session_id = 'fake:md-1'").get();
    assert.equal(tc.args_text, '~~~sh\necho tool-args');
    assert.equal(tc.result_text, '```\ntool-result-body');
  });

  writeFile(sourceFile, 'v2\n');
  const s2 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(s2.appended, 1, JSON.stringify(s2));
  assert.equal(s2.rewritten, 0);
  const appended = readArchive(dirs.env, relPath);
  assert.ok(appended.startsWith(created), 'existing markdown prefix stays untouched on append');
  assert.deepEqual(generatedHeadingsInFence(appended), { bad: [], open: null });
  assert.ok(appended.includes('未闭合追加围栏\n```\n'));
  withDb(dirs.env, (db) => {
    const added = db.prepare("SELECT text FROM messages WHERE session_id = 'fake:md-1' AND seq = 4").get();
    assert.equal(added.text, '追加正文\n```\n未闭合追加围栏', 'SQLite appended text unchanged');
  });

  writeFile(sourceFile, 'v3\n');
  const s3 = await runSync(dirs.env, { adapters: [adapter] });
  assert.equal(s3.rewritten, 1, JSON.stringify(s3));
  const rewritten = readArchive(dirs.env, relPath);
  assert.ok(rewritten.includes('改后正文\n~~~\n未闭合改写围栏 v3\n~~~\n'));
  assert.ok(!rewritten.includes('普通正文'));
  assert.ok(rewritten.includes('未闭合四反引号消息\n````\n'));
  assert.deepEqual(generatedHeadingsInFence(rewritten), { bad: [], open: null });
  withDb(dirs.env, (db) => {
    const msg = db.prepare("SELECT text FROM messages WHERE session_id = 'fake:md-1' AND seq = 0").get();
    assert.equal(msg.text, '改后正文\n~~~\n未闭合改写围栏 v3');
  });
});
