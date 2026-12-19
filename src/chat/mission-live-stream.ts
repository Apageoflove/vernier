/** Isolate local live mission backpressure from the normal chat and legacy IM streams. */
import type { ServerResponse } from 'node:http';
import type { LiveFrame } from './mission-live.ts';

const maxBytes = 256 * 1024;
const maxItems = 256;

/** A false write already consumed that frame. Resume at the next one, never resend it on drain. */
export function missionWriter(response: ServerResponse) {
  const queue: string[] = [];
  let queuedBytes = 0;
  let timeout: NodeJS.Timeout | undefined;
  let nextPage: (() => void) | undefined;
  let closed = false;

  /** No pending content may survive a scope reset or a disconnected reader. */
  function clear() {
    queue.length = 0;
    queuedBytes = 0;
    nextPage = undefined;
  }

  /** Remove listeners even when the socket is destroyed before the drain callback. */
  function close() {
    closed = true;
    if (timeout) clearTimeout(timeout);
    response.off('drain', drain);
    clear();
  }

  /** A truncated stream forces the client to reconnect with its last fully applied cursor. */
  function disconnect() {
    close();
    response.destroy();
  }

  /** Never allow pings, deltas or subsequent pages to bypass a paused socket. */
  function send(text: string) {
    if (closed || response.destroyed || response.writableEnded) return;
    const size = Buffer.byteLength(text);
    if (size + queuedBytes > maxBytes || queue.length >= maxItems) return disconnect();
    if (timeout) {
      queue.push(text);
      queuedBytes += size;
    } else if (!response.write(text)) {
      timeout = setTimeout(disconnect, 5000);
      response.once('drain', drain);
    }
  }

  /** Stop immediately on a second false write, leaving FIFO order intact. */
  function drain() {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    try {
      const resume = nextPage;
      nextPage = undefined;
      resume?.();
      while (queue.length && !timeout && !closed) {
        const text = queue.shift()!;
        queuedBytes -= Buffer.byteLength(text);
        send(text);
      }
    } catch { disconnect(); }
  }

  return {
    close,
    ping() { if (!timeout) send(': ping\n\n'); },
    write(frame: LiveFrame, retryPage?: () => void) {
      if (frame.kind === 'snapshot' && !frame.chunk?.index) clear();
      if (timeout && retryPage) {
        // Retain the page position only. The host rechecks its waterline and ACL before reading the page.
        nextPage = retryPage;
        return false;
      }
      send(`data: ${JSON.stringify(frame)}\n\n`);
      return true;
    },
  };
}
