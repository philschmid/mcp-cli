/**
 * A pre-framing daemon unlinks `{name}.sock` and `{name}.pid` after it exits.
 * This version does not signal that process: the pid may have been reused.
 * The test sends SIGTERM itself, and that handler can run after the
 * replacement is already listening.
 * The framed socket must still accept a request once the old process exits.
 * A pre-framing server named `{name}.ipc1` must not share that pid file:
 * stopping it must leave `{name}` discoverable through the pid file.
 *
 * IPC requests use the default 5s client timeout.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type ServerConfig,
  DAEMON_IPC_VERSION,
  getConfigHash,
  getLegacyPidPath,
  getLegacySocketPath,
  getPidPath,
  getSocketDir,
  getSocketPath,
} from '../../src/config';
import {
  type DaemonRequest,
  isProcessRunning,
  readPidFile,
  resolveDaemonSocketPath,
  startDaemonIpcServer,
  writePidFile,
} from '../../src/daemon';
import { isDaemonValid, sendDaemonRequest } from '../../src/daemon-client';

const config: ServerConfig = { command: 'true', args: ['replace-test'] };

function unlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

async function waitForLegacyReady(
  stdout: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = stdout.getReader();
  const { value, done } = await reader.read();
  reader.releaseLock();
  if (done || !value) {
    throw new Error('legacy daemon exited before ready');
  }
  const text = new TextDecoder().decode(value);
  if (!text.includes('ready')) {
    throw new Error(`legacy daemon was not ready: ${text}`);
  }
}

const oldDaemonScript = `
import { unlinkSync } from 'node:fs';
const sock = process.env.LEGACY_SOCK;
const pid = process.env.LEGACY_PID;
if (!sock || !pid) process.exit(2);
// Delayed unlink has to run on this process's clock. A fake timer in the
// parent cannot postpone another process's SIGTERM handler.
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { unlinkSync(sock); } catch {}
    try { unlinkSync(pid); } catch {}
    process.exit(0);
  }, 400);
});
console.log('ready');
setInterval(() => {}, 1000000);
`;

describe('daemon replacement', () => {
  test('a slow pre-framing exit cannot delete the framed socket', async () => {
    const name = `replace-${process.pid}-${Date.now()}`;
    const legacySock = getLegacySocketPath(name);
    const legacyPid = getLegacyPidPath(name);
    const framed = getSocketPath(name, process.pid);
    mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });

    const proc = Bun.spawn(['bun', '-e', oldDaemonScript], {
      env: {
        ...process.env,
        LEGACY_SOCK: legacySock,
        LEGACY_PID: legacyPid,
      },
      stdout: 'pipe',
      stderr: 'ignore',
    });

    let ipc: { stop: () => void } | null = null;
    try {
      await waitForLegacyReady(proc.stdout);

      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(legacySock, '');

      expect(isDaemonValid(name, config)).toBe(false);
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(proc.exitCode).toBeNull();

      writePidFile(name, getConfigHash(config), framed);
      ipc = startDaemonIpcServer(framed, async (data) => {
        const request = JSON.parse(data.toString('utf8')) as DaemonRequest;
        return {
          id: request.id,
          success: true,
          data: request.args?.blob ?? null,
        };
      });

      const blob = 'x'.repeat(120_000);
      expect(blob.length).toBeGreaterThan(8192);
      const first = await sendDaemonRequest(framed, {
        id: 'first',
        type: 'callTool',
        toolName: 'comment',
        args: { blob },
      });
      expect(first.success).toBe(true);
      expect(first.data).toBe(blob);

      expect(isProcessRunning(proc.pid)).toBe(true);
      proc.kill();
      const code = await proc.exited;
      expect(code).toBe(0);
      expect(existsSync(legacySock)).toBe(false);
      expect(existsSync(legacyPid)).toBe(false);
      expect(existsSync(framed)).toBe(true);
      expect(existsSync(getPidPath(name))).toBe(true);
      const info = readPidFile(name);
      if (!info) throw new Error('framed pid file missing after legacy exit');

      const second = await sendDaemonRequest(resolveDaemonSocketPath(name, info), {
        id: 'second',
        type: 'callTool',
        toolName: 'comment',
        args: { blob },
      });
      expect(second.success).toBe(true);
      expect(second.data).toBe(blob);
    } finally {
      ipc?.stop();
      proc.kill();
      unlink(legacySock);
      unlink(legacyPid);
      unlink(framed);
      unlink(getPidPath(name));
    }
  }, 15000);

  test('a legacy server named {name}.ipc1 does not hide the framed server', async () => {
    const name = `review-alpha-${process.pid}-${Date.now()}`;
    const legacyName = `${name}.ipc${DAEMON_IPC_VERSION}`;
    const legacySock = getLegacySocketPath(legacyName);
    const legacyPid = getLegacyPidPath(legacyName);
    const holder = Bun.spawn(['sleep', '60'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const framed = getSocketPath(name, holder.pid);
    mkdirSync(getSocketDir(), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(framed), { recursive: true, mode: 0o700 });

    const proc = Bun.spawn(['bun', '-e', oldDaemonScript], {
      env: {
        ...process.env,
        LEGACY_SOCK: legacySock,
        LEGACY_PID: legacyPid,
      },
      stdout: 'pipe',
      stderr: 'ignore',
    });

    let ipc: { stop: () => void } | null = null;
    try {
      await waitForLegacyReady(proc.stdout);
      writeFileSync(
        legacyPid,
        JSON.stringify({
          pid: proc.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(legacySock, '');

      ipc = startDaemonIpcServer(framed, async (data) => {
        const request = JSON.parse(data.toString('utf8')) as DaemonRequest;
        return {
          id: request.id,
          success: true,
          data: request.args?.blob ?? null,
        };
      });
      writeFileSync(
        getPidPath(name),
        JSON.stringify({
          pid: holder.pid,
          configHash: getConfigHash(config),
          startedAt: new Date().toISOString(),
          ipcVersion: DAEMON_IPC_VERSION,
          socketPath: framed,
        }),
      );

      expect(getPidPath(name)).not.toBe(legacyPid);
      expect(isDaemonValid(legacyName, config)).toBe(false);
      expect(isProcessRunning(holder.pid)).toBe(true);
      expect(holder.exitCode).toBeNull();
      expect(isProcessRunning(proc.pid)).toBe(true);
      expect(proc.exitCode).toBeNull();
      expect(readPidFile(name)?.pid).toBe(holder.pid);

      proc.kill();
      const code = await proc.exited;
      expect(code).toBe(0);
      expect(existsSync(legacyPid)).toBe(false);
      expect(existsSync(legacySock)).toBe(false);
      expect(existsSync(getPidPath(name))).toBe(true);
      expect(isDaemonValid(name, config)).toBe(true);

      const info = readPidFile(name);
      if (!info) throw new Error('framed pid file missing after legacy exit');
      const blob = 'y'.repeat(120_000);
      const response = await sendDaemonRequest(
        resolveDaemonSocketPath(name, info),
        {
          id: 'rediscover',
          type: 'callTool',
          toolName: 'comment',
          args: { blob },
        },
      );
      expect(response.success).toBe(true);
      expect(response.data).toBe(blob);
    } finally {
      ipc?.stop();
      proc.kill();
      holder.kill();
      unlink(legacySock);
      unlink(legacyPid);
      unlink(framed);
      unlink(getPidPath(name));
    }
  }, 15000);
});
