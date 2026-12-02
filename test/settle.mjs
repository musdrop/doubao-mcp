#!/usr/bin/env node
/**
 * Unit test for the turn-completion predicate.
 *
 * These state shapes are RECORDED from the real Doubao client (2.38.20):
 *   - after send, message_loading=1 while the turn runs
 *   - Doubao emits a short preamble ("我会逐步完成…"), then loading clears for
 *     up to ~6s during a tool-call gap, then replaces it with the real answer
 *   - on a background task page, sendBtn often stays 'enabled' even after the
 *     turn ended — so 'absent' is NOT a universal completion signal
 *
 * The predicate must NEVER return a preamble as final. Timeouts are acceptable;
 * false completion is not.
 */
const target = '../src/cdp-doubao.mjs';
const { isTurnSettled, looksLikePreamble } = await import(target);

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

console.log(`settle predicate (${target})`);
console.log('');

// --- preamble detection (safety net) ---
check('an English intent line is a preamble',
  looksLikePreamble("I'll start by reading the files.") === true);
check('a Chinese intent line is a preamble',
  looksLikePreamble('我会逐步完成这三个步骤。') === true);
check('a real answer is not a preamble',
  looksLikePreamble('name 的值是 doubao-mcp，共 7 个文件。') === false);
check('a long answer starting with intent words is not a preamble',
  looksLikePreamble('我会详细说明：' + 'x'.repeat(200)) === false);

// --- must NOT settle ---
check('actively streaming never settles',
  isTurnSettled({ loadingCount: 1, text: '三步都完成了。', sendBtn: 'disabled', sawActive: true, sawDisabled: true, stablePolls: 99 }) === false);

check('button disabled means still working',
  isTurnSettled({ loadingCount: 0, text: 'name 是 doubao-mcp。', sendBtn: 'disabled', sawActive: true, sawDisabled: true, stablePolls: 50 }) === false);

check('no proof the turn started never settles',
  isTurnSettled({ loadingCount: 0, text: 'name 是 doubao-mcp。', sendBtn: 'enabled', sawActive: false, sawDisabled: false, stablePolls: 99 }) === false);

check('a ticking turn counter keeps the turn open, however long the text is quiet',
  isTurnSettled({ loadingCount: 0, text: '我会逐步完成这三个步骤。', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 999, timerRunning: true }) === false,
  'the per-turn elapsed counter keeps ticking through tool-call gaps, so it blocks completion');

check('a finished turn counter settles immediately',
  isTurnSettled({ loadingCount: 0, text: 'name 是 doubao-mcp。', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 0, timerDone: true }) === true,
  'the client writes 共用时 only when the turn really ends');

check('a preamble-like answer IS accepted once it stays stable long enough',
  isTurnSettled({ loadingCount: 0, text: '我会逐步完成这三个步骤。', sendBtn: 'enabled', sawActive: true, sawDisabled: true, stablePolls: 50 }) === true,
  'regression: "我会说中文。" is a valid answer, not a permanent preamble');

check('"我会说中文。" is accepted as a real answer after sufficient stability',
  isTurnSettled({ loadingCount: 0, text: '我会说中文。', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 50 }) === true,
  'exact case reported by the reviewer: the preamble hint must not be a permanent veto');

check('empty answer never settles',
  isTurnSettled({ loadingCount: 0, text: '', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 99 }) === false);

// --- must settle ---
check('real answer after activity with button absent settles quickly',
  isTurnSettled({ loadingCount: 0, text: 'name 是 doubao-mcp，共 7 个文件。', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 3 }) === true);

check('real answer on a background page (button still enabled) settles after the long quiet window',
  isTurnSettled({ loadingCount: 0, text: 'name 是 doubao-mcp。', sendBtn: 'enabled', sawActive: true, sawDisabled: true, stablePolls: 25 }) === true);

check('a short final answer like 你好 settles too',
  isTurnSettled({ loadingCount: 0, text: '你好', sendBtn: 'absent', sawActive: true, sawDisabled: true, stablePolls: 3 }) === true);

check('defaults never settle',
  isTurnSettled() === false && isTurnSettled({}) === false);

check('a visible stop control prevents quiet-window completion',
  isTurnSettled({text:'已完成第一步。',sendBtn:'enabled',sawActive:true,stopVisible:true,stablePolls:100}) === false);

const failed = results.filter(r => !r.pass);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('FAILED:');
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ': ' + f.detail : ''}`);
}
process.exit(failed.length ? 1 : 0);