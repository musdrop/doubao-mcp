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
    /**
     * How long a worker keeps OBSERVING one turn. 0 means no limit: as long as
     * the page shows the turn still generating, the worker keeps waiting, because
     * there is no way to terminate the child and it must run to completion.
     * A non-zero value is only a safety ceiling for a wedged page.
     */
    turnTimeoutMs: 0,
    /**
     * How long a synchronous spawn/send_message waits before returning
     * `status:"working"` and leaving the turn to its detached worker. The turn is
     * NOT cancelled; callers continue with wait_for_agent / agent_status.
     *
     * Kept SHORT on purpose: MCP clients impose their own request timeout (often
     * 30–60s). A 180s sync wait in production made the client raise `Request timed
     * out` even though the detached worker was running fine, so the caller could
     * not see the `working` receipt and assumed the spawn failed. 30s hands off
     * safely inside common budgets; the worker keeps observing the turn.
     */
    syncWaitMs: 30000,
    /**
     * Hard ceiling on any synchronous wait. Even if a user configures a larger
     * syncWaitMs, a sync tool call never blocks longer than this, so the MCP client
     * always gets a `working` response instead of its own timeout error.
     */
    syncWaitMaxMs: 55000,
    /**
     * Hard ceiling for a wait_for_agent block, in milliseconds. MCP clients impose
     * their own request timeout; a longer wait made the client raise "Request timed
     * out" and return NOTHING, even though the child was fine. Capping here makes
     * the tool return a proper `working`/`timedOut` response the caller can act on.
     */
    waitMaxMs: 55000,
    /**
     * No-activity watchdog for a sent turn: if the client shows neither active
     * generation nor a new reply for this long, stop observing and report an
     * unknown result. A visibly running turn resets it, so this is not a task
     * time limit. 0 is treated as the built-in 120s.
     */
    stallMs: 120000,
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
  if(!Number.isFinite(doubao.turnTimeoutMs)||doubao.turnTimeoutMs<0)throw new Error('turnTimeoutMs must be >= 0 (0 means no limit)');
  if(!Number.isFinite(doubao.syncWaitMs)||doubao.syncWaitMs<1000)throw new Error('syncWaitMs must be >= 1000');
  if(!Number.isFinite(doubao.syncWaitMaxMs)||doubao.syncWaitMaxMs<1000)throw new Error('syncWaitMaxMs must be >= 1000');
  if(!Number.isFinite(doubao.waitMaxMs)||doubao.waitMaxMs<1000)throw new Error('waitMaxMs must be >= 1000');
  if(!Number.isFinite(doubao.stallMs)||doubao.stallMs<0)throw new Error('stallMs must be >= 0');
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
