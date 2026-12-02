import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createStdioClient} from '../src/stdio-client.mjs';

// Simulate only the external Doubao UI adapter. Exercise the real stdio server,
// prompt contract, detached worker, store and question parsing in a temporary copy.
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'doubao-normal-'));
const root=path.resolve(import.meta.dirname,'..');
const app=path.join(temp,'app');
fs.mkdirSync(app);
for(const name of ['server.mjs','run-turn.mjs','src'])fs.cpSync(path.join(root,name),path.join(app,name),{recursive:true});
fs.writeFileSync(path.join(app,'src','cdp-doubao.mjs'),`
import {buildChildPrompt} from './provider-doubao.mjs';
export async function safeStatus(){return {ready:true,modeText:'本地电脑',modelText:'simulated'};}
export async function connectDoubao(){return {ok:true,action:'already-connected',status:await safeStatus()};}
export async function reobserveConversation({conversationId}){return {ok:true,settled:true,text:'RECOVERED: '+conversationId,conversationId};}
export async function runDoubaoGui({task,cwd,conversationId,config,dispatchKey}){
 if(!buildChildPrompt(task,cwd,config).includes('Working directory: '+cwd))throw new Error('missing directory');
 const tag=config.reporting.askParentTag;
 return {ok:true,text:task==='ASK'?'<<'+tag+'>> Choose A or B? <</'+tag+'>>':(conversationId?'CONTINUED: ':'RESULT: ')+task,
 conversationId:conversationId||'123456',cwd,model:'simulated',mode:{modeText:'本地电脑'},resumable:true,
 dispatch:dispatchKey?{key:dispatchKey,state:'confirmed'}:null,mayHaveBeenSent:true};
}
`);
const clients=[];
const env={...process.env,DOUBAO_MCP_HOME:path.join(temp,'state')};
async function open(name){
  const c=createStdioClient(path.join(app,'server.mjs'),{env,timeoutMs:15000});clients.push(c);
  const init=await c.send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name,version:'1'}});
  assert.equal(init.result.protocolVersion,'2025-11-25');
  return c;
}
async function call(c,name,args={}){
  const r=await c.send('tools/call',{name,arguments:args});
  assert.ok(!r.error,JSON.stringify(r.error));assert.ok(!r.result.isError,r.result.content[0].text);
  return JSON.parse(r.result.content[0].text);
}
function fields(r,{status,text=null,question=null}){
  assert.equal(typeof r.agentId,'string');
  assert.equal(r.status,status);
  assert.equal(r.text,text);
  assert.equal(r.lastQuestion,question);
}
try{
  const a=await open('generic-agent-a');
  assert.equal((await a.send('tools/list',{})).result.tools.length,10);
  await call(a,'configure',{executablePath:process.execPath,askParentTag:'PARENT'});
  assert.equal((await call(a,'get_config')).config.reporting.askParentTag,'PARENT');
  assert.equal((await call(a,'status')).ready,true);
  assert.equal((await call(a,'connect',{restart:false})).ok,true);
  console.log('PASS generic MCP initialization, tool discovery and configuration');

  const owner='normal/project-a';
  const sync=await call(a,'spawn',{owner,cwd:app,task:'hello',label:'sync'});
  fields(sync,{status:'idle',text:'RESULT: hello'});
  const follow=await call(a,'send_message',{owner,agentId:sync.agentId,message:'continue'});
  fields(follow,{status:'idle',text:'CONTINUED: continue'});
  assert.equal(follow.conversationId,sync.conversationId);
  const detail=await call(a,'agent_status',{owner,agentId:sync.agentId});
  fields(detail,{status:'idle',text:follow.text});
  assert.equal(detail.id,detail.agentId);
  assert.equal(detail.lastReply,detail.text,'legacy result alias remains readable');
  console.log('PASS synchronous spawn, follow-up and status use the same result fields');

  // read_result re-reads an existing turn WITHOUT sending, and an idempotency key
  // makes a caller-side retry a no-op instead of a second dispatch.
  const reread=await call(a,'read_result',{owner,agentId:sync.agentId});
  assert.equal(reread.recovered,true);
  assert.equal(reread.mayHaveBeenSent,true);
  assert.match(reread.text,/RECOVERED/);
  const first=await call(a,'send_message',{owner,agentId:sync.agentId,message:'idem',idempotencyKey:'K-1'});
  const replay=await call(a,'send_message',{owner,agentId:sync.agentId,message:'idem',idempotencyKey:'K-1'});
  assert.equal(replay.deduplicated,true);
  assert.equal(replay.turnId,first.turnId);
  const dupA=await call(a,'spawn',{owner,cwd:app,task:'dup',idempotencyKey:'K-2'});
  const dupB=await call(a,'spawn',{owner,cwd:app,task:'dup',idempotencyKey:'K-2'});
  assert.equal(dupB.deduplicated,true);
  assert.equal(dupB.agentId,dupA.agentId,'a replayed spawn must not create a second child');
  console.log('PASS read_result recovers read-only and one idempotency key dispatches once');

  const asyncTask=await call(a,'spawn',{owner,cwd:app,task:'async hello',async:true,label:'async'});
  fields(asyncTask,{status:'working'});
  fields(await call(a,'wait_for_agent',{owner,agentId:asyncTask.agentId,turnId:asyncTask.turnId,waitMs:10000}),{status:'idle',text:'RESULT: async hello'});
  console.log('PASS asynchronous spawn and wait use the same result fields');

  for(const async of [false,true]){
    let question=await call(a,'spawn',{owner,cwd:app,task:'ASK',async});
    if(async)question=await call(a,'wait_for_agent',{owner,agentId:question.agentId,waitMs:10000});
    fields(question,{status:'needs_input',text:'<<PARENT>> Choose A or B? <</PARENT>>',question:'Choose A or B?'});
    fields(await call(a,'agent_status',{owner,agentId:question.agentId}),{status:'needs_input',text:question.text,question:question.lastQuestion});
    const list=await call(a,'list_agents',{owner});
    const item=list.agents.find(x=>x.agentId===question.agentId);
    assert.equal(item.lastQuestion,question.lastQuestion);
    assert.equal(item.textPreview,question.text);
    assert.equal(item.lastReplyPreview,item.textPreview);
    let answer=await call(a,'send_message',{owner,agentId:question.agentId,message:'A',async});
    if(async){fields(answer,{status:'working'});answer=await call(a,'wait_for_agent',{owner,agentId:question.agentId,turnId:answer.turnId,waitMs:10000});}
    fields(answer,{status:'idle',text:'CONTINUED: A'});
    // Exercise a question returned by send_message as well as spawn.
    let followQuestion=await call(a,'send_message',{owner,agentId:question.agentId,message:'ASK',async});
    if(async)followQuestion=await call(a,'wait_for_agent',{owner,agentId:question.agentId,waitMs:10000});
    fields(followQuestion,{status:'needs_input',text:question.text,question:question.lastQuestion});
  }
  console.log('PASS sync/async questions and answers expose text and lastQuestion consistently');

  const b=await open('generic-agent-b');
  assert.equal((await call(b,'list_agents',{owner:'normal/project-b'})).count,0);
  const own=await call(b,'spawn',{owner:'normal/project-b',cwd:app,task:'other agent'});
  fields(await call(b,'agent_status',{owner:'normal/project-b',agentId:own.agentId}),{status:'idle',text:'RESULT: other agent'});
  const reconnected=await open('generic-agent-a-reconnected');
  fields(await call(reconnected,'agent_status',{owner,label:'async'}),{status:'idle',text:'RESULT: async hello'});
  console.log('PASS separate Agent clients and persistent lookup across MCP connections');
}finally{
  for(const c of clients)c.close();
  fs.rmSync(temp,{recursive:true,force:true});
}
