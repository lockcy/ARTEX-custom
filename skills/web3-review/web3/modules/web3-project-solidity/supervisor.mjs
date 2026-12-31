// One lease covers preflight and child lifetime, including unconfirmed cleanup.
let occupied = false;
export function acquire() {
  if (occupied) throw Error('analysis unavailable: previous analysis or cleanup still running');
  occupied = true;
  let held = true;
  return () => { if (held) { held = false; occupied = false; } };
}
export function supervise(child, entries, release, {timeLimit=30000, outputLimit=1048576, cleanupLimit=5000, kill} = {}) {
  return new Promise((resolve, reject) => {
    let completed=false, closed=false, failure=null, cleanupTimer, total=0;
    const stdout=[], stderr=[];
    const settleError = message => { if (!completed) { completed=true; reject(Error(message)); } };
    const terminate = message => {
      if (failure || closed) return;
      failure=message;
      clearTimeout(timer);
      try { kill(); } catch {}
      // Timeout reports failure but deliberately retains the lease until close.
      cleanupTimer=setTimeout(()=>settleError(message + '; cleanup not confirmed'),cleanupLimit);
    };
    const timer=setTimeout(()=>terminate('analysis timed out'),timeLimit);
    for (const [stream,chunks] of [[child.stdout,stdout],[child.stderr,stderr]]) stream.on('data', chunk=>{
      if (failure) return;
      total+=chunk.length;
      if (total>outputLimit) terminate('analysis output limit exceeded');
      else chunks.push(chunk);
    });
    child.on('error',()=>terminate('sandbox could not start'));
    child.on('close',(code,signal)=>{
      if (closed) return;
      closed=true; clearTimeout(timer); clearTimeout(cleanupTimer); release();
      if (failure) { settleError(failure); return; }
      if (!completed) { completed=true; resolve({exitCode:code,signal,stdout:Buffer.concat(stdout).toString('utf8'),stderr:Buffer.concat(stderr).toString('utf8')}); }
    });
    entries.forEach(([,value],i)=>{ const fd=child.stdio[i+3]; fd.on('error',()=>{}); fd.end(value,'utf8'); });
  });
}
