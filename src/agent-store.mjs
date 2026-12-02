/**
 * Persistent child-agent state, shared across MCP clients.
 *
 * This server is not DSH-specific: Codex, Claude Code and any other MCP client
 * can call it. There is no reliable, uniform "who am I" signal in the MCP stdio
 * transport — clients differ in what they export — so ownership is EXPLICIT:
 * the caller passes an `owner` string and only sees agents of that owner.
 *
 * CONCURRENCY. A turn may run in a detached worker while the MCP server, other
 * workers, and other clients keep reading and writing the same file. The
 * original implementation did read-modify-write on the whole file with no
 * mutual exclusion, so two concurrent turns could lose each other's updates, and
 * an unreadable file was silently treated as "no agents" — which deleted every
 * record on the next write. Both are fixed here:
 *   - every mutation runs under a cross-process lock file;
 *   - writes go to a temp file and are renamed into place, so a reader never
 *     observes a half-written file and a crash cannot truncate the store;
 *   - a corrupt store is an ERROR, never a silent empty list.
 *
 * LIVENESS. A detached worker that dies (killed, client restart, stuck CDP call)
 * used to leave its agent at `working` forever. Each worker now publishes a
 * heartbeat, and readers reconcile `working` against actual process liveness.
 *
 * Records live in a neutral location and hold no credentials and no message
 * bodies, only the handle needed to resume a Doubao conversation.
 */
import fs from 'node:fs';
import { withFileLock, atomicWriteJson, pidAlive } from './files.mjs';
import { writeResult, pendingResults, removeResult } from './result-journal.mjs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from './config.mjs';
import { extractParentQuestion, DEFAULT_ASK_PARENT_TAG } from './provider-doubao.mjs';

/**
 * A lock is broken only when its owning process is provably dead. A time-based
 * expiry is NOT used while the owner is alive: a critical section here is a few
 * milliseconds of JSON I/O, so an over-long wait means contention or a slow
 * disk — deleting a live owner's lock would let two writers into the critical
 * section, which is exactly the corruption this lock exists to prevent.
 */
/** A worker that has not refreshed its heartbeat in this long is considered gone. */
export const WORKER_STALE_MS = 90000;
/** Grace for a `working` row that has not attached its pid yet. */
const NO_WORKER_GRACE_MS = 45000;

export function storeDir() {
  return process.env.DOUBAO_MCP_HOME || path.join(os.homedir(), '.doubao-mcp');
}

function storePath() {
  return path.join(storeDir(), 'agents.json');
}

function lockPath() {
  return path.join(storeDir(), 'agents.lock');
}

const withStoreLock = fn => withFileLock(lockPath(),fn);

