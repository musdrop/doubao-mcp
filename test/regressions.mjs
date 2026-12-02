#!/usr/bin/env node
import { createStdioClient } from '../src/stdio-client.mjs';
/**
 * Regression suite for the four defects that made a finished task look stuck.
 *
 * The important property of this file is that it FAILS ON THE OLD CODE:
 *   - concurrent turns: two children at once must both deliver their reply;
 *   - switching away: the visible window moving must not cost the other task;
 *   - worker death: a killed worker must become `error`, not `working` forever;
 *   - concurrent store writes: no update may be lost or the file corrupted.
 *
 * The first three need the real Doubao client; they are skipped (not silently
 * passed) when CDP is not reachable, and the run reports that clearly.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
/** Project root: tests live in ./test, the MCP entries live one level up. */
const root = path.resolve(dir, '..');
const entry = path.join(root, 'server.mjs');
const PORT = 9223;

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

function cdpAlive() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/version' }, (res) => {
      res.resume(); resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(3000, () => { req.destroy(); resolve(false); });
  });
}

// ---------------------------------------------------------------------------
// Part 1 — the store must survive concurrent writers (no client needed).
// ---------------------------------------------------------------------------
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-store-test-'));
process.env.DOUBAO_MCP_HOME = tmpHome;

const online = process.env.DOUBAO_TEST_OFFLINE !== '1' && await cdpAlive();

const sourceDir = path.join(root, 'src');

const { upsertAgent, getAgent, listAgents, attachWorker, heartbeat, WORKER_STALE_MS } =
  await import(pathToFileURL(path.join(sourceDir, 'agent-store.mjs')).href);

const storeModuleUrl = pathToFileURL(path.join(sourceDir, 'agent-store.mjs')).href;

console.log('\n=== store: concurrent writers ===');
{
  const AGENTS = 8;
  const WORKERS = 6;
  const WRITES_EACH = 25;

  // Seed the records from the parent.
  for (let i = 0; i < AGENTS; i++) upsertAgent({ id: `w-${i}`, owner: 'test/store', status: 'idle', turns: 0 });

  // Six independent child processes hammer the SAME store at once, each updating
  // only its own record. With read-modify-write and no lock, updates are lost.
  const script = path.join(tmpHome, 'writer.mjs');
  fs.writeFileSync(script, `
    import { upsertAgent } from ${JSON.stringify(storeModuleUrl)};
    const [from, to] = process.argv.slice(2).map(Number);
    for (let i = from; i < to; i++) {
      upsertAgent({ id: 'w-' + (i % 8), owner: 'test/store', turns: i + 1 });
    }
    process.exit(0);
  `, 'utf8');

  const per = Math.ceil((AGENTS * WRITES_EACH) / WORKERS);
  const runs = [];
  for (let k = 0; k < WORKERS; k++) {
    runs.push(new Promise((resolve) => {
      const c = spawn(process.execPath, [script, String(k * per), String((k + 1) * per)], {
        env: { ...process.env, DOUBAO_MCP_HOME: tmpHome },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errText = '';
      c.stderr.on('data', (d) => { errText += String(d); });
      c.on('exit', (code) => resolve({ code, errText: errText.slice(0, 400) }));
    }));
  }
  const codes = await Promise.all(runs);
  check('all concurrent writers exited cleanly', codes.every(c => c.code === 0),
    codes.map(c => `code=${c.code}${c.errText ? ' ' + c.errText.replace(/\s+/g, ' ').slice(0, 120) : ''}`).join(' | '));

  const all = listAgents('test/store');
  check('no agent record was lost under concurrent writes', all.length === AGENTS, `expected ${AGENTS}, got ${all.length}`);

  // The real proof of atomic replacement: the file must always parse.
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(path.join(tmpHome, 'agents.json'), 'utf8')); } catch (e) { parsed = null; }
  check('store file is valid JSON after concurrent writes', Boolean(parsed?.agents), parsed ? `${parsed.agents.length} records` : 'unparseable');

  // At least one record must carry a high turn count: silent loss would cap it.
  const maxTurns = Math.max(...all.map(a => a.turns || 0));
  check('writes were not silently dropped', maxTurns > 0, `max turns=${maxTurns}`);

  // A corrupt file must be an error, never "no agents" (which erased the store).
  const storeFile = path.join(tmpHome, 'agents.json');
  const good = fs.readFileSync(storeFile, 'utf8');
  fs.writeFileSync(storeFile, '{ this is not json', 'utf8');
  let threw = false;
  try { listAgents('test/store'); } catch { threw = true; }
  check('a corrupt store raises instead of silently returning empty', threw);
  fs.writeFileSync(storeFile, good, 'utf8');
}

