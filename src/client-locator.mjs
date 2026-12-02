/**
 * Locate and (when needed) start the Doubao desktop client with a CDP port.
 *
 * The MCP server never hardcodes an install path. Discovery order:
 *   1. an explicit path from configuration
 *   2. the running process image
 *   3. the Windows uninstall registry (豆包 / Doubao) -> uninstall dir -> app\Doubao.exe
 *   4. common install locations
 *   5. Start Menu shortcut target
 *
 * If the client runs without a debugging port, the CDP endpoint does not exist.
 * Starting a SECOND instance with the flag would just focus the existing one,
 * so we must relaunch: close it, then start the exe with the flags.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

/** Flags that keep the renderer painting while the window is occluded. */
const RELAUNCH_FLAGS = [
  '--remote-debugging-port=',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-features=CalculateNativeWinOcclusion',
];

function exists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * The image path of a running Doubao process, if any.
 *
 * Uses `wmic`-style CIM query through a short PowerShell call only when needed;
 * a plain `tasklist` cannot show the image path, so PowerShell is required here.
 * Kept as a single call so callers do not nest several of them.
 */
export function runningClientPath() {
  if (process.platform !== 'win32') return null;
  try {
    const out = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-Process -Name Doubao -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1).Path",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 8000, killSignal: 'SIGKILL' },
    );
    const p = String(out.stdout || '').trim();
    return p && exists(p) ? p : null;
  } catch {
    return null;
  }
}

/** Registry-declared install directory, derived from the uninstaller path. */
function registryInstallPath() {
  if (process.platform !== 'win32') return null;
  const roots = [
    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  ];
  for (const root of roots) {
    try {
      const out = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Get-ItemProperty '${root}' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '豆包|Doubao' } | Select-Object -First 1 -ExpandProperty UninstallString`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      const uninstaller = String(out.stdout || '').trim().replace(/^"|"$/g, '');
      if (!uninstaller) continue;
      const dir = path.dirname(uninstaller);
      for (const rel of [path.join('app', 'Doubao.exe'), 'Doubao.exe']) {
        const candidate = path.join(dir, rel);
        if (exists(candidate)) return candidate;
      }
    } catch { /* try the next root */ }
  }
  return null;
}

/** Target of the Start Menu shortcut, when present. */
function startMenuPath() {
  if (process.platform !== 'win32') return null;
  const dirs = [
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.ProgramData || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const found = [];
    const walk = (d, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (/豆包|doubao/i.test(e.name) && e.name.endsWith('.lnk')) found.push(full);
      }
    };
    walk(dir, 0);
    for (const lnk of found) {
      try {
        const out = spawnSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}').TargetPath`,
        ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
        const target = String(out.stdout || '').trim();
        if (target && exists(target)) return target;
      } catch { /* next shortcut */ }
    }
  }
  return null;
}

/**
 * Resolve the client executable. Returns { path, source } or { path: null }.
 *
 * @param {string} [configured] an explicit path from plugin configuration
 * @param {{skipRunning?: boolean}} [opts] skip the PowerShell process probe when
 *        the caller already knows the client is not running
 */
export function findClient(configured, opts = {}) {
  if (configured && exists(configured)) return { path: configured, source: 'config' };
  if (!opts.skipRunning) {
    const running = runningClientPath();
    if (running) return { path: running, source: 'running-process' };
  }
  const reg = registryInstallPath();
  if (reg) return { path: reg, source: 'registry' };
  const candidates = [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Doubao', 'Doubao.exe'),
    path.join(process.env.ProgramFiles || '', 'Doubao', 'Doubao.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Doubao', 'Doubao.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Doubao', 'Doubao.exe'),
    'D:\\Doubao\\app\\Doubao.exe',
    'C:\\Doubao\\app\\Doubao.exe',
  ].filter(Boolean);
  for (const c of candidates) if (exists(c)) return { path: c, source: 'common-path' };
  const menu = startMenuPath();
  if (menu) return { path: menu, source: 'start-menu' };
  return { path: null, source: 'not-found' };
}

/** Whether a CDP endpoint answers on this port. */
export async function cdpAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

function killClient() {
  try {
    spawnSync('taskkill.exe', ['/IM', 'Doubao.exe', '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
  } catch { /* already gone */ }
}

/** Cheap liveness probe that does not spawn PowerShell. */
function clientRunning() {
  try {
    const out = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Doubao.exe', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    });
    return /Doubao\.exe/i.test(String(out.stdout || ''));
  } catch {
    return false;
  }
}

/**
 * Ensure the client is running WITH a debugging port, starting or relaunching
 * it when necessary.
 *
 * Probing the process tree is expensive (each probe is a PowerShell round trip),
 * so this function resolves the running state exactly once and reuses it.
 *
 * @returns {Promise<{ok:boolean, action:string, exe?:string, source?:string, port:number, reason?:string}>}
 */
export async function ensureClient({ exe, port = 9223, settleMs = 15000 } = {}) {
  if (await cdpAlive(port)) return { ok: true, action: 'already-listening', port };

  const wasRunning = clientRunning();
  const found = findClient(exe, { skipRunning: !wasRunning });
  if (!found.path) {
    return {
      ok: false,
      action: 'not-found',
      port,
      reason: 'Doubao.exe was not found; ask the user for its absolute path and save it with configure { executablePath }',
    };
  }

  // The client is single-instance: starting it again with new flags only focuses
  // the existing window, so a running client without the port must be closed first.
  const action = wasRunning ? 'relaunch' : 'launch';
  if (wasRunning) {
    killClient();
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline && clientRunning()) {
      await new Promise(r => setTimeout(r, 400));
    }
  }

  const args = RELAUNCH_FLAGS.map(f => (f === '--remote-debugging-port=' ? `${f}${port}` : f));
  try {
    // Fully detach: the child must not inherit this process's stdio, or the
    // caller's pipe stays open as long as the client runs and the request hangs.
    const child = spawn(found.path, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (err) {
    return { ok: false, action, exe: found.path, source: found.source, port, reason: `failed to start the client: ${String(err?.message || err)}` };
  }

  const deadline = Date.now() + settleMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 700));
    if (await cdpAlive(port)) return { ok: true, action, exe: found.path, source: found.source, port };
  }
  return { ok: false, action, exe: found.path, source: found.source, port, reason: `client started but the CDP port ${port} did not open within ${settleMs}ms` };
}
