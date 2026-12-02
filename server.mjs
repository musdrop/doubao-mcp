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

const SERVER_INSTRUCTIONS = [
  'This server turns the Doubao (豆包) desktop client into persistent child agents.',
  '',
  'OWNERSHIP — read this first:',
  'Task tools use an `owner` string naming the calling workspace or client, for example',
  '"codex/my-project" or "dsh/report-task". Child agents are scoped to their owner: list_agents only',
  'returns that owner agents, and label lookups only search within it. Use one stable owner per',
  'project so your children stay yours and you never see another workspace children.',
  'Always pass the SAME owner to follow-up calls, including calls by agentId. Omitted owner means',
  'the default namespace only; it never searches other projects.',
  '',
  'CONNECTION — check before delegating:',
  '1. Call status. It is read-only and never starts, stops, or touches the client.',
  '2. If status reports ready:true, continue.',
  '3. If the client is found but not listening, it must be restarted with its debugging port: ask the',
  '   user for permission, and only then call connect.',
  '4. If the client was not found, ask the user for the absolute path to Doubao.exe, save it with',
  '   configure { executablePath }, then status again, then connect.',
  '',
  'CHILD AGENTS — they persist:',
  '- spawn starts a NEW child in its own 工作 conversation and returns an agentId. Keep that id.',
  '- send_message sends another instruction to an EXISTING child: it reopens that conversation, so',
  '  everything the child already read, decided and changed is still there. Prefer this over spawning',
  '  again for follow-up work, corrections, or answering a question the child raised.',
  '- A child that reports a problem or a question is not finished. Reply with send_message.',
  '- A child that asks you something returns status "needs_input" and the question in lastQuestion;',
  '  answer it with send_message. Sending a new message clears the question.',
  '- list_agents and agent_status show what exists. wait_for_agent blocks until a child finishes.',
  '- Read full replies from text and parent questions from lastQuestion in spawn, send_message,',
  '  wait_for_agent and agent_status. These fields are null when unavailable. Identify a child by',
  '  agentId. list_agents returns textPreview instead of the full reply.',
  '- Every dispatched task may have lasting effects. Keep following each task until it returns',
  '  a result, a parent question, or an explicit failure. There is no cancellation or abandon tool.',
  '- A wait_for_agent timeout only ends that wait call. The task is still tracked: wait or poll',
  '  again while it is working. Do not drop a task or repeat its dispatch because a wait timed out.',
  '- While a child is working, text / partialReply hold its LATEST FULL message so far (intermediate',
  '  messages and tool/progress updates included). Use agent_status to see what it is doing now.',
  '  turnActive, workerAlive, lastObservedAt and elapsedMs tell you whether it is genuinely running.',
  '',
  'LONG TASKS — there is no task deadline:',
  '- A child runs to completion because it cannot be cancelled. spawn/send_message do NOT wait for',
  '  the whole task: after syncWaitMs they return status "working" and the turn continues in a',
  '  detached worker. Keep calling wait_for_agent (short waits) or agent_status until it settles.',
  '- turnTimeoutMs defaults to 0 (no limit). It is only a safety ceiling for a wedged page, never an',
  '  execution limit: reaching it does not stop the child and does not mean the child failed.',
  '',
  'DELIVERY AND UNCERTAINTY — do NOT resend:',
  '- status "working" means a turn is actually running. status "idle" / "needs_input" are confirmed',
  '  results. status "error" is a definitive failure in which the task did not run.',
  '- status "pending_result" means the task WAS sent but observation ended before the reply settled',
  '  (only possible with a non-zero safety ceiling). It is NOT a failure: call read_result.',
  '- status "unconfirmed" means a send was clicked but the client never confirmed it, so it may or',
  '  may not have been submitted. NEVER resend in this state. Call read_result first; only if it',
  '  shows the instruction never arrived may you pass force:true to send_message.',
  '- read_result re-opens the child own conversation and reads the existing reply. It sends nothing.',
  '',
  'DEDUPLICATION: pass idempotencyKey to spawn or send_message. Repeating the same key returns the',
  'turn already started instead of dispatching the task again, so a caller-side retry is safe.',
  '',
  'ASYNC: pass async:true to spawn or send_message to return immediately while the child works in a',
  'detached background process. Collect the result with wait_for_agent (blocks) or agent_status.',
  'A child that fails or whose worker process dies is reported with status "error" and lastError; it',
  'will never stay "working" after its process is gone.',
  '',
  'CONCURRENCY: each turn drives its own page target inside the Doubao client, so several children can',
  'run at the same time. Completion uses observed UI controls and, where necessary, a conservative',
  'quiet window (normally about 10 seconds, 20 for preamble-like text). It is a heuristic, not an',
  'authoritative end event. The user window is never switched or taken over.',
  '',
  'The child has none of your context: write each brief as a complete standalone instruction, and',
  'always pass cwd (the current working directory). One task per message.',
].join('\n');

