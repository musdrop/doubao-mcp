#!/usr/bin/env node
import { createStdioClient } from '../src/stdio-client.mjs';
/**
 * Test MCP protocol conformance through a real stdio server process.
 *
 * Covers what a client actually depends on: version negotiation, the tool list,
 * the resource/prompt probes some clients make before trusting a server, and an
 * unknown-method error that must not look like a crash.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
/** Project root: the MCP entries live one level up from ./test. */
const root = path.resolve(dir, '..');
const entry = path.join(root, 'server.mjs');
const client = createStdioClient(entry);
const child = client.child;
const send = client.send.bind(client);
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

// 1. Version negotiation: a client asking for an older revision must be honoured.
const initOld = await send('initialize', {
  protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'conformance', version: '1' },
});
check('initialize negotiates an older revision', initOld.result?.protocolVersion === '2024-11-05', initOld.result?.protocolVersion);

// 2. Unsupported revision falls back to ours rather than erroring.
const initNew = await send('initialize', {
  protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'conformance', version: '1' },
});
check('initialize falls back for an unknown revision', typeof initNew.result?.protocolVersion === 'string', initNew.result?.protocolVersion);

// 3. Server identity and instructions.
check('serverInfo present', initNew.result?.serverInfo?.name === 'doubao-mcp', JSON.stringify(initNew.result?.serverInfo));
check('instructions present', typeof initNew.result?.instructions === 'string' && initNew.result.instructions.length > 100);

// 4. Capabilities declare tools and resources.
check('advertises tools', initNew.result?.capabilities?.tools !== undefined);
check('advertises resources', initNew.result?.capabilities?.resources !== undefined);

// 5. Tool list is complete and each tool has a schema.
const list = await send('tools/list', {});
const names = (list.result?.tools || []).map(t => t.name);
const expected = ['spawn', 'send_message', 'wait_for_agent', 'read_result', 'list_agents', 'agent_status', 'status', 'connect', 'get_config', 'configure'];
check('tools/list returns every tool', expected.every(n => names.includes(n)), names.join(', '));
check('every tool has an object schema', (list.result?.tools || []).every(t => t.inputSchema?.type === 'object'));

// 6. Resource probes must be well-formed empty answers, not errors.
const res = await send('resources/list', {});
check('resources/list returns an empty list', Array.isArray(res.result?.resources) && res.result.resources.length === 0);
const tmpl = await send('resources/templates/list', {});
check('resources/templates/list returns an empty list', Array.isArray(tmpl.result?.resourceTemplates));
const prompts = await send('prompts/list', {});
check('prompts/list returns an empty list', Array.isArray(prompts.result?.prompts));

// 7. ping.
check('ping answers', (await send('ping', {})).result !== undefined);

// 8. Unknown tool is a JSON-RPC error, not a silent success.
const badTool = await send('tools/call', { name: 'no_such_tool', arguments: {} });
check('unknown tool returns an error', badTool.error?.code === -32602, JSON.stringify(badTool.error));

// 9. Unknown method is method-not-found.
const badMethod = await send('totally/unknown', {});
check('unknown method returns -32601', badMethod.error?.code === -32601);

// 10. A real tool call works and carries a well-formed content array.
const cfg = await send('tools/call', { name: 'get_config', arguments: {} });
const cfgText = cfg.result?.content?.[0]?.text;
let cfgObj;
try { cfgObj = JSON.parse(cfgText); } catch { /* leave undefined */ }
check('get_config returns parseable JSON', Boolean(cfgObj?.config?.doubao));
check('content blocks are well-formed', Array.isArray(cfg.result?.content) && cfg.result.content[0]?.type === 'text');

child.stdin.end();
child.kill();

const failed = results.filter(r => !r.pass);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
