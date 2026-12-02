/**
 * Doubao GUI adapter — drives the real Doubao desktop client over CDP.
 *
 * Why GUI instead of the provider's HTTP path: Doubao's server decides whether a
 * 「工作任务」 runs on the local PC or a cloud VM, and the HTTP route currently
 * lands in a cloud VM that cannot see this machine's workspace. Driving the real
 * client's 工作 / 本地电脑 composer keeps the task on THIS machine, with Doubao's
 * own tools and environment — which is the whole point of delegating to it.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY TURN GETS ITS OWN PAGE TARGET
 * ---------------------------------------------------------------------------
 * The previous design drove the single visible window and then polled "is the
 * window still on my conversation?". Measured consequence: as soon as another
 * task opened its own conversation, the first task could no longer observe its
 * own reply and would wait out the full timeout — even though Doubao had
 * finished. The result was simply unreadable from that window.
 *
 * CDP exposes every chat page as an independent target, and a target does not
 * need to be the visible one: a page parked off-screen still boots, renders, and
 * streams at full speed (measured). So each turn now:
 *   1. opens its OWN page target (`doubao://doubao-chat/chat[/<id>]`),
 *   2. parks that window off-screen so the user's window is untouched,
 *   3. owns it until the turn ends, then closes it.
 *
 * Two turns can therefore run at the same time without a UI lock and without
 * racing for one window, and neither can steal the other's result.
 *
 * Verified selectors (Doubao 2.38.20, Chrome/147) — the earlier ones had rotted:
 *   [data-testid=chat_input] [contenteditable=true]   editor (tiptap/ProseMirror)
 *   [data-testid=chat_input_send_button]             send (present only while an
 *                                                    active turn is streaming)
 *   [data-testid=send_message] / [data-testid=receive_message]  user / assistant rows
 *   [data-testid=message_text_content]               the ANSWER text only
 *   [data-testid=preamble-elapsed-timer]             per-turn elapsed counter:
 *                                                    "已处理 N 秒" while generating
 *                                                    (keeps ticking through tool
 *                                                    gaps), "共用时 N 秒" when done.
 *                                                    Read from the LAST row only.
 *   [data-testid=message_action_bar]                 row footer; appears early,
 *                                                    so it is NOT a done signal
 *   [data-testid=message_loading]                    the streaming indicator
 * ---------------------------------------------------------------------------
 */
import { connectDoubaoChat, getTargets, CdpSession, closePageTarget } from './cdp.mjs';
import { buildChildPrompt } from './provider-doubao.mjs';
import { findClient, cdpAlive } from './client-locator.mjs';
import { orphanPageTargets, isOrphanPageTarget, recordPageTarget, clearPageTarget, isTurnActive, isTurnCurrent } from './agent-store.mjs';

const SEL = {
  editor: '[data-testid=chat_input_input] [contenteditable=true]',
  send: '[data-testid=chat_input_send_button]',
  modeChip: '[data-testid=chat_input_action_mode]',
  modelChip: '[data-testid=chat_input_action_model]',
};

/** Where an unused task window is parked so it never obscures the user's work. */
const OFFSCREEN = { left: -32000, top: -32000, width: 1280, height: 900, windowState: 'normal' };

/**
 * No-activity watchdog for a turn that was sent but never produced a reply.
 *
 * This is NOT a task time limit: a turn that is visibly generating (loading,
 * disabled send button, stop control) keeps resetting it indefinitely. It only
 * fires when the client has shown NO generation and NO new text for this long,
 * which means the page is blocked (network/verification) or the reply was lost.
 * Without it, "no reply" would poll forever after the hard timeout was removed.
 */
const STALL_MS = 120000;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function checkTurnOwnership(isCurrentTurn) {
  if (isCurrentTurn && !isCurrentTurn()) {
    const err = new Error('this worker no longer owns the current turn');
    err.code = 'turn-superseded';
    throw err;
  }
}

/**
 * State of the conversation currently loaded in `s`.
 *
 * `loadingCount` is the real "is Doubao still generating" signal. The previous
 * completion logic inferred it from replaying the answer text and waiting for a
 * fixed quiet period, which is what produced the artificial 45s/12s delays.
 */
export function stateExpression() {
  return `(() => {
    const rows = [...document.querySelectorAll('[data-testid=receive_message]')];
    const sent = [...document.querySelectorAll('[data-testid=send_message]')];
    const last = rows[rows.length - 1];
    const body = last ? last.querySelector('[data-testid=message_text_content]') : null;
    const rawBody = document.body.innerText.replace(/\\s+/g, '');
    // Conversation ids are normally numeric, but local-computer conversations use
    // a "local_<id>" form (and the client may redirect to chrome://). Accept both,
    // otherwise a perfectly valid turn is reported as un-resumable.
    const m = location.href.match(/doubao-chat\\/chat\\/([A-Za-z0-9_-]+)/);
    // The per-turn elapsed counter lives in the LAST row only. Both testids are
    // read because this build has been seen with either one populated.
    const timerEl = last
      ? (last.querySelector('[data-testid=preamble-elapsed-timer]')
         || last.querySelector('[data-testid=preamble-elapsed]'))
      : null;
    const TURN_TIMER_TEXT = (timerEl?.innerText || '').trim() || null;
    return {
      // The challenge wording differs between builds: "select ... and drag" and
      // "click all images". Missing the latter made the worker poll a blocked
      // client forever instead of reporting it.
      verificationRequired: /请(?:选择|点击)所有符合上文描述的图片/.test(rawBody),
      // A network failure (e.g. [5110]) often appears INSIDE that challenge modal.
      networkError: /检测到您的网络环境较差|请更换网络或者稍后再试|\\[5110\\]/.test(rawBody),
      url: location.href,
      conversationId: m ? m[1] : null,
      recvCount: rows.length,
      sentCount: sent.length,
      loadingCount: document.querySelectorAll('[data-testid=message_loading]').length,
      text: (body?.innerText || '').trim(),
      /**
       * Per-turn elapsed counter, read from the LAST assistant row ONLY.
       *
       * Measured on this client build (two independent long turns):
       *   generating  -> "已处理 22 秒"   (a LIVE counter: it keeps ticking every
       *                                    second even while no text is growing,
       *                                    which is exactly a tool-call gap)
       *   finished    -> "共用时 22 秒"   (fixed)
       *   very short reply -> the element may be missing/empty for the first
       *                                    seconds, so "absent" is NOT "finished"
       *
       * Scoping to the last row is essential: in a multi-row conversation every
       * EARLIER finished row keeps showing 共用时 forever, so a conversation-wide
       * search would report "done" the instant a new turn starts.
       */
      turnTimer: TURN_TIMER_TEXT,
      // Positive "still working" / "finished" evidence derived from the same text.
      timerRunning: /已处理/.test(TURN_TIMER_TEXT || ''),
      timerDone: /共用时/.test(TURN_TIMER_TEXT || ''),
      /**
       * Composer send button. Measured lifecycle on this build:
       *   absent   before we type / after the turn really ends
       *   enabled  while the composer holds an unsent draft
       *   disabled MOST of the time a turn runs - but it also goes absent during
       *            tool-call gaps, so "absent" alone does NOT prove completion.
       * This is why the per-turn counter above exists: it is the only signal that
       * distinguishes "paused in a tool call" from "actually finished".
       */
      sendBtn: (() => {
        const b = document.querySelector('${SEL.send}');
        if (!b) return 'absent';
        return (b.disabled === true || b.getAttribute('aria-disabled') === 'true') ? 'disabled' : 'enabled';
      })(),
      stopVisible: [...document.querySelectorAll('button')].some(b => {
        const a = (b.getAttribute('aria-label') || '') + (b.getAttribute('data-testid') || '');
        return /stop|停止|中断/i.test(a) && b.offsetParent !== null;
      }),
      composerReady: !!document.querySelector('${SEL.editor}'),
      composerText: (document.querySelector('${SEL.editor}')?.innerText || '').trim(),
      workTabActive: (() => {
        const w = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim() === '工作');
        return w ? w.getAttribute('data-active') === 'true' : null;
      })(),
      modeText: (() => { const c = document.querySelector('${SEL.modeChip}'); return c ? c.innerText.trim() : null; })(),
    };
  })()`;
}

