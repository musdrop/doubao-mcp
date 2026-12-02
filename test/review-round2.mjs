import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as gui from '../src/cdp-doubao.mjs';
import * as store from '../src/agent-store.mjs';

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (err) { failures++; console.error(`FAIL ${name}: ${err.message}`); }
}

await check('replace restored drafts before clicking send', async () => {
  for (const draft of ['old draft', '']) {
    let composer = draft;
    let clickedText;
    const s = { evaluate: async expression => {
      if (expression.includes('b.click()')) {
        clickedText = composer;
        throw new Error('probe finished');
      }
      if (expression.includes("e.innerHTML =")) composer = '';
      if (expression.includes("document.execCommand('insertText'")) composer = 'NEW TASK';
      return { sentCount: 0, recvCount: 0, text: '', composerText: composer, sendBtn: 'enabled' };
    } };
    await assert.rejects(gui.runTurnInPage(s, {prompt:'NEW TASK', deadlineMs:Date.now()+3000}), /probe finished/);
    assert.equal(clickedText, 'NEW TASK');
  }
});

await check('activity or changed text during ID grace invalidates the old result', async () => {
  // Three stable polls use the normal fast path after observing a disabled button.
  // The very next read is inside the ID grace, where the task resumes or changes.
  for (const change of [
    {text:'early answer', loadingCount:1, sendBtn:'disabled'},
    {text:'updated answer', loadingCount:0, sendBtn:'absent'},
    {text:'early answer', loadingCount:0, sendBtn:'absent', stopVisible:true},
  ]) {
    let reads = 0;
    const s = { evaluate: async () => {
      reads++;
      const base = {sentCount:1, recvCount:1, text:'early answer', composerText:'', loadingCount:0, sendBtn:'absent', conversationId:null};
      if (reads === 1) return {...base, sentCount:0, recvCount:0, text:''};
      if (reads <= 4) return {...base, loadingCount:1, sendBtn:'disabled'};
      if (reads <= 7) return base;
      if (reads === 8) return {...base, ...change};
      return {...base, text:'FINAL ANSWER', conversationId:'123'};
    } };
    const result = await gui.runTurnInPage(s, {prompt:'task', deadlineMs:Date.now()+8000});
    assert.equal(result.ok, true);
    assert.equal(result.text, 'FINAL ANSWER');
    assert.equal(result.conversationId, '123');
  }
});

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-round2-'));
const previousHome = process.env.DOUBAO_MCP_HOME;
process.env.DOUBAO_MCP_HOME = home;
try {
  await check('malformed store structure is rejected without overwriting data', () => {
    const file = path.join(home, 'agents.json');
    for (const value of [null, [], {}, {agents:{}}, {agents:[null]}, {agents:[{}]}, {agents:[{id:'same'},{id:'same'}]}]) {
      const original = JSON.stringify(value);
      fs.writeFileSync(file, original);
      assert.throws(() => store.listAgents(), /corrupt|invalid/i);
      assert.throws(() => store.upsertAgent({id:'new'}), /corrupt|invalid/i);
      assert.equal(fs.readFileSync(file,'utf8'), original);
    }
    fs.unlinkSync(file);
  });

  // The list endpoint simulates another process attaching/replacing a worker
  // after the sweep's snapshot but before it can close any target.
  await check('orphan sweep rechecks ownership and protects live/new task pages', async () => {
    fs.writeFileSync(path.join(home,'agents.json'), JSON.stringify({version:2,agents:[]}));
    const beat = {pid:process.pid, heartbeatAt:new Date().toISOString()};
    store.upsertAgent({id:'revived',turnId:'old',status:'working',pageTargetId:'revived-page',worker:{pid:999999}});
    store.upsertAgent({id:'dead',turnId:'dead-turn',status:'error',pageTargetId:'dead-page'});
    store.upsertAgent({id:'replaced',turnId:'before',status:'error',pageTargetId:'replaced-page'});
    store.upsertAgent({id:'live',turnId:'live-turn',status:'working',pageTargetId:'live-page',worker:beat});
    const closed = [];
    const server = http.createServer((req,res) => {
      if (req.url === '/json/list') {
        store.upsertAgent({id:'revived',worker:beat});
        store.upsertAgent({id:'replaced',turnId:'after',status:'working',worker:beat});
        store.upsertAgent({id:'new',turnId:'new-turn',status:'working',pageTargetId:'new-page',worker:beat});
        res.end(JSON.stringify(['revived-page','dead-page','replaced-page','live-page','new-page','user-page'].map(id=>({id,type:'page'}))));
      } else { closed.push(req.url); res.end('closed'); }
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
      assert.equal(typeof gui.reapOrphanTaskPages, 'function');
      assert.equal(await gui.reapOrphanTaskPages(server.address().port), 1);
      assert.deepEqual(closed, ['/json/close/dead-page']);
    } finally { await new Promise(resolve=>server.close(resolve)); }
  });
} finally {
  if (previousHome === undefined) delete process.env.DOUBAO_MCP_HOME;
  else process.env.DOUBAO_MCP_HOME = previousHome;
  fs.rmSync(home,{recursive:true,force:true});
}
process.exitCode = failures ? 1 : 0;
