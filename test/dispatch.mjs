import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runTurnInPage, stateExpression } from '../src/cdp-doubao.mjs';

/**
 * Regressions for the duplicate-dispatch bug.
 *
 *  1. A send is clicked AT MOST ONCE per turn. If the click was swallowed (the
 *     composer keeps the text, the sent counter never rises) the turn is reported
 *     as unconfirmed, NOT retried — retrying is what submits the task twice.
 *  2. When the client accepts a message but its sent-row counter lags, the
 *     cleared composer proves delivery, so the turn is NOT resent.
 *  3. A prompt that never reaches the composer is never clicked and reports that
 *     nothing was sent.
 *  4. "Observation ended" and "send unconfirmed" are distinct statuses from a
 *     real failure, and an unresolved turn blocks a new dispatch until it is
 *     reconciled (force overrides only after a read-only check).
 *  5. Re-reading an existing conversation records the late reply without
 *     re-dispatching and without double-counting turns.
 */

const prompt = 'TASK';

/** Minimal page that executes the injected send/read scripts like the client. */
function makePage({ onClick } = {}) {
  const st = {
    sentCount: 0, recvCount: 0, text: '', composerText: '',
    loadingCount: 0, sendBtn: 'enabled', conversationId: 'c-1',
    composerReady: true, modeText: '本地电脑', workTabActive: true, stopVisible: false,
  };
  let clicks = 0;
  const page = {
    get clicks() { return clicks; },
    state: st,
    evaluate: async (expression) => {
      if (expression.includes('recvCount:')) return { ...st };
      if (expression.includes('e.innerHTML =')) { st.composerText = ''; return true; }
      if (expression.includes("document.execCommand('insertText'")) { st.composerText = prompt; return true; }
      if (expression.includes('b.click()')) { clicks += 1; onClick?.(st); return 'clicked'; }
      return null;
    },
  };
  return page;
}

// 1. Swallowed click: exactly one click, unknown outcome, never retried.
{
  const page = makePage({ onClick: () => { /* accepted by the click handler but nothing changes */ } });
  const r = await runTurnInPage(page, { prompt, deadlineMs: Date.now() + 1500 });
  assert.equal(page.clicks, 1, 'a send must be clicked at most once');
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'send-unconfirmed');
  assert.equal(r.mayHaveBeenSent, true);
  console.log('PASS swallowed send is clicked once and reported unconfirmed');
}

// 2. Delivered but the sent-row count lags: the composer clears, so it IS sent.
{
  const page = makePage({ onClick: (st) => { st.composerText = ''; st.text = 'LATE ANSWER'; } });
  const r = await runTurnInPage(page, { prompt, deadlineMs: Date.now() + 1500 });
  assert.equal(page.clicks, 1, 'a lagging sent counter must not trigger a resend');
  assert.notEqual(r.stage, 'send-unconfirmed');
  assert.equal(r.mayHaveBeenSent, true);
  console.log('PASS lagging sent counter is treated as delivered, never resent');
}

// 3. Text never lands in the composer: no click, honest "not submitted".
{
  const page = makePage({ onClick: () => {} });
  const original = page.evaluate;
  page.evaluate = async (expression) => {
    // Simulate an editor that refuses text: insertText succeeds but nothing appears.
    if (expression.includes("document.execCommand('insertText'")) return true;
    return original(expression);
  };
  const r = await runTurnInPage(page, { prompt, deadlineMs: Date.now() + 900 });
  assert.equal(page.clicks, 0);
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'send-failed');
  assert.equal(r.mayHaveBeenSent, false);
  console.log('PASS a prompt that never enters the composer is not clicked');
}

