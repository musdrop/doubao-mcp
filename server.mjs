#!/usr/bin/env node
/**
 * doubao-mcp — an MCP server that turns the Doubao (豆包) desktop client into
 * persistent child agents that any MCP client can drive.
 *
 * Not DSH-specific: DSH, Codex, Claude Code and anything else speaking MCP over
 * stdio can call it. Because no uniform "who am I" signal exists in that
 * transport, ownership is explicit — callers pass `owner` and only see agents
 * registered under it.
 *
 * The client is driven over CDP in its 工作 / 本地电脑 mode, so a task runs on
 * THIS machine, in the directory the caller passes, using Doubao's own model and
 * tools. Tasks persist: each child owns a Doubao conversation that can be
 * resumed later, and turns may run synchronously or in a detached process.
 */
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadConfig, saveConfig, configFilePath, configDir } from './src/config.mjs';
import { connectDoubao, safeStatus, reobserveConversation } from './src/cdp-doubao.mjs';
import { resultMetadata } from './src/result-metadata.mjs';
import { extractParentQuestion } from './src/provider-doubao.mjs';
import { findClient } from './src/client-locator.mjs';
import { pidAlive } from './src/files.mjs';
import {
  listAgents, getAgent, resolveAgent,
  upsertAgent, commitResult, agentsStorePath, storeDir,
  attachWorker, beginTurn, recordRecoveredResult, findByDispatchKey,
} from './src/agent-store.mjs';

const SERVER_INFO = { name: 'doubao-mcp', version: '2.4.0' };
const PROTOCOL_VERSION = '2026-07-28';
/** Revisions this server can serve; the client's own choice wins when listed. */
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Server-level guidance shown to every MCP client in `initialize`.
 *
 * Scope rule: this text carries ONLY cross-tool decisions a caller must get right
 * before it can use any single tool. Anything that belongs to one tool lives in
 * that tool's description; anything a maintainer needs lives in docs/. Keeping the
 * three layers separate avoids the previous design, where the same rules were
 * stated in instructions AND in tool descriptions AND in property descriptions,
 * so the model read ~12k characters of overlapping text and still missed rules.
 */
const SERVER_INSTRUCTIONS = [
  'This server drives the Doubao (豆包) desktop client, exposing it as persistent child agents that run on this machine.',
  '',
  'OWNER',
  'Pass one stable `owner` per project on EVERY call, e.g. "codex/my-project". Children are scoped',
  'to it: list_agents and label lookups only see that owner. An omitted owner uses the `default`',
  'namespace only, never another project. Keep the same owner on follow-up calls, including by agentId.',
  '',
  'BEFORE DELEGATING',
  'Call `status` first; it is read-only. If it is not ready, ask the user before calling `connect` —',
  'connect restarts the client and CLOSES the window they have open. If the client cannot be found,',
  'ask for the absolute path to Doubao.exe, save it with `configure { executablePath }`, then `status`,',
  'then `connect`.',
  '',
  'CREATING VS CONTINUING',
  '- `spawn` creates a NEW child; `send_message` continues an EXISTING one and keeps everything it has',
  '  already read and decided. Prefer send_message for follow-ups, corrections, and answers.',
  '- A child that reports a problem or asks a question is NOT finished — reply with `send_message`',
  '  rather than spawning again.',
  '- A child has none of your context and inherits almost none of your instructions: write each brief',
  '  as a complete standalone instruction. The fixed wrapper it receives only states its working',
  '  directory, that your tools are unavailable to it, that it must not claim success without evidence,',
  '  and the question marker. Everything else — what to do, what it may touch, and what the reply must',
  '  contain or look like — is YOUR job to specify in task/message. Nothing imposes a reply format on',
  '  its own.',
  '- Follow every task to a result, a question, or an explicit failure. There is no cancel tool, so a',
  '  dispatched task cannot be stopped.',
  '',
  'WAITING — use short waits, repeatedly',
  '- spawn/send_message do NOT block for the whole task: after syncWaitMs they return',
  '  status:"working" and the turn keeps running in a detached worker. Or pass async:true to return',
  '  immediately.',
  '- Keep following with short `wait_for_agent` waits (30–55s) or `agent_status`. NEVER ask for a huge',
  '  waitMs (180000+): that exceeds the MCP client own request budget, so the CLIENT times out and',
  '  returns nothing at all, which looks like failure while the child is fine.',
  '- A wait timing out (`timedOut:true`) cancels and fails NOTHING. Simply call it again.',
  '- While a child works, `text` is its latest full message so far; turnActive / workerAlive /',
  '  lastObservedAt / elapsedMs tell you whether it is genuinely running.',
  '',
  'NEVER RESEND A TASK THAT MAY HAVE BEEN SENT',
  '- `idle` / `needs_input` are confirmed results. `working` is genuinely running.',
  '- `pending_result`: the task WAS sent but observation ended before the reply settled. Not a',
  '  failure — `read_result` recovers it.',
  '- `unconfirmed`: a send was clicked but never confirmed, so it may or may not have been submitted.',
  '  NEVER resend. Call `read_result` first; only if it proves nothing arrived use `force:true`.',
  '- `error`: read `lastError`. If it states the task was already sent (worker died mid-turn), the work',
  '  may still exist — `read_result` can recover it. Only re-spawn when nothing was sent.',
  '- `read_result` is read-only: it reopens the child own conversation and never sends anything.',
  '- Safe retries: pass the same `idempotencyKey` to spawn/send_message and the existing turn is',
  '  returned instead of dispatching a duplicate.',
  '',
  'DO NOT DRIVE THE CLIENT YOURSELF',
  'Each child owns its own page. Clicking conversation titles, switching conversations, or running',
  'raw CDP / hand-written scripts can move the transcript a worker is reading and attribute another',
  'conversation reply to the wrong child. Collect every result through wait_for_agent, agent_status,',
  'or read_result only.',
].join('\n');

