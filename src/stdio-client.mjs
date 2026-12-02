import { spawn } from 'node:child_process';

/** Small stdio request client shared by the CLI and integration tests. */
export function createStdioClient(entry, { env = process.env, timeoutMs = 960000 } = {}) {
  const child = spawn(process.execPath, [entry], {
    env: { ...env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const pending = new Map();
  let sequence = 0, buffer = '', failure = null;
  const fail = error => {
    failure = error;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  };
  child.on('error', fail);
  child.on('exit', (code, signal) => fail(new Error(`MCP process exited (${code ?? signal})`)));
  child.stdin.on('error', fail);
  child.stderr.on('data', chunk => process.stderr.write(chunk));
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let response;
      try { response = JSON.parse(line); } catch { continue; }
      const request = pending.get(response.id);
      if (request) { pending.delete(response.id); clearTimeout(request.timer); request.resolve(response); }
    }
  });
  return {
    child,
    send(method, params, budget = timeoutMs) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timed out after ${budget}ms`)); }, budget);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    close() { fail(new Error('MCP client closed')); child.stdin.end(); child.kill(); },
  };
}