async function readState(s) {
  const state = await s.evaluate(stateExpression());
  if (state.verificationRequired || state.networkError) {
    // A blocked client cannot produce a reply at all. Reporting this explicitly is
    // what stops the observation loop: without it the worker waited forever on a
    // page that was never going to answer.
    const network = state.networkError
      ? ' The client also reports a network error (e.g. [5110]); check the connection first.'
      : '';
    const err = new Error(
      `Doubao is blocked by a manual verification challenge or a network error; complete it in the client and retry.${network} No verification was attempted and no task was submitted.`
    );
    err.code = state.verificationRequired ? 'client-verification-required' : 'client-network-error';
    throw err;
  }
  return state;
}

/** Read the model the composer currently shows (never changes the user's choice). */
export async function readModelLabel(s) {
  return s.evaluate(`(() => {
    const c = document.querySelector('${SEL.modelChip}');
    if (!c) return null;
    return (c.innerText || '').trim().replace(/\\s*\\n\\s*/g, ' · ') || null;
  })()`);
}

/**
 * Ask the client to open a NEW page target.
 *
 * `about:blank` first, then park it, then navigate: this way the window is never
 * briefly on-screen showing a chat page. The create call can legitimately fail on
 * client builds without a browser-level window (the app uses custom windows),
 * so the caller must be able to fall back.
 */
async function createTaskTarget(port) {
  let browser, s, targetId;
  try {
    const version = await httpJson(port, '/json/version');
    browser = new CdpSession(version.webSocketDebuggerUrl, { requestTimeoutMs: 15000 });
    await browser.ready();
    ({targetId} = await browser.send('Target.createTarget', {url:'about:blank'}));
    try {
      const {windowId} = await browser.send('Browser.getWindowForTarget', {targetId});
      await browser.send('Browser.setWindowBounds', {windowId,bounds:OFFSCREEN});
    } catch { /* client may not expose native window bounds */ }
    const info = (await getTargets(port)).find(t => t.id === targetId);
    if (!info) throw new Error('new page target disappeared');
    s = new CdpSession(info.webSocketDebuggerUrl, {requestTimeoutMs:20000});
    await s.ready();
    return {s,targetId,browser};
  } catch (err) {
    s?.close();
    if (targetId) {
      const closed = await closePageTarget(port,targetId);
      if (!closed.ok) err.orphanTargetId = targetId;
    }
    browser?.close();
    throw err;
  }
}

function httpJson(port, pathname) {
  return import('node:http').then(({ default: http }) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('CDP version request timed out')));
  }));
}

/** Close a target by id, tolerating a target that is already gone. */
/**
 * Close task windows orphaned by a worker that died mid-turn.
 *
 * Measured: killing a worker leaks its page target, and the orphaned window stays
 * open forever (invisible, but holding a chat page and its memory). A dead worker
 * cannot clean up after itself, so the next turn sweeps.
 *
 * Reaping is deliberately conservative: only windows that this server RECORDED as
 * a task target (and that no live turn is using) are closed. The client's own
 * pages, the user's windows, and anything another tool opened are never touched.
 */
export async function reapOrphanTaskPages(port) {
  try {
    const candidates = orphanPageTargets();
    if (!candidates.length) return 0;
    const list = await getTargets(port);
    const pages = new Set(list.filter(t => t.type === 'page').map(t => t.id));

    let reaped = 0;
    for (const candidate of candidates) {
      if (!pages.has(candidate.targetId)) continue;
      // The asynchronous target-list request may have allowed a worker to
      // attach or a new turn to claim the record. Check again before closing.
      if (!isOrphanPageTarget(candidate)) continue;
      const closed = await closePageTarget(port, candidate.targetId);
      if (closed.ok) reaped += 1;
    }
    return reaped;
  } catch {
    return 0;
  }
}

async function closeTarget(port, targetId, s) {
  try { s?.close(); } catch { /* ignore */ }
  if (!targetId) return;
  return closePageTarget(port, targetId);
}

/**
 * Wait until the task page can accept input.
 *
 * Measured: the editor mounts ~1.6s after navigation, but the mode/model chips
 * only render ~2.4s in. Reading them at editor-mount time returned null, which
 * made a result look like it ran without a model or a mode. So the chips are
 * awaited too, with a bounded fallback: they are informational, and a missing
 * chip must never fail an otherwise working turn.
 */
async function waitForComposer(s, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(300);
    try {
      const st = await readState(s);
      last = st;
      if (st.composerReady && st.modeText) return st;
      // The editor is enough to start typing; stop waiting for the chip after a
      // short grace period so a UI change cannot stall every turn.
      if (st.composerReady && Date.now() > deadline - timeoutMs + 8000) return st;
    } catch (err) {
      // A blocked client must abort immediately; any other error here is just the
      // page still navigating.
      if (err.code === 'client-verification-required' || err.code === 'client-network-error') throw err;
    }
  }
  if (last?.composerReady) return last;
  throw new Error(`the task page did not become ready within ${timeoutMs}ms`);
}

function normalizeComposerText(value) {
  // ProseMirror paragraphs add blank lines to innerText, and browsers can use
  // NBSP to display consecutive spaces. Normalize comparison only: insert the
  // original prompt unchanged, preserving its intended formatting.
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n+/g, '\n').trim();
}

/** Replace any draft (fresh page or restored text) with exactly our prompt. */
async function replaceComposerText(s, prompt) {
  // ProseMirror does not accept a raw text assignment: clear it, then insert
  // through execCommand so the editor records a real edit and enables the button.
  await s.evaluate(`(() => {
    const e = document.querySelector('${SEL.editor}');
    if (!e) return false;
    e.focus();
    e.innerHTML = '<p><br></p>';
    e.dispatchEvent(new InputEvent('input', { bubbles: true }));
    return true;
  })()`).catch(() => {});
  await sleep(150);
  await s.evaluate(`(() => {
    const e = document.querySelector('${SEL.editor}');
    if (!e) return false;
    e.focus();
    const r = document.createRange();
    r.selectNodeContents(e);
    const sel = window.getSelection();
    if (sel) { sel.removeAllRanges(); sel.addRange(r); }
    document.execCommand('insertText', false, ${JSON.stringify(prompt)});
    return true;
  })()`);
}

