/**
 * Unit tests for newline-delimited daemon socket frames.
 *
 * These do not open a socket. They force the splits a Unix socket buffer
 * produces (including 8192-byte segments) and partial writes.
 */

import { describe, expect, test } from 'bun:test';
import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  type WriteQueue,
  encodeMessage,
  enqueueFrame,
  flushFrames,
} from '../src/framed-socket';

function pushChunks(
  payload: Buffer,
  chunkSize: number,
  maxBytes?: number,
): Buffer[] {
  const decoder = new FrameDecoder(maxBytes);
  const frames: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += chunkSize) {
    const { frames: got, overflow } = decoder.push(
      payload.subarray(offset, offset + chunkSize),
    );
    expect(overflow).toBe(false);
    frames.push(...got);
  }
  expect(decoder.bufferedBytes).toBe(0);
  return frames;
}

function scriptedWriter(maxPerWrite: number) {
  const parts: Buffer[] = [];
  let budget = maxPerWrite;
  const pending = new Map<unknown, WriteQueue>();
  const socket = {
    write(data: Buffer): number {
      if (budget === 0) return 0;
      const n = Math.min(budget, data.length);
      parts.push(Buffer.from(data.subarray(0, n)));
      budget -= n;
      return n;
    },
    drain() {
      budget = maxPerWrite;
      flushFrames(socket, pending);
    },
  };
  return {
    socket,
    pending,
    output: () => Buffer.concat(parts),
  };
}

describe('FrameDecoder', () => {
  test('keeps a partial frame until the newline arrives', () => {
    const decoder = new FrameDecoder();
    const first = decoder.push(Buffer.from('{"a":1}'));
    expect(first.frames).toEqual([]);
    expect(first.overflow).toBe(false);
    expect(decoder.bufferedBytes).toBe(7);

    const second = decoder.push(Buffer.from('\n'));
    expect(second.overflow).toBe(false);
    expect(second.frames.map((frame) => frame.toString('utf8'))).toEqual([
      '{"a":1}',
    ]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  test('splits several frames in one chunk and skips empty lines', () => {
    const { frames, overflow } = new FrameDecoder().push(
      Buffer.from('\n{"a":1}\n\n{"b":2}\n'),
    );
    expect(overflow).toBe(false);
    expect(frames.map((frame) => frame.toString('utf8'))).toEqual([
      '{"a":1}',
      '{"b":2}',
    ]);
  });

  test('reassembles a frame split on every byte, including inside utf-8', () => {
    const text = '你'.repeat(20);
    const payload = encodeMessage({ text });
    const [frame] = pushChunks(payload, 1);
    expect(JSON.parse(frame.toString('utf8'))).toEqual({ text });
  });

  test('reassembles frames split at the unix socket buffer size', () => {
    const blob = 'a'.repeat(100 * 1024);
    const payload = encodeMessage({ blob });
    for (const chunkSize of [8192, 8193, 1000]) {
      const [frame] = pushChunks(payload, chunkSize);
      expect(JSON.parse(frame.toString('utf8')).blob).toBe(blob);
    }
  });

  test('rejects an unfinished frame larger than the cap', () => {
    const decoder = new FrameDecoder(8);
    const { frames, overflow } = decoder.push(Buffer.from('0123456789'));
    expect(overflow).toBe(true);
    expect(frames).toEqual([]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  test('accepts a frame of exactly the cap and rejects one byte more', () => {
    const exact = new FrameDecoder(4);
    const ok = exact.push(Buffer.from('abcd\n'));
    expect(ok.overflow).toBe(false);
    expect(ok.frames[0].toString('utf8')).toBe('abcd');

    const over = new FrameDecoder(4);
    const failed = over.push(Buffer.from('abcde\n'));
    expect(failed.overflow).toBe(true);
    expect(failed.frames).toEqual([]);
    expect(over.bufferedBytes).toBe(0);
  });

  test('ignores an empty chunk', () => {
    expect(new FrameDecoder().push(Buffer.alloc(0))).toEqual({
      frames: [],
      overflow: false,
    });
  });

  test('reassembles a max-sized frame from 8192-byte chunks in one pass', () => {
    const payload = Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61);
    payload[MAX_FRAME_BYTES] = 0x0a;
    const decoder = new FrameDecoder();
    const started = performance.now();
    const frames: Buffer[] = [];
    for (let offset = 0; offset < payload.length; offset += 8192) {
      const result = decoder.push(payload.subarray(offset, offset + 8192));
      expect(result.overflow).toBe(false);
      frames.push(...result.frames);
    }
    const elapsed = performance.now() - started;
    expect(frames).toHaveLength(1);
    expect(Buffer.compare(frames[0], payload.subarray(0, MAX_FRAME_BYTES))).toBe(
      0,
    );
    expect(decoder.bufferedBytes).toBe(0);
    // Rescanning the cached prefix at this size takes well over a second.
    expect(elapsed).toBeLessThan(750);
  });
});

describe('frame writes', () => {
  test('drains partial writes without interleaving queued frames', () => {
    const writer = scriptedWriter(4);
    enqueueFrame(
      writer.socket,
      Buffer.from('abcdefghijklmnopqrstuvwxyz'),
      writer.pending,
    );
    enqueueFrame(writer.socket, Buffer.from('XYZ'), writer.pending);

    let spins = 0;
    while (writer.pending.has(writer.socket)) {
      writer.socket.drain();
      if (++spins > 40) throw new Error('partial write did not finish');
    }

    expect(writer.output().toString('utf8')).toBe(
      'abcdefghijklmnopqrstuvwxyzXYZ',
    );
  });

  test('drops the queue when the socket is already closed', () => {
    const pending = new Map<unknown, WriteQueue>();
    const socket = { write: () => -1 };
    enqueueFrame(socket, Buffer.from('abc'), pending);
    expect(pending.size).toBe(0);
  });

  test('drops the queue when write throws', () => {
    const pending = new Map<unknown, WriteQueue>();
    const socket = {
      write(): number {
        throw new Error('closed');
      },
    };
    expect(() => enqueueFrame(socket, Buffer.from('abc'), pending)).not.toThrow();
    expect(pending.size).toBe(0);
  });
});