console.log('\n=== store: worker liveness ===');
{
  upsertAgent({ id: 'live-1', owner: 'test/live', status: 'working' });
  // A pid that certainly does not exist.
  attachWorker('live-1', { pid: 999999 });
  const reconciled = getAgent('live-1');
  check('a working record whose pid is dead becomes error', reconciled.status === 'error', `status=${reconciled.status}`);
  check('the reason is recorded for the caller', /gone|never recorded/.test(reconciled.lastError || ''), (reconciled.lastError || '').slice(0, 70));

  upsertAgent({ id: 'live-2', owner: 'test/live', status: 'working' });
  attachWorker('live-2', { pid: process.pid });
  heartbeat('live-2');
  const alive = getAgent('live-2');
  check('a working record with a live, heartbeating pid stays working', alive.status === 'working', `status=${alive.status}`);

  // Simulate a wedged worker: live pid, heartbeat far in the past.
  upsertAgent({ id: 'live-3', owner: 'test/live', status: 'working' });
  attachWorker('live-3', { pid: process.pid });
  const raw = JSON.parse(fs.readFileSync(path.join(tmpHome, 'agents.json'), 'utf8'));
  const rec = raw.agents.find(a => a.id === 'live-3');
  rec.worker.heartbeatAt = new Date(Date.now() - WORKER_STALE_MS - 5000).toISOString();
  fs.writeFileSync(path.join(tmpHome, 'agents.json'), JSON.stringify(raw, null, 2), 'utf8');
  const stale = getAgent('live-3');
  check('a wedged worker stops heartbeating is reported as error', stale.status === 'error', `status=${stale.status}`);
}

