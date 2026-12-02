import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStdioClient } from '../src/stdio-client.mjs';

/**
 * Regressions from bugs found by driving the real Doubao client in production.
 *
 * Each block below reproduces one observed failure, so a future change cannot
 * silently reintroduce it. They are adapter-level (fake page objects) and run
 * offline; the live-client coverage lives in regressions.mjs.
 *
 *  1. Mode chip late render — a cold start opens several task pages at once and
 *     the mode/model chips render AFTER the editor. Reading the chip once made
 *     every concurrent spawn die with
 *     `local mode 本地电脑 required; observed: unknown`.
 *     Null must mean "not ready yet", never "wrong mode".
 *
 *  2. read_result ownership — it guarded with `isTurnActive` (requires
 *     status === 'working'), but recovery exists precisely for
 *     `pending_result` / `unconfirmed` / `error`. Every recovery attempt threw
 *     "this worker no longer owns the current turn". The guard must check turn
 *     IDENTITY, not the working status.
 *
 *  3. Sync wait vs client timeout — a synchronous spawn with a large timeoutMs
 *     blocked past the MCP client's own request timeout, producing
 *     "Request timed out" with no `working` receipt. The sync wait must be capped.
 *
 *  4. Cross-attributed replies — concurrent children all received the same answer.
 *     Causes: text adopted on any change without requiring a new reply row; the
 *     conversation id allowed to drift mid-turn; `composer-cleared` confirming a
 *     send while sentCountAfter was still 0.
 *
 *  5. local_ conversations never load — `waitForConversation` required sentCount>0,
 *     but 本地电脑 conversations never show a sent row, so resume / read_result /
 *     send_message all failed with "conversation ... did not load".
 *
 *  6. Oversized wait_for_agent — waitMs=300000 made the MCP client time out and
 *     return nothing; the block is now capped to the client request budget.
 *
 *  7. Live progress stayed empty — a long tool-using child published progress only
 *     after the active-generation branch, so text/turnActive/lastObservedAt were
 *     null for the whole run.
 *
 *  8. Preamble mistaken for the answer — a child wrote a 57-byte preamble, spent
 *     minutes in tools, and was declared done while the client held a 17 KB report.
 *     The turn's elapsed counter keeps ticking through those gaps; that is the
 *     positive signal now used.
 *
 *  9. Short reply with no counter — very short answers may lack the timer element
 *     for the first seconds, so "no 已处理" must NOT be read as "finished".
 */

// --- 1. Mode chip late render ------------------------------------------------
{
  const { ensureWorkMode } = await import('../src/cdp-doubao.mjs');
  let reads = 0;
  const state = (mode) => ({ composerReady: true, workTabActive: true, modeText: mode,
    composerText: '', sentCount: 0, recvCount: 0, text: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: null, url: '' });
  const page = {
    evaluate: async (expression) => {
      if (!expression.includes('recvCount:')) return null;
      // First two reads: chip not rendered yet; then it shows 本地电脑.
      reads += 1;
      return state(reads < 3 ? null : '本地电脑');
    },
  };
  const work = await ensureWorkMode(page, 4000);
  assert.equal(work.modeText, '本地电脑');
  assert.ok(reads >= 3, `mode chip must be re-read until it renders, got ${reads} reads`);
  console.log('PASS ensureWorkMode waits for a late-rendering mode chip instead of throwing');
}

{
  const { ensureWorkMode } = await import('../src/cdp-doubao.mjs');
  // A decisive WRONG mode must still fail fast (cannot be fixed by waiting).
  let reads = 0;
  const state = (mode) => ({ composerReady: true, workTabActive: true, modeText: mode,
    composerText: '', sentCount: 0, recvCount: 0, text: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: null, url: '' });
  const page = {
    evaluate: async (expression) => {
      if (!expression.includes('recvCount:')) return null;
      reads += 1;
      return state('云电脑');
    },
  };
  await assert.rejects(ensureWorkMode(page, 4000), (err) => {
    assert.equal(err.code, 'wrong-mode');
    assert.match(err.message, /observed: 云电脑/);
    return true;
  });
  assert.equal(reads, 1, 'a rendered wrong mode must fail on the first read');
  console.log('PASS ensureWorkMode still rejects a decisively wrong mode');
}

// --- 2. read_result ownership for unresolved statuses -------------------------
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-case8325-'));
process.env.DOUBAO_MCP_HOME = home;
const store = await import('../src/agent-store.mjs');

