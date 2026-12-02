/**
 * Run one child-agent turn in a detached process.
 *
 * Async turns must outlive the MCP server: an in-memory promise dies with the
 * process and the work would be silently lost. This script is spawned detached
 * and records its outcome in the agent store, so any later tool call can read it.
 *
 * LIVENESS. The previous version only wrote a result if it survived to the end of
 * its try block. A worker that was killed, crashed, or hung inside a CDP call
 * left its agent at `working` forever, and every caller waited out the whole
 * timeout on a process that no longer existed. This worker therefore:
 *   - announces itself and its pid immediately;
 *   - heartbeats on a timer for the WHOLE turn, independently of polling, so a
 *     hung CDP call still looks different from a dead process;
 *   - records a failure on any uncaught error, unhandled rejection, or signal,
 *     so the reason survives instead of disappearing with the process.
 *
 * Usage (internal): run-turn.mjs <specFile>
 */
import fs from 'node:fs';
import { resultMetadata } from './src/result-metadata.mjs';
import { loadConfig } from './src/config.mjs';
import { runDoubaoGui } from './src/cdp-doubao.mjs';
import { commitResult, attachWorker, heartbeat, getAgent, recordSeenConversation, recordLive, failureStatus } from './src/agent-store.mjs';

const specPath = process.argv[2];
if (!specPath) {
  process.stderr.write('run-turn: missing spec file\n');
  process.exit(2);
}

let spec;
try {
  spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
} catch (err) {
  process.stderr.write(`run-turn: unreadable spec: ${String(err?.message || err)}\n`);
  process.exit(2);
}

let cfg;
const { agentId, turnId, owner, task, cwd, conversationId, timeoutMs, dispatchKey } = spec;

if (!agentId) {
  process.stderr.write('run-turn: spec has no agentId\n');
  process.exit(2);
}
// The agent record is the only place a caller can learn what happened, so a
// missing record means there is nothing useful this process can do.
if (!getAgent(agentId)) {
  process.stderr.write(`run-turn: no agent record for ${agentId}\n`);
  process.exit(2);
}

let finished = false;

function finish(payload) {
  if (finished) return;
  try { commitResult(agentId, { ...payload, askParentTag:cfg?.reporting?.askParentTag, turnId }); finished = true; } catch (err) {
    process.stderr.write(`run-turn: failed to record result: ${String(err?.message || err)}\n`);
  }
}

/** Never leave a run silently unfinished. */
function fail(reason, extra = {}) {
  finish({ ok: false, error: reason, ...extra });
}

process.on('uncaughtException', (err) => {
  fail(`worker crashed: ${String(err?.stack || err?.message || err).slice(0, 1500)}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  fail(`worker had an unhandled rejection: ${String(err?.stack || err?.message || err).slice(0, 1500)}`);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']) {
  process.on(sig, () => {
    fail(`worker was terminated by ${sig} before the turn finished`);
    process.exit(1);
  });
}

// Announce this pid so readers can tell "running" from "gone", then heartbeat
// on a timer that has nothing to do with the polling loop.
const attached = attachWorker(agentId, { pid: process.pid, turnId });
if (!attached || attached.turnId !== turnId || attached.status !== 'working') {
  try { fs.unlinkSync(specPath); } catch {}
  process.exit(0);
}
const beat = setInterval(() => {
  try { heartbeat(agentId, turnId); } catch { /* a transient store error must not kill the turn */ }
}, 20000);
beat.unref?.();

try {
  // Freeze the prompt contract and endpoint at submission time. A later
  // configure call must not change a queued turn's endpoint or question marker.
  cfg = spec.config || loadConfig();
  const r = await runDoubaoGui({
    task,
    cwd,
    timeoutMs,
    config: cfg,
    port: cfg.doubao.cdpPort,
    conversationId,
    owner: owner || 'default',
    agentId, turnId,
    ...(dispatchKey ? { dispatchKey } : {}),
    onProgress: (p) => {
      try {
        heartbeat(agentId, turnId);
        // Persist the conversation id the moment it is known, so an exit before
        // the final result still leaves a resumable handle.
        if (p?.conversationId) recordSeenConversation(agentId, p.conversationId, turnId);
        // Persist live state on EVERY progress phase, not only 'reply'. A long
        // tool-using child can spend minutes with generation active and no new
        // reply text; recording only on 'reply' left text/turnActive/lastObservedAt
        // null for the whole run, so the parent saw an opaque "working" even
        // though the child was nearly done. 'polling' carries liveness, 'reply'
        // carries the latest full assistant text — both matter.
        if (p?.phase === 'reply' || p?.phase === 'polling' || p?.phase === 'conversation-id') {
          recordLive(agentId, {
            ...(typeof p.text === 'string' ? { text: p.text } : {}),
            loadingCount: p.loading ?? 0,
            sendBtn: p.sendBtn ?? null,
            stopVisible: Boolean(p.stopVisible),
            conversationId: p.conversationId,
            phase: p.phase,
            turnId,
          });
        }
      } catch { /* ignore */ }
      if (p?.phase) process.stderr.write(`run-turn: ${JSON.stringify({ ...p, agentId })}\n`);
    },
  });
  finish({
    ok: r.ok,
    // A timeout or an unconfirmed send is NOT a failure: record its real status so
    // a later reader re-reads the answer instead of re-dispatching the task.
    status: r.ok ? null : failureStatus(r),
    reply: r.text,
    error: r.error,
    partial: r.partialText,
    conversationId: r.conversationId || conversationId,
    cwd,
    model: r.model,
    dispatch: r.dispatch ?? null,
    mayHaveBeenSent: r.ok || Boolean(r.mayHaveBeenSent),
    metadata: resultMetadata(r),
  });
} catch (err) {
  fail(String(err?.message || err));
} finally {
  clearInterval(beat);
  try { fs.unlinkSync(specPath); } catch { /* best effort */ }
}
process.exit(0);