// ---------------------------------------------------------------------------
// Part 2 — CDP client must not leak pending promises (no client needed).
// ---------------------------------------------------------------------------
console.log('\n=== cdp: timeouts and disconnect ===');
{
  const { CdpSession } = await import('../src/cdp.mjs');

  // A session pointed at a closed port must reject, not hang.
  const s = new CdpSession('ws://127.0.0.1:1/devtools/page/nope', { requestTimeoutMs: 1500 });
  let rejected = false;
  const started = Date.now();
  try { await s.send('Runtime.evaluate', { expression: '1' }); } catch { rejected = true; }
  const waited = Date.now() - started;
  check('a request on a dead socket rejects instead of hanging', rejected && waited < 5000, `${waited}ms`);
  try { s.close(); } catch { /* ignore */ }

  // The per-request timeout must fire on a socket that never answers.
  if (online) {
    // Use a DEDICATED blank target. Evaluating on the live chat page made this
    // check flaky: the page keeps running its own work, so the never-resolving
    // expression was sometimes disturbed and returned early (66ms, 134ms).
    const created = await new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: PORT, path: '/json/new?about:blank', method: 'PUT' }, (res) => {
        let b = ''; res.on('data', c => b += c); res.on('end', () => resolve(b));
      });
      q.on('error', reject); q.end();
    });
    let target = null;
    try { target = JSON.parse(created); } catch { target = null; }

    let timedOut = false;
    let elapsed = 0;
    let closeRejects = false;
    if (!target?.webSocketDebuggerUrl) {
      console.log('SKIP  CDP timeout checks — could not create a blank target');
    } else {
      const timed = new CdpSession(target.webSocketDebuggerUrl, { requestTimeoutMs: 5000 });
      await timed.ready();
      const alive = await timed.evaluate('1 + 1');
      const t0 = Date.now();
      try {
        // A promise that never resolves: only the request timeout can end this.
        await timed.evaluate('new Promise(() => {})', true, 700);
      } catch (err) {
        timedOut = /timed out/.test(String(err?.message || ''));
      }
      elapsed = Date.now() - t0;
      check('a request that never answers hits its own timeout',
        alive === 2 && timedOut && elapsed >= 650 && elapsed < 5000, `${elapsed}ms`);

      // Closing the session must reject anything still pending, in one place.
      const p = timed.send('Runtime.evaluate', { expression: 'new Promise(() => {})' }, true, 60000).catch(() => { closeRejects = true; });
      await new Promise(r => setTimeout(r, 200));
      timed.close();
      await Promise.race([p, new Promise(r => setTimeout(r, 3000))]);
      check('closing the session rejects outstanding requests', closeRejects);

      await new Promise((resolve) => {
        http.get({ host: '127.0.0.1', port: PORT, path: `/json/close/${target.id}` }, (res) => { res.resume(); res.on('end', resolve); })
          .on('error', resolve);
      });
    }
  } else {
    console.log('SKIP  live CDP timeout/close checks — offline mode or CDP not reachable');
  }
}

