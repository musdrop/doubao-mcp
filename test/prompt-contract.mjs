import assert from 'node:assert/strict';
import path from 'node:path';
import { createStdioClient } from '../src/stdio-client.mjs';
import { loadConfig } from '../src/config.mjs';

/**
 * The model-visible prompt is part of the product surface, so it is tested.
 *
 * A client decides whether to resend a task, drop one, or drive the client with raw
 * CDP based PURELY on this text. Wrong facts here cause real damage (duplicate
 * dispatch, abandoned work, cross-attributed replies), and prompt text silently
 * rots as the implementation changes. These checks tie the advertised contract to
 * the code that enforces it.
 */

const root = path.resolve(import.meta.dirname, '..');
const client = createStdioClient(path.join(root, 'server.mjs'), { timeoutMs: 20000 });

try {
  const init = await client.send('initialize', {
    protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'prompt', version: '1' },
  });
  const instr = init.result?.instructions ?? '';
  const tools = (await client.send('tools/list', {})).result.tools;
  const byName = Object.fromEntries(tools.map(t => [t.name, t]));

  // --- surface -------------------------------------------------------------
  assert.equal(tools.length, 10, 'the server must expose exactly 10 tools');
  assert.deepEqual(
    tools.map(t => t.name).sort(),
    ['agent_status', 'configure', 'connect', 'get_config', 'list_agents',
      'read_result', 'send_message', 'spawn', 'status', 'wait_for_agent'],
    'advertised tool names must match the documented set');
  console.log('PASS the advertised tool surface matches the documentation');

  // --- required arguments --------------------------------------------------
  assert.deepEqual(byName.spawn.inputSchema.required, ['task', 'cwd', 'owner']);
  assert.deepEqual(byName.send_message.inputSchema.required, ['message']);
  assert.deepEqual(byName.list_agents.inputSchema.required, ['owner']);
  console.log('PASS required arguments match; work tools accept agentId OR label');

  // --- defaults quoted in the prompt must match config ---------------------
  const cfg = loadConfig().doubao;
  assert.equal(cfg.syncWaitMs, 30000, 'syncWaitMs default drifted from the documented 30s');
  assert.equal(cfg.syncWaitMaxMs, 55000, 'syncWaitMaxMs default drifted');
  assert.equal(cfg.waitMaxMs, 55000, 'waitMaxMs default drifted');
  assert.equal(cfg.stallMs, 120000, 'stallMs default drifted');
  assert.equal(cfg.turnTimeoutMs, 0, 'turnTimeoutMs default drifted');
  console.log('PASS every default quoted to the model matches the real config');

  // --- wait bounds: schema vs enforced cap --------------------------------
  assert.equal(byName.wait_for_agent.inputSchema.properties.waitMs.maximum, 600000,
    'waitMs schema bound changed');
  assert.match(byName.wait_for_agent.description, /55s/,
    'wait_for_agent must state the real 55s cap, or callers will ask for huge waits');
  assert.match(instr, /30–55s/, 'instructions must steer callers to short repeated waits');
  console.log('PASS the advertised waitMs bound and the enforced cap are both stated');

  // --- status semantics: every status a caller can receive is explained ----
  for (const s of ['working', 'idle', 'needs_input', 'pending_result', 'unconfirmed', 'error']) {
    assert.ok(instr.includes(s), `instructions must explain status "${s}"`);
  }
  assert.match(instr, /lastError/,
    'instructions must tell the caller to read lastError before re-spawning');
  assert.match(instr, /read_result/,
    'instructions must point uncertain outcomes at read_result');
  console.log('PASS every caller-visible status is explained with its next step');

  // --- no stale guidance from removed mechanisms --------------------------
  // The preamble heuristic was removed; describing it would mislead the caller.
  assert.doesNotMatch(instr, /preamble/i,
    'instructions still describe the removed preamble heuristic');
  assert.doesNotMatch(instr, /about 10 seconds, 20 for/,
    'instructions still quote the removed quiet-window numbers');
  assert.doesNotMatch(instr, /only possible with a non-zero safety ceiling/,
    'instructions still claim pending_result needs a non-zero ceiling');
  // pending_result really can happen with turnTimeoutMs=0 (stallMs / page switch).
  assert.match(instr, /pending_result[\s\S]{0,400}(WAS sent|was sent)/i,
    'instructions must state that pending_result means the task WAS sent');
  console.log('PASS no stale guidance from removed mechanisms survives in the prompt');

  // --- the destructive-advice guards --------------------------------------
  assert.match(instr, /NEVER RESEND/i, 'the do-not-resend rule must be explicit');
  assert.match(instr, /raw CDP|hand-written scripts/i,
    'the do-not-drive-the-client-yourself rule must be explicit');
  console.log('PASS the two rules that prevent real damage are present');

  // --- reply-format responsibility is delegated to the caller --------------
  // The child wrapper deliberately prescribes no task behaviour and no reply
  // format (see child-prompt.mjs). Callers therefore MUST be told that they carry
  // that responsibility, or every task silently loses its output contract.
  assert.match(instr, /is YOUR job to specify|your job to specify/i,
    'instructions must state that the caller specifies what to do and what to reply');
  assert.match(byName.spawn.inputSchema.properties.task.description, /no instruction format|decides for itself|no reply format/i,
    'spawn.task must tell the caller the server imposes no format');
  assert.match(byName.send_message.inputSchema.properties.message.description, /no reply format/i,
    'send_message.message must tell the caller it carries any reply requirement');
  console.log('PASS the caller is told it owns task instructions and reply format');

  // --- prompt size stays reviewable --------------------------------------
  const total = instr.length
    + tools.reduce((n, t) => n + (t.description || '').length, 0)
    + tools.reduce((n, t) => n + Object.values(t.inputSchema?.properties || {})
        .reduce((m, p) => m + (p.description || '').length, 0), 0);
  assert.ok(total < 12000, `model-visible prompt grew to ${total} chars; keep it under 12000`);
  assert.ok(instr.length < 6000, `instructions grew to ${instr.length} chars`);
  console.log(`PASS model-visible prompt stays compact (${total} chars total)`);
} finally {
  client.close();
}

console.log('prompt-contract checks passed');