const OWNER_SCHEMA = {
  type: 'string',
  description: 'Project namespace, e.g. "codex/my-project". Must match on every call for the same project; children are scoped to it.',
};

// Shared property descriptions. `timeoutMs` and `idempotencyKey` mean the same thing
// on spawn and send_message, so define each once instead of restating it per tool.
const OBSERVE_CEILING = {
  type: 'number',
  description: 'Safety ceiling for observing this turn, in ms. Never cancels the child; omit to use turnTimeoutMs (0 = no limit).',
};
const IDEMPOTENCY_KEY = {
  type: 'string',
  description: 'Caller retry key. Repeating the same key returns the already-started turn instead of dispatching a duplicate.',
};

const TOOLS = [
  {
    name: 'spawn',
    description: 'Start a NEW persistent child agent in its own 工作 conversation on this machine, running with Doubao own tools and model. Returns an agentId (keep it) plus turnId. A synchronous call returns status "working" after syncWaitMs and the turn continues in a detached worker — follow it with wait_for_agent / agent_status. To continue this child later, use send_message rather than spawning again.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Complete standalone task brief. The child cannot see your conversation and gets no instruction format from this server, so state everything here: goal, working scope and constraints (say explicitly if it is read-only), how to verify, and what the reply must contain. Whatever you omit, the child decides for itself.' },
        cwd: { type: 'string', description: 'Absolute working directory for the task.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Short label for this child within your owner namespace, e.g. "report-writer".' },
        async: { type: 'boolean', description: 'Return immediately with the agentId; the turn runs in a detached worker. Defaults to false.' },
        timeoutMs: OBSERVE_CEILING,
        idempotencyKey: IDEMPOTENCY_KEY,
      },
      required: ['task', 'cwd', 'owner'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send another instruction to an EXISTING child. It reopens that child 工作 conversation, so everything the child already read and decided is still in context — prefer this over spawning again for follow-ups, corrections, and answers to a question. Starts a NEW turn (new turnId); a synchronous call returns status "working" after syncWaitMs and the turn continues in a detached worker.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn. Preferred.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn, searched within your owner namespace.' },
        message: { type: 'string', description: 'The instruction to send. The child keeps its earlier context, so this can be terse — but any reply requirement still has to be stated here, since this server imposes no reply format.' },
        cwd: { type: 'string', description: 'Override the working directory for this turn.' },
        async: { type: 'boolean', description: 'Return immediately; the turn runs in a detached worker.' },
        timeoutMs: OBSERVE_CEILING,
        idempotencyKey: IDEMPOTENCY_KEY,
        force: { type: 'boolean', description: 'Allow a new send despite a previous unconfirmed/pending_result turn. Use ONLY after read_result proved nothing was delivered.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_result',
    description: 'Read-only recovery: reopen the child stored conversation and read its last reply. Sends NOTHING — never types, never clicks send, never re-posts the instruction. Use it for status "pending_result", "unconfirmed", or an "error" whose lastError says the task was already sent.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn.' },
        waitMs: { type: 'number', description: 'How long to observe the existing conversation, in milliseconds. Defaults to 30000 and is hard-capped to the client request budget.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_agent',
    description: 'Block until the child current turn settles, or until waitMs elapses (capped at waitMaxMs, default 55s — prefer short repeated waits). Returns the same task fields as agent_status. While working, text/partialReply hold the latest full message so far. A timeout fails and cancels NOTHING; call again.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn.' },
        waitMs: { type: 'number', description: 'Maximum time to block, in milliseconds. Defaults to 55000 and is hard-capped there (waitMaxMs), so prefer short repeated waits over one very long wait.' },
        turnId: { type: 'string', description: 'Optional turn to wait for, returned by spawn/send_message. A replacement is reported as superseded.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_agents',
    description: 'List the child agents of one owner, newest last: agentId, label, status, cwd, turns, turnId, conversationId, turnActive, lastObservedAt, lastQuestion, and textPreview (first 200 chars only — use agent_status for the full reply).',
    inputSchema: {
      type: 'object',
      properties: { owner: OWNER_SCHEMA },
      required: ['owner'],
      additionalProperties: false,
    },
  },
  {
    name: 'agent_status',
    description: 'Non-blocking snapshot of one child: status, the full reply in text (while working, the latest full message so far), lastQuestion, conversationId, and liveness — turnActive, workerAlive, heartbeatAgeMs, lastObservedAt, elapsedMs, stateKnown. stateKnown:false means the worker has not observed the page yet, so treat it as "no evidence" rather than "done".',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'status',
    description: 'Read-only readiness check: whether the Doubao client is reachable over CDP with a chat page open, how its executable was located, the work mode (本地电脑 / 云电脑), and the model it would use. Never starts, stops, or touches the client.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'connect',
    description: 'Start or restart the Doubao desktop client so its CDP debugging port opens, then return the resulting status. IMPORTANT: restarting CLOSES the window the user currently has open, so ask the user for permission before calling this.',
    inputSchema: {
      type: 'object',
      properties: {
        restart: { type: 'boolean', description: 'Allow closing a running client before starting it with the debugging port. Defaults to true; pass false to refuse a restart.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_config',
    description: 'Read the persisted configuration (executablePath, cdpPort, turnTimeoutMs, syncWaitMs, syncWaitMaxMs, waitMaxMs, stallMs, askParentTag) plus the config and agent-store file paths. Contains no credentials.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'configure',
    description: 'Change the server configuration. Changes persist and apply to later calls.',
    inputSchema: {
      type: 'object',
      properties: {
        executablePath: { type: 'string', description: 'Path to Doubao.exe, when auto-detection fails. Empty clears it.' },
        cdpPort: { type: 'number', description: 'CDP port the Doubao client is driven on.' },
        turnTimeoutMs: { type: 'number', description: 'Safety ceiling for observing one turn, in milliseconds. 0 (default) means no limit: the child runs to completion. It is not an execution limit and never cancels the child.' },
        syncWaitMs: { type: 'number', description: 'How long a synchronous spawn/send_message waits before returning status "working", in milliseconds. The turn keeps running in the background.' },
        syncWaitMaxMs: { type: 'number', description: 'Hard ceiling on any synchronous wait, in milliseconds. Sync calls never block longer than this, so the MCP client gets a working receipt instead of its own timeout error.' },
        waitMaxMs: { type: 'number', description: 'Hard ceiling for wait_for_agent, in milliseconds. Keeps the tool return inside the MCP client request budget instead of letting the client time out with no result.' },
        stallMs: { type: 'number', description: 'No-activity watchdog for a sent turn, in milliseconds. A visibly running turn resets it; it only fires when the client shows no generation and no new reply. 0 = built-in 120s.' },
        askParentTag: { type: 'string', description: 'Marker the child uses to raise a question to the parent agent.' },
      },
      additionalProperties: false,
    },
  },
];

// Keep validation and the advertised schema consistent for all entry points.
for (const tool of TOOLS) {
  for (const [key, prop] of Object.entries(tool.inputSchema.properties)) {
    if (prop.type === 'string' && key !== 'executablePath') prop.minLength = 1;
    if (key === 'timeoutMs') prop.minimum = 1000;
    if (key === 'waitMs') { prop.minimum = 0; prop.maximum = 600000; }
  }
}

function validDirectory(cwd) {
  if (!path.isAbsolute(cwd)) return false;
  try { return fs.statSync(cwd).isDirectory(); } catch { return false; }
}

function okResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}
function errResult(message) {
  const text = typeof message === 'string' ? message : JSON.stringify(message, null, 2);
  return { content: [{ type: 'text', text }], isError: true };
}

/** Guidance for the two "sent, but not confirmed/collected" statuses. */
function unresolvedNextStep(status) {
  if (status === 'unconfirmed') {
    return 'The send was clicked but the client never confirmed it, so the task may or may not have been submitted. Do NOT resend: call read_result to see what is actually in the conversation, and only pass force:true to send_message if it shows the message never arrived.';
  }
  if (status === 'pending_result') {
    return 'The task WAS sent, but the observation budget ended before the reply settled. Call read_result to recover the late answer instead of sending again.';
  }
  return undefined;
}

/**
 * Launch a turn in a detached process so it outlives this server.
 *
 * The worker must run under a Node-capable binary. `process.execPath` is that
 * binary unless this server was itself started by an Electron app in
 * ELECTRON_RUN_AS_NODE mode — in which case the child inherits the same flag so
 * it behaves as Node too, rather than launching a GUI window.
 */
function startDetachedTurn(spec) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, `turn-${spec.agentId}-${Date.now()}.json`);
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
  const nodeExe = process.env.DOUBAO_MCP_NODE || process.execPath;
  const env = { ...process.env };
  // Electron's binary needs the flag to act as Node; a real Node ignores it.
  if (/electron/i.test(process.versions?.electron ?? '')) env.ELECTRON_RUN_AS_NODE = '1';
  let child;
  try {
    child = spawn(nodeExe, [path.join(SELF_DIR, 'run-turn.mjs'), specPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
  } catch (err) {
    // The spawn itself failed: record it now, or the agent would sit at
    // `working` with no process behind it.
    commitResult(spec.agentId, { ok: false, error: `could not start the detached worker: ${String(err?.message || err)}`, turnId: spec.turnId });
    throw err;
  }
  child.unref();

  // Record the pid so a reader can distinguish "still running" from "the process
  // is gone". A process that never starts emits 'error' rather than throwing.
  child.on('error', (err) => {
    commitResult(spec.agentId, { ok: false, error: `the detached worker failed to start: ${String(err?.message || err)}`, turnId: spec.turnId });
  });
  attachWorker(spec.agentId, { pid: child.pid, task: spec.task, turnId: spec.turnId });

  return { pid: child.pid, specPath };
}

/**
 * Accurate liveness for a child, so a caller can tell "genuinely running" from
 * "worker gone / page state unknown" without relying on a timeout.
 */
function turnLiveness(rec) {
  if (!rec) return {};
  const w = rec.worker;
  const beatMs = w?.heartbeatAt ? Date.parse(w.heartbeatAt) : NaN;
  const heartbeatAgeMs = Number.isFinite(beatMs) ? Date.now() - beatMs : null;
  const started = rec.turnStartedAt ? Date.parse(rec.turnStartedAt) : NaN;
  return {
    // null when the turn is not running, so a reader never mistakes a finished
    // turn for a live worker.
    workerAlive: rec.status === 'working'
      ? Boolean(w) && (w.pid ? pidAlive(w.pid) : false) && heartbeatAgeMs !== null && heartbeatAgeMs < 90000
      : null,
    heartbeatAgeMs,
    // Doubao's own "still generating" signal, as last observed by the worker.
    turnActive: rec.live?.turnActive ?? null,
    lastObservedAt: rec.lastObservedAt ?? null,
    elapsedMs: Number.isFinite(started) ? Date.now() - started : null,
    // false means the worker has not observed the page yet; do not read that as
    // "done", read it as "no evidence yet".
    stateKnown: Boolean(rec.live?.at),
  };
}

/**
 * Effective synchronous wait: capped so a tool call always returns `working`
 * before the MCP client's own request timeout. A caller passing a large
 * `timeoutMs` (intended as the worker's observation ceiling) must never turn a
 * sync spawn into a client-side "Request timed out" with no usable receipt.
 */
function effectiveSyncWaitMs(cfg, requested) {
  const base = Number.isFinite(requested) && requested > 0 ? Number(requested) : Number(cfg.doubao.syncWaitMs);
  const cap = Number(cfg.doubao.syncWaitMaxMs) > 0 ? Number(cfg.doubao.syncWaitMaxMs) : 55000;
  return Math.max(0, Math.min(base, cap));
}

/** Wait for a detached turn to settle, bounded by the sync-call budget. */
async function waitForTurnSettled(agentId, turnId, waitMs) {
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  let rec = getAgent(agentId);
  while (rec && rec.turnId === turnId && rec.status === 'working' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, Math.min(300, Math.max(1, deadline - Date.now()))));
    rec = getAgent(agentId);
  }
  return rec;
}