/**
 * Click the send button, but only while the composer still holds exactly our
 * text. Returns the click outcome WITHOUT retrying.
 */
async function clickSendOnce(s, expectedText) {
  return s.evaluate(`(() => {
    const e = document.querySelector('${SEL.editor}');
    const normalize = ${normalizeComposerText.toString()};
    if (normalize(e?.innerText) !== ${JSON.stringify(expectedText)}) return 'draft-mismatch';
    const b = document.querySelector('${SEL.send}');
    if (!b) return 'absent';
    if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') return 'disabled';
    b.click();
    return 'clicked';
  })()`);
}

/**
 * Positive evidence that a message left the composer.
 *
 * `sentCount` is the primary signal, but measured runs showed it can lag behind a
 * successful send. The client clears the composer only once it accepts a message,
 * and it only starts `message_loading` / shows a stop control after a turn begins,
 * so those are independent proof that the send DID happen even when the count has
 * not caught up yet.
 */
function sendEvidence(st, before, clicked, sawDraft) {
  if (st.sentCount > before.sentCount) return { confirmSignal: 'sent-row' };
  if (!clicked) return null;
  // A cleared composer ALONE is not proof our message was accepted: in concurrent
  // runs a page can clear its composer when the client switches conversations, so
  // accepting it marked an unsent turn as delivered and let us read a different
  // conversation's reply (the "串台" bug). Require at least one independent signal
  // that a turn actually began: generation indicator, a new assistant row/text, or
  // a changed conversation id.
  if (sawDraft && (st.composerText || '') === '') {
    if (st.loadingCount > 0 || st.stopVisible) return { confirmSignal: 'turn-started' };
    if (st.recvCount > before.recvCount || (st.text && st.text !== before.text)) return { confirmSignal: 'reply-started' };
    if (st.conversationId && st.conversationId !== before.conversationId) return { confirmSignal: 'conversation-id' };
    // Bare composer clear with no corroboration: do NOT confirm. Let the caller
    // observe read-only instead of assuming the task was submitted.
    return null;
  }
  if (st.loadingCount > 0 || st.stopVisible) return { confirmSignal: 'turn-started' };
  if (st.conversationId && st.conversationId !== before.conversationId) return { confirmSignal: 'conversation-id' };
  return null;
}

/**
 * Insert the prompt and send it EXACTLY ONCE, then verify without duplicating.
 *
 * The previous loop treated "the sent-row count did not rise" as "the click was
 * swallowed" and re-inserted + re-clicked for up to 30s. Offline reproduction
 * proved the consequence: when the client accepted a message but its sent-row
 * count lagged, that loop submitted the same task a SECOND time and then reported
 * failure — a duplicate dispatch disguised as an error.
 *
 * The rule is now: at most ONE dispatch click per turn. Re-typing before the first
 * click is safe (nothing has been sent); after a click, no further click is ever
 * issued. Delivery is accepted on positive evidence (sent row, cleared composer,
 * started turn, new conversation id). If the deadline passes with a click already
 * dispatched and no evidence, the state is reported as UNKNOWN (`ok:false`,
 * `unconfirmed:true`) so the caller can re-observe read-only instead of resending.
 */
async function insertAndSend(s, prompt, before, deadlineMs, isCurrentTurn) {
  const deadline = Math.min(deadlineMs, Date.now() + 30000);
  const expectedText = normalizeComposerText(prompt);
  let attempts = 0;
  let clicks = 0;
  let lastClick = null;
  let lastState = null;
  let sawDraft = false;

  while (Date.now() < deadline) {
    checkTurnOwnership(isCurrentTurn);
    const st = await readState(s);
    lastState = st;
    attempts += 1;

    // Delivery already provable — do not touch the composer again.
    const evidence = sendEvidence(st, before, clicks > 0, sawDraft);
    if (evidence) {
      return {
        ok: true, ...evidence, attempts, clicks, state: st,
        sendMethod: clicks > 0 ? 'verified-button-click' : 'already-sent',
      };
    }

    // A click was already dispatched for this turn. NEVER click again: if it was
    // accepted, a second click duplicates the task. Keep observing until the
    // budget ends, then report the state as unknown.
    if (clicks > 0) { await sleep(400); continue; }

    // The composer must hold our text before a click can mean anything.
    if (normalizeComposerText(st.composerText) !== expectedText) {
      await replaceComposerText(s, prompt);
      await sleep(400);
      continue;
    }
    sawDraft = true;

    checkTurnOwnership(isCurrentTurn);
    lastClick = await clickSendOnce(s, expectedText);
    if (lastClick === 'clicked') clicks = 1;
    await sleep(400);
  }

  return {
    ok: false,
    // `unconfirmed` means a click WAS dispatched: the message may have been
    // delivered. `not-submitted` means no click ever landed. The caller must not
    // silently retry in either case.
    unconfirmed: clicks > 0,
    attempts, clicks, lastClick, state: lastState,
    sendMethod: 'button-click',
  };
}

/**
 * The task page's own 工作 mode.
 *
 * Each task conversation lives in 工作 / 本地电脑 so it runs on THIS machine. The
 * target opens with that mode already selected on this build; the click is kept
 * only as a fallback and its failure is not fatal.
 */
