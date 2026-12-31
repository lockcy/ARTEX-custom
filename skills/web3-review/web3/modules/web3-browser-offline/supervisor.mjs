// Keep the lease through child close, even when cleanup cannot be confirmed promptly.
let occupied = false;
export function acquire() {
  if (occupied) throw Error('browser busy');
  occupied = true;
  let held = true;
  return () => { if (held) { held = false; occupied = false; } };
}
// Shutdown is complete only when every tracked child has emitted close. A cleanup
// reporting timeout never removes a child from this set.
export function createShutdownController() {
  let stopping = false;
  const children = new Set();
  let resolveStopped;
  const stopped = new Promise(resolve => { resolveStopped = resolve; });
  return {
    get stopping() { return stopping; },
    track(terminate) {
      const entry = { terminate };
      children.add(entry);
      if (stopping) terminate();
      let tracked = true;
      return () => {
        if (!tracked) return;
        tracked = false;
        children.delete(entry);
        if (stopping && children.size === 0) resolveStopped();
      };
    },
    shutdown() {
      if (!stopping) {
        stopping = true;
        for (const entry of children) entry.terminate();
        if (children.size === 0) resolveStopped();
      }
      return stopped;
    }
  };
}
export function supervise(child, release, {timeLimit=15000, outputLimit=50000, cleanupLimit=5000, kill, shutdown} = {}) {
  return new Promise((resolve, reject) => {
    let settled=false, closed=false, failure=null, cleanupTimer, total=0;
    const chunks=[];
    const rejectOnce = message => { if (!settled) { settled=true; reject(Error(message)); } };
    const terminate = message => {
      if (failure || closed) return;
      failure=message;
      clearTimeout(timer);
      try { kill(); } catch {}
      cleanupTimer=setTimeout(()=>rejectOnce(message + '; cleanup not confirmed'),cleanupLimit);
    };
    const timer=setTimeout(()=>terminate('browser timed out'),timeLimit);
    const untrack = shutdown?.track(() => terminate('server shutting down'));
    child.stdout.on('data', chunk => {
      if (failure) return;
      total+=chunk.length;
      if (total>outputLimit) terminate('browser output limit exceeded');
      else chunks.push(chunk);
    });
    child.on('error',()=>terminate('browser could not start'));
    child.on('close', (code,signal) => {
      if (closed) return;
      closed=true; clearTimeout(timer); clearTimeout(cleanupTimer); release(); untrack?.();
      if (failure) return rejectOnce(failure);
      if (!settled) { settled=true; resolve({code,signal,stdout:Buffer.concat(chunks).toString('utf8')}); }
    });
  });
}