const OWNER_SCHEMA = {
  type: 'string',
  description: 'Namespace for this caller, e.g. "codex/my-project" or "dsh/report-task". Children are scoped to it; keep it stable per project.',
};

const TOOLS = [
  {
    name: 'spawn',
    description: 'Start a NEW persistent child agent: a fresh 工作 conversation in the Doubao desktop client, working in 本地电脑 mode inside cwd with its own tools and model. Returns an agentId; keep it and use send_message to continue that same child later so its accumulated context is not wasted. Long tasks are not cut off: after syncWaitMs a synchronous call returns status "working" and you follow it with wait_for_agent / agent_status.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Complete standalone task brief: goal, constraints, files to touch, and what to report back. The child cannot see your conversation.' },
        cwd: { type: 'string', description: 'Absolute working directory for the task.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Short label for this child within your owner namespace, e.g. "report-writer".' },
        async: { type: 'boolean', description: 'Return immediately with the agentId and run the task in a detached background process. Defaults to false.' },
        timeoutMs: { type: 'number', description: 'Optional safety ceiling for observing this turn, in ms. The child runs to completion regardless; this does not cancel it. Omit to use the configured value (0 = no limit).' },
        idempotencyKey: { type: 'string', description: 'Optional caller-defined key. Repeating the same key returns the turn already started instead of dispatching the same task twice.' },
      },
      required: ['task', 'cwd', 'owner'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send another instruction to an EXISTING child agent. It reopens that child 工作 conversation and sends the message there, so everything the child already read, decided and changed is still in its context. Use this for follow-ups, corrections, and answers to a question the child asked. Long turns are not cut off: after syncWaitMs it returns status "working" and the turn continues in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn. Preferred.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn, searched within your owner namespace.' },
        message: { type: 'string', description: 'The instruction to send, written as a complete message.' },
        cwd: { type: 'string', description: 'Override the working directory for this turn.' },
        async: { type: 'boolean', description: 'Return immediately and run the turn in a detached background process.' },
        timeoutMs: { type: 'number', description: 'Optional safety ceiling for observing this turn, in ms. The child runs to completion regardless; this does not cancel it. Omit to use the configured value (0 = no limit).' },
        idempotencyKey: { type: 'string', description: 'Optional caller-defined key. Repeating the same key returns the turn already started instead of dispatching the same message twice.' },
        force: { type: 'boolean', description: 'Allow a new send even though the previous turn ended unconfirmed/pending_result. Only use after read_result showed nothing was delivered.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_result',
    description: 'Re-read the LAST reply of an existing child conversation WITHOUT sending anything. This is the recovery path for a turn whose result was not collected (status pending_result) or whose send was unconfirmed (status unconfirmed). It never types, never clicks send, and never posts the instruction again.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn.' },
        waitMs: { type: 'number', description: 'How long to observe the existing conversation, in milliseconds. Defaults to 30000.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_agent',
    description: 'Block until a child agent finishes its current turn, or until waitMs elapses. While it is still working, text/partialReply contain the latest FULL reply observed so far and turnActive/workerAlive show it is genuinely running. A wait timeout does not cancel anything: call again to keep waiting.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn.' },
        waitMs: { type: 'number', description: 'Maximum time to block, in milliseconds. Defaults to 120000.' },
        turnId: { type: 'string', description: 'Optional turn to wait for, returned by spawn/send_message. A replacement is reported as superseded.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_agents',
    description: 'List the child agents belonging to your owner: id, label, status, working directory, turn count and a preview of the last reply.',
    inputSchema: {
      type: 'object',
      properties: { owner: OWNER_SCHEMA },
      required: ['owner'],
      additionalProperties: false,
    },
  },
  {
    name: 'agent_status',
    description: 'Show one child agent in detail: agentId, status, the full reply in text (while working, the LATEST FULL message produced so far), the parent question in lastQuestion, the Doubao conversation id, and liveness fields (turnActive, workerAlive, lastObservedAt, elapsedMs). Non-blocking.',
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
    description: 'Show the server configuration (CDP port, wait budget, question marker) and the paths of the config and agent store. Contains no credentials.',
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

      // A synchronous call waits only the sync budget. A long turn keeps running
      // in its detached worker and is reported as `working`; it is never cut off.
      const rec = await waitForTurnSettled(id, turnId, cfg.doubao.syncWaitMs);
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

      const rec = await waitForTurnSettled(agent.id, turnId, cfg.doubao.syncWaitMs);
      return turnResult(rec, { agentId: agent.id, turnId, owner: agent.owner || owner, label: agent.label });
    }

    case 'wait_for_agent': {
      const agent = resolveAgent({ agentId: args?.agentId, label: args?.label, owner });
      if (!agent) return errResult({ error: 'No such child agent for this owner.', hint: 'Call list_agents { owner }.' });
      const waitMs = args?.waitMs ?? 120000;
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
      const waitMs = args?.waitMs ?? 30000;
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
