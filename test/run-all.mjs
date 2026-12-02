/**
 * Run every test suite in `test/`.
 *
 * Discovery beats a hand-maintained command list: the previous `test` script
 * enumerated each file, so adding a suite meant editing package.json AND the docs,
 * and forgetting either silently dropped coverage.
 *
 * Each suite is a plain script that exits non-zero on failure. Suites that need a
 * live CDP client degrade to SKIP on their own, so the run stays green offline.
 *
 * Usage:
 *   node test/run-all.mjs             # everything
 *   node test/run-all.mjs --offline   # skip suites that drive the real client
 *   node test/run-all.mjs settle dispatch   # only the named suites
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SELF = path.basename(import.meta.filename);

// Suites that always talk to the real Doubao client when CDP is reachable.
const LIVE_SUITES = new Set(['regressions.mjs']);

const args = process.argv.slice(2);
const offline = args.includes('--offline');
const named = args.filter(a => !a.startsWith('--'));

const dir = import.meta.dirname;
let suites = fs.readdirSync(dir)
  .filter(n => n.endsWith('.mjs') && n !== SELF)
  .sort();

if (named.length) {
  suites = suites.filter(n => named.some(want => n === want || n === `${want}.mjs`));
  if (!suites.length) {
    console.error(`no suite matched: ${named.join(', ')}`);
    process.exit(2);
  }
}
if (offline) suites = suites.filter(n => !LIVE_SUITES.has(n));

const nodeExe = process.env.DOUBAO_MCP_NODE || process.execPath;
const failures = [];

function run(file) {
  return new Promise(resolve => {
    const child = spawn(nodeExe, [path.join(dir, file)], { stdio: 'inherit', env: process.env });
    child.on('error', () => resolve({ file, code: 1, error: true }));
    child.on('exit', code => resolve({ file, code: code ?? 1 }));
  });
}

for (const file of suites) {
  process.stdout.write(`\n===== ${file} =====\n`);
  const r = await run(file);
  if (r.code !== 0) failures.push(r);
}

process.stdout.write(`\n${'='.repeat(60)}\n`);
if (!failures.length) {
  process.stdout.write(`PASS all ${suites.length} suites\n`);
  process.exit(0);
}
process.stdout.write(`FAIL ${failures.length}/${suites.length} suites:\n`);
for (const f of failures) process.stdout.write(`  - ${f.file} (exit ${f.code})\n`);
process.exit(1);