export async function ensureWorkMode(s, timeoutMs = 15000) {
  // Cold start (especially several task pages opened at once right after connect)
  // renders the editor BEFORE the mode/model chips. Reading the chip exactly once
  // produced `local mode 本地电脑 required; observed: unknown` and killed three
  // concurrent spawns in production even though every page was in 本地电脑 mode.
  // Wait for a DECISIVE chip value: null means "not rendered yet", never "wrong
  // mode". Only a chip that actually shows a different mode is a real failure.
  const deadline = Date.now() + timeoutMs;
  let st = await readState(s);
  if (!st.workTabActive) {
    await s.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(b=>(b.innerText||'').trim()==='工作'); if(b) b.click(); })()`);
    await sleep(1200);
    st = await readState(s);
  }
  let wrongMode = null;
  // Evaluate the state we already read first. When the chip is valid on the first
  // read (the normal case) this adds NO extra readState call, preserving the
  // observation timeline that callers/tests rely on.
  while (true) {
    const mode = st.modeText || '';
    if (/本地电脑/.test(mode)) return {modeText: mode, workTabActive: st.workTabActive};
    if (mode) { wrongMode = mode; break; }         // decisive, wrong mode: fail fast.
    if (Date.now() >= deadline) break;            // chip never rendered in time.
    await sleep(300);
    st = await readState(s);                       // chip not rendered yet: wait.
  }
  // Only reached when the chip never rendered in time, or rendered a wrong mode.
  // Note the distinction in the error so a caller can tell "UI not ready" (retry
  // is safe) from "client is in a different mode" (needs user action).
  const observed = wrongMode ?? st.modeText ?? 'unknown';
  const err = new Error(wrongMode
    ? `local mode 本地电脑 required; observed: ${observed}`
    : `local mode 本地电脑 could not be confirmed: the mode chip did not render within ${timeoutMs}ms (observed: unknown)`);
  err.code = wrongMode ? 'wrong-mode' : 'mode-unconfirmed';
  err.retryable = !wrongMode;
  throw err;
}

export async function waitForConversation(s, id, timeoutMs = 25000) {
  const deadline = Date.now()+timeoutMs;
  do {
    const st = await readState(s);
    // The URL carrying THIS conversation id is positive proof the right
    // conversation loaded. Requiring `sentCount > 0` on top of that was wrong for
    // 本地电脑 (local_<id>) conversations: measured runs showed their sent-row
    // count can stay 0 forever even after a successful turn. That made every
    // resume / read_result on a local_ conversation fail with "did not load; no
    // message was sent" although the conversation and its answer were right
    // there. Match the id, then allow a brief hydrate grace, but NEVER block on
    // the sent counter.
    if (st.conversationId === id && (st.recvCount > 0 || st.composerReady || st.sentCount > 0)) return st;
    await sleep(Math.min(300,Math.max(1,deadline-Date.now())));
  } while(Date.now()<deadline);
  // Last chance: the id itself may have appeared right at the deadline.
  const last = await readState(s).catch(() => null);
  if (last?.conversationId === id) return last;
  throw new Error(`conversation ${id} did not load; no message was sent`);
}

/**
 * Heuristic hint that a line looks like a preamble, NOT a verdict.
 *
 * Kept ONLY as a diagnostic hint. The completion decision no longer consults it:
 * judging an answer by its wording is unreliable in both directions (it rejects
 * a real "我会说中文。" and a long report may also start with "我"). The turn's own
 * elapsed counter is used instead — see isTurnSettled.
 */
export function looksLikePreamble(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (!t || t.length > 120) return false;
  return /^(我先|我来|我会|正在|稍等|下面我|让我|我将|先|第一步|I'?ll|I will|Let me|Going to|First,?\s|I am going)/i.test(t);
}

/**
 * Decide whether the current turn has really finished.
 *
 * Evidence order, strongest first:
 *   1. The per-turn elapsed counter on the LAST assistant row — `已处理 N 秒`
 *      means still generating (it keeps ticking through tool-call gaps, so a long
 *      task can never be mistaken for a finished one), `共用时 N 秒` means done.
 *   2. UI state — a visible loading indicator, stop control, or disabled send
 *      button always blocks completion.
 *   3. A quiet window over the answer text, used only when the counter is absent
 *      (measured on very short replies, where the element can render late).
 *
 * Measured sendBtn states on the task's OWN page (background tab):
 *   absent   -> before typing, a brief flicker right after send, AND during
 *               tool-call gaps — so absent alone proves nothing
 *   enabled  -> unsent draft, and sometimes after the turn ends (a background tab
 *               keeps the composer editable)
 *   disabled -> definitely running
 * Because `absent`/`enabled` are both ambiguous, completion is never inferred from
 * them alone; they only bound the quiet-window fallback.
 */
export function isTurnSettled({
  loadingCount = 0,
  text = '',
  sendBtn = 'absent',
  sawActive = false,
  stopVisible = false,
  sawDisabled = false,
  stablePolls = 0,
  requiredStablePolls = 25,
  // Per-turn elapsed counter of the LAST assistant row (see stateExpression).
  timerRunning = false,
  timerDone = false,
} = {}) {
  if (!text) return false;
  // Definitive "still running" signals. A visible loading indicator, a stop
  // control, or a disabled send button all block completion.
  if (loadingCount > 0 || stopVisible || sendBtn === 'disabled') return false;
  // No proof the turn ever started: we are looking at pre-send state or a stale
  // answer from before our prompt. The caller sets sawActive on send-confirm, so
  // a very fast turn (never observed loading) still qualifies.
  if (!sawActive) return false;

  // POSITIVE EVIDENCE FIRST — never guess from the answer's wording.
  //
  // The per-turn counter is the only signal that separates "paused inside a tool
  // call" from "finished": measured live, it keeps ticking ("已处理 8 秒" ->
  // "已处理 9 秒" -> …) for minutes while the text does not grow, then flips to
  // "共用时 N 秒" exactly when the turn ends. So:
  //   timerRunning -> NOT settled, regardless of how long the gap is.
  //   timerDone    -> settled now (a positive completion marker).
  // Both are read from the LAST row only, so an earlier finished row's 共用时 can
  // never mark a brand-new turn as done.
  if (timerRunning) return false;
  if (timerDone) return true;

  // The counter is missing/empty — measured on very short replies, where the
  // element can be absent for the first seconds. Fall back to a quiet window. This
  // fallback therefore does NOT have to out-guess long tool calls: any long gap
  // shows the counter, and would have returned above.
  // Fast path: button disappeared after the turn was active.
  if (sendBtn === 'absent' && sawDisabled && stablePolls >= 3) return true;

  return stablePolls >= requiredStablePolls;
}

/**
 * Send one task in this page target and wait for the REAL end of the turn.
 *
 * Completion uses button transitions or a conservative quiet-window fallback.
 * A visible loading or stop control always blocks completion. A short reply is therefore returned as soon
 * as it is actually finished instead of after a fixed 45s hold.
 */
export async function runTurnInPage(s, options) {
  const context = {};
  const started = Date.now();
  try {
    return await observeTurnInPage(s, options, context);
  } catch (err) {
    const failure = err instanceof Error ? err : new Error(String(err));
    failure.partialText = context.partialText;
    failure.conversationId = context.conversationId;
    failure.elapsedMs = Date.now() - started;
    throw failure;
  }
}

async function observeTurnInPage(s, { prompt, onProgress, deadlineMs, isCurrentTurn, dispatchKey = null, stallMs = STALL_MS }, context) {
  checkTurnOwnership(isCurrentTurn);
  const before = await readState(s);
  context.conversationId = before.conversationId ?? null;
  let observedText = '';
  // A turn's reply must come from a NEW assistant row appended AFTER our send.
  // The old rule accepted any text change (`recvCount > before || text !== before`),
  // which in concurrent runs adopted ANOTHER conversation's streamed answer and
  // wrote it into this agent's record — the "串台" bug. Pin the row baseline and
  // never adopt text until a new row actually appears.
  const anchorRecvCount = before.recvCount;
  let sawNewRow = false;
  let pinnedId = null; // the conversation id to which THIS turn's reply belongs
  const observe = state => {
    // A fresh chat legitimately changes id (provisional `local_<id>` -> the real
    // numeric id) around the time the first reply row appears. So we pin the id
    // AT THE MOMENT our first new row shows up, and only flag a drift if the id
    // changes AFTER that — that is the "串台" case where another conversation's
    // transcript/reply replaces ours mid-turn.
    if (state.recvCount > anchorRecvCount && !sawNewRow) {
      sawNewRow = true;
      pinnedId = state.conversationId ?? context.conversationId ?? null;
      if (pinnedId) context.conversationId = pinnedId;
    }
    if (state.conversationId) {
      if (pinnedId && state.conversationId !== pinnedId) {
        // A provisional id may still be replaced by the client's real id shortly
        // after the first row; that is a normal transition, not a drift.
        if (/^local_/.test(pinnedId) && !/^local_/.test(state.conversationId)) {
          pinnedId = state.conversationId;
          context.conversationId = pinnedId;
        } else {
          context.conversationSwitched = { from: pinnedId, to: state.conversationId };
        }
      } else if (!pinnedId && (!context.conversationId || /^local_/.test(context.conversationId))) {
        context.conversationId = state.conversationId;
      }
    }
    // Only text from a confirmed new row belongs to this turn. Pre-existing text
    // (a previous answer, or another conversation's answer leaking into the DOM)
    // is ignored until our own reply row appears.
    if (sawNewRow && state.text) observedText = state.text;
    context.partialText = observedText || undefined;
    return state;
  };

  // Send by CLICKING the button, never by a synthetic Enter.
  //
  // Measured: CDP `Input.dispatchKeyEvent` is routed to the window that owns OS
  // focus, so with two task windows open only the focused one would send and the
  // other silently did nothing. A click the client swallows is retried, but only
  // BEFORE any click has been dispatched — after that, resending is forbidden
  // (see insertAndSend). The dispatch record below is the send receipt.
  const sentResult = await insertAndSend(s, prompt, before, deadlineMs, isCurrentTurn);
  const dispatch = {
    key: dispatchKey,
    state: sentResult.ok ? 'confirmed' : (sentResult.unconfirmed ? 'unconfirmed' : 'not-sent'),
    confirmedBy: sentResult.confirmSignal ?? null,
    clicks: sentResult.clicks ?? 0,
    attemptedAt: new Date().toISOString(),
    sentCountBefore: before.sentCount,
    sentCountAfter: sentResult.state?.sentCount ?? null,
  };
  if (!sentResult.ok) {
    // A click was dispatched but never confirmed: the message may or may not have
    // been delivered. Reporting a hard "failed" here is what invites a resend and
    // produces duplicates, so the stage says exactly how much is unknown.
    return {
      ok: false,
      stage: sentResult.unconfirmed ? 'send-unconfirmed' : 'send-failed',
      outcome: 'indeterminate',
      mayHaveBeenSent: Boolean(sentResult.unconfirmed),
      error: sentResult.unconfirmed
        ? 'a send click was dispatched but the client never confirmed delivery; the task may or may not have been submitted — do not resend without checking'
        : 'the prompt could not be submitted; no message was sent',
      dispatch,
      sendMethod: sentResult.sendMethod,
      diagnostic: { attempts: sentResult.attempts, clicks: sentResult.clicks, lastClick: sentResult.lastClick },
      conversationId: context.conversationId ?? before.conversationId ?? null,
    };
  }
  observe(sentResult.state);
  const sendMethod = sentResult.sendMethod;

  // The send is already verified by insertAndSend. A fresh draft only gets its
  // conversation id once the server accepts the message, usually within a couple
  // of seconds — but that assignment is NOT a precondition for reading the reply,
  // and measured runs showed it can lag well past 25s while the answer streams
  // normally. Waiting for it up front used to discard a completed turn and report
  // "no conversation id", so the id is now collected opportunistically while the
  // reply is watched, and only reported as missing at the end.
  const started = Date.now();
  let st = observe(await readState(s));
  let conversationId = st.conversationId || context.conversationId;
  // A conversation id is useful for resuming but must never hold the result
  // hostage. We already collected it opportunistically during polling; give the
  // client a SHORT grace period only, then return the answer we have.
  const ID_GRACE_MS = 2000;

  /**
   * Completion: see `isTurnSettled`. The streaming indicator must be gone and the
   * client must show the turn as finished (the elapsed footer), or — for a build
   * that omits that footer — the answer must have stayed identical across several
   * polls. Both are state transitions, not fixed delays.
   */
  let stablePolls = 0;
  // Sending was verified (the prompt appeared as a sent row), so the turn is
  // provably active from here on. This also covers tasks so fast that no poll
  // ever observes loading>0 or a disabled button.
  let sawActive = true;
  let sawDisabled = false;
  let candidateText = '';
  let lastBeat = 0;
  let lastLiveAt = 0;
  // Resets on any observable progress: active generation, a new reply row, or new
  // text. It is NOT a wall-clock task limit.
  let lastActivityAt = Date.now();

  polling: while (Date.now() < deadlineMs) {
    await sleep(400);
    checkTurnOwnership(isCurrentTurn);
    st = observe(await readState(s));

    // If the page drifted to a different conversation, the text we can see is NOT
    // ours. Never attribute it to this turn: stop observation as indeterminate so
    // the caller recovers the real answer read-only instead of us writing another
    // conversation's reply into this agent's record (the "串台" bug).
    if (context.conversationSwitched) {
      return {
        ok: false,
        stage: 'conversation-switched',
        outcome: 'indeterminate',
        mayHaveBeenSent: true,
        dispatch: { ...dispatch, state: 'confirmed' },
        send: { ...dispatch, state: 'confirmed', method: sendMethod, confirmedBy: dispatch.confirmedBy ?? 'reply-observed' },
        conversationId: context.conversationId ?? conversationId,
        conversationSwitched: context.conversationSwitched,
        partialText: observedText || undefined,
        sawActive, sawDisabled,
        elapsedMs: Date.now() - started,
        error: `the task page switched from conversation ${context.conversationSwitched.from} to ${context.conversationSwitched.to} while the turn was running, so the visible reply is not this turn's; the task may still be running in its own conversation — re-read it instead of re-sending`,
      };
    }

    // Track the conversation id, and KEEP UPGRADING it: a fresh 本地电脑 chat
    // starts as a provisional `local_<id>` and is later replaced by the client's
    // real numeric id. The old `if (!conversationId)` froze the provisional value,
    // so the stored handle was a `local_` id that no later read_result could open
    // ("conversation local_… did not load"). Always prefer the non-provisional id.
    const provisionalId = (id) => !id || /^local_/.test(id);
    if (st.conversationId && (provisionalId(conversationId) || st.conversationId !== conversationId)) {
      if (provisionalId(conversationId) || !provisionalId(st.conversationId)) {
        conversationId = st.conversationId;
        // Report the id the instant it appears/changes, not on the heartbeat, so a
        // fast turn or an early worker exit still persists a resumable handle.
        try { onProgress?.({ phase: 'conversation-id', conversationId }); } catch { /* ignore */ }
      }
    }

    // Publish liveness on EVERY poll (throttled below), including while generation
    // is active. The old code only published in the 'reply' branch AFTER the
    // active-generation `continue`, so a long tool-using turn that kept the button
    // disabled never recorded any live state — the parent saw empty text/turnActive
    // for the whole run. Include the current reply text when we have one.
    if (Date.now() - lastBeat > 1200) {
      lastBeat = Date.now();
      try {
        onProgress?.({
          phase: 'polling', conversationId, elapsedMs: Date.now() - started,
          loading: st.loadingCount, sendBtn: st.sendBtn, stopVisible: st.stopVisible,
          ...(observedText || candidateText ? { text: observedText || candidateText } : {}),
        });
      } catch { /* never fail a turn from a callback */ }
    }

    // A disabled button or an active loading indicator proves generation is
    // ongoing. CRITICAL: reset the stable counter here. Otherwise a preamble
    // left over from an earlier quiet spell would keep its accumulated count and
    // be accepted the instant loading clears — a false completion.
    // The per-turn counter ticking ("已处理 N 秒") is the same kind of proof and
    // must reset the window too: that is exactly the long tool-call gap.
    if (st.loadingCount > 0 || st.sendBtn === 'disabled' || st.stopVisible || st.timerRunning) {
      stablePolls = 0;
      lastActivityAt = Date.now();
      if (st.loadingCount > 0) sawActive = true;
      if (st.sendBtn === 'disabled') sawDisabled = true;
      if (st.timerRunning) sawActive = true;
      continue;
    }

    // No generation and no new text for the stall window: the page is blocked or
    // the reply was lost. End with an UNKNOWN result instead of polling forever;
    // the task was sent, so the caller re-reads rather than re-sends.
    if (Date.now() - lastActivityAt > stallMs) {
      return {
        ok: false,
        stage: observedText ? 'timeout-partial' : 'timeout-no-reply',
        outcome: 'observation-ended',
        mayHaveBeenSent: true,
        dispatch: { ...dispatch, state: 'confirmed' },
        send: { ...dispatch, state: 'confirmed', method: sendMethod, confirmedBy: dispatch.confirmedBy ?? 'reply-observed' },
        conversationId,
        partialText: observedText || undefined,
        sawActive,
        sawDisabled,
        lastSendBtn: st?.sendBtn,
        lastLoading: st?.loadingCount,
        elapsedMs: Date.now() - started,
        error: `the task was sent but the client showed no generation and no new reply for ${Math.round(stallMs / 1000)}s; it may be blocked by a network error or verification challenge, or the reply was lost — re-read the conversation instead of re-sending`,
      };
    }

    // Require a NEW assistant row before adopting any text. The previous rule also
    // accepted a bare text change, which let another conversation's streamed reply
    // be taken as this turn's answer in concurrent runs.
    if (!sawNewRow) { stablePolls = 0; continue; }
    lastActivityAt = Date.now();

    if (!st.text) { stablePolls = 0; continue; }

    if (st.text !== candidateText) {
      candidateText = st.text;
      stablePolls = 0;
    }
    stablePolls += 1;

    // Publish what the child is producing while the turn is still running, so a
    // caller reading agent_status sees the current message/tool progress instead
    // of an opaque "working". Throttled because this lands in the shared store.
    if (candidateText && Date.now() - lastLiveAt > 1200) {
      lastLiveAt = Date.now();
      try {
        onProgress?.({
          phase: 'reply', text: candidateText,
          loading: st.loadingCount, sendBtn: st.sendBtn, stopVisible: st.stopVisible,
          conversationId, elapsedMs: Date.now() - started,
        });
      } catch { /* a callback must never fail a turn */ }
    }

    // NO content-based gate here. The per-turn elapsed counter (read from the last
    // row) is the authoritative progress signal: it keeps ticking during tool gaps
    // and flips to 共用时 on completion, so isTurnSettled can decide from positive
    // evidence instead of guessing whether the text "looks like" a preamble.
    if (!isTurnSettled({
      loadingCount: st.loadingCount,
      stopVisible: st.stopVisible,
      text: candidateText,
      sendBtn: st.sendBtn,
      sawActive,
      sawDisabled,
      stablePolls,
      timerRunning: Boolean(st.timerRunning),
      timerDone: Boolean(st.timerDone),
    })) continue;

    // The answer is in hand. A brief grace period to publish the id; after that
    // return immediately — callers must not wait up to 90s for a reply they
    // already have.
    const idGraceDeadline = Math.min(deadlineMs, Date.now() + ID_GRACE_MS);
    while (!conversationId && Date.now() < idGraceDeadline) {
      await sleep(250);
      checkTurnOwnership(isCurrentTurn);
      st = observe(await readState(s));
      if (st.conversationId) conversationId = st.conversationId;
      // A quiet answer can resume streaming while the client publishes its id.
      // Never return a cached verdict after observing renewed work or new text.
      if (st.loadingCount > 0 || st.sendBtn === 'disabled' || st.stopVisible
          || st.text !== candidateText || st.timerRunning) {
        stablePolls = 0;
        if (st.sendBtn === 'disabled') sawDisabled = true;
        continue polling;
      }
    }

    return {
      ok: true,
      text: candidateText,
      // Name the evidence actually used, so a reader can tell a positive client
      // completion marker from the weaker quiet-window fallback.
      completionSignal: st.timerDone ? 'turn-timer-done'
        : (st.sendBtn === 'absent' && sawDisabled ? 'send-button-cleared' : 'quiet-window'),
      turnTimer: st.turnTimer ?? null,
      conversationId,
      resumable: Boolean(conversationId),
      sentCount: st.sentCount,
      recvCount: st.recvCount,
      sawActive,
      elapsedMs: Date.now() - started,
      modeText: st.modeText,
      url: st.url,
      dispatch: { ...dispatch, state: 'confirmed' },
      mayHaveBeenSent: true,
      send: { ...dispatch, state: 'confirmed', method: sendMethod, confirmedBy: dispatch.confirmedBy ?? 'reply-observed' },
    };
  }

  return {
    ok: false,
    stage: observedText ? 'timeout-partial' : 'timeout-no-reply',
    outcome: 'observation-ended',
    // The send was confirmed, so Doubao definitely received the task. What we
    // lack is the END of the turn, not the dispatch. Keeping that distinction is
    // what lets a caller resume observation instead of re-sending.
    mayHaveBeenSent: true,
    dispatch: { ...dispatch, state: 'confirmed' },
    send: { ...dispatch, state: 'confirmed', method: sendMethod, confirmedBy: dispatch.confirmedBy ?? 'reply-observed' },
    conversationId,
    partialText: observedText || undefined,
    sawActive,
    sawDisabled,
    lastSendBtn: st?.sendBtn,
    lastLoading: st?.loadingCount,
    elapsedMs: Date.now() - started,
    error: observedText
      ? `the turn did not report completion within the observation budget; last text (${observedText.length} chars) may be partial. The task WAS sent — re-read the conversation instead of re-sending`
      : 'no reply appeared within the observation budget, but the task WAS sent — re-read the conversation instead of re-sending',
  };
}

