/**
 * Minimal CDP client for driving the Doubao desktop app (Node 24 built-in WebSocket).
 *
 * Two robustness rules that the original version lacked, both of which used to
 * turn a single stuck call into a permanently `working` task:
 *   1. EVERY request carries its own timeout, so a lost reply rejects instead of
 *      waiting forever and starving the caller's deadline loop.
 *   2. When the socket closes or errors, every pending request is rejected in one
 *      place. A closed connection must never leave a promise dangling.
 */
import http from 'node:http';

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

export async function getTargets(port = 9223) {
  const text = await new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => resolve(b));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error(`CDP target list timed out on port ${port}`)));
  });
  return JSON.parse(text);
}

export class CdpSession {
  constructor(wsUrl, { requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.closeReason = null;
    this.requestTimeoutMs = requestTimeoutMs;
    // The socket may report an error before any listener is attached; remember it
    // so a later send() fails fast instead of waiting for its own timeout.

    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });

    // One place to fail everything: 'close' covers a user closing the window or
    // the app exiting, 'error' covers transport failures.
    this.ws.addEventListener('close', () => {
      this.failAll(new Error('CDP connection closed (the Doubao window or page target went away)'));
    });
    this.ws.addEventListener('error', () => {
      this.failAll(new Error('CDP connection error'));
    });
  }

  failAll(err) {
    this.closed = true;
    this.closeReason = err.message;
    for (const [, { reject, timer }] of this.pending) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  ready(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      if (this.ws.readyState === 3) return reject(new Error('CDP socket already closed before ready'));
      const timer = setTimeout(() => reject(new Error(`CDP connection not ready after ${timeoutMs}ms`)), timeoutMs);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connection error')); }, { once: true });
      this.ws.addEventListener('close', () => { clearTimeout(timer); reject(new Error('CDP socket closed before ready')); }, { once: true });
    });
  }

  send(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.closed) {
        return reject(new Error(`CDP ${method} not sent: ${this.closeReason || 'connection closed'}`));
      }
      if (this.ws.readyState !== 1) {
        // Not open yet or already closing: do not queue a request that can only
        // waste the caller's whole timeout.
        if (this.ws.readyState !== 0) {
          return reject(new Error(`CDP ${method} not sent: socket is not open (readyState ${this.ws.readyState})`));
        }
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(expression, awaitPromise = false, timeoutMs = this.requestTimeoutMs) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise, userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ': ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  }

  close() {
    this.failAll(new Error('CDP session closed by this process'));
    try { this.ws.close(); } catch { /* already gone */ }
  }
}

export async function connectDoubaoChat(port = 9223) {
  const targets = await getTargets(port);
  const target = targets.find(t => t.type === 'page' && t.url.includes('doubao-chat/chat')) ||
                 targets.find(t => t.type === 'page' && t.title === '豆包');
  if (!target) throw new Error('Doubao chat page not found');
  const s = new CdpSession(target.webSocketDebuggerUrl);
  await s.ready();
  return s;
}

export function closePageTarget(port, targetId) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok, detail) => {
      if (settled) return;
      settled = true;
      resolve({ ok, detail });
    };
    const req = http.get({
      host: '127.0.0.1',
      port,
      // The id comes from the CDP target list and is hex, but encode anyway so a
      // stray character cannot turn into a different path.
      path: `/json/close/${encodeURIComponent(targetId)}`,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => done(res.statusCode === 200 || res.statusCode === 404, `HTTP ${res.statusCode}${body ? `: ${body.trim().slice(0, 80)}` : ''}`));
    });
    req.on('error', (err) => done(false, String(err?.message || err)));
    // A client that accepts the connection but never answers must not hold the
    // tool call open; 5s is well past any local round trip.
    req.setTimeout(5000, () => { req.destroy(); done(false, 'no answer within 5000ms'); });
  });
}

