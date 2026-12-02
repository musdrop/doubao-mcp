import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createStdioClient} from '../src/stdio-client.mjs';
import * as store from '../src/agent-store.mjs';
import {runTurnInPage} from '../src/cdp-doubao.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-features-'));
process.env.DOUBAO_MCP_HOME = home;
fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({doubao:{cdpPort:1}}));
const root = path.resolve(import.meta.dirname, '..');
const client = createStdioClient(path.join(root,'server.mjs'), {timeoutMs:15000});
let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (err) { failures++; console.error(`FAIL ${name}: ${err.stack}`); }
}
const call = (name,args) => client.send('tools/call',{name,arguments:{owner:'project/A',...args}});
const decode = r => {assert.equal(r.error,undefined,JSON.stringify(r.error));return JSON.parse(r.result.content[0].text);};
const live = () => ({pid:process.pid, heartbeatAt:new Date().toISOString()});
try {
  await client.send('initialize', {protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'features',version:'1'}});
  store.upsertAgent({id:'asked',owner:'project/A',label:'child',cwd:root,turnId:'asked-turn',status:'needs_input',lastQuestion:'选择 A 还是 B？',lastReply:'question'});
  await check('queries stay inside the supplied owner, including ID and label lookups', async () => {
    assert.equal(decode(await call('agent_status',{agentId:'asked'})).lastQuestion,'选择 A 还是 B？');
    assert.equal((await call('agent_status',{agentId:'asked',owner:'project/B'})).result.isError,true);
    const omitted=await client.send('tools/call',{name:'agent_status',arguments:{agentId:'asked'}});
    assert.equal(omitted.result.isError,true,'omitting owner must not broaden the query across projects');
    assert.equal((await call('agent_status',{label:'child',owner:'project/B'})).result.isError,true);
    assert.equal(decode(await call('agent_status',{label:'child',owner:'project/A'})).id,'asked');
  });
  await check('batch list carries questions and turn IDs; waitMs=0 is an immediate snapshot', async () => {
    const item = decode(await call('list_agents',{owner:'project/A'})).agents[0];
    assert.equal(item.lastQuestion,'选择 A 还是 B？');
    assert.equal(item.turnId,'asked-turn');
    store.upsertAgent({id:'busy',owner:'project/A',turnId:'busy-turn',status:'working',worker:live(),conversationId:'123',cwd:root});
    const before=Date.now();
    const response=decode(await call('wait_for_agent',{agentId:'busy',waitMs:0}));
    assert.equal(response.status,'working');
    assert.equal(response.turnId,'busy-turn');
    assert.ok(Date.now()-before<1000,'zero wait must not become a 120 second wait');
    const refused=decode(await call('send_message',{agentId:'busy',message:'another task'}));
    assert.match(refused.error,/in progress/);
  });
  await check('invalid arguments do not create tasks or retire existing results', async () => {
    const before=store.listAgents().length;
    const invalid = [
      {task:' ',cwd:root,owner:'project/A'},
      {task:'x',cwd:'relative/path',owner:'project/A'},
      {task:'x',cwd:path.join(home,'missing'),owner:'project/A'},
      {task:'x',cwd:path.join(root,'server.mjs'),owner:'project/A'},
      {task:'x',cwd:root,owner:' '},
      {task:'x',cwd:root,owner:'project/A',timeoutMs:-1},
    ];
    for (const args of invalid) assert.equal((await call('spawn',args)).error?.code,-32602,JSON.stringify(args));
    assert.equal(store.listAgents().length,before);
    store.upsertAgent({id:'asked',conversationId:'123'});
    assert.equal((await call('send_message',{agentId:'asked',message:'answer',cwd:'relative'})).error?.code,-32602);
    assert.equal(store.getAgent('asked').lastQuestion,'选择 A 还是 B？');
    for(const args of [{},{agentId:' '},{agentId:'asked',waitMs:-1}])
      assert.equal((await call('wait_for_agent',args)).error?.code,-32602);
  });
  await check('a stale worker cannot send a message for a replacement turn', async () => {
    let evaluations=0;
    await assert.rejects(runTurnInPage({evaluate:async()=>{evaluations++;return {};}},{prompt:'x',deadlineMs:Date.now()+1000,isCurrentTurn:()=>false}),/no longer owns/);
    assert.equal(evaluations,0);
    let active=true;
    let clicks=0;
    const page={evaluate:async expression=>{
      if(expression.includes("document.execCommand('insertText'")) active=false;
      if(expression.includes('b.click()')) clicks++;
      return {sentCount:0,recvCount:0,text:'',composerText:'',sendBtn:'enabled'};
    }};
    await assert.rejects(runTurnInPage(page,{prompt:'x',deadlineMs:Date.now()+3000,isCurrentTurn:()=>active}),/no longer owns/);
    assert.equal(clicks,0,'a stale worker cannot send after losing ownership during typing');
  });
  await check('new turns clear obsolete metadata and invalid heartbeats cannot look live forever', () => {
    store.upsertAgent({id:'fresh',status:'idle',turnId:'old',metadata:{resumable:true,completion:{signal:'quiet-window'}},workerLostAt:'old loss'});
    assert.equal(store.beginTurn('fresh',{turnId:'new'}),'new');
    assert.equal(store.getAgent('fresh').metadata,null);
    assert.equal(store.getAgent('fresh').workerLostAt,null);
    store.upsertAgent({id:'bad-beat',status:'working',worker:{pid:process.pid,heartbeatAt:'invalid'}});
    assert.equal(store.getAgent('bad-beat').status,'error');
  });
  await check('waiting is pinned to one turn and reports replacement without returning another reply', async () => {
    store.upsertAgent({id:'reused',owner:'project/A',turnId:'first',status:'working',worker:live()});
    const pending=call('wait_for_agent',{agentId:'reused',turnId:'first',waitMs:3000});
    const timer=setTimeout(()=>{
      store.recordTurn('reused',{reply:'FIRST',turnId:'first'});
      store.beginTurn('reused',{turnId:'second'});
      store.attachWorker('reused',{pid:process.pid,turnId:'second'});
    },200);
    try {
      const result=decode(await pending);
      assert.equal(result.status,'superseded');
      assert.equal(result.turnId,'first');
      assert.equal(result.currentTurnId,'second');
      assert.equal(result.text,null);
    } finally {clearTimeout(timer);}
  });
  await check('detached workers use the submitted config snapshot even if config later becomes unreadable', () => {
    store.upsertAgent({id:'snapshot',owner:'project/A',turnId:'snapshot-turn',status:'working'});
    fs.writeFileSync(path.join(home,'config.json'),'{broken config');
    const spec=path.join(home,'snapshot-spec.json');
    fs.writeFileSync(spec,JSON.stringify({agentId:'snapshot',turnId:'snapshot-turn',task:'offline probe',cwd:root,config:{doubao:{cdpPort:1,turnTimeoutMs:1000},reporting:{askParentTag:'CUSTOM'}}}));
    const result=spawnSync(process.execPath,[path.join(root,'run-turn.mjs'),spec],{env:process.env,encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.stderr);
    assert.match(store.getAgent('snapshot').lastError,/not reachable over CDP/);
    assert.ok(!fs.existsSync(spec));
  });
  await check('config corruption does not block stored results', async () => {
    assert.equal(decode(await call('agent_status',{agentId:'asked'})).lastQuestion,'选择 A 还是 B？');
    assert.ok(decode(await call('list_agents',{owner:'project/A'})).count>0);
    assert.equal(decode(await call('wait_for_agent',{agentId:'asked',waitMs:0})).status,'needs_input');
  });
} finally {
  client.close();
  fs.rmSync(home,{recursive:true,force:true});
}
process.exitCode=failures?1:0;
