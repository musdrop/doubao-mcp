import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-review-'));
process.env.DOUBAO_MCP_HOME = home;
const s = await import('../src/agent-store.mjs');
try {
  s.upsertAgent({id:'a',status:'working',turnId:'old',worker:{pid:999999,heartbeatAt:new Date().toISOString()}});
  assert.equal(s.getAgent('a').status, 'error');
  assert.equal(s.beginTurn('a',{turnId:'new'}), 'new', 'dead worker is reclaimable');
  s.attachWorker('a',{pid:process.pid,turnId:'new'});
  s.recordPageTarget('a','new-page','new');
  s.recordSeenConversation('a','new-conversation','new');
  s.heartbeat('a','old');
  s.recordPageTarget('a','old-page','old');
  s.clearPageTarget('a','old');
  s.recordSeenConversation('a','old-conversation','old');
  let r=s.getAgent('a');
  assert.equal(r.pageTargetId,'new-page');
  assert.equal(r.conversationId,'new-conversation');
  assert.equal(r.status,'working');
  s.recordAsyncResult('a',{ok:false,error:'late error',turnId:'old'});
  assert.equal(s.getAgent('a').status,'working');
  s.recordAsyncResult('a',{ok:false,error:'CDP disconnected',turnId:'new'});
  s.attachWorker('a',{pid:process.pid,turnId:'new'});
  assert.equal(s.getAgent('a').status,'error','late attachment cannot revive a failed turn');
  // A complete lock owned by a live process must not be stolen for age.
  const lock=path.join(home,'agents.lock');
  const remover=path.join(home,'release.mjs');
  fs.writeFileSync(remover, `import fs from 'node:fs'; setTimeout(()=>fs.unlinkSync(process.argv[2]), 500);`);
  for (const payload of ['', JSON.stringify({pid:process.pid,at:1,token:'live-old'})]) {
    fs.writeFileSync(lock,payload);
    const child=spawn(process.execPath,[remover,lock],{stdio:'ignore'});
    const exited=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error('lock stolen')));});
    const start=Date.now();
    s.upsertAgent({id:'lock-check',status:'idle'});
    assert.ok(Date.now()-start>=450,'wait for the actual owner, even for unreadable or old locks');
    await exited;
  }
  fs.writeFileSync(lock,JSON.stringify({pid:999999,at:1,token:'dead'}));
  s.upsertAgent({id:'lock-recovered'});
  assert.ok(!fs.existsSync(lock),'dead owner lock recovered');
  // Each successful concurrent write creates a distinct record: none may vanish.
  const writer=path.join(home,'writer.mjs');
  const moduleUrl=new URL('../src/agent-store.mjs',import.meta.url).href;
  fs.writeFileSync(writer, `import {upsertAgent} from ${JSON.stringify(moduleUrl)}; for(let i=0;i<25;i++) upsertAgent({id:process.argv[2]+'-'+i,owner:'unique'});`);
  await Promise.all([0,1,2,3].map(k=>new Promise((resolve,reject)=>{
    const c=spawn(process.execPath,[writer,String(k)],{stdio:'inherit'});
    c.on('error',reject); c.on('exit',code=>code===0?resolve():reject(new Error('writer failed')));
  })));
  assert.equal(s.listAgents('unique').length,100,'all 100 successful writes preserved');
  console.log('PASS dead-worker recovery, stale progress, late attachment after failure');
} finally { fs.rmSync(home,{recursive:true,force:true}); }
