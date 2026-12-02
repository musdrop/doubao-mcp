#!/usr/bin/env node
/**
 * CLI for doubao-mcp: doctor, and a way to drive the server without a client.
 *
 * `doctor` answers "can this machine serve Doubao at all" before any MCP client
 * is wired up: Node version, project files, client discovery, CDP reachability,
 * and the resolved configuration.
 *
 * `call` sends one tool request over stdio to a real server process, exactly as
 * a client would, so a suspicion about the server can be checked in isolation
 * from any client integration.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStdioClient } from './src/stdio-client.mjs';
import { loadConfig, configFilePath } from './src/config.mjs';
import { findClient, cdpAlive } from './src/client-locator.mjs';
import { agentsStorePath } from './src/agent-store.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

function ok(v) { return v ? 'OK' : 'FAIL'; }

async function doctor() {
  const cfg = loadConfig();
  const lines = [];
  const push = (label, value) => lines.push(`${label.padEnd(28)} ${value}`);

  push('node', `${process.version} (${process.execPath})`);
  push('server.mjs', ok(fs.existsSync(path.join(SELF_DIR, 'server.mjs'))));

  const required = [
    'server.mjs', 'cli.mjs', 'run-turn.mjs',
    path.join('src', 'cdp.mjs'), path.join('src', 'cdp-doubao.mjs'),
    path.join('src', 'client-locator.mjs'), path.join('src', 'config.mjs'),
    path.join('src', 'agent-store.mjs'),
    path.join('src', 'provider-doubao.mjs'),
  ];
  const missing = required.filter(f => !fs.existsSync(path.join(SELF_DIR, f)));
  push('module files', missing.length ? `MISSING: ${missing.join(', ')}` : `all ${required.length} present`);

  const exe = findClient(cfg.doubao.executablePath);
  push('doubao.exe', exe.path ? `${exe.path} (via ${exe.source})` : 'NOT FOUND');

  const alive = await cdpAlive(cfg.doubao.cdpPort);
  push(`CDP :${cfg.doubao.cdpPort}`, alive ? 'listening' : 'not listening');

  push('config file', configFilePath());
  push('agent store', agentsStorePath());
  push('turnTimeoutMs', `${cfg.doubao.turnTimeoutMs}${cfg.doubao.turnTimeoutMs === 0 ? ' (no limit)' : ''}`);
  push('syncWaitMs', String(cfg.doubao.syncWaitMs));
  push('stallMs', String(cfg.doubao.stallMs));

  let verdict;
  if (missing.length) verdict = 'BROKEN — module files are missing';
  else if (!exe.path) verdict = 'NOT READY — Doubao.exe not found; set executablePath via the configure tool';
  else if (!alive) verdict = 'NOT CONNECTED — client found but its debug port is closed; call the connect tool (it restarts the client)';
  else verdict = 'READY — a client can delegate now';

  console.log('doubao-mcp doctor');
  console.log('='.repeat(60));
  console.log(lines.join('\n'));
  console.log('='.repeat(60));
  console.log(`VERDICT: ${verdict}`);
  console.log('');
  console.log('If the verdict is READY, mount the server in a client with:');
  console.log(`  command: ${process.execPath}`);
  console.log(`  args:    ${path.join(SELF_DIR, 'server.mjs')}`);
  return missing.length || !exe.path ? 1 : 0;
}

async function callTool(name, argsJson) {
  let args;
  try { args = JSON.parse(argsJson || '{}'); }
  catch (err) { console.error(`invalid JSON arguments: ${err.message}`); return 2; }
  const client = createStdioClient(path.join(SELF_DIR, 'server.mjs'));
  try {
    await client.send('initialize', {protocolVersion:'2026-07-28',capabilities:{},clientInfo:{name:'doubao-mcp-cli',version:'1'}});
    const res = await client.send('tools/call', {name,arguments:args});
    if (res.error) console.error(`error ${res.error.code}: ${res.error.message}`);
    else console.log(res.result?.content?.[0]?.text ?? JSON.stringify(res.result));
    return res.error || res.result?.isError ? 1 : 0;
  } catch (err) { console.error(err.message); return 1; }
  finally { client.close(); }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'doctor') {
  process.exitCode = await doctor();
} else if (cmd === 'call') {
  if (!rest[0]) {
    console.error('usage: node cli.mjs call <tool> [jsonArgs | @file.json]');
    process.exit(2);
  }
  let argsText = rest[1] || '{}';
  // Shells mangle inline JSON quotes differently on every platform; accepting a
  // file keeps the command line simple and the arguments intact.
  if (argsText.startsWith('@')) {
    try {
      argsText = fs.readFileSync(argsText.slice(1), 'utf8');
    } catch (err) {
      console.error(`cannot read ${argsText.slice(1)}: ${String(err?.message || err)}`);
      process.exit(2);
    }
  }
  process.exitCode = await callTool(rest[0], argsText);
} else {
  let version = 'dev';
  try {
    version = JSON.parse(fs.readFileSync(path.join(SELF_DIR, 'package.json'), 'utf8')).version;
  } catch { /* a dev tree may not carry a package.json; the banner is not critical */ }
  console.log(`doubao-mcp ${version}`);
  console.log('');
  console.log('Usage:');
  console.log('  node cli.mjs doctor              check that this machine can serve Doubao');
  console.log('  node cli.mjs call <tool> [json]  send one tool call, exactly as a client would');
  console.log('                                   (pass @file.json when the shell mangles quotes)');
  console.log('');
  console.log('The MCP server itself is server.mjs (stdio). Tools:');
  for (const t of ['spawn', 'send_message', 'wait_for_agent', 'read_result', 'list_agents', 'agent_status', 'status', 'connect', 'get_config', 'configure']) {
    console.log(`  ${t}`);
  }
}