/**
 * Drive one task in a dedicated page target.
 *
 * Returns the reply text, or an error describing exactly what was observed.
 */
export async function runDoubaoGui({ task, cwd, timeoutMs, config, port, conversationId, agentId, turnId, onProgress, dispatchKey = null }) {
  const c = config.doubao || {};
  // 0 / unset means NO LIMIT. There is no way to terminate the child, so it must
  // run to completion; the caller tracks it through live status instead of racing
  // a timer. A non-zero value is only a safety ceiling for a wedged page.
  const configured = timeoutMs !== undefined && timeoutMs !== null ? Number(timeoutMs) : Number(c.turnTimeoutMs);
  const budget = Number.isFinite(configured) && configured > 0 ? Math.max(30000, configured) : Infinity;
  const deadline = Date.now() + budget;
  let target = null;
  const isCurrentTurn = agentId ? () => isTurnActive(agentId,turnId) : undefined;

  try {
    checkTurnOwnership(isCurrentTurn);
    // Never start or relaunch the client here. Restarting closes the user's open
    // window, so that stays an explicit, user-approved action in connect.
    if (!(await cdpAlive(port))) {
      const found = findClient(c.executablePath);
      return {
        ok: false,
        target: 'doubao-gui',
        stage: 'not-connected',
        error: 'The Doubao client is not reachable over CDP, so no task was sent.',
        client: { found: Boolean(found.path), path: found.path, source: found.source },
        nextSteps: found.path
          ? ['Ask the user for permission to restart the Doubao client with its debugging port, then call connect.']
          : [
              'The Doubao installation was not found. Ask the user for the absolute path to Doubao.exe.',
              'Save it with configure { executablePath }, then call status, then connect.',
            ],
      };
    }

    const resumeId = conversationId;

    // Clean up windows orphaned by a worker that died mid-turn before adding more.
    try { await reapOrphanTaskPages(port); } catch { /* never block a turn on cleanup */ }

    const bootUrl = resumeId ? `doubao://doubao-chat/chat/${resumeId}` : 'doubao://doubao-chat/chat';
    checkTurnOwnership(isCurrentTurn);
    try {
      target = await createTaskTarget(port);
      await target.s.send('Page.navigate', { url: bootUrl });
    } catch (err) {
      if (agentId && err.orphanTargetId) recordPageTarget(agentId,err.orphanTargetId,turnId);
      return {
        ok: false,
        target: 'doubao-gui',
        stage: 'no-page-target',
        error: `could not open a dedicated task page in the Doubao client: ${String(err?.message || err)}`,
        nextSteps: ['Make sure the Doubao client window is open, then retry. The visible window was left untouched.'],
      };
    }

    const s = target.s;
    // Record the target IMMEDIATELY, before the page even boots: a worker that is
    // killed at any point after the window exists must leave a trail, otherwise the
    // orphaned window can never be identified and closed.
    if (agentId) {
      try { recordPageTarget(agentId, target.targetId, turnId); } catch { /* cleanup is best effort */ }
    }
    await waitForComposer(s,Math.max(1,Math.min(45000,deadline-Date.now())));
    checkTurnOwnership(isCurrentTurn);

    if (resumeId) await waitForConversation(s,resumeId,Math.min(25000,Math.max(1,deadline-Date.now())));
    const work = await ensureWorkMode(s);
    const model = await readModelLabel(s);
    const prompt = buildChildPrompt(task, cwd, config, Boolean(resumeId));

    try { onProgress?.({ phase: 'sending', conversationId: resumeId }); } catch { /* ignore */ }

    const turn = await runTurnInPage(s, {
      prompt,
      onProgress,
      deadlineMs: deadline,
      isCurrentTurn,
      dispatchKey,
      stallMs: Number(c.stallMs) > 0 ? Number(c.stallMs) : STALL_MS,
    });

    if (!turn.ok) {
      return {
        ok: false,
        target: 'doubao-gui',
        stage: turn.stage,
        outcome: turn.outcome,
        error: turn.error,
        partialText: turn.partialText,
        conversationId: turn.conversationId || resumeId,
        mode: { modeText: work.modeText },
        elapsedMs: turn.elapsedMs,
        // Surfaced so a caller (and a test) can see what was actually observed
        // instead of only a generic stage name.
        diagnostic: turn.diagnostic,
        sendMethod: turn.sendMethod,
        // The send receipt: whether the message left the composer, and how that
        // was confirmed. Persisted so a later reader never has to guess.
        dispatch: turn.dispatch ?? null,
        mayHaveBeenSent: Boolean(turn.mayHaveBeenSent),
        send: turn.send ?? null,
      };
    }

    return {
      ok: true,
      target: 'doubao-gui',
      transport: 'cdp',
      mode: { modeText: work.modeText, workTabActive: true },
      cwd,
      model,
      text: turn.text,
      userRows: turn.sentCount,
      assistantRows: turn.recvCount,
      conversationId: turn.conversationId,
      conversation: { conversationId: turn.conversationId, url: turn.url, resumed: Boolean(resumeId) },
      resumed: Boolean(resumeId),
      // A turn can complete without the client publishing a conversation id; the
      // reply is still valid, it just cannot be resumed. Say so instead of failing.
      resumable: turn.resumable,
      ...(turn.resumable ? {} : {
        resumeNote: 'the client did not publish a conversation id for this turn, so this child cannot be resumed; its reply is still returned.',
      }),
      // Reported so callers can see the completion signal that was actually used.
      completion: { signal: turn.completionSignal, sawActive: turn.sawActive, elapsedMs: turn.elapsedMs },
      dispatch: turn.dispatch ?? null,
      mayHaveBeenSent: true,
      send: turn.send ?? null,
      note: 'Ran in a 工作 conversation in 本地电脑 mode; read back from the Doubao desktop client UI with Doubao own tools and its default model.',
    };
  } catch (err) {
    return { ok: false, target: 'doubao-gui', stage: err?.code || 'exception', error: String(err?.message || err),
      partialText:err?.partialText, conversationId:err?.conversationId || conversationId, elapsedMs:err?.elapsedMs };
  } finally {
    if (target) {
      const closed = await closeTarget(port, target.targetId, target.s);
      // The window is closed by this process, so drop the trail: a later sweep must
      // not try to close an id that is already gone.
      if (agentId && closed?.ok) {
        try { clearPageTarget(agentId, turnId); } catch { /* ignore */ }
      }
    }
    try { target?.browser?.close(); } catch { /* ignore */ }
  }
}