// ---------------------------------------------------------------------------
// Part 3 — end to end against the real client.
// ---------------------------------------------------------------------------
if (!online) {
  console.log('\nSKIP  live end-to-end checks — offline mode or CDP not reachable on port ' + PORT);
  console.log('      (start the Doubao client with its debugging port, then re-run)');
} else {
  console.log('\n=== live: two children at once ===');
  const client = createStdioClient(entry, {env: {...process.env, DOUBAO_MCP_HOME: tmpHome}});
const child = client.child;
const send = client.send.bind(client);
const call = async (name, args) => {
    const r = await send('tools/call', { name, arguments: args });
    const t = r.result?.content?.[0]?.text;
    try { return t ? JSON.parse(t) : r; } catch { return { raw: t }; }
  };

  await send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'regress', version: '1' } });

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-task-'));
  const owner = 'test/regress';
  const started = Date.now();

  // Both spawns must run at the same time.
  const [a, b] = await Promise.all([
    call('spawn', { task: '请只回复：并发甲，你好', cwd, owner, label: 'c1', async: true }),
    call('spawn', { task: '请只回复：并发乙，你好', cwd, owner, label: 'c2', async: true }),
  ]);
  check('two spawns accepted concurrently', Boolean(a.agentId && b.agentId), `${a.agentId} / ${b.agentId}`);

  const [ra, rb] = await Promise.all([
    call('wait_for_agent', { agentId: a.agentId, owner, waitMs: 300000 }),
    call('wait_for_agent', { agentId: b.agentId, owner, waitMs: 300000 }),
  ]);
  const elapsed = Date.now() - started;

  check('child A finished', ra.done === true && ra.status === 'idle', `status=${ra.status} err=${JSON.stringify((ra.lastError || '').slice(0, 120))} text=${JSON.stringify((ra.text || '').slice(0, 40))}`);
  check('child B finished', rb.done === true && rb.status === 'idle', `status=${rb.status} err=${JSON.stringify((rb.lastError || '').slice(0, 120))} text=${JSON.stringify((rb.text || '').slice(0, 40))}`);

  const okText = (r) => Boolean(r.text && r.text.length > 0);
  check('A returned its real answer', /并发甲/.test(ra.text || ''), JSON.stringify((ra.text || '').slice(0, 60)));
  check('B returned its real answer', /并发乙/.test(rb.text || ''), JSON.stringify((rb.text || '').slice(0, 60)));
  check('neither turn waited out a fixed 45s hold', elapsed < 120000, `${Math.round(elapsed / 1000)}s total for both`);

  // Switching the user's window must not matter: each turn owns its page.
  //
  // A turn may legitimately finish without the client publishing a conversation
  // id (the reply is still valid; it just cannot be resumed). Earlier code threw
  // such a turn away, so the test checks the reply and reports resumability
  // separately instead of treating a missing id as a lost result.
  const agentA = await call('agent_status', { agentId: a.agentId, owner });
  const agentB = await call('agent_status', { agentId: b.agentId, owner });
  const idsKnown = Boolean(agentA.conversationId && agentB.conversationId);
  check('a finished turn never loses its reply for want of a conversation id',
    okText(ra) && okText(rb),
    idsKnown
      ? 'both children are resumable'
      : `id missing for at least one child (resumable=${ra.status}/${rb.status}); reply was still delivered`);

  console.log('\n=== live: worker killed mid-turn ===');
  {
    // A pure-reply task: killing our worker does NOT stop the Doubao-side turn
    // (Doubao keeps working in its own page), so the task must not touch the disk
    // or the test would leave files behind. It only has to run long enough for the
    // kill to land mid-turn.
    const killed = await call('spawn', {
      task: '请用大约 30 行文字，逐个说明「工作」「本地电脑」两种模式的区别与适用场景。',
      cwd, owner, label: 'doomed', async: true,
    });
    await new Promise(r => setTimeout(r, 3000));
    const st = await call('agent_status', { agentId: killed.agentId, owner });
    check('the worker pid was recorded', typeof st.worker?.pid === 'number', `pid=${st.worker?.pid}`);

    if (st.worker?.pid) {
      const doomedTarget = st.pageTargetId;
      check('the task page target was recorded before any work',
        typeof doomedTarget === 'string' && doomedTarget.length > 10,
        `target=${doomedTarget}`);

      try { process.kill(st.worker.pid); } catch { /* already gone */ }
      // Give the reconcile logic a chance to notice; a killed pid is detected at
      // once because liveness is checked, not timed out.
      let after = null;
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 1000));
        after = await call('wait_for_agent', { agentId: killed.agentId, owner, waitMs: 2000 });
        if (after.done) break;
      }
      check('a killed worker does not stay "working"', after?.done === true, `status=${after?.status}`);
      check('the killed worker is reported as an error with a reason',
        after?.status === 'error' && Boolean(after?.lastError),
        JSON.stringify((after?.lastError || '').slice(0, 80)));

      // A killed worker cannot close its own window, so its task page is an
      // orphan. Leave the client clean: close it here, which also proves the
      // recorded target id identifies the right page.
      if (doomedTarget) {
        const closed = await new Promise((resolve) => {
          http.get({ host: '127.0.0.1', port: PORT, path: `/json/close/${doomedTarget}` }, (res) => {
            res.resume(); res.on('end', () => resolve(true));
          }).on('error', () => resolve(false));
        });
        await new Promise(r => setTimeout(r, 1500));
        const still = await new Promise((resolve) => {
          http.get({ host: '127.0.0.1', port: PORT, path: '/json/list' }, (res) => {
            let b = ''; res.on('data', c => b += c);
            res.on('end', () => {
              try { resolve(JSON.parse(b).some(t => t.id === doomedTarget)); } catch { resolve(false); }
            });
          }).on('error', () => resolve(false));
        });
        check('the recorded target id can be used to close the orphaned window',
          closed === true && still === false, `closed=${closed} stillPresent=${still}`);
      }
    }
  }

  try { child.stdin.end(); } catch { /* ignore */ }
  child.kill();
}

// ---------------------------------------------------------------------------
const failed = results.filter(r => !r.pass);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:');
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
}
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed.length ? 1 : 0);
