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
  private head = 0;
  private headOffset = 0;
  private size = 0;
  /** Live bytes already inspected and known not to contain LF. */
  private scanned = 0;
  /** Part index / offset of the first uninspected live byte. */
  private scanPart = 0;
  private scanOffset = 0;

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
    this.parts.push(Buffer.from(chunk));
    this.size += chunk.byteLength;
    return this.drainFrames();
  }

  private drainFrames(): { frames: Buffer[]; overflow: boolean } {
    const frames: Buffer[] = [];
    while (this.size > 0) {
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
      const frame = this.finishFrame(newlineAt);
      if (frame.length > 0) frames.push(frame);
    }
    this.reset();
    return { frames, overflow: false };
  }

  private reset(): void {
    this.parts = [];
    this.head = 0;
    this.headOffset = 0;
    this.size = 0;
    this.scanned = 0;
    this.scanPart = 0;
    this.scanOffset = 0;
  }

  /**
   * Index of the next LF in the live buffer, or -1.
   * The cursor only moves forward, so a frame split into 8192-byte
   * socket chunks is scanned once. Rescanning the cached prefix is
   * quadratic and blows the 5s IPC timeout near the 32MB cap.
   */
  private findNewline(): number {
    let partIndex = this.scanPart;
    let offsetInPart = this.scanOffset;
    let local = 0;
    while (partIndex < this.parts.length) {
      const part = this.parts[partIndex];
      if (offsetInPart >= part.length) {
        partIndex += 1;
        offsetInPart = 0;
        continue;
      }
      const found = part.indexOf(0x0a, offsetInPart);
      if (found !== -1) {
        return this.scanned + local + (found - offsetInPart);
      }
      local += part.length - offsetInPart;
      partIndex += 1;
      offsetInPart = 0;
    }
    this.scanned += local;
    this.scanPart = partIndex;
    this.scanOffset = 0;
    return -1;
  }

  private finishFrame(newlineAt: number): Buffer {
    const frame = newlineAt === 0 ? Buffer.alloc(0) : this.take(newlineAt);
    this.discard(1);
    if (this.head > 0) {
      this.parts.splice(0, this.head);
      this.head = 0;
    }
    this.scanned = 0;
    this.scanPart = 0;
    this.scanOffset = this.headOffset;
    return frame;
  }

  private take(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const part = this.parts[this.head];
      const available = part.length - this.headOffset;
      const need = n - filled;
      const ncopy = available < need ? available : need;
      part.copy(out, filled, this.headOffset, this.headOffset + ncopy);
      filled += ncopy;
      this.headOffset += ncopy;
      this.size -= ncopy;
      if (this.headOffset === part.length) {
        this.head += 1;
        this.headOffset = 0;
      }
    }
    return out;
  }

  private discard(n: number): void {
    let left = n;
    while (left > 0) {
      const part = this.parts[this.head];
      const available = part.length - this.headOffset;
      if (available <= left) {
        left -= available;
        this.size -= available;
        this.head += 1;
        this.headOffset = 0;
      } else {
        this.headOffset += left;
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
