import { TextDecoder } from 'node:util';

export const MAX_FRAME_BYTES = 1024 * 1024;
const READ_BYTES = 64 * 1024;
const MAX_QUEUED_WRITES = 16;
const MAX_QUEUED_WRITE_BYTES = 2 * MAX_FRAME_BYTES;
const decoder = new TextDecoder('utf-8', { fatal: true });

export class GatewayError extends Error {
  constructor(code, message) { super(message); this.name = 'GatewayError'; this.code = code; }
}
export function safeError(error) {
  return error instanceof GatewayError ? error : new GatewayError('INTERNAL_ERROR', 'Gateway operation failed.');
}

// Read raw bytes in paused mode, at most 64 KiB at a time. The consumer pulls
// one frame at a time: no unbounded data-event queue or promise backlog.
export async function* readFrames(input, signal) {
  const frame = Buffer.allocUnsafe(MAX_FRAME_BYTES);
  let length = 0;
  let ended = input.readableEnded;
  let failure;
  let wake;
  const notify = () => { const next = wake; wake = undefined; next?.(); };
  const onEnd = () => { ended = true; notify(); };
  const onError = () => { failure = new GatewayError('IO_ERROR', 'Input stream failed.'); notify(); };
  input.on('readable', notify);
  input.on('end', onEnd);
  input.on('error', onError);
  signal?.addEventListener('abort', notify);
  try {
    while (!signal?.aborted) {
      if (failure) throw failure;
      const chunk = input.read(Math.min(input.readableLength || READ_BYTES, READ_BYTES));
      if (chunk === null) {
        if (ended) break;
        await new Promise(resolve => { wake = resolve; });
        continue;
      }
      if (!Buffer.isBuffer(chunk)) throw new GatewayError('FRAME_ERROR', 'A byte stream is required.');
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const end = newline < 0 ? chunk.length : newline;
        const count = end - offset;
        if (length + count > MAX_FRAME_BYTES) throw new GatewayError('FRAME_TOO_LARGE', 'Frame exceeds 1 MiB.');
        chunk.copy(frame, length, offset, end);
        length += count;
        offset = end + (newline < 0 ? 0 : 1);
        if (newline >= 0) {
          if (length) yield frame.subarray(0, length);
          length = 0;
        }
      }
    }
    if (!signal?.aborted && length) throw new GatewayError('INCOMPLETE_FRAME', 'EOF inside a frame.');
  } finally {
    input.removeListener('readable', notify);
    input.removeListener('end', onEnd);
    input.removeListener('error', onError);
    signal?.removeEventListener('abort', notify);
  }
}

export function parseFrame(frame) {
  try { return JSON.parse(decoder.decode(frame)); }
  catch { throw new GatewayError('PARSE_ERROR', 'Invalid UTF-8 JSON frame.'); }
}

export class JsonLineWriter {
  constructor(output) {
    this.output = output;
    this.tail = Promise.resolve();
    this.queuedBytes = 0;
    this.queuedCount = 0;
    this.abort = new AbortController();
    this.onError = () => this.close();
    output.on('error', this.onError);
  }
  send(message) {
    if (this.abort.signal.aborted) return Promise.reject(new GatewayError('IO_ERROR', 'Output stream is closed.'));
    let frame;
    try { frame = Buffer.from(JSON.stringify(message) + '\n', 'utf8'); }
    catch { return Promise.reject(new GatewayError('FRAME_ERROR', 'Response cannot be serialized.')); }
    if (frame.length - 1 > MAX_FRAME_BYTES) return Promise.reject(new GatewayError('FRAME_TOO_LARGE', 'Response exceeds 1 MiB.'));
    if (this.queuedCount >= MAX_QUEUED_WRITES || this.queuedBytes + frame.length > MAX_QUEUED_WRITE_BYTES) {
      return Promise.reject(new GatewayError('OUTPUT_OVERFLOW', 'Output queue is full.'));
    }
    this.queuedCount++;
    this.queuedBytes += frame.length;
    const operation = this.tail.then(() => new Promise((resolve, reject) => {
      const signal = this.abort.signal;
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (error) reject(new GatewayError('IO_ERROR', 'Output stream failed.'));
        else resolve();
      };
      const onAbort = () => finish(true);
      if (signal.aborted) return finish(true);
      signal.addEventListener('abort', onAbort, { once: true });
      // Await the write callback, including writes returning false. The next
      // frame cannot overtake a blocked write or fill an unbounded queue.
      try { this.output.write(frame, finish); } catch { finish(true); }
    }));
    const tracked = operation.finally(() => { this.queuedCount--; this.queuedBytes -= frame.length; });
    this.tail = tracked.catch(() => {});
    return tracked;
  }
  close() { this.abort.abort(); }
}
