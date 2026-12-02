import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStdioClient } from '../src/stdio-client.mjs';

/**
 * Long-task behaviour: a synchronous spawn must NOT block for the whole turn.
 *
 * After `syncWaitMs` it returns `status:"working"` (detached) and the turn keeps
 * running in its worker; the caller follows it with agent_status/wait_for_agent.
 * This is what makes "no task timeout" safe: nothing is cancelled, and the caller
 * can see the live reply while the child is still working.
 *
 * The Doubao adapter is simulated so this test never touches the real client.
 */

const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-detach-'));
const app = path.join(temp, 'app');
fs.mkdirSync(app);
for (const name of ['server.mjs', 'run-turn.mjs', 'src']) fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true });
fs.writeFileSync(path.join(app, 'src', 'cdp-doubao.mjs'), `
import { buildChildPrompt } from './provider-doubao.mjs';
export async function safeStatus(){ return { ready:true, modeText:'本地电脑', modelText:'simulated' }; }
export async function connectDoubao(){ return { ok:true, action:'already-connected', status:await safeStatus() }; }
export async function reobserveConversation({conversationId}){ return { ok:true, settled:true, text:'RECOVERED: '+conversationId, conversationId }; }
export async function runDoubaoGui({ task, cwd, conversationId, config, dispatchKey, onProgress }) {
  if (!buildChildPrompt(task, cwd, config).includes('Working directory: ' + cwd)) throw new Error('missing directory');
  await new Promise(r => setTimeout(r, 400));
  try { onProgress?.({ phase:'reply', text:'中途进展：正在处理', loading:1, sendBtn:'disabled', conversationId:'slow-1' }); } catch {}
  await new Promise(r => setTimeout(r, 2100));
  return {
    ok:true, text:'SLOW DONE: '+task, conversationId:conversationId||'slow-1', cwd,
    model:'simulated', mode:{modeText:'本地电脑'}, resumable:true,
    dispatch: dispatchKey ? { key:dispatchKey, state:'confirmed' } : null, mayHaveBeenSent:true,
  };
}
`);
const state = path.join(temp, 'state');
fs.mkdirSync(state);
// A short sync budget so the call must hand off to the worker.
fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ doubao: { cdpPort: 1, syncWaitMs: 1000 } }));

const client = createStdioClient(path.join(app, 'server.mjs'), { env: { ...process.env, DOUBAO_MCP_HOME: state }, timeoutMs: 20000 });
const call = async (name, args) => {
  const r = await client.send('tools/call', { name, arguments: { owner: 'detach/test', ...args } });
  assert.ok(!r.error, JSON.stringify(r.error));
  return JSON.parse(r.result.content[0].text);
};

try {
  await client.send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'detach', version: '1' } });

  const started = Date.now();
  const spawned = await call('spawn', { task: 'slow task', cwd: app });
  const spawnElapsed = Date.now() - started;
  assert.equal(spawned.status, 'working', `synchronous spawn must hand off, got ${spawned.status}`);
  assert.equal(spawned.detached, true);
  assert.ok(spawnElapsed < 2000, `spawn must return after the sync budget, took ${spawnElapsed}ms`);
  const agentId = spawned.agentId;
  const turnId = spawned.turnId;

  // While the worker is still running, the latest reply is visible.
  const live = await call('agent_status', { agentId });
  assert.equal(live.status, 'working');
  assert.equal(live.text, '中途进展：正在处理', 'agent_status must show the in-progress full reply');
  assert.equal(live.turnActive, true);
  assert.equal(live.workerAlive, true);

  // The turn was not cancelled by the sync timeout; waiting collects the result.
  const done = await call('wait_for_agent', { agentId, turnId, waitMs: 15000 });
  assert.equal(done.status, 'idle');
  assert.equal(done.text, 'SLOW DONE: slow task');
  assert.equal(done.done, true);

  const final = await call('agent_status', { agentId });
  assert.equal(final.text, 'SLOW DONE: slow task');
  assert.equal(final.live, null, 'live state is cleared once the turn settles');
  console.log('PASS a long synchronous turn hands off to its worker and is then collected');
} finally {
  client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
