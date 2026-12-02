import fs from 'node:fs';
import path from 'node:path';
const LOCK_TIMEOUT_MS=10000;
function sleepSync(ms) {
  // A synchronous sleep that does not spin the CPU. Safe: the lock is held only
  // for the few milliseconds of a JSON read-modify-write.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return err?.code === 'EPERM';
  }
}

export function withFileLock(file, fn) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const candidate = `${file}.${token}`;
  fs.writeFileSync(candidate, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: 'wx' });
  try {
    for (;;) {
      try {
        // link is an atomic publish of an already complete owner record.
        fs.linkSync(candidate, file);
        break;
      } catch (err) {
        if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
        // Never delete an unreadable or live owner's lock. An older unreadable
        // lock needs explicit recovery; risking overlapping writers loses data.
        let held;
        try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
        if (held?.pid && !pidAlive(held.pid)) {
          // Serialize recovery with a hard link to the dead owner's inode.
          // Other contenders must wait while this recovery claim exists.
          const recovery = `${file}.recovery`;
          let claimed = false;
          try {
            fs.linkSync(file, recovery);
            claimed = true;
            const current = JSON.parse(fs.readFileSync(file, 'utf8'));
            const claim = JSON.parse(fs.readFileSync(recovery, 'utf8'));
            if (current.token === held.token && claim.token === held.token && !pidAlive(current.pid)) fs.unlinkSync(file);
          } catch {} finally {
            if (claimed) { try { fs.unlinkSync(recovery); } catch {} }
          }
        }
        if (Date.now() - started >= LOCK_TIMEOUT_MS) throw new Error(`agent store lock unavailable (owner ${held?.pid ?? 'unreadable'}); inspect agents.lock before recovery`);
        sleepSync(5 + Math.floor(Math.random() * 15));
      }
    }
    try { return fn(); }
    finally {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cur.token === token) fs.unlinkSync(file);
    }
  } finally {
    try { fs.unlinkSync(candidate); } catch {}
  }
}


export function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  let fd;
  try {
    fd=fs.openSync(tmp,'wx');
    fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');
    fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
    for(let n=0;;n++) {
      try {fs.renameSync(tmp,file); break;}
      catch(err) { if(n>=29 || !['EPERM','EBUSY','EACCES','EEXIST'].includes(err.code)) throw err; sleepSync(20+n*10); }
    }
  } finally { if(fd!==undefined) fs.closeSync(fd); try{fs.unlinkSync(tmp);}catch{} }
}
