import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createStdioClient} from '../src/stdio-client.mjs';
import * as store from '../src/agent-store.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'doubao-tracking-'));
process.env.DOUBAO_MCP_HOME=home;
const requests=[];
const endpoint=http.createServer((req,res)=>{requests.push(req.url);res.end('closed');});
await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({doubao:{cdpPort:endpoint.address().port}}));
const client=createStdioClient(path.resolve(import.meta.dirname,'..','server.mjs'),{timeoutMs:10000});
const call=(name,args)=>client.send('tools/call',{name,arguments:{owner:'tracking',...args}});
const decode=r=>{assert.equal(r.error,undefined);assert.ok(!r.result.isError);return JSON.parse(r.result.content[0].text);};
try {
  await client.send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'tracking',version:'1'}});
  const tools=(await client.send('tools/list',{})).result.tools;
  assert.equal(tools.length,10);
  assert.ok(!tools.some(t=>t.name==='cancel_agent'));
  assert.equal(typeof store.markCancelled,'undefined');
  console.log('PASS cancellation is absent from the MCP tools and state API');

  for(const [id,pageTargetId] of [['startup',null],['running','running-page']]) {
    store.upsertAgent({id,owner:'tracking',turnId:`${id}-turn`,status:'working',pageTargetId,worker:{pid:process.pid,heartbeatAt:new Date().toISOString()}});
    const before=store.getAgent(id);
    assert.equal((await call('cancel_agent',{agentId:id})).error?.code,-32602);
    assert.deepEqual(store.getAgent(id),before,'removed tool cannot mutate running or starting tasks');
    const snapshot=decode(await call('wait_for_agent',{agentId:id,waitMs:40}));
    assert.equal(snapshot.done,false);
    assert.equal(snapshot.timedOut,true);
    assert.equal(snapshot.status,'working');
    assert.equal(store.getAgent(id).pageTargetId,pageTargetId);
    assert.equal(store.getAgent(id).worker.pid,process.pid);
    assert.equal(store.beginTurn(id,{turnId:'replacement'}),null,'a running task remains claimed');
  }
  assert.deepEqual(requests,[],'neither waiting nor an unknown tool closes task pages');
  console.log('PASS waiting timeout and rejected cancellation leave every running task tracked');

  store.recordTurn('running',{turnId:'running-turn',reply:'FINAL RESULT'});
  const final=decode(await call('wait_for_agent',{agentId:'running',waitMs:0}));
  assert.equal(final.status,'idle');
  assert.equal(final.text,'FINAL RESULT');
  store.recordTurn('startup',{turnId:'startup-turn',reply:'<<ASK_PARENT>> 选择 A 还是 B？ <</ASK_PARENT>>'});
  const question=decode(await call('wait_for_agent',{agentId:'startup',waitMs:0}));
  assert.equal(question.status,'needs_input');
  assert.equal(question.lastQuestion,'选择 A 还是 B？');
  store.upsertAgent({id:'failure',owner:'tracking',turnId:'failure-turn',status:'working'});
  store.commitResult('failure',{turnId:'failure-turn',ok:false,error:'CDP disconnected unexpectedly',partial:'partial result'});
  const failed=decode(await call('wait_for_agent',{agentId:'failure',waitMs:0}));
  assert.equal(failed.status,'error');
  assert.equal(failed.lastError,'CDP disconnected unexpectedly');
  assert.equal(failed.partialReply,'partial result');
  console.log('PASS tracking ends with a result, a question or an explicit failure');
} finally {
  client.close();
  await new Promise(resolve=>endpoint.close(resolve));
  fs.rmSync(home,{recursive:true,force:true});
}