for (const status of ['pending_result', 'unconfirmed', 'error']) {
  store.upsertAgent({ id: `a-${status}`, owner: 't', status, turnId: `t-${status}`, conversationId: 'local_1', mayHaveBeenSent: true });
  assert.equal(store.isTurnCurrent(`a-${status}`, `t-${status}`), true,
    `${status} must still be readable by read_result`);
}
// A replaced turn must be rejected even though it is unresolved.
store.upsertAgent({ id: 'replaced', owner: 't', status: 'pending_result', turnId: 'old', conversationId: 'c' });
assert.equal(store.isTurnCurrent('replaced', 'new'), false, 'a replaced turn must not be re-read');
console.log('PASS isTurnCurrent admits unresolved statuses and rejects replaced turns');

// Full stdio path: read_result recovers a pending_result turn instead of erroring.
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-case8325-srv-'));
  const root = path.resolve(import.meta.dirname, '..');
  const app = path.join(temp, 'app');
  fs.mkdirSync(app);
  for (const name of ['server.mjs', 'run-turn.mjs', 'src']) fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true });
  // Seed the store with a pending_result child that has a real conversation, then
  // simulate a read-only recovery adapter.
  const state = path.join(temp, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'agents.json'), JSON.stringify({
    version: 2,
    agents: [{
      id: 'agent-pending', owner: 'case/test', label: 'diag', status: 'pending_result',
      turns: 0, conversationId: 'local_99', turnId: 'turn-pending', cwd: app,
      task: 'diag', mayHaveBeenSent: true, lastError: 'no reply appeared within the observation budget',
    }],
  }));
  fs.writeFileSync(path.join(app, 'src', 'cdp-doubao.mjs'), `
    import { buildChildPrompt } from './provider-doubao.mjs';
    export async function safeStatus(){ return { ready:true, modeText:'本地电脑', modelText:'sim' }; }
    export async function connectDoubao(){ return { ok:true, action:'already-connected', status:await safeStatus() }; }
    export async function reobserveConversation({conversationId}){ return { ok:true, settled:true, text:'RECOVERED REPORT', conversationId }; }
    export async function runDoubaoGui(){ return { ok:true, text:'x', conversationId:'c', cwd:'', resumable:true }; }
  `);
  const client = createStdioClient(path.join(app, 'server.mjs'), {
    env: { ...process.env, DOUBAO_MCP_HOME: state }, timeoutMs: 15000,
  });
  const call = async (name, args) => {
    const r = await client.send('tools/call', { name, arguments: { owner: 'case/test', ...args } });
    return JSON.parse(r.result.content[0].text);
  };
  try {
    await client.send('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'case', version: '1' } });
    const res = await call('read_result', { agentId: 'agent-pending' });
    assert.equal(res.recovered, true, 'read_result must recover a pending_result turn');
    assert.equal(res.text, 'RECOVERED REPORT');
    assert.equal(res.status, 'idle');
    console.log('PASS read_result recovers a pending_result child instead of "worker no longer owns turn"');
  } finally {
    client.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// --- 3. Sync wait cap ---------------------------------------------------------
{
  const { loadConfig } = await import('../src/config.mjs');
  const savedHome = process.env.DOUBAO_MCP_HOME;
  const cfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-case8325-cfg-'));
  process.env.DOUBAO_MCP_HOME = cfgHome;
  const cfg = loadConfig();
  assert.equal(cfg.doubao.syncWaitMs, 30000, 'default sync wait must be client-friendly');
  assert.equal(cfg.doubao.syncWaitMaxMs, 55000, 'a hard cap must exist');
  assert.equal(cfg.doubao.waitMaxMs, 55000, 'wait_for_agent must have a client-safe cap');
  process.env.DOUBAO_MCP_HOME = savedHome;
  fs.rmSync(cfgHome, { recursive: true, force: true });
  console.log('PASS sync wait defaults and hard cap are client-timeout safe');
}

// --- 4. waitForConversation accepts local_<id> with no sent row ----------------
{
  const { waitForConversation } = await import('../src/cdp-doubao.mjs');
  const page = {
    evaluate: async (expression) => {
      if (!expression.includes('recvCount:')) return null;
      // A local_ conversation that loaded fine but never shows a sent row.
      return { conversationId: 'local_1465033766175211', sentCount: 0, recvCount: 1,
        composerReady: true, text: 'ANSWER', loadingCount: 0, sendBtn: 'absent',
        stopVisible: false, url: '', composerText: '', modeText: '本地电脑', workTabActive: true };
    },
  };
  const st = await waitForConversation(page, 'local_1465033766175211', 3000);
  assert.equal(st.conversationId, 'local_1465033766175211');
  console.log('PASS waitForConversation loads a local_ conversation with sentCount=0');
}

// --- 5. Reply anchoring + conversation drift ("串台") --------------------------
{
  const { runTurnInPage } = await import('../src/cdp-doubao.mjs');
  // Simulate a page that starts on our conversation but whose DOM shows ANOTHER
  // conversation's already-present answer (recvCount stays at baseline). Our turn
  // must NOT adopt that text.
  const page = {
    evaluate: async (expression) => {
      if (!expression.includes('recvCount:')) return null;
      return { sentCount: 1, recvCount: 1, text: "OTHER CONVERSATION'S ANSWER",
        composerText: '', loadingCount: 0, sendBtn: 'enabled', stopVisible: false,
        conversationId: 'local_mine', composerReady: true, modeText: '本地电脑', workTabActive: true };
    },
  };
  const r = await runTurnInPage(page, { prompt: 'TASK', deadlineMs: Date.now() + 2500, stallMs: 1500 });
  assert.notEqual(r.text, "OTHER CONVERSATION'S ANSWER", 'must not adopt pre-existing text');
  assert.equal(r.ok, false, 'no new row means no settled answer');
  console.log('PASS a reply row baseline prevents adopting another conversation\'s text');
}

// --- 6. composer-cleared alone is not a confirmed send -------------------------
{
  const { runTurnInPage } = await import('../src/cdp-doubao.mjs');
  const st = { sentCount: 0, recvCount: 0, text: '', composerText: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: 'c-1', composerReady: true,
    modeText: '本地电脑', workTabActive: true };
  const page = {
    get clicks() { return clicks; },
    evaluate: async (expression) => {
      if (expression.includes('recvCount:')) return { ...st };
      if (expression.includes('e.innerHTML =')) { st.composerText = ''; return true; }
      if (expression.includes("document.execCommand('insertText'")) { st.composerText = 'TASK'; return true; }
      if (expression.includes('b.click()')) { clicks++; st.composerText = ''; return 'clicked'; }
      return null;
    },
  };
  let clicks = 0;
  const r = await runTurnInPage(page, { prompt: 'TASK', deadlineMs: Date.now() + 1500 });
  assert.equal(r.ok, false, 'bare composer-clear with no corroboration must not confirm the send');
  assert.equal(r.stage, 'send-unconfirmed');
  console.log('PASS composer-cleared without corroboration is reported unconfirmed');
}

// --- 7. Live progress is published even while generation stays active ---------
{
  const { runTurnInPage } = await import('../src/cdp-doubao.mjs');
  // A long tool-using child: send is confirmed by a sent row, then the page shows
  // a new assistant row that streams a bit of text and stays "generating"
  // (sendBtn disabled) for the whole observation window. The parent MUST still
  // receive live progress; the old code `continue`d past the progress publish and
  // left text/turnActive/lastObservedAt null for the entire run.
  const st = { sentCount: 0, recvCount: 0, text: '', composerText: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: 'local_live', composerReady: true,
    modeText: '本地电脑', workTabActive: true };
  let reads = 0;
  const progress = [];
  const page = {
    evaluate: async (expression) => {
      if (expression.includes('recvCount:')) {
        reads++;
        // After the send, one new row with text, generation active forever.
        if (reads >= 3) { st.sentCount = 1; st.recvCount = 1; st.text = 'PARTIAL REPORT'; st.sendBtn = 'disabled'; }
        return { ...st };
      }
      if (expression.includes('e.innerHTML =')) { st.composerText = ''; return true; }
      if (expression.includes("document.execCommand('insertText'")) { st.composerText = 'TASK'; return true; }
      if (expression.includes('b.click()')) return 'clicked';
      return null;
    },
  };
  await runTurnInPage(page, {
    prompt: 'TASK', deadlineMs: Date.now() + 2500, stallMs: 60000,
    onProgress: (p) => { if (p.phase === 'polling' || p.phase === 'reply') progress.push(p); },
  });
  const live = progress.find(p => p.text === 'PARTIAL REPORT');
  assert.ok(live, 'a long active-generation turn must publish its partial text as live progress');
  assert.equal(live.sendBtn, 'disabled', 'live progress must carry generation state (turnActive)');
  console.log('PASS live progress text and liveness are published during active generation');
}

// --- 8. A long tool gap must NOT be mistaken for completion --------------------
// Real production failure: a code-review child wrote a 57-byte preamble, spent
// minutes in tool calls, and was declared done - the client actually held a 17 KB
// report. Measured on the live client, the per-turn counter keeps ticking
// ("已处理 N 秒") throughout those gaps, which is the positive proof we use.
{
  const { runTurnInPage } = await import('../src/cdp-doubao.mjs');
  const PRE = "I'll start by reading the key materials and source files.";
  const FULL = 'EXP-0017 CODE REVIEW REPORT '.repeat(120);
  const st = { sentCount: 0, recvCount: 0, text: '', composerText: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: 'local_long', composerReady: true,
    modeText: '本地电脑', workTabActive: true,
    turnTimer: null, timerRunning: false, timerDone: false };
  let reads = 0;
  const page = {
    evaluate: async (expression) => {
      if (expression.includes('recvCount:')) {
        reads++;
        if (reads === 1) return { ...st };
        st.sentCount = 1;
        if (reads <= 45) {
          // Long tool gap: preamble text, NO loading, button ABSENT, counter ticking.
          st.recvCount = 1; st.text = PRE; st.loadingCount = 0; st.sendBtn = 'absent';
          st.turnTimer = `已处理 ${reads} 秒`; st.timerRunning = true; st.timerDone = false;
        } else {
          st.recvCount = 1; st.text = FULL; st.loadingCount = 0; st.sendBtn = 'absent';
          st.turnTimer = '共用时 60 秒'; st.timerRunning = false; st.timerDone = true;
        }
        return { ...st };
      }
      if (expression.includes('e.innerHTML =')) { st.composerText = ''; return true; }
      if (expression.includes("document.execCommand('insertText'")) { st.composerText = 'TASK'; return true; }
      if (expression.includes('b.click()')) return 'clicked';
      return null;
    },
  };
  const r = await runTurnInPage(page, { prompt: 'TASK', deadlineMs: Date.now() + 60000, stallMs: 120000 });
  assert.equal(r.ok, true);
  assert.equal(r.text, FULL, 'must wait for the real report, not settle on the preamble');
  assert.equal(r.completionSignal, 'turn-timer-done');
  console.log('PASS a ticking turn counter prevents settling on a preamble during a long tool gap');
}

// --- 9. Very short replies may lack the counter entirely ------------------------
// Measured: for a 2-character answer the timer element is missing/empty for the
// first seconds. "No 已处理" must therefore NOT be read as "finished" - the turn
// has to fall back to the text/button heuristics and still capture the answer.
{
  const { runTurnInPage } = await import('../src/cdp-doubao.mjs');
  const st = { sentCount: 0, recvCount: 0, text: '', composerText: '', loadingCount: 0,
    sendBtn: 'enabled', stopVisible: false, conversationId: 'local_short', composerReady: true,
    modeText: '本地电脑', workTabActive: true,
    turnTimer: null, timerRunning: false, timerDone: false };
  let reads = 0;
  const page = {
    evaluate: async (expression) => {
      if (expression.includes('recvCount:')) {
        reads++;
        if (reads === 1) return { ...st };
        st.sentCount = 1; st.recvCount = 1;
        // Text arrives first; the counter element stays absent the whole time.
        st.text = '你好'; st.loadingCount = 0; st.sendBtn = 'absent';
        st.turnTimer = null; st.timerRunning = false; st.timerDone = false;
        return { ...st };
      }
      if (expression.includes('e.innerHTML =')) { st.composerText = ''; return true; }
      if (expression.includes("document.execCommand('insertText'")) { st.composerText = 'TASK'; return true; }
      if (expression.includes('b.click()')) return 'clicked';
      return null;
    },
  };
  const r = await runTurnInPage(page, { prompt: 'TASK', deadlineMs: Date.now() + 30000, stallMs: 120000 });
  assert.equal(r.ok, true, 'a short answer without a counter must still settle');
  assert.equal(r.text, '你好');
  assert.notEqual(r.completionSignal, 'turn-timer-done', 'no counter means no timer evidence');
  console.log('PASS a short reply with no turn counter still settles via the fallback');
}

fs.rmSync(home, { recursive: true, force: true });
console.log('field-incidents regressions passed');