// --- status classification and store guards --------------------------------
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-dispatch-'));
process.env.DOUBAO_MCP_HOME = home;
const store = await import('../src/agent-store.mjs');
try {
  // 4. Timeout and unconfirmed are not failures.
  assert.equal(store.failureStatus({ stage: 'timeout-partial' }), 'pending_result');
  assert.equal(store.failureStatus({ stage: 'timeout-no-reply' }), 'pending_result');
  assert.equal(store.failureStatus({ stage: 'send-unconfirmed' }), 'unconfirmed');
  assert.equal(store.failureStatus({ stage: 'not-connected' }), 'error');
  assert.equal(store.failureStatus({ stage: 'exception' }), 'error');
  console.log('PASS observation timeout and unconfirmed send are distinct from failure');

  // 5. An unresolved turn owns the child until it is reconciled.
  store.upsertAgent({ id: 'u', owner: 't', status: 'pending_result', turnId: 'turn-1', conversationId: 'c-1', mayHaveBeenSent: true });
  assert.equal(store.beginTurn('u', { turnId: 'turn-2' }), null, 'pending_result blocks a new send');
  assert.equal(store.beginTurn('u', { turnId: 'turn-2', force: true }), 'turn-2', 'force overrides after a read-only check');
  store.upsertAgent({ id: 'u2', owner: 't', status: 'unconfirmed', turnId: 'turn-u2', conversationId: 'c-u2', mayHaveBeenSent: true });
  assert.equal(store.beginTurn('u2', { turnId: 'turn-x' }), null, 'unconfirmed blocks a new send');
  console.log('PASS an unresolved turn cannot be dispatched twice without force');

  // 6. Recovery records the late reply without re-dispatching or double-counting.
  store.upsertAgent({ id: 'r', owner: 't', status: 'pending_result', turnId: 'turn-r', conversationId: 'c-r', turns: 2, mayHaveBeenSent: true });
  store.recordRecoveredResult('r', { reply: 'LATE RESULT', conversationId: 'c-r', turnId: 'turn-r' });
  let rec = store.getAgent('r');
  assert.equal(rec.status, 'idle');
  assert.equal(rec.lastReply, 'LATE RESULT');
  assert.equal(rec.turns, 3, 'recovery counts the turn it finally closed');
  assert.equal(rec.dispatch?.resolvedBy, 'read-result');
  store.recordRecoveredResult('r', { reply: 'LATE RESULT', conversationId: 'c-r', turnId: 'turn-r' });
  assert.equal(store.getAgent('r').turns, 3, 'reading twice does not double-count');

  store.upsertAgent({ id: 'live', owner: 't', status: 'working', turnId: 'turn-live', conversationId: 'c-live', worker: { pid: process.pid, heartbeatAt: new Date().toISOString() } });
  const before = store.getAgent('live');
  store.recordRecoveredResult('live', { reply: 'SHOULD NOT LAND' });
  assert.deepEqual(store.getAgent('live'), before, 'a live turn is never overwritten by a read');
  console.log('PASS recovery closes a late turn once and cannot clobber a live turn');

  // 7. The idempotency key is persisted so a caller retry can be recognised.
  store.upsertAgent({ id: 'idem', owner: 't', status: 'idle', turnId: 'turn-i', conversationId: 'c-i', dispatch: { key: 'K-1', state: 'confirmed' } });
  assert.equal(store.getAgent('idem').dispatch.key, 'K-1');
  console.log('PASS idempotency key is stored on the turn');

  // 8. Live output is persisted while the turn is still running.
  store.upsertAgent({ id: 'lv', owner: 't', status: 'working', turnId: 'turn-lv', turns: 0 });
  store.recordLive('lv', { text: '当前进展：正在调用工具', loadingCount: 1, sendBtn: 'disabled', turnId: 'turn-lv' });
  const liveRec = store.getAgent('lv');
  assert.equal(liveRec.liveReply, '当前进展：正在调用工具', 'the in-progress full reply is stored');
  assert.equal(liveRec.live.turnActive, true, 'a disabled send button proves Doubao is generating');
  console.log('PASS in-progress reply and turnActive are persisted while working');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

// 8. The MCP layer refuses to resend into an unresolved turn.
{
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-dispatch-mcp-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-dispatch-cwd-'));
  fs.writeFileSync(path.join(home2, 'agents.json'), JSON.stringify({
    version: 2,
    agents: [{ id: 'pend', owner: 't/dup', status: 'pending_result', turnId: 'turn-p', conversationId: 'c-p', mayHaveBeenSent: true, cwd, turns: 1 }],
  }));
  const { createStdioClient } = await import('../src/stdio-client.mjs');
  const client = createStdioClient(path.resolve(import.meta.dirname, '..', 'server.mjs'), {
    env: { ...process.env, DOUBAO_MCP_HOME: home2 }, timeoutMs: 10000,
  });
  try {
    await client.send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'dispatch', version: '1' } });
    const r = await client.send('tools/call', {
      name: 'send_message',
      arguments: { owner: 't/dup', agentId: 'pend', message: 'again' },
    });
    const text = r.result?.content?.[0]?.text ?? '';
    assert.equal(r.result?.isError, true, 'a resend into an unresolved turn must be refused');
    assert.match(text, /pending_result/);
    assert.match(text, /read_result/);
    assert.equal(JSON.parse(text).status, 'pending_result');
    console.log('PASS the MCP layer refuses a second dispatch into an unresolved turn');
  } finally {
    client.close();
    fs.rmSync(home2, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// 9. A working child exposes its latest full reply and liveness without waiting.
{
  const home3 = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-dispatch-live-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-dispatch-live-cwd-'));
  const now = new Date().toISOString();
  const liveReply = '当前进展：已读取第 1 部分，正在调用工具。';
  fs.writeFileSync(path.join(home3, 'agents.json'), JSON.stringify({
    version: 2,
    agents: [{
      id: 'liveview', owner: 't/live', status: 'working', turnId: 'turn-lv', conversationId: 'c-lv',
      cwd, turns: 1, liveReply,
      live: { at: now, loadingCount: 0, sendBtn: 'disabled', stopVisible: false, turnActive: true },
      lastObservedAt: now,
      worker: { pid: process.pid, startedAt: now, heartbeatAt: now },
    }],
  }));
  const { createStdioClient } = await import('../src/stdio-client.mjs');
  const client = createStdioClient(path.resolve(import.meta.dirname, '..', 'server.mjs'), {
    env: { ...process.env, DOUBAO_MCP_HOME: home3 }, timeoutMs: 10000,
  });
  try {
    await client.send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'dispatch', version: '1' } });
    const status = JSON.parse((await client.send('tools/call', { name: 'agent_status', arguments: { owner: 't/live', agentId: 'liveview' } })).result.content[0].text);
    assert.equal(status.text, liveReply, 'agent_status shows the in-progress full reply');
    assert.equal(status.turnActive, true);
    assert.equal(status.workerAlive, true);
    assert.equal(status.stateKnown, true);

    const waited = JSON.parse((await client.send('tools/call', { name: 'wait_for_agent', arguments: { owner: 't/live', agentId: 'liveview', waitMs: 0 } })).result.content[0].text);
    assert.equal(waited.status, 'working');
    assert.equal(waited.done, false);
    assert.equal(waited.text, liveReply, 'wait_for_agent also returns the latest full reply');
    assert.equal(waited.partialReply, liveReply);
    assert.equal(waited.turnActive, true);
    console.log('PASS a working child exposes its latest full reply and liveness');
  } finally {
    client.close();
    fs.rmSync(home3, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// 10. Page-state parsing: local_ conversation ids and both challenge wordings.
{
  const parse = (bodyText, href) => vm.runInContext(stateExpression(), vm.createContext({
    document: { body: { innerText: bodyText }, querySelectorAll: () => [], querySelector: () => null },
    location: { href },
  }));
  assert.equal(parse('', 'chrome://doubao-chat/chat/local_6238522175341132').conversationId, 'local_6238522175341132',
    'local-computer conversations must be resumable too');
  assert.equal(parse('', 'doubao://doubao-chat/chat/38457821427999490').conversationId, '38457821427999490');
  assert.equal(parse('', 'doubao://doubao-chat/chat').conversationId, null);
  assert.equal(parse('请点击所有符合上文描述的图片', 'x').verificationRequired, true,
    'the "click" challenge wording must be detected, not only "select and drag"');
  assert.equal(parse('请选择所有符合上文描述的图片，并拖拽到下方', 'x').verificationRequired, true);
  assert.equal(parse('检测到您的网络环境较差，请更换网络或者稍后再试[5110]', 'x').networkError, true);
  console.log('PASS local_ conversation ids and both challenge wordings are recognised');
}

// 11. A blocked client is reported instead of polled forever.
{
  await assert.rejects(
    runTurnInPage({ evaluate: async () => ({ verificationRequired: true, networkError: true }) }, { prompt: 'x', deadlineMs: Date.now() + 1000 }),
    /network error|manual verification/i,
  );
  await assert.rejects(
    runTurnInPage({ evaluate: async () => ({ networkError: true }) }, { prompt: 'x', deadlineMs: Date.now() + 1000 }),
    /network error/i,
  );
  console.log('PASS a verification/network-blocked client fails fast');
}

// 12. A sent turn with no observable activity stops at the stall window.
{
  let calls = 0;
  const page = {
    evaluate: async () => {
      calls += 1;
      return {
        sentCount: calls === 1 ? 0 : 1, recvCount: 0, text: '', composerText: '',
        loadingCount: 0, sendBtn: 'absent', conversationId: null,
        composerReady: true, modeText: '本地电脑', workTabActive: true, stopVisible: false,
      };
    },
  };
  const started = Date.now();
  const r = await runTurnInPage(page, { prompt: 'task', deadlineMs: Date.now() + 60000, stallMs: 600 });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'timeout-no-reply');
  assert.equal(r.mayHaveBeenSent, true);
  assert.ok(Date.now() - started < 5000, 'the stall watchdog must fire instead of polling for the whole deadline');
  console.log('PASS a sent turn with no activity stops at the stall window');
}

console.log('dispatch regressions passed');
