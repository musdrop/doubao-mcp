import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from './files.mjs';
export function writeResult(dir,agentId,payload) {
  const resultId=randomUUID();
  const file=path.join(dir,'results',`${resultId}.json`);
  atomicWriteJson(file,{resultId,agentId,payload});
  return {file,resultId};
}
export function pendingResults(dir) {
  const folder=path.join(dir,'results');
  let files;try{files=fs.readdirSync(folder);}catch(err){if(err.code==='ENOENT')return [];throw err;}
  const receipts=[];
  for(const name of files.filter(n=>n.endsWith('.json'))) {
    const file=path.join(folder,name);
    try {
      const value=JSON.parse(fs.readFileSync(file,'utf8'));
      if(value.agentId && value.resultId && value.payload)receipts.push({...value,file});
    }catch{ /* interrupted or concurrently consumed receipt; keep corrupt data */ }
  }
  return receipts;
}
export function removeResult(file) {try{fs.unlinkSync(file);}catch(err){if(err.code!=='ENOENT')throw err;}}
