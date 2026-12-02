/**
 * Config persistence for doubao-mcp.
 *
 * Neutral location and neutral names: this server is shared by any MCP client,
 * so nothing here may assume DSH exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {atomicWriteJson,withFileLock} from './files.mjs';

const DEFAULTS = {
  doubao: {
    /** Explicit path to Doubao.exe; empty means auto-detect. */
    executablePath: '',
    /** CDP port the client is driven on. */
    cdpPort: 9223,
    /** How long one turn may wait for the reply to settle. */
    turnTimeoutMs: 900000,
  },
  reporting: {
    askParentTag: 'ASK_PARENT',
  },
};

export function configDir() {
  return process.env.DOUBAO_MCP_HOME || path.join(os.homedir(), '.doubao-mcp');
}

function configPath() {
  return path.join(configDir(), 'config.json');
}

function normalize(raw) {
  const doubao={...DEFAULTS.doubao,...raw.doubao};
  const reporting={...DEFAULTS.reporting,...raw.reporting};
  delete doubao.newConversationPerTask;
  delete reporting.requireFinalSummary;
  if(!Number.isInteger(doubao.cdpPort)||doubao.cdpPort<1||doubao.cdpPort>65535)throw new Error('cdpPort must be an integer between 1 and 65535');
  if(!Number.isFinite(doubao.turnTimeoutMs)||doubao.turnTimeoutMs<1000)throw new Error('turnTimeoutMs must be >= 1000');
  if(typeof doubao.executablePath!=='string')throw new Error('executablePath must be a string');
  if(typeof reporting.askParentTag!=='string'||!reporting.askParentTag.trim())throw new Error('askParentTag must be nonempty');
  return {doubao,reporting};
}
export function loadConfig() {
  let raw;
  try{raw=JSON.parse(fs.readFileSync(configPath(),'utf8'));}
  catch(err){if(err.code==='ENOENT')return structuredClone(DEFAULTS);throw new Error(`cannot load config: ${err.message}`);}
  return normalize(raw);
}
export function saveConfig(patch) {
  return withFileLock(path.join(configDir(),'agents.lock'),()=>{
    const old=loadConfig();
    const merged=normalize({doubao:{...old.doubao,...patch.doubao},reporting:{...old.reporting,...patch.reporting}});
    atomicWriteJson(configPath(),merged);
    return merged;
  });
}

export function configFilePath() {
  return configPath();
}
