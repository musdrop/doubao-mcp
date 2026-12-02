import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as store from '../src/agent-store.mjs';
import {pendingResults} from '../src/result-journal.mjs';
import {runTurnInPage,runDoubaoGui} from '../src/cdp-doubao.mjs';
import {CdpSession} from '../src/cdp.mjs';
import {createStdioClient} from '../src/stdio-client.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'doubao-p1-'));
process.env.DOUBAO_MCP_HOME=home;
let failures=0;
async function check(name,fn) {
  try {await fn();console.log(`PASS ${name}`);}
  catch(err){failures++;console.error(`FAIL ${name}: ${err.stack}`);}
}
try {
  await check('old tasks retain results, questions and failures after exceeding 300 newer records', async()=>{
    const old=['result','question','failure'].map(id=>({id,owner:'p1',turnId:id,status:'working',worker:{pid:process.pid,heartbeatAt:new Date().toISOString()}}));
    fs.writeFileSync(path.join(home,'agents.json'),JSON.stringify({version:2,agents:[...old,...Array.from({length:300},(_,i)=>({id:`new-${i}`,owner:'p1',status:'idle'}))]}));
    store.recordTurn('result',{turnId:'result',reply:'IMPORTANT RESULT'});
    store.recordTurn('question',{turnId:'question',reply:'<<ASK_PARENT>> 选择哪一个？ <</ASK_PARENT>>'});
    store.commitResult('failure',{turnId:'failure',ok:false,error:'CDP disconnected',partial:'IMPORTANT PARTIAL'});
    store.upsertAgent({id:'even-newer',owner:'p1',status:'idle'});
    assert.equal(store.getAgent('result')?.lastReply,'IMPORTANT RESULT');
    assert.equal(store.getAgent('question')?.lastQuestion,'选择哪一个？');
    assert.equal(store.getAgent('failure')?.partialReply,'IMPORTANT PARTIAL');
    assert.equal(pendingResults(home).length,0,'results are durable in the store before receipts are removed');
    const client=createStdioClient(path.resolve(import.meta.dirname,'..','server.mjs'),{timeoutMs:10000});
    try {
      const response=await client.send('tools/call',{name:'wait_for_agent',arguments:{owner:'p1',agentId:'result',waitMs:0}});
      assert.ok(!response.result.isError);
      assert.equal(JSON.parse(response.result.content[0].text).text,'IMPORTANT RESULT');
    } finally {client.close();}
  });

  await check('disconnect preserves the latest new text and conversation, including the first post-send state', async()=>{
    for(const failAt of [3,5]) {
      let reads=0;
      const text='已观察到的部分正文'.repeat(600);
      let failure;
      try {
        await runTurnInPage({evaluate:async()=>{
          if(++reads===failAt) throw new Error('CDP connection closed');
          return {sentCount:reads===1?0:1,recvCount:reads===1?0:1,text:reads===1?'OLD ANSWER':text,composerText:'',loadingCount:1,sendBtn:'disabled',conversationId:reads===1?null:'123'};
        }},{prompt:'task',deadlineMs:Date.now()+3000});
      } catch(err){failure=err;}
      assert.equal(failure?.message,'CDP connection closed');
      assert.equal(failure.partialText,text);
      assert.equal(failure.conversationId,'123');
      store.upsertAgent({id:`partial-${failAt}`,status:'working',turnId:'partial'});
      store.commitResult(`partial-${failAt}`,{ok:false,turnId:'partial',error:failure.message,partial:failure.partialText,conversationId:failure.conversationId});
      assert.equal(store.getAgent(`partial-${failAt}`).partialReply,text,'failure persistence must not truncate the observed text');
    }
    let reads=0;
    await assert.rejects(runTurnInPage({evaluate:async()=>{
      if(++reads===4) throw new Error('CDP disconnected');
      return {sentCount:reads===1?1:2,recvCount:1,text:'OLD ANSWER',composerText:'',loadingCount:1,sendBtn:'disabled',conversationId:'old-id'};
    }},{prompt:'task',deadlineMs:Date.now()+2000}),err=>err.partialText===undefined && err.conversationId==='old-id');
  });

  await check('GUI failure response carries partial text and context to the caller', async()=>{
    const original={WebSocket:globalThis.WebSocket,ready:CdpSession.prototype.ready,send:CdpSession.prototype.send,evaluate:CdpSession.prototype.evaluate};
    const endpoint=http.createServer((req,res)=>{
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(req.url==='/json/version'?{webSocketDebuggerUrl:'ws://127.0.0.1/mock-browser'}:req.url==='/json/list'?[{id:'mock-task',type:'page',webSocketDebuggerUrl:'ws://127.0.0.1/mock-task'}]:{}));
    });
    await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
    try {
      globalThis.WebSocket=class {addEventListener(){} close(){}};
      CdpSession.prototype.ready=async()=>{};
      CdpSession.prototype.send=async method=>method==='Target.createTarget'?{targetId:'mock-task'}:{};
      let reads=0;
      CdpSession.prototype.evaluate=async expression=>{
        if(!expression.includes('recvCount:'))return 'test model';
        if(++reads===7)throw new Error('CDP connection closed');
        return {composerReady:true,workTabActive:true,modeText:'本地电脑',composerText:'',sentCount:reads<=3?0:1,recvCount:reads<=3?0:1,text:reads<=3?'':'GUI PARTIAL',loadingCount:1,sendBtn:'disabled',conversationId:reads<=3?null:'456'};
      };
      const result=await runDoubaoGui({task:'mock task',cwd:home,config:{doubao:{}},port:endpoint.address().port});
      assert.equal(result.ok,false);
      assert.equal(result.error,'CDP connection closed');
      assert.equal(result.partialText,'GUI PARTIAL');
      assert.equal(result.conversationId,'456');
    } finally {
      globalThis.WebSocket=original.WebSocket;
      for(const key of ['ready','send','evaluate'])CdpSession.prototype[key]=original[key];
      await new Promise(resolve=>endpoint.close(resolve));
    }
  });
} finally {fs.rmSync(home,{recursive:true,force:true});}
process.exitCode=failures?1:0;
