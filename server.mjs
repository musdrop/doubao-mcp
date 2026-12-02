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
import { runDoubaoGui, connectDoubao, safeStatus } from './src/cdp-doubao.mjs';
import { resultMetadata } from './src/result-metadata.mjs';
import { extractParentQuestion } from './src/provider-doubao.mjs';
import { findClient } from './src/client-locator.mjs';
import {
  listAgents, getAgent, resolveAgent,
  upsertAgent, recordTurn, commitResult, heartbeat, recordSeenConversation, agentsStorePath, storeDir,
  attachWorker, beginTurn,
} from './src/agent-store.mjs';

const SERVER_INFO = { name: 'doubao-mcp', version: '2.3.0' };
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
  '  a result, a parent question, or an explicit error. There is no cancellation or abandon tool.',
  '- A wait_for_agent timeout only ends that wait call. The task is still tracked: wait or poll',
  '  again while it is working. Do not drop a task or repeat its dispatch because a wait timed out.',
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
    description: 'Start a NEW persistent child agent: a fresh 工作 conversation in the Doubao desktop client, working in 本地电脑 mode inside cwd with its own tools and model. Returns an agentId; keep it and use send_message to continue that same child later so its accumulated context is not wasted.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Complete standalone task brief: goal, constraints, files to touch, and what to report back. The child cannot see your conversation.' },
        cwd: { type: 'string', description: 'Absolute working directory for the task.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Short label for this child within your owner namespace, e.g. "report-writer".' },
        async: { type: 'boolean', description: 'Return immediately with the agentId and run the task in a detached background process. Defaults to false.' },
        timeoutMs: { type: 'number', description: 'How long to wait for the reply to settle, in milliseconds.' },
      },
      required: ['task', 'cwd', 'owner'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send another instruction to an EXISTING child agent. It reopens that child 工作 conversation and sends the message there, so everything the child already read, decided and changed is still in its context. Use this for follow-ups, corrections, and answers to a question the child asked.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Id returned by spawn. Preferred.' },
        owner: OWNER_SCHEMA,
        label: { type: 'string', description: 'Label given at spawn, searched within your owner namespace.' },
        message: { type: 'string', description: 'The instruction to send, written as a complete message.' },
        cwd: { type: 'string', description: 'Override the working directory for this turn.' },
        async: { type: 'boolean', description: 'Return immediately and run the turn in a detached background process.' },
        timeoutMs: { type: 'number', description: 'How long to wait for the reply to settle, in milliseconds.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_agent',
    description: 'Block until a child agent finishes its current turn, or until waitMs elapses. Returns its status and latest reply. Use after spawn or send_message with async:true.',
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
    description: 'Show one child agent in detail: agentId, status, full reply in text, parent question in lastQuestion, and the Doubao conversation id that holds its context.',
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
        turnTimeoutMs: { type: 'number', description: 'Default wait budget per turn, in milliseconds.' },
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

async function runTrackedTurn(options) {
  const { agentId, turnId } = options;
  attachWorker(agentId, { pid: process.pid, turnId });
  const timer = setInterval(() => { try { heartbeat(agentId, turnId); } catch {} }, 20000);
  try {
    return await runDoubaoGui({ ...options, onProgress: p => {
      try {
        heartbeat(agentId, turnId);
        if (p?.conversationId) recordSeenConversation(agentId, p.conversationId, turnId);
      } catch {}
    } });
  } finally { clearInterval(timer); }
}

async function callTool(name, args) {
  // Stored results remain readable even when a config file needs repair.
  const cfg = ['agent_status','list_agents','wait_for_agent'].includes(name) ? null : loadConfig();
  const owner = args?.owner || 'default';

  switch (name) {
    case 'spawn': {
      const { task, cwd, label, async: isAsync, timeoutMs } = args || {};
      if (!task || !cwd) return errResult('task and cwd are required');
      const id = `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      upsertAgent({ id, owner, label: label || null, cwd, status: 'working', turnId, task: task.slice(0, 500) });

      if (isAsync) {
        const started = startDetachedTurn({
          agentId: id, turnId, owner, task, cwd, conversationId: null, config: cfg,
          timeoutMs: Number(timeoutMs) || cfg.doubao.turnTimeoutMs,
        });
        return okResult({
          agentId: id, turnId, owner, label: label || null, status: 'working', async: true, workerPid: started.pid,
          text:null, lastQuestion:null,
          nextStep: 'The child is working in a detached process. Poll with agent_status, block with wait_for_agent, or continue later with send_message.',
        });
      }

      const r = await runTrackedTurn({ task, cwd, timeoutMs, config: cfg, port: cfg.doubao.cdpPort, owner, agentId: id, turnId });
      if (!r.ok) {
        commitResult(id, { ok: false, error: String(r.error || r.stage), partial:r.partialText, conversationId:r.conversationId, metadata:resultMetadata(r), turnId });
        return errResult({ agentId: id, turnId, owner, ...r });
      }
      // A child that asks something is blocked, not finished. Reporting it as
      // idle would let the caller believe the work is done.
      const asked = extractParentQuestion(r.text, cfg.reporting?.askParentTag);
      recordTurn(id, { conversationId: r.conversationId, cwd, reply: r.text, model: r.model, question: asked?.question ?? null, askParentTag:cfg.reporting?.askParentTag, metadata:resultMetadata(r), turnId });
      return okResult({
        agentId: id, turnId, owner, label: label || null, status: asked ? 'needs_input' : 'idle',
        ...resultMetadata(r), conversationId: r.conversationId, text: r.text, lastQuestion:asked?.question ?? null, model: r.model, mode: r.mode, cwd: r.cwd,
        ...(asked
          ? {
              status: 'needs_input',
              needsInput: { question: asked.question },
              nextStep: 'The child stopped to ask you something. Answer it with send_message { owner, agentId, message } using the same owner.',
            }
          : { nextStep: 'Continue this child with send_message { owner, agentId, message } using the same owner.' }),
      });
    }

    case 'send_message': {
      const { agentId, label, message, cwd, async: isAsync, timeoutMs } = args || {};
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
      const target = cwd || agent.cwd;
      if (!target || !validDirectory(target)) return errResult('cwd must be an existing absolute directory; no new turn was started');
      // Atomically claim this turn. If another caller is already driving this
      // child, refuse rather than post a second message to the same conversation
      // and let two results race to overwrite each other. Claiming also retires
      // the old question in the same write.
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const claimed = beginTurn(agent.id, { turnId, task: message });
      if (!claimed) {
        return errResult({
          error: 'This child already has a turn in progress.',
          hint: 'Wait for it to finish (agent_status / wait_for_agent) before sending another message.',
          agentId: agent.id,
        });
      }

      if (isAsync) {
        const started = startDetachedTurn({
          agentId: agent.id, turnId, owner: agent.owner, task: message, cwd: target,
          conversationId: agent.conversationId, config: cfg,
          timeoutMs: Number(timeoutMs) || cfg.doubao.turnTimeoutMs,
        });
        return okResult({
          agentId: agent.id, turnId, owner: agent.owner, label: agent.label,
          status: 'working', async: true, workerPid: started.pid,
          text:null, lastQuestion:null,
          nextStep: 'Use agent_status or wait_for_agent to collect the reply.',
        });
      }

      const r = await runTrackedTurn({
        task: message, cwd: target, timeoutMs, config: cfg,
        port: cfg.doubao.cdpPort, conversationId: agent.conversationId, owner: agent.owner || owner,
        agentId: agent.id, turnId,
      });
      if (!r.ok) {
        commitResult(agent.id, { ok: false, error: String(r.error || r.stage), partial:r.partialText, conversationId:r.conversationId, metadata:resultMetadata(r), turnId });
        return errResult({ agentId: agent.id, turnId, owner:agent.owner, conversationId: agent.conversationId, ...r });
      }
      const asked = extractParentQuestion(r.text, cfg.reporting?.askParentTag);
      recordTurn(agent.id, { conversationId: r.conversationId || agent.conversationId, cwd: target, reply: r.text, model: r.model, question: asked?.question ?? null, askParentTag:cfg.reporting?.askParentTag, metadata:resultMetadata(r), turnId });
      return okResult({
        agentId: agent.id, turnId, owner: agent.owner, label: agent.label, status: asked ? 'needs_input' : 'idle',
        conversationId: r.conversationId || agent.conversationId,
        ...resultMetadata(r), resumed: true, text: r.text, lastQuestion:asked?.question ?? null, model: r.model, cwd: target,
        turns: (agent.turns || 0) + 1,
        ...(asked
          ? {
              status: 'needs_input',
              needsInput: { question: asked.question },
              nextStep: 'The child asked you something and is waiting. Answer it with send_message { owner, agentId, message } using the same owner.',
            }
          : {}),
      });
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
      return okResult({
        agentId: agent.id, turnId, owner: current?.owner ?? owner,
        status: current?.status ?? 'idle',
        done: settled, timedOut: !settled,
        text: current?.lastReply ?? null,
        lastError: current?.lastError ?? null,
        // Always present, so a caller can branch on it without a second call.
        lastQuestion: current?.lastQuestion ?? null,
        turns: current?.turns ?? 0,
        ...(current?.metadata ?? {}),
        ...(current?.worker ? { worker: { pid: current.worker.pid, heartbeatAt: current.worker.heartbeatAt } } : {}),
        ...(current?.partialReply ? { partialReply: current.partialReply } : {}),
        ...(settled
          ? (current?.status === 'needs_input'
              ? { nextStep: 'The child is waiting for your answer. Reply with send_message { owner, agentId, message } using the same owner.' }
              : {})
          : { nextStep: 'Still working. Call wait_for_agent again later.' }),
      });
    }

    case 'list_agents': {
      const agents = listAgents(owner).map(a => ({
        agentId: a.id, label: a.label, status: a.status, cwd: a.cwd, turns: a.turns,
        conversationId: a.conversationId, lastTurnAt: a.lastTurnAt,
        turnId:a.turnId ?? null, lastQuestion:a.lastQuestion ?? null,
        textPreview: a.lastReply ? a.lastReply.slice(0, 200) : null,
        lastReplyPreview: a.lastReply ? a.lastReply.slice(0, 200) : null,
        ...(a.lastError ? { lastError: a.lastError.slice(0, 200) } : {}),
      }));
      return okResult({ owner, count: agents.length, storePath: agentsStorePath(), agents });
    }

    case 'agent_status': {
      const agent = resolveAgent({ agentId: args?.agentId, label: args?.label, owner });
      if (!agent) return errResult({ error: 'No such child agent for this owner.', hint: 'Call list_agents { owner }.' });
      // Records written before questions were tracked have no such field.
      return okResult({ ...agent, agentId:agent.id, text:agent.lastReply ?? null, lastQuestion: agent.lastQuestion ?? null });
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
        if (['send_message','wait_for_agent','agent_status'].includes(name) && !args.agentId && !args.label)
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