/**
 * Re-read the LAST assistant reply of an existing conversation, read-only.
 *
 * This is the recovery path for `pending_result` / `unconfirmed`: the task was
 * (or may have been) submitted, but observation ended before the answer arrived.
 * Instead of posting the instruction again, reopen the child's own conversation
 * and read what is already there.
 *
 * It NEVER types into the composer and NEVER clicks send. The only interaction is
 * navigation to the stored conversation id.
 */
export async function reobserveConversation({ conversationId, config, port, timeoutMs, agentId, turnId, onProgress }) {
  if (!conversationId) {
    return { ok: false, stage: 'no-conversation', error: 'no stored conversation id to read; a result cannot be recovered read-only' };
  }
  const c = config?.doubao || {};
  const budget = Math.max(5000, Number(timeoutMs) || 30000);
  const deadline = Date.now() + budget;
  const p = Number(port) || Number(c.cdpPort) || 9223;
  // Read-only re-observation must NOT use `isTurnActive`: that predicate requires
  // `status === 'working'`, but recovery is called for `pending_result` /
  // `unconfirmed` / `error` — exactly the statuses that are not working. Using it
  // made every read_result fail with "this worker no longer owns the current turn"
  // and forced callers to scrape the client over raw CDP. Guard the TURN IDENTITY
  // instead, so a replaced turn is still rejected while an unresolved one can be
  // read back.
  const isCurrentTurn = agentId ? () => isTurnCurrent(agentId, turnId) : undefined;
  let target = null;

  try {
    if (!(await cdpAlive(p))) {
      return { ok: false, stage: 'not-connected', error: 'The Doubao client is not reachable over CDP, so the existing result could not be read.' };
    }
    target = await createTaskTarget(p);
    await target.s.send('Page.navigate', { url: `doubao://doubao-chat/chat/${conversationId}` });
    const s = target.s;
    await waitForComposer(s, Math.max(1, Math.min(45000, deadline - Date.now())));
    checkTurnOwnership(isCurrentTurn);
    await waitForConversation(s, conversationId, Math.max(1, Math.min(25000, deadline - Date.now())));

    let st = await readState(s);
    let candidate = st.text || '';
    let stablePolls = 0;
    let sawDisabled = st.sendBtn === 'disabled';
    const started = Date.now();

    while (Date.now() < deadline) {
      await sleep(400);
      checkTurnOwnership(isCurrentTurn);
      st = await readState(s);
      try { onProgress?.({ phase: 'reobserving', conversationId, elapsedMs: Date.now() - started }); } catch { /* ignore */ }

      if (st.loadingCount > 0 || st.sendBtn === 'disabled' || st.stopVisible) {
        stablePolls = 0;
        if (st.sendBtn === 'disabled') sawDisabled = true;
        continue;
      }
      const text = st.text || '';
      if (!text) { stablePolls = 0; continue; }
      if (text !== candidate) { candidate = text; stablePolls = 0; }
      stablePolls += 1;

      if (isTurnSettled({
        loadingCount: st.loadingCount,
        stopVisible: st.stopVisible,
        text: candidate,
        sendBtn: st.sendBtn,
        // A resumed conversation proves the turn happened; the answer we read is
        // the settled last reply. No send is in flight from this process.
        sawActive: true,
        sawDisabled,
        stablePolls,
      })) {
        return {
          ok: true, settled: true, text: candidate, conversationId: st.conversationId || conversationId,
          stillRunning: false, recvCount: st.recvCount, url: st.url, elapsedMs: Date.now() - started,
        };
      }
    }

    const stillRunning = Boolean(st && (st.loadingCount > 0 || st.sendBtn === 'disabled' || st.stopVisible));
    return {
      ok: true, settled: false, stillRunning,
      text: candidate || st?.text || null,
      conversationId: st?.conversationId || conversationId,
      recvCount: st?.recvCount ?? null, url: st?.url, elapsedMs: Date.now() - started,
    };
  } catch (err) {
    if (err?.code === 'turn-superseded') throw err;
    return { ok: false, stage: err?.code || 'exception', error: String(err?.message || err) };
  } finally {
    if (target) await closeTarget(p, target.targetId, target.s);
    try { target?.browser?.close(); } catch { /* ignore */ }
  }
}

