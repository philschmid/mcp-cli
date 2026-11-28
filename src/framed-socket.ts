/**
 * Newline-delimited JSON framing for daemon Unix sockets.
 *
 * macOS AF_UNIX sockets accept and deliver at most the stream buffer
 * (net.local.stream.sendspace / recvspace, 8192 bytes here). A single
 * socket.write of a larger payload is a partial write, and each data
 * callback is only one segment. Frames are one JSON value plus '\n'.
 */

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export interface WriteQueue {
  chunks: Buffer[];
  offset: number;
  flushing: boolean;
}

type FrameWriter = {
  write(data: Buffer): number | Promise<number>;
};

export class FrameDecoder {
  private parts: Buffer[] = [];
  private size = 0;

  constructor(private readonly maxBytes: number = MAX_FRAME_BYTES) {}

  get bufferedBytes(): number {
    return this.size;
  }

  /**
   * Copy and append one socket chunk. Complete frames are returned without
   * the trailing newline. Overflow drops the buffer so a hostile peer cannot
   * grow it without bound.
   */
  push(chunk: Uint8Array): { frames: Buffer[]; overflow: boolean } {
    if (chunk.byteLength === 0) return { frames: [], overflow: false };
    const copy = Buffer.from(chunk);
    this.parts.push(copy);
    this.size += copy.length;
    return this.drainFrames();
  }

  private drainFrames(): { frames: Buffer[]; overflow: boolean } {
    const frames: Buffer[] = [];
    while (this.parts.length > 0) {
      const newlineAt = this.findNewline();
      if (newlineAt < 0) {
        if (this.size > this.maxBytes) {
          this.reset();
          return { frames, overflow: true };
        }
        return { frames, overflow: false };
      }
      if (newlineAt > this.maxBytes) {
        this.reset();
        return { frames, overflow: true };
      }
      const frame = this.take(newlineAt);
      this.discard(1);
      if (frame.length > 0) frames.push(frame);
    }
    return { frames, overflow: false };
  }

  private reset(): void {
    this.parts = [];
    this.size = 0;
  }

  private findNewline(): number {
    let offset = 0;
    for (const part of this.parts) {
      const index = part.indexOf(0x0a);
      if (index !== -1) return offset + index;
      offset += part.length;
    }
    return -1;
  }

  private take(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const part = this.parts[0];
      if (!part) break;
      const need = n - filled;
      if (part.length <= need) {
        part.copy(out, filled);
        filled += part.length;
        this.size -= part.length;
        this.parts.shift();
      } else {
        part.copy(out, filled, 0, need);
        this.parts[0] = part.subarray(need);
        this.size -= need;
        filled += need;
      }
    }
    return out;
  }

  private discard(n: number): void {
    let left = n;
    while (left > 0 && this.parts.length > 0) {
      const part = this.parts[0];
      if (part.length <= left) {
        left -= part.length;
        this.size -= part.length;
        this.parts.shift();
      } else {
        this.parts[0] = part.subarray(left);
        this.size -= left;
        left = 0;
      }
    }
  }
}

export function encodeMessage(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`);
}

/**
 * Queue a frame behind any bytes already waiting on this socket.
 * A second writeFrame must not interleave with a partial write still in flight.
 */
export function enqueueFrame(
  socket: FrameWriter,
  payload: Buffer,
  pending: Map<unknown, WriteQueue>,
): void {
  let queue = pending.get(socket);
  if (!queue) {
    queue = { chunks: [], offset: 0, flushing: false };
    pending.set(socket, queue);
  }
  queue.chunks.push(payload);
  flushFrames(socket, pending);
}

/**
 * Continue a partial write. write() returns the bytes accepted, 0 when the
 * socket buffer is full, and -1 when the socket is already closed.
 */
export function flushFrames(
  socket: FrameWriter,
  pending: Map<unknown, WriteQueue>,
): void {
  const queue = pending.get(socket);
  if (!queue || queue.flushing) return;
  queue.flushing = true;
  try {
    while (queue.chunks.length > 0) {
      const payload = queue.chunks[0];
      while (queue.offset < payload.length) {
        let wrote: number | Promise<number>;
        try {
          wrote = socket.write(payload.subarray(queue.offset));
        } catch {
          pending.delete(socket);
          return;
        }
        if (typeof wrote !== 'number' || wrote === 0) return;
        if (wrote < 0) {
          pending.delete(socket);
          return;
        }
        const remaining = payload.length - queue.offset;
        queue.offset += wrote > remaining ? remaining : wrote;
      }
      queue.chunks.shift();
      queue.offset = 0;
    }
    pending.delete(socket);
  } finally {
    if (pending.get(socket) === queue) queue.flushing = false;
  }
}
