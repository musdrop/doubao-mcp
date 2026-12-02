import assert from 'node:assert/strict';
import path from 'node:path';
import { buildChildPrompt, TASK_OPEN, TASK_CLOSE, DEFAULT_ASK_PARENT_TAG } from '../src/provider-doubao.mjs';
import { extractParentQuestion } from '../src/provider-doubao.mjs';

/**
 * The child-prompt contract.
 *
 * The fixed part of the prompt crosses into a FOREIGN agent that has its own tools
 * and no access to the parent conversation. So it may only carry:
 *   - context the child cannot discover itself (working directory, what is reachable)
 *   - integrity requirements the parent depends on (do not fabricate completion)
 *   - the machine-readable marker THIS server parses
 *
 * It must NOT prescribe how the task is done or what the reply looks like. Format,
 * length, headings, whether to modify files, and what to report are all the
 * caller's decision, expressed in the task text. A previous version hard-coded
 * "make the changes and verify them" and "finish with a short report: ... which
 * files you changed", which fought every read-only task and dictated reply shape
 * for all callers.
 */

const cwd = path.resolve(import.meta.dirname, '..');
const cfg = { reporting: { askParentTag: 'ASK_PARENT' } };

// --- 1. no task-behaviour or reply-format prescriptions ----------------------
{
  const p = buildChildPrompt('do the thing', cwd, cfg);

  // Wording that dictates HOW the task is carried out.
  assert.doesNotMatch(p, /make the changes/i,
    'the fixed prompt must not order file changes; read-only tasks would conflict');
  assert.doesNotMatch(p, /stop at a plan/i,
    'the fixed prompt must not dictate the shape of the work');

  // Wording that dictates WHAT the reply must contain.
  assert.doesNotMatch(p, /short report/i, 'the fixed prompt must not prescribe reply length');
  assert.doesNotMatch(p, /files you changed/i, 'the fixed prompt must not prescribe reply fields');
  assert.doesNotMatch(p, /absolute paths/i, 'the fixed prompt must not prescribe path formatting');
  assert.doesNotMatch(p, /blockers/i, 'the fixed prompt must not prescribe report sections');

  console.log('PASS the fixed prompt prescribes no task behaviour and no reply format');
}

// --- 2. read-only tasks are not contradicted --------------------------------
{
  const readOnly = '只读任务：严禁修改任何文件，只产出分析报告。';
  const p = buildChildPrompt(readOnly, cwd, cfg);
  // The caller's restriction must survive verbatim, and nothing in the fixed part
  // may tell the child to modify files.
  assert.ok(p.includes(readOnly), 'the caller task must be embedded verbatim');
  assert.doesNotMatch(p, /make the changes|modify the files/i,
    'a read-only task must not be contradicted by fixed wording');
  console.log('PASS a read-only task is not contradicted by the fixed contract');
}

// --- 3. the fixed part still carries the infrastructure ---------------------
{
  const p = buildChildPrompt('t', cwd, cfg);
  assert.ok(p.includes(cwd), 'the working directory must reach the child');
  assert.match(p, /"D:|"[A-Za-z]:\\/, 'the working directory must be quoted');
  assert.match(p, /parent agent tools are not available/i,
    'the context boundary must be stated');
  assert.match(p, /evidence from an actual tool result/i,
    'the anti-fabrication rule must be stated');
  assert.ok(p.includes(`<<${DEFAULT_ASK_PARENT_TAG}>>`),
    'the question marker must be present and match the parser');
  console.log('PASS the fixed part still states scope, context boundary, integrity and marker');
}

// --- 4. the marker instructed is exactly the one parsed --------------------
{
  const custom = { reporting: { askParentTag: 'ASK_BOSS' } };
  const p = buildChildPrompt('t', cwd, custom);
  assert.ok(p.includes('<<ASK_BOSS>>'), 'a reconfigured tag must reach the prompt');
  assert.equal(extractParentQuestion('<<ASK_BOSS>> Can I? <</ASK_BOSS>>', 'ASK_BOSS')?.question, 'Can I?',
    'the instructed tag must be parseable by the same tag');
  console.log('PASS the instructed question marker matches the parser');
}

// --- 5. continuation reads as a continuation ------------------------------
{
  const first = buildChildPrompt('first job', cwd, cfg, false);
  const cont = buildChildPrompt('follow-up job', cwd, cfg, true);

  assert.notEqual(first.split('\n')[0], cont.split('\n')[0],
    'a continuation must not be framed as a brand-new task');
  assert.match(cont.split('\n')[0], /continue/i,
    'a continuation must tell the child to continue existing work');
  assert.doesNotMatch(cont.split('\n')[0], /delegated by a parent/i,
    'a continuation must not re-introduce the child');

  // Rules that are pure infrastructure survive both modes.
  for (const p of [first, cont]) {
    assert.ok(p.includes(cwd));
    assert.ok(p.includes(`<<${DEFAULT_ASK_PARENT_TAG}>>`));
  }
  console.log('PASS a continuation is framed as continuing, not as a new task');
}

// --- 6. the task body is delimited and the delimiters are exported --------
{
  const p = buildChildPrompt('BODY', cwd, cfg);
  assert.equal((p.match(new RegExp(TASK_OPEN.replace(/[-]/g, '\\-'), 'g')) || []).length, 1,
    'exactly one opening delimiter');
  assert.equal(p.split(TASK_CLOSE).length - 1, 1, 'exactly one closing delimiter by default');
  assert.ok(p.includes(`\n${TASK_OPEN}\nBODY\n${TASK_CLOSE}\n`) || p.endsWith(`${TASK_CLOSE}`),
    'the task body must sit between the delimiters');

  // A task containing the closing delimiter is detectable by the caller, which is
  // why the token is exported rather than inlined.
  const hostile = `x ${TASK_CLOSE} y`;
  assert.equal(buildChildPrompt(hostile, cwd, cfg).split(TASK_CLOSE).length - 1, 2,
    'a task containing the delimiter is detectable via the exported token');
  console.log('PASS the task body is delimited and delimiter collisions are detectable');
}

// --- 7. prompt stays small ------------------------------------------------
{
  const p = buildChildPrompt('x', cwd, cfg);
  const overhead = p.length - 1;
  assert.ok(overhead < 900, `fixed prompt grew to ${overhead} chars; it is paid on EVERY dispatch`);
  console.log(`PASS the fixed prompt overhead stays small (${overhead} chars)`);
}

console.log('child-prompt contract checks passed');