export async function doubaoGuiStatus(port = 9223, dllPath = '') {
  const found = findClient(dllPath);
  const alive = await cdpAlive(port);
  if (!alive) {
    return {
      ready: false,
      client: { found: Boolean(found.path), path: found.path, source: found.source },
      cdp: false,
      port,
      nextStep: found.path
        ? 'Client found but not listening on the CDP port. Ask the user for permission to restart it, then call connect.'
        : 'Client not found. Ask the user for the absolute path to Doubao.exe, save it with configure { executablePath }, then call status again and connect.',
    };
  }
  let targets;
  try {
    targets = await getTargets(port);
  } catch (err) {
    return {
      ready: false,
      client: { found: Boolean(found.path), path: found.path, source: found.source },
      cdp: false, port, error: `CDP unreachable: ${String(err?.message || err)}`,
    };
  }
  const chat = targets.find(t => t.type === 'page' && t.url.includes('doubao-chat/chat'));
  if (!chat) {
    return {
      ready: false,
      client: { found: Boolean(found.path), path: found.path, source: found.source },
      cdp: true, port, chatPage: false,
      targets: targets.map(t => ({ type: t.type, url: t.url })),
      nextStep: 'The CDP port answers but no Doubao chat page is open. Ask the user to open the client window, then call status again.',
    };
  }
  const s = await connectDoubaoChat(port);
  try {
    const state = await readState(s);
    return {
      ready: true,
      client: { found: Boolean(found.path), path: found.path, source: found.source },
      cdp: true, port, chatPage: true,
      modeText: state.modeText,
      modelText: await readModelLabel(s),
      assistantRows: state.recvCount,
      workTabActive: state.workTabActive,
    };
  } finally { s.close(); }
}

