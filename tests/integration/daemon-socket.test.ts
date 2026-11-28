/**
 * Unix socket integration tests for daemon IPC.
 *
 * On this macOS host, AF_UNIX delivers at most 8192 bytes per read and
 * accepts at most 8192 bytes per write. Payloads over that limit used to
 * fail JSON.parse in the daemon before the MCP server saw them.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { unlinkSync } from 'node:fs';
import {
  type DaemonRequest,
  type DaemonResponse,
  startDaemonIpcServer,
} from '../../src/daemon';
import { sendDaemonRequest } from '../../src/daemon-client';
import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  type WriteQueue,
  encodeMessage,
  enqueueFrame,
  flushFrames,
} from '../../src/framed-socket';

let seq = 0;

function socketPath(name: string): string {
  seq += 1;
  return `/tmp/mcp-cli-${process.pid}-${name}-${seq}.sock`;
}

function unlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function echoServer(path: string, maxFrameBytes?: number) {
  return startDaemonIpcServer(
    path,
    async (data) => {
      let request: DaemonRequest;
      try {
        request = JSON.parse(data.toString('utf8')) as DaemonRequest;
      } catch {
        return {
          id: 'unknown',
          success: false,
          error: { code: 'INVALID_REQUEST', message: 'Invalid JSON' },
        };
      }
      if (request.type === 'ping') {
        return { id: request.id, success: true, data: 'pong' };
      }
      return {
        id: request.id,
        success: true,
        data: request.args?.blob ?? null,
      };
    },
    { maxFrameBytes, label: 'test' },
  );
}

function callRequest(id: string, blob: string): DaemonRequest {
  return {
    id,
    type: 'callTool',
    toolName: 'comment',
    args: { blob },
  };
}

async function roundTrip(path: string, blob: string): Promise<unknown> {
  const response = await sendDaemonRequest(
    path,
    callRequest('req', blob),
    10000,
  );
  expect(response.success).toBe(true);
  return response.data;
}

describe('daemon unix socket', () => {
  const path = socketPath('echo');
  let ipc: { stop: () => void };

  beforeAll(() => {
    unlink(path);
    ipc = echoServer(path);
  });

  afterAll(() => {
    ipc.stop();
    unlink(path);
  });

  test('round-trips a request under 8KB', async () => {
    const blob = 'a'.repeat(100);
    expect(await roundTrip(path, blob)).toBe(blob);
  });

  test('round-trips a request just over the 8KB socket buffer', async () => {
    const blob = 'b'.repeat(9000);
    expect(encodeMessage(callRequest('req', blob)).length).toBeGreaterThan(
      8192,
    );
    expect(await roundTrip(path, blob)).toBe(blob);
  });

  test('round-trips a ~100KB request', async () => {
    const blob = 'c'.repeat(100 * 1024);
    expect(await roundTrip(path, blob)).toBe(blob);
  });

  test(
    'round-trips a request larger than 1MB',
    async () => {
      const blob = 'd'.repeat(1_500_000);
      expect(await roundTrip(path, blob)).toBe(blob);
    },
    20000,
  );

  test('serves sequential requests of mixed sizes on one daemon', async () => {
    const blobs = ['e'.repeat(50), 'f'.repeat(100 * 1024), 'g'.repeat(20_000)];
    for (const blob of blobs) {
      expect(await roundTrip(path, blob)).toBe(blob);
    }
  });

  test('serves concurrent requests larger than the socket buffer', async () => {
    const blobs = ['h', 'i', 'j', 'k', 'l'].map(
      (prefix, index) => prefix.repeat(80 * 1024) + String(index),
    );
    const results = await Promise.all(
      blobs.map((blob, index) =>
        sendDaemonRequest(path, callRequest(`c${index}`, blob), 10000),
      ),
    );
    results.forEach((response, index) => {
      expect(response.success).toBe(true);
      expect(response.data).toBe(blobs[index]);
    });
  });

  test('parses two pipelined frames without mixing them', async () => {
    const first: DaemonRequest = { id: 'pipe-a', type: 'ping' };
    const second = callRequest('pipe-b', 'z'.repeat(20_000));
    const payload = Buffer.concat([
      encodeMessage(first),
      encodeMessage(second),
    ]);
    const frames = await writeAndReadFrames(path, payload, 2);
    const responses = frames.map(
      (frame) => JSON.parse(frame.toString('utf8')) as DaemonResponse,
    );
    expect(responses.map((response) => response.id)).toEqual([
      'pipe-a',
      'pipe-b',
    ]);
    expect(responses[0].data).toBe('pong');
    expect(responses[1].data).toBe(second.args?.blob);
  });

  test('returns Invalid JSON for a complete but malformed frame', async () => {
    const [frame] = await writeAndReadFrames(path, Buffer.from('not-json\n'), 1);
    const response = JSON.parse(frame.toString('utf8')) as DaemonResponse;
    expect(response.success).toBe(false);
    expect(response.error?.code).toBe('INVALID_REQUEST');
  });

  test('drops a partial frame when the client disconnects and accepts the next request', async () => {
    const disconnected = Promise.withResolvers<void>();
    let closed = false;
    const finishDisconnect = (fn: () => void) => {
      if (closed) return;
      closed = true;
      fn();
    };
    Bun.connect({
      unix: path,
      socket: {
        open(socket) {
          socket.write(Buffer.from('{"id":"cut-off"'));
          socket.end();
        },
        close() {
          finishDisconnect(() => disconnected.resolve());
        },
        data() {},
        error(_socket, error) {
          finishDisconnect(() => disconnected.reject(error));
        },
      },
    }).catch((error) => finishDisconnect(() => disconnected.reject(error)));
    await disconnected.promise;

    const response = await sendDaemonRequest(
      path,
      { id: 'after-cut', type: 'ping' },
      2000,
    );
    expect(response).toEqual({
      id: 'after-cut',
      success: true,
      data: 'pong',
    });
  });
});

describe('daemon unix socket limits', () => {
  test('rejects an oversized frame and keeps serving later connections', async () => {
    const path = socketPath('cap');
    unlink(path);
    const ipc = startDaemonIpcServer(
      path,
      async (data) => {
        const request = JSON.parse(data.toString('utf8')) as DaemonRequest;
        if (request.type === 'ping') {
          return { id: request.id, success: true, data: 'pong' };
        }
        throw new Error(
          `unexpected frame (${data.length} bytes) on the capped server`,
        );
      },
      { maxFrameBytes: 32, label: 'cap' },
    );
    try {
      const [frame] = await writeAndReadFrames(
        path,
        Buffer.from('x'.repeat(64)),
        1,
      );
      const response = JSON.parse(frame.toString('utf8')) as DaemonResponse;
      expect(response.success).toBe(false);
      expect(response.error?.code).toBe('INVALID_REQUEST');
      expect(response.error?.message).toContain('exceeds 32');

      const ping = await sendDaemonRequest(
        path,
        { id: 'still-up', type: 'ping' },
        2000,
      );
      expect(ping).toEqual({ id: 'still-up', success: true, data: 'pong' });
    } finally {
      ipc.stop();
      unlink(path);
    }
  });

  test('times out when the daemon never answers', async () => {
    // The 50ms deadline is the production IPC timer inside sendDaemonRequest.
    // Fake timers do not drive Bun.connect, so this has to be a real clock.
    const path = socketPath('timeout');
    unlink(path);
    const ipc = startDaemonIpcServer(
      path,
      () => new Promise<DaemonResponse>(() => {}),
      { label: 'timeout' },
    );
    try {
      await expect(
        sendDaemonRequest(path, { id: 'slow', type: 'ping' }, 50),
      ).rejects.toThrow('Daemon request timeout');
    } finally {
      ipc.stop();
      unlink(path);
    }
  });

  test('rejects when the daemon closes before sending a frame', async () => {
    const path = socketPath('early-close');
    unlink(path);
    const server = Bun.listen({
      unix: path,
      socket: {
        open(socket) {
          socket.end();
        },
        data() {},
      },
    });
    try {
      await expect(
        sendDaemonRequest(path, { id: 'gone', type: 'ping' }, 1000),
      ).rejects.toThrow('Daemon connection closed');
    } finally {
      server.stop(true);
      unlink(path);
    }
  });
});

function writeAndReadFrames(
  path: string,
  payload: Buffer,
  expectedFrames: number,
): Promise<Buffer[]> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer[]>();
  const decoder = new FrameDecoder();
  const pending = new Map<unknown, WriteQueue>();
  const frames: Buffer[] = [];
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };
  Bun.connect({
    unix: path,
    socket: {
      open(socket) {
        enqueueFrame(socket, payload, pending);
      },
      drain(socket) {
        flushFrames(socket, pending);
      },
      data(_socket, data) {
        const { frames: got, overflow } = decoder.push(data);
        if (overflow) {
          finish(() => reject(new Error('response overflow')));
          return;
        }
        frames.push(...got);
        if (frames.length >= expectedFrames) {
          finish(() => resolve(frames.slice(0, expectedFrames)));
        }
      },
      close() {
        finish(() =>
          reject(new Error(`socket closed with ${frames.length} frames`)),
        );
      },
      error(_socket, error) {
        finish(() => reject(error));
      },
    },
  }).catch((error) => finish(() => reject(error)));
  return promise;
}

describe('daemon unix socket near the frame cap', () => {
  test(
    'four concurrent frames at the cap arrive within the default IPC timeout',
    async () => {
      const path = socketPath('near-cap');
      unlink(path);
      let handlerCalls = 0;
      const ipc = startDaemonIpcServer(
        path,
        async (data) => {
          handlerCalls += 1;
          const request = JSON.parse(data.toString('utf8')) as DaemonRequest;
          const blob = request.args?.blob;
          return {
            id: request.id,
            success: true,
            data: typeof blob === 'string' ? blob.length : -1,
          };
        },
        { label: 'near-cap' },
      );
      try {
        const sampleId = 'near-0';
        const overhead = encodeMessage(callRequest(sampleId, '')).length - 1;
        const blobSize = MAX_FRAME_BYTES - overhead;
        expect(blobSize).toBeGreaterThan(31 * 1024 * 1024);
        const blob = 'a'.repeat(blobSize);
        expect(encodeMessage(callRequest(sampleId, blob)).length - 1).toBe(
          MAX_FRAME_BYTES,
        );
        const results = await Promise.all(
          ['near-0', 'near-1', 'near-2', 'near-3'].map((id) =>
            sendDaemonRequest(path, callRequest(id, blob)),
          ),
        );
        expect(handlerCalls).toBe(4);
        results.forEach((response, index) => {
          expect(response).toEqual({
            id: `near-${index}`,
            success: true,
            data: blobSize,
          });
        });
      } finally {
        ipc.stop();
        unlink(path);
      }
    },
    20000,
  );
});
