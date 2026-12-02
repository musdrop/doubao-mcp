import assert from 'node:assert/strict';
import vm from 'node:vm';
import {runTurnInPage} from '../src/cdp-doubao.mjs';
import {buildChildPrompt} from '../src/provider-doubao.mjs';

// Execute the actual injected DOM scripts. Doubao's ProseMirror editor renders
// insertText newlines as paragraphs; innerText adds paragraph spacing to them.
function editorPage(draft) {
  const stats={insertions:0,clears:0,clicks:0,sent:0,typed:null};
  let text=draft;
  const editor={
    get innerText(){return text;},
    set innerHTML(value){text='';stats.clears++;},
    focus(){},dispatchEvent(){},
  };
  const button={disabled:false,getAttribute:()=>null,click(){stats.clicks++;stats.sent++;text='';}};
  const document={
    body:{innerText:''},
    querySelector(selector){
      if(selector.includes('contenteditable'))return editor;
      if(selector.includes('chat_input_send_button'))return text?button:null;
      if(selector.includes('chat_input_action_mode'))return {innerText:'本地电脑'};
      return null;
    },
    querySelectorAll(selector){
      if(selector.includes('receive_message'))return stats.sent?[{querySelector:()=>({innerText:'正在生成的正文'})}]:[];
      if(selector.includes('send_message'))return Array(stats.sent).fill({});
      if(selector.includes('message_loading'))return stats.sent?[{}]:[];
      return [];
    },
    createRange:()=>({selectNodeContents(){}}),
    execCommand(command,unused,value){
      assert.equal(command,'insertText');stats.insertions++;stats.typed=value;
      text=value.replace(/\r\n?/g,'\n').split('\n').map(line=>line||'\n').join('\n\n').replace(/ {2}/g,' \u00a0');
      return true;
    },
  };
  const context=vm.createContext({document,location:{href:'doubao://doubao-chat/chat/123'},window:{getSelection:()=>({removeAllRanges(){},addRange(){}})},InputEvent:class {}});
  return {stats,evaluate:async expression=>vm.runInContext(expression,context)};
}

const prompt=buildChildPrompt('第一段\n\n第二段，保留多个  空格。\r\n第三行。',process.cwd(),{reporting:{askParentTag:'ASK_PARENT'}});
for(const draft of ['', '这是恢复的旧草稿']){
  const page=editorPage(draft);
  const result=await runTurnInPage(page,{prompt,deadlineMs:Date.now()+2000});
  assert.equal(page.stats.sent,1,'multiline prompt must reach the send button');
  assert.equal(page.stats.clicks,1);
  assert.equal(page.stats.insertions,1,'paragraph formatting must not cause repeated insertion');
  assert.equal(page.stats.typed,prompt,'comparison must not rewrite the submitted prompt');
  assert.equal(result.stage,'timeout-partial','the test stops observing after the verified send');
  console.log(`PASS multiline rich-text prompt sends once from ${draft?'restored draft':'empty editor'}`);
}