/**
 * Start or relaunch the client so its CDP port opens.
 *
 * This CLOSES a running client first: Doubao is single-instance, so starting it
 * again with the debugging flag would only focus the existing window. Callers
 * must obtain the user's consent before invoking this.
 */
export async function connectDoubao({ exe, port = 9223, restart = true } = {}) {
  const { ensureClient } = await import('./client-locator.mjs');
  if (await cdpAlive(port)) {
    return { ok: true, action: 'already-connected', port, status: await safeStatus(port, exe) };
  }
  if (!restart) {
    return {
      ok: false,
      action: 'refused',
      port,
      error: 'restart:false was requested but the client is not listening on the CDP port.',
    };
  }
  const result = await ensureClient({ exe, port });
  if (!result.ok) {
    return {
      ok: false,
      action: result.action,
      port,
      ...(result.exe ? { exe: result.exe } : {}),
      ...(result.source ? { source: result.source } : {}),
      error: result.reason,
    };
  }
  return {
    ok: true,
    action: result.action,
    port,
    exe: result.exe,
    source: result.source,
    status: await safeStatus(port, exe),
  };
}

/**
 * Status that never hangs or throws.
 *
 * Right after a launch the CDP endpoint answers before the chat page finishes
 * booting, so a DOM query can stall. A status read must never be the thing that
 * makes a connect call appear frozen.
 */
export async function safeStatus(port, exe, timeoutMs = 12000) {
  let timer;
  try {
    return await Promise.race([
      doubaoGuiStatus(port,exe),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`status timed out after ${timeoutMs}ms`)),timeoutMs);}),
    ]);
  } catch(err) {
    return {ready:false,cdp:await cdpAlive(port),port,note:String(err.message),nextStep:'Check the client and retry status.'};
  } finally { clearTimeout(timer); }
}