/** The reply a reader should see: live text while running, final text once done. */
function turnText(rec) {
  if (!rec) return null;
  return rec.status === 'working' ? (rec.liveReply ?? rec.lastReply ?? null) : (rec.lastReply ?? null);
}

/**
 * Describe one turn from the store, identically for sync and async callers.
 *
 * A synchronous spawn/send_message returns `status:"working"` when the sync budget
 * runs out. That is not a failure and the turn is NOT stopped: the detached worker
 * keeps observing the child, and the caller follows it with wait_for_agent /
 * agent_status.
 */
function turnResult(rec, { agentId, turnId, owner, label = null } = {}) {
  if (!rec) return errResult({ agentId, turnId, owner, status: 'error', error: 'the agent record no longer exists' });
  const status = rec.status;
  const base = {
    agentId, turnId, owner: rec.owner ?? owner, label: rec.label ?? label,
    status,
    text: turnText(rec),
    lastQuestion: rec.lastQuestion ?? null,
    conversationId: rec.conversationId ?? null,
    ...turnLiveness(rec),
    turns: rec.turns ?? 0,
    ...(rec.metadata ?? {}),
    dispatch: rec.dispatch ?? null,
    mayHaveBeenSent: rec.mayHaveBeenSent ?? false,
  };
  if (status === 'working') {
    return okResult({
      ...base, done: false, detached: true,
      partialReply: rec.liveReply ?? null,
      ...(rec.worker ? { worker: { pid: rec.worker.pid, heartbeatAt: rec.worker.heartbeatAt } } : {}),
      nextStep: 'The child is running in a detached worker. Use wait_for_agent to block or agent_status to read its latest reply; do not resend.',
    });
  }
  if (status === 'needs_input') {
    return okResult({
      ...base, done: true,
      needsInput: { question: rec.lastQuestion ?? null },
      nextStep: 'The child stopped to ask you something. Answer it with send_message using the same owner.',
    });
  }
  if (status === 'idle') {
    return okResult({
      ...base, done: true,
      model: rec.model ?? null, cwd: rec.cwd ?? null,
      nextStep: 'Continue this child with send_message using the same owner.',
    });
  }
  const nextStep = unresolvedNextStep(status);
  const payload = {
    ...base, done: true, error: rec.lastError ?? null,
    ...(rec.partialReply ? { partialReply: rec.partialReply } : {}),
    ...(nextStep ? { nextStep } : {}),
  };
  return status === 'error' ? errResult(payload) : okResult(payload);
}

