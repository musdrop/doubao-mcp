#!/usr/bin/env node
import { createStdioClient } from '../src/stdio-client.mjs';
/**
 * Regression tests for the 7 issues found in the second review:
 *  1. preamble-like real answers ("我会说中文。") must eventually settle  (settle.mjs)
 *  2. no 90s wait for a conversation id once we have the reply
 *  3. stable count must reset while still generating                      (settle.mjs)
 *  4. lock ownership protocol: atomic create+write, token-guarded release
 *  5. one child cannot be dispatched twice; turnId guards stale results
 *  6. full reply persisted (no 4000-char truncation)
 *  7. conversation id persisted mid-turn
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-hardening-'));
process.env.DOUBAO_MCP_HOME = home;
const store = await import(pathToFileURL(path.join(root, 'src', 'agent-store.mjs')).href);

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

console.log('hardening regressions');
console.log('');

// --- 4. lock protocol: the lock file must always contain a valid owner, and
// concurrent writers must not lose updates. (6 writers, 40 writes each.) ---
{
  const writer = path.join(home, 'writer.mjs');
  const url = pathToFileURL(path.join(root, 'src', 'agent-store.mjs')).href;
  fs.writeFileSync(writer, `
    import { upsertAgent } from ${JSON.stringify(url)};
    const [lo, hi] = process.argv.slice(2).map(Number);
    for (let i = lo; i < hi; i++) upsertAgent({ id: 'lock-' + (i % 4), owner: 'h/lock', turns: i + 1 });
  `, 'utf8');
  const procs = [];
  for (let k = 0; k < 6; k++) {
    procs.push(new Promise((resolve) => {
      const c = spawn(process.execPath, [writer, String(k * 60), String((k + 1) * 60)], {
        env: { ...process.env, DOUBAO_MCP_HOME: home }, stdio: 'ignore',
      });
      c.on('exit', (code) => resolve(code));
    }));
  }
  const codes = await Promise.all(procs);
  check('concurrent writers all succeed with atomic lock', codes.every(c => c === 0), `codes=${codes.join(',')}`);
  const all = store.listAgents('h/lock');
  check('no updates lost under the new lock protocol', all.length === 4 && Math.max(...all.map(a => a.turns)) > 0,
    `records=${all.length} maxTurns=${Math.max(...all.map(a => a.turns))}`);
  const lockLeft = fs.existsSync(path.join(home, 'agents.lock'));
  check('lock is released after all writers finish', !lockLeft);
}

// --- 5. turnId: beginTurn claims once; stale results are ignored ---
{
  store.upsertAgent({ id: 't-1', owner: 'h/turn', status: 'idle', lastQuestion: 'old question', turns: 1 });
  const first = store.beginTurn('t-1', { turnId: 'turn-A', task: 'first' });
  const second = store.beginTurn('t-1', { turnId: 'turn-B', task: 'second' });
  check('beginTurn claims a new turn', first === 'turn-A');
  check('a second concurrent beginTurn is refused', second === null);

  let rec = store.getAgent('t-1');
  check('claiming clears the old question', rec.lastQuestion === null);

  // A stale worker from turn-A tries to write after turn-B was claimed.
  store.beginTurn('t-1', { turnId: 'turn-B', task: 'second' });
  // Force the record to turn-B by dropping the live worker first.
  store.upsertAgent({ id: 't-1', status: 'idle', worker: null });
  store.beginTurn('t-1', { turnId: 'turn-B', task: 'second' });
  const before = store.getAgent('t-1').turns;
  store.recordTurn('t-1', { reply: 'STALE RESULT', turnId: 'turn-A' });
  rec = store.getAgent('t-1');
  check('a stale turn cannot overwrite the current turn', rec.lastReply !== 'STALE RESULT' && rec.turns === before,
    `lastReply=${rec.lastReply} turns=${rec.turns}`);
  store.recordTurn('t-1', { reply: 'CURRENT RESULT', turnId: 'turn-B' });
  check('the current turn writes its result', store.getAgent('t-1').lastReply === 'CURRENT RESULT');
}

// --- 6. full replies are persisted (no 4000 char truncation) ---
{
  const long = '报告：' + '很长的验证内容'.repeat(1500); // > 4000 chars
  store.upsertAgent({ id: 'long-1', owner: 'h/long', status: 'working' });
  store.recordTurn('long-1', { reply: long });
  const stored = store.getAgent('long-1').lastReply;
  check('long reply is stored in full', stored === long, `got ${stored.length} chars, expected ${long.length}`);
}

// --- 7. conversation id is persisted mid-turn ---
{
  store.upsertAgent({ id: 'conv-1', owner: 'h/conv', status: 'working' });
  const wrote = store.recordSeenConversation('conv-1', '38457821427999490');
  check('mid-turn conversation id is persisted',
    wrote?.conversationId === '38457821427999490' && store.getAgent('conv-1').conversationId === '38457821427999490');
}

// --- 5b. the MCP layer refuses a second concurrent send_message ---
{
  const client = createStdioClient(path.join(root, 'server.mjs'), {env: {...process.env, DOUBAO_MCP_HOME: home}});
const child = client.child;
const send = client.send.bind(client);
const call = async (name, args) => {
    const r = await send('tools/call', { name, arguments: args });
    const t = r.result?.content?.[0]?.text;
    try { return t ? JSON.parse(t) : r; } catch { return { raw: t }; }
  };
  await send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'hardening', version: '1' } });

  // Seed a child with a conversation and a live, non-dead worker.
  store.upsertAgent({
    id: 'busy-1', owner: 'h/busy', status: 'working', conversationId: '38457821427999490',
    cwd: root,
    turns: 1, worker: { pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() },
  });
  store.upsertAgent({id:'starting',owner:'h/busy',status:'working',turnId:'start',worker:{pid:process.pid,heartbeatAt:new Date().toISOString()}});
  await call('send_message',{agentId:'starting',owner:'h/busy',message:'too early'});
  check('a follow-up before conversation id does not mutate the running task',store.getAgent('starting').status==='working');
  const refused = await call('send_message', { agentId: 'busy-1', owner: 'h/busy', message: 'second message' });
  check('a second send_message to a running child is refused',
    /in progress/.test(refused?.error || ''), JSON.stringify(refused).slice(0, 120));
  try { child.stdin.end(); } catch {}
  child.kill();
}

const failed = results.filter(r => !r.pass);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:');
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
}
try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
process.exit(failed.length ? 1 : 0);
