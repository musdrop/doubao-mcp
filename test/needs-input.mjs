#!/usr/bin/env node
import { createStdioClient } from '../src/stdio-client.mjs';
/**
 * Acceptance test for "child asks the parent a question" (needs_input).
 *
 * The child prompt already tells a child to emit `<<ASK_PARENT>> … <</ASK_PARENT>>`,
 * but until this feature the answer was buried in the reply text, so a parent
 * could not tell "the child is waiting for me" from "the child finished".
 *
 * Everything here is deterministic: the parser is a pure function, the store is
 * exercised directly, and the MCP layer is checked by spawning a real server
 * against an isolated store. No Doubao message is sent.
 *
 * Runs against the production tree in
 * the repository root.
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '..');
const moduleDir = root;
const serverEntry = path.join(moduleDir, 'server.mjs');

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

// Isolate all state so this test can never touch real agent records.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-question-test-'));
process.env.DOUBAO_MCP_HOME = home;

console.log('needs_input acceptance (production)');
console.log('');

// ---------------------------------------------------------------------------
// 1. The parser is a pure function, so it is tested directly.
// ---------------------------------------------------------------------------
let extractParentQuestion;
try {
  ({ extractParentQuestion } = await import(
    pathToFileURL(path.join(moduleDir, 'src', 'provider-doubao.mjs')).href
  ));
} catch (err) {
  check('extractParentQuestion is exported from provider-doubao.mjs', false, String(err?.message || err).slice(0, 120));
}

if (typeof extractParentQuestion !== 'function') {
  console.log('');
  console.log('  the feature is not implemented yet: no extractParentQuestion export');
} else {
  check('extractParentQuestion is exported from provider-doubao.mjs', true);

  const found = extractParentQuestion('正文 <<ASK_PARENT>> 你希望用 A 还是 B ？ <</ASK_PARENT>> 结尾');
  check('a tagged question is extracted',
    Boolean(found) && found.question === '你希望用 A 还是 B ？',
    JSON.stringify(found));

  check('surrounding text does not leak into the question',
    Boolean(found) && !/正文|结尾/.test(found.question), JSON.stringify(found?.question));

  // Padded tags are deliberately accepted. The marker must be the EXACT source
  // span, not a re-assembled canonical form, so the caller can strip precisely
  // what the child wrote. This separates a correct implementation from one that
  // returns a normalised tag.
  const padded = extractParentQuestion('前文 << ASK_PARENT >> 确认路径 <</ ask_parent >> 后文');
  check('a padded marker is the exact source span',
    Boolean(padded) && padded.question === '确认路径' && padded.marker === '<< ASK_PARENT >> 确认路径 <</ ask_parent >>',
    JSON.stringify(padded));

  check('plain text yields null', extractParentQuestion('普通回复，没有标记') === null);

  check('an empty marker yields null', extractParentQuestion('<<ASK_PARENT>>   <</ASK_PARENT>>') === null);

  check('a non-string input yields null',
    extractParentQuestion(undefined) === null && extractParentQuestion(null) === null && extractParentQuestion(42) === null);

  check('a custom tag is honoured',
    (() => {
      const r = extractParentQuestion('<<NEED_HELP>> 帮我确认路径 <</NEED_HELP>>', 'NEED_HELP');
      return Boolean(r) && r.question === '帮我确认路径';
    })());

  check('the tag name is matched case-insensitively',
    (() => {
      const r = extractParentQuestion('<<ask_parent>> 小写标签也要认 <</ask_parent>>', 'ASK_PARENT');
      return Boolean(r) && r.question === '小写标签也要认';
    })());

  check('a marker with no closing tag yields null',
    extractParentQuestion('<<ASK_PARENT>> 只有开始标签') === null);
}

// ---------------------------------------------------------------------------
// 2. The store must be able to record the new state atomically.
// ---------------------------------------------------------------------------
const store = await import(pathToFileURL(path.join(moduleDir, 'src', 'agent-store.mjs')).href);

store.upsertAgent({ id: 'q-1', owner: 'test/question', status: 'working', turns: 0 });
const hasSetter = typeof store.setAgentQuestion === 'function';
check('the store exposes setAgentQuestion', hasSetter);

if (hasSetter) {
  store.setAgentQuestion('q-1', '你希望我覆盖原文件吗？');
  const rec = store.getAgent('q-1');
  check('setAgentQuestion records the status', rec?.status === 'needs_input', `status=${rec?.status}`);
  check('setAgentQuestion records the question', rec?.lastQuestion === '你希望我覆盖原文件吗？', JSON.stringify(rec?.lastQuestion));

  // A later successful turn must be able to clear it again.
  store.upsertAgent({ id: 'q-1', lastQuestion: null, status: 'working' });
  check('the question can be cleared when the parent answers', store.getAgent('q-1')?.lastQuestion === null);
}

// recordTurn / recordAsyncResult must accept the new status without corrupting turns.
store.upsertAgent({ id: 'q-2', owner: 'test/question', status: 'working', turns: 0 });
store.recordTurn('q-2', { reply: '我需要一个路径', status: 'needs_input' });
const afterTurn = store.getAgent('q-2');
check('recordTurn accepts needs_input', afterTurn?.status === 'needs_input', `status=${afterTurn?.status}`);
check('recordTurn still counts the turn', (afterTurn?.turns || 0) === 1, `turns=${afterTurn?.turns}`);

// ---------------------------------------------------------------------------
// 3. The MCP layer must surface the question, so a parent actually sees it.
// ---------------------------------------------------------------------------
store.setAgentQuestion?.('q-1', '你希望我覆盖原文件吗？');
store.upsertAgent({ id: 'q-1', owner: 'test/question', status: 'needs_input', lastQuestion: '你希望我覆盖原文件吗？' });

const client = createStdioClient(path.join(moduleDir, 'server.mjs'), {env: {...process.env, DOUBAO_MCP_HOME: home}});
const child = client.child;
const send = client.send.bind(client);
const call = async (name, args) => {
  const r = await send('tools/call', { name, arguments: args });
  const t = r.result?.content?.[0]?.text;
  try { return t ? JSON.parse(t) : r; } catch { return { raw: t }; }
};

await send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'question-test', version: '1' } });

const status = await call('agent_status', { agentId: 'q-1', owner: 'test/question' });
check('agent_status reports the needs_input status', status?.status === 'needs_input', `status=${status?.status}`);
check('agent_status exposes the question', status?.lastQuestion === '你希望我覆盖原文件吗？', JSON.stringify(status?.lastQuestion));

const waited = await call('wait_for_agent', { agentId: 'q-1', owner: 'test/question', waitMs: 3000 });
check('wait_for_agent treats needs_input as settled input, not as running',
  waited?.done === true, `done=${waited?.done} status=${waited?.status}`);
check('wait_for_agent exposes the question', waited?.lastQuestion === '你希望我覆盖原文件吗？', JSON.stringify(waited?.lastQuestion));

const listed = await call('list_agents', { owner: 'test/question' });
check('list_agents shows the child as waiting for input',
  (listed?.agents || []).some(a => a.agentId === 'q-1' && a.status === 'needs_input'),
  JSON.stringify((listed?.agents || []).map(a => [a.agentId, a.status])));

try { child.stdin.end(); } catch { /* ignore */ }
child.kill();

const failed = results.filter(r => !r.pass);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:');
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
}
try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed.length ? 1 : 0);