async function callTool(name, args) {
  // Stored results remain readable even when a config file needs repair.
  const cfg = ['agent_status','list_agents','wait_for_agent'].includes(name) ? null : loadConfig();
  const owner = args?.owner || 'default';

  switch (name) {
    case 'spawn': {
      const { task, cwd, label, async: isAsync, timeoutMs, idempotencyKey } = args || {};
      if (!task || !cwd) return errResult('task and cwd are required');
      // A caller retry of the SAME logical spawn must not create a second child.
      if (idempotencyKey) {
        const existing = findByDispatchKey(owner, idempotencyKey);
        if (existing) {
          return okResult({
            agentId: existing.id, turnId: existing.turnId, owner: existing.owner ?? owner,
            label: existing.label ?? null, status: existing.status, deduplicated: true,
            text: existing.status === 'working' ? (existing.liveReply ?? existing.lastReply ?? null) : (existing.lastReply ?? null),
            lastQuestion: existing.lastQuestion ?? null,
            conversationId: existing.conversationId ?? null,
            ...turnLiveness(existing),
            nextStep: 'This idempotencyKey was already spawned; the existing child was returned without starting another task.',
          });
        }
      }
      const id = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      upsertAgent({ id, owner, label: label || null, cwd, status: 'working', turnId, task: task.slice(0, 500),
        ...(idempotencyKey ? { dispatch: { key: idempotencyKey, state: 'claimed', claimedAt: new Date().toISOString() } } : {}) });

      const started = startDetachedTurn({
        agentId: id, turnId, owner, task, cwd, conversationId: null, config: cfg,
        timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : cfg.doubao.turnTimeoutMs,
        ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}),
      });

      if (isAsync) {
        return okResult({
          agentId: id, turnId, owner, label: label || null, status: 'working', async: true, workerPid: started.pid,
          text:null, lastQuestion:null,
          nextStep: 'The child is working in a detached process. Poll with agent_status, block with wait_for_agent, or continue later with send_message.',
        });
      }

      // A synchronous call waits only the capped sync budget. A long turn keeps
      // running in its detached worker and is reported as `working`; it is never
      // cut off. The cap keeps us inside the MCP client's own request timeout.
      const rec = await waitForTurnSettled(id, turnId, effectiveSyncWaitMs(cfg, timeoutMs));
      return turnResult(rec, { agentId: id, turnId, owner, label: label || null });
    }

    case 'send_message': {
      const { agentId, label, message, cwd, async: isAsync, timeoutMs, idempotencyKey, force } = args || {};
      if (!message) return errResult('message is required');
      const agent = resolveAgent({ agentId, label, owner });
      if (!agent) {
        return errResult({
          error: 'No such child agent for this owner.',
          hint: 'Call list_agents { owner } to see your children, or spawn a new one.',
          requested: { agentId: agentId || null, label: label || null, owner },
        });
      }
      if (!agent.conversationId) {
        return errResult({
          agentId: agent.id,
          error: 'This child has no recorded Doubao conversation, so it cannot be resumed.',
          hint: 'Spawn a new child instead.',
        });
      }
      // Idempotency: the SAME key means this is a caller-side retry of one logical
      // dispatch. Return the turn already started instead of posting it again.
      if (idempotencyKey && agent.dispatch?.key === idempotencyKey) {
        return okResult({
          agentId: agent.id, owner: agent.owner, turnId: agent.turnId, label: agent.label,
          status: agent.status, deduplicated: true,
          text: agent.status === 'working' ? (agent.liveReply ?? agent.lastReply ?? null) : (agent.lastReply ?? null),
          partialReply: agent.status === 'working' ? (agent.liveReply ?? null) : null,
          lastQuestion: agent.lastQuestion ?? null, conversationId: agent.conversationId,
          ...turnLiveness(agent),
          nextStep: 'This idempotencyKey was already dispatched; the existing turn was returned without sending again.',
        });
      }
      // Never re-dispatch on top of an outcome we could not confirm. Verified with
      // an offline reproduction: resending here is how one task gets submitted
      // twice while the tool still reports an error.
      if (!force && (agent.status === 'unconfirmed' || agent.status === 'pending_result')) {
        return errResult({
          agentId: agent.id,
          status: agent.status,
          mayHaveBeenSent: agent.mayHaveBeenSent ?? true,
          conversationId: agent.conversationId,
          error: `The previous turn ended '${agent.status}', so its result is not confirmed. Sending now risks dispatching the same task twice.`,
          hint: 'Call read_result to read the existing conversation without sending. Only pass force:true if it shows the instruction never arrived.',
        });
      }
      const target = cwd || agent.cwd;
      if (!target || !validDirectory(target)) return errResult('cwd must be an existing absolute directory; no new turn was started');
      // Atomically claim this turn. If another caller is already driving this
      // child, refuse rather than post a second message to the same conversation
      // and let two results race to overwrite each other. Claiming also retires
      // the old question in the same write.
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const claimed = beginTurn(agent.id, { turnId, task: message, force: Boolean(force), idempotencyKey: idempotencyKey || null });
      if (!claimed) {
        return errResult({
          error: 'This child already has a turn in progress, or its last turn is still unresolved.',
          hint: 'Wait for it to finish (agent_status / wait_for_agent) and call read_result if its result is unknown; do not resend.',
          agentId: agent.id,
        });
      }

      const started = startDetachedTurn({
        agentId: agent.id, turnId, owner: agent.owner, task: message, cwd: target,
        conversationId: agent.conversationId, config: cfg,
        timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : cfg.doubao.turnTimeoutMs,
        ...(idempotencyKey ? { dispatchKey: idempotencyKey } : {}),
      });

      if (isAsync) {
        return okResult({
          agentId: agent.id, turnId, owner: agent.owner, label: agent.label,
          status: 'working', async: true, workerPid: started.pid,
          text:null, lastQuestion:null,
          nextStep: 'Use agent_status or wait_for_agent to collect the reply.',
        });
      }

      const rec = await waitForTurnSettled(agent.id, turnId, effectiveSyncWaitMs(cfg, timeoutMs));
      return turnResult(rec, { agentId: agent.id, turnId, owner: agent.owner || owner, label: agent.label });
    }

    case 'wait_for_agent': {
      const agent = resolveAgent({ agentId: args?.agentId, label: args?.label, owner });
      if (!agent) return errResult({ error: 'No such child agent for this owner.', hint: 'Call list_agents { owner }.' });
      // Cap the block to the MCP client's request budget. A caller asking for
      // 300000ms used to make the CLIENT time out ("Request timed out") and return
      // nothing at all; a short, honest `timedOut:true` response is far more useful
      // and the caller simply calls wait_for_agent again to keep waiting.
      const requestedWait = args?.waitMs ?? 120000;
      let waitCap = 55000;
      try { const c = loadConfig(); if (Number(c?.doubao?.waitMaxMs) > 0) waitCap = Number(c.doubao.waitMaxMs); } catch { /* keep safe default */ }
      const waitMs = Math.max(0, Math.min(Number(requestedWait) || 0, waitCap));
      const turnId = args?.turnId ?? agent.turnId;
      const deadline = Date.now() + waitMs;
      let current = getAgent(agent.id);
      while (Date.now() < deadline && current?.status === 'working' && current?.turnId === turnId) {
        await new Promise(r => setTimeout(r, Math.min(1000, deadline-Date.now())));
        // getAgent reconciles: once the worker process is gone the record turns
        // into an error, so this loop can never spin on a turn nobody is running.
        current = getAgent(agent.id);
      }
      if (!current || current.turnId !== turnId) {
        return okResult({agentId:agent.id, owner, turnId, currentTurnId:current?.turnId ?? null,
          status:current ? 'superseded' : 'error', done:true, timedOut:false, text:null, lastQuestion:null,
          lastError:current ? 'The requested turn was replaced; no reply from the newer turn is returned.' : 'The agent record no longer exists.'});
      }
      const settled = current?.status !== 'working';
      const status = current?.status ?? 'idle';
      const nextStep = settled
        ? (status === 'needs_input'
            ? 'The child is waiting for your answer. Reply with send_message { owner, agentId, message } using the same owner.'
            : (status === 'unconfirmed' || status === 'pending_result')
              ? unresolvedNextStep(status)
              : undefined)
        : 'Still working. text is the latest full reply observed so far; call wait_for_agent again to keep waiting. Do not resend.';
      return okResult({
        agentId: agent.id, turnId, owner: current?.owner ?? owner,
        status,
        done: settled, timedOut: !settled,
        // While the child runs, `text` is the latest FULL message it has produced
        // (including intermediate messages/tool progress), so a caller can see
        // what it is doing without waiting for the turn to end.
        text: current?.status === 'working'
          ? (current?.liveReply ?? current?.lastReply ?? null)
          : (current?.lastReply ?? null),
        lastError: current?.lastError ?? null,
        // Any turn that started is reported as such, so a reader never assumes a
        // timeout means "nothing was sent".
        mayHaveBeenSent: current?.mayHaveBeenSent ?? false,
        dispatch: current?.dispatch ?? null,
        ...turnLiveness(current),
        // Always present, so a caller can branch on it without a second call.
        lastQuestion: current?.lastQuestion ?? null,
        turns: current?.turns ?? 0,
        ...(current?.metadata ?? {}),
        ...(current?.worker ? { worker: { pid: current.worker.pid, heartbeatAt: current.worker.heartbeatAt } } : {}),
        ...(current?.partialReply ? { partialReply: current.partialReply } : {}),
        ...(current?.status === 'working' && current?.liveReply ? { partialReply: current.liveReply } : {}),
        ...(nextStep ? { nextStep } : {}),
      });
    }

    case 'list_agents': {
      const agents = listAgents(owner).map(a => {
        const shown = a.status === 'working' ? (a.liveReply ?? a.lastReply) : a.lastReply;
        return {
          agentId: a.id, label: a.label, status: a.status, cwd: a.cwd, turns: a.turns,
          conversationId: a.conversationId, lastTurnAt: a.lastTurnAt,
          turnId:a.turnId ?? null, lastQuestion:a.lastQuestion ?? null,
          textPreview: shown ? shown.slice(0, 200) : null,
          lastReplyPreview: shown ? shown.slice(0, 200) : null,
          turnActive: a.live?.turnActive ?? null,
          lastObservedAt: a.lastObservedAt ?? null,
          ...(a.lastError ? { lastError: a.lastError.slice(0, 200) } : {}),
        };
      });
      return okResult({ owner, count: agents.length, storePath: agentsStorePath(), agents });
    }

    case 'agent_status': {
      const agent = resolveAgent({ agentId: args?.agentId, label: args?.label, owner });
      if (!agent) return errResult({ error: 'No such child agent for this owner.', hint: 'Call list_agents { owner }.' });
      // While a turn is running, `text` is the latest full message so far (what the
      // child is doing now), not a stale previous answer.
      const text = agent.status === 'working'
        ? (agent.liveReply ?? agent.lastReply ?? null)
        : (agent.lastReply ?? null);
      return okResult({
        ...agent,
        agentId: agent.id,
        text,
        lastQuestion: agent.lastQuestion ?? null,
        ...turnLiveness(agent),
      });
    }

    case 'read_result': {
      const agent = resolveAgent({ agentId: args?.agentId, label: args?.label, owner });
      if (!agent) return errResult({ error: 'No such child agent for this owner.', hint: 'Call list_agents { owner }.' });
      if (!agent.conversationId) {
        return errResult({
          agentId: agent.id,
          error: 'This child has no recorded Doubao conversation, so there is no existing turn to re-read.',
          hint: 'Spawn a new child instead.',
        });
      }
      // A live worker is already observing that turn; re-reading concurrently would
      // race it. Tell the caller to wait rather than opening a second page.
      if (agent.status === 'working') {
        return errResult({
          agentId: agent.id,
          status: 'working',
          error: 'This child is still working, so there is nothing to recover yet.',
          hint: 'Call wait_for_agent (or agent_status) instead. read_result is for turns whose observation already ended.',
        });
      }
      // Cap the observation the same way wait_for_agent is capped: a caller that
      // asks for a long waitMs would otherwise make the MCP CLIENT time out and
      // return nothing at all for a recovery call that was working fine.
      const requestedReread = args?.waitMs ?? 30000;
      let rereadCap = 55000;
      try { const c = loadConfig(); if (Number(c?.doubao?.waitMaxMs) > 0) rereadCap = Number(c.doubao.waitMaxMs); } catch { /* keep safe default */ }
      const waitMs = Math.max(5000, Math.min(Number(requestedReread) || 0, rereadCap));
      const r = await reobserveConversation({
        conversationId: agent.conversationId,
        config: cfg,
        port: cfg.doubao.cdpPort,
        timeoutMs: waitMs,
        agentId: agent.id,
        turnId: agent.turnId,
      });
      if (!r.ok) {
        return errResult({ agentId: agent.id, owner, status: agent.status, ...r });
      }
      if (!r.settled) {
        // Read what is there, but do not adopt a streaming answer as final.
        return okResult({
          agentId: agent.id, owner, status: 'working', done: false, timedOut: false,
          stillRunning: Boolean(r.stillRunning),
          text: r.text ?? null, partialReply: r.text ?? null,
          lastReply: agent.lastReply ?? null,
          lastQuestion: agent.lastQuestion ?? null,
          conversationId: r.conversationId,
          mayHaveBeenSent: true,
          nextStep: 'The existing conversation is still producing output. Call read_result again later; this call never resends anything.',
        });
      }
      const asked = extractParentQuestion(r.text, cfg.reporting?.askParentTag);
      const stored = recordRecoveredResult(agent.id, {
        reply: r.text,
        conversationId: r.conversationId,
        question: asked?.question ?? null,
        askParentTag: cfg.reporting?.askParentTag,
        metadata: resultMetadata({ completion: { signal: 'read-result', elapsedMs: r.elapsedMs }, resumable: true }),
        turnId: agent.turnId ?? null,
      });
      return okResult({
        agentId: agent.id, owner: stored?.owner ?? agent.owner,
        status: asked ? 'needs_input' : 'idle',
        done: true, recovered: true,
        text: r.text,
        lastQuestion: asked?.question ?? null,
        conversationId: r.conversationId,
        turns: stored?.turns ?? agent.turns ?? 0,
        mayHaveBeenSent: true,
        nextStep: asked
          ? 'The recovered reply asks you something. Answer it with send_message using the same owner.'
          : 'Recovered the existing turn reply read-only; nothing was sent and no duplicate turn was created.',
      });
    }

    case 'status': {
      const client = await safeStatus(cfg.doubao.cdpPort, cfg.doubao.executablePath);
      return okResult({ config: cfg.doubao, storePath: agentsStorePath(), ...client });
    }

    case 'connect': {
      const result = await connectDoubao({
        exe: cfg.doubao.executablePath,
        port: cfg.doubao.cdpPort,
        restart: args?.restart !== false,
      });
      return result.ok ? okResult(result) : errResult(result);
    }

    case 'get_config':
      return okResult({
        configFilePath: configFilePath(),
        agentsStorePath: agentsStorePath(),
        storeDir: storeDir(),
        config: cfg,
      });

    case 'configure': {
      const next = {doubao:{},reporting:{}};
      const fields = args || {};
      const warnings = [];
      if (fields.executablePath !== undefined) {
        const p = String(fields.executablePath || '').trim();
        if (p && !fs.existsSync(p)) warnings.push(`executablePath does not exist on disk: ${p}`);
        next.doubao.executablePath = p;
      }
      if (fields.cdpPort !== undefined) next.doubao.cdpPort = fields.cdpPort;
      if (fields.turnTimeoutMs !== undefined) next.doubao.turnTimeoutMs = fields.turnTimeoutMs;
      if (fields.syncWaitMs !== undefined) next.doubao.syncWaitMs = fields.syncWaitMs;
      if (fields.syncWaitMaxMs !== undefined) next.doubao.syncWaitMaxMs = fields.syncWaitMaxMs;
      if (fields.waitMaxMs !== undefined) next.doubao.waitMaxMs = fields.waitMaxMs;
      if (fields.stallMs !== undefined) next.doubao.stallMs = fields.stallMs;
      if (fields.askParentTag !== undefined) next.reporting.askParentTag = fields.askParentTag;
      const saved = saveConfig(next);
      const found = findClient(saved.doubao.executablePath);
      return okResult({
        ok: true,
        configFilePath: configFilePath(),
        config: saved,
        client: { found: Boolean(found.path), path: found.path, source: found.source },
        ...(warnings.length ? { warnings } : {}),
        nextStep: 'Call status to confirm readiness, then connect only if the user agrees to a restart.',
      });
    }

    default:
      return errResult(`unknown tool: ${name}`);
  }
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  const fail = (code, message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
  try {
    switch (method) {
      case 'initialize': {
        // Negotiate: echo the client's revision when we can serve it, otherwise
        // offer ours. Replying with a version the client does not know makes
        // some clients drop the connection without any visible error.
        const wanted = params?.protocolVersion;
        const version = SUPPORTED_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSION;
        return reply({
          protocolVersion: version,
          capabilities: {
            tools: { listChanged: false },
            // Advertised so a client probing for resources gets a well-formed
            // empty answer instead of an error it might read as "server broken".
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        });
      }
      case 'notifications/initialized':
        return;
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = params?.name;
        if (!TOOLS.some(t => t.name === name)) {
          return fail(-32602, `Unknown tool: ${name}. Available: ${TOOLS.map(t => t.name).join(', ')}`);
        }
        const args=params?.arguments ?? {};
        const schema=TOOLS.find(t=>t.name===name).inputSchema;
        if(!args||typeof args!=='object'||Array.isArray(args))return fail(-32602,'arguments must be an object');
        for(const key of schema.required??[])if(!(key in args))return fail(-32602,`missing argument: ${key}`);
        for(const [key,value] of Object.entries(args)) {
          const prop=schema.properties[key];
          if(!prop||typeof value!==prop.type||(prop.type==='number'&&!Number.isFinite(value)))return fail(-32602,`invalid argument: ${key}`);
          if(prop.minLength && !value.trim()) return fail(-32602,`${key} must be nonempty`);
          if(prop.minimum !== undefined && value < prop.minimum) return fail(-32602,`${key} must be >= ${prop.minimum}`);
          if(prop.maximum !== undefined && value > prop.maximum) return fail(-32602,`${key} must be <= ${prop.maximum}`);
        }
        if (['send_message','wait_for_agent','agent_status','read_result'].includes(name) && !args.agentId && !args.label)
          return fail(-32602,'agentId or label is required');
        if (args.cwd !== undefined && !validDirectory(args.cwd)) return fail(-32602,'cwd must be an existing absolute directory');
        return reply(await callTool(name,args));
      }
      case 'resources/list':
        return reply({ resources: [] });
      case 'resources/templates/list':
        return reply({ resourceTemplates: [] });
      case 'prompts/list':
        return reply({ prompts: [] });
      case 'ping':
        return reply({});
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    return fail(-32603, String(err?.message || err));
  }
}

/** Start serving on stdio. */
export function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return;
    handle(msg);
  });
  rl.on('close', () => process.exit(0));
}

// Only start when executed directly, so tests can import the module.
if (process.argv[1] && /server\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))) {
  main();
}