/** Read the store. ENOENT means a fresh store; anything else is a real error. */
function readAll() {
  const p = storePath();
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw new Error(`cannot read agent store ${p}: ${err?.message || err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Never silently degrade to [] here: the next write would erase everything.
    throw new Error(`agent store ${p} is corrupt (${err?.message || err}); refusing to treat it as empty`);
  }
  const ids = new Set();
  if (!parsed || Array.isArray(parsed) || !Array.isArray(parsed.agents)
      || parsed.agents.some(a => {
        if (!a || Array.isArray(a) || typeof a.id !== 'string' || !a.id.trim() || ids.has(a.id)) return true;
        ids.add(a.id);
        return false;
      })) {
    throw new Error(`agent store ${p} has an invalid structure; refusing to overwrite corrupt data`);
  }
  return parsed.agents;
}

/** Atomic replace: write a temp file, then rename over the real one. */
function writeAll(agents) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Completion is not acknowledgement that the caller received the result.
  // Never evict a task merely because newer tasks were created after it.
  atomicWriteJson(p,{version:2,agents});
  return agents;
}

/**
 * True when a record's worker process is gone or has stopped heartbeating.
 *
 * Liveness must come from something ONLY a running process can refresh — its pid
 * and heartbeat. Record age alone is not proof of life: `recordPageTarget` and
 * other bookkeeping writes bump `updatedAt`, which previously made a dead worker
 * look alive indefinitely.
 */
function workerIsDead(rec) {
  const w = rec?.worker;
  if (!w) {
    // No worker was ever recorded. A turn in this design always attaches its pid
    // first, so this is either a legacy row or one that died before attaching.
    // Grace of NO_WORKER_GRACE_MS avoids racing a turn that is just starting.
    const age = Date.now() - Date.parse(rec?.turnStartedAt || rec?.updatedAt || rec?.lastTurnAt || 0);
    return !(age < NO_WORKER_GRACE_MS);
  }
  if (w.pid && !pidAlive(w.pid)) return true;
  const beat = Date.now() - Date.parse(w.heartbeatAt || w.startedAt || w.at || 0);
  return !Number.isFinite(beat) || beat > WORKER_STALE_MS;
}

/**
 * Reconcile one record with reality.
 *
 * A `working` record whose worker is gone is reported as an error, not as work
 * in progress, so a caller can never wait forever on a process that no longer
 * exists.
 */
function reconcile(rec) {
  if (!rec || rec.status !== 'working') return rec;
  if (!workerIsDead(rec)) return rec;
  const w = rec.worker || {};
  return {
    ...rec,
    status: 'error',
    lastError: `the detached worker for this turn is gone (pid ${w.pid ?? 'unknown'}), so the turn never recorded a result`,
    workerLostAt: new Date().toISOString(),
    // A dead worker's last live text is still the only evidence of what the turn
    // produced; keep it as a partial rather than silently dropping it.
    ...(rec.partialReply ? {} : (rec.liveReply ? { partialReply: String(rec.liveReply) } : {})),
    live: null,
  };
}

/** Agents belonging to one owner, newest last. */
export function listAgents(owner) {
  recoverResults();
  const all = readAll().map(reconcile);
  if (owner === undefined || owner === null) return all;
  return all.filter(a => normalizeOwner(a.owner) === normalizeOwner(owner));
}

export function getAgent(id) {
  recoverResults();
  return reconcile(readAll().find(a => a.id === id));
}

/** Resolve within an owner's namespace by id or label. */
export function resolveAgent({ agentId, label, owner }) {
  if (agentId) {
    const byId = getAgent(agentId);
    if (!byId) return undefined;
    // An explicit id is authoritative; ownership only gates listing/bulk ops.
    // Passing owner additionally pins it to that owner.
    if (owner === undefined || owner === null) return byId;
    return normalizeOwner(byId.owner) === normalizeOwner(owner) ? byId : undefined;
  }
  if (label) {
    const matches = listAgents(owner).filter(a => a.label === label);
    return matches.length ? matches[matches.length - 1] : undefined;
  }
  return undefined;
}

/**
 * The child that was already started for one caller idempotency key.
 *
 * `spawn` mints a fresh agentId per call, so replay protection cannot live on a
 * single record: a caller retry would otherwise create a second child and dispatch
 * the same task twice. The key is scoped to the owner namespace.
 */
export function findByDispatchKey(owner, key) {
  if (!key) return undefined;
  return listAgents(owner).find(a => a.dispatch?.key === key);
}

export function upsertAgent(patch) {
  return withStoreLock(() => {
    const all = readAll();
    const idx = all.findIndex(a => a.id === patch.id);
    const now = new Date().toISOString();
    if (idx >= 0) {
      all[idx] = { ...all[idx], ...patch, updatedAt: now };
      writeAll(all);
      return all[idx];
    }
    const record = { createdAt: now, updatedAt: now, turns: 0, status: 'idle', lastQuestion: null, ...patch };
    all.push(record);
    writeAll(all);
    return record;
  });
}

/** Mutate one record under the lock, without letting callers clobber the file. */
function updateAgent(id, mutate) {
  return withStoreLock(() => {
    const all = readAll();
    const idx = all.findIndex(a => a.id === id);
    if (idx < 0) return undefined;
    const next = mutate({ ...all[idx] });
    if (next === null) return all[idx];
    next.updatedAt = new Date().toISOString();
    all[idx] = next;
    writeAll(all);
    return next;
  });
}

function ownsTurn(existing, turnId) {
  return !existing.turnId || existing.turnId === turnId;
}

function updateTurn(id, turnId, mutate) {
  return updateAgent(id, existing => ownsTurn(existing, turnId) ? mutate(existing) : null);
}

/** A question is only worth recording when it carries text. */
function normalizeQuestion(question) {
  if (typeof question !== 'string') return null;
  const trimmed = question.trim();
  return trimmed || null;
}

/**
 * Record the outcome of a finished turn.
 *
 * `question` is the parent-directed question parsed out of the reply. Passing it
 * makes the record `needs_input` in the SAME write as the reply: a caller that
 * saw `idle` first and the question a moment later could already have moved on.
 */
export function recordTurn(id, { reply, ...rest }) {
  return commitResult(id, { ...rest, ok: true, reply });
}

/**
 * Atomically claim a new turn for a child.
 *
 * Returns the claimed turnId, or null if this child is ALREADY running a turn
 * (`working` with a live worker). This is the guard against two callers both
 * dispatching to the same child: without it, two send_message calls could post
 * to the same Doubao conversation and the older result would overwrite the newer
 * one. A turn with no live worker (dead/crashed) is reclaimable.
 *
 * Every write that completes a turn must carry the returned turnId so stale
 * workers cannot overwrite it (see recordTurn / recordAsyncResult / attachWorker).
 */
export function beginTurn(id, { turnId, task = null, force = false, idempotencyKey = null } = {}) {
  recoverResults();
  return withStoreLock(() => {
    const all = readAll();
    const idx = all.findIndex(a => a.id === id);
    if (idx < 0) return null;
    const existing = reconcile(all[idx]);
    // A claimed turn owns the child; refuse a second concurrent one. Do NOT rely
    // on `worker` being attached: the server claims the turn before the detached
    // process starts, so relying on the pid would leave a race window where two
    // callers both succeed. A dead/crashed worker is handled by reconcile(),
    // which turns a `working` row into `error` and makes it claimable again.
    if (existing.status === 'working') return null;
    // A turn that ended WITHOUT a confirmed outcome still owns the child until it
    // is reconciled read-only. Re-dispatching into that window is exactly how the
    // same task gets submitted twice: the caller saw "not confirmed", assumed
    // "failed", and sent again. `force` is the explicit override after a caller
    // has verified read-only that nothing was delivered.
    if (!force && (existing.status === 'unconfirmed' || existing.status === 'pending_result')) return null;
    const now = new Date().toISOString();
    const next = {
      ...existing,
      status: 'working',
      turnId,
      lastQuestion: null,
      lastError: null,
      lastReply: null,
      partialReply: null,
      liveReply: null,
      live: null,
      lastObservedAt: null,
      metadata: null,
      workerLostAt: null,
      mayHaveBeenSent: false,
      dispatch: idempotencyKey ? { key: idempotencyKey, state: 'claimed', claimedAt: now } : null,
      task: task !== null ? String(task).slice(0, 500) : existing.task,
      turnStartedAt: now,
      updatedAt: now,
      worker: null,
      pageTargetId: null,
    };
    all[idx] = next;
    writeAll(all);
    return turnId;
  });
}

/**
 * Map a failed turn's stage to the status a reader sees.
 *
 * The point is to keep "we stopped observing" and "the turn definitely failed"
 * apart. A timeout means we no longer know what Doubao did; reporting it as
 * `error` invites the caller to re-dispatch. These states therefore get their own
 * names and are surfaced as unresolved, never as a confirmed failure.
 */
export function failureStatus({ stage } = {}) {
  if (stage === 'send-unconfirmed') return 'unconfirmed';
  if (stage === 'timeout-partial' || stage === 'timeout-no-reply') return 'pending_result';
  // The page drifted to another conversation: the task may still be running in
  // its own conversation, so this is an UNKNOWN outcome to recover read-only —
  // never a hard failure that invites a resend.
  if (stage === 'conversation-switched') return 'pending_result';
  return 'error';
}

/** Prevent stale workers from sending or observing a replacement turn. */
export function isTurnActive(id, turnId) {
  const rec = readAll().find(a => a.id === id);
  return Boolean(rec && rec.turnId === turnId && rec.status === 'working');
}

/**
 * True while `turnId` is still the agent's CURRENT turn, regardless of status.
 *
 * This is the ownership rule for READ-ONLY re-observation (`read_result`). Unlike
 * `isTurnActive` it does NOT require `status === 'working'`: the recovery path is
 * used precisely for turns whose observation already ended in `pending_result` /
 * `unconfirmed` / `error`, and those statuses must still be readable. What must
 * be rejected is a turn that has been REPLACED by a newer dispatch, so we check
 * only the turn identity. A stale re-read then cannot adopt a newer turn's reply.
 */
export function isTurnCurrent(id, turnId) {
  const rec = readAll().find(a => a.id === id);
  return Boolean(rec && rec.turnId === turnId);
}

/**
 * Publish "this child is waiting for an answer", plus the question itself.
 *
 * Kept as one write on purpose: `needs_input` without the question would tell a
 * caller to reply without saying what to reply to.
 */
export function setAgentQuestion(id, question) {
  return updateAgent(id, existing => ({
    ...existing,
    status: 'needs_input',
    lastQuestion: normalizeQuestion(question),
  }));
}

/**
 * Attach a worker (pid) to an agent and start its heartbeat.
 *
 * Called by the server right after spawning the detached process, and by the
 * worker itself as soon as it starts.
 */
export function attachWorker(id, { pid, task = null, turnId = null } = {}) {
  return updateAgent(id, existing => {
    // A worker that lost the race to a newer turn must not attach itself: its
    // pid/heartbeat would make a stale turn look live and block the real one.
    if (!ownsTurn(existing, turnId) || existing.status !== 'working') return null;
    return {
      ...existing,
      status: 'working',
      ...(turnId ? { turnId } : {}),
      task: task !== null ? String(task).slice(0, 500) : existing.task,
      lastError: null,
      turnStartedAt: new Date().toISOString(),
      worker: {
        pid: pid ?? null,
        startedAt: existing.worker?.startedAt || new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      },
    };
  });
}

/**
 * Persist a conversation id as soon as it is observed mid-turn.
 *
 * Without this, a worker that exits before recording the final result loses the
 * only handle needed to resume the Doubao conversation — even though the client
 * may have finished the turn after our page was closed. Cheap, idempotent, and
 * carried by the same progress callback that already refreshes the heartbeat.
 */
export function recordSeenConversation(id, conversationId, turnId = null) {
  if (!conversationId) return undefined;
  return updateTurn(id, turnId, existing => (
    existing.conversationId === conversationId
      ? existing
      : { ...existing, conversationId }
  ));
}

/** Refresh the liveness heartbeat for a running turn. */
export function heartbeat(id, turnId = null) {
  return updateTurn(id, turnId, existing => {
    if (!existing.worker) return { ...existing, worker: { pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() } };
    return { ...existing, worker: { ...existing.worker, heartbeatAt: new Date().toISOString() } };
  });
}

/**
 * Persist what the child is producing RIGHT NOW, while the turn is still running.
 *
 * The worker owns the page; the MCP server (possibly another process) only reads
 * the store. Without this, an in-progress child looked like "working" with no
 * content, and a caller could not tell "thinking/using tools" from "wedged". The
 * text is the latest full assistant message observed on the page, so a caller can
 * see what the child is doing without waiting for the turn to end.
 *
 * Writes are deliberately cheap and idempotent: the worker throttles calls, and a
 * unchanged text only refreshes observation metadata.
 */
export function recordLive(id, { text, loadingCount = 0, sendBtn = null, stopVisible = false, conversationId = null, phase = null, turnId = null } = {}) {
  return updateTurn(id, turnId, existing => {
    const now = new Date().toISOString();
    const next = typeof text === 'string' && text.length
      ? { liveReply: text }
      : (existing.liveReply ? { liveReply: existing.liveReply } : {});
    return {
      ...existing,
      ...next,
      live: {
        at: now,
        loadingCount,
        sendBtn,
        stopVisible,
        phase,
        // "Doubao is generating" is the reliable running signal on this client.
        turnActive: Boolean(loadingCount > 0 || stopVisible || sendBtn === 'disabled'),
      },
      lastObservedAt: now,
      ...(conversationId ? { conversationId } : {}),
    };
  });
}

/**
 * Record which CDP page target a turn is driving.
 *
 * Needed so a later turn can tell a LIVE task window from one orphaned by a
 * worker that died: a killed worker cannot close its own window, and the client
 * would otherwise accumulate invisible chat pages forever.
 */
export function recordPageTarget(id, targetId, turnId = null) {
  return updateTurn(id, turnId, existing => ({ ...existing, pageTargetId: targetId ?? null }));
}

/**
 * Snapshot of tracked targets whose owning turn is no longer live.
 * Uses the same liveness rule as `reconcile`.
 */
export function orphanPageTargets() {
  // Derive candidates from ONE atomic store snapshot, rather than comparing
  // independently read live/tracked sets that may describe different moments.
  return readAll()
    .filter(rec => rec.pageTargetId && (rec.status !== 'working' || workerIsDead(rec)))
    .map(rec => ({agentId:rec.id, turnId:rec.turnId, targetId:rec.pageTargetId}));
}

/**
 * Revalidate a snapshot candidate after asynchronous CDP work. A replaced turn,
 * changed target or newly live worker must not be reaped from an old snapshot.
 */
export function isOrphanPageTarget({agentId, turnId, targetId}) {
  const rec = readAll().find(a => a.id === agentId);
  return Boolean(rec && rec.turnId === turnId && rec.pageTargetId === targetId
    && (rec.status !== 'working' || workerIsDead(rec)));
}

/** Forget the page target of a finished turn. */
export function clearPageTarget(id, turnId = null) {
  return updateAgent(id, existing => existing.turnId && existing.turnId !== turnId ? null : ({ ...existing, pageTargetId: null }));
}

/** The marker the child was actually told to use, when config is readable. */
function configuredAskTag() {
  try {
    return loadConfig().reporting?.askParentTag || DEFAULT_ASK_PARENT_TAG;
  } catch {
    // Storage must not fail a turn over an unreadable config file.
    return DEFAULT_ASK_PARENT_TAG;
  }
}

/** Record the outcome of a background (detached) turn. */
export function recordAsyncResult(id, { ok, reply, error, conversationId, cwd, model, partial, question, askParentTag, metadata = null, resultId = null, status = null, turnId = null, dispatch = null, mayHaveBeenSent = false }) {
  // A detached worker records only the reply text, so the question is parsed
  // here: one place decides what `needs_input` means, sync and async alike.
  const asked = ok
    ? normalizeQuestion(question ?? extractParentQuestion(String(reply ?? ''), askParentTag || configuredAskTag())?.question)
    : null;
  return updateAgent(id, existing => {
    if (resultId && existing.lastResultId === resultId) return null;
    // A stale worker must not overwrite the verdict for a replacement turn.
    if (!ownsTurn(existing, turnId)) return null;
    return {
      ...existing,
      status: ok ? (asked ? 'needs_input' : (status || 'idle')) : (status || 'error'),
      lastResultId: resultId,
      metadata,
      conversationId: conversationId ?? existing.conversationId,
      cwd: cwd ?? existing.cwd,
      model: model ?? existing.model,
      dispatch: dispatch ?? existing.dispatch ?? null,
      mayHaveBeenSent: Boolean(ok || mayHaveBeenSent),
      worker: null,
      live: null,
      liveReply: null,
      ...(ok
        ? {
            // Full reply, not a truncated copy — callers read it back via
            // wait_for_agent / agent_status and expect the complete answer.
            lastReply: String(reply ?? ''),
            lastQuestion: asked,
            lastError: null,
            turns: (existing.turns || 0) + 1,
            lastTurnAt: new Date().toISOString(),
          }
        : {
            lastError: String(error ?? 'unknown error').slice(0, 2000),
            ...(partial ? { partialReply: String(partial) } : {}),
          }),
    };
  });
}

/**
 * Record a result recovered by RE-READING an existing conversation.
 *
 * `read_result` never sends anything: it reopens the child's stored conversation
 * and adopts whatever the last assistant message says. That is the safe way out of
 * `pending_result` / `unconfirmed`: the late answer is collected instead of the
 * task being dispatched a second time.
 *
 * Recovery must never overwrite a live turn or a newer turn's result, and must not
 * inflate the turn counter when called twice for the same turn.
 */
export function recordRecoveredResult(id, { reply, conversationId, question, askParentTag, metadata = null, turnId = null } = {}) {
  const text = String(reply ?? '');
  if (!text) return undefined;
  const asked = normalizeQuestion(question ?? extractParentQuestion(text, askParentTag || configuredAskTag())?.question);
  return updateAgent(id, existing => {
    if (existing.status === 'working' && !workerIsDead(existing)) return null;
    if (turnId && existing.turnId && existing.turnId !== turnId) return null;
    const unresolved = ['pending_result', 'unconfirmed', 'error'].includes(existing.status);
    const alreadyCounted = existing.recoveredTurnId && existing.recoveredTurnId === existing.turnId;
    return {
      ...existing,
      status: asked ? 'needs_input' : 'idle',
      lastReply: text,
      lastQuestion: asked,
      lastError: null,
      conversationId: conversationId ?? existing.conversationId,
      metadata: metadata ?? existing.metadata,
      mayHaveBeenSent: true,
      recovered: true,
      recoveredAt: new Date().toISOString(),
      recoveredTurnId: existing.turnId ?? existing.recoveredTurnId ?? null,
      turns: (existing.turns || 0) + (unresolved && !alreadyCounted ? 1 : 0),
      ...(unresolved ? {} : { lastTurnAt: existing.lastTurnAt ?? new Date().toISOString() }),
      dispatch: existing.dispatch
        ? { ...existing.dispatch, state: 'confirmed', resolvedBy: 'read-result' }
        : { state: 'confirmed', resolvedBy: 'read-result' },
    };
  });
}

/** Persist independently before touching the contended state store. */
export function commitResult(id,payload) {
  const receipt=writeResult(storeDir(),id,payload);
  try {
    const result=recordAsyncResult(id,{...payload,resultId:receipt.resultId});
    if(result) removeResult(receipt.file);
    return result;
  } catch { return {pending:true,resultFile:receipt.file}; }
}

function recoverResults() {
  for(const receipt of pendingResults(storeDir())) {
    try {
      const result=recordAsyncResult(receipt.agentId,{...receipt.payload,resultId:receipt.resultId});
      if(result) removeResult(receipt.file);
    } catch { /* keep the receipt for the next read */ }
  }
}

export function agentsStorePath() {
  return storePath();
}

/** Owners may be written with either separator; compare them uniformly. */
function normalizeOwner(owner) {
  return String(owner ?? '').trim().toLowerCase().replace(/\\/g, '/');
}
