import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureWorkMode, runTurnInPage, waitForConversation } from '../src/cdp-doubao.mjs';
const taskState={recvCount:1,sentCount:1,text:'已生成的流式正文',composerText:'',loadingCount:1,sendBtn:'disabled',conversationId:'123'};
let calls=0;
const partial=await runTurnInPage({evaluate:async()=>({...taskState,sentCount:++calls===1?0:1,recvCount:calls===1?0:1,text:calls===1?'':taskState.text})},{prompt:'test',deadlineMs:Date.now()+900});
assert.equal(partial.stage,'timeout-partial');
assert.equal(partial.partialText,taskState.text);
await assert.rejects(ensureWorkMode({evaluate:async()=>({workTabActive:true,modeText:'云电脑'})}),/本地电脑|local/i);
await assert.rejects(waitForConversation({evaluate:async()=>({conversationId:'wrong',sentCount:1})},'wanted',30),/conversation/i);
console.log('PASS streaming partial, cloud rejection, resume mismatch');
// Durable result receipt survives a transient state-store failure.
const home=fs.mkdtempSync(path.join(os.tmpdir(),'doubao-reliability-'));
process.env.DOUBAO_MCP_HOME=home;
const store=await import('../src/agent-store.mjs');
const {pendingResults}=await import('../src/result-journal.mjs');
const {loadConfig,saveConfig}=await import('../src/config.mjs');
try {
  store.upsertAgent({id:'journal',status:'working',turnId:'turn-j'});
  const original=fs.renameSync;
  try {
    fs.renameSync=(src,dest)=>{if(dest===path.join(home,'agents.json'))throw Object.assign(new Error('injected I/O failure'),{code:'EIO'});return original(src,dest);};
    const receipt=store.commitResult('journal',{ok:true,reply:'完整结果',turnId:'turn-j',metadata:{completion:{signal:'quiet-window'},resumable:true}});
    assert.equal(receipt.pending,true);
    assert.equal(pendingResults(home).length,1);
  }finally{fs.renameSync=original;}
  const savedReceipt=pendingResults(home)[0];
  const record=store.getAgent('journal');
  assert.equal(record.lastReply,'完整结果');
  assert.equal(record.metadata.completion.signal,'quiet-window');
  assert.equal(pendingResults(home).length,0);
  fs.writeFileSync(savedReceipt.file,JSON.stringify({agentId:savedReceipt.agentId,payload:savedReceipt.payload,resultId:savedReceipt.resultId}));
  assert.equal(store.getAgent('journal').turns,1,'replaying the same receipt does not count twice');
  saveConfig({doubao:{cdpPort:12345}});
  assert.equal(loadConfig().doubao.cdpPort,12345);
  assert.throws(()=>saveConfig({doubao:{cdpPort:-1}}));
  assert.equal(loadConfig().doubao.cdpPort,12345);
  console.log('PASS durable receipt recovery, diagnostics, idempotence and config validation');
}finally{fs.rmSync(home,{recursive:true,force:true});}
// HTTP failures are distinguishable; an already absent target is closed.
const http=await import('node:http');
const {closePageTarget}=await import('../src/cdp.mjs');
const server=http.createServer((req,res)=>{res.writeHead(req.url.endsWith('missing')?404:500);res.end();});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try {
  assert.equal((await closePageTarget(server.address().port,'missing')).ok,true);
  assert.equal((await closePageTarget(server.address().port,'failure')).ok,false);
  console.log('PASS target close failure reporting');
}finally{await new Promise(resolve=>server.close(resolve));}
// A failed turn preserves its target until cleanup is confirmed.
const home2=fs.mkdtempSync(path.join(os.tmpdir(),'doubao-target-'));
process.env.DOUBAO_MCP_HOME=home2;
try{
 store.upsertAgent({id:'target',status:'working',turnId:'t',pageTargetId:'orphan'});
 store.commitResult('target',{ok:false,turnId:'t',error:'CDP disconnected'});
 assert.equal(store.getAgent('target').pageTargetId,'orphan');
 store.clearPageTarget('target','t');
 assert.equal(store.getAgent('target').pageTargetId,null);
 console.log('PASS failed turn preserves target tracking until cleanup succeeds');
}finally{fs.rmSync(home2,{recursive:true,force:true});}
// Verify encoded installation paths through the real CLI and detached worker.
const {fileURLToPath}=await import('node:url');
const {spawnSync}=await import('node:child_process');
const spaced=fs.mkdtempSync(path.join(os.tmpdir(),'豆包 space '));
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
try{
 for(const name of ['server.mjs','cli.mjs','run-turn.mjs','package.json','src'])fs.cpSync(path.join(root,name),path.join(spaced,name),{recursive:true});
 const isolated=path.join(spaced,'state');
 fs.mkdirSync(isolated);
 fs.writeFileSync(path.join(isolated,'config.json'),JSON.stringify({doubao:{cdpPort:1}}));
 const env={...process.env,DOUBAO_MCP_HOME:isolated};
 const read=spawnSync(process.execPath,[path.join(spaced,'cli.mjs'),'call','get_config'],{env,encoding:'utf8',timeout:15000});
 assert.equal(read.status,0,read.stderr);
 assert.equal(JSON.parse(read.stdout).config.doubao.cdpPort,1);
 const {createStdioClient}=await import('../src/stdio-client.mjs');
 const client=createStdioClient(path.join(spaced,'server.mjs'),{env,timeoutMs:15000});
 try{
  const decode=res=>JSON.parse(res.result.content[0].text);
  const created=decode(await client.send('tools/call',{name:'spawn',arguments:{owner:'test/spaces',cwd:spaced,task:'No-op path check',async:true}}));
  const result=decode(await client.send('tools/call',{name:'wait_for_agent',arguments:{owner:'test/spaces',agentId:created.agentId,waitMs:10000}}));
  assert.equal(result.status,'error');
  assert.match(result.lastError,/not reachable over CDP/);
 }finally{client.close();}
 console.log('PASS CLI and detached worker from space and Unicode installation path');
}finally{fs.rmSync(spaced,{recursive:true,force:true});}

await assert.rejects(runTurnInPage({evaluate:async()=>({verificationRequired:true})},{prompt:'x',deadlineMs:Date.now()+1000}),/manual verification/);
console.log('PASS manual verification is reported without waiting for task timeout');
